/**
 * Theme tokens (ADR-06): the 38 `--prs-*` names of the v1 set, the value
 * formats allowed in `theme/tokens.css`, and the CSS-variable parser shared by
 * the deck override file and the base theme bundle (`theme/default.tokens.css`,
 * created in T1.3).
 *
 * `parseTokensCss(text)` is intentionally a **validator**, not a permissive CSS
 * parser: a deck `tokens.css` may contain only `.prs-slide { … }` / `:root { … }`
 * blocks with `--prs-<name>: <value>;` declarations for tokens of the v1 set
 * (ADR-06 §3). Everything else is reported as an issue with a 1-based
 * `line:column`; `validateTokensCss` turns those into `L015` issues.
 *
 * @module tokens
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bundledThemes } from 'shiki';

import { PresentationError, offsetToLineColumn, lineStarts } from './errors.js';

/** Directory of the base theme bundles (`packages/core/src/theme`). */
export const THEME_DIR = join(dirname(fileURLToPath(import.meta.url)), 'theme');

export const DEFAULT_THEME = 'default';

/** How a token value is checked (ADR-06 §3). */
export type TokenKind = 'font' | 'px' | 'number' | 'color' | 'code-theme' | 'mermaid-theme' | 'canvas';

export interface TokenSpec {
  readonly name: string;
  readonly kind: TokenKind;
}

/**
 * The 38 token names of ADR-06 §2 in table order. Default **values** live in
 * `theme/default.tokens.css` (T1.3) — this list is the name contract used to
 * reject new/typo names and the value format each name must satisfy.
 */
export const THEME_TOKEN_SPECS: readonly TokenSpec[] = [
  { name: '--prs-font-text', kind: 'font' },
  { name: '--prs-font-heading', kind: 'font' },
  { name: '--prs-font-code', kind: 'font' },
  { name: '--prs-font-math', kind: 'font' },
  { name: '--prs-size-h1', kind: 'px' },
  { name: '--prs-size-h2', kind: 'px' },
  { name: '--prs-size-h3', kind: 'px' },
  { name: '--prs-size-body', kind: 'px' },
  { name: '--prs-size-small', kind: 'px' },
  { name: '--prs-size-caption', kind: 'px' },
  { name: '--prs-size-code', kind: 'px' },
  { name: '--prs-size-table', kind: 'px' },
  { name: '--prs-line-height', kind: 'number' },
  { name: '--prs-line-height-code', kind: 'number' },
  { name: '--prs-weight-heading', kind: 'number' },
  { name: '--prs-color-bg', kind: 'color' },
  { name: '--prs-color-fg', kind: 'color' },
  { name: '--prs-color-muted', kind: 'color' },
  { name: '--prs-color-accent', kind: 'color' },
  { name: '--prs-color-border', kind: 'color' },
  { name: '--prs-color-code-bg', kind: 'color' },
  { name: '--prs-color-table-header-bg', kind: 'color' },
  { name: '--prs-color-quote-border', kind: 'color' },
  { name: '--prs-space-slide', kind: 'px' },
  { name: '--prs-space-title', kind: 'px' },
  { name: '--prs-space-element', kind: 'px' },
  { name: '--prs-space-column', kind: 'px' },
  { name: '--prs-code-radius', kind: 'px' },
  { name: '--prs-code-padding', kind: 'px' },
  { name: '--prs-code-theme', kind: 'code-theme' },
  { name: '--prs-table-border-width', kind: 'px' },
  { name: '--prs-table-cell-pad-x', kind: 'px' },
  { name: '--prs-table-cell-pad-y', kind: 'px' },
  { name: '--prs-math-scale-inline', kind: 'number' },
  { name: '--prs-math-color', kind: 'color' },
  { name: '--prs-mermaid-theme', kind: 'mermaid-theme' },
  { name: '--prs-canvas-width', kind: 'canvas' },
  { name: '--prs-canvas-height', kind: 'canvas' },
];

/** 38 names of ADR-06 §2 in table order (T3.7 added --prs-size-caption). */
export const THEME_TOKEN_NAMES: readonly string[] = THEME_TOKEN_SPECS.map((spec) => spec.name);

/**
 * The same 38 names without the `--prs-` prefix (the historical `TOKEN_NAMES`
 * export of `@prs/core`): derived from `THEME_TOKEN_SPECS`, never a second list.
 */
export const TOKEN_NAMES: readonly string[] = THEME_TOKEN_NAMES.map((name) => name.slice('--prs-'.length));

const SPEC_BY_NAME: ReadonlyMap<string, TokenSpec> = new Map(THEME_TOKEN_SPECS.map((spec) => [spec.name, spec]));

/**
 * Shiki theme names come from the installed package (`bundledThemes`), never
 * from a hardcoded list: `--prs-code-theme` must be one of these.
 */
export const SHIKI_THEME_NAMES: readonly string[] = Object.freeze(Object.keys(bundledThemes));

const SHIKI_THEME_SET: ReadonlySet<string> = new Set(SHIKI_THEME_NAMES);

/** Only themes that are recoloured through `themeVariables` (ADR-06 §3). */
export const MERMAID_THEMES: readonly string[] = ['base', 'neutral', 'default'];

export type TokenIssueReason =
  | 'unknown-token'
  | 'canvas-override'
  | 'invalid-value'
  | 'foreign-selector'
  | 'at-rule'
  | 'foreign-declaration'
  | 'syntax'
  | 'unclosed-comment'
  | 'empty-value';

/** One rejected construct of `tokens.css`; `line`/`column` are 1-based. */
export interface TokenIssue {
  readonly reason: TokenIssueReason;
  readonly message: string;
  readonly offset: number;
  readonly line: number;
  readonly column: number;
  readonly token?: string;
}

/** An accepted `--prs-*: value;` declaration. */
export interface TokenDeclaration {
  readonly name: string;
  readonly value: string;
  /** Position of the token name (1-based). */
  readonly line: number;
  readonly column: number;
  /** Position of the value (1-based). */
  readonly valueLine: number;
  readonly valueColumn: number;
}

export interface TokensCssResult {
  /** Valid declarations only; duplicate names — last valid declaration wins. */
  readonly values: Map<string, string>;
  readonly declarations: TokenDeclaration[];
  readonly issues: TokenIssue[];
}

export interface ParseTokensCssOptions {
  /**
   * Base bundles (`theme/default.tokens.css`, T1.3) legitimately define the
   * canvas tokens; deck overrides (`allowCanvas` false, default) may not.
   * Only `loadTokens` sets this to `true`.
   */
  readonly allowCanvas?: boolean | undefined;
}

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const VAR_COLOR_RE = /^var\(\s*(--prs-color-[a-z0-9-]+)\s*\)$/;
const PX_RE = /^\d+(?:\.\d+)?px$/;
const NUMBER_RE = /^(?:\d+(?:\.\d+)?|\.\d+)$/;
const FONT_VAR_RE = /^var\(\s*(--prs-font-[a-z0-9-]+)\s*\)$/;
const FONT_STACK_RE = /^[A-Za-z0-9 ,"'._-]+$/;

function isRgbValue(value: string): boolean {
  const match = /^rgb\(\s*([^()]+?)\s*\)$/i.exec(value);
  if (!match) return false;
  const inner = match[1] ?? '';
  const parts = inner.includes(',') ? inner.split(',').map((part) => part.trim()) : inner.split(/\s+/);
  if (parts.length !== 3) return false;
  return parts.every((part) => {
    const parsed = /^(\d+(?:\.\d+)?)(%?)$/.exec(part);
    if (!parsed) return false;
    const amount = Number(parsed[1]);
    return parsed[2] === '%' ? amount <= 100 : amount <= 255;
  });
}

function isFontValue(value: string): boolean {
  const variable = FONT_VAR_RE.exec(value);
  if (variable) {
    const target = SPEC_BY_NAME.get(variable[1] ?? '');
    return target?.kind === 'font';
  }
  if (!FONT_STACK_RE.test(value)) return false;
  if (!/[A-Za-z]/.test(value)) return false;
  const quotes = (value.match(/"/g) ?? []).length;
  if (quotes % 2 !== 0) return false;
  const singleQuotes = (value.match(/'/g) ?? []).length;
  return singleQuotes % 2 === 0;
}

/** Value check for an existing token; returns a Russian error message or `undefined`. */
function checkTokenValue(spec: TokenSpec, value: string, allowCanvas: boolean): string | undefined {
  switch (spec.kind) {
    case 'color': {
      if (HEX_COLOR_RE.test(value) || isRgbValue(value)) return undefined;
      const variable = VAR_COLOR_RE.exec(value);
      if (variable) {
        const target = SPEC_BY_NAME.get(variable[1] ?? '');
        if (target?.kind === 'color') return undefined;
        return `недопустимое значение цвета для «${spec.name}»: ссылка «${value}» должна указывать на цветовой токен --prs-color-*`;
      }
      return `недопустимое значение цвета для «${spec.name}»: «${value}»; ожидается #rgb, #rrggbb, rgb(…) или var(--prs-color-*)`;
    }
    case 'px': {
      if (PX_RE.test(value)) return undefined;
      return `недопустимое значение размера для «${spec.name}»: «${value}»; ожидается число с px, например 32px`;
    }
    case 'number': {
      if (!NUMBER_RE.test(value)) {
        return `недопустимое значение для «${spec.name}»: «${value}»; ожидается безразмерное число, например 1.4`;
      }
      const amount = Number(value);
      if (spec.name === '--prs-weight-heading' && (!Number.isInteger(amount) || amount < 1 || amount > 1000)) {
        return `недопустимый вес шрифта для «${spec.name}»: «${value}»; ожидается целое число 1–1000`;
      }
      if (spec.name !== '--prs-weight-heading' && amount <= 0) {
        return `недопустимое значение для «${spec.name}»: «${value}»; ожидается положительное безразмерное число`;
      }
      return undefined;
    }
    case 'font': {
      if (isFontValue(value)) return undefined;
      return `недопустимое значение шрифта для «${spec.name}»: «${value}»; ожидается стек шрифтов или var(--prs-font-*)`;
    }
    case 'code-theme': {
      if (SHIKI_THEME_SET.has(value)) return undefined;
      return `недопустимая тема Shiki «${value}» для «${spec.name}»: имя должно входить в bundledThemes пакета shiki (например, github-light)`;
    }
    case 'mermaid-theme': {
      if (MERMAID_THEMES.includes(value)) return undefined;
      return `недопустимая тема Mermaid «${value}» для «${spec.name}»: допустимы ${MERMAID_THEMES.join(', ')}`;
    }
    case 'canvas': {
      if (!allowCanvas) return `«${spec.name}» не переопределяется: размер холста фиксирован (1920×1080)`;
      if (/^\d+(?:\.\d+)?(?:px)?$/.test(value)) return undefined;
      return `недопустимое значение размера холста для «${spec.name}»: «${value}»; ожидается число (1920 или 1920px)`;
    }
    default:
      return `неизвестный вид токена «${spec.name}»`;
  }
}

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

function isIdentChar(ch: string): boolean {
  return /[-_a-zA-Z0-9]/.test(ch) || ch.charCodeAt(0) >= 0x80;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ');
}

/**
 * Parses/validates a `tokens.css` text. Never throws: every malformed construct
 * is an issue with an offset and 1-based `line:column`. `values` contains only
 * accepted declarations.
 */
export function parseTokensCss(text: string, options: ParseTokensCssOptions = {}): TokensCssResult {
  const allowCanvas = options.allowCanvas === true;
  const starts = lineStarts(text);
  const issues: TokenIssue[] = [];
  const declarations: TokenDeclaration[] = [];
  const values = new Map<string, string>();
  const n = text.length;
  let i = 0;

  const loc = (offset: number): { line: number; column: number } => offsetToLineColumn(text, offset, starts);
  const reported = new Set<string>();
  const addIssue = (reason: TokenIssueReason, offset: number, message: string, token?: string): void => {
    // The same unclosed comment can be reached through several recovery paths; report it once, at its start.
    const key = `${reason}:${offset}`;
    if (reported.has(key)) return;
    reported.add(key);
    const pos = loc(offset);
    const issue: { -readonly [K in keyof TokenIssue]: TokenIssue[K] } = {
      reason,
      message,
      offset,
      line: pos.line,
      column: pos.column,
    };
    if (token !== undefined) issue.token = token;
    issues.push(issue);
  };

  /**
   * `pos` points at an opening comment marker; returns the index after the
   * closing marker. An unclosed comment is reported at its opening marker
   * (T1.2b) and eats the rest of the file.
   */
  const skipComment = (pos: number): number => {
    const end = text.indexOf('*/', pos + 2);
    if (end === -1) {
      addIssue('unclosed-comment', pos, 'незакрытый комментарий /* … */ в tokens.css');
      return n;
    }
    return end + 2;
  };

  /** Skips whitespace and comments; an unclosed comment is an issue at the comment start and eats the rest. */
  const skipTrivia = (pos: number): number => {
    let p = pos;
    while (p < n) {
      if (isWs(text[p] ?? '')) {
        p += 1;
        continue;
      }
      if (text[p] === '/' && text[p + 1] === '*') {
        p = skipComment(p);
        if (p >= n) return n;
        continue;
      }
      break;
    }
    return p;
  };

  /** `pos` is at a quote; returns the index after the closing quote (or before a newline/EOF when unterminated). */
  const skipString = (pos: number): number => {
    const quote = text[pos];
    let p = pos + 1;
    while (p < n) {
      const ch = text[p];
      if (ch === '\\') {
        p += 2;
        continue;
      }
      if (ch === quote) return p + 1;
      if (ch === '\n') return p;
      p += 1;
    }
    return n;
  };

  /** `pos` is after `{`; returns the index after the matching `}` (or `n` on EOF). */
  const skipBlock = (pos: number): number => {
    let p = pos;
    let depth = 1;
    while (p < n) {
      const ch = text[p];
      if (ch === '/' && text[p + 1] === '*') {
        p = skipComment(p);
        if (p >= n) return n;
        continue;
      }
      if (ch === '"' || ch === "'") {
        p = skipString(p);
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return p + 1;
      }
      p += 1;
    }
    return n;
  };

  /** `pos` is at `@`; reports the at-rule and skips its statement/block. Returns the next index. */
  const consumeAtRule = (pos: number): number => {
    let p = pos + 1;
    while (p < n && isIdentChar(text[p] ?? '')) p += 1;
    const name = text.slice(pos + 1, p);
    if (name.toLowerCase() === 'import') {
      addIssue('at-rule', pos, '@import запрещён в tokens.css: тема содержит только переопределения --prs-*');
    } else {
      addIssue('at-rule', pos, `at-rule «@${name}» запрещён в tokens.css: допустимы только блоки .prs-slide { … } и :root { … }`);
    }
    while (p < n) {
      const ch = text[p];
      if (ch === '/' && text[p + 1] === '*') {
        p = skipComment(p);
        continue;
      }
      if (ch === '"' || ch === "'") {
        p = skipString(p);
        continue;
      }
      if (ch === ';') return p + 1;
      if (ch === '{') return skipBlock(p + 1);
      p += 1;
    }
    return n;
  };

  /** Recovery after a broken declaration: skip to `;` (after it), `}` (at it) or a `{…}` block (after it). */
  const recover = (pos: number): number => {
    let p = pos;
    while (p < n) {
      const ch = text[p];
      if (ch === '/' && text[p + 1] === '*') {
        p = skipComment(p);
        continue;
      }
      if (ch === '"' || ch === "'") {
        p = skipString(p);
        continue;
      }
      if (ch === ';') return p + 1;
      if (ch === '}') return p;
      if (ch === '{') return skipBlock(p + 1);
      p += 1;
    }
    return n;
  };

  while (i < n) {
    i = skipTrivia(i);
    if (i >= n) break;
    const start = i;
    const ch = text[i];
    if (ch === '}') {
      addIssue('syntax', i, 'лишняя закрывающая скобка «}» в tokens.css');
      i += 1;
      continue;
    }
    if (ch === '@') {
      i = consumeAtRule(i);
      continue;
    }
    // Selector: everything up to the first `{` outside strings/comments.
    let j = i;
    while (j < n) {
      const c = text[j];
      if (c === '/' && text[j + 1] === '*') {
        j = skipComment(j);
        continue;
      }
      if (c === '"' || c === "'") {
        j = skipString(j);
        continue;
      }
      if (c === '{' || c === ';' || c === '}') break;
      j += 1;
    }
    if (j >= n || text[j] !== '{') {
      const snippet = text.slice(start, Math.min(j + 1, n)).trim();
      addIssue('syntax', start, `ожидается блок «.prs-slide { … }» или «:root { … }»; получено «${snippet}»`);
      i = j < n && text[j] === ';' ? j + 1 : Math.max(j, start + 1);
      if (j >= n) break;
      continue;
    }
    const selector = stripComments(text.slice(start, j)).trim().replace(/\s+/g, ' ');
    i = j + 1;
    if (selector !== '.prs-slide' && selector !== ':root') {
      addIssue('foreign-selector', start, `посторонний селектор «${selector}»: в tokens.css допустимы только .prs-slide и :root`);
      i = skipBlock(i);
      continue;
    }

    // Declarations of an allowed block.
    let blockEnded = false;
    while (i < n) {
      i = skipTrivia(i);
      if (i >= n) break;
      const c = text[i];
      if (c === '}') {
        i += 1;
        blockEnded = true;
        break;
      }
      if (c === ';') {
        i += 1;
        continue;
      }
      if (c === '@') {
        i = consumeAtRule(i);
        continue;
      }
      const declStart = i;
      let p = i;
      while (p < n && isIdentChar(text[p] ?? '')) p += 1;
      const name = text.slice(declStart, p);
      let colon = p;
      while (colon < n) {
        const c2 = text[colon];
        if (c2 === '/' && text[colon + 1] === '*') {
          const next = skipComment(colon);
          if (next >= n) {
            colon = n;
            break;
          }
          colon = next;
          continue;
        }
        if (isWs(c2 ?? '')) {
          colon += 1;
          continue;
        }
        break;
      }
      if (colon >= n || text[colon] !== ':') {
        if (name === '') {
          addIssue('syntax', declStart, 'посторонний CSS в tokens.css: ожидается объявление вида --prs-<имя>: значение;');
        } else {
          addIssue('syntax', declStart, `ожидается объявление вида --prs-<имя>: значение; (получено «${name}»)`);
        }
        i = recover(declStart);
        continue;
      }

      let valuePos = colon + 1;
      let valueSwallowed = false;
      // Skip whitespace/comments between `:` and the value.
      for (;;) {
        if (valuePos < n && isWs(text[valuePos] ?? '')) {
          valuePos += 1;
          continue;
        }
        if (text[valuePos] === '/' && text[valuePos + 1] === '*') {
          const end = text.indexOf('*/', valuePos + 2);
          if (end === -1) {
            // Reported at the opening `/*` (skipComment); nothing follows the comment.
            skipComment(valuePos);
            valuePos = n;
            valueSwallowed = true;
          } else {
            valuePos = end + 2;
          }
          continue;
        }
        break;
      }
      let v = valuePos;
      let paren = 0;
      let valueEnd = n;
      let terminator: ';' | '}' | '{' | 'eof' = 'eof';
      let unterminatedComment = false;
      while (v < n) {
        const c3 = text[v];
        if (c3 === '/' && text[v + 1] === '*') {
          const end = text.indexOf('*/', v + 2);
          if (end === -1) {
            skipComment(v);
            unterminatedComment = true;
            v = n;
            break;
          }
          v = end + 2;
          continue;
        }
        if (c3 === '"' || c3 === "'") {
          v = skipString(v);
          continue;
        }
        if (c3 === '(') {
          paren += 1;
          v += 1;
          continue;
        }
        if (c3 === ')') {
          if (paren > 0) paren -= 1;
          v += 1;
          continue;
        }
        if (paren === 0 && (c3 === ';' || c3 === '}' || c3 === '{')) {
          valueEnd = v;
          terminator = c3;
          break;
        }
        v += 1;
      }
      const value = stripComments(text.slice(valuePos, valueEnd)).trim();
      const spec = SPEC_BY_NAME.get(name);
      let ok = true;
      if (!name.startsWith('--prs-')) {
        ok = false;
        if (name.startsWith('--')) {
          addIssue('foreign-declaration', declStart, `посторонняя переменная «${name}»: в tokens.css допустимы только токены --prs-*`, name);
        } else {
          addIssue('foreign-declaration', declStart, `постороннее свойство «${name}»: в tokens.css допустимы только объявления --prs-<имя>: значение;`, name);
        }
      } else if (!spec) {
        ok = false;
        addIssue(
          'unknown-token',
          declStart,
          `новый токен «${name}» не входит в набор 38 токенов --prs-* (ADR-06): переопределять можно только существующие имена`,
          name,
        );
      } else if (spec.kind === 'canvas' && !allowCanvas) {
        ok = false;
        addIssue('canvas-override', declStart, `«${name}» не переопределяется: размер холста фиксирован (1920×1080)`, name);
      } else if (valueSwallowed || unterminatedComment) {
        // The unclosed comment (already reported at its opening `/*`) swallowed the value.
        ok = false;
      } else if (terminator === '{') {
        // `{` right after the value is a grammar error (ADR-06 §3, T1.2b): the value is not accepted.
        ok = false;
        addIssue(
          'invalid-value',
          v,
          `недопустимое значение токена «${name}»: «{» сразу после значения запрещена (ADR-06 §3); значение не принято`,
          name,
        );
      } else if (value === '') {
        ok = false;
        addIssue('empty-value', valuePos, `пустое значение токена «${name}»`, name);
      } else {
        const error = checkTokenValue(spec, value, allowCanvas);
        if (error !== undefined) {
          ok = false;
          addIssue('invalid-value', valuePos, error, name);
        }
      }
      if (ok && spec) {
        const nameLoc = loc(declStart);
        const valueLoc = loc(valuePos);
        declarations.push({
          name,
          value,
          line: nameLoc.line,
          column: nameLoc.column,
          valueLine: valueLoc.line,
          valueColumn: valueLoc.column,
        });
        values.set(name, value);
      }
      if (terminator === ';') i = v + 1;
      else if (terminator === '}') i = v;
      else if (terminator === '{') i = skipBlock(v + 1);
      else i = n;
    }
    if (!blockEnded && i >= n) {
      addIssue('syntax', start, `незакрытый блок «${selector} { … }» в tokens.css`);
      break;
    }
  }

  // Declaration order in `declarations` is source order; issues are sorted for determinism.
  issues.sort((a, b) => a.offset - b.offset || a.message.localeCompare(b.message));
  return { values, declarations, issues };
}

/**
 * Loads a base theme bundle (`theme/<theme>.tokens.css`) as `name → value`.
 * The `default` bundle is added by T1.3; until it exists this throws `E010`.
 * Invalid bundle content → `E220` with the first issue's position.
 */
export function loadTokens(theme: string = DEFAULT_THEME): Map<string, string> {
  const display = `theme/${theme}.tokens.css`;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(theme)) {
    throw new PresentationError({ code: 'E220', file: display, message: `недопустимый идентификатор темы «${theme}»: ожидается ^[a-z0-9]+(-[a-z0-9]+)*$` });
  }
  const file = join(THEME_DIR, `${theme}.tokens.css`);
  if (!existsSync(file)) {
    throw new PresentationError({
      code: 'E010',
      file: display,
      message: `файл базовой темы «${display}» не найден: бандл поставляется в packages/core/src/theme (T1.3)`,
    });
  }
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    throw new PresentationError({ code: 'E011', file: display, message: `не удалось прочитать «${display}»`, cause: error });
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  // The base bundle defines the fixed-canvas tokens; deck overrides cannot.
  const parsed = parseTokensCss(text, { allowCanvas: true });
  const first = parsed.issues[0];
  if (first) {
    throw new PresentationError({
      code: 'E220',
      file: display,
      line: first.line,
      column: first.column,
      message: `базовый бандл темы «${theme}» невалиден: ${first.message}`,
      details: { issues: parsed.issues },
    });
  }
  return parsed.values;
}
