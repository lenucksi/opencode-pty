import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import { parseArgs, printHuman, run } from '../src/admin/entry.ts'

describe('agentterm-admin argument parsing', () => {
  it('reads a command, ids and flags', () => {
    const parsed = parseArgs([
      '--json',
      '--cleanup',
      '--socket',
      '/tmp/test.sock',
      '--state-dir',
      '/tmp/state',
      '--directory',
      '/tmp/project',
      '--runtime-dir',
      '/tmp/runtime',
      'stop',
      'pty_a',
      'pty_b',
    ])
    expect('help' in parsed).toBe(false)
    if ('help' in parsed) return
    expect(parsed.command).toBe('stop')
    expect(parsed.ids).toEqual(['pty_a', 'pty_b'])
    expect(parsed.json).toBe(true)
    expect(parsed.cleanup).toBe(true)
    expect(parsed.options.socketPath).toBe('/tmp/test.sock')
    expect(parsed.options.stateDir).toBe('/tmp/state')
    expect(parsed.directory).toBe('/tmp/project')
    expect(parsed.runtimeDir).toBe('/tmp/runtime')
  })

  it('refuses an unknown command or option', () => {
    expect(() => parseArgs(['nonsense'])).toThrow('unknown command')
    expect(() => parseArgs(['list', '--nope'])).toThrow('unknown option')
    expect(() => parseArgs(['--socket'])).toThrow('needs a value')
    expect(() => parseArgs([])).toThrow('no command given')
  })

  it('helps instead of running', () => {
    expect(parseArgs(['--help'])).toEqual({ help: true })
    expect(parseArgs(['-h'])).toEqual({ help: true })
  })

  it('parses the daemon lifecycle actions', () => {
    const parsed = parseArgs(['daemon', 'restart-all'])
    expect('help' in parsed).toBe(false)
    if ('help' in parsed) return
    expect(parsed.command).toBe('daemon')
    expect(parsed.daemonAction).toBe('restart-all')
    expect(() => parseArgs(['daemon', 'nonsense'])).toThrow('daemon needs one of')
  })

  it('parses list filters and rejects malformed values', () => {
    const parsed = parseArgs(['list', '--pattern', 'build', '--status', 'running', '--limit', '3'])
    expect('help' in parsed).toBe(false)
    if ('help' in parsed) return
    expect(parsed.pattern).toBe('build')
    expect(parsed.status).toBe('running')
    expect(parsed.limit).toBe(3)
    expect(() => parseArgs(['list', '--status', 'nope'])).toThrow('--status must be')
    expect(() => parseArgs(['list', '--limit', '0'])).toThrow('--limit must be')
  })
})

describe('agentterm-admin CLI', () => {
  let logs: ReturnType<typeof spyOn>
  let errors: ReturnType<typeof spyOn>
  let oldRuntime: string | undefined
  beforeEach(() => {
    logs = spyOn(console, 'log').mockImplementation(() => {})
    errors = spyOn(console, 'error').mockImplementation(() => {})
    oldRuntime = process.env.PTY_RUNTIME_DIR
  })
  afterEach(() => {
    logs.mockRestore()
    errors.mockRestore()
    if (oldRuntime === undefined) delete process.env.PTY_RUNTIME_DIR
    else process.env.PTY_RUNTIME_DIR = oldRuntime
  })

  it('prints a session table, doctor findings and inspect details as text', () => {
    printHuman('list', '1 session, 1 running', [
      { id: 'pty_1', status: 'running', command: 'sleep', args: ['30'], title: 'waiter' },
    ])
    expect(String(logs.mock.calls[1]?.[0])).toContain('pty_1  running  waiter  sleep 30')

    printHuman('doctor', 'no problems found', {})
    expect(logs).toHaveBeenCalledTimes(3) // the message, the row, the doctor message

    printHuman('inspect', 'pty_1: running', { id: 'pty_1', session: { status: 'running' } })
    expect(String(logs.mock.calls[4]?.[0])).toContain('"id": "pty_1"')
  })

  it('prints usage and exits zero on --help', async () => {
    expect(await run(['--help'])).toBe(0)
    expect(logs).toHaveBeenCalled()
    expect(String(logs.mock.calls[0]?.[0])).toContain('Usage:')
  })

  it('runs daemon status without starting one', async () => {
    const socketPath = `/tmp/opencode-pty-status-missing-${process.pid}.sock`
    expect(await run(['daemon', 'status', '--socket', socketPath])).toBe(0)
    expect(String(logs.mock.calls.at(-1)?.[0])).toContain('no daemon is running')
  })

  it('exits two on a parse error', async () => {
    expect(await run(['nonsense'])).toBe(2)
    expect(errors).toHaveBeenCalled()
  })

  it('reports a failed connection instead of throwing', async () => {
    // A socket under a file cannot be created, so the client fails before it
    // spawns anything. No daemon is started by the CLI just to answer a command.
    const code = await run(['--socket', '/dev/null/ptyd.sock', 'list'])
    expect(code).toBe(1)
    expect(errors).toHaveBeenCalled()
  })

  it('reports a missing daemon in JSON without starting one', async () => {
    const runtime = `/tmp/opencode-pty-cli-doctor-${process.pid}`
    const code = await run([
      '--json',
      '--runtime-dir',
      runtime,
      '--socket',
      `${runtime}/missing.sock`,
      'doctor',
    ])
    expect(code).toBe(1)
    const printed = String(logs.mock.calls[0]?.[0] ?? '')
    expect(printed).toContain('"command": "doctor"')
    expect(printed).toContain('no daemon answers')
  })

  it('prints findings as text without --json', async () => {
    const runtime = `/tmp/opencode-pty-cli-doctor-${process.pid}`
    const code = await run([
      '--runtime-dir',
      runtime,
      '--socket',
      `${runtime}/missing.sock`,
      'doctor',
    ])
    expect(code).toBe(1)
    expect(String(logs.mock.calls[0]?.[0])).toContain('no daemon answers')
  })
})
