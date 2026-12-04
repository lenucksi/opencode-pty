import { describe, expect, it } from 'bun:test'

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
