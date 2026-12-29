/**
 * T7.4 — dedicated Vitest config for the T7.4 screenshot generator
 * (`t74-shots.mjs` → `t74-shots.runner.test.mjs`). The runner lives in
 * `scripts/` (outside `src/**`), so neither `test:history` nor `npm run verify`
 * runs it: screenshots are generated explicitly with
 * `node packages/verify/scripts/t74-shots.mjs`.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    name: 't74-shots',
    include: ['scripts/t74-shots.runner.test.mjs'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});
