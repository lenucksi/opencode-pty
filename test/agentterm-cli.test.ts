import { describe, expect, it, spyOn } from 'bun:test'

import { run } from '../src/cli/entry.ts'

describe('agentterm dispatcher', () => {
  it('prints usage with no command and exits zero', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await run([])).toBe(0)
      expect(String(log.mock.calls[0]?.[0])).toContain('agentterm <command>')
    } finally {
      log.mockRestore()
    }
  })

  it('routes install, mcp install and admin without starting a server', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      expect(await run(['install', '--harness=claude'])).toBe(0)
      expect(await run(['mcp', 'install', '--harness=claude'])).toBe(0)
      expect(await run(['admin', '--help'])).toBe(0)
      expect(String(log.mock.calls.at(-1)?.[0])).toContain('Usage:')
    } finally {
      log.mockRestore()
    }
  })

  it('refuses an unknown command with exit 2 and names it', async () => {
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await run(['nonsense'])).toBe(2)
      expect(String(error.mock.calls[0]?.[0])).toContain("unknown command 'nonsense'")
    } finally {
      error.mockRestore()
    }
  })
})
