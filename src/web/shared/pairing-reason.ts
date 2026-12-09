/**
 * Why a tab lost its token, carried across the reload that follows.
 *
 * A 401 clears the token and reloads into the pairing page, and without this the
 * page cannot tell "the server restarted and minted a new token" from "you opened
 * it without a link" - two states with different advice. The reason is one key in
 * this tab's sessionStorage, written immediately before the reload and read (and
 * cleared) once by the page. A storage-denied context loses the hint, and the
 * page falls back to the ordinary copy rather than failing.
 */

export const PAIRING_REASON_KEY = 'pty-pairing-reason'

/** The server answered 401 to a token this tab held: it restarted. */
export const PAIRING_REASON_SERVER_RESTARTED = 'server-restarted'

function tabStorage(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}

/** Record why the next page load will be unpaired. Best-effort: a reload matters more. */
export function rememberPairingReason(reason: string): void {
  try {
    tabStorage()?.setItem(PAIRING_REASON_KEY, reason)
  } catch {
    /* storage denied: the page just loses the hint */
  }
}

/** Read the reason once and clear it, so it cannot explain a later visit. */
export function takePairingReason(): string | null {
  const store = tabStorage()
  if (store === null) return null
  try {
    const value = store.getItem(PAIRING_REASON_KEY)
    store.removeItem(PAIRING_REASON_KEY)
    return value
  } catch {
    return null
  }
}
