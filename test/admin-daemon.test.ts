import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'

import {
  daemonRestart,
  daemonRestartAll,
  daemonStart,
  daemonStatus,
  daemonStop,
} from '../src/admin/daemon.ts'

const root = `/tmp/opencode-pty-admin-daemon-${process.pid}`
const socketPath = `${root}/ptyd.sock`
const stateDir = `${root}/sessions`
let daemonProc: ReturnType<typeof Bun.spawn>

function daemonPid(): number | null {
  try {
    const parsed = Number.parseInt(readFileSync(`${root}/ptyd.pid`, 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

beforeAll(async () => {
  mkdirSync(stateDir, { recursive: true })
  daemonProc = Bun.spawn(
    ['bun', 'run', 'src/daemon/index.ts', '--socket', socketPath, '--state-dir', stateDir],
    { stdout: 'ignore', stderr: 'ignore' }
  )
  for (let attempt = 0; attempt < 60; attempt += 1) {
    await Bun.sleep(100)
    if (existsSync(socketPath)) break
  }
  expect(existsSync(socketPath)).toBe(true)
})

afterAll(() => {
  const pid = daemonPid()
  if (pid !== null) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  try {
    daemonProc.kill()
  } catch {}
  rmSync(root, { recursive: true, force: true })
})

describe('daemon lifecycle commands', () => {
  it('reports the answering daemon and treats start as idempotent', async () => {
    const status = await daemonStatus({ socketPath })
    expect(status.ok).toBe(true)
    expect(status.message).toContain(socketPath)
    const started = await daemonStart({ socketPath, stateDir })
    expect(started.ok).toBe(true)
    expect(started.message).toContain('already running')
  })

  it('restarts, stops, and does not start what is not there', async () => {
    const before = daemonPid()
    const restarted = await daemonRestart({ socketPath })
    expect(restarted.ok).toBe(true)
    expect(restarted.data).toMatchObject({ oldPid: before })
    expect(daemonPid()).not.toBe(before)

    const stopped = await daemonStop({ socketPath })
    expect(stopped.ok).toBe(true)
    expect(stopped.message).toContain('stopped')

    const nothing = await daemonRestart({ socketPath })
    expect(nothing.ok).toBe(true)
    expect(nothing.message).toContain('nothing to restart')
    expect(daemonPid()).toBeNull()

    const started = await daemonStart({ socketPath, stateDir })
    expect(started.ok).toBe(true)
    const all = await daemonRestartAll({ socketPath })
    expect(all.ok).toBe(true)
    expect(all.message).toContain(socketPath)
  })
})
