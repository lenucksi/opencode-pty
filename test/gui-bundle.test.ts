import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { join, relative, resolve } from 'node:path'

import { Command } from '@opencode/plugin/gui'

import entry from '../src/gui/entry.ts'

/**
 * The desktop's half, as the app receives it.
 *
 * The app does not import this bundle: it evaluates it as one prebuilt CommonJS file,
 * `./gui-experimental`, `new Function(require, module, exports, code)`-style, with a
 * `require` that only answers for the modules the app itself provides. Everything that
 * can go wrong with a bundle is invisible at build time and fatal at load time, which is
 * why each of the following is asserted here rather than assumed:
 *
 * - the export resolves, and resolves to a file (a missing `build:gui` step looks like a
 *   working package otherwise);
 * - the file is CommonJS, because the app loads it with a `require`, not an `import`;
 * - it requires nothing the app does not provide - a bundled copy of solid-js or Effect
 *   would not share the app's instance, and the app's `require` throws for the rest;
 * - its default export is a `Plugin.define` result with a setup, and no id, because the
 *   host assigns the server plugin's;
 * - the one command it registers is the one this repository means to publish;
 * - nothing in `src/gui/` handles the origin record or a capability token, which is the
 *   whole reason the opening happens on the server side.
 *
 * `dist/` is not built by this suite. Like the pack test, a missing artifact FAILS rather
 * than skipping: a bundle test that skips where there is no bundle would be green in the
 * one situation it exists to catch.
 */

/** The context the app hands a window's setup, as this entry declares it. */
type WindowContext = Parameters<NonNullable<typeof entry.setup>>[0]

const REPO = resolve(import.meta.dir, '..')
const BUNDLE = join(REPO, 'dist', 'gui-experimental.cjs')
const GUI_SOURCE = join(REPO, 'src', 'gui')

const manifest = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as {
  readonly exports: Readonly<Record<string, unknown>>
}

/** The modules the app provides to a plugin's GUI: the bundle must require nothing else. */
function isProvided(specifier: string): boolean {
  return (
    specifier === 'electron' ||
    isBuiltin(specifier) ||
    specifier === 'solid-js' ||
    specifier.startsWith('solid-js/') ||
    specifier.startsWith('@opentui/') ||
    specifier.startsWith('@opencode/')
  )
}

/**
 * What the bundle requires, by literal specifier.
 *
 * The host's own loading contract is a `require` it answers from a fixed map, so a literal
 * is what it sees. A computed require cannot be reasoned about here, and the preset does
 * not produce one.
 */
function requiredModules(code: string): readonly string[] {
  return [...code.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1] ?? '')
}

/** The bundle, read once: a missing file is the failure message, not a stack trace. */
function readBundle(): string {
  expect(
    existsSync(BUNDLE) && statSync(BUNDLE).size > 0
      ? 'built'
      : `missing or empty: ${BUNDLE} - run \`bun run build:prod\` (or \`bun run build:gui\`) first`
  ).toBe('built')
  return readFileSync(BUNDLE, 'utf8')
}

/** Run the entry's setup, which is what the app does for every window. */
function install(ctx: WindowContext): void {
  const setup = entry.setup
  if (setup === undefined) throw new Error('src/gui/entry.ts declares no setup')
  setup(ctx)
}

describe('the ./gui-experimental export', () => {
  it('names the built bundle, and names it before any wildcard pattern', () => {
    expect(manifest.exports['./gui-experimental']).toBe('./dist/gui-experimental.cjs')
    // A wildcard that matched first would shadow the explicit key, so the order is part
    // of the contract rather than a detail of the JSON.
    const keys = Object.keys(manifest.exports)
    const explicit = keys.indexOf('./gui-experimental')
    const wildcard = keys.findIndex((key) => key.includes('*'))
    expect(wildcard === -1 || explicit < wildcard).toBe(true)
  })

  it('is a non-empty CommonJS file with a default export', () => {
    const code = readBundle()
    // Vite's CommonJS output announces the ES module it replaces, requires its externals
    // and assigns the default export; an ESM file would have top-level `import`/`export`,
    // which `new Function` cannot run.
    expect(code.length).toBeGreaterThan(0)
    expect(/^\s*(?:import|export)\s/m.test(code)).toBe(false)
    expect(/exports\.default\s*=/.test(code)).toBe(true)
    expect(code).toContain('require(')
  })

  it('requires only the modules the app provides', () => {
    const required = requiredModules(readBundle())
    // Without this the case would pass on a bundle whose requires the regex never saw.
    expect(required.length).toBeGreaterThan(0)
    expect(required.filter((specifier) => !isProvided(specifier))).toEqual([])
  })

  it('evaluates as one CommonJS module, through the modules the app provides', async () => {
    const code = readBundle()
    // The host evaluates instead of importing, with a `require` that answers only for the
    // modules it provides. This is that evaluator, reduced to what the bundle asks for.
    const provided = new Map<string, unknown>([
      ['@opencode/plugin/gui', await import('@opencode/plugin/gui')],
      ['@opencode/plugin/rpc', await import('@opencode/plugin/rpc')],
      // The window modules the app provides; the pane's token is one of them.
      ['@opencode/plugin/gui/browser', await import('@opencode/plugin/gui/browser')],
    ])
    const sandbox = (specifier: string): unknown => {
      const module = provided.get(specifier)
      if (module === undefined) throw new Error(`the app does not provide ${specifier}`)
      return module
    }
    const loaded = { exports: {} as Record<string, unknown> }
    new Function('require', 'module', 'exports', code)(sandbox, loaded, loaded.exports)

    const definition = loaded.exports.default as {
      readonly id?: unknown
      readonly setup?: unknown
    }
    expect(typeof definition.setup).toBe('function')
    // The host assigns the server plugin's id; a bundle that declares one is a bundle the
    // host will not load.
    expect(definition.id).toBeUndefined()
  })
})

describe('the command the GUI registers', () => {
  interface Shown {
    readonly title: string
    readonly description?: string
    readonly variant?: string
  }

  /** The link `webPairTicket` answers: a ticket in the fragment, never a token. */
  const PAIR_URL = 'http://127.0.0.1:1/#pair=ticket-1'

  interface Pane {
    readonly status: 'active' | 'inactive' | 'pending'
    readonly canOpen: boolean
  }

  /** A window, as far as this entry touches it: registries, toasts, the client, sessions, the pane. */
  function fakeWindow(options: {
    readonly ticket?: () => Promise<{ url: string }>
    readonly pane?: Pane
    readonly session?: object
  }): {
    readonly ctx: WindowContext
    readonly added: { registry: unknown; item: unknown }[]
    readonly toasts: Shown[]
    readonly seen: {
      tickets: number
      webOpens: number
      paneOpens: string[]
      external: string[]
    }
  } {
    const added: { registry: unknown; item: unknown }[] = []
    const toasts: Shown[] = []
    const seen = { tickets: 0, webOpens: 0, paneOpens: [] as string[], external: [] as string[] }
    const session = options.session
    const pane = options.pane
    const live = (): unknown => {
      if (pane === undefined || pane.status !== 'active')
        return { status: pane?.status ?? 'inactive' }
      return {
        status: 'active',
        generation: 1,
        value: {
          attached: () => pane.canOpen,
          canOpen: () => pane.canOpen,
          open: (_session: unknown, url: string) => {
            seen.paneOpens.push(url)
          },
          openFile: () => {},
        },
      }
    }
    const ctx = {
      add: (registry: unknown, item: unknown) => {
        added.push({ registry, item })
      },
      toast: {
        show: (options: Shown) => {
          toasts.push(options)
          return { dismiss: () => {} }
        },
      },
      client: {
        rpc: () => ({
          webPairTicket: async () => {
            seen.tickets += 1
            return await (options.ticket ?? (async () => ({ url: PAIR_URL })))()
          },
          webOpen: async () => {
            seen.webOpens += 1
            return { origin: 'http://127.0.0.1:1' }
          },
        }),
      },
      sessions: {
        current: () => session,
        list: () => (session === undefined ? [] : [session]),
      },
      use: () => live,
      system: {
        openExternal: (url: string) => {
          seen.external.push(url)
        },
      },
    }
    return { ctx: ctx as unknown as WindowContext, added, toasts, seen }
  }

  /** The one command, installed and ready to run. */
  async function run(options: Parameters<typeof fakeWindow>[0]) {
    const window = fakeWindow(options)
    install(window.ctx)
    const command = window.added[0]?.item as { run: () => Promise<void> }
    await command.run()
    return window
  }

  it('publishes one palette command for the web interface', () => {
    const { ctx, added } = fakeWindow({})
    install(ctx)
    expect(added.map((entry) => (entry.registry as { id?: string }).id)).toEqual([Command.id])
    expect(added[0]?.item).toMatchObject({ id: 'open', group: 'View' })
  })

  it('opens the one-shot link in the app pane, and never asks webOpen', async () => {
    const { toasts, seen } = await run({
      session: { key: 'sidecar\nses_1', id: 'ses_1', tab: 'tab_1' },
      pane: { status: 'active', canOpen: true },
    })

    expect(seen.tickets).toBe(1)
    expect(seen.paneOpens).toEqual([PAIR_URL])
    expect(seen.webOpens).toBe(0)
    expect(seen.external).toEqual([])
    expect(toasts.map((toast) => toast.variant)).toEqual(['success'])
    // The toast is stored and shown; the link may carry a ticket but never the token.
    expect(JSON.stringify(toasts)).not.toContain('127.0.0.1')
  })

  it('falls back to the system browser with the same one-shot link', async () => {
    const cases = [
      {
        label: 'no session is open',
        session: undefined,
        pane: { status: 'active', canOpen: true },
      },
      { label: 'the app has no pane', session: {}, pane: { status: 'inactive', canOpen: true } },
      {
        label: 'the pane is still loading',
        session: {},
        pane: { status: 'pending', canOpen: true },
      },
      { label: 'the pane cannot open it', session: {}, pane: { status: 'active', canOpen: false } },
    ] as const

    for (const { label, session, pane } of cases) {
      const { toasts, seen } = await run({ session, pane: pane as Pane })

      expect([label, seen.external]).toEqual([label, [PAIR_URL]])
      expect([label, seen.paneOpens]).toEqual([label, []])
      expect([label, seen.webOpens]).toEqual([label, 0])
      // What the system opener receives is a single-use link, not a token.
      expect(seen.external[0]).toContain('#pair=')
      expect(seen.external[0]).not.toContain('token')
      expect(toasts.map((toast) => toast.variant)).toEqual(['success'])
      expect(JSON.stringify(toasts)).not.toContain('127.0.0.1')
    }
  })

  it('reports a failure the server raised, and opens nothing', async () => {
    const message =
      'this daemon is from before one-shot pairing tickets; run "agentterm-admin daemon restart" to replace it'
    const { toasts, seen } = await run({
      ticket: async () => {
        throw new Error(message)
      },
      session: {},
      pane: { status: 'active', canOpen: true },
    })

    expect(seen.paneOpens).toEqual([])
    expect(seen.external).toEqual([])
    expect(seen.webOpens).toBe(0)
    expect(toasts).toEqual([
      {
        title: 'PTY sessions could not be opened',
        description: message,
        variant: 'error',
      },
    ])
  })
})

describe('what the GUI source must not touch', () => {
  /** Every file under `src/gui/`, however deep. */
  function guiFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name)
      return statSync(path).isDirectory() ? guiFiles(path) : [path]
    })
  }

  it('reaches no capability token and no origin record', () => {
    const forbidden = [
      'pairingUrlFor', // builds the URL that carries the token
      'tokenForOrigin', // reads the token out of the origin record
      'authHeadersFor',
      'readOrigins',
      'origin.json',
      'token=',
      '#token',
    ]
    const files = guiFiles(GUI_SOURCE)
    expect(files.length).toBeGreaterThan(0)
    const offenders = files.flatMap((path) => {
      const code = readFileSync(path, 'utf8')
      return forbidden
        .filter((needle) => code.includes(needle))
        .map((needle) => `${relative(REPO, path)}: ${needle}`)
    })
    expect(offenders).toEqual([])
  })
})
