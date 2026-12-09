import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AuditOrigin, AuditRecord } from '../src/plugin/pty/audit.ts'
import {
  AUDIT_MAX_BYTES,
  AuditLog,
  auditFile,
  redactArgs,
  toolOrigin,
} from '../src/plugin/pty/audit.ts'
import { createRequestHandler } from '../src/daemon/requests.ts'
import { manager } from '../src/plugin/pty/manager.ts'
import { setToolRoute } from '../src/plugin/pty/tools/description.ts'

const roots: string[] = []
const spawned: string[] = []

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pty-audit-'))
  roots.push(dir)
  return dir
}

function setStateRoot(dir: string): string | undefined {
  const previous = process.env.OPENCODE_PTY_STATE_DIR
  process.env.OPENCODE_PTY_STATE_DIR = dir
  return previous
}

function lines(file: string): AuditRecord[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as AuditRecord)
}

afterAll(() => {
  for (const id of spawned) manager.kill(id, true)
  for (const dir of roots) rmSync(dir, { recursive: true, force: true })
})

describe('the audit trail', () => {
  it('writes one record per action with the expected fields and no payload', () => {
    const file = join(root(), 'audit.jsonl')
    const log = new AuditLog({ file, now: () => Date.parse('2026-12-09T10:00:00.000Z') })

    log.record({
      action: 'spawn',
      origin: 'mcp',
      sessionId: 'pty_1',
      ok: true,
      command: 'bun',
      args: ['run', 'dev', '--token', 's3cr3t', '--password=hunter2'],
      workdir: '/tmp/work',
    })

    const [record] = lines(file)
    expect(record?.ts).toBe('2026-12-09T10:00:00.000Z')
    expect(record?.uid).toBe(process.getuid?.() ?? -1)
    expect(record?.origin).toBe('mcp')
    expect(record?.action).toBe('spawn')
    expect(record?.sessionId).toBe('pty_1')
    expect(record?.ok).toBe(true)
    expect(record?.command).toBe('bun')
    expect(record?.workdir).toBe('/tmp/work')
    // Secret-shaped arguments are redacted; the values never reach the file.
    expect(record?.args).toEqual(['run', 'dev', '--token', '***', '--password=***'])
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain('s3cr3t')
    expect(text).not.toContain('hunter2')
    expect(Object.keys(record ?? {})).not.toContain('env')
  })

  it('records the byte count of an input, never the bytes', () => {
    const file = join(root(), 'audit.jsonl')
    const log = new AuditLog({ file })

    log.recordInput('plugin', 'pty_1', 4, true)

    const [record] = lines(file)
    expect(record?.action).toBe('input')
    expect(record?.bytes).toBe(4)
    expect(JSON.stringify(record)).not.toContain('data')
  })

  it('coalesces a burst of keystrokes to one record per second per session', () => {
    const file = join(root(), 'audit.jsonl')
    let clock = 0
    const log = new AuditLog({ file, now: () => clock })

    for (let i = 0; i < 100; i += 1) log.recordInput('plugin', 'pty_1', 3, true)
    expect(lines(file)).toHaveLength(1)

    clock = 600
    log.recordInput('plugin', 'pty_1', 5, true)
    expect(lines(file)).toHaveLength(1)

    // The next window folds in the bytes the first one swallowed.
    clock = 1_100
    log.recordInput('plugin', 'pty_1', 2, true)
    const records = lines(file)
    expect(records).toHaveLength(2)
    expect(records[0]?.bytes).toBe(3)
    expect(records[1]?.bytes).toBe(99 * 3 + 5 + 2)

    // A different session has its own window.
    log.recordInput('plugin', 'pty_2', 7, true)
    expect(lines(file)).toHaveLength(3)
  })

  it('creates the file 0600 and rotates at the cap, keeping one previous file', () => {
    const file = join(root(), 'audit.jsonl')
    const log = new AuditLog({ file, maxBytes: 400 })

    for (let i = 0; i < 20; i += 1) {
      log.record({ action: 'kill', origin: 'plugin', sessionId: `pty_${i}`, ok: true })
    }

    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(`${file}.1`).mode & 0o777).toBe(0o600)
    expect(statSync(file).size).toBeLessThanOrEqual(400)
    // Bounded: only the newest rotation survives, older records are gone.
    const all = [...lines(`${file}.1`), ...lines(file)]
    expect(all.length).toBeLessThan(20)
    expect(all.at(-1)?.sessionId).toBe('pty_19')
    expect(AUDIT_MAX_BYTES).toBe(1024 * 1024)
  })

  it('keeps an action working when its record cannot be written', () => {
    const dir = root()
    // A regular file where the state root should be: the append's mkdir fails.
    const blocker = join(dir, 'blocked')
    writeFileSync(blocker, '')
    const previous = setStateRoot(blocker)

    try {
      const session = manager.spawn({
        command: 'sleep',
        args: ['30'],
        description: 'audit failure',
      })
      spawned.push(session.id)
      expect(manager.get(session.id)?.status).toBe('running')
      expect(manager.kill(session.id, true)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_PTY_STATE_DIR
      else process.env.OPENCODE_PTY_STATE_DIR = previous
    }
  })

  it('records spawn, input and kill once each, and never the environment', () => {
    const dir = root()
    const previous = setStateRoot(dir)
    try {
      const session = manager.spawn(
        {
          command: 'sleep',
          args: ['30', '--api-key', 'k-123'],
          description: 'audited',
          harness: 'claude-code',
          env: { PTY_AUDIT_SECRET: 'do-not-log' },
        },
        'web'
      )
      spawned.push(session.id)

      expect(manager.write(session.id, 'hello', 'web')).toBe(true)
      expect(manager.kill(session.id, true, 'web')).toBe(true)
      manager.bulkRemove(['pty_missing'], 'web')
      manager.restoreSessions(['pty_missing'], 'web')

      const records = lines(join(dir, 'audit.jsonl'))
      expect(records.map((record) => record.action)).toEqual([
        'spawn',
        'input',
        'kill',
        'bulk_remove',
        'restore',
      ])
      expect(records.map((record) => record.origin)).toEqual(['web', 'web', 'web', 'web', 'web'])
      expect(records.map((record) => record.ok)).toEqual([true, true, true, false, false])
      expect(records[0]?.args).toEqual(['30', '--api-key', '***'])
      // The harness the daemon was told about is recorded even though its own
      // route is not the MCP one.
      expect(records[0]?.harness).toBe('claude-code')
      const text = readFileSync(join(dir, 'audit.jsonl'), 'utf8')
      expect(text).not.toContain('do-not-log')
      expect(text).not.toContain('k-123')
      expect(text).not.toContain('hello')
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_PTY_STATE_DIR
      else process.env.OPENCODE_PTY_STATE_DIR = previous
    }
  })

  it('redacts a flag and its separate value, and caps an oversized one', () => {
    expect(redactArgs(['--password', 'x', 'plain'])).toEqual(['--password', '***', 'plain'])
    expect(redactArgs([`k=${'a'.repeat(400)}`])[0]?.endsWith('…')).toBe(true)
    expect(redactArgs(Array.from({ length: 40 }, () => 'a')).at(-1)).toBe('… (+8 more)')
  })

  it('maps the tool route to the audit origin', () => {
    try {
      setToolRoute('mcp')
      expect(toolOrigin()).toBe('mcp')
    } finally {
      setToolRoute('opencode')
    }
    expect(toolOrigin()).toBe('plugin')
  })
})

describe('the origin on the daemon wire', () => {
  it('distinguishes plugin, mcp and web for the same action', async () => {
    const dir = root()
    const previous = setStateRoot(dir)
    try {
      expect(auditFile()).toBe(join(dir, 'audit.jsonl'))
      const handler = createHandler()
      for (const origin of ['web', 'mcp', undefined] as (AuditOrigin | undefined)[]) {
        await handler('kill', {
          id: 'pty_missing',
          ...(origin === undefined ? {} : { origin }),
        })
      }
      const records = lines(join(dir, 'audit.jsonl'))
      expect(records.map((record) => record.action)).toEqual(['kill', 'kill', 'kill'])
      expect(records.map((record) => record.origin)).toEqual(['web', 'mcp', 'plugin'])
      expect(records.every((record) => record.ok === false)).toBe(true)
    } finally {
      if (previous === undefined) delete process.env.OPENCODE_PTY_STATE_DIR
      else process.env.OPENCODE_PTY_STATE_DIR = previous
    }
  })
})

function createHandler(): (method: string, params: Record<string, unknown>) => Promise<unknown> {
  const written: string[] = []
  const store = {
    getGeneration: () => 'gen-1',
    getRoot: () => '/archive',
    getRetention: () => ({ maxSessions: 5, maxAgeDays: 3, maxBytesPerSession: 10 }),
    updateRetention: () => 0,
    list: () => [],
    read: () => null,
  }
  const handle = createRequestHandler(store as never, new Map(), [])
  const socket = {
    write: (payload: string) => {
      written.push(payload)
    },
  } as never
  return async (method, params) => {
    await (handle(socket, { id: 1, method, params }) as unknown as Promise<void>)
    return written.at(-1)
  }
}
