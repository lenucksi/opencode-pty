# PTY Daemon

The PTY daemon (`opencode-ptyd`) runs as a separate process that owns all PTY
sessions. When enabled, sessions survive opencode server restarts — the plugin
becomes an IPC client over a Unix socket.

## Why

Without the daemon, every PTY session dies when opencode restarts. The daemon
keeps sessions alive across restarts, so a dev server you started in one
opencode session is still running when you open a new one.

## Enabling

### Option 1: Plugin option

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "@lenucksi/agentterm/v2", "options": { "daemon": true } }]
}
```

### Option 2: Environment variable

```bash
PTY_DAEMON=1 opencode
```

### Option 3: Manual

Start the daemon yourself, then point the plugin at it:

```bash
agentterm daemon start
# or from a source checkout:
bun run src/daemon/index.ts --socket /tmp/ptyd.sock --state-dir ~/.local/share/opencode-pty
```

```json
{
  "plugins": [
    {
      "package": "@lenucksi/agentterm/v2",
      "options": { "daemon": true, "socketPath": "/tmp/ptyd.sock" }
    }
  ]
}
```

`daemonStart: "never"` disables the implicit start: a tool call then fails with
the socket path and the `agentterm daemon start` command instead of inventing a
daemon. The default is `auto`.

## How it works

1. The plugin checks whether a daemon answers on the socket. A file alone is not
   an answer.
2. If not, and `daemonStart` is `auto`, it starts the daemon detached from
   opencode. The start is serialized by `ptyd.lock`; the daemon itself claims
   `<state-dir>/ptyd.owner.json` before it binds.
3. Every client — plugin, MCP, web, admin — connects to that one socket.
4. All tool calls go through IPC to the daemon.
5. The daemon pushes output and status updates back to the client.
6. If the daemon crashes, the client detects the stale socket and restarts it
   only when starting is allowed.
7. If the connection drops, the client reconnects with exponential backoff.

One daemon owns one archive root. A second daemon that finds a live owner for
the same archive refuses to start; a different user or a different container
with its own `$HOME` is a different archive and therefore a different daemon.
The web UI belongs to the daemon as well: `agentterm web` asks it for the URL
instead of starting a second HTTP server.

## Architecture

```
┌─────────────┐     Unix socket     ┌─────────────┐
│   opencode  │ ◄─────────────────► │   daemon    │
│   plugin    │   NDJSON over IPC   │  (PTYs)     │
│  (client)   │                     │  (store)    │
└─────────────┘                     └─────────────┘
```

- **Daemon**: owns PTYManager, SessionStore, socket server
- **Client (plugin)**: thin wrapper, forwards tool calls via IPC
- **Push**: daemon pushes raw_data, session_update, session_removed, exit_notification
- **Heartbeat**: client sends heartbeat every 30s; daemon shuts down after 2h
  with no clients and no running sessions

## Socket location

Default: `$XDG_RUNTIME_DIR/opencode-pty/ptyd.sock` (or `/tmp/opencode-pty/ptyd.sock`)

## State directory

Default: sessions root (from `sessionsRoot()`). Override with `--state-dir`.

## Idle timeout

The daemon shuts down after 2 hours with **no clients and no running sessions**
(`PTY_IDLE_TIMEOUT_MS` overrides this). A daemon with a live session never exits
on idle: those PTY masters have no other owner. Sessions are flushed to disk
before shutdown; on next startup, running archives are marked lost.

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

`agentterm-admin restart` still means "roll the daemon and end its sessions";
`daemon restart` is the same operation under the daemon namespace and refuses to
start a daemon that was not running.

## Limitations

- Opt-in only (default: in-process, sessions don't survive restarts)
- Web UI and TUI panel work in daemon mode but use the daemon's session list
- Exit notifications require the daemon to have a notifier configured (automatic in daemon mode)
- Sessions are not shared across reboots (in-memory daemon state is lost)
