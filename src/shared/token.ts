/**
 * The capability token that guards the web API.
 *
 * A token is 32 random bytes, base64url encoded with a `pty_` prefix so a
 * reader can recognise one in a log or a pasted URL. Possession is equivalent
 * to command execution as the daemon user, which is why it is compared through
 * SHA-256 digests with `timingSafeEqual`: hashing first makes every comparison
 * the same length, so neither the length nor a matching prefix leaks.
 *
 * It protects against other local users, other hosts and foreign web origins.
 * It does NOT protect against same-UID processes (which can read the 0600 origin
 * record) or root.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

export const TOKEN_PREFIX = 'pty_'

/** 32 bytes for new tokens; a prefix that says what this string is. */
export function mintToken(): string {
  return TOKEN_PREFIX + randomBytes(32).toString('base64url')
}

/** The digest compared by `tokenMatches`; the token itself is never stored here. */
export function hashToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

/**
 * Whether a presented token is the expected one.
 *
 * Both sides are hashed, so `timingSafeEqual` never sees unequal lengths (it
 * throws on those) and the comparison reveals neither length nor prefix.
 */
export function tokenMatches(presented: string | null, expectedHash: Buffer): boolean {
  if (presented === null || presented.length === 0) return false
  const actual = hashToken(presented)
  return actual.length === expectedHash.length && timingSafeEqual(actual, expectedHash)
}

/** The token out of an `Authorization: Bearer <token>` header, or null. */
export function bearerToken(header: string | null): string | null {
  if (header === null) return null
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header.trim())
  return match?.[1] ?? null
}

/** How long a WebSocket ticket stays valid. */
export const TICKET_TTL_MS = 30_000

/**
 * Single-use tickets for WebSocket upgrades.
 *
 * The long-lived token must not travel in a WebSocket URL - a proxy log or a
 * browser history would keep it - so a client exchanges it for a ticket over an
 * authenticated POST and puts only the ticket in the URL. A ticket is consumed
 * by the first upgrade that presents it, even if it has expired, so replay
 * cannot succeed.
 */
export class TicketStore {
  private readonly tickets = new Map<string, number>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  mint(ttlMs: number = TICKET_TTL_MS): string {
    this.prune()
    const ticket = mintToken()
    this.tickets.set(ticket, this.now() + ttlMs)
    return ticket
  }

  /** True once for a fresh ticket; false for missing, expired or already used. */
  consume(ticket: string | null): boolean {
    if (ticket === null || ticket.length === 0) return false
    const expiresAt = this.tickets.get(ticket)
    this.tickets.delete(ticket)
    return expiresAt !== undefined && expiresAt > this.now()
  }

  private prune(): void {
    const now = this.now()
    for (const [ticket, expiresAt] of this.tickets) {
      if (expiresAt <= now) this.tickets.delete(ticket)
    }
  }
}
