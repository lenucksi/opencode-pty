import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'

import { runAdmin } from '../src/admin/operations.ts'
import { createAdminMcpServer } from '../src/admin/mcp.ts'
import { PtyClient } from '../src/client/pty-client.ts'

/**
 * Every path here is private to this file. An admin tool that silently fell back
 * to the machine's live daemon would make these tests pass for the wrong reason,
 * so the socket, the archive and the origin directory are all isolated.
 */
describe('admin operations against an isolated daemon', () => {
  const root = `/tmp/opencode-pty-admin-test-${process.pid}`
  const socketPath = `${root}/ptyd.sock`
  const stateDir = `${root}/sessions`
  const runtimeDir = `${root}/runtime`
  const oldRuntime = process.env.PTY_RUNTIME_DIR
  let daemonProc: ReturnType<typeof Bun.spawn>
  let client: PtyClient

  beforeAll(async () => {
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(runtimeDir, { recursive: true })
    process.env.PTY_RUNTIME_DIR = runtimeDir
    daemonProc = Bun.spawn(
      ['bun', 'run', 'src/daemon/index.ts', '--socket', socketPath, '--state-dir', stateDir],
      { stdout: 'ignore', stderr: 'ignore' }
    )
    for (let attempt = 0; attempt < 60; attempt += 1) {
      await Bun.sleep(100)
      if (existsSync(socketPath)) break
    }
    expect(existsSync(socketPath)).toBe(true)
    client = new PtyClient({ socketPath, stateDir, startTimeoutMs: 2000 })
    await client.connect()
  })

  afterAll(async () => {
    client?.disconnect()
    const pidFile = join(root, 'ptyd.pid')
    try {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10)
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
    try {
      daemonProc.kill()
    } catch {}
    await Bun.sleep(200)
    if (oldRuntime === undefined) delete process.env.PTY_RUNTIME_DIR
    else process.env.PTY_RUNTIME_DIR = oldRuntime
    rmSync(root, { recursive: true, force: true })
  })

  it('says so when the daemon has no sessions', async () => {
    const outcome = await runAdmin(client, { command: 'list' })
    expect(outcome.ok).toBe(true)
    expect(outcome.message).toBe('no sessions')
    expect(outcome.data).toEqual([])
  })

  it('lists sessions through the shared operation', async () => {
    await client.spawn({ command: 'echo', args: ['admin-list'], description: 'list fixture' })
    const outcome = await runAdmin(client, { command: 'list' })
    expect(outcome.ok).toBe(true)
    expect(Array.isArray(outcome.data)).toBe(true)
    const sessions = outcome.data as { command: string }[]
    expect(sessions.some((session) => session.command === 'echo')).toBe(true)
  })

  it('filters and limits the session list', async () => {
    for (let index = 0; index < 3; index += 1) {
      await client.spawn({
        command: 'echo',
        args: [`filter-fixture-${index}`],
        description: `filter fixture ${index}`,
      })
    }
    const outcome = await runAdmin(client, {
      command: 'list',
      pattern: 'filter-fixture',
      limit: 1,
    })
    expect(outcome.ok).toBe(true)
    expect((outcome.data as unknown[]).length).toBe(1)
    expect(outcome.message).toContain('omitted')

    const none = await runAdmin(client, { command: 'list', pattern: 'no-such-session' })
    expect(none.ok).toBe(true)
    expect(none.message).toContain('no sessions match')
  })

  it('inspects one session, and says when an id is unknown', async () => {
    const session = await client.spawn({
      command: 'echo',
      args: ['admin-inspect'],
      description: 'inspect fixture',
    })
    const outcome = await runAdmin(client, { command: 'inspect', ids: [session.id] })
    expect(outcome.ok).toBe(true)
    const data = outcome.data as { id: string; log: string | null }
    expect(data.id).toBe(session.id)

    const missing = await runAdmin(client, { command: 'inspect', ids: ['pty_does_not_exist'] })
    expect(missing.ok).toBe(false)
  })

  it('stops and removes a session', async () => {
    const session = await client.spawn({
      command: 'sleep',
      args: ['30'],
      description: 'stop fixture',
    })
    const stopped = await runAdmin(client, { command: 'stop', ids: [session.id] })
    expect(stopped.ok).toBe(true)
    expect((await client.get(session.id))?.status).not.toBe('running')

    const removed = await runAdmin(client, { command: 'remove', ids: [session.id] })
    expect(removed.ok).toBe(true)
    expect(await client.get(session.id)).toBeNull()

    const gone = await runAdmin(client, { command: 'inspect', ids: [session.id] })
    expect(gone.ok).toBe(false)
  })

  it('refuses id-less and ambiguous requests', async () => {
    expect((await runAdmin(client, { command: 'inspect', ids: [] })).ok).toBe(false)
    expect((await runAdmin(client, { command: 'inspect', ids: ['a', 'b'] })).ok).toBe(false)
    expect((await runAdmin(client, { command: 'stop', ids: [] })).ok).toBe(false)
    expect((await runAdmin(client, { command: 'remove', ids: [] })).ok).toBe(false)
  })

  it('names the ids it could not stop or remove', async () => {
    const stopped = await runAdmin(client, { command: 'stop', ids: ['pty_nope'] })
    expect(stopped.ok).toBe(false)
    expect(stopped.data).toEqual({ stopped: [], failed: ['pty_nope'] })

    const removed = await runAdmin(client, { command: 'remove', ids: ['pty_nope'] })
    expect(removed.ok).toBe(false)
  })

  it('turns a client failure into an outcome instead of throwing', async () => {
    const broken = {
      list: async () => {
        throw new Error('socket gone')
      },
    } as unknown as PtyClient
    const outcome = await runAdmin(broken, { command: 'list' })
    expect(outcome.ok).toBe(false)
    expect(outcome.message).toBe('socket gone')

    const killFails = {
      kill: async () => {
        throw new Error('no such session')
      },
    } as unknown as PtyClient
    const stopped = await runAdmin(killFails, { command: 'stop', ids: ['pty_gone'] })
    expect(stopped.ok).toBe(false)
    expect(stopped.data).toEqual({ stopped: [], failed: ['pty_gone'] })

    const archivedClient = {
      get: async () => null,
      getSession: async () => null,
      getSessionLog: async () => null,
      describeMissingSession: async () => ({
        id: 'pty_archived',
        archived: true,
        generation: 'g',
        status: 'exited',
        lineCount: 5,
        tail: 'bye',
      }),
    } as unknown as PtyClient
    const archived = await runAdmin(archivedClient, {
      command: 'inspect',
      ids: ['pty_archived'],
    })
    expect(archived.ok).toBe(true)
    expect(archived.message).toContain('archived')
  })

  it('reports a live daemon and no duplicates in doctor', async () => {
    // `doctor` is deliberately reached WITHOUT the connected client: it probes
    // the socket itself, so it must not depend on our connection being open.
    const outcome = await runAdmin(new PtyClient({ socketPath, stateDir }), {
      command: 'doctor',
      socketPath,
      directory: root,
    })
    expect(outcome.ok).toBe(true)
    const report = outcome.data as {
      daemon: { answering: boolean; pid: number | null }
      duplicates: { projects: string[]; ports: string[] }
      findings: string[]
    }
    expect(report.daemon.answering).toBe(true)
    expect(typeof report.daemon.pid).toBe('number')
    expect(report.duplicates.projects).toEqual([])
    expect(report.duplicates.ports).toEqual([])
    expect(report.findings).toContain('no problems found')
  })

  it('exposes the same operations over MCP', async () => {
    const server = createAdminMcpServer({ socketPath, stateDir })
    const mcp = new Client({ name: 'admin-test', version: '1.0.0' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(clientTransport), server.connect(serverTransport)])
    try {
      const tools = await mcp.listTools()
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual(
        [
          'admin_inspect',
          'admin_list',
          'admin_remove',
          'admin_restart',
          'admin_stop',
          'admin_doctor',
        ].sort()
      )
      const listed = await mcp.callTool({ name: 'admin_list', arguments: {} })
      expect(listed.isError).toBeUndefined()
      expect(String((listed.content as { text?: string }[])[0]?.text ?? '')).toContain(
        '"command": "list"'
      )

      const doctor = await mcp.callTool({ name: 'admin_doctor', arguments: {} })
      expect(doctor.isError).toBeUndefined()
    } finally {
      await mcp.close()
      await server.close()
    }
  })

  it('restarts the daemon, ending its sessions', async () => {
    // Last on purpose: restartDaemon ends every session in this isolated daemon
    // and leaves the shared `client` connection behind.
    const outcome = await runAdmin(client, { command: 'restart' })
    expect(outcome.ok).toBe(true)
    const data = outcome.data as { oldPid: number | null; newPid: number | null }
    expect(typeof data.oldPid).toBe('number')
    expect(typeof data.newPid).toBe('number')
    expect(data.newPid).not.toBe(data.oldPid)

    const fresh = new PtyClient({ socketPath, stateDir })
    await fresh.connect()
    try {
      expect((await fresh.ping()).pong).toBe(true)
    } finally {
      fresh.disconnect()
    }
  })
})
