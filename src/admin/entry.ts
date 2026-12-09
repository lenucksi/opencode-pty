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
import {
  type DaemonAction,
  daemonRestart,
  daemonRestartAll,
  daemonStart,
  daemonStatus,
  daemonStop,
} from './daemon.ts'
import { formatAuditRecord, readAuditTail } from './audit.ts'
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
  audit               read the local audit trail; never starts a daemon
  daemon status       report answering daemons (read-only)
  daemon start        start the daemon if none answers
  daemon stop         stop the answering daemon
  daemon restart      restart the answering daemon; no daemon -> no start
  daemon restart-all  restart every answering daemon

Options:
  --json              print the whole outcome as JSON
  --cleanup           let "stop" clean up the session archive
  --pattern TEXT      list: case-insensitive substring filter
  --status STATE      list: running, exited or killed
  --limit N           list: rows to print (default 50, max 200)
  --socket PATH       daemon socket to talk to
  --state-dir PATH    session archive of that daemon
  --directory PATH    project directory doctor counts as its own
  --runtime-dir PATH  directory holding origin records
  --help, -h          this text
`

type CliCommand = AdminCommand | 'daemon' | 'audit'

interface ParsedArgs {
  command: CliCommand | null
  daemonAction?: DaemonAction
  ids: string[]
  json: boolean
  cleanup: boolean
  options: PtyClientOptions
  directory?: string
  runtimeDir?: string
  pattern?: string
  status?: 'running' | 'exited' | 'killed'
  limit?: number
  /** `audit`: how many trailing records to print. */
  tail?: number
}

type CliArgs = ParsedArgs & { command: CliCommand }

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
      case '--runtime-dir':
      case '--pattern':
      case '--status':
      case '--limit':
      case '--tail': {
        const value = argv[i + 1]
        if (value === undefined) throw new Error(`${arg} needs a value`)
        i += 1
        if (arg === '--socket') result.options.socketPath = value
        else if (arg === '--state-dir') result.options.stateDir = value
        else if (arg === '--directory') result.directory = value
        else if (arg === '--runtime-dir') result.runtimeDir = value
        else if (arg === '--pattern') result.pattern = value
        else if (arg === '--status') {
          if (value !== 'running' && value !== 'exited' && value !== 'killed') {
            throw new Error('--status must be running, exited or killed')
          }
          result.status = value
        } else {
          const number = Number.parseInt(value, 10)
          if (!Number.isSafeInteger(number) || number < 1) {
            throw new Error(`${arg} must be a positive integer`)
          }
          if (arg === '--tail') result.tail = number
          else result.limit = number
        }
        break
      }
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option: ${arg}`)
        if (result.command === null) {
          if (arg === 'daemon') {
            const action = argv[i + 1]
            if (
              action !== 'status' &&
              action !== 'start' &&
              action !== 'stop' &&
              action !== 'restart' &&
              action !== 'restart-all'
            ) {
              throw new Error('daemon needs one of: status, start, stop, restart, restart-all')
            }
            result.command = 'daemon'
            result.daemonAction = action
            i += 1
            break
          }
          if (arg === 'audit') {
            result.command = 'audit'
            break
          }
          if (!ADMIN_COMMANDS.includes(arg as AdminCommand)) {
            throw new Error(
              `unknown command: ${arg} (expected ${ADMIN_COMMANDS.join(', ')}, daemon)`
            )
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
      description?: string
      command?: string
      args?: string[]
    }[]) {
      // One row is one line: a heredoc in args used to turn one session into
      // dozens of physical lines and broke every line-oriented consumer.
      const args = (session.args ?? []).join(' ').replace(/\s+/g, ' ').trim()
      const command = `${session.command ?? ''} ${args}`.trim().slice(0, 120)
      const label = session.title ?? session.description ?? ''
      console.log(`${session.id ?? '?'}  ${session.status ?? '?'}  ${label}  ${command}`.trimEnd())
    }
    return
  }
  if (command === 'doctor') {
    // The findings already say which record is stale, foreign or duplicated.
    // The socket line reports the mode and owner even when both are correct: the
    // permission is the whole point of the check, so its value belongs in the answer.
    const report = data as {
      daemon?: {
        socketPath?: string
        socketExists?: boolean
        socketMode?: number | null
        socketOwner?: number | null
      }
    } | null
    const daemon = report?.daemon
    if (daemon?.socketPath !== undefined) {
      const mode = daemon.socketMode
      const detail =
        mode === null || mode === undefined
          ? daemon.socketExists === true
            ? 'mode unknown'
            : 'absent'
          : `mode ${(mode & 0o777).toString(8).padStart(3, '0')}, owner uid ${daemon.socketOwner ?? '?'}`
      console.log(`daemon socket ${daemon.socketPath}: ${detail}`)
    }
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

  if (parsed.command === 'daemon') {
    const action = parsed.daemonAction
    if (action === undefined) {
      console.error('[agentterm-admin] daemon needs an action')
      return 2
    }
    const options = {
      ...(parsed.options.socketPath === undefined ? {} : { socketPath: parsed.options.socketPath }),
      ...(parsed.options.stateDir === undefined ? {} : { stateDir: parsed.options.stateDir }),
    }
    const outcome =
      action === 'status'
        ? await daemonStatus(options)
        : action === 'start'
          ? await daemonStart(options)
          : action === 'stop'
            ? await daemonStop(options)
            : action === 'restart'
              ? await daemonRestart(options)
              : await daemonRestartAll(options)
    if (parsed.json) console.log(JSON.stringify(outcome, null, 2))
    else console.log(outcome.message)
    return outcome.ok ? 0 : 1
  }

  // Reading the trail must not reach the daemon: it is a file, and an operator
  // asking what happened should not start the thing they are asking about.
  if (parsed.command === 'audit') {
    const trail = readAuditTail(Math.min(1000, parsed.tail ?? 50))
    if (parsed.json) console.log(JSON.stringify(trail.records, null, 2))
    else if (trail.records.length === 0) console.log(`no audit records in ${trail.file}`)
    else for (const record of trail.records) console.log(formatAuditRecord(record))
    return 0
  }

  const client = new PtyClient({ ...parsed.options, origin: 'admin' })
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
      ...(parsed.pattern === undefined ? {} : { pattern: parsed.pattern }),
      ...(parsed.status === undefined ? {} : { status: parsed.status }),
      ...(parsed.limit === undefined ? {} : { limit: parsed.limit }),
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
