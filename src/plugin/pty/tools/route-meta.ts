/**
 * Route metadata that a spawn can stamp onto a session.
 *
 * The route itself is `getToolRoute()`; the harness name is only known to an
 * MCP server, from the `initialize` handshake. It lives here rather than in the
 * MCP module so the core spawn tool does not have to import a transport.
 */

let harness: string | undefined

export function setHarness(name: string | undefined): void {
  const trimmed = name?.trim()
  harness = trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

export function currentHarness(): string | undefined {
  return harness
}
