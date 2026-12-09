# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Breaking

- **The daemon is the only PTY owner.** The in-process mode is gone: every session
  is created, owned and executed by the daemon, and the plugin, the MCP route,
  `agentterm web` and the admin CLI are its clients over the Unix socket. The
  `daemon` plugin option and the `PTY_DAEMON` environment variable are removed
  (they are ignored, not honoured) — remove them from configurations and scripts.
  A host that can neither reach nor start a daemon now fails plugin setup with the
  socket path, the `agentterm-admin daemon start` command and a pointer to
  `agentterm-admin doctor`, instead of serving sessions that die with the host;
  `daemonStart: "never"` keeps failing when nothing is listening. One consequence
  worth knowing: a session no longer belongs to the host that started it, so
  `agentterm-admin daemon stop` (or `restart`) ends it and a host restart does not.
  See [`docs/upgrade.md`](docs/upgrade.md).

### Fixed

- A V2 host's exit notifier is installed on the connection the tool calls use. It
  used to be set on the in-process manager before the daemon client was connected,
  so with the daemon the `<pty_exited>` notice had nowhere to arrive.

## [1.4.0] - 2026-12-08

### Security

- **The web API now requires a per-server capability token.** Every route except
  `GET /health` and the public shell/static assets answers `401` without
  `Authorization: Bearer <token>`; the comparison hashes both sides with SHA-256 and
  uses `timingSafeEqual`. A browser pairs through `<origin>/#token=...`, keeps the
  token in this tab's `sessionStorage` and strips the fragment, and exchanges it for a
  single-use 30 s ticket before opening a WebSocket, so the long-lived token never
  enters a URL. A `401` clears the stored token and asks to pair again. The token is
  minted per server start and published only in the 0600 origin record, which the TUI,
  `agentterm-admin` and `doctor` read; `doctor` redacts it.
- **The server binds loopback only unless `PTY_WEB_ALLOW_REMOTE=1` is set.** An opted-in
  bind logs exactly one warning naming the address and the fact that the token is the
  only thing in front of it. The daemon's `web_start` RPC applies the same rule, so the
  socket cannot talk its way into a wider bind.
- **Requests are checked for where they came from.** `Sec-Fetch-Site: cross-site` or
  `same-site` is refused, a `Host` that is not a loopback name on our port is refused
  while bound to loopback (DNS rebinding), a present `Origin` must equal the request's
  own origin, and a mutating body must be `application/json` (`415` otherwise). Requests
  without `Origin`/`Sec-Fetch-Site` are non-browser clients and stay allowed. The
  WebSocket upgrade runs the same guard before `server.upgrade`.
- **Browser-originated spawns enforce the permission policy themselves,** deny by
  default, through `getWebPolicyAuthorizer`. A command no rule allows does not run and
  the refusal names the policy files and `PTY_PERMISSION`. The authorizer is scoped to
  the web route, so a plugin tool spawn the host already approved is not gated twice.
- **The daemon socket is `0600` inside `0700` directories** owned by the current uid, and
  a symlinked socket or socket directory is refused instead of followed. `doctor`
  reports the socket mode and owner.
- **The archive is corrected on open** to `0700` directories and `0600` files, and a
  symlinked session directory is neither listed nor read.
- `docs/security.md` states the trust boundary, each control with its code path and
  proving test, and what is **not** protected: a same-UID process, root, the plaintext
  archive, and a remote bind without TLS, accounts or rate limiting.

### Fixed

- The download menu fetches the transcript with the token and hands the browser a blob;
  the plain anchor link could never authenticate.
- A paired tab survives a reload instead of landing on the pairing screen.

## [1.3.0] - 2026-12-08

### Added

- **One daemon per archive root, with an explicit lifecycle.** An owner file and an
  atomic start lock keep one daemon per archive, so a second `opencode` Location or a
  project restart reuses it instead of binding its own. `daemonStart` chooses `auto` or
  `never`, `agentterm-admin daemon status|start|stop|restart|restart-all` drives the
  lifecycle by hand, and the daemon exits on idle only when it has no clients and no
  sessions. The daemon now owns the one web server: the plugin, the MCP route and
  `agentterm web` ask it for the URL instead of each starting a server of its own.
- **One `agentterm` dispatcher, and a compiled binary.** `agentterm
mcp|admin|admin-mcp|web|install` replaces five separate entry points; the
  legacy npm bins stay. `bun run build:bin` compiles the dispatcher and its Bun runtime
  into `dist/bin/agentterm`, and `build:mcp-bin` is an alias that emits the same
  binary. A compiled client cannot spawn `bun <daemon entry>`, so it starts itself with
  `--daemon` (`PTY_DAEMON_SELF`). bun-pty embeds the platform's native library,
  ghostty-web embeds its WASM, and the binary embeds `dist/web`, so the web UI needs no
  checkout and no `node_modules`.
- **The MCP route now closes the surface gap.** `pty_webui` reports the web interface
  URL (the MCP equivalent of `/pty-show-server-url`), `pty-usage` is a resource at
  `agentterm://usage` as well as a prompt, and `agentterm-mcp install --harness=claude`
  prints the guide as a Claude `SKILL.md`. All three come from the same text. The MCP
  policy reads the project `opencode.json` and an optional route permissions file.
- **The web sidebar can be resized.** Drag the separator beside it; the width is
  persisted with the other UI preferences and the terminal pane follows through the
  existing resize path.
- **A session shows where it came from.** The row carries an `OC` badge for the
  OpenCode plugin or a harness letter from MCP's `initialize` handshake (e.g. `C` for
  Claude Code), with the full sentence in the tooltip. Group headings keep a readable
  name: the parent conversation's title is resolved at spawn and stored with the
  session, so archived and MCP sessions no longer show `Session ses_…`.
- **`agentterm-admin list` filters and bounds its output.** `pattern`, `status`,
  `limit` and `offset` select one-line rows, and `doctor` groups its report by the
  answering pid and forgets archive index entries whose directory is gone.

### Changed

- **The dependency floors follow the host.** `@opentui/core` and `@opentui/solid` move
  to 0.9.13, the exact version `@opencode/theme` 2.4.5 pins, and the freshness pin and
  its reason move with them; the gate asserts the installed host theme's OpenTUI floor.
  Security overrides are asserted as floors instead of exact strings, so a patch bump is
  not a test edit. `@opencode/plugin` and `@opencode/theme` are at 2.4.5.
- **The tests wait for events instead of fixed sleeps.** PTY output, the notifier
  callback and the checkpoint completion are awaited, and the broadcast fixtures stay
  alive across the subscription window.

### Fixed

- MCP permission rules can be supplied inline via `PTY_PERMISSION` in the
  `mcpServers` env block; a refusal now reports cwd, the files checked and that
  option instead of a bare "denied by the permission policy".
- `pty_list` no longer dumps the whole shared archive: it shows at most 50
  sessions (200 max), running first, with `pattern`/`status` filters and an
  explicit truncation count.
- The compiled binary serves the web UI from embedded assets (no `/dist/web`
  on the filesystem) and accepts the harness's own project directory as a workdir
  without an extra `external_directory` rule.
- The MCP permission gate now reads the V2 `permissions` array (mapping
  `shell` to `bash`), including global and project config; the V1 `permission`
  map is no longer accepted. A `sudo*` deny overrides a `*` allow.
- The TUI console keeps its scrollbox across polls. The block called
  `horizontalBar` eagerly, which read the screen and rebuilt the block on every poll;
  a stable row now reads it lazily, so a fresh scrollbox no longer starts at the bottom
  and drops the reader's offset.
- The output-filter scan now sees `| head`/`| tail` inside an `&&`/`||` chain
  (e.g. `cd … && ansible-playbook … 2>&1 | tail -16`), because `unbash` nests the
  pipeline in an `AndOr` when a command is prefixed by `cd`/`export`/`env`. A filter
  whose exit status drives a following command is still left alone.

### Known limitations

- This is a local-only release. The web UI and daemon socket are local trust surfaces:
  the web server has no authentication and no Origin/Host check, and the socket is
  protected by its parent directory rather than by a second credential.
- Any local process, and any page in a local browser that can reach the loopback port,
  can start or write to PTY sessions. Keep the UI on loopback, do not expose the port to
  a network, and do not share its URL.
- Remote OpenCode/TUI access is not supported. An SSH port-forward reduces network
  exposure but does not close the local browser drive-by gap.

## [1.2.1] - 2026-12-03

### Added

- **The long-running vs one-off rule now rides in the system prompt.** A V2
  `context` hook appends a short hint to every model request: use `pty_*` for
  work that keeps running or that the human should be able to follow live (dev
  servers, Ansible, builds, test suites, migrations, REPLs), bash only for short
  one-offs, and load the `pty-usage` skill for the full reference. A new LLM case
  checks that a plain background request reaches `pty_spawn` without naming PTY
  tools.

### Fixed

- The LLM harness default is now `opencode/iceman-free`; the old default left the
  model catalogue and every run died with `provider.no-route`. A survey of the
  free models is recorded in `AGENTS.md`.

## [1.2.0] - 2026-12-03

### Added

- **Display filters in PTY commands are now stripped, warned about or refused.**
  `outputFiltering` (`off`, `warn`, `strip`, default `strip`, `reject`) and the
  per-call `pty_spawn({ filterMode })` cover `| head`/`| tail` in a top-level
  shell pipeline. `unbash` parses the script, so control flow, command
  substitution, byte selection, follow mode and streaming producers are left
  untouched. `warn` explains the `pty_read` alternative; `reject` refuses a safe
  filter before anything runs; `strip` removes it and names what was removed.
  The MCP route reads `PTY_OUTPUT_FILTER`.
- **The output-filter mode is switchable from both interfaces.** The web Settings
  dialog and the TUI `/pty-settings` page expose `off|warn|strip|reject`; the web
  route is `GET`/`PUT /api/output-filtering`, and the TUI page also shows the
  build, retention, human docs, the model guide and the licence groups.
- **The OpenCode config examples use the current `plugins` key.** `plugin` is
  deprecated; the installer still reads and preserves an existing `plugin` key.
- **The README shows the current product.** New captures: an agent run in which a
  free model spawns a session through the plugin, the sidebar with running
  sessions, a full-screen program in the same terminal, and the TUI
  `/pty-settings` page. `bun run capture:agent` records the agent run with an
  `opencode/*-free` model and no credentials, so it can run in CI; it also shows
  the TUI sidebar with its grouped sessions, the panel, its fullscreen view and
  the send dialog with the resulting output; clicking the same session in the web
  UI shows that output there too. The demo server also supports the shared daemon
  (`PTY_DAEMON=1`) and publishes an origin record so the TUI can find it.

### Fixed

- The archived-session measurement in the output-filtering guidance is corrected:
  34 of 218 sessions contained a genuine cut (24 `| tail`, 5 `| head`, 4
  `| grep`), not the earlier 114/74/52/46/18 figures.
- README claims corrected: nine `pty_*` tools (not eight), `pty_kill` without the
  buffer-destroying `cleanup`, ghostty-web (not xterm), and the current package
  version.

## [1.1.0] - 2026-12-01

### Added

- **An admin CLI and admin MCP server outside OpenCode.** `agentterm-admin` (and its alias
  `opencode-pty-admin`) exposes `list`, `inspect`, `stop`, `remove`, `restart` and `doctor`
  against the shared daemon; `agentterm-admin-mcp` exposes the same operations as six tools.
  Both call one implementation over `PtyClient`. Tests run against an isolated real daemon,
  with overridable socket, state and runtime directories - no fallback to live state.
- **`doctor` now reports duplicate daemons precisely.** It lists every candidate socket with
  pid/liveness, the daemon generation, origin generations, and duplicate project keys, ports
  and sockets. A port conflict is described as either a stale listener of this daemon
  generation or a foreign instance; a foreign web server is never reused, because its session
  list would be foreign.

### Changed

- **PTY exit notices reach the model after the turn ends.** The notifier waits for the parent
  session to be idle and sends with `delivery: "steer"` and `resume: true`, so the host starts
  a new turn instead of leaving the notice `stranded` in the inbox.
- **A shared shell-to-PTY table keeps output visible.** The tool descriptions and the
  `pty-usage` skill now say what to use instead of `head`, `tail`, `grep`, `sed` and
  redirection: run the command unchanged and filter the retained buffer with `pty_read`.
- **Restart notices diagnose before respawning.** `<pty_restart>` and `<pty_session_lost>`
  point at the archived transcript and the tail/exit check first; restarting is conditional
  on the result actually being missing. The `pty-usage` skill carries the same sequence.
- **Matched the installed OpenCode 2.4.3 host** and cleared two new transitive advisories
  through overrides (`cross-spawn`, `glob`).

### Fixed

- The skill description is PTY-front-loaded with three trigger branches, and duplicated
  guidance in the skill was pruned.

## [1.0.4] - 2026-11-17

### Added

- **The mark is a prompt and a second cursor.** V1c of the eight drawn for the pick: a
  chevron the agent works at, and a hollow cursor that is not the agent's - a second one,
  waiting on the same line. Two tone values (the prompt at full strength, the second
  cursor at `0.62`), and the favicon is the same geometry reduced to one tone and thicker
  strokes rather than a second logo, because a dimmed shape at 16 px is a smudge. The
  status line now renders it at 16 px instead of 14: at 14 every one of the eight
  candidates lost either a detail or a contour. `docs/media/logo-variants.html` keeps all
  eight with the reasoning, and V1a as the previous state.
- **A brand, a status line, and the notice a licence asks for.**
  The sidebar header is the mark plus `agentterm` under `PTY sessions`, the same pair
  once more in a status line that is now always at the bottom - it used to be an
  unstyled `<div>` behind a settings toggle, carrying counters and no border, which is
  why it read as something that had fallen off the page. It carries the active session,
  the byte count, the WebSocket and update counters, and the build identity.
  The mark is one terminal with two cursors in it: the agent types, the human watches
  the same buffer. `docs/media/logo-variants.html` keeps the two alternatives that were
  drawn for the pick.
- **The Licences tab now carries the copyright lines and the licence bodies.** Each
  package shows the copyright line its own licence file spells (owner and year, or a
  note that the package has none and the manifest's author is all there is), and every
  distinct licence body is reproduced once per group instead of once per package -
  Apache-2.0 alone is eleven kilobytes. The same data is written to
  `dist/THIRD-PARTY-NOTICES.md`, so the notice travels in the tarball as a flat file
  too, and `docs/credits.md` names the four projects this stands on.

### Fixed

- **Scrolling up in the TUI console no longer snaps back to the bottom.** A freshly
  attached scrollbox still carries `stickyScroll: true` from its JSX pose, and
  `isAtBottom()` treated an empty box (`scrollHeight == viewport.height`) as "at the
  bottom" — so the next poll pulled the reader down. A box with no range now has no
  pose to judge, `attach()` leaves it unpinned, and `arm()` remembers an intent made
  before the panel mounted (`openWith` arms first) and applies it to the first canvas.
  Tests cover the empty attach and the pre-mount arm; reverting the guard fails them.
- **A long-running fullscreen TUI is still renderable after its first megabyte is gone.**
  `pty_screen` and the TUI panel rebuilt the screen by replaying retained VT bytes; a
  program that paints its frame once and then only changed cells (an OpenTUI app, htop)
  ended up as sparse fragments on a blank background because the ring buffer had dropped
  that first frame. The daemon now keeps a small ANSI **I-frame** per live session,
  refreshed every 200 kB while the delta is still retained. A screen request replays
  `I-frame + bytes since it`, then restores scrollback, alternate-screen state and cursor.
  No emulator is kept per session. When no I-frame is usable the response now says
  `partial: true` with `truncatedChars`, and the TUI footer names it instead of showing
  fragments as if they were a complete screen. Three new tests cover the reconstruction,
  the state round-trip and the real manager path across a 1 MB stream.
- **A connecting client no longer declares running sessions lost.** `load_persisted_sessions`
  called `markStaleAsLost()` on the daemon's live store, and the plugin asks for it at
  **every** setup — once per opencode server restart, once per project. A second client
  therefore marked sessions that were still running as `lost` in the archive, emitted a
  false `<pty_restart>`, and made the agent start them again into ports the originals
  still held (observed twice, 2026-11-18 and 2026-11-23, with `bench-dev`/`dummy-dev`).
  The daemon now computes the snapshot **once at its own startup** and the RPC only reads
  it. Genuine startup losses are still reported; two integration tests pin both sides:
  `test/restart-lost.test.ts` and `test/restart-genuine.test.ts`.
- **`<pty_exited>` again reports the output it actually has.** In daemon mode the daemon
  serialised the whole live `PTYSession` for the exit push. A `RingBuffer` keeps its state
  in private fields but `length` and `read()` live on its prototype, so JSON carried the
  bytes and dropped the behaviour: the tag said `Output Lines: undefined` and `Last Line:`
  was empty - exactly when a failing command's tail was the only evidence the model got.
  The daemon now computes a plain `ExitNoticeData` (id, routing fields, line count and an
  ANSI-free tail) while the real buffer is still there and pushes that; the client renders
  plain data. The full buffer was never affected: `pty_read`, `pty_screen`, downloads and
  the archive still ask the daemon, which answers from the buffer it owns. An old wire
  shape is still accepted, so a new plugin meeting an old daemon degrades to a working
  notice instead of a broken one. The regression test goes through `encodeMessage()` and
  failed with the verbatim `Output Lines: undefined` before the fix.
- **A cold `opencode` start no longer waits a quarter second for a daemon that is already
  up.** The client polled for the daemon's socket in fixed 250 ms steps, and it slept before
  it looked - so every plugin setup paid 250 ms for a daemon that binds in about 37. Measured
  on this machine, cold, three runs each: **252 / 251 / 252 ms before, 32 / 31 / 31 ms
  after**. The schedule now starts at 10 ms and falls back to 250, and it checks before it
  sleeps. `startDaemon` and the lock-loser path share one wait, and it waits for an _answer_
  rather than for the socket file: a file without a daemon behind it is what a lost race
  leaves behind, and connecting to it is the failure the wait exists to avoid.
- **The sidebar's first look is retried instead of waiting 2.5 s.** The panel refreshes once
  at setup - while the server half is still starting, so it finds neither an RPC answer nor
  an origin record - and a refresh that finds nothing returns at once. The next chance was a
  full poll interval away, which is why a boot that was 300 ms slower than the panel showed
  an empty sidebar for seconds and read as "waiting for the PTY daemon". A bounded burst now
  asks every 250 ms (12 tries) and stops at the first list. It never starts a server: that
  path creates and deletes a session and belongs to the user, not to a load path.

### Changed

- **The freshness gate holds `@opentui/core` and `@opentui/solid` at 0.8.4 until
  2026-12-15.** 0.9.2 is out and the gate asks for it, but host opencode 2.3.0 bundles
  0.8.4 and `@opencode/theme@2.3.0` pins core to exactly that version; our `jsx()` calls
  resolve to the host copy at runtime. A peer floor of `>=0.9.2` would ask for a host that
  does not exist. The hold prints a warning on every gate run and expires, so a host
  upgrade cannot be forgotten. `test/dependency-pins.test.ts` pins the expiry.
- **The dependency gate tolerates one advisory with an expiry.** `picomatch <= 4.0.7`
  has a high ReDoS advisory with **no published fix** (`first_patched: null`, advisory
  updated 2026-11-17). An override is impossible, so the gate ignores exactly that GHSA
  until **2026-12-01**, prints a loud warning on every run, and fails again on expiry.
  Aislop's own dependency rule gets the same dated, scoped exception, because JSON cannot
  carry an inline suppression comment; its report is still printed in full. No blanket
  `--ignore`, no severity filter.
- **solid-js stays at 1.9.19 until the host moves.** 2.0.3 is a major and opencode
  2.3.x bundles a patched 1.9.17, rewriting plugin imports onto its own copy; a peer floor
  of 2.x would demand a host that does not exist. Like the OpenTUI hold, the exception is
  loud, named and expires 2026-12-15. The other freshness findings were bumped in range.
- **Dependencies are current again.** `bun audit fix` repaired nine advisories inside the
  declared ranges (including the Seroval override, now 1.6.11); `effect`, `glob` and
  `minimatch` needed overrides past their carriers' ranges and carry expiry notes in
  `tui-package.test.ts`. The direct dependencies moved to their targets as well — notably
  `bun-pty` 0.6.1, `@opencode/plugin` 2.3.0 and the dev toolchain (Vite, Playwright, Biome).
  The SDK's new peer floor also raised `@opentui/core` and `@opentui/solid` to 0.8.4 in both
  devDependencies and peerDependencies. `bun audit` is clean.
- **`patches/` is no longer in the published tarball.** npm strips patch files that
  belong to `patchedDependencies` anyway (`bearing: patch files in patchedDependencies
must not be published`), so the 11 kB bought nothing except a warning on every
  publish. The patch itself stays in the repository: it is a client-side fix, and the
  client ships prebundled in `dist/web`.

## [1.0.3] - 2026-10-24

No functional change. This release exists to validate the repository's trusted
publisher, and to move releases onto it.

1.0.1 was published by hand, without an attestation: the first version of a package
cannot come from a trusted publisher, because the setting lives on a package that has
to exist already. From here on, CI publishes - signed, without a token. The trusted
publisher is configured for **`npm stage publish`**, so the workflow stages the
version and signs the provenance statement, and a human approves it with 2FA. A
compromised workflow therefore cannot put a version live; the cost is one approval
per release (`npm stage list`, then `npm stage approve <stage-id>`).

## [1.0.1] - 2026-10-24

First published release of the fork, as **`@lenucksi/agentterm`** (the npm name
`opencode-pty` belongs to the upstream project). The plugin id, the daemon socket,
the state directory and the storage keys keep the old name on purpose: renaming
them would strand a running daemon and orphan the archive.

### Added

**Named keys, quiet waits, and an installer with both edges**

- `pty_sendkey` sends a key by name - `Enter`, `Tab`, `Escape`, arrows,
  `Home`/`End`/`PageUp`/`PageDown`, `C-a`..`C-z`, `F1`..`F12` - with `times` to
  repeat. `pty_write` makes a model spell bytes, and a wrong byte is not an error,
  it is a prompt that does not move. A name the terminal does not have is refused
  with the list of names that exist; a command still goes through `pty_write`,
  where the permission policy sees it.
- `pty_wait` takes `quietMs`: return once the session has printed nothing for that
  long, with the process still running. That is how a prompt is awaited without a
  `pty_read` loop. The result says which ending it had (`reason="quiet"` or
  `"exit"`), and a quiet one has no `Exit:` line, because there is no exit status.
- `agentterm-mcp install` prints the two edges this package is reached through:
  the OpenCode plugin entry (the one file `--write` touches, merging into the
  existing `plugin` array with a `.bak` first) and the MCP server block for
  everything else (`mcpServers`, `claude mcp add`, or a printed TOML block for
  Codex). Nothing is written without `--write`.

**Third-party notices in the docs dialog**

The Docs dialog has a third tab, _Licences_. It lists every installed package
grouped by licence, with the package count per group and `name@version` under it,
plus four credits lines for the projects this repository is built on. The package
data is generated at build time from `bun pm licenses --json` into
`dist/licenses.json` and served by `GET /api/licenses`, so the tab cannot fall out
of step with the lockfile. The artifact is sorted and stripped of paths and other
machine metadata, which makes a rebuild on an unchanged lockfile byte-identical.

**Rolling the daemon from both surfaces**

The daemon is machine state that every OpenCode instance on the machine shares:
one socket, one pid file, one process that owns every PTY. Until now the only
way to roll it was the `/pty-daemon-restart` command, and only the server half
answered it - so a surface that is not the server could not ask.

There is now one roll, reachable from everywhere:

- the **TUI sidebar footer** grows a second line, `daemon · restart`, with the
  pid of the daemon that answered the last roll. Clicking it rolls the daemon;
  the line says `daemon · restarting…` while the roll runs and the result
  arrives as a toast.
- the **web interface** gets a _Restart the daemon_ button in the settings,
  with the answer next to the button. The button is disabled while a roll runs:
  two rolls at once are how a machine ends up with two daemons.

Both ask the half that owns the client - the server half, over the plugin's own
RPC and over `POST /api/daemon/restart` respectively - because the daemon
belongs to the server, not to the surface that asks.

A roll ends every session the daemon owns: the PTY masters belong to that
process. The archive on disk survives.

Every roll is announced to every surface, marked with the id of the action that
started it. The surface that started it recognises its own mark and stays quiet (it
already shows the answer); every other one shows it. So a roll from the browser
reaches the TUI's sidebar, and the other way round.

The sidebar's line now shows the **running** daemon's pid, refreshed by the panel's
poll rather than only by its own roll, so a roll started anywhere is visible there
within a tick.

**Toasts in the web interface**

The web interface shows what the server half says: a slash command's result, a roll
started in another surface. The notice arrives over the WebSocket the page already
holds, with the same shape the TUI half turns into a toast.

Failed actions are toasts now too — input the server could not write, a session it
refused to remove, a bulk removal that failed, an undo that did not restore. They
used to be a line in the browser's console, which is to say invisible.

**The toolchain is Bun's wherever Bun can do the job**

`bun check` replaced `tsc --noEmit` for type checking, `bun fmt` replaced Biome's
formatter (configured through a `[fmt]` section in `bunfig.toml`; Biome keeps the
lint), and `copyfiles` was replaced by `scripts/copy-tool-texts.ts`. `tsc` stays
only as the emitter, for the two things Bun does not do: `.d.ts` and rewriting
`.ts` import specifiers to `.js`. The tree is formatted by `bun fmt`; the web
interface's typecheck no longer needs a build in the tree.

### Fixed

- **`bun audit` was run to the end, and the gate had been red for longer than
  anyone knew.** Four transitive advisories are overridden inside their carriers'
  declared ranges (`body-parser`, two `undici` majors, `zod`); `toml` is the one
  that leaves a range, because its fix is a major bump and the alternative was a
  gate that ignores three high advisories. No `--ignore` remains.
- **The typecheck needed a build in the tree** (TASK-12): the web client imported
  its own shared types by package name, which resolves through the export map into
  `dist/`. Those imports are relative now, and `bun check` passes with `dist/`
  deleted.

- **A rebuild no longer white-screens a running interface.** The static route map is
  built once, at start, while `index.html` is read per request — so a rebuilt `dist/web`
  handed the browser content-hashed asset names the running server had never seen. The
  miss fell through to the redirect, and the browser got HTML for a `.js` module: a white
  page with a MIME-type error. A missing asset is now read from disk, and one that is
  really absent answers 404 instead of the shell.
- **A path the app does not have lands on `/`, not on `/index.html`.**

### Security

- **`ip-address` is overridden past a moderate advisory.** `ip-address@10.7.3`
  (Address6 matching a zone identifier in quadratic time) reached the lockfile
  through `express-rate-limit` — in the MCP SDK's express stack — and through
  `socks`. Neither is instantiated here: the MCP route is stdio-only. The override
  is inside the contract, since both carriers declare `ip-address` as `^10.x`.

## [1.0.0] - 2026-10-22

The line that makes the daemon the core and everything else a client of it. The
claim is the one the README has been making for a while: **tmux, but
agent-native** - a real terminal, a session that outlives the agent, and the same
tools whichever harness asks.

### Added

**The PTY tools over MCP**

A harness that speaks MCP cannot use a plugin, so the tools are served over
stdio: `opencode-pty-mcp`, a bin next to the plugin. It is a dispatcher and a
startup hook, not a rewrite - the handlers are the same modules the plugin
registers, the schema of every tool comes out of the tool's own zod shape, and the
daemon is what they talk to. A session an MCP client starts is a session the
OpenCode plugin lists, because it is the same daemon.

What differs is the route's own: the texts, the permission gate and the
completion signal. The tool descriptions come from one file per tool with the
differing parts filled in by the route, so the OpenCode route keeps telling a
model about the `<pty_exited>` message and the MCP route tells it that there is
none - a model that was told to expect a message and gets none waits for
nothing. The usage guide follows the route too, and is offered as an MCP prompt.

**The web interface on its own**

`opencode-pty-web` serves the existing interface against the daemon and prints
the address once, for a human who wants to watch a harness that is not OpenCode.
The daemon is the state, so it shows the same sessions an OpenCode instance
would, and a machine with no daemon gets one started rather than an error.

**A version on the wire**

The daemon outlives the host, so a new plugin can meet a daemon that was started
long ago. The protocol carries a version, and a client that meets a daemon of
another version says so instead of discovering it as a missing method.

### Fixed

**The permission gate asked nobody**

The V2 route had **no** gate: the adapter was never given an authorizer, so the
check was a no-op and the plugin could start anything. The README's claim that it
respects `permission.bash` was true of the V1 plugin only.

Inside OpenCode the model's tool calls now go through the host's own permission
system: the same rules the built-in `bash` tool obeys, and the same prompt. "Ask"
asks the user instead of being turned into "deny" - the V1 route had to deny,
because a plugin could not ask a human anything.

A route that cannot ask the host - the web interface, a browser - enforces a
policy of its own: the same patterns and the same semantics, read from the user's
own OpenCode configuration, with "ask" refused because there is nobody to ask.

**A screen read over the socket was empty**

The daemon did not await an asynchronous handler, and the screen renderer is one.
A promise on the wire is `{}` after `JSON.stringify`, so every `pty_screen` over
the daemon answered with an empty object. The in-process route never noticed,
because there the tool awaits the manager itself.

**A request that arrived during a reconnect went nowhere**

Two connections at once - the reconnect and the request - and the second replaced
the first, so the answer arrived on a socket nobody read. And the requests that
were in flight when the daemon died waited for their timeout, which says nothing
about what happened; they are refused now, with the reason.

**A machine on which the daemon had never run could not start one**

The start lock lives beside the socket, and on such a machine that directory does
not exist - so the lock could not be taken, and a lock that is never held is a
daemon nobody starts.

### Changed

- **The V1 plugin is gone.** The bare package name loads the V2 half, so
  `"plugin": ["opencode-pty"]` and `"plugin": ["opencode-pty/v2"]` are the same
  plugin, and OpenCode 1.x is no longer supported. One shape of one plugin, and
  the configuration that named the wrong one cannot break silently any more.
- **`pty_screen` takes a bound.** The default is the whole live ring buffer - a
  program that painted a row once and never touched it again must still be in the
  replay - and an archived transcript is replayed from the last 4 MB. A narrower
  window is a reconstruction, and the result says how much of the session it
  covered. The buffer is untouched either way.
- **A wait answers.** On MCP the wait is the completion signal, and it is capped
  below the transport's own limit, with a progress notification while it runs. The
  OpenCode route is unchanged: it blocks, as it always did.
- `notifyOnExit` is accepted on the MCP route and has no effect there, and the
  spawn result says so.

## [0.9.1] - 2026-10-22

### Added

**A slash command that says what it did**

The host executes a command and drops whatever it returned - the contract is
`Effect<void>` - so `/pty-daemon-restart` did its work and said nothing, and
`/pty-show-server-url` published a URL nobody could see. The two halves of this
plugin already meet over its own RPC, so that is where the answer goes now: the
server half emits a notice, the TUI half turns it into a toast. A command that
works and a command that did nothing look the same from the outside; they do not
any more.

### Fixed

**The daemon rolls once, and the machine is left with one daemon**

A restart ended in `Daemon did not start` and a red toast, and the machine was
left with three daemons: one holding the socket path, two listening on an inode
nobody can reach. The cause was a race, and every part of it was a decision made
twice:

- The restart removed the socket path without asking whether a daemon was
  listening on it. A path with a live daemon behind it belongs to that daemon:
  removing it does not stop the daemon, it makes it unreachable.
- Every opencode instance on the machine talks to the same daemon, and every one
  of them started one when the socket was missing. Two clients that each spawn a
  daemon leave a loser behind - and the loser is the one that unlinks the
  winner's socket.
- The daemon that lost the path could not notice: it cannot see the path any
  more, and the pid file is a note about it rather than the truth. The inode
  under the name is the truth, and it is what the daemon compares itself against
  now. A daemon that was superseded retires instead of holding on.
- The second daemon's bind could fail with `EADDRINUSE` and take the machine's
  log down with a crash dump. It steps aside now.

Starting the daemon is a machine-wide decision, so it is locked across processes:
one client starts, the others wait for the socket. The daemon says who it is, so
the restart asks it for its pid instead of believing a file, and a daemon that
owns the path keeps that file in step.

The failure names the socket and the log instead of saying `did not start`, and
the command reports what it did - with the daemon's new pid, which is the only
way to tell a restart from a no-op.

### Changed

**The sideways bar is a bar, not a line of text between two arrows**

A reader could not tell the row for a scrollbar: it said `0-82 of 200 cells`
between two arrow glyphs, and nothing about that said "this moves". The row is
now a track across the whole width with a thumb on it at the position the reader
is at, the counter on the track, and the arrows at the ends - all on the track's
own background, so it reads as one control. The track is a box with a background
rather than a run of spaces, so it covers the row whatever the measured width
turns out to be; only the thumb's geometry is computed, and that is a pure
function now - a thumb one cell off is a picture that still looks like a
picture.

**The console has neither a border nor a background**

The border glyphs around the framed screen are selectable cells, and they
confused the terminal's selection algorithm; the raised background made empty
cells count as non-empty for the same reason. Both are gone, the padding is
symmetric, and the console gained the two columns that the frame used to take.

### Tooling

- Publishing is a repository's own decision again: the release workflow asks the
  repository whether it publishes, so a fork is not shut out of its own releases
  by a hardcoded name.
- The daemon's request table and the client's start logic moved into modules of
  their own, because both files had grown past the size the repository asks for.
- New: cases for the daemon that outlives a restart - a daemon whose path was
  taken over retires, two clients that connect at once start one daemon, a
  restart does not take the socket away from the daemon that answers on it, and
  the daemon that answers is the one that gets stopped.

## [0.9.0] - 2026-10-21

### Added

**The daemon can be rolled without a shell**

A rebuilt daemon does not take effect on a host restart — outliving the host is the
point — so rolling it meant finding the pid file and sending a signal by hand.
`/pty-daemon-restart` (and `PtyClient.restartDaemon`) now stops the running daemon,
waits for its socket to go, and connects again, which starts a fresh one. It reports
both pids. It ends every session the daemon owns, and its description says so: the
PTY masters belong to that process.

**The TUI console scrolls sideways**

A session draws its screen for the terminal it was started with. The panel is a
fraction of that, and everything past its right edge was unreachable: opentui's
scrollbox cannot scroll sideways, because its scroll size is the content's
_computed_ width — which is the viewport's, so it never has more to show than it
already does. The offset is the panel's own now: the console is cut to a cell
window, with the colour runs cut along with their characters and a double-width
character at the edge kept whole. A bar under the console carries the position and
two arrows, and appears only when the screen does not fit.

The panel footer also names the keys that work while it is focused — `f3`
fullscreen, `f4` send, `ctrl+y` close — and only then, because the host owns the
input scope and an unfocused panel answers none of them.

### Fixed

**A response larger than the socket buffer was truncated**

`pty_list` timed out with a few hundred archived sessions while `ping` answered:
the daemon wrote its response with one `socket.write`, which accepts what fits and
drops the rest. The session list is about 350 kB, so the client received a JSON
object cut mid-string, never saw a newline, and gave up. Writes now go through a
queue that flushes again on `drain`, on both sides, so a large `pty_list`, a large
read or a large `pty_write` arrives whole.

**Half the plugin still talked to the in-process manager**

`pty_wait` asked the in-process manager for a session it had just spawned through
the daemon, got nothing, and reported `<pty_session_lost>` for a process that was
running the whole time. The WebSocket handler spawned, wrote and resized on the
in-process manager as well, so a daemon-backed web UI streamed nothing; session
deletion cleaned up the wrong store; and the notifier was installed where the
daemon's exit pushes could not reach it. All four now go through the active
manager.

**Screens were rendered from the last 256 kB and lost the top**

A full-screen program repaints only what changed, so a window over its output
leaves every row painted before the window blank: a live htop showed its process
table but not its header, and btop lost its left edge. Measured: 256 kB produced
fragments, the whole 1.2 MB buffer produced the real screen, at about the same
cost. The screen is rendered from the whole ring buffer now (archives: the last
4 MB, and a shorter replay says so). It is also rendered where the buffer lives,
so the wire carries cells rather than megabytes, and a slow read keeps the last
frame of the session on screen instead of replacing it with an `AbortError`.

**The sidebar list reloaded on every poll and emptied on a failure**

Each poll replaced the session list with a freshly parsed array, so all rows were
new objects and the sidebar rebuilt itself every 2.5 s; a failed poll replaced the
list with nothing, which the reader saw as the list blanking and refilling. The
identity merge that the panel had (with a guard that was dead code) is shared now,
a failed refresh keeps the rows and says the server is unreachable, and the parent
conversation titles are read untracked so the host's session store no longer
rebuilds the list on every token of every conversation.

**A client that reconnected inherited the previous connection's half-line**

A truncated response left an unterminated line in the buffer, and every later
response was appended to it and dropped. The buffer is cleared on close and on a
successful connect.

**Smaller ones**

- `disconnect()` armed a reconnect, so every finished run started a fresh stray
  daemon a second later; an intentional end no longer reconnects.
- Two daemons starting at once could split-brain: the loser unlinked the winner's
  socket. A daemon now probes an existing socket and exits if something answers,
  and the client's start is single-flight.
- The daemon entry resolved to a `.js` beside the client, which does not exist in a
  source checkout; it falls back to the `.ts` entry.
- The daemon launcher interpolated paths into `sh -c`, where a path containing
  `$(...)` would expand. It spawns `setsid` with an argument vector now.

### Changed

- `@opencode/plugin` and `@opencode/theme` 2.0.29 → 2.0.32, the version the host
  runs; the peer floor for `@opencode/theme` follows the SDK's.
- The client is split into a transport half and an API half, and the daemon's
  request switch is a handler table.
- Screen reads ask the manager for the screen instead of transferring the raw
  buffer, so the Web UI, the TUI and `pty_screen` all take the same path.

### Tooling

- Aislop 94 → 100/100 with no warnings, Biome warnings 47 → 0, and the `any` in the
  IPC layer replaced by the manager's own types.
- Coverage gaps closed where the daemon work landed (archive-trash, the v2
  commands, the client API), held at the per-file 80 % gate.
- New: an opencode-in-the-loop daemon survival harness — two real hosts, one
  daemon — run with `bun run test:daemon`; `--dry-run` drives the daemon through
  two clients without a model.

## [0.8.0] - 2026-10-19

### Added

**PTY sessions survive an opencode restart**

A session's process used to die with the opencode server that spawned it: the PTY
lived in the plugin's process, and every restart took the dev server, the watcher
and the serial console with it. An opt-in daemon now owns them instead.

Set `daemon: true` in the plugin options (or `PTY_DAEMON=1`) and the plugin
connects to `opencode-ptyd` over a Unix socket, auto-starting it with
`setsid`+`nohup` when it is not running. The daemon keeps the sessions, the
archive and the generation; the plugin becomes an IPC client that forwards the
eight tools and the web UI's handlers to it. Output, status changes, removals and
exit notifications are pushed back over the same socket.

Tools, Web UI and TUI panel all read through the active manager, so they show the
daemon's sessions rather than an empty in-process list. Defaults are unchanged:
without the option the plugin runs in-process exactly as before.

Reliability details that are not obvious:

- Delivery is heartbeat-based, not PID-based: the client pings every 30 s and the
  daemon lingers an hour after the last client leaves, which is what lets it
  outlive a restart without leaking forever.
- A stale socket (file present, nothing listening) is removed and the daemon
  restarted, so a crash is not a permanent dead end.
- A dropped connection reconnects with exponential backoff and re-registers the
  push handlers.
- The daemon entry and state dir are resolved relative to the module and
  `sessionsRoot()`, and the child's stderr goes to the PTY log - a daemon that
  cannot start now says why.

See `docs/daemon.md` and `docs/daemon-test-scenarios.md`.

## [0.7.1] - 2026-10-17

### Fixed

**The TUI session panel draws the colours the program used**

The panel rendered a session's screen as plain text, so a program that paints - the
UEFI boot menu, `ls --color`, `htop` - arrived in black and white while the same
session was coloured in the web UI. The colour was never missing on the wire: the
server's screen render already resolved every cell's foreground, background and
attributes. It was dropped twice on the way to the panel - once when the decoder
kept only the rows, and once when the renderer drew one plain string.

The response now carries `styledLines`: the same runs as `spans`, but as text, so a
consumer without a terminal of its own can place the characters (a wide character is
one character and two cells, which is why cell coordinates alone were not enough).
The panel draws one `<text>` per run in a row box. Background padding survives - the
boot menu's blue box is a run of spaces carrying a background - while plain trailing
padding is still trimmed.

## [0.7.0] - 2026-10-17

### Added

**`raw` spawn option for PTY sessions**

`pty_spawn` and the session-creation API accept `raw: true`, which disables the
PTY slave's line discipline (`stty raw -echo`) before the command runs. Use it for
a serial console (`virsh console`), a boot menu, or any program that expects a
`\r` to stay a `\r`.

Without it, the kernel's cooked discipline applies ICRNL and delivers Enter as
`\n`. A libvirt serial console showed its boot menu and relayed arrow keys, but
Enter did nothing - the byte was written and the program never saw it. Arrow keys
are escape sequences and are not translated, which is why only Enter was affected.
Raw mode turns ICRNL, ICANON, ISIG and ECHO off, so bytes arrive verbatim. It is
opt-in because a shell would lose line editing and the interrupt key.

`pty_list` and the `<pty_spawned>` result now report whether a session is raw.

### Fixed

- Enter works on a serial console reached through `pty_spawn`: the new `raw` option
  stops the line discipline from rewriting a carriage return into a line feed.

## [0.6.0] - 2026-10-15

### Added

**TUI sidebar panel**

A PTY section in OpenCode's terminal sidebar, listing this project's sessions and
opening a session's live output in a dialog. Contributed additively through the
V2 TUI plugin API (`Plugin.define` plus the `sidebar.content` slot), so it sits
beside the built-in sidebar items rather than replacing them.

- The server publishes its bound address to a small record under
  `$XDG_RUNTIME_DIR/opencode-pty/`, which is how the panel finds it. A reader
  validates every candidate with `/health`, and the owner removes its own record
  on shutdown.
- Sessions now record `exitAt`: when the process actually stopped, as opposed to
  `endedAt`, which is written from the exit notification and lost on a restart. It
  travels into the archive, which is what lets the dialog show a finished run's
  duration.
- The panel polls rather than subscribing: the web UI has a WebSocket for this and
  a TUI has no equivalent, so `POLL_MS` is the floor for how stale it may look.
- The list is ordered with running sessions first, then finished ones newest first.
  It holds every session the server knows, which on a machine with any history is
  hundreds of records - and a live process below all of them is one you have to
  scroll to find. The header's count stays the true total, so nothing is hidden.
- Once a start has failed repeatedly, the status names the gesture that still works
  (toggle the panel again) rather than inviting a click that no longer starts
  anything.
- **The sidebar lists the running sessions, and the archive is one click away in the
  footer.** Measured on the author's machine the list held 200 entries in a ~40-column
  sidebar, of which three carried news (`exit 1`, `exit 2`) and 197 were `exit 0`; the
  section also displaced the host's own MCP and LSP sections. Ordering could not fix
  that, because a status strip cannot be a session manager. So `sidebar.content` draws
  one row per RUNNING session - or one dim line saying nothing is running - and a new
  `sidebar.footer` slot carries the archive's size. Clicking that line expands the
  finished runs that FAILED, newest first, capped at 10. An `exit 0` is a record, not
  an event: on a machine with history there are hundreds of them, and the only place
  they are still browsable is the web UI. The header's count stays the true total, and
  the footer names the archive rather than the rows on screen - when the cap cuts the
  list it says so (`10 of 17 failed`). The line is absent when nothing failed, because
  a click that opens nothing is a control with no answer.
- Opening the archive does not start a server. Expanding the panel is the only trigger
  that does, and the sessions the archive shows are already in the panel state, so the
  expansion needs no refresh at all.
- **The sidebar has a filter, driven by the host's own prompt.** `/pty-filter` asks for a
  query through `ui.dialog.prompt` and stores it beside the collapsed flag, so the plugin
  needs no text field and no key handling of its own. Matching is the SHARED rule
  (`filterGroups`/`sessionMatches`) rather than a second matcher that would drift:
  case-insensitive, over the conversation heading and every field a row shows, with a heading
  match keeping its whole group. To let the panel use it, those functions are now constrained
  on the fields they READ rather than on `PTYSessionInfo` - the same move `TimeOrdered` was -
  because the panel carries a trimmed shape across a process boundary and its `args` is
  optional, so the haystack tolerates a session with no command line at all. The header reads
  `N of 200` while a filter is active, the query appears beside it as a clickable chip (the
  way to clear it that needs no typing), and an empty body names the query instead of
  claiming nothing is running. A dismissed prompt leaves the filter alone; an empty answer
  clears it. The numerator counts what the body draws, so `0 of 200` and "nothing matches"
  cannot contradict each other.
- **The sidebar groups the running sessions by the conversation that started them.** The
  list was global: a conversation that had started no PTY still saw the whole machine's
  sessions, and without the parent id by heart there was no way to tell whose process a row
  was. Each group now carries one collapsible heading, titled through the host's own
  `data.session.get` and falling back to `Session <id>` - or `Ungrouped` for a session
  started by hand - with the same agent name the web sidebar shows. The fold is the host MCP
  sidebar's idiom, copied: ONE mouse handler, on a chevron that appears only once a group is
  big enough for folding to save something. A group of one or two is therefore always open,
  so the collapse can never take the one live process out of sight. A group holding a
  running session is drawn above one that only finished, and the group state is a durable
  preference beside the collapsed flag. The grouping applies to the running set - the
  archive in the footer stays a single count, because 200 sessions across 20 conversations
  would be a wall of headings in a ~40-column sidebar.
- The output dialog uses a plain box rather than a scrollbox. Measured against
  opentui 0.5.14: a scrollbox renders nothing when its text contains a line break,
  and `stickyScroll` together with `stickyStart: 'bottom'` blanks it even for a
  single line. The box shows exactly as many lines as it has rows, so the newest
  output is what lands on screen. The full history stays in the web UI.
- `opencode-pty/v2` now also resolves `/tui`. OpenCode builds the TUI specifier from
  the configured plugin name, so the documented V2 entry was probed as
  `opencode-pty/v2/tui` and the panel was never found - while the tools loaded
  normally, which is what makes it a silent failure. Found by running OpenCode's own
  resolver against the built package.
- `opencode-pty/tui` is now a declared export. The `exports` wildcards did not reach
  it - `./*` matches one path segment and pointed at `dist/src/tui.js` rather than
  the directory's `index.js` - so opencode's resolver reported the plugin as having
  no TUI feature, which reads as "the panel never appears" rather than as a
  packaging mistake.
- `@babel/core`, pulled in by `@opentui/solid`'s Babel plugin, is overridden past
  advisory GHSA-4. Nothing here runs Babel; only `jsx-runtime` is used.

- **The session list is ordered by `exitAt`, in the browser as well as the sidebar.**
  `endedAt` is lost across a restart - that is the reason `exitAt` exists - so a restarted
  session had no end time and fell back to its start when the list was ordered. A session
  that finished twenty minutes ago therefore sorted ABOVE one that finished a minute ago,
  on every surface. `sortSessionsByTime` now prefers `exitAt`, then `endedAt`, then
  `createdAt`.
- **One duration formatter with two presets.** `formatDurationMs` is the implementation;
  `compact` gives `2h 04m` for the web sidebar and `precise` gives `1m 05s` for the 40-column
  one, both from the same arithmetic. The sidebar's run timer is no longer a second
  implementation, and two surfaces can no longer disagree about how long a run was.
  One deliberate behaviour change: a duration of zero or less now renders as EMPTY rather
  than `0s`, because `0s` claimed a run lasted nothing on a clock that cannot be trusted -
  and the callers already render the empty case deliberately.
- The sidebar panel's ordering is now the shared rule plus one step of its own. The
  partition (running above finished) stays local, because a live process below a page of
  records is one you have to scroll to find. The order inside each half comes from the
  shared sort, which also brought its deterministic tie-break: two sessions with the same
  timestamp are separated by id rather than by whichever order the server sent them in.
- **A `session.panel` for the PTYs of the conversation you are in.** A PTY session belongs to
  the OpenCode session that spawned it - the web UI groups its list by `parentSessionId` for
  the same reason - so the panel claims `session.panel`, the host's own place for an extra
  view of a session, where Review and Files already live. Open it from the command palette
  or `/pty-sessions`; no keybind is configured, because any guess could collide with the
  host's own and the command has an id for the user's keymap config.
  It lists this conversation's processes, one on screen, read on the same poll as the
  sidebar - the panel's rows are a subset of that list, so a second fetch would be a second
  answer to a question already answered.

- **The freshness check asks the registry about the version a bump would take.** `bun outdated`
  prints Current, Update and Latest, and the age lookup read only Update. For an exactly-pinned
  dependency Update is the CURRENT version - there is nothing `bun update` can install inside
  an exact pin - so the lookup returned an age of months and the gate could never wait such a
  release out. It demanded a same-day bump instead, which is the outcome `minimumReleaseAge`
  exists to prevent, and the failure AGENTS.md records as "a gate stricter than the policy it
  enforces will fail on every publish". One package gave two answers in the same run: the
