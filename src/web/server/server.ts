import type { Server } from 'bun'
import type { Notice } from '../../shared/notice.ts'
import { removeOrigin, writeOrigin } from '../../shared/runtime.ts'
import { routes } from '../shared/routes.ts'
import { CallbackManager } from './callback-manager.ts'
import { handleHealth } from './handlers/health.ts'
import { getPtyManager } from '../../plugin/pty/manager.ts'
import { getParentSessions } from './handlers/parent-sessions.ts'
import { handleServerInfo } from './handlers/server-info.ts'
import { getSessionScreen } from './handlers/session-screen.ts'
import {
  bulkRemoveSessions,
  cleanupSession,
  clearSessions,
  createSession,
  getPlainBuffer,
  getRawBuffer,
  getSession,
  getSessionLog,
  getSessions,
  killSession,
  restoreSessions,
  sendInput,
} from './handlers/sessions.ts'
import { buildStaticRoutes, serveIndexHtml, serveStaticFallback } from './handlers/static.ts'
import { handleUpgrade } from './handlers/upgrade.ts'

/** The pub/sub topic every connected page subscribes to, for the plugin's notices. */
const NOTICE_TOPIC = 'notices'
import { restartDaemonRoute } from './handlers/daemon.ts'
import { handleUsageDocs } from './handlers/usage-docs.ts'
import { handleLicenses } from './handlers/licenses.ts'
import { handleGetOutputFiltering, handleSetOutputFiltering } from './handlers/output-filtering.ts'
import { handleWebSocketMessage } from './handlers/websocket.ts'
import type { WSMessageServerNotice } from '../shared/types.ts'

export interface ServerOptions {
  port?: number
  hostname?: string
  /** The project this server belongs to, published so a TUI can find it. */
  directory?: string
  worktree?: string
  /** The daemon generation this server's manager belongs to. */
  generation?: string
}

export const MAX_PORT_FALLBACK_ATTEMPTS = 10

/**
 * Resolve the requested web-server port.
 *
 * `undefined` or `0` mean "OS-assigned ephemeral port" and never conflict;
 * any other value (or `PTY_WEB_PORT` env var) is treated as an explicit port.
 */
export function resolveWebPort(options?: ServerOptions): number {
  const explicit =
    options?.port ?? (process.env.PTY_WEB_PORT ? parseInt(process.env.PTY_WEB_PORT, 10) : 0)
  if (explicit === undefined || explicit === 0 || Number.isNaN(explicit)) {
    return 0
  }
  return explicit
}

/**
 * Candidate ports to try for an explicit request: the requested port, the
 * next `MAX_PORT_FALLBACK_ATTEMPTS` ports, and finally `0` (OS-assigned) as
 * a last resort. Port `0` resolves to just `[0]`.
 */
export function portCandidates(port: number): number[] {
  if (port === 0) {
    return [0]
  }
  const candidates = [port]
  for (let i = 1; i <= MAX_PORT_FALLBACK_ATTEMPTS && port + i <= 65535; i++) {
    candidates.push(port + i)
  }
  candidates.push(0)
  return candidates
}

/**
 * Robust EADDRINUSE detection for Bun.serve bind failures.
 * Bun throws an `Error` with an own `code: 'EADDRINUSE'` property and a
 * message like "Failed to start server. Is port 42789 in use?"; fall back to
 * the message for environments that shape the error differently.
 */
export function isEaddrinuse(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  const code = (error as NodeJS.ErrnoException).code
  return (
    code === 'EADDRINUSE' ||
    /EADDRINUSE|address already in use|port \d+ in use/i.test(error.message)
  )
}

/**
 * Diagnostic probe, run before binding an explicit port: if an opencode-pty
 * server already listens there (identified by the /health response shape),
 * log it — the bind loop below will bind the next free port.
 *
 * Purely informational, so it must stay robust (never throw) and the bind
 * loop remains the authority (TOCTOU-safe). The foreign server is deliberately
 * NOT reused: the PTY manager is in-process per plugin instance, so adopting
 * a foreign server would show a foreign session list.
 */
async function probeExistingServer(port: number, ownGeneration: string | undefined): Promise<void> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${routes.health.path}`, {
      signal: AbortSignal.timeout(500),
    })
    if (!response.ok) {
      return
    }
    const body = (await response.json()) as Record<string, unknown>
    if (body.status === 'healthy' && body.sessions !== undefined && body.websocket !== undefined) {
      const generation = typeof body.generation === 'string' ? body.generation : undefined
      const pid = typeof body.pid === 'number' ? body.pid : undefined
      const same =
        ownGeneration !== undefined && generation !== undefined && generation === ownGeneration
      const detail = [
        generation === undefined ? '' : `generation ${generation}`,
        pid === undefined ? '' : `pid ${pid}`,
      ]
        .filter((part) => part !== '')
        .join(', ')
      console.warn(
        same
          ? `[opencode-pty] a stale server from this daemon generation (${detail}) still holds port ${port}; binding the next free port. Run 'agentterm-admin doctor' for the full picture.`
          : `[opencode-pty] another instance${detail === '' ? '' : ` (${detail})`} already runs on port ${port}; binding the next free port (a foreign server is never reused).`
      )
    }
  } catch {
    // Refused connection / timeout / non-JSON body are the expected cases for
    // a free or non-opencode-pty port; keep the probe silent.
  }
}

export class PTYServer implements Disposable {
  public readonly server: Server<undefined>
  private readonly staticRoutes: Record<string, Response>
  private readonly stack = new DisposableStack()
  private readonly options?: ServerOptions
  /** The published origin record, removed when the server is disposed. */
  private readonly originFile: string | null

  private constructor(staticRoutes: Record<string, Response>, options?: ServerOptions) {
    this.staticRoutes = staticRoutes
    this.options = options
    this.server = this.startWebServer()
    this.stack.use(this.server)
    this.stack.use(new CallbackManager(this.server))

    // The bound address, not the requested one: an explicit port that was taken
    // falls back to another, and a wildcard bind or a normalised hostname would
    // be recorded as something nobody can connect to. Bun types both as optional,
    // so they are narrowed rather than asserted - a missing one just means nothing
    // is published, which is the same as not having a project to publish for.
    const { hostname, port } = this.server
    this.originFile =
      typeof hostname === 'string' && typeof port === 'number'
        ? writeOrigin({
            directory: options?.directory,
            worktree: options?.worktree,
            hostname,
            port,
            generation: options?.generation,
          })
        : null
    this.stack.use({ [Symbol.dispose]: () => removeOrigin(this.originFile) })
  }

  [Symbol.dispose]() {
    this.stack.dispose()
  }

  public static async createServer(options?: ServerOptions): Promise<PTYServer> {
    const staticRoutes = await buildStaticRoutes()
    let generation = options?.generation
    if (generation === undefined) {
      try {
        generation = (await getPtyManager().describeServer()).generation
      } catch {
        // A server can be created before the daemon is up; no generation to publish.
      }
    }

    // Diagnostic only: probe for an existing opencode-pty server on an
    // explicit configured port before binding (see probeExistingServer).
    const port = resolveWebPort(options)
    if (port !== 0) {
      await probeExistingServer(port, generation)
    }

    return new PTYServer(staticRoutes, { ...options, generation })
  }

  private startWebServer(): Server<undefined> {
    const port = resolveWebPort(this.options)
    const hostname = this.options?.hostname ?? process.env.PTY_WEB_HOSTNAME ?? '::1'

    // No explicit port: OS-assigned ephemeral port, can never conflict.
    if (port === 0) {
      return this.bindServer(port, hostname)
    }

    let lastError: unknown
    for (const candidate of portCandidates(port)) {
      try {
        const server = this.bindServer(candidate, hostname)
        if (candidate !== port) {
          console.warn(
            `[opencode-pty] configured port ${port} is in use; bound to port ${server.url.port} instead.`
          )
        }
        return server
      } catch (error) {
        lastError = error
        if (!isEaddrinuse(error)) {
          throw error
        }
        console.warn(`[opencode-pty] port ${candidate} is in use; trying the next port...`)
      }
    }
    // Unreachable: portCandidates always ends with 0, which cannot conflict.
    throw lastError
  }

  private bindServer(port: number, hostname: string): Server<undefined> {
    return Bun.serve({
      port,
      hostname,

      routes: {
        ...this.staticRoutes,
        // The HTML shell is served from disk per request (revalidating cache), and
        // an asset a later build added falls through to `serveStaticFallback`, so a
        // new build is picked up on reload instead of the next restart - shell and
        // assets alike.
        '/': () => serveIndexHtml(),
        '/index.html': () => serveIndexHtml(),
        [routes.websocket.path]: (req: Request) => handleUpgrade(this.server, req),
        [routes.health.path]: () => handleHealth(this.server),
        [routes.server.path]: () => handleServerInfo(this.server),
        [routes.docs.path]: {
          GET: () => handleUsageDocs(),
        },
        [routes.licenses.path]: {
          GET: () => handleLicenses(),
        },
        [routes.outputFiltering.path]: {
          GET: () => handleGetOutputFiltering(),
          PUT: (request: Request) => handleSetOutputFiltering(request),
        },
        [routes.daemon.path]: {
          POST: (request: Request) => restartDaemonRoute(request),
        },
        [routes.parentSessions.path]: {
          GET: getParentSessions,
        },
        [routes.sessions.path]: {
          GET: getSessions,
          POST: createSession,
          DELETE: clearSessions,
        },
        [routes.sessions.bulk.path]: {
          POST: bulkRemoveSessions,
        },
        [routes.sessions.restore.path]: {
          POST: restoreSessions,
        },
        [routes.session.path]: {
          GET: getSession,
          DELETE: killSession,
        },
        [routes.session.cleanup.path]: {
          DELETE: cleanupSession,
        },
        [routes.session.input.path]: {
          POST: sendInput,
        },
        [routes.session.log.path]: {
          GET: getSessionLog,
        },
        [routes.session.buffer.raw.path]: {
          GET: getRawBuffer,
        },
        [routes.session.buffer.plain.path]: {
          GET: getPlainBuffer,
        },
        [routes.session.screen.path]: {
          GET: getSessionScreen,
        },
      },

      websocket: {
        data: undefined as undefined,
        perMessageDeflate: true,
        open: (ws) => {
          ws.subscribe('sessions:update')
          // Every page hears the notices: they are about what the machine did, not
          // about the session the page happens to have open.
          ws.subscribe(NOTICE_TOPIC)
        },
        message: handleWebSocketMessage,
        close: (ws) => {
          ws.subscriptions.forEach((topic) => {
            ws.unsubscribe(topic)
          })
        },
      },

      // A path no route claimed: an asset a rebuild added (served from disk), or
      // something the app does not have (sent to `/`, not `/index.html`).
      fetch: (request: Request) => serveStaticFallback(request),
    })
  }

  /** The address a client opens; the bound address, not the requested one. */
  public get origin(): string {
    return this.server.url.origin
  }

  public getWsUrl(): string {
    return `${this.server.url.origin.replace(/^http/, 'ws')}${routes.websocket.path}`
  }

  /**
   * Say something to every page that is open.
   *
   * The notices are made by the plugin's server half - a slash command's result, a
   * roll of the daemon - and a browser tab has no other way to hear them: it is not
   * the side that ran the command. A topic rather than a socket list, because Bun's
   * pub/sub is what already carries the session updates, and a page that is not
   * connected is not a page that needs catching up.
   */
  public publishNotice(notice: Notice): void {
    const message: WSMessageServerNotice = {
      type: 'notice',
      message: notice.message,
      variant: notice.variant,
      ...(notice.origin === undefined ? {} : { origin: notice.origin }),
    }
    this.server.publish(NOTICE_TOPIC, JSON.stringify(message))
  }
}
