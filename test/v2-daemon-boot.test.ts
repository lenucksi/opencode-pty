import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as openModule from 'open'
import { getPtyManager, setPtyClient } from '../src/plugin/pty/manager.ts'
import { PtyClient } from '../src/client/pty-client.ts'
import {
  enableDaemonFromOptions,
  getActiveServer,
  openWebInterface,
  Plugin,
  stopActiveServer,
} from '../src/v2/index.ts'
import type { PluginContextV2 } from '../src/v2/types.ts'
import { PTYServer } from '../src/web/server/server.ts'
import { daemonServing, fakeDaemon } from './utils.ts'

/**
 * The two boot paths that used to be covered only by accident: the daemon handover and
 * the web interface opener. Both reach process-global or machine state, so every test
 * here injects the side effect and restores what it touched.
 */

/** The environment keys this file writes; restored after every case. */
const ENV_KEYS = [
  'PTY_IDLE_TIMEOUT_MS',
  'PTY_WEB_AUTOSTART',
  'PTY_WEB_PORT',
  'PTY_WEB_HOSTNAME',
  'PTY_RUNTIME_DIR',
  'PTY_WEB_ALLOW_REMOTE',
] as const

let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
})

afterEach(() => {
  mock.restore()
  stopActiveServer()
  setPtyClient(null)
  for (const key of ENV_KEYS) {
    const value = savedEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

/** An isolated runtime directory, so a published origin record is ours alone. */
function isolatedRuntime(): { runtime: string; project: string; cleanup: () => void } {
  const runtime = mkdtempSync(join(tmpdir(), 'pty-v2-boot-runtime-'))
  // realpathSync: the record is keyed on the canonical path.
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'pty-v2-boot-project-')))
  process.env.PTY_RUNTIME_DIR = runtime
  return {
    runtime,
    project,
    cleanup: () => {
      rmSync(runtime, { recursive: true, force: true })
      rmSync(project, { recursive: true, force: true })
    },
  }
}

/** A real web server, published under this case's runtime dir, as the daemon's would be. */
async function serving(project: string): Promise<PTYServer> {
  const server = await PTYServer.createServer({
    port: 0,
    hostname: '127.0.0.1',
    directory: project,
  })
  setPtyClient(daemonServing(server))
  return server
}

describe('enableDaemonFromOptions', () => {
  it('hands the daemon its idle timeout and the web autostart before connecting', async () => {
    const seen: unknown[] = []

    await enableDaemonFromOptions(
      {
        idleTimeoutMs: 1234,
        autostart: true,
        port: 5678,
        hostname: '127.0.0.1',
        stateDir: '/tmp/pty-state',
      },
      async (options) => {
        seen.push(options)
      }
    )

    // The daemon reads these from its own environment. They travel with the connect
    // call, not through `process.env`: a client that writes its environment leaks
    // the values into every later child, and a daemon started by another client
    // never sees them.
    expect(seen).toEqual([
      {
        stateDir: '/tmp/pty-state',
        allowStart: true,
        env: {
          PTY_IDLE_TIMEOUT_MS: '1234',
          PTY_WEB_AUTOSTART: '1',
          PTY_WEB_PORT: '5678',
          PTY_WEB_HOSTNAME: '127.0.0.1',
        },
      },
    ])
    expect(process.env.PTY_IDLE_TIMEOUT_MS).toBeUndefined()
    expect(process.env.PTY_WEB_AUTOSTART).toBeUndefined()
    expect(process.env.PTY_WEB_PORT).toBeUndefined()
    expect(process.env.PTY_WEB_HOSTNAME).toBeUndefined()
  })

  it('leaves both environments alone when the plugin sets nothing', async () => {
    const seen: unknown[] = []
    await enableDaemonFromOptions({}, async (options) => {
      seen.push(options)
    })

    expect(seen).toEqual([{ stateDir: undefined, allowStart: true, env: {} }])
    expect(process.env.PTY_WEB_AUTOSTART).toBeUndefined()
    expect(process.env.PTY_WEB_PORT).toBeUndefined()
    expect(process.env.PTY_WEB_HOSTNAME).toBeUndefined()
    expect(process.env.PTY_IDLE_TIMEOUT_MS).toBeUndefined()
  })

  // There is no in-process fallback: a second session owner beside a daemon that may
  // still appear is exactly what daemon-only exists to prevent.
  it('refuses instead of degrading when daemonStart is never', async () => {
    const run = enableDaemonFromOptions({ daemonStart: 'never' }, async (options) => {
      expect(options?.allowStart).toBe(false)
      throw new Error('no daemon and none may be started')
    })

    await expect(run).rejects.toThrow(/no daemon and none may be started/)
    await expect(run).rejects.toThrow(/daemonStart is "never"/)
    await expect(run).rejects.toThrow(/agentterm-admin daemon start/)
    await expect(run).rejects.toThrow(/agentterm-admin doctor/)
  })

  it('fails an unstartable daemon with the same advice instead of swallowing it', async () => {
    const run = enableDaemonFromOptions({}, async () => {
      throw new Error('socket refused')
    })

    await expect(run).rejects.toThrow(/socket refused/)
    await expect(run).rejects.toThrow(/agentterm-admin daemon start/)
    await expect(run).rejects.toThrow(/agentterm-admin doctor/)
  })
})

describe('the daemon requirement in plugin setup', () => {
  it('fails the setup when daemonStart is never and nothing answers, naming the command', async () => {
    const { project, cleanup } = isolatedRuntime()
    // No double: this is the real client meeting a runtime dir that has no socket.
    setPtyClient(null)
    try {
      const run = Plugin.setup({
        options: { daemonStart: 'never' },
        location: { directory: project },
      })

      await expect(run).rejects.toThrow(/agentterm-admin daemon start/)
      await expect(run).rejects.toThrow(/daemonStart is "never"/)
      await expect(run).rejects.toThrow(/agentterm-admin doctor/)
    } finally {
      setPtyClient(null)
      cleanup()
    }
  })

  it('connects through the daemon before anything is registered', async () => {
    let connected = false
    setPtyClient(
      fakeDaemon({
        connect: async () => {
          connected = true
        },
      })
    )
    const registered: string[] = []

    await Plugin.setup({
      options: {},
      tool: {
        transform: async () => {
          registered.push('tool')
        },
      },
    })

    // The connection comes first, so a host that cannot reach a daemon registers
    // nothing - and the tools that do get registered resolve to the daemon.
    expect(connected).toBe(true)
    expect(getPtyManager()).toBeInstanceOf(PtyClient)
    expect(registered).toEqual(['tool'])
  })
})

describe('openWebInterface', () => {
  it('opens the pairing URL and returns only the origin', async () => {
    const { project, cleanup } = isolatedRuntime()
    const server = await serving(project)
    try {
      const opened: string[] = []
      const origin = await openWebInterface(
        { port: 0, hostname: '127.0.0.1', directory: project },
        (target) => {
          opened.push(target)
        }
      )

      // The token travels in the fragment and reaches the opener, never the caller.
      expect(opened).toHaveLength(1)
      expect(opened[0]).toContain('#token=pty_')
      expect(origin).not.toContain('token')
      const active = getActiveServer()
      if (active === null) throw new Error('expected a running web server')
      expect(origin).toBe(active.origin)
      expect(origin).toBe(server.origin)
      expect(opened[0]?.startsWith(`${origin}/#token=`)).toBe(true)
    } finally {
      server[Symbol.dispose]()
      cleanup()
    }
  })

  it('propagates a server start failure and opens nothing', async () => {
    const opened: string[] = []
    // The daemon refuses the bind, which is what a non-loopback hostname without
    // `PTY_WEB_ALLOW_REMOTE` produces on the other side of the socket.
    setPtyClient(
      fakeDaemon({
        webStart: async () => {
          throw new Error('refusing to bind 0.0.0.0: the interface is loopback only')
        },
      })
    )

    await expect(
      openWebInterface({ hostname: '0.0.0.0' }, (target) => {
        opened.push(target)
      })
    ).rejects.toThrow(/loopback/)

    expect(opened).toEqual([])
    expect(getActiveServer()).toBeNull()
  })
})

describe('the webOpen RPC handler', () => {
  /**
   * The handlers the plugin registered, captured the way the host receives them.
   *
   * `open` is spied on because invoking the handler really opens a browser: the fake
   * records the URL instead, which is also how the token is proven not to be in the answer.
   */
  async function registeredHandlers(
    project: string
  ): Promise<Record<string, (input?: unknown, context?: unknown) => Promise<unknown>>> {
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
          return { events: { emit: async () => {} } }
        },
      } as unknown as PluginContextV2['rpc'],
    }
    await Plugin.setup(ctx)
    return handlers
  }

  it('answers with the origin and never with the token', async () => {
    const { project, cleanup } = isolatedRuntime()
    const server = await serving(project)
    const opened: string[] = []
    const spy = spyOn(openModule, 'default').mockImplementation((async (target: string) => {
      opened.push(target)
    }) as never)
    try {
      const handlers = await registeredHandlers(project)

      const answer = (await handlers.webOpen?.({}, {})) as { origin: string }

      const active = getActiveServer()
      if (active === null) throw new Error('expected a running web server')
      expect(answer).toEqual({ origin: active.origin })
      // The window this answers has no shell and stores what it is given: a token in the
      // answer would be a token in a renderer, a toast and a log.
      expect(JSON.stringify(answer)).not.toContain('token')
      expect(JSON.stringify(answer)).not.toContain('pty_')
      // The opener, in this process, is what got the pairing URL.
      expect(spy).toHaveBeenCalledTimes(1)
      expect(opened[0]).toContain('#token=pty_')
    } finally {
      spy.mockRestore()
      server[Symbol.dispose]()
      cleanup()
    }
  })
})
