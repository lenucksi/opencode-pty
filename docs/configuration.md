# Configuration

## Configuration

### Environment Variables

| Variable                      | Default                                                | Description                                                                                                                                                                                             |
| ----------------------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PTY_MAX_BUFFER_SIZE`         | `1000000`                                              | Characters of scrollback kept per session (about 1 MB). Read at module load, so set it before the process starts — and before the daemon does.                                                          |
| `PTY_READ_MAX_TOKENS`         | `25000`                                                | Default `pty_read` result budget, in tokens                                                                                                                                                             |
| `PTY_READ_MAX_TOKENS_CEILING` | `125000`                                               | Hard ceiling on a caller's `maxTokens` request                                                                                                                                                          |
| `PTY_WEB_HOSTNAME`            | `::1`                                                  | Hostname for the web server to bind to (IPv6 loopback by default)                                                                                                                                       |
| `PTY_WEB_PORT`                | `0` (random)                                           | Port for the web server (0 = random port)                                                                                                                                                               |
| `PTY_WEB_ALLOW_REMOTE`        | unset                                                  | `1` allows a non-loopback `PTY_WEB_HOSTNAME` bind. The per-server token then stays the only authentication, and one warning is logged at bind.                                                          |
| `PTY_WEB_AUTOSTART`           | unset                                                  | `1` lets the daemon start the web UI itself at daemon start                                                                                                                                             |
| `PTY_OUTPUT_FILTER`           | `strip`                                                | `off`, `warn`, `strip` or `reject` for display filters (MCP route)                                                                                                                                      |
| `PTY_PERMISSION`              | unset                                                  | Permission rules as a JSON array in the MCP server's env block, for a harness with no OpenCode config (see [`mcp.md`](mcp.md))                                                                          |
| `PTY_DAEMON`                  | unset                                                  | `1` is the same as the `daemon: true` plugin option                                                                                                                                                     |
| `PTY_IDLE_TIMEOUT_MS`         | `7200000`                                              | Daemon idle exit (2 h), only with no clients and no running sessions                                                                                                                                    |
| `PTY_RUNTIME_DIR`             | `$XDG_RUNTIME_DIR/opencode-pty` or `/tmp/opencode-pty` | Directory holding the per-project origin records a TUI reads to find a server. **It does not move the daemon socket** in this release; use `agentterm-admin --socket PATH` for that.                    |
| `PTY_DAEMON_SELF`             | unset                                                  | `1` makes the daemon re-enter this same binary with `--daemon` instead of spawning the sibling `daemon/index.js` (`.ts` in a source checkout). A compiled binary sets it itself; do not set it by hand. |
| `OPENCODE_PTY_STATE_DIR`      | sessions root                                          | Overrides the whole archive location (all sessions, the trash, the index).                                                                                                                              |
| `OPENCODE_PTY_PERSIST`        | unset                                                  | `0` disables the on-disk archive entirely (no history across runs).                                                                                                                                     |

### Daemon options

| Plugin option       | Default       | Description                                                                                                                                                               |
| ------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon`            | `false`       | Delegate sessions to the shared daemon.                                                                                                                                   |
| `daemonStart`       | `auto`        | `auto` starts a missing daemon; `never` makes a tool call fail with the socket path and the `agentterm-admin daemon start` command instead of creating machine state.     |
| `idleTimeoutMs`     | `7200000`     | Idle exit for a daemon with no clients and no running sessions. A daemon with a live session never exits on idle.                                                         |
| `stateDir`          | sessions root | Archive the daemon owns.                                                                                                                                                  |
| `port` / `hostname` | `0` / `::1`   | The one web server the daemon starts — on demand (`/pty-show-server-url`, `agentterm web`) or at daemon start when `autostart` is set.                                    |
| `autostart`         | `false`       | Start the web server at startup: the daemon's one when a daemon is used (`PTY_WEB_AUTOSTART`), the plugin's own otherwise. Without it the server starts on first request. |
| `outputFiltering`   | `strip`       | Display-filter mode; see below.                                                                                                                                           |
| `retention`         | see below     | Partial `RetentionPolicy` for the archive; omitted fields keep their default.                                                                                             |

There is no `socketPath` option. Lifecycle commands are
`agentterm-admin daemon status|start|stop|restart|restart-all`; see
[`daemon.md`](daemon.md).

One daemon owns one archive root. A second daemon that finds a live owner for the
same archive refuses to start; another user or container with its own `$HOME` is
a different archive and therefore a different daemon.

### Retention

The archive is bounded on disk, and the caps belong to the store rather than to a
viewer's preferences, because every client reads the same index.

| Cap                  | Default | Measured against                                                                 |
| -------------------- | ------- | -------------------------------------------------------------------------------- |
| `maxSessions`        | `200`   | Newest sessions kept; older ones are pruned.                                     |
| `maxAgeDays`         | `14`    | Sessions older than this are pruned.                                             |
| `maxBytesPerSession` | `5 MiB` | Per-session log; beyond it the log rotates once and the older output is dropped. |

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    { "package": "@lenucksi/agentterm", "options": { "retention": { "maxSessions": 50 } } }
  ]
}
```

Changing a cap takes effect at once — the store re-prunes when the options are
applied, so lowering one removes sessions immediately. Removed sessions are
renamed into `.trash/` rather than deleted, so a mistaken removal is still
restorable; the trash is emptied before anything else at the next start, which
makes the undo window "until the server restarts".

### Output filtering

A PTY command that pipes output through `head` or `tail` cuts the shared buffer
before the human watching the session can see it. `outputFiltering` controls
what the plugin does about that:

| Mode     | Behaviour                                                       |
| -------- | --------------------------------------------------------------- |
| `off`    | Run the command exactly as written.                             |
| `warn`   | Run it, then explain the cut and the `pty_read` alternative.    |
| `strip`  | Remove a _safe_ `\| head`/`\| tail` before the spawn (default). |
| `reject` | Refuse a _safe_ filter before anything runs.                    |

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "@lenucksi/agentterm", "options": { "outputFiltering": "warn" } }]
}
```

`pty_spawn` accepts a per-call `filterMode` override. The MCP route has no plugin
options and reads `PTY_OUTPUT_FILTER` from its environment instead. Only a
top-level `upstream | head|tail` or the last link of an `&&`/`||` chain, as long
as it has no redirection of its own and no following command depends on its exit
status; control flow, command substitution, byte selection, follow mode and
streaming producers (`yes`, `tail -f`, `journalctl -f`, ...) are left untouched
and reported through `warn`.

### Permissions

This plugin respects OpenCode's [permission settings](https://opencode.ai/docs/permissions/) for the `bash` tool. Commands spawned via `pty_spawn` are checked against your `permissions` rules for the `shell` action.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "permissions": [
    { "action": "shell", "resource": "bun *", "effect": "allow" },
    { "action": "shell", "resource": "git push", "effect": "deny" },
    { "action": "shell", "resource": "terraform *", "effect": "deny" }
  ]
}
```

> [!IMPORTANT]
> **Where the gate applies, and where it does not:**
>
> - **The model's tool calls** (`pty_spawn`, `pty_write`) go through the host's own permission system: the same rules the built-in `bash` tool obeys, and the same prompt. A command that needs approval asks the user, and a refusal stops the spawn. The plugin does not have to turn "ask" into "deny" any more - it asks the host, and the host asks you.
> - **The web interface** has no conversation for the rules to belong to, so the host cannot be asked about it. The interface enforces the policy itself, deny-by-default: the rules from your configuration above, read from the same file, with the same patterns. A command your rules do not mention is refused, and so is a rule that needs approval, because there is nobody to ask. The refusal names the policy files and `PTY_PERMISSION`. The web API additionally requires the capability token from the 0600 origin record (sent as `Authorization: Bearer`, or delivered to a browser by the `/#token=...` pairing URL). The token is mandatory and per server start; it protects against other local users, other hosts and foreign web origins, but not against same-UID processes or root. The Origin/Host/Sec-Fetch-Site guards still apply. Keep the UI on loopback, do not expose the port to a network, and do not share the pairing URL.
> - **A host without a permission domain** (an older build) leaves the policy in charge for every route. The plugin log says so rather than pretending otherwise.
>
> The rules are the host's: the agent's own rules, the session's rules and the ones you saved earlier all apply, and the command is matched the way the host's own `bash` tool matches it - `"git *"` covers `git status` and `git push`.

#### Example: Allow specific commands for PTY

```json
{
  "$schema": "https://opencode.ai/config.json",
  "permissions": [
    { "action": "shell", "resource": "bun run dev", "effect": "allow" },
    { "action": "shell", "resource": "bun run build", "effect": "allow" },
    { "action": "shell", "resource": "bun test *", "effect": "allow" },
    { "action": "shell", "resource": "cargo *", "effect": "allow" },
    { "action": "shell", "resource": "python *", "effect": "allow" }
  ]
}
```
