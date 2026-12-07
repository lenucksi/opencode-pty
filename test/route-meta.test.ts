import { afterEach, describe, expect, it } from 'bun:test'
import { basename } from 'node:path'

import { setToolRoute } from '../src/plugin/pty/tools/description.ts'
import { currentHarness, routeTitle, setHarness } from '../src/plugin/pty/tools/route-meta.ts'

afterEach(() => {
  setHarness(undefined)
  setToolRoute('opencode')
})

describe('route metadata', () => {
  it('holds the harness name for a spawn on this route', () => {
    setHarness('claude-code')
    expect(currentHarness()).toBe('claude-code')
  })

  it('treats blank and missing names as absent', () => {
    setHarness('   ')
    expect(currentHarness()).toBeUndefined()
    setHarness(undefined)
    expect(currentHarness()).toBeUndefined()
  })

  it('names the MCP group after the harness and its project, never the plugin route', () => {
    setToolRoute('mcp')
    setHarness('claude-code')
    expect(routeTitle()).toBe(`Claude Code · ${basename(process.cwd())}`)
    setHarness(undefined)
    expect(routeTitle()).toBe(`MCP client · ${basename(process.cwd())}`)
    setToolRoute('opencode')
    expect(routeTitle()).toBeUndefined()
  })
})
