/**
 * The daemon socket is a local trust surface: whoever can connect can speak the
 * protocol and read every session. These cases pin the three things that keep it
 * private - 0600 on the socket, 0700 on the directories around it, and a refusal
 * (not a follow) for a symlink or a directory owned by another account.
 *
 * Each guard is observable: reverting the chmod shows 0755, and removing the
 * pre-spawn guard shows the daemon seeing a 0777 directory.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { diagnose } from '../src/admin/doctor.ts'
import {
  daemonTokenPath,
  ensurePrivateDirectory,
  readDaemonToken,
  socketIsYoung,
  startDaemon,
  writeDaemonToken,
} from '../src/client/daemon-start.ts'
import { PtyClient } from '../src/client/pty-client.ts'

const dirs: string[] = []

function caseDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-pty-perm-'))
  dirs.push(dir)
  return dir
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

function daemonPid(dir: string): number | null {
  try {
    const parsed = Number.parseInt(readFileSync(join(dir, 'ptyd.pid'), 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

function stopDaemon(pid: number | null): void {
  if (pid === null) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('daemon socket permissions', () => {
  it('binds the socket 0600 and corrects pre-created 0777 directories', async () => {
    const dir = caseDir()
    const socketDir = join(dir, 'run')
    const stateDir = join(dir, 'state')
    // mkdir's mode is masked by the umask; chmod is what makes the precondition real.
    mkdirSync(socketDir)
    chmodSync(socketDir, 0o777)
    mkdirSync(stateDir)
    chmodSync(stateDir, 0o777)
    const socketPath = join(socketDir, 'ptyd.sock')
    const client = new PtyClient({ socketPath, stateDir, startTimeoutMs: 15_000 })
    try {
      await client.connect()
      expect(modeOf(socketPath)).toBe(0o600)
      expect(modeOf(socketDir)).toBe(0o700)
      expect(modeOf(stateDir)).toBe(0o700)
    } finally {
      client.disconnect()
      stopDaemon(daemonPid(socketDir))
    }
  })

  it('tightens both directories before the daemon process starts', async () => {
    const dir = caseDir()
    const socketDir = join(dir, 'run')
    const stateDir = join(dir, 'state')
    mkdirSync(socketDir)
    chmodSync(socketDir, 0o777)
    mkdirSync(stateDir)
    chmodSync(stateDir, 0o777)
    const observed = join(dir, 'observed.json')
    const fakeDaemon = join(dir, 'fake-daemon.ts')
    await Bun.write(
      fakeDaemon,
      [
        "const { statSync, writeFileSync } = require('node:fs')",
        "const { dirname } = require('node:path')",
        'const argv = process.argv.slice(2)',
        'const at = (name: string) => argv[argv.indexOf(name) + 1]',
        "const socket = at('--socket')",
        "const stateDir = at('--state-dir')",
        'writeFileSync(process.env.PTY_TEST_OBSERVE, JSON.stringify({',
        '  socketDir: statSync(dirname(socket)).mode & 0o777,',
        '  stateDir: statSync(stateDir).mode & 0o777,',
        '  pid: process.pid,',
        '}))',
        'Bun.listen({ unix: socket, socket: { data() {} } })',
      ].join('\n')
    )
    const previous = process.env.PTY_TEST_OBSERVE
    process.env.PTY_TEST_OBSERVE = observed
    let pid: number | null = null
    try {
      await startDaemon({
        daemonBin: fakeDaemon,
        socketPath: join(socketDir, 'ptyd.sock'),
        stateDir,
        lockPath: join(socketDir, 'ptyd.lock'),
        timeoutMs: 15_000,
      })
      const seen = JSON.parse(readFileSync(observed, 'utf8')) as {
        socketDir: number
        stateDir: number
        pid: number
      }
      pid = seen.pid
      // Without the pre-spawn guard the fake daemon observes 0777: the real daemon
      // would only correct it after binding, which is the window this closes.
      expect(seen.socketDir).toBe(0o700)
      expect(seen.stateDir).toBe(0o700)
    } finally {
      if (previous === undefined) delete process.env.PTY_TEST_OBSERVE
      else process.env.PTY_TEST_OBSERVE = previous
      stopDaemon(pid)
    }
  })

  it('refuses a symlinked socket file even when a daemon answers behind it', async () => {
    const dir = caseDir()
    const target = join(dir, 'target.sock')
    const socketPath = join(dir, 'link.sock')
    // The target answers, so exists/connect probes succeed through the link - the
    // refusal has to come from the symlink check, not from a failed probe.
    const listener = Bun.listen({ unix: target, socket: { data() {} } })
    symlinkSync(target, socketPath)
    const client = new PtyClient({ socketPath, stateDir: join(dir, 'state'), startTimeoutMs: 500 })
    try {
      await expect(client.connect()).rejects.toThrow(/symbolic link/)
      expect(existsSync(target)).toBe(true)
    } finally {
      client.disconnect()
      listener.stop()
    }
  })

  it('refuses a symlinked socket directory before spawning', async () => {
    const dir = caseDir()
    const real = join(dir, 'real')
    mkdirSync(real)
    const link = join(dir, 'link')
    symlinkSync(real, link)
    const socketPath = join(link, 'ptyd.sock')
    const client = new PtyClient({ socketPath, stateDir: join(dir, 'state'), startTimeoutMs: 500 })
    try {
      await expect(client.connect()).rejects.toThrow(/symbolic link/)
      // Nothing was created through the link.
      expect(existsSync(join(real, 'ptyd.sock'))).toBe(false)
      expect(existsSync(join(real, 'ptyd.pid'))).toBe(false)
    } finally {
      client.disconnect()
    }
  })

  it('a daemon invoked with a symlinked socket directory exits without serving', async () => {
    const dir = caseDir()
    const real = join(dir, 'real')
    mkdirSync(real)
    const link = join(dir, 'link')
    symlinkSync(real, link)
    const socketPath = join(link, 'ptyd.sock')
    const child = Bun.spawn(
      [
        'bun',
        'run',
        'src/daemon/index.ts',
        '--socket',
        socketPath,
        '--state-dir',
        join(dir, 'state'),
      ],
      { stdout: 'ignore', stderr: 'ignore' }
    )
    try {
      expect(await child.exited).not.toBe(0)
      expect(existsSync(join(real, 'ptyd.sock'))).toBe(false)
      expect(existsSync(join(real, 'ptyd.pid'))).toBe(false)
    } finally {
      child.kill()
    }
  })

  it('a daemon invoked on a symlinked socket exits without serving', async () => {
    const dir = caseDir()
    const real = join(dir, 'real')
    mkdirSync(real)
    const target = join(real, 'ptyd.sock')
    const socketPath = join(dir, 'ptyd.sock')
    symlinkSync(target, socketPath)
    const child = Bun.spawn(
      [
        'bun',
        'run',
        'src/daemon/index.ts',
        '--socket',
        socketPath,
        '--state-dir',
        join(dir, 'state'),
      ],
      { stdout: 'ignore', stderr: 'ignore' }
    )
    try {
      expect(await child.exited).not.toBe(0)
      expect(lstatSync(socketPath).isSymbolicLink()).toBe(true)
      expect(existsSync(target)).toBe(false)
    } finally {
      child.kill()
    }
  })

  it('refuses a directory owned by another uid, naming path, owner and mode', () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : null
    if (uid === null) return
    const foreign = '/tmp'
    const info = statSync(foreign)
    // Running as root owns everything, so the foreign-owner case cannot exist.
    if (info.uid === uid) return
    const expectedMode = (info.mode & 0o777).toString(8).padStart(3, '0')
    expect(() => ensurePrivateDirectory(foreign)).toThrow(`owned by uid ${info.uid}`)
    expect(() => ensurePrivateDirectory(foreign)).toThrow(expectedMode)
    expect(() => ensurePrivateDirectory(foreign)).toThrow(foreign)
  })
})

describe('doctor socket permissions', () => {
  it('reports mode and owner and flags a wrong mode', async () => {
    const dir = caseDir()
    const runtime = join(dir, 'runtime')
    mkdirSync(runtime)
    const previous = process.env.PTY_RUNTIME_DIR
    process.env.PTY_RUNTIME_DIR = runtime
    const socketPath = join(dir, 'ptyd.sock')
    const listener = Bun.listen({ unix: socketPath, socket: { data() {} } })
    try {
      chmodSync(socketPath, 0o600)
      const ok = await diagnose(dir, socketPath, 'gen')
      const uid = typeof process.getuid === 'function' ? process.getuid() : null
      expect(ok.daemon.socketMode).toBe(0o600)
      expect(ok.daemon.socketOwner).toBe(uid)
      expect(ok.findings.some((finding) => finding.includes('expected 600'))).toBe(false)

      chmodSync(socketPath, 0o755)
      const bad = await diagnose(dir, socketPath, 'gen')
      expect(bad.daemon.socketMode).toBe(0o755)
      expect(bad.findings.some((finding) => finding.includes('has mode 755, expected 600'))).toBe(
        true
      )
    } finally {
      listener.stop()
      if (previous === undefined) delete process.env.PTY_RUNTIME_DIR
      else process.env.PTY_RUNTIME_DIR = previous
    }
  })
})

describe('the daemon token file', () => {
  it('is written 0600 and replaces a leftover instead of trusting it', () => {
    const dir = caseDir()
    const socket = join(dir, 'ptyd.sock')
    const path = daemonTokenPath(socket)
    writeFileSync(path, 'stale-token', { mode: 0o644 })
    chmodSync(path, 0o644)

    writeDaemonToken(path, 'fresh-token')

    expect(readFileSync(path, 'utf8')).toBe('fresh-token')
    expect(modeOf(path)).toBe(0o600)
    expect(readDaemonToken(socket)).toBe('fresh-token')
  })

  it('refuses a symlink in place of the token, and does not touch its target', () => {
    const dir = caseDir()
    const socket = join(dir, 'ptyd.sock')
    const target = join(dir, 'someone-elses-token')
    writeFileSync(target, 'not-ours')
    symlinkSync(target, daemonTokenPath(socket))

    expect(() => readDaemonToken(socket)).toThrow(/symbolic link/)
    expect(() => writeDaemonToken(daemonTokenPath(socket), 'fresh-token')).toThrow(/symbolic link/)
    expect(readFileSync(target, 'utf8')).toBe('not-ours')
  })

  it('answers null for a missing or empty token, which is an old daemon', () => {
    const dir = caseDir()
    const socket = join(dir, 'ptyd.sock')

    expect(readDaemonToken(socket)).toBeNull()
    writeFileSync(daemonTokenPath(socket), '\n')
    expect(readDaemonToken(socket)).toBeNull()
  })

  it('treats a directory where the token belongs as no token at all', () => {
    const dir = caseDir()
    const socket = join(dir, 'ptyd.sock')
    mkdirSync(daemonTokenPath(socket))

    // Reading a directory is not a token; writing one there is a hard failure,
    // because it means the path the daemon publishes is not a file.
    expect(readDaemonToken(socket)).toBeNull()
    expect(() => writeDaemonToken(daemonTokenPath(socket), 'fresh-token')).toThrow()
  })
})

describe('the socket helpers', () => {
  it('reports a missing socket as not young', () => {
    expect(socketIsYoung(join(caseDir(), 'nothing.sock'))).toBe(false)
  })

  it('refuses a path that exists as a file instead of a directory', () => {
    const dir = caseDir()
    const file = join(dir, 'not-a-dir')
    writeFileSync(file, 'x')

    // `mkdirSync` is what refuses it (EEXIST); the isDirectory branch behind it
    // is defensive, for a path that changes between the two calls.
    expect(() => ensurePrivateDirectory(file)).toThrow()
  })
})
