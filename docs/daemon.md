# PTY Daemon

The PTY daemon (`opencode-ptyd`) runs as a separate process that owns all PTY
sessions and runs every command in them. It is not an option: the plugin, the MCP
route and `agentterm web` are IPC clients over a Unix socket, and there is no
in-process mode to fall back to.

## Why

Every PTY session lives in the daemon, so it survives opencode server restarts: a
dev server you started in one opencode session is still running when you open a
new one. One process owning them also means one web server and one archive, not
one of each per plugin instance.

## Starting

The plugin starts a daemon when none answers (`daemonStart: "auto"`, the default).
Starting it yourself is the same thing without the wait:

```bash
agentterm-admin daemon start
```

A host that cannot reach a daemon — and cannot start one — fails plugin setup with
the socket path, the `agentterm-admin daemon start` command and a pointer to
`agentterm-admin doctor`. It does not degrade to an in-process manager: a second
PTY owner beside a daemon that may still appear is the failure this design
removes.

The daemon is not a separate program: it re-enters the same binary with
`--daemon` (a compiled build), or from a source checkout:

```bash
bun run src/daemon/index.ts --socket /tmp/ptyd.sock --state-dir ~/.local/share/opencode-pty
```

There is no `agentterm daemon` route; `agentterm` dispatches `mcp`, `admin`,
`admin-mcp`, `web` and `install`. All daemon lifecycle commands live under
`agentterm-admin daemon …` (equivalently `agentterm admin daemon …`, the same
route).

There is also no `socketPath` plugin option. A client that must use a different
socket says so on the command line (`--socket PATH`); the plugin always uses the
default socket below.

`daemonStart: "never"` disables the implicit start: the setup then fails with the
socket path and the `agentterm-admin daemon start` command instead of inventing a
daemon. The default is `auto`.

## Daemon lifecycle commands

| Command                              | What it does                                                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------- |
| `agentterm-admin daemon status`      | Report every daemon that answers. Read-only, starts nothing.                                                    |
| `agentterm-admin daemon start`       | Start one if none answers; does nothing when one already does.                                                  |
| `agentterm-admin daemon stop`        | Stop the answering daemon; its sessions go with it.                                                             |
| `agentterm-admin daemon restart`     | Roll the answering daemon. No daemon answering means no start ("nothing to restart").                           |
| `agentterm-admin daemon restart-all` | Roll every daemon that answers (useful with several runtime dirs).                                              |
| `agentterm-admin restart`            | The session CLI's restart: connect (starting a daemon if none answers), then roll it. Ends all of its sessions. |
| `/pty restart` (in opencode)         | The same restart from inside a conversation; it reports old and new pid.                                        |

A restart ends every session the daemon owns — that is what rolling the process
means, and why it is a deliberate command rather than something an upgrade does
silently.

## How it works

1. The plugin checks whether a daemon answers on the socket. A file alone is not
   an answer: only a successful connect counts.
2. If not, and `daemonStart` is `auto`, it starts the daemon detached from
   opencode. The start is serialized by `ptyd.lock` beside the socket; the
   daemon itself claims `<state-dir>/ptyd.owner.json` before it binds.
3. Every client — plugin, MCP, web, admin — connects to that one socket.
4. All tool calls go through IPC to the daemon.
5. The daemon pushes output and status updates back to the client.
6. If the daemon crashes, the client detects the stale socket and restarts it
   only when starting is allowed.
7. If the connection drops, the client reconnects with exponential backoff.

### Single owner

Four files make "one daemon per machine and archive" true:

- `ptyd.sock` — the one path. A daemon that finds a live socket there exits
  instead of stealing it. A stale one is removed, but only after a connect has
  proved nobody answers, and only when the file is older than the bind window.
- `ptyd.pid` — the pid of the daemon that owns the socket, written `0600` when
  it binds and removed when it stops, and only by the daemon that owns the path.
- `ptyd.token` — the capability token for this daemon generation, `0600`, minted
  per start and removed with the socket by the daemon that owns the path. Every
  client presents it in an `authenticate` frame before its first request; see
  [`security.md`](security.md#daemon-handshake).
- `ptyd.owner.json` in the state directory — the daemon that owns the archive
  root. The socket and the archive are different keys: a second
  `XDG_RUNTIME_DIR` (ssh without `pam_systemd`, a container, a login shell) can
  produce a second socket while both daemons write the same `index.json`. The
  owner file makes that impossible rather than merely unlikely: the first daemon
  creates it with `O_EXCL`, a second one that finds a live owner exits.

The start lock `ptyd.lock` is taken with `O_EXCL` as well, so its existence is
the lock; a lock left behind by a client that died is taken over, because a dead
owner must not block the machine forever. Losing starters wait for the socket
instead of spawning a second daemon.

A different user, or a different container with its own `$HOME`, is a different
archive and therefore a different daemon.

### Web UI ownership

The daemon owns the one web server. The plugin, the MCP route and
`agentterm web` ask it for the URL instead of each starting their own, so there
is one port and one origin record rather than one per OpenCode location.
`agentterm web` prints that address and stays a thin client; it never binds a
second port against the same sessions.

## Socket location

One resolver (`resolveSocketPath`) decides it, in this order:

1. `--socket PATH` (from `agentterm-admin` or a direct daemon start),
2. `$PTY_RUNTIME_DIR/ptyd.sock`,
3. `$XDG_RUNTIME_DIR/opencode-pty/ptyd.sock`,
4. `$XDG_STATE_HOME/opencode/opencode-pty/run/ptyd.sock` (or, without
   `XDG_STATE_HOME`, `~/.local/state/opencode/opencode-pty/run/ptyd.sock`),
5. only when neither `HOME` nor any XDG variable exists:
   `/tmp/opencode-pty-<uid>/ptyd.sock`, a per-user directory the resolver creates
   at `0700` itself.

The daemon, the client, `agentterm-admin` and `doctor` all resolve through it, so
they cannot disagree about which socket the daemon is on. A path longer than 107
bytes is refused before anything binds, with the path and the variable that
produced it in the message.

`PTY_RUNTIME_DIR` is the opencode-pty directory itself, the same directory that
holds the per-project origin records; it moves the socket with them.

The socket sits in a directory created or corrected to `0700`, owned by this user,
and the socket file itself is chmod'ed to `0600` (`ensurePrivateDirectory`,
`lockDownSocket`). A symlinked socket or socket directory is refused rather than
followed. The daemon's capability token lives beside it as `ptyd.token`, also
`0600`. `agentterm-admin doctor` reports the socket's mode and owner and redacts
the token. See [`security.md`](security.md).

### Legacy `/tmp` sockets (time-boxed)

A daemon from before 1.5 could be serving `/tmp/opencode-pty/ptyd.sock` (or the
same path under `$TMPDIR`). `doctor` names such a socket, and

```bash
agentterm-admin daemon restart-all
```

stops that daemon and starts the replacement on the resolved path. This shim is
removed on **2027-03-01** (`LEGACY_SOCKET_SHIM_UNTIL` in `src/admin/doctor.ts`);
after that a daemon that old has to be stopped by hand.

## State directory

Default: sessions root (from `sessionsRoot()`, i.e.
`$XDG_STATE_HOME/opencode/opencode-pty/sessions`, falling back to
`~/.local/state/...`). Override with the `stateDir` plugin option or
`--state-dir`.

## Idle timeout

The daemon shuts down after 2 hours with **no clients and no running sessions**
(`PTY_IDLE_TIMEOUT_MS` overrides this). A daemon with a live session never exits
on idle: those PTY masters have no other owner. Sessions are flushed to disk
before shutdown; on next startup, running archives are marked lost.

## Upgrading from 1.2.1

The daemon is a separate process running the code that started it, so upgrading
the package does not upgrade a daemon that is already running — a rebuilt daemon
does not take effect on an opencode restart either. Roll it explicitly:

```bash
agentterm-admin daemon restart
```

That ends every session the daemon owns, so do it at a moment you choose. A
plugin that meets a daemon speaking another protocol version logs a warning that
names that command and both versions (`the daemon speaks protocol version 1,
this client speaks 2; run "agentterm-admin daemon restart" to replace the
daemon`) instead of failing somewhere later as a missing method. The other
direction says the same thing on the wire: a pre-2 client's first request is
refused with `unauthenticated: …`, which names the restart command too.
A method a newer client added is answered `unknown method` by an older daemon of
the same version - that is why adding one does not bump the protocol version. The
one-shot pairing link (`web_ticket`) is the first of these, and it turns that
answer into the same restart command rather than handing out no ticket.
See [`upgrade.md`](upgrade.md) for the full notes.

## Debugging

Check daemon logs:

```bash
cat ~/.local/state/opencode/opencode-pty.log
```

Check every daemon that answers:

```bash
agentterm-admin daemon status
```

Restart one, or all, without guessing at pids:

```bash
agentterm-admin daemon restart
agentterm-admin daemon restart-all
```

Stop it explicitly:

```bash
agentterm-admin daemon stop
```

## Limitations

- The daemon must be reachable: a host that can neither reach nor start one fails
  the plugin setup instead of running sessions that would die with it.
- The web UI and the TUI panel read the daemon's session list; they have no view of
  anything else.
- Exit notifications require the daemon to have a notifier configured (automatic).
- Sessions are not shared across reboots (in-memory daemon state is lost).
- The web API requires the per-server capability token (0600 origin record, or
  the pairing URL). It does not stop a same-UID process or root. Keep the UI on
  loopback and do not share the pairing URL.
