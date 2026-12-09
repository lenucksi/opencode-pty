import { OpencodeClient } from '@opencode-ai/sdk'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { connectToDaemon, initManager } from '../../src/plugin/pty/manager.ts'
import { setParentSessionTitleResolver } from '../../src/plugin/pty/parent-session-title.ts'
import { PTYServer } from '../../src/web/server/server.ts'

/**
 * Server for the README demo recording. Mirrors `test-web-server.ts`, but with
 * fixed parent session titles so the recording is deterministic.
 *
 * `DEMO_USE_DAEMON=1` switches to the shared daemon, which is what the standalone
 * web interface uses: a plugin running in another process (a real `opencode`
 * child) then spawns into the same session list instead of this server's own
 * manager. Without it the recording runs against a bare `PTYServer` - this file
 * is a server, not the plugin, which is why it may still own a manager.
 */

const DEMO_PARENT_TITLES: Record<string, string> = {
  ses_demo_build: 'Refactor CI pipeline',
  ses_demo_api: 'Ship metrics endpoint',
  ses_demo_release: 'Release dashboard',
}

if (process.env.DEMO_USE_DAEMON === '1') {
  await connectToDaemon()
} else {
  initManager(new OpencodeClient())
  setParentSessionTitleResolver({
    getTitle: async (sessionID) => DEMO_PARENT_TITLES[sessionID] ?? `Session ${sessionID}`,
  })
}

const server = await PTYServer.createServer({
  // A server without a directory publishes no origin record, and the TUI can
  // only show its sidebar when it can find one. The capture that hosts an
  // OpenCode child points this at that child's project; elsewhere the repo root
  // is still a usable key.
  directory: process.env.DEMO_PROJECT_DIR ?? process.cwd(),
})

if (!server.server.url) {
  throw new Error('Server URL not available.')
}

const portFile =
  process.env.DEMO_PORT_FILE ??
  join(homedir(), '.cache', 'tmp', 'opencode', 'capture-demo', 'server-port.txt')
mkdirSync(dirname(portFile), { recursive: true })
await Bun.write(portFile, server.server.url.href)

const response = await fetch(`${server.server.url}/api/sessions`)
if (!response.ok) {
  console.error('Demo server health check failed')
  process.exit(1)
}

console.log(`Demo server ready at ${server.server.url.href}`)
