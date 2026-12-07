import { tool } from '@opencode-ai/plugin'
import { checkExecutable } from '../command-check.ts'
import {
  buildFilterRejection,
  buildFilterWarning,
  buildStripNotice,
  scanSpawnCommand,
  type DetectedFilter,
} from '../command-normalize.ts'
import {
  OUTPUT_FILTER_MODES,
  outputFilterMode,
  parseOutputFilterMode,
  type OutputFilterMode,
} from '../filter-mode.ts'
import { getPtyManager } from '../manager.ts'
import { resolveParentSessionTitles } from '../parent-session-title.ts'
import { checkCommandPermission, checkWorkdirPermission } from '../permissions.ts'
import { describeError } from '../utils.ts'
import { getToolRoute, type ToolRoute } from './description.ts'
import { currentHarness, routeTitle } from './route-meta.ts'
import DESCRIPTION from './spawn.txt'

/**
 * Sessions already warned about a filter, so a chatty model does not get the
 * same paragraph on every spawn. Keyed by session and filter kind; bounded so a
 * long-lived process cannot grow it without end.
 */
const warnedFilters = new Map<string, Set<string>>()

function shouldWarn(sessionID: string, filters: readonly DetectedFilter[]): boolean {
  const kinds = [...new Set(filters.map((filter) => filter.kind))].sort().join(',')
  const existing = warnedFilters.get(sessionID)
  if (existing !== undefined) {
    if (existing.has(kinds)) return false
    existing.add(kinds)
    return true
  }
  warnedFilters.set(sessionID, new Set([kinds]))
  if (warnedFilters.size > 500) {
    const oldest = warnedFilters.keys().next().value
    if (oldest !== undefined) warnedFilters.delete(oldest)
  }
  return true
}

/**
 * Run the spawn and, when it fails, report the cause.
 *
 * The previous bare failure left the model guessing (it invented a "session
 * limit" after a script that was not executable). The reason plus the usual
 * fixes is more useful than the exception alone.
 */
async function spawnOrExplain<R>(command: string, run: () => Promise<R>): Promise<R> {
  try {
    return run()
  } catch (error) {
    throw new Error(
      `PTY spawn failed for '${command}': ${describeError(error)}. ` +
        'Check that the command exists and is executable, and start scripts through their interpreter (e.g. `bash /path/script.sh`).'
    )
  }
}

/**
 * What the route says about the exit, when the session asked to be told.
 *
 * The OpenCode route has a conversation to deliver the message into, so the
 * message is the signal. The MCP route has none, so the wait is - and the text
 * says so, because a model that was told to expect a message and gets none waits
 * for nothing.
 */
const NOTIFY_ON_EXIT_INSTRUCTIONS: Record<ToolRoute, string> = {
  opencode: [
    `<system_reminder>`,
    `Completion signal for this session is the future \`<pty_exited>\` message.`,
    `If you only need to know whether the command finished, do not call \`pty_read\`; wait for \`<pty_exited>\`.`,
    `Never use sleep plus \`pty_read\` loops to check completion for this session.`,
    `Call \`pty_read\` before exit only if you need live output now, the user explicitly asks for logs, or the exit notification reports a non-zero status and you need to investigate.`,
    `If no \`<pty_exited>\` arrives (exit notifications are unavailable on some hosts), do not wait indefinitely: call \`pty_wait\` to block until the session exits.`,
    `</system_reminder>`,
  ].join('\n'),
  mcp: [
    `<system_reminder>`,
    `\`notifyOnExit\` has NO effect on this route: the exit is not delivered as a message, because there is no conversation to deliver it into.`,
    `Completion signal for this session is \`pty_wait\`: call it with the id and it answers when the session ends, or it answers with a timeout and you call it again.`,
    `Never use sleep plus \`pty_read\` loops to check completion for this session.`,
    `Call \`pty_read\` before exit only if you need live output now, the user explicitly asks for logs, or the wait reports a non-zero status and you need to investigate.`,
    `</system_reminder>`,
  ].join('\n'),
}

export const ptySpawn = tool({
  description: DESCRIPTION,
  args: {
    command: tool.schema.string().describe('The command/executable to run'),
    args: tool.schema.array(tool.schema.string()).describe('Arguments to pass to the command'),
    workdir: tool.schema.string().optional().describe('Working directory for the PTY session'),
    env: tool.schema
      .record(tool.schema.string(), tool.schema.string())
      .optional()
      .describe('Additional environment variables'),
    title: tool.schema.string().optional().describe('Human-readable title for the session'),
    description: tool.schema
      .string()
      .describe('Clear, concise description of what this PTY session is for in 5-10 words'),
    notifyOnExit: tool.schema
      .boolean()
      .optional()
      .describe(
        'If true, sends a notification to the session when the process exits (default: false)'
      ),
    timeoutSeconds: tool.schema
      .number()
      .optional()
      .describe(
        'Optional per-session timeout in seconds. The PTY is killed automatically when this duration elapses.'
      ),
    cols: tool.schema
      .number()
      .optional()
      .describe(
        'Terminal width in columns. Defaults to the size the web UI last reported, or 240 when no client has ever connected. Set it when the program you are about to run cares about width (tables, wide output, TUIs).'
      ),
    rows: tool.schema
      .number()
      .optional()
      .describe('Terminal height in rows. Defaults like `cols`.'),
    raw: tool.schema
      .boolean()
      .optional()
      .describe(
        'Run with the PTY line discipline disabled (stty raw -echo). Use for a serial console (e.g. `virsh console`) or any program that wants a `\\r` to stay a `\\r`: cooked mode turns Enter into `\\n` and the program ignores it. Not for shells - it disables echo and line editing. Defaults to false.'
      ),
    filterMode: tool.schema
      .string()
      .optional()
      .describe(
        `How to treat display filters (head/tail) inside a shell command: ${OUTPUT_FILTER_MODES.join(
          ' | '
        )}. Overrides the plugin option for this spawn. \`strip\` removes a safe filter before running; \`reject\` refuses it; \`warn\` runs it and explains the pty_read alternative; \`off\` disables the check.`
      ),
  },
  async execute(args, ctx) {
    // The host knows its permission rules per session, so the question carries the
    // session it is about: the tool context is where that comes from.
    const subject = { sessionID: ctx.sessionID, agent: ctx.agent }
    await checkCommandPermission(args.command, args.args ?? [], subject)

    if (args.workdir) {
      await checkWorkdirPermission(args.workdir, subject)
    }

    // `args.env` is documented - in the schema, to the model - as ADDITIONAL
    // variables, so it goes to the lifecycle layer exactly as it arrived. That
    // layer merges it over the parent's environment, which is where the merge
    // lives: it is the only place that knows a session can also be started from
    // the web UI or the SDK, and duplicating the merge here was how the check
    // and the spawn ended up disagreeing about the environment a command runs
    // in. See `spawnProcess` in `session-lifecycle.ts` for why the merge is not
    // optional.
    //
    // The executable check still needs the full environment, because it looks up
    // the command in PATH.
    //
    // Before the spawn, while the command is still just a string. A relative
    // path to a file without the execute bit otherwise comes back as a live
    // session whose pty helper has already aborted, so the model gets a Bun
    // crash dump in the buffer and a session that claims to be running.
    const sessionId = ctx.sessionID
    const requestedMode = args.filterMode ?? outputFilterMode()
    const mode: OutputFilterMode =
      parseOutputFilterMode(requestedMode) ??
      (() => {
        throw new Error(
          `PTY spawn failed: unknown filterMode '${String(requestedMode)}' (expected ${OUTPUT_FILTER_MODES.join(', ')}).`
        )
      })()
    const scan = mode === 'off' ? null : scanSpawnCommand(args.command, args.args ?? [])
    let spawnCommand = args.command
    let spawnArgs = args.args
    let filterNotice: string | null = null

    if (scan !== null && scan.filters.length > 0) {
      const safe = scan.filters.filter((filter) => filter.safe)
      if (mode === 'reject' && safe.length > 0) {
        throw new Error(buildFilterRejection(safe))
      }

      if (mode === 'strip' && scan.strippedScript !== null && scan.location !== null) {
        const remaining = scan.filters.filter((filter) => !filter.safe)
        if (safe.length > 0) {
          spawnArgs = [...(args.args ?? [])]
          spawnArgs[scan.location.index] = scan.strippedScript
          if (shouldWarn(sessionId, safe)) {
            filterNotice = buildStripNotice(safe, remaining)
          }
        } else if (shouldWarn(sessionId, remaining)) {
          filterNotice = buildFilterWarning(remaining)
        }
      } else if (mode === 'warn' && shouldWarn(sessionId, scan.filters)) {
        filterNotice = buildFilterWarning(scan.filters)
      } else if (mode === 'strip' && safe.length === 0 && shouldWarn(sessionId, scan.filters)) {
        filterNotice = buildFilterWarning(scan.filters)
      }
    }

    const executable = checkExecutable(spawnCommand, args.workdir, {
      ...process.env,
      ...args.env,
    })
    if (!executable.ok) {
      throw new Error(`PTY spawn failed: ${executable.reason}`)
    }

    const rendered = [spawnCommand, ...(spawnArgs ?? [])].join(' ')
    // The web sidebar cannot ask the host later - especially once this session
    // is archived or served by the standalone daemon - so the title is resolved
    // here, while the host is still present, and stored with the session.
    const parentSessionTitle =
      (await resolveParentSessionTitles([sessionId]))[sessionId] ?? routeTitle()
    const info = await spawnOrExplain(
      rendered,
      async () =>
        await getPtyManager().spawn({
          command: spawnCommand,
          args: spawnArgs,
          workdir: args.workdir,
          env: args.env,
          title: args.title,
          description: args.description,
          parentSessionId: sessionId,
          parentAgent: ctx.agent,
          parentSessionTitle,
          source: getToolRoute(),
          harness: currentHarness(),
          notifyOnExit: args.notifyOnExit,
          timeoutSeconds: args.timeoutSeconds,
          cols: args.cols,
          rows: args.rows,
          raw: args.raw,
        })
    )

    // The id and the geometry go on the tag as attributes, not only as prose
    // below it. Every other result tag in this tool family carries `id="..."`,
    // and a model that learned that convention from `pty_read`/`pty_screen`/
    // `pty_wait` looks for it here and - finding only `ID: ...` - concludes the
    // spawn returned no id at all. This is the one result a model must be able
    // to read mechanically, because the id is the input to every other call.
    const output = [
      `<pty_spawned id="${info.id}" cols="${info.cols}" rows="${info.rows}">`,
      `ID: ${info.id}`,
      `Title: ${info.title}`,
      `Command: ${info.command} ${info.args.join(' ')}`,
      `Workdir: ${info.workdir}`,
      `PID: ${info.pid}`,
      `Status: ${info.status}`,
      `NotifyOnExit: ${info.notifyOnExit}`,
      `TimeoutSeconds: ${info.timeoutSeconds ?? 'none'}`,
      // Reported so the model knows the geometry it got. A program that formats
      // for 80 columns and is given 40 wraps in the wrong places, and the output
      // itself never says why.
      `Size: ${info.cols}x${info.rows}`,
      `Raw: ${info.raw === true}`,
      `</pty_spawned>`,
      ...(filterNotice === null ? [] : ['', filterNotice]),
      ...(info.notifyOnExit ? ['', NOTIFY_ON_EXIT_INSTRUCTIONS[getToolRoute()]] : []),
    ].join('\n')

    return output
  },
})
