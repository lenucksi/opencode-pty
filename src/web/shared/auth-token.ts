/**
 * The capability token, in memory and nowhere else.
 *
 * The browser receives it in the pairing fragment, hands it to this module and
 * strips it from the address bar. It is deliberately not written to a cookie,
 * localStorage, sessionStorage or IndexedDB: a stored token is a token that
 * survives until it is revoked, and this one is minted per server start. A
 * reload without the fragment therefore asks to be paired again - which is the
 * honest state of a page that no longer holds a credential.
 */

import { TOKEN_PREFIX } from '../../shared/token.ts'
import { routes } from './routes.ts'

/**
 * Where the pairing survives a reload, and nowhere else.
 *
 * sessionStorage is per tab and dies with it: a reload keeps the page working, a
 * new tab starts unpaired, and nothing survives the browser. Without it every F5
 * would land on the pairing screen, which is a page nobody keeps open.
 */
const STORAGE_KEY = 'pty-token'

let token: string | null = null

function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    // Storage can be denied (a sandboxed iframe); memory-only then.
    return null
  }
}

/** Keep the token for this tab, so a reload does not need the fragment again. */
export function setAuthToken(next: string | null): void {
  token = next !== null && next.length > 0 ? next : null
  const store = tabStorage()
  if (store === null) return
  if (token === null) store.removeItem(STORAGE_KEY)
  else store.setItem(STORAGE_KEY, token)
}

export function getAuthToken(): string | null {
  return token
}

/** The token this tab was paired with, if any. */
export function storedToken(): string | null {
  return tabStorage()?.getItem(STORAGE_KEY) ?? null
}

/** The token out of a `#token=...` fragment, or null when there is none. */
export function parsePairingToken(hash: string): string | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash
  const value = new URLSearchParams(fragment).get('token')
  return value?.startsWith(TOKEN_PREFIX) ? value : null
}

/**
 * The one-shot ticket out of a `#pair=...` fragment, or null when there is none.
 *
 * A ticket is minted from the same bytes as a token (and carries the same prefix),
 * so it parses the same way. It is not a credential to keep: it is exchanged once,
 * immediately, for the token.
 */
export function parsePairTicket(hash: string): string | null {
  const fragment = hash.startsWith('#') ? hash.slice(1) : hash
  const value = new URLSearchParams(fragment).get('pair')
  return value?.startsWith(TOKEN_PREFIX) ? value : null
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Exchange a one-shot ticket for the server's capability token.
 *
 * `null` for every failure - used, expired, foreign or unreachable - because the
 * server answers them all the same way and the page must not guess which it was.
 * It follows the fragment convention: the ticket goes in the body, the token comes
 * back and is stored by the caller, and it is never put back in an address.
 */
export async function exchangePairTicket(
  ticket: string,
  fetcher: Fetcher = fetch
): Promise<string | null> {
  try {
    const response = await fetcher(routes.pair.path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ticket }),
    })
    if (!response.ok) return null
    const body = (await response.json()) as { token?: unknown }
    return typeof body.token === 'string' && body.token.startsWith(TOKEN_PREFIX) ? body.token : null
  } catch {
    return null
  }
}
