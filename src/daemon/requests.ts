/**
 * The daemon's request handling: one handler per method.
 *
 * The table is the protocol: a method missing here answers `unknown method`, which
 * is the one place a client can tell that the daemon is older than the plugin. It
 * lives in its own file because it is a long list of short answers, and the daemon
 * itself is about being a daemon.
 */

import { parseOrigin } from '../plugin/pty/audit.ts'
import { manager } from '../plugin/pty/manager.ts'
import type {
  PersistedSession,
  RetentionPolicy,
  SessionStore,
} from '../plugin/pty/session-store.ts'
import {
  type DaemonRequest,
  type DaemonResponse,
  encodeMessage,
  PROTOCOL_VERSION,
} from './protocol.ts'

/** What a handler needs of a connected client. */
export interface WireClient {
  socket: Bun.Socket<undefined>
  writer: { enqueue: (payload: string) => void }
  lastSeen: number
}

import { assertLoopbackBind } from '../web/server/request-guard.ts'
import { type WireParams, spawnFrom } from './spawn-options.ts'

/**
 * A handler's answer.
 *
 * It may be a promise: the screen renderer is asynchronous, and a handler that
 * returned one without waiting for it would put the PROMISE on the wire - and
 * `JSON.stringify` turns a promise into `{}`.
 */
type RequestHandler = (
  params: WireParams,
  socket: Bun.Socket<undefined>
) => unknown | Promise<unknown>

/** The daemon-owned web server, behind one small interface for the RPC table. */
export interface WebControl {
  start(options: { port?: number; hostname?: string; directory?: string }): Promise<string>
  status(): string | null
  publish(notice: unknown): void
  /**
   * A single-use pairing ticket from the server's own store - the one the
   * WebSocket upgrade and `POST /api/pair` consume from. `null` when no web server
   * is running yet; starting one is the caller's decision.
   */
  mintTicket(): string | null
  stop(): void
}

/**
 * The dispatcher, with the table behind it.
 *
 * Every answer goes back through the client's queued writer, because a response can
 * exceed one socket buffer - the list of a few hundred sessions is about 350 kB.
 */
export function createRequestHandler(
  store: SessionStore,
  clients: Map<string, WireClient>,
  /**
   * What THIS daemon marked lost when it started. The plugin asks for it at every
   * setup to decide whether a restart notice is due; the answer must be a snapshot,
   * never a fresh call to the mutating `markStaleAsLost()`.
   */
  startupLost: readonly PersistedSession[],
  /** Stop this daemon after the response has been written. */
  shutdown?: () => void,
  /** The one web server this daemon owns, when it has one. */
  web?: WebControl
): (socket: Bun.Socket<undefined>, request: DaemonRequest) => void {
  const handlers: Record<string, RequestHandler> = {
    ping: () => ({
      pong: true,
      generation: store.getGeneration(),
      pid: process.pid,
      protocolVersion: PROTOCOL_VERSION,
    }),
    list: () => manager.list(),
    // The origin travels with the request: one daemon serves the plugin, the MCP
    // route, the web page and the admin CLI at once, and the trail has to say
    // which of them asked.
    spawn: (params) => manager.spawn(spawnFrom(params), parseOrigin(params.origin)),
    write: (params) => ({
      success: manager.write(
        params.id as string,
        params.data as string,
        parseOrigin(params.origin)
      ),
    }),
    read: (params) =>
      manager.read(
        params.id as string,
        params.offset as number,
        params.limit as number,
        params.budget as number
      ),
    kill: (params) => ({
      success: manager.kill(
        params.id as string,
        params.cleanup as boolean,
        parseOrigin(params.origin)
      ),
    }),
    resize: (params) => ({
      success: manager.resize(
        params.id as string,
        params.cols as number,
        params.rows as number,
        parseOrigin(params.origin)
      ),
    }),
    heartbeat: (_params, socket) => {
      for (const client of clients.values()) {
        if (client.socket === socket) {
          client.lastSeen = Date.now()
          break
        }
      }
      return { ok: true }
    },
    search: (params) =>
      manager.search(
        params.id as string,
        new RegExp(params.pattern as string, params.ignoreCase ? 'i' : ''),
        (params.offset as number) ?? 0,
        params.limit as number,
        params.budget as number
      ),
    get: (params) => manager.get(params.id as string),
    get_session: (params) => manager.getSession(params.id as string),
    get_session_log: (params) =>
      manager.getSessionLog(params.id as string, { tail: params.tail as number }),
    describe_missing_session: (params) => manager.describeMissingSession(params.id as string),
    describe_server: () => manager.describeServer(),
    screen: (params) =>
      manager.screen(params.id as string, {
        cols: params.cols as number | undefined,
        rows: params.rows as number | undefined,
        scrollback: params.scrollback as number | undefined,
        chars: params.chars as number | undefined,
      }),
    get_raw_buffer: (params) => manager.getRawBuffer(params.id as string, params.since as number),
    read_since: (params) =>
      manager.readSince(params.id as string, params.since as number, params.budget as number),
    cleanup_by_session: (params) => {
      manager.cleanupBySession(params.parentSessionId as string)
      return { ok: true }
    },
    // READ-ONLY snapshot. `manager.loadPersistedSessions()` runs `markStaleAsLost()`,
    // a STARTUP operation that belongs to the daemon alone. This RPC is called by every
    // plugin setup - once per opencode server restart and once per project - so calling
    // the mutating version here marked sessions that were still running as "lost", sent
    // a false <pty_restart>, and made the agent start them again into ports the originals
    // still held. Returning what this daemon ACTUALLY lost at its own startup keeps a
    // genuine restart notice intact without ever changing state on a read.
    load_persisted_sessions: () => startupLost,
    bulk_remove: (params) => manager.bulkRemove(params.ids as string[], parseOrigin(params.origin)),
    restore_sessions: (params) =>
      manager.restoreSessions(params.ids as string[], parseOrigin(params.origin)),
    clear_all_sessions: (params) => {
      manager.clearAllSessions(parseOrigin(params.origin))
      return { ok: true }
    },
    note_client_size: (params) => {
      manager.noteClientSize(params.cols as number, params.rows as number)
      return { ok: true }
    },
    get_retention: () => ({ retention: store.getRetention() }),
    update_retention: (params) => ({
      pruned: store.updateRetention(params.policy as Partial<RetentionPolicy>),
    }),
    get_generation: () => ({ generation: store.getGeneration() }),
    get_state_dir: () => ({ stateDir: store.getRoot() }),
    web_start: async (params) => {
      if (web === undefined) throw new Error('this daemon has no web server')
      // The server refuses a non-loopback bind too; checked here as well so the
      // decision belongs to the RPC that accepted the hostname, not only to the
      // thing it happens to call. The socket cannot talk its way around it.
      const hostname = (params.hostname as string | undefined) ?? process.env.PTY_WEB_HOSTNAME
      if (hostname !== undefined) assertLoopbackBind(hostname)
      return {
        url: await web.start({
          port: params.port as number | undefined,
          hostname: params.hostname as string | undefined,
          directory: params.directory as string | undefined,
        }),
      }
    },
    web_status: () => ({ url: web?.status() ?? null }),
    // A ticket from the daemon's web server, for a pane that must pair without the
    // token entering a URL. `null` means "no web server yet", not "no tickets": the
    // caller starts one and asks again. Adding this method did not bump
    // PROTOCOL_VERSION - an older daemon answers `unknown method: web_ticket` and the
    // client turns that into the restart message (see protocol.ts).
    web_ticket: () => ({ ticket: web?.mintTicket() ?? null }),
    web_publish_notice: (params) => {
      web?.publish(params.notice)
      return { ok: true }
    },
    shutdown: () => {
      // Answer first: a client that asked for the stop needs its response before
      // the socket goes away.
      if (shutdown !== undefined) setTimeout(shutdown, 50)
      return { ok: true }
    },
    list_persisted: () => store.list(),
    read_persisted: (params) =>
      store.read(params.id as string, params.offset as number, params.limit as number),
  }

  return async function handleRequest(socket: Bun.Socket<undefined>, request: DaemonRequest) {
    const handler = handlers[request.method]
    let result: unknown
    let error: string | undefined
    try {
      if (handler === undefined) error = `unknown method: ${request.method}`
      else result = await handler(request.params ?? {}, socket)
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }

    const response: DaemonResponse = { id: request.id }
    if (error) response.error = error
    else response.result = result
    const target = [...clients.values()].find((client) => client.socket === socket)
    if (target !== undefined) target.writer.enqueue(encodeMessage(response))
    else {
      try {
        socket.write(encodeMessage(response))
      } catch {
        // The peer is gone; nothing to report to.
      }
    }
  }
}
