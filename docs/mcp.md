# MCP

The PTY tools for a harness that speaks **MCP** instead of OpenCode's plugin API.
Claude Code, Codex and anything else that can launch an MCP server get the same
nine `pty_*` tools plus a web-UI helper, the same daemon and the same sessions an
OpenCode instance would have.

## Starting it

Claude Code reads the servers from `.mcp.json` in the project (or
`~/.claude.json` for a machine-wide one):

```json
{
  "mcpServers": {
    "pty": {
      "command": "bunx",
      "args": ["-p", "@lenucksi/agentterm", "agentterm-mcp"]
    }
  }
}
```

The server is a stdio process: it speaks JSON-RPC on stdout and nothing else
there. Its log goes to a file
(`$XDG_STATE_HOME/opencode/opencode-pty.log`), and what has to reach the console
goes to stderr.

From a checkout:

```bash
bun run src/mcp/entry.ts
```

For a harness without Bun, compile a single Linux executable:

```bash
bun run build:bin          # dist/bin/agentterm
claude mcp add --scope local pty -- /abs/path/dist/bin/agentterm mcp
```

The compiled binary carries every route: `agentterm mcp`, `admin`, `admin-mcp`
and `web`. The daemon is embedded too — it re-enters the same binary with
`--daemon` — so there is no separate daemon script. Everything else is
unchanged: same socket, same archive, same shared sessions with the OpenCode
plugin and the web UI. Rebuild the binary after a code change and per target
platform (linux-x64 here).
Sessions spawned through this server carry the harness name from `initialize`
and a group title of `Claude Code · <project>` (or the equivalent for another
client); the web UI shows that group with the harness's own SVG beside each
session. The OpenCode TUI hides those sessions by default — `/pty-scope` there
shows everything, and the web UI's **Source** selector filters by harness.

The route has no plugin options, so display-filter handling is configured through
the server's environment: `"env": { "PTY_OUTPUT_FILTER": "warn" }` with `off`,
`warn`, `strip` (default) or `reject`. `pty_spawn` also accepts a per-call
`filterMode`.

## What happens on the first launch

The server connects to the daemon, and starts it if the machine has none. The
daemon owns everything that outlives a process:

- the **sessions** and their PTYs - they keep running when the harness exits,
- the **archive** of finished sessions,
- the **generation** that tells two servers whether they see the same world.

Because the sessions live in the daemon, closing the harness does not kill the
processes, and starting a second harness shows the same sessions. The sessions of
one MCP server are grouped under `mcp-<pid>`, which is also how they are
collected.

## Installing it

`agentterm mcp install` (or `agentterm install`) prints the two edges this package is reached through, and
writes the one it owns:

- **OpenCode** loads the package as a plugin, so the entry belongs in `opencode.json`
  — that is the edge `--write` can add: it merges into the existing `plugins` array,
  keeps that file's other keys and any options an earlier install chose, and writes a
  `.bak` of the previous file first.
- **Everything else** starts `agentterm-mcp` as a stdio server. The plan prints the
  `mcpServers` block for a generic client, the `claude mcp add` command for Claude
  Code (its own mechanism and its own scopes — none of its files are edited),
  the `pty-usage` skill file for Claude's file-based skills, and the TOML block for
  Codex (printed, never written: this tool does not edit TOML).

`--harness=opencode|generic|claude|codex` narrows it; without a flag you get all
four. Nothing is written without `--write`.

## The tools

| Tool          | What it does                                              |
| ------------- | --------------------------------------------------------- |
| `pty_spawn`   | starts a process in a PTY                                 |
| `pty_write`   | sends input to a running session                          |
| `pty_sendkey` | sends a named key (Enter, Tab, C-c, F5) instead of bytes  |
| `pty_read`    | reads the output, with paging and a pattern filter        |
| `pty_list`    | lists sessions; `pattern`, `status`, `limit` narrow it    |
| `pty_wait`    | waits for a session to end and answers with the exit code |
| `pty_resize`  | changes the geometry of a running session                 |
| `pty_screen`  | renders the screen the program currently draws            |
| `pty_kill`    | stops a session                                           |
| `pty_webui`   | starts the web interface if needed and returns its URL    |

The nine PTY names, arguments and result tags are the ones the OpenCode plugin
uses — the same modules serve both routes. `pty_webui` is this route's own
equivalent of `/pty-show-server-url`: it reports the address, it does not open a
browser for a headless harness.

### The skill, as a prompt, a resource or a file

`pty-usage` is one text with three doors. OpenCode loads it as a skill; MCP
exposes the same text as a prompt and as the resource `agentterm://usage`;
Claude Code's file-based skills get `SKILL.md` printed by `agentterm mcp install
--harness=claude` (write it to `~/.claude/skills/agentterm/SKILL.md`). No copied
prose — all three come from `PTY_USAGE_SKILL`.

## Waiting for an exit

`pty_wait` is the completion signal on this route. A wait without a timeout is
capped (the transport cuts a call that takes too long, and a cut says nothing
about the session), and it answers with `<pty_wait_timeout>` when the cap is
reached - call it again to keep waiting.

`notifyOnExit` is accepted and has **no effect** here: there is no conversation
to deliver the exit message into, unlike the OpenCode plugin, where the exit
arrives as a message in the conversation that started the session. The tool
description says so, and the spawn result says so too.

## The permission gate

The OpenCode plugin asks the **host** whether a command may run: the host knows
its own rules, and it prompts the user. An MCP server has no host to ask.

So the MCP route enforces a **policy** of its own, read from your OpenCode
configuration (`permissions` array, `shell` and `external_directory` actions - the same patterns, the same semantics). Both the **global** config and the **project's** `opencode.json` or
`.opencode/opencode.json` are read; a project-local allow rule is enough without
touching the global file. `~/.config/opencode-pty/permissions.json`, when it
exists, adds rules for a machine that has no OpenCode config at all. A harness
that cannot write either file can put rules straight into its `mcpServers`
entry:

```json
{
  "mcpServers": {
    "pty": {
      "command": "/path/to/agentterm-mcp",
      "env": {
        "PTY_PERMISSION": "[{\"action\":\"shell\",\"resource\":\"*\",\"effect\":\"allow\"}]"
      }
    }
  }
}
```

The value accepts the same V2 rule array (or `{"permissions":[…]}`). A refusal
now names the working directory, the files that were read and this env var.

- a command an `allow` rule covers runs,
- a command a `deny` rule covers is refused,
- a command no rule covers is **refused**, because here you have not said yes to
  anything yet,
- a rule that wants a human is refused: there is nobody to ask.

The rules are read from the global OpenCode configuration and the project's own,
so the rules you already wrote apply. A machine without OpenCode has no rules, and
everything is refused until you write some.

## The web interface

A harness that is not OpenCode has no way to show a human the sessions. The
interface is a binary of its own:

```bash
bunx -p @lenucksi/agentterm agentterm-web
```

It serves the same UI against the daemon and prints the address once. The web route
installs its own authorizer (`getWebPolicyAuthorizer`), deny-by-default, and the API
requires the per-server capability token; the interface binds to the loopback
address by default. See [`security.md`](security.md).

## What is not here

- **Exit notifications into the conversation.** The daemon pushes the exit, but
  there is no conversation to push it into. `pty_wait` is the signal.
- **Permission prompts.** The host's prompt is the host's; the MCP route refuses
  what its policy does not allow.
- **The TUI panel.** It is an OpenCode plugin, and there is no slot for it
  elsewhere. The web interface is the human's window.
