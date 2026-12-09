import { OpencodeClient } from '@opencode-ai/sdk'
import type { SessionNotifier } from '../src/adapters/types.ts'
import { PtyClient } from '../src/client/pty-client.ts'
import { PROTOCOL_VERSION } from '../src/daemon/protocol.ts'
import { initManager, manager } from '../src/plugin/pty/manager'
import { PolicyAuthorizer } from '../src/plugin/pty/policy-authorizer.ts'
import {
  rawOutputCallbacks,
  registerRawOutputCallback,
  removeRawOutputCallback,
  sessionRemovedCallbacks,
  sessionUpdateCallbacks,
} from '../src/plugin/pty/manager-notifications.ts'
import { PTYServer } from '../src/web/server/server'
import { setWebPolicyAuthorizer } from '../src/web/server/web-policy.ts'
import type {
  WSMessageClientInput,
  WSMessageClientReadRaw,
  WSMessageClientResize,
  WSMessageClientSessionList,
  WSMessageClientSpawnSession,
  WSMessageClientSubscribeSession,
  WSMessageClientUnsubscribeSession,
  WSMessageServer,
  WSMessageServerError,
  WSMessageServerRawData,
  WSMessageServerReadRawResponse,
  WSMessageServerSessionList,
  WSMessageServerSessionRemoved,
  WSMessageServerSessionUpdate,
  WSMessageServerSubscribedSession,
  WSMessageServerUnsubscribedSession,
} from '../src/web/shared/types'

export class ManagedTestClient implements Disposable {
  public readonly ws: WebSocket
  private readonly stack = new DisposableStack()

  public readonly messages: WSMessageServer[] = []
  public readonly subscribedCallbacks: Array<(message: WSMessageServerSubscribedSession) => void> =
    []
  public readonly unsubscribedCallbacks: Array<
    (message: WSMessageServerUnsubscribedSession) => void
  > = []
  public readonly sessionUpdateCallbacks: Array<(message: WSMessageServerSessionUpdate) => void> =
    []
  public readonly sessionRemovedCallbacks: Array<(message: WSMessageServerSessionRemoved) => void> =
    []
  public readonly rawDataCallbacks: Array<(message: WSMessageServerRawData) => void> = []
  public readonly readRawResponseCallbacks: Array<
    (message: WSMessageServerReadRawResponse) => void
  > = []
  public readonly sessionListCallbacks: Array<(message: WSMessageServerSessionList) => void> = []
  public readonly errorCallbacks: Array<(message: WSMessageServerError) => void> = []

  private constructor(wsUrl: string) {
    this.ws = new WebSocket(wsUrl)
    this.ws.onerror = (error) => {
      throw error
    }
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data) as WSMessageServer
      this.messages.push(message)
      switch (message.type) {
        case 'subscribed':
          this.subscribedCallbacks.forEach((callback) => {
            callback(message as WSMessageServerSubscribedSession)
          })
          break
        case 'unsubscribed':
          this.unsubscribedCallbacks.forEach((callback) => {
            callback(message as WSMessageServerUnsubscribedSession)
          })
          break
        case 'session_update':
          this.sessionUpdateCallbacks.forEach((callback) => {
            callback(message as WSMessageServerSessionUpdate)
          })
          break
        case 'session_removed':
          this.sessionRemovedCallbacks.forEach((callback) => {
            callback(message as WSMessageServerSessionRemoved)
          })
          break
        case 'raw_data':
          this.rawDataCallbacks.forEach((callback) => {
            callback(message as WSMessageServerRawData)
          })
          break
        case 'readRawResponse':
          this.readRawResponseCallbacks.forEach((callback) => {
            callback(message as WSMessageServerReadRawResponse)
          })
          break
        case 'session_list':
          this.sessionListCallbacks.forEach((callback) => {
            callback(message as WSMessageServerSessionList)
          })
          break
        case 'error':
          this.errorCallbacks.forEach((callback) => {
            callback(message as WSMessageServerError)
          })
          break
      }
    }
  }
  [Symbol.dispose]() {
    this.ws.close()
    this.stack.dispose()
  }
  /**
   * Waits until the WebSocket connection is open.
   *
   * The onopen event is broken so we need to wait manually.
   * Problem: if onopen is set after the WebSocket is opened,
   * it will never be called. So we wait here until the readyState is OPEN.
   * This prevents flakiness.
   */
  public async waitOpen() {
    while (this.ws.readyState !== WebSocket.OPEN) {
      await new Promise(setImmediate)
    }
  }
  public static async create(wsUrl: string) {
    const client = new ManagedTestClient(wsUrl)
    await client.waitOpen()
    return client
  }

  /**
   * Verify that a specific character appears in raw_data events within timeout
   */
  async verifyCharacterInEvents(
    sessionId: string,
    chars: string,
    timeout = 5000
  ): Promise<boolean> {
    return new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        resolve(false)
      }, timeout)

      let rawData = ''
      this.rawDataCallbacks.push((message) => {
        if (message.sessionId !== sessionId) return
        rawData += message.rawData
        if (rawData.includes(chars)) {
          clearTimeout(timeoutId)
          resolve(true)
        }
      })
    })
  }

  public send(
    message:
      | WSMessageClientInput
      | WSMessageClientSessionList
      | WSMessageClientSpawnSession
      | WSMessageClientSubscribeSession
      | WSMessageClientUnsubscribeSession
      | WSMessageClientResize
      | WSMessageClientReadRaw
  ) {
    this.ws.send(JSON.stringify(message))
  }
}

export class RawOutputCollector implements Disposable {
  private readonly outputs = new Map<string, string>()
  private readonly waiters = new Set<{
    sessionId: string
    predicate: (output: string) => boolean
    resolve: (output: string) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  constructor() {
    registerRawOutputCallback(this.handleRawOutput)
  }

  private handleRawOutput = (sessionId: string, chunk: string, _offset: number): void => {
    const next = (this.outputs.get(sessionId) ?? '') + chunk
    this.outputs.set(sessionId, next)
    for (const waiter of [...this.waiters]) {
      if (waiter.sessionId === sessionId && waiter.predicate(next)) {
        clearTimeout(waiter.timer)
        this.waiters.delete(waiter)
        waiter.resolve(next)
      }
    }
  }

  public get(sessionId: string): string {
    return this.outputs.get(sessionId) ?? ''
  }

  public waitFor(
    sessionId: string,
    predicate: (output: string) => boolean,
    timeout = 2000
  ): Promise<string> {
    const current = this.outputs.get(sessionId) ?? ''
    if (predicate(current)) {
      return Promise.resolve(current)
    }

    return new Promise((resolve, reject) => {
      const waiter = {
        sessionId,
        predicate,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          reject(
            new Error(
              `Timed out waiting for raw output (received: ${this.outputs.get(sessionId) ?? ''})`
            )
          )
        }, timeout),
      }
      this.waiters.add(waiter)
    })
  }

  [Symbol.dispose]() {
    for (const waiter of this.waiters) {
      clearTimeout(waiter.timer)
    }
    this.waiters.clear()
    removeRawOutputCallback(this.handleRawOutput)
  }
}

export class ManagedTestServer implements Disposable {
  public readonly server: PTYServer
  private readonly stack = new DisposableStack()
  public readonly sessionId: string

  public static async create() {
    // Browser-originated spawns are deny-by-default, and the rule that lets this
    // harness spawn is stated here rather than inherited: a developer's global
    // `~/.config/opencode/opencode.json` permissions made these tests pass
    // locally and time out on a runner with no such file. The allow lives in the
    // tree, through the seam the web policy documents for tests.
    setWebPolicyAuthorizer(
      new PolicyAuthorizer({
        rules: [{ action: 'bash', resource: '*', effect: 'allow' }],
        defaultEffect: 'deny',
        diagnosis: 'test harness',
        projectDirectory: process.cwd(),
      })
    )
    const server = await PTYServer.createServer()

    return new ManagedTestServer(server)
  }

  /** The capability token, for tests that talk HTTP or open a socket themselves. */
  public get authHeaders(): Record<string, string> {
    return { authorization: `Bearer ${this.server.authToken}` }
  }

  /** A one-shot WebSocket URL; the ticket is consumed by the upgrade. */
  public wsUrl(): string {
    return `${this.server.getWsUrl()}?ticket=${encodeURIComponent(this.server.mintTicket())}`
  }

  private constructor(server: PTYServer) {
    const client = new OpencodeClient()
    initManager(client)
    this.server = server
    this.stack.use(this.server)
    this.sessionId = crypto.randomUUID()
  }
  [Symbol.dispose]() {
    this.stack.dispose()
    manager.clearAllSessions()
    sessionUpdateCallbacks.length = 0
    rawOutputCallbacks.length = 0
    sessionRemovedCallbacks.length = 0
  }
}

/**
 * A daemon client double for the plugin paths that no longer have an in-process option.
 *
 * The object carries the real prototype, so `instanceof PtyClient` holds. Every call the
 * plugin setup makes is stubbed here; anything else fails loudly with the method name
 * rather than reaching a socket, which is what keeps a test from spawning a daemon.
 * Tests install it with `setPtyClient`.
 */
export function fakeDaemon(overrides: Record<string, unknown> = {}): PtyClient {
  const client = Object.create(PtyClient.prototype) as PtyClient
  let notifier: SessionNotifier | null = null
  Object.assign(client, {
    request: async (method: string) => {
      throw new Error(`unexpected daemon request in a test: ${method}`)
    },
    connect: async () => {},
    disconnect: () => {},
    startHeartbeat: () => {},
    ping: async () => ({
      pong: true,
      generation: 'fake-generation',
      protocolVersion: PROTOCOL_VERSION,
    }),
    loadPersistedSessions: async () => [],
    getSessionStore: async () => ({ updateRetention: async () => [] }),
    webStart: async () => 'http://127.0.0.1:4321',
    webTicket: async () => null,
    webPublishNotice: async () => {},
    daemonPid: async () => null,
    restartDaemon: async () => ({ oldPid: null, newPid: null }),
    setNotifier: (next: SessionNotifier | null) => {
      notifier = next
    },
    getNotifier: () => notifier,
    ...overrides,
  })
  return client
}

/** A client whose daemon's web server is a real `PTYServer` in this process. */
export function daemonServing(server: PTYServer): PtyClient {
  const client = fakeDaemon({
    webStart: async () => server.origin,
    webTicket: async () => server.mintTicket(),
    webPublishNotice: async (notice: unknown) =>
      server.publishNotice(notice as Parameters<PTYServer['publishNotice']>[0]),
    // The plugin applies retention through this, and the routes read it: the manager's
    // own store is the one the in-process manager wrote to.
    getSessionStore: async () => manager.getSessionStore(),
  })
  // Everything the double does not answer itself - the routes the real server serves -
  // is answered by the in-process manager, which is what a daemon process would use.
  // One process hosting both is a test arrangement, not a second owner.
  return new Proxy(client, {
    get(target, property, receiver) {
      if (Object.hasOwn(target, property)) return Reflect.get(target, property, receiver)
      const fromManager = (manager as unknown as Record<string | symbol, unknown>)[property]
      return typeof fromManager === 'function' ? fromManager.bind(manager) : fromManager
    },
  })
}
