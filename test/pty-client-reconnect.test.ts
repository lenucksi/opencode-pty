import { afterAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PtyClient } from '../src/client/pty-client.ts'

const root = mkdtempSync(join(tmpdir(), 'pty-reconnect-'))
const socketPath = join(root, 'ptyd.sock')
const stateDir = join(root, 'sessions')

function daemonPid(): number | null {
  try {
    const parsed = Number.parseInt(readFileSync(join(root, 'ptyd.pid'), 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

afterAll(() => {
  const pid = daemonPid()
  if (pid !== null) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  rmSync(root, { recursive: true, force: true })
})

describe('PtyClient reconnect', () => {
  it('replaces a daemon that was killed under a live client', async () => {
    const client = new PtyClient({ socketPath, stateDir, startTimeoutMs: 2_000 })
    await client.connect()
    const first = await client.daemonPid()
    expect(first).not.toBeNull()
    expect(daemonPid()).toBe(first)

    process.kill(first as number, 'SIGKILL')
    // The close handler schedules the first reconnect after ~1s; give it room
    // to connect and start the replacement.
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await Bun.sleep(250)
      if (daemonPid() !== null && daemonPid() !== first) break
    }
    expect(daemonPid()).not.toBe(first)
    expect(existsSync(socketPath)).toBe(true)
    expect((await client.ping()).pong).toBe(true)
    client.disconnect()
  }, 15_000)
})
