/**
 * Content transforms of a slide at compile time (SPEC §4, T1.3). Everything here is
 * deterministic and works on the **source text** through string patches over
 * `sourceRange` — nothing is ever re-serialized (ADR-02 §5). The result is the
 * transformed *body* HTML used by both renders; the slide file itself is untouched.
 *
 *   (a) `<pre><code class="language-xx">` → Shiki `codeToHtml` (inline colours of the
 *       theme `--prs-code-theme`, so it works in Shadow DOM); line count for L011;
 *   (b) `$…$` / `$$…$$` in text nodes of `p li h1–h6 td th figcaption blockquote`
 *       → KaTeX (`throwOnError: false`, `output: 'html'`), `\$` escapes; never inside
 *       `code`/`kbd`/`pre`;
 *   (c) `<pre class="mermaid">` → SVG rendered by `engine.mermaid` (ADR-05:
 *       `deterministicIds`, `securityLevel: 'strict'`, `theme: 'base'` + tokens,
 *       cache `build/mermaid/<sha256>.svg`) inlined into `<figure class="prs-diagram">`;
 *   (d) `img src` → file under `assets/` (T1.2 normalization: `%20`, `?query#hash`,
 *       no escape from `assets/`), natural size via the engine, distortion metric
 *       for L008; the body keeps the authored deck-relative `src` — `renderStatic`
 *       rewrites it for the target (`file://` for the engine, `../assets/…` for
 *       `build/`) via `assetsBaseUrl`;
 *   (e) `<a href>` → `http(s)://` or relative only; external links get
 *       `target="_blank" rel="noopener noreferrer"`.
 *
 * Fragments: `data-fragment="N"` → `class="fragment" data-fragment-index="N"`; in the
 * `steps` layout every **top-level** `[data-slot="steps"]` element is a step and
 * gets `class="fragment" data-fragment-index="0…N-1"` in order. An explicit
 * `data-fragment` on a step is a 1-based ordinal and is normalized into the same
 * 0-based sequence (the catalog templates write `data-fragment="1…N"`); children
 * of steps never get a fragment class.
 *
 * @module content
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Page } from 'playwright';
import katex from 'katex';

import { elementText } from './deck.js';
import type { RenderEngine } from './engine/index.js';
import { resolvePackageDir } from './engine/measure-page.js';
import { PresentationError, locationOfRange } from './errors.js';
import type { ParsedElement, ParsedSlide } from './parser.js';
import type { SourceRange } from './model.js';
import { codeTheme, mermaidTheme, mermaidThemeVariables } from './theme.js';
import { assetPathFromSrc } from './validate.js';

export type ThemeTokens = Readonly<Record<string, string>>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;');
}

const DATA_ATTR_ORDER = ['data-id', 'data-slot', 'data-fragment', 'data-locked'] as const;

export interface AttributeOptions {
  /** Replaces `class` (`fragment` is appended when the element is a fragment). */
  readonly classValue?: string;
  /** Appended to the inline `style`. */
  readonly styleSuffix?: string;
}

/**
 * Serializes an element's attributes for a **replaced** element (`pre` → Shiki
 * `pre` / Mermaid `figure`). Order: `data-id`, `data-slot`, `class`, `style`, then
 * the rest in source order — deterministic.
 */
function serializeAttributes(el: ParsedElement, fragment: number | undefined, options: AttributeOptions = {}): string {
  const parts: string[] = [];
  const push = (name: string, value: string): void => {
    parts.push(value === '' ? name : `${name}="${escapeAttr(value)}"`);
  };
  for (const name of DATA_ATTR_ORDER) {
    const attr = el.attributes[name];
    if (attr) push(name, attr.value);
  }
  const classes = [...(options.classValue ?? el.class ?? '').split(/\s+/).filter(Boolean)];
  if (fragment !== undefined) classes.push('fragment');
  if (classes.length > 0) push('class', classes.join(' '));
  const style = [el.attributes.style?.value ?? '', options.styleSuffix ?? ''].filter((s) => s.trim() !== '').join(';');
  if (style !== '') push('style', style);
  if (fragment !== undefined) push('data-fragment-index', String(fragment));
  for (const name of el.attributeNames) {
    if ((DATA_ATTR_ORDER as readonly string[]).includes(name) || name === 'class' || name === 'style') continue;
    push(name, el.attributes[name]?.value ?? '');
  }
  return parts.map((p) => ` ${p}`).join('');
}

interface BodyEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly order: number;
}

/**
 * String patches over the slide body: replacements by range and insertions as
 * zero-length replacements in one list (B1). Everything is applied in a single
 * pass in **descending** position order, so an edit never moves the offsets of
 * edits still to be applied. At the same `start` a real replacement goes before
 * its zero-length insertions (inserted text ends up before the replacement) and
 * insertions at the same offset are applied in reverse call order, which keeps
 * their joined text in call order. This is what keeps `<style>` removal, Shiki,
 * KaTeX and Mermaid replacements from shifting a later `class="fragment"` /
 * `target rel` insertion into broken HTML.
 */
class BodyPatcher {
  private readonly edits: BodyEdit[] = [];
  private seq = 0;

  replace(range: SourceRange, text: string): void {
    this.edits.push({ start: range.start, end: range.end, text, order: this.seq++ });
  }

  /** Insertions at the same offset are joined in call order. */
  insert(at: number, text: string): void {
    this.edits.push({ start: at, end: at, text, order: this.seq++ });
  }

  /** Applies everything to `source.slice(from)`; offsets are absolute in `source`. */
  apply(source: string, from: number): string {
    let body = source.slice(from);
    const sorted = this.edits
      .filter((edit) => edit.start >= from)
      .sort((a, b) => {
        if (a.start !== b.start) return b.start - a.start;
        if (a.end !== b.end) return b.end - a.end;
        return b.order - a.order;
      });
    for (const edit of sorted) {
      body = body.slice(0, edit.start - from) + edit.text + body.slice(edit.end - from);
    }
    return body;
  }
}

/**
 * Range that removes an attribute together with one run of whitespace: the
 * whitespace before it (so ` href="x" target="_top"` → ` href="x"`), or the
 * whitespace after it when the attribute is glued to the tag name. Never touches
 * the tag name itself (`<a target=…>` keeps its `a`).
 */
function attributeRemovalRange(source: string, attr: { range: SourceRange }): SourceRange {
  let start = attr.range.start;
  let end = attr.range.end;
  if (start > 0 && /\s/.test(source[start - 1] ?? '')) {
    while (start > 0 && /\s/.test(source[start - 1] ?? '')) start -= 1;
  } else {
    while (end < source.length && /\s/.test(source[end] ?? '')) end += 1;
  }
  return { start, end };
}

// ---------------------------------------------------------------------------
// (a) Shiki
// ---------------------------------------------------------------------------

interface HighlighterLike {
  codeToHtml(code: string, options: { lang: string; theme: string }): string;
  getLoadedLanguages(): string[];
  loadLanguage(lang: string): Promise<void>;
}

/** One highlighter per theme per process. */
const highlighters = new Map<string, Promise<HighlighterLike>>();
let bundledLanguages: Record<string, unknown> | undefined;

async function getHighlighter(theme: string): Promise<HighlighterLike> {
  const shiki = await import('shiki');
  bundledLanguages ??= shiki.bundledLanguages as Record<string, unknown>;
  let promise = highlighters.get(theme);
  if (!promise) {
    promise = shiki.createHighlighter({ themes: [theme], langs: [] }) as Promise<HighlighterLike>;
    highlighters.set(theme, promise);
    promise.catch(() => highlighters.delete(theme));
  }
  return promise;
}

export const DEFAULT_CODE_THEME = 'github-light';

export interface HighlightedCode {
  readonly html: string;
  /**
   * Number of logical lines = rendered `<span class="line">` lines without the
   * trailing empty line Shiki emits when the source ends with `\n` (T1.5c).
   * This is the `codeLines` contract for L011 (m5).
   */
  readonly lines: number;
  readonly lang: string;
  /** `false` for an unknown language (escaped plain text). */
  readonly highlighted: boolean;
}

/**
 * `codeLines` contract (T1.5c): logical lines of a highlighted block — the
 * number of rendered `<span class="line">` elements minus the trailing empty
 * line that Shiki (and the plain-text fallback) emit when the source ends with
 * `\n`. `'a\n'` and `'a'` are both 1 line, `'a\n\nb\n'` is 3, a whitespace-only
 * last line without a trailing newline is still a line.
 */
export function countRenderedCodeLines(html: string): number {
  const rendered = (html.match(/<span class="line">/g) ?? []).length;
  if (rendered === 0) return 0;
  // Shiki joins rendered lines with "\n" (the final line is followed by the
  // closing tags, not by "\n"). An empty trailing line contains only tags
  // (`<span class="line"></span>` or `<span class="line"><span></span></span>`).
  const lastChunk = html.split('\n').at(-1) ?? '';
  const lastText = lastChunk.replace(/<[^>]*>/g, '');
  return lastText === '' ? rendered - 1 : rendered;
}

/** Highlights one code block. One highlighter per process; only the languages that occur are loaded. */
export async function highlightCode(code: string, lang: string, themeName = DEFAULT_CODE_THEME): Promise<HighlightedCode> {
  let highlighter: HighlighterLike;
  try {
    highlighter = await getHighlighter(themeName);
  } catch (error) {
    throw new PresentationError({
      code: 'E603',
      message: `Shiki: не удалось загрузить тему «${themeName}»: ${(error as Error).message}`,
      cause: error,
      details: { theme: themeName },
    });
  }
  try {
    if (!(bundledLanguages ?? {})[lang]) {
      // Unknown language: plain text, but the same line contract (`<span class="line">`
      // per rendered line) so `codeLines` stays "number of rendered lines".
      const inner = code
        .split('\n')
        .map((line) => `<span class="line">${escapeHtml(line)}</span>`)
        .join('\n');
      const html = `<pre class="shiki ${escapeAttr(themeName)}"><code class="language-${escapeAttr(lang)}">${inner}</code></pre>`;
      return { html, lines: countRenderedCodeLines(html), lang, highlighted: false };
    }
    if (!highlighter.getLoadedLanguages().includes(lang)) await highlighter.loadLanguage(lang);
    const html = highlighter.codeToHtml(code, { lang, theme: themeName });
    return { html, lines: countRenderedCodeLines(html), lang, highlighted: true };
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    throw new PresentationError({
      code: 'E603',
      message: `Shiki: ошибка подсветки «${lang}»: ${(error as Error).message}`,
      cause: error,
      details: { lang },
    });
  }
}

/** `<pre>` from Shiki output keeping the slide's `data-*`/`class`/`style`. */
function shikiPre(el: ParsedElement, fragment: number | undefined, highlighted: HighlightedCode, themeName: string): string {
  const open = /^<pre([^>]*)>/.exec(highlighted.html);
  const attrs = open?.[1] ?? '';
  const inner = highlighted.html.replace(/^<pre[^>]*>/, '').replace(/<\/pre>$/, '');
  const shikiStyle = /style="([^"]*)"/.exec(attrs)?.[1] ?? '';
  const classes = ['shiki', themeName, ...(el.class ?? '').split(/\s+/).filter(Boolean)];
  // Shiki 4 emits `<code>` without the language class; keep `language-xx` as a hook for the canvas.
  const body = inner.startsWith('<code>')
    ? `<code class="language-${escapeAttr(highlighted.lang)}">${inner.slice('<code>'.length)}`
    : inner;
  return `<pre${serializeAttributes(el, fragment, { classValue: classes.join(' '), styleSuffix: shikiStyle })}>${body}</pre>`;
}

// ---------------------------------------------------------------------------
// (b) KaTeX
// ---------------------------------------------------------------------------

export const MATH_TAGS = new Set(['p', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'td', 'th', 'figcaption', 'blockquote']);
/** Inline tags whose text children are still math-processed inside a `MATH_TAGS` element (mirrored by L018). */
export const MATH_INLINE_TAGS: ReadonlySet<string> = new Set(['span', 'strong', 'em', 'b', 'i', 'a', 'sup', 'sub', 'mark', 'small', 'u', 's']);

/** Index of the closing `$`/`$$`, or `-1`. */
function findClosing(text: string, from: number, display: boolean): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (display) return text[i + 1] === '$' ? i : -1;
      const next = text[i + 1];
      if (next === '$') {
        i += 2;
        continue;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

function katexRender(tex: string, display: boolean, where: { file: string; source: string; range: SourceRange }): string {
  try {
    return katex.renderToString(tex, { displayMode: display, throwOnError: false, output: 'html', strict: 'ignore' });
  } catch (error) {
    // With `throwOnError: false` only non-TeX failures land here.
    throw new PresentationError({
      code: 'E602',
      ...locationOfRange(where.file, where.source, where.range),
      message: `KaTeX не смог отрендерить формулу «${tex}»: ${(error as Error).message}`,
      cause: error,
      details: { tex, display },
    });
  }
}

/**
 * Renders `$…$` / `$$…$$` of one text node. Non-math parts are HTML-escaped
 * (text values are decoded by the parser); `\$` → literal `$`. Unterminated
 * delimiters stay literal text.
 */
export function renderMathText(text: string, where: { file: string; source: string; range: SourceRange }): string {
  let out = '';
  let plain = '';
  const flush = (): void => {
    out += escapeHtml(plain);
    plain = '';
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && text[i + 1] === '$') {
      plain += '$';
      i += 2;
      continue;
    }
    if (ch === '$') {
      const display = text[i + 1] === '$';
      // Currency rule (m6): an inline formula never opens when the `$` is
      // immediately followed by a digit (`$5`, `$10`); `\$` is handled above.
      if (!display && /[0-9]/.test(text[i + 1] ?? '')) {
        plain += '$';
        i += 1;
        continue;
      }
      const open = i + (display ? 2 : 1);
      const close = findClosing(text, open, display);
      if (close === -1 || close === open) {
        plain += display ? '$$' : '$';
        i += display ? 2 : 1;
        continue;
      }
      flush();
      out += katexRender(text.slice(open, close), display, where);
      i = close + (display ? 2 : 1);
      continue;
    }
    plain += ch;
    i += 1;
  }
  flush();
  return out;
}

// ---------------------------------------------------------------------------
// (c) Mermaid
// ---------------------------------------------------------------------------

let mermaidVersion: string | undefined;

export function mermaidPackageVersion(): string {
  if (mermaidVersion === undefined) {
    const pkg = JSON.parse(readFileSync(join(resolvePackageDir('mermaid'), 'package.json'), 'utf8')) as { version?: string };
    mermaidVersion = pkg.version ?? 'unknown';
  }
  return mermaidVersion;
}

export interface MermaidConfig {
  readonly theme: string;
  readonly themeVariables: Record<string, string>;
  readonly deterministicIDSeed: string;
}

/**
 * Fixed part of the Mermaid config (ADR-05 §3); `startOnLoad`/`securityLevel`/
 * `deterministicIds` are set by the engine. `deterministicIDSeed` is the constant
 * `'prs'` from ADR-05 §3 (a literal, not derived from the slide/deck: SVG ids are
 * normalized to a placeholder and replaced per slide anyway).
 */
export function buildMermaidConfig(tokens: ThemeTokens): MermaidConfig {
  return {
    theme: mermaidTheme(tokens),
    themeVariables: mermaidThemeVariables(tokens),
    deterministicIDSeed: 'prs',
  };
}

/** Cache key = sha256(source + mermaid version + theme + themeVariables + config). */
export function mermaidCacheKey(source: string, config: MermaidConfig): string {
  return createHash('sha256')
    .update(
      `mermaid@${mermaidPackageVersion()}\n${config.theme}\n${config.deterministicIDSeed}\n${JSON.stringify(config.themeVariables)}\n${source}`,
    )
    .digest('hex');
}

export interface MermaidJob {
  readonly file: string;
  readonly source: string;
  readonly element: ParsedElement;
  readonly diagram: string;
}

export interface MermaidRenderOptions {
  readonly engine?: RenderEngine;
  readonly tokens: ThemeTokens;
  /** `build/mermaid/`; absent → no cache, every diagram is rendered. */
  readonly cacheDir?: string;
}

/** Placeholder id inside cached SVGs (engine ids the render `prs-mermaid-<i>`); replaced per slide. */
export const MERMAID_ID_PLACEHOLDER = 'prs-mermaid-diagram';

export interface MermaidResult {
  /** SVG by element; ids inside are the placeholder. */
  readonly svg: Map<ParsedElement, string>;
  /** Diagrams rendered successfully during this call (cache misses that produced SVG). */
  readonly rendered: number;
  /** Diagrams that could not be parsed/rendered (`errors` has one `E600` per failed diagram). */
  readonly failed: number;
  readonly cached: number;
  readonly cacheKeys: Map<ParsedElement, string>;
  /** `E600` per diagram Mermaid could not parse (good diagrams are still rendered). */
  readonly errors: PresentationError[];
}

/** Renders every diagram of the deck in one page; cache first (ADR-05). */
export async function renderMermaid(jobs: readonly MermaidJob[], options: MermaidRenderOptions): Promise<MermaidResult> {
  const svg = new Map<ParsedElement, string>();
  const cacheKeys = new Map<ParsedElement, string>();
  if (jobs.length === 0) return { svg, rendered: 0, failed: 0, cached: 0, cacheKeys, errors: [] };
  const config = buildMermaidConfig(options.tokens);
  const cacheDir = options.cacheDir;
  if (cacheDir) mkdirSync(cacheDir, { recursive: true });
  const cacheFile = (key: string): string | undefined => (cacheDir ? join(cacheDir, `${key}.svg`) : undefined);

  const missing: MermaidJob[] = [];
  const errors: PresentationError[] = [];
  let cached = 0;
  for (const job of jobs) {
    const key = mermaidCacheKey(job.diagram, config);
    cacheKeys.set(job.element, key);
    const file = cacheFile(key);
    if (file && existsSync(file)) {
      svg.set(job.element, readFileSync(file, 'utf8'));
      cached += 1;
    } else {
      missing.push(job);
    }
  }

  if (missing.length > 0) {
    if (!options.engine) {
      throw mermaidError(missing[0]!, new Error('Mermaid-схема требует движок рендера (Chromium): передайте `engine`'));
    }
    const rendered = new Map<MermaidJob, string>();
    try {
      const svgs = await options.engine.mermaid(
        missing.map((job) => job.diagram),
        { ...config },
      );
      missing.forEach((job, i) => rendered.set(job, normalizeSvg(svgs[i] ?? '', i)));
    } catch {
      // One bad diagram breaks the whole batch: render one by one to keep the good ones.
      for (const job of missing) {
        try {
          const [svg] = await options.engine.mermaid([job.diagram], { ...config });
          rendered.set(job, normalizeSvg(svg ?? '', 0));
        } catch (single) {
          errors.push(mermaidError(job, single));
        }
      }
    }
    let renderedCount = 0;
    for (const job of missing) {
      const raw = rendered.get(job);
      if (raw === undefined) continue;
      const normalized = raw;
      svg.set(job.element, normalized);
      renderedCount += 1;
      const file = cacheFile(cacheKeys.get(job.element) ?? '');
      if (file) writeFileSync(file, normalized, 'utf8');
    }
    return { svg, rendered: renderedCount, failed: missing.length - renderedCount, cached, cacheKeys, errors };
  }
  return { svg, rendered: 0, failed: 0, cached, cacheKeys, errors };
}

/** The engine ids the render `prs-mermaid-<i>`: swap for a placeholder independent of batch position. */
function normalizeSvg(svg: string, index: number): string {
  return svg.replaceAll(`prs-mermaid-${index}`, MERMAID_ID_PLACEHOLDER);
}

function mermaidError(job: MermaidJob, cause: unknown): PresentationError {
  return new PresentationError({
    code: 'E600',
    ...locationOfRange(job.file, job.source, job.element.range),
    message: `Mermaid не смог разобрать схему: ${cause instanceof Error ? cause.message : String(cause)}`,
    cause,
    details: { diagram: job.diagram },
  });
}

/** `<figure class="prs-diagram" …>` with the SVG inlined; ids unique within the slide. */
export function mermaidFigure(el: ParsedElement, fragment: number | undefined, svg: string): string {
  const id = el.id ?? 'diagram';
  const classes = ['prs-diagram', ...(el.class ?? '').split(/\s+/).filter((c) => c !== '' && c !== 'mermaid')];
  return `<figure${serializeAttributes(el, fragment, { classValue: classes.join(' ') })}>${svg.replaceAll(MERMAID_ID_PLACEHOLDER, `prs-svg-${id}`)}</figure>`;
}

// ---------------------------------------------------------------------------
// (d) Images
// ---------------------------------------------------------------------------

export interface ImageSize {
  readonly width: number;
  readonly height: number;
}

export interface ImageInfo {
  readonly id: string;
  readonly src: string;
  /** Absolute path of the file under `assets/`. */
  readonly file: string;
  /** Declared `width`/`height` attributes (px), if any. */
  readonly declared: { readonly width?: number | undefined; readonly height?: number | undefined };
  readonly natural?: ImageSize | undefined;
  /**
   * Relative distortion of the declared `width`/`height` attributes against the
   * natural aspect ratio — the L008 fallback when no DOM box is measured.
   * With measurements L008 uses the rendered box (and `object-fit`) instead.
   */
  readonly distortion?: number | undefined;
}

export const ASSETS_DIR = 'assets';

/**
 * Resolves an `img src` to the absolute file under `<deckRoot>/assets/` using the
 * T1.2 normalization (`assetPathFromSrc`, m7): the canonical authoring form is
 * `../assets/<file>`; `%20` is decoded, `?query#hash` is ignored, `..` may not
 * escape `assets/` and schemes/absolute paths are rejected. A `src` that is not
 * an asset path is an `E601` error (never a path outside `assets/`).
 */
export function resolveImageFile(deckRoot: string, src: string): string {
  const assetPath = assetPathFromSrc(src);
  if (assetPath === null) {
    throw new PresentationError({
      code: 'E601',
      message: `img: src «${src}» вне assets/: нужен относительный путь вида ../assets/<файл>`,
      details: { src },
    });
  }
  return resolve(deckRoot, ...assetPath.split('/'));
}

export function imageDistortion(declared: ImageInfo['declared'], natural: ImageSize | undefined): number | undefined {
  if (!natural || natural.width === 0 || natural.height === 0) return undefined;
  if (!declared.width || !declared.height) return undefined;
  return Math.abs(declared.width / declared.height / (natural.width / natural.height) - 1);
}

/**
 * `object-fit` values that place the bitmap in its box without stretching it
 * (L008, T1.5c): `contain`/`cover`/`scale-down`/`none`. Only `fill` (the CSS
 * default, also returned for an absent declaration) distorts the rendered box.
 */
export function objectFitPreservesAspect(objectFit: string | undefined): boolean {
  const fit = (objectFit ?? 'fill').trim().toLowerCase();
  return fit === 'contain' || fit === 'cover' || fit === 'scale-down' || fit === 'none';
}

/**
 * Relative distortion of a measured `<img>` box against its natural aspect
 * ratio (L008 measured-box path, T1.5c):
 * `|box.width / box.height / (natural.width / natural.height) − 1|`.
 * `undefined` when the natural size or the box is missing/zero.
 */
export function boxDistortion(box: ImageSize, natural: ImageSize | undefined): number | undefined {
  if (!natural || natural.width === 0 || natural.height === 0) return undefined;
  if (!(box.width > 0) || !(box.height > 0)) return undefined;
  return Math.abs(box.width / box.height / (natural.width / natural.height) - 1);
}

interface PageImage {
  naturalWidth: number;
  naturalHeight: number;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  src: string;
}

/** Runs in the page: `Image` is taken from `globalThis` (no DOM lib in core). */
async function loadImages(list: string[]): Promise<{ src: string; width: number; height: number }[]> {
  const Image = (globalThis as unknown as { Image: new () => PageImage }).Image;
  return Promise.all(
    list.map(
      (src) =>
        new Promise<{ src: string; width: number; height: number }>((done) => {
          const img = new Image();
          img.onload = () => done({ src, width: img.naturalWidth, height: img.naturalHeight });
          img.onerror = () => done({ src, width: 0, height: 0 });
          img.src = src;
        }),
    ),
  );
}

/** Natural sizes of image files through one engine page (`file://`, after `load`). Key: file URL. */
export async function measureImages(engine: RenderEngine, files: readonly string[]): Promise<Map<string, ImageSize>> {
  const sizes = new Map<string, ImageSize>();
  if (files.length === 0) return sizes;
  const urls = files.map((file) => pathToFileURL(file).href);
  const html = `<div class="prs-slide">${urls.map((url) => `<img src="${escapeAttr(url)}" alt="">`).join('\n')}</div>`;
  await engine.withPage(html, async (_measure, page: Page) => {
    for (const item of await page.evaluate(loadImages, urls)) {
      sizes.set(item.src, { width: item.width, height: item.height });
    }
  });
  return sizes;
}

// ---------------------------------------------------------------------------
// (e) Links
// ---------------------------------------------------------------------------

/**
 * URL-parser normalization for the security-relevant parts of an href (B2):
 * the WHATWG parser strips ASCII tab/LF/CR (and we also strip every other C0
 * control, DEL and space — never needed in a scheme or authority) and treats a
 * backslash as `/` in special URLs. So `/\t/evil`, `/\n/evil`, `/\evil` and
 * `\\evil` all become protocol-relative `//evil`, and `ht\ntps://…` becomes an
 * `https://…` URL. Leading/trailing NBSP/BOM are removed by `.trim()` exactly
 * like the sanitizer's `prsCtIsSafeHref` (the two sides keep one semantics).
 */
function normalizeHrefForClassify(href: string): string {
  return href
    .trim()
    .replace(/[\u0000-\u0020\u007f]+/g, '')
    .replace(/\\/g, '/');
}

export function classifyLink(href: string): 'external' | 'relative' | 'unsafe' {
  const value = href.trim();
  const normalized = normalizeHrefForClassify(href);
  if (/^https?:\/\//i.test(normalized)) return 'external';
  // Scheme and protocol-relative checks run on the normalized form; the raw
  // checks are kept as defense in depth (normalization only removes characters
  // and replaces `\` with `/`, so it can only turn more inputs into unsafe).
  if (normalized.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(normalized)) return 'unsafe';
  if (value.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(value)) return 'unsafe';
  return 'relative';
}

// ---------------------------------------------------------------------------
// Slide transform
// ---------------------------------------------------------------------------

export const FRAGMENT_LAYOUT = 'steps';
export const FRAGMENT_SLOT = 'steps';

export interface SlideTransformInput {
  readonly parsed: ParsedSlide;
  readonly layout: string;
  readonly tokens: ThemeTokens;
  readonly svg: ReadonlyMap<ParsedElement, string>;
  /** Key: file URL of the image (`pathToFileURL(file).href`). */
  readonly imageSizes: ReadonlyMap<string, ImageSize>;
  readonly deckRoot: string;
  /** Remove top-level `<style>` from the body (the render puts it into `<head>`). Default `true`. */
  readonly extractStyles?: boolean;
}

export interface SlideContent {
  /** Transformed body HTML (after the front matter), top-level `<style>` removed. */
  readonly body: string;
  /** Lines of code per element id (L011). */
  readonly codeLines: Record<string, number>;
  readonly images: ImageInfo[];
  readonly hasMath: boolean;
  /** `<style>` texts of the slide in source order (`free` layout). */
  readonly styles: string[];
  /** `steps`: number of steps; other layouts: max explicit `data-fragment` + 1. */
  readonly fragments: number;
}

/**
 * Steps of the `steps` layout: **top-level** elements with `data-slot="steps"`
 * (the catalog `steps.yaml` is the source of truth, B2). Children of a step are
 * content, never steps.
 */
export function stepElements(parsed: ParsedSlide): ParsedElement[] {
  return parsed.nodes.filter(
    (node): node is ParsedElement => node.type === 'element' && node.slot === FRAGMENT_SLOT,
  );
}

/**
 * 0-based fragment indices of the steps (B2). Every step gets a unique index so
 * that the result is always the sequence `0…N-1`:
 * - an explicit `data-fragment` on a step is a **1-based** ordinal
 *   (`data-fragment="2"` → index 1); values outside `1…N` and duplicates fall
 *   back to the next free position;
 * - steps without an explicit value fill the remaining positions in document order.
 * This normalizes the catalog templates (`data-fragment="1…N"`) to 0-based
 * `data-fragment-index` values and never lets an explicit value create gaps.
 */
export function stepFragmentIndices(steps: readonly ParsedElement[]): Map<ParsedElement, number> {
  const result = new Map<ParsedElement, number>();
  const used = new Set<number>();
  for (const step of steps) {
    const raw = step.fragment;
    if (raw === undefined || !Number.isInteger(raw) || raw < 1 || raw > steps.length) continue;
    const index = raw - 1;
    if (used.has(index)) continue;
    used.add(index);
    result.set(step, index);
  }
  let next = 0;
  for (const step of steps) {
    if (result.has(step)) continue;
    while (used.has(next)) next += 1;
    used.add(next);
    result.set(step, next);
    next += 1;
  }
  return result;
}

/**
 * Fragment indices of a slide:
 * - `steps`: only the top-level steps, normalized to `0…N-1`; explicit
 *   `data-fragment` on children (or on the title) is ignored, so children never
 *   get `class="fragment"`;
 * - other layouts: every explicit `data-fragment` as authored (free, etc.).
 */
function collectFragments(parsed: ParsedSlide, layout: string): Map<ParsedElement, number> {
  const fragmentOf = new Map<ParsedElement, number>();
  if (layout === FRAGMENT_LAYOUT) {
    for (const [el, index] of stepFragmentIndices(stepElements(parsed))) fragmentOf.set(el, index);
    return fragmentOf;
  }
  for (const el of parsed.allElements) if (el.fragment !== undefined) fragmentOf.set(el, el.fragment);
  return fragmentOf;
}

export async function transformSlide(input: SlideTransformInput): Promise<SlideContent> {
  const { parsed } = input;
  const extractStyles = input.extractStyles !== false;
  const patcher = new BodyPatcher();
  const codeLines: Record<string, number> = {};
  const images: ImageInfo[] = [];
  let hasMath = false;
  const themeName = codeTheme(input.tokens);

  for (const style of parsed.styles) {
    if (style.depth === 0 && extractStyles) patcher.replace(style.range, '');
  }

  const stepCount = input.layout === FRAGMENT_LAYOUT ? stepElements(parsed).length : 0;
  const fragmentOf = collectFragments(parsed, input.layout);
  // T1.11 M4: a Shiki/Mermaid replacement covers the whole `<pre>` range, so edits
  // computed for descendants would be applied first and then silently overwritten
  // by the replacement. A nested `data-fragment` is transferred to the replacing
  // element (`<pre>`/`<figure>` gets `class="fragment"` + `data-fragment-index`),
  // and descendants are removed from the fragment map — they are not counted as
  // separate steps, so `fragments` stays honest. First nested index wins.
  for (const el of parsed.allElements) {
    if (el.tag !== 'pre') continue;
    const codeEl = el.children.find((child): child is ParsedElement => child.type === 'element' && child.tag === 'code');
    const langClass = codeEl?.class?.split(/\s+/).find((c) => c.startsWith('language-'));
    const replaced =
      (el.kind === 'diagram' && input.svg.has(el)) || (el.kind === 'code' && codeEl !== undefined && langClass !== undefined);
    if (!replaced) continue;
    let firstNested: number | undefined;
    for (const child of parsed.allElements) {
      if (child === el || child.range.start < el.range.start || child.range.end > el.range.end) continue;
      const index = fragmentOf.get(child);
      if (index === undefined) continue;
      if (firstNested === undefined) firstNested = index;
      fragmentOf.delete(child);
    }
    if (firstNested !== undefined && !fragmentOf.has(el)) fragmentOf.set(el, firstNested);
  }
  let fragments = stepCount;
  if (input.layout !== FRAGMENT_LAYOUT) {
    for (const index of fragmentOf.values()) fragments = Math.max(fragments, index + 1);
  }

  for (const el of parsed.allElements) {
    const fragment = fragmentOf.get(el);

    if (el.tag === 'pre' && el.kind === 'diagram') {
      const svg = input.svg.get(el);
      if (svg !== undefined) patcher.replace(el.range, mermaidFigure(el, fragment, svg));
      continue;
    }

    if (el.tag === 'pre' && el.kind === 'code') {
      const codeEl = el.children.find((c): c is ParsedElement => c.type === 'element' && c.tag === 'code');
      const langClass = codeEl?.class?.split(/\s+/).find((c) => c.startsWith('language-'));
      if (codeEl && langClass) {
        const highlighted = await highlightCode(elementText(codeEl), langClass.slice('language-'.length), themeName);
        codeLines[el.id ?? ''] = highlighted.lines;
        patcher.replace(el.range, shikiPre(el, fragment, highlighted, themeName));
        continue;
      }
    }

    if (el.tag === 'img') {
      const srcAttr = el.attributes.src;
      const src = srcAttr?.value ?? '';
      const where = locationOfRange(parsed.file, parsed.source, srcAttr?.range ?? el.range);
      const assetPath = assetPathFromSrc(src);
      if (assetPath === null) {
        throw new PresentationError({
          code: 'E601',
          ...where,
          message: `img: src должен быть относительным путём внутри assets/ (например ../assets/image.png); получено «${src}»`,
          details: { src },
        });
      }
      const file = resolveImageFile(input.deckRoot, src);
      if (!existsSync(file)) {
        throw new PresentationError({
          code: 'E601',
          ...where,
          message: `Не найден файл изображения ${assetPath} (src="${src}")`,
          details: { src, path: file },
        });
      }
      const declared: { width?: number; height?: number } = {};
      const w = el.attributes.width?.value.trim();
      const h = el.attributes.height?.value.trim();
      if (w !== undefined && /^\d+$/.test(w)) declared.width = Number(w);
      if (h !== undefined && /^\d+$/.test(h)) declared.height = Number(h);
      const natural = input.imageSizes.get(pathToFileURL(file).href);
      images.push({ id: el.id ?? '', src, file, declared, natural, distortion: imageDistortion(declared, natural) });
    }

    if (el.tag === 'a') {
      const href = el.attributes.href;
      if (href) {
        const kind = classifyLink(href.value);
        if (kind === 'unsafe') {
          throw new PresentationError({
            code: 'E604',
            ...locationOfRange(parsed.file, parsed.source, href.range),
            message: `Недопустимый href="${href.value}": разрешены только http(s):// и относительные пути`,
            details: { href: href.value },
          });
        }
        if (kind === 'external') {
          for (const name of ['target', 'rel']) {
            const attr = el.attributes[name];
            if (attr) patcher.replace(attributeRemovalRange(parsed.source, attr), '');
          }
          patcher.insert(href.range.end, ` target="_blank" rel="noopener noreferrer"`);
        }
      }
    }

    if (MATH_TAGS.has(el.tag)) {
      const renderChildren = (parent: ParsedElement): void => {
        for (const child of parent.children) {
          if (child.type === 'text') {
            if (!child.value.includes('$')) continue;
            const html = renderMathText(child.value, { file: parsed.file, source: parsed.source, range: child.range });
            // m9: only an actually rendered formula counts — `\$5` and currency
            // `$5 … $10` stay literal text (they differ from the escaped source
            // but contain no KaTeX markup).
            if (html.includes('class="katex')) hasMath = true;
            patcher.replace(child.range, html);
          } else if (child.type === 'element' && MATH_INLINE_TAGS.has(child.tag)) {
            renderChildren(child);
          }
        }
      };
      renderChildren(el);
    }

    if (fragment !== undefined) {
      const classAttr = el.attributes.class;
      if (classAttr) {
        const classes = classAttr.value.split(/\s+/).filter(Boolean);
        if (!classes.includes('fragment')) classes.push('fragment');
        patcher.replace(classAttr.valueRange, escapeAttr(classes.join(' ')));
      } else {
        patcher.insert(el.startTag.start + 1 + el.tag.length, ` class="fragment"`);
      }
      patcher.insert(el.startTag.start + 1 + el.tag.length, ` data-fragment-index="${fragment}"`);
    }
  }

  return {
    body: patcher.apply(parsed.source, parsed.bodyOffset),
    codeLines,
    images,
    hasMath,
    styles: extractStyles ? parsed.styles.filter((s) => s.depth === 0).map((s) => s.cssText) : [],
    fragments,
  };
}
