import { describe, expect, it } from 'bun:test'

import {
  formatClock,
  formatDuration,
  formatDurationMs,
  groupSessionsByParent,
  parentSessionGroupTitle,
  sessionCommandLine,
  sessionDetailLine,
  sessionOrigin,
  sessionSourceBucket,
  sessionSidebarMeta,
  sessionTiming,
  sessionTooltip,
} from '../src/web/shared/session-meta.ts'
import type { PTYSessionInfo } from '../src/web/shared/types.ts'

function session(overrides: Partial<PTYSessionInfo> = {}): PTYSessionInfo {
  return {
    id: 'pty_meta',
    title: 'Session',
    command: 'ansible-playbook',
    args: ['site.yml', '--limit', 'host'],
    workdir: '/srv/ansible',
    status: 'running',
    notifyOnExit: false,
    timedOut: false,
    pid: 4242,
    createdAt: '2026-09-21T15:00:00.000Z',
    lineCount: 12,
    cols: 240,
    rows: 80,
    charCount: 3200,
    ...overrides,
  }
}

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a value in test')
  return value
}

describe('formatDuration', () => {
  it('picks a readable unit', () => {
    expect(formatDuration('2026-09-21T15:00:00.000Z', '2026-09-21T15:00:42.000Z')).toBe('42s')
    expect(formatDuration('2026-09-21T15:00:00.000Z', '2026-09-21T15:18:00.000Z')).toBe('18m')
    expect(formatDuration('2026-09-21T15:00:00.000Z', '2026-09-21T17:04:00.000Z')).toBe('2h 04m')
    expect(formatDuration('2026-09-21T15:00:00.000Z', '2026-09-23T18:00:00.000Z')).toBe('2d 3h')
  })

  it('returns nothing for nonsense input', () => {
    expect(formatDuration('not-a-date', '2026-09-21T15:00:00.000Z')).toBe('')
    expect(formatDuration('2026-09-21T15:00:00.000Z', '2026-09-21T14:00:00.000Z')).toBe('')
  })

  it('measures a running session against now', () => {
    // 90 s is reported as one full minute (the next minute is not reached yet).
    expect(formatDuration(new Date(Date.now() - 90_000).toISOString())).toBe('1m')
  })
})

describe('formatClock', () => {
  it('formats a timestamp as a local wall clock', () => {
    expect(formatClock('2026-09-21T15:00:00.000Z')).toMatch(/^\d{2}:\d{2}:\d{2}$/)
  })

  it('returns nothing when there is no usable time', () => {
    expect(formatClock(undefined)).toBe('')
    expect(formatClock('')).toBe('')
    expect(formatClock('yesterday')).toBe('')
  })
})

describe('sessionCommandLine', () => {
  it('includes the arguments', () => {
    expect(sessionCommandLine(session())).toBe('ansible-playbook site.yml --limit host')
  })
})

describe('sessionTiming', () => {
  it('describes a running session with its start and elapsed time', () => {
    const text = sessionTiming(session())

    expect(text).toContain('started ')
    expect(text).toContain('running ')
  })

  it('describes a finished session with start, end and duration', () => {
    const text = sessionTiming(session({ status: 'exited', endedAt: '2026-09-21T15:18:00.000Z' }))

    expect(text).toContain('started ')
    expect(text).toContain('ended ')
    expect(text).toContain('18m')
  })

  it('treats a killing session as still running', () => {
    expect(sessionTiming(session({ status: 'killing' }))).toContain('running ')
  })
})

describe('sessionDetailLine', () => {
  it('joins pid, timing, command and size', () => {
    const line = sessionDetailLine(
      session({ status: 'exited', endedAt: '2026-09-21T15:18:00.000Z' })
    )

    expect(line).toContain('PID 4242')
    expect(line).toContain('18m')
    expect(line).toContain('ansible-playbook site.yml --limit host')
    expect(line).toContain('12 lines')
  })
})

describe('sessionSidebarMeta', () => {
  it('keeps the timings and leaves the line count to the tooltip', () => {
    const line = sessionSidebarMeta(
      session({ status: 'exited', endedAt: '2026-09-21T15:18:00.000Z' })
    )

    expect(line).toContain('PID 4242')
    expect(line).toContain('18m')
    expect(line).not.toContain('lines')
  })
})

describe('sessionTooltip', () => {
  it('lists the id, command, size and workdir on separate lines', () => {
    expect(sessionTooltip(session()).split('\n')).toEqual([
      'pty_meta',
      'ansible-playbook site.yml --limit host',
      // The character count is here because a one-line, 85 kB TUI repaint looks
      // identical to an idle session without it.
      '12 lines · 3.1 kB · 240x80',
      'workdir: /srv/ansible',
    ])
  })

  it('includes the requesting OpenCode session when known', () => {
    const lines = sessionTooltip(
      session({ parentSessionId: 'ses_parent', parentAgent: 'build' })
    ).split('\n')

    expect(lines).toContain('parent session: ses_parent (build)')
  })
})

describe('groupSessionsByParent', () => {
  it('groups by parent and orders groups and children by newest activity', () => {
    const groups = groupSessionsByParent([
      session({
        id: 'b-old',
        parentSessionId: 'ses_b',
        parentAgent: 'build',
        createdAt: '2026-09-21T15:00:00.000Z',
      }),
      session({
        id: 'b-new',
        parentSessionId: 'ses_b',
        parentAgent: 'plan',
        createdAt: '2026-09-21T15:30:00.000Z',
      }),
      session({
        id: 'a-finished',
        parentSessionId: 'ses_a',
        status: 'exited',
        createdAt: '2026-09-21T14:00:00.000Z',
        endedAt: '2026-09-21T15:45:00.000Z',
      }),
    ])

    expect(groups.map((group) => group.parentSessionId)).toEqual(['ses_a', 'ses_b'])
    expect(groups[1]?.sessions.map((child) => child.id)).toEqual(['b-new', 'b-old'])
    expect(groups[1]?.parentAgent).toBe('plan')
  })

  it('keeps legacy sessions without a parent together', () => {
    const groups = groupSessionsByParent([session({ id: 'legacy' })])

    expect(groups).toHaveLength(1)
    expect(groups[0]?.key).toBe('')
    expect(groups[0]?.parentSessionId).toBeUndefined()
  })
})

describe('sessionOrigin', () => {
  it('names the OpenCode plugin and the agent that started a session', () => {
    expect(sessionOrigin({ source: 'opencode', parentAgent: 'build' })).toEqual({
      iconName: 'opencode',
      label: 'Started by the OpenCode plugin (build agent)',
    })
  })

  it('names the MCP harness from initialize', () => {
    expect(sessionOrigin({ source: 'mcp', harness: 'claude-code' })).toEqual({
      iconName: 'claude',
      label: 'Started through MCP by Claude Code',
    })
    expect(sessionOrigin({ source: 'mcp', harness: 'codex' })?.iconName).toBe('codex')
    expect(sessionOrigin({ source: 'mcp' })?.iconName).toBe('mcp')
  })

  it('has no marker for legacy sessions with no recorded origin', () => {
    expect(sessionOrigin({})).toBeNull()
  })
})

describe('sessionSourceBucket', () => {
  it('buckets by the surface that started the session', () => {
    expect(sessionSourceBucket({ source: 'opencode' })).toBe('opencode')
    expect(sessionSourceBucket({ source: 'mcp', harness: 'claude-code' })).toBe('claude')
    expect(sessionSourceBucket({ source: 'mcp', harness: 'codex' })).toBe('codex')
    expect(sessionSourceBucket({ source: 'mcp' })).toBe('mcp')
    expect(sessionSourceBucket({})).toBe('all')
  })
})

describe('parentSessionGroupTitle', () => {
  it('prefers a resolved OpenCode title', () => {
    const groups = groupSessionsByParent([
      session({ id: 'one', parentSessionId: 'ses_named', parentAgent: 'build' }),
    ])

    expect(parentSessionGroupTitle(required(groups[0]), { ses_named: 'Deployment work' })).toBe(
      'Deployment work'
    )
  })

  it('uses the title stored at spawn when the host can no longer resolve it', () => {
    const groups = groupSessionsByParent([
      session({
        id: 'one',
        parentSessionId: 'ses_gone',
        parentSessionTitle: 'Provision the staging host',
      }),
    ])

    expect(parentSessionGroupTitle(required(groups[0]), {})).toBe('Provision the staging host')
  })

  it('names an MCP group by its harness when no title was stored', () => {
    const groups = groupSessionsByParent([
      session({ id: 'one', parentSessionId: 'mcp-42', source: 'mcp', harness: 'claude-code' }),
    ])
    expect(parentSessionGroupTitle(required(groups[0]), {})).toBe('Claude Code')
  })

  it('falls back to the stable id and labels manual web API sessions', () => {
    const [missing] = groupSessionsByParent([
      session({ id: 'one', parentSessionId: 'ses_missing' }),
    ])
    const [manual] = groupSessionsByParent([session({ id: 'two', parentSessionId: 'web-api' })])

    expect(parentSessionGroupTitle(required(missing), {})).toBe('Session ses_missing')
    expect(parentSessionGroupTitle(required(manual), {})).toBe('Web API / manual')
  })
})

describe('formatDurationMs', () => {
  // Two presets out of ONE implementation, because two implementations is how a 90-second
  // run reads `1m 30s` in the sidebar and `2m` in the browser with nobody deciding either.
  const ninety = 90_000

  it('keeps the seconds below an hour in the precise preset', () => {
    expect(formatDurationMs(ninety, 'precise')).toBe('1m 30s')
    expect(formatDurationMs(65_000, 'precise')).toBe('1m 05s')
  })

  it('keeps only the leading unit in the compact preset', () => {
    // `1m`, not `2m`: the shared formatter TRUNCATES the minutes rather than rounding,
    // so a 90-second run reads as one minute. That understates by up to 59 seconds and it
    // is PRE-EXISTING behaviour in the web UI, not something the presets introduced.
    //
    // Pinned as observed on purpose. Rounding it would change every duration label the
    // browser shows, which is a decision for its own slice, not something to smuggle into
    // a consolidation - so the finding is recorded rather than acted on here.
    expect(formatDurationMs(ninety, 'compact')).toBe('1m')
    expect(formatDurationMs(65_000, 'compact')).toBe('1m')
  })

  // A run of exactly a minute has no seconds to add, so both presets agree. Two
  // different strings for the same duration would be a bug, not a preference.
  it('agrees when there is nothing extra to say', () => {
    expect(formatDurationMs(60_000, 'precise')).toBe('1m')
    expect(formatDurationMs(60_000, 'compact')).toBe('1m')
    expect(formatDurationMs(42_000, 'precise')).toBe('42s')
  })

  it('never writes days in the precise preset', () => {
    expect(formatDurationMs(31 * 3_600_000, 'precise')).toBe('31h')
    expect(formatDurationMs(31 * 3_600_000, 'compact')).toBe('1d 7h')
  })

  it('renders an unmeasurable duration as nothing', () => {
    expect(formatDurationMs(Number.NaN)).toBe('')
    expect(formatDurationMs(-5000)).toBe('')
    expect(formatDurationMs(0)).toBe('')
  })
})
