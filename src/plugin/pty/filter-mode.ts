/**
 * How PTY commands are treated when they pipe output through a display filter.
 *
 * The filter runs before the shared PTY buffer sees the text, so the human
 * watching the session never receives the full output. Measurement over the
 * archived sessions: 34 of 218 contained a genuine cut, 24 of them a `| tail`
 * (23 from `ansible-playbook ... 2>&1 | tail -N`).
 *
 * - `off`    run exactly as asked, no detection.
 * - `warn`   run as asked, then explain the cut and the pty_read alternative.
 * - `strip`  remove a safe display filter before the spawn; otherwise warn.
 * - `reject` refuse a safe display filter before anything runs; otherwise warn.
 *
 * Process-local by design: the OpenCode plugin receives its value in `setup`,
 * the MCP server has only its environment (`PTY_OUTPUT_FILTER`).
 */

export const OUTPUT_FILTER_MODES = ['off', 'warn', 'strip', 'reject'] as const

export type OutputFilterMode = (typeof OUTPUT_FILTER_MODES)[number]

export const DEFAULT_OUTPUT_FILTER_MODE: OutputFilterMode = 'strip'

let current: OutputFilterMode = DEFAULT_OUTPUT_FILTER_MODE

/** The mode this process uses for a spawn that carries no override. */
export function outputFilterMode(): OutputFilterMode {
  return current
}

/** Set the process mode. An unknown value leaves the current mode alone. */
export function setOutputFilterMode(value: unknown): OutputFilterMode {
  const parsed = parseOutputFilterMode(value)
  if (parsed !== null) current = parsed
  return current
}

/**
 * A mode from a config value or an environment value.
 *
 * Boolean values are accepted for an older shape of the option: `true` means
 * `strip`, `false` means `off`. Anything unrecognised falls back to the
 * default rather than breaking the plugin at startup.
 */
export function parseOutputFilterMode(value: unknown): OutputFilterMode | null {
  if (value === true) return 'strip'
  if (value === false) return 'off'
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return (OUTPUT_FILTER_MODES as readonly string[]).includes(normalized)
    ? (normalized as OutputFilterMode)
    : null
}

/** Resolve the plugin option, then the environment, then the default. */
export function resolveOutputFilterMode(
  option: unknown,
  env: Record<string, string | undefined> = process.env
): OutputFilterMode {
  return (
    parseOutputFilterMode(option) ??
    parseOutputFilterMode(env.PTY_OUTPUT_FILTER) ??
    DEFAULT_OUTPUT_FILTER_MODE
  )
}
