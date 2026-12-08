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
