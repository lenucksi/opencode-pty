import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test'

import {
  DEFAULT_OUTPUT_FILTER_MODE,
  OUTPUT_FILTER_MODES,
  outputFilterMode,
  setOutputFilterMode,
} from '../src/plugin/pty/filter-mode.ts'
import { setAuthToken } from '../src/web/shared/auth-token.ts'
import { createApiClient } from '../src/web/shared/api-client.ts'
import { routes } from '../src/web/shared/routes.ts'
import { ManagedTestServer } from './utils.ts'

/**
 * The output-filter mode over HTTP.
 *
 * It is one value per process and it decides what the next spawn does, so the
 * interesting failure is not a wrong status code - it is an answer that reports a
 * mode the spawn would not use. Every case therefore checks the HTTP answer and
 * `outputFilterMode()` together, and puts the default back afterwards: a case
 * that left `reject` behind would change what the next test file's spawns do.
 */

let managedTestServer: ManagedTestServer
let disposableStack: DisposableStack

beforeAll(async () => {
  disposableStack = new DisposableStack()
  managedTestServer = await ManagedTestServer.create()
  disposableStack.use(managedTestServer)
})

afterAll(() => {
  disposableStack.dispose()
})

beforeEach(() => {
  setAuthToken(managedTestServer.server.authToken)
  setOutputFilterMode(DEFAULT_OUTPUT_FILTER_MODE)
})
afterEach(() => {
  setAuthToken(null)
  setOutputFilterMode(DEFAULT_OUTPUT_FILTER_MODE)
})

function url(path: string): string {
  return new URL(path, managedTestServer.server.server.url).toString()
}

function get() {
  return fetch(url(routes.outputFiltering.path), {
    method: 'GET',
    headers: managedTestServer.authHeaders,
  })
}

function put(mode: unknown) {
  return fetch(url(routes.outputFiltering.path), {
    method: 'PUT',
    headers: { ...managedTestServer.authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({ mode }),
  })
}

describe('GET /api/output-filtering', () => {
  it('reports the mode this process uses', async () => {
    setOutputFilterMode('warn')

    const response = await get()

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ mode: 'warn' })
  })

  it('carries the security headers', async () => {
    const response = await get()
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
  })
})

describe('PUT /api/output-filtering', () => {
  it('sets the mode the next spawn reads', async () => {
    const response = await put('reject')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ mode: 'reject' })
    expect(outputFilterMode()).toBe('reject')
  })

  it('answers with the mode it applied, not the one asked for', async () => {
    // `setOutputFilterMode` trims and lower-cases; the answer has to say so.
    const response = await put('  Warn ')

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ mode: 'warn' })
    expect(outputFilterMode()).toBe('warn')
  })

  it('rejects an unknown mode with 400 and names every valid one', async () => {
    const response = await put('loud')

    expect(response.status).toBe(400)
    const body = (await response.json()) as { error: string }
    for (const mode of OUTPUT_FILTER_MODES) {
      expect(body.error).toContain(mode)
    }
    expect(outputFilterMode()).toBe(DEFAULT_OUTPUT_FILTER_MODE)
  })

  it('rejects a body without a mode', async () => {
    const response = await fetch(url(routes.outputFiltering.path), {
      method: 'PUT',
      headers: { ...managedTestServer.authHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })

    expect(response.status).toBe(400)
  })

  it('answers 400 rather than 500 for a body that is not JSON', async () => {
    const response = await fetch(url(routes.outputFiltering.path), {
      method: 'PUT',
      headers: { ...managedTestServer.authHeaders, 'content-type': 'application/json' },
      body: 'not json',
    })

    expect(response.status).toBe(400)
    expect(outputFilterMode()).toBe(DEFAULT_OUTPUT_FILTER_MODE)
  })

  it('refuses the boolean shape the plugin option also accepts', async () => {
    // `true` means `strip` in the config and the environment. A caller that sends
    // it here has confused the two, and a silent `strip` would hide that.
    const response = await put(true)

    expect(response.status).toBe(400)
    expect(outputFilterMode()).toBe(DEFAULT_OUTPUT_FILTER_MODE)
  })
})

describe('the api client', () => {
  it('reads and writes the mode', async () => {
    const client = createApiClient(managedTestServer.server.server.url.toString())

    await client.outputFiltering.set('off')
    expect(outputFilterMode()).toBe('off')
    await expect(client.outputFiltering.get()).resolves.toEqual({ mode: 'off' })
  })
})
