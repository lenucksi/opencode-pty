/**
 * Read-only diagnosis of the machine-side state: daemon sockets, pid files and
 * the published web-server origins.
 *
 * Nothing here changes anything - except that resolving the socket path creates the
 * per-uid `/tmp` fallback directory on a machine with neither HOME nor an XDG
 * variable, where no daemon could run without it.
 *
 * A record is a *hint* published by a server, and every hint is checked before it
 * is reported: a record left behind by a killed process is not a live server, and a
 * live server on the same port as another
 * instance is not a reason to adopt it. That distinction is the whole point of
 * `doctor` - an operator needs to know whether a duplicate is a second live
 * instance of this project, the stale corpse of the current daemon generation,
 * or a daemon socket nobody can reach any more.
 */

import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'

import {
  defaultSocketPath,
  formatPermissionBits,
  isProcessAlive,
  readPid,
  socketAnswers,
} from '../client/daemon-start.ts'
import {
  candidateOrigins,
  type OriginRecord,
  projectKey,
  readOrigins,
  runtimeDir,
} from '../shared/runtime.ts'
import { isPtyHealth } from '../shared/health.ts'
import { routes } from '../web/shared/routes.ts'

/** A path as the writer of an origin record would have stored it. */
function canonical(path: string | undefined): string | undefined {
  if (typeof path !== 'string' || path === '') return undefined
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

export interface OriginHealth {
  status: 'healthy'
  generation?: string
  pid?: number
  sessions?: { total: number; active: number }
  websocket?: { connections: number }
}

export interface OriginStatus {
  record: OriginRecord
  /** The project key from the record's path, or null for an unkeyed record. */
  key: string | null
  /** The project path the instance published, if any. */
  project: string | null
  /** Whether this instance belongs to the directory `doctor` was asked about. */
  own: boolean
  /** The pid named in the record is still a process on this machine. */
  pidAlive: boolean
  /** `/health` answered with an agentterm/opencode-pty server. */
  live: boolean
  address: string | null
  health: OriginHealth | null
  /** The daemon generation from the record, or from the answering server. */
  generation: string | null
}

export interface DaemonStatus {
  socketPath: string
  socketExists: boolean
  /** A connection to the socket actually succeeded - a file alone proves nothing. */
  answering: boolean
  /** Permission bits of the socket, e.g. `0o600`; null when it does not exist. */
  socketMode: number | null
  /** Owning uid of the socket, or null when it does not exist. */
  socketOwner: number | null
  /** The socket path is a symlink, which the daemon must never serve through. */
  socketSymlink: boolean
  pid: number | null
  pidAlive: boolean
}

export interface SocketStatus {
  path: string
  exists: boolean
  answering: boolean
  mode: number | null
  owner: number | null
  symlink: boolean
  pid: number | null
  pidAlive: boolean
}

export interface DoctorDuplicates {
  /** Project keys for which more than one origin answers. */
  projects: string[]
  /** `host:port` values for which more than one origin answers. */
  ports: string[]
  /** Socket paths with more than one answering daemon. */
  sockets: string[]
}

export interface DoctorReport {
  generatedAt: string
  runtimeDir: string
  directory: string | null
  daemon: DaemonStatus
  /** Every candidate socket found in the runtime directories, not just one. */
  sockets: SocketStatus[]
  /** The generation of the daemon `doctor` was asked about, when it answers. */
  generation: string | null
  origins: OriginStatus[]
  duplicates: DoctorDuplicates
  /** Human-readable warnings, each one about a distinct condition. */
  findings: string[]
}

/**
 * Ask one candidate address whether an agentterm server lives there.
 *
 * The response shape, not a successful fetch, is the test: another service on
 * that port returns 200 too. Never throws - a dead or foreign port is data.
 */
export async function probeOrigin(record: {
  hostname: string
  port: number
  token?: string
}): Promise<{ address: string; health: OriginHealth } | null> {
  for (const address of candidateOrigins(record)) {
    try {
      const response = await fetch(`${address}${routes.health.path}`, {
        signal: AbortSignal.timeout(500),
      })
      if (!response.ok) continue
      const body = (await response.json()) as unknown
      if (!isPtyHealth(body)) continue
      return { address, health: await enrichHealth(address, body, record.token) }
    } catch {
      // Refused, timeout or non-JSON: try the next address for a wildcard bind.
    }
  }
  return null
}

/**
 * What doctor can learn about a live server, without ever printing its token.
 *
 * Health is minimal now, so pid, uptime and session counts live on the
 * authenticated `/api/server`. The token is read from the record - this is the
 * same-user admin surface, and 0600 is what keeps it from other users - and sent
 * as a Bearer header. An old server's rich health is still read when present, so
 * a record published before 1.4.0 keeps reporting what it did.
 */
async function enrichHealth(
  address: string,
  healthBody: unknown,
  token: string | undefined
): Promise<OriginHealth> {
  const health: OriginHealth = { status: 'healthy' }
  const legacy = healthBody as Record<string, unknown>
  if (typeof legacy.generation === 'string') health.generation = legacy.generation
  if (typeof legacy.pid === 'number') health.pid = legacy.pid
  if (legacy.sessions !== undefined) health.sessions = legacy.sessions as OriginHealth['sessions']
  if (legacy.websocket !== undefined) {
    health.websocket = legacy.websocket as OriginHealth['websocket']
  }
  if (typeof token !== 'string' || token.length === 0) return health
  try {
    const response = await fetch(`${address}${routes.server.path}`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(500),
    })
    if (!response.ok) return health
    const info = (await response.json()) as Record<string, unknown>
    if (typeof info.generation === 'string') health.generation = info.generation
    if (typeof info.pid === 'number') health.pid = info.pid
    const sessions = info.sessions as { total?: unknown; running?: unknown } | undefined
    if (sessions !== undefined && typeof sessions.total === 'number') {
      health.sessions = {
        total: sessions.total,
        active: typeof sessions.running === 'number' ? sessions.running : 0,
      }
    }
    const websocket = info.websocket as { connections?: unknown } | undefined
    if (websocket !== undefined && typeof websocket.connections === 'number') {
      health.websocket = { connections: websocket.connections }
    }
  } catch {
    // The health probe already proved it answers; enrichment is optional.
  }
  return health
}

/**
 * The record as doctor may report it: the token is a credential, and doctor's
 * output is printed, pasted into issues and returned as JSON. Its presence in
 * the file is what lets the TUI and doctor authenticate; its absence from the
 * report is what keeps it out of logs.
 */
function redactRecord(record: OriginRecord): OriginRecord {
  const copy = { ...record }
  delete copy.token
  return copy
}

/** Inspect every published origin, checking liveness rather than trusting the file. */
export async function inspectOrigins(directory?: string): Promise<OriginStatus[]> {
  const ownPath = canonical(directory)
  const statuses = await Promise.all(
    readOrigins().map(async (source): Promise<OriginStatus> => {
      const record = redactRecord(source)
      const project = record.directory ?? record.worktree ?? null
      const key = project === null ? null : projectKey(project)
      const probed = await probeOrigin(source)
      return {
        record,
        key,
        project,
        own: ownPath !== undefined && canonical(project ?? undefined) === ownPath,
        pidAlive: isProcessAlive(record.pid),
        live: probed !== null,
        address: probed?.address ?? null,
        health: probed?.health ?? null,
        generation: record.generation ?? probed?.health.generation ?? null,
      }
    })
  )
  return statuses.sort((a, b) => a.record.startedAt - b.record.startedAt)
}

/**
 * Where a daemon socket lived before the resolver moved it off a shared directory.
 *
 * The old default was `$XDG_RUNTIME_DIR` or the literal `/tmp` - machine-wide,
 * so the ownership rule now refuses it. `TMPDIR` is included because a host that
 * sets it had a second spelling of the same fallback.
 *
 * Time-boxed: detection here and the migration branch in `daemonRestartAll` are
 * removed on `LEGACY_SOCKET_SHIM_UNTIL`. A machine whose daemon is still that old
 * by then needs an operator, not a shim.
 */
export const LEGACY_SOCKET_SHIM_UNTIL = '2027-03-01'

export function legacySocketPaths(env: Record<string, string | undefined> = process.env): string[] {
  const roots = new Set(['/tmp', env.TMPDIR ?? tmpdir()])
  return [...roots].map((root) => join(root, 'opencode-pty', 'ptyd.sock'))
}

/**
 * Every daemon socket worth reporting: the one asked about, every socket file in
 * the runtime directories, and a daemon still sitting on a legacy path. A stale
 * socket left by an earlier daemon is exactly the thing a single hardcoded path
 * would miss.
 */
export function socketCandidates(socketPath: string): string[] {
  const paths = new Set<string>([socketPath])
  for (const directory of new Set([dirname(socketPath), runtimeDir()])) {
    let names: string[]
    try {
      names = readdirSync(directory)
    } catch {
      continue
    }
    for (const name of names) {
      if (name.endsWith('.sock')) paths.add(join(directory, name))
    }
  }
  // The legacy directory is named by neither the resolver nor `runtimeDir()` on a
  // machine that has an XDG runtime directory, so its sockets are added by path.
  for (const legacy of legacySocketPaths()) {
    if (legacy !== socketPath && existsSync(legacy)) paths.add(legacy)
  }
  return [...paths].sort()
}

/**
 * The permission bits and owner of a socket file, without following a symlink.
 *
 * lstat, not stat: a symlinked socket is a redirect to somebody else's socket, and
 * following it would report the target's mode as if it were this path's.
 */
function socketFileInfo(path: string): {
  mode: number | null
  owner: number | null
  symlink: boolean
} {
  try {
    const info = lstatSync(path)
    return {
      mode: info.mode & 0o777,
      owner: info.uid,
      symlink: info.isSymbolicLink(),
    }
  } catch {
    return { mode: null, owner: null, symlink: false }
  }
}

/** Probe every candidate socket, without ever starting a daemon. */
export async function inspectSockets(socketPath: string): Promise<SocketStatus[]> {
  return Promise.all(
    socketCandidates(socketPath).map(async (path): Promise<SocketStatus> => {
      const exists = existsSync(path)
      const answering = exists && (await socketAnswers(path))
      const stem = basename(path).replace(/\.sock$/, '')
      const pid =
        readPid(join(dirname(path), `${stem}.pid`)) ?? readPid(join(dirname(path), 'ptyd.pid'))
      const { mode, owner, symlink } = socketFileInfo(path)
      return {
        path,
        exists,
        answering,
        mode,
        owner,
        symlink,
        pid,
        pidAlive: pid !== null && isProcessAlive(pid),
      }
    })
  )
}

/**
 * The pid that actually answers an origin's address.
 *
 * A record names the process that wrote it; a recycled port names somebody else
 * entirely. Grouping by the record's pid therefore invents duplicates that are
 * one live server and several stale notes. The answering pid is the identity.
 */
function answeringPid(origin: OriginStatus): number {
  return origin.health?.pid ?? origin.record.pid
}

function duplicateOwners(values: { key: string | null; owner: number }[]): string[] {
  const owners = new Map<string, Set<number>>()
  for (const { key, owner } of values) {
    if (key === null) continue
    const seen = owners.get(key) ?? new Set<number>()
    seen.add(owner)
    owners.set(key, seen)
  }
  return [...owners.entries()].filter(([, seen]) => seen.size > 1).map(([key]) => key)
}

/**
 * Build the full report. `directory` decides which records are "ours"; with no
 * directory every record is foreign, which is the honest answer for a CLI run
 * from an unrelated path. `ownGeneration` is read from the answering daemon by
 * the caller, so a read-only report never starts one.
 */
export async function diagnose(
  directory?: string,
  socketPath = defaultSocketPath(),
  ownGeneration?: string
): Promise<DoctorReport> {
  const [origins, sockets] = await Promise.all([
    inspectOrigins(directory),
    inspectSockets(socketPath),
  ])
  const found = sockets.find((socket) => socket.path === socketPath)
  const daemonInfo = socketFileInfo(socketPath)
  const daemon: DaemonStatus = {
    socketPath,
    socketExists: found?.exists ?? existsSync(socketPath),
    answering: found?.answering ?? false,
    socketMode: found?.mode ?? daemonInfo.mode,
    socketOwner: found?.owner ?? daemonInfo.owner,
    socketSymlink: found?.symlink ?? daemonInfo.symlink,
    pid: found?.pid ?? null,
    pidAlive: found?.pidAlive ?? false,
  }

  const live = origins.filter((origin) => origin.live)
  const duplicates: DoctorDuplicates = {
    projects: duplicateOwners(
      live.map((origin) => ({ key: origin.key, owner: answeringPid(origin) }))
    ),
    ports: duplicateOwners(
      live.map((origin) => ({
        key: origin.address === null ? null : `${origin.record.hostname}:${origin.record.port}`,
        owner: answeringPid(origin),
      }))
    ),
    sockets: sockets.filter((socket) => socket.answering).map((socket) => socket.path),
  }

  const findings: string[] = []
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (daemon.socketMode !== null && daemon.socketMode !== 0o600) {
    findings.push(
      `daemon socket ${socketPath} has mode ${formatPermissionBits(daemon.socketMode)}, expected 600`
    )
  }
  if (daemon.socketOwner !== null && uid !== null && daemon.socketOwner !== uid) {
    findings.push(
      `daemon socket ${socketPath} is owned by uid ${daemon.socketOwner}, expected ${uid}`
    )
  }
  if (daemon.socketSymlink) {
    findings.push(`daemon socket ${socketPath} is a symbolic link`)
  }
  if (!daemon.answering) {
    findings.push(
      daemon.socketExists
        ? `daemon socket ${socketPath} is present but does not answer (stale socket)`
        : `no daemon answers on ${socketPath}`
    )
  }
  if (daemon.pid !== null && !daemon.pidAlive) {
    findings.push(`daemon pid file names dead process ${daemon.pid}`)
  }
  if (duplicates.sockets.length > 1) {
    findings.push(
      `${duplicates.sockets.length} daemon sockets answer: ${duplicates.sockets.join(', ')}`
    )
  }
  for (const socket of sockets) {
    if (socket.path !== socketPath && socket.exists && !socket.answering) {
      findings.push(`stale daemon socket ${socket.path}`)
    }
  }
  for (const legacy of legacySocketPaths()) {
    if (legacy === socketPath) continue
    if (!sockets.some((socket) => socket.path === legacy && socket.exists)) continue
    findings.push(
      `daemon socket ${legacy} is at a legacy location; "agentterm-admin daemon restart-all" migrates it to ${socketPath}`
    )
  }
  for (const key of duplicates.projects) {
    const peers = live.filter((origin) => origin.key === key)
    findings.push(
      `${peers.length} live servers for project ${key}: ${peers
        .map((origin) => `pid ${origin.record.pid} on port ${origin.record.port}`)
        .join(', ')}`
    )
  }
  for (const port of duplicates.ports) {
    findings.push(`more than one live server advertises ${port}`)
  }
  // One record can be a note about a port that now belongs to another process.
  // Group those by the stale record so four ports do not become twelve findings.
  const superseded = new Map<number, { answer: number; ports: Set<number> }>()
  for (const origin of origins) {
    const answer = origin.health?.pid
    if (origin.live && answer !== undefined && answer !== origin.record.pid) {
      const entry = superseded.get(origin.record.pid) ?? { answer, ports: new Set<number>() }
      entry.ports.add(origin.record.port)
      superseded.set(origin.record.pid, entry)
      continue
    }
    if (origin.own && !origin.live) {
      findings.push(
        origin.generation !== null && origin.generation === ownGeneration
          ? `stale server from this daemon generation ${origin.generation}: pid ${origin.record.pid}, port ${origin.record.port} no longer answers`
          : `stale server record for this directory: pid ${origin.record.pid}, port ${origin.record.port} no longer answers`
      )
    }
    if (!origin.own && origin.live) {
      findings.push(
        `another instance runs for ${origin.project ?? 'an unknown project'}${
          origin.generation !== null ? ` (generation ${origin.generation})` : ''
        } on port ${origin.record.port}`
      )
    }
    if (
      origin.live &&
      ownGeneration !== undefined &&
      origin.generation !== null &&
      origin.generation !== ownGeneration
    ) {
      findings.push(
        `server on port ${origin.record.port} belongs to generation ${origin.generation}, not ${ownGeneration}`
      )
    }
    if (origin.live && !origin.pidAlive) {
      findings.push(
        `server on port ${origin.record.port} answers but pid ${origin.record.pid} is gone (pid namespace mismatch or recycled port)`
      )
    }
  }
  for (const [recordPid, entry] of superseded) {
    findings.push(
      `stale record pid ${recordPid} is superseded by the server that answers on port ${[
        ...entry.ports,
      ].join(', ')} (pid ${entry.answer})`
    )
  }
  if (findings.length === 0) findings.push('no problems found')

  return {
    generatedAt: new Date().toISOString(),
    runtimeDir: runtimeDir(),
    directory: directory ?? null,
    daemon,
    sockets,
    generation: ownGeneration ?? null,
    origins,
    duplicates,
    findings,
  }
}
