// Type-safe API client for making HTTP requests with compile-time validation
// Uses the structured routes to ensure correct methods and parameters

import type {
  BulkRemoveResult,
  HealthResponse,
  ParentSessionTitlesResponse,
  PTYSessionInfo,
  RestoreSessionsResult,
  ServerInfoResponse,
} from './types.ts'
import { routes } from './routes'
import type { LicensesResponse } from './licenses.ts'
import type { UsageDocsResponse } from './usage-docs.ts'
import type { OutputFilterMode } from '../../plugin/pty/filter-mode.ts'
import { getAuthToken, setAuthToken } from './auth-token.ts'
import { PAIRING_REASON_SERVER_RESTARTED, rememberPairingReason } from './pairing-reason.ts'

/** What a roll of the daemon answered. */
export interface DaemonRestartResponse {
  readonly oldPid: number
  readonly newPid: number
  readonly restarted: boolean
}

/** The process-local output-filter mode. */
export interface OutputFilteringResponse {
  readonly mode: OutputFilterMode
}

/** A single-use WebSocket ticket; the token itself never goes in a WS URL. */
export interface WsTicketResponse {
  readonly ticket: string
  readonly expiresInMs: number
}
// Extract path parameters from route pattern at compile time
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- infer _ is intentional for type pattern matching
type ExtractParams<T extends string> = T extends `${infer _}:${infer Param}/${infer Rest}`
  ? { [K in Param | keyof ExtractParams<Rest>]: string | number }
  : // eslint-disable-next-line @typescript-eslint/no-unused-vars -- infer _ is intentional for type pattern matching
    T extends `${infer _}:${infer Param}`
    ? { [K in Param]: string | number }
    : Record<string, never>

// Get allowed methods for a route
type AllowedMethods<T> = T extends { methods: readonly string[] } ? T['methods'][number] : never

// Type-safe fetch options
type ApiFetchOptions<
  Route extends { path: string; methods: readonly string[] },
  Method extends AllowedMethods<Route>,
> = {
  method: Method
  params?: ExtractParams<Route['path']>
  body?: Method extends 'POST' | 'PUT' ? unknown : never
  baseUrl?: string
  query?: Record<string, string | number | undefined>
}

// Build URL by replacing path parameters
function buildUrl(path: string, params?: Record<string, string | number>): string {
  if (!params) return path

  let result = path
  for (const [key, value] of Object.entries(params)) {
    result = result.replace(`:${key}`, String(value))
  }
  return result
}

// Type-safe fetch function
export async function apiFetch<
  Route extends { path: string; methods: readonly string[] },
  Method extends AllowedMethods<Route>,
>(route: Route, options: ApiFetchOptions<Route, Method>): Promise<Response> {
  const baseUrl = options.baseUrl || `${location.protocol}//${location.host}`
  let url = baseUrl + buildUrl(route.path, options.params)

  if (options.query) {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(options.query)) {
      if (value !== undefined) {
        search.set(key, String(value))
      }
    }
    const queryString = search.toString()
    if (queryString) {
      url += `?${queryString}`
    }
  }

  const token = getAuthToken()
  const fetchOptions: RequestInit = {
    method: options.method,
    headers: {
      'Content-Type': 'application/json',
      ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
    },
  }

  if (options.body && (options.method === 'POST' || options.method === 'PUT')) {
    fetchOptions.body = JSON.stringify(options.body)
  }

  return fetch(url, fetchOptions)
}

// Type-safe JSON fetch with response parsing
export async function apiFetchJson<
  Route extends { path: string; methods: readonly string[] },
  Method extends AllowedMethods<Route>,
  T = unknown,
>(route: Route, options: ApiFetchOptions<Route, Method>): Promise<T> {
  const response = await apiFetch(route, options)
  if (response.status === 401 && typeof window !== 'undefined' && getAuthToken() !== null) {
    // The server minted a new token (it restarted). Keeping the stale one would
    // leave a page whose every request fails; pairing again is the only way back.
    // The reason survives the reload so the pairing page can say *why* it is
    // asking, instead of reading like a visit that never had a token.
    rememberPairingReason(PAIRING_REASON_SERVER_RESTARTED)
    setAuthToken(null)
    window.location.reload()
  }
  if (!response.ok) {
    throw new Error(`API error: ${response.status} ${response.statusText}`)
  }
  return response.json() as Promise<T>
}

/**
 * One function per route family, each closing over the base url.
 *
 * Split out of a single factory because the whole client read as one 130-line
 * function: adding a method meant finding the right nesting level in it, and the
 * families have nothing to say to each other.
 */
function sessionsApi(baseUrl: string) {
  return {
    list: () =>
      apiFetchJson<typeof routes.sessions, 'GET', PTYSessionInfo[]>(routes.sessions, {
        method: 'GET',
        baseUrl,
      }),

    create: (body: {
      command: string
      args?: string[]
      description?: string
      workdir?: string
      timeoutSeconds?: number
    }) =>
      apiFetchJson<typeof routes.sessions, 'POST', PTYSessionInfo>(routes.sessions, {
        method: 'POST',
        body,
        baseUrl,
      }),

    clear: () =>
      apiFetchJson<typeof routes.sessions, 'DELETE', { success: boolean }>(routes.sessions, {
        method: 'DELETE',
        baseUrl,
      }),

    /**
     * Remove exactly these sessions, in one round trip.
     *
     * One request rather than one per id because the interesting case is two
     * hundred finished sessions, and two hundred requests is a spinner and a slow
     * server for no reason.
     */
    bulkRemove: (body: { ids: string[] }) =>
      apiFetchJson<typeof routes.sessions.bulk, 'POST', BulkRemoveResult>(routes.sessions.bulk, {
        method: 'POST',
        body,
        baseUrl,
      }),

    /** Undo a `bulkRemove`. Only ids reported as `removed` can come back. */
    restore: (body: { ids: string[] }) =>
      apiFetchJson<typeof routes.sessions.restore, 'POST', RestoreSessionsResult>(
        routes.sessions.restore,
        { method: 'POST', body, baseUrl }
      ),
  } as const
}

function sessionApi(baseUrl: string) {
  return {
    get: (params: { id: string }) =>
      apiFetchJson<typeof routes.session, 'GET', PTYSessionInfo>(routes.session, {
        method: 'GET',
        params,
        baseUrl,
      }),

    kill: (params: { id: string }) =>
      apiFetchJson<typeof routes.session, 'DELETE', { success: boolean }>(routes.session, {
        method: 'DELETE',
        params,
        baseUrl,
      }),

    input: (params: { id: string }, body: { data: string }) =>
      apiFetchJson<typeof routes.session.input, 'POST', { success: boolean }>(
        routes.session.input,
        { method: 'POST', params, body, baseUrl }
      ),

    cleanup: (params: { id: string }) =>
      apiFetchJson<typeof routes.session.cleanup, 'DELETE', { success: boolean }>(
        routes.session.cleanup,
        { method: 'DELETE', params, baseUrl }
      ),

    buffer: {
      raw: (params: { id: string; since?: number }) =>
        apiFetchJson<
          typeof routes.session.buffer.raw,
          'GET',
          { raw: string; byteLength: number; offset: number }
        >(routes.session.buffer.raw, {
          method: 'GET',
          params: { id: params.id },
          ...(params.since !== undefined ? { query: { since: params.since } } : {}),
          baseUrl,
        }),

      plain: (params: { id: string }) =>
        apiFetchJson<
          typeof routes.session.buffer.plain,
          'GET',
          { plain: string; byteLength: number }
        >(routes.session.buffer.plain, { method: 'GET', params, baseUrl }),
    },
  } as const
}

// Factory function to create API client with fixed baseUrl (for tests)
export function createApiClient(baseUrl: string) {
  return {
    sessions: sessionsApi(baseUrl),

    parentSessions: {
      list: () =>
        apiFetchJson<typeof routes.parentSessions, 'GET', ParentSessionTitlesResponse>(
          routes.parentSessions,
          {
            method: 'GET',
            baseUrl,
          }
        ),
    },

    session: sessionApi(baseUrl),

    health: () =>
      apiFetchJson<typeof routes.health, 'GET', HealthResponse>(routes.health, {
        method: 'GET',
        baseUrl,
      }),

    server: () =>
      apiFetchJson<typeof routes.server, 'GET', ServerInfoResponse>(routes.server, {
        method: 'GET',
        baseUrl,
      }),

    /** Exchange the token for one single-use WebSocket ticket. */
    wsTicket: () =>
      apiFetchJson<typeof routes.wsTicket, 'POST', WsTicketResponse>(routes.wsTicket, {
        method: 'POST',
        baseUrl,
      }),

    docs: () =>
      apiFetchJson<typeof routes.docs, 'GET', UsageDocsResponse>(routes.docs, {
        method: 'GET',
        baseUrl,
      }),

    /** Third-party notices, generated from the lockfile at build time. */
    licenses: () =>
      apiFetchJson<typeof routes.licenses, 'GET', LicensesResponse>(routes.licenses, {
        method: 'GET',
        baseUrl,
      }),

    /**
     * How `| head`/`| tail` in a spawned command is treated.
     *
     * The value is process state, not a stored preference: `set` decides what the
     * next spawn does in the process that owns the tools, and a restart puts the
     * plugin's `outputFiltering` option back in its place.
     */
    outputFiltering: {
      get: () =>
        apiFetchJson<typeof routes.outputFiltering, 'GET', OutputFilteringResponse>(
          routes.outputFiltering,
          { method: 'GET', baseUrl }
        ),

      set: (mode: OutputFilterMode) =>
        apiFetchJson<typeof routes.outputFiltering, 'PUT', OutputFilteringResponse>(
          routes.outputFiltering,
          { method: 'PUT', body: { mode }, baseUrl }
        ),
    },

    /**
     * Roll the daemon.
     *
     * The daemon is machine state that every opencode instance on the machine
     * shares, so the roll ends every session it owns - the PTY masters belong to
     * that process. The answer says which pids were involved.
     *
     * `actionId` is the caller's own mark: the roll is announced to every surface,
     * and the one that started it recognises its own mark and stays quiet, because
     * it shows the answer itself.
     */
    daemon: {
      restart: (actionId?: string) =>
        apiFetchJson<typeof routes.daemon, 'POST', DaemonRestartResponse>(routes.daemon, {
          method: 'POST',
          baseUrl,
          ...(actionId === undefined ? {} : { body: { actionId } }),
        }),
    },
  } as const
}

// Convenience API for browser use (auto-detects baseUrl from location)
export const api = createApiClient('')
