# Local Development

## Local Development

```bash
git clone https://github.com/lenucksi/opencode-pty.git
cd opencode-pty
bun install --force --frozen-lockfile # Reinstall the exact bun.lock dependency graph
bun lint                              # Runs Biome linting checks
bun format                            # Runs Biome formatting checks
bun typecheck                         # Runs TypeScript type checking
bun build:dev                         # Build the React app for development
bun unittest                          # Runs the unit tests
bun test:e2e                          # Runs the e2e tests
```

### Full local quality gate

```bash
bun run test:local
```

This reinstalls the frozen dependency graph, checks Bun/dependency freshness,
runs type/lint/format/Aislop checks, unit and coverage suites, production and
E2E builds, the Socket.dev policy scan, and the Gitleaks/TruffleHog repository
scans. Authenticate Socket once with:

```bash
bunx socket@1.1.180 login
```

`test:local` then runs `socket ci` through the stored CLI login. A missing or
invalid login fails the gate; no token environment variable or repository
secret is required. Socket scans consume Socket API quota.

### Recording the demo

The animation at the top of this README is generated, not hand-captured:

```bash
bun run capture:demo
```

This records the Web UI at 1920x1080 against a throwaway server with an
isolated state directory, then writes `docs/media/web-ui-demo.gif` plus a
poster frame; the stills `web-ui-session.png` and `web-ui-fullscreen.png` come
from the same run. Session output comes from the canned scripts in
`test/e2e/demo-*.py`, so that recording never contains real data.

`bun run capture:tui` starts an isolated OpenCode in a PTY, opens `/pty settings`
through the web interface, and writes `docs/media/tui-demo.gif`, its poster and
`docs/media/tui-settings.png`.

`bun run capture:agent` records a real agent run: a free `opencode/*` model in an
isolated host spawns a PTY session through the plugin, and the recording shows
both the web sidebar growing that session and the TUI panel inspecting it —
`/pty sessions`, `f3` fullscreen, `f4` send and the resulting output, followed by
a click on the same session in the web pane. The TUI sidebar is expanded in the
same run, which needs the demo server to publish an origin record. One run
produces `web-ui-agent.gif`, `tui-panel-demo.gif` and their stills. It needs no
credentials, and `PTY_CAPTURE_MODEL` overrides the model — but it does call a
model, so it is not part of `test:local`. The browser is 1920x1080, the PTY keeps
the geometry the web terminal reports, and the clips are scaled to 1280x720.

`bun run capture:claude` records the MCP route with a real Claude Code login:
the compiled binary is registered as an MCP server, Claude starts a PTY session
through it, and the web pane switches from Claude's own session to the one it
started and back. It writes `docs/media/web-ui-claude.gif` and its still
`web-ui-claude.png`. This one is **human-only** — it always needs a valid
Claude login and makes a real model call, so it is deliberately absent from
`test:local` and every CI workflow. It needs a fresh
`bun run build:bin` first.

### Manual TUI resize check

Resize negotiation is covered by unit tests (`SessionLifecycleManager.resize`) and
WebSocket tests (`resize` message). To verify a real full-screen TUI end to end,
start the Web UI, open a session, run `vim` or `htop`, then resize the browser
window: the TUI should reflow to the new width because `FitAddon` reports the new
`cols`/`rows` and the client sends a `resize` message to the server. A scripted
version of this check belongs in the e2e (Playwright) suite; it is not run in
headless environments without browser system libraries.

### Loading a local checkout in OpenCode

OpenCode accepts a plugin as a **directory**, never as a file: a path to
`index.ts` is refused with `configured plugin path must be a directory`. Build
first, because the host resolves the directory through its `package.json` `main`
and that points into `dist/`:

```bash
bun run build:prod
```

Then create a wrapper directory and point the config at it:

```bash
mkdir -p ~/.config/opencode/plugins/agentterm-local
cd ~/.config/opencode/plugins/agentterm-local
printf '{"name":"agentterm-local","type":"module","main":"index.ts","private":true}\n' > package.json
printf "export { default } from '/absolute/path/to/opencode-pty/dist/src/v2/index.js'\n" > index.ts
printf "export { default } from '/absolute/path/to/opencode-pty/dist/src/tui/index.js'\n" > tui.ts
```

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["file:///home/you/.config/opencode/plugins/agentterm-local"]
}
```

The wrapper directory is what makes the **TUI half** reachable. The host resolves
the panel as `<configured plugin>/tui`, so only a directory can have one; a single
`.ts` file has no place for a `tui.ts` beside it. Without that file the tools load
and the sidebar simply has no panel, which looks like a broken panel rather than a
missing declaration. It also keeps the V2 server entrypoint explicit: a directory
is loaded through its own `main`, so the shim is the surest way to reach
`dist/src/v2/index.js`.

### Standalone binaries

```bash
bun run build:prod   # dist/web must exist first - build:bin embeds it
bun run build:bin    # dist/bin/agentterm
```

`build:bin` compiles one Linux executable from `src/cli/entry.ts` with
`dist/web` embedded as an asset, so run `build:prod` before it or the compile has
no interface to embed. `build:mcp-bin` is an alias for the same command and
produces the same `dist/bin/agentterm`; the binary serves MCP as
`dist/bin/agentterm mcp`, which is the form to register with a harness that has no
Bun at runtime.
