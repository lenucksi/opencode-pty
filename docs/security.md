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

Proven by `test/web-auth.test.ts` ("the token itself", "the 401 matrix", "the minimal
health shape", "the origin record", "the pairing fragment").

### WebSocket tickets

`TicketStore` in `src/shared/token.ts`, used by `handleUpgrade`. The long-lived
token never travels in a WebSocket URL: a client exchanges it for a single-use
ticket at `POST /api/ws-ticket` (30 s TTL) and puts only the ticket in the upgrade
URL. A ticket is consumed by the first upgrade that presents it, even after expiry,
so replay fails.

Proven by `test/web-auth.test.ts` ("WebSocket tickets").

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

Proven by `test/daemon-socket-permissions.test.ts`.

### Archive permissions

`tightenArchiveTree` in `src/plugin/pty/session-store.ts`. The archive lives under
the per-user state directory with 0700 directories and 0600 files; an archive written
by an older version with wider modes is corrected on open, recursively, with
`lstat` (a symlink is skipped, never followed). A mode that cannot be changed is
logged, not swallowed.

Proven by `test/session-store.test.ts` ("SessionStore archive permissions").

## Not protected

- **A process running as the same user.** It can read the 0600 origin record, the
  archive and the daemon socket, and present the token. This is by design: it is
  already inside the boundary and can inspect or signal this user's processes anyway.
- **root.** Any file and any process on the machine.
- **The archive at rest.** Session output is plaintext; there is no encryption at
  rest. A terminal routinely prints credentials, tokens and environment dumps.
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
