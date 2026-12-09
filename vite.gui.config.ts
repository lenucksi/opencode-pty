import { gui } from '@opencode/plugin/gui/vite'
import { defineConfig } from 'vite'

/**
 * The desktop's `./gui-experimental` bundle, built on its own.
 *
 * It cannot ride in `vite.config.ts`: that one roots at `src/web/client`, emits an HTML
 * app into `dist/web`, and would empty the directory. This one emits the single CommonJS
 * file the app loads, keeps the modules the app provides external, and fails the build on
 * any other module of Effect, Solid or OpenCode - a bundled copy would not share the app's
 * instance.
 *
 * `bun run build:gui`, after `bun clean` - which removes `dist/` - and never before it.
 */
export default defineConfig({
  plugins: [gui({ entry: 'src/gui/entry.ts' })],
})
