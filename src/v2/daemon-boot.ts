import { defaultSocketPath } from '../client/daemon-start.ts'
import { connectToDaemon } from '../plugin/pty/manager.ts'
import { logPtyEvent } from '../plugin/pty/plugin-log.ts'
import type { OpencodePtyOptions } from './types.ts'

/**
 * Connect the plugin to the daemon that owns the PTY sessions.
 *
 * The daemon is the only owner and executor: there is no in-process fallback, because a
 * second owner beside a daemon that may still appear is what the four-server failure was
 * made of. Its options therefore have to reach it through the environment before the
 * connection is made: the web autostart flags are read by the daemon process, and
 * `PTY_IDLE_TIMEOUT_MS` by the daemon's idle timer. Anything set after `connect` is one
 * daemon generation late.
 *
 * A daemon that cannot be reached fails the caller with an actionable message. `connect`
 * is a parameter so a test can exercise that failure without a daemon on the machine.
 */
export async function enableDaemonFromOptions(
  options: OpencodePtyOptions | undefined,
  connect: typeof connectToDaemon = connectToDaemon
): Promise<void> {
  // The daemon carries these, not this process: writing them to `process.env`
  // leaked them into every later child and into tests that then bound the wrong
  // host, and a daemon started by another client never saw them anyway.
  const daemonEnv: Record<string, string> = {}
  if (options?.idleTimeoutMs !== undefined) {
    daemonEnv.PTY_IDLE_TIMEOUT_MS = String(options.idleTimeoutMs)
  }
  if (options?.autostart) {
    daemonEnv.PTY_WEB_AUTOSTART = '1'
    if (options.port !== undefined) daemonEnv.PTY_WEB_PORT = String(options.port)
    if (options.hostname !== undefined) daemonEnv.PTY_WEB_HOSTNAME = options.hostname
  }
  try {
    await connect({
      stateDir: options?.stateDir,
      allowStart: options?.daemonStart !== 'never',
      env: daemonEnv,
    })
    logPtyEvent('info', 'connected to pty daemon')
  } catch (error) {
    logPtyEvent('error', 'the pty daemon is required and could not be reached', error)
    throw daemonRequired(options, error)
  }
}

/**
 * The failure a host that cannot reach a daemon has to see.
 *
 * It names the socket, the command that starts one and the command that reports why it
 * is not there, because "daemon unavailable" alone leaves a reader with nothing to do.
 * `daemonStart: 'never'` is called out separately: that configuration forbids the start
 * the caller is being told to run, and saying so is the difference between advice and a
 * contradiction.
 */
function daemonRequired(options: OpencodePtyOptions | undefined, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error)
  let socket = ''
  try {
    socket = ` (socket ${defaultSocketPath()})`
  } catch {
    // A path that cannot be resolved is already named by `detail`.
  }
  const why =
    options?.daemonStart === 'never'
      ? 'daemonStart is "never", so nothing was started'
      : 'nothing could be started'
  return new Error(
    `The PTY daemon is required and is not reachable${socket}: ${detail}. ${why}; ` +
      'start it with "agentterm-admin daemon start", or run "agentterm-admin doctor" ' +
      'for the socket, pid and log it reports.',
    { cause: error }
  )
}
