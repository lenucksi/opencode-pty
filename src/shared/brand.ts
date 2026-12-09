/**
 * The name and the claim, in one place.
 *
 * The claim is also the second `<text>` line of `docs/media/logo.svg`, and the
 * pairing page prints it under the wordmark. Two hand-typed copies of one
 * sentence drift, so the page reads this constant and `test/pairing-page.test.ts`
 * fails when the SVG and the constant disagree.
 */
export const BRAND_NAME = 'agentterm'

/** The claim under the wordmark: what this thing is, in four words. */
export const BRAND_CLAIM = 'PTY SESSIONS FOR AGENTS'
