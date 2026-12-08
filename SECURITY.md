# Security Policy

## Supported versions

Security fixes are provided **only** for:

- the latest tagged release, and
- the `local/modernized` branch (the project's master).

Older releases and forks are unsupported. There are no backports: a fix lands on
`local/modernized` and in the next release.

## Reporting a vulnerability

Use GitHub's **private vulnerability reporting** (Security → Report a
vulnerability) rather than a public issue.

Please include:

- the affected version and commit,
- the environment (Linux/macOS, OpenCode/Claude/other harness, plugin/MCP/web),
- a minimal reproduction and the impact,
- whether the issue is in the plugin, daemon, web UI, MCP route or packaging.

Do **not** include live tokens, passwords, private keys or production data. If a
secret is needed to demonstrate the issue, rotate it first and send only the
redacted shape.

## Response

Security response is **best effort**, with no SLA and no guaranteed fix window.
We aim to acknowledge a report within a few days and to ship a fix in the next
release. Coordinated disclosure is preferred; we will credit reporters unless
they ask otherwise.

## Scope and known limitations

This is early software, provided as-is and without warranty. It is a local tool:

- the web API requires a per-server capability token (from the 0600 origin record,
  or the pairing URL); Origin and Host are checked. The token does not stop a
  same-UID process or root;
- the daemon socket is `0600` inside a `0700` directory, not behind a second
  credential; a symlinked socket path is refused;
- the session archive is plaintext and can contain credentials printed by a
  process;
- same-UID processes and root are outside the trust boundary;
- remote OpenCode/TUI access is not supported.

The full trust boundary, each control with its code path and tests, and the
explicit not-protected list are in [`docs/security.md`](docs/security.md).

**In scope:** Origin/CSRF/DNS-rebinding attacks against the web API, socket
permission problems, permission-policy bypasses, command injection in the
plugin/MCP/web routes, capability-token bypass, ticket replay,
privilege escalation beyond the documented boundary, and vulnerabilities in
dependencies that affect shipped code.

**Out of scope:** a process running as the same user, root, anyone who can read
the state directory, social engineering, physical access, third-party services,
bugs in OpenCode itself (report those upstream), and the known no-auth/remote
limitations unless you have a concrete bypass beyond them.

## No warranty

The project is distributed under the MIT License. It is provided "as is",
without warranty of any kind and is not assured to be fit for any purpose. Use it at
your own risk.
