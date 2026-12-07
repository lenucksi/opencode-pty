import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { SearchMatch } from '../src/plugin/pty/buffer.ts'
import { RingBuffer } from '../src/plugin/pty/buffer.ts'
import { manager } from '../src/plugin/pty/manager.ts'
import { sessionUpdateCallbacks } from '../src/plugin/pty/manager-notifications.ts'
import type { BoundedReadResult, BoundedSearchResult } from '../src/plugin/pty/output-manager.ts'
import { ptyList } from '../src/plugin/pty/tools/list.ts'
import { ptyRead } from '../src/plugin/pty/tools/read.ts'
import { ptySpawn } from '../src/plugin/pty/tools/spawn.ts'
import { ptyWait } from '../src/plugin/pty/tools/wait.ts'
import type { PTYSessionInfo } from '../src/plugin/pty/types.ts'

/**
 * A `manager.read` result for a buffer of whole lines.
 *
 * The accounting fields are not optional decoration: `pty_read` decides whether
 * to claim "end of buffer" from them, so a mock that omitted them would have let
 * a regression in that decision pass.
 */
function boundedRead(
  lines: string[],
  overrides: Partial<BoundedReadResult> = {}
): BoundedReadResult {
  const shownChars = lines.reduce((sum, line) => sum + line.length, 0)
  return {
    lines,
    slices: lines.map((text) => ({
      text,
      shownChars: text.length,
      totalChars: text.length,
      truncated: false,
    })),
    totalLines: lines.length,
    offset: 0,
    hasMore: false,
    shownChars,
    bufferChars: shownChars,
    truncatedLines: 0,
    nextSince: null,
    since: 0,
    ...overrides,
  }
}

/** A `manager.search` result for a set of whole matching lines. */
function boundedSearch(
  matches: SearchMatch[],
  overrides: Partial<BoundedSearchResult> = {}
): BoundedSearchResult {
  return {
    matches,
    totalMatches: matches.length,
    totalLines: matches.length,
    hasMore: false,
    offset: 0,
    shownChars: matches.reduce((sum, match) => sum + match.text.length, 0),
    truncatedLines: 0,
    ...overrides,
  }
}

const readCtx = {
  sessionID: 'parent',
  messageID: 'msg',
  agent: 'agent',
  abort: new AbortController().signal,
  metadata: () => {},
  ask: async () => {},
  directory: '/tmp',
  worktree: '/tmp',
}

describe('PTY Tools', () => {
  afterAll(() => {
    mock.restore()
  })
  describe('ptySpawn', () => {
    beforeEach(() => {
      spyOn(manager, 'spawn').mockImplementation((opts) => ({
        id: 'test-session-id',
        title: opts.title || 'Test Session',
        command: opts.command,
        args: opts.args || [],
        workdir: opts.workdir || '/tmp',
        pid: 12345,
        status: 'running',
        notifyOnExit: opts.notifyOnExit ?? false,
        timeoutSeconds: opts.timeoutSeconds,
        timedOut: false,
        createdAt: new Date().toISOString(),
        lineCount: 0,
        cols: 240,
        rows: 80,
        charCount: 0,
      }))
    })

    it('reports the cause when the spawn fails', async () => {
      spyOn(manager, 'spawn').mockImplementation(() => {
        throw new Error('ENOEXEC: script is not executable')
      })

      const ctx = {
        sessionID: 'parent-session-id',
        messageID: 'msg-1',
        agent: 'test-agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }

      await expect(
        ptySpawn.execute(
          { command: '/tmp/opencode/esp_monitor.sh', args: [], description: 'Monitor' },
          ctx
        )
      ).rejects.toThrow(/ENOEXEC/)
    })

    it('should spawn a PTY session with minimal args', async () => {
      const ctx = {
        sessionID: 'parent-session-id',
        messageID: 'msg-1',
        agent: 'test-agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }
      const args = {
        command: 'echo',
        args: ['hello'],
        description: 'Test session',
      }

      const result = await ptySpawn.execute(args, ctx)

      expect(manager.spawn).toHaveBeenCalledWith({
        command: 'echo',
        args: ['hello'],
        description: 'Test session',
        parentSessionId: 'parent-session-id',
        parentAgent: 'test-agent',
        parentSessionTitle: undefined,
        source: 'opencode',
        harness: undefined,
        workdir: undefined,
        env: undefined,
        title: undefined,
        notifyOnExit: undefined,
        timeoutSeconds: undefined,
      })

      expect(result).toContain('<pty_spawned id=')
      expect(result).toContain('ID: test-session-id')
      expect(result).toContain('Command: echo hello')
      expect(result).toContain('NotifyOnExit: false')
      expect(result).toContain('TimeoutSeconds: none')
      expect(result).toContain('</pty_spawned>')
      expect(result).not.toContain('<system_reminder>')
    })

    it('should spawn with all optional args', async () => {
      const ctx = {
        sessionID: 'parent-session-id',
        messageID: 'msg-2',
        agent: 'test-agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }
      const args = {
        command: 'bun',
        args: ['script.ts'],
        workdir: '/home/user',
        env: { NODE_ENV: 'test' },
        title: 'My Bun Session',
        description: 'Running Bun script',
        notifyOnExit: true,
        timeoutSeconds: 60,
      }

      const result = await ptySpawn.execute(args, ctx)

      expect(manager.spawn).toHaveBeenCalledWith({
        command: 'bun',
        args: ['script.ts'],
        workdir: '/home/user',
        env: { NODE_ENV: 'test' },
        title: 'My Bun Session',
        description: 'Running Bun script',
        parentSessionId: 'parent-session-id',
        parentAgent: 'test-agent',
        parentSessionTitle: undefined,
        source: 'opencode',
        harness: undefined,
        notifyOnExit: true,
        timeoutSeconds: 60,
      })

      expect(result).toContain('Title: My Bun Session')
      expect(result).toContain('Workdir: /home/user')
      expect(result).toContain('Command: bun script.ts')
      expect(result).toContain('PID: 12345')
      expect(result).toContain('Status: running')
      expect(result).toContain('NotifyOnExit: true')
      expect(result).toContain('TimeoutSeconds: 60')
      expect(result).toContain('<system_reminder>')
      expect(result).toContain(
        'Completion signal for this session is the future `<pty_exited>` message.'
      )
      expect(result).toContain(
        'If you only need to know whether the command finished, do not call `pty_read`; wait for `<pty_exited>`.'
      )
      expect(result).toContain(
        'Never use sleep plus `pty_read` loops to check completion for this session.'
      )
      expect(result).toContain('</system_reminder>')
    })
  })

  describe('ptyRead', () => {
    beforeEach(() => {
      spyOn(manager, 'get').mockReturnValue({
        id: 'test-session-id',
        title: 'Test Session',
        description: 'A session for testing',
        command: 'echo',
        args: ['hello'],
        workdir: '/tmp',
        status: 'running',
        notifyOnExit: false,
        timeoutSeconds: undefined,
        timedOut: false,
        pid: 12345,
        createdAt: new Date().toISOString(),
        lineCount: 2,
        cols: 240,
        rows: 80,
        charCount: 80,
      })
      spyOn(manager, 'read').mockReturnValue(boundedRead(['line 1', 'line 2']))
      spyOn(manager, 'search').mockReturnValue(
        boundedSearch([{ lineNumber: 1, text: 'line 1' }], { totalLines: 2 })
      )
    })

    it('should read output without pattern', async () => {
      const args = { id: 'test-session-id' }
      const ctx = {
        sessionID: 'parent',
        messageID: 'msg',
        agent: 'agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }

      const result = await ptyRead.execute(args, ctx)

      expect(manager.get).toHaveBeenCalledWith('test-session-id')
      expect(manager.read).toHaveBeenCalledWith('test-session-id', 0, 500, 100000)
      expect(result).toContain('<pty_output id="test-session-id" status="running" chars="12/12">')
      expect(result).toContain('00001| line 1')
      expect(result).toContain('00002| line 2')
      expect(result).toContain('(End of buffer - 2 lines, 12 chars)')
      expect(result).toContain('</pty_output>')
    })

    it('should include notifyOnExit reminder for running sessions', async () => {
      spyOn(manager, 'get').mockReturnValue({
        id: 'test-session-id',
        title: 'Test Session',
        description: 'A session for testing',
        command: 'echo',
        args: ['hello'],
        workdir: '/tmp',
        status: 'running',
        notifyOnExit: true,
        timeoutSeconds: undefined,
        timedOut: false,
        pid: 12345,
        createdAt: new Date().toISOString(),
        lineCount: 2,
        cols: 240,
        rows: 80,
        charCount: 80,
      })

      const args = { id: 'test-session-id' }
      const ctx = {
        sessionID: 'parent',
        messageID: 'msg',
        agent: 'agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }

      const result = await ptyRead.execute(args, ctx)

      expect(result).toContain('<system_reminder>')
      expect(result).toContain('This session was started with `notifyOnExit=true`.')
      expect(result).toContain(
        'Completion signal is the future `<pty_exited>` message, not repeated `pty_read` calls.'
      )
      expect(result).toContain(
        'If you only need to know whether the command finished, stop polling and wait for `<pty_exited>`.'
      )
      expect(result).toContain('</system_reminder>')
    })

    it('should read with pattern', async () => {
      const args = { id: 'test-session-id', pattern: 'line' }
      const ctx = {
        sessionID: 'parent',
        messageID: 'msg',
        agent: 'agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }

      const result = await ptyRead.execute(args, ctx)

      expect(manager.search).toHaveBeenCalledWith('test-session-id', /line/, 0, 500, 100000)
      expect(result).toContain('<pty_output id="test-session-id" status="running" pattern="line">')
      expect(result).toContain('00001| line 1')
      expect(result).toContain('(1 match from 2 total lines)')
    })

    it('should throw for invalid session', async () => {
      spyOn(manager, 'get').mockReturnValue(null)

      const args = { id: 'invalid-id' }
      const ctx = {
        sessionID: 'parent',
        messageID: 'msg',
        agent: 'agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }

      expect(ptyRead.execute(args, ctx)).rejects.toThrow("PTY session 'invalid-id' not found")
    })

    it('should throw for invalid regex', async () => {
      const args = { id: 'test-session-id', pattern: '[invalid' }
      const ctx = {
        sessionID: 'parent',
        messageID: 'msg',
        agent: 'agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }

      expect(ptyRead.execute(args, ctx)).rejects.toThrow(
        'Potentially dangerous regex pattern rejected'
      )
    })

    it('reports when no lines match the pattern', async () => {
      spyOn(manager, 'search').mockReturnValue(boundedSearch([], { totalLines: 2 }))

      const result = await ptyRead.execute({ id: 'test-session-id', pattern: 'zzz' }, readCtx)

      expect(result).toContain("No lines matched the pattern 'zzz'.")
      expect(result).toContain('Total lines in buffer: 2')
      expect(result).toContain('pattern="zzz"')
    })

    it('passes ignoreCase to the search regex', async () => {
      let captured: RegExp | undefined
      spyOn(manager, 'search').mockImplementation(((
        _id: string,
        pattern: RegExp
      ): ReturnType<typeof manager.search> => {
        captured = pattern
        return boundedSearch([{ lineNumber: 1, text: 'LINE 1' }], { totalLines: 2 })
      }) as typeof manager.search)

      await ptyRead.execute({ id: 'test-session-id', pattern: 'line', ignoreCase: true }, readCtx)

      expect(captured?.flags).toContain('i')
    })

    it('paginates plain reads when more lines are available', async () => {
      spyOn(manager, 'read').mockReturnValue(
        boundedRead(['line 1'], { hasMore: true, totalLines: 10, nextSince: 6 })
      )

      const result = await ptyRead.execute({ id: 'test-session-id' }, readCtx)

      expect(result).toContain('Buffer has more. Use offset=1 to read beyond line 1')
      expect(result).toContain('since=6 to continue exactly where this result stopped')
    })

    it('reports an empty buffer', async () => {
      spyOn(manager, 'read').mockReturnValue(boundedRead([]))

      const result = await ptyRead.execute({ id: 'test-session-id' }, readCtx)

      expect(result).toContain('(No output available - buffer is empty)')
      expect(result).toContain('Total lines: 0')
    })

    it('adds a timeout reminder for timed-out sessions', async () => {
      spyOn(manager, 'get').mockReturnValue({
        id: 'test-session-id',
        title: 'Test Session',
        command: 'echo',
        args: ['hello'],
        workdir: '/tmp',
        status: 'exited',
        notifyOnExit: false,
        timeoutSeconds: 5,
        timedOut: true,
        pid: 12345,
        createdAt: new Date().toISOString(),
        lineCount: 2,
        cols: 240,
        rows: 80,
        charCount: 80,
      })

      const result = await ptyRead.execute({ id: 'test-session-id' }, readCtx)

      expect(result).toContain('This session was auto-killed after reaching `timeoutSeconds=5`.')
    })

    it('throws when the search result disappears mid-read', async () => {
      spyOn(manager, 'search').mockReturnValue(null)

      expect(ptyRead.execute({ id: 'test-session-id', pattern: 'line' }, readCtx)).rejects.toThrow(
        "PTY session 'test-session-id' not found"
      )
    })

    it('throws when the read result disappears mid-read', async () => {
      spyOn(manager, 'read').mockReturnValue(null)

      expect(ptyRead.execute({ id: 'test-session-id' }, readCtx)).rejects.toThrow(
        "PTY session 'test-session-id' not found"
      )
    })
  })

  describe('ptyList', () => {
    it('should list active sessions', async () => {
      const mockSessions = [
        {
          id: 'pty_123',
          title: 'Test Session',
          command: 'echo',
          args: ['hello'],
          status: 'running' as const,
          notifyOnExit: false,
          timeoutSeconds: undefined,
          timedOut: false,
          pid: 12345,
          lineCount: 10,
          cols: 240,
          rows: 80,
          charCount: 400,
          workdir: '/tmp',
          createdAt: new Date('2023-01-01T00:00:00Z').toISOString(),
        },
      ]
      spyOn(manager, 'list').mockReturnValue(mockSessions)

      const result = await ptyList.execute(
        {},
        {
          sessionID: 'parent',
          messageID: 'msg',
          agent: 'agent',
          abort: new AbortController().signal,
          metadata: () => {},
          ask: async () => {},
          directory: '/tmp',
          worktree: '/tmp',
        }
      )

      expect(manager.list).toHaveBeenCalled()
      expect(result).toContain('<pty_list>')
      expect(result).toContain('[pty_123] Test Session')
      expect(result).toContain('Command: echo hello')
      expect(result).toContain('Status: running')
      expect(result).toContain('PID: 12345')
      expect(result).toContain('Lines: 10')
      expect(result).toContain('Workdir: /tmp')
      expect(result).toContain('Showing: 1 of 1 matching session(s)')
      expect(result).toContain('</pty_list>')
    })

    it('bounds the output and filters by pattern and status', async () => {
      const base = {
        command: 'bun',
        args: ['run', 'task'],
        notifyOnExit: false,
        timeoutSeconds: undefined,
        timedOut: false,
        pid: 42,
        lineCount: 1,
        charCount: 10,
        cols: 240,
        rows: 80,
        workdir: '/repo',
        createdAt: '2026-01-01T00:00:00.000Z',
      }
      const sessions: PTYSessionInfo[] = Array.from({ length: 60 }, (_, index) => ({
        ...base,
        id: `pty_${index}`,
        title: index % 2 === 0 ? 'api' : 'build',
        status: index % 2 === 0 ? ('running' as const) : ('exited' as const),
      }))
      spyOn(manager, 'list').mockReturnValue(sessions)

      const result = await ptyList.execute(
        { pattern: 'build', status: 'exited', limit: 5 },
        {
          sessionID: 'parent',
          messageID: 'msg',
          agent: 'agent',
          abort: new AbortController().signal,
          metadata: () => {},
          ask: async () => {},
          directory: '/repo',
          worktree: '/repo',
        }
      )

      expect(result).toContain('filter: "build", status: exited')
      expect(result).toContain('Showing: 5 of 30 matching session(s)')
      expect(result).toContain('truncated: 25 more')
      expect(result).not.toContain('[pty_0] api')

      const page = await ptyList.execute(
        { pattern: 'build', status: 'exited', limit: 5, offset: 10 },
        {
          sessionID: 'parent',
          messageID: 'msg',
          agent: 'agent',
          abort: new AbortController().signal,
          metadata: () => {},
          ask: async () => {},
          directory: '/repo',
          worktree: '/repo',
        }
      )
      expect(page).toContain('Showing: 5 of 30 matching session(s) from offset 10')
    })

    it('should handle no sessions', async () => {
      spyOn(manager, 'list').mockReturnValue([])

      const result = await ptyList.execute(
        {},
        {
          sessionID: 'parent',
          messageID: 'msg',
          agent: 'agent',
          abort: new AbortController().signal,
          metadata: () => {},
          ask: async () => {},
          directory: '/tmp',
          worktree: '/tmp',
        }
      )

      // The listing opens with the generation so a caller can tell which boot
      // its session ids belong to.
      expect(result).toMatch(/^<pty_list>\nGeneration: .+\nNo PTY sessions\.\n<\/pty_list>$/)
    })
  })

  describe('ptyWait', () => {
    function makeSession(overrides: Partial<PTYSessionInfo> = {}): PTYSessionInfo {
      return {
        id: 'test-session-id',
        title: 'Test Session',
        description: 'A session for testing',
        command: 'echo',
        args: ['hello'],
        workdir: '/tmp',
        status: 'exited',
        notifyOnExit: false,
        timeoutSeconds: undefined,
        timedOut: false,
        exitCode: 0,
        pid: 12345,
        createdAt: new Date().toISOString(),
        lineCount: 2,
        cols: 240,
        rows: 80,
        charCount: 80,
        ...overrides,
      } as PTYSessionInfo
    }

    const ctx = {
      sessionID: 'parent',
      messageID: 'msg',
      agent: 'agent',
      abort: new AbortController().signal,
      metadata: () => {},
      ask: async () => {},
      directory: '/tmp',
      worktree: '/tmp',
    }

    beforeEach(() => {
      expect(sessionUpdateCallbacks).toHaveLength(0)
    })

    it('returns a complete <pty_waited> block for an exited session', async () => {
      spyOn(manager, 'get').mockReturnValue(makeSession())
      spyOn(manager, 'read').mockReturnValue(boundedRead(['build succeeded', 'server started']))

      const result = await ptyWait.execute({ id: 'test-session-id' }, ctx)

      expect(result).toContain('<pty_waited id="test-session-id"')
      expect(result).toContain('ID: test-session-id')
      expect(result).toContain('Title: Test Session')
      expect(result).toContain('Command: echo hello')
      expect(result).toContain('Status: exited')
      expect(result).toContain('Exit: 0')
      expect(result).toContain('Output Lines: 2')
      expect(result).toContain('</pty_waited>')
      expect(sessionUpdateCallbacks).toHaveLength(0)
    })

    it('includes a tail of the last 20 buffer lines', async () => {
      spyOn(manager, 'get').mockReturnValue(makeSession({ lineCount: 25 }))
      spyOn(manager, 'read').mockReturnValue(
        boundedRead(['line 6', 'line 7', 'line 8'], { offset: 5, totalLines: 25, since: 30 })
      )

      const result = await ptyWait.execute({ id: 'test-session-id' }, ctx)

      expect(manager.read).toHaveBeenCalledWith('test-session-id', 5, 20, 100000)
      expect(result).toContain('00006| line 6')
      expect(result).toContain('00007| line 7')
      expect(sessionUpdateCallbacks).toHaveLength(0)
    })

    it('waits for a running session until it exits', async () => {
      spyOn(manager, 'get').mockReturnValue(makeSession({ status: 'running', exitCode: undefined }))
      spyOn(manager, 'read').mockReturnValue(boundedRead([]))

      const pending = ptyWait.execute({ id: 'test-session-id' }, ctx)
      expect(sessionUpdateCallbacks).toHaveLength(1)

      const callback = sessionUpdateCallbacks[0]
      if (!callback) {
        throw new Error('ptyWait did not register a session update callback')
      }
      callback(makeSession())

      const result = await pending

      expect(result).toContain('Status: exited')
      expect(result).toContain('Exit: 0')
      expect(result).toContain('</pty_waited>')
      expect(sessionUpdateCallbacks).toHaveLength(0)
    })

    it('returns <pty_wait_timeout> when the session stays running past timeoutSeconds', async () => {
      spyOn(manager, 'get').mockReturnValue(makeSession({ status: 'running', exitCode: undefined }))

      const result = await ptyWait.execute({ id: 'test-session-id', timeoutSeconds: 0.05 }, ctx)

      expect(result).toContain('<pty_wait_timeout id=')
      expect(result).toContain('still running after 0.05s')
      expect(result).toContain('</pty_wait_timeout>')
      expect(sessionUpdateCallbacks).toHaveLength(0)
    })

    it('reports the exit signal when no exit code is present', async () => {
      spyOn(manager, 'get').mockReturnValue(
        makeSession({ exitCode: undefined, exitSignal: 15, lineCount: 0 })
      )
      spyOn(manager, 'read').mockReturnValue(boundedRead([]))

      const result = await ptyWait.execute({ id: 'test-session-id' }, ctx)

      expect(result).toContain('Exit: unknown, signal: 15')
      expect(result).not.toContain('Tail:')
      expect(sessionUpdateCallbacks).toHaveLength(0)
    })

    it('throws when the session does not exist', async () => {
      spyOn(manager, 'get').mockReturnValue(null)

      expect(ptyWait.execute({ id: 'missing-session' }, ctx)).rejects.toThrow(
        "PTY session 'missing-session' not found"
      )
      expect(sessionUpdateCallbacks).toHaveLength(0)
    })
  })

  describe('RingBuffer', () => {
    it('should append and read lines', () => {
      const buffer = new RingBuffer(100) // Large buffer to avoid truncation
      buffer.append('line1\nline2\nline3')

      expect(buffer.length).toBe(3) // Number of lines after splitting
      expect(buffer.read()).toEqual(['line1', 'line2', 'line3'])
      expect(buffer.readRaw()).toBe('line1\nline2\nline3') // Raw buffer preserves newlines
    })

    it('should handle offset and limit', () => {
      const buffer = new RingBuffer(100)
      buffer.append('line1\nline2\nline3\nline4')

      expect(buffer.read(1, 2)).toEqual(['line2', 'line3'])
      expect(buffer.readRaw()).toBe('line1\nline2\nline3\nline4')
    })

    it('should search with regex', () => {
      const buffer = new RingBuffer(100)
      buffer.append('hello world\nfoo bar\nhello test')

      const matches = buffer.search(/hello/)
      expect(matches).toEqual([
        { lineNumber: 1, text: 'hello world' },
        { lineNumber: 3, text: 'hello test' },
      ])
    })

    it('should clear buffer', () => {
      const buffer = new RingBuffer(100)
      buffer.append('line1\nline2')
      expect(buffer.length).toBe(2)

      buffer.clear()
      expect(buffer.length).toBe(0)
      expect(buffer.read()).toEqual([])
      expect(buffer.readRaw()).toBe('')
    })

    it('should truncate buffer at byte level when exceeding max', () => {
      const buffer = new RingBuffer(10) // Small buffer for testing
      buffer.append('line1\nline2\nline3\nline4')

      // Input is 'line1\nline2\nline3\nline4' (23 chars)
      // With buffer size 10, keeps last 10 chars: 'ine3\nline4'
      expect(buffer.readRaw()).toBe('ine3\nline4')
      expect(buffer.read()).toEqual(['ine3', 'line4'])
      expect(buffer.length).toBe(2)
    })
  })
})
