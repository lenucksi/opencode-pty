#!/usr/bin/env bun
/**
 * One command for every agentterm surface.
 *
 * The old bin names stay as npm entries; a compiled binary needs one entrypoint
 * and a subcommand, because there is no second program to run beside it. The
 * daemon is the exception: it re-enters this same binary with `--daemon`, which
 * is what makes it embedded rather than a separate script.
 */

const compiled = import.meta.url.includes('/$bunfs/')
if (compiled) process.env.PTY_DAEMON_SELF = '1'

const USAGE = `agentterm - PTY sessions for coding agents

Usage:
  agentterm <command> [args...]

Commands:
  mcp                 serve the PTY tools over MCP (stdio)
  admin <command>     manage sessions and the daemon
  admin-mcp           serve the admin operations over MCP (stdio)
  web                 print the daemon's web UI address
  install [--harness] print harness configuration snippets

The daemon re-enters this binary with --daemon; it is not a separate script.
`

export async function run(argv: readonly string[]): Promise<number> {
  // The daemon branch comes first: its module has import-time side effects, and a
  // route word must never be swallowed by it.
  if (argv.includes('--daemon')) {
    await import('../daemon/index.ts')
    // The daemon's listeners keep the process alive; this keeps the dispatcher
    // from returning into `process.exit()` and killing it in the same tick.
    await new Promise(() => {})
    return 0
  }

  const [route, ...rest] = argv
  switch (route) {
    case undefined:
    case '--help':
    case '-h':
      console.log(USAGE)
      return 0
    case 'install': {
      const { runInstall } = await import('../mcp/entry.ts')
      return runInstall(rest)
    }
    case 'mcp': {
      const mcp = await import('../mcp/entry.ts')
      if (rest[0] === 'install') return mcp.runInstall(rest.slice(1))
      await mcp.main()
      return 0
    }
    case 'admin': {
      const admin = await import('../admin/entry.ts')
      return admin.run(rest)
    }
    case 'admin-mcp': {
      const admin = await import('../admin/mcp-entry.ts')
      await admin.main()
      return 0
    }
    case 'web': {
      const web = await import('../web/entry.ts')
      await web.main()
      return 0
    }
    default:
      console.error(`agentterm: unknown command '${route}'`)
      console.error(USAGE)
      return 2
  }
}

if (import.meta.main) {
  run(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      console.error('[agentterm] failed:', error)
      process.exit(1)
    })
}
