import { tool } from '@opencode-ai/plugin'

import { sessionMatches } from '../../../web/shared/session-search.ts'
import { sortSessionsByTime } from '../../../web/shared/session-meta.ts'
import { formatSessionInfo } from '../formatters.ts'
import { getPtyManager } from '../manager.ts'
import DESCRIPTION from './list.txt'

/** A full dump of a shared archive is not a useful answer to "what is running". */
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

export const ptyList = tool({
  description: DESCRIPTION,
  args: {
    pattern: tool.schema
      .string()
      .optional()
      .describe('Case-insensitive substring across title, description, command, agent and id'),
    limit: tool.schema
      .number()
      .int()
      .min(1)
      .max(MAX_LIMIT)
      .optional()
      .describe(`Maximum sessions to show (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
    status: tool.schema
      .enum(['running', 'exited', 'killed'])
      .optional()
      .describe('Only sessions in this state'),
  },
  async execute(args) {
    const sessions = sortSessionsByTime(await getPtyManager().list())
    const server = await getPtyManager().describeServer()
    const pattern = args.pattern?.trim() ?? ''
    const limit =
      args.limit === undefined
        ? DEFAULT_LIMIT
        : Math.min(MAX_LIMIT, Math.max(1, Math.floor(args.limit)))

    const matching = sessions.filter(
      (session) =>
        (pattern === '' || sessionMatches(session, pattern)) &&
        (args.status === undefined || session.status === args.status)
    )
    // Live processes first, newest first inside each half - the same rule the
    // sidebar and the TUI use, via the same sorting helper.
    const ordered = [
      ...matching.filter((session) => session.status === 'running'),
      ...matching.filter((session) => session.status !== 'running'),
    ]
    const shown = ordered.slice(0, limit)
    const omitted = ordered.length - shown.length
    const filterNote = [
      pattern === '' ? '' : `filter: "${pattern}"`,
      args.status === undefined ? '' : `status: ${args.status}`,
    ]
      .filter((part) => part !== '')
      .join(', ')

    const lines = [
      '<pty_list>',
      `Generation: ${server.generation} | ${server.running} running, ${
        server.sessions - server.running
      } finished${server.archived > 0 ? `, ${server.archived} archived` : ''}${
        filterNote === '' ? '' : ` | ${filterNote}`
      }`,
    ]

    if (sessions.length === 0) {
      lines.push('No PTY sessions.', '</pty_list>')
      return lines.join('\n')
    }
    if (shown.length === 0) {
      lines.push('No sessions match.', '</pty_list>')
      return lines.join('\n')
    }

    for (const session of shown) {
      lines.push(...formatSessionInfo(session))
    }
    lines.push(`Showing: ${shown.length} of ${ordered.length} matching session(s)`)
    if (omitted > 0) {
      lines.push(
        `… [truncated: ${omitted} more; narrow with pattern/status or raise limit up to ${MAX_LIMIT}]`
      )
    }
    lines.push('</pty_list>')
    return lines.join('\n')
  },
})
