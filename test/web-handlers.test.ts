import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { BunRequest } from 'bun'
import { manager } from '../src/plugin/pty/manager.ts'
import * as managerModule from '../src/plugin/pty/manager.ts'
import { setParentSessionTitleResolver } from '../src/plugin/pty/parent-session-title.ts'
import { setWebPolicyAuthorizer } from '../src/web/server/web-policy.ts'
import { currentBuildInfo, resetBuildInfoCache } from '../src/plugin/pty/read-build-info.ts'
import { describeBuild } from '../src/shared/build-info.ts'
import type { Notice } from '../src/shared/notice.ts'
import { setNoticeEmitter } from '../src/v2/rpc.ts'
import { restartDaemonRoute } from '../src/web/server/handlers/daemon.ts'
import { handleHealth } from '../src/web/server/handlers/health.ts'
import { TicketStore } from '../src/shared/token.ts'
import { getParentSessions } from '../src/web/server/handlers/parent-sessions.ts'
import { handleServerInfo } from '../src/web/server/handlers/server-info.ts'
import {
  cleanupSession,
  clearSessions,
  createSession,
  getPlainBuffer,
  getRawBuffer,
  getSession,
  getSessions,
  killSession,
  sendInput,
} from '../src/web/server/handlers/sessions.ts'
import { handleUpgrade } from '../src/web/server/handlers/upgrade.ts'
import type { routes } from '../src/web/shared/routes.ts'
import type { HealthResponse } from '../src/web/shared/types.ts'

afterEach(() => {
  setWebPolicyAuthorizer(null)
  setParentSessionTitleResolver(null)
  mock.restore()
})

describe('the daemon route', () => {
  /** The request the page sends: a POST, optionally carrying its own action id. */
  const request = (body?: unknown): Request =>
    new Request('http://localhost/api/daemon/restart', {
      method: 'POST',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })

  afterEach(() => {
    setNoticeEmitter(null)
  })

  it('rolls the daemon and says which pids were involved', async () => {
    const rolled = { oldPid: 100, newPid: 200 }
    const restart = spyOn(managerModule, 'restartDaemon').mockResolvedValue(rolled)

    const response = await restartDaemonRoute(request())

    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      oldPid: number
      newPid: number
      restarted: boolean
    }
    expect(body).toEqual({ oldPid: 100, newPid: 200, restarted: true })
    expect(restart).toHaveBeenCalled()
  })

  // The roll is machine state, so every surface hears about it. The page that
  // started it carries its own id and can recognise - and ignore - the notice;
  // the TUI has no id of its own and shows it.
  it('announces the roll, marked with the id the page sent', async () => {
    spyOn(managerModule, 'restartDaemon').mockResolvedValue({ oldPid: 100, newPid: 200 })
    const notices: Notice[] = []
    setNoticeEmitter((notice) => notices.push(notice))

    await restartDaemonRoute(request({ actionId: 'page-roll-1' }))

    expect(notices).toHaveLength(1)
    expect(notices[0]?.origin).toBe('page-roll-1')
    expect(notices[0]?.message).toContain('old pid 100')
    expect(notices[0]?.message).toContain('new pid 200')
  })

  it('announces it unmarked when the request sent no id', async () => {
    spyOn(managerModule, 'restartDaemon').mockResolvedValue({ oldPid: 100, newPid: 200 })
    const notices: Notice[] = []
    setNoticeEmitter((notice) => notices.push(notice))

    await restartDaemonRoute(request())

    expect(notices).toHaveLength(1)
    expect(notices[0]?.origin).toBeUndefined()
  })

  it('says so when the roll failed, rather than pretending it worked', async () => {
    spyOn(managerModule, 'restartDaemon').mockRejectedValue(new Error('no daemon'))

    const response = await restartDaemonRoute(request())

    expect(response.status).toBe(500)
    expect(await response.text()).toContain('no daemon')
  })
})

describe('handleHealth', () => {
  it('is liveness only: no pid, uptime, session or websocket detail', async () => {
    const body = (await handleHealth().json()) as HealthResponse & Record<string, unknown>

    expect(body.status).toBe('healthy')
    expect(body.service).toBe('agentterm')
    expect(typeof body.timestamp).toBe('string')
    for (const detail of ['pid', 'uptime', 'sessions', 'websocket', 'memory', 'responseTime']) {
      expect(body).not.toHaveProperty(detail)
    }
  })
})

describe('session handlers', () => {
  const sessionInfo = {
    id: 'pty_web',
    title: 'Web session',
    command: 'echo',
    args: [],
    workdir: '/tmp',
    status: 'running' as const,
    notifyOnExit: false,
    timedOut: false,
    pid: 1,
    createdAt: new Date().toISOString(),
    lineCount: 0,
    cols: 240,
    rows: 80,
    charCount: 0,
  }

  it('lists sessions', async () => {
    spyOn(manager, 'list').mockReturnValue([sessionInfo])
    const response = await getSessions()
    expect(await response.json()).toEqual([sessionInfo])
  })

  it('returns readable titles for parent OpenCode sessions', async () => {
    spyOn(manager, 'list').mockReturnValue([
      { ...sessionInfo, parentSessionId: 'ses_named' },
      { ...sessionInfo, id: 'pty_web', parentSessionId: 'web-api' },
    ])
    const requested: string[] = []
    setParentSessionTitleResolver({
      getTitle: async (sessionID) => {
        requested.push(sessionID)
        return 'Deployment work'
      },
    })

    const response = await getParentSessions()

    expect(await response.json()).toEqual({ titles: { ses_named: 'Deployment work' } })
    expect(requested).toEqual(['ses_named'])
  })

  it('rejects invalid JSON bodies', async () => {
    const response = await createSession(
      new Request('http://localhost/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'not-json',
      })
    )
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('Invalid JSON in request body')
  })

  it('requires a non-empty command', async () => {
    for (const body of [{}, { command: '   ' }, { command: 5 }]) {
      const response = await createSession(
        new Request('http://localhost/api/sessions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
      )
      expect(response.status).toBe(400)
      expect(await response.text()).toContain('Command is required')
    }
  })

  it('creates a session and checks command/workdir permissions', async () => {
    const checks: string[] = []
    setWebPolicyAuthorizer({
      checkCommand: async (command: string) => {
        checks.push(`cmd:${command}`)
      },
      checkWorkdir: async (workdir: string) => {
        checks.push(`dir:${workdir}`)
      },
    })
    const spawnSpy = spyOn(manager, 'spawn').mockReturnValue(sessionInfo)

    const response = await createSession(
      new Request('http://localhost/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          command: 'echo',
          args: ['hi'],
          description: 'Web session',
          workdir: '/tmp',
          timeoutSeconds: 10,
        }),
      })
    )

    expect((await response).status).toBe(200)
    expect(await response.json()).toEqual(sessionInfo)
    expect(checks).toEqual(['cmd:echo', 'dir:/tmp'])
    expect(spawnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'echo',
        args: ['hi'],
        workdir: '/tmp',
        timeoutSeconds: 10,
        parentSessionId: 'web-api',
      })
    )
  })

  it('surfaces spawn errors as a 400', async () => {
    setWebPolicyAuthorizer({ checkCommand: async () => {}, checkWorkdir: async () => {} })
    spyOn(manager, 'spawn').mockImplementation(() => {
      throw new Error('spawn exploded')
    })
    const response = await createSession(
      new Request('http://localhost/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'echo' }),
      })
    )
    expect(response.status).toBe(400)
    expect(await response.text()).toContain('spawn exploded')
  })

  it('clears all sessions', async () => {
    const clearSpy = spyOn(manager, 'clearAllSessions').mockImplementation(() => {})
    const response = await clearSessions()
    expect(clearSpy).toHaveBeenCalled()
    expect(await response.json()).toEqual({ success: true })
  })

  it('fetches a session or returns 404', async () => {
    spyOn(manager, 'get').mockReturnValue(sessionInfo)
    const found = await getSession({
      params: { id: 'pty_web' },
    } as unknown as BunRequest<typeof routes.session.path>)
    expect(await found.json()).toEqual(sessionInfo)

    spyOn(manager, 'get').mockReturnValue(null)
    const missing = await getSession({
      params: { id: 'nope' },
    } as unknown as BunRequest<typeof routes.session.path>)
    expect((await missing).status).toBe(404)
  })

  describe('sendInput', () => {
    it('rejects invalid JSON', async () => {
      const request = {
        params: { id: 'pty_web' },
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => {
          throw new Error('bad json')
        },
      } as unknown as BunRequest<typeof routes.session.input.path>

      const response = await sendInput(request)
      expect(response.status).toBe(400)
      expect(await response.text()).toContain('Invalid JSON in request body')
    })

    it('requires a string data field', async () => {
      const request = {
        params: { id: 'pty_web' },
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ data: 123 }),
      } as unknown as BunRequest<typeof routes.session.input.path>

      const response = await sendInput(request)
      expect(response.status).toBe(400)
      expect(await response.text()).toContain('Data field is required')
    })

    it('reports a write failure', async () => {
      spyOn(manager, 'write').mockReturnValue(false)
      const request = {
        params: { id: 'pty_web' },
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ data: 'hello' }),
      } as unknown as BunRequest<typeof routes.session.input.path>

      const response = await sendInput(request)
      expect(response.status).toBe(400)
      expect(await response.text()).toContain('Failed to write to session')
    })

    it('writes data on success', async () => {
      const writeSpy = spyOn(manager, 'write').mockReturnValue(true)
      const request = {
        params: { id: 'pty_web' },
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ data: 'hello' }),
      } as unknown as BunRequest<typeof routes.session.input.path>

      const response = await sendInput(request)
      expect(writeSpy).toHaveBeenCalledWith('pty_web', 'hello')
      expect(await response.json()).toEqual({ success: true })
    })
  })

  it('cleans up a session', async () => {
    const killSpy = spyOn(manager, 'kill').mockReturnValue(true)
    const response = await cleanupSession({
      params: { id: 'pty_web' },
    } as unknown as BunRequest<typeof routes.session.cleanup.path>)
    expect(killSpy).toHaveBeenCalledWith('pty_web', true)
    expect(await response.json()).toEqual({ success: true })

    spyOn(manager, 'kill').mockReturnValue(false)
    const failed = await cleanupSession({
      params: { id: 'pty_web' },
    } as unknown as BunRequest<typeof routes.session.cleanup.path>)
    expect((await failed).status).toBe(400)
  })

  it('kills a session', async () => {
    const killSpy = spyOn(manager, 'kill').mockReturnValue(true)
    const response = await killSession({
      params: { id: 'pty_web' },
    } as unknown as BunRequest<typeof routes.session.path>)
    expect(killSpy).toHaveBeenCalledWith('pty_web')
    expect(await response.json()).toEqual({ success: true })

    spyOn(manager, 'kill').mockReturnValue(false)
    const failed = await killSession({
      params: { id: 'pty_web' },
    } as unknown as BunRequest<typeof routes.session.path>)
    expect((await failed).status).toBe(400)
  })

  describe('raw buffer', () => {
    const bufferData = { raw: 'hello world', byteLength: 11, offset: 0 }

    it('returns the buffer and honours a finite `since`', async () => {
      const getRawBufferSpy = spyOn(manager, 'getRawBuffer').mockReturnValue(bufferData)
      const response = await getRawBuffer({
        params: { id: 'pty_web' },
        url: 'http://localhost/api/sessions/pty_web/buffer/raw?since=5',
      } as unknown as BunRequest<typeof routes.session.buffer.raw.path>)

      expect(getRawBufferSpy).toHaveBeenCalledWith('pty_web', 5)
      expect(await response.json()).toEqual(bufferData)
    })

    it('ignores non-numeric or empty `since` values', async () => {
      const getRawBufferSpy = spyOn(manager, 'getRawBuffer').mockReturnValue(bufferData)

      for (const since of ['abc', '', 'NaN']) {
        getRawBuffer({
          params: { id: 'pty_web' },
          url: `http://localhost/api/sessions/pty_web/buffer/raw?since=${since}`,
        } as unknown as BunRequest<typeof routes.session.buffer.raw.path>)
      }

      expect(getRawBufferSpy).toHaveBeenCalledTimes(3)
      for (const call of getRawBufferSpy.mock.calls) {
        expect(call[1]).toBeUndefined()
      }
    })

    it('returns 404 when the session is gone', async () => {
      spyOn(manager, 'getRawBuffer').mockReturnValue(null)
      const response = await getRawBuffer({
        params: { id: 'missing' },
        url: 'http://localhost/api/sessions/missing/buffer/raw',
      } as unknown as BunRequest<typeof routes.session.buffer.raw.path>)
      expect((await response).status).toBe(404)
    })
  })

  describe('plain buffer', () => {
    it('strips ANSI escapes and recomputes byte length', async () => {
      spyOn(manager, 'getRawBuffer').mockReturnValue({
        raw: '\u001b[31mred\u001b[0m',
        byteLength: 12,
        offset: 0,
      })
      const response = await getPlainBuffer({
        params: { id: 'pty_web' },
      } as unknown as BunRequest<typeof routes.session.buffer.plain.path>)

      const body = (await response.json()) as { plain: string; byteLength: number }
      expect(body.plain).toBe('red')
      expect(body.byteLength).toBe(3)
    })

    it('returns 404 when the session is gone', async () => {
      spyOn(manager, 'getRawBuffer').mockReturnValue(null)
      const response = await getPlainBuffer({
        params: { id: 'missing' },
      } as unknown as BunRequest<typeof routes.session.buffer.plain.path>)
      expect((await response).status).toBe(404)
    })
  })
})

describe('handleUpgrade', () => {
  /** The bound address the guard compares against. */
  const boundUrl = new URL('http://localhost:4321/')

  it('rejects non-websocket requests with 426, once they have a ticket', () => {
    const tickets = new TicketStore()
    const response = handleUpgrade(
      { url: boundUrl } as unknown as Bun.Server<undefined>,
      new Request(`http://localhost/ws?ticket=${tickets.mint()}`),
      tickets
    )
    expect(response).toBeInstanceOf(Response)
    expect((response as Response).status).toBe(426)
  })

  it('refuses an upgrade without a ticket', () => {
    const tickets = new TicketStore()
    const response = handleUpgrade(
      { url: boundUrl } as unknown as Bun.Server<undefined>,
      new Request('http://localhost/ws'),
      tickets
    ) as Response
    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toContain('Bearer')
  })

  it('returns undefined when the upgrade succeeds', () => {
    const server = {
      url: boundUrl,
      upgrade: () => true,
    } as unknown as Bun.Server<undefined>
    const tickets = new TicketStore()
    const request = new Request(`http://localhost:4321/ws?ticket=${tickets.mint()}`, {
      headers: { upgrade: 'websocket' },
    })

    expect(handleUpgrade(server, request, tickets)).toBeUndefined()
  })

  it('returns 400 when the upgrade fails', () => {
    const server = {
      url: boundUrl,
      upgrade: () => false,
    } as unknown as Bun.Server<undefined>
    const tickets = new TicketStore()
    const request = new Request(`http://localhost:4321/ws?ticket=${tickets.mint()}`, {
      headers: { upgrade: 'websocket' },
    })

    const response = handleUpgrade(server, request, tickets) as Response
    expect(response.status).toBe(400)
  })
})

describe('handleServerInfo', () => {
  const fakeServer = { url: new URL('http://localhost:4321/') } as never

  it('reports which build is running, not which one the bundle was built from', async () => {
    // The client's bundle can be older than the server it is talking to. Serving
    // the server's own build identity is the only answer that stays true.
    resetBuildInfoCache()
    const payload = (await (await handleServerInfo(fakeServer)).json()) as {
      build: ReturnType<typeof currentBuildInfo>
    }

    expect(payload.build).toEqual(currentBuildInfo())
    expect(describeBuild(payload.build)).toContain(payload.build.version)
  })

  it('reports a commit or admits it has none', async () => {
    const payload = (await (await handleServerInfo(fakeServer)).json()) as {
      build: ReturnType<typeof currentBuildInfo>
    }

    if (payload.build.commit === null) {
      // Never a fabricated hash: a placeholder sends someone looking for a commit
      // that does not exist.
      expect(payload.build.commit).toBeNull()
    } else {
      expect(payload.build.commit).toMatch(/^[0-9a-f]{7,}(-dirty)?$/)
    }
  })

  it('keeps reporting where the server is', async () => {
    const payload = (await (await handleServerInfo(fakeServer)).json()) as {
      uiUrl: string
      port: number
    }

    expect(payload.uiUrl).toBe('http://localhost:4321/')
    expect(payload.port).toBe(4321)
  })
})
