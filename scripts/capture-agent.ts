/**
 * Records an agent using the pty tools, then a human inspecting those sessions
 * in the TUI panel, inside the agentterm web UI.
 *
 * A free `opencode/*` model runs in an isolated host (its own XDG directories,
 * database and plugin shim), the web UI renders that TUI as a PTY session, and
 * Playwright records both the sidebar growing the session the model spawns and
 * the panel/fullscreen/send views of it. No credentials, no paid tokens, which
 * is what makes the run usable in CI.
 *
 * The browser is 1920x1080 and the session size is left to the web terminal:
 * it reports its own geometry, so what is recorded is what a human sees.
 *
 * Usage: bun run capture:agent
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

import { bootstrapCredentials, buildRunEnv, createWorkspace } from '../test/llm/workspace.ts'

const ROOT = resolve(import.meta.dir, '..')
const CACHE_ROOT = join(homedir(), '.cache', 'tmp', 'opencode', 'capture-agent')
const WORKSPACE = join(CACHE_ROOT, 'workspace')
const PORT_FILE = join(CACHE_ROOT, 'server-port.txt')
const VIDEO_DIR = join(CACHE_ROOT, 'video')
const MEDIA = join(ROOT, 'docs', 'media')
const SHOT = join(MEDIA, 'web-ui-agent.png')
const GIF = join(MEDIA, 'web-ui-agent.gif')
const PANEL_SHOT = join(MEDIA, 'tui-panel.png')
const FULL_SHOT = join(MEDIA, 'tui-panel-fullscreen.png')
const SEND_SHOT = join(MEDIA, 'tui-panel-send.png')
const ECHO_SHOT = join(MEDIA, 'tui-panel-echo.png')
const WEB_SAME_SHOT = join(MEDIA, 'web-ui-same-session.png')
const SIDEBAR_SHOT = join(MEDIA, 'tui-sidebar.png')
const PANEL_GIF = join(MEDIA, 'tui-panel-demo.gif')
const FIXTURE = join(ROOT, 'test', 'e2e', 'demo-server-log.py')
const ECHO_FIXTURE = join(ROOT, 'test', 'e2e', 'demo-echo.py')
const BUILD_FIXTURE = join(ROOT, 'test', 'e2e', 'demo-build-log.py')
const SEND_LINE = 'hello world from pty entered'
const ECHO_PATTERN = /hello world from pty entered/
const MODEL = process.env.PTY_CAPTURE_MODEL ?? 'opencode/deepseek-v4.1-flash-free'
const TARGET_WIDTH = 1280
const FPS = 10
const MAX_GIF_BYTES = 3 * 1024 * 1024
const PROMPT =
  `Use the pty tools (not the shell/bash tool; load the pty-usage skill if you need ` +
  `the reference). Start \`python3 -u ${FIXTURE}\` as a PTY session described exactly ` +
  `\`api\`, wait until it prints "listening", then tell me the port it reports.`

// The headless shell needs the browser system libraries this checkout keeps
// beside the cache instead of installing them system-wide.
const PLAYWRIGHT_LIBS = join(homedir(), '.local', 'share', 'playwright-libs', 'usr', 'lib64')
if (existsSync(PLAYWRIGHT_LIBS)) {
  process.env.LD_LIBRARY_PATH = [PLAYWRIGHT_LIBS, process.env.LD_LIBRARY_PATH]
    .filter((part) => part !== undefined && part !== '')
    .join(':')
}

interface SessionSummary {
  id: string
  description?: string
  parentSessionId?: string
}

interface SpawnSpec {
  command: string
  args: string[]
  description: string
  workdir?: string
  parentSessionId?: string
}

interface ServerHandle {
  origin: string
  stop: () => Promise<void>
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

function runFfmpeg(args: string[]): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('ffmpeg', args, { stdio: 'inherit' })
    child.on('error', rejectPromise)
    child.on('exit', (code) => resolvePromise(code ?? 1))
  })
}

async function startDemoServer(env: Record<string, string>): Promise<ServerHandle> {
  await rm(PORT_FILE, { force: true })
  const child = spawn('bun', ['run', 'test/e2e/demo-web-server.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...env,
      NODE_ENV: 'test',
      DEMO_PORT_FILE: PORT_FILE,
      DEMO_PROJECT_DIR: env.PWD ?? process.cwd(),
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  })

  const href = await waitForFile(PORT_FILE, 30_000)
  const url = new URL(href)
  return {
    origin: `http://[::1]:${url.port}`,
    stop: async () => {
      child.kill()
      await Bun.sleep(500)
    },
  }
}

async function listSessions(origin: string): Promise<SessionSummary[]> {
  const response = await fetch(`${origin}/api/sessions`)
  return (await response.json()) as SessionSummary[]
}

/** No geometry here: the web terminal reports its own size when it attaches. */
async function spawnViaWebSocket(origin: string, specs: SpawnSpec[]): Promise<void> {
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

async function spawnOpenCode(origin: string, projectDir: string): Promise<string> {
  const before = new Set((await listSessions(origin)).map((session) => session.id))
  await spawnViaWebSocket(origin, [
    {
      command: 'opencode',
      args: ['--standalone', '--auto', projectDir],
      workdir: projectDir,
      description: 'OpenCode TUI',
    },
  ])

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const created = (await listSessions(origin)).find(
      (session) => !before.has(session.id) && session.description === 'OpenCode TUI'
    )
    if (created !== undefined) return created.id
    await Bun.sleep(250)
  }
  throw new Error('opencode session did not appear')
}

async function screenLines(origin: string, id: string): Promise<string[]> {
  const response = await fetch(`${origin}/api/sessions/${id}/screen`)
  if (!response.ok) return []
  const body = (await response.json()) as { lines?: string[] }
  return body.lines ?? []
}

async function screenText(origin: string, id: string): Promise<string> {
  return (await screenLines(origin, id)).join('\n')
}

/** Click a row inside the TUI through the terminal's mouse reporting. */
async function clickScreenRow(origin: string, id: string, pattern: RegExp): Promise<boolean> {
  const lines = await screenLines(origin, id)
  const index = lines.findIndex((line) => pattern.test(line))
  if (index < 0) return false
  const line = lines[index] ?? ''
  const match = pattern.exec(line)
  // The sidebar and the panel draw in the RIGHT half of a wide terminal. A
  // fixed column would click the chat; use where the matched text actually is.
  const col = (match?.index ?? 0) + 2
  const row = index + 1
  await send(origin, id, `\x1b[<0;${col};${row}M`)
  await send(origin, id, `\x1b[<0;${col};${row}m`)
  return true
}

async function waitForScreen(
  origin: string,
  id: string,
  pattern: RegExp,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pattern.test(await screenText(origin, id))) return
    await Bun.sleep(250)
  }
  throw new Error(
    `timed out waiting for ${pattern} on the TUI screen; last screen:\n${await screenText(origin, id)}`
  )
}

/** Wait for something that only makes the still better, never fails the run. */
async function waitForScreenBestEffort(
  origin: string,
  id: string,
  pattern: RegExp,
  timeoutMs: number
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pattern.test(await screenText(origin, id))) return true
    await Bun.sleep(250)
  }
  return false
}

async function send(origin: string, id: string, data: string): Promise<void> {
  const response = await fetch(`${origin}/api/sessions/${id}/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data }),
  })
  if (!response.ok) throw new Error(`input failed: ${response.status}`)
}

/** The daemon outlives this process by design; a capture must not leave it. */
async function stopDaemon(runtimeDir: string): Promise<void> {
  const pidFile = join(runtimeDir, 'opencode-pty', 'ptyd.pid')
  const raw = await Bun.file(pidFile)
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

/** Type the prompt in chunks so the recording shows it arriving. */
async function typePrompt(origin: string, id: string): Promise<void> {
  for (let index = 0; index < PROMPT.length; index += 8) {
    await send(origin, id, PROMPT.slice(index, index + 8))
    await Bun.sleep(60)
  }
}

async function waitForAgentSession(
  origin: string,
  tuiId: string,
  timeoutMs: number
): Promise<SessionSummary> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    // Anything the model starts is the only other session on this server.
    const created = (await listSessions(origin)).find((session) => session.id !== tuiId)
    if (created !== undefined) return created
    await Bun.sleep(250)
  }
  throw new Error(
    `the model never spawned a PTY session; last screen:\n${await screenText(origin, tuiId)}`
  )
}

/** opentui binds f3/f4; terminals disagree on the bytes, so try both spellings. */
async function pressFunctionKey(
  origin: string,
  id: string,
  keys: readonly string[],
  expected: RegExp
): Promise<string> {
  for (const key of keys) {
    await send(origin, id, key)
    if (await waitForScreenBestEffort(origin, id, expected, 4_000)) return key
  }
  throw new Error(`none of the function keys reached ${expected}`)
}

async function convertToGif(
  videoPath: string,
  startSeconds: number,
  seconds: number,
  out: string
): Promise<void> {
  const filter = [
    `fps=${FPS}`,
    `scale=${TARGET_WIDTH}:-1:flags=lanczos`,
    'split[s0][s1]',
    '[s0]palettegen=max_colors=160:stats_mode=diff[p]',
    '[s1][p]paletteuse=dither=bayer:bayer_scale=4',
  ].join(',')
  await mkdir(MEDIA, { recursive: true })
  await rm(out, { force: true })
  const code = await runFfmpeg([
    '-y',
    '-ss',
    startSeconds.toFixed(2),
    '-t',
    seconds.toFixed(2),
    '-i',
    videoPath,
    '-filter_complex',
    filter,
    '-loop',
    '0',
    out,
  ])
  if (code !== 0) throw new Error(`ffmpeg GIF conversion failed for ${out}`)
  const size = (await Bun.file(out).stat()).size
  console.log(`${out}: ${(size / 1024 / 1024).toFixed(2)} MB`)
  if (size > MAX_GIF_BYTES) {
    console.warn(`above the ${MAX_GIF_BYTES / 1024 / 1024} MB target`)
  }
}

async function main(): Promise<void> {
  await rm(CACHE_ROOT, { recursive: true, force: true })
  await mkdir(VIDEO_DIR, { recursive: true, mode: 0o700 })

  const workspace = createWorkspace({ root: WORKSPACE, label: 'capture-agent' })
  // A directory needs a `tui` entry next to its `index` to load the TUI half;
  // the harness shim only has the server half. The slash commands and the panel
  // live in this half, so without it `/pty sessions` does not exist.
  await writeFile(
    join(workspace.root, 'plugin', 'tui.ts'),
    `export { default } from ${JSON.stringify(join(ROOT, 'dist', 'src', 'tui', 'index.js'))}\n`
  )
  const env = buildRunEnv({ workspace })
  // The harness forces NO_COLOR for parseable transcripts; a recording wants
  // the TUI's own theme.
  delete env.NO_COLOR
  env.TERM = 'xterm-256color'
  // Both the server and the opencode child attach to one daemon, so the session
  // the model spawns lands in the sidebar the recording shows. Nothing has to be
  // switched on for that: the daemon is the only PTY owner.
  await writeFile(
    workspace.configPath,
    `${JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        plugin: [`file://${join(workspace.root, 'plugin')}`],
        model: MODEL,
        small_model: MODEL,
        permission: { webfetch: 'deny', 'websearch*': 'deny' },
      },
      null,
      2
    )}\n`
  )
  const copied = bootstrapCredentials(workspace, env)
  console.log(`Model ${MODEL}; ${copied} credentials copied; ${workspace.root}`)

  const server = await startDemoServer(env)
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      colorScheme: 'dark',
      recordVideo: { dir: VIDEO_DIR, size: { width: 1920, height: 1080 } },
    })
    const openedAt = Date.now()
    const page = await context.newPage()
    await page.goto(server.origin)
    await page.waitForSelector('.sidebar', { timeout: 20_000 })

    const id = await spawnOpenCode(server.origin, workspace.projectDir)
    await page.locator('.session-item').filter({ hasText: 'OpenCode TUI' }).first().click()
    await page.waitForSelector('.terminal.xterm', { timeout: 20_000 })
    await waitForScreen(server.origin, id, /Ask anything|OpenCode/i, 60_000)
    await Bun.sleep(2_000)
    const geometry = await (await fetch(`${server.origin}/api/sessions/${id}/screen`)).json()
    console.log(`Web terminal reported ${geometry.cols}x${geometry.rows}`)

    const promptAt = Date.now()
    await typePrompt(server.origin, id)
    await send(server.origin, id, '\r')

    const spawned = await waitForAgentSession(server.origin, id, 180_000)
    console.log(`The model spawned ${spawned.id}`)
    const reported = await waitForScreenBestEffort(server.origin, id, /4310/, 30_000)
    if (!reported) console.warn('the answer was not on screen yet; capturing anyway')
    await Bun.sleep(1_000)
    await mkdir(MEDIA, { recursive: true })
    await page.screenshot({ path: SHOT })
    console.log(`Wrote ${SHOT}`)
    // The TUI repaints a moment after the answer lands; end the clip here so the
    // GIF closes on the reported port instead of on that repaint.
    const shotAt = Date.now()
    await page.waitForTimeout(500)

    // The panel groups by the OpenCode conversation. The model's session carries
    // that id, so the extra canned sessions join the same group: seeded, not
    // invented by a second model run.
    const parent = spawned.parentSessionId
    const extras: SpawnSpec[] = [
      {
        command: 'python3',
        args: ['-u', BUILD_FIXTURE],
        description: 'build',
        ...(parent === undefined ? {} : { parentSessionId: parent }),
      },
      {
        command: 'python3',
        args: ['-c', 'print("provision: image not found"); raise SystemExit(2)'],
        description: 'provision',
        ...(parent === undefined ? {} : { parentSessionId: parent }),
      },
      // Last and still running: the panel selects the newest running session,
      // so f4 opens the send dialog for this one without a mouse click.
      {
        command: 'python3',
        args: ['-u', ECHO_FIXTURE],
        description: 'console',
        ...(parent === undefined ? {} : { parentSessionId: parent }),
      },
    ]
    await spawnViaWebSocket(server.origin, extras)
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const descriptions = (await listSessions(server.origin)).map((s) => s.description)
      if (extras.every((spec) => descriptions.includes(spec.description))) break
      await Bun.sleep(250)
    }
    await Bun.sleep(1_000)

    // The sidebar starts folded. Clicking its header is the only toggle; the
    // header is drawn in the right column, so the click uses the text's column.
    // The clip starts here so it includes the fold opening.
    const panelStart = Date.now()
    const sidebarClicked = await clickScreenRow(server.origin, id, /▶\s+PTY\s+\d+\s+sessions/)
    if (!sidebarClicked) console.warn('the sidebar header was not on the screen')
    const expandedSidebar = await waitForScreenBestEffort(
      server.origin,
      id,
      /▼\s+PTY\s+\d+\s+sessions/,
      5_000
    )
    if (!expandedSidebar) console.warn('the sidebar did not expand')
    // Keep the sidebar on screen before the panel takes that half of the window.
    await page.screenshot({ path: SIDEBAR_SHOT })
    console.log(`Wrote ${SIDEBAR_SHOT}`)
    await page.waitForTimeout(1_500)

    await send(server.origin, id, '/pty sessions')
    await Bun.sleep(300)
    await send(server.origin, id, '\r')
    await waitForScreen(server.origin, id, /PTY\s+\d+\s+sessions/, 25_000)
    // The panel's own list starts folded too; expand it when its header is on
    // screen. Unlike the sidebar this one is inside the panel, so the matching
    // column is the one the header actually occupies.
    const expanded = await clickScreenRow(server.origin, id, /sessions.*\(expand\)/)
    if (!expanded) console.warn('the session-list header was not on the screen')
    await page.waitForTimeout(800)
    await page.screenshot({ path: PANEL_SHOT })
    console.log(`Wrote ${PANEL_SHOT}`)
    await page.waitForTimeout(1_500)

    const f3 = await pressFunctionKey(server.origin, id, ['\x1bOR', '\x1b[13~'], /fullscreen/)
    await page.waitForTimeout(1_500)
    await page.screenshot({ path: FULL_SHOT })
    console.log(`Wrote ${FULL_SHOT}`)

    await send(server.origin, id, f3)
    await waitForScreen(server.origin, id, /PTY\s+\d+\s+sessions\s+panel/, 15_000)
    await pressFunctionKey(server.origin, id, ['\x1bOS', '\x1b[14~'], /Send to/)
    await page.waitForTimeout(1_500)
    await page.screenshot({ path: SEND_SHOT })
    console.log(`Wrote ${SEND_SHOT}`)

    await send(server.origin, id, SEND_LINE)
    await send(server.origin, id, '\r')
    const echoed = await waitForScreenBestEffort(server.origin, id, ECHO_PATTERN, 20_000)
    if (!echoed) console.warn('the echo was not on screen yet; capturing anyway')
    await page.waitForTimeout(1_500)
    await page.screenshot({ path: ECHO_SHOT })
    console.log(`Wrote ${ECHO_SHOT}`)

    // Same source, two surfaces: switch the web pane to the very session the
    // TUI just wrote to, then come back. The echoed line is the proof.
    await page.locator('.session-item').filter({ hasText: 'console' }).first().click()
    await page.waitForTimeout(2_000)
    await page.screenshot({ path: WEB_SAME_SHOT })
    console.log(`Wrote ${WEB_SAME_SHOT}`)

    await page.locator('.session-item').filter({ hasText: 'OpenCode TUI' }).first().click()
    await page.waitForTimeout(1_000)

    await send(server.origin, id, '\x18') // ctrl+y: close the panel
    await page.waitForTimeout(1_000)
    const panelEnd = Date.now()

    const video = page.video()
    await context.close()
    const videoPath = video === null ? null : await video.path()

    if (videoPath !== null) {
      // Keep the two stories separate: the agent's answer and the human's
      // inspection are two clips, cut from the same recording.
      const at = (when: number): number => (when - openedAt) / 1000
      const agentEnd = Math.min(at(shotAt) + 0.3, at(panelStart) - 1)
      const agentStart = Math.max(0, Math.min(at(promptAt) - 1.5, agentEnd - 22))
      await convertToGif(videoPath, agentStart, agentEnd - agentStart, GIF)
      const panelClipStart = Math.max(agentEnd, at(panelStart) - 1)
      await convertToGif(videoPath, panelClipStart, at(panelEnd) + 0.3 - panelClipStart, PANEL_GIF)
    } else {
      console.warn('Playwright produced no video; the screenshots are still usable')
    }

    await fetch(`${server.origin}/api/sessions/${id}/cleanup`, { method: 'DELETE' }).catch(() => {})
  } finally {
    await browser.close()
    await server.stop()
    await stopDaemon(env.XDG_RUNTIME_DIR ?? join(WORKSPACE, 'runtime'))
    workspace.cleanup()
    await rm(CACHE_ROOT, { recursive: true, force: true })
  }
}

await main()
