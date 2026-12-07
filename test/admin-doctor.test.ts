import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { diagnose, inspectOrigins, socketCandidates } from '../src/admin/doctor.ts'
import { projectKey, type OriginRecord } from '../src/shared/runtime.ts'

/** A tiny server that answers the one route doctor checks. */
function healthServer(pid = process.pid): { port: number; stop: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request: Request): Response {
      if (new URL(request.url).pathname !== '/health')
        return new Response('not found', { status: 404 })
      return Response.json({
        status: 'healthy',
        timestamp: new Date().toISOString(),
        generation: 'gen-live',
        pid,
        uptime: 1,
        sessions: { total: 0, active: 0 },
        websocket: { connections: 0 },
      })
    },
  })
  const port = server.port
  if (typeof port !== 'number') throw new Error('health server did not bind')
  return { port, stop: () => server.stop() }
}

describe('admin doctor', () => {
  const root = `/tmp/opencode-pty-doctor-test-${process.pid}`
  const oldRuntime = process.env.PTY_RUNTIME_DIR
  let server: ReturnType<typeof healthServer>

  function publish(record: OriginRecord, name?: string): void {
    writeFileSync(
      join(
        root,
        name ?? `${projectKey(record.directory ?? record.worktree ?? 'none')}-${record.pid}.json`
      ),
      JSON.stringify(record)
    )
  }

  beforeAll(() => {
    mkdirSync(root, { recursive: true })
    process.env.PTY_RUNTIME_DIR = root
    server = healthServer()
  })

  afterAll(() => {
    server.stop()
    if (oldRuntime === undefined) delete process.env.PTY_RUNTIME_DIR
    else process.env.PTY_RUNTIME_DIR = oldRuntime
    rmSync(root, { recursive: true, force: true })
  })

  it('marks a dead own record as stale, not as a live server', async () => {
    publish({
      pid: 999_999,
      hostname: '127.0.0.1',
      port: 1,
      directory: root,
      startedAt: Date.now(),
    })
    const report = await diagnose(root, `${root}/missing.sock`)
    const own = report.origins.find((origin) => origin.project === root)
    expect(own?.own).toBe(true)
    expect(own?.live).toBe(false)
    expect(own?.pidAlive).toBe(false)
    expect(report.findings.some((finding) => finding.includes('stale server record'))).toBe(true)
  })

  it('reports a foreign live server without treating it as one of ours', async () => {
    publish({
      pid: process.pid,
      hostname: '127.0.0.1',
      port: server.port,
      directory: '/tmp/a-foreign-project',
      startedAt: Date.now() + 1,
    })
    const report = await diagnose(root, `${root}/missing.sock`)
    const foreign = report.origins.find((origin) => origin.project === '/tmp/a-foreign-project')
    expect(foreign?.live).toBe(true)
    expect(foreign?.own).toBe(false)
    expect(report.findings.some((finding) => finding.includes('another instance runs'))).toBe(true)
  })

  it('finds duplicate project keys served by two different live processes', async () => {
    const second = healthServer(process.pid + 1)
    try {
      const shared = {
        hostname: '127.0.0.1',
        directory: '/tmp/duplicated-project',
        startedAt: Date.now() + 2,
      }
      publish({ ...shared, pid: process.pid, port: server.port }, 'duplicate-a.json')
      publish({ ...shared, pid: process.pid + 1, port: second.port }, 'duplicate-b.json')
      const report = await diagnose(root, `${root}/missing.sock`)
      expect(report.duplicates.projects).toContain(projectKey('/tmp/duplicated-project'))
      expect(report.findings.some((finding) => finding.includes('live servers for project'))).toBe(
        true
      )
    } finally {
      second.stop()
    }
  })

  it('does not count recycled-port records as duplicate live servers', async () => {
    const shared = {
      hostname: '127.0.0.1',
      port: server.port,
      directory: '/tmp/recycled-project',
      startedAt: Date.now() + 3,
    }
    publish({ ...shared, pid: process.pid }, 'recycled-a.json')
    publish({ ...shared, pid: process.pid + 1 }, 'recycled-b.json')
    const report = await diagnose(root, `${root}/missing.sock`)
    expect(report.duplicates.ports).not.toContain(`127.0.0.1:${server.port}`)
    expect(report.findings.some((finding) => finding.includes('is superseded by'))).toBe(true)
  })

  it('flags a socket file that no daemon answers', async () => {
    const report = await diagnose(root, `${root}/missing.sock`)
    expect(report.daemon.socketExists).toBe(false)
    expect(report.daemon.answering).toBe(false)
    expect(report.findings.some((finding) => finding.includes('no daemon answers'))).toBe(true)
  })

  it('distinguishes a foreign generation from a stale one of this boot', async () => {
    publish(
      {
        pid: 999_998,
        hostname: '127.0.0.1',
        port: 1,
        directory: root,
        generation: 'gen-own',
        startedAt: Date.now() + 3,
      },
      'stale-own.json'
    )
    publish(
      {
        pid: process.pid,
        hostname: '127.0.0.1',
        port: server.port,
        directory: '/tmp/generation-foreign',
        generation: 'gen-foreign',
        startedAt: Date.now() + 4,
      },
      'foreign.json'
    )
    writeFileSync(join(root, 'leftover.sock'), 'not a socket')
    expect(socketCandidates(`${root}/missing.sock`)).toContain(`${root}/leftover.sock`)
    const report = await diagnose(root, `${root}/missing.sock`, 'gen-own')
    expect(report.sockets.some((socket) => socket.path === `${root}/leftover.sock`)).toBe(true)
    expect(report.findings.some((finding) => finding.includes('stale daemon socket'))).toBe(true)
    const stale = report.origins.find((origin) => origin.record.generation === 'gen-own')
    const foreign = report.origins.find((origin) => origin.record.generation === 'gen-foreign')
    expect(stale?.live).toBe(false)
    expect(foreign?.live).toBe(true)
    expect(report.generation).toBe('gen-own')
    expect(
      report.findings.some((finding) =>
        finding.includes('stale server from this daemon generation gen-own')
      )
    ).toBe(true)
    expect(
      report.findings.some((finding) => finding.includes('generation gen-foreign, not gen-own'))
    ).toBe(true)
  })

  it('finds stale daemon sockets without starting one', async () => {
    writeFileSync(join(root, 'leftover.sock'), 'not a socket')
    const report = await diagnose(root, `${root}/missing.sock`)
    expect(report.sockets.some((socket) => socket.path === `${root}/leftover.sock`)).toBe(true)
    expect(report.findings.some((finding) => finding.includes('stale daemon socket'))).toBe(true)
  })

  it('reads every well-formed record and ignores junk files', async () => {
    writeFileSync(join(root, 'broken.json'), '{not json')
    const origins = await inspectOrigins(root)
    expect(origins.length).toBeGreaterThanOrEqual(3)
    expect(origins.every((origin) => typeof origin.record.port === 'number')).toBe(true)
  })
})
