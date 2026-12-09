import type { BunRequest, Server } from 'bun'
import { isPtyHealth } from '../../shared/health.ts'
import type { Notice } from '../../shared/notice.ts'
import { removeOrigin, writeOrigin } from '../../shared/runtime.ts'
import {
  bearerToken,
  hashToken,
  mintToken,
  TICKET_TTL_MS,
  TicketStore,
  tokenMatches,
} from '../../shared/token.ts'
import { routes } from '../shared/routes.ts'
import { CallbackManager } from './callback-manager.ts'
import { handleHealth } from './handlers/health.ts'
import { handlePairTicket } from './handlers/pair.ts'
import { handlePairing } from './handlers/pairing.ts'
import { getPtyManager } from '../../plugin/pty/manager.ts'
import { getParentSessions } from './handlers/parent-sessions.ts'
import { handleServerInfo } from './handlers/server-info.ts'
import { getSessionScreen } from './handlers/session-screen.ts'
import {
  bulkRemoveSessions,
  cleanupSession,
  clearSessions,
  createSession,
  getPlainBuffer,
  getRawBuffer,
  getSession,
  getSessionLog,
  getSessions,
  killSession,
  restoreSessions,
  sendInput,
} from './handlers/sessions.ts'
import { buildStaticRoutes, serveIndexHtml, serveStaticFallback } from './handlers/static.ts'
import { handleUpgrade } from './handlers/upgrade.ts'

/** The pub/sub topic every connected page subscribes to, for the plugin's notices. */
const NOTICE_TOPIC = 'notices'
import { restartDaemonRoute } from './handlers/daemon.ts'
import { handleUsageDocs } from './handlers/usage-docs.ts'
import { handleLicenses } from './handlers/licenses.ts'
import { ErrorResponse, JsonResponse } from './handlers/responses.ts'
import { handleGetOutputFiltering, handleSetOutputFiltering } from './handlers/output-filtering.ts'
import { handleWebSocketMessage } from './handlers/websocket.ts'
import type { WSMessageServerNotice } from '../shared/types.ts'
import {
  allowsRemoteBind,
  assertLoopbackBind,
  guardRequest,
  isLoopbackHostname,
} from './request-guard.ts'

export interface ServerOptions {
  port?: number
  hostname?: string
  /** The project this server belongs to, published so a TUI can find it. */
  directory?: string
  worktree?: string
  /** The daemon generation this server's manager belongs to. */
  generation?: string
}

/**
 * The 401 every guarded route answers without a usable token.
 *
 * No data, a `WWW-Authenticate` challenge, and the same answer for missing,
 * empty and wrong: telling them apart helps nobody but a guesser.
 */
function unauthorized(): Response {
  return new ErrorResponse('a bearer token is required', 401, {
    'WWW-Authenticate': 'Bearer realm="agentterm"',
  })
}

/**
 * Every HTTP route goes through two gates before its handler runs.
 *
 * The provenance guard comes first: `server.url` is the address this request
 * actually reached, so a Host header naming anything else is refused while the
 * bind is loopback (see `request-guard.ts`). Then the capability token: the
 * web API is full control of this user's PTYs, and another local user or a
 * foreign page must not have it. The WebSocket route is guarded inside
 * `handleUpgrade`, because its handler must answer the upgrade itself.
 */
function guarded<P extends string>(
  handler: (request: BunRequest<P>) => Response | Promise<Response>,
  tokenHash: Buffer
): (request: BunRequest<P>, server: Server<undefined>) => Response | Promise<Response> {
  return (request, server) => {
    const denied = guardRequest(request, server.url)
    if (denied !== null) return denied
    if (!tokenMatches(bearerToken(request.headers.get('authorization')), tokenHash)) {
      return unauthorized()
    }
    return handler(request)
  }
}

/**
 * The shell and its assets are public on purpose: a browser navigation cannot
 * carry an `Authorization` header, so the page must load before it can read the
 * pairing token from its fragment and use it for the API. They still get the
 * provenance guard - static files are not an API.
 */
function publicGuarded<P extends string>(
  handler: (request: BunRequest<P>) => Response | Promise<Response>
): (request: BunRequest<P>, server: Server<undefined>) => Response | Promise<Response> {
  return (request, server) => guardRequest(request, server.url) ?? handler(request)
}

export const MAX_PORT_FALLBACK_ATTEMPTS = 10

/**
 * Resolve the requested web-server port.
 *
 * `undefined` or `0` mean "OS-assigned ephemeral port" and never conflict;
 * any other value (or `PTY_WEB_PORT` env var) is treated as an explicit port.
 */
export function resolveWebPort(options?: ServerOptions): number {
  const explicit =
    options?.port ?? (process.env.PTY_WEB_PORT ? parseInt(process.env.PTY_WEB_PORT, 10) : 0)
  if (explicit === undefined || explicit === 0 || Number.isNaN(explicit)) {
    return 0
  }
  return explicit
}

/**
 * Candidate ports to try for an explicit request: the requested port, the
 * next `MAX_PORT_FALLBACK_ATTEMPTS` ports, and finally `0` (OS-assigned) as
 * a last resort. Port `0` resolves to just `[0]`.
 */
export function portCandidates(port: number): number[] {
  if (port === 0) {
    return [0]
  }
  const candidates = [port]
  for (let i = 1; i <= MAX_PORT_FALLBACK_ATTEMPTS && port + i <= 65535; i++) {
    candidates.push(port + i)
  }
  candidates.push(0)
  return candidates
}

/**
 * Robust EADDRINUSE detection for Bun.serve bind failures.
 * Bun throws an `Error` with an own `code: 'EADDRINUSE'` property and a
 * message like "Failed to start server. Is port 42789 in use?"; fall back to
 * the message for environments that shape the error differently.
 */
export function isEaddrinuse(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  const code = (error as NodeJS.ErrnoException).code
  return (
    code === 'EADDRINUSE' ||
    /EADDRINUSE|address already in use|port \d+ in use/i.test(error.message)
  )
}

/**
 * Diagnostic probe, run before binding an explicit port: if an opencode-pty
 * server already listens there (identified by the /health response shape),
 * log it — the bind loop below will bind the next free port.
 *
 * Purely informational, so it must stay robust (never throw) and the bind
 * loop remains the authority (TOCTOU-safe). The foreign server is deliberately
 * NOT reused: the PTY manager is in-process per plugin instance, so adopting
 * a foreign server would show a foreign session list.
 */
async function probeExistingServer(port: number, ownGeneration: string | undefined): Promise<void> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${routes.health.path}`, {
      signal: AbortSignal.timeout(500),
    })
    if (!response.ok) {
      return
    }
    const body = (await response.json()) as unknown
    if (isPtyHealth(body)) {
      // The minimal health shape carries no generation, but an older server's
      // richer one still does; when it is there, name it. When it is not, the
      // warning says only what it can prove rather than guessing.
      const legacy = body as { generation?: unknown }
      const generation = typeof legacy.generation === 'string' ? legacy.generation : undefined
      const same = ownGeneration !== undefined && generation === ownGeneration
      const detail = generation === undefined ? '' : ` (generation ${generation})`
      console.warn(
        same
          ? `[opencode-pty] a stale server from this daemon generation${detail} still holds port ${port}; binding the next free port. Run 'agentterm-admin doctor' for the full picture.`
          : `[opencode-pty] another instance${detail} already runs on port ${port}; binding the next free port (a foreign server is never reused).`
      )
    }
  } catch {
    // Refused connection / timeout / non-JSON body are the expected cases for
    // a free or non-opencode-pty port; keep the probe silent.
  }
}

export class PTYServer implements Disposable {
  public readonly server: Server<undefined>
  private readonly staticRoutes: Record<string, Response>
  private readonly stack = new DisposableStack()
  private readonly options?: ServerOptions
  /** The published origin record, removed when the server is disposed. */
  private readonly originFile: string | null
  /**
   * The capability token for this instance. It is published only in the 0600
   * origin record and handed to a browser through the pairing fragment.
   */
  private readonly token = mintToken()
  private readonly tokenHash = hashToken(this.token)
  private readonly tickets = new TicketStore()

  private constructor(staticRoutes: Record<string, Response>, options?: ServerOptions) {
    this.staticRoutes = staticRoutes
    this.options = options
    this.server = this.startWebServer()
    this.stack.use(this.server)
    this.stack.use(new CallbackManager(this.server))

    // The bound address, not the requested one: an explicit port that was taken
    // falls back to another, and a wildcard bind or a normalised hostname would
    // be recorded as something nobody can connect to. Bun types both as optional,
    // so they are narrowed rather than asserted - a missing one just means nothing
    // is published, which is the same as not having a project to publish for.
    const { hostname, port } = this.server
    this.originFile =
      typeof hostname === 'string' && typeof port === 'number'
        ? writeOrigin({
            directory: options?.directory,
            worktree: options?.worktree,
            hostname,
            port,
            generation: options?.generation,
            token: this.token,
          })
        : null
    this.stack.use({ [Symbol.dispose]: () => removeOrigin(this.originFile) })
  }

  [Symbol.dispose]() {
    this.stack.dispose()
  }

  public static async createServer(options?: ServerOptions): Promise<PTYServer> {
    const staticRoutes = await buildStaticRoutes()
    let generation = options?.generation
    if (generation === undefined) {
      try {
        generation = (await getPtyManager().describeServer()).generation
      } catch {
        // A server can be created before the daemon is up; no generation to publish.
      }
    }

    // Diagnostic only: probe for an existing opencode-pty server on an
    // explicit configured port before binding (see probeExistingServer).
    const port = resolveWebPort(options)
    if (port !== 0) {
      await probeExistingServer(port, generation)
    }

    return new PTYServer(staticRoutes, { ...options, generation })
  }

  private startWebServer(): Server<undefined> {
    const port = resolveWebPort(this.options)
    const hostname = this.options?.hostname ?? process.env.PTY_WEB_HOSTNAME ?? '::1'

    // Refuse before anything binds: a rejected hostname must not leave a
    // half-started server or an origin record behind. One warning, not one per
    // port attempt, and it names what the operator has just given up.
    assertLoopbackBind(hostname)
    if (!isLoopbackHostname(hostname) && allowsRemoteBind()) {
      console.warn(
        `[opencode-pty] the web interface is bound to ${hostname}, which is not a loopback address. Its only authentication is the per-server token in the 0600 origin record, so anyone who can read that file or the pairing URL can read every session and start commands on this machine. Keep it on a trusted network and behind a firewall.`
      )
    }

    // No explicit port: OS-assigned ephemeral port, can never conflict.
    if (port === 0) {
      return this.bindServer(port, hostname)
    }

    let lastError: unknown
    for (const candidate of portCandidates(port)) {
      try {
        const server = this.bindServer(candidate, hostname)
        if (candidate !== port) {
          console.warn(
            `[opencode-pty] configured port ${port} is in use; bound to port ${server.url.port} instead.`
          )
        }
        return server
      } catch (error) {
        lastError = error
        if (!isEaddrinuse(error)) {
          throw error
        }
        console.warn(`[opencode-pty] port ${candidate} is in use; trying the next port...`)
      }
    }
    // Unreachable: portCandidates always ends with 0, which cannot conflict.
    throw lastError
  }

  private bindServer(port: number, hostname: string): Server<undefined> {
    return Bun.serve({
      port,
      hostname,

      routes: {
        ...this.staticRoutes,
        // The HTML shell is served from disk per request (revalidating cache), and
        // an asset a later build added falls through to `serveStaticFallback`, so a
        // new build is picked up on reload instead of the next restart - shell and
        // assets alike.
        '/': publicGuarded(() => serveIndexHtml()),
        '/index.html': publicGuarded(() => serveIndexHtml()),
        [routes.websocket.path]: (req: Request) => handleUpgrade(this.server, req, this.tickets),
        [routes.health.path]: () => handleHealth(),
        // Public for the same reason as `/health`, and still behind the provenance
        // guard: the answer is small, but it is not for a foreign origin.
        [routes.pairing.path]: publicGuarded(() => handlePairing()),
        // Also public - the tab that calls it has no token yet - and also behind the
        // provenance guard. The ticket in the body is the credential; the token is
        // the answer and never appears in a URL.
        [routes.pair.path]: {
          POST: publicGuarded((request: Request) =>
            handlePairTicket(request, this.tickets, this.token)
          ),
        },
        [routes.wsTicket.path]: {
          POST: guarded(
            () => new JsonResponse({ ticket: this.mintTicket(), expiresInMs: TICKET_TTL_MS }),
            this.tokenHash
          ),
        },
        [routes.server.path]: guarded(() => handleServerInfo(this.server), this.tokenHash),
        [routes.docs.path]: {
          GET: guarded(() => handleUsageDocs(), this.tokenHash),
        },
        [routes.licenses.path]: {
          GET: guarded(() => handleLicenses(), this.tokenHash),
        },
        [routes.outputFiltering.path]: {
          GET: guarded(() => handleGetOutputFiltering(), this.tokenHash),
          PUT: guarded((request: Request) => handleSetOutputFiltering(request), this.tokenHash),
        },
        [routes.daemon.path]: {
          POST: guarded((request: Request) => restartDaemonRoute(request), this.tokenHash),
        },
        [routes.parentSessions.path]: {
          GET: guarded(getParentSessions, this.tokenHash),
        },
        [routes.sessions.path]: {
          GET: guarded(getSessions, this.tokenHash),
          POST: guarded(createSession, this.tokenHash),
          DELETE: guarded(clearSessions, this.tokenHash),
        },
        [routes.sessions.bulk.path]: {
          POST: guarded(bulkRemoveSessions, this.tokenHash),
        },
        [routes.sessions.restore.path]: {
          POST: guarded(restoreSessions, this.tokenHash),
        },
        [routes.session.path]: {
          GET: guarded(getSession, this.tokenHash),
          DELETE: guarded(killSession, this.tokenHash),
        },
        [routes.session.cleanup.path]: {
          DELETE: guarded(cleanupSession, this.tokenHash),
        },
        [routes.session.input.path]: {
          POST: guarded(sendInput, this.tokenHash),
        },
        [routes.session.log.path]: {
          GET: guarded(getSessionLog, this.tokenHash),
        },
        [routes.session.buffer.raw.path]: {
          GET: guarded(getRawBuffer, this.tokenHash),
        },
        [routes.session.buffer.plain.path]: {
          GET: guarded(getPlainBuffer, this.tokenHash),
        },
        [routes.session.screen.path]: {
          GET: guarded(getSessionScreen, this.tokenHash),
        },
      },

      websocket: {
        data: undefined as undefined,
        perMessageDeflate: true,
        open: (ws) => {
          ws.subscribe('sessions:update')
          // Every page hears the notices: they are about what the machine did, not
          // about the session the page happens to have open.
          ws.subscribe(NOTICE_TOPIC)
        },
        message: handleWebSocketMessage,
        close: (ws) => {
          ws.subscriptions.forEach((topic) => {
            ws.unsubscribe(topic)
          })
        },
      },

      // A path no route claimed: an asset a rebuild added (served from disk), or
      // something the app does not have (sent to `/`, not `/index.html`).
      fetch: (request: Request) => serveStaticFallback(request),
    })
  }

  /** The address a client opens; the bound address, not the requested one. */
  public get origin(): string {
    return this.server.url.origin
  }

  /**
   * The URL a browser opens to pair: the token in the fragment, never the path.
   *
   * Not for logs, notices or an agent: it grants command execution as this user.
   */
  public get pairingUrl(): string {
    return `${this.origin}/#token=${this.token}`
  }

  /**
   * The token, for an in-process caller that needs to mint a ticket or answer a
   * request it makes itself. Not for output.
   */
  public get authToken(): string {
    return this.token
  }

  /** A single-use WebSocket ticket, for an in-process client (tests, the TUI). */
  public mintTicket(): string {
    return this.tickets.mint()
  }

  public getWsUrl(): string {
    return `${this.server.url.origin.replace(/^http/, 'ws')}${routes.websocket.path}`
  }

  /**
   * Say something to every page that is open.
   *
   * The notices are made by the plugin's server half - a slash command's result, a
   * roll of the daemon - and a browser tab has no other way to hear them: it is not
   * the side that ran the command. A topic rather than a socket list, because Bun's
   * pub/sub is what already carries the session updates, and a page that is not
   * connected is not a page that needs catching up.
   */
  public publishNotice(notice: Notice): void {
    const message: WSMessageServerNotice = {
      type: 'notice',
      message: notice.message,
      variant: notice.variant,
      ...(notice.origin === undefined ? {} : { origin: notice.origin }),
    }
    this.server.publish(NOTICE_TOPIC, JSON.stringify(message))
  }
}
