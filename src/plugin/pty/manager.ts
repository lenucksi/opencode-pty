import type { OpencodeClient } from '@opencode-ai/sdk'
import { Terminal } from 'bun-pty'
import type { SessionNotifier } from '../../adapters/types.ts'
import { AuditLog, type AuditOrigin, toolOrigin } from './audit.ts'
import { sortSessionsByTime } from '../../web/shared/session-meta.ts'
import { FALLBACK_TERMINAL_COLS, FALLBACK_TERMINAL_ROWS } from '../constants.ts'
import {
  notifyRawOutput,
  notifySessionRemoved,
  notifySessionUpdate,
} from './manager-notifications.ts'
import { NotificationManager } from './notification-manager.ts'
import {
  type BoundedReadResult,
  type BoundedSearchResult,
  OutputManager,
} from './output-manager.ts'
import { PROTOCOL_VERSION, protocolMismatchMessage } from '../../daemon/protocol.ts'
import { exitNoticeData } from './exit-notice.ts'
import {
  checkpointInput,
  completeScreenFromCheckpoint,
  type CheckpointInput,
  forgetCheckpoint,
} from './screen-checkpoint.ts'
import { logPtyEvent } from './plugin-log.ts'
import { type BoundedRawResult, buildBoundedRaw } from './read-budget.ts'
import { ARCHIVE_REPLAY_WINDOW, renderScreen, type ScreenSnapshot } from './screen.ts'
import { SessionLifecycleManager } from './session-lifecycle.ts'
import {
  mergePersistedSessions,
  type PersistedSession,
  type PersistSessionInput,
  SessionStore,
} from './session-store.ts'
import type {
  BulkRemoveResult,
  PTYSession,
  PTYSessionInfo,
  RestoreSessionsResult,
  SpawnOptions,
} from './types.ts'
import { withSession } from './utils.ts'

/** Details about a session that is only left on disk. */
export interface MissingSessionInfo {
  id: string
  archived: true
  generation: string
  status: string
  lineCount: number
  lost?: boolean
  tail: string
}

/** Compact "which boot am I talking to" header for tool results and the API. */
export interface ServerDescription {
  generation: string
  sessions: number
  running: number
  archived: number
  persist: boolean
}

type StartReadLoop = (this: InstanceType<typeof Terminal>, ...args: unknown[]) => unknown

const proto = Terminal.prototype
// `_startReadLoop` is a private method, so reach it through Reflect and treat
// it as the typed shim below rather than asserting the whole prototype shape.
const original = Reflect.get(proto, '_startReadLoop') as StartReadLoop | undefined

if (typeof original === 'function') {
  Reflect.set(
    proto,
    '_startReadLoop',
    async function (this: InstanceType<typeof Terminal>, ...args: unknown[]) {
      await Promise.resolve() // Yield to allow event handlers to be registered
      return original.apply(this, args)
    }
  )
}

// aislop-ignore-file complexity/file-too-large -- the callback fan-out and the spawned-PTY
// patch are already separate modules; what remains is the manager itself, and there is no
// second responsibility left in it to extract.

/** The trail every mutating method below writes to. Resolves its file per write. */
const auditLog = new AuditLog()

export class PTYManager {
  private lifecycleManager = new SessionLifecycleManager()
  /**
   * Terminal size a connected web client last reported, if any.
   *
   * Remembered so a later agent-spawned session inherits the geometry the human
   * is actually looking at, instead of an arbitrary constant. Deliberately not
   * written by `pty_resize`: an agent changing one session's size says nothing
   * about the size of the human's window.
   */
  private lastClientSize: { cols: number; rows: number } | null = null

  /** Record the size a web client's terminal pane is using. */
  noteClientSize(cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return
    this.lastClientSize = { cols: Math.floor(cols), rows: Math.floor(rows) }
  }

  /** The size a new session would get right now, or null when nothing is known. */
  clientSize(): { cols: number; rows: number } | null {
    return this.lastClientSize
  }

  private outputManager = new OutputManager()
  private notificationManager = new NotificationManager()
  private notifier: SessionNotifier | null = null
  private sessionStore = new SessionStore()

  setNotifier(notifier: SessionNotifier | null): void {
    this.notifier = notifier
  }

  getNotifier(): SessionNotifier | null {
    return this.notifier ?? this.notificationManager
  }

  init(client: OpencodeClient): void {
    this.notificationManager.init(client)
    this.notifier = this.notificationManager
  }

  clearAllSessions(origin: AuditOrigin = toolOrigin()): void {
    const removedIds = this.lifecycleManager.listSessions().map((session) => session.id)
    this.lifecycleManager.clearAllSessions()
    this.sessionStore.clear()
    for (const id of removedIds) {
      forgetCheckpoint(id)
      notifySessionRemoved(id)
    }
    auditLog.record({ origin, action: 'clear', ok: true })
  }

  /**
   * Start a session, giving it a terminal size it can actually work in.
   *
   * The size a web client last reported wins, because that is the only honest
   * answer to "how wide would this run": it is the geometry a human is looking
   * at right now. A spawn with no client attached falls back to a wide, tall
   * default rather than the old 120x40, which made anything that formats a table
   * or draws a full-screen UI look broken.
   *
   * An explicit `cols`/`rows` on the call always wins over both.
   */
  spawn(opts: SpawnOptions, origin: AuditOrigin = toolOrigin()): PTYSessionInfo {
    const fallback = this.lastClientSize ?? {
      cols: FALLBACK_TERMINAL_COLS,
      rows: FALLBACK_TERMINAL_ROWS,
    }
    const session = this.lifecycleManager.spawn(
      {
        ...opts,
        cols: opts.cols ?? fallback.cols,
        rows: opts.rows ?? fallback.rows,
      },
      (session, data, offset) => {
        this.sessionStore.appendOutput(session.id, data)
        notifyRawOutput(session.id, data, offset)
      },
      async (session, exitCode) => {
        const info = this.lifecycleManager.toInfo(session)
        this.sessionStore.endSession(this.persistInput(info, session), exitCode)
        notifySessionUpdate(info)
        if (session?.notifyOnExit) {
          const activeNotifier = this.notifier ?? this.notificationManager
          logPtyEvent('info', `delivering exit notification for ${session.id}`, {
            notifier: activeNotifier.constructor?.name ?? typeof activeNotifier,
            exitCode,
          })
          await activeNotifier.sendExitNotice(exitNoticeData(session, exitCode || 0))
        }
      }
    )
    this.sessionStore.startSession(this.persistInput(session, opts))
    notifySessionUpdate(session)
    auditLog.record({
      origin,
      action: 'spawn',
      sessionId: session.id,
      ok: true,
      command: opts.command,
      ...(opts.args === undefined ? {} : { args: opts.args }),
      ...(opts.workdir === undefined ? {} : { workdir: opts.workdir }),
      ...(opts.harness === undefined ? {} : { harness: opts.harness }),
    })
    return session
  }

  write(id: string, data: string, origin: AuditOrigin = toolOrigin()): boolean {
    const ok = withSession(
      this.lifecycleManager,
      id,
      (session) => this.outputManager.write(session, data),
      false
    )
    auditLog.recordInput(origin, id, Buffer.byteLength(data, 'utf8'), ok)
    return ok
  }

  read(id: string, offset: number = 0, limit?: number, budget?: number): BoundedReadResult | null {
    const live = withSession(
      this.lifecycleManager,
      id,
      (session) => this.outputManager.read(session, offset, limit, budget),
      null
    )
    return live ?? this.sessionStore.read(id, offset, limit)
  }

  search(
    id: string,
    pattern: RegExp,
    offset: number = 0,
    limit?: number,
    budget?: number
  ): BoundedSearchResult | null {
    const live = withSession(
      this.lifecycleManager,
      id,
      (session) => this.outputManager.search(session, pattern, offset, limit, budget),
      null
    )
    return live ?? this.sessionStore.search(id, pattern, offset, limit)
  }

  list(): PTYSessionInfo[] {
    const live = this.lifecycleManager.listSessions().map((s) => this.lifecycleManager.toInfo(s))
    return sortSessionsByTime(mergePersistedSessions(live, this.sessionStore.list()))
  }

  /**
   * The live session object, including the PTY handle and the buffer.
   *
   * `get` returns the serialisable view, which is what most callers want. This is
   * for the ones that need something the view cannot carry: the running process
   * itself, the screen state, the buffer object. Returns null for an unknown or
   * already-archived id rather than reaching into the store, because an archived
   * transcript has no live process to inspect.
   */
  getSession(id: string): PTYSession | null {
    return withSession(this.lifecycleManager, id, (session) => session, null)
  }

  get(id: string): PTYSessionInfo | null {
    const live = withSession(
      this.lifecycleManager,
      id,
      (session) => this.lifecycleManager.toInfo(session),
      null
    )
    if (live) return live

    const archived = this.sessionStore.get(id)
    if (!archived) return null
    const [merged] = mergePersistedSessions([], [archived])
    return merged ?? null
  }

  /**
   * Transcript of a session exactly as it was emitted (control characters
   * included), live or from the archive. Callers normalise as they need.
   */
  getSessionLog(id: string, options: { tail?: number } = {}): string | null {
    const live = withSession(
      this.lifecycleManager,
      id,
      (session) => session.buffer.sliceSince(0).raw,
      null
    )
    const raw = live ?? this.sessionStore.readRaw(id)
    if (raw === null) return null
    if (options.tail === undefined) return raw

    const lines = raw.split('\n')
    if (lines.at(-1) === '') lines.pop()
    return lines.slice(Math.max(0, lines.length - options.tail)).join('\n')
  }

  /** Archive entries restored at startup, marked lost if they were running. */
  loadPersistedSessions(): PersistedSession[] {
    return this.sessionStore.markStaleAsLost()
  }

  /**
   * What a caller needs when a session id is unknown: whether it exists in the
   * archive, which boot owned it, and its last output.
   */
  describeMissingSession(id: string): MissingSessionInfo | null {
    const archived = this.sessionStore.get(id)
    if (!archived) return null

    return {
      id,
      archived: true,
      generation: archived.generation,
      status: archived.status,
      lineCount: archived.lineCount,
      ...(archived.lost ? { lost: true } : {}),
      tail: this.getSessionLog(id, { tail: 5 }) ?? '',
    }
  }

  /** Orientation for tool results: which boot this is and what is on disk. */
  describeServer(): ServerDescription {
    const sessions = this.list()
    return {
      generation: this.sessionStore.getGeneration(),
      sessions: sessions.length,
      running: sessions.filter((session) => session.status === 'running').length,
      archived: sessions.filter((session) => session.archived).length,
      persist: this.sessionStore.isEnabled(),
    }
  }

  /** Session info plus the fields the archive needs to reach the parent later. */
  private persistInput(
    info: PTYSessionInfo,
    parent: {
      parentSessionId?: string
      parentAgent?: string
      parentSessionTitle?: string
      source?: 'opencode' | 'mcp'
      harness?: string
    }
  ): PersistSessionInput {
    return {
      ...info,
      ...(parent.parentSessionId === undefined ? {} : { parentSessionId: parent.parentSessionId }),
      ...(parent.parentAgent === undefined ? {} : { parentAgent: parent.parentAgent }),
      ...(parent.parentSessionTitle === undefined
        ? {}
        : { parentSessionTitle: parent.parentSessionTitle }),
      ...(parent.source === undefined ? {} : { source: parent.source }),
      ...(parent.harness === undefined ? {} : { harness: parent.harness }),
    }
  }

  setSessionStore(store: SessionStore): void {
    this.sessionStore.close()
    this.sessionStore = store
  }

  getSessionStore(): SessionStore {
    return this.sessionStore
  }

  /**
   * Return the raw buffer suffix starting at `since`. `byteLength` is the real
   * UTF-8 byte length of `raw` (not the UTF-16 code-unit count), matching the
   * plain-buffer endpoint.
   */
  /**
   * The session's screen, rendered from its own output.
   *
   * The WHOLE retained buffer is replayed, not a window. A full-screen program does
   * not repaint the whole screen: htop writes its header once and then only the
   * parts that move, so a window that covers the last few hundred kilobytes leaves
   * every row that was painted before it blank. Measured on a live htop: the last
   * 256 kB produced a screen whose top rows were fragments, the whole 1.2 MB buffer
   * produced the real one - for about the same cost.
   *
   * The transfer is the caller's concern: this runs wherever the buffer lives, so a
   * daemon answers with the screen instead of shipping the bytes.
   */
  async screen(
    id: string,
    options: { cols?: number; rows?: number; scrollback?: number; chars?: number } = {}
  ): Promise<ScreenSnapshot | null> {
    const info = await this.get(id)
    if (info === null) return null
    const cols = options.cols ?? info.cols
    const rows = options.rows ?? info.rows
    const scrollback = options.scrollback ?? 0
    const buffer = withSession(this.lifecycleManager, id, (session) => session.buffer, null)
    let input: CheckpointInput
    if (buffer === null) {
      // An archived session has no ring buffer and no live I-frame: bounded replay.
      const transcript = this.sessionStore.readRaw(id) ?? ''
      input = {
        raw: transcript,
        endOffset: transcript.length,
        bound: options.chars ?? ARCHIVE_REPLAY_WINDOW,
        checkpointUsed: false,
        partial: false,
        truncatedChars: 0,
      }
    } else if (options.chars !== undefined) {
      // A caller that names a smaller replay window gets exactly that; an I-frame
      // would be cut off by the bound and could not be trusted.
      input = {
        raw: buffer.sliceSince(0).raw,
        endOffset: buffer.bufferEnd,
        bound: options.chars,
        checkpointUsed: false,
        partial: buffer.bufferStart > 0,
        truncatedChars: buffer.bufferStart,
      }
    } else {
      input = checkpointInput(id, buffer, { cols, rows, scrollback })
    }
    const snapshot = await renderScreen(input.raw, cols, rows, input.bound, scrollback)
    const complete =
      input.checkpoint === undefined
        ? snapshot
        : completeScreenFromCheckpoint(snapshot, input.checkpoint, scrollback)
    return {
      ...complete,
      partial: input.partial,
      truncatedChars: input.truncatedChars,
    }
  }

  getRawBuffer(
    id: string,
    since?: number
  ): { raw: string; byteLength: number; offset: number } | null {
    const live = withSession(
      this.lifecycleManager,
      id,
      (session) => {
        const { raw, offset } = session.buffer.sliceSince(since ?? 0)
        return {
          raw,
          byteLength: new TextEncoder().encode(raw).length,
          offset,
        }
      },
      null
    )

    if (live) return live

    const text = this.sessionStore.readRaw(id)
    if (text === null) return null
    const from = Math.min(Math.max(0, since ?? 0), text.length)
    const raw = text.slice(from)
    // The archived branch used to report the *end* of the transcript as the
    // offset while the live branch reported the *start* of the slice. Callers
    // that treat `offset` as a resume cursor silently jumped to the end of every
    // archived session.
    return { raw, byteLength: new TextEncoder().encode(raw).length, offset: from }
  }

  /**
   * Raw character stream from an absolute offset, bounded by a character budget.
   *
   * This is the paging primitive that makes a cut line recoverable. Line-based
   * `offset`/`limit` cannot resume inside a line that was cut, so a long line
   * either had to be re-read from its start or lost. Following `nextSince` here
   * re-assembles the original stream exactly, character for character.
   *
   * Offsets are **characters**, matching `RingBuffer`'s internal accounting, not
   * UTF-8 bytes. The two diverge on any non-ASCII output, which is common in
   * box-drawing and emoji-heavy TUIs.
   */
  readSince(id: string, since: number, budget?: number): BoundedRawResult | null {
    const from = Math.max(0, Math.floor(since))
    const live = withSession(
      this.lifecycleManager,
      id,
      (session) => {
        const { raw, offset } = session.buffer.sliceSince(from)
        return buildBoundedRaw(raw, offset, budget)
      },
      null
    )
    if (live) return live

    const text = this.sessionStore.readRaw(id)
    if (text === null) return null
    const start = Math.min(from, text.length)
    return buildBoundedRaw(text.slice(start), start, budget)
  }

  kill(id: string, cleanup: boolean = false, origin: AuditOrigin = toolOrigin()): boolean {
    const ok = this.killSession(id, cleanup)
    auditLog.record({ action: 'kill', origin, sessionId: id, ok })
    return ok
  }

  /**
   * The kill itself, without a trail entry.
   *
   * `bulkRemove` and `cleanupBySession` remove several sessions as one action and
   * record that action once; a call through here keeps them from writing a kill
   * per row.
   */
  private killSession(id: string, cleanup: boolean): boolean {
    const success = this.lifecycleManager.kill(id, cleanup)
    if (!success) {
      // Not live (anymore), but maybe archived: removing it there is what makes
      // it disappear from the UI for good.
      const removedArchive = this.sessionStore.remove(id)
      if (removedArchive) notifySessionRemoved(id)
      return removedArchive
    }
    if (cleanup) {
      forgetCheckpoint(id)
      this.sessionStore.remove(id)
      notifySessionRemoved(id)
    }
    return success
  }

  /**
   * Remove many sessions in one call and report what happened to each id.
   *
   * Two kinds of target, and only one of them can be taken back:
   *
   * - an archived session moves to the trash, and `restoreSessions` brings it
   *   back. Its output is a file that changed place.
   * - a live session is killed with `cleanup`, which clears the buffer without
   *   ever writing an archive. There is nothing to move, so nothing to restore.
   *
   * Reported rather than summarised for the same reason the ids are not guessed:
   * the caller needs to warn before the call, and a total cannot carry it.
   */
  bulkRemove(ids: string[], origin: AuditOrigin = toolOrigin()): BulkRemoveResult {
    // Presence in the lifecycle map is not the test. A session leaves that map
    // only on `kill(cleanup)`, so an exited one is still in it - and an exited
    // session is precisely the case whose output is on disk and therefore
    // restorable. Asking "is it running" is what separates the two kinds.
    const running = new Set(
      this.lifecycleManager
        .listSessions()
        .filter((session) => session.status === 'running' || session.status === 'killing')
        .map((session) => session.id)
    )
    const result: BulkRemoveResult = { removed: [], killed: [], failed: [] }

    for (const id of ids) {
      // Through `kill` for both kinds, not only the running one. It is the single
      // path that clears the lifecycle map and the archive together, and a
      // finished session is still in that map: removing only its archive leaves
      // a row in `list()` that no longer has an output buffer behind it, so the
      // item stays on screen and clicking it yields nothing.
      const wasRunning = running.has(id)
      if (!this.killSession(id, true)) {
        result.failed.push(id)
        continue
      }
      if (wasRunning) result.killed.push(id)
      else result.removed.push(id)
    }

    auditLog.record({
      action: 'bulk_remove',
      origin,
      ok: result.removed.length > 0 || result.killed.length > 0,
    })
    return result
  }

  /**
   * Put removed sessions back.
   *
   * Only ids that `bulkRemove` reported as `removed` can come back. A killed
   * session has no archive, so it lands in `failed` rather than appearing to
   * succeed - a restore that reports success and leaves nothing behind is the
   * one failure mode an undo must not have.
   */
  restoreSessions(ids: string[], origin: AuditOrigin = toolOrigin()): RestoreSessionsResult {
    const result: RestoreSessionsResult = { restored: [], failed: [] }

    for (const id of ids) {
      if (this.sessionStore.restore(id)) result.restored.push(id)
      else result.failed.push(id)
    }

    auditLog.record({ action: 'restore', origin, ok: result.restored.length > 0 })
    return result
  }

  resize(id: string, cols?: number, rows?: number, origin: AuditOrigin = toolOrigin()): boolean {
    const ok = this.lifecycleManager.resize(id, cols, rows)
    auditLog.record({ action: 'resize', origin, sessionId: id, ok })
    return ok
  }

  cleanupBySession(parentSessionId: string): void {
    const removedIds = this.lifecycleManager
      .listSessions()
      .filter((session) => session.parentSessionId === parentSessionId)
      .map((session) => session.id)
    this.lifecycleManager.cleanupBySession(parentSessionId)
    for (const id of removedIds) {
      forgetCheckpoint(id)
      notifySessionRemoved(id)
    }
    for (const entry of this.sessionStore.list()) {
      if (entry.parentSessionId === parentSessionId && this.sessionStore.remove(entry.id)) {
        notifySessionRemoved(entry.id)
      }
    }
  }
}

export const manager = new PTYManager()

export function initManager(opcClient: OpencodeClient): void {
  manager.init(opcClient)
}

export function setManagerNotifier(notifier: SessionNotifier | null): void {
  manager.setNotifier(notifier)
}

// The daemon is the only PTY owner: every tool call goes to it over IPC below.
import { defaultSocketPath, socketAnswers } from '../../client/daemon-start.ts'
import { isProcessAlive, PtyClient, sharedDaemonPid } from '../../client/pty-client.ts'

let _ptyClient: PtyClient | null = null

/**
 * Install the process-wide client.
 *
 * `connectToDaemon` is the production path. This seam is for a caller that already
 * holds a client — a harness, and the tests that must not spawn a daemon — so
 * `getPtyManager()` answers from it instead of opening a second socket.
 */
export function setPtyClient(client: PtyClient | null): void {
  _ptyClient = client
}

/**
 * The surface tool calls and web handlers use.
 *
 * A connected client in every process that serves a conversation; the in-process
 * manager remains reachable because it IS the daemon's implementation, and because a
 * test that drives `PTYServer` directly needs it.
 */
export function getPtyManager(): PTYManager | PtyClient {
  return _ptyClient ?? manager
}

export async function connectToDaemon(
  options: {
    socketPath?: string
    stateDir?: string
    daemonBin?: string
    allowStart?: boolean
    /** Environment a daemon started by this client should carry. */
    env?: Record<string, string | undefined>
  } = {}
): Promise<void> {
  const client = _ptyClient ?? new PtyClient(options)
  _ptyClient = client
  await client.connect()
  client.startHeartbeat()
  await reportProtocolVersion(client)
}

/**
 * Say so when the daemon speaks another version of the protocol.
 *
 * The daemon outlives the host: a new plugin can meet a daemon that was started
 * long ago. The version is what tells the two apart, and a mismatch that is only
 * discovered as a missing method is a bad afternoon.
 */
async function reportProtocolVersion(client: PtyClient): Promise<void> {
  try {
    const pong = await client.ping()
    const theirs = pong.protocolVersion
    if (typeof theirs !== 'number') {
      logPtyEvent(
        'warn',
        'the daemon speaks no protocol version; it predates the versioned protocol'
      )
      return
    }
    if (theirs !== PROTOCOL_VERSION) {
      logPtyEvent('warn', protocolMismatchMessage(theirs, PROTOCOL_VERSION), {
        daemon: theirs,
        client: PROTOCOL_VERSION,
      })
    }
  } catch (error) {
    logPtyEvent('warn', 'the daemon did not answer the version check', error)
  }
}

/**
 * Which process is the daemon, or null when nobody runs one.
 *
 * The daemon's own answer when this instance talks to one: the pid file only
 * guesses, and a file left behind by a daemon that died names a process that is
 * gone. The file is still read when nothing is connected, but only a live process
 * counts.
 */
export async function daemonPid(): Promise<number | null> {
  if (_ptyClient) return _ptyClient.daemonPid()
  const pid = sharedDaemonPid()
  return pid !== null && isProcessAlive(pid) ? pid : null
}

/**
 * Stop the daemon and start a fresh one.
 *
 * The daemon belongs to the machine: every instance talks to the same socket, so a
 * restart is machine-wide. A machine without one has nothing to restart, and a
 * restart must not start what is not there.
 */
export async function restartDaemon(origin: AuditOrigin = toolOrigin()): Promise<{
  oldPid: number | null
  newPid: number | null
}> {
  if (_ptyClient) return _ptyClient.restartDaemon(origin)
  const pid = sharedDaemonPid()
  // A pid file naming a dead process is not a daemon to restart. Without the
  // socket check, `restart` silently starts one and calls that a restart.
  if (pid === null || !isProcessAlive(pid) || !(await socketAnswers(defaultSocketPath()))) {
    return { oldPid: null, newPid: null }
  }
  const client = new PtyClient()
  try {
    return await client.restartDaemon(origin)
  } finally {
    client.disconnect()
  }
}
