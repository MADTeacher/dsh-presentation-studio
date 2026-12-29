/**
 * Post-build checks of an export directory (SPEC §8, §17; T1.6 a2; T1.9 п.3):
 *
 * 1. No external resources. An external URL (`http(s)://…` or protocol-relative
 *    `//…`) is a violation **only in a resource position**:
 *    - HTML attributes: `src` (any tag), `href` on a non-navigation tag (`link`,
 *      `script`, `iframe`, `img`, `base`, SVG `use`/`image`, …), every `srcset`
 *      candidate and `url(…)` inside an inline `style="…"` attribute; also
 *      `url(…)` / `@import "…"` of `<style>` blocks and URL literals of inline
 *      `<script>` bodies;
 *    - CSS files: `url(…)` and `@import "…"` only (a URL in a `content` string is
 *      not a request);
 *    - JS files: URL literals outside comments (generated `runtime.js`; vendored
 *      reveal.js files are skipped — see below).
 *    Navigation links (`<a href="https://…">`, `<area href>`) are allowed (SPEC §8).
 *    Plain text and code are **not** violations: `<p>Документация:
 *    https://example.com</p>`, Shiki-highlighted `<pre><code>const u =
 *    "https://api.example.com"</code></pre>` and non-resource attributes are never
 *    scanned — only resource attributes/tags and CSS `url()` are looked at in HTML.
 *    The four reveal.js files under `assets/reveal/` are vendored byte-for-byte
 *    copies: `reveal.js` carries the project URL in its `/*! … *\/` banner (a
 *    comment), while `plugin/notes.js` has URL literals in JS strings. Neither is
 *    a request — the export e2e test asserts every request is `file://`. Such a
 *    file is skipped **only when its SHA-256 matches the pinned hash** from
 *    `@prs/runtime` (`REVEAL_ASSET_SHA256`, T1.6b п.5); a modified or unknown file
 *    under `assets/reveal/` is scanned like any other JS/CSS. Pass an explicit
 *    `skip` list to override that rule: `skip: ['assets/reveal']` skips the directory
 *    by path and `skip: []` scans the vendor files too.
 * 2. Every `src`/`href` attribute of every HTML file points at an existing file inside
 *    the export; every `url(...)` of a scanned CSS file does too (the theme's fonts),
 *    and so does every `url(...)` in a `<style>` block or an inline `style="…"`
 *    attribute of an HTML file (T1.6b п.1).
 *    Fragments (`#…`), `data:`, external navigation links and external resources
 *    (reported by check 1) are not file references.
 * 3. No absolute (`/…`, `C:\…`) or escaping (`../…`) file references.
 *
 * Comments are masked with spaces (newlines preserved), so offsets stay those of the
 * original text and `line`/`column` point at the real position.
 *
 * @module export/check
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';

import { REVEAL_ASSET_SHA256 } from '@prs/runtime';

import { scanCssImports, scanCssUrls } from '../css-url.js';

export type ExportTextKind = 'html' | 'css' | 'js';

export interface ExportTextMatch {
  /** Matched URL (without surrounding quotes/brackets). */
  readonly value: string;
  /** UTF-16 offset in the original text. */
  readonly index: number;
  /** 1-based line. */
  readonly line: number;
  /** 1-based column. */
  readonly column: number;
}

export type ExportViolationKind = 'external-url' | 'missing-ref' | 'invalid-ref';

export interface ExportViolation {
  readonly kind: ExportViolationKind;
  /** File path relative to the export directory (POSIX). */
  readonly file: string;
  /** 1-based line of the offending value. */
  readonly line: number;
  /** 1-based column. */
  readonly column: number;
  /** What exactly is wrong, in Russian (the message is shown to the owner/agent). */
  readonly message: string;
  /** Offending URL or path. */
  readonly value: string;
}

export interface ExportCheckOptions {
  /**
   * Explicit directories (relative to the export dir, POSIX) excluded from the scan.
   * When omitted (default), vendored reveal.js files under `assets/reveal/` are skipped
   * by content — only byte-identical copies matching `REVEAL_ASSET_SHA256` are trusted,
   * modified or unknown files are scanned. Passing `skip` replaces that rule with the
   * explicit list: `skip: ['assets/reveal']` skips the whole vendor directory by path,
   * `skip: []` scans the pinned vendor files too.
   */
  readonly skip?: readonly string[] | undefined;
}

export interface ExportCheckResult {
  readonly ok: boolean;
  readonly violations: readonly ExportViolation[];
  /** Every file scanned for `http(s)://` (relative to the export dir, POSIX, sorted). */
  readonly checked: readonly string[];
  /**
   * Every file that was not scanned: byte-identical pinned reveal.js copies and files
   * under an explicitly skipped directory (relative to the export dir, POSIX, sorted).
   */
  readonly skipped: readonly string[];
}

/** Replaces the characters of `match` with spaces, keeping line breaks (offsets stay valid). */
function blank(match: string): string {
  return match.replace(/[^\r\n]/g, ' ');
}

/**
 * Masks comments of a text with spaces so the result has the same length and line
 * breaks as the original: `<!-- … -->` for HTML and `/* … *\/` for every kind.
 * An unterminated comment is masked to the end of the text.
 */
export function maskComments(text: string, kind: ExportTextKind): string {
  let out = text;
  if (kind === 'html') out = out.replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
  out = out.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, blank);
  return out;
}

export function lineColumnAt(text: string, index: number): { line: number; column: number } {
  let line = 1;
  let lineStart = 0;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') {
      line += 1;
      lineStart = i + 1;
    }
  }
  return { line, column: index - lineStart + 1 };
}

/** XML namespace declarations (`xmlns`, `xmlns:xlink`, …) with the value spans. */
const XMLNS_ATTR_RE = /(?<![\w:-])xmlns(?::[\w-]+)?\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/**
 * Spans of XML namespace declaration values in a (comment-masked) HTML text:
 * `xmlns="http://www.w3.org/2000/svg"`, `xmlns:xlink="http://www.w3.org/1999/xlink"`.
 * Those URIs are identifiers, not network resources, and are never external URLs
 * (T1.9 BLOCKER: inline Mermaid SVG must not fail the export with E301).
 */
function namespaceValueSpans(maskedHtml: string): { readonly start: number; readonly end: number }[] {
  const spans: { start: number; end: number }[] = [];
  for (const m of maskedHtml.matchAll(XMLNS_ATTR_RE)) {
    const value = m[1] ?? m[2] ?? m[3] ?? '';
    const raw = m[0];
    let p = raw.indexOf('=') + 1;
    while (p < raw.length && /\s/.test(raw[p] ?? '')) p += 1;
    if (raw[p] === '"' || raw[p] === "'") p += 1;
    const start = (m.index ?? 0) + p;
    spans.push({ start, end: start + value.length });
  }
  return spans;
}

/**
 * `http(s)://` occurrences outside comments in an HTML, CSS or JS text. The returned
 * `value` runs to the next quote/bracket/whitespace (or the end of the text).
 * Values of `xmlns`/`xmlns:*` namespace declarations are not external URLs and are
 * skipped (the URIs `http://www.w3.org/2000/svg`, `http://www.w3.org/1999/xlink`,
 * `http://www.w3.org/1998/Math/MathML` are identifiers, not resources).
 * `checkExport` uses this raw scanner only for JS; HTML/CSS are checked in resource
 * positions (see the module comment).
 */
export function findExternalUrls(text: string, kind: ExportTextKind): ExportTextMatch[] {
  const masked = maskComments(text, kind);
  const namespaces = kind === 'html' ? namespaceValueSpans(masked) : [];
  const out: ExportTextMatch[] = [];
  for (const match of masked.matchAll(/https?:\/\/[^\s"'`<>()[\]{}\\]*/gi)) {
    const index = match.index ?? 0;
    if (namespaces.some((span) => index >= span.start && index + match[0].length <= span.end)) continue;
    out.push({ value: match[0], index, ...lineColumnAt(masked, index) });
  }
  return out;
}

export interface HtmlRef {
  readonly tag: string;
  readonly attr: 'src' | 'href';
  readonly value: string;
  /** Offset of the attribute name in the original text. */
  readonly index: number;
  /** Offset of the first character of the attribute value (inside quotes, if quoted). */
  readonly valueIndex: number;
  /** Offset just past the last character of the attribute value. */
  readonly valueEnd: number;
  readonly line: number;
  readonly column: number;
}

const HTML_TAG_RE = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const HTML_ATTR_RE = /(?<![\w:-])(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/** `src`/`href` attributes of HTML tags (comments masked; attributes of `<script>` tags included). */
export function findHtmlRefs(text: string): HtmlRef[] {
  const masked = maskComments(text, 'html');
  const out: HtmlRef[] = [];
  for (const tagMatch of masked.matchAll(HTML_TAG_RE)) {
    const tag = tagMatch[1] ?? '';
    const attrs = tagMatch[2] ?? '';
    const attrsStart = (tagMatch.index ?? 0) + 1 + tag.length;
    for (const attrMatch of attrs.matchAll(HTML_ATTR_RE)) {
      const attr = (attrMatch[1] ?? '').toLowerCase() as 'src' | 'href';
      const value = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4] ?? '';
      const index = attrsStart + (attrMatch.index ?? 0);
      // Value span: skip `name`, `=`, whitespace and the opening quote.
      const raw = attrMatch[0];
      let p = raw.indexOf('=') + 1;
      while (p < raw.length && /\s/.test(raw[p] ?? '')) p += 1;
      if (raw[p] === '"' || raw[p] === "'") p += 1;
      const valueIndex = index + p;
      out.push({ tag, attr, value, index, valueIndex, valueEnd: valueIndex + value.length, ...lineColumnAt(masked, index) });
    }
  }
  return out;
}

/**
 * `url(...)` values of a CSS text (comments and strings handled, CSS escapes
 * decoded, `URL(`/`Url(`/`u\72l(` all found — T1.11 M2). `index` points at the raw
 * `u` that starts the call; `value` is the decoded target.
 */
export function findCssUrls(text: string): ExportTextMatch[] {
  return scanCssUrls(text).map((url) => ({ value: url.value, index: url.index, ...lineColumnAt(text, url.index) }));
}

/**
 * `@import "…"` / `@import '…'` values of a CSS text (the `url(…)` form is covered
 * by `findCssUrls`). Case-insensitive, CSS escapes decoded; `index` points at the
 * raw `@` that starts the at-rule.
 */
export function findCssImports(text: string): ExportTextMatch[] {
  return scanCssImports(text).map((imp) => ({ value: imp.value, index: imp.index, ...lineColumnAt(text, imp.index) }));
}

/** CSS image functions whose **string** arguments are URLs (T1.10 M3). */
const CSS_IMAGE_FUNCTION_NAMES: ReadonlySet<string> = new Set(['-webkit-image-set', '-webkit-image', 'image-set', 'cross-fade', 'image']);
const CSS_IMAGE_FUNCTION_RE = /(-webkit-image-set|-webkit-image|image-set|cross-fade|image)\(/gi;

interface CssImageUrlString {
  readonly fn: string;
  /** Raw (trimmed) URL between the quotes. */
  readonly value: string;
  /** Offset of the first value character inside the quotes. */
  readonly index: number;
}

/** End of a CSS string starting at `start` (the opening quote); handles `\"` escapes. */
function cssStringEnd(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

/**
 * Top-level string arguments of CSS image functions — `image-set("a.png" 1x, …)`,
 * `-webkit-image-set()`, `image("a.png", …)`, `-webkit-image()`, `cross-fade("…", …)`
 * (T1.10 M3). The values are URL targets with the same rules as `url()`; strings of
 * nested functions (`type("image/png")`, `url("…")`, a nested image function) are not
 * top-level arguments and are left to their own rules. Function names inside strings
 * and comments are ignored; offsets are those of the original text (`index` points at
 * the first value character inside the quotes).
 */
export function findCssImageUrlStrings(text: string): ExportTextMatch[] {
  const masked = maskComments(text, 'css');
  const stringSpans: [number, number][] = [];
  for (let i = 0; i < masked.length; ) {
    const ch = masked[i];
    if (ch === '"' || ch === "'") {
      const end = cssStringEnd(masked, i);
      stringSpans.push([i, end]);
      i = end;
      continue;
    }
    i += 1;
  }
  const inString = (index: number): boolean => stringSpans.some(([start, end]) => index >= start && index < end);
  const strings: CssImageUrlString[] = [];
  CSS_IMAGE_FUNCTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_IMAGE_FUNCTION_RE.exec(masked)) !== null) {
    const fn = (match[1] ?? '').toLowerCase();
    if (!CSS_IMAGE_FUNCTION_NAMES.has(fn)) continue;
    const nameStart = match.index;
    const prev = nameStart > 0 ? masked[nameStart - 1] : undefined;
    if (prev !== undefined && /[A-Za-z0-9_-]/.test(prev)) continue;
    if (inString(nameStart)) continue;
    const open = nameStart + match[0].length - 1;
    let depth = 1;
    let i = open + 1;
    while (i < masked.length && depth > 0) {
      const ch = masked[i];
      if (ch === '"' || ch === "'") {
        const end = cssStringEnd(masked, i);
        if (depth === 1) {
          const closed = end > i + 1 && masked[end - 1] === ch;
          const raw = closed ? masked.slice(i + 1, end - 1) : masked.slice(i + 1, end);
          const value = raw.trim();
          if (value !== '') strings.push({ fn, value, index: i + 1 + raw.indexOf(value) });
        }
        i = end;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      i += 1;
    }
  }
  return strings
    .sort((a, b) => a.index - b.index)
    .map((item) => ({ value: item.value, index: item.index, ...lineColumnAt(masked, item.index) }));
}

/** A CSS `url(...)` in an HTML resource position: a `<style>` body or a `style="…"` attribute. */
export interface HtmlCssUrl extends ExportTextMatch {
  readonly where: 'style-block' | 'style-attr';
  /**
   * Raw offset of the first value character (inside quotes, if any) and just past the
   * last one. Present for `url(...)` entries (T1.11 M2); absent for string arguments
   * of image functions (`image-set("…")`, T1.10 M3), where `index` already points at
   * the value inside the quotes.
   */
  readonly valueStart?: number;
  readonly valueEnd?: number;
}

// ---------------------------------------------------------------------------
// Resource positions (T1.9 п.3): external URLs are violations only here.
// ---------------------------------------------------------------------------

/** `http(s)://…` or protocol-relative `//…`: a URL that would reach the network. */
function isExternalUrl(value: string): boolean {
  return /^(?:https?:)?\/\//i.test(value.trim());
}

/** Navigation links (`a[href]`, `area[href]`) may point outside the export (SPEC §8). */
function isNavigationAttr(tag: string, attr: string): boolean {
  const name = tag.toLowerCase();
  return attr === 'href' && (name === 'a' || name === 'area');
}

/** Number of leading whitespace characters of an attribute value. */
function leadingWhitespace(value: string): number {
  return value.length - value.trimStart().length;
}

type HtmlResourceAttrName = 'src' | 'href' | 'xlink:href' | 'srcset' | 'style' | 'poster' | 'data';

interface HtmlResourceAttr {
  readonly tag: string;
  readonly attr: HtmlResourceAttrName;
  readonly value: string;
  /** Offset of the first character of the value in the original HTML. */
  readonly valueIndex: number;
}

const HTML_RESOURCE_ATTR_RE =
  /(?<![\w:-])(xlink:href|src|href|srcset|style|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi;

/**
 * Blanks the bodies of `<style>`/`<script>` elements, keeping offsets and newlines,
 * so CSS/JS text is not mistaken for HTML tags or attributes.
 */
function maskRawTextBodies(maskedHtml: string): string {
  return maskedHtml.replace(
    /(<(style|script)\b[^>]*>)([\s\S]*?)(<\/\2\s*>)/gi,
    (_whole, open: string, _tag: string, body: string, close: string) => `${open}${blank(body)}${close}`,
  );
}

/**
 * `src`/`href`/`xlink:href`/`srcset`/`style`/`poster`/`data` attributes of HTML
 * tags with the value offset (T1.11 M5). Text nodes are never matched (only tags
 * are scanned); comments and raw-text bodies (`<style>`, `<script>`) are masked first.
 */
function findHtmlResourceAttrs(text: string): HtmlResourceAttr[] {
  const masked = maskRawTextBodies(maskComments(text, 'html'));
  const out: HtmlResourceAttr[] = [];
  for (const tagMatch of masked.matchAll(HTML_TAG_RE)) {
    const tag = tagMatch[1] ?? '';
    const attrs = tagMatch[2] ?? '';
    const attrsStart = (tagMatch.index ?? 0) + 1 + tag.length;
    for (const m of attrs.matchAll(HTML_RESOURCE_ATTR_RE)) {
      const attr = (m[1] ?? '').toLowerCase() as HtmlResourceAttrName;
      const value = m[2] ?? m[3] ?? m[4] ?? '';
      const raw = m[0];
      let p = raw.indexOf('=') + 1;
      while (p < raw.length && /\s/.test(raw[p] ?? '')) p += 1;
      if (raw[p] === '"' || raw[p] === "'") p += 1;
      out.push({ tag, attr, value, valueIndex: attrsStart + (m.index ?? 0) + p });
    }
  }
  return out;
}

interface HtmlRawBlock {
  readonly kind: 'style' | 'script';
  readonly body: string;
  /** Offset of the first body character in the original HTML. */
  readonly start: number;
}

/** `<style>`/`<script>` bodies with offsets (comments masked, offsets preserved). */
function findHtmlRawBlocks(text: string): HtmlRawBlock[] {
  const masked = maskComments(text, 'html');
  const out: HtmlRawBlock[] = [];
  for (const m of masked.matchAll(/<(style|script)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi)) {
    const openLength = m[0].indexOf('>') + 1;
    out.push({
      kind: (m[1] ?? 'style').toLowerCase() as 'style' | 'script',
      body: m[2] ?? '',
      start: (m.index ?? 0) + openLength,
    });
  }
  return out;
}

/**
 * `url(...)` values in the CSS resource positions of an HTML document: the bodies of
 * `<style>` blocks and inline `style="…"` attributes (T1.6b п.1). Comments are masked;
 * offsets are those of the original HTML — `index` is the start of `url(`, `value` is
 * the raw URL between optional quotes. `checkExport` checks these as file references
 * (existence + relativity) and `rewriteImageSources` rewrites deck asset URLs here.
 */
export function findHtmlCssUrls(text: string): HtmlCssUrl[] {
  const out: HtmlCssUrl[] = [];
  for (const block of findHtmlRawBlocks(text)) {
    if (block.kind !== 'style') continue;
    for (const url of scanCssUrls(block.body)) {
      const index = block.start + url.index;
      out.push({
        value: url.value,
        index,
        valueStart: block.start + url.valueStart,
        valueEnd: block.start + url.valueEnd,
        ...lineColumnAt(text, index),
        where: 'style-block',
      });
    }
    // T1.10 M3: string arguments of image functions are CSS URLs too.
    for (const url of findCssImageUrlStrings(block.body)) {
      const index = block.start + url.index;
      out.push({ ...url, index, ...lineColumnAt(text, index), where: 'style-block' });
    }
  }
  for (const attr of findHtmlResourceAttrs(text)) {
    if (attr.attr !== 'style') continue;
    for (const url of scanCssUrls(attr.value)) {
      const index = attr.valueIndex + url.index;
      out.push({
        value: url.value,
        index,
        valueStart: attr.valueIndex + url.valueStart,
        valueEnd: attr.valueIndex + url.valueEnd,
        ...lineColumnAt(text, index),
        where: 'style-attr',
      });
    }
    for (const url of findCssImageUrlStrings(attr.value)) {
      const index = attr.valueIndex + url.index;
      out.push({ ...url, index, ...lineColumnAt(text, index), where: 'style-attr' });
    }
  }
  return out.sort((a, b) => a.index - b.index);
}

/**
 * External URLs of a CSS text in resource positions only: `url(…)` and
 * `@import "…"`. URLs in `content` strings, custom properties or comments are not
 * network references and are ignored. Names are case-insensitive and CSS escapes
 * are decoded (T1.11 M2); `index` points at the raw URL value.
 */
function findCssResourceUrls(css: string): { readonly value: string; readonly index: number }[] {
  const out: { value: string; index: number }[] = [];
  for (const url of scanCssUrls(css)) {
    if (isExternalUrl(url.value)) out.push({ value: url.value, index: url.valueStart });
  }
  for (const imp of scanCssImports(css)) {
    if (isExternalUrl(imp.value)) out.push({ value: imp.value, index: imp.valueStart });
  }
  // T1.10 M3: external URLs in string arguments of image functions count too.
  for (const url of findCssImageUrlStrings(css)) {
    if (isExternalUrl(url.value)) out.push({ value: url.value, index: url.index });
  }
  return out.sort((a, b) => a.index - b.index);
}

interface SrcsetCandidate {
  readonly url: string;
  /** Offset of the URL inside the `srcset` value. */
  readonly index: number;
}

/**
 * `srcset` candidates (`url [descriptor]`, comma-separated) with offsets. Follows
 * the HTML candidate grammar closely enough that a `data:` URL (which contains a
 * comma) stays one URL: the URL runs to the next whitespace; a trailing comma ends
 * the candidate, otherwise the descriptor runs to the next comma outside
 * parentheses (T1.11 M5).
 */
function srcsetCandidates(value: string): SrcsetCandidate[] {
  const out: SrcsetCandidate[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i] ?? '')) i += 1;
    if (i >= value.length) break;
    const start = i;
    while (i < value.length && !/\s/.test(value[i] ?? '')) i += 1;
    const url = value.slice(start, i);
    if (url.endsWith(',')) {
      const trimmed = url.replace(/,+$/, '');
      if (trimmed !== '') out.push({ url: trimmed, index: start });
      continue;
    }
    let depth = 0;
    while (i < value.length) {
      const ch = value[i] ?? '';
      if (ch === '(') depth += 1;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        i += 1;
        break;
      }
      i += 1;
    }
    out.push({ url, index: start });
  }
  return out;
}

/**
 * Target URL of a `<meta http-equiv="refresh" content="0; url=…">` tag: the value
 * and its offset inside `content`. `undefined` when the content is not a refresh
 * delay with a URL (T1.11 M5).
 */
function metaRefreshTarget(content: string): { readonly value: string; readonly index: number } | undefined {
  const prefix = /^\s*\d+(?:\.\d+)?\s*[;,]\s*(?:url\s*=\s*)?/i.exec(content);
  if (prefix === null) return undefined;
  let p = prefix[0].length;
  while (p < content.length && /\s/.test(content[p] ?? '')) p += 1;
  if (content[p] === '"' || content[p] === "'") {
    const quote = content[p] as string;
    const start = p + 1;
    const end = content.indexOf(quote, start);
    if (end === -1) return undefined;
    const value = content.slice(start, end);
    return value.trim() === '' ? undefined : { value, index: start };
  }
  const start = p;
  let end = content.length;
  while (end > start && /\s/.test(content[end - 1] ?? '')) end -= 1;
  const value = content.slice(start, end);
  return value === '' ? undefined : { value, index: start };
}

const HTML_ANY_ATTR_RE = /(?<![\w:-])([^\s"'=<>`/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/**
 * External `meta http-equiv="refresh"` targets of an HTML text with offsets.
 * Comments and raw-text bodies are masked; `http-equiv` and the URL scheme are
 * case-insensitive. `index` points at the URL inside the `content` attribute.
 */
function findMetaRefreshUrls(text: string): { readonly value: string; readonly index: number }[] {
  const masked = maskRawTextBodies(maskComments(text, 'html'));
  const out: { value: string; index: number }[] = [];
  for (const tagMatch of masked.matchAll(HTML_TAG_RE)) {
    if ((tagMatch[1] ?? '').toLowerCase() !== 'meta') continue;
    const attrs = tagMatch[2] ?? '';
    const attrsStart = (tagMatch.index ?? 0) + 1 + (tagMatch[1] ?? '').length;
    let isRefresh = false;
    let content: { value: string; valueIndex: number } | undefined;
    for (const m of attrs.matchAll(HTML_ANY_ATTR_RE)) {
      const name = (m[1] ?? '').toLowerCase();
      const value = m[2] ?? m[3] ?? m[4] ?? '';
      const raw = m[0];
      let p = raw.indexOf('=') + 1;
      while (p < raw.length && /\s/.test(raw[p] ?? '')) p += 1;
      if (raw[p] === '"' || raw[p] === "'") p += 1;
      const valueIndex = attrsStart + (m.index ?? 0) + p;
      if (name === 'http-equiv' && value.trim().toLowerCase() === 'refresh') isRefresh = true;
      if (name === 'content') content = { value, valueIndex };
    }
    if (!isRefresh || content === undefined) continue;
    const target = metaRefreshTarget(content.value);
    if (target !== undefined && isExternalUrl(target.value)) {
      out.push({ value: target.value.trim(), index: content.valueIndex + target.index });
    }
  }
  return out;
}

function pushExternalUrl(violations: ExportViolation[], file: string, text: string, index: number, value: string): void {
  violations.push({
    kind: 'external-url',
    file,
    ...lineColumnAt(text, index),
    value,
    message: `Внешний URL «${value}» в позиции ресурса — экспорт должен работать офлайн (только относительные пути)`,
  });
}

function walkFiles(dir: string, rel = ''): string[] {
  const entries = readdirSync(rel === '' ? dir : join(dir, rel), { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const out: string[] = [];
  for (const entry of entries) {
    const child = rel === '' ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...walkFiles(dir, child));
    else if (entry.isFile()) out.push(child);
  }
  return out;
}

function kindOf(file: string): ExportTextKind | undefined {
  const ext = extname(file).toLowerCase();
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.css') return 'css';
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'js';
  return undefined;
}

function isSkipped(file: string, skip: readonly string[]): boolean {
  return skip.some((prefix) => {
    const dir = prefix.replace(/\\/g, '/').replace(/\/+$/, '');
    return dir !== '' && (file === dir || file.startsWith(`${dir}/`));
  });
}

/**
 * `true` when `file` is one of the four vendored reveal.js files and its bytes match
 * the pinned SHA-256 from `@prs/runtime` (T1.6b п.5). A modified/unknown file under
 * `assets/reveal/` is not trusted and is scanned.
 */
function isPinnedVendorFile(root: string, file: string): boolean {
  const pinned = REVEAL_ASSET_SHA256[file];
  if (pinned === undefined) return false;
  try {
    return createHash('sha256').update(readFileSync(join(root, file))).digest('hex') === pinned;
  } catch {
    return false;
  }
}

function decodePath(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** `''` when `value` is not a file reference (fragment, data:, scheme, empty). */
function fileRef(value: string): { kind: 'none' | 'absolute' | 'external' | 'relative'; path: string } {
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.startsWith('#')) return { kind: 'none', path: '' };
  if (/^data:/i.test(trimmed)) return { kind: 'none', path: '' };
  if (trimmed.startsWith('//')) return { kind: 'external', path: trimmed };
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return { kind: 'none', path: trimmed };
  if (trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed)) return { kind: 'absolute', path: trimmed };
  const pathPart = trimmed.split(/[?#]/, 1)[0] ?? '';
  return { kind: 'relative', path: decodePath(pathPart.replace(/\\/g, '/')) };
}

function checkFileRef(
  value: string,
  fromFile: string,
  dir: string,
  position: { line: number; column: number },
  violations: ExportViolation[],
  what: string,
): void {
  const ref = fileRef(value);
  if (ref.kind === 'none') return;
  if (ref.kind === 'external') {
    violations.push({
      kind: 'external-url',
      file: fromFile,
      ...position,
      value,
      message: `${what}: внешняя ссылка «${value}» — экспорт должен работать офлайн (только относительные пути)`,
    });
    return;
  }
  if (ref.kind === 'absolute') {
    violations.push({
      kind: 'invalid-ref',
      file: fromFile,
      ...position,
      value,
      message: `${what}: абсолютный путь «${value}» — нужен путь относительно папки экспорта`,
    });
    return;
  }
  const target = resolve(dirname(join(dir, fromFile)), ref.path);
  const rel = relative(dir, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    violations.push({
      kind: 'invalid-ref',
      file: fromFile,
      ...position,
      value,
      message: `${what}: «${value}» выходит за пределы папки экспорта`,
    });
    return;
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    violations.push({
      kind: 'missing-ref',
      file: fromFile,
      ...position,
      value,
      message: `${what}: файл «${toPosix(rel)}» не найден в экспорте`,
    });
  }
}

function toPosix(path: string): string {
  return path.split('\\').join('/');
}

/**
 * Checks an assembled export directory. `dir` is the `export/<slug>/` folder itself
 * (where `<slug>.html` and `assets/` live).
 */
export function checkExport(dir: string, options: ExportCheckOptions = {}): ExportCheckResult {
  const root = resolve(dir);
  const explicitSkip = options.skip !== undefined;
  const skip = options.skip ?? [];
  const files = walkFiles(root);
  const checked: string[] = [];
  const skipped: string[] = [];
  const violations: ExportViolation[] = [];

  for (const file of files) {
    if (!explicitSkip && isPinnedVendorFile(root, file)) {
      skipped.push(file);
      continue;
    }
    if (isSkipped(file, skip)) {
      skipped.push(file);
      continue;
    }
    const kind = kindOf(file);
    if (kind === undefined) continue;
    checked.push(file);
    const text = readFileSync(join(root, file), 'utf8');

    if (kind === 'html') {
      // 1. External resources only in resource positions (T1.9 п.3). Text nodes and
      //    `<pre>/<code>` contents are never scanned; `<a href>` is navigation.
      for (const attr of findHtmlResourceAttrs(text)) {
        // `data` is a resource only as `<object data>`; `data-*` attributes never match.
        if (attr.attr === 'data' && attr.tag.toLowerCase() !== 'object') continue;
        if (attr.attr === 'style') {
          for (const url of findCssResourceUrls(attr.value)) {
            pushExternalUrl(violations, file, text, attr.valueIndex + url.index, url.value);
          }
          continue;
        }
        if (attr.attr === 'srcset') {
          for (const candidate of srcsetCandidates(attr.value)) {
            if (isExternalUrl(candidate.url)) {
              pushExternalUrl(violations, file, text, attr.valueIndex + candidate.index, candidate.url);
            }
          }
          continue;
        }
        if (isNavigationAttr(attr.tag, attr.attr)) continue;
        if (isExternalUrl(attr.value)) {
          pushExternalUrl(violations, file, text, attr.valueIndex + leadingWhitespace(attr.value), attr.value.trim());
        }
      }
      // 1b. `<meta http-equiv="refresh" content="0; url=https://…">` is an external
      //     navigation/resource target (T1.11 M5).
      for (const target of findMetaRefreshUrls(text)) {
        pushExternalUrl(violations, file, text, target.index, target.value);
      }
      // 2. `<style>` blocks (CSS resources) and inline `<script>` bodies (JS URLs).
      for (const block of findHtmlRawBlocks(text)) {
        if (block.kind === 'style') {
          for (const url of findCssResourceUrls(block.body)) {
            pushExternalUrl(violations, file, text, block.start + url.index, url.value);
          }
        } else {
          for (const url of findExternalUrls(block.body, 'js')) {
            pushExternalUrl(violations, file, text, block.start + url.index, url.value);
          }
        }
      }
      // 2b. `url(...)` in `<style>`/`style=` are file references too (T1.6b п.1):
      //     existence + inside-the-export. External URLs were handled above.
      for (const url of findHtmlCssUrls(text)) {
        if (isExternalUrl(url.value)) continue;
        checkFileRef(url.value, file, root, url, violations, 'url()');
      }
      // 2c. `@import "missing.css"` inside `<style>` is a file reference too (T1.11 M5):
      //     external imports were handled above; relative ones must exist in the export.
      for (const block of findHtmlRawBlocks(text)) {
        if (block.kind !== 'style') continue;
        for (const imp of findCssImports(block.body)) {
          if (isExternalUrl(imp.value)) continue;
          checkFileRef(imp.value, file, root, lineColumnAt(text, block.start + imp.index), violations, '@import');
        }
      }
      // 3. File references: external links/resources were handled above; everything
      //    else (relative, absolute, escaping) must resolve inside the export.
      for (const ref of findHtmlRefs(text)) {
        if (isExternalUrl(ref.value)) continue;
        checkFileRef(ref.value, file, root, ref, violations, `<${ref.tag} ${ref.attr}>`);
      }
      // 3b. Resource attributes that are not `src`/`href` (T1.11 M5): `poster`,
      //     `<object data>`, `xlink:href` and every `srcset` candidate.
      for (const attr of findHtmlResourceAttrs(text)) {
        const where = lineColumnAt(text, attr.valueIndex + leadingWhitespace(attr.value));
        if (attr.attr === 'xlink:href' || attr.attr === 'poster' || (attr.attr === 'data' && attr.tag.toLowerCase() === 'object')) {
          if (isExternalUrl(attr.value)) continue;
          checkFileRef(attr.value, file, root, where, violations, `<${attr.tag} ${attr.attr}>`);
        }
        if (attr.attr === 'srcset') {
          for (const candidate of srcsetCandidates(attr.value)) {
            if (isExternalUrl(candidate.url)) continue;
            checkFileRef(candidate.url, file, root, lineColumnAt(text, attr.valueIndex + candidate.index), violations, 'srcset');
          }
        }
      }
    } else if (kind === 'css') {
      // CSS: only `url(…)` / `@import "…"` are resource positions.
      for (const url of findCssResourceUrls(text)) {
        pushExternalUrl(violations, file, text, url.index, url.value);
      }
      // T1.10 M3: string arguments of image functions are file references like `url()`.
      const cssRefs = [...findCssUrls(text), ...findCssImageUrlStrings(text)].sort((a, b) => a.index - b.index);
      for (const url of cssRefs) {
        if (isExternalUrl(url.value)) continue; // already reported as an external resource
        checkFileRef(url.value, file, root, url, violations, 'url()');
      }
      for (const imp of findCssImports(text)) {
        if (isExternalUrl(imp.value)) continue; // already reported as an external resource
        checkFileRef(imp.value, file, root, imp, violations, '@import');
      }
    } else {
      // JS: URL literals outside comments are potential network references
      // (`runtime.js`; vendored reveal.js files are skipped by default).
      for (const url of findExternalUrls(text, kind)) {
        pushExternalUrl(violations, file, text, url.index, url.value);
      }
    }
  }

  return { ok: violations.length === 0, violations, checked, skipped };
}

/** One line per violation, for error messages and CLI output. */
export function formatViolations(violations: readonly ExportViolation[]): string[] {
  return violations.map((v) => `${v.file}:${v.line}:${v.column} [${v.kind}] ${v.message}`);
}
