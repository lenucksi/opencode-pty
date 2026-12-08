import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FALLBACK_TERMINAL_COLS, FALLBACK_TERMINAL_ROWS } from '../constants.ts'
import { INDEX_FILE, LOG_FILE, META_FILE, PREVIOUS_LOG_FILE } from './archive-files.ts'
import { readArchive, readArchiveRaw, searchArchive } from './archive-reader.ts'
import {
  emptyTrash,
  listTrash,
  moveToTrash,
  removeArchive,
  restoreFromTrash,
} from './archive-trash.ts'
import type { BoundedReadResult, BoundedSearchResult } from './output-manager.ts'
import { logPtyEvent } from './plugin-log.ts'
import { sessionsRoot } from './state-paths.ts'
import type { PTYSessionInfo } from './types.ts'

/** Everything worth keeping about a session, including who asked for it. */
export interface PersistSessionInput extends PTYSessionInfo {
  parentSessionId?: string
  parentAgent?: string
}

/** A session that only exists on disk now. */
export interface PersistedSession extends Omit<PersistSessionInput, 'charCount' | 'cols' | 'rows'> {
  /** Absent in archives written before the terminal size was recorded. */
  cols?: number
  /** Absent in archives written before the terminal size was recorded. */
  rows?: number
  /**
   * Absent in archives written before char counts were recorded. Those rows fall
   * back to `bytes`, see `mergePersistedSessions`.
   */
  charCount?: number
  archived: true
  generation: string
  endedAt?: string
  bytes: number
  truncated?: boolean
}

export interface RetentionPolicy {
  /** Newest sessions kept, older ones are pruned. */
  maxSessions: number
  /** Sessions older than this are pruned. */
  maxAgeDays: number
  /** Per session cap; beyond it the log rotates once and older output is dropped. */
  maxBytesPerSession: number
}

export const DEFAULT_RETENTION: RetentionPolicy = {
  maxSessions: 200,
  maxAgeDays: 14,
  maxBytesPerSession: 5 * 1024 * 1024,
}

export interface SessionStoreOptions {
  root?: string
  generation?: string
  enabled?: boolean
  now?: () => number
  retention?: Partial<RetentionPolicy>
  flushIntervalMs?: number
  flushBytes?: number
}

function defaultRoot(): string {
  if (process.env.OPENCODE_PTY_STATE_DIR) return process.env.OPENCODE_PTY_STATE_DIR
  if (process.env.NODE_ENV === 'test') return join(tmpdir(), 'opencode-pty-test-state')
  return sessionsRoot()
}

function defaultGeneration(now: number): string {
  return `${new Date(now).toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * A generation that survives an opencode restart *and* is shared across
 * instances (TUI + serve) within the same boot.
 *
 * Without this, every instance creates its own generation, the
 * `announced-generation` marker never matches across instances, and the
 * restart notice pings every instance in a loop.
 *
 * The file's mtime is the boot time. If it is younger than 5 minutes, reuse
 * the stored generation (same boot, multiple instances). Otherwise generate a
 * new one (real restart). 5 minutes is the heuristic: a real crash-and-restart
 * within 5 minutes is rare, and the alternative (a notice per instance) is
 * worse.
 */
function loadOrGenerateGeneration(root: string, now: number): string {
  const path = join(root, 'generation')
  try {
    if (existsSync(path)) {
      const mtime = statSync(path).mtimeMs
      if (now - mtime < 5 * 60 * 1000) {
        const value = readFileSync(path, 'utf8').trim()
        if (value.length > 0) return value
      }
    }
  } catch {
    // Fall through to generation.
  }
  const gen = defaultGeneration(now)
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    writeFileSync(path, `${gen}\n`, { mode: 0o600 })
  } catch {
    // Best effort; the in-memory generation still works for this instance.
  }
  return gen
}

/** Whether `path` is a real directory of the archive, not a symlink to one. */
function isArchiveDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory() // a symlink is not a directory here
  } catch {
    return false
  }
}

/**
 * Tighten one archive path to `0700` (directory) or `0600` (file), in place and
 * recursively, then leave it alone on the next run.
 *
 * Archives written by an older version can carry `0755`/`0644`, which every local
 * account can read. The output is plaintext - there is no encryption at rest - and
 * a process's terminal routinely prints credentials, tokens and env dumps, so the
 * modes are corrected on open rather than only requested at creation.
 *
 * `lstat` semantics throughout: a symlink is skipped rather than followed, so a
 * planted link cannot make the archive chmod (or later serve) a path outside it.
 * A mode we cannot change is reported, never swallowed - a silent `0755` is the
 * one outcome this must not produce.
 */
function tightenArchiveTree(path: string): void {
  const entry = lstatSync(path) // throws for a vanished entry, callers guard
  if (!entry.isDirectory() && !entry.isFile()) return // fifos, sockets, symlinks

  const mode = entry.isDirectory() ? 0o700 : 0o600
  if ((entry.mode & 0o7777) !== mode) {
    try {
      chmodSync(path, mode)
    } catch (error) {
      logPtyEvent('warn', `could not restrict archive permissions on ${path}`, error)
    }
  }

  if (!entry.isDirectory()) return
  for (const name of readdirSync(path)) {
    try {
      tightenArchiveTree(join(path, name))
    } catch (error) {
      logPtyEvent('warn', `could not restrict archive permissions on ${path}/${name}`, error)
    }
  }
}

/**
 * Archived PTY sessions on disk.
 *
 * A session's output is appended as it arrives (buffered, then flushed) so a
 * crashed or restarted plugin still has the tail, and `meta.json` is written
 * atomically so a half-written file can never be read back. Everything lives
 * under the per-user state directory with `0700`/`0600` permissions: terminal
 * output regularly contains secrets. The archive is plaintext and credential
 * bearing by nature - `tightenArchiveTree` is what keeps older, wider archives
 * from staying readable.
 */
// aislop-ignore-file complexity/file-too-large -- one archive lifecycle: directories, index,
// flush buffer, retention. The reader and the trash are already out; what is left cannot be
// separated without handing the helper this.pending, this.bytesWritten, this.retention and
// sessionDir(), which is more coupling than the line count is worth.

export class SessionStore {
  private readonly root: string
  private readonly generation: string
  private readonly now: () => number
  private readonly enabled: boolean
  private retention: RetentionPolicy
  private readonly flushIntervalMs: number
  private readonly flushBytes: number
  private readonly pending = new Map<string, string>()
  private readonly bytesWritten = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | null = null
  private index: PersistedSession[] = []

  constructor(options: SessionStoreOptions = {}) {
    // Tests spawn real processes through the manager singleton; keep their
    // archives out of the developer's state directory.
    this.root = options.root ?? defaultRoot()
    this.now = options.now ?? Date.now
    this.generation = options.generation ?? loadOrGenerateGeneration(this.root, this.now())
    this.enabled = options.enabled ?? process.env.OPENCODE_PTY_PERSIST !== '0'
    this.retention = { ...DEFAULT_RETENTION, ...options.retention }
    this.flushIntervalMs = options.flushIntervalMs ?? 250
    this.flushBytes = options.flushBytes ?? 8192

    if (!this.enabled) {
      return
    }

    try {
      mkdirSync(this.root, { recursive: true, mode: 0o700 })
      // Correct a pre-existing archive before anything is read out of it: an
      // older version's 0755/0644 is corrected here, not merely requested for
      // new files.
      try {
        tightenArchiveTree(this.root)
      } catch (error) {
        logPtyEvent('warn', `could not restrict archive permissions under ${this.root}`, error)
      }
      this.loadIndex()
      // Before prune, and before anything can fill it. A trash entry that
      // outlives the process it was created in is a directory nobody will ever
      // restore, and an undo window that silently spans a restart promises more
      // than it keeps.
      this.purgeTrash()
      this.prune()
    } catch (error) {
      logPtyEvent('error', 'session store is unavailable, sessions will not be archived', error)
    }
  }

  isEnabled(): boolean {
    return this.enabled
  }

  getGeneration(): string {
    return this.generation
  }

  /** Directory the archive lives in (also where the restart marker goes). */
  getRoot(): string {
    return this.root
  }

  getRetention(): RetentionPolicy {
    return { ...this.retention }
  }

  /**
   * Change the retention policy, then prune with the new one.
   *
   * The re-prune is the point, not an afterthought. `prune()` runs once in the constructor,
   * so a configured cap that waited for the next boot would be a setting that lies in
   * between: `getRetention()` feeds the restart message, which would announce a limit the
   * store was not yet applying. Pruning here is what closes that gap.
   *
   * Lowering a cap therefore removes sessions immediately. They are renamed to .trash
   * rather than deleted, and stay restorable (`restore`) until the next boot, when
   * `purgeTrash` empties it - the same undo window a normal remove gets.
   */
  updateRetention(policy: Partial<RetentionPolicy>): string[] {
    this.retention = { ...this.retention, ...policy }
    return this.enabled ? this.prune() : []
  }

  // ---------------------------------------------------------------- lifecycle

  startSession(info: PersistSessionInput): void {
    if (!this.enabled) return

    const entry: PersistedSession = {
      ...info,
      archived: true,
      generation: this.generation,
      bytes: 0,
    }

    try {
      mkdirSync(this.sessionDir(info.id), { recursive: true, mode: 0o700 })
      this.writeMeta(entry)
      this.upsertIndex(entry)
    } catch (error) {
      logPtyEvent('error', `failed to archive session ${info.id}`, error)
    }
  }

  appendOutput(id: string, chunk: string): void {
    if (!this.enabled || chunk.length === 0) return

    this.pending.set(id, (this.pending.get(id) ?? '') + chunk)

    const buffered = this.pending.get(id) ?? ''
    if (buffered.length >= this.flushBytes) {
      this.flushSession(id)
      return
    }

    this.ensureFlushTimer()
  }

  endSession(info: PersistSessionInput, exitCode: number | null): void {
    if (!this.enabled) return

    this.flushSession(info.id)
    const existing = this.index.find((entry) => entry.id === info.id)
    const entry: PersistedSession = {
      ...info,
      // The parent link is recorded at spawn time; the exit info usually does
      // not repeat it, and later notices still need to find the session.
      ...(info.parentSessionId === undefined && existing?.parentSessionId !== undefined
        ? { parentSessionId: existing.parentSessionId }
        : {}),
      ...(info.parentAgent === undefined && existing?.parentAgent !== undefined
        ? { parentAgent: existing.parentAgent }
        : {}),
      ...(info.parentSessionTitle === undefined && existing?.parentSessionTitle !== undefined
        ? { parentSessionTitle: existing.parentSessionTitle }
        : {}),
      ...(info.source === undefined && existing?.source !== undefined
        ? { source: existing.source }
        : {}),
      ...(info.harness === undefined && existing?.harness !== undefined
        ? { harness: existing.harness }
        : {}),
      archived: true,
      generation: existing?.generation ?? this.generation,
      bytes: this.bytesWritten.get(info.id) ?? existing?.bytes ?? 0,
      endedAt: new Date(this.now()).toISOString(),
      ...(exitCode === null ? {} : { exitCode }),
      ...(existing?.truncated ? { truncated: true } : {}),
    }

    try {
      this.writeMeta(entry)
      this.upsertIndex(entry)
    } catch (error) {
      logPtyEvent('error', `failed to finalise archived session ${info.id}`, error)
    }
  }

  /** Sessions that were still running when the previous instance stopped. */
  markStaleAsLost(): PersistedSession[] {
    if (!this.enabled) return []

    const lost: PersistedSession[] = []
    for (const entry of this.index) {
      if (entry.status !== 'running' && entry.status !== 'killing') continue

      entry.status = 'exited'
      entry.lost = true
      entry.endedAt = new Date(this.now()).toISOString()
      lost.push(entry)
      try {
        this.writeMeta(entry)
      } catch (error) {
        logPtyEvent('error', `failed to mark session ${entry.id} as lost`, error)
      }
    }

    if (lost.length > 0) {
      this.saveIndex()
      logPtyEvent('warn', `marked ${lost.length} session(s) as lost after a restart`, {
        ids: lost.map((entry) => entry.id),
      })
    }

    return lost
  }

  flush(): void {
    // `flushSession` deletes the id it was given from `pending`, so walking the
    // live keys view mutates the collection being walked. The spread is a snapshot.
    // aislop-ignore-next-line unicorn/no-useless-spread -- flushSession deletes from pending during the loop
    for (const id of [...this.pending.keys()]) {
      this.flushSession(id)
    }
  }

  close(): void {
    this.flush()
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  // ------------------------------------------------------------------ reading

  list(): PersistedSession[] {
    return [...this.index].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  }

  get(id: string): PersistedSession | null {
    return this.index.find((entry) => entry.id === id) ?? null
  }

  /**
   * Archived sessions go through the same budget as live ones.
   *
   * The archived path used to slice by lines only, so a cut line in a stored
   * transcript reported "end of buffer" exactly like the live path did. Sharing
   * `applyLineBudget` keeps the two from drifting apart again.
   */
  /**
   * Archived sessions go through the same budget as live ones.
   *
   * The implementation lives in `archive-reader`, which needs no store state, so
   * that sharing `applyLineBudget` with the live path is a call rather than a
   * parallel copy that could drift.
   */
  read(id: string, offset = 0, limit?: number, budget?: number): BoundedReadResult | null {
    const dir = this.archiveDir(id)
    return dir === null ? null : readArchive(dir, id, offset, limit, budget)
  }

  search(
    id: string,
    pattern: RegExp,
    offset = 0,
    limit?: number,
    budget?: number
  ): BoundedSearchResult | null {
    const dir = this.archiveDir(id)
    return dir === null ? null : searchArchive(dir, id, pattern, offset, limit, budget)
  }

  readRaw(id: string): string | null {
    const dir = this.archiveDir(id)
    return dir === null ? null : readArchiveRaw(dir, id)
  }

  // ------------------------------------------------------------------ cleanup

  /**
   * Remove a session, reversibly.
   *
   * The directory moves to `.trash/` rather than disappearing, because removing a
   * session destroys the only record of what a process printed. A human who
   * removes the wrong five out of two hundred has no other way back, and the
   * buffer is the evidence a bug report is built from.
   *
   * The trash is bounded by construction: `purgeTrash` runs before anything else
   * at startup, so nothing is ever restorable across a restart. "Undo" therefore
   * means until the server restarts, which is the window in which a mistake is
   * actually noticed.
   *
   * `.trash` cannot collide with a session: ids are `pty_` plus eight hex
   * digits, and `loadIndex` reads `index.json` rather than scanning the
   * directory.
   */
  /**
   * Remove a session, reversibly.
   *
   * The directory is renamed rather than deleted, because removing a session
   * destroys the only record of what a process printed. A human who removes the
   * wrong five out of two hundred has no other way back, and that buffer is what
   * a bug report is written from.
   *
   * The window is bounded by construction: `purgeTrash` runs before anything else
   * at startup, so nothing is restorable across a restart. "Undo" means until the
   * server restarts, which is when a mistake is actually noticed.
   */
  remove(id: string): boolean {
    if (!this.enabled) return false

    const known = this.index.some((entry) => entry.id === id)
    const moved = moveToTrash(this.root, id)
    // The index entry has to go even when the directory is already gone: that is
    // the state a failed saveIndex() leaves behind, and an entry with no directory
    // is immortal - prune() can never reclaim it.
    if (known) this.forgetIndexEntry(id)
    return moved
  }

  /** Put a removed session back, reindexing it from the archive's own metadata. */
  restore(id: string): boolean {
    if (!this.enabled) return false

    const entry = restoreFromTrash(this.root, id)
    if (entry === null) return false
    if (entry !== undefined) {
      this.upsertIndex(entry)
      this.saveIndex()
    }
    return true
  }

  /** Ids that can still be restored. */
  trashed(): string[] {
    return this.enabled ? listTrash(this.root) : []
  }

  /** Empty the trash. Returns how many sessions went with it. */
  purgeTrash(): number {
    return this.enabled ? emptyTrash(this.root) : 0
  }

  /**
   * Remove without keeping a copy.
   *
   * The distinction from `remove` is the whole point of having both: `remove` is
   * what a person does to two rows out of two hundred, `purge` is what "clear
   * everything" means, and a clear that can be undone is not a clear.
   */
  purge(id: string): boolean {
    if (!this.enabled) return false

    const known = this.index.some((entry) => entry.id === id)
    const removed = removeArchive(this.root, id)
    if (known) this.forgetIndexEntry(id)
    return removed
  }

  clear(): number {
    const ids = this.index.map((entry) => entry.id)
    for (const id of ids) {
      this.purge(id)
    }
    // The trash too. A session removed a moment ago is not in the index any
    // more, so without this it would outlive the clear that was supposed to be
    // final - and "clear everything you can undo" is not a clear.
    this.purgeTrash()
    return ids.length
  }

  prune(): string[] {
    if (!this.enabled) return []

    const removed: string[] = []
    const cutoff = this.now() - this.retention.maxAgeDays * 24 * 60 * 60 * 1000

    for (const entry of this.list()) {
      if (!this.isPrunable(entry)) continue

      const ended = entry.endedAt ? Date.parse(entry.endedAt) : Number.NaN
      const created = Date.parse(entry.createdAt)
      const reference = Number.isNaN(ended) ? created : ended
      if (Number.isFinite(reference) && reference < cutoff) {
        if (this.remove(entry.id)) removed.push(entry.id)
      }
    }

    // The count cap, over the same set. Without `isPrunable` here it evicted sessions
    // that were still LIVE: `remove` renames the directory to .trash and drops the index
    // entry, so a process still writing to its log would have its archive pulled out from
    // under it - the exact half-archive the age loop above already refuses to create.
    for (const entry of this.list()
      .filter((entry) => this.isPrunable(entry))
      .slice(this.retention.maxSessions)) {
      if (this.remove(entry.id)) removed.push(entry.id)
    }

    if (removed.length > 0) {
      logPtyEvent('info', `pruned ${removed.length} archived session(s)`, { ids: removed })
    }
    return removed
  }

  /**
   * Whether a session may be pruned in place, as opposed to restored from its archive.
   *
   * ONE predicate for both loops, because two answers to "is this still alive?" is how the
   * count cap came to evict running sessions while the age cap deliberately did not. A
   * session that never finished is marked lost at startup and pruned afterwards; removing
   * its directory while output may still be appended would only leave a half archive
   * behind.
   */
  private isPrunable(entry: PersistedSession): boolean {
    return entry.status !== 'running' && entry.status !== 'killing'
  }

  // ------------------------------------------------------------------ private

  private sessionDir(id: string): string {
    return join(this.root, id)
  }

  /** The session's directory, or null when it is not a real directory of ours. */
  private archiveDir(id: string): string | null {
    const dir = this.sessionDir(id)
    return isArchiveDirectory(dir) ? dir : null
  }

  private ensureFlushTimer(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      this.flush()
      if (this.pending.size === 0 && this.timer !== null) {
        clearInterval(this.timer)
        this.timer = null
      }
    }, this.flushIntervalMs)
    // Never keep the process alive just to flush a log.
    this.timer.unref?.()
  }

  private flushSession(id: string): void {
    const chunk = this.pending.get(id)
    if (chunk === undefined || chunk.length === 0) return
    this.pending.delete(id)

    const dir = this.sessionDir(id)
    const path = join(dir, LOG_FILE)
    try {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
      }

      const written = this.bytesWritten.get(id) ?? this.fileSize(path)
      if (written + chunk.length > this.retention.maxBytesPerSession) {
        // Rotate once: the newest output is what matters, and the tail is what
        // a reader (or a post-restart `<pty_restart>` notice) needs.
        renameSync(path, join(dir, PREVIOUS_LOG_FILE))
        this.bytesWritten.set(id, 0)
        this.markTruncated(id)
      }

      appendFileSync(path, chunk, { mode: 0o600 })
      this.bytesWritten.set(id, (this.bytesWritten.get(id) ?? 0) + chunk.length)
    } catch (error) {
      logPtyEvent('error', `failed to append output for ${id}`, error)
    }
  }

  private fileSize(path: string): number {
    try {
      return existsSync(path) ? statSync(path).size : 0
    } catch {
      return 0
    }
  }

  private markTruncated(id: string): void {
    const entry = this.index.find((item) => item.id === id)
    if (!entry || entry.truncated) return

    entry.truncated = true
    try {
      this.writeMeta(entry)
      this.saveIndex()
    } catch (error) {
      logPtyEvent('warn', `failed to record truncation for ${id}`, error)
    }
  }

  private writeMeta(entry: PersistedSession): void {
    const path = join(this.sessionDir(entry.id), META_FILE)
    const temporary = `${path}.tmp`
    writeFileSync(temporary, JSON.stringify(entry, null, 2), { mode: 0o600 })
    renameSync(temporary, path)
  }

  private loadIndex(): void {
    const path = join(this.root, INDEX_FILE)
    try {
      if (!existsSync(path)) return
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      // An entry whose directory is gone cannot be inspected, restored or pruned;
      // it only inflates every listing. Drop it at the boundary that reads the file.
      // `lstatSync`, not `existsSync`: a session directory replaced by a symlink
      // would otherwise be listed and its target served as if it were the log.
      this.index = (Array.isArray(parsed) ? (parsed as PersistedSession[]) : []).filter(
        (entry) => typeof entry?.id === 'string' && isArchiveDirectory(join(this.root, entry.id))
      )
    } catch (error) {
      logPtyEvent('warn', 'archived session index is unreadable, starting fresh', error)
      this.index = []
    }
  }

  private saveIndex(): void {
    const path = join(this.root, INDEX_FILE)
    const temporary = `${path}.tmp`
    try {
      writeFileSync(temporary, JSON.stringify(this.index, null, 2), { mode: 0o600 })
      renameSync(temporary, path)
    } catch (error) {
      logPtyEvent('error', 'failed to write the archived session index', error)
    }
  }

  /**
   * Drop an id from the index and the flush bookkeeping.
   *
   * The pending chunk has to go with it: a session that is no longer on disk
   * cannot have a buffered write flushed into it later, and the write would
   * recreate the directory the caller just removed.
   */
  private forgetIndexEntry(id: string): void {
    if (this.index.some((entry) => entry.id === id)) {
      this.index = this.index.filter((entry) => entry.id !== id)
      this.saveIndex()
    }
    this.pending.delete(id)
    this.bytesWritten.delete(id)
  }

  private upsertIndex(entry: PersistedSession): void {
    const index = this.index.findIndex((item) => item.id === entry.id)
    if (index >= 0) {
      this.index[index] = entry
    } else {
      this.index.push(entry)
    }
    this.saveIndex()
  }
}

/**
 * Live sessions win over their archived copy; archived-only sessions are added
 * so a restart does not make history disappear from listings.
 */
export function mergePersistedSessions(
  live: PTYSessionInfo[],
  persisted: PersistedSession[]
): PTYSessionInfo[] {
  const liveIds = new Set(live.map((session) => session.id))
  const archived = persisted
    .filter((entry) => !liveIds.has(entry.id))
    .map<PTYSessionInfo>((entry) => ({
      id: entry.id,
      title: entry.title,
      ...(entry.description === undefined ? {} : { description: entry.description }),
      command: entry.command,
      args: entry.args,
      workdir: entry.workdir,
      status: entry.status,
      notifyOnExit: entry.notifyOnExit,
      ...(entry.timeoutSeconds === undefined ? {} : { timeoutSeconds: entry.timeoutSeconds }),
      timedOut: entry.timedOut,
      ...(entry.exitCode === undefined ? {} : { exitCode: entry.exitCode }),
      ...(entry.exitSignal === undefined ? {} : { exitSignal: entry.exitSignal }),
      pid: entry.pid,
      createdAt: entry.createdAt,
      ...(entry.parentSessionId === undefined ? {} : { parentSessionId: entry.parentSessionId }),
      ...(entry.parentAgent === undefined ? {} : { parentAgent: entry.parentAgent }),
      ...(entry.parentSessionTitle === undefined
        ? {}
        : { parentSessionTitle: entry.parentSessionTitle }),
      ...(entry.source === undefined ? {} : { source: entry.source }),
      ...(entry.harness === undefined ? {} : { harness: entry.harness }),
      ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
      lineCount: entry.lineCount,
      // Archives written before the size was recorded fall back to the same
      // geometry a headless spawn gets, so a listed size is never a guess that
      // contradicts what the process actually ran at by more than the archive
      // predates the field.
      cols: entry.cols ?? FALLBACK_TERMINAL_COLS,
      rows: entry.rows ?? FALLBACK_TERMINAL_ROWS,
      // Archives written before char counts existed carry UTF-8 `bytes` only.
      // UTF-8 never encodes a character in fewer than one byte, so that is an
      // upper bound rather than a wrong small number: the listing can over-state
      // the size of an old archive but never under-state it.
      charCount: entry.charCount ?? entry.bytes,
      archived: true,
      ...(entry.lost ? { lost: true } : {}),
    }))

  return [...live, ...archived]
}
