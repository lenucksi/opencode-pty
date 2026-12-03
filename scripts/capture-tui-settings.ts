/**
 * Captures the real OpenCode TUI settings page in the agentterm web UI.
 *
 * The trick is that no terminal recorder is needed: OpenCode runs as a PTY
 * session the plugin already owns, the web UI renders that PTY through the same
 * ghostty emulator a human sees, and Playwright screenshots the browser. The
 * host is isolated under `~/.cache/tmp/opencode/capture-tui` so no real sessions,
 * credentials or config leak into the picture.
 *
 * Usage: bun run capture:tui
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const ROOT = resolve(import.meta.dir, '..')
const CACHE_ROOT = join(homedir(), '.cache', 'tmp', 'opencode', 'capture-tui')
const PROJECT = join(CACHE_ROOT, 'project')
const PORT_FILE = join(CACHE_ROOT, 'server-port.txt')
const PTY_STATE = join(CACHE_ROOT, 'pty-state')
const XDG_CONFIG = join(CACHE_ROOT, 'config')
const XDG_DATA = join(CACHE_ROOT, 'data')
const XDG_STATE = join(CACHE_ROOT, 'state')
const XDG_CACHE = join(CACHE_ROOT, 'cache')
const XDG_RUNTIME = join(CACHE_ROOT, 'runtime')
const MEDIA = join(ROOT, 'docs', 'media')
const SHOT = join(MEDIA, 'tui-settings.png')
const GIF = join(MEDIA, 'tui-demo.gif')
const POSTER = join(MEDIA, 'tui-demo-poster.png')
const VIDEO_DIR = join(CACHE_ROOT, 'video')
const WRAPPER = join(homedir(), '.config', 'opencode', 'plugins', 'opencode-pty')
const TARGET_WIDTH = 960
const FPS = 12
const MAX_GIF_BYTES = 3 * 1024 * 1024
// The Playwright headless shell needs the browser system libraries; this
// checkout keeps them beside the cache instead of installing them system-wide.
const PLAYWRIGHT_LIBS = join(homedir(), '.local', 'share', 'playwright-libs', 'usr', 'lib64')
if (existsSync(PLAYWRIGHT_LIBS)) {
  process.env.LD_LIBRARY_PATH = [PLAYWRIGHT_LIBS, process.env.LD_LIBRARY_PATH]
    .filter((part) => part !== undefined && part !== '')
    .join(':')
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

async function prepare(): Promise<void> {
  await rm(CACHE_ROOT, { recursive: true, force: true })
  for (const dir of [
    PROJECT,
    PTY_STATE,
    XDG_CONFIG,
    XDG_DATA,
    XDG_STATE,
    XDG_CACHE,
    XDG_RUNTIME,
    VIDEO_DIR,
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  await mkdir(join(XDG_CONFIG, 'opencode'), { recursive: true, mode: 0o700 })
  await writeFile(
    join(XDG_CONFIG, 'opencode', 'opencode.json'),
    `${JSON.stringify(
      {
        $schema: 'https://opencode.ai/config.json',
        plugins: [WRAPPER],
      },
      null,
      2
    )}\n`
  )
}

async function startDemoServer(): Promise<ServerHandle> {
  await rm(PORT_FILE, { force: true })
  const child = spawn('bun', ['run', 'test/e2e/demo-web-server.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DEMO_PORT_FILE: PORT_FILE,
      OPENCODE_PTY_STATE_DIR: PTY_STATE,
      // Inherited by the opencode child this server spawns below.
      XDG_CONFIG_HOME: XDG_CONFIG,
      XDG_DATA_HOME: XDG_DATA,
      XDG_STATE_HOME: XDG_STATE,
      XDG_CACHE_HOME: XDG_CACHE,
      XDG_RUNTIME_DIR: XDG_RUNTIME,
      PTY_RUNTIME_DIR: join(XDG_RUNTIME, 'opencode-pty'),
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      TERM: 'xterm-256color',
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

async function spawnOpenCode(origin: string): Promise<string> {
  const list = async (): Promise<{ id: string; description?: string }[]> => {
    const response = await fetch(`${origin}/api/sessions`)
    return (await response.json()) as { id: string; description?: string }[]
  }

  const before = new Set((await list()).map((session) => session.id))
  const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws`)
  await new Promise<void>((resolveOpen, rejectOpen) => {
    socket.addEventListener('open', () => resolveOpen(), { once: true })
    socket.addEventListener('error', () => rejectOpen(new Error('WebSocket failed')), {
      once: true,
    })
  })
  socket.send(
    JSON.stringify({
      type: 'spawn',
      command: 'opencode',
      args: ['--standalone', PROJECT],
      workdir: PROJECT,
      description: 'OpenCode TUI',
    })
  )
  socket.close()

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    const sessions = await list()
    const created = sessions.find(
      (session) => !before.has(session.id) && session.description === 'OpenCode TUI'
    )
    if (created !== undefined) return created.id
    await Bun.sleep(250)
  }
  throw new Error('opencode session did not appear')
}

async function screenText(origin: string, id: string): Promise<string> {
  const response = await fetch(`${origin}/api/sessions/${id}/screen`)
  if (!response.ok) return ''
  const body = (await response.json()) as { lines?: string[] }
  return (body.lines ?? []).join('\n')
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

async function send(origin: string, id: string, data: string): Promise<void> {
  const response = await fetch(`${origin}/api/sessions/${id}/input`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data }),
  })
  if (!response.ok) throw new Error(`input failed: ${response.status}`)
}

function runFfmpeg(args: string[]): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('ffmpeg', args, { stdio: 'inherit' })
    child.on('error', rejectPromise)
    child.on('exit', (code) => resolvePromise(code ?? 1))
  })
}

async function convertToGif(videoPath: string): Promise<void> {
  const filter = [
    `fps=${FPS}`,
    `scale=${TARGET_WIDTH}:-1:flags=lanczos`,
    'split[s0][s1]',
    '[s0]palettegen=max_colors=192:stats_mode=diff[p]',
    '[s1][p]paletteuse=dither=bayer:bayer_scale=4',
  ].join(',')
  await mkdir(MEDIA, { recursive: true })
  await rm(GIF, { force: true })
  // The first second of the recording is the unstyled page before the CSS and
  // the WebSocket are up; start just after it.
  const code = await runFfmpeg([
    '-y',
    '-ss',
    '1.2',
    '-i',
    videoPath,
    '-filter_complex',
    filter,
    '-loop',
    '0',
    GIF,
  ])
  if (code !== 0) throw new Error('ffmpeg GIF conversion failed')
  const { size } = await stat(GIF)
  if (size > MAX_GIF_BYTES) {
    console.warn(`GIF is ${(size / 1024 / 1024).toFixed(2)} MB, above the 3 MB target`)
  } else {
    console.log(`GIF is ${(size / 1024 / 1024).toFixed(2)} MB`)
  }
}

async function extractPoster(videoPath: string): Promise<void> {
  await rm(POSTER, { force: true })
  const code = await runFfmpeg([
    '-y',
    '-sseof',
    '-2',
    '-i',
    videoPath,
    '-frames:v',
    '1',
    '-update',
    '1',
    '-vf',
    `scale=${TARGET_WIDTH}:-1:flags=lanczos`,
    POSTER,
  ])
  if (code !== 0) console.warn('Poster extraction failed; the GIF alone will be used')
}

async function main(): Promise<void> {
  await prepare()
  const server = await startDemoServer()
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({
      viewport: { width: 1920, height: 1080 },
      colorScheme: 'dark',
      recordVideo: { dir: VIDEO_DIR, size: { width: 1920, height: 1080 } },
    })
    const page = await context.newPage()
    await page.goto(server.origin)
    await page.waitForSelector('.sidebar', { timeout: 20_000 })

    const id = await spawnOpenCode(server.origin)
    const row = page.locator('.session-item').filter({ hasText: 'OpenCode TUI' })
    await row.first().click({ timeout: 20_000 })
    await page.waitForSelector('.terminal.xterm', { timeout: 20_000 })

    // The TUI paints on the alternate screen; read it through the server-side
    // renderer instead of relying on the test-only window hooks of the client.
    await waitForScreen(server.origin, id, /Ask anything|OpenCode/i, 40_000)
    await Bun.sleep(3_000)

    await send(server.origin, id, '/pty-settings')
    await Bun.sleep(300)
    await send(server.origin, id, '\r')
    await waitForScreen(server.origin, id, /Output filtering/, 30_000)
    await page.waitForTimeout(1_000)

    await mkdir(MEDIA, { recursive: true })
    await page.screenshot({ path: SHOT, fullPage: false })
    console.log(`Wrote ${SHOT}`)

    // Keep the page on screen long enough for the recording to show it.
    await page.waitForTimeout(2_000)
    const video = page.video()
    await context.close()
    const videoPath = video === null ? null : await video.path()

    if (videoPath !== null) {
      await convertToGif(videoPath)
      await extractPoster(videoPath)
      console.log(`Wrote ${GIF}`)
    } else {
      console.warn('Playwright produced no video; the screenshot is still usable')
    }

    await fetch(`${server.origin}/api/sessions/${id}/cleanup`, { method: 'DELETE' }).catch(() => {})
  } finally {
    await browser.close()
    await server.stop()
    await rm(CACHE_ROOT, { recursive: true, force: true })
  }
}

await main()
