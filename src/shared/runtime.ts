// Runtime discovery: the PTY server publishes its origin to a small file, so the
// sidebar can find it without /proc (Linux-only) and without scraping the chat.
//
// A file is used rather than an advisory lock because Bun exposes no flock API
// and Windows has no equivalent — but no lock is needed: `/health` is the
// liveness test, so the file only has to carry the address. Nothing here treats a
// record as authority; a reader validates every candidate by probing it.
//
// Two deliberate consequences of that:
//   - a reader NEVER deletes a record. PID liveness is namespace-sensitive (a
//     container's pid is not visible from the host) and a partial read looks like
//     corruption, so a reader cannot prove a record is stale. The owner removes
//     its own record on dispose; anything left over is simply ignored.
//   - writes are atomic (temp + rename), so a reader never sees a half-written
//     record.

import { createHash } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const RUNTIME_DIR_NAME = 'opencode-pty'

/**
 * Where origin records live: per-user, and overridable so tests (and embedders)
 * can redirect it.
 *
 * `XDG_RUNTIME_DIR` is preferred on Linux — per-user, 0700, tmpfs-backed — while
 * macOS and Windows already hand out a per-user `tmpdir()`.
 */
export function runtimeDir(): string {
  const override = process.env.PTY_RUNTIME_DIR
  if (override) return override
  const xdg = process.env.XDG_RUNTIME_DIR
  if (xdg) return join(xdg, RUNTIME_DIR_NAME)
  return join(tmpdir(), RUNTIME_DIR_NAME)
}

export interface OriginRecord {
  pid: number
  hostname: string
  port: number
  directory?: string
  worktree?: string
  startedAt: number
  /**
   * The daemon generation behind this server. Recorded so `doctor` can tell a
   * stale server from this boot apart from a live instance of another one.
   * Older records omit it; readers must tolerate that.
   */
  generation?: string
  /**
   * The capability token for the web API. A record without one belongs to a
   * legacy (pre-1.4.0) server, which is unauthenticated - readers must tolerate
   * that and send no Authorization header.
   *
   * The file is 0600, so this protects the API from other users and foreign
   * origins. It does not protect it from a process running as the same user, or
   * from root: those can read the record.
   */
  token?: string
}

/** A stable, filename-safe key for a project path. */
export function projectKey(path: string): string {
  return createHash('sha256').update(path).digest('hex').slice(0, 16)
}

/**
 * A path as it will be compared: symlinks resolved, so the server's view of a
 * project and the TUI's agree even when one went through a link. Falls back to
 * the literal path when it cannot be resolved (e.g. it no longer exists).
 */
function canonical(path: string | undefined): string | undefined {
  if (typeof path !== 'string' || path === '') return undefined
  try {
    return realpathSync(path)
  } catch (_) {
    return path
  }
}

/**
 * Publish this process's origin for a project. Returns the file written, or null
 * when no usable project path was supplied — an unkeyed record could not be
 * attributed to an instance, so it is not written at all.
 */
export function writeOrigin(input: {
  directory?: unknown
  worktree?: unknown
  hostname: string
  port: number
  generation?: unknown
  token?: unknown
}): string | null {
  try {
    // Accept only strings: the host's `worktree` is a domain object on the V2
    // API, and a non-string here used to reach createHash and throw.
    const directory = canonical(typeof input.directory === 'string' ? input.directory : undefined)
    const worktree = canonical(typeof input.worktree === 'string' ? input.worktree : undefined)
    const key = directory ?? worktree
    if (!key) return null

    const file = join(runtimeDir(), `${projectKey(key)}-${process.pid}.json`)
    const record: OriginRecord = {
      pid: process.pid,
      hostname: input.hostname,
      port: input.port,
      ...(directory ? { directory } : {}),
      ...(worktree ? { worktree } : {}),
      startedAt: Date.now(),
      ...(typeof input.generation === 'string' ? { generation: input.generation } : {}),
      ...(typeof input.token === 'string' ? { token: input.token } : {}),
    }
    mkdirSync(runtimeDir(), { recursive: true, mode: 0o700 })
    // Temp + rename: a reader either sees the whole record or does not see it.
    const temp = `${file}.tmp`
    writeFileSync(temp, JSON.stringify(record), { mode: 0o600 })
    renameSync(temp, file)
    return file
  } catch (_) {
    /* discovery is best-effort: never break the server over a temp file */
    return null
  }
}

/** Remove a published origin. Best-effort, and safe on null. */
export function removeOrigin(file: string | null): void {
  if (!file) return
  try {
    rmSync(file, { force: true })
  } catch (_) {
    /* already gone */
  }
}

function isOriginRecord(value: unknown): value is OriginRecord {
  if (!value || typeof value !== 'object') return false
  const v = value as Partial<OriginRecord>
  return typeof v.pid === 'number' && typeof v.hostname === 'string' && typeof v.port === 'number'
}

/**
 * Every well-formed origin record.
 *
 * Records are never deleted here (see the header): a malformed or foreign file
 * is skipped, and whether a record is *live* is decided by the caller probing
 * it, not by this function.
 */
export function readOrigins(): OriginRecord[] {
  let names: string[]
  try {
    names = readdirSync(runtimeDir())
  } catch (_) {
    return [] // no runtime dir yet — nothing has been published
  }
  const records: OriginRecord[] = []
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(join(runtimeDir(), name), 'utf8'))
    } catch (_) {
      continue // half-written or foreign — ignore, never delete
    }
    if (isOriginRecord(parsed)) records.push(parsed)
  }
  return records
}

/**
 * The records for this project, an exact directory match first.
 *
 * A record is attributed to the instance that wrote it by a shared project path:
 * the writer's `ctx.location.directory`, and the reader's own. In this repository
 * only the V2 plugin context supplies one - the V1 entry's context has no
 * directory, and `writeOrigin` publishes nothing without a key, so a server
 * started from it is absent from the runtime directory.
 *
 * `directory` is the precise key, so two instances of one worktree are told apart
 * by it; `worktree` is a fallback for a host that could not supply one. Returning
 * both kinds together would make two instances in different subdirectories of one
 * worktree ambiguous.
 */
export function originsForProject(directory?: string, worktree?: string): OriginRecord[] {
  const wantedDirectory = canonical(directory)
  const wantedWorktree = canonical(worktree)
  const records = readOrigins()
  if (wantedDirectory) {
    const exact = records.filter((record) => canonical(record.directory) === wantedDirectory)
    if (exact.length > 0) return exact
  }
  if (wantedWorktree) {
    return records.filter((record) => canonical(record.worktree) === wantedWorktree)
  }
  return []
}

/**
 * Origins to probe for a record.
 *
 * A wildcard bind (`0.0.0.0`/`::`) is not a connectable address, so loopback is
 * probed instead; an IPv6 literal needs brackets in a URL.
 */
export function candidateOrigins(record: { hostname: string; port: number }): string[] {
  const wildcard =
    record.hostname === '0.0.0.0' || record.hostname === '::' || record.hostname === ''
  const hosts = wildcard
    ? ['[::1]', '127.0.0.1']
    : [record.hostname.includes(':') ? `[${record.hostname}]` : record.hostname]
  return hosts.map((host) => `http://${host}:${record.port}`)
}

/**
 * The token a published origin was started with, if any.
 *
 * Matching is by the authority a client would connect to (the record's own
 * candidates), with a unique-port fallback for a wildcard bind whose
 * `server.url.origin` names an address the reader cannot use. A tokenless
 * record is a legacy server: it gets no header, and the caller's request either
 * works (old server) or is refused (new server, wrong record).
 */
export function tokenForOrigin(origin: string): string | undefined {
  let target: URL
  try {
    target = new URL(origin)
  } catch {
    return undefined
  }
  const records = readOrigins().filter((record) => typeof record.token === 'string')
  for (const record of records) {
    const matches = candidateOrigins(record).some((candidate) => {
      try {
        return new URL(candidate).host === target.host
      } catch {
        return false
      }
    })
    if (matches) return record.token
  }
  const byPort = records.filter((record) => record.port === Number(target.port))
  return byPort.length === 1 ? byPort[0]?.token : undefined
}

/** Authorization headers for a URL served by a published instance, if known. */
export function authHeadersFor(url: string): Record<string, string> {
  const token = tokenForOrigin(url)
  return token === undefined ? {} : { authorization: `Bearer ${token}` }
}

/**
 * The URL a browser opens to pair: the token travels in the fragment.
 *
 * A fragment is never sent in an HTTP request, so the token does not reach a
 * proxy or server log; the page reads it, keeps it in memory and strips it from
 * the address bar. Null when the record has no token (a legacy server).
 */
export function pairingUrlFor(origin: string): string | null {
  const token = tokenForOrigin(origin)
  return token === undefined ? null : `${origin}/#token=${token}`
}
