#!/usr/bin/env bun
/**
 * The stdio entry for `agentterm-admin-mcp`.
 *
 * stdout is the protocol: every line is a JSON-RPC message and a stray log line
 * breaks a harness. Diagnostics go to stderr. The daemon is reached through the
 * same client as the CLI, and a doctor call never starts one.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { createAdminMcpServer } from './mcp.ts'

export async function main(): Promise<void> {
  const server = createAdminMcpServer()
  await server.connect(new StdioServerTransport())
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error('[agentterm-admin-mcp] failed to start:', error)
    process.exit(1)
  })
}
