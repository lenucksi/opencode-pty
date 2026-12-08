import type { TicketStore } from '../../../shared/token.ts'
import { guardRequest } from '../request-guard.ts'
import { ErrorResponse } from './responses.ts'

/**
 * The upgrade has two gates, and it needs both.
 *
 * The provenance guard is the first: a foreign page must not get a connection it
 * could send a spawn frame over. The ticket is the second: a URL is the wrong
 * place for the long-lived token (proxies and history keep URLs), so the client
 * exchanges the token for a single-use ticket over an authenticated POST and
 * puts only the ticket here. A ticket is consumed by the first upgrade that
 * presents it, so replay, expiry and a guessed ticket all fail the same way.
 */
export function handleUpgrade(server: Bun.Server<undefined>, req: Request, tickets: TicketStore) {
  const denied = guardRequest(req, server.url)
  if (denied !== null) {
    return denied
  }
  const ticket = new URL(req.url).searchParams.get('ticket')
  if (!tickets.consume(ticket)) {
    return new ErrorResponse('a single-use WebSocket ticket is required', 401, {
      'WWW-Authenticate': 'Bearer realm="agentterm"',
    })
  }
  if (!(req.headers.get('upgrade') === 'websocket')) {
    return new Response('WebSocket endpoint - use WebSocket upgrade', { status: 426 })
  }
  const success = server.upgrade(req)
  if (success) {
    return undefined // Upgrade succeeded, Bun sends 101 automatically
  }
  return new Response('WebSocket upgrade failed', { status: 400 })
}
