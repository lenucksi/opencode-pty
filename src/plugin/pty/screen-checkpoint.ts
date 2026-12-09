/**
 * The screen I-frame.
 *
 * `pty_screen` and the TUI panel rebuild a screen by replaying raw VT bytes into a
 * throwaway emulator. A ring buffer keeps only the last megabyte, so for a program
 * that paints its frame once and then only changes cells (an OpenTUI app, htop,
 * a JS build TUI) the retained bytes no longer contain the original frame: the
 * resulting screen is sparse fragments on a blank background.
 *
 * An I-frame is a small ANSI string that paints the complete visible screen into
 * a fresh emulator, plus the plain scrollback lines and the cursor/alternate
 * state. It is created while the beginning is still retained, and saved by
 * session id. A later screen request replays `iframe + bytes since the iframe`
 * instead of the truncated tail. No emulator is kept per session - the ~21 MB
 * instance is still created only for the duration of a render.
 */

import type { RingBuffer } from './buffer.ts'
import { logPtyEvent } from './plugin-log.ts'
import type { StyledRun } from './screen-style.ts'
import { renderScreen, type ScreenSnapshot } from './screen.ts'

export interface ScreenCheckpoint {
  /** Absolute character offset the frame represents. */
  offset: number
  /** ANSI that paints the complete visible frame into a fresh emulator. */
  ansi: string
  cols: number
  rows: number
  cursor: ScreenSnapshot['cursor']
  alternate: boolean
  /** Plain history rows, oldest first; styles are screen-local by design. */
  historyLines: string[]
  scrollback: number
  /**
   * Characters that were already missing when this frame was taken.
   *
   * A frame built from an already-truncated replay is the best reconstruction
   * there is, but it is not a complete one: the screen it paints has a hole in
   * it. Without this the frame would claim to be whole because its offset is
   * past the window start.
   */
  holeChars: number
}

export interface CheckpointInput {
  /** Bytes to feed the emulator: the I-frame, then everything written after it. */
  raw: string
  /** Absolute offset one past the last byte in `raw`. */
  endOffset: number
  /** Replay bound; the default "whole buffer" would cut off the I-frame. */
  bound: number
  checkpointUsed: boolean
  /** True when the replay cannot be complete and the caller must say so. */
  partial: boolean
  truncatedChars: number
  checkpoint?: ScreenCheckpoint
}

const checkpoints = new Map<string, ScreenCheckpoint>()

/** Forget a session's frame when the session goes away. */
export function forgetCheckpoint(id: string): void {
  checkpoints.delete(id)
}

function colorSgr(prefix: number, hex: string | undefined): string | null {
  if (hex === undefined || !/^#[0-9a-f]{6}$/i.test(hex)) return null
  const r = Number.parseInt(hex.slice(1, 3), 16)
  const g = Number.parseInt(hex.slice(3, 5), 16)
  const b = Number.parseInt(hex.slice(5, 7), 16)
  return `${prefix};2;${r};${g};${b}`
}

/** SGR for one run, starting from a clean default so runs cannot bleed into each other. */
function runSgr(run: StyledRun): string {
  const codes = ['0']
  const fg = colorSgr(38, run.fg)
  const bg = colorSgr(48, run.bg)
  if (fg !== null) codes.push(fg)
  if (bg !== null) codes.push(bg)
  if (run.bold) codes.push('1')
  if (run.faint) codes.push('2')
  if (run.italic) codes.push('3')
  if (run.underline) codes.push('4')
  if (run.inverse) codes.push('7')
  if (run.strikethrough) codes.push('9')
  return `\x1b[${codes.join(';')}m`
}

/**
 * Build and remember an I-frame from a snapshot.
 *
 * `holeChars` is what the replay was already missing (see `CheckpointInput`):
 * a frame built from a truncated input paints a screen with a hole, and it has
 * to keep saying so for as long as it is used.
 */
export function makeCheckpoint(
  snapshot: ScreenSnapshot,
  offset: number,
  id?: string,
  holeChars = 0
): ScreenCheckpoint {
  const parts = ['\x1b[2J\x1b[H']
  if (snapshot.alternate) parts.push('\x1b[?1049h')
  for (let y = 0; y < snapshot.rows; y += 1) {
    parts.push(`\x1b[${y + 1};1H`)
    for (const run of snapshot.styledLines[y] ?? []) {
      parts.push(runSgr(run), run.text)
    }
    parts.push('\x1b[K')
  }
  parts.push(snapshot.cursor.visible ? '\x1b[?25h' : '\x1b[?25l')
  parts.push(`\x1b[${snapshot.cursor.y + 1};${snapshot.cursor.x + 1}H`)

  const historyCount = Math.max(0, snapshot.lines.length - snapshot.rows)
  const checkpoint: ScreenCheckpoint = {
    offset,
    ansi: parts.join(''),
    cols: snapshot.cols,
    rows: snapshot.rows,
    cursor: snapshot.cursor,
    alternate: snapshot.alternate,
    historyLines: snapshot.lines.slice(0, historyCount),
    scrollback: snapshot.scrollback,
    holeChars,
  }
  if (id !== undefined) checkpoints.set(id, checkpoint)
  return checkpoint
}

/**
 * Choose the replay input for a screen request.
 *
 * A checkpoint is usable only while the retained window still begins at or before
 * the frame: if the raw bytes written after it were dropped too, replaying from it
 * would leave a hole. In that case the result is explicitly partial.
 */
export function checkpointInput(
  id: string,
  buffer: RingBuffer,
  options: { cols: number; rows: number; scrollback: number }
): CheckpointInput {
  const checkpoint = checkpoints.get(id)
  const start = buffer.bufferStart
  // A frame whose bytes have partly fallen out of the window is STILL the best
  // reconstruction available: report it as partial, but do not throw it away.
  if (
    checkpoint !== undefined &&
    checkpoint.cols === options.cols &&
    checkpoint.rows === options.rows
  ) {
    const raw = checkpoint.ansi + buffer.sliceSince(checkpoint.offset).raw
    return {
      raw,
      endOffset: checkpoint.offset + (raw.length - checkpoint.ansi.length),
      bound: raw.length,
      checkpointUsed: true,
      // The frame can predate the retained window: its delta is then incomplete,
      // but the frame itself is still the best reconstruction available. A frame
      // that was already built from a hole stays partial even when its offset is
      // past the window start; otherwise it would claim the hole is not there.
      partial: checkpoint.holeChars > 0 || checkpoint.offset < start,
      // Two separate spans are missing: whatever the frame was already built
      // without, and whatever fell out after it.
      truncatedChars: checkpoint.holeChars + Math.max(0, start - checkpoint.offset),
      checkpoint,
    }
  }
  const raw = buffer.sliceSince(0).raw
  return {
    raw,
    endOffset: buffer.bufferEnd,
    bound: raw.length,
    checkpointUsed: false,
    partial: start > 0,
    truncatedChars: start,
  }
}

/**
 * Put the checkpoint's history back into a snapshot.
 *
 * The visible rows came from the emulator (I-frame + delta); scrollback rows are
 * plain text by contract, so they can be prepended without a second replay. The
 * delta may have scrolled more rows away - those are already in `snapshot.lines`.
 */
export function completeScreenFromCheckpoint(
  snapshot: ScreenSnapshot,
  checkpoint: ScreenCheckpoint,
  scrollback: number
): ScreenSnapshot {
  if (scrollback <= 0) return snapshot
  const visible = snapshot.lines.slice(-snapshot.rows)
  const newer = snapshot.lines.slice(0, Math.max(0, snapshot.lines.length - snapshot.rows))
  const history = [...checkpoint.historyLines, ...newer].slice(-scrollback)
  return {
    ...snapshot,
    lines: [...history, ...visible],
    historyRows: history.length,
    scrollback: Math.min(scrollback, checkpoint.scrollback + snapshot.scrollback),
  }
}

/**
 * Refresh a session's I-frame from the data path.
 *
 * Called after every append; does no rendering itself unless the frame is due.
 * The threshold keeps the delta shorter than the retained window, so a later
 * request can always rebuild from `iframe + delta` even after truncation.
 */
const CHECKPOINT_TRIGGER = 700_000
const CHECKPOINT_STEP = 200_000
/** Bounds one call, so a live writer cannot keep the renderer busy forever. */
const MAX_FRAME_ROUNDS = 3
const building = new Set<string>()
const pending = new Set<string>()

export async function noteStream(
  id: string,
  buffer: RingBuffer,
  geometry: { cols: number; rows: number; scrollback: number },
  options: { force?: boolean } = {}
): Promise<void> {
  if (building.has(id)) {
    // A forced refresh that arrives mid-render is not lost; it replays below.
    if (options.force === true) pending.add(id)
    return
  }
  if (buffer.charLength === 0) return

  building.add(id)
  try {
    let force = options.force === true
    for (let round = 0; round < MAX_FRAME_ROUNDS; round += 1) {
      const current = checkpoints.get(id)
      const since = current === undefined ? 0 : buffer.bufferEnd - current.offset
      // The first frame must also be built the moment truncation starts: a single
      // large write can push `bufferStart` past zero before any size trigger fires.
      const due = force
        ? true
        : current === undefined
          ? buffer.charLength >= CHECKPOINT_TRIGGER || buffer.bufferStart > 0
          : since >= CHECKPOINT_STEP
      if (!due) break
      force = false
      // Freeze the input synchronously, before the async emulator work: the frame
      // then belongs to exactly `input.endOffset`, whatever the writer does next.
      const input = checkpointInput(id, buffer, geometry)
      const snapshot = await renderScreen(
        input.raw,
        geometry.cols,
        geometry.rows,
        input.bound,
        geometry.scrollback
      )
      makeCheckpoint(snapshot, input.endOffset, id, input.truncatedChars)
      // Bytes that arrived during this render are the next round's business.
      if (input.endOffset >= buffer.bufferEnd) break
    }
  } catch (error) {
    logPtyEvent('warn', `screen checkpoint failed for ${id}`, error)
  } finally {
    building.delete(id)
    if (pending.delete(id)) void noteStream(id, buffer, geometry, { force: true })
  }
}
