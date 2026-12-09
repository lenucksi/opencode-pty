import type { TicketStore } from '../../../shared/token.ts'
import { requireJsonContentType } from '../request-guard.ts'
import { ErrorResponse, JsonResponse } from './responses.ts'

/**
 * Exchange a one-shot pairing ticket for this server's capability token.
 *
 * The ticket is the only credential that may ride in a URL: a browser navigation
 * cannot send an `Authorization` header, so a surface that opens an in-app pane
 * mints a ticket (through its authenticated RPC) and puts THAT in the fragment.
 * The page posts it here once and keeps the token in this tab; the fragment is
 * stripped, so no URL ever carries the token.
 *
 * Public like `/health`, and behind the same provenance guard, because the page
 * that calls it holds no token yet. A missing, wrong, used, expired and
 * malformed ticket all get one 401 with no detail: telling them apart would turn
 * this route into an oracle.
 */
export async function handlePairTicket(
  request: Request,
  tickets: TicketStore,
  token: string
): Promise<Response> {
  const wrongType = requireJsonContentType(request)
  if (wrongType !== null) return wrongType

  let ticket: string | null = null
  try {
    const body = (await request.json()) as { ticket?: unknown }
    ticket = typeof body.ticket === 'string' ? body.ticket : null
  } catch {
    // A body that is not JSON is a ticket that cannot be right; same answer.
  }

  if (!tickets.consume(ticket)) {
    return new ErrorResponse('that pairing ticket is not valid', 401)
  }
  return new JsonResponse({ token }, 200, { 'Cache-Control': 'no-store' })
}
