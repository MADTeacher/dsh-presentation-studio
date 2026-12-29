import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  MERMAID_THEMES,
  SHIKI_THEME_NAMES,
  SHIKI_THEMES,
  THEME_TOKEN_NAMES,
  TOKEN_NAMES,
  codeTheme,
  inspectTokensCss,
  loadBaseCss,
  loadDefaultTokensCss,
  loadLayoutsCss,
  mermaidTheme,
  mermaidThemeVariables,
  normalizeTokensCss,
  parseTokensCss,
  resolveTokens,
  stripCssComments,
} from '@prs/core';

const coreSrc = resolve(import.meta.dirname, '../../../core/src');

describe('theme: default.tokens.css', () => {
  const css = loadDefaultTokensCss();

  it('38 токенов ADR-06 (T3.7: + --prs-size-caption), все на .prs-slide', () => {
    const names = [...css.matchAll(/--prs-([a-z0-9-]+)\s*:/g)].map((m) => m[1]);
    expect(names).toHaveLength(38);
    expect([...names].sort()).toEqual([...TOKEN_NAMES].sort());
    expect(css).toMatch(/^[\s\S]*\.prs-slide\s*\{/);
    const inspection = inspectTokensCss(css);
    expect(inspection.unknownNames).toEqual([]);
    expect(inspection.foreign).toEqual([]);
  });

  it('значения default совпадают с ADR-06 (выборочно)', () => {
    const { tokens } = inspectTokensCss(css);
    expect(tokens['font-text']).toBe('"Inter", "Segoe UI", system-ui, sans-serif');
    expect(tokens['size-h1']).toBe('72px');
    expect(tokens['size-small']).toBe('24px');
    expect(tokens['size-caption']).toBe('28px');
    expect(tokens['color-accent']).toBe('#2563eb');
    expect(tokens['space-slide']).toBe('96px');
    expect(tokens['code-theme']).toBe('github-light');
    expect(tokens['mermaid-theme']).toBe('base');
    expect(tokens['canvas-width']).toBe('1920px');
    expect(tokens['color-quote-border']).toBe('var(--prs-color-accent)');
  });

  it('inspectTokensCss: переопределения из tokens.css деки, :root эквивалентен', () => {
    const deck = '/* комментарий */\n:root {\n  --prs-color-accent: #ff0000;\n  --prs-size-body: 30px;\n}\n';
    const { tokens, unknownNames, foreign } = inspectTokensCss(deck);
    expect(tokens).toEqual({ 'color-accent': '#ff0000', 'size-body': '30px' });
    expect(unknownNames).toEqual([]);
    expect(foreign).toEqual([]);
    expect(resolveTokens(css, deck)['color-accent']).toBe('#ff0000');
    expect(resolveTokens(css, deck)['color-fg']).toBe('#1f2328');
  });

  it('inspectTokensCss: новое имя и посторонний CSS — в unknownNames/foreign (L015)', () => {
    const deck = '.prs-slide { --prs-color-accentt: #fff; }\nbody { color: red; }\n@import url(x.css);\n';
    const { unknownNames, foreign } = inspectTokensCss(deck);
    expect(unknownNames).toEqual(['color-accentt']);
    expect(foreign).toEqual(expect.arrayContaining(['body {', '@import url(x.css);']));
    expect(stripCssComments('a/* x */b')).toBe('ab');
  });

  it('codeTheme/mermaidTheme: из токенов, с fallback', () => {
    expect(codeTheme({})).toBe('github-light');
    expect(codeTheme({ 'code-theme': ' one-dark-pro ' })).toBe('one-dark-pro');
    expect(SHIKI_THEMES).toContain('github-light');
    expect(mermaidTheme({})).toBe('base');
    expect(mermaidTheme({ 'mermaid-theme': 'neutral' })).toBe('neutral');
    expect(mermaidTheme({ 'mermaid-theme': 'forest' })).toBe('base');
    expect(MERMAID_THEMES).toEqual(['base', 'neutral', 'default']);
  });

  it('mermaidThemeVariables: цвета и шрифт из токенов, var() раскрыт', () => {
    const vars = mermaidThemeVariables(resolveTokens(css, '.prs-slide { --prs-color-accent: #123456; }'));
    expect(vars.primaryColor).toBe('#123456');
    expect(vars.fontFamily).toContain('Inter');
    expect(vars.lineColor).toBe('#1f2328');
    expect(vars.background).toBe('#ffffff');
    expect(Object.values(vars).some((v) => v.includes('var('))).toBe(false);
  });
});

describe('theme: base.css / layouts.css — только var(--prs-*)', () => {
  const files: [string, string][] = [
    ['base.css', loadBaseCss()],
    ['layouts.css', loadLayoutsCss()],
  ];

  for (const [name, css] of files) {
    it(`${name}: нет литеральных цветов`, () => {
      const code = stripCssComments(css);
      expect(code).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(code).not.toMatch(/\brgba?\(/);
      expect(code).not.toMatch(/\bhsla?\(/);
    });
  }

  for (const [name, css] of files) {
    it(`${name}: px только внутри var() (кроме 1920/1080 у .prs-slide и 0)`, () => {
      const code = stripCssComments(css).replace(/var\(--prs-[a-z0-9-]+\)/g, 'VAR');
      const literals = [...code.matchAll(/(-?\d*\.?\d+)px/g)].map((m) => m[1] ?? '');
      const allowed = new Set(['1920', '1080']);
      expect(literals.filter((v) => v !== '0' && !allowed.has(v))).toEqual([]);
      // 1920/1080 — только у `.prs-slide { … }` в base.css
      const rest = code.replace(/\.prs-slide\s*\{[^}]*\}/, '');
      expect(rest).not.toMatch(/1920px|1080px/);
      if (name === 'base.css') {
        const slideRule = /\.prs-slide\s*\{([^}]*)\}/.exec(code)?.[1] ?? '';
        expect(slideRule).toContain('1920px');
        expect(slideRule).toContain('1080px');
      }
    });
  }

  it('файлы на диске совпадают с загруженными (LF, без BOM)', () => {
    const raw = readFileSync(resolve(coreSrc, 'theme/base.css'), 'utf8');
    expect(raw.charCodeAt(0)).not.toBe(0xfeff);
    expect(raw).not.toContain('\r\n');
    expect(loadBaseCss()).toBe(raw);
    expect(loadDefaultTokensCss().startsWith('/*')).toBe(true);
  });

  it('layouts.css: слоты каталога v1 описаны; DOM-обёрток для слотов нет', () => {
    const css = stripCssComments(loadLayoutsCss());
    const slots = ['title', 'subtitle', 'meta', 'number', 'bullets', 'left', 'right', 'code', 'notes', 'image', 'caption', 'text', 'table', 'steps', 'diagram', 'author', 'points', 'next'];
    for (const slot of slots) expect(css).toContain(`[data-slot="${slot}"]`);
    for (const layout of ['title', 'section', 'bullets', 'steps', 'diagram', 'quote', 'summary', 'free']) {
      expect(css).toContain(`[data-layout="${layout}"]`);
    }
    expect(css).toContain('> [data-slot]');
    // B2: `steps` is the one flow layout (grid rows, not absolute stacking); all
    // other layouts remain absolute slots. No DOM wrappers for slots anywhere.
    expect(css).toMatch(/\.prs-slide\[data-layout="steps"\]\s*\{[^}]*display:\s*grid/);
    expect(css).toMatch(/\.prs-slide\[data-layout="steps"\]\s*\{[^}]*grid-auto-rows:\s*max-content/);
    expect(css).toMatch(/\.prs-slide\[data-layout="steps"\]\s*\{[^}]*grid-template-columns:/);
    const withoutSteps = css.replace(/\.prs-slide\[data-layout="steps"\][^{]*\{[^}]*\}/g, '');
    expect(withoutSteps).not.toMatch(/display:\s*grid|grid-template/);
    expect(css).not.toMatch(/::before|::after|slot-wrapper|\.prs-slot/);
  });

  it('base.css: обязательные правила ADR-06', () => {
    const css = stripCssComments(loadBaseCss());
    expect(css).toMatch(/\.prs-slide\s*\{[^}]*position:\s*relative/);
    expect(css).toMatch(/\.prs-slide\s*\{[^}]*overflow:\s*hidden/);
    expect(css).toMatch(/\[data-locked="true"\]\s*\{\s*position:\s*absolute/);
    expect(css).toContain('.prs-diagram');
    // m8: KaTeX takes its font and inline scale from the theme tokens.
    expect(css).toMatch(/\.prs-slide \.katex[^{]*\{[^}]*font-family:\s*var\(--prs-font-math\)/);
    // T3.7: inline math is relative to the surrounding text (100% × scale), not always body 32px;
    // headings override it with `font-size: inherit` / `color: inherit` (next assertion).
    expect(css).toMatch(/\.prs-slide \.katex[^{]*\{[^}]*font-size:\s*calc\(100% \* var\(--prs-math-scale-inline\)\)/);
    expect(css).toMatch(/\.prs-slide h2 \.katex[^{]*\{[^}]*font-size:\s*inherit/);
  });
});

describe('theme: T1.3b — M1/M2 консолидация токенов и парсер T1.2', () => {
  it('normalizeTokensCss: :root → .prs-slide только в позиции селектора; комментарии/строки и .prs-slide не тронуты', () => {
    const css = [
      '/* :root { --prs-color-accent: #000; } — пример в комментарии */',
      ':root {',
      '  --prs-color-accent: #ff0000;',
      '}',
      '.prs-slide { --prs-color-fg: #102030; }',
      '@media (min-width: 1px) { }',
    ].join('\n');
    const normalized = normalizeTokensCss(css);
    expect(normalized).toContain('/* :root { --prs-color-accent: #000; } — пример в комментарии */');
    expect(normalized).toContain('.prs-slide {\n  --prs-color-accent: #ff0000;\n}');
    expect(normalized).toContain('.prs-slide { --prs-color-fg: #102030; }');
    expect(normalized.replace(/\/\*[\s\S]*?\*\//g, '')).not.toContain(':root');
    expect(normalizeTokensCss('.prs-slide { --prs-color-accent: #ff0000; }')).toBe('.prs-slide { --prs-color-accent: #ff0000; }');
    // no false positives: `:rooted` / a pseudo-class after a selector are not selectors here
    expect(normalizeTokensCss('.x:root { color: red; }')).toBe('.x:root { color: red; }');
  });

  it('M2: tokens.css, принятый T1.2 (`--prs-code-theme: github-dark` без `;`), читается тем же парсером', () => {
    const deck = '.prs-slide {\n  --prs-code-theme: github-dark\n}\n:root {\n  --prs-mermaid-theme: neutral\n}\n';
    // T1.2 parser accepts the optional `;` and reports no issues.
    const parsed = parseTokensCss(deck);
    expect(parsed.issues).toEqual([]);
    expect(parsed.values.get('--prs-code-theme')).toBe('github-dark');
    expect(parsed.values.get('--prs-mermaid-theme')).toBe('neutral');
    // theme.ts resolves through the same parser: no `;` in the old regex is not a problem.
    const tokens = resolveTokens(loadDefaultTokensCss(), deck);
    expect(tokens['code-theme']).toBe('github-dark');
    expect(tokens['mermaid-theme']).toBe('neutral');
    expect(inspectTokensCss(deck).tokens).toMatchObject({ 'code-theme': 'github-dark', 'mermaid-theme': 'neutral' });
    expect(codeTheme(tokens)).toBe('github-dark');
    expect(mermaidTheme(tokens)).toBe('neutral');
    // A malformed card is ignored the same way by both: invalid value → not applied.
    const invalid = resolveTokens(loadDefaultTokensCss(), '.prs-slide { --prs-code-theme: definitely-not-shiki; }');
    expect(invalid['code-theme']).toBe('github-light');
    expect(parseTokensCss('.prs-slide { --prs-code-theme: definitely-not-shiki; }').issues.length).toBeGreaterThan(0);
  });

  it('T1.11 M1: комментарии/whitespace между селектором и `{` — тривия (:root /* c */ {, :root/* c */{, :root\\n/* c */\\n{, .prs-slide /* c */ {)', () => {
    const cases: [string, string][] = [
      [':root /* c */ { --prs-color-accent: #ff0000; }', '.prs-slide /* c */ { --prs-color-accent: #ff0000; }'],
      [':root/* c */{ --prs-color-accent: #ff0000; }', '.prs-slide/* c */{ --prs-color-accent: #ff0000; }'],
      [':root\n/* c */\n{ --prs-color-accent: #ff0000; }', '.prs-slide\n/* c */\n{ --prs-color-accent: #ff0000; }'],
      [':root /* a */ /* b */ { --prs-color-accent: #ff0000; }', '.prs-slide /* a */ /* b */ { --prs-color-accent: #ff0000; }'],
      ['.prs-slide /* c */ { --prs-color-accent: #ff0000; }', '.prs-slide /* c */ { --prs-color-accent: #ff0000; }'],
    ];
    for (const [css, expected] of cases) {
      expect(normalizeTokensCss(css), css).toBe(expected);
      // The same card is valid tokens.css for the T1.2 parser, so it really is a selector + trivia.
      expect(parseTokensCss(css).issues, css).toEqual([]);
    }
    // Without a following `{` after the trivia the text is not a selector block.
    expect(normalizeTokensCss(':root /* c */ .x { color: red; }')).toBe(':root /* c */ .x { color: red; }');
    expect(normalizeTokensCss('/* :root /* c */ { --x: 1; } */')).toBe('/* :root /* c */ { --x: 1; } */');
  });

  it('M2: theme.ts не держит собственных списков имён/тем и парсит через parseTokensCss', () => {
    const source = readFileSync(resolve(coreSrc, 'theme.ts'), 'utf8');
    // Criterion 4: no TOKEN_NAMES / SHIKI_THEMES anywhere in theme.ts.
    expect(source).not.toMatch(/TOKEN_NAMES|SHIKI_THEMES/);
    expect((source.match(/parseTokensCss/g) ?? []).length).toBeGreaterThanOrEqual(1);
    expect(source).toContain("from './tokens.js'");
    // The old duplicated literals are gone: no theme list, no 37-name list.
    expect(source).not.toMatch(/one-light|one-dark-pro|min-light|min-dark|nord/);
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '');
    expect(code).not.toMatch(/--prs-(?:font-text|size-body|color-accent|canvas-width)/);
    // The public `TOKEN_NAMES`/`SHIKI_THEMES` are derived from the T1.2 contract.
    expect(TOKEN_NAMES).toEqual(THEME_TOKEN_NAMES.map((name) => name.replace(/^--prs-/, '')));
    expect(TOKEN_NAMES).toHaveLength(38);
    expect(SHIKI_THEMES).toEqual(SHIKI_THEME_NAMES);
    expect(SHIKI_THEMES).toContain('github-dark');
  });
});

describe('theme: расширенные литералы в base.css/layouts.css (T1.3b)', () => {
  const files: [string, string][] = [
    ['base.css', loadBaseCss()],
    ['layouts.css', loadLayoutsCss()],
  ];
  const NAMED_COLORS =
    /(?<![\w-])(?:white|black|red|green|blue|yellow|gray|grey|orange|purple|pink|brown|cyan|magenta|silver|navy|teal|olive|maroon|lime|aqua|fuchsia|transparent|currentcolor)(?![\w-])/i;
  const COLOR_FUNCTIONS = /\b(?:color-mix|oklch|oklab|lab|lch|hwb|color|light-dark|device-cmyk)\(/i;
  const UNITS = /(?<![\w-])(?:\d+|\d*\.\d+)(?:em|rem|vw|vh|vmin|vmax|pt|pc|cm|mm|in|ch|ex|q)\b/i;

  for (const [name, css] of files) {
    it(`${name}: нет именованных цветов и современных цветовых функций`, () => {
      const code = stripCssComments(css);
      expect(code).not.toMatch(NAMED_COLORS);
      expect(code).not.toMatch(COLOR_FUNCTIONS);
    });
    it(`${name}: нет em/rem/vw/vh/pt и url( вне var(--prs-*)), кроме 0.9em у строчного кода`, () => {
      // T3.7: единственная намеренная относительная величина — font-size: 0.9em у
      // строчного <code>/<kbd> (кегль относительно окружающего текста: 28.8px в body,
      // 25.2px в таблице, 50.4px в h2). Остальные размеры — только var(--prs-*) / calc.
      const code = stripCssComments(css)
        .replace(/var\(--prs-[a-z0-9-]+\)/g, 'VAR')
        .replace(/font-size:\s*0\.9em;/g, 'font-size: VAR;');
      expect(code).not.toMatch(UNITS);
      expect(code).not.toMatch(/url\s*\(/i);
    });
  }
});
