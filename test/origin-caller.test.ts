import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setPtyClient } from '../src/plugin/pty/manager.ts'
import { getOrCreateServer, stopActiveServer } from '../src/v2/commands.ts'
import { fakeDaemon } from './utils.ts'

/**
 * The caller side of the web server: what the plugin asks the daemon for.
 *
 * The server publishes itself, and the record it writes is keyed on the project
 * directory - but that key comes from the plugin context, so the plugin has to
 * pass it on every start. This is the part the server's own tests do not reach:
 * they construct a server with a directory by hand.
 *
 * Since the daemon owns the server, "what the plugin asks for" is the whole of
 * the caller's job; that a server asked with a directory writes a findable
 * record is the server's own test.
 */

let dir: string
let project: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pty-origin-caller-'))
  process.env.PTY_RUNTIME_DIR = dir
  // realpathSync: the record is keyed on the canonical path, and macOS puts
  // /var under a symlink, so a raw temp path would not match what is written.
  project = realpathSync(mkdtempSync(join(tmpdir(), 'pty-project-')))
  stopActiveServer()
})

afterEach(() => {
  stopActiveServer()
  setPtyClient(null)
  delete process.env.PTY_RUNTIME_DIR
  rmSync(dir, { recursive: true, force: true })
  rmSync(project, { recursive: true, force: true })
})

/** A daemon double that records what it was asked to start. */
function daemonAsking(answers: string[] = ['http://127.0.0.1:4321']) {
  const asked: Array<{ directory?: string }> = []
  setPtyClient(
    fakeDaemon({
      webStart: async (options?: { directory?: string }) => {
        asked.push(options ?? {})
        return answers[asked.length - 1] ?? answers[answers.length - 1]
      },
    })
  )
  return asked
}

describe('the V2 server start asks the daemon for the project directory', () => {
  test('the project directory travels with the start, so a TUI can look it up', async () => {
    const asked = daemonAsking()
    const server = await getOrCreateServer({ directory: project })

    expect(asked).toHaveLength(1)
    expect(asked[0]?.directory).toBe(project)
    // The answer is the daemon's, not a locally invented address.
    expect(server.origin).toBe('http://127.0.0.1:4321')
    expect(server.port).toBe(4321)
  })

  test('a call with no project path still asks, and passes no directory', async () => {
    const asked = daemonAsking()
    const server = await getOrCreateServer({ hostname: '127.0.0.1' })

    expect(asked).toHaveLength(1)
    expect(asked[0]?.directory).toBeUndefined()
    expect(server.hostname).toBe('127.0.0.1')
  })

  test('two projects share one daemon server, so the second ask never happens', async () => {
    const other = realpathSync(mkdtempSync(join(tmpdir(), 'pty-project-b-')))
    const asked = daemonAsking()
    try {
      const first = await getOrCreateServer({ directory: project })
      const second = await getOrCreateServer({ directory: other })

      // One daemon owns one web server: a second project adopts the running one
      // instead of binding another port (the four-server incident, in a test).
      expect(asked).toHaveLength(1)
      expect(second.origin).toBe(first.origin)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  })

  test('dropping the cached surface does not stop the daemon server', async () => {
    const asked = daemonAsking()
    await getOrCreateServer({ directory: project })

    stopActiveServer()
    await getOrCreateServer({ directory: project })

    // The daemon keeps serving; the plugin only forgets where it asked. A second
    // ask is cheap and returns the same server the daemon already runs.
    expect(asked).toHaveLength(2)
  })
})
