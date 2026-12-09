/**
 * End-to-end for the I-frame through the real manager: a TUI-shaped session that
 * paints its header once and then writes a megabyte of positioned updates must
 * still render with that header after the ring buffer has dropped the beginning.
 *
 * Unit tests of `screen-checkpoint.ts` alone cannot catch a missing `noteStream`
 * call in the data path or a `manager.screen()` that still replays the raw tail.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { OpencodeClient } from '@opencode-ai/sdk'

import { initManager, manager } from '../src/plugin/pty/manager.ts'

beforeAll(() => {
  initManager(new OpencodeClient())
})

afterAll(() => {
  manager.clearAllSessions()
})

/**
 * Wait for the checkpoint that makes the replay complete.
 *
 * The scheduled checkpoint render is asynchronous; a fixed sleep is a race under
 * load. Poll the snapshot with a generous deadline instead of guessing how long
 * the renderer takes.
 */
async function waitForScreen(id: string, marker: string) {
  let snapshot = await manager.screen(id, { cols: 80, rows: 24, scrollback: 2000 })
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (snapshot !== null && snapshot.lines.join('\n').includes(marker)) return snapshot
    await Bun.sleep(50)
    snapshot = await manager.screen(id, { cols: 80, rows: 24, scrollback: 2000 })
  }
  return snapshot
}

describe('manager.screen with a truncated TUI session', () => {
  it('keeps the frame that was painted before the cut', async () => {
    const session = manager.spawn({
      command: 'bash',
      args: [
        '-lc',
        "printf '\\033[2J\\033[HHEADER-ONCE\\r\\n'; for i in $(seq 1 20000); do printf '\\033[2;1H%080d' \"$i\"; done",
      ],
      description: 'TUI-shaped stream past the ring buffer cap',
      cols: 80,
      rows: 24,
    })

    // The process is short; wait for it to finish so all callbacks and the
    // scheduled checkpoint renders have run.
    for (let i = 0; i < 200; i += 1) {
      if (manager.getSession(session.id)?.status === 'exited') break
      await Bun.sleep(50)
    }
    const snapshot = await waitForScreen(session.id, 'HEADER-ONCE')
    expect(snapshot).not.toBeNull()
    if (snapshot === null) return

    expect(snapshot.lines.join('\n')).toContain('HEADER-ONCE')
    // A render can still be in flight when the window slides past the frame, and
    // then the delta really is gone. The frame must still paint the header, and a
    // gap must be disclosed rather than passed off as a complete screen.
    if (snapshot.partial) expect(snapshot.truncatedChars).toBeGreaterThan(0)
    expect(snapshot.rows).toBe(24)
  }, 20_000)
})

describe('manager.screen with a burst-writing TUI', () => {
  it('keeps the first frame when a megabyte arrives in one burst', async () => {
    const session = manager.spawn({
      command: 'bash',
      args: [
        '-lc',
        "python3 -c \"import sys; sys.stdout.write('\\033[2J\\033[HHEADER-BURST\\r\\n' + ''.join('\\033[2;1H%080d' % i for i in range(20000)))\"",
      ],
      description: 'burst TUI past the ring buffer cap',
      cols: 80,
      rows: 24,
    })
    for (let i = 0; i < 200; i += 1) {
      if (manager.getSession(session.id)?.status === 'exited') break
      await Bun.sleep(50)
    }
    const snapshot = await waitForScreen(session.id, 'HEADER-BURST')
    expect(snapshot).not.toBeNull()
    if (snapshot === null) return
    expect(snapshot.lines.join('\n')).toContain('HEADER-BURST')
  }, 20_000)
})
