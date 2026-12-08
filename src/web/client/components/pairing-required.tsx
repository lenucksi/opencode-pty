/**
 * What a page shows when it has no token.
 *
 * A reload without the pairing fragment is the normal way to get here, and the
 * page cannot recover on its own: the token lives only in memory. The message
 * says how to get one instead of leaving a blank screen that looks broken.
 */
export function PairingRequired() {
  return (
    <div className="empty-state" data-testid="pairing-required">
      <h1>Pairing required</h1>
      <p>
        Open the pairing URL printed by <code>agentterm web</code> (or started by OpenCode). It
        carries the token in the fragment; a reload without it cannot authenticate.
      </p>
    </div>
  )
}
