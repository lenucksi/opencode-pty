#!/usr/bin/env bun
/**
 * `agentterm-admin` - manage the shared daemon and its sessions from outside
 * OpenCode.
 *
 * This is an operator's surface, not an agent's. It uses the same operations as
 * the admin MCP server and the same client as the plugin: the socket is the
 * authority, and no live plugin object is reachable from this process. stdout is
 * the answer, stderr is diagnostics, and JSON is opt-in.
 */

import { PtyClient, type PtyClientOptions } from '../client/pty-client.ts'
import { ADMIN_COMMANDS, type AdminCommand, runAdmin } from './operations.ts'

const USAGE = `agentterm-admin - inspect and manage the agentterm daemon

Usage:
  agentterm-admin [options] <command> [session-id ...]

Commands:
  list                list sessions the daemon owns
  inspect <id>        show one session, its details and its recent log
  stop <id> ...       stop sessions (use --cleanup to also discard archives)
  remove <id> ...     remove sessions from the list (running ones are stopped)
  restart             restart the daemon; this ends ALL of its sessions
  doctor              report the daemon, origin records and duplicates

Options:
  --json              print the whole outcome as JSON
  --cleanup           let "stop" clean up the session archive
  --socket PATH       daemon socket to talk to
  --state-dir PATH    session archive of that daemon
  --directory PATH    project directory doctor counts as its own
  --runtime-dir PATH  directory holding origin records
  --help, -h          this text
`

interface ParsedArgs {
  command: AdminCommand | null
  ids: string[]
  json: boolean
  cleanup: boolean
  options: PtyClientOptions
  directory?: string
  runtimeDir?: string
}

type CliArgs = ParsedArgs & { command: AdminCommand }

interface HelpArgs {
  help: true
}

function isHelp(value: CliArgs | HelpArgs): value is HelpArgs {
  return 'help' in value
}

/** Parse argv without a dependency: the grammar is small and deliberate. */
export function parseArgs(argv: readonly string[]): CliArgs | HelpArgs {
  const result: ParsedArgs = {
    command: null,
    ids: [],
    json: false,
    cleanup: false,
    options: {},
  }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string
    switch (arg) {
      case '--help':
      case '-h':
        return { help: true }
      case '--json':
        result.json = true
        break
      case '--cleanup':
        result.cleanup = true
        break
      case '--socket':
      case '--state-dir':
      case '--directory':
      case '--runtime-dir': {
        const value = argv[i + 1]
        if (value === undefined) throw new Error(`${arg} needs a value`)
        i += 1
        if (arg === '--socket') result.options.socketPath = value
        else if (arg === '--state-dir') result.options.stateDir = value
        else if (arg === '--directory') result.directory = value
        else result.runtimeDir = value
        break
      }
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`)
        if (result.command === null) {
          if (!ADMIN_COMMANDS.includes(arg as AdminCommand)) {
            throw new Error(`unknown command: ${arg} (expected ${ADMIN_COMMANDS.join(', ')})`)
          }
          result.command = arg as AdminCommand
        } else {
          result.ids.push(arg)
        }
    }
  }
  const command = result.command
  if (command === null) throw new Error('no command given')
  return { ...result, command }
}

export function printHuman(command: AdminCommand, message: string, data: unknown): void {
  console.log(message)
  if (command === 'list' && Array.isArray(data)) {
    for (const session of data as {
      id?: string
      status?: string
      title?: string
      command?: string
      args?: string[]
    }[]) {
      const args = (session.args ?? []).join(' ')
      console.log(
        `${session.id ?? '?'}  ${session.status ?? '?'}  ${session.command ?? '?'} ${args}  ${session.title ?? ''}`.trimEnd()
      )
    }
    return
  }
  if (command === 'doctor') {
    // The findings already say which record is stale, foreign or duplicated.
    // The full report is one `--json` away when a machine needs the fields.
    return
  }
  if (command === 'inspect' && data !== null) {
    console.log(JSON.stringify(data, null, 2))
  }
}

/** The CLI's exit code. Kept separate from `main` so it can be tested in process. */
export async function run(argv: readonly string[]): Promise<number> {
  let parsed: CliArgs | HelpArgs
  try {
    parsed = parseArgs(argv)
  } catch (error) {
    console.error(`[agentterm-admin] ${error instanceof Error ? error.message : String(error)}`)
    console.error(USAGE)
    return 2
  }
  if (isHelp(parsed)) {
    console.log(USAGE)
    return 0
  }
  // Origin records are read by `runtimeDir()` at call time. Setting the override
  // here keeps the CLI flag and the shared diagnosis in agreement.
  if (parsed.runtimeDir !== undefined) process.env.PTY_RUNTIME_DIR = parsed.runtimeDir

  const client = new PtyClient(parsed.options)
  // `doctor` is a report about the CURRENT state. Connecting would start a daemon
  // and turn "there is none" into a lie; its own socket probe is enough.
  if (parsed.command !== 'doctor') {
    try {
      await client.connect()
    } catch (error) {
      console.error(`[agentterm-admin] ${error instanceof Error ? error.message : String(error)}`)
      return 1
    }
  }
  try {
    const outcome = await runAdmin(client, {
      command: parsed.command,
      ids: parsed.ids,
      cleanup: parsed.cleanup,
      directory: parsed.directory,
      socketPath: parsed.options.socketPath,
    })
    if (parsed.json) console.log(JSON.stringify(outcome, null, 2))
    else printHuman(outcome.command, outcome.message, outcome.data)
    return outcome.ok ? 0 : 1
  } finally {
    client.disconnect()
  }
}

if (import.meta.main) {
  run(process.argv.slice(2))
    .then((code) => {
      process.exit(code)
    })
    .catch((error: unknown) => {
      console.error('[agentterm-admin] failed:', error)
      process.exit(1)
    })
}
