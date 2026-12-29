/**
 * Theme assets and token helpers (ADR-06). The three CSS layers of the `default`
 * bundle are read from disk next to this module; `tokens.css` of a deck and the
 * bundle are parsed **only** by `parseTokensCss` of `tokens.ts` (T1.2) — the one
 * parser of the token contract — so compiler (Shiki/KaTeX/Mermaid) and browser
 * see the same values: e.g. `--prs-code-theme: github-dark` without a trailing
 * `;` before `}` is accepted here exactly as `validateTokensCss` accepts it.
 *
 * `theme.ts` no longer owns token-name or Shiki-theme lists: those constants live
 * in `tokens.ts` (the public unprefixed names and the Shiki alias of `@prs/core`
 * are re-exported from `index.ts`).
 *
 * @module theme
 */

import { readFileSync } from 'node:fs';

import { MERMAID_THEMES, parseTokensCss } from './tokens.js';

export const THEME_ASSETS = {
  defaultTokens: 'default.tokens.css',
  base: 'base.css',
  layouts: 'layouts.css',
} as const;

function readThemeFile(name: string): string {
  return readFileSync(new URL(`./theme/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
}

/** `default.tokens.css` — the 38 `--prs-*` tokens of ADR-06 on `.prs-slide`. */
export function loadDefaultTokensCss(): string {
  return readThemeFile(THEME_ASSETS.defaultTokens);
}

/** `base.css` — slide typography, only on `var(--prs-*)`. */
export function loadBaseCss(): string {
  return readThemeFile(THEME_ASSETS.base);
}

/** `layouts.css` — slot rectangles by `data-layout`/`data-slot`, only on `var(--prs-*)`. */
export function loadLayoutsCss(): string {
  return readThemeFile(THEME_ASSETS.layouts);
}

export interface TokensCssInspection {
  /** `--prs-<name>` → value (without `--prs-` prefix), later declarations win. */
  readonly tokens: Record<string, string>;
  /** Token names not in the ADR-06 set (typos, L015). */
  readonly unknownNames: string[];
  /** Rules outside the single `.prs-slide`/`:root` block, `@media`, `@import`, `@font-face` … */
  readonly foreign: string[];
}

/** Strips `/* … *\/` comments (kept for the CSS literal tests; the token grammar uses `parseTokensCss`). */
export function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** Accepted declarations of `tokens.css` as `name → value` (no `--prs-` prefix). */
function shortTokens(css: string, allowCanvas: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of parseTokensCss(css, { allowCanvas }).values) {
    out[name.slice('--prs-'.length)] = value;
  }
  return out;
}

/** Snippet of a rejected selector/at-rule, in the shape `inspectTokensCss` reported before T1.3b. */
function foreignSnippet(css: string, offset: number): string | undefined {
  let end = offset;
  let inComment = false;
  let quote: string | undefined;
  while (end < css.length) {
    const ch = css[end];
    if (inComment) {
      if (ch === '*' && css[end + 1] === '/') {
        inComment = false;
        end += 2;
        continue;
      }
      end += 1;
      continue;
    }
    if (quote !== undefined) {
      if (ch === '\\') {
        end += 2;
        continue;
      }
      if (ch === quote) quote = undefined;
      end += 1;
      continue;
    }
    if (ch === '/' && css[end + 1] === '*') {
      inComment = true;
      end += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      end += 1;
      continue;
    }
    if (ch === '{' || ch === ';') {
      end += 1;
      break;
    }
    end += 1;
  }
  const snippet = stripCssComments(css.slice(offset, end)).trim().replace(/\s+/g, ' ');
  return snippet === '' ? undefined : snippet;
}

/**
 * Inspects a `tokens.css` text through the T1.2 parser: accepted declarations
 * (both `.prs-slide` and `:root`), unknown token names and foreign CSS. This is
 * the permissive **inspection** helper; validity (L015) is decided by
 * `validateTokensCss` / `parseTokensCss` issues. Canvas tokens are accepted in
 * `tokens` for both the base bundle and a deck (the base bundle defines them;
 * a deck's `canvas-override` issue is reported by validation, not here).
 */
export function inspectTokensCss(css: string): TokensCssInspection {
  // Canvas is allowed so the base bundle's `--prs-canvas-*` values are visible
  // (they are part of the 38 names); deck overrides are rejected by L015.
  const parsed = parseTokensCss(css, { allowCanvas: true });
  const tokens: Record<string, string> = {};
  for (const [name, value] of parsed.values) tokens[name.slice('--prs-'.length)] = value;
  const unknownNames: string[] = [];
  const foreign: string[] = [];
  for (const issue of parsed.issues) {
    if (issue.reason === 'unknown-token' && issue.token !== undefined) {
      const name = issue.token.slice('--prs-'.length);
      if (!unknownNames.includes(name)) unknownNames.push(name);
    } else if (issue.reason === 'foreign-selector' || issue.reason === 'at-rule') {
      const snippet = foreignSnippet(css, issue.offset);
      if (snippet !== undefined) foreign.push(snippet);
    }
  }
  return { tokens, unknownNames, foreign };
}

/**
 * Merged tokens: bundle (`default.tokens.css`) overridden by the deck's `tokens.css`.
 * Both texts go through `parseTokensCss`; only accepted declarations count, later
 * declarations win, and a deck cannot override `--prs-canvas-*`.
 */
export function resolveTokens(bundleCss: string, deckTokensCss?: string): Record<string, string> {
  const merged = shortTokens(bundleCss, true);
  if (deckTokensCss && deckTokensCss.trim() !== '') {
    Object.assign(merged, shortTokens(deckTokensCss, false));
  }
  return merged;
}

/**
 * Skips CSS whitespace and `/* … *\/` comments starting at `from`. Used between a
 * token selector and its `{` (M1): `:root /* c *\/ {`, `:root/* c *\/{` and
 * `:root\n/* c *\/\n{` are all the same selector for the CSS parser.
 */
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
 * Normalizes a valid `tokens.css` for rendering: `:root { … }` blocks become
 * `.prs-slide { … }` so a deck override wins over the base bundle's own
 * `.prs-slide` rule from the cascade (M1). `:root` in comments/strings is left
 * alone; only a selector position followed by `{` is rewritten. Whitespace and
 * comments between the selector and `{` are trivia and are kept as written
 * (`:root /* c *\/ {` → `.prs-slide /* c *\/ {`, T1.11 M1). The same text is used
 * for static renders (inline `<style id="prs-deck-tokens">`) and for the reveal
 * theme (`assets/theme.css` in export).
 */
export function normalizeTokensCss(css: string): string {
  let out = '';
  let i = 0;
  while (i < css.length) {
    const ch = css[i];
    if (ch === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end === -1 ? css.length : end + 2;
      out += css.slice(i, stop);
      i = stop;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < css.length) {
        if (css[j] === '\\') {
          j += 2;
          continue;
        }
        if (css[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      out += css.slice(i, j);
      i = j;
      continue;
    }
    if (
      ch === ':' &&
      css.startsWith(':root', i) &&
      (i === 0 || !/[A-Za-z0-9_-]/.test(css[i - 1] ?? ''))
    ) {
      const after = skipCssTrivia(css, i + ':root'.length);
      if (css[after] === '{') {
        out += `.prs-slide${css.slice(i + ':root'.length, after)}`;
        i = after;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** Name of the Shiki theme (`--prs-code-theme`), `github-light` by default. */
export function codeTheme(tokens: Readonly<Record<string, string>>): string {
  const name = (tokens['code-theme'] ?? 'github-light').trim().replace(/^['"]|['"]$/g, '');
  return name === '' ? 'github-light' : name;
}

/** Mermaid theme (`--prs-mermaid-theme`): `base`, `neutral` or `default`. */
export function mermaidTheme(tokens: Readonly<Record<string, string>>): string {
  const name = (tokens['mermaid-theme'] ?? 'base').trim().replace(/^['"]|['"]$/g, '');
  return MERMAID_THEMES.includes(name) ? name : 'base';
}

/** Resolves `var(--prs-…)` references inside a token value (one level is enough for v1). */
export function tokenValue(tokens: Readonly<Record<string, string>>, name: string): string {
  const raw = tokens[name] ?? '';
  return raw.replace(/var\(--prs-([a-z0-9-]+)\)/g, (_, ref: string) => tokens[ref] ?? '');
}

/**
 * `themeVariables` for Mermaid `theme: 'base'` from the slide tokens (ADR-05 §3):
 * lines/text follow `--prs-color-fg`, accents `--prs-color-accent`, borders
 * `--prs-color-border`, font `--prs-font-text`; node fill is the light
 * `--prs-color-table-header-bg` so labels stay readable in any theme.
 */
export function mermaidThemeVariables(tokens: Readonly<Record<string, string>>): Record<string, string> {
  const v = (name: string, fallback: string): string => tokenValue(tokens, name) || fallback;
  const bg = v('color-bg', '#ffffff');
  const fg = v('color-fg', '#1f2328');
  const accent = v('color-accent', '#2563eb');
  const border = v('color-border', '#d1d9e0');
  const codeBg = v('color-code-bg', '#f6f8fa');
  const headBg = v('color-table-header-bg', '#eef1f4');
  return {
    fontFamily: v('font-text', 'Inter, sans-serif'),
    fontSize: v('size-body', '32px').replace(/px$/, ''),
    primaryColor: accent,
    primaryTextColor: fg,
    primaryBorderColor: accent,
    nodeBkg: headBg,
    nodeBorder: accent,
    nodeTextColor: fg,
    titleColor: fg,
    textColor: fg,
    secondaryColor: codeBg,
    tertiaryColor: headBg,
    lineColor: fg,
    text_color: fg,
    background: bg,
    mainBkg: bg,
    clusterBkg: codeBg,
    clusterBorder: border,
    edgeLabelBackground: bg,
    noteBkgColor: codeBg,
    noteBorderColor: border,
    noteTextColor: fg,
    actorBkg: bg,
    actorBorder: accent,
    actorTextColor: fg,
    actorLineColor: fg,
    signalColor: fg,
    signalTextColor: fg,
    labelBoxBkgColor: codeBg,
    labelBoxBorderColor: border,
    labelTextColor: fg,
    loopTextColor: fg,
    activationBorderColor: border,
    activationBkgColor: headBg,
    sequenceNumberColor: bg,
  };
}
