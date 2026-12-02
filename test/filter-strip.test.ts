import { afterAll, beforeAll, describe, expect, it } from 'bun:test'

import { manager } from '../src/plugin/pty/manager.ts'
import { ptySpawn } from '../src/plugin/pty/tools/spawn.ts'
import { ManagedTestServer, RawOutputCollector } from './utils.ts'

type ToolResult = string | { output?: string }

function resultText(result: ToolResult): string {
  return typeof result === 'string' ? result : (result.output ?? '')
}

function sessionIdOf(text: string): string {
  const match = text.match(/ID: (\S+)/)
  if (match?.[1] === undefined) throw new Error(`no session id in: ${text}`)
  return match[1]
}

function context(sessionID: string) {
  return {
    sessionID,
    messageID: 'msg-filter',
    agent: 'test-agent',
    abort: new AbortController().signal,
    metadata: () => {},
    ask: async () => {},
    directory: '/tmp',
    worktree: '/tmp',
  }
}

describe('pty_spawn filter handling', () => {
  let server: ManagedTestServer
  let stack: DisposableStack

  beforeAll(async () => {
    server = await ManagedTestServer.create()
    stack = new DisposableStack()
    stack.use(server)
  })

  afterAll(() => {
    stack.dispose()
    manager.clearAllSessions()
  })

  it('strips a safe head and keeps both lines in the buffer', async () => {
    await using collector = new RawOutputCollector()
    const result = await ptySpawn.execute(
      {
        command: 'bash',
        args: ['-lc', "printf 'alpha\\nbeta\\n' | head -1"],
        description: 'strip fixture',
        filterMode: 'strip',
      },
      context('filter-strip-session') as never
    )

    const text = resultText(result)
    expect(text).toContain('<pty_spawned')
    expect(text).toContain('<pty_filter_stripped>')
    const commandLine = text.split('\n').find((line) => line.startsWith('Command:'))
    expect(commandLine).toBeDefined()
    expect(commandLine).not.toContain('head')
    const id = sessionIdOf(text)
    const output = await collector.waitFor(id, (chunk) => chunk.includes('beta'), 2000)
    expect(output).toContain('alpha')
    expect(output).toContain('beta')
    manager.kill(id, true)
  })

  it('warns without stripping when asked', async () => {
    await using collector = new RawOutputCollector()
    const result = await ptySpawn.execute(
      {
        command: 'bash',
        args: ['-lc', "printf 'alpha\\nbeta\\n' | head -1"],
        description: 'warn fixture',
        filterMode: 'warn',
      },
      context('filter-warn-session') as never
    )

    const text = resultText(result)
    expect(text).toContain('<pty_filter_warning>')
    expect(text).toContain('pty_read')
    const id = sessionIdOf(text)
    await collector.waitFor(id, (chunk) => chunk.includes('alpha'), 2000)
    await Bun.sleep(200)
    expect(collector.get(id)).not.toContain('beta')
    manager.kill(id, true)
  })

  it('leaves the command alone when the mode is off', async () => {
    await using collector = new RawOutputCollector()
    const result = await ptySpawn.execute(
      {
        command: 'bash',
        args: ['-lc', "printf 'alpha\\nbeta\\n' | head -1"],
        description: 'off fixture',
        filterMode: 'off',
      },
      context('filter-off-session') as never
    )

    const text = resultText(result)
    expect(text).not.toContain('<pty_filter')
    const id = sessionIdOf(text)
    await collector.waitFor(id, (chunk) => chunk.includes('alpha'), 2000)
    await Bun.sleep(200)
    expect(collector.get(id)).not.toContain('beta')
    manager.kill(id, true)
  })

  it('rejects a safe filter before starting anything', async () => {
    await expect(
      ptySpawn.execute(
        {
          command: 'bash',
          args: ['-lc', "printf 'alpha\\nbeta\\n' | head -1"],
          description: 'reject fixture',
          filterMode: 'reject',
        },
        context('filter-reject-session') as never
      )
    ).rejects.toThrow(/PTY spawn refused/)
  })
})
