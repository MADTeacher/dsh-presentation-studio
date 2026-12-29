/**
 * Deck build (SPEC §6, T1.3): `readDeck` → `compileDeck` → write back reconciled
 * slides → `build/slides/<id>.static.html`, `build/slides/<id>.reveal.html`,
 * `build/assets/` (deck assets + theme fonts), `build/mermaid/<sha256>.svg`,
 * `build/report.json`. T1.4 adds the deck-wide artefacts, both opt-in:
 * `thumbnails: true` → `thumbnails/NN.png` (320×180, needs an engine),
 * `manifest: true` → `deck.json` (also returned as `manifest`). T7.4 adds
 * `thumbnailsLarge: true` → `thumbnails/large/NN.png` (1280×720, needs an
 * engine; independent of `thumbnails`, default off — the host enables it next
 * to the 320 px set so compare/zoom get real hi-res renders in commits).
 * Thumbnails and `deck.json` are rewritten only when their bytes changed;
 * `onSlideMeasured` remains the per-slide hook for T1.3 callers.
 *
 * T1.6b п.6 (T1.4 cleanup): with `thumbnails: true` + writing + engine, stale
 * `thumbnails/NN.png` files (strictly `^\d{2,3}\.png$`) that are not in the current
 * set are deleted and reported in `BuildResult.removed`; foreign files in
 * `thumbnails/` are left untouched. `written` never contains removed files.
 *
 * B3/M4: the HTML written to `build/slides/` is the self-contained variant
 * (`CompiledSlide.buildHtml`): images and fonts are relative URLs into
 * `build/assets/`, never `file://` and never absolute paths. `build/assets/`
 * receives a copy of the deck's `assets/` (structure preserved) and the flat
 * theme font set from `collectFontFaces()` in `build/assets/fonts/`; both are
 * copied only when the bytes changed. The in-memory `CompiledSlide.staticHtml`
 * stays engine-resolvable (`file://`) for measurements, thumbnails and PDF.
 *
 * `write: false` writes nothing, including the Mermaid cache and assets.
 *
 * @module build
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';

import { compileDeck, type CompileOptions, type CompiledDeck } from './compile.js';
import { ASSETS_DIR } from './content.js';
import { readDeck, type LoadedDeck } from './deck.js';
import { collectFontFaces } from './engine/measure-page.js';
import { PresentationError } from './errors.js';
import type { Measurements } from './lint/measure.js';
import { buildManifest, compiledLintSummary, writeManifest, type DeckManifest } from './manifest/index.js';
import { toPosix, writeSlide } from './slides.js';
import { renderLargeThumbnails, renderThumbnails, THUMBNAIL_WIDTH } from './thumbnails.js';

export const BUILD_DIR = 'build';
export const SLIDES_BUILD_DIR = 'slides';
export const MERMAID_BUILD_DIR = 'mermaid';
export const REPORT_FILE = 'report.json';
export const THEME_TOKENS_FILE = join('theme', 'tokens.css');
/** Folder under the build dir that receives deck assets and theme fonts. */
export const BUILD_ASSETS_DIR = ASSETS_DIR;
/** Relative URL of `build/assets` as seen from `build/slides/*.static.html`. */
export const BUILD_ASSETS_BASE_URL = '../assets';
/** Relative URL of the flat fonts directory inside `build/assets`. */
export const BUILD_FONTS_BASE_URL = '../assets/fonts';

export interface BuildOptions extends Omit<CompileOptions, 'mermaidCacheDir' | 'buildRender'> {
  /** Write files (default `true`); `false` → only compile and report (no Mermaid cache, no assets). */
  readonly write?: boolean | undefined;
  /**
   * Build directory: relative to the deck root (default `build`) or absolute.
   * All paths in `written` and in `report` stay **relative to the deck root**
   * (POSIX), so an external build dir appears as `../…` (m2).
   */
  readonly buildDir?: string | undefined;
  /** Called per measured slide (T1.3 hook; `deck.json`/thumbnails are deck-wide and built after the loop). */
  readonly onSlideMeasured?: ((slideId: string, staticHtml: string, measurements: Measurements) => void | Promise<void>) | undefined;
  /**
   * Build the manifest (T1.4): return it as `BuildResult.manifest` and, when
   * `write` is not `false`, write `deck.json` (default `false` — opt-in).
   */
  readonly manifest?: boolean | undefined;
  /**
   * Render `thumbnails/NN.png` (320×180) from the static HTML (default `false` —
   * opt-in). Needs `engine`; without it the step is skipped and `thumbnails` is
   * empty (the manifest still lists the canonical `thumb` paths).
   */
  readonly thumbnails?: boolean | undefined;
  /**
   * T7.4: render `thumbnails/large/NN.png` (1280×720) from the static HTML
   * (default `false` — opt-in, independent of `thumbnails`). Needs `engine`;
   * without it the step is skipped and `thumbnailsLarge` is empty.
   */
  readonly thumbnailsLarge?: boolean | undefined;
}

export interface BuildReport {
  readonly deck: { readonly id: string; readonly title: string; readonly theme: string };
  readonly generator: string;
  /** `false` on any compile error or any lint error (`severity: 'error'`, m3); warnings do not fail the build. */
  readonly ok: boolean;
  readonly slides: {
    readonly id: string;
    readonly index: number;
    readonly file: string;
    readonly layout: string;
    /** Path relative to the deck root (POSIX): `<buildDir>/slides/<id>.static.html`. */
    readonly static?: string | undefined;
    readonly reveal?: string | undefined;
    readonly lint: { readonly errors: number; readonly warnings: number };
    readonly timingsMs: Record<string, number>;
  }[];
  readonly errors: ReturnType<PresentationError['toJSON']>[];
  readonly timingsMs: Record<string, number>;
  readonly mermaid: CompiledDeck['mermaid'];
}

export interface BuildResult {
  readonly deck: LoadedDeck;
  readonly compiled: CompiledDeck;
  /** Present when `manifest: true`: the `deck.json` value (written unless `write: false`). */
  readonly manifest?: DeckManifest | undefined;
  /** `thumbnails/NN.png` of every rendered slide, in slide order; `[]` when thumbnails are off or no engine. */
  readonly thumbnails: string[];
  /**
   * T7.4: `thumbnails/large/NN.png` (1280×720) of every rendered slide, in slide
   * order; `[]` when `thumbnailsLarge` is off (default) or there is no engine.
   */
  readonly thumbnailsLarge: string[];
  /**
   * Stale thumbnail files removed by the T1.4 cleanup — `thumbnails/NN.png` of the
   * small set and, with `thumbnailsLarge`, `thumbnails/large/NN.png` (relative to
   * the deck root, POSIX, sorted); `[]` when nothing was stale.
   */
  readonly removed: string[];
  /** Paths written relative to the deck root (POSIX); external build dirs use `../`. */
  readonly written: string[];
  readonly report: BuildReport;
}

export function readDeckTokens(root: string): string | undefined {
  try {
    return readFileSync(join(root, THEME_TOKENS_FILE), 'utf8');
  } catch {
    return undefined;
  }
}

/** Writes UTF-8 text to an absolute path and records it relative to the deck root. */
function writeOut(root: string, abs: string, text: string, written: string[]): void {
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
  written.push(toPosix(relative(root, abs)));
}

/** Copies a file only when the target is missing or its bytes differ; records the relative target. */
function copyIfChanged(root: string, source: string, target: string, written: string[]): void {
  let previous: Buffer | undefined;
  try {
    previous = readFileSync(target);
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') throw error;
  }
  const data = readFileSync(source);
  if (previous !== undefined && previous.equals(data)) return;
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, data);
  written.push(toPosix(relative(root, target)));
}

/** Absolute file paths below `dir`, sorted (deterministic copy order). */
function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** Copy `<deck>/assets/**` → `<buildDir>/assets/**` (structure preserved; changed bytes only). */
function copyDeckAssets(deckRoot: string, buildDir: string, written: string[]): void {
  const sourceDir = join(deckRoot, ASSETS_DIR);
  if (!existsSync(sourceDir)) return;
  for (const file of filesUnder(sourceDir)) {
    copyIfChanged(deckRoot, file, join(buildDir, ASSETS_DIR, relative(sourceDir, file)), written);
  }
}

/** Copy the flat theme font set (`collectFontFaces()`, woff2) → `<buildDir>/assets/fonts/`. */
function copyBuildFonts(deckRoot: string, buildDir: string, written: string[]): void {
  const fontsDir = join(buildDir, ASSETS_DIR, 'fonts');
  for (const face of collectFontFaces()) {
    copyIfChanged(deckRoot, face.file, join(fontsDir, basename(face.file)), written);
  }
}

/**
 * Builds the deck at `root`. Slide files are rewritten **only** when
 * `reconcileIds` assigned new `data-id`s. Compile errors do not stop the build:
 * they land in the report and in `compiled.errors`.
 */
export async function buildDeck(root: string, options: BuildOptions = {}): Promise<BuildResult> {
  const t0 = performance.now();
  const deck = readDeck(root);
  const {
    write: doWrite = true,
    buildDir: customBuildDir,
    onSlideMeasured,
    manifest: wantManifest = false,
    thumbnails: wantThumbnails = false,
    thumbnailsLarge: wantThumbnailsLarge = false,
    ...compileOptions
  } = options;
  // m2: a relative buildDir is resolved against the deck root; an absolute one is
  // used as is; written/report paths are always relative to the deck root.
  const buildDir = resolve(deck.root, customBuildDir ?? BUILD_DIR);
  const compiled = await compileDeck(deck, {
    ...compileOptions,
    deckTokens: compileOptions.deckTokens ?? readDeckTokens(deck.root),
    // m1: `write: false` must not create `build/` — neither slides nor the Mermaid
    // cache. Without a cache dir Mermaid is rendered in memory only.
    ...(doWrite
      ? {
          mermaidCacheDir: join(buildDir, MERMAID_BUILD_DIR),
          buildRender: { assetsBaseUrl: BUILD_ASSETS_BASE_URL, fontsBaseUrl: BUILD_FONTS_BASE_URL },
        }
      : {}),
  });
  const written: string[] = [];
  const relToRoot = (abs: string): string => toPosix(relative(deck.root, abs));

  // Assets and fonts for the delivered static HTML (only when there is something
  // to deliver and writing is enabled; unchanged bytes are not rewritten).
  if (doWrite && compiled.slides.length > 0) {
    copyDeckAssets(deck.root, buildDir, written);
    copyBuildFonts(deck.root, buildDir, written);
  }

  for (const item of compiled.slides) {
    if (doWrite && item.changed) {
      const file = join(deck.root, item.slide.file);
      writeSlide(file, item.source);
      written.push(item.slide.file);
    }
    if (!doWrite) continue;
    if (item.staticHtml) {
      // `buildHtml` is the relative-URL variant (no `file://`); fall back to the
      // engine variant only if a caller bypassed `buildRender`.
      writeOut(deck.root, join(buildDir, SLIDES_BUILD_DIR, `${item.slide.id}.static.html`), item.buildHtml ?? item.staticHtml, written);
    }
    if (item.revealHtml) writeOut(deck.root, join(buildDir, SLIDES_BUILD_DIR, `${item.slide.id}.reveal.html`), item.revealHtml, written);
    if (item.measurements && onSlideMeasured && item.staticHtml) {
      await onSlideMeasured(item.slide.id, item.staticHtml, item.measurements);
    }
  }

  // T1.4: deck-wide artefacts after the per-slide files. Thumbnails need an engine
  // (width is a deviceScaleFactor, not CSS); a compile-only build without engine
  // still gets deck.json. Both writers skip unchanged bytes, so `written` lists
  // only files that actually changed.
  let thumbnailFiles: string[] = [];
  let thumbnailLargeFiles: string[] = [];
  let removedThumbnails: string[] = [];
  if (doWrite && wantThumbnails && compileOptions.engine) {
    const rendered = await renderThumbnails(compileOptions.engine, compiled, { width: THUMBNAIL_WIDTH });
    thumbnailFiles = rendered.files;
    removedThumbnails = rendered.removed;
    for (const file of rendered.written) written.push(file);
  }
  // T7.4: hi-res compare/zoom renders, opt-in (`thumbnailsLarge`, default off).
  if (doWrite && wantThumbnailsLarge && compileOptions.engine) {
    const renderedLarge = await renderLargeThumbnails(compileOptions.engine, compiled);
    thumbnailLargeFiles = renderedLarge.files;
    removedThumbnails = removedThumbnails.concat(renderedLarge.removed).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const file of renderedLarge.written) written.push(file);
  }
  let manifest: DeckManifest | undefined;
  // T1.10 M2: the same summary drives `manifest.lint` and `report.ok` — a deck with
  // compile/validation errors (E225, E600, E219, …) is never ok and never has a clean
  // manifest: `report.ok === (manifest.lint.errors === 0)`.
  const lintSummary = compiledLintSummary(compiled);
  if (wantManifest) {
    manifest = buildManifest(deck, compiled, lintSummary);
    if (doWrite) {
      const result = writeManifest(deck.root, manifest);
      if (result.written) written.push(result.file);
    }
  }

  const report: BuildReport = {
    deck: { id: deck.id, title: deck.title, theme: deck.theme },
    generator: '@prs/core',
    // m3 + T1.10 M2: lint errors and compile/validation errors alike make the build
    // not ok; `lintSummary` is exactly `manifest.lint` (see above).
    ok: lintSummary.errors === 0,
    slides: compiled.slides.map((item) => ({
      id: item.slide.id,
      index: item.slide.index,
      file: item.slide.file,
      layout: item.slide.layout,
      ...(item.staticHtml ? { static: relToRoot(join(buildDir, SLIDES_BUILD_DIR, `${item.slide.id}.static.html`)) } : {}),
      ...(item.revealHtml ? { reveal: relToRoot(join(buildDir, SLIDES_BUILD_DIR, `${item.slide.id}.reveal.html`)) } : {}),
      lint: {
        errors: item.lint.filter((i) => i.severity === 'error').length,
        warnings: item.lint.filter((i) => i.severity === 'warn').length,
      },
      timingsMs: item.timingsMs,
    })),
    errors: compiled.errors.map((e) => e.toJSON()),
    timingsMs: { ...compiled.timingsMs, build: Math.round(performance.now() - t0) },
    mermaid: compiled.mermaid,
  };
  if (doWrite) writeOut(deck.root, join(buildDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`, written);
  return {
    deck,
    compiled,
    ...(manifest !== undefined ? { manifest } : {}),
    thumbnails: thumbnailFiles,
    thumbnailsLarge: thumbnailLargeFiles,
    removed: removedThumbnails,
    written,
    report,
  };
}
