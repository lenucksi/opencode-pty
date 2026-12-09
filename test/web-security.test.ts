import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createRequestHandler } from '../src/daemon/requests.ts'
import { parseMessage } from '../src/daemon/protocol.ts'
import { manager } from '../src/plugin/pty/manager.ts'
import { PolicyAuthorizer } from '../src/plugin/pty/policy-authorizer.ts'
import { originsForProject } from '../src/shared/runtime.ts'
import { handleUpgrade } from '../src/web/server/handlers/upgrade.ts'
import {
  handleSetOutputFiltering,
  handleGetOutputFiltering,
} from '../src/web/server/handlers/output-filtering.ts'
import {
  bulkRemoveSessions,
  createSession,
  restoreSessions,
  sendInput,
} from '../src/web/server/handlers/sessions.ts'
import {
  allowsRemoteBind,
  assertLoopbackBind,
  guardRequest,
  isLoopbackHostname,
  requireJsonContentType,
} from '../src/web/server/request-guard.ts'
import { TicketStore } from '../src/shared/token.ts'
import { PTYServer } from '../src/web/server/server.ts'
import { setWebPolicyAuthorizer } from '../src/web/server/web-policy.ts'
import type { routes } from '../src/web/shared/routes.ts'
import type { BunRequest } from 'bun'

/**
 * The boundaries of the local web interface.
 *
 * The token is additional to provenance, so these tests pin the four things that keep a
 * browser on another site - or a hostname an attacker rebound to 127.0.0.1 - from
 * reaching the API. Reverting any one of them has to turn a case here red; a
 * guard nothing proves is a guard that quietly stops existing.
 */

const LOOPBACK = new URL('http://[::1]:4321/')

afterEach(() => {
  delete process.env.PTY_WEB_ALLOW_REMOTE
  delete process.env.PTY_RUNTIME_DIR
  setWebPolicyAuthorizer(null)
  mock.restore()
})

describe('the bind policy', () => {
  it('accepts every spelling of loopback', () => {
    for (const host of [
      'localhost',
      'LOCALHOST',
      '127.0.0.1',
      '127.42.0.9',
      '::1',
      '[::1]',
      '0:0:0:0:0:0:0:1',
    ]) {
      expect(isLoopbackHostname(host)).toBe(true)
    }
  })

  it('refuses wildcard, LAN and DNS names', () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.10', '10.1.2.3', 'example.com', '::2']) {
      expect(isLoopbackHostname(host)).toBe(false)
    }
  })

  it('names PTY_WEB_ALLOW_REMOTE when it refuses', () => {
    for (const host of ['0.0.0.0', '::', '192.168.1.10', 'example.com']) {
      expect(() => assertLoopbackBind(host, false)).toThrow(/PTY_WEB_ALLOW_REMOTE/)
    }
  })

  it('accepts a non-loopback address only with the opt-in', () => {
    expect(allowsRemoteBind({ PTY_WEB_ALLOW_REMOTE: '1' })).toBe(true)
    expect(allowsRemoteBind({ PTY_WEB_ALLOW_REMOTE: 'true' })).toBe(false)
    expect(allowsRemoteBind({})).toBe(false)
    expect(() => assertLoopbackBind('0.0.0.0', true)).not.toThrow()
  })

  it('refuses the bind before anything is published', async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), 'pty-security-origin-'))
    process.env.PTY_RUNTIME_DIR = runtimeDir
    try {
      await expect(
        PTYServer.createServer({ hostname: '0.0.0.0', directory: '/proj', port: 0 })
      ).rejects.toThrow(/PTY_WEB_ALLOW_REMOTE/)
      // No origin record: a reader must not be handed an address that was refused.
      expect(originsForProject('/proj')).toEqual([])
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true })
    }
  })

  it('logs exactly one warning when the opt-in is used', async () => {
    process.env.PTY_WEB_ALLOW_REMOTE = '1'
    const warnings: string[] = []
    const warn = spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    })

    await using server = await PTYServer.createServer({ hostname: '0.0.0.0', port: 0 })
    expect(server.server.url.port).not.toBe(0)

    const ours = warnings.filter((line) => line.includes('per-server token'))
    expect(ours).toHaveLength(1)
    expect(ours[0]).toContain('0.0.0.0')
    warn.mockRestore()
  })

  it('keeps the loopback default quiet', async () => {
    await using server = await PTYServer.createServer({ hostname: '127.0.0.1', port: 0 })
    expect(server.server.url.hostname).toBe('127.0.0.1')
  })
})

describe('the daemon web_start RPC', () => {
  function handlerWith(web: Parameters<typeof createRequestHandler>[4]) {
    return createRequestHandler({} as never, new Map(), [], undefined, web)
  }

  async function call(requestHandler: ReturnType<typeof createRequestHandler>, hostname: string) {
    const written: string[] = []
    const socket = {
      write: (payload: string) => {
        written.push(payload)
      },
    } as never
    // The dispatcher writes its answer through the queued writer; the declared
    // return type says void, the implementation returns a promise that settles
    // once the answer has been written.
    await (requestHandler(socket, {
      id: 1,
      method: 'web_start',
      params: { hostname, port: 0 },
    }) as unknown as Promise<void>)
    const body = written.map((line) => parseMessage(line)).find((message) => message !== null)
    return body as { error?: string } | null
  }

  it('refuses a non-loopback hostname even when called directly', async () => {
    const started: unknown[] = []
    const web = {
      start: async (options: unknown) => {
        started.push(options)
        return 'http://127.0.0.1:1'
      },
      status: () => null,
      publish: () => {},
      mintTicket: () => null,
      stop: () => {},
    }
    const handler = handlerWith(web)

    for (const hostname of ['0.0.0.0', '::', '192.168.1.10', 'example.com']) {
      const response = await call(handler, hostname)
      expect(response?.error).toContain('PTY_WEB_ALLOW_REMOTE')
    }
    expect(started).toEqual([])
  })

  it('starts on a loopback hostname', async () => {
    const web = {
      start: async () => 'http://127.0.0.1:2',
      status: () => null,
      publish: () => {},
      mintTicket: () => null,
      stop: () => {},
    }

    const response = await call(handlerWith(web), '127.0.0.1')

    expect(response?.error).toBeUndefined()
    expect((response as { result?: { url?: string } }).result?.url).toBe('http://127.0.0.1:2')
  })
})

describe('the request guard', () => {
  const request = (url: string, headers: Record<string, string> = {}) =>
    new Request(url, { headers })

  it('lets a header-less client through (curl, the CLI, the tests)', () => {
    expect(guardRequest(request('http://[::1]:4321/api/sessions'), LOOPBACK)).toBeNull()
  })

  it('lets a same-origin browser request through, under any loopback alias', () => {
    const cases: Array<[string, Record<string, string>]> = [
      ['http://[::1]:4321', { host: '[::1]:4321', origin: 'http://[::1]:4321' }],
      ['http://localhost:4321', { host: 'localhost:4321', origin: 'http://localhost:4321' }],
      ['http://127.0.0.1:4321', { host: '127.0.0.1:4321', origin: 'http://127.0.0.1:4321' }],
    ]
    for (const [url, headers] of cases) {
      expect(guardRequest(request(`${url}/api/sessions`, headers), LOOPBACK)).toBeNull()
    }
  })

  it('rejects a foreign Origin', () => {
    const response = guardRequest(
      request('http://[::1]:4321/api/sessions', { origin: 'http://evil.example' }),
      LOOPBACK
    )
    expect(response?.status).toBe(403)
  })

  it('rejects a present Origin that is not this page, even on the right port', () => {
    for (const origin of ['http://evil.example:4321', 'http://127.0.0.2:4321', 'null']) {
      const response = guardRequest(
        request('http://[::1]:4321/api/sessions', { host: '[::1]:4321', origin }),
        LOOPBACK
      )
      expect(response?.status).toBe(403)
    }
  })

  it('rejects cross-site and same-site fetch metadata', () => {
    for (const site of ['cross-site', 'same-site']) {
      const response = guardRequest(
        request('http://[::1]:4321/api/sessions', { 'sec-fetch-site': site }),
        LOOPBACK
      )
      expect(response?.status).toBe(403)
    }
    for (const site of ['same-origin', 'none']) {
      expect(
        guardRequest(
          request('http://[::1]:4321/api/sessions', { 'sec-fetch-site': site }),
          LOOPBACK
        )
      ).toBeNull()
    }
  })

  it('rejects a rebinding Host while bound to loopback', () => {
    for (const host of ['evil.example:4321', '192.168.1.10:4321', '[::1]:9999', '0.0.0.0:4321']) {
      const response = guardRequest(request('http://[::1]:4321/api/sessions', { host }), LOOPBACK)
      expect(response?.status).toBe(403)
    }
  })

  it('takes a guarded GET away from a rebinding Host', async () => {
    await using server = await PTYServer.createServer({ hostname: '127.0.0.1', port: 0 })
    const port = server.server.url.port

    const allowed = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      headers: { authorization: `Bearer ${server.authToken}` },
    })
    expect(allowed.status).toBe(200)

    const rebound = await fetch(`http://127.0.0.1:${port}/api/sessions`, {
      headers: { host: `evil.example:${port}`, authorization: `Bearer ${server.authToken}` },
    })
    expect(rebound.status).toBe(403)
  })

  it('refuses an evil-origin POST before the handler runs', async () => {
    await using server = await PTYServer.createServer({ hostname: '127.0.0.1', port: 0 })
    const base = `http://127.0.0.1:${server.server.url.port}`
    const spawnSpy = spyOn(manager, 'spawn')

    const response = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ command: 'echo', args: ['csrf'] }),
    })

    expect(response.status).toBe(403)
    expect(spawnSpy).not.toHaveBeenCalled()
  })

  it('still serves the HTML shell to a plain navigation', async () => {
    await using server = await PTYServer.createServer({ hostname: '127.0.0.1', port: 0 })
    const response = await fetch(`http://127.0.0.1:${server.server.url.port}/`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/html')
  })

  // The pairing document is public by design, but public is not unguarded: it is
  // reached through the same provenance check as the shell, so a foreign origin
  // cannot read it (and a page it redirects cannot be used to probe the port).
  it('serves the pairing document while keeping the provenance guard on it', async () => {
    await using server = await PTYServer.createServer({ hostname: '127.0.0.1', port: 0 })
    const base = `http://127.0.0.1:${server.server.url.port}`

    const allowed = await fetch(`${base}/pairing`)
    expect(allowed.status).toBe(200)
    expect(await allowed.json()).toMatchObject({ service: 'agentterm', pairing: 1 })

    const foreign = await fetch(`${base}/pairing`, { headers: { origin: 'http://evil.example' } })
    expect(foreign.status).toBe(403)

    const rebound = await fetch(`${base}/pairing`, {
      headers: { host: `evil.example:${server.server.url.port}` },
    })
    expect(rebound.status).toBe(403)
  })
})

describe('the WebSocket upgrade guard', () => {
  const boundUrl = new URL('http://127.0.0.1:4321/')

  it('refuses a foreign Origin before upgrading', () => {
    let upgraded = false
    const server = {
      url: boundUrl,
      upgrade: () => {
        upgraded = true
        return true
      },
    } as unknown as Bun.Server<undefined>
    const req = new Request('http://127.0.0.1:4321/ws', {
      headers: { upgrade: 'websocket', origin: 'http://evil.example' },
    })

    const response = handleUpgrade(server, req, new TicketStore()) as Response
    expect(response.status).toBe(403)
    expect(upgraded).toBe(false)
  })

  it('refuses a cross-site upgrade', () => {
    const server = { url: boundUrl, upgrade: () => true } as unknown as Bun.Server<undefined>
    const req = new Request('http://127.0.0.1:4321/ws', {
      headers: { upgrade: 'websocket', 'sec-fetch-site': 'cross-site' },
    })

    expect((handleUpgrade(server, req, new TicketStore()) as Response).status).toBe(403)
  })

  it('connects same-origin and header-less clients; a rejected one cannot spawn', async () => {
    await using server = await PTYServer.createServer({ hostname: '127.0.0.1', port: 0 })
    // A ticket is single-use, so every attempt asks for its own.
    const open = (headers?: Record<string, string>) =>
      new Promise<WebSocket>((resolve, reject) => {
        // Bun's client takes a headers option; the DOM lib type only knows the
        // protocols argument, so the options object is cast.
        const ws = new WebSocket(
          `${server.getWsUrl()}?ticket=${encodeURIComponent(server.mintTicket())}`,
          { headers } as unknown as string[]
        )
        const timer = setTimeout(() => reject(new Error('websocket did not open')), 2000)
        ws.onopen = () => {
          clearTimeout(timer)
          resolve(ws)
        }
        ws.onerror = (event) => {
          clearTimeout(timer)
          reject(event)
        }
      })

    const headerless = await open()
    headerless.close()
    const sameOrigin = await open({ origin: `http://127.0.0.1:${server.server.url.port}` })
    sameOrigin.close()

    const before = manager.list().length
    await expect(open({ origin: 'http://evil.example' })).rejects.toBeDefined()
    // No socket was upgraded, so no spawn frame can have arrived.
    expect(manager.list().length).toBe(before)
  }, 5000)
})

describe('the content type of a mutating body', () => {
  function req(headers: Record<string, string>, body = '{}') {
    return new Request('http://localhost/api/sessions', { method: 'POST', headers, body })
  }

  it('accepts application/json, with or without a charset', () => {
    expect(requireJsonContentType(req({ 'content-type': 'application/json' }))).toBeNull()
    expect(
      requireJsonContentType(req({ 'content-type': 'application/json; charset=utf-8' }))
    ).toBeNull()
  })

  it('answers 415 for text/plain, form bodies and a missing header', () => {
    const headers: Array<Record<string, string>> = [
      { 'content-type': 'text/plain' },
      { 'content-type': 'application/x-www-form-urlencoded' },
      { 'content-type': 'multipart/form-data' },
      {},
    ]
    for (const sent of headers) {
      const response = requireJsonContentType(req(sent))
      expect(response?.status).toBe(415)
    }
  })

  it('guards every body-bearing mutation, and parses JSON otherwise', async () => {
    setWebPolicyAuthorizer(new PolicyAuthorizer({ rules: [], defaultEffect: 'deny' }))

    const textPlain = { 'content-type': 'text/plain' }
    const json = { 'content-type': 'application/json' }

    const created = await createSession(req(textPlain, JSON.stringify({ command: 'echo' })))
    expect(created.status).toBe(415)

    const input = await sendInput(
      Object.assign(
        new Request('http://localhost/api/sessions/pty_1/input', {
          method: 'POST',
          headers: textPlain,
          body: JSON.stringify({ data: 'x' }),
        }),
        { params: { id: 'pty_1' } }
      ) as unknown as BunRequest<typeof routes.session.input.path>
    )
    expect(input.status).toBe(415)

    const bulk = await bulkRemoveSessions(
      Object.assign(
        new Request('http://localhost/api/sessions/bulk', {
          method: 'POST',
          headers: textPlain,
          body: JSON.stringify({ ids: ['pty_1'] }),
        }),
        { params: {} }
      ) as unknown as BunRequest<typeof routes.sessions.bulk.path>
    )
    expect(bulk.status).toBe(415)

    const restore = await restoreSessions(
      Object.assign(
        new Request('http://localhost/api/sessions/restore', {
          method: 'POST',
          headers: textPlain,
          body: JSON.stringify({ ids: ['pty_1'] }),
        }),
        { params: {} }
      ) as unknown as BunRequest<typeof routes.sessions.restore.path>
    )
    expect(restore.status).toBe(415)

    const filtering = await handleSetOutputFiltering(
      new Request('http://localhost/api/output-filtering', {
        method: 'PUT',
        headers: textPlain,
        body: JSON.stringify({ mode: 'off' }),
      })
    )
    expect(filtering.status).toBe(415)

    // The same call with JSON goes on to the normal parsing path (here: refused
    // by the deny-by-default policy, not by the content-type check).
    const asJson = await createSession(req(json, JSON.stringify({ command: 'echo' })))
    expect(asJson.status).toBe(400)
    expect(await asJson.text()).toContain('denied by the permission policy')

    expect(handleGetOutputFiltering().status).toBe(200)
  })
})
