/**
 * Finds display filters in a PTY command and, when it is safe, removes them.
 *
 * `head` and `tail` cut the output before it reaches the shared PTY buffer: the
 * human watching the web UI or the TUI never sees what was dropped, and the
 * model cannot read it back either. The archive only ever receives what the
 * filter let through.
 *
 * The parser is `unbash`, not a regex, because the filter may sit inside
 * quotes, a heredoc, a command substitution or a control-flow condition. Only a
 * `upstream | head|tail` whose output reaches the terminal with no redirect on
 * the filter itself is touched — including the last link of an `&&`/`||` chain.
 * A filter whose exit status drives a following command is left alone. Everything
 * else is reported and left exactly as the model wrote it.
 */

import {
  parse,
  type AndOr,
  type Command,
  type ParsedScript,
  type Pipeline,
  type Statement,
} from 'unbash'

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ash', 'ksh'])

/** Commands that may never end, so `head`/`tail` is their stop condition. */
const STREAMING = new Set(['yes', 'watch', 'ping', 'tail', 'less', 'more', 'multitail', 'stern'])

const FOLLOWERS = new Set(['journalctl', 'dmesg', 'docker', 'podman', 'kubectl', 'stern'])

export interface ShellScriptLocation {
  /** Index in `args` that holds the script. */
  index: number
  script: string
}

export interface DetectedFilter {
  kind: 'head' | 'tail'
  /** The source text of the stage, e.g. `| head -40`. */
  text: string
  /** Safe means the stage can be removed without changing control flow. */
  safe: boolean
  /** Why it is not safe, when it is not. */
  reason?: string
  /** The pty_read call that replaces it. */
  hint: string
}

export interface FilterScan {
  location: ShellScriptLocation | null
  filters: DetectedFilter[]
  /** The script with every safe filter removed, or null when nothing was safe. */
  strippedScript: string | null
}

function shellName(command: string): string {
  return command.split('/').pop() ?? command
}

/** The script behind `bash -lc ...`, when this is a shell invocation. */
export function findShellScript(
  command: string,
  args: readonly string[]
): ShellScriptLocation | null {
  if (!SHELLS.has(shellName(command))) return null
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (typeof arg !== 'string' || !arg.startsWith('-') || arg === '-') continue
    if (!arg.includes('c')) continue
    const script = args[index + 1]
    if (typeof script === 'string') return { index: index + 1, script }
  }
  return null
}

function stageName(command: Command): string | undefined {
  return command.name?.value
}

function argsOf(command: Command): string[] {
  return command.args.map((arg) => arg.text)
}

function isStreaming(command: Command): boolean {
  const name = stageName(command)
  if (name === undefined) return false
  if (STREAMING.has(name)) return true
  if (!FOLLOWERS.has(name)) return false
  return argsOf(command).some(
    (arg) => arg === '-f' || arg === '--follow' || arg === '-F' || arg.startsWith('--follow=')
  )
}

function selectsBytesOrFollows(command: Command): boolean {
  return argsOf(command).some((arg) => {
    if (arg === '--bytes' || arg.startsWith('--bytes=')) return true
    if (arg === '--follow' || arg.startsWith('--follow=')) return true
    if (arg === '--pid' || arg.startsWith('--pid=')) return true
    if (arg === '--retry') return true
    if (arg.startsWith('--')) return false
    // Short flags may be combined (`-c5`, `-fF`). `-n` and a count are fine.
    return arg.startsWith('-') && /[cfF]/.test(arg)
  })
}

function countOf(command: Command): number {
  const args = argsOf(command)
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === undefined) continue
    if (!arg.startsWith('-') && /^\d+$/.test(arg)) return Number(arg)
    const short = /^-(\d+)$/.exec(arg)
    if (short?.[1] !== undefined) return Number(short[1])
    const attached = /^-n(\d+)$/.exec(arg)
    if (attached?.[1] !== undefined) return Number(attached[1])
    if (arg === '-n') {
      const next = args[index + 1]
      if (next !== undefined && /^\d+$/.test(next)) return Number(next)
    }
  }
  return 10
}

function hintFor(kind: 'head' | 'tail', count: number): string {
  return kind === 'head'
    ? `pty_read({ id, offset: 0, limit: ${count} })`
    : `pty_list() then pty_read({ id, offset: lineCount - ${count} })`
}

function unsafeReason(
  statement: Statement,
  pipeline: Pipeline,
  first: Command,
  last: Command,
  following: number
): string | null {
  if (statement.background === true) return 'the pipeline runs in the background'
  // A pipeline in an && / || chain also hands its exit status to the next link.
  // `tail` usually succeeds where its upstream failed, so removing it can flip
  // that branch; the last link has no branch left to change.
  if (following > 0) return 'the pipeline status drives a following command'
  if (pipeline.prefixes.length > 0) return 'the pipeline is negated or timed'
  if (pipeline.operators.length !== 1 || pipeline.operators[0] !== '|') {
    return 'the pipeline merges stderr'
  }
  if (last.redirects.length > 0) return 'the filter itself redirects output'
  if (selectsBytesOrFollows(last)) return 'the filter selects bytes or follows a file'
  if (isStreaming(first)) return 'the upstream command streams without end'
  return null
}

interface PipelineSite {
  pipeline: Pipeline
  /** Links left in an && / || chain after this pipeline; 0 for a lone one. */
  following: number
}

/**
 * The pipelines whose output still reaches the terminal. An `&&`/`||` chain is
 * one Statement in unbash, so the common `cd … && … && cmd | tail` shape hides
 * its pipeline one level down. Compound commands (if/while/subshell) and
 * substitutions are deliberately NOT walked: a filter there is not a filter on
 * this session's output.
 */
function pipelinesIn(command: Statement['command']): PipelineSite[] {
  if (command.type === 'Pipeline') return [{ pipeline: command, following: 0 }]
  if (command.type !== 'AndOr') return []
  const chain: AndOr = command
  const sites: PipelineSite[] = []
  for (let index = 0; index < chain.commands.length; index += 1) {
    const link = chain.commands[index]
    if (link?.type === 'Pipeline') {
      sites.push({ pipeline: link, following: chain.commands.length - index - 1 })
    }
  }
  return sites
}

function detectPipeline(
  pipeline: Pipeline,
  script: string,
  statement: Statement,
  following: number
): DetectedFilter | null {
  if (pipeline.commands.length !== 2) return null
  const first = pipeline.commands[0]
  const last = pipeline.commands[1]
  if (first?.type !== 'Command' || last?.type !== 'Command') return null
  const name = stageName(last)
  if (name !== 'head' && name !== 'tail') return null

  const start = first.end
  const end = pipeline.end
  const fragment = script.slice(start, end)
  if (!/^\s*\|/.test(fragment)) return null

  const reason = unsafeReason(statement, pipeline, first, last, following)
  return {
    kind: name,
    text: fragment.trim(),
    safe: reason === null,
    ...(reason === null ? {} : { reason }),
    hint: hintFor(name, countOf(last)),
  }
}

/** Parse a shell command and find head/tail stages whose output reaches the terminal. */
export function scanSpawnCommand(command: string, args: readonly string[]): FilterScan {
  const location = findShellScript(command, args)
  if (location === null) return { location: null, filters: [], strippedScript: null }

  let script: ParsedScript
  try {
    script = parse(location.script)
  } catch {
    return { location, filters: [], strippedScript: null }
  }
  if (script.errors !== undefined && script.errors.length > 0) {
    return { location, filters: [], strippedScript: null }
  }

  const filters: DetectedFilter[] = []
  const ranges: Array<{ start: number; end: number }> = []
  for (const statement of script.commands) {
    for (const site of pipelinesIn(statement.command)) {
      const filter = detectPipeline(site.pipeline, location.script, statement, site.following)
      if (filter === null) continue
      filters.push(filter)
      if (!filter.safe) continue
      const first = site.pipeline.commands[0]
      if (first?.type !== 'Command') continue
      ranges.push({ start: first.end, end: site.pipeline.end })
    }
  }

  let strippedScript: string | null = null
  if (ranges.length > 0) {
    let out = location.script
    for (const range of ranges.sort((a, b) => b.start - a.start)) {
      out = out.slice(0, range.start) + out.slice(range.end)
    }
    strippedScript = out
  }

  return { location, filters, strippedScript }
}

/** A compact warning for `warn`, or for filters `strip` had to leave alone. */
export function buildFilterWarning(filters: readonly DetectedFilter[]): string {
  const lines = [
    '<pty_filter_warning>',
    'The PTY command pipes output through a filter that cuts the shared buffer before the human can see it.',
  ]
  for (const filter of filters) {
    lines.push(`- ${filter.text}: ${filter.hint}`)
  }
  lines.push(
    'Only the filtered remainder is retained for this run. Run the command unchanged and filter with pty_read instead.',
    '</pty_filter_warning>'
  )
  return lines.join('\n')
}

/** The note after a successful strip, including any unsafe filters left in place. */
export function buildStripNotice(
  stripped: readonly DetectedFilter[],
  remaining: readonly DetectedFilter[]
): string {
  const lines = ['<pty_filter_stripped>']
  if (stripped.length > 0) {
    lines.push(
      `Removed ${stripped.map((filter) => filter.text).join(', ')} so the full output stays in the PTY buffer.`
    )
    for (const filter of stripped) lines.push(`- ${filter.hint}`)
  }
  if (remaining.length > 0) {
    lines.push(
      `Left ${remaining
        .map((filter) => `${filter.text} (${filter.reason ?? 'unsafe'})`)
        .join(', ')} unchanged.`
    )
  }
  lines.push('The `Command:` line shows what actually ran.', '</pty_filter_stripped>')
  return lines.join('\n')
}

/** The message a `reject` raises instead of starting the session. */
export function buildFilterRejection(filters: readonly DetectedFilter[]): string {
  const first = filters[0]
  return [
    `PTY spawn refused: the command pipes output through ${filters
      .map((filter) => `\`${filter.text}\``)
      .join(', ')}.`,
    'That cuts the shared PTY buffer before the human can see it.',
    `Run the command unchanged and use ${first?.hint ?? 'pty_read'} instead.`,
  ].join(' ')
}
