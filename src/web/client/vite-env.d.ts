/// <reference types="vite/client" />

/**
 * The build identity of this bundle, baked in by `vite.config.ts` from the same
 * `dist/build-info.json` the server reads. `null` when there is no stamp
 * (`build:dev`), which is why the page says "unknown" rather than inventing one.
 */
declare const __AGENTTERM_BUILD__: typeof import('../../shared/build-info.ts').UNKNOWN_BUILD | null
