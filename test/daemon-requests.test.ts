import { describe, expect, it } from 'bun:test'

import { type DaemonResponse, PROTOCOL_VERSION, parseMessage } from '../src/daemon/protocol.ts'
import { createRequestHandler, type WebControl, type WireClient } from '../src/daemon/requests.ts'
import { spawnFrom } from '../src/daemon/spawn-options.ts'

describe('the daemon spawn wire', () => {
  it('carries the parent title and the origin across the process boundary', () => {
    expect(
      spawnFrom({
        command: 'ls',
        parentSessionId: 'ses_1',
        parentAgent: 'build',
        parentSessionTitle: 'Ship the feature',
        source: 'mcp',
        harness: 'claude-code',
      })
    ).toEqual({
      command: 'ls',
      parentSessionId: 'ses_1',
      parentAgent: 'build',
      parentSessionTitle: 'Ship the feature',
      source: 'mcp',
      harness: 'claude-code',
    })
  })
})

/**
 * The request table, exercised through its own dispatcher.
 *
 * The daemon answers every method from this table, so an entry that is never
 * driven here is an entry nothing checks. Manager-backed methods are called with
 * an unknown id on purpose: the answer they give then is the table's answer, not
 * a spawned process's.
 */

function storeStub() {
  const calls: Record<string, unknown[][]> = {}
  const record = (name: string, args: unknown[]) => {
    calls[name] = [...(calls[name] ?? []), args]
  }
  return {
    calls,
    getGeneration: () => 'gen-1',
    getRoot: () => '/archive',
    getRetention: () => ({ maxSessions: 5, maxAgeDays: 3, maxBytesPerSession: 10 }),
    updateRetention: (policy: unknown) => {
      record('updateRetention', [policy])
      return 2
    },
    list: () => [{ id: 'persisted' }],
    read: (id: unknown, offset: unknown, limit: unknown) => {
      record('read', [id, offset, limit])
      return { id, lines: [], text: '' }
    },
  }
}

function dispatcher(
  options: { web?: WebControl; shutdown?: () => void; clients?: Map<string, WireClient> } = {}
) {
  const written: string[] = []
  const store = storeStub()
  const handler = createRequestHandler(
    store as never,
    options.clients ?? new Map(),
    [],
    options.shutdown,
    options.web
  )
  const socket = {
    write: (payload: string) => {
      written.push(payload)
    },
  } as never

  async function call(method: string, params: Record<string, unknown> = {}) {
    written.length = 0
    await (handler(socket, { id: 7, method, params }) as unknown as Promise<void>)
    return parseMessage(written[0] ?? '') as DaemonResponse
  }

  return { call, store, socket, written }
}

describe('the daemon request table', () => {
  it('answers ping with this build and generation', async () => {
    const response = await dispatcher().call('ping')

    expect(response).toEqual({
      id: 7,
      result: {
        pong: true,
        generation: 'gen-1',
        pid: process.pid,
        protocolVersion: PROTOCOL_VERSION,
      },
    })
  })

  it('answers an unknown method with the method name', async () => {
    const response = await dispatcher().call('no_such_method')

    expect(response.error).toBe('unknown method: no_such_method')
  })

  it('turns a throwing handler into an error response', async () => {
    const response = await dispatcher().call('spawn', { command: '/nonexistent/pty-test-binary' })

    expect(response.error).toBeDefined()
    expect(response.result).toBeUndefined()
  })

  it('refreshes lastSeen for the asking socket and answers through its writer', async () => {
    const written: string[] = []
    const client: WireClient = {
      socket: { write: () => {} } as never,
      writer: { enqueue: (payload: string) => written.push(payload) },
      lastSeen: 1,
    }
    const clients = new Map([['c1', client]])
    const handler = createRequestHandler(storeStub() as never, clients, [])
    const request = { id: 7, method: 'heartbeat' }

    await (handler(client.socket, request) as unknown as Promise<void>)

    expect(client.lastSeen).toBeGreaterThan(1)
    expect(written.map((line) => parseMessage(line))).toEqual([{ id: 7, result: { ok: true } }])
  })

  it('reads and writes the archive through the store', async () => {
    const { call, store } = dispatcher()

    expect((await call('get_generation')).result).toEqual({ generation: 'gen-1' })
    expect((await call('get_state_dir')).result).toEqual({ stateDir: '/archive' })
    expect((await call('get_retention')).result).toEqual({
      retention: { maxSessions: 5, maxAgeDays: 3, maxBytesPerSession: 10 },
    })
    expect((await call('update_retention', { policy: { maxSessions: 1 } })).result).toEqual({
      pruned: 2,
    })
    expect(store.calls.updateRetention).toEqual([[{ maxSessions: 1 }]])
    expect((await call('list_persisted')).result).toEqual([{ id: 'persisted' }])
    expect((await call('read_persisted', { id: 'persisted', offset: 4, limit: 9 })).result).toEqual(
      {
        id: 'persisted',
        lines: [],
        text: '',
      }
    )
    expect(store.calls.read).toEqual([['persisted', 4, 9]])
  })

  it('answers an unknown session id without spawning or throwing', async () => {
    const { call } = dispatcher()
    const readOnly = [
      'read',
      'search',
      'get',
      'get_session',
      'get_session_log',
      'describe_missing_session',
      'screen',
      'get_raw_buffer',
      'read_since',
    ]

    for (const method of readOnly) {
      const response = await call(method, { id: 'pty_missing' })
      expect(response.error).toBeUndefined()
      expect(response.result).toBeNull()
    }

    for (const method of ['write', 'kill', 'resize']) {
      const response = await call(method, { id: 'pty_missing', data: 'x', cols: 80, rows: 24 })
      expect(response.result).toEqual({ success: false })
    }
  })

  it('runs the session-wide housekeeping entries', async () => {
    const { call } = dispatcher()

    expect((await call('describe_server')).result).toBeDefined()
    expect((await call('list')).result).toEqual([])
    expect((await call('note_client_size', { cols: 240, rows: 80 })).result).toEqual({ ok: true })
    expect((await call('cleanup_by_session', { parentSessionId: 'ses_none' })).result).toEqual({
      ok: true,
    })
    expect((await call('bulk_remove', { ids: ['pty_missing'] })).result).toBeDefined()
    expect((await call('restore_sessions', { ids: ['pty_missing'] })).result).toEqual({
      restored: [],
      failed: ['pty_missing'],
    })
    expect((await call('clear_all_sessions')).result).toEqual({ ok: true })
  })

  it('refuses web_start when the daemon owns no web server', async () => {
    const response = await dispatcher().call('web_start', { port: 0 })

    expect(response.error).toBe('this daemon has no web server')
  })

  it('answers null for web_ticket when no web server is running', async () => {
    // Null is an answer, not an error: the caller decides to start one and ask again.
    const response = await dispatcher().call('web_ticket')

    expect(response.error).toBeUndefined()
    expect(response.result).toEqual({ ticket: null })
  })

  it('starts, reports and publishes to the owned web server', async () => {
    const published: unknown[] = []
    const started: unknown[] = []
    const web: WebControl = {
      start: async (options) => {
        started.push(options)
        return 'http://127.0.0.1:9'
      },
      status: () => 'http://127.0.0.1:9',
      publish: (notice) => {
        published.push(notice)
      },
      mintTicket: () => 'pty_ticket',
      stop: () => {},
    }
    const { call } = dispatcher({ web })

    expect((await call('web_status')).result).toEqual({ url: 'http://127.0.0.1:9' })
    expect((await call('web_ticket')).result).toEqual({ ticket: 'pty_ticket' })
    expect(
      (await call('web_start', { hostname: '127.0.0.1', port: 0, directory: '/tmp/web' })).result
    ).toEqual({ url: 'http://127.0.0.1:9' })
    expect(started).toEqual([{ hostname: '127.0.0.1', port: 0, directory: '/tmp/web' }])
    expect((await call('web_publish_notice', { notice: { text: 'hi' } })).result).toEqual({
      ok: true,
    })
    expect(published).toEqual([{ text: 'hi' }])
  })

  it('answers shutdown before stopping the daemon', async () => {
    let stopped: (() => void) | undefined
    const reached = new Promise<void>((resolve) => {
      stopped = resolve
    })
    const { call } = dispatcher({ shutdown: () => stopped?.() })

    expect((await call('shutdown')).result).toEqual({ ok: true })
    await reached
  })
})
