import React from 'react'
import ReactDOM from 'react-dom/client'
// Import the app stylesheet so Vite emits a content-hashed CSS asset (the
// xterm migration previously pulled in `@xterm/xterm/css/xterm.css`; ghostty-web
// has no stylesheet of its own).
import './index.css'
import { App } from './components/app.tsx'
import { ErrorBoundary } from './components/error-boundary.tsx'
import { PairingRequired } from './components/pairing-required.tsx'
import { getAuthToken, parsePairingToken, setAuthToken, storedToken } from '../shared/auth-token.ts'
import { PAIRING_REASON_SERVER_RESTARTED, takePairingReason } from '../shared/pairing-reason.ts'
import { initTheme } from './lib/theme.ts'

// Resolve light/dark before the first render so a light-mode user never sees a
// dark flash while React boots.
initTheme()

// Pair before the first render: the token arrives in the fragment, is kept in
// memory, and is stripped from the address bar so a copied URL does not carry
// it. A reload without the fragment lands on the pairing screen instead of a
// page whose every request would be a 401.
const fragment = window.location.hash
const pairingToken = parsePairingToken(fragment)
setAuthToken(pairingToken ?? storedToken())
if (pairingToken !== null) {
  window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
}

// Read here, once, and not in the page's render: the reason is consumed on read,
// and a component initializer runs twice under StrictMode.
const restarted = takePairingReason() === PAIRING_REASON_SERVER_RESTARTED

const rootElement = document.getElementById('root')
if (!rootElement) {
  throw new Error('Could not find root element')
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      {getAuthToken() === null ? (
        // A fragment that reaches the page did not carry a token: a usable one is
        // stripped above, and then this page is not rendered at all.
        <PairingRequired fragmentPresent={fragment !== ''} restarted={restarted} />
      ) : (
        <App />
      )}
    </ErrorBoundary>
  </React.StrictMode>
)
