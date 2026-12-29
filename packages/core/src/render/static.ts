/**
 * `render('static')` — autonomous HTML of one slide (SPEC §6): the layer order of
 * ADR-06 §4 is fixed — `default.tokens.css` → `base.css` → `layouts.css` →
 * (KaTeX CSS) → `tokens.css` of the deck **last** → `<style>` of a `free` slide.
 * Fonts come through `fontsBaseUrl` (`file://` for Playwright, a plugin route for
 * the canvas); without it the engine injects its own `@font-face` set.
 *
 * Images: the compiled body keeps the deck-relative `img src` (`../assets/…`).
 * `assetsBaseUrl` rewrites it for the target — absolute `file://…/assets` for the
 * engine (measurements/thumbnails/PDF, B3) or a relative `../assets` for
 * `build/slides/*.static.html`; without it the body is rendered as is. The same
 * rewrite applies to CSS `url(../assets/…)` in the slide `<style>` layer and in
 * inline `style="…"` attributes (T1.11 M3), using the shared case-insensitive,
 * escape-decoding scanner (T1.11 M2): the engine/PDF/thumbnails see the assets,
 * `buildHtml` keeps `../assets/`.
 *
 * `deckTokens` is normalized (`:root { … }` → `.prs-slide { … }`) before it is
 * put last in the cascade (M1), so a deck `:root` override wins over the bundle's
 * own `.prs-slide` rule in the browser exactly as it does in `resolveTokens`.
 *
 * @module render/static
 */

import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { LoadedSlide } from '../deck.js';
import { escapeAttr, escapeHtml } from '../content.js';
import { encodeCssUrlTarget, scanCssUrls } from '../css-url.js';
import { collectFontFaces, resolvePackageDir } from '../engine/measure-page.js';
import { findCssImageUrlStrings, findHtmlCssUrls } from '../export/check.js';
import { loadBaseCss, loadDefaultTokensCss, loadLayoutsCss, normalizeTokensCss } from '../theme.js';
import { assetPathFromSrc } from '../validate.js';

export interface RenderOptions {
  /** CSS of the theme bundle (default: `default.tokens.css`). */
  readonly tokens?: string | undefined;
  /** `theme/tokens.css` of the deck — overrides, applied last. */
  readonly deckTokens?: string | undefined;
  /** `<style>` of a `free` slide; default: the slide's top-level `<style>` elements. */
  readonly style?: string | undefined;
  /**
   * Base URL of a flat directory with the theme fonts (Inter, JetBrains Mono, KaTeX —
   * the file names of `collectFontFaces()` / `katex/dist/fonts`). Absent → no
   * `@font-face` for Inter/JetBrains Mono (the engine adds its own) and KaTeX CSS
   * points at `katex/dist/fonts` of `node_modules` by `file://`.
   */
  readonly fontsBaseUrl?: string | undefined;
  /**
   * Base URL of the deck's `assets/` directory for `img src` rewriting
   * (analogous to `fontsBaseUrl`): `file:///…/assets` for the engine,
   * `../assets` for `build/slides/*.static.html`. Absent → `src` stays as
   * authored (deck-relative `../assets/…`).
   */
  readonly assetsBaseUrl?: string | undefined;
}

export const STATIC_STYLE_IDS = {
  fonts: 'prs-fonts',
  tokens: 'prs-tokens',
  base: 'prs-base',
  layouts: 'prs-layouts',
  katex: 'prs-katex',
  deckTokens: 'prs-deck-tokens',
  style: 'prs-slide-style',
} as const;

function styleTag(id: string, css: string): string {
  return `<style id="${id}">\n${css.trim()}\n</style>`;
}

/** `@font-face` for every font of the theme (Inter, JetBrains Mono, KaTeX) from a flat directory. */
export function fontFacesCss(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return collectFontFaces()
    .map(
      (face) =>
        `@font-face{font-family:"${face.family}";font-style:${face.style};font-weight:${face.weight};font-display:block;src:url("${base}/${basename(face.file)}") format("woff2")}`,
    )
    .join('\n');
}

/**
 * KaTeX CSS with `url(fonts/…)` rewritten to `${fontsUrl}/…`. Only the woff2
 * source is kept: the engine and `build/` ship woff2 faces (`collectFontFaces`),
 * and dropping the woff/ttf fallbacks removes absolute URLs that would not exist
 * next to a built slide (M4: no `file://`, no dangling refs).
 */
export function katexCss(fontsUrl: string): string {
  const css = readFileSync(join(resolvePackageDir('katex'), 'dist', 'katex.min.css'), 'utf8');
  const woff2Only = css.replace(/,\s*url\(fonts\/[^)]+\.(?:woff|ttf)\)\s*format\("(?:woff|truetype)"\)/g, '');
  return woff2Only.replace(/url\(fonts\//g, `url(${fontsUrl.replace(/\/+$/, '')}/`);
}

/** `@font-face` `<style>`; empty string when `fontsBaseUrl` is not given (the engine adds its own). */
export function fontsStyle(fontsBaseUrl: string | undefined): string {
  return fontsBaseUrl ? styleTag(STATIC_STYLE_IDS.fonts, fontFacesCss(fontsBaseUrl)) : '';
}

/** KaTeX CSS `<style>`; empty string when the slide has no formulas. */
export function katexStyle(hasMath: boolean, fontsBaseUrl: string | undefined): string {
  if (!hasMath) return '';
  const katexFonts = fontsBaseUrl ?? pathToFileURL(join(resolvePackageDir('katex'), 'dist', 'fonts')).href;
  return styleTag(STATIC_STYLE_IDS.katex, katexCss(katexFonts));
}

const IMG_TAG_RE = /<img\b(?:"[^"]*"|'[^']*'|[^>"'])*>/gi;
const SRC_ATTR_RE = /(?<![\w:-])src\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

function decodeSrcEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * URL of a deck image for the given assets base: `../assets/pic%20one.png` +
 * `file:///deck/assets` → `file:///deck/assets/pic%20one.png`; the same image +
 * `../assets` → `../assets/pic%20one.png`. `undefined` when `src` is not a T1.2
 * asset path (such a slide never compiles, so this only affects foreign HTML).
 */
export function staticImageUrl(src: string, assetsBaseUrl: string): string | undefined {
  const assetPath = assetPathFromSrc(decodeSrcEntities(src));
  if (assetPath === null) return undefined;
  const rel = assetPath.slice('assets/'.length);
  const encoded = encodeCssUrlTarget(rel);
  return `${assetsBaseUrl.replace(/\/+$/, '')}/${encoded}`;
}

/**
 * Rewrites `url(../assets/<file>)` values of a CSS text (the slide `<style>` layer)
 * to `assetsBaseUrl`, exactly like `<img src>` (T1.11 M3). `URL(…)`/`u\72l(…)` are
 * found by the shared scanner; non-asset URLs (`#id`, `data:`, external) stay as is.
 */
export function rewriteStaticCssUrls(css: string, assetsBaseUrl: string): string {
  const replacements: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  for (const url of scanCssUrls(css)) {
    const target = staticImageUrl(url.value, assetsBaseUrl);
    if (target === undefined) continue;
    replacements.push({ start: url.valueStart, end: url.valueEnd, text: target });
  }
  // T1.10 M3: string arguments of CSS image functions (`image-set("…" 1x)`) are URL
  // targets too; `index` points at the value inside the quotes.
  for (const url of findCssImageUrlStrings(css)) {
    const target = staticImageUrl(url.value, assetsBaseUrl);
    if (target === undefined) continue;
    replacements.push({ start: url.index, end: url.index + url.value.length, text: target });
  }
  let out = css;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, replacement.start) + replacement.text + out.slice(replacement.end);
  }
  return out;
}

/**
 * Rewrites deck asset references of a rendered body to `assetsBaseUrl` (B3/M4):
 * `src` of every `<img>` and CSS `url(../assets/…)` inside inline `style="…"`
 * attributes (T1.11 M3).
 */
export function rewriteStaticImageSources(html: string, assetsBaseUrl: string): string {
  const withImages = html.replace(IMG_TAG_RE, (tag) =>
    tag.replace(SRC_ATTR_RE, (match, dq: string | undefined, sq: string | undefined, bare: string | undefined) => {
      const raw = dq ?? sq ?? bare ?? '';
      const url = staticImageUrl(raw, assetsBaseUrl);
      if (url === undefined) return match;
      return `src="${escapeAttr(url)}"`;
    }),
  );
  const replacements: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  for (const url of findHtmlCssUrls(withImages)) {
    const target = staticImageUrl(url.value, assetsBaseUrl);
    if (target === undefined) continue;
    const span =
      url.valueStart !== undefined && url.valueEnd !== undefined
        ? { start: url.valueStart, end: url.valueEnd }
        : { start: url.index, end: url.index + url.value.length };
    replacements.push({ ...span, text: target });
  }
  let out = withImages;
  for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, replacement.start) + replacement.text + out.slice(replacement.end);
  }
  return out;
}

/** Slide `<style>`: explicit option, then the slide's own top-level `<style>` elements. */
export function slideStyle(slide: LoadedSlide, style: RenderOptions['style']): string {
  if (style !== undefined) return style;
  return slide.parsed.styles
    .filter((s) => s.depth === 0)
    .map((s) => s.cssText)
    .join('\n');
}

/** `<head>` contents: style layers in the ADR-06 order (empty layers are omitted). */
export function staticHead(slide: LoadedSlide, hasMath: boolean, options: RenderOptions): string[] {
  const deckTokens = options.deckTokens?.trim();
  const style = slideStyle(slide, options.style);
  const assetsBaseUrl = options.assetsBaseUrl?.trim();
  const styleCss = assetsBaseUrl !== undefined && assetsBaseUrl !== '' ? rewriteStaticCssUrls(style, assetsBaseUrl) : style;
  return [
    fontsStyle(options.fontsBaseUrl),
    styleTag(STATIC_STYLE_IDS.tokens, options.tokens ?? loadDefaultTokensCss()),
    styleTag(STATIC_STYLE_IDS.base, loadBaseCss()),
    styleTag(STATIC_STYLE_IDS.layouts, loadLayoutsCss()),
    katexStyle(hasMath, options.fontsBaseUrl),
    deckTokens ? styleTag(STATIC_STYLE_IDS.deckTokens, normalizeTokensCss(deckTokens)) : '',
    styleCss.trim() !== '' ? styleTag(STATIC_STYLE_IDS.style, styleCss) : '',
  ].filter((s) => s !== '');
}

/**
 * Autonomous HTML of a slide. `body` is the transformed body (see `transformSlide`);
 * it is put inside `<div class="prs-slide" data-slide-id data-layout>` as is.
 */
export function renderStatic(slide: LoadedSlide, body: string, options: RenderOptions = {}): string {
  const hasMath = body.includes('class="katex');
  const assetsBaseUrl = options.assetsBaseUrl?.trim();
  const bodyHtml = assetsBaseUrl !== undefined && assetsBaseUrl !== '' ? rewriteStaticImageSources(body, assetsBaseUrl) : body;
  return [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(slide.title)}</title>`,
    ...staticHead(slide, hasMath, options),
    '</head>',
    '<body>',
    `<div class="prs-slide" data-slide-id="${escapeHtml(slide.id)}" data-layout="${escapeHtml(slide.layout)}" data-index="${slide.index}">`,
    bodyHtml.trim(),
    '</div>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
