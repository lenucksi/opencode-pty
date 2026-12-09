import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { manager } from '../src/plugin/pty/manager.ts'
import {
  getPermissionAuthorizer,
  setPermissionAuthorizer,
  type PermissionAuthorizer,
} from '../src/plugin/pty/permissions.ts'
import { PolicyAuthorizer } from '../src/plugin/pty/policy-authorizer.ts'
import { ptySpawn } from '../src/plugin/pty/tools/spawn.ts'
import type { PTYSessionInfo } from '../src/plugin/pty/types.ts'
import { createSession } from '../src/web/server/handlers/sessions.ts'
import { handleWebSocketMessage } from '../src/web/server/handlers/websocket.ts'
import {
  getWebPolicyAuthorizer,
  setWebPolicyAuthorizer,
  webPolicyAuthorizerOptions,
} from '../src/web/server/web-policy.ts'
import type { WSMessageServerError } from '../src/web/shared/types.ts'

/**
 * The web interface and the permission gate.
 *
 * Inside OpenCode the gate for a tool call is the host's: the model's tool calls
 * carry a session, and the host evaluates its rules and prompts the user. A
 * browser talking to the web interface has no session - there is no conversation
 * the rules could belong to - so the host cannot be asked about it.
 *
 * So the web route enforces a policy of its own, and enforces it with
 * deny-by-default: the user configured the web interface, they did not say yes to
 * every command it can start. That policy is scoped to this route (DEC-1 option
 * C) - the daemon does not install it globally, so a plugin tool call the host
 * already approved is not asked the same question a second time.
 */

function buildSpawnInfo(overrides: Partial<PTYSessionInfo> = {}): PTYSessionInfo {
  return {
    id: 'pty_denied_test',
    title: 'Denied test',
    command: 'echo',
    args: ['blocked'],
    workdir: process.cwd(),
    status: 'running',
    notifyOnExit: false,
    timedOut: false,
    pid: 1234,
    createdAt: new Date().toISOString(),
    lineCount: 0,
    cols: 240,
    rows: 80,
    charCount: 0,
    ...overrides,
  }
}

function createFakeWebSocket(sentMessages: string[]): ServerWebSocket<undefined> {
  return {
    send: (message: string) => {
      sentMessages.push(message)
      return 0
    },
    subscribe: () => {},
    unsubscribe: () => {},
    subscriptions: new Set<string>(),
  } as unknown as ServerWebSocket<undefined>
}

/** The policy the web route runs with on a machine that never allowed anything. */
function denyByDefaultPolicy(): PolicyAuthorizer {
  return new PolicyAuthorizer({
    rules: [],
    defaultEffect: 'deny',
    diagnosis:
      'web interface; policy files: /test/opencode.json; set PTY_PERMISSION to allow commands',
  })
}

function allowPolicy(): PolicyAuthorizer {
  return new PolicyAuthorizer({
    rules: [{ action: 'bash', resource: '*', effect: 'allow' }],
    defaultEffect: 'deny',
  })
}

function sessionRequest(body: unknown): Request {
  return new Request('http://localhost/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('the web interface and the permission gate', () => {
  afterEach(() => {
    setWebPolicyAuthorizer(null)
    setPermissionAuthorizer(null)
    mock.restore()
  })

  it('refuses REST session creation when the policy allows nothing', async () => {
    setWebPolicyAuthorizer(denyByDefaultPolicy())
    const spawnSpy = spyOn(manager, 'spawn').mockReturnValue(buildSpawnInfo())

    const response = await createSession(
      sessionRequest({ command: 'echo', args: ['blocked'], description: 'Denied REST session' })
    )

    expect(response.status).toBe(400)
    const message = await response.text()
    expect(message).toContain('denied by the permission policy')
    // The refusal has to say where the rules come from and how to allow one.
    expect(message).toContain('/test/opencode.json')
    expect(message).toContain('PTY_PERMISSION')
    expect(spawnSpy).not.toHaveBeenCalled()
  })

  it('refuses WebSocket session creation when the policy allows nothing', async () => {
    setWebPolicyAuthorizer(denyByDefaultPolicy())
    const spawnSpy = spyOn(manager, 'spawn').mockReturnValue(buildSpawnInfo())
    const sentMessages: string[] = []

    await handleWebSocketMessage(
      createFakeWebSocket(sentMessages),
      JSON.stringify({
        type: 'spawn',
        command: 'echo',
        args: ['blocked'],
        description: 'Denied WebSocket session',
        parentSessionId: 'websocket-test',
      })
    )
    await new Promise(setImmediate)

    expect(spawnSpy).not.toHaveBeenCalled()
    expect(sentMessages).toHaveLength(1)
    const message = JSON.parse(sentMessages[0] ?? '{}') as WSMessageServerError
    expect(message.type).toBe('error')
    expect(message.error.message).toContain('denied by the permission policy')
  })

  it('spawns what an explicit allow rule names', async () => {
    setWebPolicyAuthorizer(allowPolicy())
    const spawnSpy = spyOn(manager, 'spawn').mockReturnValue(buildSpawnInfo())

    const response = await createSession(
      sessionRequest({ command: 'echo', args: ['allowed'], description: 'Allowed web session' })
    )

    expect(response.status).toBe(200)
    expect(spawnSpy).toHaveBeenCalled()
  })

  // DEC-1 option C, the property that keeps this from double-gating: the web
  // policy is this route's, and the plugin's own gate is untouched. A tool call
  // the host approved starts even while the web route would refuse the command.
  it('does not become the gate of a plugin tool call', async () => {
    const hostGate: PermissionAuthorizer = {
      checkCommand: async () => {},
      checkWorkdir: async () => {},
    }
    setPermissionAuthorizer(hostGate)
    setWebPolicyAuthorizer(denyByDefaultPolicy())

    expect(getPermissionAuthorizer()).toBe(hostGate)

    const result = await ptySpawn.execute(
      { command: 'echo', args: ['host-approved'], description: 'plugin tool spawn' },
      {
        sessionID: 'web-policy-scope-test',
        messageID: 'msg-1',
        agent: 'test-agent',
        abort: new AbortController().signal,
        metadata: () => {},
        ask: async () => {},
        directory: '/tmp',
        worktree: '/tmp',
      }
    )
    const output = typeof result === 'string' ? result : result.output

    expect(output).toContain('<pty_spawned')
    const id = /<pty_spawned id="([^"]+)"/.exec(output)?.[1]
    if (id !== undefined) manager.kill(id, true)
  })
})

/**
 * The authorizer the web route builds for itself.
 *
 * The route never installs this one globally, so these cases are what stands
 * between "the browser can spawn" and "the policy file was read": an empty
 * configuration has to refuse, and a stated rule has to allow. The config home
 * is redirected so a developer's own rules cannot decide the test.
 */
describe('the policy the web route builds from configuration', () => {
  const originalConfigHome = process.env.XDG_CONFIG_HOME

  beforeEach(() => {
    process.env.XDG_CONFIG_HOME = '/nonexistent-config-home'
    delete process.env.PTY_PERMISSION
    setWebPolicyAuthorizer(null)
  })

  afterEach(() => {
    delete process.env.PTY_PERMISSION
    setWebPolicyAuthorizer(null)
    if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = originalConfigHome
  })

  it('denies by default and names the files and the override', async () => {
    const options = webPolicyAuthorizerOptions('/test/project')

    expect(options.defaultEffect).toBe('deny')
    expect(options.diagnosis).toContain('/test/project/opencode.json')
    expect(options.diagnosis).toContain('PTY_PERMISSION')

    await expect(getWebPolicyAuthorizer().checkCommand('echo', ['hi'])).rejects.toThrow(
      'PTY_PERMISSION'
    )
  })

  it('reads an inline PTY_PERMISSION rule, and builds the authorizer once', async () => {
    process.env.PTY_PERMISSION = '[{"action":"bash","resource":"*","effect":"allow"}]'

    const authorizer = getWebPolicyAuthorizer()
    await authorizer.checkCommand('echo', ['hi'])
    expect(getWebPolicyAuthorizer()).toBe(authorizer)
  })
})
