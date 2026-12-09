import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'

import { BRAND_CLAIM, BRAND_NAME } from '../src/shared/brand.ts'
import { isPairing } from '../src/shared/pairing.ts'
import {
  buildMismatch,
  PAIRING_COPY,
  type PairingProbe,
  type PairingState,
  probePairing,
  selectPairingState,
  serverLine,
  UNPROBED_PAIRING,
} from '../src/web/client/lib/pairing-state.ts'
import {
  PAIRING_REASON_KEY,
  PAIRING_REASON_SERVER_RESTARTED,
  rememberPairingReason,
  takePairingReason,
} from '../src/web/shared/pairing-reason.ts'

/**
 * The pairing page's decisions, without a DOM.
 *
 * The page itself is a layout: what it says is `PAIRING_COPY[state]`, and which
 * state that is comes from `selectPairingState`, a pure function of the probe. So
 * the table is asserted here instead of through a browser, and the copy is
 * asserted to exist for every state - a state with an empty verdict is a screen
 * that shows a heading and no answer.
 */

const REPO = new URL('..', import.meta.url)
const LOGO = readFileSync(new URL('docs/media/logo.svg', REPO), 'utf8')
const CSS = readFileSync(new URL('src/web/client/index.css', REPO), 'utf8')
const PAGE = readFileSync(new URL('src/web/client/components/pairing-required.tsx', REPO), 'utf8')

const STATES: readonly PairingState[] = [
  'pairing-required',
  'incomplete-link',
  'ticket-rejected',
  'server-restarted',
  'predates-pairing',
  'older-page',
  'no-build',
]

function probed(overrides: Partial<PairingProbe>): PairingProbe {
  return { ...UNPROBED_PAIRING, ...overrides }
}

describe('the state table', () => {
  it('renders the ordinary state before anything has been asked', () => {
    // The first synchronous frame: no request has answered yet, and the page must
    // not accuse the server of anything.
    expect(selectPairingState(UNPROBED_PAIRING)).toBe('pairing-required')
  })

  it('names an unusable fragment first, even when the server is current', () => {
    expect(selectPairingState(probed({ fragmentPresent: true }))).toBe('incomplete-link')
    expect(selectPairingState(probed({ fragmentPresent: true, pairing: true }))).toBe(
      'incomplete-link'
    )
  })

  it('names a restart the reload carried across', () => {
    expect(selectPairingState(probed({ restarted: true }))).toBe('server-restarted')
    expect(selectPairingState(probed({ restarted: true, pairing: true }))).toBe('server-restarted')
  })

  it('names a rejected ticket first, and says one thing for every cause', () => {
    // The page has already tried the exchange, so this is known before any probe.
    expect(selectPairingState(probed({ ticketFailed: true }))).toBe('ticket-rejected')
    expect(selectPairingState(probed({ ticketFailed: true, pairing: true }))).toBe(
      'ticket-rejected'
    )
    expect(selectPairingState(probed({ ticketFailed: true, restarted: true }))).toBe(
      'ticket-rejected'
    )
    // The same answer for a used, an expired and a foreign ticket: the copy must
    // not name which check failed, and it points at the surface for a new link.
    const copy = PAIRING_COPY['ticket-rejected']
    expect(copy.lead.toLowerCase()).toContain('the link the surface just gave you')
    expect(copy.verdict).toContain('fresh link')
    for (const cause of ['malformed', 'invalid', 'unknown ticket', 'not found']) {
      expect(copy.lead.toLowerCase()).not.toContain(cause)
    }
  })

  it('stays on the ordinary state for a current server', () => {
    expect(selectPairingState(probed({ pairing: true }))).toBe('pairing-required')
    expect(selectPairingState(probed({ pairing: true, health: true }))).toBe('pairing-required')
  })

  it('names a tokenless build before the health shape', () => {
    // A build that answers /api/server without a header also 404s /pairing, so the
    // order decides the answer: this must not read as "older page".
    expect(
      selectPairingState(probed({ pairing: false, serverInfoStatus: 200, health: true }))
    ).toBe('predates-pairing')
  })

  it('names a server older than the page', () => {
    expect(
      selectPairingState(probed({ pairing: false, serverInfoStatus: 401, health: true }))
    ).toBe('older-page')
  })

  it('falls back to the no-build copy when /health is not this product either', () => {
    expect(
      selectPairingState(probed({ pairing: false, serverInfoStatus: 404, health: false }))
    ).toBe('no-build')
  })
})

describe('the copy', () => {
  it('exists for every state, with a heading, a lead and a verdict in words', () => {
    for (const state of STATES) {
      const copy = PAIRING_COPY[state]
      expect(copy.title.length).toBeGreaterThan(0)
      expect(copy.lead.length).toBeGreaterThan(30)
      expect(copy.page.length).toBeGreaterThan(0)
      // The verdict is never colour alone, and never a bare symbol.
      expect(copy.verdict).toMatch(/[a-z]{3}/)
      expect(copy.verdict).not.toMatch(/\b(red|green|amber|yellow|colour|color)\b/i)
    }
  })

  it('uses the default copy for the no-build state, and says what it cannot know', () => {
    expect(PAIRING_COPY['no-build'].title).toBe(PAIRING_COPY['pairing-required'].title)
    expect(PAIRING_COPY['no-build'].lead).toContain('does not report its build')
  })

  it('names /pairing as a route, never as a command', () => {
    // Every `/word` in this product is a slash command, so copy that says
    // "asks for /pairing" sends a reader looking in `/commands` for something
    // that is not there. The route may be named, but only with its method.
    const strings = [
      ...Object.values(PAIRING_COPY).flatMap((entry) => [
        entry.title,
        entry.lead,
        entry.page,
        entry.verdict,
      ]),
      serverLine(
        probed({ pairing: true, serverBuild: { version: '1.4.0', commit: null, dirty: false } })
      ),
      serverLine(probed({ pairing: false, serverInfoStatus: 200 })),
      serverLine(probed({ pairing: false, health: true })),
      serverLine(probed({ pairing: false })),
    ]
    for (const string of strings) {
      expect(string).not.toMatch(/(?<!GET )\/pairing\b/)
    }
    // And the route is still named where a reader needs it, so the fix is not
    // "delete the word".
    expect(PAIRING_COPY['older-page'].lead).toContain('GET /pairing')
  })
})

describe('the server line', () => {
  const build = { version: '1.4.0', commit: '3c60c5f', dirty: false }

  it('reports the server build once the document proves it', () => {
    expect(serverLine(probed({ pairing: true, serverBuild: build }))).toBe(
      'agentterm 1.4.0 (3c60c5f)'
    )
    expect(serverLine(probed({ pairing: true }))).toBe('agentterm, answering')
  })

  it('says only what the probe proved for every other answer', () => {
    expect(serverLine(UNPROBED_PAIRING)).toBe('not asked yet')
    expect(serverLine(probed({ pairing: false, serverInfoStatus: 200 }))).toBe(
      'a build without tokens'
    )
    expect(serverLine(probed({ pairing: false, health: true }))).toBe(
      'agentterm, without a pairing route'
    )
    expect(serverLine(probed({ pairing: false, health: false }))).toBe('not reporting its build')
  })
})

describe('the build comparison', () => {
  const build = { version: '1.4.0', commit: '3c60c5f', dirty: false }

  it('says nothing when either side is unknown', () => {
    expect(buildMismatch(null, build)).toBeNull()
    expect(buildMismatch(build, null)).toBeNull()
    expect(buildMismatch(null, null)).toBeNull()
  })

  it('says nothing for the same build, and names a mismatch', () => {
    expect(buildMismatch(build, { ...build })).toBeNull()
    expect(buildMismatch(build, { ...build, commit: 'deadbee' })).toContain('different builds')
    expect(buildMismatch(build, { ...build, version: '1.5.0' })).toContain('different builds')
  })
})

describe('the probe', () => {
  type Handler = (path: string) => Response | Promise<Response>
  const calls: string[] = []

  function fetcher(
    routes: Record<string, Handler | Response>
  ): (path: string) => Promise<Response> {
    return async (path) => {
      calls.push(path)
      const hit = routes[path]
      if (hit === undefined) return new Response('not found', { status: 404 })
      return typeof hit === 'function' ? hit(path) : hit
    }
  }

  afterEach(() => {
    calls.length = 0
  })

  const document = () =>
    Response.json({
      service: 'agentterm',
      pairing: 1,
      build: { version: '1.4.0', commit: null, dirty: false },
    })
  const health = () => Response.json({ status: 'healthy', service: 'agentterm', timestamp: 'now' })

  it('costs one request against a current server', async () => {
    const probe = await probePairing(false, false, fetcher({ '/pairing': document() }))
    expect(probe.pairing).toBe(true)
    expect(probe.serverBuild).toEqual({ version: '1.4.0', commit: null, dirty: false })
    expect(calls).toEqual(['/pairing'])
  })

  it('reads a tokenless build as predates-pairing, without asking /health', async () => {
    const probe = await probePairing(
      false,
      false,
      fetcher({
        '/pairing': new Response('<html></html>', { status: 200 }),
        '/api/server': Response.json({ build: { version: '1.0.0' } }),
      })
    )
    expect(probe).toMatchObject({ pairing: false, serverInfoStatus: 200 })
    expect(selectPairingState(probe)).toBe('predates-pairing')
    expect(calls).toEqual(['/pairing', '/api/server'])
  })

  it('reads a guarded server with a health shape as older-page', async () => {
    const probe = await probePairing(
      false,
      false,
      fetcher({
        '/pairing': new Response('not found', { status: 404 }),
        '/api/server': new Response('unauthorized', { status: 401 }),
        '/health': health(),
      })
    )
    expect(probe.health).toBe(true)
    expect(selectPairingState(probe)).toBe('older-page')
  })

  it('reads anything else as no-build', async () => {
    const probe = await probePairing(
      false,
      false,
      fetcher({
        '/pairing': new Response('not found', { status: 404 }),
        '/api/server': new Response('not found', { status: 404 }),
        '/health': Response.json({ status: 'ok' }),
      })
    )
    expect(probe.health).toBe(false)
    expect(selectPairingState(probe)).toBe('no-build')
  })

  it('survives a network that answers nothing', async () => {
    const probe = await probePairing(true, false, async () => {
      throw new Error('offline')
    })
    expect(probe).toMatchObject({ fragmentPresent: true, pairing: false, health: false })
    expect(selectPairingState(probe)).toBe('incomplete-link')
  })
})

describe('the pairing document shape', () => {
  const valid = {
    service: 'agentterm',
    pairing: 1,
    build: { version: '1.4.0', commit: null, dirty: false },
  }

  it('accepts this version and nothing else', () => {
    expect(isPairing(valid)).toBe(true)
    expect(isPairing({ ...valid, service: 'cups' })).toBe(false)
    expect(isPairing({ ...valid, pairing: 2 })).toBe(false)
    expect(isPairing({ ...valid, pairing: '1' })).toBe(false)
    expect(isPairing({ service: 'agentterm', pairing: 1 })).toBe(false)
    expect(isPairing(null)).toBe(false)
    expect(isPairing('agentterm')).toBe(false)
  })

  it('demands the three build fields', () => {
    for (const build of [
      { commit: null, dirty: false },
      { version: 4, commit: null, dirty: false },
      { version: '1.4.0', commit: 7, dirty: false },
      { version: '1.4.0', commit: null },
      { version: '1.4.0', commit: null, dirty: 'no' },
    ]) {
      expect(isPairing({ service: 'agentterm', pairing: 1, build })).toBe(false)
    }
  })
})

describe('the reason a tab lost its token', () => {
  function fakeStorage(initial: Record<string, string> = {}) {
    const values = new Map(Object.entries(initial))
    return {
      values,
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
      removeItem: (key: string) => void values.delete(key),
    }
  }

  function install(storage: Storage | undefined): () => void {
    const scope = globalThis as { sessionStorage?: Storage }
    const previous = scope.sessionStorage
    if (storage === undefined) Reflect.deleteProperty(scope, 'sessionStorage')
    else scope.sessionStorage = storage
    return () => {
      if (previous === undefined) Reflect.deleteProperty(scope, 'sessionStorage')
      else scope.sessionStorage = previous
    }
  }

  it('is written before the reload and consumed exactly once', () => {
    const storage = fakeStorage()
    const restore = install(storage as unknown as Storage)
    try {
      rememberPairingReason(PAIRING_REASON_SERVER_RESTARTED)
      expect(storage.values.get(PAIRING_REASON_KEY)).toBe('server-restarted')
      expect(takePairingReason()).toBe(PAIRING_REASON_SERVER_RESTARTED)
      // Cleared, so it cannot explain a later visit that has a different cause.
      expect(takePairingReason()).toBeNull()
      expect(storage.values.has(PAIRING_REASON_KEY)).toBe(false)
    } finally {
      restore()
    }
  })

  it('is a no-op without storage and tolerates a throwing one', () => {
    const restore = install(undefined)
    try {
      expect(() => rememberPairingReason('x')).not.toThrow()
      expect(takePairingReason()).toBeNull()
    } finally {
      restore()
    }

    const blocked = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
      removeItem: () => {
        throw new Error('blocked')
      },
    }
    const restoreBlocked = install(blocked as unknown as Storage)
    try {
      expect(() => rememberPairingReason('x')).not.toThrow()
      expect(takePairingReason()).toBeNull()
    } finally {
      restoreBlocked()
    }
  })

  it('survives a sessionStorage getter that throws, e.g. a sandboxed iframe', () => {
    // `typeof sessionStorage` itself can throw when the property is a denied
    // getter, so the access is inside the try rather than before it.
    Object.defineProperty(globalThis, 'sessionStorage', {
      configurable: true,
      get() {
        throw new Error('denied')
      },
    })
    try {
      expect(() => rememberPairingReason('x')).not.toThrow()
      expect(takePairingReason()).toBeNull()
    } finally {
      Reflect.deleteProperty(globalThis, 'sessionStorage')
    }
  })
})

describe('the claim', () => {
  it('is the second <text> line of the logo, so the two cannot drift', () => {
    const texts = [...LOGO.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map((match) =>
      (match[1] ?? '').trim()
    )
    expect(texts).toHaveLength(2)
    expect(texts[0]).toBe(BRAND_NAME)
    expect(texts[1]).toBe(BRAND_CLAIM)
  })
})

describe('the pairing page names commands this build can have', () => {
  /** The OpenCode item: from its surface label to the end of that `<li>`. */
  function openCodeEntry(): string {
    const start = PAGE.indexOf('>OpenCode<')
    expect(start).toBeGreaterThan(-1)
    const end = PAGE.indexOf('</li>', start)
    expect(end).toBeGreaterThan(start)
    return PAGE.slice(start, end)
  }

  it('names /pty on the OpenCode line, not a server-half command from another build', () => {
    // The page is served by the daemon and the slash commands live in the host's
    // plugin half, so a fresh daemon can hand this page to an old TUI. A command
    // named here may therefore not exist in the build reading it; `/pty` does.
    const entry = openCodeEntry()
    expect(entry).toContain('>/pty<')
    expect(entry).not.toMatch(/\/pty-[a-z]/)
  })
})

describe('the pairing page stylesheet', () => {
  const marker = '/* ------------------------------------------------------------ pairing page */'
  const block = CSS.slice(CSS.indexOf(marker))

  it('is present, and takes every colour from a theme token', () => {
    expect(CSS).toContain(marker)
    expect(block).toContain('.pairing-column')
    // No literal colours: the page has to work in both themes.
    expect(block.match(/#[0-9a-fA-F]{3,8}\b/g)).toBeNull()
    // The contrast floor is --fg-muted; --fg-subtle is below it.
    expect(block).not.toContain('--fg-subtle')
    expect(block).toContain('max-width: 40rem')
    expect(block).toContain('user-select: all')
  })
})
