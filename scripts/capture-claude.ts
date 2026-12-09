/**
 * Records Claude Code using the compiled MCP binary, then a human switching
 * from Claude's own PTY to the PTY Claude started and back.
 *
 * HUMAN ONLY. This calls a real model through the caller's Claude login, so it
 * is deliberately absent from `test:local` and every CI workflow. The scene is
 * canned otherwise: isolated runtime, state and project directories, and the
 * same demo server log the other captures use. No credentials are written to
 * the repository — the MCP config names the binary and a permission rule.
 *
 * Usage: bun run capture:claude
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const ROOT = resolve(import.meta.dir, '..')
const CACHE_ROOT = join(homedir(), '.cache', 'tmp', 'opencode', 'capture', 'claude', 'project')
const PORT_FILE = join(CACHE_ROOT, 'server-port.txt')
const VIDEO_DIR = join(CACHE_ROOT, 'video')
const RUNTIME_DIR = join(CACHE_ROOT, 'runtime')
const STATE_DIR = join(CACHE_ROOT, 'sessions')
const PROJECT_DIR = join(CACHE_ROOT, 'project')
const MCP_CONFIG = join(CACHE_ROOT, 'mcp.json')
const MEDIA = join(ROOT, 'docs', 'media')
const GIF = join(MEDIA, 'web-ui-claude.gif')
const STILL = join(MEDIA, 'web-ui-claude.png')
const BINARY = join(ROOT, 'dist', 'bin', 'agentterm')
const FIXTURE = join(ROOT, 'test', 'e2e', 'demo-server-log.py')
const SOCKET = join(RUNTIME_DIR, 'opencode-pty', 'ptyd.sock')
const PID_FILE = join(RUNTIME_DIR, 'opencode-pty', 'ptyd.pid')
const TARGET_WIDTH = 1280
const FPS = 10
const MAX_GIF_BYTES = 3 * 1024 * 1024

const PROMPT =
  `Use the MCP pty tool pty_spawn (never Bash) to start ` +
  `\`python3 -u ${FIXTURE}\` as a background PTY session described exactly \`api\`. ` +
  `Wait until it prints "listening", then tell me the port it reports.`
const SYSTEM_HINT =
  'For this task use only the pty_* MCP tools. Do not use the Bash tool or any shell command.'

interface SessionSummary {
  readonly id: string
  readonly description?: string
}

/** A child of a long capture must not outlive a failed run. */
function stop(child: ChildProcess | undefined): void {
  if (child === undefined || child.exitCode !== null) return
  child.kill('SIGTERM')
}

function baseEnv(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

async function waitForFile(path: string, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      const content = (await readFile(path, 'utf8')).trim()
      if (content.length > 0) return content
    }
    await Bun.sleep(200)
  }
  throw new Error(`Timed out waiting for ${path}`)
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs: number, what: string) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await Bun.sleep(250)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function runFfmpeg(args: string[]): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('ffmpeg', args, { stdio: 'inherit' })
    child.on('error', rejectPromise)
    child.on('exit', (code) => resolvePromise(code ?? 1))
  })
}

async function listSessions(origin: string): Promise<SessionSummary[]> {
  const response = await fetch(`${origin}/api/sessions`)
  return (await response.json()) as SessionSummary[]
}

/** No geometry: the web terminal tells the PTY how large it is. */
async function spawnViaWebSocket(
  origin: string,
  specs: ReadonlyArray<{
    readonly command: string
    readonly args: string[]
    readonly description: string
    readonly workdir?: string
  }>
): Promise<void> {
  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws`)
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', () => resolveOpen(), { once: true })
    socket.addEventListener('error', () => rejectOpen(new Error('WebSocket failed')), {
      once: true,
    })
  })
  for (const spec of specs) {
    socket.send(JSON.stringify({ type: 'spawn', ...spec }))
  }
  socket.close()
}

async function screenText(origin: string, id: string): Promise<string> {
  const response = await fetch(`${origin}/api/sessions/${id}/screen`)
  if (!response.ok) return ''
  const body = (await response.json()) as { lines?: string[] }
  return (body.lines ?? []).join('\n')
}

async function convertToGif(videoPath: string, start: number, seconds: number): Promise<void> {
  const filter = [
    `fps=${FPS}`,
    `scale=${TARGET_WIDTH}:-1:flags=lanczos`,
    'split[s0][s1]',
    '[s0]palettegen=max_colors=160:stats_mode=diff[p]',
    '[s1][p]paletteuse=dither=bayer:bayer_scale=4',
  ].join(',')
  await mkdir(MEDIA, { recursive: true })
  await rm(GIF, { force: true })
  const code = await runFfmpeg([
    '-y',
    '-ss',
    start.toFixed(2),
    '-t',
    seconds.toFixed(2),
    '-i',
    videoPath,
    '-filter_complex',
    filter,
    '-loop',
    '0',
    GIF,
  ])
  if (code !== 0) throw new Error('ffmpeg GIF conversion failed')
  const size = (await Bun.file(GIF).stat()).size
  console.log(`${GIF}: ${(size / 1024 / 1024).toFixed(2)} MB`)
  if (size > MAX_GIF_BYTES) {
    console.warn(`above the ${MAX_GIF_BYTES / 1024 / 1024} MB target`)
  }
}

async function stopDaemon(): Promise<void> {
  const raw = await Bun.file(PID_FILE)
    .text()
    .catch(() => '')
  const pid = Number.parseInt(raw.trim(), 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    return
  }
  await Bun.sleep(400)
  try {
    process.kill(pid, 0)
    process.kill(pid, 'SIGKILL')
  } catch {
    // Already gone.
  }
}

async function main(): Promise<void> {
  if (!existsSync(BINARY)) throw new Error(`${BINARY} missing; run bun run build:bin first`)
  const libs = join(homedir(), '.local', 'share', 'playwright-libs', 'usr', 'lib64')
  if (existsSync(libs)) {
    process.env.LD_LIBRARY_PATH = [libs, process.env.LD_LIBRARY_PATH]
      .filter((part) => part !== undefined && part !== '')
      .join(':')
  }

  await rm(CACHE_ROOT, { recursive: true, force: true })
  await mkdir(VIDEO_DIR, { recursive: true, mode: 0o700 })
  await mkdir(RUNTIME_DIR, { recursive: true, mode: 0o700 })
  await mkdir(STATE_DIR, { recursive: true, mode: 0o700 })
  await mkdir(PROJECT_DIR, { recursive: true, mode: 0o700 })

  const permission = JSON.stringify([{ action: 'shell', resource: '*', effect: 'allow' }])
  const env: Record<string, string> = {
    ...baseEnv(),
    XDG_RUNTIME_DIR: RUNTIME_DIR,
    OPENCODE_PTY_STATE_DIR: STATE_DIR,
    PTY_PERMISSION: permission,
  }
  await writeFile(
    MCP_CONFIG,
    `${JSON.stringify(
      {
        mcpServers: {
          pty: {
            command: BINARY,
            args: ['mcp'],
            env: {
              XDG_RUNTIME_DIR: RUNTIME_DIR,
              OPENCODE_PTY_STATE_DIR: STATE_DIR,
              PTY_PERMISSION: permission,
            },
          },
        },
      },
      null,
      2
    )}\n`,
    { mode: 0o600 }
  )

  let daemon: ChildProcess | undefined
  let demoServer: ChildProcess | undefined
  let succeeded = false
  const browser = await chromium.launch()
  try {
    daemon = spawn(BINARY, ['--daemon'], { env, cwd: PROJECT_DIR, stdio: 'ignore' })
    await waitFor(() => Promise.resolve(existsSync(SOCKET)), 20_000, 'the isolated daemon socket')

    demoServer = spawn('bun', ['run', 'test/e2e/demo-web-server.ts'], {
      cwd: ROOT,
      env: {
        ...env,
        DEMO_USE_DAEMON: '1',
        NODE_ENV: 'test',
        DEMO_PORT_FILE: PORT_FILE,
        DEMO_PROJECT_DIR: PROJECT_DIR,
      },
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    const href = await waitForFile(PORT_FILE, 30_000)
    const origin = `http://${new URL(href).hostname}:${new URL(href).port}`

    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      colorScheme: 'dark',
      recordVideo: { dir: VIDEO_DIR, size: { width: 1920, height: 1080 } },
    })
    const openedAt = Date.now()
    const page = await context.newPage()
    await page.goto(origin)
    await page.waitForSelector('.sidebar', { timeout: 20_000 })

    const before = new Set((await listSessions(origin)).map((session) => session.id))
    await spawnViaWebSocket(origin, [
      {
        command: 'claude',
        args: [
          '-p',
          PROMPT,
          '--output-format',
          'text',
          '--permission-mode',
          'auto',
          '--strict-mcp-config',
          '--mcp-config',
          MCP_CONFIG,
          '--append-system-prompt',
          SYSTEM_HINT,
        ],
        workdir: PROJECT_DIR,
        description: 'Claude Code',
      },
    ])
    await waitFor(
      async () =>
        (await listSessions(origin)).some(
          (session) => !before.has(session.id) && session.description === 'Claude Code'
        ),
      30_000,
      'the Claude Code session'
    )
    const claudeId = (await listSessions(origin)).find(
      (session) => !before.has(session.id) && session.description === 'Claude Code'
    )?.id
    if (claudeId === undefined) throw new Error('Claude Code session vanished')

    await page.locator('.session-item').filter({ hasText: 'Claude Code' }).first().click()
    await page.waitForSelector('.terminal.xterm', { timeout: 20_000 })
    await Bun.sleep(3_000)

    let spawnedId = ''
    try {
      await waitFor(
        async () => {
          const screen = await screenText(origin, claudeId)
          if (/weekly limit|out of usage credits/i.test(screen)) {
            throw new Error(
              'Claude account is out of usage credits; the capture needs a login with capacity'
            )
          }
          const created = (await listSessions(origin)).find(
            (session) => session.id !== claudeId && !before.has(session.id)
          )
          if (created === undefined) return false
          spawnedId = created.id
          return true
        },
        120_000,
        'the PTY Claude spawned'
      )
    } catch (error) {
      // The cache is kept on failure: Claude's last screen and the daemon log
      // are the only evidence of why a real model did not call the tool.
      console.error(`Claude's last screen:\n${await screenText(origin, claudeId)}`)
      console.error(`Sessions: ${JSON.stringify(await listSessions(origin))}`)
      throw error
    }
    console.log(`Claude spawned ${spawnedId}`)
    await waitFor(
      async () => (await screenText(origin, spawnedId)).includes('listening'),
      40_000,
      'the demo server log'
    )
    // Claude's own answer arrives after the tool call; best effort, the still
    // is useful even when the model words it differently.
    const answered = await waitFor(
      async () => /4310/.test(await screenText(origin, claudeId)),
      60_000,
      'the reported port'
    ).then(
      () => true,
      () => false
    )
    if (!answered) console.warn('the port was not on screen yet; capturing anyway')

    // Switch to the session Claude started, then back: the recording shows
    // both the origin icon and that one human can move between the two.
    await page.locator('.session-item').filter({ hasText: 'api' }).first().click()
    await page.waitForTimeout(3_000)
    await page.locator('.session-item').filter({ hasText: 'Claude Code' }).first().click()
    await page.waitForTimeout(3_000)
    await mkdir(MEDIA, { recursive: true })
    await page.screenshot({ path: STILL })
    console.log(`Wrote ${STILL}`)
    const endAt = Date.now()
    await page.waitForTimeout(500)

    const video = page.video()
    await context.close()
    const videoPath = video === null ? null : await video.path()
    if (videoPath !== null) {
      const start = Math.max(0, 1)
      const seconds = (endAt - openedAt) / 1000 - start
      if (seconds > 1) await convertToGif(videoPath, start, seconds)
    } else {
      console.warn('Playwright produced no video; the still is still usable')
    }

    for (const id of [claudeId, spawnedId]) {
      await fetch(`${origin}/api/sessions/${id}/cleanup`, { method: 'DELETE' }).catch(() => {})
    }
    succeeded = true
  } finally {
    await browser.close()
    stop(daemon)
    stop(demoServer)
    await stopDaemon()
    await Bun.sleep(300)
    if (succeeded) await rm(CACHE_ROOT, { recursive: true, force: true })
    else console.error(`Kept ${CACHE_ROOT} for inspection`)
  }
}

await main()
