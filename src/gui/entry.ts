import { Command, Plugin } from '@opencode/plugin/gui'
import { Browser } from '@opencode/plugin/gui/browser'

import { PtyServerRpc } from '../v2/rpc.ts'

/**
 * The desktop's palette entry for the web interface.
 *
 * No rendering and no JSX. A window has no shell, so the half that owns the server mints the
 * link; this half only decides where the page appears. One command, two destinations: the
 * app's own Browser pane when a session's pane can take it, the system browser otherwise.
 * `webPairTicket` answers `<origin>/#pair=<ticket>`, so even the fallback hands the browser a
 * single-use link and the capability token never touches this process.
 */
export default Plugin.define({
  setup(ctx) {
    // The same accessor on every call; read in `run` so a click sees the provider as it is now
    // rather than as it was at setup.
    const browser = ctx.use(Browser)

    ctx.add(Command, {
      id: 'open',
      title: 'Open PTY sessions',
      group: 'View',
      run: async () => {
        try {
          // The RPC's JSON schemas are `unknown` on the client side; narrow what we hand to
          // `open`/`openExternal` rather than trusting the answer's shape.
          const answer = (await ctx.client.rpc(PtyServerRpc).webPairTicket({})) as {
            url?: unknown
          }
          const url = answer?.url
          if (typeof url !== 'string') throw new Error('the server answered no pairing link')
          const session = ctx.sessions.current() ?? ctx.sessions.list()[0]
          const pane = browser()
          // `canOpen` without a path asks whether the pane can open anything for this session:
          // with an http URL as its path argument it would judge the URL as a workspace file.
          // Pending counts as no pane; the click falls back rather than waiting for a load.
          if (session !== undefined && pane.status === 'active' && pane.value.canOpen(session)) {
            pane.value.open(session, url)
            ctx.toast.show({ title: 'PTY sessions opened in the app', variant: 'success' })
            return
          }
          ctx.system.openExternal(url)
          ctx.toast.show({ title: 'PTY sessions opened in your browser', variant: 'success' })
        } catch (error) {
          ctx.toast.show({
            title: 'PTY sessions could not be opened',
            description: error instanceof Error ? error.message : String(error),
            variant: 'error',
          })
        }
      },
    })
  },
})
