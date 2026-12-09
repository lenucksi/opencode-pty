/**
 * Starting the daemon on this machine.
 *
 * The daemon belongs to the machine, not to one opencode instance: every instance
 * on it talks to the same socket, and the socket path and the pid file beside it
 * are the machine's. So starting it is a machine-wide decision, and the pieces
 * that make it one live here rather than in the connection code: the probe that
 * tells a live daemon from a leftover file, the lock that says who starts, and the
 * spawn that waits for an answer instead of guessing.
 */

import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'

import { type StateEnvironment, stateRoot } from '../plugin/pty/state-paths.ts'

/** Signal 0: permission check plus liveness, without disturbing the process. */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Permission bits as an operator reads them: `600`, not `384`. */
export function formatPermissionBits(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, '0')
}

function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/**
 * Refuse a symlink at a path the daemon or a client is about to use.
 *
 * Following it would put the socket - or the directory holding it - somewhere the
 * caller did not name, which is exactly what a second local account could use to
 * redirect a socket into a place it can reach.
 */
export function assertNotSymlink(path: string): void {
  let info: ReturnType<typeof lstatSync> | null = null
  try {
    info = lstatSync(path)
  } catch {
    // Missing: nothing to refuse. mkdir/stat below report their own failures.
    return
  }
  if (info.isSymbolicLink()) {
    throw new Error(`${path} is a symbolic link; refusing to use it`)
  }
}

/**
 * Make `path` a directory only this account can list or use.
 *
 * A directory created 0755 exposes the live PTY socket to every local account, and
 * an existing one may already be that way - so an existing directory is corrected,
 * not merely inspected. A directory owned by somebody else is not one this process
 * may tighten: chmod would fail, and the failure has to be the answer rather than
 * serving in the open. The error names path, owner and mode so it can be fixed.
 */
export function ensurePrivateDirectory(path: string): void {
  assertNotSymlink(path)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  // Re-check after mkdir: a symlink can appear between the check and the create.
  assertNotSymlink(path)
  const info = statSync(path)
  if (!info.isDirectory()) {
    throw new Error(`${path} is not a directory (mode ${formatPermissionBits(info.mode)})`)
  }
  const uid = currentUid()
  if (uid !== null && info.uid !== uid) {
    throw new Error(
      `${path} is owned by uid ${info.uid}, expected ${uid} (mode ${formatPermissionBits(info.mode)})`
    )
  }
  if ((info.mode & 0o777) === 0o700) return
  try {
    chmodSync(path, 0o700)
  } catch (error) {
    throw new Error(
      `${path} has mode ${formatPermissionBits(info.mode)} and owner ${info.uid}; cannot set 700: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }
  const updated = statSync(path)
  if ((updated.mode & 0o777) !== 0o700) {
    throw new Error(
      `${path} has mode ${formatPermissionBits(updated.mode)} after chmod; expected 700`
    )
  }
}

/**
 * Restrict a bound Unix socket to this account.
 *
 * `Bun.listen` creates the socket with the process umask, which on a normal machine
 * is 022 - a socket every local account can connect to and speak the daemon protocol
 * on. The chmod is what turns that file into a socket only its owner can use. A
 * socket that cannot be restricted is unlinked by the caller instead of served.
 */
export function lockDownSocket(socketPath: string): void {
  assertNotSymlink(socketPath)
  chmodSync(socketPath, 0o600)
  const info = statSync(socketPath)
  if ((info.mode & 0o777) !== 0o600) {
    throw new Error(
      `${socketPath} has mode ${formatPermissionBits(info.mode)} after chmod; expected 600`
    )
  }
}

/** The token file a daemon publishes beside its socket, and only this account reads. */
export function daemonTokenPath(socketPath: string): string {
  return join(dirname(socketPath), 'ptyd.token')
}

/**
 * Write the daemon's fresh capability token where a same-uid client can read it.
 *
 * A leftover file is replaced, never trusted: a token that outlived its daemon
 * would authenticate against the next one. `wx` is what makes the write atomic,
 * and the mode and owner are verified afterwards so a file this account cannot
 * keep private is not served from at all.
 */
export function writeDaemonToken(path: string, token: string): void {
  assertNotSymlink(path)
  try {
    unlinkSync(path)
  } catch {
    // Missing is the normal case on a fresh start.
  }
  writeFileSync(path, token, { flag: 'wx', mode: 0o600 })
  chmodSync(path, 0o600)
  const info = statSync(path)
  const uid = currentUid()
  if ((info.mode & 0o777) !== 0o600) {
    throw new Error(`${path} has mode ${formatPermissionBits(info.mode)} after write; expected 600`)
  }
  if (uid !== null && info.uid !== uid) {
    throw new Error(`${path} is owned by uid ${info.uid}, expected ${uid}`)
  }
}

/**
 * The token a daemon published beside its socket.
 *
 * Null means there is no file, which is an old daemon: it predates the handshake
 * and must keep working. A symlink is refused rather than followed - it is a
 * redirect to somebody else's token, not this daemon's.
 */
export function readDaemonToken(socketPath: string): string | null {
  const path = daemonTokenPath(socketPath)
  assertNotSymlink(path)
  try {
    const token = readFileSync(path, 'utf8').trim()
    return token === '' ? null : token
  } catch {
    return null
  }
}

/** The pid a file names, if it names one. */
export function readPid(path: string): number | null {
  try {
    const parsed = Number.parseInt(readFileSync(path, 'utf8').trim(), 10)
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
  } catch {
    return null
  }
}

/**
 * Is a daemon listening on this socket?
 *
 * A published socket path is only a hint: a daemon that died leaves the file
 * behind, and the path says nothing about whether anyone answers. Only a successful
 * connect proves a daemon is there.
 *
 * It is the only question that matters before a socket path is removed, because a
 * path with a live daemon behind it BELONGS to that daemon: removing it does not
 * stop the daemon, it makes it unreachable - it keeps running on an inode nobody
 * can reach, and the machine ends up with two daemons and one path.
 */
/**
 * A socket file younger than the start window cannot belong to a dead daemon.
 *
 * `Bun.listen` is atomic, but the probe-then-unlink in a client is not: a second
 * starter that probed before the winner bound would unlink the winner's live
 * socket. One second is several times the measured bind window.
 */
export function socketIsYoung(socketPath: string, windowMs = 1000): boolean {
  try {
    return Date.now() - statSync(socketPath).mtimeMs < windowMs
  } catch {
    return false
  }
}

export async function socketAnswers(socketPath: string): Promise<boolean> {
  try {
    const probe = await Bun.connect({
      unix: socketPath,
      socket: { data() {}, close() {}, error() {} },
    })
    probe.end()
    return true
  } catch {
    return false
  }
}

/** The socket the daemon on this machine listens on. */
export function defaultSocketPath(env: StateEnvironment = process.env): string {
  return resolveSocketPath({ env }).path
}

/**
 * The most bytes a Unix socket path can carry.
 *
 * `sockaddr_un.sun_path` is 108 bytes including the terminating NUL, so bind()
 * accepts 107. A longer path fails in the syscall, which names neither the path
 * nor the variable that built it - so it is refused here instead.
 */
export const MAX_SOCKET_PATH_BYTES = 107

export interface SocketPath {
  path: string
  /** The flag or variable that produced the path; named in every error about it. */
  source: string
}

/**
 * Where this machine's daemon socket lives, from one order of precedence.
 *
 * `--socket`, `PTY_RUNTIME_DIR`, `$XDG_RUNTIME_DIR/opencode-pty`,
 * `$XDG_STATE_HOME/opencode/opencode-pty/run`, and only when neither HOME nor an
 * XDG variable exists `/tmp/opencode-pty-<uid>`. That last one is created at 0700
 * here, by this resolver: SEC-05 refuses to serve a socket from a directory that
 * is not 0700 and owned by this uid, so a bare `/tmp` socket path is an error by
 * design, not a fallback.
 *
 * Daemon, client, admin and doctor all resolve through this function, which is
 * what keeps them from disagreeing about which socket the daemon is on.
 */
export function resolveSocketPath(
  options: { explicit?: string; env?: StateEnvironment } = {}
): SocketPath {
  const env = options.env ?? process.env
  const resolved = chooseSocketPath(options.explicit, env)
  const bytes = Buffer.byteLength(resolved.path)
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `${resolved.source} produced a socket path of ${bytes} bytes, but a Unix socket path is limited to ${MAX_SOCKET_PATH_BYTES}: ${resolved.path}`
    )
  }
  return resolved
}

function chooseSocketPath(explicit: string | undefined, env: StateEnvironment): SocketPath {
  if (explicit) return { path: explicit, source: '--socket' }
  if (env.PTY_RUNTIME_DIR) {
    // The directory itself, as `runtimeDir()` reads it: this is the opencode-pty
    // directory a caller redirected, not a parent of one.
    return { path: join(env.PTY_RUNTIME_DIR, 'ptyd.sock'), source: 'PTY_RUNTIME_DIR' }
  }
  if (env.XDG_RUNTIME_DIR) {
    return {
      path: join(env.XDG_RUNTIME_DIR, 'opencode-pty', 'ptyd.sock'),
      source: 'XDG_RUNTIME_DIR',
    }
  }
  if (env.XDG_STATE_HOME || env.HOME) {
    return {
      path: join(stateRoot(env), 'run', 'ptyd.sock'),
      source: env.XDG_STATE_HOME ? 'XDG_STATE_HOME' : 'HOME',
    }
  }
  // No HOME and no XDG at all. The only directory left is /tmp, which belongs to
  // root and is shared: this uses a per-uid directory inside it and creates it
  // 0700 itself, so `ensurePrivateDirectory` finds a directory it can own.
  const directory = join('/tmp', `opencode-pty-${currentUid() ?? 'unknown'}`)
  ensurePrivateDirectory(directory)
  return { path: join(directory, 'ptyd.sock'), source: 'the per-uid /tmp fallback' }
}

/**
 * The pid of the daemon on this machine, if there is one.
 *
 * The daemon is shared: one socket path, one pid file, every opencode instance on
 * the machine. Reading the pid file is therefore the only way to ask whether there
 * IS one - and a restart must not start what is not there.
 */
export function sharedDaemonPid(): number | null {
  try {
    return readPid(join(dirname(defaultSocketPath()), 'ptyd.pid'))
  } catch {
    // A socket path that cannot even be resolved (too long, or a variable that
    // names one) has no daemon behind it. Answers about "is one running" must not
    // throw where the honest answer is "no"; a caller that wants to *connect* still
    // gets the resolution error from `defaultSocketPath()` itself.
    return null
  }
}

/**
 * Where the daemon's own output goes.
 *
 * The client writes the daemon's stdout and stderr there, so this is the one file
 * that says why a daemon did not come up.
 */
export function daemonLogPath(): string {
  const stateHome =
    process.env.XDG_STATE_HOME ?? (process.env.HOME ? `${process.env.HOME}/.local/state` : '/tmp')
  return join(stateHome, 'opencode', 'opencode-pty.log')
}

/**
 * Take the machine-wide right to start the daemon.
 *
 * `O_EXCL` is the whole mechanism: the file's existence IS the lock, so it holds
 * between processes and needs no cleanup by a crashed owner. A lock left behind by
 * a client that died is taken over, because a dead owner must not block the
 * machine forever.
 */
export function acquireStartLock(lockPath: string): boolean {
  const claim = (): boolean => {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, `${process.pid}\n`)
      } finally {
        closeSync(fd)
      }
      return true
    } catch {
      return false
    }
  }
  if (claim()) return true
  const owner = readPid(lockPath)
  if (owner !== null && isProcessAlive(owner)) return false
  // The owner is gone. Rename-aside makes the takeover atomic: exactly one of
  // several concurrent reapers wins, and the others see ENOENT instead of
  // unlinking the fresh lock the winner just wrote.
  const reap = `${lockPath}.${process.pid}.reap`
  try {
    renameSync(lockPath, reap)
  } catch {
    return false
  }
  try {
    unlinkSync(reap)
  } catch {
    // The reaper itself is only a name; a failure here does not affect the lock.
  }
  return claim()
}

export function releaseStartLock(lockPath: string): void {
  try {
    if (readPid(lockPath) === process.pid) unlinkSync(lockPath)
  } catch {
    // Already gone, or taken over by another client.
  }
}

/**
 * Why the daemon is not there, in a form a reader can act on.
 *
 * "Daemon did not start" is a symptom; the socket path and the log are what a
 * reader needs to see next.
 */
export function daemonMissing(socketPath: string, logPath: string): string {
  return `The PTY daemon did not start: nothing is listening on ${socketPath}. Its log is at ${logPath}.`
}

/**
 * How long to wait between checks while a daemon is starting.
 *
 * The daemon binds in tens of milliseconds - measured: 37 ms from `spawn` to a socket that
 * answers, cold, on this machine. A fixed quarter-second step therefore spends several times
 * longer asleep than the thing it is waiting for, and that sleep sits on the boot path of
 * every plugin instance: a cold `opencode` start paid ~250 ms per client for a daemon that
 * was ready in 40. The schedule starts tight and falls back to the old 250 ms, so a start
 * that really is stuck costs no more than it did.
 */
const SOCKET_POLL_MS = [10, 20, 40, 80, 160, 250] as const

/** The delay before attempt `attempt`, once the tight early steps are used up. */
export function socketPollDelay(attempt: number): number {
  return SOCKET_POLL_MS[Math.min(attempt, SOCKET_POLL_MS.length - 1)] ?? 250
}

/**
 * Wait until the daemon behind `socketPath` answers, or the budget runs out.
 *
 * The answer is the proof, not the file: a socket file without a daemon behind it is
 * exactly what a start that lost a race - or a daemon that was killed - leaves behind, and
 * connecting to it is the failure this wait exists to avoid. Checking before sleeping is
 * the other half of the same point: a socket that is already there costs nothing.
 */
async function waitForAnswer(socketPath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (let attempt = 0; ; attempt += 1) {
    if (await socketAnswers(socketPath)) return true
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, socketPollDelay(attempt)))
  }
}

/**
 * Wait for a daemon to answer on the socket.
 *
 * Used when another client is starting one: the wait is the cooperation, and the answer at
 * the end is the proof.
 */
export async function waitForSocket(socketPath: string, timeoutMs: number): Promise<void> {
  if (await waitForAnswer(socketPath, timeoutMs)) return
  throw new Error(daemonMissing(socketPath, daemonLogPath()))
}

/**
 * Start the daemon, or wait for the one another client is starting.
 *
 * The daemon belongs to the machine, not to one opencode instance: every instance
 * on it talks to the same socket. "Start it" is therefore a machine-wide decision
 * and has to be one - two clients that each spawn a daemon leave a loser behind,
 * and the loser is the one that unlinks the winner's socket. The lock file says
 * who starts; the others wait for the socket instead of starting a second.
 */
export async function startDaemon(options: {
  readonly daemonBin: string
  readonly socketPath: string
  readonly stateDir: string
  readonly lockPath: string
  readonly timeoutMs: number
  /**
   * Extra environment for the daemon process.
   *
   * The plugin's web-autostart options (and the idle timeout) reach the daemon
   * through here instead of `process.env`: a client that mutates its own
   * environment leaks those values into every later child and into tests, and a
   * daemon started by another client never sees them anyway.
   */
  readonly env?: Record<string, string | undefined>
}): Promise<void> {
  // The lock lives beside the socket, and the lock cannot be taken in a directory
  // that does not exist yet. On a machine where the daemon has never run, that
  // directory is missing - and a lock that cannot be taken is a lock that is
  // never held, which is a daemon nobody starts.
  //
  // The directories are tightened BEFORE anything is spawned, so there is no
  // window in which the daemon binds into a 0755 directory. A path that is a
  // symlink, or a directory this account does not own, fails here - no daemon,
  // no socket.
  ensurePrivateDirectory(dirname(options.socketPath))
  ensurePrivateDirectory(options.stateDir)
  assertNotSymlink(options.socketPath)
  if (!acquireStartLock(options.lockPath)) {
    // Another client is starting one. Waiting for its socket is the whole
    // cooperation: a second daemon would only fight the first for the path.
    await waitForSocket(options.socketPath, options.timeoutMs)
    return
  }
  try {
    // The lock serializes starters, but a daemon may have bound between our
    // probe and this point. An answer now means there is nothing to start.
    if (await socketAnswers(options.socketPath)) return
    await spawnDaemon(options)
  } finally {
    releaseStartLock(options.lockPath)
  }
}

/**
 * The daemon's argv for a client that cannot point at a source tree.
 *
 * A compiled binary has no `dist/src/daemon/index.js` beside it; the only
 * program it can run is itself. The MCP binary sets PTY_DAEMON_SELF and answers
 * `--daemon` by importing the daemon module. Everything else keeps using the
 * built (or source) daemon entry with `bun`.
 */
export function daemonArgv(options: {
  readonly daemonBin: string
  readonly socketPath: string
  readonly stateDir: string
}): string[] {
  // `setsid` is a Linux tool; macOS has no such binary. There the spawn's own
  // `detached` flag is what puts the daemon in its own process group.
  const detach = process.platform === 'linux' ? ['setsid'] : []
  if (process.env.PTY_DAEMON_SELF === '1') {
    return [
      ...detach,
      process.execPath,
      '--daemon',
      '--socket',
      options.socketPath,
      '--state-dir',
      options.stateDir,
    ]
  }
  return [
    ...detach,
    'bun',
    options.daemonBin,
    '--socket',
    options.socketPath,
    '--state-dir',
    options.stateDir,
  ]
}

async function spawnDaemon(options: {
  readonly daemonBin: string
  readonly socketPath: string
  readonly stateDir: string
  readonly timeoutMs: number
  readonly env?: Record<string, string | undefined>
}): Promise<void> {
  const { socketPath, stateDir } = options
  const logPath = daemonLogPath()
  // No shell: the paths are arguments, not text to be re-parsed. `setsid` is what
  // detaches the daemon from this host's session so it outlives it; `nohup` is not
  // needed once stdio points at a file.
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 })
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
  const logFd = openSync(logPath, 'a', 0o600)
  try {
    const child = Bun.spawn(daemonArgv({ daemonBin: options.daemonBin, socketPath, stateDir }), {
      stdin: 'ignore',
      stdout: logFd,
      stderr: logFd,
      detached: process.platform !== 'linux',
      // The environment the client HAS, plus the daemon-only values this client
      // was given: a child does not inherit a runtime change to `process.env`,
      // and the daemon logs where the client says it logs - the two have to agree
      // on that path.
      env: { ...process.env, ...options.env },
    })
    child.unref()
  } finally {
    closeSync(logFd)
  }
  // The file can be there without a daemon behind it: one that lost the race
  // exits, and one that was killed leaves the file. Only an answer proves a
  // daemon - and the answer may come from the daemon that won the race.
  if (await waitForAnswer(socketPath, options.timeoutMs)) return
  throw new Error(daemonMissing(socketPath, logPath))
}
