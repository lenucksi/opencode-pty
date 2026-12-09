import { truncateText } from './lib.ts'

/**
 * The words `/pty` understands, and the one table that says what each one does.
 *
 * One command with subcommands rather than seven slash commands: the prompt's slash
 * completion lists commands, so seven names crowded it - and every one of them is a way into
 * the same panel, page or prompt. The picker this module describes IS the help: a reader who
 * types `/pty` alone sees every word beside the sentence that explains it, which is why there
 * is no `help` word to type.
 *
 * The words keep the palette's own titles, so a reader who learned an action from the palette
 * finds the same thing here instead of a second vocabulary.
 */

/** A word `/pty` acts on. */
export type PtyWord = 'sessions' | 'web' | 'url' | 'filter' | 'scope' | 'settings' | 'restart'

/**
 * One row of the picker, and one entry of the dispatch table.
 *
 * `value` and `title` are both the word: the dialog contract needs a value to answer with and
 * a title to draw, and the word is the thing a reader has to learn to skip the picker next
 * time.
 */
export interface PtyOption {
  readonly value: PtyWord
  readonly title: string
  readonly description: string
}

/**
 * The picker's rows, in the order a reader meets them: the list, the web interface, the
 * other three things about the sidebar, the page, and the one destructive word last.
 */
export const PTY_OPTIONS: readonly PtyOption[] = [
  {
    value: 'sessions',
    title: 'sessions',
    description: 'The processes this conversation started, with one of them on screen.',
  },
  {
    value: 'web',
    title: 'web',
    description: 'Open the PTY web interface in your browser, paired by the server itself.',
  },
  {
    value: 'url',
    title: 'url',
    description: 'Show the web interface address without opening a browser.',
  },
  {
    value: 'filter',
    title: 'filter',
    description: 'Narrow the session list by conversation, title, command or agent.',
  },
  {
    value: 'scope',
    title: 'scope',
    description: 'Show or hide PTY sessions that another harness started, such as an MCP client.',
  },
  {
    value: 'settings',
    title: 'settings',
    description: 'The output-filter mode, build and retention, the docs and the licences.',
  },
  {
    value: 'restart',
    title: 'restart',
    description: 'Restart the daemon that owns every PTY; this ends every running session.',
  },
]

/**
 * The words that mean another one.
 *
 * `pair` only, and it points at `web`: OpenCode has a `/pair` of its own (a device pairs with
 * the app), so `pair` is the alias here and `web` is the word the picker teaches.
 */
const ALIASES: Readonly<Record<string, PtyWord>> = { pair: 'web' }

/**
 * What the host handed `run`, as a word and the rest of the line.
 *
 * The host keeps whatever follows the name in the prompt and hands it over with only the
 * first separator removed (`parseSlashHead`), so `/pty  web` arrives as ` web`. The whole
 * argument is trimmed first for that reason. Only the HEAD is lowercased: the rest is a
 * reader's own text (a filter query, one day) and must survive as typed.
 */
export interface PtySubcommand {
  /** The first word, lowercased, or '' when nothing was typed. */
  readonly word: string
  /** Everything after the first whitespace run, trimmed; '' when there is nothing. */
  readonly rest: string
}

export function parseSubcommand(input?: string): PtySubcommand {
  const argument = (input ?? '').trim()
  const end = argument.search(/\s/)
  if (end < 0) return { word: argument.toLowerCase(), rest: '' }
  return {
    word: argument.slice(0, end).toLowerCase(),
    rest: argument.slice(end).trim(),
  }
}

/** The word an argument names, or null when it names none. */
export function subcommandWord(head: string): PtyWord | null {
  const alias = ALIASES[head]
  if (alias !== undefined) return alias
  return PTY_OPTIONS.find((option) => option.value === head)?.value ?? null
}

/** How much of an unknown word the title repeats before it clips. */
export const UNKNOWN_WORD_MAX = 20

/**
 * The picker's title, naming the word that was not one - quoted and clamped, because the word
 * is whatever was typed and a mistyped query must not stretch the dialog.
 */
export function pickerTitle(head = ''): string {
  if (head === '') return 'PTY'
  return `No /pty command "${truncateText(head, UNKNOWN_WORD_MAX)}"`
}
