# Configuration

## Configuration

### Environment Variables

| Variable                      | Default      | Description                                                          |
| ----------------------------- | ------------ | -------------------------------------------------------------------- |
| `PTY_MAX_BUFFER_LINES`        | `50000`      | Maximum lines to keep in output buffer per session                   |
| `PTY_READ_MAX_TOKENS`         | `25000`      | Default `pty_read` result budget, in tokens (~100 kB)                |
| `PTY_READ_MAX_TOKENS_CEILING` | `125000`     | Hard ceiling on a caller's `maxTokens` request (~500 kB)             |
| `PTY_WEB_HOSTNAME`            | `::1`        | Hostname for the web server to bind to (IPv6 loopback by default)    |
| `PTY_WEB_PORT`                | `0` (random) | Port for the web server (0 = random port)                            |
| `PTY_OUTPUT_FILTER`           | `strip`      | `off`, `warn`, `strip` or `reject` for display filters (MCP route)   |
| `PTY_IDLE_TIMEOUT_MS`         | `7200000`    | Daemon idle exit (2 h), only with no clients and no running sessions |
| `PTY_WEB_AUTOSTART`           | unset        | `1` lets the daemon start the web UI itself                          |

### Daemon options

| Plugin option       | Default       | Description                                                                                                                   |
| ------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `daemon`            | `false`       | Delegate sessions to the shared daemon.                                                                                       |
| `daemonStart`       | `auto`        | `auto` starts a missing daemon; `never` makes a tool call fail with the socket path and the `agentterm daemon start` command. |
| `idleTimeoutMs`     | `7200000`     | Idle exit for a daemon with no clients and no running sessions. A daemon with a live session never exits on idle.             |
| `stateDir`          | sessions root | Archive the daemon owns.                                                                                                      |
| `port` / `hostname` | `0` / `::1`   | The one web UI the daemon serves.                                                                                             |

One daemon owns one archive root. A second daemon that finds a live owner for the
same archive refuses to start; another user or container with its own `$HOME` is
a different archive and therefore a different daemon.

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
> - **The web interface** has no conversation for the rules to belong to, so the host cannot be asked about it. The interface enforces the policy itself: the rules from your configuration above, read from the same file, with the same patterns. A command your rules do not mention runs, as it always did; a rule that needs approval is refused, because there is nobody to ask.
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
