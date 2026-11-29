import type { PTYSessionInfo, PTYStatus, SpawnOptions } from '../../plugin/pty/types'
import type { BuildInfo } from '../../shared/build-info.ts'

export type { BulkRemoveResult, RestoreSessionsResult } from '../../plugin/pty/types'
export type { HealthResponse, PTYSessionInfo, PTYStatus }

/** Readable titles for the OpenCode sessions that requested visible PTYs. */
export interface ParentSessionTitlesResponse {
  titles: Record<string, string>
}

export class CustomError extends Error {
  override name = 'CustomError'
  prettyPrintColor: string = Bun.inspect(this, { colors: true, depth: 10 })
  prettyPrintNoColor: string = Bun.stripANSI(this.prettyPrintColor)

  toJSON() {
    const obj: Record<string, unknown> = {}
    // Include all own properties, including non-enumerable ones like 'message' and 'stack'
    // prettyPrintColor and prettyPrintNoColor are now included automatically as strings
    Object.getOwnPropertyNames(this).forEach((key) => {
      obj[key] = (this as Record<string, unknown>)[key]
    })
    return obj
  }
}

export interface WSMessageClient {
  type: 'subscribe' | 'unsubscribe' | 'session_list' | 'spawn' | 'input' | 'readRaw' | 'resize'
}

export interface WSMessageClientSubscribeSession extends WSMessageClient {
  type: 'subscribe'
  sessionId: string
}

export interface WSMessageClientUnsubscribeSession extends WSMessageClient {
  type: 'unsubscribe'
  sessionId: string
}

export interface WSMessageClientSessionList extends WSMessageClient {
  type: 'session_list'
}

export interface WSMessageClientSpawnSession extends WSMessageClient, SpawnOptions {
  type: 'spawn'
  subscribe?: boolean
}

export interface WSMessageClientInput extends WSMessageClient {
  type: 'input'
  sessionId: string
  data: string
}

export interface WSMessageClientReadRaw extends WSMessageClient {
  type: 'readRaw'
  sessionId: string
}

export interface WSMessageClientResize extends WSMessageClient {
  type: 'resize'
  sessionId: string
  cols: number
  rows: number
}

export interface WSMessageServer {
  type:
    | 'subscribed'
    | 'unsubscribed'
    | 'raw_data'
    | 'readRawResponse'
    | 'session_list'
    | 'session_update'
    | 'session_removed'
    | 'notice'
    | 'error'
}

export interface WSMessageServerSubscribedSession extends WSMessageServer {
  type: 'subscribed'
  sessionId: string
}

export interface WSMessageServerUnsubscribedSession extends WSMessageServer {
  type: 'unsubscribed'
  sessionId: string
}

export interface WSMessageServerRawData extends WSMessageServer {
  type: 'raw_data'
  sessionId: string
  rawData: string
  /** Monotonic character offset of the first character in `rawData`. */
  offset: number
}

export interface WSMessageServerReadRawResponse extends WSMessageServer {
  type: 'readRawResponse'
  sessionId: string
  rawData: string
}

export interface WSMessageServerSessionList extends WSMessageServer {
  type: 'session_list'
  sessions: PTYSessionInfo[]
}

export interface WSMessageServerSessionUpdate extends WSMessageServer {
  type: 'session_update'
  session: PTYSessionInfo
}

/**
 * Emitted when a session is permanently removed (buffer freed and dropped from
 * the manager), e.g. when a human discards a finished session in the web UI.
 */
export interface WSMessageServerSessionRemoved extends WSMessageServer {
  type: 'session_removed'
  sessionId: string
}

/**
 * Something the reader should see, pushed to every connected page.
 *
 * The same notice the TUI half turns into a toast: a slash command's result, a
 * roll of the daemon. `origin` is the id of the action that caused it, so the
 * surface that started it can recognise its own and stay quiet - it already
 * showed the answer.
 */
export interface WSMessageServerNotice extends WSMessageServer {
  type: 'notice'
  message: string
  variant: 'info' | 'success' | 'warning' | 'error'
  origin?: string
}

export interface WSMessageServerError extends WSMessageServer {
  type: 'error'
  error: CustomError
}

interface HealthResponse {
  status: 'healthy'
  timestamp: string
  /** The daemon generation behind this server; shared with every instance of it. */
  generation: string
  pid: number
  uptime: number
  sessions: { total: number; active: number }
  websocket: { connections: number }
  memory?: { rss: number; heapUsed: number; heapTotal: number }
  responseTime?: number
}

/** `GET /api/server`: where the server is and which build it is. */
export interface ServerInfoResponse {
  build: BuildInfo
  generation: string
  uiUrl: string
  port: number
  sessions: { total: number; running: number; archived: number }
  persist: { enabled: boolean; retention: RetentionPolicyShape }
}

interface RetentionPolicyShape {
  maxSessions: number
  maxAgeDays: number
  maxBytesPerSession: number
}
