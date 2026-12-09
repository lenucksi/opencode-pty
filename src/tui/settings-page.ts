import type { MouseEvent } from '@opentui/core'
import type { Plugin } from '@opencode/plugin/tui'
import { jsx } from '@opentui/solid/jsx-runtime'

import type { Tones } from './tones.ts'
import {
  type FilterLoaded,
  initialSettingsState,
  loadDocs,
  loadFilterMode,
  loadLicenses,
  loadServer,
  noteDocs,
  noteFilter,
  noteLicenses,
  noteLlm,
  noteNoServer,
  noteOrigin,
  notePhase,
  noteSaving,
  noteServer,
  noteUnreachable,
  type OutputFilterMode,
  saveFilterMode,
  type SettingsAction,
  type SettingsLine,
  type SettingsState,
  type SettingsTone,
  settingsLines,
} from './settings-data.ts'

/**
 * The settings and help page: what the web view's two dialogs show, as a full-screen
 * plugin page.
 *
 * A router page rather than a session panel, because none of it belongs to one process:
 * the filter mode is the server's, the build is the server's, and the docs and licences
 * are the project's. The palette and `/pty settings` are the way in; `← back` is the way
 * out, because the host gives a plugin page no close key of its own.
 *
 * Read-mostly: the ONLY mutation here is the filter mode, and the page re-reads it after
 * a write rather than assuming the server applied what was asked.
 */

export const SETTINGS_PAGE_NAME = 'pty-settings'
export const SETTINGS_COMMAND_ID = 'opencode-pty.settings'

/** Ephemeral: the answers are the server's, and a remembered copy would go stale. */
const SETTINGS_KEY = 'opencode-pty.settings'

export interface SettingsDeps {
  readonly context: Plugin.Context
  /** The project's server, resolved without starting one. */
  readonly findOrigin: () => Promise<string | null>
  readonly tones: () => Tones
  readonly debug: (event: string, detail?: unknown) => void
}

export interface SettingsPage {
  /** Claim the page route and register the command. Once, from setup. */
  readonly register: () => void
  /** Read the four routes again. */
  readonly load: () => Promise<void>
  /**
   * Open the page and read it.
   *
   * Exported through this object because two commands reach it - the palette entry and
   * `/pty settings` - and a second copy of "navigate, then read" is a second place to
   * forget the read, which shows as a page of empty sections.
   */
  readonly open: () => void
}

/** Colour for a line, from the theme slots the sidebar and the panel already use. */
function toneColor(tones: Tones, tone: SettingsTone): unknown {
  if (tone === 'success') return tones.success
  if (tone === 'error') return tones.error
  if (tone === 'muted') return tones.muted
  return tones.base
}

/**
 * One line of the body.
 *
 * `height` and `wrapMode: 'none'` because the page is a stack of exactly-one-row
 * elements: the wrapping already happened in `settingsLines`, and a widget that re-wraps
 * would shift every heading below the line it wrapped.
 */
function lineNode(tones: Tones, line: SettingsLine, onAction: (action: SettingsAction) => void) {
  const action = line.action
  return jsx('text', {
    fg: toneColor(tones, line.tone),
    height: 1,
    flexShrink: 0,
    width: '100%',
    wrapMode: 'none',
    truncate: true,
    // Release rather than press: choosing a mode is a one-shot action, so the click is
    // complete before it counts - a press that turns into a drag is not a choice.
    ...(action === undefined
      ? {}
      : {
          onMouseUp: (event: MouseEvent) => {
            event.stopPropagation()
            onAction(action)
          },
        }),
    children: line.text,
  })
}

export interface SettingsView {
  readonly tones: Tones
  readonly state: SettingsState
  readonly onAction: (action: SettingsAction) => void
}

/**
 * The page: a header with the way out, then the body.
 *
 * The body is a scrollbox of one-row texts - the pattern `session-panel.ts` uses for the
 * console, and the reason each line is its own element: in this opentui build a
 * scrollbox renders NOTHING for a single text containing a line break.
 */
export function settingsView(view: SettingsView) {
  return jsx('box', {
    flexDirection: 'column',
    width: '100%',
    flexGrow: 1,
    minHeight: 0,
    paddingLeft: 2,
    paddingRight: 2,
    children: [
      jsx('box', {
        flexDirection: 'row',
        width: '100%',
        height: 1,
        flexShrink: 0,
        children: [
          jsx('text', {
            flexGrow: 1,
            fg: view.tones.base,
            wrapMode: 'none',
            truncate: true,
            children: 'PTY settings and help',
          }),
          jsx('text', {
            fg: view.tones.muted,
            flexShrink: 0,
            wrapMode: 'none',
            children: '← back',
            onMouseUp: (event: MouseEvent) => {
              event.stopPropagation()
              view.onAction({ kind: 'back' })
            },
          }),
        ],
      }),
      jsx('scrollbox', {
        flexGrow: 1,
        minHeight: 0,
        scrollbarOptions: { showArrows: false },
        children: jsx('box', {
          flexDirection: 'column',
          width: '100%',
          children: (): unknown[] =>
            settingsLines(view.state).map((line) => lineNode(view.tones, line, view.onAction)),
        }),
      }),
    ],
  })
}

export function createSettingsPage(deps: SettingsDeps): SettingsPage {
  const { context } = deps
  const [state, setState] = context.storage.memory<SettingsState>(SETTINGS_KEY, {
    initial: initialSettingsState(),
  })

  /**
   * Read every route at once.
   *
   * One `all` rather than four awaits: the four answers are independent, and the page
   * fills in once instead of growing a section at a time. A failure is one section's
   * line, never the page's.
   */
  const load = async (): Promise<void> => {
    setState((draft) => notePhase(draft, 'loading'))
    let found: string | null
    try {
      found = await deps.findOrigin()
    } catch (error) {
      deps.debug('settings.origin.failed', { error: String(error) })
      setState((draft) => noteUnreachable(draft, String(error), 'error'))
      return
    }
    if (found === null) {
      setState((draft) => noteNoServer(draft))
      return
    }
    const origin = found
    setState((draft) => noteOrigin(draft, origin))
    const [filter, server, docs, licenses] = await Promise.all([
      loadFilterMode(origin),
      loadServer(origin),
      loadDocs(origin),
      loadLicenses(origin),
    ])
    setState((draft) => {
      noteFilter(draft, filter)
      noteServer(draft, server)
      noteDocs(draft, docs)
      noteLicenses(draft, licenses)
      notePhase(draft, 'ready')
    })
  }

  /** Write the mode, then show what the process reports - not what was asked for. */
  const chooseMode = async (mode: OutputFilterMode): Promise<void> => {
    const origin = state.origin
    if (origin === null) return
    setState((draft) => noteSaving(draft, true))
    const result: FilterLoaded = await saveFilterMode(origin, mode)
    setState((draft) => {
      noteSaving(draft, false)
      noteFilter(draft, result)
    })
    deps.debug('settings.filter.saved', { mode, result: result.kind })
  }

  const onAction = (action: SettingsAction): void => {
    if (action.kind === 'back') {
      context.ui.router.navigate({ type: 'home' })
      return
    }
    if (action.kind === 'toggle-llm') {
      setState((draft) => noteLlm(draft, !draft.showLlm))
      return
    }
    void chooseMode(action.mode)
  }

  const open = (): void => {
    context.ui.router.navigate({ type: 'plugin', name: SETTINGS_PAGE_NAME })
    // Not awaited: the page draws its sections as the answers land, and the command
    // must not hold the input for a server that is slow to answer.
    void load()
  }

  const register = (): void => {
    context.ui.router.register({
      name: SETTINGS_PAGE_NAME,
      render: () => settingsView({ tones: deps.tones(), state, onAction }),
    })
    context.keymap.layer(() => ({
      // `global`, so the palette and the slash command answer outside the prompt too.
      mode: 'global',
      commands: [
        {
          id: SETTINGS_COMMAND_ID,
          title: 'PTY settings and help',
          description: 'Filter mode, build and retention, the docs and the licences.',
          group: 'opencode-pty',
          palette: true,
          // No keybind and no slash name on purpose: any key guess could collide with the
          // host's own, and `/pty settings` is the way in - the command keeps its id, its
          // palette entry and whatever key a reader bound.
          run: () => open(),
        },
      ],
    }))
  }

  return { register, load, open }
}
