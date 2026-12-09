import { describe, expect, test } from 'bun:test'

import type { Plugin } from '@opencode/plugin/tui'

import { OriginClaim } from '../src/shared/notice.ts'
import type { DaemonStatus } from '../src/tui/daemon-state.ts'
import {
  openWebDialog,
  openWebPage,
  type WebDialogChoice,
  type WebDialogDeps,
  webDialogOptions,
} from '../src/tui/web-dialog.ts'
import type { WebRoute } from '../src/tui/web-state.ts'

/**
 * The footer's dialog, against a fake host dialog.
 *
 * The fake is the shape the SDK hands over (`select`, `confirm`), modelled on the one
 * `tui-settings-page.test.ts` builds for `keymap.layer`: the dialog's own rendering belongs
 * to the host, and what this file has to pin is which option leads to which call - and that
 * a roll is only ever reached through the confirm.
 */

/** What the dialog asked, in order. */
interface Asked {
  readonly selects: {
    title: string
    options: readonly { value: string; title: string; disabled?: boolean }[]
  }[]
  readonly confirms: { title: string; message: string }[]
}

function dialog(
  choice: WebDialogChoice | undefined,
  answer = false
): {
  asked: Asked
  port: Pick<Plugin.Context['ui']['dialog'], 'select' | 'confirm'>
} {
  const asked: Asked = { selects: [], confirms: [] }
  return {
    asked,
    port: {
      select: async <Value>(options: {
        title: string
        options: readonly { value: Value; title: string; disabled?: boolean }[]
      }) => {
        asked.selects.push(options as never)
        return choice as Value | undefined
      },
      confirm: async (options: { title: string; message: string }) => {
        asked.confirms.push(options)
        return answer
      },
    } as unknown as Pick<Plugin.Context['ui']['dialog'], 'select' | 'confirm'>,
  }
}

function deps(
  over: Partial<WebDialogDeps> & { choice?: WebDialogChoice; confirmed?: boolean } = {}
): {
  deps: WebDialogDeps
  asked: Asked
  toasts: { message: string; variant: string }[]
  counted: { rolls: number }
} {
  const { choice, confirmed, ...rest } = over
  const fake = dialog(choice, confirmed ?? false)
  const toasts: { message: string; variant: string }[] = []
  const counted: { rolls: number } = { rolls: 0 }
  const panel: { daemon: DaemonStatus } = { daemon: { restarting: false, pid: null } }
  const built: WebDialogDeps = {
    route: 'pairing',
    rolling: false,
    running: 0,
    dialog: fake.port,
    webOpen: async () => 'http://127.0.0.1:4200',
    roll: {
      client: {
        rpc: () => ({
          restartDaemon: async () => {
            counted.rolls += 1
            return { restarted: true, oldPid: 100, newPid: 200 }
          },
        }),
      } as unknown as Plugin.Context['client'],
      update: (mutate) => mutate(panel),
      claim: new OriginClaim(() => 'roll-1'),
      notify: (message, variant) => toasts.push({ message, variant }),
      debug: () => {},
    },
    debug: () => {},
    ...rest,
  }
  return { deps: built, asked: fake.asked, toasts, counted }
}

describe('webDialogOptions', () => {
  // The pairing URL carries the capability token and only a daemon that serves `/pairing`
  // can hand one over. Opening a browser against an older one lands on a pairing screen
  // with nothing to pair against, which reads as a broken page.
  test('disables opening in a browser when the daemon is too old', () => {
    const [open] = webDialogOptions('absent', false)
    expect(open?.value).toBe('open')
    expect(open?.disabled).toBe(true)
    expect(open?.description).toContain('restart')
    // The restart it points at is still offered.
    expect(webDialogOptions('absent', false)[1]?.disabled).toBe(false)
  })

  test('offers the browser whenever a server answers, or could be started', () => {
    for (const route of ['pairing', 'unreachable'] satisfies WebRoute[]) {
      expect(webDialogOptions(route, false)[0]?.disabled).toBe(false)
    }
  })

  test('disables the roll while one runs: two rolls are how a machine gets two daemons', () => {
    const [, restart] = webDialogOptions('pairing', true)
    expect(restart?.value).toBe('restart')
    expect(restart?.disabled).toBe(true)
    expect(restart?.description).toContain('already running')
  })

  test('names both options, and says what the roll costs', () => {
    const options = webDialogOptions('pairing', false)
    expect(options.map((option) => option.title)).toEqual([
      'Open in browser',
      'Restart the PTY daemon',
    ])
    expect(options[1]?.description).toContain('Ends every running session')
  })
})

describe('openWebDialog', () => {
  test('asks, and opens the browser through the server half when that is the answer', async () => {
    let opened = 0
    const built = deps({
      choice: 'open',
      webOpen: async () => {
        opened += 1
        return 'http://127.0.0.1:4200'
      },
    })
    await openWebDialog(built.deps)

    expect(built.asked.selects[0]?.title).toBe('PTY web interface')
    expect(opened).toBe(1)
    // The origin alone: a token in this process could be toasted, logged or copied, which
    // is exactly why the server half does the opening.
    expect(built.toasts[0]?.message).toBe('PTY web interface opened at http://127.0.0.1:4200.')
    expect(built.toasts[0]?.message).not.toContain('#token')
  })

  test('a dismissal does nothing at all', async () => {
    let opened = 0
    const built = deps({
      webOpen: async () => {
        opened += 1
        return 'http://127.0.0.1:4200'
      },
    })
    await openWebDialog(built.deps)
    expect(opened).toBe(0)
    expect(built.toasts).toHaveLength(0)
    expect(built.asked.confirms).toHaveLength(0)
  })

  test('restarting asks first when sessions would end, and rolls once confirmed', async () => {
    const built = deps({ choice: 'restart', confirmed: true, running: 3 })
    await openWebDialog(built.deps)
    await Bun.sleep(10)

    expect(built.asked.confirms[0]?.title).toBe('Restart the PTY daemon?')
    expect(built.asked.confirms[0]?.message).toContain('This ends 3 sessions.')
    expect(built.counted.rolls).toBe(1)
  })

  test('a declined restart rolls nothing', async () => {
    const built = deps({ choice: 'restart', confirmed: false, running: 1 })
    await openWebDialog(built.deps)
    await Bun.sleep(10)

    expect(built.asked.confirms).toHaveLength(1)
    expect(built.counted.rolls).toBe(0)
    expect(built.toasts).toHaveLength(0)
  })

  test('a machine with nothing running rolls without a question', async () => {
    const built = deps({ choice: 'restart', running: 0 })
    await openWebDialog(built.deps)
    await Bun.sleep(10)

    expect(built.asked.confirms).toHaveLength(0)
    expect(built.counted.rolls).toBe(1)
  })

  // Nothing to pick: an old daemon while a roll runs. A dead picker would look like a broken
  // row, so the line says why instead.
  test('says why instead of offering a picker with nothing in it', async () => {
    const built = deps({ route: 'absent', rolling: true })
    await openWebDialog(built.deps)

    expect(built.asked.selects).toHaveLength(0)
    expect(built.toasts[0]?.message).toContain('restart is running')
  })

  test('a host that cannot draw the picker does not take the line down', async () => {
    const built = deps({
      choice: 'open',
      dialog: {
        select: async () => {
          throw new Error('no dialogs here')
        },
        confirm: async () => false,
      } as never,
    })
    await expect(openWebDialog(built.deps)).resolves.toBeUndefined()
    expect(built.toasts).toHaveLength(0)
  })
})

describe('openWebPage', () => {
  test('reports a failure rather than swallowing it', async () => {
    const built = deps({
      webOpen: async () => {
        throw new Error('the daemon is gone')
      },
    })
    await openWebPage(built.deps)
    expect(built.toasts[0]?.variant).toBe('error')
    expect(built.toasts[0]?.message).toContain('the daemon is gone')
  })

  test('says so when the answer carries no address', async () => {
    const built = deps({ webOpen: async () => null })
    await openWebPage(built.deps)
    expect(built.toasts[0]?.variant).toBe('warning')
    expect(built.toasts[0]?.message).toContain('did not answer with an address')
  })
})
