# Desktop app

OpenCode Desktop can host plugin UI, and this package ships an experimental GUI part:
one command that starts the web interface and opens its paired page in your system
browser. The capability token never enters the app; only the window's server half,
which already owns the server, opens the page.

The host API is labelled experimental (`./gui-experimental`) and may change between
OpenCode releases. The analysis behind this shape — what the host provides, what was
reused, and what is deferred — is in the backlog document
`doc-2 - OpenCode-Desktop-GUI-analysis-and-plan.md`.

## Install

Configure the plugin in the **global** OpenCode config, `opencode.jsonc` (or
`opencode.json`) next to the session data. The app loads plugins from its own
background server, and that server reads the global config only: a plugin listed in a
project config, or only in `cli.json` for the TUI, does not appear in the app
(`services/site/src/docs/content/plugins.mdx:145-150`, host tree at `7dd7f48bef`).

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [{ "package": "@lenucksi/agentterm", "options": { "port": 4200, "autostart": true } }],
}
```

This is the same entry the plugin uses elsewhere; the GUI part comes with the package,
so there is nothing extra to add. **Settings → Extensions → Plugins** lists the plugin
with a switch that turns its desktop UI off without disabling the tools
(`services/site/src/docs/content/build/plugins/gui/index.mdx:228-230`).

## The command

In the app's command palette, under the **View** group:

|              |                                                       |
| ------------ | ----------------------------------------------------- |
| Title        | Open PTY sessions                                     |
| Published id | `opencode-pty.open` (the host prefixes the plugin id) |
| Source       | [`src/gui/entry.ts`](../src/gui/entry.ts)             |

It calls this plugin's own RPC method `webOpen` (`src/v2/rpc.ts:51-58`), which the
server half answers with `openWebInterface(...)` (`src/v2/index.ts:110-118`,
`src/v2/commands.ts:79-97`):

1. The half that owns the server starts the web interface, or reuses the one already
   running — the same single server the `/pty web` command and `agentterm-web` use.
2. It hands the pairing URL — `<origin>/#token=<token>` — to the operating system's
   opener. The fragment never reaches a proxy log, and it never reaches the window.
3. The RPC answers with the origin alone. The window shows a toast and ignores the
   value, so there is no URL or token in its process to store, log or copy.

A second click reuses the running server rather than starting another
(`src/v2/commands.ts:30-37`). A failure — for example an older daemon that cannot
answer — is an error toast, and no page opens.

## System browser now, in-app pane later

The shipped route opens your normal browser. The app also has a built-in `Browser`
contract that can open an arbitrary http(s) page in a session's own side panel, with an
`openExternal` fallback, and a `WebContentsView` embed path beyond that. Both are
optional enhancements, not part of this release; the reasoning and the triggers to
build them are in `doc-2` and in `decision-3`.

## Tested versions

| Component      | Version                                                                     |
| -------------- | --------------------------------------------------------------------------- |
| Host contract  | OpenCode Desktop at `7dd7f48bef` (OpenCode 2.4.6, `@opencode/plugin` 2.4.6) |
| Our dependency | `@opencode/plugin` 2.4.5, pinned exactly, with no peer range declared       |

The contract above was verified against the host source at that commit: the bundle is
one prebuilt CommonJS file resolved by `exports["./gui-experimental"]`
(`packages/plugin/src/host.ts:18-22`, `:25-32`, `:60-64`), the module allowlist is
`packages/plugin/src/gui/modules.ts:12-36`, and `ctx.system.openExternal` accepts
http(s) and mailto only (`packages/plugin/src/gui/host-apis.ts:1128-1143`).

**Not yet exercised in a running app.** The bundle evaluator is not published — the
published `@opencode/plugin` ships no `dist/gui/host.js` — so the only place that can
prove the GUI part loads is the app itself. Until the hand test in TASK-103.1 records a
Desktop build, treat "it loads and the command runs" as source-verified, not tested.

## Local development

- `bun run build:prod` emits `dist/gui-experimental.cjs` (`build:gui`; it runs after
  `bun clean`, never before).
- A local wrapper directory such as `~/.config/opencode/plugins/opencode-pty/` has no
  `package.json` with a name and `exports`, so the host looks for the literal
  `gui-experimental.cjs` (or `.js`) in that directory — not a TypeScript entry. A
  symlink to `dist/gui-experimental.cjs` beside the wrapper's `index.ts` satisfies it
  (`packages/plugin/src/host.ts:25-32`, `:60-64`).
- A rebuild reloads the GUI in every window without restarting the server entry
  (`packages/core/src/plugin/module.ts:152-175`).
- `bun test test/gui-bundle.test.ts` checks the artifact: it is CommonJS, requires only
  modules the app provides, and its default export has a `setup` and no id.

## Security

The token is the only authentication for a loopback server that can start processes.
It stays inside the server process: the window receives an origin, never the pairing
URL, and nothing here may copy it to the clipboard or put it in a notification. Keep
the interface on loopback and see [`security.md`](security.md) for the full trust
boundary.
