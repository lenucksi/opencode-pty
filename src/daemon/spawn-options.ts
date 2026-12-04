import type { SpawnOptions } from '../plugin/pty/types.ts'

/** The wire's arguments are JSON; this is the one place that says which fields a spawn needs. */
export type WireParams = Record<string, unknown>

export function spawnFrom(params: WireParams): SpawnOptions {
  const options: SpawnOptions = { command: params.command as string }
  if (params.parentSessionId !== undefined)
    options.parentSessionId = params.parentSessionId as string
  if (params.args !== undefined) options.args = params.args as string[]
  if (params.workdir !== undefined) options.workdir = params.workdir as string
  if (params.env !== undefined) options.env = params.env as Record<string, string>
  if (params.title !== undefined) options.title = params.title as string
  if (params.description !== undefined) options.description = params.description as string
  if (params.parentAgent !== undefined) options.parentAgent = params.parentAgent as string
  if (params.parentSessionTitle !== undefined)
    options.parentSessionTitle = params.parentSessionTitle as string
  if (params.source !== undefined) options.source = params.source as 'opencode' | 'mcp'
  if (params.harness !== undefined) options.harness = params.harness as string
  if (params.notifyOnExit !== undefined) options.notifyOnExit = params.notifyOnExit as boolean
  if (params.timeoutSeconds !== undefined) options.timeoutSeconds = params.timeoutSeconds as number
  if (params.cols !== undefined) options.cols = params.cols as number
  if (params.rows !== undefined) options.rows = params.rows as number
  if (params.raw !== undefined) options.raw = params.raw as boolean
  return options
}
