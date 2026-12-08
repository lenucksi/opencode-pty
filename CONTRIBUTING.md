# Contributing

Early software. Contributions are welcome, support is best effort, and there is
no warranty. Read [SECURITY.md](SECURITY.md) before reporting a vulnerability.

## Before you start

- Read `AGENTS.md` and [docs/development.md](docs/development.md).
- Search the backlog for existing work before opening a large change.
- Keep a change focused; the repository prefers small, reviewable commits.

## Build and test

```bash
bun install --force --frozen-lockfile
bun run test:local       # the full quality gate
bun run build:prod       # web assets
bun run build:bin        # dist/bin/agentterm (needs dist/web)
```

The gate runs format, lint, typecheck, unit, coverage, E2E, dependency audit,
Socket scan, Gitleaks and TruffleHog. Do not commit a change that only passes
because a check was weakened.

## Pull requests

- Add or update tests for behaviour changes. A regression test must fail on the
  pre-fix code.
- Change the model-facing text (`src/plugin/pty/tools/*.txt`, the pty-usage
  skill, `docs/`) in the same commit as the behaviour.
- Never commit secrets, tokens, private keys or real terminal output. Use
  synthetic fixtures.
- Keep the plugin id, daemon socket and state directory named `opencode-pty`;
  renaming them orphans existing installs.
- Update `CHANGELOG.md` for user-visible changes.

## Security

Do not open a public issue for a vulnerability. Follow
[SECURITY.md](SECURITY.md) instead.

## License

By contributing, you agree that your contribution is licensed under the MIT
License in [LICENSE](LICENSE).
