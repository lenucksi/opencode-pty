import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as openModule from 'open'
import {
  enableDaemonFromOptions,
  getActiveServer,
  openWebInterface,
  Plugin,
  stopActiveServer,
} from '../src/v2/index.ts'
import type { PluginContextV2 } from '../src/v2/types.ts'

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
  'PTY_DAEMON',
] as const

let savedEnv: Record<string, string | undefined>

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]))
  for (const key of ENV_KEYS) delete process.env[key]
})

afterEach(() => {
  mock.restore()
  stopActiveServer()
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

    // The daemon reads these from the environment, so they must be set before it is told
    // to start - a value set afterwards reaches the next daemon generation, not this one.
    expect(process.env.PTY_IDLE_TIMEOUT_MS).toBe('1234')
    expect(process.env.PTY_WEB_AUTOSTART).toBe('1')
    expect(process.env.PTY_WEB_PORT).toBe('5678')
    expect(process.env.PTY_WEB_HOSTNAME).toBe('127.0.0.1')
    expect(seen).toEqual([{ stateDir: '/tmp/pty-state', allowStart: true }])
  })

  it('leaves the web environment alone when the plugin will not autostart', async () => {
    await enableDaemonFromOptions({}, async () => {})

    expect(process.env.PTY_WEB_AUTOSTART).toBeUndefined()
    expect(process.env.PTY_WEB_PORT).toBeUndefined()
    expect(process.env.PTY_WEB_HOSTNAME).toBeUndefined()
    expect(process.env.PTY_IDLE_TIMEOUT_MS).toBeUndefined()
  })

  // `never` is the one option whose whole meaning is "do not create machine state": a
  // fallback to in-process would make a second session owner beside a daemon that may
  // still appear, which is exactly what the option exists to prevent.
  it('refuses instead of falling back when daemonStart is never', async () => {
    const failure = new Error('no daemon and none may be started')

    const run = enableDaemonFromOptions({ daemonStart: 'never' }, async (options) => {
      expect(options?.allowStart).toBe(false)
      throw failure
    })

    await expect(run).rejects.toThrow('no daemon and none may be started')
  })

  it('warns and stays in process when the daemon cannot be reached', async () => {
    await expect(
      enableDaemonFromOptions({}, async () => {
        throw new Error('socket refused')
      })
    ).resolves.toBeUndefined()
  })
})

describe('openWebInterface', () => {
  it('opens the pairing URL and returns only the origin', async () => {
    const { project, cleanup } = isolatedRuntime()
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
      expect(origin.startsWith('http://127.0.0.1:')).toBe(true)
      expect(opened[0]?.startsWith(`${origin}/#token=`)).toBe(true)
    } finally {
      cleanup()
    }
  })

  it('propagates a server start failure and opens nothing', async () => {
    const opened: string[] = []

    // A non-loopback bind is refused before anything binds, which is the cheapest real
    // start failure: no network, no half-started server, no origin record.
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
      cleanup()
    }
  })
})
