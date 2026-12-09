# agentterm

<img src="docs/media/logo.svg" alt="agentterm — PTY sessions for agents" width="380">

> Run long-lived processes the agent can read, write to and wait on.
> Stop wrapping dev servers in `&`.

**agentterm** is a PTY layer for coding agents: an OpenCode plugin, an MCP server for
harnesses that are not OpenCode, and a standalone web terminal — like tmux, but
agent-native.

[![CI](https://github.com/lenucksi/opencode-pty/actions/workflows/ci.yml/badge.svg)](https://github.com/lenucksi/opencode-pty/actions/workflows/ci.yml)
[![Version](https://img.shields.io/npm/v/@lenucksi%2Fagentterm)](https://www.npmjs.com/package/@lenucksi/agentterm)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

A plugin for [OpenCode](https://opencode.ai) that gives the agent real PTY sessions:
run dev servers, watchers, REPLs and TUIs in the background, send them input, read
their output on demand, and get notified when they exit. Multiple sessions, real
terminal emulation, a web UI and a TUI panel.

**Status:** actively maintained on `local/modernized` (1.4.0), published as
`@lenucksi/agentterm`. Fork of
[shekohex/opencode-pty](https://github.com/shekohex/opencode-pty); features are kept in a
shape that can be contributed upstream. The plugin id, the daemon socket and the state
directory keep the name `opencode-pty`: renaming them would orphan the archive and the
sidebar preferences of every existing install.

**New in 1.4.0:** the web API requires a per-server capability token, binds loopback
only unless `PTY_WEB_ALLOW_REMOTE=1` is set deliberately, checks Origin, Host and
Sec-Fetch-Site, enforces the permission policy for browser-originated spawns, and keeps
the daemon socket at `0600` inside `0700`. See [`docs/security.md`](docs/security.md).

**Since 1.3.0:** one daemon per archive with an explicit lifecycle, a web UI the
daemon owns so every surface shares one instance, and a single `agentterm` dispatcher
(`agentterm mcp|admin|admin-mcp|web|install`) with a compiled binary. The daemon is
embedded in that binary and re-entered with `--daemon`; its lifecycle commands are
`agentterm-admin daemon ...`.

**Scope:** agentterm is a local tool. Its daemon socket and web UI are local trust
surfaces. Since 1.4.0 the web API requires a per-server capability token, delivered to
a browser by a `/#token=...` pairing URL; the page keeps it in this tab's session
storage (never a cookie or long-lived storage). That stops other local
users, other hosts and foreign web origins; it does **not** stop a same-UID process
(which can read the 0600 origin record) or root. It binds loopback only unless
`PTY_WEB_ALLOW_REMOTE=1` is set deliberately, and it also checks Origin and Host. Keep
the UI on loopback, do not expose the port to a network, and do not share the pairing
URL. Remote OpenCode/TUI access is not supported; an SSH port-forward reduces network
exposure but does not close the local browser gap. See [`docs/security.md`](docs/security.md)
for the trust boundary and each control, and [`docs/upgrade.md`](docs/upgrade.md).

## Project status

Early software, provided as-is and without warranty (see [LICENSE](LICENSE)); it is not
assured to be fit for any purpose. It may eat your lunch or run off with your dog.
Security response is best effort and covers
only the latest tagged release and `local/modernized`; see [SECURITY.md](SECURITY.md).
Contributions follow [CONTRIBUTING.md](CONTRIBUTING.md); support is best effort.

![The PTY sidebar, session panel, fullscreen view and send dialog](docs/media/tui-panel-demo.gif)

## Install

OpenCode V2 (recommended):

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "@lenucksi/agentterm", "options": { "port": 4200, "autostart": true } }]
}
```

`@lenucksi/agentterm` and `@lenucksi/agentterm/v2` are the same plugin — the bare name loads the V2
half, so a configuration that names either works. The TUI half is `@lenucksi/agentterm/v2/tui`,
and the host finds it by itself when the plugin directory has one.

This plugin needs OpenCode 2.x: the V1 plugin shape is gone, and the V2 half is the
only one there is.

### Not OpenCode? MCP.

The same nine `pty_*` tools, plus a web-UI helper, over MCP, for a harness that speaks it — Claude Code, Codex:

```json
{
  "mcpServers": {
    "pty": { "command": "bunx", "args": ["-p", "@lenucksi/agentterm", "agentterm-mcp"] }
  }
}
```

Same daemon, same sessions, same result tags — a session an MCP client starts is a
session the OpenCode plugin lists. The texts, the permission gate and the completion
signal are the route's own: see [`docs/mcp.md`](docs/mcp.md). The web interface is
also a binary of its own (`bunx -p @lenucksi/agentterm agentterm-web`) for a human who wants to watch.

Without Bun at runtime, build a single Linux executable from the checkout and point
the harness at it directly — the binary starts its daemon from itself:

```bash
bun run build:bin   # dist/bin/agentterm
claude mcp add --scope local pty -- /abs/path/dist/bin/agentterm mcp
```

## Why agentterm?

tmux is built for a human attached to a terminal. agentterm is built for a model that
reads and types, and for a human who wants to watch the same process: a **PTY** layer,
not a pipe.

|                                | tmux                    | agentterm                                                                      |
| ------------------------------ | ----------------------- | ------------------------------------------------------------------------------ |
| Who reads it                   | a human, attached       | the agent: byte-exact paging with an offset cursor, regex filter, token budget |
| Who watches                    | a human                 | the human, in the browser, on the same process                                 |
| Waiting for new output         | polling in the terminal | `pty_wait`, or a `<pty_exited>` message, instead of polling                    |
| Programs that need a TTY       | yes                     | yes — a real PTY: mouse reporting, true colour, alternate screen               |
| What outlives the session      | the tmux server         | the daemon                                                                     |
| How the agent knows it is over | —                       | `<pty_exited>` (OpenCode) / `pty_wait` (MCP)                                   |

The word **PTY** is in the name of every tool for that reason: it is what people and
models type when they are looking for this.

OpenCode v2 can background shell calls — so this plugin isn't about _whether_ a process
runs in the background. It's about **real terminal emulation** and **shared control**:

- **Processes that need a TTY** — certain Ansible plays, SSH sessions, anything that prompts or formats for a terminal.
- **Long-running serial connections** — a VM's EFI/boot manager, a serial console you drive for minutes or hours.
- **Interactive programs** — REPLs, `top`, `vim`, prompts, TUIs.
- **Dev servers & watchers** (`bun run dev`, `cargo watch`, `bun test --watch`).

With a PTY, the agent and a human can send input to the _same_ running process, short or
long-lived, and both watch it through the web UI or the TUI panel. You get a real terminal
buffer with byte-exact paging, mouse reporting, selection, true colour, and exit
notifications instead of polling — like tmux, but agent-native.

## Where to find it

- **As an OpenCode plugin** — `@lenucksi/agentterm` in `opencode.json`; the TUI panel is
  found by the host from the package itself. The plugin id it reports is `opencode-pty`.
- **As an MCP server** — the same package ships `agentterm-mcp`, an MCP stdio server for
  harnesses that are not OpenCode (Claude Code, Codex, anything that speaks MCP). It is
  not a Bash replacement: the nine `pty_*` tools are added next to whatever shell tool
  the harness already has.
- **As an admin CLI** — `agentterm-admin list|inspect|stop|remove|restart|doctor` manages
  sessions, and `agentterm-admin daemon status|start|stop|restart|restart-all` manages the
  daemon itself. `doctor` reports sockets, pids, daemon generations and ports, and tells a
  foreign instance from a stale record.
- **As an admin MCP server** — `agentterm-admin-mcp` exposes the same operations as
  six tools, for a harness that manages the daemon itself.
- **As a web terminal** — `agentterm-web` serves the same interface against the daemon,
  loopback by default.
- **Search terms that find it** — `pty`, `terminal`, `tmux`, `mcp`, `mcp-server`,
  `opencode-plugin`. The repository carries those as GitHub topics, the package as npm
  keywords, and the description names PTY, terminal, MCP and OpenCode in one sentence.

## Try it

Ask the agent: _"Start `bun run dev` as a background session and tell me when it's ready."_
It will call `pty_spawn`, wait for `<pty_exited>`/`pty_wait`, and report the URL.

![An agent spawning a PTY session and reporting what it printed](docs/media/web-ui-agent.gif)

That recording is a real run against a free model: the sidebar grows the `api`
session while the agent works, and the answer comes back with the port the
process printed.

The same works from Claude Code over MCP: Claude starts a PTY session through
the compiled binary, and the web pane switches from Claude's own session to the
one Claude started — and back. The recording (`bun run capture:claude`) is made
by hand, because it needs a Claude login with usage credits; it is not part of
CI.

The recording at the top continues with the human side: the sidebar opens with
the sessions grouped by conversation, `/pty sessions` enlarges one into the
panel, `f3` gives the PTY the whole screen, and `f4` sends
`hello world from pty entered` to a running session. The web sidebar keeps
showing every session while this happens; clicking its `console` row shows the
very same PTY, with the same line, in the web pane before returning to the
OpenCode tab.

![The same PTY in the web pane, with the line sent from the TUI](docs/media/web-ui-same-session.png)

## One session, end to end

```
pty_spawn: command="bun", args=["run","dev"], description="Dev server", title="Dev Server"
→ <pty_spawned id="pty_a1b2c3d4" cols="240" rows="80">

pty_read:  id="pty_a1b2c3d4", limit=50
→ last 50 lines of output

pty_read:  id="pty_a1b2c3d4", pattern="error|ERROR", ignoreCase=true
→ only the matching lines

pty_write: id="pty_a1b2c3d4", data="\x03"
→ Ctrl+C

pty_kill:  id="pty_a1b2c3d4"
→ terminated; the buffer stays readable
```

## Output filtering

A PTY command that pipes through `| head` or `| tail` cuts the shared buffer
before the human watching the session can see it. The plugin can handle that:

- `off` runs the command exactly as written;
- `warn` runs it and explains the `pty_read` alternative;
- `strip` removes a safe `| head`/`| tail` before the spawn, including the last
  command of an `&&` chain (default);
- `reject` refuses a safe filter before anything runs.

```json
"plugins": [{ "package": "@lenucksi/agentterm", "options": { "outputFiltering": "warn" } }]
```

`pty_spawn` accepts a per-call `filterMode` override, and the MCP route reads
`PTY_OUTPUT_FILTER`. The web Settings dialog and the TUI `/pty settings` page
expose the same switch. Only a filter whose output reaches the terminal is
touched; control flow, command substitution, byte/follow flags and streaming
producers such as `yes` or `tail -f` are left alone and reported instead.

## Why this over the alternatives

- **vs. OpenCode's `bash` tool**: `bash` blocks until the process exits. PTYs run in the background and the agent reads, writes and waits on its own schedule — and gives the agent a real terminal, not a pipe.
- **vs. `tmux`/`screen`**: no second tool to learn, no pane to attach to. Sessions are first-class objects the agent can list, resize, screenshot and kill, with a web UI and a TUI panel.
- **vs. shelling out with `&`**: real terminal emulation (mouse reporting, selection, true colour), a bounded output buffer with byte-exact paging, and exit notifications instead of polling.

## Common invocations

```bash
# Dev server, sized for a wide terminal
pty_spawn({ command: "bun", args: ["run","dev"], description: "Dev server", cols: 200, rows: 50 })

# Serial console (raw line discipline — Enter arrives as CR, not LF)
pty_spawn({ command: "virsh", args: ["-c","qemu:///system","console","--force","myguest"],
            description: "Guest serial console", raw: true })

# Build, then wait for it
pty_spawn({ command: "npm", args: ["run","build"], description: "Build", notifyOnExit: true })
pty_wait({ id: "pty_..." })

# Full-screen program as a screen, not a byte stream
pty_screen({ id: "pty_..." })
```

```bash
# One daemon per user; explicit lifecycle
agentterm-admin daemon status
agentterm-admin daemon start
agentterm-admin daemon restart       # nothing to restart -> no start
agentterm-admin daemon restart-all
agentterm-admin daemon stop

# Session list: one line per session, filtered and bounded
agentterm-admin list --status running --limit 20
```

## Configuration

The daemon is not optional: it owns every PTY session and runs every command, so a
host that cannot reach one (and, with the default `daemonStart: "auto"`, cannot
start one) fails the setup with the socket path and the
`agentterm-admin daemon start` / `agentterm-admin doctor` command that fixes it.
There is no in-process mode.

Environment variables (full table in [`docs/configuration.md`](docs/configuration.md)):

| Variable              | Default      | What it does                               |
| --------------------- | ------------ | ------------------------------------------ |
| `PTY_MAX_BUFFER_SIZE` | `1000000`    | Characters kept per session (about 1 MB)   |
| `PTY_READ_MAX_TOKENS` | `25000`      | Default `pty_read` budget                  |
| `PTY_WEB_PORT`        | `0` (random) | Web UI port                                |
| `PTY_WEB_HOSTNAME`    | `::1`        | Web UI bind host                           |
| `PTY_OUTPUT_FILTER`   | `strip`      | `off`, `warn`, `strip` or `reject` for MCP |

Plugin options (V2): `port`, `hostname`, `autostart`, `daemonStart`,
`idleTimeoutMs`, `stateDir`, `retention`, `outputFiltering`. `outputFiltering` is `off`, `warn`, `strip` (default) or `reject`
and controls display filters such as `| head`/`| tail` in PTY commands; `pty_spawn`
accepts a per-call `filterMode` override. Archive retention (`maxSessions`,
`maxAgeDays`, `maxBytesPerSession`) is enforced on the shared on-disk archive; see
`docs/configuration.md`.

Permissions: the model's `pty_spawn`/`pty_write` calls go through OpenCode's own
permission system — the same rules and the same prompt the built-in `bash` tool uses.
The web interface has no session to ask about, so it starts what you asked for.
See `docs/configuration.md`.

## Status, versioning, upgrade

- **Status**: actively maintained on `local/modernized` (1.4.0). Fork of
  [shekohex/opencode-pty](https://github.com/shekohex/opencode-pty); features are kept in a
  shape that can be contributed upstream.
- **Versioning**: SemVer. Breaking changes get a major bump.
- **Upgrade**: OpenCode checks for plugin updates on startup. Force a clean reinstall with
  `rm -rf ~/.cache/opencode/packages/@lenucksi/agentterm && opencode`.

## Web UI & TUI panel

- **Web UI**: React/ghostty-web, real-time WebSocket streaming, mouse selection, themes,
  download, session groups, coloured output. Start with `/pty web`.
- **TUI panel**: a PTY section in OpenCode's sidebar (2.0.23+), a per-conversation
  session panel (`/pty sessions`) with coloured output, scrollback and a command line,
  and `/pty settings` for build/retention, the output-filter mode, docs and licences.
- **Desktop app**: an experimental GUI part adds one command, **View → Open PTY
  sessions**, which starts the web interface and opens the paired page in the app's own
  pane when the app has one, else in your system browser — the capability token never
  reaches the app. Install it in the global `opencode.json(c)`; see
  [`docs/desktop.md`](docs/desktop.md).
- **REST API + WebSocket**: see [`docs/api.md`](docs/api.md).
- **Version identity**: `GET /api/server` and the Settings dialog show the build's
  version and the commit it was built from.

![The web UI in action](docs/media/web-ui-demo.gif)

![A running session next to its live output](docs/media/web-ui-session.png)

![A full-screen program in the same terminal](docs/media/web-ui-fullscreen.png)

![Output filters in the web settings](docs/media/web-ui-settings.png)

![The TUI settings and help page, shown in the web terminal](docs/media/tui-settings.png)

![The TUI sidebar with grouped running and finished sessions](docs/media/tui-sidebar.png)

![The TUI session panel next to the conversation](docs/media/tui-panel.png)

## How it works

1. **Spawn**: bun-pty runs the command in the background.
2. **Buffer**: rolling ring buffer (default 1 MB) with absolute character offsets.
3. **Read**: byte-exact paging via `since`; regex filtering; whole-result token budget.
4. **Screen**: `pty_screen` replays the buffer through the same VT parser the web UI uses.
5. **Write**: any input, including escape sequences.
6. **Lifecycle**: sessions persist until cleanup; auto-cleanup on session end.
7. **Notify**: `notifyOnExit` sends a `<pty_exited>` message.

More detail: [`docs/how-it-works.md`](docs/how-it-works.md), [`docs/diagrams.md`](docs/diagrams.md).

## Documentation

- [`docs/api.md`](docs/api.md) — REST API and WebSocket streaming
- [`docs/configuration.md`](docs/configuration.md) — environment variables, permissions, retention
- [`docs/security.md`](docs/security.md) — trust boundary, controls and what is not protected
- [`docs/daemon.md`](docs/daemon.md) — the daemon, its lifecycle and the web server
- [`docs/upgrade.md`](docs/upgrade.md) — upgrading from a previous release
- [`docs/web-ui.md`](docs/web-ui.md) — Web UI features and starting it
- [`docs/tui-panel.md`](docs/tui-panel.md) — TUI sidebar and session panel
- [`docs/desktop.md`](docs/desktop.md) — Desktop app command, install and tested versions
- [`docs/how-it-works.md`](docs/how-it-works.md) — buffer, paging, screen rendering
- [`docs/credits.md`](docs/credits.md) — licence and the projects this stands on
- [`docs/diagrams.md`](docs/diagrams.md) — sequence diagrams
- [`docs/development.md`](docs/development.md) — local setup and quality gate
- [`SECURITY.md`](SECURITY.md) — supported versions and private vulnerability reporting
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — contribution and test expectations
- [`SUPPORT.md`](SUPPORT.md) — support scope and response expectations

## Local development

```bash
bun install --force --frozen-lockfile
bun run test:local   # full quality gate (~15 steps)
bun run test:llm     # real model, costs tokens
bun run capture:demo # regenerate docs/media/web-ui-demo.gif
bun run capture:tui  # regenerate docs/media/tui-demo.gif and tui-settings.png
bun run capture:agent  # regenerate web-ui-agent.gif and tui-panel-demo.gif (free model)
bun run capture:claude # regenerate web-ui-claude.gif (needs a Claude login; human only, not CI)
```

See [`docs/development.md`](docs/development.md).

## Licence

MIT — see [LICENSE](LICENSE). [Credits](docs/credits.md) names the four projects this
stands on; the full third-party notice is generated at build time (`dist/licenses.json`
and `dist/THIRD-PARTY-NOTICES.md`, shown in the docs dialog's **Licences** tab), with
each package's copyright line and every distinct licence body reproduced once.

## Contributing

Contributions welcome. Open an issue or PR. See [`CONTRIBUTING.md`](CONTRIBUTING.md).

## Credits

- [OpenCode](https://opencode.ai) — the coding assistant this plugin extends
- [bun-pty](https://github.com/sursaone/bun-pty) — cross-platform PTY for Bun
- [shekohex/opencode-pty](https://github.com/shekohex/opencode-pty) — the upstream project this fork is based on; thanks for the original work

---

The V1 plugin is gone: the bare package name loads the V2 half, and OpenCode 1.x is no
longer supported.
