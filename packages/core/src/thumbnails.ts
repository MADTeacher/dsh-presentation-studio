/**
 * Slide thumbnails (SPEC §2, §2.2, T1.4): one PNG 320×180 per compiled slide in
 * `<root>/thumbnails/NN.png`, where `NN` is the number of the slide file
 * (`slides/12-binary-search.html` → `thumbnails/12.png`; 3 digits from 100).
 *
 * Rendered from the static HTML via `engine.screenshot(html, { width: 320 })`:
 * the width is applied through `deviceScaleFactor = 320 / 1920` (not CSS), so the
 * 1920×1080 canvas becomes 320×180 without blurring the layout (T1.5a).
 *
 * T7.4 — hi-res thumbnails for the compare/zoom UI: `renderLargeThumbnails`
 * renders the same slides at **1280×720** into `thumbnails/large/NN.png`
 * (`THUMBNAILS_LARGE_DIR`, `THUMBNAIL_LARGE_WIDTH`). `buildDeck` does it only
 * with the opt-in `thumbnailsLarge: true` (default off). The host enables it
 * next to the regular 320 px build, so real decks carry the large files in
 * their commits and `prs_variant_compare` exposes `thumbLargeUrl` (compare and
 * zoom use 1280 px instead of falling back to the blurred 320 px cover).
 * `thumbnailPath` / `thumbnailLargePath` stay the single source of the names;
 * the manifest keeps pointing at the 320 px covers only.
 *
 * Thumbnails are rewritten **only when their bytes changed** — rebuilding an
 * unchanged deck keeps mtimes and `git status` quiet (SPEC §2: `thumbnails/` is
 * committed). PNG bytes are deterministic (T1.5a: same HTML → same bytes).
 *
 * T1.6b п.6 (T1.4 cleanup): after rendering, stale `NN.png` files — names
 * matching strictly `^\d{2,3}\.png$` whose number is **not a slide number of the
 * deck** — are removed and returned in `removed` (T1.11 m6: a slide that failed to
 * compile keeps its previous thumbnail; only slides deleted from the deck lose
 * theirs). Any other file is foreign and is left untouched (`keep.txt`, `01.PNG`,
 * `1.png`, subdirectories, …). Cleanup only runs as part of rendering (with an
 * engine and writing enabled). Each set (`thumbnails/` and `thumbnails/large/`)
 * cleans only its own flat directory: the `large/` subdirectory is invisible to
 * the 320 px cleanup and foreign entries inside `large/` are never touched.
 *
 * @module thumbnails
 */

import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import type { RenderEngine } from './engine/index.js';
import { wrapIoError } from './errors.js';

export const THUMBNAILS_DIR = 'thumbnails';
/** Default thumbnail width; the height follows the 16:9 canvas (1080/1920 → 180). */
export const THUMBNAIL_WIDTH = 320;
export const THUMBNAIL_HEIGHT = 180;
/** T7.4: hi-res compare/zoom thumbnails live in `thumbnails/large/NN.png` at 1280×720. */
export const THUMBNAILS_LARGE_DIR = `${THUMBNAILS_DIR}/large`;
export const THUMBNAIL_LARGE_WIDTH = 1280;
export const THUMBNAIL_LARGE_HEIGHT = 720;

/** The part of a compiled slide the thumbnails need (a `CompiledDeck` fits). */
export interface ThumbnailSource {
  /** Deck root (absolute or relative); `thumbnails/` is created inside it. */
  readonly root: string;
  readonly slides: readonly {
    readonly slide: { readonly file: string; readonly index: number };
    readonly staticHtml: string | undefined;
  }[];
  /**
   * All slide files of the deck, including slides that failed to compile (T1.11 m6).
   * Defaults to the slides of `slides`; `CompiledDeck` carries it (`allSlides`).
   */
  readonly allSlides?: readonly { readonly file: string; readonly index: number }[] | undefined;
}

export interface ThumbnailOptions {
  /** Deck root override; by default `compiled.root` (the deck the slides were compiled from). */
  readonly root?: string | undefined;
  /** PNG width (default 320 → 320×180; 1280 → 1280×720 for `renderLargeThumbnails`); height follows 16:9. */
  readonly width?: number | undefined;
}

export interface ThumbnailResult {
  /** `thumbnails/NN.png` (or `thumbnails/large/NN.png`) of every rendered slide, in slide order (POSIX separators). */
  readonly files: string[];
  /** Subset of `files` whose bytes were written (new file or changed content). */
  readonly written: string[];
  /**
   * Stale `NN.png` files of this set removed because their number is no longer a
   * slide number of the deck (strictly `^\d{2,3}\.png$`; foreign files are never
   * touched; a slide with a compile error keeps its old thumbnail), POSIX, sorted.
   */
  readonly removed: string[];
}

/** A thumbnail file name that cleanup may remove: strictly two or three digits + `.png`. */
const THUMBNAIL_FILE_RE = /^\d{2,3}\.png$/;

/**
 * Manifest path of a slide thumbnail: `thumbnails/NN.png` with `NN` taken from the
 * slide file name (`slides/01-intro.html` → `thumbnails/01.png`). If the name
 * does not carry a number, the 1-based slide position is used instead.
 */
export function thumbnailPath(slide: { readonly file: string; readonly index: number }): string {
  const base = slide.file.split(/[\\/]/).pop() ?? slide.file;
  const match = /^(\d+)-/.exec(base);
  if (match?.[1] !== undefined) return `${THUMBNAILS_DIR}/${match[1]}.png`;
  const n = slide.index + 1;
  return `${THUMBNAILS_DIR}/${String(n).padStart(n >= 100 ? 3 : 2, '0')}.png`;
}

/**
 * T7.4: path of the hi-res (1280×720) compare/zoom render of a slide:
 * `thumbnails/large/NN.png` with the same `NN` as the 320 px cover.
 */
export function thumbnailLargePath(slide: { readonly file: string; readonly index: number }): string {
  return `${THUMBNAILS_LARGE_DIR}/${basename(thumbnailPath(slide))}`;
}

/**
 * Shared renderer for one thumbnail set (`dir` = `thumbnails` or `thumbnails/large`).
 * Writes only changed bytes; removes stale `NN.png` of this set only (strictly
 * `^\d{2,3}\.png$` regular files directly inside `dir`; foreign files and
 * subdirectories are left alone; a failed slide keeps its old thumbnail).
 */
async function renderThumbnailSet(
  engine: Pick<RenderEngine, 'screenshot'>,
  compiled: ThumbnailSource,
  root: string,
  width: number,
  dir: string,
  pathOf: (slide: { readonly file: string; readonly index: number }) => string,
): Promise<ThumbnailResult> {
  const files: string[] = [];
  const written: string[] = [];
  const removed: string[] = [];

  for (const item of compiled.slides) {
    if (item.staticHtml === undefined) continue;
    const rel = pathOf(item.slide);
    const abs = join(root, rel);
    // Sequential on purpose: deterministic order and one Chromium context at a time.
    const png = await engine.screenshot(item.staticHtml, { width });
    files.push(rel);

    let previous: Buffer | undefined;
    try {
      previous = readFileSync(abs);
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== 'ENOENT') wrapIoError(abs, error, root);
    }
    if (previous !== undefined && previous.equals(png)) continue;

    try {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, png);
    } catch (error) {
      wrapIoError(abs, error, root);
    }
    written.push(rel);
  }

  // T1.6b п.6 + T1.11 m6: remove only `NN.png` of THIS set whose number is not a
  // slide number of the deck. The set comes from ALL slides (including ones that
  // failed to compile and therefore were not rendered above), so such a slide
  // keeps its old thumbnail; a slide deleted from the deck loses it. Foreign
  // files (`keep.txt`, `custom.png`, `1.png`, subdirectories, …) stay.
  const thumbDir = join(root, ...dir.split('/'));
  let entries: string[];
  try {
    entries = readdirSync(thumbDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && THUMBNAIL_FILE_RE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') wrapIoError(thumbDir, error, root);
    entries = [];
  }
  const deckSlides = compiled.allSlides ?? compiled.slides.map((item) => item.slide);
  const current = new Set(deckSlides.map((slide) => basename(pathOf(slide))));
  for (const name of entries) {
    if (current.has(name)) continue;
    const rel = `${dir}/${name}`;
    try {
      rmSync(join(thumbDir, name));
    } catch (error) {
      wrapIoError(join(thumbDir, name), error, root);
    }
    removed.push(rel);
  }

  return { files, written, removed };
}

/**
 * Renders the 320×180 thumbnails for the compiled slides that have static HTML
 * (a slide that failed to compile is skipped — it has no thumbnail). Writes only
 * changed bytes; on re-render of an unchanged deck the files are read, compared
 * and left alone.
 *
 * Errors of the engine are `PresentationError` as is (E1xx); I/O failures are
 * wrapped as `E011` with the path relative to the deck root (`thumbnails/NN.png`).
 */
export async function renderThumbnails(
  engine: Pick<RenderEngine, 'screenshot'>,
  compiled: ThumbnailSource,
  options: ThumbnailOptions = {},
): Promise<ThumbnailResult> {
  const root = resolve(options.root ?? compiled.root);
  const width = options.width ?? THUMBNAIL_WIDTH;
  return renderThumbnailSet(engine, compiled, root, width, THUMBNAILS_DIR, thumbnailPath);
}

/**
 * T7.4 — renders the hi-res 1280×720 thumbnails (`thumbnails/large/NN.png`) for
 * the compare/zoom UI. Same determinism, changed-bytes-only writes and stale
 * cleanup rules as `renderThumbnails`, applied to the `thumbnails/large/` set
 * (foreign files inside it are left untouched; the 320 px set is not touched).
 * `buildDeck({ thumbnailsLarge: true })` calls it; the default is opt-in.
 */
export async function renderLargeThumbnails(
  engine: Pick<RenderEngine, 'screenshot'>,
  compiled: ThumbnailSource,
  options: ThumbnailOptions = {},
): Promise<ThumbnailResult> {
  const root = resolve(options.root ?? compiled.root);
  const width = options.width ?? THUMBNAIL_LARGE_WIDTH;
  return renderThumbnailSet(engine, compiled, root, width, THUMBNAILS_LARGE_DIR, thumbnailLargePath);
}
