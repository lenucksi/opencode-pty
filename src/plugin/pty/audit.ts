/**
 * The audit trail: one JSONL record per mutating action.
 *
 * This is a **local, best-effort trail, not a tamper-evident log**. It lives in a
 * 0600 file the same user can rewrite; it is written where the mutation is
 * decided (the manager, which is the daemon's, so the owning process writes it)
 * and a write failure
 * is logged and swallowed - an action must never fail because its record could
 * not be written.
 *
 * What is recorded is deliberately narrow: the action, who asked for it, whether
 * it worked, and the arguments that say *what* was run. Never the environment, a
 * session's output, or the bytes an `input` carried - only their count, coalesced
 * so a burst of keystrokes cannot flood the file.
 */

import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { logPtyEvent } from './plugin-log.ts'
import { currentHarness } from './tools/route-meta.ts'
import { getToolRoute } from './tools/description.ts'
import { stateRoot, type StateEnvironment } from './state-paths.ts'

/** Who asked for the action. */
export type AuditOrigin = 'plugin' | 'mcp' | 'web' | 'admin' | 'tui'

const ORIGINS: readonly AuditOrigin[] = ['plugin', 'mcp', 'web', 'admin', 'tui']

export type AuditAction =
  'spawn' | 'kill' | 'input' | 'resize' | 'bulk_remove' | 'restore' | 'clear' | 'daemon_restart'

/** What a caller supplies; `ts`, `uid` and the harness are added on write. */
export interface AuditEntry {
  origin: AuditOrigin
  action: AuditAction
  sessionId?: string
  ok: boolean
  /** spawn only: what was run. Never the environment. */
  command?: string
  args?: string[]
  workdir?: string
  /** input only: how many bytes were written, never the bytes themselves. */
  bytes?: number
  /** The harness the caller knew about, when this process's route is not it. */
  harness?: string
}

/** One line of `audit.jsonl`. */
export interface AuditRecord extends AuditEntry {
  ts: string
  uid: number
}

/** At most one `input` record per session per second. */
const INPUT_WINDOW_MS = 1000
/** Fields are capped so one absurd argument cannot dominate the file. */
const MAX_FIELD = 256
const MAX_ARGS = 32
/** Rotate at 1 MiB and keep one previous file: at most ~2 MiB on disk. */
export const AUDIT_MAX_BYTES = 1024 * 1024

/** A flag whose *next* argument is the value nobody wants in a log. */
const SECRET_ARG =
  /(?:pass(?:word|wd)?|secret|token|api[-_]?key|credential|bearer|private[-_]?key)/i

/**
 * Root for the audit trail: the state root, beside the archive directory rather
 * than inside it.
 *
 * `OPENCODE_PTY_STATE_DIR` is the whole state location for tests and embedders,
 * so it becomes the root too - a test must never append to a developer's real
 * trail. Under `bun test` the shared test root mirrors `SessionStore`'s default.
 */
export function auditRoot(env: StateEnvironment = process.env): string {
  if (env.OPENCODE_PTY_STATE_DIR) return env.OPENCODE_PTY_STATE_DIR
  if (env.NODE_ENV === 'test') return join(tmpdir(), 'opencode-pty-test-state')
  return stateRoot(env)
}

/** `<state root>/audit.jsonl`, the file `agentterm-admin audit` reads. */
export function auditFile(env: StateEnvironment = process.env): string {
  return join(auditRoot(env), 'audit.jsonl')
}

/** The origin a tool call comes from: the route this process serves. */
export function toolOrigin(): AuditOrigin {
  return getToolRoute() === 'mcp' ? 'mcp' : 'plugin'
}

/** A wire value narrowed to a known origin; anything else is a plugin call. */
export function parseOrigin(value: unknown): AuditOrigin {
  return ORIGINS.includes(value as AuditOrigin) ? (value as AuditOrigin) : 'plugin'
}

function cap(value: string): string {
  return value.length > MAX_FIELD ? `${value.slice(0, MAX_FIELD)}…` : value
}

/**
 * Redact secret-shaped arguments and cap every value.
 *
 * `--password hunter2` and `--token=hunter2` are the two shapes that reach a
 * command line in practice; a flag alone hides the value that follows it.
 */
export function redactArgs(args: readonly string[]): string[] {
  const redacted: string[] = []
  let hideNext = false
  for (const arg of args.slice(0, MAX_ARGS)) {
    if (hideNext) {
      redacted.push('***')
      hideNext = false
      continue
    }
    if (!SECRET_ARG.test(arg)) {
      redacted.push(cap(arg))
      continue
    }
    const separator = arg.indexOf('=')
    if (separator >= 0) {
      redacted.push(`${cap(arg.slice(0, separator + 1))}***`)
    } else {
      redacted.push(cap(arg))
      hideNext = true
    }
  }
  if (args.length > MAX_ARGS) redacted.push(`… (+${args.length - MAX_ARGS} more)`)
  return redacted
}

export interface AuditLogOptions {
  /** Override the file (tests). Default: `auditFile()`, resolved on each write. */
  file?: string
  now?: () => number
  maxBytes?: number
}

function currentUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : -1
}

/**
 * The append-only trail.
 *
 * The file is resolved on every write unless one was given, so an embedder or a
 * test that sets `OPENCODE_PTY_STATE_DIR` after import still lands where it says.
 */
export class AuditLog {
  private readonly override: string | null
  private readonly now: () => number
  private readonly maxBytes: number
  private readonly inputWindows = new Map<string, { at: number; pending: number }>()
  private modeChecked = false

  constructor(options: AuditLogOptions = {}) {
    this.override = options.file ?? null
    this.now = options.now ?? Date.now
    this.maxBytes = options.maxBytes ?? AUDIT_MAX_BYTES
  }

  /** The file records are appended to right now. */
  get file(): string {
    return this.override ?? auditFile()
  }

  record(entry: AuditEntry): void {
    this.append(this.toRecord(entry))
  }

  /**
   * One `input` record per session per second; the bytes swallowed in the window
   * are folded into the next record so a steady stream still adds up.
   */
  recordInput(origin: AuditOrigin, sessionId: string, bytes: number, ok: boolean): void {
    const now = this.now()
    const window = this.inputWindows.get(sessionId)
    if (ok && window !== undefined && now - window.at < INPUT_WINDOW_MS) {
      window.pending += bytes
      return
    }
    this.inputWindows.set(sessionId, { at: now, pending: 0 })
    this.record({
      origin,
      action: 'input',
      sessionId,
      ok,
      bytes: bytes + (ok ? (window?.pending ?? 0) : 0),
    })
  }

  private toRecord(entry: AuditEntry): AuditRecord {
    const harness = entry.harness ?? currentHarness()
    return {
      ts: new Date(this.now()).toISOString(),
      uid: currentUid(),
      origin: entry.origin,
      ...(harness === undefined ? {} : { harness }),
      action: entry.action,
      ...(entry.sessionId === undefined ? {} : { sessionId: entry.sessionId }),
      ok: entry.ok,
      ...(entry.command === undefined ? {} : { command: cap(entry.command) }),
      ...(entry.args === undefined ? {} : { args: redactArgs(entry.args) }),
      ...(entry.workdir === undefined ? {} : { workdir: cap(entry.workdir) }),
      ...(entry.bytes === undefined ? {} : { bytes: entry.bytes }),
    }
  }

  private append(record: AuditRecord): void {
    const file = this.file
    try {
      const line = `${JSON.stringify(record)}\n`
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      rotateIfNeeded(file, line.length, this.maxBytes)
      appendFileSync(file, line, { mode: 0o600 })
      if (!this.modeChecked) {
        this.modeChecked = true
        if ((statSync(file).mode & 0o777) !== 0o600) chmodSync(file, 0o600)
      }
    } catch (error) {
      // Best effort by design: an action that happened stays happened.
      logPtyEvent('warn', `could not append to the audit trail at ${file}`, error)
    }
  }
}

/** Rotate once at the cap, keeping the previous file as `.1`. */
function rotateIfNeeded(file: string, incoming: number, maxBytes: number): void {
  let size = 0
  try {
    size = statSync(file).size
  } catch {
    return // no file yet: nothing to rotate
  }
  if (size > 0 && size + incoming > maxBytes) renameSync(file, `${file}.1`)
}
