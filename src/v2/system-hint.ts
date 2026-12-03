/**
 * The one always-on routing rule for the model, appended to the outgoing system
 * prompt. The full reference stays in the on-demand `pty-usage` skill; this is
 * only what the model needs BEFORE it decides which tool to reach for.
 */

export const PTY_SYSTEM_HINT_KEY = 'agentterm:pty-long-running'

export const PTY_SYSTEM_HINT =
  'Long-running vs one-off: use pty_* when a process keeps running, needs input,\n' +
  'or the human should be able to follow its output live — dev servers/watchers,\n' +
  'Ansible plays, builds, unit/E2E suites, migrations, REPLs/TUIs. Use\n' +
  'timeoutSeconds for finite long jobs (builds/tests/migrations), not for daemons.\n' +
  'Use bash only for short, non-interactive one-offs whose whole output you want at\n' +
  'once (ls, git status, quick curl). Page PTY output with pty_read; never pipe it\n' +
  'through head/tail. A `pty-usage` skill exists — load it before your first pty_*\n' +
  'call for the full reference.'

interface TextSystemPart {
  readonly type: 'text'
  readonly text: string
  readonly metadata?: Record<string, unknown>
}

/**
 * Add the rule once per request. Hosts rebuild the system array for every model
 * call, so a keyed part is enough to stay idempotent across reloads and hooks
 * registered twice.
 */
export function addPtySystemHint(system: TextSystemPart[]): void {
  if (system.some((part) => part.type === 'text' && part.metadata?.key === PTY_SYSTEM_HINT_KEY)) {
    return
  }
  system.push({
    type: 'text',
    text: PTY_SYSTEM_HINT,
    metadata: { key: PTY_SYSTEM_HINT_KEY },
  })
}
