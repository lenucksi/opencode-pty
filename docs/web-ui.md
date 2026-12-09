# Web UI

## Web UI

This plugin includes a modern React-based web interface for monitoring and interacting with PTY sessions. The daemon owns exactly one web server per user: the plugin, the MCP route and `agentterm web` ask it for the URL instead of starting their own, so there is one port and one origin record rather than one per OpenCode location.

The session sidebar can be resized by dragging the separator beside it; the
width is kept as a UI preference. A **Source** selector narrows the list to
`All`, `OpenCode`, `Claude`, `Codex` or `Other MCP` — the choice survives a
reload and combines with the text search. Each row carries the starting
harness's own SVG (OpenCode's brand asset, Claude Code and Codex from
[gilbarbara/logos](https://github.com/gilbarbara/logos)); the full sentence
stays in the icon's tooltip. MCP sessions are grouped under the title their
server supplied at `initialize`, e.g. `Claude Code · <project>`. Legacy rows
without a recorded origin show no icon; see [credits](credits.md#harness-icons) for the
licences. The terminal pane follows automatically — its
ResizeObserver reports the new geometry to the PTY, so the process behind the
screen runs at the size it is drawn at.

![agentterm Web UI](media/web-ui-demo.gif)

![A running session next to its live output](media/web-ui-session.png)

If you instruct the coding agent to run something in background, you have to name it "session",
i.e. "run xy as a background SESSION".
If you name it "task" or "process" or anything else, the agent will sometimes run it as background subprocess using `&`.

### Starting the Web UI

1. Run opencode with the plugin.
2. Run slash command `/pty-open-background-spy`.

This starts the daemon's web server (or reuses the one it already has) and opens
the browser at its root.

**There is no fixed address.** The server binds `::1` and lets the OS assign the
port, so the URL is different on every start. Pass `port` in the plugin options or
set `PTY_WEB_PORT` to pin a port; `PTY_WEB_HOSTNAME` moves the bind address. To
read the address instead of guessing it, run `/pty-show-server-url`, or
`agentterm web`, which prints it on stdout. A path the app does not have redirects
to the root, so a stale bookmark or a typo still lands on the interface.

### Starting it without OpenCode

The interface is also a binary of its own, for a harness that is not OpenCode:

```bash
bunx -p @lenucksi/agentterm agentterm web
# the legacy entrypoint still works:
bunx -p @lenucksi/agentterm agentterm-web
```

It serves the same interface against the daemon and prints the address on stdout,
once. The daemon is the state: the sessions, the archive and the generation live
there, so the interface shows the same sessions an OpenCode instance would - and a
machine with no daemon gets one started rather than an error.

The server writes an origin record keyed by the directory it was started in, so a
running OpenCode TUI can find it; the record is removed when the process ends. The
record also carries the API token, which is why it is 0600.

### Pairing and the trust boundary

The API requires a capability token. Open the **pairing URL** the server prints
(`agentterm web` prints it; the `/pty-open-background-spy` command opens it):

```
http://127.0.0.1:<port>/#token=pty_...
```

The fragment is not sent in the HTTP request, so it stays out of proxy and server
logs. The page strips it from the address bar and keeps the token in this tab's
`sessionStorage` — never a cookie, `localStorage` or anything that outlives the
browser. A reload keeps working; a new tab, or a reload without the stored token,
shows a pairing-required screen: pair again from the URL.

The token stops other local users, other hosts and foreign web origins. It does
**not** stop a process running as the same user (it can read the 0600 origin
record) or root: those can already control the user's processes.

The interface still enforces `Origin`, `Host` and `Sec-Fetch-Site` checks, and the
permission policy it applies is deny-by-default: a command no rule allows is
refused. The token is additional, not a replacement. Keep the port on loopback.
`PTY_WEB_HOSTNAME` moves the bind address; a non-loopback bind is refused unless
`PTY_WEB_ALLOW_REMOTE=1` opts in, and then the token is all that is in front of it.
See [`security.md`](security.md) for the full trust boundary.

### Version

Settings shows the version and the short Git commit of the build that is running,
and one click copies it. The value is served by the server rather than baked into
the page bundle, so a stale bundle sitting next to a freshly built server cannot
report a commit that is not running. It is taken when the server process loads, so
a rebuild over a server that is already up does not change what that process says
about itself. The same identity is on `GET /api/server`.

### Documentation and licences

The **Docs** button in the sidebar opens a dialog with three tabs. _For humans_ is
short orientation text; _For LLMs_ is the exact skill document the plugin hands the
agent, served verbatim from `GET /api/docs`; _Licences_ is the third-party notice
list, with four credits lines for the projects this repository is built on.

The licence data is not written by hand. The build reduces `bun pm licenses --json`
into `dist/licenses.json` - sorted, with paths and other machine metadata removed,
so two builds of one lockfile are byte-identical - and `GET /api/licenses` serves
it grouped by licence, with a package count per group. A build that never generated
the artifact answers `available: false` and still shows the credits. Each group is
collapsed until opened, so the tab reads as thirteen licence lines rather than
hundreds of package rows.

### Output filters

![Output filters in the web settings](media/web-ui-settings.png)

Settings has an **Output filters** control for the mode a future `pty_spawn`
uses: `off`, `warn`, `strip` or `reject`. `strip` removes a safe `| head`/`| tail`
inside a shell command before the process starts, `warn` leaves it and explains
the `pty_read` alternative, `reject` refuses it, and `off` disables the check.
The value is process state, not a saved preference: it resets to the plugin's
`outputFiltering` option when the server restarts. It is served by
`GET`/`PUT /api/output-filtering`.

### The daemon

Settings has a **Daemon** section with a _Restart the daemon_ button. It rolls
the daemon — the same roll the TUI's sidebar footer offers — and reports the
result under the button, next to the action that caused it.

The daemon is machine state that every OpenCode instance on the machine shares:
one socket, one pid file, one process that owns every PTY. So a roll is a
decision about the machine, not about the browser tab that asked for it.

**A roll ends every session the daemon owns.** The PTY masters belong to that
process, so the sessions in the list disappear with it; the archive on disk
survives and stays restorable.

The button is disabled while a roll runs: two rolls at once are how a machine
ends up with two daemons.

### Rebuilding while it runs

The interface is served from `dist/web`. Rebuilding it under a running server is fine:
the shell is read per request, and an asset the new build added is read from disk on
demand, so a reload picks the new bundle up instead of the next server restart.

### Toasts

A toast appears in the corner when the plugin's server half has something to say: a
slash command's result (`/pty-daemon-restart`, `/pty-show-server-url`), or a roll of
the daemon that **another** surface started — the TUI's sidebar, another browser tab.
The message arrives over the WebSocket the page already holds, so nothing reloads.

The page stays quiet about the rolls it started itself: the answer is next to the
button, and the mark the roll carries is how the page recognises its own notice.

A failed action gets a toast too, and that is the more common case: input the server
could not write, a session the server refused to remove, a bulk removal that failed,
an undo that did not restore. Those used to be a line in the browser's console —
which is to say invisible.

The stack sits bottom-right, opposite the undo bar: a removal's undo has a deadline
and must not be pushed aside by a notice about something else. It takes no pointer
events except its dismiss button, so it never swallows a click or a selection in the
terminal.

A page served by a **different** OpenCode instance (or by `agentterm-web`) does
not get these: the notices are about the commands of the instance that emitted them.

### Features

- **Session List**: View all PTY sessions with status indicators, split into running and finished
- **Session Groups**: Sessions are grouped by their parent OpenCode session, with the parent title, agent and child count
- **Real-time Output**: Live streaming of process output via WebSocket
- **Interactive Input**: Send commands and input to running processes
- **Mouse Selection**: Select text with the mouse, including applications that capture the mouse, and copy the selection
- **Themes**: Light and dark theme, following the system preference by default
- **Accurate Colors**: Terminals answer OSC 10/11 color queries, so themes and prompts report true colors
- **Download**: Save the visible buffer or a range of it as a file
- **Session Management**: Kill sessions directly from the UI
- **Settings**: Configure viewport, scrollback and display preferences
- **Connection Status**: Visual indicator of WebSocket connection status

![A full-screen program in the same terminal](media/web-ui-fullscreen.png)
