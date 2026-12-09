/**
 * The daemon handshake.
 *
 * Bun 1.4.5 exposes no peer credentials on a Unix socket (TASK-77.1), so the proof
 * that a client is the same user is a capability token: minted per daemon start,
 * written 0600 beside the socket, and never anywhere a log, a report or an argv can
 * pick it up. The first frame of a v2 connection presents it; anything else is
 * refused and closed.
 *
 * Each case here is observable: drop the write and there is no file, drop the
 * compare and a wrong token is accepted, drop the timer and an idle connection
 * stays open.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { diagnose } from '../src/admin/doctor.ts'
import { daemonTokenPath, readDaemonToken } from '../src/client/daemon-start.ts'
import { PtyClient } from '../src/client/pty-client.ts'
import {
  AUTH_BUDGET_MS,
  DAEMON_RESTART_COMMAND,
  PROTOCOL_VERSION,
  protocolMismatchMessage,
} from '../src/daemon/protocol.ts'

const dirs: string[] = []
const children: Bun.Subprocess[] = []

afterEach(() => {
  for (const child of children.splice(0)) child.kill()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function caseDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-pty-auth-'))
  dirs.push(dir)
  return dir
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

function pidFrom(dir: string): number | null {
  try {
    const parsed = Number.parseInt(readFileSync(join(dir, 'ptyd.pid'), 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

interface Daemon {
  pid: number
  socketPath: string
  tokenPath: string
  token(): string
}

async function startDaemon(dir: string, env: Record<string, string> = {}): Promise<Daemon> {
  const socketPath = join(dir, 'ptyd.sock')
  const child = Bun.spawn(
    ['bun', 'run', 'src/daemon/index.ts', '--socket', socketPath, '--state-dir', join(dir, 's')],
    { stdout: 'ignore', stderr: 'ignore', env: { ...process.env, ...env } }
  )
  children.push(child)
  for (let attempt = 0; attempt < 150; attempt += 1) {
    await Bun.sleep(100)
    if (existsSync(join(dir, 'ptyd.pid')) && existsSync(daemonTokenPath(socketPath))) break
  }
  const pid = pidFrom(dir)
  if (pid === null || !existsSync(socketPath)) throw new Error('the daemon did not start')
  const tokenPath = daemonTokenPath(socketPath)
  return { pid, socketPath, tokenPath, token: () => readFileSync(tokenPath, 'utf8') }
}

async function stopDaemon(daemon: Daemon): Promise<void> {
  try {
    process.kill(daemon.pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (!existsSync(daemon.socketPath) && !existsSync(daemon.tokenPath)) return
    await Bun.sleep(50)
  }
  throw new Error('the daemon did not clean up its socket and token')
}

interface RawConnection {
  send(frame: unknown): void
  next(timeoutMs?: number): Promise<Record<string, unknown> | null>
  isClosed(): boolean
  end(): void
}

/** A connection with no client code in it: the wire, exactly as a peer would see it. */
async function rawConnect(socketPath: string): Promise<RawConnection> {
  const queue: string[] = []
  let closed = false
  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data(_socket, data) {
        for (const line of new TextDecoder().decode(data).split('\n')) {
          if (line.trim() !== '') queue.push(line)
        }
      },
      close() {
        closed = true
      },
      error() {
        closed = true
      },
    },
  })
  return {
    send(frame) {
      socket.write(`${JSON.stringify(frame)}\n`)
    },
    async next(timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const line = queue.shift()
        if (line !== undefined) return JSON.parse(line) as Record<string, unknown>
        if (closed) return null
        await Bun.sleep(10)
      }
      return null
    },
    isClosed: () => closed,
    end() {
      try {
        socket.end()
      } catch {
        // Already closed.
      }
    },
  }
}

async function waitForClose(connection: RawConnection, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (connection.isClosed()) return true
    await Bun.sleep(10)
  }
  return connection.isClosed()
}

describe('the daemon token file', () => {
  it('is written 0600 beside the socket and accepted by the handshake', async () => {
    const dir = caseDir()
    const daemon = await startDaemon(dir)
    try {
      expect(existsSync(daemon.tokenPath)).toBe(true)
      expect(modeOf(daemon.tokenPath)).toBe(0o600)
      expect(daemon.token()).toStartWith('pty_')
      expect(daemon.token()).toBe(daemon.token().trim())

      const connection = await rawConnect(daemon.socketPath)
      try {
        connection.send({ method: 'authenticate', params: { token: daemon.token() } })
        expect(await connection.next()).toEqual({ method: 'authenticated' })
        connection.send({ id: 1, method: 'ping' })
        const pong = (await connection.next()) as {
          id: number
          result: { pong: boolean; protocolVersion: number }
        }
        expect(pong.id).toBe(1)
        expect(pong.result.pong).toBe(true)
        expect(pong.result.protocolVersion).toBe(PROTOCOL_VERSION)
      } finally {
        connection.end()
      }
    } finally {
      await stopDaemon(daemon)
    }
  })

  it('never reaches a log, a report, the owner record or an argv', async () => {
    const dir = caseDir()
    const stateHome = join(dir, 'state-home')
    const daemon = await startDaemon(dir, { XDG_STATE_HOME: stateHome })
    try {
      const token = daemon.token()

      // doctor's output is printed, pasted into issues and returned as JSON.
      const report = await diagnose(dir, daemon.socketPath)
      expect(JSON.stringify(report)).not.toContain(token)

      // The archive owner record says who owns the daemon, not how to talk to it.
      const owner = readFileSync(join(dir, 's', 'ptyd.owner.json'), 'utf8')
      expect(owner).not.toContain(token)

      // The daemon's own log names clients and sessions, never credentials.
      const log = readFileSync(join(stateHome, 'opencode', 'opencode-pty.log'), 'utf8')
      expect(log).not.toContain(token)

      // A daemon that took the token as an argument would leak it to every `ps`.
      const cmdline = readFileSync(`/proc/${daemon.pid}/cmdline`, 'utf8')
      expect(cmdline).not.toContain(token)

      // And the source does not build a log line around the token either.
      const source = readFileSync(join(import.meta.dir, '..', 'src', 'daemon', 'index.ts'), 'utf8')
      for (const line of source.split('\n')) {
        if (line.includes('logPtyEvent')) expect(line).not.toContain('token')
      }
    } finally {
      await stopDaemon(daemon)
    }
  })

  it('rotates on restart: the old token stops working', async () => {
    const dir = caseDir()
    const first = await startDaemon(dir)
    const oldToken = first.token()
    await stopDaemon(first)

    const second = await startDaemon(dir)
    try {
      const newToken = second.token()
      expect(newToken).not.toBe(oldToken)

      const stale = await rawConnect(second.socketPath)
      try {
        stale.send({ method: 'authenticate', params: { token: oldToken } })
        const refusal = (await stale.next()) as { error?: string }
        expect(refusal.error).toContain('unauthenticated')
        expect(await waitForClose(stale)).toBe(true)
      } finally {
        stale.end()
      }

      const fresh = await rawConnect(second.socketPath)
      try {
        fresh.send({ method: 'authenticate', params: { token: newToken } })
        expect(await fresh.next()).toEqual({ method: 'authenticated' })
      } finally {
        fresh.end()
      }
    } finally {
      await stopDaemon(second)
    }
  })

  it('is removed on shutdown', async () => {
    const dir = caseDir()
    const daemon = await startDaemon(dir)
    expect(existsSync(daemon.tokenPath)).toBe(true)
    await stopDaemon(daemon)
    expect(existsSync(daemon.tokenPath)).toBe(false)
    expect(existsSync(daemon.socketPath)).toBe(false)
  })

  it('replaces a leftover token file instead of trusting it', async () => {
    const dir = caseDir()
    const socketPath = join(dir, 'ptyd.sock')
    const tokenPath = daemonTokenPath(socketPath)
    const stale = 'pty_stale-leftover-token'
    await Bun.write(tokenPath, stale)
    // A stale file is often wider than 0600; the daemon must not serve from it.
    await Bun.$`chmod 0644 ${tokenPath}`.quiet()

    const daemon = await startDaemon(dir)
    try {
      expect(daemon.token()).not.toBe(stale)
      expect(modeOf(tokenPath)).toBe(0o600)

      const leftover = await rawConnect(socketPath)
      try {
        leftover.send({ method: 'authenticate', params: { token: stale } })
        const refusal = (await leftover.next()) as { error?: string }
        expect(refusal.error).toContain('unauthenticated')
      } finally {
        leftover.end()
      }
    } finally {
      await stopDaemon(daemon)
    }
  })

  it('is not read through a symlink', async () => {
    const dir = caseDir()
    const socketPath = join(dir, 'ptyd.sock')
    const target = join(dir, 'elsewhere')
    await Bun.write(target, 'pty_somebody-elses-token')
    symlinkSync(target, daemonTokenPath(socketPath))

    // Following it would authenticate this client to whatever the link names.
    expect(() => readDaemonToken(socketPath)).toThrow(/symbolic link/)
  })
})

describe('the daemon handshake', () => {
  it('refuses a request that arrives before it, and names the restart command', async () => {
    const dir = caseDir()
    const daemon = await startDaemon(dir)
    try {
      const connection = await rawConnect(daemon.socketPath)
      try {
        connection.send({ id: 1, method: 'ping' })
        const refusal = (await connection.next()) as { id?: number; error?: string }
        // The id is echoed so a v1 client, which only pairs frames by id, shows
        // this text instead of reporting a bare disconnect.
        expect(refusal.id).toBe(1)
        expect(refusal.error).toContain('unauthenticated')
        expect(refusal.error).toContain(DAEMON_RESTART_COMMAND)
        expect(await waitForClose(connection)).toBe(true)
      } finally {
        connection.end()
      }
    } finally {
      await stopDaemon(daemon)
    }
  })

  it('refuses a wrong token and closes the connection', async () => {
    const dir = caseDir()
    const daemon = await startDaemon(dir)
    try {
      const connection = await rawConnect(daemon.socketPath)
      try {
        connection.send({ method: 'authenticate', params: { token: 'pty_not-the-token' } })
        const refusal = (await connection.next()) as { error?: string }
        expect(refusal.error).toContain('unauthenticated')
        // A refusal names the failure, never the secret it compared against.
        expect(JSON.stringify(refusal)).not.toContain(daemon.token())
        expect(await waitForClose(connection)).toBe(true)
      } finally {
        connection.end()
      }
    } finally {
      await stopDaemon(daemon)
    }
  })

  it('closes a connection that stays unauthenticated for the budget', async () => {
    const dir = caseDir()
    const daemon = await startDaemon(dir)
    try {
      const connection = await rawConnect(daemon.socketPath)
      const startedAt = Date.now()
      try {
        // Nothing is sent: the daemon's timer is the only thing that can close this.
        expect(await waitForClose(connection, AUTH_BUDGET_MS + 2000)).toBe(true)
      } finally {
        connection.end()
      }
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(AUTH_BUDGET_MS - 100)
    } finally {
      await stopDaemon(daemon)
    }
  })
})

describe('mixed versions', () => {
  it('a new client keeps working against an old daemon with no token file', async () => {
    const dir = caseDir()
    mkdirSync(dir, { recursive: true })
    const socketPath = join(dir, 'ptyd.sock')
    const daemonFile = join(dir, 'old-daemon.ts')
    await Bun.write(
      daemonFile,
      [
        'const socket = process.argv[process.argv.indexOf("--socket") + 1]',
        'Bun.listen({',
        '  unix: socket,',
        '  socket: {',
        '    data(peer, data) {',
        '      for (const line of new TextDecoder().decode(data).split("\\n")) {',
        '        if (line.trim() === "") continue',
        '        const msg = JSON.parse(line)',
        '        if (typeof msg.id !== "number") continue',
        '        const result = { pong: true, generation: "old", pid: process.pid, protocolVersion: 1 }',
        '        peer.write(JSON.stringify({ id: msg.id, result }) + "\\n")',
        '      }',
        '    },',
        '  },',
        '})',
      ].join('\n')
    )
    const child = Bun.spawn(['bun', 'run', daemonFile, '--socket', socketPath], {
      stdout: 'ignore',
      stderr: 'ignore',
    })
    children.push(child)
    for (let attempt = 0; attempt < 100; attempt += 1) {
      await Bun.sleep(50)
      try {
        const probe = await Bun.connect({
          unix: socketPath,
          socket: { data() {} },
        })
        probe.end()
        break
      } catch {
        // Not bound yet.
      }
    }
    expect(existsSync(daemonTokenPath(socketPath))).toBe(false)

    const client = new PtyClient({ socketPath, allowStart: false, startTimeoutMs: 2000 })
    try {
      await client.connect()
      const pong = await client.ping()
      expect(pong.protocolVersion).toBe(1)
    } finally {
      client.disconnect()
      child.kill()
    }
  })

  it('the mismatch message names the restart command and both versions', () => {
    const message = protocolMismatchMessage(1, PROTOCOL_VERSION)
    expect(message).toContain('version 1')
    expect(message).toContain(`this client speaks ${PROTOCOL_VERSION}`)
    expect(message).toContain(DAEMON_RESTART_COMMAND)

    // The manager is what reports a mismatch; a message nothing calls is no message.
    const source = readFileSync(
      join(import.meta.dir, '..', 'src', 'plugin', 'pty', 'manager.ts'),
      'utf8'
    )
    expect(source).toContain('protocolMismatchMessage(')
  })
})
