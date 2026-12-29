import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';

/** Absolute filesystem path (string). */
export type AbsolutePath = string;

/** A file that the export must contain: `target` is relative to the export directory. */
export interface RuntimeAsset {
  /** Path inside the export, always with `/` separators (e.g. `assets/reveal/plugin/notes.js`). */
  target: string;
  /** Absolute path of the source file to copy byte-for-byte. */
  source: AbsolutePath;
}

/** Directory (relative to the export) that holds the reveal.js files. */
export const REVEAL_ASSETS_DIR = 'assets/reveal';

/** Target path of the generated `runtime.js` inside the export. */
export const RUNTIME_JS_TARGET = 'assets/runtime.js';

/** Target path of the CSS bridge (appended to `assets/theme.css` by the export builder). */
export const RUNTIME_CSS_TARGET = 'assets/runtime.css';

/**
 * The only reveal.js files an export needs (SPEC §9, SPIKE-04 §3).
 * Key: path under `dist/`, value: path under `assets/reveal/`.
 */
export const REVEAL_DIST_FILES: readonly Readonly<{ dist: string; target: string }>[] = [
  { dist: 'reveal.js', target: 'reveal.js' },
  { dist: 'reveal.css', target: 'reveal.css' },
  { dist: 'reset.css', target: 'reset.css' },
  { dist: 'plugin/notes.js', target: 'plugin/notes.js' },
];

/**
 * Pinned SHA-256 (lowercase hex) of the four vendored reveal.js files, keyed by
 * their target inside the export (`assets/reveal/…`, the same order as
 * `REVEAL_DIST_FILES`). `@prs/core`'s `checkExport` skips the URL/ref scan only
 * for byte-identical copies: a modified or unknown file under `assets/reveal/`
 * is scanned like any other JS/CSS (T1.6b п.5). The hashes are pinned to the
 * reveal.js version in `package.json`/lockfile; update them only together with
 * that pin. `packages/verify/src/runtime/runtime.test.ts` compares them with
 * the actual `dist/` bytes.
 */
export const REVEAL_ASSET_SHA256: Readonly<Record<string, string>> = {
  'assets/reveal/reveal.js': 'aa1bbbf2617b23a623b23612cb3c5bdb63de512e652bf20fcfa832b045d37844',
  'assets/reveal/reveal.css': '615ee850cbbb98a0f688b60ed37b21819a3f54c9f3e6f20e33e63693ab74a0c0',
  'assets/reveal/reset.css': '39413c3490fdcf826427c26ff4c1ee59ea961a0aa8507c18454e0c6dc96c12d8',
  'assets/reveal/plugin/notes.js': '447c42f365876e41853de81453d0c53c580c5b2099132e8f61200de4a0ba2af3',
};

const require = createRequire(import.meta.url);

function revealPackageRoot(): AbsolutePath {
  // `reveal.js` exports map `.` to `dist/reveal.js`; the package root is two levels up.
  const mainPath = require.resolve('reveal.js');
  return resolve(dirname(mainPath), '..');
}

/** Absolute path of `node_modules/reveal.js/dist`. */
export function revealDistDir(): AbsolutePath {
  return join(revealPackageRoot(), 'dist');
}

/** Version of the pinned `reveal.js` package (read from its `package.json`, not hardcoded). */
export function revealVersion(): string {
  const pkg = JSON.parse(readFileSync(join(revealPackageRoot(), 'package.json'), 'utf8')) as {
    version?: string;
  };
  if (typeof pkg.version !== 'string' || pkg.version.length === 0) {
    throw new Error('reveal.js package.json has no version');
  }
  return pkg.version;
}

/**
 * Exactly four reveal.js files (SPEC §9): core, layout CSS, reset and the notes plugin.
 * No reveal theme (`theme/*.css`), no `highlight`/`markdown`/`math` plugins.
 */
export function collectRuntimeAssets(): RuntimeAsset[] {
  const dist = revealDistDir();
  return REVEAL_DIST_FILES.map((file) => ({
    target: `${REVEAL_ASSETS_DIR}/${file.target}`,
    source: join(dist, file.dist),
  }));
}
