/**
 * Reading the audit trail from `agentterm-admin audit`.
 *
 * The file is read directly: the trail belongs to the machine, not to a running
 * daemon, and an operator asking what happened must not start one to find out.
 * A missing file is an empty trail, and a torn last line (a crash mid-append) is
 * skipped rather than making every earlier record unreadable.
 */

import { readFileSync } from 'node:fs'
import { auditFile, type AuditRecord } from '../plugin/pty/audit.ts'

export interface AuditTail {
  file: string
  records: AuditRecord[]
  /** Lines in the tail window that were not a full record, e.g. a torn last line. */
  skipped: number
}

export function readAuditTail(limit: number, file: string = auditFile()): AuditTail {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return { file, records: [], skipped: 0 }
  }

  const records: AuditRecord[] = []
  let skipped = 0
  const lines = text.split('\n').filter((line) => line.trim() !== '')
  for (let i = lines.length - 1; i >= 0 && records.length < limit; i -= 1) {
    const line = lines[i] as string
    try {
      records.push(JSON.parse(line) as AuditRecord)
    } catch {
      skipped += 1
    }
  }
  return { file, records: records.reverse(), skipped }
}

/** One record on one line, for a human reading a terminal. */
export function formatAuditRecord(record: AuditRecord): string {
  const details: string[] = []
  if (record.command !== undefined) {
    details.push([record.command, ...(record.args ?? [])].join(' '))
  }
  if (record.workdir !== undefined) details.push(`in ${record.workdir}`)
  if (record.bytes !== undefined) details.push(`${record.bytes} bytes`)
  return [
    record.ts,
    record.origin,
    record.action,
    record.sessionId ?? '-',
    record.ok ? 'ok' : 'fail',
    ...details,
  ].join('  ')
}
