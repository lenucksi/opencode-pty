import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { manager } from '../src/plugin/pty/manager.ts'
import { SessionStore } from '../src/plugin/pty/session-store.ts'
import type { PTYSessionInfo } from '../src/plugin/pty/types.ts'
import { buildSessionNotFoundError } from '../src/plugin/pty/utils.ts'

/**
 * After a restart the model still believes its sessions are running. A tool call
 * with such an id must say what happened and hand over the archived tail,
 * instead of a bare "not found".
 */
const roots: string[] = []

function tempStore(): SessionStore {
  const root = mkdtempSync(join(tmpdir(), 'pty-lost-'))
  roots.push(root)
  return new SessionStore({ root, generation: 'gen-previous' })
}

function sessionInfo(overrides: Partial<PTYSessionInfo> = {}): PTYSessionInfo {
  return {
    id: 'pty_lost',
    title: 'ansible 45-stalwart-guest',
    command: 'ansible-playbook',
    args: ['site.yml'],
    workdir: '/tmp',
    status: 'running',
    notifyOnExit: true,
    timedOut: false,
    pid: 1234,
    createdAt: '2026-09-20T17:00:00.000Z',
    lineCount: 0,
    cols: 240,
    rows: 80,
    charCount: 0,
    ...overrides,
  }
}

const original = manager.getSessionStore()

afterEach(() => {
  manager.setSessionStore(original)
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('buildSessionNotFoundError', () => {
  it('explains a session that only lives in the archive', async () => {
    const store = tempStore()
    store.startSession({ ...sessionInfo(), parentSessionId: 'ses_parent' })
    store.appendOutput('pty_lost', 'PLAY RECAP\nok=38 changed=13 failed=0\n')
    store.flush()
    store.markStaleAsLost()
    manager.setSessionStore(store)

    const message = (await buildSessionNotFoundError('pty_lost')).message

    // The tag, with the id on it. This error is the model's only source for which
    // id to read from the archive next, and it usually arrives right after a
    // restart, when the model has lost track. Asserting only `<pty_session_lost>`
    // would pass for a bare tag and leave the id in prose where it has to be
    // parsed.
    expect(message).toContain('<pty_session_lost id="pty_lost">')
    expect(message).toContain('Status: exited (lost in a PTY server restart)')
    expect(message).toContain('Generation: gen-previous')
    expect(message).toContain('ok=38 changed=13 failed=0')
    expect(message).toContain('pty_read')
    expect(message).toContain('</pty_session_lost>')
  })

  it('names the archive and the condition before any restart advice', async () => {
    const store = tempStore()
    store.startSession({ ...sessionInfo(), parentSessionId: 'ses_parent' })
    store.appendOutput('pty_lost', 'PLAY RECAP\nok=38\n')
    store.flush()
    store.markStaleAsLost()
    manager.setSessionStore(store)

    const message = (await buildSessionNotFoundError('pty_lost')).message
    const archive = message.indexOf('archived on disk. Diagnose it')
    const check = message.indexOf('check the tail and exit status first')
    const restart = message.indexOf('Restart only if')
    expect(archive).toBeGreaterThan(-1)
    expect(check).toBeGreaterThan(archive)
    expect(restart).toBeGreaterThan(check)
    expect(message).not.toContain('Start it again if you still need it')
  })

  it('stays a plain not-found for an id nobody ever saw', async () => {
    const store = tempStore()
    manager.setSessionStore(store)

    const message = (await buildSessionNotFoundError('pty_never')).message

    expect(message).toContain("PTY session 'pty_never' not found")
    expect(message).not.toContain('<pty_session_lost>')
  })
})
