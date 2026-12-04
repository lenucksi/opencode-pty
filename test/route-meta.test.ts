import { afterEach, describe, expect, it } from 'bun:test'

import { currentHarness, setHarness } from '../src/plugin/pty/tools/route-meta.ts'

afterEach(() => setHarness(undefined))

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
})
