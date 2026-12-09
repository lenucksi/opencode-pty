/**
 * The I-frame: a long-running fullscreen TUI must still be renderable after its
 * raw bytes have been truncated by the ring buffer.
 *
 * The failure mode measured on a real session: an opencode TUI painted its frame
 * once and then only changed cells; after ~1 MB of output the retained window no
 * longer contained the first frame, and the screen became sparse fragments on a
 * blank background. A checkpoint taken BEFORE the cut has to carry the whole
 * frame - including cursor, alternate-screen state and scrollback - so a later
 * replay can start from it instead of from the tail.
 */

import { describe, expect, it } from 'bun:test'

import { RingBuffer } from '../src/plugin/pty/buffer.ts'
import {
  checkpointInput,
  completeScreenFromCheckpoint,
  makeCheckpoint,
  noteStream,
} from '../src/plugin/pty/screen-checkpoint.ts'
import { renderScreen } from '../src/plugin/pty/screen.ts'

const COLS = 80
const ROWS = 24

/** A full frame once, then many small positioned updates - the TUI pattern. */
function tuiStream(buffer: RingBuffer, updates: number, marker: string): void {
  buffer.append(`\x1b[2J\x1b[H${marker}\r\n`)
  for (let i = 0; i < updates; i += 1) {
    buffer.append(`\x1b[${(i % (ROWS - 1)) + 2};40H${i % 10}`)
  }
}

describe('screen checkpoint (I-frame)', () => {
  // The state a render that was in flight at exit leaves behind: the frame is
  // older than the retained window, and no further byte is coming to trigger a
  // refresh. Replaying the retained bytes would paint a screen with a hole, so
  // the frame is kept - and must keep saying that it is partial.
  it('keeps a frame the window has slid past, and says it is partial', async () => {
    const buffer = new RingBuffer(100)
    const geometry = { cols: COLS, rows: ROWS, scrollback: 0 }
    buffer.append('\x1b[2J\x1b[HLATE-FRAME\r\n')
    const raw = buffer.readRaw()
    const before = await renderScreen(raw, COLS, ROWS, raw.length, 0)
    makeCheckpoint(before, buffer.bufferEnd, 'pty_stale')

    // Past the window, but far below the 200 000-character refresh trigger.
    buffer.append('x'.repeat(200))
    await noteStream('pty_stale', buffer, geometry)

    const input = checkpointInput('pty_stale', buffer, geometry)
    expect(input.checkpointUsed).toBe(true)
    expect(input.checkpoint?.ansi).toContain('LATE-FRAME')
    expect(input.partial).toBe(true)
    expect(input.truncatedChars).toBeGreaterThan(0)
  })

  // A frame built when the beginning was already gone cannot be complete, and
  // its offset is past the window start - the case that used to report `false`.
  it('marks a frame built from an already-truncated replay as partial', async () => {
    const buffer = new RingBuffer(100)
    const geometry = { cols: COLS, rows: ROWS, scrollback: 0 }
    buffer.append('\x1b[2J\x1b[HHEAD-GONE\r\n')
    buffer.append('y'.repeat(200))
    await noteStream('pty_holed', buffer, geometry)

    const input = checkpointInput('pty_holed', buffer, geometry)
    expect(input.checkpointUsed).toBe(true)
    expect(input.partial).toBe(true)
    expect(input.truncatedChars).toBeGreaterThan(0)
  })

  it('rebuilds the original frame from a checkpoint after truncation', async () => {
    const buffer = new RingBuffer(20_000)
    tuiStream(buffer, 100, 'HEADER-ONCE')
    // One checkpoint while the beginning is still retained...
    const full = buffer.readRaw()
    let snapshot = await renderScreen(full, COLS, ROWS, full.length, 2000)
    let checkpoint = makeCheckpoint(snapshot, buffer.bufferEnd, 'pty_probe')
    expect(checkpoint.ansi).toContain('HEADER-ONCE')

    // ...then refresh it often enough that the DELTA stays inside the buffer too.
    // This is the production trigger: a new I-frame before the old one's bytes
    // fall out of the ring buffer.
    for (let round = 0; round < 8; round += 1) {
      for (let i = 0; i < 500; i += 1) {
        buffer.append(`\x1b[${(i % (ROWS - 1)) + 2};40H${i % 10}`)
      }
      const input = checkpointInput('pty_probe', buffer, {
        cols: COLS,
        rows: ROWS,
        scrollback: 2000,
      })
      expect(input.checkpointUsed).toBe(true)
      snapshot = await renderScreen(input.raw, COLS, ROWS, input.bound, 2000)
      checkpoint = makeCheckpoint(snapshot, buffer.bufferEnd, 'pty_probe')
    }
    expect(buffer.bufferStart).toBeGreaterThan(0)

    const input = checkpointInput('pty_probe', buffer, { cols: COLS, rows: ROWS, scrollback: 2000 })
    expect(input.checkpointUsed).toBe(true)
    expect(input.partial).toBe(false)

    const replayed = await renderScreen(input.raw, COLS, ROWS, input.bound, 2000)
    const done = completeScreenFromCheckpoint(replayed, checkpoint, 2000)
    expect(done.lines.join('\n')).toContain('HEADER-ONCE')
    expect(typeof done.cursor.x).toBe('number')
    expect(typeof done.cursor.y).toBe('number')
    expect(done.alternate).toBe(checkpoint.alternate)
  })

  it('admits a truncated replay when there is no checkpoint', () => {
    const buffer = new RingBuffer(20_000)
    tuiStream(buffer, 4_000, 'NO-IFRAME')
    expect(buffer.bufferStart).toBeGreaterThan(0)
    const input = checkpointInput('pty_no_checkpoint', buffer, {
      cols: COLS,
      rows: ROWS,
      scrollback: 2000,
    })
    expect(input.checkpointUsed).toBe(false)
    expect(input.partial).toBe(true)
    expect(input.truncatedChars).toBeGreaterThan(0)
  })

  it('carries alternate-screen state, cursor and scrollback through the frame', async () => {
    const buffer = new RingBuffer(20_000)
    buffer.append('\x1b[?1049h')
    for (let i = 0; i < 40; i += 1) buffer.append(`history-${i}\r\n`)
    buffer.append('\x1b[2J\x1b[HHEADER\r\n\x1b[10;20H')
    const full = buffer.readRaw()
    const snapshot = await renderScreen(full, COLS, ROWS, full.length, 2000)
    expect(snapshot.alternate).toBe(true)
    // The alternate screen deliberately has no scrollback; that is asserted here
    // rather than worked around, and normal-mode history gets its own case below.
    expect(snapshot.scrollback).toBe(0)

    const checkpoint = makeCheckpoint(snapshot, buffer.bufferEnd, 'pty_state')
    expect(checkpoint.alternate).toBe(true)
    expect(checkpoint.cursor.y).toBe(9)

    // Advance past the cut and rebuild from the frame.
    for (let i = 0; i < 300; i += 1) {
      buffer.append(`\x1b[${(i % (ROWS - 1)) + 2};40H${i % 10}`)
    }
    const input = checkpointInput('pty_state', buffer, { cols: COLS, rows: ROWS, scrollback: 2000 })
    expect(input.checkpointUsed).toBe(true)
    const replayed = await renderScreen(input.raw, COLS, ROWS, input.bound, 2000)
    const done = completeScreenFromCheckpoint(replayed, checkpoint, 2000)
    expect(done.alternate).toBe(true)
    expect(done.lines.join('\n')).toContain('HEADER')
  })

  it('carries normal-mode scrollback rows through the frame', async () => {
    const buffer = new RingBuffer(20_000)
    for (let i = 0; i < 40; i += 1) buffer.append(`history-${i}\r\n`)
    buffer.append('\x1b[2J\x1b[HHEADER\r\n')
    const full = buffer.readRaw()
    const snapshot = await renderScreen(full, COLS, ROWS, full.length, 2000)
    expect(snapshot.scrollback).toBeGreaterThan(0)

    const checkpoint = makeCheckpoint(snapshot, buffer.bufferEnd, 'pty_history')
    expect(checkpoint.historyLines.length).toBeGreaterThan(0)
    for (let i = 0; i < 300; i += 1) buffer.append(`\x1b[2;40H${i % 10}`)

    const input = checkpointInput('pty_history', buffer, {
      cols: COLS,
      rows: ROWS,
      scrollback: 2000,
    })
    expect(input.checkpointUsed).toBe(true)
    const replayed = await renderScreen(input.raw, COLS, ROWS, input.bound, 2000)
    const done = completeScreenFromCheckpoint(replayed, checkpoint, 2000)
    expect(done.lines.join('\n')).toContain('history-0')
    expect(done.historyRows).toBeGreaterThan(0)
  })
})

describe('first checkpoint under a large burst', () => {
  it('is built even when the triggering append already crossed the cap', async () => {
    const buffer = new RingBuffer(20_000)
    buffer.append('\x1b[2J\x1b[HHEADER-BURST\r\n')
    // One huge chunk: the first time noteStream sees it, the head is already gone.
    buffer.append('x'.repeat(30_000))
    expect(buffer.bufferStart).toBeGreaterThan(0)

    await noteStream('pty_burst', buffer, { cols: COLS, rows: ROWS, scrollback: 2000 })
    const input = checkpointInput('pty_burst', buffer, { cols: COLS, rows: ROWS, scrollback: 2000 })
    expect(input.checkpointUsed).toBe(true)
  })
})
