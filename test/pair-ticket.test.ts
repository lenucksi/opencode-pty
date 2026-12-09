import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { diagnose } from '../src/admin/doctor.ts'
import { pairingTicketError, PtyClient } from '../src/client/pty-client.ts'
import { setPtyClient } from '../src/plugin/pty/manager.ts'
import { ptyLogPath } from '../src/plugin/pty/plugin-log.ts'
import { TICKET_TTL_MS, TicketStore } from '../src/shared/token.ts'
import {
  getActiveServer,
  getOrCreateServer,
  pairTicketUrl,
  stopActiveServer,
} from '../src/v2/commands.ts'
import { Plugin } from '../src/v2/index.ts'
import { setNoticeEmitter } from '../src/v2/rpc.ts'
import type { PluginContextV2 } from '../src/v2/types.ts'
import { routes } from '../src/web/shared/routes.ts'
import { exchangePairTicket, parsePairTicket, setAuthToken } from '../src/web/shared/auth-token.ts'
import { handlePairTicket } from '../src/web/server/handlers/pair.ts'
import { PTYServer } from '../src/web/server/server.ts'
import { daemonServing } from './utils.ts'

/**
 * The one-shot pairing ticket.
 *
 * A pane cannot be handed an `Authorization` header and the capability token must
 * not travel in a URL, so the surface mints a ticket, the page exchanges it once,
 * and the ticket is dead. Everything below is about that exchange: who may call
 * it, what one answer looks like, and the one place the token is allowed to be.
 */

let root: string
let project: string
const servers: PTYServer[] = []

function isolatedRuntime(): void {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'pty-pair-test-')))
  project = join(root, 'project')
  process.env.PTY_RUNTIME_DIR = join(root, 'run')
  process.env.XDG_STATE_HOME = join(root, 'state')
}

beforeEach(() => {
  isolatedRuntime()
})

afterEach(() => {
  for (const server of servers.splice(0)) server[Symbol.dispose]()
  stopActiveServer()
  setPtyClient(null)
  setNoticeEmitter(null)
  delete process.env.PTY_RUNTIME_DIR
  delete process.env.XDG_STATE_HOME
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

/** One POST to the exchange at `origin`, with the headers a case cares about. */
function postTo(
  origin: string,
  body: unknown,
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(`${origin}${routes.pair.path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function originOf(target: PTYServer): string {
  return `http://127.0.0.1:${target.server.url.port}`
}

/** The page's own exchange, against whatever URL the fetcher is pointed at. */
function exchangeAt(origin: string) {
  return (path: string, init?: RequestInit) => fetch(`${origin}${path}`, init)
}

describe('the #pair fragment', () => {
  it('is read only when it carries a ticket, and only from `pair`', () => {
    expect(parsePairTicket('#pair=pty_ticket')).toBe('pty_ticket')
    expect(parsePairTicket('#nope=1')).toBeNull()
    expect(parsePairTicket('#pair=not-a-ticket')).toBeNull()
    expect(parsePairTicket('')).toBeNull()
    // A token and a ticket are different keys: one is kept, the other is spent.
    expect(parsePairTicket('#token=pty_ticket')).toBeNull()
  })

  it('is exchanged and stripped by the page, never left in the address bar', () => {
    const source = readFileSync(
      join(import.meta.dir, '..', 'src', 'web', 'client', 'main.tsx'),
      'utf8'
    )
    expect(source).toContain('parsePairTicket')
    expect(source).toContain('exchangePairTicket')
    expect(source).toContain('history.replaceState')
    // A page never mints: only the authenticated RPC does.
    expect(source).not.toContain('mintTicket')
  })
})

describe('POST /api/pair', () => {
  it('answers the server token for a fresh ticket, and nothing else', async () => {
    const target = await server()
    const ticket = target.mintTicket()

    const response = await postTo(originOf(target), { ticket })

    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({ token: target.authToken })
    // The token is exactly what a guarded route accepts, so this is really the
    // credential and not a lookalike.
    const guarded = await fetch(`${originOf(target)}/api/sessions`, {
      headers: { authorization: `Bearer ${target.authToken}` },
    })
    expect(guarded.status).toBe(200)
  })

  it('consumes the ticket: a second exchange is refused', async () => {
    const target = await server()
    const ticket = target.mintTicket()
    expect((await postTo(originOf(target), { ticket })).status).toBe(200)
    expect((await postTo(originOf(target), { ticket })).status).toBe(401)
  })

  it('answers one uniform 401 for wrong, reused and malformed tickets', async () => {
    const target = await server()
    const spent = target.mintTicket()
    expect((await postTo(originOf(target), { ticket: spent })).status).toBe(200)

    const answers: string[] = []
    for (const body of [
      { ticket: 'pty_not-a-real-ticket' },
      { ticket: spent },
      { ticket: 42 },
      {},
      'not json at all',
    ]) {
      const response = await postTo(originOf(target), body)
      expect(response.status).toBe(401)
      answers.push(await response.text())
    }
    // One answer, byte for byte: nothing says which check failed - not the body,
    // not a header.
    expect(new Set(answers).size).toBe(1)
  })

  it('refuses an expired ticket', async () => {
    let now = 1_000
    const tickets = new TicketStore(() => now)
    const ticket = tickets.mint(100)
    now += 101

    const response = await handlePairTicket(
      new Request(`http://127.0.0.1:1${routes.pair.path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket }),
      }),
      tickets,
      'pty_server_token'
    )
    expect(response.status).toBe(401)
    expect(await response.json()).toEqual({ error: 'that pairing ticket is not valid' })
    expect(TICKET_TTL_MS).toBe(30_000)
  })

  it('requires application/json, so a cross-site form body never reaches the store', async () => {
    const target = await server()
    const ticket = target.mintTicket()

    // A form can post this without a preflight; the body is already the JSON the
    // store would accept, so only the content-type check stands in the way.
    const refused = await postTo(originOf(target), { ticket }, { 'content-type': 'text/plain' })
    expect(refused.status).toBe(415)

    // Nothing was spent: the same ticket still works over the proper content type.
    expect((await postTo(originOf(target), { ticket })).status).toBe(200)
  })

  it('is behind the provenance guard, and POST only', async () => {
    const target = await server()
    const ticket = target.mintTicket()
    const origin = originOf(target)

    expect((await postTo(origin, { ticket }, { origin: 'http://evil.example' })).status).toBe(403)
    expect(
      (await postTo(origin, { ticket }, { host: `evil.example:${target.server.url.port}` })).status
    ).toBe(403)
    expect((await postTo(origin, { ticket }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)

    // GET is not an exchange: nothing named this route, so it gets the app's
    // universal answer for an unmatched path - the shell - and no token.
    const get = await fetch(`${origin}${routes.pair.path}`, { redirect: 'manual' })
    expect(get.status).toBe(302)
    expect(await get.text()).toBe('')
  })
})

/** The handlers the plugin registered, captured the way the host receives them. */
async function registeredHandlers(
  notices: unknown[]
): Promise<Record<string, (input?: unknown, context?: unknown) => Promise<unknown>>> {
  // The daemon owns the web server: a real one stands behind the client double, so the
  // ticket links and the exchange below are the daemon's answer, not a local shortcut.
  setPtyClient(daemonServing(await server()))
  const handlers: Record<string, (input?: unknown, context?: unknown) => Promise<unknown>> = {}
  const ctx: PluginContextV2 = {
    options: { hostname: '127.0.0.1' },
    location: { directory: project },
    rpc: {
      register: async (
        _definition: unknown,
        registered: Record<string, (input?: unknown, context?: unknown) => Promise<unknown>>
      ) => {
        Object.assign(handlers, registered)
        return {
          events: {
            emit: async (_name: string, data: unknown) => {
              notices.push(data)
            },
          },
        }
      },
    } as unknown as PluginContextV2['rpc'],
  }
  await Plugin.setup(ctx)
  return handlers
}

describe('the webPairTicket RPC', () => {
  it('answers a ticket URL, starts the server, and keeps the token out of everything', async () => {
    const notices: unknown[] = []
    const consoles: string[] = []
    const spies = (['log', 'warn', 'error', 'info'] as const).map((level) =>
      spyOn(console, level).mockImplementation((...args: unknown[]) => {
        consoles.push(args.map(String).join(' '))
      })
    )

    try {
      const handlers = await registeredHandlers(notices)
      const answer = (await handlers.webPairTicket?.({}, {})) as { url: string }

      const active = getActiveServer()
      if (active === null) throw new Error('expected a running web server')

      // The answer is a ticket link: no token, no 'token' key, and the ticket is
      // the only credential in the fragment.
      expect(answer.url.startsWith(`${active.origin}/#pair=`)).toBe(true)
      expect(answer.url).not.toContain('token')
      const ticket = parsePairTicket(new URL(answer.url).hash)
      if (ticket === null) throw new Error('the answer carried no ticket')

      // Exchange it the way the page does, against the real server.
      const token = await exchangePairTicket(ticket, exchangeAt(active.origin))
      if (token === null) throw new Error('the ticket did not exchange')
      setAuthToken(token)

      // Single use: the same ticket a second time answers nothing.
      expect(await exchangePairTicket(ticket, exchangeAt(active.origin))).toBeNull()

      const count = (text: string): number => text.split(token).length - 1

      // Leak guard, counted rather than compared: the token appears nowhere the
      // process or a page could read it back.
      const serverInfo = await fetch(`${active.origin}/api/server`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(serverInfo.status).toBe(200)
      expect(count(await serverInfo.text())).toBe(0)

      expect(count(await (await fetch(`${active.origin}/health`)).text())).toBe(0)
      expect(count(await (await fetch(`${active.origin}/pairing`)).text())).toBe(0)
      expect(count(JSON.stringify(await diagnose(project, join(root, 'missing.sock'))))).toBe(0)
      expect(count(consoles.join('\n'))).toBe(0)

      const logFile = ptyLogPath(process.env)
      expect(count(existsSync(logFile) ? readFileSync(logFile, 'utf8') : '')).toBe(0)
      expect(count(JSON.stringify(notices))).toBe(0)
      expect(count(answer.url)).toBe(0)

      // The control: the one exchange that is supposed to hand the token over
      // does contain it, so the zeros above are not a broken comparison.
      const fresh = await active.mintTicket()
      if (fresh === null) throw new Error('expected a ticket from the running server')
      const success = await postTo(active.origin, { ticket: fresh })
      expect(success.status).toBe(200)
      expect(count(await success.text())).toBe(1)
    } finally {
      for (const spy of spies) spy.mockRestore()
    }
  })
})

/** A client whose daemon is a build from before `web_ticket` existed. */
class PredatingDaemonClient extends PtyClient {
  protected override async request<T>(): Promise<T> {
    throw new Error('unknown method: web_ticket')
  }
}

describe('a daemon that predates web_ticket', () => {
  it('is an actionable failure, not a silent null', async () => {
    const client = new PredatingDaemonClient({
      socketPath: join(root, 'old.sock'),
      stateDir: join(root, 'old-state'),
    })

    // The exact answer an old daemon gives, surfaced as what to do about it.
    await expect(client.webTicket()).rejects.toThrow(/"agentterm-admin daemon restart"/)
  })

  it('passes every other failure through unchanged', () => {
    const timeout = new Error('timeout: web_ticket')
    expect(pairingTicketError(timeout)).toBe(timeout)
    expect(pairingTicketError('not an error').message).toBe('not an error')
  })
})

/** A daemon whose web server is rolled: the first ask finds no store at all. */
class RolledDaemonClient extends PtyClient {
  readonly origin = 'http://127.0.0.1:4711'
  starts = 0
  ticketCalls = 0
  /** `'never'` keeps answering null, so the failure after a restart is visible too. */
  constructor(private readonly ticketAfter: number | 'never') {
    super({ socketPath: join(root, 'rolled.sock'), stateDir: join(root, 'rolled-state') })
  }
  protected override async request<T>(): Promise<T> {
    throw new Error('unused: every daemon call is answered below')
  }
  override async webStart(): Promise<string> {
    this.starts += 1
    return this.origin
  }
  override async webTicket(): Promise<string | null> {
    this.ticketCalls += 1
    return this.ticketAfter !== 'never' && this.ticketCalls > this.ticketAfter ? 'pty_ticket' : null
  }
}

describe('the link against a daemon-owned web server', () => {
  it('starts a server that is not serving yet, then mints from it', async () => {
    // An earlier call made the wrapper; the daemon was then rolled, so the store is
    // gone. The link has to start one and ask again, not give up.
    const manager = new RolledDaemonClient(1)
    await getOrCreateServer({}, manager)

    const url = await pairTicketUrl({}, manager)

    expect(url).toBe(`${manager.origin}/#pair=pty_ticket`)
    expect(manager.starts).toBe(2)
  })

  it('throws when even a fresh start mints nothing', async () => {
    const manager = new RolledDaemonClient('never')
    await getOrCreateServer({}, manager)

    await expect(pairTicketUrl({}, manager)).rejects.toThrow(/no pairing ticket/)
  })
})
