import type { Plugin } from '@opencode/plugin/tui'

import type { OriginClaim } from '../shared/notice.ts'
import { daemonRestartFromData, PtyServerRpc } from '../v2/rpc.ts'
import { type DaemonHolder, noteDaemonRestarted, noteDaemonRestarting } from './daemon-state.ts'
import { sessionCountLabel } from './panel-state.ts'

/**
 * Rolling the daemon.
 *
 * The daemon is machine state that every opencode instance shares, so the roll
 * is asked of the half that owns the client - the server half, over the plugin's
 * own RPC. The TUI cannot do it itself: it is a different process, and the
 * daemon belongs to the server.
 *
 * Three pieces, because three surfaces ask for the same roll and none of them may
 * grow its own copy: `rollDaemon` does it, `restartPrompt` says what it costs, and
 * `confirmRoll` asks first when there is something to lose. The footer's line, the
 * web dialog and `/pty restart` all come through here.
 */

/** What the action needs from the panel's wiring. */
export interface DaemonRollDeps {
  /** The host's client, for the plugin's own RPC. */
  readonly client: Plugin.Context['client']
  /**
   * The panel's state, through the store.
   *
   * A mutator rather than the state itself: the line is drawn from the store, so
   * a change that does not go through it would not reach the screen.
   */
  readonly update: (mutate: (draft: DaemonHolder) => void) => void
  /**
   * The ids of the actions this surface started.
   *
   * The roll is announced to every surface, and this one shows the answer itself -
   * so it has to recognise its own notice and stay quiet.
   */
  readonly claim: OriginClaim
  /** Say what happened, where the reader will see it. */
  readonly notify: (message: string, variant: 'info' | 'success' | 'warning' | 'error') => void
  /** The panel's own trace, for a reader who wants to see what was asked. */
  readonly debug: (event: string, detail?: unknown) => void
}

/**
 * Roll the daemon, and say what it did.
 *
 * The line says "restarting..." while it runs, and the answer becomes a toast: a roll
 * that ended with a different pid, one that found nothing to roll, or a failure that is
 * reported rather than swallowed.
 */
export function rollDaemon(deps: DaemonRollDeps): void {
  // Claimed before the request goes out: the notice can arrive before the answer
  // does, and an id claimed afterwards would miss it.
  const actionId = deps.claim.start()
  deps.update((draft) => noteDaemonRestarting(draft))
  deps.debug('daemon.restart.requested', { actionId })
  void deps.client
    .rpc(PtyServerRpc)
    .restartDaemon({ actionId })
    .then((raw: unknown) => {
      const answer = daemonRestartFromData(raw)
      deps.update((draft) => noteDaemonRestarted(draft, answer?.newPid ?? null))
      if (answer === null) {
        deps.notify('The daemon did not answer the restart.', 'warning')
        return
      }
      deps.notify(
        answer.restarted
          ? `PTY daemon restarted: old pid ${answer.oldPid ?? 'none'}, new pid ${answer.newPid ?? 'none'}.`
          : 'There is no PTY daemon to restart.',
        answer.restarted ? 'success' : 'warning'
      )
    })
    .catch((error: unknown) => {
      deps.update((draft) => noteDaemonRestarted(draft, null))
      deps.notify(
        `The PTY daemon could not be restarted: ${error instanceof Error ? error.message : String(error)}`,
        'error'
      )
    })
}

/** What a reader is asked before a roll that would end something. */
export interface RestartPrompt {
  readonly title: string
  readonly message: string
  readonly label: { readonly confirm: string; readonly cancel: string }
}

/**
 * The question, with the count in it.
 *
 * It says what the roll costs AND what it does not: a reader hesitating over "restart"
 * is deciding whether the archive survives and whether the rest of the machine is
 * affected, and both answers are yes-safe. Their output stays in the archive, where a
 * rolled session is marked lost - which is the one thing they will see afterwards and
 * should not have to discover.
 */
export function restartPrompt(running: number): RestartPrompt {
  return {
    title: 'Restart the PTY daemon?',
    message: `This ends ${sessionCountLabel(running)}. Their output stays in the archive, where they are marked lost. Nothing else on this machine is affected.`,
    label: { confirm: 'Restart', cancel: 'Keep them' },
  }
}

export interface ConfirmRollDeps extends DaemonRollDeps {
  /** How many sessions the roll would end. */
  readonly running: number
  /** The host's own confirm dialog. */
  readonly confirm: (prompt: RestartPrompt) => Promise<boolean | undefined>
}

/**
 * Ask, then roll - or roll straight away when there is nothing to end.
 *
 * A machine with no running session has nothing to lose from the roll, and a question
 * with no consequence is one a reader learns to dismiss without reading.
 */
export async function confirmRoll(deps: ConfirmRollDeps): Promise<void> {
  if (deps.running <= 0) {
    rollDaemon(deps)
    return
  }
  let answer: boolean | undefined
  try {
    answer = await deps.confirm(restartPrompt(deps.running))
  } catch (error) {
    // A host that cannot draw a dialog is not a machine that agreed to a roll.
    deps.debug('daemon.restart.confirm.failed', { error: String(error) })
    deps.notify('The restart was not confirmed, so nothing was rolled.', 'warning')
    return
  }
  if (answer === true) rollDaemon(deps)
}
