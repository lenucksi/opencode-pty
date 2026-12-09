/**
 * The one implementation behind both admin surfaces - the CLI and the MCP
 * server. It speaks to the daemon through `PtyClient`, never to a live plugin
 * object and never to a guessed file: a CLI process is a different process from
 * the OpenCode host, so the socket is the only authority.
 *
 * Every operation returns an outcome instead of throwing. A harness shows the
 * text, and a human reads it; an uncaught stack trace is neither an answer nor a
 * useful error. The CLI and the MCP server both turn this same shape into their
 * own output.
 */

import { resolveSocketPath, socketAnswers } from '../client/daemon-start.ts'
import { PtyClient } from '../client/pty-client.ts'
import { sessionMatches } from '../web/shared/session-search.ts'
import { sortSessionsByTime } from '../web/shared/session-meta.ts'
import { diagnose, type DoctorReport } from './doctor.ts'

export const ADMIN_COMMANDS = ['list', 'inspect', 'stop', 'restart', 'remove', 'doctor'] as const

export type AdminCommand = (typeof ADMIN_COMMANDS)[number]

export interface AdminRequest {
  command: AdminCommand
  /** Required by inspect (one id), stop and remove (one or more). */
  ids?: string[]
  /** Ask `stop` to clean up the session archive as well. Default: false. */
  cleanup?: boolean
  /** Which project the doctor counts as "own". Defaults to the caller's cwd. */
  directory?: string
  /** Override the daemon socket, e.g. for an isolated test daemon. */
  socketPath?: string
  /** Case-insensitive substring over title, description, command, agent and id. */
  pattern?: string
  /** Only list sessions in this state. */
  status?: 'running' | 'exited' | 'killed'
  /** Maximum rows to print (default 50, max 200). */
  limit?: number
}

export interface AdminOutcome {
  command: AdminCommand
  ok: boolean
  message: string
  data: unknown
}

function failure(command: AdminCommand, error: unknown): AdminOutcome {
  return {
    command,
    ok: false,
    message: error instanceof Error ? error.message : String(error),
    data: null,
  }
}

function requireIds(request: AdminRequest): string[] | null {
  const ids = (request.ids ?? []).map((id) => id.trim()).filter((id) => id !== '')
  if (ids.length > 0) return ids
  return null
}

/**
 * Run one operation.
 *
 * The client is supplied by the caller so both surfaces can choose how to
 * connect: `doctor` must never start a daemon merely to report that none is
 * running, while the session operations are entitled to reach the shared one.
 */
export async function runAdmin(client: PtyClient, request: AdminRequest): Promise<AdminOutcome> {
  const { command } = request
  try {
    switch (command) {
      case 'list': {
        const sessions = sortSessionsByTime(await client.list())
        const pattern = request.pattern?.trim() ?? ''
        const matching = sessions.filter(
          (session) =>
            (pattern === '' || sessionMatches(session, pattern)) &&
            (request.status === undefined || session.status === request.status)
        )
        const running = matching.filter((session) => session.status === 'running').length
        const limit = Math.min(200, Math.max(1, Math.floor(request.limit ?? 50)))
        const ordered = [
          ...matching.filter((session) => session.status === 'running'),
          ...matching.filter((session) => session.status !== 'running'),
        ]
        const shown = ordered.slice(0, limit)
        const omitted = ordered.length - shown.length
        const filterNote =
          pattern === '' && request.status === undefined
            ? ''
            : ` (${[
                pattern === '' ? '' : `pattern "${pattern}"`,
                request.status === undefined ? '' : `status ${request.status}`,
              ]
                .filter((part) => part !== '')
                .join(', ')})`
        return {
          command,
          ok: true,
          message:
            sessions.length === 0
              ? 'no sessions'
              : shown.length === 0
                ? `no sessions match${filterNote}`
                : `${shown.length} of ${matching.length} matching session(s), ${running} running${filterNote}` +
                  (omitted > 0 ? `; ${omitted} omitted (raise --limit, max 200)` : ''),
          data: shown,
        }
      }
      case 'inspect': {
        const ids = requireIds(request)
        if (ids === null || ids.length !== 1) {
          return { command, ok: false, message: 'inspect needs exactly one session id', data: null }
        }
        const id = ids[0] as string
        const [session, details, log] = await Promise.all([
          client.get(id),
          client.getSession(id).catch(() => null),
          client.getSessionLog(id, { tail: 40 }).catch(() => null),
        ])
        if (session === null && details === null) {
          const missing = await client.describeMissingSession(id).catch(() => null)
          return {
            command,
            ok: missing !== null,
            message:
              missing === null
                ? `no session with id ${id}`
                : `${id} is not live (${missing.status}; ${missing.lineCount} archived lines)`,
            data: { id, missing },
          }
        }
        return {
          command,
          ok: true,
          message: `${id}: ${session?.status ?? details?.status ?? 'unknown'}`,
          data: { id, session, details, log },
        }
      }
      case 'stop': {
        const ids = requireIds(request)
        if (ids === null) {
          return { command, ok: false, message: 'stop needs at least one session id', data: null }
        }
        const stopped: string[] = []
        const failed: string[] = []
        for (const id of ids) {
          try {
            if (await client.kill(id, request.cleanup === true)) stopped.push(id)
            else failed.push(id)
          } catch {
            failed.push(id)
          }
        }
        return {
          command,
          ok: failed.length === 0,
          message:
            `stopped ${stopped.length} session(s)` +
            (failed.length > 0 ? `; failed: ${failed.join(', ')}` : ''),
          data: { stopped, failed },
        }
      }
      case 'remove': {
        const ids = requireIds(request)
        if (ids === null) {
          return { command, ok: false, message: 'remove needs at least one session id', data: null }
        }
        const result = await client.bulkRemove(ids)
        return {
          command,
          ok: result.failed.length === 0,
          message:
            `removed ${result.removed.length}, killed ${result.killed.length}` +
            (result.failed.length > 0 ? `; failed: ${result.failed.join(', ')}` : ''),
          data: result,
        }
      }
      case 'restart': {
        const result = await client.restartDaemon()
        return {
          command,
          ok: true,
          message: `daemon ${result.oldPid ?? 'unknown'} restarted as ${result.newPid ?? 'unknown'} (all sessions ended)`,
          data: result,
        }
      }
      case 'doctor': {
        const socketPath = resolveSocketPath({ explicit: request.socketPath }).path
        // The generation is only available from the daemon. Connect to an
        // ANSWERING socket - connect() on a silent one would start a daemon and
        // turn a report about the current state into a side effect.
        let generation: string | undefined
        if (await socketAnswers(socketPath)) {
          const probe = new PtyClient({ socketPath })
          try {
            await probe.connect()
            generation = (await probe.describeServer()).generation
          } catch {
            // The daemon disappeared between the probe and the connect.
          } finally {
            probe.disconnect()
          }
        }
        const report: DoctorReport = await diagnose(
          request.directory ?? process.cwd(),
          socketPath,
          generation
        )
        return {
          command,
          ok:
            report.daemon.answering &&
            report.duplicates.projects.length === 0 &&
            report.duplicates.ports.length === 0,
          message: report.findings.join('\n'),
          data: report,
        }
      }
    }
  } catch (error) {
    return failure(command, error)
  }
}
