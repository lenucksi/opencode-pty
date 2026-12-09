import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { parseArgs, run } from '../src/admin/entry.ts'
import { readAuditTail } from '../src/admin/audit.ts'

const roots: string[] = []
const previous = process.env.OPENCODE_PTY_STATE_DIR

function fixture(content: string | null): string {
  const dir = mkdtempSync(join(tmpdir(), 'pty-audit-admin-'))
  roots.push(dir)
  process.env.OPENCODE_PTY_STATE_DIR = dir
  if (content !== null) writeFileSync(join(dir, 'audit.jsonl'), content, { mode: 0o600 })
  return join(dir, 'audit.jsonl')
}

function record(index: number): string {
  return JSON.stringify({
    ts: `2026-12-09T10:00:0${index}.000Z`,
    uid: 1000,
    origin: 'plugin',
    action: 'spawn',
    sessionId: `pty_${index}`,
    ok: true,
    command: 'echo',
  })
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
  if (previous === undefined) delete process.env.OPENCODE_PTY_STATE_DIR
  else process.env.OPENCODE_PTY_STATE_DIR = previous
})

async function capture(argv: string[]): Promise<{ code: number; text: string }> {
  const output: string[] = []
  const spy = spyOn(console, 'log').mockImplementation((line: string) => {
    output.push(line)
  })
  try {
    const code = await run(argv)
    return { code, text: output.join('\n') }
  } finally {
    spy.mockRestore()
  }
}

describe('agentterm-admin audit', () => {
  it('reads the last records without a daemon, tolerating a torn last line', async () => {
    fixture(`${record(1)}\n${record(2)}\n{"ts":"2026-12-09T10:00:03.000Z","act`)

    expect(parseArgs(['audit', '--tail', '2'])).toMatchObject({ command: 'audit', tail: 2 })

    const trail = readAuditTail(2)
    expect(trail.records.map((entry) => entry.sessionId)).toEqual(['pty_1', 'pty_2'])
    expect(trail.skipped).toBe(1)

    const { code, text } = await capture(['audit', '--tail', '1'])
    expect(code).toBe(0)
    expect(text).toContain('pty_2')
    expect(text).not.toContain('pty_1')
    expect(text).toContain('plugin')
  })

  it('prints JSON on request and tolerates a missing file', async () => {
    fixture(null)

    const missing = await capture(['audit', '--json'])
    expect(missing.code).toBe(0)
    expect(JSON.parse(missing.text)).toEqual([])

    fixture(`${record(7)}\n`)
    const found = await capture(['audit', '--json'])
    expect(found.code).toBe(0)
    expect((JSON.parse(found.text) as { sessionId: string }[])[0]?.sessionId).toBe('pty_7')
  })

  it('rejects a malformed --tail', () => {
    expect(() => parseArgs(['audit', '--tail', '0'])).toThrow('--tail must be a positive integer')
    expect(() => parseArgs(['audit', '--tail'])).toThrow('--tail needs a value')
  })
})
