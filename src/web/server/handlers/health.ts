import type { HealthResponse } from '../../../shared/health.ts'
import { HEALTH_SERVICE } from '../../../shared/health.ts'
import { JsonResponse } from './responses.ts'

/**
 * Liveness, and nothing else.
 *
 * This is the only unauthenticated route that answers with data, so it says
 * only that a server is here: a reader needs that to confirm a published origin
 * before it has a token. Pid, uptime, session counts and socket counts live on
 * the authenticated `/api/server`; publishing them here told every other local
 * user (and a foreign page that guessed the port) how busy the machine was and
 * which process to aim at.
 */
export function handleHealth(): JsonResponse {
  const body: HealthResponse = {
    status: 'healthy',
    service: HEALTH_SERVICE,
    timestamp: new Date().toISOString(),
  }
  return new JsonResponse(body)
}
