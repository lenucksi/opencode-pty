import React from 'react'
import ReactDOM from 'react-dom/client'
// Import the app stylesheet so Vite emits a content-hashed CSS asset (the
// xterm migration previously pulled in `@xterm/xterm/css/xterm.css`; ghostty-web
// has no stylesheet of its own).
import './index.css'
import { App } from './components/app.tsx'
import { ErrorBoundary } from './components/error-boundary.tsx'
import { PairingRequired } from './components/pairing-required.tsx'
import {
  exchangePairTicket,
  getAuthToken,
  parsePairingToken,
  parsePairTicket,
  setAuthToken,
  storedToken,
} from '../shared/auth-token.ts'
import { PAIRING_REASON_SERVER_RESTARTED, takePairingReason } from '../shared/pairing-reason.ts'
import { initTheme } from './lib/theme.ts'

// Resolve light/dark before the first render so a light-mode user never sees a
// dark flash while React boots.
initTheme()

// The address as it arrived. Both credentials travel there and only there: a
// `#token=` from `agentterm web` or the `/pty web` command, a `#pair=` ticket from
// a surface that could not hand a header to a pane.
const fragment = window.location.hash

/** Strip the fragment, so a copied URL or a reload carries no credential at all. */
function stripFragment(): void {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
}

// Read here, once, and not in the page's render: the reason is consumed on read,
// and a component initializer runs twice under StrictMode.
const restarted = takePairingReason() === PAIRING_REASON_SERVER_RESTARTED

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Could not find root element')
}

const root = ReactDOM.createRoot(rootElement)

/**
 * Render the app, or the pairing page with the one situation that applies.
 *
 * `fragmentPresent` is only true when the address carried something this page
 * could not use - a token or ticket that parsed is stripped before this runs and
 * the tab is paired.
 */
function mount(fragmentPresent: boolean, ticketFailed: boolean): void {
  root.render(
    <React.StrictMode>
      <ErrorBoundary>
        {getAuthToken() === null ? (
          <PairingRequired
            fragmentPresent={fragmentPresent}
            ticketFailed={ticketFailed}
            restarted={restarted}
          />
        ) : (
          <App />
        )}
      </ErrorBoundary>
    </React.StrictMode>
  )
}

/**
 * Pair this tab before the first render.
 *
 * A token in the fragment is kept in memory and stripped, so a copied URL does not
 * carry it. A ticket is exchanged once for the token and then stripped too: the
 * ticket dies in the exchange, so the address bar never holds a credential that
 * outlives the load. A reload afterwards is an ordinary paired tab, because the
 * token is in this tab's sessionStorage.
 */
async function boot(): Promise<void> {
  const pairingToken = parsePairingToken(fragment)
  setAuthToken(pairingToken ?? storedToken())
  if (pairingToken !== null) {
    stripFragment()
    mount(false, false)
    return
  }

  const ticket = parsePairTicket(fragment)
  if (ticket === null) {
    mount(fragment !== '', false)
    return
  }

  const exchanged = await exchangePairTicket(ticket)
  stripFragment()
  // Null is every failure at once (used, expired, foreign, unreachable), and the
  // page says one thing for all of them.
  if (exchanged !== null) setAuthToken(exchanged)
  mount(false, exchanged === null)
}

void boot()
