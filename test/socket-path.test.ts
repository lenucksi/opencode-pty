/**
 * Where the daemon socket lives, and what happens to a daemon that lives where it
 * used to.
 *
 * One resolver decides for the daemon, the client, the admin CLI and doctor. These
 * cases pin the order, the per-uid `/tmp` fallback (which must be `0700`: SEC-05
 * refuses a socket directory that is not), the 107-byte limit of a Unix socket
 * path, and the time-boxed migration off the old shared path.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { daemonRestartAll } from '../src/admin/daemon.ts'
import { diagnose, legacySocketPaths } from '../src/admin/doctor.ts'
import { resolveSocketPath, socketAnswers } from '../src/client/daemon-start.ts'

const dirs: string[] = []

function caseDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-pty-socket-'))
  dirs.push(dir)
  return dir
}

function message(fn: () => unknown): string {
  try {
    fn()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error('expected the call to fail')
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('resolveSocketPath order', () => {
  const full = {
    PTY_RUNTIME_DIR: '/p',
    XDG_RUNTIME_DIR: '/x',
    XDG_STATE_HOME: '/s',
    HOME: '/h',
  }

  it('lets an explicit --socket win over every variable', () => {
    expect(resolveSocketPath({ explicit: '/run/mine.sock', env: full })).toEqual({
      path: '/run/mine.sock',
      source: '--socket',
    })
  })

  it('walks the variables from PTY_RUNTIME_DIR down to the state home', () => {
    expect(resolveSocketPath({ env: full }).path).toBe('/p/ptyd.sock')
    expect(resolveSocketPath({ env: { ...full, PTY_RUNTIME_DIR: undefined } }).path).toBe(
      '/x/opencode-pty/ptyd.sock'
    )
    expect(
      resolveSocketPath({
        env: { ...full, PTY_RUNTIME_DIR: undefined, XDG_RUNTIME_DIR: undefined },
      }).path
    ).toBe('/s/opencode/opencode-pty/run/ptyd.sock')
    expect(
      resolveSocketPath({
        env: {
          PTY_RUNTIME_DIR: undefined,
          XDG_RUNTIME_DIR: undefined,
          XDG_STATE_HOME: undefined,
          HOME: '/h',
        },
      }).path
    ).toBe('/h/.local/state/opencode/opencode-pty/run/ptyd.sock')
  })

  it('never lands in /tmp while HOME or an XDG variable exists', () => {
    for (const env of [full, { XDG_RUNTIME_DIR: '/x' }, { XDG_STATE_HOME: '/s' }, { HOME: '/h' }]) {
      expect(resolveSocketPath({ env }).path.startsWith('/tmp')).toBe(false)
    }
  })

  it('creates a per-uid /tmp directory at 0700 when there is no HOME and no XDG', () => {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'unknown'
    const resolved = resolveSocketPath({ env: {} })
    expect(resolved.path).toBe(`/tmp/opencode-pty-${uid}/ptyd.sock`)
    // A bare /tmp path is refused by SEC-05; the directory this creates is what
    // makes the fallback usable at all.
    expect(modeOf(join('/tmp', `opencode-pty-${uid}`))).toBe(0o700)
  })
})

describe('the 107-byte Unix socket path limit', () => {
  it('refuses an explicit path and names the path and --socket', () => {
    const path = join('/', 's'.repeat(120), 'ptyd.sock')
    const text = message(() => resolveSocketPath({ explicit: path }))
    expect(text).toContain('107')
    expect(text).toContain('--socket')
    expect(text).toContain(path)
  })

  it('refuses a path a variable produced and names that variable', () => {
    const dir = `/${'p'.repeat(120)}`
    const text = message(() => resolveSocketPath({ env: { PTY_RUNTIME_DIR: dir } }))
    expect(text).toContain('107')
    expect(text).toContain('PTY_RUNTIME_DIR')
    expect(text).toContain(join(dir, 'ptyd.sock'))
  })
})

describe('the legacy socket shim', () => {
  it('doctor names an old-location socket and restart-all migrates it', async () => {
    const dir = caseDir()
    const runtime = join(dir, 'runtime')
    // Short on purpose: a Unix socket path may be 107 bytes at most, and this
    // case needs a real daemon bound at the legacy location.
    const temp = mkdtempSync(join('/tmp', 'pty-legacy-'))
    dirs.push(temp)
    const previous = {
      PTY_RUNTIME_DIR: process.env.PTY_RUNTIME_DIR,
      TMPDIR: process.env.TMPDIR,
    }
    process.env.PTY_RUNTIME_DIR = runtime
    process.env.TMPDIR = temp
    // The old fallback, spelled the way the old code did: `<tmp>/opencode-pty`.
    const legacy = legacySocketPaths().find((path) => path.startsWith(temp))
    if (legacy === undefined) throw new Error('the legacy paths do not include TMPDIR')
    const legacyDir = dirname(legacy)
    const daemon = Bun.spawn(
      [
        'bun',
        'run',
        'src/daemon/index.ts',
        '--socket',
        legacy,
        '--state-dir',
        join(dir, 'legacy-state'),
      ],
      { stdout: 'ignore', stderr: 'ignore' }
    )
    let migratedPid: number | null = null
    try {
      for (let attempt = 0; attempt < 100; attempt += 1) {
        await Bun.sleep(100)
        if (existsSync(join(legacyDir, 'ptyd.pid'))) break
      }
      expect(await socketAnswers(legacy)).toBe(true)

      const report = await diagnose(dir)
      expect(report.findings.some((finding) => finding.includes(legacy))).toBe(true)
      expect(report.findings.some((finding) => finding.includes('legacy location'))).toBe(true)

      const outcome = await daemonRestartAll({ timeoutMs: 15_000 })
      expect(outcome.ok).toBe(true)
      const resolved = join(runtime, 'ptyd.sock')
      expect(await socketAnswers(resolved)).toBe(true)
      expect(await socketAnswers(legacy)).toBe(false)
      try {
        const parsed = Number.parseInt(readFileSync(join(runtime, 'ptyd.pid'), 'utf8').trim(), 10)
        migratedPid = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
      } catch {
        migratedPid = null
      }
      expect(migratedPid).not.toBeNull()
    } finally {
      daemon.kill()
      if (migratedPid !== null) {
        try {
          process.kill(migratedPid, 'SIGTERM')
        } catch {
          // Already gone.
        }
      }
      if (previous.PTY_RUNTIME_DIR === undefined) delete process.env.PTY_RUNTIME_DIR
      else process.env.PTY_RUNTIME_DIR = previous.PTY_RUNTIME_DIR
      if (previous.TMPDIR === undefined) delete process.env.TMPDIR
      else process.env.TMPDIR = previous.TMPDIR
    }
  }, 40_000)
})
