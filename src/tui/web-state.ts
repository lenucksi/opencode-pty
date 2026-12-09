/**
 * What the sidebar knows about the web interface, and what its footer line says.
 *
 * Three answers, because each one is a different fix: the server serves the pairing document
 * and a browser tab can pair (`pairing`); it answers but predates the route, so a tab would
 * show the pairing screen with no way to pair (`absent` - restart the daemon); or nothing
 * answers (`unreachable` - there is no web server yet, and opening one is what `/pty web`
 * does).
 *
 * The answers come from the poll, so this module is the label only: where the three are read
 * is `server.ts`'s `pairingRoute`, and who carries them is the panel's state.
 */

/** What `/pairing` answered, in one word. */
export type WebRoute = 'pairing' | 'absent' | 'unreachable'

/**
 * The footer's web line.
 *
 * The word carries the state and no glyph sits beside it: a bullet in front of `no server`
 * reads like a session that failed rather than like the machine's answer. `restarting…` wins
 * over the route because a roll in flight is about to make all three stale - and because the
 * line is the only sign that the roll the reader just confirmed started.
 */
export function webLabel(route: WebRoute, rolling: boolean): string {
  if (rolling) return 'web · restarting…'
  if (route === 'pairing') return 'web · pair'
  if (route === 'absent') return 'web · daemon too old'
  return 'web · no server'
}
