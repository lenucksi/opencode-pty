import { readFileSync } from 'node:fs'
import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

import type { BuildInfo } from './src/shared/build-info.ts'
import { parseBuildInfo } from './src/plugin/pty/read-build-info.ts'

/**
 * The build identity of the page's own bundle, baked in at build time.
 *
 * Read here, not from the server at runtime: a page served by a stale server
 * still knows which build *it* was built from, and the two are exactly the pair a
 * reader needs to compare. `parseBuildInfo` is the server's own parser, so the
 * browser and the server cannot disagree about what a stamp is. Nothing to read
 * (`build:dev`, or a build that ran before the stamp was written) means `null` -
 * a fabricated version is worse than none.
 */
function bundleBuild(): BuildInfo | null {
  try {
    const raw = readFileSync(path.resolve(import.meta.dirname, 'dist', 'build-info.json'), 'utf8')
    return parseBuildInfo(raw)
  } catch {
    return null
  }
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  define: {
    __AGENTTERM_BUILD__: JSON.stringify(bundleBuild()),
  },
  root: 'src/web/client',
  resolve: {
    alias: [
      // Use ghostty-web's TypeScript source so Vite emits `ghostty-vt.wasm` as
      // a real same-origin asset via `new URL(..., import.meta.url)`. The
      // published `dist/ghostty-web.js` bundle inlines the WASM as a
      // `data:application/wasm` URL, which the app CSP (`connect-src 'self'`)
      // blocks and which bloats the JS bundle by ~1.3 MB. Exact match only:
      // subpath imports (e.g. `ghostty-web/ghostty-vt.wasm?url`) must keep
      // resolving through the package exports map.
      {
        find: /^ghostty-web$/,
        replacement: path.resolve(import.meta.dirname, 'node_modules/ghostty-web/lib/index.ts'),
      },
      { find: 'opencode-pty', replacement: path.resolve(import.meta.dirname, './src') },
    ],
  },
  build: {
    outDir: '../../../dist/web',
    emptyOutDir: true,
    minify: process.env.NODE_ENV === 'test' ? false : 'oxc', // Vite 8 minifies with Oxc; esbuild is no longer bundled
  },
  server: {
    port: 3000,
    host: true,
  },
})
