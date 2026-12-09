# REST API & WebSocket

### Authentication

Since 1.4.0 the web API requires a capability token. The server mints 32 random
bytes per start, base64url-encoded with a `pty_` prefix, and publishes it only in
its 0600 origin record. Send it on every request:

```http
Authorization: Bearer pty_...
```

`GET /health` is the one unauthenticated route (liveness only), and `/` plus
`/assets/*` stay public so a browser can load the page that reads the token from
its pairing fragment. Everything else answers `401` with `WWW-Authenticate`
when the token is missing, empty or wrong. The comparison is
`SHA-256` + `timingSafeEqual`.

A browser is paired with `<origin>/#token=<token>`: the fragment never reaches a
proxy or server log, the page keeps the token in this tab's `sessionStorage`
(never a cookie or long-lived storage) and strips it from the address bar. A tab
that was never paired shows a pairing-required screen; a reload keeps working, and
a `401` clears the stored token and asks to pair again.
The token protects against other local users, other hosts and foreign web
origins; it does **not** protect against a same-UID process (which can read the
record) or root. See [`security.md`](security.md) for the full trust boundary.

### REST API

Every route below requires `Authorization: Bearer <token>` except `GET /health`:

| Method   | Endpoint                         | Description                                                                   |
| -------- | -------------------------------- | ----------------------------------------------------------------------------- |
| `GET`    | `/api/sessions`                  | List all PTY sessions                                                         |
| `POST`   | `/api/sessions`                  | Create a new PTY session                                                      |
| `GET`    | `/api/sessions/:id`              | Get session details                                                           |
| `POST`   | `/api/sessions/:id/input`        | Send input to a session                                                       |
| `DELETE` | `/api/sessions/:id`              | Kill a session (without cleanup)                                              |
| `DELETE` | `/api/sessions/:id/cleanup`      | Kill and cleanup a session                                                    |
| `GET`    | `/api/sessions/:id/buffer/plain` | Get session output buffer (returns `{ plain: string, byteLength: number }`)   |
| `GET`    | `/api/sessions/:id/buffer/raw`   | Get session output buffer (raw data)                                          |
| `DELETE` | `/api/sessions`                  | Clear all sessions                                                            |
| `GET`    | `/health`                        | Liveness only; the sole unauthenticated route: `{status, service, timestamp}` |
| `POST`   | `/api/ws-ticket`                 | Exchange the token for a single-use WebSocket ticket                          |
| `GET`    | `/api/server`                    | Build identity, pid, uptime, session and socket counts (authenticated)        |

### Audit trail (a file, not a route)

Mutating actions are appended to `<state root>/audit.jsonl` (`0600`, JSONL, one
record per action) by the process that owns the session - the daemon, or the
plugin when it runs in-process. There is deliberately no HTTP route that reads or
writes it: the trail belongs to the machine, and `agentterm-admin audit --tail`
reads the file directly without starting a daemon. It is a best-effort local
record, **not tamper-evident**; see [`security.md`](security.md) for the boundary.

### WebSocket

The upgrade requires a ticket, not the long-lived token, so the token never
appears in a WebSocket URL:

1. `POST /api/ws-ticket` with the Bearer header. The answer is
   `{ "ticket": "pty_...", "expiresInMs": 30000 }`.
2. Open `ws://<origin>/ws?ticket=<ticket>`.

The ticket is single-use: the first upgrade that presents it consumes it, and an
expired or replayed ticket is refused with `401`. The origin and Host checks
still apply; the ticket is additional, not a replacement.
