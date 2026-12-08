/**
 * The output-filter mode, read and written from the web interface.
 *
 * The mode is process state (`src/plugin/pty/filter-mode.ts`), not a stored
 * preference: it decides what the next `pty_spawn` does in the process that owns
 * the tools, and a restart puts it back to the plugin's `outputFiltering` option.
 * This handler is therefore a plain read/write of that value - there is nothing
 * to validate beyond the four modes, and nothing to persist.
 */

import {
  OUTPUT_FILTER_MODES,
  type OutputFilterMode,
  outputFilterMode,
  parseOutputFilterMode,
  setOutputFilterMode,
} from '../../../plugin/pty/filter-mode.ts'
import { logPtyEvent } from '../../../plugin/pty/plugin-log.ts'
import { requireJsonContentType } from '../request-guard.ts'
import { ErrorResponse, JsonResponse } from './responses.ts'
import { SECURITY_HEADERS } from './security-headers.ts'

export interface OutputFilteringResponse {
  readonly mode: OutputFilterMode
}

function answer(mode: OutputFilterMode): JsonResponse {
  const payload: OutputFilteringResponse = { mode }
  return new JsonResponse(payload, 200, SECURITY_HEADERS)
}

function modeOf(body: unknown): unknown {
  return typeof body === 'object' && body !== null ? (body as { mode?: unknown }).mode : undefined
}

/** `GET /api/output-filtering`. */
export function handleGetOutputFiltering(): JsonResponse {
  return answer(outputFilterMode())
}

/**
 * `PUT /api/output-filtering`.
 *
 * Strict about the body: only a string is parsed, so the legacy boolean shape of
 * the plugin option (`true`/`false`) is not silently accepted here - a caller that
 * sends one gets the same 400 as a typo, and the answer names every valid mode.
 */
export async function handleSetOutputFiltering(request: Request): Promise<Response> {
  const wrongType = requireJsonContentType(request)
  if (wrongType !== null) return wrongType

  const body: unknown = await request.json().catch(() => null)
  const requested = modeOf(body)
  const mode = typeof requested === 'string' ? parseOutputFilterMode(requested) : null
  if (mode === null) {
    return new ErrorResponse(
      `Unknown output filter mode ${JSON.stringify(requested ?? null)}; expected one of ${OUTPUT_FILTER_MODES.join(', ')}.`,
      400,
      SECURITY_HEADERS
    )
  }
  const applied = setOutputFilterMode(mode)
  logPtyEvent('info', 'the output filter mode was changed from the web interface', {
    mode: applied,
  })
  return answer(applied)
}
