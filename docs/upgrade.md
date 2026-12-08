# Upgrading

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
`/pty-open-background-spy` opens it. The token is kept in this tab's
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
  `PTY_WEB_PORT` pins one. `/pty-show-server-url` and `agentterm web` print it.
- `PTY_MAX_BUFFER_LINES` is gone; the buffer bound is `PTY_MAX_BUFFER_SIZE` in
  characters (`1000000`, about 1 MB for ASCII).
