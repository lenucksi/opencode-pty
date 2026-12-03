import { describe, expect, test } from 'bun:test'

import { addPtySystemHint, PTY_SYSTEM_HINT, PTY_SYSTEM_HINT_KEY } from '../src/v2/system-hint.ts'

describe('the always-on PTY routing rule', () => {
  test('separates long-running work from one-off commands and names the skill', () => {
    for (const phrase of [
      'Long-running vs one-off',
      'the human should be able to follow its output live',
      'Ansible plays',
      'unit/E2E suites',
      'timeoutSeconds',
      'pty_read',
      'head/tail',
      '`pty-usage` skill',
    ]) {
      expect(PTY_SYSTEM_HINT).toContain(phrase)
    }
  })

  test('adds one keyed text part per request', () => {
    const system: {
      type: 'text'
      text: string
      metadata?: Record<string, unknown>
    }[] = [{ type: 'text', text: 'keep this' }]
    addPtySystemHint(system)
    addPtySystemHint(system)

    expect(system).toHaveLength(2)
    expect(system[0]?.text).toBe('keep this')
    expect(system[1]?.type).toBe('text')
    expect(system[1]?.text).toBe(PTY_SYSTEM_HINT)
    expect(system[1]?.metadata?.key).toBe(PTY_SYSTEM_HINT_KEY)
  })

  test('does not duplicate a part left by an earlier registration', () => {
    const system = [
      { type: 'text' as const, text: PTY_SYSTEM_HINT, metadata: { key: PTY_SYSTEM_HINT_KEY } },
    ]
    addPtySystemHint(system)
    expect(system).toHaveLength(1)
  })
})
