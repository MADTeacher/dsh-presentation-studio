/**
 * Export assembly (SPEC §8, §9, §17; T1.6 a2; outDir safety T1.9 P0).
 *
 * `exportDeck(deck, compiled, options)` writes the self-contained folder
 * `<deck.root>/export/<slug>/` (or `outDir`):
 *
 * ```
 * export/<slug>/
 *   <slug>.html              reveal.js show, relative links only
 *   <slug>.pdf               one page per compiled slide (target `pdf`)
 *   assets/reveal/…          exactly the 4 reveal.js files (byte-for-byte, @prs/runtime)
 *   assets/theme.css         fonts + KaTeX + default tokens + base + layouts + deck tokens + bridge
 *   assets/runtime.js        Reveal.initialize(SPEC §9) (@prs/runtime)
 *   assets/fonts/…           Inter variable, JetBrains Mono 400/700, KaTeX woff2 (28 files)
 *   assets/img/…             deck images and CSS `url(../assets/…)` assets of compiled slides
 *   deck.json                only when `manifest` is passed (T1.4)
 *   thumbnails/NN.png        only when `manifest` is passed: copies of the deck thumbnails
 *                            (`thumb` in `deck.json` stays valid; T1.6b п.2)
 * ```
 *
 * Targets: `'html'` builds the folder above (without PDF); `'pdf'` renders the compiled
 * static HTML through `engine.pdf()`. The default is both.
 *
 * Slug (T1.6b п.3): the ASCII slug `^[a-z0-9]+(-[a-z0-9]+)*$` (the `createDeck` rule);
 * the folder basename is used when it fits, otherwise the deck's `id` from `deck.yaml`
 * (no new field). When neither is an ASCII slug → `E302` with a hint.
 *
 * `outDir` safety (T1.9 P0, data-loss fix; T1.10 B1): inside the deck only the default
 * `export/<slug>/` is allowed; any other path inside the deck root → `E302`. Paths are
 * compared canonically (`realpath` of the existing ancestor for a not-yet-existing
 * directory, case-insensitive on Windows), so a symlink/junction to the deck sources is
 * refused too; the default path is accepted in any letter case on Windows.
 * An existing directory is reused **only** when it is a previous export of the same
 * slug. Marker (T1.10 B1): **any** of `<slug>.html`, `<slug>.pdf`, `deck.json` is a
 * file (a directory with only foreign top-level files is not an export); a foreign
 * non-empty directory → `E302` and nothing is touched.
 *
 * Targets are cleaned independently and only for the requested output (T1.10 B1):
 * `html` → `<slug>.html`, `assets/`, `thumbnails/`; `manifest` → `deck.json`,
 * `thumbnails/`; `pdf` → `<slug>.pdf`. Entries of other targets and foreign files
 * (e.g. `keep.txt`) are left untouched — `targets: ['pdf']` no longer removes
 * `<slug>.html`/`assets/`, and a second `['pdf']` export is accepted (its marker is
 * `<slug>.pdf`). Cleaning removes only export-owned entries; a symlink/junction among
 * them is unlinked itself (never followed), so the target directory stays intact.
 *
 * Staging (T1.10 B1): the requested output is assembled in an internal subdirectory
 * (`.prs-export-staging`), then committed: old entries of the requested targets are
 * removed and the staged entries are renamed into place. Any failure while building
 * (`E302`, `E303`, `E304`, a bad runtime/font) leaves the previous export byte-intact
 * and removes the staging directory. `E301` is the post-build check: for a fresh
 * folder the assembled output is published and stays on disk for inspection (the old
 * contract); when a previous export exists, it is left intact and the staged output is
 * discarded. `deck.json` / `thumbnails/` are staged together with the HTML target
 * (and with a manifest-only PDF export).
 *
 * Manifest thumbnails (T1.10 D9): when `manifest.slides_detail[].thumb` points at a
 * file that is missing in the export, the `thumb` key is removed from the exported
 * `deck.json` and a warning is reported in `ExportResult.warnings`. Thumbnails are
 * copied from the deck's `thumbnails/NN.png`; a manifest without `slides_detail` is
 * written as is.
 *
 * Errors: `allowErrors: false` (default) refuses the export with `E300` when the
 * compiled deck has lint errors or compile errors; the message and `details` list
 * them. `allowErrors: true` exports the compiled slides anyway (slides that failed to
 * compile are absent — `lintErrors`/`compileErrors` in the result report the counts).
 * After HTML assembly `checkExport()` runs: external `http(s)://` in resource positions,
 * missing/absolute/escaping refs (including `url()` in `<style>`/`style=` and the
 * rewritten CSS image assets) → `E301`, the folder stays on disk for inspection.
 * Byte-identical reveal.js vendor files are skipped by pinned SHA-256 (`@prs/runtime`).
 * `E302` — invalid arguments, `E303` — PDF page count ≠ slide count, `E304` — I/O.
 *
 * Deck tokens (`assets/theme.css` layer 6 and the PDF override, T1.10 B2) come from
 * `compiled.deckTokensCss` — the override validated by `compileDeck` — and are never
 * re-read from `theme/tokens.css`. When compilation reported `E219` (invalid tokens,
 * fallback to the bundle defaults), no override is injected into either output.
 *
 * Runtime assets come from `@prs/runtime` (a1): it is a declared dependency of
 * `@prs/core` (`dependencies: { "@prs/runtime": "workspace:*" }`) and is imported
 * statically — no lazy loading or filesystem fallback. A caller can still pass
 * `runtime` explicitly with `{ buildRuntimeAssets, runtimeCss }` (injection for
 * tests or a bundled consumer).
 *
 * @module export
 */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { buildRuntimeAssets as defaultBuildRuntimeAssets, runtimeCss as defaultRuntimeCss } from '@prs/runtime';

import type { CompiledDeck, CompiledSlide } from '../compile.js';
import type { LoadedDeck } from '../deck.js';
import { PresentationError } from '../errors.js';
import type { RenderEngine } from '../engine/index.js';
import { collectFontFaces, type FontFace } from '../engine/measure-page.js';
import { THUMBNAILS_DIR } from '../thumbnails.js';
import { checkExport, formatViolations, type ExportCheckResult, type ExportViolation } from './check.js';
import {
  EXPORT_DIR,
  FONTS_DIR,
  IMAGES_DIR,
  THEME_CSS_TARGET,
  buildThemeCss,
  planFonts,
  planImages,
  renderExportHtml,
  revealSectionOf,
  rewriteImageSources,
} from './html.js';
import { exportPdf } from './pdf.js';

export type ExportTarget = 'html' | 'pdf';

/** Targets supported by `exportDeck`. */
export const EXPORT_TARGETS: readonly ExportTarget[] = ['html', 'pdf'];

/** `assets/runtime.js` target written by `@prs/runtime`'s `buildRuntimeAssets`. */
export const RUNTIME_JS_TARGET = 'assets/runtime.js';

export interface ExportFontsOptions {
  /** Explicit faces (default: `collectFontFaces()` — Inter variable, JetBrains Mono 400/700, KaTeX woff2). */
  readonly faces?: readonly FontFace[] | undefined;
  /** Extra CSS appended to the font layer of `assets/theme.css`. */
  readonly extraCss?: string | undefined;
}

/**
 * The part of `@prs/runtime` the export needs; `@prs/runtime` satisfies it structurally.
 * The default is the statically imported `@prs/runtime`; pass an explicit module
 * with `options.runtime` to inject a different implementation (tests, bundled consumer).
 */
export interface ExportRuntimeModule {
  buildRuntimeAssets(options: { outDir: string }): { readonly files: readonly string[] } | Promise<{ readonly files: readonly string[] }>;
  runtimeCss(): string;
}

export interface ExportDeckOptions {
  /** Render engine — required for target `pdf` (`engine.pdf`); unused for HTML-only. */
  readonly engine?: RenderEngine | undefined;
  /** Targets to build; default both (`['html', 'pdf']`). */
  readonly targets?: readonly ExportTarget[] | undefined;
  /** Export despite compile/lint errors (default `false`). */
  readonly allowErrors?: boolean | undefined;
  /** Manifest (T1.4) → `deck.json`; omitted → no `deck.json` is written. */
  readonly manifest?: unknown;
  /** Font overrides. */
  readonly fonts?: ExportFontsOptions | undefined;
  /** Explicit runtime module (default: the statically imported `@prs/runtime`). */
  readonly runtime?: ExportRuntimeModule | undefined;
  /**
   * Export directory override. Default `<deck.root>/export/<slug>`. It must not be
   * the deck root or one of its ancestors; inside the deck only the default
   * `export/<slug>` is allowed. An existing non-empty directory is accepted only
   * as a previous export of the same slug and then only export-owned entries are
   * replaced (foreign files are preserved) — see the module comment.
   */
  readonly outDir?: string | undefined;
}

export type ExportAssetKind = 'html' | 'pdf' | 'theme' | 'runtime' | 'reveal' | 'font' | 'image' | 'manifest' | 'thumbnail' | 'other';

export interface ExportAsset {
  /** Path relative to the export dir, POSIX. */
  readonly target: string;
  readonly bytes: number;
  readonly kind: ExportAssetKind;
}

export interface ExportBytes {
  /** All files of the export folder. */
  readonly total: number;
  /** Content-independent assets: reveal (4) + runtime.js + theme.css + fonts. */
  readonly fixed: number;
  /** Everything except deck images (`assets/img/**`), including exported thumbnails — the size of criterion 3. */
  readonly withoutImages: number;
  readonly images: number;
  readonly html: number;
  readonly pdf: number;
}

export interface ExportResult {
  /** The export folder (absolute). */
  readonly dir: string;
  /** ASCII slug of the export: folder basename when valid, otherwise `deck.id` (T1.6b п.3). */
  readonly slug: string;
  readonly htmlPath?: string;
  readonly pdfPath?: string;
  /** Pages in the PDF (equals the number of exported slides). */
  readonly pages?: number;
  /** Every file written, sorted by `target`. */
  readonly assets: readonly ExportAsset[];
  readonly bytes: ExportBytes;
  /** Lint errors/warnings of the compiled slides (0/0 when compile was called without `lint`). */
  readonly lint: { readonly errors: number; readonly warnings: number };
  /** Number of slides that failed to compile (present only in the counts; not exported). */
  readonly compileErrors: number;
  /** Result of the post-build checks (HTML target only). */
  readonly checks?: ExportCheckResult;
  /**
   * Non-fatal export warnings (T1.10 D9): currently `deck.json` entries whose `thumb`
   * file is missing in the export and whose `thumb` key was therefore removed.
   */
  readonly warnings: readonly string[];
}

/** ASCII export slug (T1.6b п.3): the same rule as `createDeck` — lower-case kebab. */
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Slug of the export (T1.6b п.3): the deck folder basename when it is already an
 * ASCII slug, otherwise the deck `id` from `deck.yaml` when that is one. Both are
 * checked with `SLUG_RE`; if neither fits → `E302` with a hint to set an ASCII `id`
 * (or rename the folder). No new `deck.yaml` field is introduced.
 */
function resolveExportSlug(deck: LoadedDeck): string {
  const folder = deck.slug !== '' ? deck.slug : basename(deck.root);
  if (SLUG_RE.test(folder)) return folder;
  if (SLUG_RE.test(deck.id)) return deck.id;
  throw new PresentationError({
    code: 'E302',
    message: `Недопустимый slug деки «${folder}»: имя папки и id «${deck.id}» должны быть ASCII-slug вида ^[a-z0-9]+(-[a-z0-9]+)*$ (латиница, цифры, одиночные дефисы). Задайте ASCII id в deck.yaml (например id: my-deck) или переименуйте папку деки`,
    details: { slug: folder, id: deck.id, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' },
  });
}

/**
 * Font faces to bundle: `fonts.faces` when given, otherwise the default set, **plus**
 * the complete 20-face KaTeX woff2 set. The KaTeX stylesheet is always included, so
 * overriding the text/code faces must not leave `theme.css` pointing at missing
 * KaTeX fonts (T1.6b п.4: «собирать полный KaTeX независимо»).
 */
function fontFacesForExport(faces: readonly FontFace[] | undefined): FontFace[] {
  const base = faces ?? collectFontFaces();
  const katex = collectFontFaces().filter((face) => face.family.startsWith('KaTeX_'));
  const known = new Set(base.map((face) => face.file));
  // The default set already contains all 20 KaTeX faces; only a custom list needs the
  // missing ones appended (same file → no duplicate @font-face rule).
  return [...base, ...katex.filter((face) => !known.has(face.file))];
}

/** Runtime по умолчанию — статический импорт `@prs/runtime` (объявлен в dependencies core). */
const DEFAULT_RUNTIME: ExportRuntimeModule = {
  buildRuntimeAssets: defaultBuildRuntimeAssets,
  runtimeCss: defaultRuntimeCss,
};

function normalizeTargets(targets: readonly ExportTarget[] | undefined): ExportTarget[] {
  const list = targets ?? EXPORT_TARGETS;
  if (!Array.isArray(list) || list.length === 0) {
    throw new PresentationError({ code: 'E302', message: 'targets: нужен непустой список целей из "html" | "pdf"' });
  }
  const out: ExportTarget[] = [];
  for (const target of list) {
    if (target !== 'html' && target !== 'pdf') {
      throw new PresentationError({ code: 'E302', message: `targets: неизвестная цель ${JSON.stringify(target)} (допустимо: "html", "pdf")` });
    }
    if (!out.includes(target)) out.push(target);
  }
  return out;
}

/**
 * Runtime для HTML-экспорта: явный `options.runtime` (инъекция) либо
 * статический импорт `@prs/runtime`. Явный модуль валидируется до очистки
 * каталога экспорта, чтобы ошибка аргумента не уничтожила прошлый экспорт.
 */
function resolveRuntimeModule(explicit: ExportRuntimeModule | undefined): ExportRuntimeModule {
  if (explicit === undefined) return DEFAULT_RUNTIME;
  if (typeof explicit.buildRuntimeAssets !== 'function' || typeof explicit.runtimeCss !== 'function') {
    throw new PresentationError({
      code: 'E302',
      message: 'options.runtime: нужен объект с методами buildRuntimeAssets({ outDir }) и runtimeCss()',
    });
  }
  return explicit;
}

function attempt<T>(what: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    throw new PresentationError({
      code: 'E304',
      message: `Ошибка экспорта (${what}): ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
}

async function attemptAsync<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    throw new PresentationError({
      code: 'E304',
      message: `Ошибка экспорта (${what}): ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
}

function listFiles(dir: string, rel = ''): string[] {
  const entries = readdirSync(rel === '' ? dir : join(dir, rel), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const out: string[] = [];
  for (const entry of entries) {
    const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...listFiles(dir, child));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

function classifyAsset(target: string, slug: string): ExportAssetKind {
  if (target === `${slug}.html`) return 'html';
  if (target === `${slug}.pdf`) return 'pdf';
  if (target === 'deck.json') return 'manifest';
  if (target.startsWith(`${THUMBNAILS_DIR}/`)) return 'thumbnail';
  if (target === THEME_CSS_TARGET) return 'theme';
  if (target === RUNTIME_JS_TARGET) return 'runtime';
  if (target.startsWith('assets/reveal/')) return 'reveal';
  if (target.startsWith(`${FONTS_DIR}/`)) return 'font';
  if (target.startsWith(`${IMAGES_DIR}/`)) return 'image';
  return 'other';
}

function staticHtmlOf(slide: CompiledSlide): string {
  if (slide.staticHtml === undefined) {
    throw new PresentationError({
      code: 'E302',
      message: `Слайд «${slide.slide.id}» не имеет static-рендера (ошибка компиляции)`,
      details: { slideId: slide.slide.id },
    });
  }
  return slide.staticHtml;
}

function manifestText(manifest: unknown): string {
  if (typeof manifest === 'string') return manifest;
  const json = JSON.stringify(manifest, null, 2);
  if (json === undefined) {
    throw new PresentationError({ code: 'E302', message: 'manifest: значение не сериализуется в JSON' });
  }
  return `${json}\n`;
}

const THUMBNAIL_FILE_RE = /^\d{2,3}\.png$/;

/**
 * Copies the deck's existing `thumbnails/NN.png` files into the export (T1.6b п.2).
 * `deck.json` lists `thumb: thumbnails/NN.png`, so with `manifest` passed those paths
 * must resolve inside the export folder; without a manifest nothing is copied. A
 * missing `thumbnails/` (e.g. thumbnails were never rendered) is not an error — the
 * manifest then points at files that do not exist in the deck either.
 */
function copyDeckThumbnails(deckRoot: string, dir: string): void {
  const from = join(deckRoot, THUMBNAILS_DIR);
  let names: string[];
  try {
    names = readdirSync(from).filter((name) => THUMBNAIL_FILE_RE.test(name)).sort();
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') return;
    throw error;
  }
  for (const name of names) {
    const source = join(from, name);
    if (!statSync(source).isFile()) continue;
    const to = join(dir, THUMBNAILS_DIR, name);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(source, to);
  }
}

/** Markers of a project/deck folder that must never be wiped as an export directory. */
const PROTECTED_MARKERS: readonly string[] = ['deck.yaml', 'slides', '.git', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];

/** Internal staging subdirectory of the export folder (T1.10 B1); never a user entry. */
const STAGING_DIR = '.prs-export-staging';

function stagingDirOf(dir: string): string {
  return join(dir, STAGING_DIR);
}

/**
 * Export-owned entries of the root, scoped by the requested output (T1.10 B1):
 * `html` → `<slug>.html`, `assets/`, `thumbnails/`; `manifest` → `deck.json`,
 * `thumbnails/`; `pdf` → `<slug>.pdf`. Only these are ever removed.
 */
function exportOwnedEntries(slug: string, wanted: { readonly html: boolean; readonly pdf: boolean; readonly manifest: boolean }): string[] {
  const entries = new Set<string>();
  if (wanted.html) {
    entries.add(`${slug}.html`);
    entries.add('assets');
    entries.add(THUMBNAILS_DIR);
  }
  if (wanted.manifest) {
    entries.add('deck.json');
    entries.add(THUMBNAILS_DIR);
  }
  if (wanted.pdf) entries.add(`${slug}.pdf`);
  return [...entries];
}

/**
 * A previous export of this slug (T1.10 B1 marker): **any** of `<slug>.html`,
 * `<slug>.pdf`, `deck.json` is a file. A directory whose only top-level entries are
 * foreign files (e.g. `keep.txt`) is not an export; `assets/` alone is not either.
 */
function isPreviousExport(dir: string, slug: string): boolean {
  return [`${slug}.html`, `${slug}.pdf`, 'deck.json'].some((name) => {
    try {
      return statSync(join(dir, name)).isFile();
    } catch {
      return false;
    }
  });
}

/** Entries of an existing directory; `[]` when it does not exist or is not a directory. */
function existingEntries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Case-insensitive comparison key on Windows (`export` vs `EXPORT`). */
function pathKey(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

/**
 * Canonical form of `path` for safety comparisons (T1.11 m8): `realpath` of the
 * nearest existing ancestor plus the remaining segments, so a symlink/junction to
 * the deck sources and a not-yet-existing directory under a link are both resolved.
 */
function canonicalPath(path: string): string {
  const abs = resolve(path);
  const tail: string[] = [];
  let current = abs;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    tail.unshift(basename(current));
    current = parent;
  }
  let real = current;
  try {
    real = realpathSync.native(current);
  } catch {
    real = current;
  }
  return tail.length === 0 ? real : join(real, ...tail);
}

/**
 * Removes one export-owned entry without following a symlink/junction (T1.11 m8):
 * a link is unlinked itself, its target stays intact; a real directory is removed
 * recursively (Node's `rm` does not descend into nested links either).
 */
function removeEntry(abs: string): void {
  let stats;
  try {
    stats = lstatSync(abs);
  } catch (error) {
    if ((error as { code?: string } | null)?.code === 'ENOENT') return;
    throw error;
  }
  if (stats.isSymbolicLink()) {
    unlinkSync(abs);
    return;
  }
  rmSync(abs, { recursive: true, force: true });
}

/**
 * Validates that writing `dir` cannot wipe the deck, the current project or one of
 * their ancestors. T1.9 P0 + T1.10 B1/T1.11 m8: comparisons use canonical paths
 * (`realpath`), so an outDir that is a symlink/junction to the deck sources, the deck
 * root, a parent or cwd is refused with `E302`; the default `<deck>/export/<slug>` is
 * compared case-insensitively on Windows. A fresh/custom folder outside the deck
 * without project markers is allowed; its existing-content check happens separately
 * (`assertReusableExportDir`).
 */
function assertSafeOutDir(dir: string, deckRoot: string, slug: string): void {
  const target = resolve(dir);
  const root = canonicalPath(deckRoot);
  const canonicalTarget = canonicalPath(dir);
  const cwd = canonicalPath(process.cwd());
  const isAncestorOrSelf = (parent: string, child: string): boolean => {
    const rel = relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
  };
  if (dirname(canonicalTarget) === canonicalTarget) {
    throw new PresentationError({ code: 'E302', message: `outDir не может быть корнем диска: ${target}` });
  }
  if (isAncestorOrSelf(canonicalTarget, root)) {
    throw new PresentationError({
      code: 'E302',
      message: `outDir не может быть корнем деки или его предком: ${target}`,
      details: { outDir: target, deckRoot: root },
    });
  }
  if (isAncestorOrSelf(canonicalTarget, cwd)) {
    throw new PresentationError({
      code: 'E302',
      message: `outDir не может быть текущим рабочим каталогом или его предком: ${target}`,
      details: { outDir: target, cwd },
    });
  }
  // T1.9 P0 (а): inside the deck only the default `export/<slug>` is allowed.
  const defaultDir = canonicalPath(join(deckRoot, EXPORT_DIR, slug));
  if (isAncestorOrSelf(root, canonicalTarget) && pathKey(canonicalTarget) !== pathKey(defaultDir)) {
    throw new PresentationError({
      code: 'E302',
      message: `outDir «${target}» внутри деки разрешён только по умолчанию «export/${slug}» — исходники и прочие каталоги деки очищать нельзя`,
      details: { outDir: target, deckRoot: root, allowed: join(deckRoot, EXPORT_DIR, slug) },
    });
  }
  const markers = PROTECTED_MARKERS.filter((name) => existsSync(join(canonicalTarget, name)));
  if (markers.length > 0) {
    throw new PresentationError({
      code: 'E302',
      message: `outDir «${target}» выглядит как проект или дека (${markers.join(', ')}) — укажите отдельный каталог экспорта`,
      details: { outDir: target, markers },
    });
  }
}

/**
 * T1.9 P0 (б) + T1.10 B1: an existing directory may be reused only when it is a
 * previous export of this slug (any of `<slug>.html`, `<slug>.pdf`, `deck.json`); a
 * non-empty foreign directory is refused with `E302` (before anything is removed or
 * written). An empty directory is allowed; a leftover staging subdirectory of an
 * interrupted run is internal and ignored here.
 */
function assertReusableExportDir(dir: string, slug: string): void {
  if (!existsSync(dir)) return;
  if (!statSync(dir).isDirectory()) {
    throw new PresentationError({ code: 'E302', message: `outDir «${dir}» существует и не является каталогом` });
  }
  const entries = existingEntries(dir).filter((name) => name !== STAGING_DIR);
  if (entries.length === 0) return;
  if (isPreviousExport(dir, slug)) return;
  throw new PresentationError({
    code: 'E302',
    message: `outDir «${dir}» не пуст и не является предыдущим экспортом (нужен любой из ${slug}.html, ${slug}.pdf, deck.json) — укажите отдельный каталог экспорта`,
    details: { outDir: dir, slug },
  });
}

/**
 * Text of the exported `deck.json` with missing thumbnails pruned (T1.10 D9): every
 * `slides_detail[].thumb` whose file does not exist inside the export is removed and
 * reported as a warning. A manifest without `slides_detail` (or a non-JSON string)
 * is written as is; an unchanged manifest keeps its exact bytes.
 */
function prepareManifestForExport(manifest: unknown, dir: string): { readonly text: string; readonly warnings: string[] } {
  const warnings: string[] = [];
  let parsed: unknown = manifest;
  if (typeof manifest === 'string') {
    try {
      parsed = JSON.parse(manifest);
    } catch {
      return { text: manifest, warnings };
    }
  } else {
    // Never mutate the caller's manifest object: the export prunes `thumb` keys on a
    // private copy, the passed manifest (and `serializeManifest(manifest)`) stays intact.
    try {
      parsed = structuredClone(manifest);
    } catch {
      return { text: manifestText(manifest), warnings };
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { text: manifestText(manifest), warnings };
  }
  const details = (parsed as Record<string, unknown>)['slides_detail'];
  if (!Array.isArray(details)) return { text: manifestText(manifest), warnings };
  const root = resolve(dir);
  let changed = false;
  const missing = (thumb: unknown): boolean => {
    if (typeof thumb !== 'string' || thumb.trim() === '') return true;
    const abs = resolve(root, ...thumb.split('/'));
    const rel = relative(root, abs);
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return true;
    try {
      return !statSync(abs).isFile();
    } catch {
      return true;
    }
  };
  for (const item of details) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
    const slide = item as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(slide, 'thumb')) continue;
    if (!missing(slide['thumb'])) continue;
    const thumb = slide['thumb'];
    delete slide['thumb'];
    changed = true;
    const slideId = typeof slide['id'] === 'string' ? slide['id'] : '?';
    const thumbText = typeof thumb === 'string' ? thumb : JSON.stringify(thumb);
    warnings.push(`deck.json: миниатюра «${thumbText}» слайда «${slideId}» не найдена в экспорте — ключ thumb удалён`);
  }
  if (!changed) return { text: manifestText(manifest), warnings };
  return { text: `${JSON.stringify(parsed, null, 2)}\n`, warnings };
}

/**
 * Builds the export of `compiled` for `deck`. See the module comment for the folder
 * layout, targets and error codes. Pure with respect to the deck sources: only the
 * export folder is written (never `slides/`, `build/`, `deck.json` of the deck).
 */
export async function exportDeck(
  deck: LoadedDeck,
  compiled: CompiledDeck,
  options: ExportDeckOptions = {},
): Promise<ExportResult> {
  const targets = normalizeTargets(options.targets);
  const wantHtml = targets.includes('html');
  const wantPdf = targets.includes('pdf');
  const allowErrors = options.allowErrors === true;
  const engine = options.engine;

  // --- validation before anything is written ---------------------------------
  // T1.6b п.3: folder basename when it is an ASCII slug, otherwise deck.id; else E302.
  const slug = resolveExportSlug(deck);
  if (wantPdf && engine === undefined) {
    throw new PresentationError({ code: 'E302', message: 'Для цели "pdf" нужен engine (createEngine() из @prs/core)' });
  }
  const compiledSlides = compiled.slides;
  if (compiledSlides.length === 0) {
    // T1.7 follow-up: the message itself lists the compile errors (not only details).
    const compileLines = compiled.errors.map((error) => `- ${error.toString()}`);
    throw new PresentationError({
      code: 'E300',
      message: `Экспорт остановлен: в деке нет скомпилированных слайдов (ошибок компиляции: ${compiled.errors.length})${
        compileLines.length > 0 ? `:\n${compileLines.join('\n')}` : ''
      }`,
      details: { compileErrors: compiled.errors.map((error) => error.toJSON()) },
    });
  }
  const lintErrors = compiledSlides.flatMap((slide) => slide.lint).filter((issue) => issue.severity === 'error');
  const warningCount = compiledSlides.flatMap((slide) => slide.lint).filter((issue) => issue.severity === 'warn').length;
  const compileErrors = compiled.errors;
  if (!allowErrors && (lintErrors.length > 0 || compileErrors.length > 0)) {
    const lines = [
      ...compileErrors.map((error) => `- ${error.toString()}`),
      ...lintErrors.map((issue) => `- ${issue.slideId}: ${issue.rule} [${issue.severity}] ${issue.message}`),
    ];
    throw new PresentationError({
      code: 'E300',
      message: `Экспорт остановлен: ошибок ${compileErrors.length + lintErrors.length} (allowErrors: false). Исправьте слайды или передайте allowErrors: true.\n${lines.join('\n')}`,
      details: {
        allowErrors: false,
        lintErrors,
        compileErrors: compileErrors.map((error) => error.toJSON()),
      },
    });
  }

  if (options.outDir !== undefined && options.outDir.trim() === '') {
    throw new PresentationError({ code: 'E302', message: 'outDir: пустой путь' });
  }
  const dir = resolve(options.outDir ?? join(deck.root, EXPORT_DIR, slug));
  assertSafeOutDir(dir, deck.root, slug);
  assertReusableExportDir(dir, slug);
  // Resolve the runtime before anything is written: invalid `options.runtime` must
  // not touch a previous export.
  const runtime = wantHtml ? resolveRuntimeModule(options.runtime) : undefined;

  // T1.10 B2: the deck override comes from the validated compile — never re-read
  // `theme/tokens.css` from disk here. An `E219` compile error means the override is
  // invalid: compile fell back to the bundle tokens, and the export must not inject
  // the invalid override into `theme.css` or the PDF either.
  const tokensInvalid = compiled.errors.some((error) => error.code === 'E219');
  const deckTokens = tokensInvalid ? undefined : compiled.deckTokensCss;

  // T1.10 B1: clean only the entries of the requested targets; build in staging and
  // replace them on success. A failure before the commit leaves the previous export
  // intact and never touches foreign files (e.g. keep.txt).
  const owned = exportOwnedEntries(slug, { html: wantHtml, pdf: wantPdf, manifest: options.manifest !== undefined });
  const stage = stagingDirOf(dir);
  const hadPreviousExport = existingEntries(dir).some((name) => name !== STAGING_DIR);
  const dirExisted = existsSync(dir);
  attempt('подготовка каталога экспорта', () => {
    mkdirSync(dir, { recursive: true });
    removeEntry(stage);
    mkdirSync(stage, { recursive: true });
  });

  let htmlPath: string | undefined;
  let pdfPath: string | undefined;
  let pages: number | undefined;
  let checks: ExportCheckResult | undefined;
  const warnings: string[] = [];

  // T1.6b п.2 + T1.10 D9: thumbnails are copied next to `deck.json`; a `thumb` whose
  // file is missing in the export is removed from the exported manifest and warned.
  const stageManifest = (): void => {
    attempt('миниатюры', () => copyDeckThumbnails(deck.root, stage));
    const prepared = prepareManifestForExport(options.manifest, stage);
    attempt('deck.json', () => writeFileSync(join(stage, 'deck.json'), prepared.text, 'utf8'));
    warnings.push(...prepared.warnings);
  };

  // Commit: remove old export-owned entries of the requested targets, then move the
  // staged entries into place (same volume: rename).
  const commit = (): void => {
    attempt('замена файлов экспорта', () => {
      for (const entry of owned) removeEntry(join(dir, entry));
      for (const entry of readdirSync(stage).sort()) renameSync(join(stage, entry), join(dir, entry));
      rmSync(stage, { recursive: true, force: true });
    });
  };

  try {
    // --- HTML + assets (staged) ----------------------------------------------
    if (wantHtml) {
      const runtimeModule = runtime as ExportRuntimeModule;
      await attemptAsync('runtime: reveal.js и runtime.js', async () => {
        await runtimeModule.buildRuntimeAssets({ outDir: stage });
      });

      // T1.6b п.4: the full 20-face KaTeX set is always bundled (and the KaTeX CSS always
      // included), even when custom `fonts.faces` replace the text/code faces.
      const fontBundle = planFonts(fontFacesForExport(options.fonts?.faces), options.fonts?.extraCss);
      attempt('шрифты', () => {
        for (const file of fontBundle.files) {
          const to = join(stage, file.target);
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(file.source, to);
        }
      });

      const themeCss = buildThemeCss({
        fontsCss: fontBundle.css,
        runtimeCss: runtimeModule.runtimeCss(),
        deckTokensCss: deckTokens,
      });
      attempt('assets/theme.css', () => {
        const to = join(stage, THEME_CSS_TARGET);
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, themeCss, 'utf8');
      });

      const imagePlan = planImages(deck, compiled);
      attempt('изображения деки', () => {
        for (const file of imagePlan.files) {
          const to = join(stage, file.target);
          mkdirSync(dirname(to), { recursive: true });
          copyFileSync(file.source, to);
        }
      });

      const sections = compiledSlides.map((slide) =>
        rewriteImageSources(revealSectionOf(slide), deck.root, imagePlan.targets),
      );
      const html = renderExportHtml({ title: deck.title, sections, lang: 'ru' });
      attempt('HTML', () => writeFileSync(join(stage, `${slug}.html`), html, 'utf8'));

      if (options.manifest !== undefined) stageManifest();
    } else if (options.manifest !== undefined) {
      stageManifest();
    }

    // --- PDF (staged) ----------------------------------------------------------
    if (wantPdf) {
      const pdf = await exportPdf({
        engine: engine as RenderEngine,
        slides: compiledSlides.map(staticHtmlOf),
        deckTokensCss: deckTokens,
      });
      attempt('PDF', () => writeFileSync(join(stage, `${slug}.pdf`), pdf.pdf));
      pages = pdf.pages;
    }

    // --- post-build checks on the assembled stage before anything is replaced ---
    if (wantHtml) {
      checks = checkExport(stage);
      if (!checks.ok) {
        const violations: readonly ExportViolation[] = checks.violations;
        const failure = new PresentationError({
          code: 'E301',
          message: `Экспорт не прошёл проверки (${violations.length}):\n${formatViolations(violations).map((line) => `- ${line}`).join('\n')}`,
          details: { violations },
        });
        // A previous export is never replaced by a failed one. A fresh folder still
        // keeps the assembled output on disk for inspection (the T1.9 contract).
        if (hadPreviousExport) throw failure;
        commit();
        throw failure;
      }
    }

    commit();
  } catch (error) {
    // Discard the staged output; the previous export was not touched.
    try {
      removeEntry(stage);
      if (!hadPreviousExport && !dirExisted && existsSync(dir) && existingEntries(dir).length === 0) {
        rmdirSync(dir);
      }
    } catch {
      // Best-effort cleanup: the original failure is what the caller must see.
    }
    throw error;
  }

  if (wantHtml) htmlPath = join(dir, `${slug}.html`);
  if (wantPdf) pdfPath = join(dir, `${slug}.pdf`);

  // --- report -----------------------------------------------------------------
  const assets: ExportAsset[] = listFiles(dir).map((target) => ({
    target,
    bytes: statSync(join(dir, target)).size,
    kind: classifyAsset(target, slug),
  }));
  const sum = (kind: ExportAssetKind): number => assets.filter((asset) => asset.kind === kind).reduce((acc, asset) => acc + asset.bytes, 0);
  const total = assets.reduce((acc, asset) => acc + asset.bytes, 0);
  const images = sum('image');
  const bytes: ExportBytes = {
    total,
    fixed: sum('reveal') + sum('runtime') + sum('theme') + sum('font'),
    withoutImages: total - images,
    images,
    html: sum('html'),
    pdf: sum('pdf'),
  };
  const result: ExportResult = {
    dir,
    slug,
    assets,
    bytes,
    lint: { errors: lintErrors.length, warnings: warningCount },
    compileErrors: compileErrors.length,
    ...(htmlPath !== undefined ? { htmlPath } : {}),
    ...(pdfPath !== undefined ? { pdfPath, pages: pages as number } : {}),
    ...(checks !== undefined ? { checks } : {}),
    warnings,
  };
  return result;
}

export { checkExport, findCssImageUrlStrings, formatViolations } from './check.js';
export type {
  ExportCheckOptions,
  ExportCheckResult,
  ExportTextKind,
  ExportTextMatch,
  ExportViolation,
  ExportViolationKind,
} from './check.js';
export {
  EXPORT_DIR,
  EXPORT_ROOT_CSS,
  EXPORT_TOKEN_SELECTOR,
  FONTS_DIR,
  IMAGES_DIR,
  THEME_CSS_TARGET,
  buildThemeCss,
  exportKatexCss,
  planFonts,
  planImages,
  renderExportHtml,
  revealSectionOf,
  rewriteImageSources,
} from './html.js';
export type { ExportFontFile, ExportHtmlInput, ExportImageFile, FontBundle, ImagePlan, ThemeCssInput } from './html.js';
export { PRINT_CSS, exportPdf, preparePdfHtml } from './pdf.js';
export type { ExportPdfInput, ExportPdfResult, PreparePdfHtmlOptions } from './pdf.js';
