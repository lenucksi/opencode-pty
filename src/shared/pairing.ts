/**
 * The one public document a page can read before it holds a token.
 *
 * Why it exists: the shell is public (a browser navigation cannot send an
 * `Authorization` header), so an unpaired tab renders, and it needs to know
 * whether the server it is talking to is current, old, or not this product at
 * all. `/pairing` answers that with three facts.
 *
 * Why it is this small: it is unauthenticated, so it is readable by another
 * local user and by any page that guessed the port - exactly the situation that
 * made `/health` shrink to `{status, service, timestamp}`. Nothing that
 * identifies the instance belongs here: no pid, no uptime, no daemon generation,
 * no session ids or counts, no paths, no environment, and never the token.
 * A reader who needs those asks the authenticated `/api/server`.
 */

import type { BuildInfo } from './build-info.ts'

/** The marker that tells this document apart from another service's JSON. */
export const PAIRING_SERVICE = 'agentterm'

/** The document's own version, so a page can tell a shape it knows from one it does not. */
export const PAIRING_VERSION = 1

export interface PairingResponse {
  service: typeof PAIRING_SERVICE
  pairing: typeof PAIRING_VERSION
  /** The server's load-time build: version, commit, dirty. Nothing else travels. */
  build: BuildInfo
}

/**
 * Is this a pairing document this page understands?
 *
 * `pairing: 1` is required rather than "any number": a future document version is
 * a different shape, and pretending to read it would be a guess.
 */
export function isPairing(value: unknown): value is PairingResponse {
  if (!value || typeof value !== 'object') return false
  const document = value as { service?: unknown; pairing?: unknown; build?: unknown }
  if (document.service !== PAIRING_SERVICE || document.pairing !== PAIRING_VERSION) return false
  const build = document.build
  if (!build || typeof build !== 'object') return false
  const { version, commit, dirty } = build as Record<string, unknown>
  return (
    typeof version === 'string' &&
    (commit === null || typeof commit === 'string') &&
    typeof dirty === 'boolean'
  )
}
