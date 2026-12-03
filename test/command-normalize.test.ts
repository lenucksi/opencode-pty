import { afterAll, describe, expect, it } from 'bun:test'

import {
  buildFilterRejection,
  buildFilterWarning,
  buildStripNotice,
  findShellScript,
  scanSpawnCommand,
} from '../src/plugin/pty/command-normalize.ts'
import {
  parseOutputFilterMode,
  resolveOutputFilterMode,
  setOutputFilterMode,
  outputFilterMode,
} from '../src/plugin/pty/filter-mode.ts'

function scan(script: string) {
  return scanSpawnCommand('bash', ['-lc', script])
}

describe('findShellScript', () => {
  it('finds the script behind -lc and -c', () => {
    expect(findShellScript('bash', ['-lc', 'echo hi'])).toEqual({ index: 1, script: 'echo hi' })
    expect(findShellScript('/bin/sh', ['-c', 'echo hi'])).toEqual({ index: 1, script: 'echo hi' })
    expect(findShellScript('bash', ['-l'])).toBeNull()
    expect(findShellScript('echo', ['-c', 'echo hi'])).toBeNull()
  })
})

describe('scanSpawnCommand', () => {
  it('strips a top-level head', () => {
    const result = scan('git status --short | head -40')
    expect(result.filters).toHaveLength(1)
    expect(result.filters[0]).toMatchObject({ kind: 'head', safe: true, text: '| head -40' })
    expect(result.filters[0]?.hint).toContain('limit: 40')
    expect(result.strippedScript).toBe('git status --short')
  })

  it('allows an upstream 2>&1, the common ansible tail', () => {
    // 23 of the 34 measured cuts are exactly this shape.
    const result = scan('ansible-playbook site.yml 2>&1 | tail -10')
    expect(result.filters).toHaveLength(1)
    expect(result.filters[0]).toMatchObject({ kind: 'tail', safe: true })
    expect(result.strippedScript).toBe('ansible-playbook site.yml 2>&1')
  })

  it('strips a tail at the end of an && chain with cd, export and env assignments', () => {
    // The shape an agent actually spawns: the pipeline is nested in an AndOr,
    // not a top-level Statement.
    const script =
      'cd /repo && export TMPDIR=/tmp/x && set -o pipefail && ' +
      'ANSIBLE_FORCE_COLOR=0 ansible-playbook play.yml 2>&1 | tail -16'
    const result = scan(script)
    expect(result.filters).toHaveLength(1)
    expect(result.filters[0]).toMatchObject({ kind: 'tail', safe: true })
    expect(result.strippedScript).toBe(
      'cd /repo && export TMPDIR=/tmp/x && set -o pipefail && ' +
        'ANSIBLE_FORCE_COLOR=0 ansible-playbook play.yml 2>&1'
    )
  })

  it('leaves a filter whose exit status drives a following command', () => {
    const result = scan('ansible-playbook play.yml 2>&1 | tail -16 && echo next')
    expect(result.filters).toHaveLength(1)
    expect(result.filters[0]?.safe).toBe(false)
    expect(result.filters[0]?.reason).toContain('following command')
    expect(result.strippedScript).toBeNull()
  })

  it('strips several statements in one script', () => {
    const result = scan('git status | head -5; git log | tail -3')
    expect(result.filters).toHaveLength(2)
    expect(result.strippedScript).toBe('git status; git log')
  })

  it('leaves a streaming producer alone', () => {
    const result = scan('yes | head -1')
    expect(result.filters).toHaveLength(1)
    expect(result.filters[0]?.safe).toBe(false)
    expect(result.filters[0]?.reason).toContain('streams')
    expect(result.strippedScript).toBeNull()
  })

  it('does not touch control flow, substitutions or file redirects', () => {
    expect(scan('if git diff | grep -q x; then echo yes; fi').filters).toHaveLength(0)
    expect(scan('out=$(git log | head -1)').filters).toHaveLength(0)
    expect(scan('cmd > log 2>&1; tail -10 log').filters).toHaveLength(0)
  })

  it('does not strip byte selection or follow mode', () => {
    expect(scan('printf x | head -c 5').filters[0]?.safe).toBe(false)
    expect(scan('tail -f log | head -5').filters[0]?.safe).toBe(false)
  })

  it('leaves a filter with its own redirect alone', () => {
    const result = scan('cmd | head -5 > out.txt')
    expect(result.filters[0]?.safe).toBe(false)
    expect(result.strippedScript).toBeNull()
  })
})

describe('filter mode resolution', () => {
  afterAll(() => setOutputFilterMode('strip'))

  it('parses the four modes and booleans', () => {
    expect(parseOutputFilterMode('warn')).toBe('warn')
    expect(parseOutputFilterMode('REJECT')).toBe('reject')
    expect(parseOutputFilterMode(true)).toBe('strip')
    expect(parseOutputFilterMode(false)).toBe('off')
    expect(parseOutputFilterMode('nope')).toBeNull()
  })

  it('prefers the option, then the environment, then strip', () => {
    expect(resolveOutputFilterMode('warn', {})).toBe('warn')
    expect(resolveOutputFilterMode(undefined, { PTY_OUTPUT_FILTER: 'off' })).toBe('off')
    expect(resolveOutputFilterMode(undefined, {})).toBe('strip')
  })

  it('updates and reports the process mode', () => {
    expect(setOutputFilterMode('reject')).toBe('reject')
    expect(outputFilterMode()).toBe('reject')
    setOutputFilterMode('strip')
  })
})

describe('model-facing texts', () => {
  it('names the alternative in the warning and the rejection', () => {
    const filter = scan('git status | head -20').filters[0]
    if (filter === undefined) throw new Error('expected a filter')
    expect(buildFilterWarning([filter])).toContain('pty_read({ id, offset: 0, limit: 20 })')
    expect(buildFilterRejection([filter])).toContain('PTY spawn refused')
  })

  it('names what was removed and what stayed', () => {
    const result = scan('git status | head -5; yes | tail -2')
    if (result.filters.length !== 2) throw new Error('expected two filters')
    const text = buildStripNotice([result.filters[0]!], [result.filters[1]!])
    expect(text).toContain('Removed | head -5')
    expect(text).toContain('Left | tail -2')
  })
})
