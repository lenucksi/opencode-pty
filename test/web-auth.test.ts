import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { diagnose, inspectOrigins } from '../src/admin/doctor.ts'
import {
  authHeadersFor,
  pairingUrlFor,
  readOrigins,
  runtimeDir,
  tokenForOrigin,
  writeOrigin,
} from '../src/shared/runtime.ts'
import {
  bearerToken,
  hashToken,
  mintToken,
  TICKET_TTL_MS,
  TicketStore,
  TOKEN_PREFIX,
  tokenMatches,
} from '../src/shared/token.ts'
import { listSessions } from '../src/tui/server.ts'
import {
  getAuthToken,
  parsePairingToken,
  setAuthToken,
  storedToken,
} from '../src/web/shared/auth-token.ts'
import { routes } from '../src/web/shared/routes.ts'
import { PTYServer } from '../src/web/server/server.ts'
import { handleUpgrade } from '../src/web/server/handlers/upgrade.ts'

/**
 * The capability token, end to end.
 *
 * The token protects the web API from other local users, other hosts and
 * foreign web origins. It does NOT protect it from a same-UID process (which can
 * read the 0600 origin record) or root, and no case here claims otherwise.
 */

let root: string
let project: string
const servers: PTYServer[] = []

function runtime(): void {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pty-auth-test-')))
  project = join(root, 'project')
  process.env.PTY_RUNTIME_DIR = join(root, 'run')
}

beforeEach(() => {
  runtime()
})

afterEach(() => {
  for (const server of servers.splice(0)) server[Symbol.dispose]()
  delete process.env.PTY_RUNTIME_DIR
  setAuthToken(null)
  rmSync(root, { recursive: true, force: true })
})

async function server(): Promise<PTYServer> {
  const created = await PTYServer.createServer({
    hostname: '127.0.0.1',
    port: 0,
    directory: project,
  })
  servers.push(created)
  return created
}

async function fetchWith(token: string | null, path: string, init: RequestInit = {}) {
  const target = await server()
  return fetch(`http://127.0.0.1:${target.server.url.port}${path}`, {
    ...init,
    headers: {
      ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      ...(init.headers as Record<string, string> | undefined),
    },
  })
}

/** Every route in the tree, so a new one cannot quietly skip the guard. */
function routeList(
  node: unknown,
  out: Array<{ path: string; methods: readonly string[] }> = []
): Array<{ path: string; methods: readonly string[] }> {
  if (node === null || typeof node !== 'object') return out
  const candidate = node as { path?: unknown; methods?: unknown; [key: string]: unknown }
  if (typeof candidate.path === 'string' && Array.isArray(candidate.methods)) {
    out.push({ path: candidate.path, methods: candidate.methods as string[] })
  }
  for (const value of Object.values(candidate)) {
    if (typeof value === 'object' && value !== null) routeList(value, out)
  }
  return out
}

describe('the token itself', () => {
  test('is 32 random bytes, base64url, with a pty_ prefix', () => {
    const token = mintToken()
    expect(token.startsWith(TOKEN_PREFIX)).toBe(true)
    const bytes = Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url')
    expect(bytes).toHaveLength(32)
    expect(mintToken()).not.toBe(token)
  })

  test('is compared by digest, so a different-length candidate cannot throw or match', () => {
    const expected = hashToken(mintToken())
    expect(tokenMatches('pty_short', expected)).toBe(false)
    expect(tokenMatches(null, expected)).toBe(false)
    expect(tokenMatches('', expected)).toBe(false)
    // A same-length wrong token is the interesting one: the digests are equal in
    // size, which is why timingSafeEqual can be used at all.
    const wrong = mintToken()
    expect(hashToken(wrong)).toHaveLength(expected.length)
    expect(tokenMatches(wrong, expected)).toBe(false)
  })

  test('reads only a Bearer header, and rejects an empty one', () => {
    expect(bearerToken('Bearer pty_abc')).toBe('pty_abc')
    expect(bearerToken('bearer pty_abc')).toBe('pty_abc')
    expect(bearerToken('Basic pty_abc')).toBeNull()
    expect(bearerToken('Bearer ')).toBeNull()
    expect(bearerToken(null)).toBeNull()
  })
})

describe('the 401 matrix', () => {
  test('every route except /health refuses a request with no token', async () => {
    const target = await server()
    const port = target.server.url.port
    const enumerated = routeList(routes)
    expect(enumerated.length).toBeGreaterThan(10)

    for (const route of enumerated) {
      // The two public reads: liveness and the pairing document, both answered
      // before a caller has a token. Everything else is behind the capability.
      // `POST /api/pair` is public too, and answers its own uniform 401 for a
      // request without a ticket - its matrix is in `test/pair-ticket.test.ts`.
      if (
        route.path === routes.health.path ||
        route.path === routes.pairing.path ||
        route.path === routes.pair.path
      ) {
        continue
      }
      for (const method of route.methods) {
        const path = route.path.replace(':id', 'pty_missing')
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { 'content-type': 'application/json' },
        })
        expect({ path, method, status: response.status }).toEqual({
          path,
          method,
          status: 401,
        })
        expect(response.headers.get('www-authenticate')).toContain('Bearer')
        const body = await response.text()
        expect(body).not.toContain('sessions')
      }
    }
  })

  test('an empty or wrong token is 401 and leaks no data', async () => {
    for (const token of ['', 'pty_wrong', 'not-a-token']) {
      const response = await fetchWith(token, '/api/sessions')
      expect(response.status).toBe(401)
      expect(response.headers.get('www-authenticate')).toContain('Bearer')
      expect(await response.json()).not.toHaveProperty('sessions')
    }
  })

  test('the real token is accepted', async () => {
    const target = await server()
    const response = await fetch(`http://127.0.0.1:${target.server.url.port}/api/sessions`, {
      headers: { authorization: `Bearer ${target.authToken}` },
    })
    expect(response.status).toBe(200)
    expect(Array.isArray(await response.json())).toBe(true)
  })
})

describe('the minimal health shape', () => {
  test('is liveness only, and does not name the process', async () => {
    const target = await server()
    const response = await fetch(`http://127.0.0.1:${target.server.url.port}/health`)
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toEqual({
      status: 'healthy',
      service: 'agentterm',
      timestamp: expect.any(String),
    })
    for (const detail of ['pid', 'uptime', 'sessions', 'websocket', 'memory']) {
      expect(body).not.toHaveProperty(detail)
    }
  })

  test('the identity it no longer publishes is on the authenticated server route', async () => {
    const target = await server()
    const response = await fetch(`http://127.0.0.1:${target.server.url.port}/api/server`, {
      headers: { authorization: `Bearer ${target.authToken}` },
    })
    expect(response.status).toBe(200)
    const text = await response.text()
    expect(text).not.toContain(target.authToken)
    const body = JSON.parse(text) as Record<string, unknown>
    expect(body.pid).toBe(process.pid)
    expect(typeof body.uptime).toBe('number')
    expect(body.websocket).toEqual({ connections: expect.any(Number) })
  })
})

describe('the pairing document', () => {
  test('is public, and carries the marker, the document version and the build, nothing else', async () => {
    const target = await server()
    const response = await fetch(`http://127.0.0.1:${target.server.url.port}/pairing`)
    expect(response.status).toBe(200)

    const text = await response.text()
    const body = JSON.parse(text) as Record<string, unknown>
    // Exactly three top-level keys: the shape is the contract the page probes.
    expect(Object.keys(body).sort()).toEqual(['build', 'pairing', 'service'])
    expect(body.service).toBe('agentterm')
    expect(body.pairing).toBe(1)
    expect(Object.keys(body.build as Record<string, unknown>).sort()).toEqual([
      'commit',
      'dirty',
      'version',
    ])

    // The reduction is deliberate (see src/shared/pairing.ts): the route is
    // unauthenticated, so nothing that identifies the instance may travel.
    for (const detail of ['pid', 'uptime', 'generation', 'sessions', 'token', 'websocket']) {
      expect(body).not.toHaveProperty(detail)
      expect(text).not.toContain(`"${detail}"`)
    }
    expect(text).not.toContain(target.authToken)
  })
})

describe('the origin record', () => {
  test('publishes the token with mode 0600 and the pairing URL carries it in the fragment', async () => {
    const target = await server()
    const files = readdirSync(runtimeDir()).filter((name) => name.endsWith('.json'))
    expect(files).toHaveLength(1)
    const file = join(runtimeDir(), files[0] as string)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const record = JSON.parse(readFileSync(file, 'utf8')) as { token?: string }
    expect(record.token).toBe(target.authToken)
    expect(target.pairingUrl).toBe(`${target.origin}/#token=${target.authToken}`)
    expect(pairingUrlFor(target.origin)).toBe(target.pairingUrl)
    expect(tokenForOrigin(target.origin)).toBe(target.authToken)
    expect(authHeadersFor(target.origin)).toEqual({
      authorization: `Bearer ${target.authToken}`,
    })
  })

  test('an old tokenless record stays readable and implies no header', () => {
    writeOrigin({ directory: project, hostname: '127.0.0.1', port: 4321 })
    const record = readOrigins()[0]
    expect(record?.token).toBeUndefined()
    expect(tokenForOrigin('http://127.0.0.1:4321')).toBeUndefined()
    expect(pairingUrlFor('http://127.0.0.1:4321')).toBeNull()
  })

  test('doctor reports the record with the token redacted', async () => {
    const target = await server()
    const report = await diagnose(project, join(root, 'missing.sock'))
    const json = JSON.stringify(report)
    expect(json).not.toContain(target.authToken)
    const own = report.origins.find((origin) => origin.project === project)
    expect(own).toBeDefined()
    expect(own?.record.token).toBeUndefined()
    expect(own?.live).toBe(true)
  })
})

describe('the pairing fragment', () => {
  test('is read only when it carries a pty_ token, and is kept in memory only', () => {
    const token = mintToken()
    expect(parsePairingToken(`#token=${token}`)).toBe(token)
    expect(parsePairingToken('#nope=1')).toBeNull()
    expect(parsePairingToken('#token=not-a-token')).toBeNull()

    setAuthToken(token)
    expect(getAuthToken()).toBe(token)
    setAuthToken('')
    expect(getAuthToken()).toBeNull()
  })

  test('the token comparison hashes first and uses timingSafeEqual', () => {
    const source = readFileSync(join(import.meta.dir, '..', 'src', 'shared', 'token.ts'), 'utf8')
    expect(source).toContain('timingSafeEqual')
    expect(source).toContain("createHash('sha256')")
  })

  test('the page strips the fragment instead of leaving the token in the address bar', () => {
    const source = readFileSync(
      join(import.meta.dir, '..', 'src', 'web', 'client', 'main.tsx'),
      'utf8'
    )
    expect(source).toContain('parsePairingToken')
    expect(source).toContain('history.replaceState')
  })

  test('survives a reload in this tab only, never beyond it', () => {
    const token = mintToken()
    const store = new Map<string, string>()
    const fakeStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    }
    const scope = globalThis as { sessionStorage?: Storage }
    const previous = scope.sessionStorage
    scope.sessionStorage = fakeStorage as Storage

    try {
      setAuthToken(token)
      expect(storedToken()).toBe(token)
      // Clearing the token clears the copy a reload would pick up again.
      setAuthToken(null)
      expect(storedToken()).toBeNull()
    } finally {
      scope.sessionStorage = previous
      setAuthToken(null)
    }

    // The long-lived storages stay out: this one is tab-scoped by construction.
    const source = readFileSync(
      join(import.meta.dir, '..', 'src', 'web', 'shared', 'auth-token.ts'),
      'utf8'
    )
    for (const api of ['localStorage.', 'indexedDB.', 'document.cookie']) {
      expect(source).not.toContain(api)
    }
  })
})

describe('WebSocket tickets', () => {
  test('are single-use and expire', () => {
    let now = 1_000
    const tickets = new TicketStore(() => now)
    const ticket = tickets.mint(100)
    expect(tickets.consume(ticket)).toBe(true)
    expect(tickets.consume(ticket)).toBe(false)

    const expiring = tickets.mint(100)
    now += 101
    expect(tickets.consume(expiring)).toBe(false)
    expect(TICKET_TTL_MS).toBe(30_000)
  })

  test('the upgrade refuses a missing ticket and accepts a fresh one once', () => {
    const tickets = new TicketStore()
    const target = { url: new URL('http://localhost:4321/'), upgrade: () => true }
    expect(
      (handleUpgrade(target as never, new Request('http://localhost:4321/ws'), tickets) as Response)
        .status
    ).toBe(401)
    expect(
      handleUpgrade(
        target as never,
        new Request('http://localhost:4321/ws?ticket=unknown'),
        tickets
      )
    ).toBeInstanceOf(Response)
    const ticket = tickets.mint()
    const request = new Request(`http://localhost:4321/ws?ticket=${ticket}`, {
      headers: { upgrade: 'websocket' },
    })
    expect(handleUpgrade(target as never, request, tickets)).toBeUndefined()
    expect((handleUpgrade(target as never, request, tickets) as Response).status).toBe(401)
  })

  test('the ticket endpoint is authenticated and returns a single-use ticket', async () => {
    const target = await server()
    const base = `http://127.0.0.1:${target.server.url.port}`
    expect((await fetch(`${base}/api/ws-ticket`, { method: 'POST' })).status).toBe(401)
    const response = await fetch(`${base}/api/ws-ticket`, {
      method: 'POST',
      headers: { authorization: `Bearer ${target.authToken}` },
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { ticket: string; expiresInMs: number }
    expect(body.ticket.startsWith(TOKEN_PREFIX)).toBe(true)
    expect(body.expiresInMs).toBe(TICKET_TTL_MS)
  })
})

describe('the TUI and admin surfaces', () => {
  test('the TUI sends the token it read from the record', async () => {
    const target = await server()
    await expect(listSessions(target.origin)).resolves.toEqual([])

    // Remove the token: the same call now proves it was being sent.
    const file = join(
      runtimeDir(),
      readdirSync(runtimeDir()).find((n) => n.endsWith('.json')) as string
    )
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    delete record.token
    writeFileSync(file, JSON.stringify(record))
    await expect(listSessions(target.origin)).rejects.toThrow('401')
  })

  test('doctor authenticates to the server route from the record', async () => {
    const target = await server()
    const origins = await inspectOrigins(project)
    const own = origins.find((origin) => origin.project === project)
    expect(own?.health?.pid).toBe(process.pid)
    expect(own?.record.token).toBeUndefined()
    expect(target.authToken.length).toBeGreaterThan(TOKEN_PREFIX.length)
  })
})
