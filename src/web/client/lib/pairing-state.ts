/**
 * What the pairing page says, and how it decides which of its states to say it in.
 *
 * The page renders one state synchronously - the ordinary "pairing required",
 * because that is true of every tab that got here without a token - and then
 * enriches it once, from a single probe of the server. No polling and no retry:
 * the answer cannot improve on its own, and a page that keeps asking is a page
 * that never settles.
 *
 * The state is a pure function of the probe (`selectPairingState`) so the whole
 * table can be asserted without a DOM, and the copy lives beside it so a test can
 * fail when a state loses its verdict.
 */

import { isPtyHealth } from '../../../shared/health.ts'
import { type BuildInfo, describeBuild } from '../../../shared/build-info.ts'
import { isPairing } from '../../../shared/pairing.ts'
import { routes } from '../../shared/routes.ts'

export type PairingState =
  | 'pairing-required'
  | 'incomplete-link'
  | 'ticket-rejected'
  | 'server-restarted'
  | 'predates-pairing'
  | 'older-page'
  | 'no-build'

/**
 * What the page learned about the server it is talking to.
 *
 * `null` means "not answered yet" rather than "no", which is what lets the first
 * synchronous render pick the default state instead of accusing the server of
 * being something it has not been asked about yet.
 */
export interface PairingProbe {
  /**
   * The address carried a fragment at load.
   *
   * `main.tsx` strips the fragment when it carries a usable token, and a usable
   * token means this page never renders - so a fragment here is one that did not
   * parse, e.g. a link truncated by a chat client.
   */
  fragmentPresent: boolean
  /**
   * A `#pair=` ticket was in the fragment and the exchange for the token failed.
   *
   * The one answer for a used, expired, malformed or foreign ticket: the page
   * cannot tell them apart, and neither can this flag.
   */
  ticketFailed: boolean
  /** The tab held a token the server refused and the reload carried that reason here. */
  restarted: boolean
  /** `true` when `/pairing` answered a pairing document, `false` when it did not. */
  pairing: boolean | null
  /** `true` when `/health` answered this product's liveness shape. */
  health: boolean | null
  /** Status of `/api/server` sent with no Authorization header; `null` when it did not answer. */
  serverInfoStatus: number | null
  /** The build the server reports on `/pairing`, for the footer. */
  serverBuild: BuildInfo | null
}

/** The probe before anything has been asked. */
export const UNPROBED_PAIRING: PairingProbe = {
  fragmentPresent: false,
  ticketFailed: false,
  restarted: false,
  pairing: null,
  health: null,
  serverInfoStatus: null,
  serverBuild: null,
}

/**
 * Which state to show.
 *
 * The order is the contract, and three positions are load-bearing: a rejected
 * ticket is known before any request (the page just tried to use it) and outranks
 * everything, an unusable fragment is likewise known before any request, and the
 * tokenless check comes before the health shape, because a build old enough to
 * answer `/api/server` without a header also has no `/pairing` route.
 */
export function selectPairingState(probe: PairingProbe): PairingState {
  if (probe.ticketFailed) return 'ticket-rejected'
  if (probe.fragmentPresent) return 'incomplete-link'
  if (probe.restarted) return 'server-restarted'
  if (probe.pairing !== false) return 'pairing-required'
  if (probe.serverInfoStatus === 200) return 'predates-pairing'
  if (probe.health === true) return 'older-page'
  return 'no-build'
}

export interface PairingCopy {
  /** The page's only `<h1>`: the state itself, in words. */
  title: string
  /** One short paragraph: what this state means, in plain language. */
  lead: string
  /** "This page" in the fact table. */
  page: string
  /** "Verdict" in the fact table - always words, never colour alone. */
  verdict: string
}

export const PAIRING_COPY: Record<PairingState, PairingCopy> = {
  'pairing-required': {
    title: 'Pairing required',
    lead: 'This page drives the PTY sessions on this machine, and it authenticates with a token that travels in a pairing link. A reload without that link leaves this tab holding none.',
    page: 'no token held',
    verdict: 'pair this tab from the surface you started',
  },
  'incomplete-link': {
    title: 'That pairing link is incomplete',
    lead: 'The address carries a fragment but no credential this server can use. A pairing link ends in #token=… or #pair=…, and the part after the # is what pairs the tab; a copy that lost it pairs nothing.',
    page: 'a fragment without a credential',
    verdict: 'ask for the link again',
  },
  'ticket-rejected': {
    title: 'That pairing ticket did not work',
    lead: 'This tab was opened with a one-shot pairing ticket, and this server did not accept it. A ticket is good for one exchange, within 30 seconds, on the server that minted it — so a used, an expired and a foreign link all look like this. Open the link the surface just gave you.',
    page: 'a ticket the server refused',
    verdict: 'ask the surface for a fresh link',
  },
  'server-restarted': {
    title: 'The server restarted',
    lead: 'This tab held a token the server no longer accepts. A restart mints a new token, so the old link is dead by design, not because anything is misconfigured.',
    page: 'a token the server refused',
    verdict: 'the token changed, not your setup',
  },
  'predates-pairing': {
    title: 'This server predates pairing',
    lead: 'It answers without a token, so it is an older build with no pairing step at all. Nothing is broken and there is nothing to pair.',
    page: 'no token needed',
    verdict: 'open the interface directly',
  },
  'older-page': {
    title: 'This server is older than this page',
    lead: 'This page asks the server for its pairing document (GET /pairing) and gets none. The page was probably served by a newer build than the server now listening on this port.',
    page: 'a newer bundle than the server',
    verdict: 'restart the daemon to match this page',
  },
  'no-build': {
    title: 'Pairing required',
    lead: 'This server does not report its build, so this page cannot say which build it is talking to. The pairing link is still printed by the surface you started this server from.',
    page: 'no token held',
    verdict: 'pair this tab from the surface you started',
  },
}

/** The "Server" row: only what the probe actually proved. */
export function serverLine(probe: PairingProbe): string {
  if (probe.pairing === true) {
    return probe.serverBuild === null
      ? 'agentterm, answering'
      : `agentterm ${describeBuild(probe.serverBuild)}`
  }
  if (probe.pairing === null) return 'not asked yet'
  if (probe.serverInfoStatus === 200) return 'a build without tokens'
  if (probe.health === true) return 'agentterm, without a pairing route'
  return 'not reporting its build'
}

/**
 * When the page and the server were built from different commits, say so.
 *
 * With no stamp in the bundle (`build:dev`) there is nothing to compare and this
 * returns null: a page that guessed would send someone looking for a commit that
 * does not exist.
 */
export function buildMismatch(page: BuildInfo | null, server: BuildInfo | null): string | null {
  if (page === null || server === null) return null
  if (page.version === server.version && page.commit === server.commit) return null
  return 'this page and the server are from different builds'
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>

async function readJson(fetcher: Fetcher, path: string): Promise<unknown> {
  try {
    const response = await fetcher(path, { headers: { accept: 'application/json' } })
    // A missing route is not an error: an older server answers HTML, or redirects
    // to `/`, and both mean "no pairing document" rather than "network is down".
    if (!response.ok) return null
    return (await response.json()) as unknown
  } catch {
    return null
  }
}

async function statusOf(fetcher: Fetcher, path: string): Promise<number | null> {
  try {
    return (await fetcher(path)).status
  } catch {
    return null
  }
}

/**
 * One pass over the server: the pairing document, and only when it is missing, the
 * two probes that say *why*.
 *
 * Deliberately sequential. The normal case costs one request, and the extra two
 * only run for a server that does not answer `/pairing` - the one case where the
 * page has to explain itself.
 */
export async function probePairing(
  fragmentPresent: boolean,
  restarted: boolean,
  fetcher: Fetcher = fetch
): Promise<PairingProbe> {
  const probe: PairingProbe = { ...UNPROBED_PAIRING, fragmentPresent, restarted }

  const document = await readJson(fetcher, routes.pairing.path)
  if (isPairing(document)) {
    return { ...probe, pairing: true, serverBuild: document.build }
  }
  probe.pairing = false

  // Checked before the health shape: a tokenless build also lacks `/pairing`, so
  // the two would otherwise be indistinguishable.
  probe.serverInfoStatus = await statusOf(fetcher, routes.server.path)
  if (probe.serverInfoStatus === 200) return probe

  probe.health = isPtyHealth(await readJson(fetcher, routes.health.path))
  return probe
}
