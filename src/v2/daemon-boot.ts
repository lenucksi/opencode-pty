import { connectToDaemon } from '../plugin/pty/manager.ts'
import { logPtyEvent } from '../plugin/pty/plugin-log.ts'
import type { OpencodePtyOptions } from './types.ts'

/**
 * Hand the PTY session owner over to the persistent daemon.
 *
 * The daemon outlives the host, so its options have to reach it through the environment
 * before the connection is made: the web autostart flags are read by the daemon process,
 * and `PTY_IDLE_TIMEOUT_MS` by the daemon's idle timer. Anything set after `connect` is
 * one daemon generation late.
 *
 * `connect` is a parameter only so a test can exercise the refusal and the fallback
 * without a daemon on the machine: `daemonStart: 'never'` rethrows, everything else warns
 * and continues in-process.
 */
export async function enableDaemonFromOptions(
  options: OpencodePtyOptions | undefined,
  connect: typeof connectToDaemon = connectToDaemon
): Promise<void> {
  if (options?.idleTimeoutMs !== undefined) {
    process.env.PTY_IDLE_TIMEOUT_MS = String(options.idleTimeoutMs)
  }
  if (options?.autostart) {
    process.env.PTY_WEB_AUTOSTART = '1'
    if (options.port !== undefined) process.env.PTY_WEB_PORT = String(options.port)
    if (options.hostname !== undefined) {
      process.env.PTY_WEB_HOSTNAME = options.hostname
    }
  }
  try {
    await connect({
      stateDir: options?.stateDir,
      allowStart: options?.daemonStart !== 'never',
    })
    logPtyEvent('info', 'connected to pty daemon')
  } catch (error) {
    if (options?.daemonStart === 'never') {
      // Falling back here would create a second session owner beside a daemon
      // that may still appear. `never` means the caller must start one.
      logPtyEvent('error', 'daemon unavailable and daemonStart is never', error)
      throw error
    }
    logPtyEvent('warn', 'daemon unavailable, using in-process manager', error)
  }
}
