/**
 * Who may talk to the web interface.
 *
 * The web interface's authentication is a per-server capability token (see
 * `shared/token.ts`); this module is the boundary that comes before it: who sent
 * this request, and which address did it reach us under.
 *
 * - **Bind**: only a loopback address unless `PTY_WEB_ALLOW_REMOTE=1` opts in.
 *   A wildcard or LAN bind is a deliberate act, and the warning says out loud
 *   that the token is the only thing behind it.
 * - **Host**: while bound to loopback, a request must arrive under a loopback
 *   name and our port. A LAN hostname that a DNS rebinding attack points at
 *   127.0.0.1 is refused here, before the handler runs.
 * - **Origin / Sec-Fetch-Site**: a browser says where it came from, and another
 *   site's page is refused. Requests without those headers - curl, the CLI, the
 *   tests - are not browsers and are allowed.
 *
 * The content-type of a mutating body is checked here too, because it is the same
 * question: did a browser send this the way our own page would?
 */

import { ErrorResponse } from './handlers/responses.ts'

/** Names that mean "this machine", including the spelled-out IPv6 loopback. */
const LOOPBACK_NAMES = new Set(['localhost', '::1', '0:0:0:0:0:0:0:1'])

/** Whether a hostname is a loopback address or the name for one. */
export function isLoopbackHostname(hostname: string): boolean {
  const name = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1')
  if (LOOPBACK_NAMES.has(name)) return true
  const parts = name.split('.')
  return (
    parts.length === 4 &&
    parts[0] === '127' &&
    parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)
  )
}

/** Whether the operator deliberately exposed the interface to the network. */
export function allowsRemoteBind(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PTY_WEB_ALLOW_REMOTE === '1'
}

/**
 * Refuse a bind the operator did not opt into.
 *
 * Throws instead of returning a boolean so a caller that forgets to check cannot
 * bind by accident; the message names the environment variable, because a refusal
 * nobody can act on is just an outage.
 */
export function assertLoopbackBind(hostname: string, allowRemote = allowsRemoteBind()): void {
  if (allowRemote || isLoopbackHostname(hostname)) return
  throw new Error(
    `refusing to bind the web interface to "${hostname}": it is not a loopback address, and its only authentication is a per-server token. Use 127.0.0.1, ::1 or localhost, or set PTY_WEB_ALLOW_REMOTE=1 to expose it deliberately.`
  )
}

interface Authority {
  /** `host[:port]`, normalised the way a URL normalises it. */
  readonly host: string
  readonly hostname: string
  readonly port: string
}

/** Parse a `Host` header or an `Origin` URL into its authority. */
function parseAuthority(value: string): Authority | null {
  try {
    const url = new URL(value.includes('://') ? value : `http://${value}`)
    return { host: url.host, hostname: url.hostname.toLowerCase(), port: url.port }
  } catch {
    return null
  }
}

/**
 * Refuse a request that did not come from our own page, or did not arrive under
 * an address this server answers on. `boundUrl` is the server's actual address
 * (`server.url`), not the requested one.
 */
export function guardRequest(request: Request, boundUrl: URL): Response | null {
  const fetchSite = request.headers.get('sec-fetch-site')
  if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
    return new ErrorResponse(
      `Cross-site requests are not accepted (${fetchSite}); the web interface answers only its own pages.`,
      403
    )
  }

  const hostHeader = request.headers.get('host')
  const boundIsLoopback = isLoopbackHostname(boundUrl.hostname)
  if (boundIsLoopback && hostHeader !== null) {
    const host = parseAuthority(hostHeader)
    if (host === null || !isLoopbackHostname(host.hostname) || host.port !== boundUrl.port) {
      return new ErrorResponse(
        `The web interface answers only on its loopback address, not "${hostHeader}".`,
        403
      )
    }
  }

  const origin = request.headers.get('origin')
  if (origin !== null) {
    const expected = hostHeader === null ? boundUrl.host : parseAuthority(hostHeader)?.host
    const sent = parseAuthority(origin)
    if (expected === null || sent === null || sent.host !== expected) {
      return new ErrorResponse(
        `Origin "${origin}" is not this page's origin (${expected ?? 'unknown'}).`,
        403
      )
    }
  }

  return null
}

/**
 * The body of a mutation has to say it is JSON.
 *
 * A cross-site `<form>` can post a simple request (text/plain, form-urlencoded)
 * without asking the browser first, but it cannot set `application/json`
 * without a preflight. Refusing anything else blocks that path before the body is
 * parsed. The charset parameter is tolerated.
 */
export function requireJsonContentType(request: Request): Response | null {
  const contentType = request.headers.get('content-type')
  const mediaType = contentType?.split(';')[0]?.trim().toLowerCase() ?? ''
  if (mediaType === 'application/json') return null
  return new ErrorResponse(
    `Content-Type ${JSON.stringify(contentType)} is not accepted; this endpoint takes application/json.`,
    415
  )
}
