/**
 * Type surface of the plain-ESM entry `index.js` (DSH loads the JS file; TypeScript
 * consumers — `packages/verify/src/smoke.test.ts` and future typings — read this
 * declaration next to it).
 *
 * The entry has two runtime modes with the SAME exports (T7.1):
 * - dev/link: workspace sources exist next to the package → `./src/index.ts` is
 *   loaded through the resolve hooks (the types below come from `src/index.js`);
 * - packaged (tarball/profile): no workspace sources → `./dist/host/index.js`,
 *   the self-contained build of the same root module, is imported instead.
 *
 * `PACKAGE_NAME` is kept stable by the entry even if the root plugin module
 * (`src/index.ts`, T2.4) does not re-export it; `inject`, `Config` and `apply` are
 * the DSH host plugin exports of the root module in both modes.
 */
export * from './src/index.js';

/** Package name (`@madteacher/dsh-presentation-studio`); exported by the entry for the workspace smoke test. */
export declare const PACKAGE_NAME: '@madteacher/dsh-presentation-studio';

/** Cordis service names the host plugin needs (root `src/index.ts`, T2.4). */
export declare const inject: readonly string[];

/** Standard Schema V1 config (T2.1 `Config` re-exported by the root module). */
export declare const Config: typeof import('./src/host/index.js').Config;

/** Plugin entry: validates the config, creates `DeckService`, registers commands/tools/routes/bridge. */
export declare function apply(ctx: unknown, rawConfig?: unknown): void;
