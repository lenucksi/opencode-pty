/**
 * Read-only diagnosis of the machine-side state: daemon sockets, pid files and
 * the published web-server origins.
 *
 * Nothing here changes anything. A record is a *hint* published by a server, and
 * every hint is checked before it is reported: a record left behind by a killed
 * process is not a live server, and a live server on the same port as another
 * instance is not a reason to adopt it. That distinction is the whole point of
 * `doctor` - an operator needs to know whether a duplicate is a second live
 * instance of this project, the stale corpse of the current daemon generation,
 * or a daemon socket nobody can reach any more.
 */

import { existsSync, readdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import {
  defaultSocketPath,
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
  sessions: { total: number; active: number }
  websocket: { connections: number }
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
  pid: number | null
  pidAlive: boolean
}

export interface SocketStatus {
  path: string
  exists: boolean
  answering: boolean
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
}): Promise<{ address: string; health: OriginHealth } | null> {
  for (const address of candidateOrigins(record)) {
    try {
      const response = await fetch(`${address}${routes.health.path}`, {
        signal: AbortSignal.timeout(500),
      })
      if (!response.ok) continue
      const body = (await response.json()) as Record<string, unknown>
      if (
        body.status !== 'healthy' ||
        body.sessions === undefined ||
        body.websocket === undefined
      ) {
        continue
      }
      return {
        address,
        health: {
          status: 'healthy',
          ...(typeof body.generation === 'string' ? { generation: body.generation } : {}),
          ...(typeof body.pid === 'number' ? { pid: body.pid } : {}),
          sessions: body.sessions as OriginHealth['sessions'],
          websocket: body.websocket as OriginHealth['websocket'],
        },
      }
    } catch {
      // Refused, timeout or non-JSON: try the next address for a wildcard bind.
    }
  }
  return null
}

/** Inspect every published origin, checking liveness rather than trusting the file. */
export async function inspectOrigins(directory?: string): Promise<OriginStatus[]> {
  const ownPath = canonical(directory)
  const statuses = await Promise.all(
    readOrigins().map(async (record): Promise<OriginStatus> => {
      const project = record.directory ?? record.worktree ?? null
      const key = project === null ? null : projectKey(project)
      const probed = await probeOrigin(record)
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
 * Every daemon socket worth reporting: the one asked about, plus every socket
 * file in the runtime directories. A stale socket left by an earlier daemon is
 * exactly the thing a single hardcoded path would miss.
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
  return [...paths].sort()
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
      return {
        path,
        exists,
        answering,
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
  const daemon: DaemonStatus = {
    socketPath,
    socketExists: found?.exists ?? existsSync(socketPath),
    answering: found?.answering ?? false,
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
