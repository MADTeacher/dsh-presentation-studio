/**
 * T5.2 — dedicated Vitest config for the History screenshot generator
 * (`history-shots.mjs` → `history-shots.runner.test.mjs`). The runner lives in
 * `scripts/` (outside `src/**`), so neither `test:history` nor `npm run verify`
 * runs it: screenshots are generated explicitly with
 * `node packages/verify/scripts/history-shots.mjs`.
 */
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('..', import.meta.url)),
  test: {
    name: 'history-shots',
    include: ['scripts/history-shots.runner.test.mjs'],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    fileParallelism: false,
  },
});
