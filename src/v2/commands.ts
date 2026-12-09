import open from 'open'
import { PtyClient } from '../client/pty-client.ts'
import { getPtyManager, restartDaemon } from '../plugin/pty/manager.ts'
import type { Notice } from '../shared/notice.ts'
import { pairingUrlFor } from '../shared/runtime.ts'
import { PTYServer, type ServerOptions } from '../web/server/server.ts'
import { notifyUser } from './rpc.ts'
import type { CommandDraft, OpencodePtyOptions } from './types.ts'

export const PTY_OPEN_CLIENT_COMMAND = 'pty-open-background-spy'
export const PTY_SHOW_SERVER_URL_COMMAND = 'pty-show-server-url'
export const PTY_RESTART_DAEMON_COMMAND = 'pty-daemon-restart'

/** What the plugin needs from a web surface, local or daemon-owned. */
export interface WebSurface {
  readonly origin: string
  readonly port?: number
  readonly hostname?: string
  getWsUrl(): string
  /**
   * A single-use WebSocket ticket, when this process owns the server. The
   * daemon-owned surface cannot mint one in another process and says so.
   */
  mintTicket(): string | null
  publishNotice(notice: Notice): void
  dispose(): void
}

let activeServer: WebSurface | null = null

export async function getOrCreateServer(
  options?: ServerOptions,
  manager: ReturnType<typeof getPtyManager> = getPtyManager()
): Promise<WebSurface> {
  if (activeServer) return activeServer
  if (manager instanceof PtyClient) {
    // The daemon owns the single web server. The plugin only asks for its URL;
    // starting a second one here is what produced four servers and four ports.
    const origin = await manager.webStart(options)
    const parsed = new URL(origin)
    activeServer = {
      origin,
      port: Number.parseInt(parsed.port, 10) || undefined,
      hostname: parsed.hostname,
      getWsUrl: () => `${origin.replace(/^http/, 'ws')}/ws`,
      mintTicket: () => null,
      publishNotice: (notice) => {
        void manager.webPublishNotice(notice)
      },
      dispose: () => {},
    }
    return activeServer
  }
  const local = await PTYServer.createServer(options)
  activeServer = {
    origin: local.origin,
    port: local.server.port,
    hostname: local.server.hostname,
    getWsUrl: () => local.getWsUrl(),
    mintTicket: () => local.mintTicket(),
    publishNotice: (notice) => local.publishNotice(notice),
    dispose: () => local[Symbol.dispose](),
  }
  return activeServer
}

export function getActiveServer(): WebSurface | null {
  return activeServer
}

export function stopActiveServer(): void {
  if (activeServer) {
    activeServer.dispose()
    activeServer = null
  }
}

/**
 * Start the server and hand its pairing URL to the OS opener.
 *
 * The one place the token-bearing URL leaves this process, so a surface without a shell -
 * the desktop's GUI half - can ask for exactly what the slash command does. Only the origin
 * comes back: it carries no token, and a caller that needs the URL asks the browser to open
 * it instead of receiving it.
 *
 * The opener is a parameter so a test can say what was opened without launching a browser,
 * and so nothing else in this process can reach the URL: the return value is the origin.
 */
export async function openWebInterface(
  options?: ServerOptions,
  opener: (target: string) => unknown = open
): Promise<string> {
  const server = await getOrCreateServer(options)
  // Not awaited, as before: a browser that refuses to launch is not a failed command.
  void opener(pairingUrlFor(server.origin) ?? server.origin)
  return server.origin
}

export async function handleOpenClientCommand(options?: ServerOptions): Promise<string> {
  // Open the pairing URL (token in the fragment) but never repeat it in the
  // message: the message is agent-visible output, and the token is full control.
  const message = `PTY Sessions Web Interface opened at: ${await openWebInterface(options)}`
  notifyUser(message, 'success')
  return message
}

export async function handleShowServerUrlCommand(options?: ServerOptions): Promise<string> {
  const server = await getOrCreateServer(options)
  const message = `PTY Sessions Web Interface URL: ${server.origin}`
  notifyUser(message, 'info')
  return message
}

/**
 * Restart the daemon from the command line.
 *
 * The daemon outlives the host by design, which is also why a rebuilt daemon does
 * not take effect on a host restart - this is the way to roll it. It ends every
 * session the daemon owns, so the description says so.
 *
 * Every command here says what it did, because the host drops a command's result:
 * a command that works and a command that did nothing look the same otherwise.
 */
export async function handleRestartDaemonCommand(): Promise<string> {
  const { oldPid, newPid } = await restartDaemon('tui')
  if (oldPid === null && newPid === null) {
    const message = 'There is no PTY daemon on this machine, so there was nothing to restart.'
    notifyUser(message, 'warning')
    return message
  }
  const message = `PTY daemon restarted: old pid ${oldPid ?? 'none'}, new pid ${newPid ?? 'none'}.`
  notifyUser(message, 'success')
  return message
}

/**
 * Registers the PTY slash commands with opencode v2's `CommandEditor`.
 *
 * opencode v2's `command.transform` draft exposes `add(definition)` only
 * (there is no `update`), so commands must be created with an `execute`
 * handler rather than "updated".
 */
export function registerV2Commands(draft: CommandDraft, options?: OpencodePtyOptions): void {
  if (typeof draft.add !== 'function') {
    return
  }
  const add = draft.add.bind(draft)

  add({
    name: PTY_OPEN_CLIENT_COMMAND,
    description: 'Open PTY Sessions Web Interface',
    execute: async () => {
      await handleOpenClientCommand(options)
    },
  })

  add({
    name: PTY_SHOW_SERVER_URL_COMMAND,
    description: 'Show PTY Sessions Web Interface URL',
    execute: async () => {
      await handleShowServerUrlCommand(options)
    },
  })

  add({
    name: PTY_RESTART_DAEMON_COMMAND,
    description: 'Restart the PTY daemon (ends every running PTY session)',
    execute: async () => {
      await handleRestartDaemonCommand()
    },
  })
}
