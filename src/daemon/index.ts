/**
 * Daemon entry point for opencode-pty.
 *
 * Runs as a separate process that owns all PTY sessions. opencode's plugin
 * connects to it over a Unix socket and sends commands; the daemon pushes
 * output and status updates back.
 *
 * Usage: bun run src/daemon/index.ts [--socket PATH] [--state-dir DIR]
 *
 * The daemon lingers after the last client disconnects (idle timeout, default
 * 1 hour) and then shuts down, flushing all buffers to disk first.
 */

import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parseArgs } from 'node:util'

import {
  assertNotSymlink,
  daemonTokenPath,
  ensurePrivateDirectory,
  isProcessAlive,
  lockDownSocket,
  resolveSocketPath,
  socketAnswers,
  socketIsYoung,
  writeDaemonToken,
} from '../client/daemon-start.ts'
import { manager } from '../plugin/pty/manager.ts'
import {
  rawOutputCallbacks,
  sessionRemovedCallbacks,
  sessionUpdateCallbacks,
} from '../plugin/pty/manager-notifications.ts'
import { encodeExitNotice } from '../plugin/pty/exit-notice.ts'
import { logPtyEvent } from '../plugin/pty/plugin-log.ts'
import { SessionStore } from '../plugin/pty/session-store.ts'
import { sessionsRoot } from '../plugin/pty/state-paths.ts'
import type { Notice } from '../shared/notice.ts'
import { hashToken, mintToken, tokenMatches } from '../shared/token.ts'
import { PTYServer } from '../web/server/server.ts'
import type { PTYSessionInfo } from '../plugin/pty/types.ts'
import {
  AUTHENTICATED_METHOD,
  AUTH_BUDGET_MS,
  type DaemonRequest,
  encodeMessage,
  isAuthenticateFrame,
  isRequest,
  parseMessage,
  unauthenticatedMessage,
} from './protocol.ts'
import { createRequestHandler, type WebControl } from './requests.ts'
import { SocketWriter } from './socket-writer.ts'

const IDLE_TIMEOUT_MS =
  Number.parseInt(process.env.PTY_IDLE_TIMEOUT_MS ?? '', 10) || 2 * 60 * 60 * 1000 // 2 hours
const HEARTBEAT_INTERVAL_MS = 30 * 1000 // 30 seconds

interface Client {
  socket: Bun.Socket<undefined>
  /** Queued writer: a response can exceed one socket buffer. See socket-writer.ts. */
  writer: SocketWriter
  id: string
  lastSeen: number
  /** False until the connection has presented the token; see `authenticate`. */
  authenticated: boolean
  /** Closes a connection that does not authenticate within `AUTH_BUDGET_MS`. */
  authTimer: ReturnType<typeof setTimeout> | null
}

const clients = new Map<string, Client>()
let idleTimer: ReturnType<typeof setTimeout> | null = null
let lastActivity = Date.now()

function resetIdleTimer() {
  lastActivity = Date.now()
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    const elapsed = Date.now() - lastActivity
    if (elapsed < IDLE_TIMEOUT_MS) return
    // A daemon with live sessions is not idle, even when no client is attached:
    // those PTY masters have no other owner.
    if (manager.list().some((session) => session.status === 'running')) {
      resetIdleTimer()
      return
    }
    logPtyEvent('info', 'idle timeout reached with no sessions, shutting down')
    shutdown()
  }, IDLE_TIMEOUT_MS)
}

/**
 * The pid of the daemon that owns the socket path, if it is not this one.
 *
 * The pid file is the machine's answer to "which daemon is the real one". A daemon
 * whose path was taken over finds its own pid missing from that file - and the file
 * is the only thing that can say so, because a daemon that lost the path cannot see
 * the path any more.
 */
function ownerPid(): number | null {
  try {
    const parsed = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

function shutdown() {
  logPtyEvent('info', 'daemon shutting down')
  try {
    web.stop()
  } catch {
    // The server is already gone; the archive below is what must survive.
  }
  // Flush buffers to disk
  try {
    manager.getSessionStore().close()
  } catch {
    // The store flushes what it can; a failure here must not keep the process up.
  }
  // A daemon that was superseded must not remove the successor's socket or pid
  // file: it is listening on an inode nobody can reach, and the path belongs to
  // somebody else now. The token goes with the socket: a file left behind by a
  // dead daemon would authenticate against nothing, or worse, be believed.
  if (pathIsMine()) {
    try {
      if (existsSync(socketPath)) unlinkSync(socketPath)
    } catch {
      // Already removed, or not ours to remove.
    }
    try {
      const tokenPath = daemonTokenPath(socketPath)
      if (existsSync(tokenPath)) unlinkSync(tokenPath)
    } catch {
      // Same as the socket above.
    }
  }
  try {
    if (ownerPid() === process.pid && existsSync(pidFile)) unlinkSync(pidFile)
  } catch {
    // Same as the socket above.
  }
  try {
    const owner = readArchiveOwner()
    if (owner?.pid === process.pid && owner.socket === socketPath) unlinkSync(ownerFile)
  } catch {
    // A successor may own it; never remove somebody else's note.
  }
  process.exit(0)
}

const { values } = parseArgs({
  options: {
    // No default here: the resolver owns where a socket lives, and it names the
    // variable that produced the path when it refuses one.
    socket: { type: 'string' },
    'state-dir': { type: 'string', default: sessionsRoot() },
  },
  strict: false,
})

const stateDir = values['state-dir'] as string
let socketPath: string
try {
  socketPath = resolveSocketPath({ explicit: values.socket as string | undefined }).path
} catch (error) {
  logPtyEvent(
    'error',
    `refusing a socket path: ${error instanceof Error ? error.message : String(error)}`
  )
  process.exit(1)
}

// The socket and its archive are local trust surfaces: every local account that can
// reach the socket can speak the daemon protocol. The directories are tightened, and
// a symlink or a folder owned by another account stops the daemon before it binds.
const socketDir = dirname(socketPath)
try {
  ensurePrivateDirectory(socketDir)
  ensurePrivateDirectory(stateDir)
  assertNotSymlink(socketPath)
} catch (error) {
  logPtyEvent(
    'error',
    `refusing to serve ${socketPath}: ${error instanceof Error ? error.message : String(error)}`
  )
  process.exit(1)
}

interface ArchiveOwner {
  pid: number
  socket: string
  startedAt: number
}

/**
 * The daemon that owns this archive.
 *
 * The socket says who serves a path; this file says who owns the archive root.
 * They are different keys: a second `XDG_RUNTIME_DIR` (ssh without
 * pam_systemd, a container, a login shell) can produce a second socket while
 * both daemons write the same `index.json`. The owner file is what makes that
 * impossible rather than merely unlikely.
 */
const ownerFile = join(stateDir, 'ptyd.owner.json')

function readArchiveOwner(): ArchiveOwner | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(ownerFile, 'utf8'))
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as ArchiveOwner).pid === 'number' &&
      typeof (parsed as ArchiveOwner).socket === 'string'
    ) {
      return parsed as ArchiveOwner
    }
  } catch {
    // Missing or unreadable: no owner is a claimable archive.
  }
  return null
}

function claimArchiveOwner(): boolean {
  const payload = JSON.stringify({
    pid: process.pid,
    socket: socketPath,
    startedAt: Date.now(),
  } satisfies ArchiveOwner)
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // `wx` is the atomic part: exactly one daemon creates the file.
      writeFileSync(ownerFile, payload, { flag: 'wx', mode: 0o600 })
      return true
    } catch {
      const owner = readArchiveOwner()
      if (owner !== null && owner.pid !== process.pid && isProcessAlive(owner.pid)) {
        return false
      }
      try {
        unlinkSync(ownerFile)
      } catch {
        return false
      }
    }
  }
  return false
}

if (!claimArchiveOwner()) {
  const owner = readArchiveOwner()
  logPtyEvent(
    'info',
    `another daemon owns archive ${stateDir} (pid ${owner?.pid ?? 'unknown'}, socket ${
      owner?.socket ?? 'unknown'
    }); exiting`
  )
  process.exit(0)
}

/**
 * Who owns the socket path, in a file.
 *
 * The pid file is written when the daemon binds and removed when it stops - but
 * only by the daemon that owns the path, because a daemon that was superseded must
 * not delete its successor's file.
 */
const pidFile = join(socketDir, 'ptyd.pid')

// A stale socket is removed; a live one is not stolen. Two daemons starting at
// once is not hypothetical - a host and an explicit restart can race - and the
// loser would otherwise unlink the winner's socket and keep listening on an
// inode nobody can reach.
if (existsSync(socketPath)) {
  let live = false
  try {
    const probe = await Bun.connect({
      unix: socketPath,
      socket: { data() {}, close() {}, error() {} },
    })
    probe.end()
    live = true
  } catch {
    // Nothing listening: stale, safe to remove.
  }
  if (live) {
    logPtyEvent('info', `another daemon is already listening on ${socketPath}; exiting`)
    process.exit(0)
  }
  // A young socket may belong to a daemon that is still binding. Give it the
  // bind window before treating the file as stale; unlinking it here is the
  // only way a second daemon can end up serving an unreachable inode.
  if (socketIsYoung(socketPath)) {
    await Bun.sleep(1000)
    if (await socketAnswers(socketPath)) {
      logPtyEvent('info', `another daemon started on ${socketPath}; exiting`)
      process.exit(0)
    }
  }
  try {
    unlinkSync(socketPath)
  } catch {
    // Another process removed it between the probe and here.
  }
}

const store = new SessionStore({ root: stateDir })
manager.setSessionStore(store)

/**
 * The dispatcher, with the method table behind it.
 *
 * The table lives in `requests.ts`: it is a long list of short answers, and this
 * file is about being a daemon.
 */
// Mark once, at this daemon's start, and keep the result: the RPC below hands the
// SAME snapshot to every plugin setup that asks whether a restart notice is due.
const restored = manager.loadPersistedSessions()
if (restored.length > 0) {
  logPtyEvent('info', `restored ${restored.length} archived session(s)`, {
    ids: restored.map((session) => session.id),
  })
}

/**
 * The one web server this daemon owns.
 *
 * Every plugin Location used to start its own because `activeServer` is a
 * module-global and a Location is a separate module instance. Here there is one
 * process and one variable, which is what makes "one URL" true.
 */
let webServer: PTYServer | null = null
/**
 * The start that is in flight, if any.
 *
 * One daemon serves every project, and the plugin of each project asks for the
 * URL at boot - concurrently. A guard on the finished server alone let each of
 * them see an empty slot and bind its own: four projects produced four servers on
 * four ports in one process, and "one URL" stopped being true. Concurrent callers
 * wait for the same start instead.
 */
let webStarting: Promise<PTYServer> | null = null

const web: WebControl = {
  async start(options) {
    if (webServer !== null) return webServer.origin
    if (webStarting === null) webStarting = PTYServer.createServer(options)
    const pending = webStarting
    try {
      const server = await pending
      webServer = server
      logPtyEvent('info', 'web server started', { url: server.origin })
      return server.origin
    } finally {
      // Only the caller that started this attempt clears it; a later caller then
      // retries, which is what a failed bind should get.
      if (webStarting === pending) webStarting = null
    }
  },
  status: () => webServer?.origin ?? null,
  publish: (notice) => webServer?.publishNotice(notice as Notice),
  // The store the WS upgrade consumes from, so a ticket minted here is spendable at
  // `POST /api/pair` and nowhere else. No server yet means no ticket, not an error.
  mintTicket: () => webServer?.mintTicket() ?? null,
  stop: () => {
    webServer?.[Symbol.dispose]()
    webServer = null
  },
}

if (process.env.PTY_WEB_AUTOSTART === '1') {
  try {
    await web.start({
      port:
        process.env.PTY_WEB_PORT === undefined
          ? undefined
          : Number.parseInt(process.env.PTY_WEB_PORT, 10),
      hostname: process.env.PTY_WEB_HOSTNAME,
      directory: process.cwd(),
    })
  } catch (error) {
    logPtyEvent('warn', 'the web server could not be started', error)
  }
}

const handleRequest = createRequestHandler(store, clients, restored, shutdown, web)

// Daemon notifier: pushes exit notifications to connected clients
manager.setNotifier({
  sendExitNotice: async (data) => {
    // The buffer's `length` and `read()` live on its prototype, which JSON drops.
    // The data was computed in the manager while the real RingBuffer was there.
    const payload = encodeExitNotice(data)
    for (const client of clients.values()) client.writer.enqueue(payload)
  },
  sendNotice: async () => {},
})

// Register notification callbacks that push to connected clients
rawOutputCallbacks.push((sessionId: string, rawData: string, offset: number) => {
  const msg = JSON.stringify({ method: 'raw_data', params: { sessionId, rawData, offset } }) + '\n'
  for (const client of clients.values()) {
    client.writer.enqueue(msg)
  }
})

sessionUpdateCallbacks.push((session: PTYSessionInfo) => {
  const msg = JSON.stringify({ method: 'session_update', params: { session } }) + '\n'
  for (const client of clients.values()) {
    client.writer.enqueue(msg)
  }
})

sessionRemovedCallbacks.push((sessionId: string) => {
  const msg = JSON.stringify({ method: 'session_removed', params: { sessionId } }) + '\n'
  for (const client of clients.values()) {
    client.writer.enqueue(msg)
  }
})

// Apply retention
const prunedRetention = store.updateRetention({})
if (prunedRetention.length > 0) {
  logPtyEvent('info', `retention removed ${prunedRetention.length} archived session(s)`, {
    ids: prunedRetention,
  })
}

/**
 * The inode of the socket this daemon serves.
 *
 * A Unix socket is a file, and the file's identity survives every connection to
 * it. Comparing inodes is therefore the precise answer to "is that path still
 * mine": a daemon whose path was taken over finds a different inode there, and a
 * daemon that still serves the path finds its own. The pid file cannot say this:
 * it is a note, and a note can be wrong.
 */
let servedIno: number | null = null

/**
 * Is the socket path still the one this daemon serves?
 *
 * False means nobody can reach this daemon any more: either the path was taken
 * over or it is gone. Either way it holds sessions that nobody can use, so it has
 * to step aside.
 */
function pathIsMine(): boolean {
  if (servedIno === null) return false
  try {
    return statSync(socketPath).ino === servedIno
  } catch {
    return false
  }
}

/**
 * The capability token for this daemon generation.
 *
 * Bun 1.4.5 exposes no peer credentials on a Unix socket (measured in TASK-77.1),
 * so the proof of "this is the same user" is a token only this user can read:
 * minted per start, written 0600 beside the socket, and kept here as a digest.
 * A restart mints a new one, which is what makes an old token stop working.
 */
const daemonToken = mintToken()
const tokenHash = hashToken(daemonToken)

/** The bookkeeping for a connection, by its socket. */
function clientFor(socket: Bun.Socket<undefined>): Client | null {
  for (const client of clients.values()) {
    if (client.socket === socket) return client
  }
  return null
}

/**
 * The handshake: a token from the 0600 file beside the socket, compared by digest.
 *
 * The presented string is never logged, echoed or written anywhere - only whether
 * it matched, and which client presented it.
 */
function authenticate(
  socket: Bun.Socket<undefined>,
  client: Client | null,
  presented: unknown
): void {
  if (client !== null && typeof presented === 'string' && tokenMatches(presented, tokenHash)) {
    client.authenticated = true
    if (client.authTimer !== null) clearTimeout(client.authTimer)
    client.authTimer = null
    client.writer.enqueue(encodeMessage({ method: AUTHENTICATED_METHOD }))
    logPtyEvent('info', `client authenticated: ${client.id}`)
    return
  }
  refuseUnauthenticated(socket, client)
}

/**
 * Say why, then hang up.
 *
 * The answer goes out through the queued writer and the close follows on the next
 * tick: `end()` immediately after `write` can cut the very frame the peer needs to
 * understand what happened.
 */
function refuseUnauthenticated(
  socket: Bun.Socket<undefined>,
  client: Client | null,
  requestId?: number
): void {
  // A request gets its id back, so even a v1 client - which ignores frames with no
  // id - surfaces this text instead of a bare disconnect.
  const payload = encodeMessage(
    requestId === undefined
      ? { error: unauthenticatedMessage() }
      : { id: requestId, error: unauthenticatedMessage() }
  )
  if (client !== null) {
    if (client.authTimer !== null) clearTimeout(client.authTimer)
    client.authTimer = null
    client.writer.enqueue(payload)
  } else {
    try {
      socket.write(payload)
    } catch {
      // The peer is gone; there is nothing to refuse.
    }
  }
  setTimeout(() => closeClient(socket), 10)
}

/** Close one connection without letting a missing timer or a dead socket throw. */
function closeClient(socket: Bun.Socket<undefined>): void {
  try {
    socket.end()
  } catch {
    // Already closed.
  }
}

const server = listen()

/**
 * Bind the socket, or step aside.
 *
 * The path can be taken between the probe above and this call - another daemon
 * binding it in that window is not hypothetical, because every opencode instance
 * on the machine starts one. A crash here would take the machine's log with it, and
 * the daemon that owns the path is the one that should stay.
 */
function listen(): ReturnType<typeof Bun.listen<undefined>> {
  try {
    return Bun.listen({
      unix: socketPath,
      socket: {
        open(_socket) {
          const clientId = `client-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
          // The connection has one frame's worth of time to present the token;
          // one that does not is not a client of this daemon.
          const authTimer = setTimeout(() => {
            logPtyEvent('warn', `client ${clientId} did not authenticate in time; closing`)
            closeClient(_socket)
          }, AUTH_BUDGET_MS)
          authTimer.unref?.()
          clients.set(clientId, {
            socket: _socket,
            writer: new SocketWriter(_socket),
            id: clientId,
            lastSeen: Date.now(),
            authenticated: false,
            authTimer,
          })
          logPtyEvent('info', `client connected: ${clientId}`)
          resetIdleTimer()
        },
        data(_socket, data) {
          resetIdleTimer()
          const client = clientFor(_socket)
          const text = new TextDecoder().decode(data)
          for (const line of text.split('\n')) {
            if (line.trim() === '') continue
            const msg = parseMessage(line)
            if (!msg) continue
            if (isAuthenticateFrame(msg)) {
              authenticate(_socket, client, msg.params?.token)
              continue
            }
            if (client === null || !client.authenticated) {
              // A v1 client's first frame is a request. It cannot be answered, and
              // the refusal names the command that replaces the daemon.
              refuseUnauthenticated(_socket, client, isRequest(msg) ? msg.id : undefined)
              return
            }
            if (isRequest(msg)) {
              // Not awaited: the answer goes out when the handler is done, and it
              // carries the request's id, so the client pairs them.
              void handleRequest(_socket, msg as DaemonRequest)
            }
          }
        },
        drain(_socket) {
          for (const client of clients.values()) {
            if (client.socket === _socket) {
              client.writer.flush()
              return
            }
          }
        },
        close(_socket) {
          for (const [id, client] of clients) {
            if (client.socket === _socket) {
              if (client.authTimer !== null) clearTimeout(client.authTimer)
              client.writer.close()
              clients.delete(id)
              logPtyEvent('info', `client disconnected: ${id}`)
              break
            }
          }
          resetIdleTimer()
        },
        error(_socket, err) {
          logPtyEvent('error', 'socket error', err)
        },
      },
    })
  } catch (error) {
    logPtyEvent('info', `another daemon owns ${socketPath}; exiting`, { error: String(error) })
    process.exit(0)
  }
}

void server
// The inode of the socket we serve. From here on it is the answer to "is the path
// at that name still mine" - the pid file is a note about it, and a note can be
// wrong.
try {
  servedIno = statSync(socketPath).ino
} catch {
  servedIno = null
}
// `Bun.listen` creates the socket with the process umask, which leaves it open to
// every local account. Restrict it now, and if that fails, remove what we just
// bound rather than serve a socket anybody can talk to. The token is written in the
// same block, before the event loop can accept a connection: a client never sees a
// live daemon without the file it needs.
try {
  lockDownSocket(socketPath)
  writeDaemonToken(daemonTokenPath(socketPath), daemonToken)
} catch (error) {
  logPtyEvent(
    'error',
    `refusing to serve an unsecured socket at ${socketPath}: ${
      error instanceof Error ? error.message : String(error)
    }`
  )
  if (pathIsMine()) {
    try {
      unlinkSync(socketPath)
    } catch {
      // Already gone, or not ours to remove.
    }
  }
  try {
    unlinkSync(daemonTokenPath(socketPath))
  } catch {
    // Never written, or already gone.
  }
  process.exit(1)
}
logPtyEvent('info', `daemon listening on ${socketPath}`)

/** Params as they arrive on the wire; each handler narrows what it needs. */
// Heartbeat check: remove stale clients, shutdown if all gone for 1h
setInterval(() => {
  const now = Date.now()
  for (const [id, client] of clients) {
    if (now - client.lastSeen > IDLE_TIMEOUT_MS) {
      logPtyEvent('info', `client ${id} timed out (no heartbeat for ${IDLE_TIMEOUT_MS}ms)`)
      try {
        client.socket.end()
      } catch {
        // The socket is already gone; removing the bookkeeping is the point.
      }
      clients.delete(id)
    }
  }
  // A daemon that was superseded retires. The path is taken, this daemon is
  // listening on an inode nobody can reach, and the machine would otherwise keep
  // both: the pid file names the daemon that owns the path now.
  if (
    clients.size === 0 &&
    now - lastActivity > IDLE_TIMEOUT_MS &&
    !manager.list().some((session) => session.status === 'running')
  ) {
    logPtyEvent('info', 'no clients and no sessions, shutting down')
    shutdown()
  }
}, HEARTBEAT_INTERVAL_MS)
/**
 * The retirement check, on its own clock.
 *
 * A daemon that lost the socket path to a successor is a daemon nobody can reach,
 * and it holds every session it owns. It has to notice on its own, and it cannot
 * wait an hour to do it - so this runs on seconds, not on the heartbeat.
 *
 * The path decides, not the pid file: the inode under the name is the ground
 * truth about who serves it. The pid file is kept in step with that, because a
 * restart reads it - and a restart that reads a pid that is not there kills
 * nothing and reports that it did.
 */
setInterval(() => {
  if (!pathIsMine()) {
    logPtyEvent('info', 'the socket path is no longer ours; retiring')
    shutdown()
    return
  }
  if (ownerPid() !== process.pid) {
    try {
      writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })
    } catch {
      // The file is not ours to write; the next tick tries again.
    }
  }
}, 2000)

// Signal handling
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

writeFileSync(pidFile, `${process.pid}\n`, { mode: 0o600 })

logPtyEvent('info', `daemon started (pid ${process.pid}, socket ${socketPath})`)

// Keep the process alive
resetIdleTimer()
