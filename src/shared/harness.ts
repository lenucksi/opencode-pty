/** One name for each harness, shared by the group heading and the badge tooltip. */
export function harnessLabel(name: string | undefined): string {
  if (name === undefined || name.trim() === '') return 'MCP client'
  const value = name.trim()
  if (/claude/i.test(value)) return 'Claude Code'
  if (/codex/i.test(value)) return 'Codex'
  if (/opencode/i.test(value)) return 'OpenCode'
  return value
}

/** Which bundled icon belongs to a harness. */
export function harnessIconName(name: string | undefined): 'claude' | 'codex' | 'opencode' | 'mcp' {
  const label = harnessLabel(name)
  if (label === 'Claude Code') return 'claude'
  if (label === 'Codex') return 'codex'
  if (label === 'OpenCode') return 'opencode'
  return 'mcp'
}
