/**
 * Slide validation (T1.2): HTML subset of SPEC §4, layout slots of SPEC §5,
 * ADR-01 (`<style>` only in `free`), ADR-04 (`data-locked` / inline box props
 * only in `free`) and the `theme/tokens.css` rule of ADR-06.
 *
 * `validateSlide(slide, layout)` returns `ValidationIssue[]` — the `Issue`
 * shape of SPEC §7 plus `file`, 1-based `line`/`column` and the `E2xx` code.
 * Rule mapping:
 * - `L012` error — invalid front matter (`E221` fields, `E222` slide `id`),
 *   disallowed tag/attribute, invalid/duplicate `data-id` (`E223`/`E224`),
 *   slot errors, `<style>`/`@import`/external or non-asset `url(…)`/`@font-face`
 *   misuse, `data-locked`/inline box props outside `free`, bad `img src`,
 *   `javascript:` href; T1.5c K9: `var(--prs-<имя>)` with an unknown token name
 *   in `<style>`/inline `style` is a **warn** L012/E214 (`reason: 'unknown-token'`);
 * - `L006` error — empty required slot;
 * - `L014` warn — `data-fragment` outside `steps`/`free`;
 * - `L011` warn — `<pre>` code without `<code class="language-…">`;
 * - `L015` error — invalid `theme/tokens.css` (`validateTokensCss`).
 *
 * @module validate
 */

import { DECK_TRANSITIONS } from './deck-yaml.js';
import { PresentationError, lineStarts, offsetToLineColumn, type ErrorCode } from './errors.js';
import type { ValidateFn } from './compile.js';
import {
  effectiveSlotLimit,
  elementHasContent,
  getLayout,
  slotAcceptsKind,
  type LayoutDef,
  type LayoutSlot,
} from './layouts/index.js';
import type { Issue, IssueMetrics } from './lint/types.js';
import { DATA_ID_PATTERN, type Slide } from './model.js';
import { parseSlide, type ParsedElement, type ParsedNode, type ParsedStyle } from './parser.js';
import { parseTokensCss, THEME_TOKEN_NAMES } from './tokens.js';

/** Lint `Issue` + source position and the internal `E2xx` code. */
export interface ValidationIssue extends Issue {
  readonly code: ErrorCode;
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

/** Tags allowed in the slide body (SPEC §4; `<style>` is handled separately). */
export const ALLOWED_TAGS: ReadonlySet<string> = new Set([
  'h1',
  'h2',
  'h3',
  'h4',
  'p',
  'ul',
  'ol',
  'li',
  'strong',
  'em',
  'code',
  'pre',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'img',
  'figure',
  'figcaption',
  'blockquote',
  'a',
  'span',
  'div',
  'br',
  'hr',
  'sup',
  'sub',
  'kbd',
  'mark',
]);

/** Tags that are never allowed, whatever the layout (SPEC §4: scripts/iframes/objects). */
export const ALWAYS_FORBIDDEN_TAGS: ReadonlySet<string> = new Set(['script', 'iframe', 'object', 'embed', 'applet']);

/** Attributes explicitly allowed by SPEC §4 (plus any `data-*`). */
export const ALLOWED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'data-id',
  'data-slot',
  'data-fragment',
  'data-locked',
  'class',
  'style',
  'src',
  'alt',
  'href',
  'width',
  'height',
  'lang',
]);

const BOX_PROPERTIES: ReadonlySet<string> = new Set(['left', 'top', 'width', 'height']);
const SLIDE_DIR = 'slides';
const ASSETS_DIR = 'assets';

export type ValidateSlideLayout = LayoutDef | string;

export interface ValidateTokensCssOptions {
  /** `slideId` for the L015 issues; defaults to the file (`theme/tokens.css`). */
  readonly slideId?: string | undefined;
  /** File label in issues; defaults to `theme/tokens.css`. */
  readonly file?: string | undefined;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isCssWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isHexDigit(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F'));
}

/**
 * Decodes one CSS escape starting at `css[i] === '\\'` (T1.2b: CSS scanner).
 * Hex escapes consume up to six hex digits plus one optional whitespace; the
 * scan stops early once it has produced a printable ASCII character, so the
 * common `l\65ft` reads as `left` and `u\72l(` as `url(` while a hex letter
 * directly after `\65` stays a literal. Returns the decoded text and the index
 * after the escape. `\` + newline is a line continuation (empty text).
 */
function readCssEscape(css: string, i: number): { text: string; next: number } {
  const next = css[i + 1];
  if (next === undefined) return { text: '\\', next: i + 1 };
  if (isHexDigit(next)) {
    let j = i + 1;
    let value = 0;
    let digits = 0;
    while (j < css.length && digits < 6 && isHexDigit(css[j])) {
      value = value * 16 + Number.parseInt(css[j] as string, 16);
      j += 1;
      digits += 1;
      if (digits >= 2 && value >= 0x20 && value <= 0x7e) break;
    }
    if (j < css.length && isCssWhitespace(css[j])) j += 1;
    const codePoint = value === 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff) ? 0xfffd : value;
    return { text: String.fromCodePoint(codePoint), next: j };
  }
  if (next === '\n' || next === '\f') return { text: '', next: i + 2 };
  if (next === '\r') return { text: '', next: css[i + 2] === '\n' ? i + 3 : i + 2 };
  return { text: next, next: i + 2 };
}

interface CssStringToken {
  /** Index of the U+0001 placeholder in `CssScan.code`. */
  readonly codeIndex: number;
  /** Raw offset of the opening quote. */
  readonly rawStart: number;
  /** Decoded string content (CSS escapes decoded). */
  readonly value: string;
  /** Raw offset of each decoded content character. */
  readonly map: readonly number[];
}

interface CssScan {
  /**
   * Code view: comments → a space, string literals → one U+0001 placeholder,
   * CSS escapes decoded. `map[i]` is the raw offset of `code[i]`.
   */
  readonly code: string;
  readonly map: readonly number[];
  readonly strings: readonly CssStringToken[];
}

/**
 * Scans CSS once (T1.2b): comments and string literals are not code, escapes
 * are decoded, and every `code` character keeps its raw offset so diagnostics
 * point at the original source. String contents stay available (decoded) for
 * `url()` targets and external-URL checks.
 */
function scanCss(css: string): CssScan {
  const chars: string[] = [];
  const map: number[] = [];
  const strings: CssStringToken[] = [];
  const push = (text: string, raw: number): void => {
    // Iterate UTF-16 code units: `map` is indexed like `code` (regex offsets are in code units).
    for (let k = 0; k < text.length; k += 1) {
      chars.push(text[k] as string);
      map.push(raw);
    }
  };
  let i = 0;
  while (i < css.length) {
    const ch = css[i] as string;
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? css.length : end + 2;
      chars.push(' ');
      map.push(i);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const valueChars: string[] = [];
      const valueMap: number[] = [];
      let j = i + 1;
      while (j < css.length) {
        const c = css[j] as string;
        if (c === '\\') {
          const esc = readCssEscape(css, j);
          for (let k = 0; k < esc.text.length; k += 1) {
            valueChars.push(esc.text[k] as string);
            valueMap.push(j);
          }
          j = esc.next;
          continue;
        }
        if (c === quote) {
          j += 1;
          break;
        }
        if (c === '\n' || c === '\r') break;
        valueChars.push(c);
        valueMap.push(j);
        j += 1;
      }
      strings.push({ codeIndex: chars.length, rawStart: i, value: valueChars.join(''), map: valueMap });
      chars.push('\u0001');
      map.push(i);
      i = j;
      continue;
    }
    if (ch === '\\') {
      const esc = readCssEscape(css, i);
      push(esc.text, i);
      i = esc.next;
      continue;
    }
    chars.push(ch);
    map.push(i);
    i += 1;
  }
  return { code: chars.join(''), map, strings };
}

const THEME_TOKEN_NAME_SET: ReadonlySet<string> = new Set(THEME_TOKEN_NAMES);

interface UnknownTokenRef {
  /** `--prs-…` as written in the decoded CSS view. */
  readonly token: string;
  /** Index of the `-` starting the token in `CssScan.code` (for `CssScan.map`). */
  readonly codeIndex: number;
}

/**
 * `var(--prs-<имя>)` в CSS слайда, имя которого не входит в 38 токенов темы
 * (T1.5c K9). Комментарии и строки уже замаскированы `scanCss`, поэтому
 * `var(--prs-…)` в строковом литерале не считается использованием токена.
 * Возвращаются все вхождения (включая fallback-аргумент `var(--prs-x, …)`).
 */
function findUnknownTokenRefs(scan: CssScan): UnknownTokenRef[] {
  const found: UnknownTokenRef[] = [];
  const re = /(?:^|[^A-Za-z0-9_-])var\(\s*(--prs-[A-Za-z0-9_-]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(scan.code)) !== null) {
    const token = match[1] as string;
    if (THEME_TOKEN_NAME_SET.has(token)) continue;
    const codeIndex = match.index + match[0].lastIndexOf(token);
    found.push({ token, codeIndex });
  }
  return found;
}

interface CssUrlCall {
  /** Index of `u` in `CssScan.code`. */
  readonly start: number;
  /** Index after the closing `)` (or after the argument when unclosed) in `CssScan.code`. */
  readonly end: number;
  /** Decoded, trimmed target of `url(…)`. */
  readonly target: string;
}

/** Finds `url(…)` calls in decoded code (strings inside the argument are read from their tokens). */
function findCssUrlCalls(scan: CssScan): CssUrlCall[] {
  const { code, strings } = scan;
  const stringAt = new Map<number, CssStringToken>();
  for (const token of strings) stringAt.set(token.codeIndex, token);
  const calls: CssUrlCall[] = [];
  const re = /url\(/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    const start = match.index;
    const prev = start > 0 ? code[start - 1] : undefined;
    // Part of a longer identifier/function name (`myurl(`, `-url(`) is not `url(`.
    if (prev !== undefined && /[A-Za-z0-9_-]/.test(prev)) continue;
    let p = start + 4;
    while (p < code.length && isCssWhitespace(code[p])) p += 1;
    let target: string;
    let afterArg: number;
    const token = stringAt.get(p);
    if (token) {
      target = token.value;
      afterArg = p + 1;
    } else {
      let q = p;
      while (q < code.length && code[q] !== ')' && code[q] !== '\u0001') q += 1;
      target = code.slice(p, q).trim();
      afterArg = q;
    }
    let close = afterArg;
    while (close < code.length && isCssWhitespace(code[close])) close += 1;
    const end = code[close] === ')' ? close + 1 : Math.max(afterArg, p);
    calls.push({ start, end, target });
    re.lastIndex = Math.max(end, start + 4);
  }
  return calls;
}

/** CSS image functions whose **string** arguments are URLs (T1.10 M3). */
const CSS_URL_FUNCTIONS = '-webkit-image-set|-webkit-image|image-set|cross-fade|image';
const CSS_URL_FUNCTION_RE = new RegExp(`(?:^|[^A-Za-z0-9_-])(${CSS_URL_FUNCTIONS})\\(`, 'gi');

interface CssUrlStringArg {
  /** Function name, lower-cased (`image-set`, `image`, `cross-fade`, …). */
  readonly fn: string;
  /** Index of the function name in `CssScan.code`. */
  readonly start: number;
  readonly token: CssStringToken;
  /** Decoded, trimmed URL value of the string argument. */
  readonly value: string;
  /** Index inside `token.value` where the trimmed value starts (for the raw position). */
  readonly valueIndex: number;
}

/**
 * Top-level string arguments of CSS image functions (`image-set()`,
 * `-webkit-image-set()`, `image()`, `-webkit-image()`, `cross-fade()`, T1.10 M3):
 * `image-set("a.png" 1x, "b.png" 2x)` → both strings. Strings of nested functions
 * (`type("image/png")`, `url("…")`, a nested `image-set()`) are not top-level
 * arguments and are handled by their own rules. Comments/strings are already masked
 * by `scanCss`; the function name may be escaped (`im\\61 ge-set(`).
 */
function findCssUrlFunctionArgs(scan: CssScan): CssUrlStringArg[] {
  const { code, strings } = scan;
  const stringAt = new Map<number, CssStringToken>();
  for (const token of strings) stringAt.set(token.codeIndex, token);
  const out: CssUrlStringArg[] = [];
  CSS_URL_FUNCTION_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_URL_FUNCTION_RE.exec(code)) !== null) {
    const fn = (match[1] ?? '').toLowerCase();
    const paren = (match.index ?? 0) + match[0].length - 1;
    let depth = 1;
    let i = paren + 1;
    while (i < code.length && depth > 0) {
      const ch = code[i];
      if (ch === '\u0001') {
        const token = stringAt.get(i);
        if (token !== undefined && depth === 1) {
          const raw = token.value;
          const value = raw.trim();
          if (value !== '') out.push({ fn, start: paren - fn.length, token, value, valueIndex: raw.indexOf(value) });
        }
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
      }
      i += 1;
    }
  }
  return out;
}

/** A target that points outside the deck: absolute, protocol-relative or a non-`data:` scheme. */
function isExternalCssTarget(target: string): boolean {
  const value = target.trim();
  if (/^data:/i.test(value)) return false;
  if (value.startsWith('//') || value.startsWith('/')) return true;
  return /^[a-z][a-z0-9+.-]*:/i.test(value);
}

/** `url()` target allowed by SPEC §4: `../assets/<файл>`, `#<id>` or `data:`. */
function isAllowedCssUrl(target: string): boolean {
  const value = target.trim();
  if (value === '') return false;
  if (value.startsWith('#')) return true;
  if (/^data:/i.test(value)) return true;
  return assetPathFromSrc(value) !== null;
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00a0',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  mdash: '\u2014',
  ndash: '\u2013',
  hellip: '\u2026',
  laquo: '\u00ab',
  raquo: '\u00bb',
  times: '\u00d7',
  middot: '\u00b7',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  deg: '\u00b0',
  plusmn: '\u00b1',
  frac12: '\u00bd',
  euro: '\u20ac',
};

function decodeNumericHtmlEntity(entity: string): string {
  const body = entity.slice(2, -1);
  const codePoint = body[0] === 'x' || body[0] === 'X' ? Number.parseInt(body.slice(1), 16) : Number.parseInt(body, 10);
  if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return '\ufffd';
  return String.fromCodePoint(codePoint);
}

/**
 * Maps every character of the HTML-decoded `decoded` attribute value to its raw
 * offset inside `raw` (the attribute value as written in the source). Entities
 * (`&quot;` → one `"`) shrink, so raw columns stay exact (T1.2b, m2).
 */
function mapDecodedToRaw(raw: string, decoded: string): number[] {
  const map: number[] = new Array<number>(decoded.length).fill(0);
  let r = 0;
  let d = 0;
  while (d < decoded.length) {
    if (r >= raw.length) {
      map[d] = raw.length;
      d += 1;
      continue;
    }
    const rawChar = raw[r] as string;
    // HTML parser normalizes CRLF/CR to LF in attribute values.
    if (rawChar === '\r') {
      const rawStart = r;
      r += raw[r + 1] === '\n' ? 2 : 1;
      if (decoded[d] === '\n') {
        map[d] = rawStart;
        d += 1;
      }
      continue;
    }
    if (rawChar === '&') {
      const entity = /^&(?:#[xX][0-9a-fA-F]+|#[0-9]+|[a-zA-Z][a-zA-Z0-9]+);/.exec(raw.slice(r))?.[0];
      if (entity !== undefined) {
        let text: string | undefined =
          entity[1] === '#' ? decodeNumericHtmlEntity(entity) : NAMED_HTML_ENTITIES[entity.slice(1, -1)];
        if (text === undefined) {
          // Unknown named entity: infer its decoded length from the untouched raw suffix.
          const tail = raw.slice(r + entity.length);
          if (tail.length > 0 && decoded.endsWith(tail)) {
            const count = decoded.length - tail.length - d;
            if (count > 0) text = decoded.slice(d, d + count);
          }
        }
        if (text !== undefined && text !== '' && decoded.startsWith(text, d)) {
          for (let k = 0; k < text.length; k += 1) map[d + k] = r;
          d += text.length;
          r += entity.length;
          continue;
        }
      }
    }
    if (decoded[d] === rawChar) {
      map[d] = r;
      d += 1;
      r += 1;
      continue;
    }
    // Resync after an unknown construct: skip raw characters until the next decoded character.
    const found = raw.indexOf(decoded[d] ?? '', r + 1);
    if (found !== -1) {
      r = found;
      continue;
    }
    map[d] = r;
    d += 1;
    r += 1;
  }
  return map;
}

/**
 * Inline `left/top/width/height` declarations of a `style` attribute with
 * their raw offsets inside the attribute value (T1.2b, m2): comments are
 * removed, CSS escapes decoded, strings and `url(…)` arguments are not
 * scanned; entity lengths in the source are respected via `rawStyleValue`.
 */
function inlineBoxProperties(styleValue: string, rawStyleValue: string): { prop: string; index: number }[] {
  const rawMap = mapDecodedToRaw(rawStyleValue, styleValue);
  const scan = scanCss(styleValue);
  const masked = scan.code.split('');
  for (const call of findCssUrlCalls(scan)) {
    for (let k = call.start; k < call.end; k += 1) masked[k] = ' ';
  }
  const code = masked.join('');
  const found: { prop: string; index: number }[] = [];
  const re = /(?:^|;)\s*(left|top|width|height)\s*:/gi;
  for (const match of code.matchAll(re)) {
    const prop = (match[1] ?? '').toLowerCase();
    if (!BOX_PROPERTIES.has(prop)) continue;
    const codeIndex = (match.index ?? 0) + match[0].toLowerCase().lastIndexOf(prop);
    const valueIndex = scan.map[codeIndex] ?? codeIndex;
    found.push({ prop, index: rawMap[valueIndex] ?? valueIndex });
  }
  return found;
}

function isJavascriptHref(value: string): boolean {
  const normalized = value.replace(/[\u0000-\u0020\u007f]+/g, '').toLowerCase();
  return normalized.startsWith('javascript:') || normalized.startsWith('vbscript:') || normalized.startsWith('data:text/html');
}

/**
 * Resolves an `img src` to a deck-relative asset path (`assets/…`) or `null`
 * when it is not a relative path inside `assets/`. Slides live in `slides/`,
 * so the accepted form is `../assets/<file>` (ADR-04, ADR-01 §4); query/hash
 * are ignored, `..` is resolved and may not escape `assets/`. Existence of the
 * file is checked by the compiler, not here.
 */
export function assetPathFromSrc(src: string): string | null {
  const value = src.trim();
  if (value === '' || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (value.includes('\\')) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//') || value.startsWith('/')) return null;
  const pathPart = value.split(/[?#]/, 1)[0] ?? '';
  if (pathPart === '') return null;
  const segments: string[] = [SLIDE_DIR];
  for (const rawSegment of pathPart.split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(rawSegment);
    } catch {
      return null;
    }
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    if (segment.includes('/') || segment.includes('\\')) return null;
    segments.push(segment);
  }
  if (segments.length < 2 || segments[0] !== ASSETS_DIR) return null;
  return segments.join('/');
}

/**
 * Validates `theme/tokens.css` (ADR-06 §3) and returns `L015` errors with
 * positions. Rule `L015`, severity `error`, code `E219`.
 */
export function validateTokensCss(text: string, options: ValidateTokensCssOptions = {}): ValidationIssue[] {
  const file = options.file ?? 'theme/tokens.css';
  const slideId = options.slideId ?? file;
  const parsed = parseTokensCss(text);
  return parsed.issues.map((issue) => {
    const metrics: IssueMetrics = { reason: issue.reason, code: 'E219', line: issue.line, column: issue.column };
    if (issue.token !== undefined) metrics.token = issue.token;
    return {
      slideId,
      rule: 'L015',
      severity: 'error',
      message: `недопустимый theme/tokens.css: ${issue.message}`,
      metrics,
      file,
      line: issue.line,
      column: issue.column,
      code: 'E219',
    };
  });
}

interface IssueDraft {
  readonly rule: 'L006' | 'L011' | 'L012' | 'L014';
  readonly severity: 'error' | 'warn';
  readonly code: ErrorCode;
  readonly offset: number;
  readonly message: string;
  readonly elementId?: string | undefined;
  readonly metrics?: IssueMetrics | undefined;
}

const SLIDE_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SLIDE_ID_MAX_LENGTH = 64;

function describeValueType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'список';
  if (typeof value === 'object') return 'отображение';
  return typeof value;
}

/**
 * Validates one slide against a layout (SPEC §4, §5; ADR-01 §3–4; ADR-04 §2;
 * ADR-06 §3). `layout` may be a `LayoutDef`, a layout id, or omitted (then
 * `slide.layout` is looked up in the catalog). An unknown layout is an `L012`
 * error, not an exception. The returned issues are sorted by position.
 */
export function validateSlide(slide: Slide, layout?: ValidateSlideLayout): ValidationIssue[] {
  const source = slide.source;
  const starts = lineStarts(source);
  const parsed = parseSlide(source, { file: slide.file });
  const issues: ValidationIssue[] = [];

  const emit = (draft: IssueDraft): void => {
    const pos = offsetToLineColumn(source, draft.offset, starts);
    const metrics: IssueMetrics = { code: draft.code, ...(draft.metrics ?? {}) };
    const issue: { -readonly [K in keyof ValidationIssue]: ValidationIssue[K] } = {
      slideId: slide.id,
      rule: draft.rule,
      severity: draft.severity,
      message: draft.message,
      metrics,
      file: slide.file,
      line: pos.line,
      column: pos.column,
      code: draft.code,
    };
    if (draft.elementId !== undefined) issue.elementId = draft.elementId;
    issues.push(issue);
  };
  const sortIssues = (): ValidationIssue[] => {
    issues.sort(
      (a, b) =>
        a.line - b.line ||
        a.column - b.column ||
        compareStrings(a.rule, b.rule) ||
        compareStrings(a.code, b.code) ||
        compareStrings(a.message, b.message),
    );
    return issues;
  };

  // (0) Front matter (T1.2b, SPEC §4, ADR-01 §2): id/layout/title required and
  // strings; id format/≤ 64; transition from the list; notes a string; title one
  // line. Positions: the value token when present, the key otherwise; a missing
  // required key is reported at 1:1 (start of the file/front matter).
  const frontMatter = parsed.frontMatter;
  const own = (key: string): boolean => Object.prototype.hasOwnProperty.call(frontMatter, key);
  const offsetOf = (key: string): number => {
    const field = parsed.frontMatterFields.get(key);
    return field?.valueStart ?? field?.key.start ?? 0;
  };
  const fmIssue = (key: string, code: 'E221' | 'E222', offset: number, message: string, extra?: IssueMetrics): void => {
    emit({ rule: 'L012', severity: 'error', code, offset, message, metrics: { field: key, ...(extra ?? {}) } });
  };

  // id — required, string, ^[a-z0-9]+(-[a-z0-9]+)*$, ≤ 64 (E222 SLIDE_ID_INVALID).
  if (!own('id')) {
    fmIssue('id', 'E222', 0, 'обязательное поле front matter «id» отсутствует: укажите id слайда по ^[a-z0-9]+(-[a-z0-9]+)*$ (≤ 64 символов), например «binary-search»');
  } else {
    const rawId = frontMatter.id;
    if (typeof rawId !== 'string') {
      fmIssue('id', 'E222', offsetOf('id'), `поле front matter «id» должно быть строкой (получено ${describeValueType(rawId)}); заключите id в кавычки, например "2026"`);
    } else if (rawId.length > SLIDE_ID_MAX_LENGTH || !SLIDE_ID_PATTERN.test(rawId)) {
      fmIssue(
        'id',
        'E222',
        offsetOf('id'),
        `недопустимый id слайда «${rawId}»: ожидается ^[a-z0-9]+(-[a-z0-9]+)*$ (латиница в нижнем регистре, цифры, одиночные дефисы; ≤ ${SLIDE_ID_MAX_LENGTH} символов), например «binary-search»`,
        { id: rawId },
      );
    }
  }

  // layout — required, non-empty string (unknown ids are E200 below).
  if (!own('layout')) {
    fmIssue('layout', 'E221', 0, 'обязательное поле front matter «layout» отсутствует: укажите id раскладки из каталога или free');
  } else if (typeof frontMatter.layout !== 'string') {
    fmIssue('layout', 'E221', offsetOf('layout'), `поле front matter «layout» должно быть строкой (получено ${describeValueType(frontMatter.layout)}); например layout: bullets`);
  } else if (frontMatter.layout.trim() === '') {
    fmIssue('layout', 'E221', offsetOf('layout'), 'поле front matter «layout» не может быть пустым: укажите id раскладки из каталога или free');
  }

  // title — required, string, non-empty, one line (E221 FRONTMATTER_INVALID).
  if (!own('title')) {
    fmIssue('title', 'E221', 0, 'обязательное поле front matter «title» отсутствует: укажите заголовок слайда одной строкой');
  } else if (typeof frontMatter.title !== 'string') {
    fmIssue(
      'title',
      'E221',
      offsetOf('title'),
      `поле front matter «title» должно быть строкой (получено ${describeValueType(frontMatter.title)}); число/булево не приводятся — заключите заголовок в кавычки`,
    );
  } else if (frontMatter.title.trim() === '') {
    fmIssue('title', 'E221', offsetOf('title'), 'поле front matter «title» не может быть пустым: укажите заголовок слайда одной строкой');
  } else if (/[\r\n]/.test(frontMatter.title)) {
    fmIssue('title', 'E221', offsetOf('title'), 'поле front matter «title» должно быть одной строкой (ADR-01 §2): перевод строки не допускается');
  }

  // transition — optional; one of DECK_TRANSITIONS.
  if (own('transition')) {
    const transition = frontMatter.transition;
    if (typeof transition !== 'string' || !DECK_TRANSITIONS.includes(transition)) {
      fmIssue(
        'transition',
        'E221',
        offsetOf('transition'),
        `недопустимый transition ${typeof transition === 'string' ? `«${transition}»` : `(${describeValueType(transition)})`}: допустимы ${DECK_TRANSITIONS.join(' | ')}`,
      );
    }
  }

  // notes — optional string.
  if (own('notes') && typeof frontMatter.notes !== 'string') {
    fmIssue(
      'notes',
      'E221',
      offsetOf('notes'),
      `поле front matter «notes» должно быть строкой (получено ${describeValueType(frontMatter.notes)}); для многострочного текста используйте блок |`,
    );
  }

  // Resolve the layout. Without an explicit argument it comes from front matter;
  // an invalid/missing front-matter layout is already reported above and does
  // not cascade into an "unknown layout «»" E200.
  let def: LayoutDef | undefined;
  let requested: string;
  let layoutDeclared = true;
  if (typeof layout === 'string') {
    requested = layout;
    def = getLayout(layout);
  } else if (layout !== undefined) {
    def = layout;
    requested = layout.id;
  } else {
    const rawLayout = frontMatter.layout;
    if (typeof rawLayout !== 'string' || rawLayout.trim() === '') {
      layoutDeclared = false;
      requested = '';
    } else {
      requested = rawLayout;
      def = getLayout(rawLayout);
    }
  }
  if (!layoutDeclared) return sortIssues();
  if (def === undefined) {
    emit({
      rule: 'L012',
      severity: 'error',
      code: 'E200',
      offset: 0,
      message: `неизвестная раскладка «${requested}»: проверьте поле layout во front matter`,
      metrics: { layout: requested },
    });
    return sortIssues();
  }

  const layoutDef: LayoutDef = def;
  const isFree = layoutDef.id === 'free';
  const fragmentsAllowed = isFree || layoutDef.id === 'steps';

  // (а) HTML subset: tags, attributes, always-forbidden constructs.
  for (const el of parsed.allElements) {
    if (!ALLOWED_TAGS.has(el.tag)) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E210',
        offset: el.range.start,
        elementId: el.id,
        message: ALWAYS_FORBIDDEN_TAGS.has(el.tag)
          ? `тег <${el.tag}> запрещён всегда (SPEC §4)`
          : `тег <${el.tag}> не входит в подмножество HTML (SPEC §4); разрешены: ${[...ALLOWED_TAGS].join(', ')}`,
        metrics: { tag: el.tag },
      });
      continue;
    }

    for (const name of el.attributeNames) {
      const attr = el.attributes[name];
      if (!attr) continue;
      const allowed = ALLOWED_ATTRIBUTES.has(name) || (name.startsWith('data-') && name.length > 'data-'.length);
      if (!allowed) {
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E211',
          offset: attr.nameRange.start,
          elementId: el.id,
          message: name.startsWith('on')
            ? `атрибут «${name}» запрещён: инлайн-обработчики событий не допускаются (SPEC §4)`
            : `атрибут «${name}» у <${el.tag}> не входит в подмножество HTML (SPEC §4); разрешены: ${[...ALLOWED_ATTRIBUTES].join(', ')} и data-*`,
          metrics: { tag: el.tag, attribute: name },
        });
        continue;
      }

      if (name === 'data-locked' && !isFree) {
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E215',
          offset: attr.nameRange.start,
          elementId: el.id,
          message: `data-locked допустим только в free-слайде (раскладка «${layoutDef.id}»)`,
          metrics: { tag: el.tag, attribute: name },
        });
      }

      if (name === 'style') {
        // Scan the decoded value for CSS syntax, but report offsets in raw source coordinates
        // (`&quot;` is six characters in the file — T1.2b, m2).
        const rawStyleValue = source.slice(attr.valueRange.start, attr.valueRange.end);
        const rawMap = mapDecodedToRaw(rawStyleValue, attr.value);
        if (!isFree) {
          for (const box of inlineBoxProperties(attr.value, rawStyleValue)) {
            emit({
              rule: 'L012',
              severity: 'error',
              code: 'E215',
              offset: attr.valueRange.start + box.index,
              elementId: el.id,
              message: `инлайн-свойство «${box.prop}» допустимо только в free-слайде (раскладка «${layoutDef.id}»); для ручной позиции используйте free + data-locked`,
            metrics: { tag: el.tag, property: box.prop },
            });
          }
        }
        // T1.10 M3: inline `style="…url(…)…"` resource positions follow the same rules
        // as `<style>` (only `../assets/<файл>`, `#<id>`, `data:`; URL functions' string
        // arguments included). An external inline URL is E214 here and E301 in
        // `checkExport`: lint and export agree on the same resource position.
        const inlineScan = scanCss(attr.value);
        const inlineOffset = (decodedIndex: number): number =>
          attr.valueRange.start + (rawMap[decodedIndex] ?? decodedIndex);
        for (const call of findCssUrlCalls(inlineScan)) {
          if (isAllowedCssUrl(call.target)) continue;
          const value = call.target.trim();
          const external = isExternalCssTarget(value);
          emit({
            rule: 'L012',
            severity: 'error',
            code: 'E214',
            offset: inlineOffset(inlineScan.map[call.start] ?? call.start),
            elementId: el.id,
            message: external
              ? `внешний url(…) запрещён в inline style <${el.tag}>: url(«${value}»); допустимы только ../assets/<файл>, #<id> и data:`
              : `недопустимый url(…) в inline style <${el.tag}>: url(«${value}»); допустимы только ../assets/<файл>, #<id> и data:`,
            metrics: { target: value, external, context: 'inline-style', tag: el.tag },
          });
        }
        for (const arg of findCssUrlFunctionArgs(inlineScan)) {
          if (isAllowedCssUrl(arg.value)) continue;
          const external = isExternalCssTarget(arg.value);
          emit({
            rule: 'L012',
            severity: 'error',
            code: 'E214',
            offset: inlineOffset(arg.token.map[arg.valueIndex] ?? arg.token.rawStart),
            elementId: el.id,
            message: external
              ? `внешний URL «${arg.value}» в ${arg.fn}(…) inline style <${el.tag}> запрещён (SPEC §4): допустимы только ../assets/<файл>, #<id> и data:`
              : `недопустимый путь в ${arg.fn}(…) inline style <${el.tag}>: «${arg.value}»; допустимы только ../assets/<файл>, #<id> и data:`,
            metrics: { target: arg.value, function: arg.fn, external, context: 'inline-style', tag: el.tag },
          });
        }
        // T1.5c K9: неизвестное имя токена в var(--prs-…) inline style → warn L012
        // (E214, unknown-token) с позицией; имя известного токена (38 из ADR-06) молчит.
        for (const ref of findUnknownTokenRefs(inlineScan)) {
          const decodedIndex = inlineScan.map[ref.codeIndex] ?? ref.codeIndex;
          emit({
            rule: 'L012',
            severity: 'warn',
            code: 'E214',
            offset: attr.valueRange.start + (rawMap[decodedIndex] ?? decodedIndex),
            elementId: el.id,
            message: `неизвестный токен «${ref.token}» в var(...) инлайн-стиля <${el.tag}>: в теме 38 токенов --prs-* (ADR-06); проверьте имя, например --prs-color-bg`,
            metrics: { reason: 'unknown-token', token: ref.token, context: 'inline-style', tag: el.tag },
          });
        }
      }

      if (name === 'data-fragment' && !fragmentsAllowed) {
        emit({
          rule: 'L014',
          severity: 'warn',
          code: 'E217',
          offset: attr.nameRange.start,
          elementId: el.id,
          message: `data-fragment допустим только в раскладках steps и free (текущая — «${layoutDef.id}»); шаг появления не будет учтён`,
          metrics: { tag: el.tag, layout: layoutDef.id },
        });
      }

      if (name === 'data-slot' && el.depth > 0) {
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E212',
          offset: attr.nameRange.start,
          elementId: el.id,
          message: `data-slot допустим только у верхнеуровневых элементов (найден у вложенного <${el.tag}>)`,
          metrics: { tag: el.tag, slot: attr.value },
        });
      }

      if (name === 'href' && isJavascriptHref(attr.value)) {
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E211',
          offset: attr.valueRange.start,
          elementId: el.id,
          message: `ссылка «${attr.value.trim()}» запрещена: javascript:/data:text/html в href не допускаются`,
          metrics: { tag: el.tag, attribute: name },
        });
      }
    }

    // (е) img src — relative, inside assets/ (existence is checked by the compiler).
    if (el.tag === 'img') {
      const src = el.attributes.src;
      if (!src) {
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E216',
          offset: el.range.start,
          elementId: el.id,
          message: 'у <img> нет атрибута src: укажите относительный путь внутри assets/, например ../assets/image.png',
          metrics: { tag: 'img' },
        });
      } else if (assetPathFromSrc(src.value) === null) {
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E216',
          offset: src.valueRange.start,
          elementId: el.id,
          message: `недопустимый img src «${src.value.trim()}»: нужен относительный путь внутри assets/, например ../assets/image.png`,
          metrics: { tag: 'img', src: src.value.trim() },
        });
      }
    }
  }

  // (а2) Present `data-id`s (T1.2b, ADR-01 §4): format `DATA_ID_PATTERN` (E223)
  // and uniqueness within the slide (E224). A missing `data-id` is NOT an error
  // here — assigning ids is `reconcileIds`' job (the compiler calls validate
  // before reconcile).
  const firstById = new Map<string, ParsedElement>();
  for (const el of parsed.allElements) {
    const attr = el.attributes['data-id'];
    if (!attr) continue;
    const value = attr.value;
    const elementId = el.id === '' ? undefined : el.id;
    if (!DATA_ID_PATTERN.test(value)) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E223',
        offset: attr.valueRange.start,
        elementId,
        message: `недопустимый data-id «${value}» у <${el.tag}>: ожидается ^[a-z0-9][a-z0-9-]{0,63}$ (латиница в нижнем регистре, цифры, дефисы; начинается с буквы или цифры; ≤ 64 символов), например «code-main»`,
        metrics: { tag: el.tag, attribute: 'data-id', id: value },
      });
    }
    const first = firstById.get(value);
    if (first) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E224',
        offset: attr.valueRange.start,
        elementId,
        message: `data-id «${value}» повторяется в слайде: <${el.tag}> и <${first.tag}>; id элементов должны быть уникальны в пределах слайда (ADR-01 §4)`,
        metrics: { tag: el.tag, attribute: 'data-id', id: value },
      });
    } else {
      firstById.set(value, el);
    }
  }

  // (б) slots: membership, kinds, multiplicity, required, no-slot.
  const top: ParsedElement[] = [];
  for (const node of parsed.nodes) if (node.type === 'element') top.push(node);
  const slotById = new Map<string, LayoutSlot>(layoutDef.slots.map((slot) => [slot.id, slot]));
  const assigned = new Map<string, ParsedElement[]>();

  for (const el of top) {
    const slotAttr = el.attributes['data-slot'];
    if (layoutDef.slots.length === 0) {
      if (el.slot !== undefined) {
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E212',
          offset: slotAttr?.nameRange.start ?? el.range.start,
          elementId: el.id,
          message: `раскладка «${layoutDef.id}» не имеет слотов: уберите data-slot у <${el.tag}>`,
          metrics: { tag: el.tag, slot: el.slot },
        });
      }
      continue;
    }
    if (el.slot === undefined) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E212',
        offset: el.range.start,
        elementId: el.id,
        message: `верхнеуровневый элемент <${el.tag}${el.id !== undefined ? ` data-id="${el.id}"` : ''}> без data-slot: в раскладке «${layoutDef.id}» он не будет отображён; допустимые слоты: ${layoutDef.slots.map((slot) => slot.id).join(', ')}`,
        metrics: { tag: el.tag, layout: layoutDef.id },
      });
      continue;
    }
    const slot = slotById.get(el.slot);
    if (!slot) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E212',
        offset: slotAttr?.nameRange.start ?? el.range.start,
        elementId: el.id,
        message: `слот «${el.slot}» не определён в раскладке «${layoutDef.id}»; допустимые слоты: ${layoutDef.slots.map((item) => item.id).join(', ')}`,
        metrics: { tag: el.tag, slot: el.slot, layout: layoutDef.id },
      });
      continue;
    }
    // T1.11 m1: the old `steps` form (`ul`/`ol[data-slot="steps"]` with `li`) is not
    // a step. A step is only a top-level element of the `steps` slot (catalog form:
    // one `div[data-slot="steps"]` per step); a list belongs inside a step.
    if (layoutDef.id === 'steps' && slot.id === 'steps' && (el.tag === 'ul' || el.tag === 'ol')) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E212',
        offset: slotAttr?.nameRange.start ?? el.range.start,
        elementId: el.id,
        message: `старая форма шагов: список <${el.tag} data-slot="steps"> с <li> не поддерживается — шаг это только верхнеуровневый элемент слота (data-slot="steps" на каждом шаге, как в каталоге steps); вложенный список — внутри шага`,
        metrics: { tag: el.tag, slot: el.slot, layout: layoutDef.id, reason: 'old-steps-list' },
      });
    }
    if (!slotAcceptsKind(slot, el.kind)) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E212',
        offset: slotAttr?.nameRange.start ?? el.range.start,
        elementId: el.id,
        message: `элемент <${el.tag}> (вид «${el.kind}») не подходит слоту «${slot.id}» раскладки «${layoutDef.id}»; допустимые виды: ${slot.kinds.join(', ')}`,
        metrics: { tag: el.tag, kind: el.kind, slot: slot.id, layout: layoutDef.id },
      });
    }
    const list = assigned.get(slot.id) ?? [];
    list.push(el);
    assigned.set(slot.id, list);
  }

  for (const slot of layoutDef.slots) {
    const list = assigned.get(slot.id) ?? [];
    const limit = effectiveSlotLimit(slot);
    for (let k = limit; k < list.length; k += 1) {
      const extra = list[k];
      if (!extra) continue;
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E212',
        offset: extra.range.start,
        elementId: extra.id,
        message: slot.multiple
          ? `слот «${slot.id}» допускает не более ${limit} элем. (max: ${limit}), а в слайде ${list.length}`
          : `слот «${slot.id}» допускает только один элемент (multiple: false), а в слайде ${list.length}`,
        metrics: { slot: slot.id, count: list.length, limit: Number.isFinite(limit) ? limit : -1 },
      });
    }
    if (slot.required) {
      const first = list[0];
      if (list.length === 0 || !list.some(elementHasContent)) {
        emit({
          rule: 'L006',
          severity: 'error',
          code: 'E213',
          offset: first?.range.start ?? parsed.bodyOffset,
          elementId: first?.id,
          message: first === undefined
            ? `обязательный слот «${slot.id}» раскладки «${layoutDef.id}» пуст: добавьте элемент с data-slot="${slot.id}"`
            : `обязательный слот «${slot.id}» раскладки «${layoutDef.id}» пуст: <${first.tag}> не содержит текста или изображения`,
          metrics: { slot: slot.id, layout: layoutDef.id, elements: list.length },
        });
      }
    }
  }

  // (г) <style>: only in free, one top-level block, no @import / external url / external @font-face.
  const topStyles: ParsedStyle[] = [];
  for (const style of parsed.styles) {
    // T1.10 D8: `<style>` takes no attributes at all (`onload`, `src`, `type`, `media`
    // are not checked by the element loop because `<style>` is not a ParsedElement).
    for (const name of style.attributeNames) {
      const attr = style.attributes[name];
      if (!attr) continue;
      const handler = name.startsWith('on');
      emit({
        rule: 'L012',
        severity: 'error',
        code: handler ? 'E211' : 'E214',
        offset: attr.nameRange.start,
        message: handler
          ? `атрибут «${name}» у <style> запрещён: инлайн-обработчики событий не допускаются (SPEC §4)`
          : `атрибут «${name}» у <style> запрещён: тег <style> в слайде должен быть без атрибутов (SPEC §4)`,
        metrics: { tag: 'style', attribute: name },
      });
    }
    if (!isFree) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E214',
        offset: style.startTag.start,
        message: `тег <style> разрешён только в free-слайде (раскладка «${layoutDef.id}»): для темы используйте theme/tokens.css, для вёрстки — раскладку`,
        metrics: { layout: layoutDef.id },
      });
    } else if (style.depth > 0) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E214',
        offset: style.startTag.start,
        message: 'тег <style> допустим только на верхнем уровне слайда',
        metrics: { depth: style.depth },
      });
    }
    if (style.depth === 0) topStyles.push(style);

    const css = style.cssText;
    const cssOffset = style.css.start;
    const scan = scanCss(css);
    const urlCalls = findCssUrlCalls(scan);
    // T1.10 M3: string arguments of image functions (`image-set("…" 1x)`, `image("…")`,
    // `cross-fade("…", …)`) are URL targets with the same rules as `url()`.
    const urlFunctionArgs = findCssUrlFunctionArgs(scan);

    for (const match of scan.code.matchAll(/@import\b/gi)) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E214',
        offset: cssOffset + (scan.map[match.index ?? 0] ?? 0),
        message: '@import запрещён внутри <style> (ADR-01 §3): стили слайда должны быть автономны',
      });
    }
    const fontFaces: { start: number; end: number }[] = [];
    for (const match of scan.code.matchAll(/@font-face\b[^{}]*\{([^{}]*)\}/gi)) {
      const start = match.index ?? 0;
      fontFaces.push({ start, end: start + match[0].length });
    }

    // `url()` is allowed only for `../assets/<файл>`, `#<id>` and `data:` (SPEC §4, T1.2b m1).
    // Any other target — external `http(s)://`, `//host`, `/abs`, `secret.png`, `../../x`,
    // `../assets/../x` — is E214 at the `url(` token.
    for (const call of urlCalls) {
      if (isAllowedCssUrl(call.target)) continue;
      const value = call.target.trim();
      const external = isExternalCssTarget(value);
      const inFontFace = fontFaces.some((face) => call.start >= face.start && call.start < face.end);
      let message: string;
      if (inFontFace) {
        message = external
          ? `внешний путь в @font-face запрещён: url(«${value}»); допустимы только ../assets/<файл> и data:`
          : `недопустимый путь в @font-face: url(«${value}»); допустимы только ../assets/<файл> и data:`;
      } else {
        message = external
          ? `внешний url(…) запрещён внутри <style>: url(«${value}»); допустимы только ../assets/<файл>, #<id> и data:`
          : `недопустимый url(…) внутри <style>: url(«${value}»); допустимы только ../assets/<файл>, #<id> и data:`;
      }
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E214',
        offset: cssOffset + (scan.map[call.start] ?? 0),
        message,
        metrics: { target: value, fontFace: inFontFace, external },
      });
    }
    for (const arg of urlFunctionArgs) {
      if (isAllowedCssUrl(arg.value)) continue;
      const external = isExternalCssTarget(arg.value);
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E214',
        offset: cssOffset + (arg.token.map[arg.valueIndex] ?? arg.token.rawStart),
        message: external
          ? `внешний URL «${arg.value}» в ${arg.fn}(…) внутри <style> запрещён (SPEC §4): допустимы только ../assets/<файл>, #<id> и data:`
          : `недопустимый путь в ${arg.fn}(…) внутри <style>: «${arg.value}»; допустимы только ../assets/<файл>, #<id> и data:`,
        metrics: { target: arg.value, function: arg.fn, external },
      });
    }

    // Any `https?://` in <style> is E214 (T1.2b, m1): `image-set("https://…")`,
    // `@import "https://…"`, bare URLs in strings or code. Occurrences inside a
    // `url(…)` argument are handled above (a `data:` URL may embed a namespace URL).
    // String arguments of URL functions are handled above too (M3), not by the
    // generic string scan below, so one URL yields exactly one E214.
    const inUrlRegion = (codeIndex: number): boolean =>
      urlCalls.some((call) => codeIndex >= call.start && codeIndex < call.end);
    const fnArgTokens = new Set<number>(urlFunctionArgs.map((arg) => arg.token.codeIndex));
    const externalUrlMessage = (protocol: string): string =>
      `внешний URL «${protocol}…» запрещён внутри <style> (SPEC §4): допустимы только ../assets/<файл>, #<id> и data:`;
    for (const match of scan.code.matchAll(/https?:\/\//gi)) {
      const index = match.index ?? 0;
      if (inUrlRegion(index)) continue;
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E214',
        offset: cssOffset + (scan.map[index] ?? 0),
        message: externalUrlMessage(match[0]),
        metrics: { url: match[0] },
      });
    }
    for (const token of scan.strings) {
      if (inUrlRegion(token.codeIndex)) continue;
      if (fnArgTokens.has(token.codeIndex)) continue;
      for (const match of token.value.matchAll(/https?:\/\//gi)) {
        const index = match.index ?? 0;
        emit({
          rule: 'L012',
          severity: 'error',
          code: 'E214',
          offset: cssOffset + (token.map[index] ?? token.rawStart),
          message: externalUrlMessage(match[0]),
          metrics: { url: match[0] },
        });
      }
    }

    // T1.5c K9: var(--prs-…) с неизвестным именем токена в <style> → warn L012
    // (E214, unknown-token) с позицией; проверяются только валидные по месту
    // блоки free (вне free <style> уже ошибка выше, лишние warn не нужны).
    if (isFree) {
      for (const ref of findUnknownTokenRefs(scan)) {
        emit({
          rule: 'L012',
          severity: 'warn',
          code: 'E214',
          offset: cssOffset + (scan.map[ref.codeIndex] ?? ref.codeIndex),
          message: `неизвестный токен «${ref.token}» в var(...) внутри <style>: в теме 38 токенов --prs-* (ADR-06); проверьте имя, например --prs-color-bg`,
          metrics: { reason: 'unknown-token', token: ref.token, context: 'style' },
        });
      }
    }
  }
  if (isFree && topStyles.length > 1) {
    for (const extra of topStyles.slice(1)) {
      emit({
        rule: 'L012',
        severity: 'error',
        code: 'E214',
        offset: extra.startTag.start,
        message: `в free-слайде допустим только один <style> (найдено ${topStyles.length})`,
        metrics: { styles: topStyles.length },
      });
    }
  }

  // (ж) <pre> code without class="language-…" → warning (L011, lint family).
  for (const el of parsed.allElements) {
    if (el.tag !== 'pre' || el.kind === 'diagram') continue;
    let hasLanguage = false;
    const scan = (nodes: readonly ParsedNode[]): void => {
      for (const node of nodes) {
        if (node.type !== 'element') continue;
        if (node.tag === 'code') {
          for (const token of (node.class ?? '').split(/\s+/)) {
            if (token.startsWith('language-') && token.length > 'language-'.length) hasLanguage = true;
          }
        }
        scan(node.children);
      }
    };
    scan(el.children);
    if (!hasLanguage) {
      emit({
        rule: 'L011',
        severity: 'warn',
        code: 'E218',
        offset: el.range.start,
        elementId: el.id,
        message: 'код в <pre> без <code class="language-…">: подсветка Shiki не применится; укажите язык, например class="language-ts"',
        metrics: { reason: 'missing-language' },
      });
    }
  }

  return sortIssues();
}

/**
 * Адаптер `validateSlide` под контракт компилятора `ValidateFn` (T1.5b):
 * ошибки валидации (severity `error`) бросаются как `PresentationError` с кодом
 * `E225 VALIDATION_FAILED`, позицией первой ошибки и `details: { issues, slideId }`
 * (только error-issues; предупреждения не блокируют компиляцию и в lint
 * приходят своими правилами). T1.5c: `details.warnings` дополнительно несёт
 * warn-issues валидации этого слайда (L014, L011 missing-language, L012
 * unknown-token), чтобы `lintDeck` показал их и на невалидном слайде, который
 * компилятор не рендерит. Чистый слайд (или только warn) → `undefined`.
 *
 * Использование: `compileDeck(deck, { validate: validateSlideAsFn(), ... })`.
 */
export function validateSlideAsFn(): ValidateFn {
  return (slide: Slide): void => {
    const issues = validateSlide(slide, slide.layout);
    const errors = issues.filter((issue) => issue.severity === 'error');
    const first = errors[0];
    if (first === undefined) return;
    const warnings = issues.filter((issue) => issue.severity === 'warn');
    throw new PresentationError({
      code: 'E225',
      message: `Слайд «${slide.id}» не прошёл валидацию: ${first.message}`,
      file: first.file,
      line: first.line,
      column: first.column,
      details: { issues: errors, warnings, slideId: slide.id },
    });
  };
}

/** Синоним `validateSlideAsFn` (имя из дополнения оркестратора к T1.5b). */
export const createValidateFn = validateSlideAsFn;
