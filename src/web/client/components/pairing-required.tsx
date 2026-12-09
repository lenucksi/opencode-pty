import { useEffect, useState } from 'react'
import { describeBuild } from '../../../shared/build-info.ts'
import { BRAND_CLAIM, BRAND_NAME } from '../../../shared/brand.ts'
import { README_URL } from '../../shared/usage-docs.ts'
import {
  buildMismatch,
  PAIRING_COPY,
  type PairingProbe,
  probePairing,
  selectPairingState,
  serverLine,
  UNPROBED_PAIRING,
} from '../lib/pairing-state.ts'
import { BrandMark } from './brand-mark.tsx'

/**
 * The page an unpaired tab lands on.
 *
 * A reload without the pairing fragment is the normal way to get here, and the
 * page cannot recover on its own: the token lives only in this tab's memory. It
 * used to be one line saying that. It is now the first screen a reader sees of
 * this product, so it carries the brand, states which situation it is in, and
 * lists the surfaces that hand out a token - one of which the reader is already
 * using. The mark stays `aria-hidden`; the claim under the wordmark is text.
 *
 * The state table and the copy live in `lib/pairing-state.ts`, which is what the
 * unit test asserts; this file is the layout and the one probe.
 */

interface PairingRequiredProps {
  /** A fragment was in the address at load; `main.tsx` strips it when it holds a credential. */
  fragmentPresent: boolean
  /** The fragment carried a `#pair=` ticket and the exchange for the token failed. */
  ticketFailed: boolean
  /** The last token this tab held was refused, and the reload carried that reason here. */
  restarted: boolean
}

export function PairingRequired({
  fragmentPresent,
  ticketFailed,
  restarted,
}: PairingRequiredProps) {
  const [probe, setProbe] = useState<PairingProbe>({
    ...UNPROBED_PAIRING,
    fragmentPresent,
    ticketFailed,
    restarted,
  })

  useEffect(() => {
    let live = true
    // The probe is about the server; whether a ticket was refused is what this page
    // already knows, so it is put back after the probe rather than asked again.
    void probePairing(fragmentPresent, restarted).then((next) => {
      if (live) setProbe({ ...next, ticketFailed })
    })
    return () => {
      live = false
    }
  }, [fragmentPresent, restarted, ticketFailed])

  const state = selectPairingState(probe)
  const copy = PAIRING_COPY[state]

  // The bundle's own stamp, baked in at build time. `null` under `build:dev`, and
  // then the page says "unknown" and makes no comparison at all.
  const pageBuild = __AGENTTERM_BUILD__
  const mismatch = buildMismatch(pageBuild, probe.serverBuild)

  return (
    <div className="pairing" data-testid="pairing-required">
      <div className="pairing-column">
        <header className="pairing-brand">
          <BrandMark size={28} />
          <span className="pairing-brand-text">
            <span className="pairing-wordmark">{BRAND_NAME}</span>
            <span className="pairing-claim">{BRAND_CLAIM}</span>
          </span>
        </header>

        <div className="pairing-intro">
          <h1 className="pairing-title">{copy.title}</h1>
          <p className="pairing-lead">{copy.lead}</p>
          {state === 'predates-pairing' && (
            <p className="pairing-lead">
              <a className="pairing-link" href="/">
                Open the interface
              </a>{' '}
              — this build does not ask for a token.
            </p>
          )}
        </div>

        <section className="pairing-section">
          <h2 className="pairing-section-title">What this page can see</h2>
          <dl className="pairing-facts">
            <dt>Server</dt>
            <dd>{serverLine(probe)}</dd>
            <dt>This page</dt>
            <dd>{copy.page}</dd>
            <dt>Verdict</dt>
            <dd>{copy.verdict}</dd>
          </dl>
        </section>

        <section className="pairing-section">
          <h2 className="pairing-section-title">Open it from the surface you started</h2>
          <ul className="pairing-list">
            <li>
              <span className="pairing-surface">OpenCode</span>{' '}
              <code className="pairing-command">/pty</code> lists what it can do; its web subcommand
              opens this server and pairs the tab. The list is in <code>docs/web-ui.md</code>.
            </li>
            <li>
              <span className="pairing-surface">Terminal</span>{' '}
              <code className="pairing-command">agentterm web</code> prints the pairing link once.
              Open that link, not the bare address — the token travels in its fragment.
            </li>
            <li>
              <span className="pairing-surface">MCP client</span>{' '}
              <code className="pairing-command">pty_webui</code> reports the origin only, because a
              transcript is not a place for a credential. Take it to{' '}
              <code className="pairing-command">agentterm web</code> for a link.
            </li>
            <li>
              <span className="pairing-surface">Desktop app</span>{' '}
              <code className="pairing-command">View ▸ Open PTY sessions</code>.
            </li>
          </ul>
        </section>

        <section className="pairing-section">
          <h2 className="pairing-section-title">If that does not work</h2>
          <ul className="pairing-list">
            <li>
              <code className="pairing-command">agentterm-admin daemon status</code> says whether a
              daemon, and a server behind it, are up.
            </li>
            <li>
              <code className="pairing-command">agentterm-admin doctor</code> names a stale origin
              record and a port another instance already holds.
            </li>
            <li>
              <code className="pairing-command">agentterm-admin daemon restart</code> mints a new
              token — every link handed out before it stops working.
            </li>
          </ul>
        </section>

        <footer className="pairing-footer">
          <span className="pairing-build">
            {pageBuild === null ? 'build unknown' : `page ${describeBuild(pageBuild)}`}
          </span>
          {mismatch !== null && <span className="pairing-build-note">{mismatch}</span>}
          <span className="pairing-footer-sep" aria-hidden="true">
            ·
          </span>
          <a href={README_URL}>Docs</a>
          <span className="pairing-footer-sep" aria-hidden="true">
            ·
          </span>
          <span>MIT</span>
        </footer>
      </div>
    </div>
  )
}
