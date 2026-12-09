import { Command, Plugin } from '@opencode/plugin/gui'

import { PtyServerRpc } from '../v2/rpc.ts'

/**
 * The desktop's palette entry for the web interface.
 *
 * No rendering and no JSX: a window has no shell, so the half that owns the server both
 * starts it and opens the pairing URL. That is why `webOpen` answers with an origin this
 * code deliberately ignores - the capability token never enters this process, so there is
 * nothing here to store, toast, log or copy. Nothing in this file is desktop-only, so
 * there is no affordance to guard.
 */
export default Plugin.define({
  setup(ctx) {
    ctx.add(Command, {
      id: 'open',
      title: 'Open PTY sessions',
      group: 'View',
      run: async () => {
        try {
          await ctx.client.rpc(PtyServerRpc).webOpen({})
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
