/**
 * `pnpm run clean` (T7.1): removes only generated, gitignored build artifacts.
 *
 * Removed:
 *   - `packages/plugin-dsh/dist` (client.js, editor.bundle.js, host/ bundle + assets, build stamps/locks);
 *   - `.tsbuild` (TypeScript declaration build output).
 *
 * Deliberately NOT touched: `node_modules`, `build/pack` (the T7.2 profile points
 * at the tarball there — see T7.1 §Решение 8), `build/` in general, `docs`,
 * `fixtures`, decks, sources, git state. Every target is resolved inside the
 * repository root and checked before deletion; nothing outside the repo can be
 * reached from this script.
 */
import { existsSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Paths relative to the repository root; the complete list of what `clean` may delete. */
const TARGETS = ['packages/plugin-dsh/dist', '.tsbuild'];

function isInsideRepo(target) {
  const rel = relative(repoRoot, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const removed = [];
const absent = [];
for (const rel of TARGETS) {
  const target = resolve(repoRoot, rel);
  if (!isInsideRepo(target)) {
    throw new Error('refusing to clean a path outside the repository: ' + target);
  }
  if (!existsSync(target)) {
    absent.push(rel);
    continue;
  }
  rmSync(target, { recursive: true, force: true });
  if (existsSync(target)) {
    throw new Error('could not remove ' + rel + ' (' + target + ')');
  }
  removed.push(rel);
}

console.log(
  'clean: ' +
    (removed.length > 0 ? 'removed ' + removed.join(', ') : 'nothing to remove') +
    (absent.length > 0 ? '; already absent: ' + absent.join(', ') : '') +
    '; build/pack and node_modules are not touched',
);
