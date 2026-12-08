/**
 * The one unauthenticated answer the web server gives.
 *
 * A liveness probe is what a reader uses to decide whether a published origin
 * is still a server rather than a stale note, so it has to be answerable without
 * the capability token. Everything that identifies the instance - pid, uptime,
 * session counts, websocket connections - moved to the authenticated
 * `/api/server`, where it cannot be read by another local user or a foreign
 * page that guessed the port.
 */

/** The marker that tells this shape apart from another service on a loopback port. */
export const HEALTH_SERVICE = 'agentterm'

export interface HealthResponse {
  status: 'healthy'
  service: typeof HEALTH_SERVICE
  timestamp: string
}

/**
 * Does this look like the PTY server's `/health` payload?
 *
 * Every published origin is only a hint about where to look, so a candidate is
 * confirmed by this shape. Something else can answer on a loopback port too:
 * CUPS owns `[::1]:631` on the machine this was built on and returns an HTML
 * error page there.
 *
 * `timestamp` is required because it was already in both the rich and the
 * minimal shape; old servers therefore still match, and a bare
 * `{"status":"healthy"}` from an unrelated service does not.
 */
export function isPtyHealth(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const health = value as { status?: unknown; timestamp?: unknown }
  return health.status === 'healthy' && typeof health.timestamp === 'string'
}
