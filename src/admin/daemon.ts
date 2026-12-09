/**
 * Daemon lifecycle commands for `agentterm-admin`.
 *
 * `status` is read-only. `start`, `stop`, `restart` and `restart-all` are the
 * explicit controls the plugin never gets: a missing daemon is a state a human
 * names, not one a tool call invents.
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { resolveSocketPath, socketAnswers, startDaemon } from '../client/daemon-start.ts'
import { PtyClient } from '../client/pty-client.ts'
import { sessionsRoot } from '../plugin/pty/state-paths.ts'
import { inspectSockets, legacySocketPaths } from './doctor.ts'

export type DaemonAction = 'status' | 'start' | 'stop' | 'restart' | 'restart-all'

export interface DaemonCommandOptions {
  socketPath?: string
  stateDir?: string
  timeoutMs?: number
}

export interface DaemonOutcome {
  ok: boolean
  message: string
  data: unknown
}

interface DaemonInfo {
  socketPath: string
  answering: boolean
  pid: number | null
  generation: string | null
  stateDir: string | null
  sessions: number | null
  running: number | null
}

/** The daemon entry beside this module, for a source/npm install. */
function daemonBin(): string {
  const js = new URL('../daemon/index.js', import.meta.url)
  if (existsSync(js)) return fileURLToPath(js)
  return fileURLToPath(new URL('../daemon/index.ts', import.meta.url))
}

function lockPathFor(socketPath: string): string {
  return join(dirname(socketPath), 'ptyd.lock')
}

/**
 * The socket a command talks to: `--socket` when given, the machine's default
 * otherwise. Both go through the resolver, so an explicit path is checked too.
 */
function socketPathFor(options: DaemonCommandOptions): string {
  return resolveSocketPath({ explicit: options.socketPath }).path
}

async function infoFor(socketPath: string): Promise<DaemonInfo> {
  const info: DaemonInfo = {
    socketPath,
    answering: false,
    pid: null,
    generation: null,
    stateDir: null,
    sessions: null,
    running: null,
  }
  if (!(await socketAnswers(socketPath))) return info
  info.answering = true
  const client = new PtyClient({ socketPath, allowStart: false, origin: 'admin' })
  try {
    await client.connect()
    const [ping, server, stateDir] = await Promise.all([
      client.ping(),
      client.describeServer(),
      client.getStateDir(),
    ])
    info.pid = ping.pid ?? null
    info.generation = ping.generation
    info.stateDir = stateDir
    info.sessions = server.sessions
    info.running = server.running
  } catch {
    // It answered a probe but not a request: report it as answering with no details.
  } finally {
    client.disconnect()
  }
  return info
}

async function waitForStop(socketPath: string, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await socketAnswers(socketPath))) return true
    await Bun.sleep(100)
  }
  return !(await socketAnswers(socketPath))
}

async function stopAt(socketPath: string, timeoutMs: number): Promise<{ pid: number | null }> {
  const info = await infoFor(socketPath)
  if (!info.answering) return { pid: null }
  const client = new PtyClient({ socketPath, allowStart: false, origin: 'admin' })
  try {
    await client.connect()
    await client.shutdown().catch(() => {
      // The daemon may close the socket before the response is read.
    })
  } finally {
    client.disconnect()
  }
  // A daemon from before the shutdown RPC answers `unknown method`. Fall back
  // to the pid it just answered with - never to a pid read from a file.
  if (info.pid !== null && (await socketAnswers(socketPath))) {
    try {
      process.kill(info.pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
  const stopped = await waitForStop(socketPath, timeoutMs)
  return { pid: stopped ? info.pid : null }
}

async function startAt(
  socketPath: string,
  stateDir: string,
  timeoutMs: number
): Promise<DaemonInfo> {
  if (await socketAnswers(socketPath)) return infoFor(socketPath)
  await startDaemon({
    daemonBin: daemonBin(),
    socketPath,
    stateDir,
    lockPath: lockPathFor(socketPath),
    timeoutMs,
  })
  return infoFor(socketPath)
}

export async function daemonStatus(options: DaemonCommandOptions = {}): Promise<DaemonOutcome> {
  const socketPath = socketPathFor(options)
  const sockets =
    options.socketPath === undefined
      ? await inspectSockets(socketPath)
      : [{ path: socketPath, answering: await socketAnswers(socketPath) }]
  const daemons = await Promise.all(
    sockets.filter((socket) => socket.answering).map((socket) => infoFor(socket.path))
  )
  return {
    ok: true,
    message:
      daemons.length === 0
        ? 'no daemon is running'
        : daemons
            .map(
              (daemon) =>
                `${daemon.socketPath}: pid ${daemon.pid ?? '?'} (${daemon.running ?? '?'} running, ${
                  daemon.sessions ?? '?'
                } total)`
            )
            .join('\n'),
    data: { daemons },
  }
}

export async function daemonStart(options: DaemonCommandOptions = {}): Promise<DaemonOutcome> {
  const socketPath = socketPathFor(options)
  const stateDir = options.stateDir ?? sessionsRoot()
  const timeoutMs = options.timeoutMs ?? 10_000
  if (await socketAnswers(socketPath)) {
    const info = await infoFor(socketPath)
    return {
      ok: true,
      message: `daemon already running on ${socketPath} (pid ${info.pid ?? '?'})`,
      data: info,
    }
  }
  const info = await startAt(socketPath, stateDir, timeoutMs)
  return {
    ok: info.answering,
    message: info.answering
      ? `daemon started on ${socketPath} (pid ${info.pid ?? '?'})`
      : `daemon did not answer on ${socketPath}`,
    data: info,
  }
}

export async function daemonStop(options: DaemonCommandOptions = {}): Promise<DaemonOutcome> {
  const socketPath = socketPathFor(options)
  const timeoutMs = options.timeoutMs ?? 10_000
  if (!(await socketAnswers(socketPath))) {
    return { ok: true, message: `no daemon is running on ${socketPath}`, data: null }
  }
  const { pid } = await stopAt(socketPath, timeoutMs)
  return {
    ok: pid !== null,
    message:
      pid === null
        ? `daemon on ${socketPath} did not stop within ${timeoutMs}ms`
        : `daemon ${pid} stopped`,
    data: { pid },
  }
}

export async function daemonRestart(options: DaemonCommandOptions = {}): Promise<DaemonOutcome> {
  const socketPath = socketPathFor(options)
  const timeoutMs = options.timeoutMs ?? 10_000
  const before = await infoFor(socketPath)
  if (!before.answering) {
    return {
      ok: true,
      message: `nothing to restart: no daemon answers on ${socketPath}`,
      data: { oldPid: null, newPid: null },
    }
  }
  const stateDir = before.stateDir ?? options.stateDir ?? sessionsRoot()
  await stopAt(socketPath, timeoutMs)
  const after = await startAt(socketPath, stateDir, timeoutMs)
  return {
    ok: after.answering,
    message: `daemon ${before.pid ?? '?'} restarted as ${after.pid ?? '?'}`,
    data: { oldPid: before.pid, newPid: after.pid },
  }
}

export async function daemonRestartAll(options: DaemonCommandOptions = {}): Promise<DaemonOutcome> {
  const socketPath = socketPathFor(options)
  const timeoutMs = options.timeoutMs ?? 10_000
  const sockets =
    options.socketPath === undefined
      ? await inspectSockets(socketPath)
      : [{ path: socketPath, answering: await socketAnswers(socketPath) }]
  const answering = sockets.filter((socket) => socket.answering)
  if (answering.length === 0) {
    return { ok: true, message: 'nothing to restart: no daemon is running', data: [] }
  }
  const results: Array<{
    socketPath: string
    migratedTo?: string
    oldPid: number | null
    newPid: number | null
  }> = []
  for (const socket of answering) {
    const before = await infoFor(socket.path)
    const stateDir = before.stateDir ?? sessionsRoot()
    // A daemon on a pre-1.5 socket path is moved to the resolved one instead of
    // being restarted where it is. Time-boxed: see `LEGACY_SOCKET_SHIM_UNTIL`.
    const target =
      socket.path !== socketPath && legacySocketPaths().includes(socket.path)
        ? socketPath
        : socket.path
    await stopAt(socket.path, timeoutMs)
    const after = await startAt(target, stateDir, timeoutMs)
    results.push({
      socketPath: socket.path,
      ...(target === socket.path ? {} : { migratedTo: target }),
      oldPid: before.pid,
      newPid: after.pid,
    })
  }
  return {
    ok: results.every((result) => result.newPid !== null),
    message: results
      .map(
        (result) =>
          `${result.socketPath}: ${result.oldPid ?? '?'} -> ${
            result.migratedTo === undefined ? '' : `migrated to ${result.migratedTo}, pid `
          }${result.newPid ?? '?'}`
      )
      .join('\n'),
    data: results,
  }
}
