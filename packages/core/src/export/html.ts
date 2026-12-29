/**
 * HTML export pieces (SPEC §8, §9; ADR-06; SPIKE-04):
 *
 * - `assets/theme.css` — one stylesheet with the layers in a fixed order:
 *   fonts (`@font-face` → `assets/fonts/`), KaTeX CSS (woff2 only), `default.tokens.css`,
 *   `base.css`, `layouts.css`, `theme/tokens.css` of the deck, the export-root reset
 *   and **last** the runtime CSS bridge (ADR-06). T1.9: the token layers target
 *   `:root, .reveal, .prs-slide` (so `html`/`body` see `--prs-color-bg` too), and the
 *   export layer keeps the page background against reveal.css `.reveal-viewport`.
 *   The reset keeps `--prs-*` on `.reveal.prs-slide` (ADR-06 §4) while letting the
 *   reveal container fill the viewport: the fixed 1920×1080 box belongs to the
 *   sections (`.prs-slide` in `base.css`), not to `.reveal`, otherwise reveal.js
 *   would not scale the canvas to the screen.
 * - `assets/fonts/` — the same faces the engine uses for static renders: Inter variable
 *   (latin, latin-ext, cyrillic, cyrillic-ext), JetBrains Mono 400/700 (latin,
 *   cyrillic), KaTeX woff2 (all 20 faces referenced by `katex.min.css`).
 * - `assets/img/` — deck images and CSS `url(../assets/…)` assets referenced by
 *   compiled slides, copied with their structure relative to `<deck>/assets/`;
 *   `<img src>` and CSS `url()` in `<style>`/`style=` of the reveal markup are
 *   rewritten to `assets/img/…` (the compiled body keeps the deck-relative forms;
 *   T1.6b п.1).
 * - `<slug>.html` — a standalone document with relative links only, sections from
 *   `compiled.slides[].revealHtml`, then reveal.js, notes plugin and `runtime.js`.
 *
 * @module export/html
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';

import type { CompiledDeck, CompiledSlide } from '../compile.js';
import { escapeAttr, escapeHtml, resolveImageFile } from '../content.js';
import { encodeCssUrlTarget } from '../css-url.js';
import type { LoadedDeck } from '../deck.js';
import { PresentationError } from '../errors.js';
import { collectFontFaces, resolvePackageDir, type FontFace } from '../engine/measure-page.js';
import { loadBaseCss, loadDefaultTokensCss, loadLayoutsCss, normalizeTokensCss } from '../theme.js';
import { assetPathFromSrc } from '../validate.js';
import { findHtmlCssUrls, type ExportTextMatch } from './check.js';

/** Directory (relative to the deck root) that holds exports — `export/<slug>/`. */
export const EXPORT_DIR = 'export';

/** `assets/theme.css` target (relative to the export dir). */
export const THEME_CSS_TARGET = 'assets/theme.css';

/** `assets/fonts/` target directory. */
export const FONTS_DIR = 'assets/fonts';

/** `assets/img/` target directory. */
export const IMAGES_DIR = 'assets/img';

function toPosix(path: string): string {
  return path.split('\\').join('/');
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

export interface ExportFontFile {
  /** Target path relative to the export dir, POSIX (`assets/fonts/<basename>`). */
  readonly target: string;
  /** Absolute source path in `node_modules`. */
  readonly source: string;
  readonly bytes: number;
}

export interface FontBundle {
  /** `@font-face` CSS with paths relative to `assets/theme.css` (`fonts/<basename>`). */
  readonly css: string;
  readonly files: readonly ExportFontFile[];
}

/**
 * Font faces to bundle: the engine's set by default (Inter variable, JetBrains Mono
 * 400/700, KaTeX woff2 — see `collectFontFaces()`), or the explicitly passed faces.
 */
export function planFonts(
  faces: readonly FontFace[] | undefined = collectFontFaces(),
  extraCss = '',
): FontBundle {
  const files: ExportFontFile[] = [];
  const seen = new Map<string, string>();
  const rules: string[] = [];
  for (const face of faces) {
    if (!existsSync(face.file)) {
      throw new PresentationError({
        code: 'E304',
        message: `Шрифт не найден: ${face.file} (${face.family} ${face.weight})`,
        details: { family: face.family, weight: face.weight, file: face.file },
      });
    }
    const name = basename(face.file);
    const previous = seen.get(name);
    if (previous !== undefined && previous !== face.file) {
      throw new PresentationError({
        code: 'E302',
        message: `Конфликт имён шрифтов в assets/fonts: «${name}» из двух разных файлов`,
        details: { name, first: previous, second: face.file },
      });
    }
    seen.set(name, face.file);
    const target = `${FONTS_DIR}/${name}`;
    if (!files.some((file) => file.target === target)) {
      files.push({ target, source: face.file, bytes: statSync(face.file).size });
    }
    const format = name.endsWith('.woff2') ? 'woff2' : name.endsWith('.woff') ? 'woff' : 'truetype';
    rules.push(
      `@font-face{font-family:${JSON.stringify(face.family)};font-style:${face.style};font-weight:${face.weight};font-display:block;src:url("fonts/${name}") format("${format}")}`,
    );
  }
  const extra = extraCss.trim();
  if (extra !== '') rules.push(extra);
  return { css: `${rules.join('\n')}\n`, files };
}

/**
 * KaTeX CSS (`katex.min.css`) with only the woff2 alternatives left in every
 * `@font-face` (woff/ttf are not copied — 20 woff2 files are) and `url(fonts/…)`
 * rewritten to `url(${fontsUrl}/…)` (relative to `assets/theme.css`: `fonts/…`).
 */
export function exportKatexCss(fontsUrl = 'fonts'): string {
  const raw = readFileSync(join(resolvePackageDir('katex'), 'dist', 'katex.min.css'), 'utf8');
  const woff2Only = raw.replace(/@font-face\{[^}]*\}/g, (block) =>
    block.replace(/src:([^;}]+)/, (_match, sources: string) => {
      const kept = sources.split(',').filter((part) => /\.woff2\)/i.test(part));
      return `src:${kept.join(',')}`;
    }),
  );
  const base = fontsUrl.replace(/\/+$/, '');
  return woff2Only.replace(/url\(fonts\//g, `url(${base}/`);
}

// ---------------------------------------------------------------------------
// Theme CSS
// ---------------------------------------------------------------------------

/**
 * `.reveal.prs-slide` carries the ADR-06 tokens (and the base typography), but the
 * viewport-filling box is reveal's: reveal.js computes its scale from `.reveal`'s
 * size. Sections keep the fixed 1920×1080 canvas from `base.css` + the bridge.
 *
 * T1.9 (d): reveal.css puts `.reveal-viewport { background-color: #fff }` (0,1,0)
 * on `<body>`; the runtime bridge's `html, body { background: var(--prs-color-bg) }`
 * (0,0,1) loses to it. The export layer adds `html, body.reveal-viewport` (0,1,1)
 * after reveal.css; the tokens are also on `:root` (see `EXPORT_TOKEN_SELECTOR`).
 */
export const EXPORT_ROOT_CSS = `/* Export root: tokens are on :root, .reveal and .prs-slide (Layers 3/6); the reveal container fills the viewport. */
.reveal.prs-slide {
  width: 100%;
  height: 100%;
  padding: 0;
}

/* Page background: reveal.css sets \`.reveal-viewport { background-color: #fff }\` (0,1,0)
   on <body>; this rule (0,1,1) keeps the deck's --prs-color-bg for the whole page. */
html,
body.reveal-viewport {
  background: var(--prs-color-bg);
}
`;

/**
 * Selector of the token blocks in `assets/theme.css`: tokens are needed on `:root`
 * (the page background in `EXPORT_ROOT_CSS`), on `.reveal` (the export container)
 * and on `.prs-slide` (sections, ADR-06).
 */
export const EXPORT_TOKEN_SELECTOR = ':root, .reveal, .prs-slide';

/** Skips CSS whitespace and `/* … *\/` comments (trivia between selector and `{`). */
function skipCssTrivia(css: string, from: number): number {
  let j = from;
  while (j < css.length) {
    if (/\s/.test(css[j] ?? '')) {
      j += 1;
      continue;
    }
    if (css[j] === '/' && css[j + 1] === '*') {
      const end = css.indexOf('*/', j + 2);
      j = end === -1 ? css.length : end + 2;
      continue;
    }
    break;
  }
  return j;
}

/**
 * Widens the token selectors of an export theme layer to `EXPORT_TOKEN_SELECTOR`.
 * The single normalizer is `normalizeTokensCss` (theme.ts): it turns `:root` —
 * including `/* c *\/:root` without whitespace — into `.prs-slide`; then every
 * `.prs-slide {` block (the default bundle and the deck overrides alike) is expanded.
 * Whitespace and comments between the selector and `{` are trivia and are kept
 * (T1.11 M1): `.prs-slide /* c *\/ {` → `:root, .reveal, .prs-slide /* c *\/ {`.
 * Only `buildThemeCss` uses this: `default.tokens.css` and `renderStatic` keep
 * `.prs-slide`, so static renders and golden snapshots are unchanged.
 */
function exportTokenBlocks(css: string): string {
  const normalized = normalizeTokensCss(css);
  let out = '';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === '/' && normalized[i + 1] === '*') {
      const end = normalized.indexOf('*/', i + 2);
      const stop = end === -1 ? normalized.length : end + 2;
      out += normalized.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < normalized.length) {
        if (normalized[j] === '\\') {
          j += 2;
          continue;
        }
        if (normalized[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += normalized.slice(i, j);
      i = j;
      continue;
    }
    if (
      normalized.startsWith('.prs-slide', i) &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(normalized[i - 1] ?? ''))
    ) {
      const after = skipCssTrivia(normalized, i + '.prs-slide'.length);
      if (normalized[after] === '{') {
        out += `${EXPORT_TOKEN_SELECTOR}${normalized.slice(i + '.prs-slide'.length, after)}`;
        i = after;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

export interface ThemeCssInput {
  /** `@font-face` layer from `planFonts()` (must come first). */
  readonly fontsCss: string;
  /** Output of `runtimeCss()` from `@prs/runtime` — appended **last** (ADR-06). */
  readonly runtimeCss: string;
  /** Raw `theme/tokens.css` of the deck (optional). */
  readonly deckTokensCss?: string | undefined;
  /**
   * Include the KaTeX stylesheet (default `true`). Kept for direct callers of
   * `buildThemeCss`; `exportDeck` always bundles the full 20-face KaTeX set and therefore
   * always includes the stylesheet (T1.6b п.4), even with custom `fonts.faces`.
   */
  readonly includeKatex?: boolean | undefined;
}

/**
 * Composes `assets/theme.css`. Layer order is part of the contract:
 * fonts → KaTeX → default tokens → base → layouts → deck tokens → export root →
 * runtime CSS bridge (the last layer).
 */
export function buildThemeCss(input: ThemeCssInput): string {
  const deckTokens = input.deckTokensCss?.trim() ?? '';
  const layers: string[] = [`/* Layer 1: fonts (@font-face → assets/fonts/). */\n${input.fontsCss.trim()}`];
  if (input.includeKatex !== false) {
    layers.push(`/* Layer 2: KaTeX CSS (woff2 only, fonts → assets/fonts/). */\n${exportKatexCss('fonts').trim()}`);
  }
  layers.push(
    `/* Layer 3: default.tokens.css (ADR-06 bundle "default"; tokens also on :root/.reveal for the page background). */\n${exportTokenBlocks(loadDefaultTokensCss()).trim()}`,
    `/* Layer 4: base.css. */\n${loadBaseCss().trim()}`,
    `/* Layer 5: layouts.css. */\n${loadLayoutsCss().trim()}`,
  );
  if (deckTokens !== '') {
    layers.push(`/* Layer 6: theme/tokens.css of the deck (overrides, after layouts). */\n${exportTokenBlocks(deckTokens)}`);
  }
  layers.push(`/* Layer 7: export root reset. */\n${EXPORT_ROOT_CSS.trim()}`);
  layers.push(`/* Layer 8 (last): runtime.css bridge. */\n${input.runtimeCss.trim()}`);
  return `${layers.join('\n\n')}\n`;
}

// ---------------------------------------------------------------------------
// Images
// ---------------------------------------------------------------------------

export interface ExportImageFile {
  /** Target path relative to the export dir, POSIX (`assets/img/<rel>`). */
  readonly target: string;
  readonly source: string;
  readonly bytes: number;
}

export interface ImagePlan {
  readonly files: readonly ExportImageFile[];
  /** Absolute image file → target path relative to the export dir. */
  readonly targets: ReadonlyMap<string, string>;
}

/**
 * Files referenced by compiled slides (unique by absolute file), preserving the
 * structure relative to `<deck>/assets/`. Two sources (T1.6b п.1):
 * - `<img src>` of compiled slides (`CompiledSlide.images`);
 * - CSS `url(...)` in the resource positions of the compiled reveal markup — slide
 *   `<style>` blocks and inline `style="…"` attributes. Only deck asset targets
 *   (`../assets/<file>`, the form the validator allows in `<style>`) are collected;
 *   any other URL is left untouched for `checkExport` (external/absolute/missing →
 *   E301). A CSS url pointing at a missing asset is still mapped to `assets/img/<rel>`
 *   but nothing is copied for it, so the post-build check reports `missing-ref` → E301.
 *
 * `<img>` files outside `assets/` cannot be exported into `assets/img/` — E302.
 */
export function planImages(deck: LoadedDeck, compiled: CompiledDeck): ImagePlan {
  const assetsDir = resolve(deck.root, 'assets');
  const targets = new Map<string, string>();
  const files: ExportImageFile[] = [];
  for (const slide of compiled.slides) {
    for (const image of slide.images) {
      const source = resolve(image.file);
      if (targets.has(source)) continue;
      const rel = toPosix(relative(assetsDir, source));
      if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
        throw new PresentationError({
          code: 'E302',
          message: `Изображение «${image.src}» (${image.file}) лежит вне assets/ деки — экспортировать его в assets/img/ нельзя`,
          details: { src: image.src, file: image.file },
        });
      }
      if (!existsSync(source) || !statSync(source).isFile()) {
        throw new PresentationError({
          code: 'E304',
          message: `Файл изображения не найден: ${source} (src="${image.src}")`,
          details: { src: image.src, file: source },
        });
      }
      const target = `${IMAGES_DIR}/${rel}`;
      targets.set(source, target);
      files.push({ target, source, bytes: statSync(source).size });
    }
    for (const url of findHtmlCssUrls(slide.revealHtml ?? '')) {
      const assetPath = assetPathFromSrc(url.value);
      if (assetPath === null) continue;
      const source = resolve(deck.root, ...assetPath.split('/'));
      if (targets.has(source)) continue;
      const target = `${IMAGES_DIR}/${assetPath.slice('assets/'.length)}`;
      targets.set(source, target);
      if (existsSync(source) && statSync(source).isFile()) {
        files.push({ target, source, bytes: statSync(source).size });
      }
    }
  }
  return { files, targets };
}

const IMG_TAG_RE = /<img\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const SRC_ATTR_RE = /(?<![\w:-])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

/**
 * Export target as a CSS `url(...)` value / `src` attribute value: every path
 * segment is percent-encoded (`encodeCssUrlTarget`), so `#`, `?`, `%`, spaces and
 * quotes survive both `url()` and `src` (T1.11 M7: `a#b.svg` → `a%23b.svg`;
 * `checkExport` decodes the reference and finds the file on disk).
 */
const CSS_URL_AT_RE = /^url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/i;

/** Span of the URL value inside the `url(...)` occurrence that starts at `url.index`. */
function cssUrlValueSpan(text: string, url: ExportTextMatch): { start: number; end: number } | undefined {
  // T1.10 M3: a string argument of an image function (`image-set("…" 1x)`, `image("…")`,
  // `cross-fade("…", …)`) is reported with `index` at its first value character inside
  // the quotes, so the value span is the value itself.
  if (url.index + url.value.length <= text.length && text.slice(url.index, url.index + url.value.length) === url.value) {
    return { start: url.index, end: url.index + url.value.length };
  }
  const raw = CSS_URL_AT_RE.exec(text.slice(url.index));
  if (raw === null) return undefined;
  if ((raw[1] ?? raw[2] ?? raw[3] ?? '') !== url.value) return undefined;
  let p = raw[0].indexOf('(') + 1;
  while (p < raw[0].length && /\s/.test(raw[0][p] ?? '')) p += 1;
  if (raw[0][p] === '"' || raw[0][p] === "'") p += 1;
  return { start: url.index + p, end: url.index + p + url.value.length };
}

function cssUrlTarget(target: string): string {
  return encodeCssUrlTarget(target);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * Rewrites deck asset references of the reveal markup to their export targets:
 * - `src` of `<img>` tags from the deck-relative form (`pic.png`, `assets/pic.png`)
 *   to `assets/img/pic.png` (path segments percent-encoded, T1.11 M7);
 * - CSS `url(...)` values inside `<style>` blocks and inline `style="…"` attributes
 *   from `../assets/<file>` to `assets/img/<file>` (T1.6b п.1). The shared CSS
 *   scanner (css-url.ts) is case-insensitive and decodes CSS escapes (T1.11 M2):
 *   `URL(../assets/bg.svg)`, `Url(...)` and `u\72l(...)` are rewritten too.
 *
 * Unknown sources are left untouched (the post-build check reports them — T1.9: an
 * external `src="https://…"` or a non-asset CSS URL survives here and `checkExport`
 * reports it as `external-url` / `invalid-ref` / `missing-ref` with a position, which
 * `exportDeck` turns into `E301`).
 */
export function rewriteImageSources(
  html: string,
  deckRoot: string,
  targets: ReadonlyMap<string, string>,
): string {
  const rewritten = html.replace(IMG_TAG_RE, (tag) =>
    tag.replace(SRC_ATTR_RE, (match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      const raw = dq ?? sq ?? bare ?? '';
      let source: string;
      try {
        source = resolve(resolveImageFile(deckRoot, decodeEntities(raw)));
      } catch {
        // Not a deck asset: leave as authored, the post-build check (E301) reports it.
        return match;
      }
      const target = targets.get(source);
      if (target === undefined) return match;
      return `src="${escapeAttr(cssUrlTarget(target))}"`;
    }),
  );
  const replacements: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  for (const url of findHtmlCssUrls(rewritten)) {
    let source: string;
    try {
      source = resolve(resolveImageFile(deckRoot, url.value));
    } catch {
      // Not a deck asset: leave as authored, the post-build check (E301) reports it.
      continue;
    }
    const target = targets.get(source);
    if (target === undefined) continue;
    // T1.11 M2: `url()` entries carry exact raw value spans (escaped `u\72l(` included);
    // T1.10 M3: string arguments of image functions (`image-set("…" 1x)`) have no raw
    // span — `cssUrlValueSpan` reports the value itself at `url.index`.
    const span =
      url.valueStart !== undefined && url.valueEnd !== undefined
        ? { start: url.valueStart, end: url.valueEnd }
        : cssUrlValueSpan(rewritten, url);
    if (span === undefined) continue;
    replacements.push({ ...span, text: cssUrlTarget(target) });
  }
  let out = rewritten;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, replacement.start) + replacement.text + out.slice(replacement.end);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Document
// ---------------------------------------------------------------------------

export interface ExportHtmlInput {
  readonly title: string;
  /** `revealHtml` of every compiled slide (already image-rewritten), in order. */
  readonly sections: readonly string[];
  /** `<html lang>`; default `ru`. */
  readonly lang?: string | undefined;
}

/** `export/<slug>/<slug>.html`: relative links only, no CDN, no inline runtime config. */
export function renderExportHtml(input: ExportHtmlInput): string {
  const lang = input.lang ?? 'ru';
  const sections = input.sections.map((section) => section.trimEnd()).join('\n');
  return [
    '<!doctype html>',
    `<html lang="${escapeAttr(lang)}">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(input.title)}</title>`,
    '<link rel="stylesheet" href="assets/reveal/reset.css">',
    '<link rel="stylesheet" href="assets/reveal/reveal.css">',
    '<link rel="stylesheet" href="assets/theme.css">',
    '</head>',
    '<body>',
    '<div class="reveal prs-slide">',
    '<div class="slides">',
    sections,
    '</div>',
    '</div>',
    '<script src="assets/reveal/reveal.js"></script>',
    '<script src="assets/reveal/plugin/notes.js"></script>',
    '<script src="assets/runtime.js"></script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

/** `revealHtml` of a compiled slide; throws when the slide failed to compile. */
export function revealSectionOf(slide: CompiledSlide): string {
  if (slide.revealHtml === undefined) {
    throw new PresentationError({
      code: 'E302',
      message: `Слайд «${slide.slide.id}» не имеет reveal-разметки (ошибка компиляции)`,
      details: { slideId: slide.slide.id },
    });
  }
  return slide.revealHtml;
}
