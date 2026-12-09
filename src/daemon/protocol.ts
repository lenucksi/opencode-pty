/**
 * Wire protocol for the opencode-pty daemon.
 *
 * Newline-delimited JSON over a Unix socket. Each message is one JSON object
 * on one line. Requests carry an `id`; responses echo it. Push notifications
 * from the daemon have no `id`.
 *
 * Request:  {"id":1,"method":"spawn","params":{"command":"bun","args":["run","dev"]}}
 * Response: {"id":1,"result":{"id":"pty_a1b2c3d4","cols":240,"rows":80}}
 * Error:    {"id":1,"error":"command not found"}
 * Push:     {"method":"raw_data","params":{"id":"pty_a1b2c3d4","data":"...","offset":1234}}
 * Push:     {"method":"session_update","params":{"id":"pty_a1b2c3d4","status":"exited","exitCode":0}}
 *
 * Since protocol 2 the first frame on every connection is the handshake, which
 * carries the capability token from the 0600 file beside the socket:
 * Auth:     {"method":"authenticate","params":{"token":"pty_..."}}
 * Accepted: {"method":"authenticated"}
 * Refused:  {"error":"unauthenticated: ..."} and the daemon closes the connection.
 */

/**
 * The version of the wire protocol.
 *
 * The daemon and the plugin are two processes that can be different builds: the
 * daemon outlives the host, and a new plugin can talk to an old daemon. The
 * version is what tells them apart - a client that meets a daemon of another
 * version says so, instead of discovering it as a missing method.
 *
 * It goes up when the protocol changes in a way an old peer cannot survive.
 *
 * Version 2 added the `authenticate` handshake: a v2 daemon refuses the first
 * request of a v1 client, so the two cannot simply talk past each other. The
 * client keeps working against a v1 daemon (a missing token file means "no
 * handshake"), which is what keeps an upgrade from ending every session.
 *
 * ADDING A METHOD DOES NOT RAISE THIS. An old daemon answers `unknown method: <name>`,
 * the caller decides what that means, and nothing already working breaks - so
 * `web_ticket` (the daemon-side pairing ticket) left the version alone. What a
 * missing method cannot do is work: the call that needs it turns the answer into an
 * actionable failure naming `agentterm-admin daemon restart`, rather than reading it
 * as "no ticket". A bump is for a change the old peer cannot survive.
 */
export const PROTOCOL_VERSION = 2

/** The frame a v2 client sends before any request. */
export const AUTHENTICATE_METHOD = 'authenticate'
/** The daemon's answer to an accepted handshake; no id, because the frame has none. */
export const AUTHENTICATED_METHOD = 'authenticated'

/**
 * How long a connection may stay unauthenticated before the daemon closes it.
 *
 * One local frame needs no wait at all; the budget is slack for a slow peer, not
 * a window to think in.
 */
export const AUTH_BUDGET_MS = 2000

/** The one command that replaces a daemon, whatever the mismatch is. */
export const DAEMON_RESTART_COMMAND = 'agentterm-admin daemon restart'

export interface DaemonRequest {
  id: number
  method: string
  params?: Record<string, unknown>
}
export interface DaemonResponse {
  id: number
  result?: unknown
  error?: string
}

export interface DaemonPush {
  method: string
  params?: Record<string, unknown>
}

/** A frame with no id at all: an accepted handshake, or the refusal of one. */
export interface DaemonAnonymousFrame {
  method?: string
  error?: string
}

export type DaemonMessage = DaemonRequest | DaemonResponse | DaemonPush | DaemonAnonymousFrame

/** A handshake frame, as the daemon and the client both read it. */
export interface AuthenticateFrame {
  method: typeof AUTHENTICATE_METHOD
  params?: { token?: unknown }
}

/**
 * What an operator reads when a request arrived without the handshake.
 *
 * It is the message an old client sees against a new daemon, so it names the one
 * command that ends the mismatch instead of only refusing.
 */
export function unauthenticatedMessage(): string {
  return `unauthenticated: this daemon requires the capability token before any request; if this client predates the handshake, run "${DAEMON_RESTART_COMMAND}"`
}

/** What the log says when the two peers speak different protocol versions. */
export function protocolMismatchMessage(daemonVersion: number, clientVersion: number): string {
  return `the daemon speaks protocol version ${daemonVersion}, this client speaks ${clientVersion}; run "${DAEMON_RESTART_COMMAND}" to replace the daemon`
}

export function encodeMessage(msg: DaemonMessage): string {
  return `${JSON.stringify(msg)}\n`
}

export function parseMessage(line: string): DaemonMessage | null {
  try {
    const parsed = JSON.parse(line)
    if (typeof parsed !== 'object' || parsed === null) return null
    return parsed as DaemonMessage
  } catch {
    return null
  }
}

export function isRequest(msg: DaemonMessage): msg is DaemonRequest {
  return 'id' in msg && 'method' in msg
}

export function isResponse(msg: DaemonMessage): msg is DaemonResponse {
  return 'id' in msg && ('result' in msg || 'error' in msg) && !('method' in msg)
}

export function isPush(msg: DaemonMessage): msg is DaemonPush {
  return 'method' in msg && !('id' in msg)
}

/** The handshake frame, which is a push because it carries no id. */
export function isAuthenticateFrame(msg: DaemonMessage): msg is DaemonMessage & AuthenticateFrame {
  return 'method' in msg && !('id' in msg) && msg.method === AUTHENTICATE_METHOD
}
