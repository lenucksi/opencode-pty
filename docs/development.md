# Local Development

## Local Development

```bash
git clone https://github.com/shekohex/opencode-pty.git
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

`bun run capture:tui` starts an isolated OpenCode in a PTY, opens `/pty-settings`
through the web interface, and writes `docs/media/tui-demo.gif`, its poster and
`docs/media/tui-settings.png`.

`bun run capture:agent` records a real agent run: a free `opencode/*` model in an
isolated host spawns a PTY session through the plugin, and the recording shows
both the web sidebar growing that session and the TUI panel inspecting it —
`/pty-sessions`, `f3` fullscreen, `f4` send and the resulting output, followed by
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

To load a local checkout in OpenCode:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["file:///absolute/path/to/opencode-pty/index.ts"]
}
```
