import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  collectRuntimeAssets,
  revealVersion,
  RUNTIME_JS_TARGET,
  type AbsolutePath,
  type RuntimeAsset,
} from './assets';

export {
  collectRuntimeAssets,
  REVEAL_ASSET_SHA256,
  REVEAL_ASSETS_DIR,
  REVEAL_DIST_FILES,
  revealDistDir,
  revealVersion,
  RUNTIME_CSS_TARGET,
  RUNTIME_JS_TARGET,
  type AbsolutePath,
  type RuntimeAsset,
} from './assets';

export const PACKAGE_NAME = '@prs/runtime';

/** Version of the bundled reveal.js (6.x, MIT). */
export const RUNTIME_VERSION: string = revealVersion();

/** Values accepted by `Reveal.initialize` that Presentation Studio configures (SPEC §9). */
export interface RevealConfig {
  width: number;
  height: number;
  margin: number;
  minScale: number;
  maxScale: number;
  /** `false` for a fixed canvas: a section is positioned by its layout, not centred. */
  center: boolean;
  hash: boolean;
  history: boolean;
  embedded: boolean;
  keyboard: boolean;
  controls: boolean;
  progress: boolean;
  /** `'c/t'` → «текущий / всего». */
  slideNumber: string | boolean;
  /** Default slide transition; per-slide `data-transition` overrides it via CSS. */
  transition: string;
  display: string;
  /** Global names of plugin constructors (loaded before `runtime.js`). */
  plugins: readonly string[];
}

export type RevealConfigOverrides = Partial<RevealConfig>;

/** SPEC §9 configuration merged with `overrides`. */
export function revealConfig(overrides: RevealConfigOverrides = {}): RevealConfig {
  return {
    width: 1920,
    height: 1080,
    margin: 0.04,
    minScale: 0.2,
    maxScale: 2.0,
    center: false,
    hash: false,
    history: false,
    embedded: false,
    keyboard: true,
    controls: true,
    progress: true,
    slideNumber: 'c/t',
    transition: 'slide',
    display: 'block',
    plugins: ['RevealNotes'],
    ...overrides,
  };
}

const PLUGIN_NAME = /^[A-Za-z_$][\w$]*$/;

/**
 * Serialize the config as a JavaScript object literal. Plugins are emitted as
 * identifiers (`"plugins":[RevealNotes]`), not strings, because reveal expects constructors.
 */
export function serializeRevealConfig(config: RevealConfig = revealConfig()): string {
  const { plugins, ...rest } = config;
  for (const name of plugins) {
    if (!PLUGIN_NAME.test(name)) {
      throw new Error(`Invalid reveal plugin name: ${JSON.stringify(name)}`);
    }
  }
  const body = JSON.stringify(rest);
  return `${body.slice(0, -1)},"plugins":[${plugins.join(',')}]}`;
}

/** Source text of the `runtime.js` template (contains the `__PRS_REVEAL_CONFIG__` marker). */
export function runtimeTemplate(): string {
  return readFileSync(new URL('./runtime.template.js', import.meta.url), 'utf8');
}

/** Contents of `assets/runtime.js` for the given config. */
export function runtimeJs(config: RevealConfig = revealConfig()): string {
  const template = runtimeTemplate();
  const marker = '__PRS_REVEAL_CONFIG__';
  if (!template.includes(marker)) {
    throw new Error('runtime.template.js has no __PRS_REVEAL_CONFIG__ marker');
  }
  return template.replace(marker, serializeRevealConfig(config));
}

/** Contents of the CSS bridge (`.reveal …` → `--prs-*` tokens). Goes last in `assets/theme.css`. */
export function runtimeCss(): string {
  return readFileSync(new URL('./runtime.css', import.meta.url), 'utf8');
}

export interface BuildRuntimeAssetsOptions {
  /** Export directory (created if missing). */
  outDir: AbsolutePath;
  /** Reveal configuration; defaults to SPEC §9. */
  config?: RevealConfig;
}

export interface BuildRuntimeAssetsResult {
  /** Export directory that was passed in. */
  outDir: AbsolutePath;
  /** Absolute paths of all written files, in a stable order. */
  files: AbsolutePath[];
  /** The four copied reveal.js files (`target` is relative to `outDir`). */
  reveal: RuntimeAsset[];
  /** Absolute path of the generated `assets/runtime.js`. */
  runtimeJs: AbsolutePath;
  /** Total size in bytes of the written files. */
  bytes: number;
}

/**
 * Write the runtime part of an export into `outDir`: the four reveal.js files
 * (byte-for-byte copies) under `assets/reveal/` and the generated `assets/runtime.js`.
 * The CSS bridge is not written separately — the export builder appends `runtimeCss()`
 * to `assets/theme.css` (ADR-06 layer order).
 */
export function buildRuntimeAssets(options: BuildRuntimeAssetsOptions): BuildRuntimeAssetsResult {
  const { outDir, config = revealConfig() } = options;
  const reveal = collectRuntimeAssets();
  const files: AbsolutePath[] = [];
  const targets = [...reveal.map((asset) => [asset.target, asset.source] as const), [
    RUNTIME_JS_TARGET,
  ] as const];
  for (const [target, source] of targets) {
    const to = join(outDir, target);
    mkdirSync(dirname(to), { recursive: true });
    if (source === undefined) {
      writeFileSync(to, runtimeJs(config));
    } else {
      copyFileSync(source, to);
    }
    files.push(to);
  }
  const bytes = files.reduce((sum, file) => sum + statSync(file).size, 0);

  return { outDir, files, reveal, runtimeJs: join(outDir, RUNTIME_JS_TARGET), bytes };
}
