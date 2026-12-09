# Security and the local trust boundary

agentterm is a local tool. Its daemon socket, its archive and its web interface are
trust surfaces on one machine, and this page says exactly what each control does,
where it lives, and what it does **not** cover.

The short version: the web interface is protected against other local users, other
hosts and foreign web origins by a per-server capability token plus a provenance
guard. It is **not** protected against a process running as the same user, or root.
The archive is plaintext. Keep the UI on loopback.

## Trust boundaries

| Who                                                | Can they reach the UI or the daemon? | Why                                                                                                                                      |
| -------------------------------------------------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| The browser page served by the UI                  | Yes, with the token                  | It was paired through the fragment and holds the token for its tab.                                                                      |
| A different browser tab, or a page on another site | No                                   | No token in this tab; a foreign Origin or a cross-site fetch is refused before the handler runs.                                         |
| Another process running as the same user           | Yes                                  | It can read the 0600 origin record (or the archive) and present the token. It is inside the boundary by design: it is already this user. |
| Another local user                                 | No                                   | The origin record and the socket are 0600 inside 0700 directories, and the API requires the token.                                       |
| Another host                                       | No, unless the operator opts in      | The server refuses a non-loopback bind unless `PTY_WEB_ALLOW_REMOTE=1`; the token remains the only authentication.                       |
| A foreign web origin (CSRF, DNS rebinding)         | No                                   | `Sec-Fetch-Site`, `Host` and `Origin` are checked; a mutating body must be `application/json`.                                           |
| root                                               | Yes                                  | root can read any file and trace any process. Not defended against.                                                                      |

## Controls

### Bind policy

`isLoopbackHostname`, `allowsRemoteBind` and `assertLoopbackBind` in
`src/web/server/request-guard.ts`. The web server refuses any bind that is not a
loopback address (`127.0.0.0/8`, `::1`, `localhost`) unless
`PTY_WEB_ALLOW_REMOTE=1` is set, and then logs exactly one warning that the token
is the only thing behind it. The daemon's `web_start` RPC (`src/daemon/requests.ts`)
applies the same check, so a client cannot talk the socket into a wider bind.

Proven by `test/web-security.test.ts` ("the bind policy", "the daemon web_start RPC").

### Request provenance

`guardRequest` and `requireJsonContentType` in `src/web/server/request-guard.ts`,
applied by `guarded`/`publicGuarded` in `src/web/server/server.ts` and by
`handleUpgrade`.

- A request whose `Sec-Fetch-Site` is `cross-site` or `same-site` is refused.
- While bound to loopback, a `Host` header that is not a loopback name on our port
  is refused (this is what stops DNS rebinding).
- A present `Origin` must equal the request's own origin.
- A missing `Origin` and `Sec-Fetch-Site` mean a non-browser client (curl, the CLI,
  the tests) and are allowed.
- A mutating body must be `application/json`, so a cross-site `<form>` is refused
  with `415` before the body is parsed.

Proven by `test/web-security.test.ts` ("the request guard", "the WebSocket upgrade
guard", "the content type of a mutating body").

### Capability token

`src/shared/token.ts`. Each server mints 32 random bytes, base64url-encoded with a
`pty_` prefix, and publishes it only in the 0600 origin record. Requests carry
`Authorization: Bearer <token>`; the comparison hashes both sides with SHA-256 and
uses `timingSafeEqual`. Every route requires it except `GET /health` (a liveness
shape of `status`, `service` and `timestamp` only) and the HTML shell and static
assets, which a browser navigation cannot send a header for.

A browser is paired with `<origin>/#token=<token>`. The fragment is never sent to
the server, the page keeps the token in this tab's `sessionStorage`, and it strips
the fragment from the address bar.

`GET /pairing` is the second public route, for the page that has not paired yet: it
answers `{service, pairing, build}` and deliberately omits pid, uptime, generation,
session ids and counts, paths, environment and the token — the same reduction
`GET /health` got, and for the same reader.

Proven by `test/web-auth.test.ts` ("the token itself", "the 401 matrix", "the minimal
health shape", "the origin record", "the pairing fragment").

### WebSocket tickets

`TicketStore` in `src/shared/token.ts`, used by `handleUpgrade`. The long-lived
token never travels in a WebSocket URL: a client exchanges it for a single-use
ticket at `POST /api/ws-ticket` (30 s TTL) and puts only the ticket in the upgrade
URL. A ticket is consumed by the first upgrade that presents it, even after expiry,
so replay fails.

Proven by `test/web-auth.test.ts` ("WebSocket tickets").

### Pairing tickets for in-app panes

A desktop pane cannot be handed an `Authorization` header, and the token must not
travel in a URL. So the RPC method `webPairTicket` mints a single-use ticket from
the same `TicketStore` (30 s) and answers `<origin>/#pair=<ticket>`; the page posts
it once to `POST /api/pair` — public like `/health`, behind the provenance guard,
`application/json` only — and receives `{token}`, which it keeps in this tab and
never puts back in an address. The ticket is the only thing that may enter a URL,
it is minted only by the authenticated RPC (never by a page), and every failure —
missing, wrong, used, expired, malformed — answers the same 401 without saying
which. The token still never travels in a URL, a log, a notice, `/api/server`,
`/health`, `/pairing` or doctor output.

Proven by `test/pair-ticket.test.ts`.

### Web spawn policy

`getWebPolicyAuthorizer` in `src/web/server/web-policy.ts`. A browser has no
conversation for the host's permission rules to belong to, so the web route enforces
the policy itself, deny-by-default: a command no rule allows is refused, and a rule
that wants approval is also refused because there is nobody to ask. The refusal names
the policy files and `PTY_PERMISSION`. The authorizer is scoped to the web route
(REST create and the WebSocket spawn frame), not installed globally, so a plugin tool
spawn that the host already approved is not gated twice.

Proven by `test/web-permissions.test.ts`.

### Socket permissions

`ensurePrivateDirectory`, `lockDownSocket` and `assertNotSymlink` in
`src/client/daemon-start.ts`, called by the daemon in `src/daemon/index.ts`. The
socket's parent directory is created or corrected to 0700 and must be owned by this
uid; the socket file itself is chmod'ed to 0600. A symlinked socket or socket
directory is refused rather than followed, because following it would put the socket
somewhere another account can reach.

`agentterm-admin doctor` reports the socket path, mode and owner, and redacts the
token from any origin record it prints (`src/admin/doctor.ts`, `src/admin/entry.ts`).
It also names a daemon still serving the pre-1.5 `/tmp/opencode-pty` path, which
`daemon restart-all` migrates to the resolved one (time-boxed, see
[`daemon.md`](daemon.md#legacy-tmp-sockets-time-boxed)).

Proven by `test/daemon-socket-permissions.test.ts` and `test/socket-path.test.ts`.

### Daemon handshake

Bun 1.4.5 exposes no peer uid, pid or gid on a Unix socket (measured in
TASK-77.1), so the daemon cannot ask the kernel who connected. It mints a fresh
token per start (`mintToken()` in `src/shared/token.ts`), writes it as
`ptyd.token` beside the socket with mode `0600` (`writeDaemonToken` in
`src/client/daemon-start.ts`, which verifies mode and owner after the write), and
keeps only its SHA-256 digest in memory. A leftover file is replaced, never
trusted; a symlinked one is refused rather than followed. `shutdown()` removes it
under the same `pathIsMine()` guard as the socket, so a superseded daemon never
deletes its successor's token.

Every client's first frame is `{"method":"authenticate","params":{"token":"pty_…"}}`.
The daemon answers `{"method":"authenticated"}`, or `{"error":"unauthenticated: …"}`
followed by a close; any request before the handshake is refused the same way. An
unauthenticated connection gets 2 s (`AUTH_BUDGET_MS`) and is then closed.

The client reads the token from that file _after_ the socket has answered - never
from argv, the environment or a record - and sends the handshake before its first
request. A missing file means an older daemon: no handshake is sent, the client
keeps working, and the protocol-version warning names
`agentterm-admin daemon restart` for the mixed case. A v1 client against this
daemon fails loudly with the same command in the refusal, instead of hanging on a
request that never gets an answer.

The token never appears in a log, `doctor` output, a notice, an error message, an
argv or the owner record. It is per daemon start: a restart un-pairs every client
and an old token stops working.

This does **not** stop a process running as the same user - it can read the token
file exactly as the client does - and it does not stop root. It is the same
boundary the origin record has.

Proven by `test/daemon-auth.test.ts`.

### Archive permissions

`tightenArchiveTree` in `src/plugin/pty/session-store.ts`. The archive lives under
the per-user state directory with 0700 directories and 0600 files; an archive written
by an older version with wider modes is corrected on open, recursively, with
`lstat` (a symlink is skipped, never followed). A mode that cannot be changed is
logged, not swallowed.

Proven by `test/session-store.test.ts` ("SessionStore archive permissions").

### Audit trail

`AuditLog` in `src/plugin/pty/audit.ts`, called from the manager so the in-process
plugin and the daemon write the same file. One JSONL record per mutating action -
`spawn`, `kill`, `input`, `resize`, `bulk_remove`, `restore`, `clear` and a
`daemon_restart` - carrying `ts`, `uid`, `origin` (`plugin`, `mcp`, `web`, `admin`
or `tui`), `harness` when the route knows it, `action`, `sessionId` where there is
one, `ok`, and `command`/`args`/`workdir`/`bytes` only where they exist.

The file is `<state root>/audit.jsonl` (`$XDG_STATE_HOME/opencode/opencode-pty/`,
beside the `sessions/` archive rather than inside it), created `0600` in a `0700`
directory, rotated at 1 MiB with one `.1` file. An `input` record carries the byte
count, never the keystrokes, and is coalesced to at most one per session per
second; secret-shaped arguments (`--password`, `--token`, `--api-key`, …) are
redacted, and fields are capped. The environment and session output are never
written.

`agentterm-admin audit --tail <n> [--json]` reads the file directly and never
starts a daemon. A missing file is an empty trail and a torn last line (a crash
mid-append) is skipped.

**This is a best-effort local trail, not tamper-evident.** It is a plain 0600 file:
a process running as the same user can rewrite or delete it, and root can do
anything. Nothing here proves that a record was not altered; the provenance and
capability controls are what limit who can act, the trail only helps explain what
happened.

Proven by `test/audit-log.test.ts` and `test/admin-audit.test.ts`.

## Not protected

- **A process running as the same user.** It can read the 0600 origin record, the
  archive and the daemon socket, and present the token. This is by design: it is
  already inside the boundary and can inspect or signal this user's processes anyway.
- **root.** Any file and any process on the machine.
- **The archive at rest.** Session output is plaintext; there is no encryption at
  rest. A terminal routinely prints credentials, tokens and environment dumps.
- **The audit trail.** It is append-only by convention, not by construction, and
  it is not tamper-evident: a same-UID process can rewrite `audit.jsonl`, and a
  write that fails is logged and dropped rather than failing the action it records.
- **Remote authentication beyond the token.** If `PTY_WEB_ALLOW_REMOTE=1` exposes
  the UI on a network, the token is the only thing in front of it: no TLS, no user
  accounts, no rate limiting.
- **Directories the operator points the daemon at.** `ensurePrivateDirectory`
  corrects the socket directory and the state directory to 0700. Pointing the socket
  at `$HOME` would tighten `$HOME` itself to 0700.
- **OpenCode and the harness.** Tool permissions are the host's; this page describes
  agentterm's own surfaces.

Remote OpenCode/TUI access is not supported. An SSH port-forward reduces network
exposure but does not close the local browser gap.

## Operating rules

- Keep the UI on loopback. Do not expose the port to a network unless you mean it.
- Do not share the pairing URL. It contains the token, which is command execution as
  this user for as long as the server runs.
- Do not commit or paste the origin record, the archive or doctor's raw JSON with a
  token in it; doctor redacts the token, other tools may not.
- The token is per server start: restarting the server un-pairs every browser tab.

## See also

- [`api.md`](api.md) — the header, the routes and the WebSocket ticket flow
- [`configuration.md`](configuration.md) — `PTY_WEB_HOSTNAME`, `PTY_WEB_ALLOW_REMOTE`, the permission policy
- [`web-ui.md`](web-ui.md) — pairing from a browser
- [`../SECURITY.md`](../SECURITY.md) — supported versions and reporting
