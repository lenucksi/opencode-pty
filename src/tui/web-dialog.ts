import type { Plugin } from '@opencode/plugin/tui'

import { confirmRoll, type DaemonRollDeps, type RestartPrompt } from './daemon-action.ts'
import type { WebRoute } from './web-state.ts'

/**
 * The footer's dialog: what to do about the web interface, and the only way to roll.
 *
 * Both footer lines open it - the web one because it is about the web interface, and the
 * daemon one because a roll now asks first, and a question needs a dialog. Before this the
 * daemon line rolled on a plain click, which ends every session on the machine without
 * asking: the confirmation was the missing piece, not the roll.
 *
 * Two options and no third: a browser tab is opened by the SERVER half, because the pairing
 * URL carries the capability token and a token that never enters this process cannot be
 * toasted, logged or put on a clipboard here. So there is nothing to type and nothing to
 * paste - `Open in browser` and `Restart` are the whole vocabulary.
 */

/** What the dialog can answer. */
export type WebDialogChoice = 'open' | 'restart'

/** One row, in the shape the host's picker takes. */
export interface WebDialogOption {
  readonly value: WebDialogChoice
  readonly title: string
  readonly description: string
  readonly disabled?: boolean
}

/**
 * The dialog's rows.
 *
 * `Open in browser` is disabled against a daemon that does not serve `/pairing`: it would
 * start a server and hand the browser a tab that shows the pairing screen with no way to
 * pair, which reads as a broken page rather than as an old daemon. `Restart` is disabled
 * while a roll runs: two rolls at once are how a machine ends up with two daemons.
 */
export function webDialogOptions(route: WebRoute, rolling: boolean): readonly WebDialogOption[] {
  return [
    {
      value: 'open',
      title: 'Open in browser',
      description:
        route === 'absent'
          ? 'Needs a daemon that serves the pairing page, so restart it first.'
          : 'Start the web server if it is not running, and open its paired page in your browser.',
      disabled: route === 'absent',
    },
    {
      value: 'restart',
      title: 'Restart the PTY daemon',
      description: rolling
        ? 'A roll is already running.'
        : 'Ends every running session. Their output stays in the archive, marked lost.',
      disabled: rolling,
    },
  ]
}

/** Everything the dialog reads and does, named once. */
export interface WebDialogDeps {
  /** What the last poll found about the web interface. */
  readonly route: WebRoute
  /** Whether a roll is running right now. */
  readonly rolling: boolean
  /** How many sessions a roll would end. */
  readonly running: number
  /** The host's own picker, confirm and alert. */
  readonly dialog: Pick<Plugin.Context['ui']['dialog'], 'select' | 'confirm'>
  /** The server half opens the paired page and answers the origin, or null when it did not. */
  readonly webOpen: () => Promise<string | null>
  /** The shared roll: claim, RPC, toast. */
  readonly roll: DaemonRollDeps
  readonly debug: (event: string, detail?: unknown) => void
}

/**
 * Open the web interface, and say where it is.
 *
 * The origin alone goes into the toast: it carries no token, which is the point of the
 * server half doing the opening. A failure is reported rather than swallowed - a click that
 * did nothing is the one outcome a reader cannot diagnose.
 */
export async function openWebPage(deps: WebDialogDeps): Promise<void> {
  let origin: string | null
  try {
    origin = await deps.webOpen()
  } catch (error) {
    deps.roll.notify(
      `The PTY web interface could not be opened: ${error instanceof Error ? error.message : String(error)}`,
      'error'
    )
    return
  }
  if (origin === null || origin === '') {
    deps.roll.notify('The PTY web interface did not answer with an address.', 'warning')
    return
  }
  deps.roll.notify(`PTY web interface opened at ${origin}.`, 'success')
}

/**
 * The dialog itself.
 *
 * A picker rather than two palette commands, because both answers are about one thing - the
 * web interface - and the picker can say when one of them is unavailable. A dismissal does
 * nothing: a reader who opened the dialog and closed it has decided nothing.
 */
export async function openWebDialog(deps: WebDialogDeps): Promise<void> {
  const options = webDialogOptions(deps.route, deps.rolling)
  if (options.every((option) => option.disabled === true)) {
    // Nothing to offer: a roll is running against a daemon too old to open. A dead picker
    // would look like a broken row, so the line says why instead.
    deps.roll.notify(
      'A daemon restart is running; the web interface answers when it is done.',
      'info'
    )
    return
  }
  let choice: WebDialogChoice | undefined
  try {
    choice = await deps.dialog.select<WebDialogChoice>({
      title: 'PTY web interface',
      placeholder: 'Open it, or restart the daemon',
      options,
    })
  } catch (error) {
    deps.debug('web.dialog.failed', { error: String(error) })
    return
  }
  if (choice === undefined) return
  if (choice === 'open') {
    await openWebPage(deps)
    return
  }
  await confirmRoll({
    ...deps.roll,
    running: deps.running,
    confirm: (prompt: RestartPrompt) => deps.dialog.confirm(prompt),
  })
}
