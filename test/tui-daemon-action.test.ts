import { describe, expect, it } from 'bun:test'

import type { Plugin } from '@opencode/plugin/tui'

import { OriginClaim } from '../src/shared/notice.ts'
import {
  confirmRoll,
  type DaemonRollDeps,
  restartPrompt,
  rollDaemon,
} from '../src/tui/daemon-action.ts'
import type { DaemonStatus } from '../src/tui/daemon-state.ts'

/**
 * The daemon's roll, and the question that comes before it.
 *
 * The action is asked of the half that owns the client, so what is tested here is how it
 * asks: the line says "restarting..." while the roll runs, the answer becomes a toast, a
 * failure is reported rather than swallowed - and a roll that would end sessions asks first,
 * with the count and the archive's survival in the question.
 */

/** A state to watch, and the drafts it was given. */
function state(): { daemon: DaemonStatus; updates: number } {
  return { daemon: { restarting: false, pid: null }, updates: 0 }
}

/** The client, with the roll answering whatever the case needs. */
function client(answer: unknown, fail?: Error): Plugin.Context['client'] {
  return {
    rpc: () => ({
      restartDaemon: async () => {
        if (fail) throw fail
        return answer
      },
    }),
  } as unknown as Plugin.Context['client']
}

/** The roll's deps, with the client and the recorder a case needs. */
function deps(answer: unknown, fail?: Error) {
  const panel = state()
  const toasts: { message: string; variant: 'info' | 'success' | 'warning' | 'error' }[] = []
  const roll: DaemonRollDeps = {
    client: client(answer, fail),
    update: (mutate) => {
      panel.updates += 1
      mutate(panel)
    },
    claim: new OriginClaim(() => 'roll-1'),
    notify: (message, variant) => toasts.push({ message, variant }),
    debug: () => {},
  }
  return { panel, toasts, roll }
}

describe("the daemon's roll", () => {
  it('says the daemon is restarting while the roll runs', async () => {
    const { panel, roll } = deps({ restarted: true, oldPid: 100, newPid: 200 })
    rollDaemon(roll)

    // The line says so before the answer arrives: a roll takes a second or two,
    // and a line that does not move reads as a click that did nothing.
    expect(panel.daemon.restarting).toBe(true)
    await Bun.sleep(10)
    expect(panel.daemon.restarting).toBe(false)
    expect(panel.daemon.pid).toBe(200)
  })

  it('says what the roll did', async () => {
    const { toasts, roll } = deps({ restarted: true, oldPid: 100, newPid: 200 })
    rollDaemon(roll)
    await Bun.sleep(10)

    expect(toasts).toHaveLength(1)
    expect(toasts[0]?.message).toContain('old pid 100')
    expect(toasts[0]?.message).toContain('new pid 200')
    expect(toasts[0]?.variant).toBe('success')
  })

  it('says there was nothing to roll', async () => {
    const { toasts, roll } = deps({ restarted: false, oldPid: 0, newPid: 0 })
    rollDaemon(roll)
    await Bun.sleep(10)

    expect(toasts[0]?.message).toContain('no PTY daemon to restart')
    expect(toasts[0]?.variant).toBe('warning')
  })

  it('says so when the answer is not one', async () => {
    const { toasts, roll } = deps('rolled')
    rollDaemon(roll)
    await Bun.sleep(10)

    expect(toasts[0]?.message).toContain('did not answer')
    expect(toasts[0]?.variant).toBe('warning')
  })

  it('reports a failed roll rather than swallowing it', async () => {
    const { panel, toasts, roll } = deps(undefined, new Error('the daemon is gone'))
    rollDaemon(roll)
    await Bun.sleep(10)

    expect(toasts[0]?.message).toContain('could not be restarted')
    expect(toasts[0]?.message).toContain('the daemon is gone')
    expect(toasts[0]?.variant).toBe('error')
    // The line is not left saying "restarting..." after a failure.
    expect(panel.daemon.restarting).toBe(false)
  })
})

describe('the question before a roll', () => {
  it('counts the sessions and says what survives', () => {
    const prompt = restartPrompt(3)
    expect(prompt.title).toBe('Restart the PTY daemon?')
    expect(prompt.message).toContain('This ends 3 sessions.')
    expect(prompt.message).toContain('output stays in the archive')
    expect(prompt.message).toContain('marked lost')
    expect(prompt.message).toContain('Nothing else on this machine is affected.')
    // The two answers are the reader's own words: "Restart" is what they are doing,
    // "Keep them" is what a cancel means here and not a bare "Cancel".
    expect(prompt.label).toEqual({ confirm: 'Restart', cancel: 'Keep them' })
  })

  it('counts one session as one, not as "1 sessions"', () => {
    expect(restartPrompt(1).message).toContain('This ends 1 session.')
  })

  it('rolls without asking when nothing would be ended', async () => {
    const { toasts, roll } = deps({ restarted: true, oldPid: 100, newPid: 200 })
    let asked = 0
    await confirmRoll({
      ...roll,
      running: 0,
      confirm: async () => {
        asked += 1
        return false
      },
    })
    await Bun.sleep(10)
    expect(asked).toBe(0)
    expect(toasts[0]?.message).toContain('new pid 200')
  })

  it('asks first, and does nothing when the reader keeps them', async () => {
    const { toasts, roll } = deps({ restarted: true, oldPid: 100, newPid: 200 })
    let asked: { title: string; message: string } | undefined
    await confirmRoll({
      ...roll,
      running: 2,
      confirm: async (prompt) => {
        asked = prompt
        return false
      },
    })
    await Bun.sleep(10)
    expect(asked?.message).toContain('This ends 2 sessions.')
    // Nothing was rolled, so nothing was said: a cancel is not an event.
    expect(toasts).toHaveLength(0)
  })

  it('rolls once the reader confirms', async () => {
    const { toasts, roll } = deps({ restarted: true, oldPid: 100, newPid: 200 })
    await confirmRoll({ ...roll, running: 1, confirm: async () => true })
    await Bun.sleep(10)
    expect(toasts[0]?.message).toContain('old pid 100')
  })

  it('treats a dismissed question as a no, and a dialog that cannot open as one too', async () => {
    const dismissed = deps({ restarted: true, oldPid: 100, newPid: 200 })
    await confirmRoll({
      ...dismissed.roll,
      running: 1,
      confirm: async () => undefined,
    })
    await Bun.sleep(10)
    expect(dismissed.toasts).toHaveLength(0)

    const broken = deps({ restarted: true, oldPid: 100, newPid: 200 })
    await confirmRoll({
      ...broken.roll,
      running: 1,
      confirm: async () => {
        throw new Error('no dialog here')
      },
    })
    await Bun.sleep(10)
    // A host that cannot draw a dialog is not a machine that agreed to a roll.
    expect(broken.toasts).toHaveLength(1)
    expect(broken.toasts[0]?.message).toContain('nothing was rolled')
    expect(broken.toasts[0]?.variant).toBe('warning')
  })
})
