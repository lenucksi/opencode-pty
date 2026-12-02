/**
 * One source of truth for output filtering: the shell commands models reach for
 * by habit, and the pty_* tool that replaces each one.
 *
 * Why this matters: a PTY session is the channel the human watches live. When a
 * model pipes the command through `head`, `tail`, `grep` or a redirection, the
 * buffer is cut BEFORE it reaches that channel - the human sees the truncated
 * remainder and can never scroll back to the full output. Filtering afterwards
 * with `pty_read` leaves the buffer intact, so both audiences see the same
 * record.
 *
 * Measured across 218 archived sessions on this machine: 34 contained a genuine
 * cut - 24 `| tail` (23 of them `ansible-playbook ... 2>&1 | tail -N`), 5
 * `| head` and 4 `| grep`; `sed -n` and `tee` did not appear. The earlier
 * 114/74/52/46/18 figures were wrong: they counted `HEAD` case-insensitively
 * and every `>` in a heredoc or fd game.
 */

/** The table, shared by the tool descriptions and the embedded skill. */
export const OUTPUT_FILTERING_TABLE = `| Shell command (do not put this in a PTY command) | PTY tool instead |
| --- | --- |
| \`cmd | head -N\` | \`pty_read({ id, offset: 0, limit: N })\` |
| \`cmd | tail -N\` | \`pty_list()\` for the line count, then \`pty_read({ id, offset: lineCount - N })\` |
| \`cmd | grep -E 'pattern'\` | \`pty_read({ id, pattern: 'pattern' })\` |
| \`sed -n 'a,bp' file\` | \`pty_spawn\` \`cat file\`, then \`pty_read({ id, offset: a - 1, limit: b - a + 1 })\` |
| \`cmd > log 2>&1\` then \`tail -f log\` | \`pty_spawn\` the command without redirection; read with \`pty_read\`, watch live in the web UI |
| \`cmd | tee log\` | The PTY buffer IS the log; \`pty_read({ id, since: N })\` continues after a cut |
| \`cut\`, \`sort\`, \`uniq\`, \`wc\` on output | \`pty_read\` with \`pattern\`/\`offset\`/\`limit\`, or read the window and filter it in your reasoning |`

/** The lead-in: why the table exists, in one imperative paragraph. */
export const OUTPUT_FILTERING_RULE =
  'Keep the full output in the PTY buffer. The buffer is the shared channel the human watches live; ' +
  '`head`, `tail`, `grep`, `sed` and redirection cut the output before it reaches that channel, ' +
  'and nothing can restore it afterwards. Run the command unchanged with `pty_spawn` and filter ' +
  'the retained output with `pty_read`.'

/** The complete text, injected into both tool descriptions and the skill. */
export const OUTPUT_FILTERING_TEXT = [
  OUTPUT_FILTERING_RULE,
  '',
  OUTPUT_FILTERING_TABLE,
  '',
  'Need the exit status as well? Add `pty_wait` after the spawn. A program that paints a screen ' +
    'instead of printing lines needs `pty_screen`.',
].join('\n')
