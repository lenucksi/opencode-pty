/**
 * The policy of a route that cannot ask the host.
 *
 * The rules are the host's semantics, so a user who wrote `"git *": "allow"` in
 * their OpenCode configuration wrote it for this too. What differs is the default:
 * the host asks the user, a route without a host decides itself.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PolicyAuthorizer } from '../src/plugin/pty/policy-authorizer.ts'
import {
  evaluatePolicy,
  policyFromConfig,
  policyFromEnv,
  type PolicyRule,
  readPolicyFromConfigs,
} from '../src/plugin/pty/policy.ts'

const temps: string[] = []

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function configFile(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'opencode-pty-policy-'))
  temps.push(dir)
  const path = join(dir, 'opencode.json')
  writeFileSync(path, JSON.stringify(content))
  return path
}

describe('policyFromEnv', () => {
  it('accepts the V2 permissions array a harness can inline', () => {
    expect(
      policyFromEnv({
        PTY_PERMISSION: '[{"action":"shell","resource":"git *","effect":"allow"}]',
      })
    ).toEqual([{ action: 'bash', resource: 'git *', effect: 'allow' }])
    expect(
      policyFromEnv({
        PTY_PERMISSION: '{"permissions":[{"action":"shell","resource":"*","effect":"allow"}]}',
      })
    ).toEqual([{ action: 'bash', resource: '*', effect: 'allow' }])
  })

  it('ignores the old V1 map and malformed values', () => {
    expect(policyFromEnv({ PTY_PERMISSION: '{"bash":{"ls":"allow"}}' })).toEqual([])
    expect(policyFromEnv({ PTY_PERMISSION: 'not json' })).toEqual([])
    expect(policyFromEnv({})).toEqual([])
  })
})

describe('the permission policy', () => {
  describe('reading the rules', () => {
    it('reads the V2 permissions array and maps shell to bash', () => {
      expect(
        policyFromConfig({
          permissions: [
            { action: 'shell', resource: 'git *', effect: 'allow' },
            { action: 'shell', resource: 'sudo*', effect: 'deny' },
            { action: 'external_directory', resource: '/elsewhere', effect: 'deny' },
          ],
        })
      ).toEqual([
        { action: 'bash', resource: 'git *', effect: 'allow' },
        { action: 'bash', resource: 'sudo*', effect: 'deny' },
        { action: 'external_directory', resource: '/elsewhere', effect: 'deny' },
      ])
    })

    it('accepts a resource list', () => {
      expect(
        policyFromConfig({
          permissions: [{ action: 'shell', resource: ['ls', 'git *'], effect: 'allow' }],
        })
      ).toEqual([
        { action: 'bash', resource: 'ls', effect: 'allow' },
        { action: 'bash', resource: 'git *', effect: 'allow' },
      ])
    })

    it('has no rules when there is no V2 permissions array', () => {
      expect(policyFromConfig({})).toEqual([])
      expect(policyFromConfig(undefined)).toEqual([])
      expect(policyFromConfig({ permission: { bash: { 'git *': 'allow' } } })).toEqual([])
      expect(policyFromConfig({ permissions: [{ action: 'shell', resource: '*' }] })).toEqual([])
    })

    it('reads the rules of the configuration files on this machine', () => {
      const path = configFile({
        permissions: [{ action: 'shell', resource: 'git *', effect: 'allow' }],
      })
      expect(readPolicyFromConfigs([path])).toEqual([
        { action: 'bash', resource: 'git *', effect: 'allow' },
      ])
    })

    it('reads a file that is not there as no rules at all', () => {
      expect(readPolicyFromConfigs(['/tmp/opencode-pty-does-not-exist.json'])).toEqual([])
    })
  })

  describe('the decision', () => {
    const rules: PolicyRule[] = [
      { action: 'bash', resource: 'git *', effect: 'allow' },
      { action: 'bash', resource: 'rm -rf *', effect: 'deny' },
      { action: 'bash', resource: '*', effect: 'ask' },
    ]

    it('lets the most specific pattern win', () => {
      expect(evaluatePolicy(rules, 'bash', 'git status', 'deny')).toBe('allow')
      expect(evaluatePolicy(rules, 'bash', 'rm -rf /', 'deny')).toBe('deny')
    })

    it('falls back to the caller for a resource that matches nothing', () => {
      expect(evaluatePolicy([], 'bash', 'ls', 'deny')).toBe('deny')
      expect(evaluatePolicy([], 'bash', 'ls', 'allow')).toBe('allow')
    })
  })

  describe('the authorizer', () => {
    it('lets a shell allow-all stand, with a more specific deny on top', async () => {
      const authorizer = new PolicyAuthorizer({
        rules: policyFromConfig({
          permissions: [
            { action: 'shell', resource: '*', effect: 'allow' },
            { action: 'shell', resource: 'sudo*', effect: 'deny' },
          ],
        }),
        defaultEffect: 'deny',
      })
      await expect(authorizer.checkCommand('git', ['log'])).resolves.toBeUndefined()
      await expect(authorizer.checkCommand('sudo', ['-n', 'true'])).rejects.toThrow(
        'denied by the permission policy'
      )
    })

    it('allows what the rules allow', async () => {
      const authorizer = new PolicyAuthorizer({
        rules: [{ action: 'bash', resource: 'git *', effect: 'allow' }],
      })
      await expect(authorizer.checkCommand('git', ['status'])).resolves.toBeUndefined()
    })

    it('refuses what the rules deny', async () => {
      const authorizer = new PolicyAuthorizer({
        rules: [{ action: 'bash', resource: 'rm -rf *', effect: 'deny' }],
      })
      await expect(authorizer.checkCommand('rm', ['-rf', '/'])).rejects.toThrow(
        'is denied by the permission policy'
      )
    })

    // A rule that wants a human, on a route that has none: the command does not
    // run, and the message says why.
    it('refuses what the rules would want a human to approve', async () => {
      const authorizer = new PolicyAuthorizer({
        rules: [{ action: 'bash', resource: 'npm *', effect: 'ask' }],
      })
      await expect(authorizer.checkCommand('npm', ['install'])).rejects.toThrow('needs approval')
    })

    it('allows what nobody wrote a rule about, unless the route says otherwise', async () => {
      const lenient = new PolicyAuthorizer({ rules: [] })
      await expect(lenient.checkCommand('ls', [])).resolves.toBeUndefined()

      const strict = new PolicyAuthorizer({ rules: [], defaultEffect: 'deny' })
      await expect(strict.checkCommand('ls', [])).rejects.toThrow('denied by the permission policy')
    })

    it('allows the harness project directory without a rule', async () => {
      const authorizer = new PolicyAuthorizer({
        rules: [],
        defaultEffect: 'deny',
        projectDirectory: '/repo/project',
      })
      await expect(authorizer.checkWorkdir('/repo/project/sub')).resolves.toBeUndefined()
      await expect(authorizer.checkWorkdir('/elsewhere')).rejects.toThrow('external_directory')
    })

    it('checks a working directory outside the project under its own action', async () => {
      const authorizer = new PolicyAuthorizer({
        rules: [{ action: 'external_directory', resource: '*', effect: 'deny' }],
      })
      await expect(authorizer.checkWorkdir('/elsewhere')).rejects.toThrow('external_directory')
    })
  })
})
