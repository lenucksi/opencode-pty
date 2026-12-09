# Upgrading

## 1.4.0 → next release (protocol 2)

### Breaking: the daemon is the only PTY owner

The in-process mode is gone. Every PTY session is created, owned and executed by
the daemon, and the plugin, the MCP route, `agentterm web` and the admin CLI are
its clients. What stops working:

- **`daemon: true` and `PTY_DAEMON=1` no longer exist.** They are ignored; there is
  nothing to opt into. Remove them from the configuration and from any script or
  service file that set them.
- **A host that cannot reach and cannot start a daemon no longer runs.** Plugin
  setup fails with the socket path and the commands that fix it, instead of
  serving sessions that would die with the host. `daemonStart: "never"` is
  unchanged and still fails when nothing is listening; the default `auto` starts
  one.
- **A session no longer belongs to the host that started it.** It lives in the
  daemon, so `agentterm-admin daemon stop` (and a `restart`) ends it - and a host
  restart no longer does.

```bash
agentterm-admin daemon start     # what the failure message names
agentterm-admin doctor           # socket, pid, log and what is wrong with them
```

Everything else in this release keeps working the way the daemon path already did:
the one web server, the pairing token, the per-project origin record and the
retention policy.

### The daemon socket requires a handshake

The daemon mints a capability token per start, writes it as `ptyd.token` (mode
`0600`) beside the socket, and requires every client to present it before its
first request:

```
{"method":"authenticate","params":{"token":"pty_..."}}   →  {"method":"authenticated"}
```

Anything else is answered with `{"error":"unauthenticated: ..."}` and the
connection is closed; an unauthenticated connection that stays silent is closed
after 2 s. The client reads the token from that file itself, so no configuration
changes and no token is passed on a command line.

Updating the package does not update a daemon that is already running, so a new
client can meet the old one. Both directions are covered:

- **New client, old daemon (no `ptyd.token`)** — the client sends no handshake and
  keeps working as before. It logs a warning naming
  `agentterm-admin daemon restart`, and the old daemon keeps answering every
  request it knows.
- **Old client, new daemon** — the old client's first request is refused with
  `unauthenticated: ...`, naming the same command. Roll the daemon to fix it:

  ```bash
  agentterm-admin daemon restart
  ```

  That ends every session the daemon owns, so do it at a moment you choose.

The token is per daemon start: a restart rotates it, and anything holding the old
one is refused. It never appears in a log, in `doctor` output, in a notice, in an
error message, in an argv or in the owner record. For what the token does and does
not protect against, see [`security.md`](security.md#daemon-handshake).

### The socket can move off `/tmp`

The socket path now comes from one resolver: `--socket`, `PTY_RUNTIME_DIR`,
`$XDG_RUNTIME_DIR/opencode-pty`, `$XDG_STATE_HOME/opencode/opencode-pty/run`, and
only without HOME or any XDG variable `/tmp/opencode-pty-<uid>`. A machine that has
`XDG_RUNTIME_DIR` keeps the old path; one that never had it had its socket in the
shared `/tmp`, which is no longer used.

An old daemon is still on the old path. `agentterm-admin doctor` names it, and

```bash
agentterm-admin daemon restart-all
```

moves it to the resolved one. This migration is time-boxed and is removed on
2027-03-01. See [`daemon.md`](daemon.md#legacy-tmp-sockets-time-boxed).

### The TUI commands are one `/pty` with subcommands

`/pty` opens a picker that lists what it can do, and the word after it runs one:
`/pty sessions`, `/pty web`, `/pty url`, `/pty filter`, `/pty scope`,
`/pty settings`, `/pty restart`.

The four that used to be their own slash commands still resolve —
`/pty-sessions`, `/pty-filter`, `/pty-settings` and `/pty-scope` — but as
aliases of `/pty`, so they open the picker instead of going straight to the
panel, the prompt or the page. Use the word directly. The aliases go in 2.0;
the palette entries (`PTYs of this session`, `Filter PTY sessions`, `Toggle
sessions from other surfaces`, `PTY settings and help`) are unchanged.

## 1.3.0 → 1.4.0

### The web API now requires a capability token

The server mints a token per start and stores it in the 0600 origin record. Every
route except `GET /health` and the static shell/assets needs
`Authorization: Bearer <token>`. A browser must be opened through the pairing
URL:

```
http://127.0.0.1:<port>/#token=pty_...
```

`agentterm web` prints that pairing URL instead of a bare address, and
`/pty web` opens it. The token is kept in this tab's
`sessionStorage` (never a cookie or long-lived storage), so a reload keeps
working and a new tab starts unpaired. A `401` clears it and asks to pair again.

WebSocket clients exchange the token for a single-use ticket at
`POST /api/ws-ticket` and put only the ticket in the socket URL. A client that
talks HTTP directly reads the token from the origin record (or the pairing URL).

The token protects against other local users, other hosts and foreign web
origins. It does **not** protect against a process running as the same user
(which can read the origin record) or root.

### Health is liveness only

`GET /health` now answers `{status, service, timestamp}`. Pid, uptime and
session/socket counts moved to the authenticated `GET /api/server`.

`GET /pairing` answers `{service, pairing, build}` so an unpaired page can name the
build it is talking to. It is public for the same reason `/health` is, and carries
only the marker, the document version and `{version, commit, dirty}` — no pid,
uptime, generation, session ids or counts, paths, environment or token.

## 1.2.1 → 1.3.0

### The `agentterm` command replaces the separate bin scripts

1.3.0 ships one dispatcher:

```bash
agentterm mcp          # the PTY tools over MCP (stdio)
agentterm admin ...    # session and daemon management
agentterm admin-mcp    # the admin operations over MCP
agentterm web          # print the pairing URL for the web UI
agentterm install      # print harness configuration snippets
```

The compiled binary (`dist/bin/agentterm`) is the same entrypoint, so it takes a
subcommand where an old script used to be the whole command. The legacy npm bin
names still work and forward to the same code: `agentterm-mcp`, `agentterm-web`,
`agentterm-admin`, `agentterm-admin-mcp`, plus the `opencode-pty-*` names.
Nothing in an existing harness configuration has to change; move to `agentterm ...`
when it is convenient.

### Restart the daemon once

A 1.2.1 daemon does not know `web_start`, the method the plugin now uses to ask the
daemon for its web server. Until it is replaced, every request fails with
`unknown method: web_start` and the plugin cannot show the interface.

```bash
agentterm-admin daemon restart
```

**This ends every session the old daemon owns.** The PTY masters die with the
process. The archive on disk survives and stays restorable, so a session you still
need should be finished or replayed first. `agentterm-admin daemon status` before
the roll shows the pid that will go away.

The new daemon is started from the upgraded code, so the rebuild is a one-time step
per machine, not per OpenCode instance.

### Reinstall the plugin

OpenCode caches the plugin by package name. To force a clean reinstall:

```bash
rm -rf ~/.cache/opencode/packages/@lenucksi/agentterm && opencode
```

### What else changed

- The daemon owns **one** web server per user; the plugin, the MCP route and
  `agentterm web` ask it for the URL instead of each binding their own port.
- The web UI address is now an OS-assigned port on `::1` unless `port` or
  `PTY_WEB_PORT` pins one. `/pty url` and `agentterm web` print it.
- `PTY_MAX_BUFFER_LINES` is gone; the buffer bound is `PTY_MAX_BUFFER_SIZE` in
  characters (`1000000`, about 1 MB for ASCII).
