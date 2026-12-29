/**
 * Shared CSS `url()` / `@import` scanner (T1.11 M2): case-insensitive function and
 * at-rule names, CSS escapes decoded (`URL(…)`, `Url(…)`, `u\72l(…)`,
 * `@\69mport …`), comments and string literals handled, and raw source spans
 * preserved so callers can rewrite just the URL value.
 *
 * The decoding rules mirror the CSS scanner of `validate.ts` (the reference):
 * hex escapes consume up to six hex digits plus one optional whitespace, but the
 * scan stops early once it has produced a printable ASCII character, so
 * `l\65ft` reads as `left` and `u\72l(` as `url(` while a hex letter directly
 * after an escape stays literal; `\` + newline is a line continuation.
 *
 * @module css-url
 */

function isCssWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isHexDigit(ch: string | undefined): boolean {
  return ch !== undefined && ((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F'));
}

/** Decodes one CSS escape starting at `css[i] === '\\'` (same rules as `validate.ts`). */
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
  /** Index of the U+0001 placeholder in `code`. */
  readonly codeIndex: number;
  /** Raw offset of the opening quote. */
  readonly rawStart: number;
  /** Raw offset just past the closing quote (or the end of the text if unterminated). */
  readonly rawEnd: number;
  readonly closed: boolean;
  /** Decoded string content (CSS escapes decoded). */
  readonly value: string;
}

interface CssScan {
  /** Code view: comments → a space, string literals → one U+0001 placeholder, escapes decoded. */
  readonly code: string;
  /** Raw offset of every `code` character. */
  readonly map: readonly number[];
  readonly strings: readonly CssStringToken[];
}

function scanCss(css: string): CssScan {
  const chars: string[] = [];
  const map: number[] = [];
  const strings: CssStringToken[] = [];
  const push = (text: string, raw: number): void => {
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
      push(' ', i);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const valueChars: string[] = [];
      let j = i + 1;
      let closed = false;
      while (j < css.length) {
        const c = css[j] as string;
        if (c === '\\') {
          const esc = readCssEscape(css, j);
          valueChars.push(esc.text);
          j = esc.next;
          continue;
        }
        if (c === quote) {
          j += 1;
          closed = true;
          break;
        }
        if (c === '\n' || c === '\r') break;
        valueChars.push(c);
        j += 1;
      }
      strings.push({ codeIndex: chars.length, rawStart: i, rawEnd: j, closed, value: valueChars.join('') });
      push('\u0001', i);
      i = j;
      continue;
    }
    if (ch === '\\') {
      const esc = readCssEscape(css, i);
      push(esc.text, i);
      i = esc.next;
      continue;
    }
    push(ch, i);
    i += 1;
  }
  return { code: chars.join(''), map, strings };
}

/** A `url(…)` occurrence in a CSS text with raw source spans. */
export interface CssUrlToken {
  /** Raw offset of the `u` that starts the (decoded) `url(` token. */
  readonly index: number;
  /** Raw offset just past the closing `)` (or the end of the argument when unclosed). */
  readonly end: number;
  /** Decoded, trimmed URL value (quotes stripped, CSS escapes decoded). */
  readonly value: string;
  /** Raw offset of the first value character (inside quotes, if quoted). */
  readonly valueStart: number;
  /** Raw offset just past the last value character (before the closing quote, if quoted). */
  readonly valueEnd: number;
}

/** An `@import "…"` / `@import '…'` occurrence in a CSS text with raw source spans. */
export interface CssImportToken {
  /** Raw offset of the `@` that starts the (decoded) `@import` at-rule. */
  readonly index: number;
  /** Raw offset just past the closing quote. */
  readonly end: number;
  /** Decoded URL value. */
  readonly value: string;
  /** Raw offset of the first value character (inside the quotes). */
  readonly valueStart: number;
  /** Raw offset just past the last value character (before the closing quote). */
  readonly valueEnd: number;
}

/** Finds every `url(…)` call of a CSS text: `URL(`, `Url(`, `u\72l(` all count. */
export function scanCssUrls(css: string): CssUrlToken[] {
  const { code, map, strings } = scanCss(css);
  const stringAt = new Map<number, CssStringToken>();
  for (const token of strings) stringAt.set(token.codeIndex, token);
  const calls: CssUrlToken[] = [];
  const re = /url\(/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    const start = match.index;
    const prev = start > 0 ? code[start - 1] : undefined;
    // Part of a longer identifier/function name (`myurl(`, `-url(`) is not `url(`.
    if (prev !== undefined && /[A-Za-z0-9_-]/.test(prev)) continue;
    let p = start + 4;
    while (p < code.length && isCssWhitespace(code[p])) p += 1;
    let value: string;
    let valueStart: number;
    let valueEnd: number;
    let afterArg: number;
    const token = stringAt.get(p);
    if (token) {
      value = token.value;
      valueStart = token.rawStart + 1;
      valueEnd = token.closed ? token.rawEnd - 1 : token.rawEnd;
      afterArg = p + 1;
    } else {
      let q = p;
      while (q < code.length && code[q] !== ')' && code[q] !== '\u0001') q += 1;
      let vs = p;
      while (vs < q && isCssWhitespace(code[vs])) vs += 1;
      let ve = q;
      while (ve > vs && isCssWhitespace(code[ve - 1])) ve -= 1;
      value = code.slice(vs, ve);
      valueStart = vs < q ? (map[vs] ?? map[p] ?? 0) : (map[p] ?? map[start] ?? 0);
      valueEnd = vs < q ? (map[ve] ?? map[q] ?? css.length) : valueStart;
      afterArg = q;
    }
    let close = afterArg;
    while (close < code.length && isCssWhitespace(code[close])) close += 1;
    const end = code[close] === ')' ? close + 1 : Math.max(afterArg, p);
    calls.push({
      index: map[start] ?? start,
      end: map[end] ?? css.length,
      value,
      valueStart,
      valueEnd,
    });
    re.lastIndex = Math.max(end, start + 4);
  }
  return calls;
}

/** Finds every `@import "…"` / `@import '…'` of a CSS text (the `url(…)` form is in `scanCssUrls`). */
export function scanCssImports(css: string): CssImportToken[] {
  const { code, map, strings } = scanCss(css);
  const stringAt = new Map<number, CssStringToken>();
  for (const token of strings) stringAt.set(token.codeIndex, token);
  const imports: CssImportToken[] = [];
  const re = /@import\b/gi;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    const start = match.index;
    const prev = start > 0 ? code[start - 1] : undefined;
    if (prev !== undefined && /[A-Za-z0-9_-]/.test(prev)) continue;
    let p = start + '@import'.length;
    while (p < code.length && isCssWhitespace(code[p])) p += 1;
    const token = stringAt.get(p);
    if (!token) continue;
    imports.push({
      index: map[start] ?? start,
      end: map[p + 1] ?? css.length,
      value: token.value,
      valueStart: token.rawStart + 1,
      valueEnd: token.closed ? token.rawEnd - 1 : token.rawEnd,
    });
    re.lastIndex = p + 1;
  }
  return imports;
}

/** Encodes an export/build target path for use inside a CSS `url()` or a `src` attribute. */
export function encodeCssUrlTarget(target: string): string {
  return target
    .split('/')
    .map((part) =>
      encodeURIComponent(part).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`),
    )
    .join('/');
}
