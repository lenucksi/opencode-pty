import { describe, expect, it } from 'bun:test'

import { harnessIconName, harnessLabel } from '../src/shared/harness.ts'

describe('harnessLabel', () => {
  it('names the harnesses people recognise and passes anything else through', () => {
    expect(harnessLabel('claude-code')).toBe('Claude Code')
    expect(harnessLabel('Codex')).toBe('Codex')
    expect(harnessLabel('opencode')).toBe('OpenCode')
    expect(harnessLabel('some client')).toBe('some client')
  })

  it('has a name for a handshake that carried none', () => {
    expect(harnessLabel(undefined)).toBe('MCP client')
    expect(harnessLabel('   ')).toBe('MCP client')
  })
})

describe('harnessIconName', () => {
  it('uses the same mapping as the label', () => {
    expect(harnessIconName('claude-code')).toBe('claude')
    expect(harnessIconName('codex')).toBe('codex')
    expect(harnessIconName('opencode')).toBe('opencode')
    expect(harnessIconName('other')).toBe('mcp')
    expect(harnessIconName(undefined)).toBe('mcp')
  })
})
