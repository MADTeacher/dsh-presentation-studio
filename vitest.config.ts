import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const packagesDir = fileURLToPath(new URL('./packages', import.meta.url));

// Only packages that ship their own vitest.config.ts become projects
// (Vitest ≥ 4: `test.projects` replaces the removed vitest.workspace.ts).
const projects = readdirSync(packagesDir, { withFileTypes: true })
  .filter(
    (entry) =>
      entry.isDirectory() &&
      existsSync(join(packagesDir, entry.name, 'vitest.config.ts')),
  )
  .map((entry) => `./packages/${entry.name}`)
  .sort();

export default defineConfig({
  test: { projects },
});
