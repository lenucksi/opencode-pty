import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'

import { PtyClient } from '../src/client/pty-client.ts'
import { tokenForOrigin } from '../src/shared/runtime.ts'

describe('Daemon Integration', () => {
  // The daemon refuses a socket whose parent directory any other account owns, so
  // the socket gets its own 0700 directory instead of sitting directly in /tmp.
  const caseDir = `/tmp/opencode-pty-test-${Date.now()}`
  const socketPath = `${caseDir}/ptyd.sock`
  const stateDir = `${caseDir}/state`
  // The daemon writes its origin record (and the capability token) into the runtime
  // directory, so the test gets its own - otherwise this server would publish
  // itself next to the machine's real one.
  const runDir = `${caseDir}/run`
  let previousRunDir: string | undefined
  let daemonProc: ReturnType<typeof Bun.spawn>

  beforeAll(async () => {
    mkdirSync(caseDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    previousRunDir = process.env.PTY_RUNTIME_DIR
    process.env.PTY_RUNTIME_DIR = runDir
    daemonProc = Bun.spawn(
      ['bun', 'run', 'src/daemon/index.ts', '--socket', socketPath, '--state-dir', stateDir],
      {
        // Explicitly, not just by inheritance: the daemon has to publish its origin
        // record into this case's directory, never beside the machine's real server.
        env: { ...process.env, PTY_RUNTIME_DIR: runDir },
        stdout: 'ignore',
        stderr: 'ignore',
      }
    )
    // Wait for socket
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(250)
      if (existsSync(socketPath)) break
    }
    expect(existsSync(socketPath)).toBe(true)
  })

  afterAll(async () => {
    // `bun run <file>` can leave the script as a child, so killing the wrapper is
    // not enough: the daemon's own pid file names the process that owns the PTYs.
    const pidFile = `${socketPath.slice(0, socketPath.lastIndexOf('/'))}/ptyd.pid`
    try {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM')
    } catch {
      // No pid file, or already gone.
    }
    try {
      daemonProc.kill()
    } catch {}
    await Bun.sleep(200)
    if (previousRunDir === undefined) delete process.env.PTY_RUNTIME_DIR
    else process.env.PTY_RUNTIME_DIR = previousRunDir
    try {
      rmSync(caseDir, { recursive: true, force: true })
    } catch {}
  })

  it('connects and pings', async () => {
    const client = new PtyClient({ socketPath, stateDir })
    await client.connect()
    const pong = await client.ping()
    expect(pong.pong).toBe(true)
    expect(typeof pong.generation).toBe('string')
    client.disconnect()
  })

  it('spawns, reads, and kills a session', async () => {
    const client = new PtyClient({ socketPath, stateDir })
    await client.connect()

    const session = await client.spawn({
      command: 'echo',
      args: ['hello daemon'],
      description: 'test',
    })
    expect(session.id).toMatch(/^pty_/)
    expect(session.status).toBe('running')

    // Wait for output
    await Bun.sleep(300)

    const readResult = await client.read(session.id, 0, 10)
    expect(readResult).not.toBeNull()
    expect(readResult?.lines.join('')).toContain('hello daemon')

    const killed = await client.kill(session.id, true)
    expect(killed).toBe(true)

    client.disconnect()
  })

  it('lists sessions', async () => {
    const client = new PtyClient({ socketPath, stateDir })
    await client.connect()

    await client.spawn({ command: 'echo', args: ['list test'], description: 'test' })
    await Bun.sleep(200)

    const sessions = await client.list()
    expect(sessions.length).toBeGreaterThan(0)

    client.disconnect()
  })

  /**
   * The daemon side of `webPairTicket`: this process asks the daemon for a ticket,
   * and the daemon's own web server spends it at `/api/pair`. The token that answers
   * is the one in the record the daemon wrote - and the ticket, not the token, is
   * what a pane would keep.
   */
  it('mints a pairing ticket the daemon spends for its own token', async () => {
    const client = new PtyClient({ socketPath, stateDir })
    await client.connect()

    try {
      // A directory, so the daemon publishes an origin record with its token - the
      // same record a TUI or the doctor reads.
      const origin = await client.webStart({ hostname: '127.0.0.1', directory: caseDir })
      const ticket = await client.webTicket()
      expect(typeof ticket).toBe('string')

      const exchange = (spent: string) =>
        fetch(`${origin}/api/pair`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ticket: spent }),
        })

      const response = await exchange(ticket as string)
      expect(response.status).toBe(200)
      const { token } = (await response.json()) as { token: string }

      // The daemon's token, from the record it wrote - not a lookalike: it opens the
      // guarded API.
      const recorded = tokenForOrigin(origin)
      if (recorded === undefined) throw new Error('the daemon wrote no origin record')
      expect(token).toBe(recorded)
      const sessions = await fetch(`${origin}/api/sessions`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(sessions.status).toBe(200)

      // Single use, from the same store the WebSocket upgrade consumes from.
      expect((await exchange(ticket as string)).status).toBe(401)

      // What a pane would keep: a ticket link, with no token in it.
      const url = `${origin}/#pair=${ticket}`
      expect(url).toContain('#pair=')
      expect(url).not.toContain(token)
    } finally {
      client.disconnect()
    }
  })

  // One daemon serves every project, and each project's plugin asks for the web
  // URL at boot - concurrently. Before the in-flight guard, every caller saw an
  // empty slot and bound its own server: four projects, four ports, one process.
  it('answers concurrent web_start calls with one server', async () => {
    const clients = Array.from({ length: 4 }, () => new PtyClient({ socketPath, stateDir }))
    await Promise.all(clients.map((client) => client.connect()))

    try {
      const origins = await Promise.all(clients.map((client) => client.webStart({})))
      expect(new Set(origins).size).toBe(1)
      for (const origin of origins) expect(origin).toMatch(/^http:\/\/(127\.0\.0\.1|\[::1\]):\d+$/)
    } finally {
      for (const client of clients) client.disconnect()
    }
  })

  it('resizes a session', async () => {
    const client = new PtyClient({ socketPath, stateDir })
    await client.connect()

    const session = await client.spawn({ command: 'sleep', args: ['5'], description: 'test' })
    const resized = await client.resize(session.id, 120, 40)
    expect(resized).toBe(true)

    await client.kill(session.id, true)
    client.disconnect()
  })

  it('searches output', async () => {
    const client = new PtyClient({ socketPath, stateDir })
    await client.connect()

    const session = await client.spawn({
      command: 'sh',
      args: ['-c', 'echo "line1"; echo "line2"; echo "error here"'],
      description: 'test',
    })
    await Bun.sleep(300)

    const result = await client.search(session.id, /error/, 0, 10)
    expect(result).not.toBeNull()
    expect(result?.matches.length).toBeGreaterThan(0)

    await client.kill(session.id, true)
    client.disconnect()
  })

  it('restarts the daemon on request and reconnects', async () => {
    const client = new PtyClient({ socketPath, stateDir })
    await client.connect()

    const { oldPid, newPid } = await client.restartDaemon()
    expect(oldPid).not.toBeNull()
    expect(newPid).not.toBeNull()
    expect(newPid).not.toBe(oldPid)

    // A fresh daemon, not just a reconnect to the old one.
    const pong = await client.ping()
    expect(pong.pong).toBe(true)

    const spawned = await client.spawn({
      command: 'echo',
      args: ['after restart'],
      description: 'test',
    })
    await Bun.sleep(300)
    const read = await client.read(spawned.id, 0, 10)
    expect(read?.lines.join('')).toContain('after restart')
    await client.kill(spawned.id, true)
    client.disconnect()

    // This daemon was detached by the client, so the file's process cannot reap it.
    if (newPid !== null) {
      try {
        process.kill(newPid, 'SIGTERM')
      } catch {
        // Already gone.
      }
    }
  })
})
