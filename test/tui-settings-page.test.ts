import { afterEach, describe, expect, test } from 'bun:test'
import type { Plugin } from '@opencode/plugin/tui'
import { testRender } from '@opentui/solid'

import {
  type SettingsState,
  formatBytes,
  formatRetention,
  initialSettingsState,
  loadFilterMode,
  noteDocs,
  noteFilter,
  noteLicenses,
  noteLlm,
  noteNoServer,
  notePhase,
  noteServer,
  parseDocs,
  parseLicenses,
  parseServerInfo,
  ROUTE_MISSING_NOTE,
  saveFilterMode,
  SETTINGS_LINE_WIDTH,
  settingsLines,
  type SettingsLine,
  wrapLines,
} from '../src/tui/settings-data.ts'
import {
  createSettingsPage,
  SETTINGS_COMMAND_ID,
  SETTINGS_PAGE_NAME,
  settingsView,
} from '../src/tui/settings-page.ts'

/**
 * The settings and help page: what it prints, what a click asks for, and how a route
 * that is not there is reported.
 *
 * The page itself is mostly data, so most of it is tested as data. The renderer proves
 * the two things only a frame can: that the page draws and that a click on a mode
 * reaches the handler that saves it.
 */

const tones = {
  base: '#d8dee9',
  muted: '#4c566a',
  success: '#a3be8c',
  error: '#bf616a',
  border: '#3b4252',
  raised: '#242832',
  raisedHigh: '#2e3440',
}

const server = {
  version: '1.0.1',
  commit: 'abc1234',
  dirty: false,
  persistEnabled: true,
  retention: { maxSessions: 200, maxAgeDays: 30, maxBytesPerSession: 10 * 1024 * 1024 },
}

const docs = {
  sections: [{ title: 'Reading output', paragraphs: ['Click a session to attach it.'], list: [] }],
  llm: {
    name: 'pty-usage',
    description: 'How to drive PTY sessions.',
    content: 'line one\nline two',
  },
  readmeUrl: 'https://example.invalid/readme',
}

const licenses = {
  available: true,
  groups: [{ license: 'MIT', count: 4 }],
  credits: [{ name: 'OpenCode', license: 'MIT' }],
}

/** A state as it is after a successful read of every route. */
function ready(over: Partial<SettingsState> = {}): SettingsState {
  const state = initialSettingsState()
  state.origin = 'http://127.0.0.1:4200'
  state.mode = 'strip'
  notePhase(state, 'ready')
  noteServer(state, { ok: true, value: server })
  noteDocs(state, { ok: true, value: docs })
  noteLicenses(state, { ok: true, value: licenses })
  return Object.assign(state, over)
}

const text = (lines: readonly SettingsLine[]): string => lines.map((line) => line.text).join('\n')

describe('wrapLines', () => {
  test('breaks a paragraph at spaces, never inside a word', () => {
    const lines = wrapLines('one two three four', 9)
    expect(lines).toEqual(['one two', 'three', 'four'])
    expect(lines.every((line) => line.length <= 9)).toBe(true)
  })

  test('keeps the text its own line breaks', () => {
    expect(wrapLines('a\n\nb', 10)).toEqual(['a', '', 'b'])
  })

  test('cuts a word longer than the width instead of dropping it', () => {
    const word = 'x'.repeat(25)
    const lines = wrapLines(word, 10)
    expect(lines).toEqual(['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)])
    expect(lines.join('')).toBe(word)
  })
})

describe('the numbers the page prints', () => {
  test('bytes as a reader thinks of them', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2 kB')
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB')
  })

  test('retention names all three limits', () => {
    expect(formatRetention(server.retention)).toBe('200 sessions · 30 days · 10 MB each')
    expect(formatRetention({ maxSessions: 1, maxAgeDays: 1, maxBytesPerSession: 512 })).toBe(
      '1 session · 1 day · 512 B each'
    )
    expect(formatRetention(null)).toBe('not reported')
  })
})

describe('reading the answers', () => {
  test('a server report loses nothing the page shows', () => {
    expect(
      parseServerInfo({
        build: { version: '2.0.0', commit: 'deadbee', dirty: true },
        persist: {
          enabled: true,
          retention: { maxSessions: 5, maxAgeDays: 7, maxBytesPerSession: 1 },
        },
      })
    ).toEqual({
      version: '2.0.0',
      commit: 'deadbee',
      dirty: true,
      persistEnabled: true,
      retention: { maxSessions: 5, maxAgeDays: 7, maxBytesPerSession: 1 },
    })
  })

  test('a report without a build is rejected rather than half-read', () => {
    expect(parseServerInfo({})).toBeNull()
    expect(parseServerInfo(null)).toBeNull()
  })

  test('the docs keep the sections, the list items and the skill', () => {
    const parsed = parseDocs({
      sections: [{ title: 'Limits', body: ['one'], list: ['two'] }],
      llm: { name: 'pty-usage', description: 'd', content: 'c' },
    })
    expect(parsed?.sections).toEqual([{ title: 'Limits', paragraphs: ['one'], list: ['two'] }])
    expect(parsed?.llm).toEqual({ name: 'pty-usage', description: 'd', content: 'c' })
  })

  test('licences keep the groups and the credits, and say when the artifact is missing', () => {
    const parsed = parseLicenses({
      available: false,
      groups: [],
      credits: [{ name: 'bun-pty', license: 'MIT' }],
    })
    expect(parsed?.available).toBe(false)
    expect(parsed?.credits).toEqual([{ name: 'bun-pty', license: 'MIT' }])
    expect(parseLicenses('nope')).toBeNull()
  })
})

describe('the filter mode route', () => {
  let running: { stop: (force?: boolean) => void } | null = null

  afterEach(() => {
    running?.stop(true)
    running = null
  })

  /**
   * A server that answers the route only while `present` says so.
   *
   * The 404 is the case that matters: a server already listening can be older than this
   * page, and the page has to stay usable when the route simply is not there.
   */
  function serve(): { origin: string; setPresent: (present: boolean) => void } {
    let present = true
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        if (!present) return new Response('not found', { status: 404 })
        if (request.method === 'GET') return Response.json({ mode: 'warn' })
        const body = (await request.json()) as { mode?: unknown }
        return Response.json({ mode: body.mode })
      },
    })
    running = server
    return {
      origin: `http://127.0.0.1:${server.port}`,
      setPresent: (next) => {
        present = next
      },
    }
  }

  test('a 404 is "not available yet", not a failure', async () => {
    const site = serve()
    site.setPresent(false)
    expect(await loadFilterMode(site.origin)).toEqual({ kind: 'missing' })
  })

  test('a read reports the mode the server uses', async () => {
    const site = serve()
    expect(await loadFilterMode(site.origin)).toEqual({ kind: 'mode', mode: 'warn' })
  })

  test('a write reports the mode the server applied', async () => {
    const site = serve()
    expect(await saveFilterMode(site.origin, 'reject')).toEqual({ kind: 'mode', mode: 'reject' })
  })
})

describe('settingsLines', () => {
  test('shows every mode, the active one marked and each one a control', () => {
    const lines = settingsLines(ready())
    for (const mode of ['off', 'warn', 'strip', 'reject']) {
      expect(
        lines.some((line) => line.action?.kind === 'filter' && line.action.mode === mode)
      ).toBe(true)
    }
    expect(
      lines.find((line) => line.action?.kind === 'filter' && line.action.mode === 'strip')?.text
    ).toContain('●')
    expect(
      lines.filter((line) => line.action?.kind === 'filter' && line.text.includes('●'))
    ).toHaveLength(1)
  })

  test('names the build, the retention and where the answers came from', () => {
    const body = text(settingsLines(ready()))
    expect(body).toContain('1.0.1 (abc1234)')
    expect(body).toContain('200 sessions · 30 days · 10 MB each')
    expect(body).toContain('http://127.0.0.1:4200')
  })

  test('draws the docs, the toggle for the guide, and the licences', () => {
    const collapsed = text(settingsLines(ready()))
    expect(collapsed).toContain('Reading output')
    expect(collapsed).toContain('Click a session to attach it.')
    expect(collapsed).toContain('show the full guide')
    expect(collapsed).not.toContain('line two')
    expect(collapsed).toContain('MIT')
    expect(collapsed).toContain('Credits')
    expect(collapsed).toContain('OpenCode — MIT')
  })

  test('the toggle line expands the guide, and the content follows it', () => {
    const state = ready()
    noteLlm(state, true)
    const body = text(settingsLines(state))
    expect(body).toContain('hide the full guide')
    expect(body).toContain('line two')
  })

  test('a route that is not there says so and leaves the rest of the page readable', () => {
    const state = ready({ mode: null })
    noteFilter(state, { kind: 'missing' })
    const body = text(settingsLines(state))
    expect(body).toContain(ROUTE_MISSING_NOTE)
    expect(body).toContain('Reading output')
    expect(body).toContain('Licences')
  })

  test('a failed section is an inline line, not a blank page', () => {
    const state = ready()
    noteDocs(state, { ok: false, message: 'the server answered 500' })
    const body = text(settingsLines(state))
    expect(body).toContain('unavailable: the server answered 500')
    expect(body).toContain('Version')
    expect(body).toContain('OpenCode — MIT')
  })

  test('a server that is not running still explains the settings', () => {
    const state = initialSettingsState()
    noteNoServer(state)
    const body = text(settingsLines(state))
    expect(body).toContain('no PTY server is running for this project')
    expect(body).toContain('reject')
    expect(body).toContain('not running')
  })

  test('a build with no notices says so and keeps the credits', () => {
    const state = ready()
    noteLicenses(state, {
      ok: true,
      value: {
        available: false,
        groups: [],
        credits: [{ name: 'bun-pty', license: 'MIT' }],
      },
    })
    const body = text(settingsLines(state))
    expect(body).toContain('the notices were not generated for this build')
    expect(body).toContain('bun-pty — MIT')
  })

  test('every line fits the width the wrapping was written for', () => {
    const state = ready()
    const long = 'word '.repeat(400)
    noteDocs(state, {
      ok: true,
      value: { ...docs, sections: [{ title: 'Long', paragraphs: [long], list: [] }] },
    })
    for (const line of settingsLines(state))
      expect(line.text.length).toBeLessThanOrEqual(SETTINGS_LINE_WIDTH)
  })
})

/**
 * The one render in this file. `TestRendererSetup` shares a terminal buffer across
 * every `testRender` in a process, so a second one here would overlay this frame.
 */
describe('settingsView', () => {
  test('draws the page, and a click on a mode asks for that mode', async () => {
    const state = ready()
    const actions: string[] = []
    // The store the page would carry: the render reads it, the handler records what the
    // click asked for. A real re-render is the host's, and asserting it here would test
    // a mechanism the headless renderer does not have.
    const setup = await testRender(
      (() =>
        settingsView({
          tones,
          state,
          onAction: (action) =>
            actions.push(action.kind === 'filter' ? `filter:${action.mode}` : action.kind),
        })) as never,
      { width: 80, height: 30 }
    )
    await setup.renderOnce()
    const frame = setup.captureCharFrame()
    expect(frame).toContain('PTY settings and help')
    expect(frame).toContain('Output filtering')
    expect(frame).toContain('← back')
    expect(frame).toContain('strip')

    const row = frame.split('\n').findIndex((line) => line.includes('reject'))
    if (row < 0) throw new Error('the page draws no reject row to click')
    // The column is the row's own marker, read from the frame: the click has to land on
    // the control that is drawn, not on a coordinate this test remembers.
    const column = (frame.split('\n')[row] ?? '').indexOf('○')
    await setup.mockMouse.click(column < 0 ? 4 : column, row)
    await setup.renderOnce()
    expect(actions).toEqual(['filter:reject'])
  })
})

describe('createSettingsPage', () => {
  /** The parts of the host the page touches, and nothing else. */
  function host() {
    const pages: { name: string }[] = []
    const navigated: unknown[] = []
    const layers: {
      commands?: readonly { id?: string; slash?: { name: string }; run?: () => void }[]
    }[] = []
    const store = initialSettingsState()
    const context = {
      options: {},
      theme: {
        text: {
          base: '#fff',
          muted: '#888',
          feedback: { success: { base: '#0f0' }, error: { base: '#f00' } },
        },
      },
      storage: {
        memory: (_key: string, _options: { initial: SettingsState }) =>
          [store, (mutation: (draft: SettingsState) => void) => mutation(store)] as const,
      },
      ui: {
        router: {
          register: (page: { name: string }) => {
            pages.push(page)
            return () => {}
          },
          navigate: (destination: unknown) => navigated.push(destination),
        },
      },
      keymap: {
        layer: (factory: () => (typeof layers)[number]) => layers.push(factory()),
      },
    } as unknown as Plugin.Context
    return { context, pages, navigated, layers, store }
  }

  // `/pty settings` is the slash route now, and one name for one page is enough: the
  // command keeps its id and palette entry, so a reader who bound it keeps the key.
  test('claims the page and registers the palette command without a slash name', () => {
    const { context, pages, layers } = host()
    createSettingsPage({
      context,
      findOrigin: async () => null,
      tones: () => tones,
      debug: () => {},
    }).register()

    expect(pages.map((page) => page.name)).toEqual([SETTINGS_PAGE_NAME])
    const command = layers
      .flatMap((layer) => layer.commands ?? [])
      .find((entry) => entry.id === SETTINGS_COMMAND_ID)
    expect(command).toBeDefined()
    expect(command?.slash).toBeUndefined()
    expect((command as { palette?: boolean } | undefined)?.palette).toBe(true)
  })

  // The handler `/pty settings` runs: exported through the page object so the two routes
  // cannot disagree about opening it, and the read is part of opening - a navigate without
  // it draws a page of empty sections.
  test('open() navigates and reads, which is what `/pty settings` calls', async () => {
    const { context, navigated, store } = host()
    const page = createSettingsPage({
      context,
      findOrigin: async () => null,
      tones: () => tones,
      debug: () => {},
    })
    page.register()
    page.open()
    expect(navigated).toEqual([{ type: 'plugin', name: SETTINGS_PAGE_NAME }])
    // `open` starts the read without awaiting it (the command must not hold the input for
    // a slow server); settling it here keeps the store from being written after the case.
    await page.load()
    expect(store.modeNote).toBe('no PTY server is running for this project')
  })

  test('the command runs the same handler as open()', async () => {
    const { context, navigated, layers, store } = host()
    const page = createSettingsPage({
      context,
      findOrigin: async () => null,
      tones: () => tones,
      debug: () => {},
    })
    page.register()

    const command = layers
      .flatMap((layer) => layer.commands ?? [])
      .find((entry) => entry.id === SETTINGS_COMMAND_ID)
    command?.run?.()
    expect(navigated).toEqual([{ type: 'plugin', name: SETTINGS_PAGE_NAME }])

    // No server: the page has to say so, and still be a page.
    await page.load()
    expect(store.phase).toBe('ready')
    expect(store.modeNote).toBe('no PTY server is running for this project')
    expect(text(settingsLines(store))).toContain('no PTY server is running for this project')
  })

  test('a resolved server is recorded before its answers arrive', async () => {
    const { context, store } = host()
    const page = createSettingsPage({
      context,
      // A port nothing listens on: every section fails, which is the case the page has
      // to survive rather than the one it is happy in.
      findOrigin: async () => 'http://127.0.0.1:9',
      tones: () => tones,
      debug: () => {},
    })
    page.register()
    await page.load()
    expect(store.phase).toBe('ready')
    expect(store.origin).toBe('http://127.0.0.1:9')
    expect(store.docsError).not.toBeNull()
    expect(text(settingsLines(store))).toContain('unavailable:')
  })
})
