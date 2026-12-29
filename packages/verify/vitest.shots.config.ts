import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Dedicated config for the T4.2 screenshot generator (`scripts/canvas-text-shots.test.ts`).
// It is NOT part of `npm run verify` / `test:edit-golden`: running it writes PNGs into
// docs/reports/img/stage-4/T4.2/. Run:
//   pnpm exec vitest run --config packages/verify/vitest.shots.config.ts
export default defineConfig({
  test: {
    name: 'verify-shots',
    root: fileURLToPath(new URL('.', import.meta.url)),
    include: ['scripts/canvas-text-shots.test.ts'],
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
