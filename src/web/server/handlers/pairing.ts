import type { PairingResponse } from '../../../shared/pairing.ts'
import { PAIRING_SERVICE, PAIRING_VERSION } from '../../../shared/pairing.ts'
import { currentBuildInfo } from '../../../plugin/pty/read-build-info.ts'
import { JsonResponse } from './responses.ts'

/**
 * What an unpaired page may know about this server.
 *
 * The route is public for the same reason `/health` is: the page that asks has no
 * token yet, and the browser cannot send a header for a navigation. So the answer
 * is the marker, the document version and the build identity, and nothing that
 * would identify the process or the machine - see `src/shared/pairing.ts`.
 */
export function handlePairing(): JsonResponse {
  const body: PairingResponse = {
    service: PAIRING_SERVICE,
    pairing: PAIRING_VERSION,
    build: currentBuildInfo(),
  }
  return new JsonResponse(body)
}
