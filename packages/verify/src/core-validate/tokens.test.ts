import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  MERMAID_THEMES,
  PresentationError,
  SHIKI_THEME_NAMES,
  THEME_TOKEN_NAMES,
  THEME_TOKEN_SPECS,
  loadTokens,
  parseTokensCss,
  validateTokensCss,
  type ValidationIssue,
} from '@prs/core';

import { expectAt, locOf } from './helpers';

const ADR06_TOKENS = [
  '--prs-font-text',
  '--prs-font-heading',
  '--prs-font-code',
  '--prs-font-math',
  '--prs-size-h1',
  '--prs-size-h2',
  '--prs-size-h3',
  '--prs-size-body',
  '--prs-size-small',
  '--prs-size-caption', // T3.7: подписи под схемами/таблицами и атрибуция цитаты (28px)
  '--prs-size-code',
  '--prs-size-table',
  '--prs-line-height',
  '--prs-line-height-code',
  '--prs-weight-heading',
  '--prs-color-bg',
  '--prs-color-fg',
  '--prs-color-muted',
  '--prs-color-accent',
  '--prs-color-border',
  '--prs-color-code-bg',
  '--prs-color-table-header-bg',
  '--prs-color-quote-border',
  '--prs-space-slide',
  '--prs-space-title',
  '--prs-space-element',
  '--prs-space-column',
  '--prs-code-radius',
  '--prs-code-padding',
  '--prs-code-theme',
  '--prs-table-border-width',
  '--prs-table-cell-pad-x',
  '--prs-table-cell-pad-y',
  '--prs-math-scale-inline',
  '--prs-math-color',
  '--prs-mermaid-theme',
  '--prs-canvas-width',
  '--prs-canvas-height',
];

const VALID_CSS = [
  '/* тёмная тема деки поверх default */',
  '.prs-slide {',
  '  --prs-font-text: "Inter", "Segoe UI", system-ui, sans-serif;',
  '  --prs-font-heading: var(--prs-font-text);',
  '  --prs-font-code: "JetBrains Mono", Consolas, monospace;',
  '  --prs-font-math: KaTeX_Main, "Times New Roman", serif;',
  '  --prs-size-h1: 80px;',
  '  --prs-size-h2: 60px;',
  '  --prs-size-h3: 44px;',
  '  --prs-size-body: 34px;',
  '  --prs-size-small: 26px;',
  '  --prs-size-caption: 30px;',
  '  --prs-size-code: 28px;',
  '  --prs-size-table: 30px;',
  '  --prs-line-height: 1.5;',
  '  --prs-line-height-code: 1.6;',
  '  --prs-weight-heading: 600;',
  '  --prs-color-bg: #0f172a;',
  '  --prs-color-fg: #f8fafc;',
  '  --prs-color-muted: #94a3b8;',
  '  --prs-color-accent: rgb(37, 99, 235);',
  '  --prs-color-border: #334155;',
  '  --prs-color-code-bg: #1e293b;',
  '  --prs-color-table-header-bg: #1e293b;',
  '  --prs-color-quote-border: var(--prs-color-accent);',
  '  --prs-space-slide: 120px;',
  '  --prs-space-title: 28px;',
  '  --prs-space-element: 28px;',
  '  --prs-space-column: 72px;',
  '  --prs-code-radius: 14px;',
  '  --prs-code-padding: 28px;',
  '  --prs-code-theme: dracula;',
  '  --prs-table-border-width: 2px;',
  '  --prs-table-cell-pad-x: 22px;',
  '  --prs-table-cell-pad-y: 14px;',
  '  --prs-math-scale-inline: 1.1;',
  '  --prs-math-color: var(--prs-color-fg);',
  '  --prs-mermaid-theme: neutral;',
  '}',
  ':root {',
  '  --prs-color-accent: #60a5fa;',
  '}',
  '',
].join('\n');

function singleL015(css: string): ValidationIssue {
  const issues = validateTokensCss(css);
  expect(issues, JSON.stringify(issues)).toHaveLength(1);
  const issue = issues[0]!;
  expect(issue).toMatchObject({
    slideId: 'theme/tokens.css',
    file: 'theme/tokens.css',
    rule: 'L015',
    severity: 'error',
    code: 'E219',
  });
  expect(issue.message).toContain('недопустимый theme/tokens.css');
  return issue;
}

describe('набор токенов ADR-06', () => {
  it('38 имён ровно по ADR-06 §2 (+ T3.7 --prs-size-caption), без дублей; спецификации покрывают все имена', () => {
    expect(THEME_TOKEN_NAMES).toHaveLength(38);
    expect(THEME_TOKEN_NAMES).toEqual(ADR06_TOKENS);
    expect(new Set(THEME_TOKEN_NAMES).size).toBe(38);
    expect(THEME_TOKEN_SPECS.map((spec) => spec.name)).toEqual(ADR06_TOKENS);
    const counts: Record<string, number> = {};
    for (const spec of THEME_TOKEN_SPECS) counts[spec.kind] = (counts[spec.kind] ?? 0) + 1;
    expect(counts).toEqual({ font: 4, px: 17, number: 4, color: 9, 'code-theme': 1, 'mermaid-theme': 1, canvas: 2 });
  });

  it('темы Shiki берутся из API пакета (bundledThemes), а не из хардкода', async () => {
    // verify не зависит от shiki напрямую: читаем тот же пакет, что использует @prs/core.
    const shikiEntry = fileURLToPath(new URL('../../../core/node_modules/shiki/dist/index.mjs', import.meta.url));
    const shiki = (await import(pathToFileURL(shikiEntry).href)) as { bundledThemes: Record<string, unknown> };
    const names = Object.keys(shiki.bundledThemes);
    expect(names.length).toBeGreaterThan(50);
    expect(SHIKI_THEME_NAMES).toEqual(names);
    expect(SHIKI_THEME_NAMES).toContain('github-light');
    expect(SHIKI_THEME_NAMES).toContain('dracula');
    expect(MERMAID_THEMES).toEqual(['base', 'neutral', 'default']);
  });
});

describe('parseTokensCss: валидный theme/tokens.css', () => {
  it('позитивный кейс (36 переопределяемых токенов, комментарий, .prs-slide и :root) → 0 issues, значения в Map', () => {
    const result = parseTokensCss(VALID_CSS);
    expect(result.issues).toEqual([]);
    expect(validateTokensCss(VALID_CSS)).toEqual([]);
    // 38 имён всего, но --prs-canvas-width/height не переопределяются → в валидном файле максимум 36.
    expect(result.values.size).toBe(36);
    expect(result.values.get('--prs-color-bg')).toBe('#0f172a');
    expect(result.values.get('--prs-color-accent')).toBe('#60a5fa'); // :root блок идёт позже и перекрывает
    expect(result.values.get('--prs-code-theme')).toBe('dracula');
    expect(result.values.get('--prs-mermaid-theme')).toBe('neutral');
    expect(result.values.get('--prs-font-text')).toBe('"Inter", "Segoe UI", system-ui, sans-serif');
    expect(result.declarations).toHaveLength(37);
    expect(result.declarations[0]).toMatchObject({
      name: '--prs-font-text',
      value: '"Inter", "Segoe UI", system-ui, sans-serif',
      line: 3,
      column: 3,
      valueLine: 3,
      valueColumn: 20,
    });
    expect(result.declarations.at(-1)).toMatchObject({ name: '--prs-color-accent', value: '#60a5fa', line: 41, column: 3 });
  });

  it('пустой файл и файл из одних комментариев → 0 issues', () => {
    expect(validateTokensCss('')).toEqual([]);
    expect(validateTokensCss('/* только комментарий */\n')).toEqual([]);
  });

  it('последняя точка с запятой необязательна; дубликат — побеждает последнее валидное значение', () => {
    const noSemi = parseTokensCss('.prs-slide { --prs-color-fg: #000 }');
    expect(noSemi.issues).toEqual([]);
    expect(noSemi.values.get('--prs-color-fg')).toBe('#000');

    const dup = parseTokensCss('.prs-slide {\n  --prs-color-fg: #111;\n  --prs-color-fg: #222;\n}\n');
    expect(dup.issues).toEqual([]);
    expect(dup.values.get('--prs-color-fg')).toBe('#222');
    expect(dup.declarations).toHaveLength(2);

    const invalidSecond = parseTokensCss('.prs-slide {\n  --prs-color-fg: #111;\n  --prs-color-fg: blue;\n}\n');
    expect(invalidSecond.issues).toHaveLength(1);
    expect(invalidSecond.values.get('--prs-color-fg')).toBe('#111');
  });

  it('комментарии между объявлениями и в значении не ломают разбор', () => {
    const css = '.prs-slide {\n  /* цвет */ --prs-color-fg: /* комментарий */ #123456;\n}\n';
    const result = parseTokensCss(css);
    expect(result.issues).toEqual([]);
    expect(result.values.get('--prs-color-fg')).toBe('#123456');
  });
});

describe('L015: 4 обязательных негативных кейса — с позицией', () => {
  it('новое имя токена → L015 с позицией имени', () => {
    const css = '.prs-slide {\n  --prs-color-brand: #fff;\n}\n';
    const issue = singleL015(css);
    expect(issue.message).toContain('новый токен «--prs-color-brand»');
    expect(issue.message).toContain('38 токенов');
    expect(issue.metrics).toMatchObject({ reason: 'unknown-token', code: 'E219', token: '--prs-color-brand' });
    expectAt(issue, css, '--prs-color-brand');
    expect({ line: issue.line, column: issue.column }).toEqual({ line: 2, column: 3 });
  });

  it('посторонний селектор → L015 с позицией селектора', () => {
    const css = '.card {\n  --prs-color-fg: #000;\n}\n';
    const issue = singleL015(css);
    expect(issue.message).toContain('посторонний селектор «.card»');
    expect(issue.message).toContain('.prs-slide');
    expect(issue.metrics).toMatchObject({ reason: 'foreign-selector' });
    expectAt(issue, css, '.card');
  });

  it('@import → L015 с позицией @import', () => {
    const css = '.prs-slide {\n  --prs-color-fg: #000;\n}\n@import url("https://example.com/a.css");\n';
    const issue = singleL015(css);
    expect(issue.message).toContain('@import запрещён');
    expect(issue.metrics).toMatchObject({ reason: 'at-rule' });
    expectAt(issue, css, '@import');
    expect(issue.line).toBe(4);
  });

  it('плохой цвет → L015 с позицией значения', () => {
    const css = '.prs-slide {\n  --prs-color-accent: blue;\n}\n';
    const issue = singleL015(css);
    expect(issue.message).toContain('недопустимое значение цвета');
    expect(issue.message).toContain('«--prs-color-accent»');
    expect(issue.message).toContain('blue');
    expect(issue.metrics).toMatchObject({ reason: 'invalid-value', token: '--prs-color-accent' });
    expectAt(issue, css, 'blue');
    expect({ line: issue.line, column: issue.column }).toEqual({ line: 2, column: 23 });
  });
});

describe('L015: значения токенов', () => {
  it('цвета: #rgb/#rrggbb/rgb()/var(--prs-color-*) — ок; #12, rgba(), именованный цвет, var(не цвет) — ошибка', () => {
    const good = '.prs-slide { --prs-color-bg: #abc; --prs-color-fg: #a1b2c3; --prs-color-accent: rgb(1, 2, 3); --prs-color-muted: rgb(10% 20% 30%); --prs-color-border: var(--prs-color-accent); }';
    expect(validateTokensCss(good)).toEqual([]);
    for (const bad of ['#12', '#abcd', 'blue', 'rgba(1, 2, 3, 0.5)', 'rgb(300, 0, 0)', 'rgb(1, 2)', 'var(--prs-size-body)', 'var(--prs-color-nope)']) {
      const css = `.prs-slide {\n  --prs-color-accent: ${bad};\n}\n`;
      const issue = singleL015(css);
      expect(issue.message, bad).toContain('--prs-color-accent');
      expectAt(issue, css, bad);
      expect(issue.metrics).toMatchObject({ reason: 'invalid-value' });
    }
  });

  it('размеры: только px; 32 без px, rem, отрицательное — ошибка', () => {
    expect(validateTokensCss('.prs-slide { --prs-size-body: 32px; --prs-space-slide: 0px; --prs-code-radius: 12.5px; }')).toEqual([]);
    for (const bad of ['32', '32rem', '2em', '-4px', '32 px', 'auto']) {
      const css = `.prs-slide {\n  --prs-size-body: ${bad};\n}\n`;
      const issue = singleL015(css);
      expect(issue.message, bad).toContain('недопустимое значение размера');
      expect(issue.message).toContain('px');
      expectAt(issue, css, bad);
    }
  });

  it('line-height/weight/math-scale — безразмерные числа; px/строки/дробный вес/ноль — ошибка', () => {
    expect(validateTokensCss('.prs-slide { --prs-line-height: 1.4; --prs-line-height-code: 1.5; --prs-weight-heading: 700; --prs-math-scale-inline: 1; }')).toEqual([]);
    const badCases: [string, string][] = [
      ['--prs-line-height', '1.4px'],
      ['--prs-line-height', 'normal'],
      ['--prs-line-height', '0'],
      ['--prs-weight-heading', '701.5'],
      ['--prs-weight-heading', '0'],
      ['--prs-weight-heading', 'bold'],
      ['--prs-math-scale-inline', '1.2px'],
      ['--prs-math-scale-inline', '-1'],
    ];
    for (const [name, value] of badCases) {
      const css = `.prs-slide {\n  ${name}: ${value};\n}\n`;
      const issue = singleL015(css);
      expect(issue.message, `${name}: ${value}`).toContain(name);
      expectAt(issue, css, value);
    }
  });

  it('--prs-code-theme — имя из bundledThemes; --prs-mermaid-theme — base|neutral|default', () => {
    expect(validateTokensCss('.prs-slide { --prs-code-theme: github-light; --prs-mermaid-theme: base; }')).toEqual([]);
    expect(validateTokensCss(`.prs-slide { --prs-code-theme: ${SHIKI_THEME_NAMES[0]}; }`)).toEqual([]);
    const badTheme = '.prs-slide {\n  --prs-code-theme: definitely-not-a-theme;\n}\n';
    const themeIssue = singleL015(badTheme);
    expect(themeIssue.message).toContain('недопустимая тема Shiki');
    expect(themeIssue.message).toContain('bundledThemes');
    expectAt(themeIssue, badTheme, 'definitely-not-a-theme');

    for (const value of ['forest', 'dark', 'base-dark']) {
      const css = `.prs-slide {\n  --prs-mermaid-theme: ${value};\n}\n`;
      const issue = singleL015(css);
      expect(issue.message, value).toContain('недопустимая тема Mermaid');
      expect(issue.message).toContain('base, neutral, default');
    }
  });

  it('шрифты: стек или var(--prs-font-*); url()/лишние функции/несбалансированные кавычки — ошибка', () => {
    expect(validateTokensCss('.prs-slide { --prs-font-text: "Inter", "Segoe UI", system-ui, sans-serif; --prs-font-heading: var(--prs-font-text); --prs-font-code: "JetBrains Mono", Consolas, monospace; }')).toEqual([]);
    for (const bad of ['url(evil.woff2)', '"Inter", sans-serif; color: red', '"Inter" "bad', 'var(--prs-size-body)', '123'] ) {
      const css = `.prs-slide {\n  --prs-font-text: ${bad.replace(/;/g, '')};\n}\n`;
      // A raw `;` would end the declaration; the injected text is still invalid on its own.
      const issues = validateTokensCss(css);
      expect(issues.length, bad).toBeGreaterThan(0);
      expect(issues[0]?.rule).toBe('L015');
      expect(issues[0]?.message, bad).toContain('--prs-font-text');
    }
  });

  it('--prs-canvas-* не переопределяется (и width, и height)', () => {
    for (const name of ['--prs-canvas-width', '--prs-canvas-height']) {
      const css = `.prs-slide {\n  ${name}: 1280px;\n}\n`;
      const issue = singleL015(css);
      expect(issue.message).toContain(name);
      expect(issue.message).toContain('не переопределяется');
      expect(issue.metrics).toMatchObject({ reason: 'canvas-override' });
      expectAt(issue, css, name);
    }
  });

  it('базовый бандл (allowCanvas: true) может объявлять --prs-canvas-*; значения — число или px', () => {
    const base = '.prs-slide { --prs-canvas-width: 1920; --prs-canvas-height: 1080px; }';
    expect(validateTokensCss(base)).toHaveLength(2); // как tokens.css деки — нельзя
    const parsed = parseTokensCss(base, { allowCanvas: true });
    expect(parsed.issues).toEqual([]);
    expect(parsed.values.get('--prs-canvas-width')).toBe('1920');
    expect(parsed.values.get('--prs-canvas-height')).toBe('1080px');
    const bad = parseTokensCss('.prs-slide { --prs-canvas-width: auto; }', { allowCanvas: true });
    expect(bad.issues).toHaveLength(1);
    expect(bad.issues[0]?.reason).toBe('invalid-value');
  });
});

describe('L015: посторонний CSS', () => {
  it('постороннее свойство и чужая CSS-переменная → L015 с позицией имени', () => {
    const propCss = '.prs-slide {\n  color: red;\n}\n';
    const propIssue = singleL015(propCss);
    expect(propIssue.message).toContain('постороннее свойство «color»');
    expect(propIssue.metrics).toMatchObject({ reason: 'foreign-declaration' });
    expectAt(propIssue, propCss, 'color');

    const varCss = '.prs-slide {\n  --accent: #fff;\n}\n';
    const varIssue = singleL015(varCss);
    expect(varIssue.message).toContain('посторонняя переменная «--accent»');
    expectAt(varIssue, varCss, '--accent');
  });

  it('@font-face, @media, вложенные правила → L015 с позицией at-rule/селектора', () => {
    for (const rule of ['@font-face { font-family: X; src: url(local.woff2); }', '@media (min-width: 100px) { .prs-slide { --prs-color-fg: #000; } }', '@charset "utf-8";']) {
      const css = `${rule}\n`;
      const issue = singleL015(css);
      expect(issue.message, rule).toContain('запрещён');
      expect(issue.metrics).toMatchObject({ reason: 'at-rule' });
      expectAt(issue, css, '@');
    }
    const nested = '.prs-slide {\n  .inner { color: red; }\n}\n';
    const nestedIssues = validateTokensCss(nested);
    expect(nestedIssues.length).toBeGreaterThan(0);
    expect(nestedIssues[0]?.rule).toBe('L015');
    expectAt(nestedIssues[0], nested, '.inner');
  });

  it('несколько ошибок: все с позициями, отсортированы по смещению', () => {
    const css = '.prs-slide {\n  --prs-color-brand: #fff;\n  --prs-color-accent: blue;\n}\n.other { color: red; }\n';
    const issues = validateTokensCss(css);
    expect(issues.map((issue) => issue.message)).toEqual([
      expect.stringContaining('--prs-color-brand'),
      expect.stringContaining('--prs-color-accent'),
      expect.stringContaining('.other'),
    ]);
    expect(issues.map((issue) => issue.line)).toEqual([2, 3, 5]);
    expectAt(issues[0], css, '--prs-color-brand');
    expectAt(issues[1], css, 'blue');
    expectAt(issues[2], css, '.other');
    expect(new Set(issues.map((issue) => issue.rule))).toEqual(new Set(['L015']));
  });

  it('синтаксические ошибки: незакрытый блок, незакрытый комментарий, лишняя } — L015, не исключение', () => {
    const unclosed = '.prs-slide {\n  --prs-color-fg: #000;\n';
    const unclosedIssues = validateTokensCss(unclosed);
    expect(unclosedIssues.length).toBeGreaterThan(0);
    expect(unclosedIssues.some((issue) => issue.message.includes('незакрытый блок'))).toBe(true);

    const comment = '/* начало\n.prs-slide { --prs-color-fg: #000; }\n';
    const commentIssues = validateTokensCss(comment);
    expect(commentIssues.length).toBeGreaterThan(0);
    expect(commentIssues[0]?.message).toContain('незакрытый комментарий');
    expect(commentIssues[0]?.line).toBe(1);
    expect(commentIssues[0]?.column).toBe(1);

    const stray = '.prs-slide { --prs-color-fg: #000; }\n}\n';
    const strayIssues = validateTokensCss(stray);
    expect(strayIssues).toHaveLength(1);
  });

  it('пустое значение → L015 с позицией', () => {
    const css = '.prs-slide {\n  --prs-color-fg: ;\n}\n';
    const issues = validateTokensCss(css);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('пустое значение');
    expect(issues[0]?.line).toBe(2);
    expect(issues[0]?.column).toBeGreaterThan(1);
  });
});

describe('parseTokensCss: грамматика значений и комментариев (T1.2b, m3)', () => {
  it('«{» сразу после значения → invalid-value на «{»; значение не попадает в values, следующие объявления читаются', () => {
    const css = '.prs-slide {\n  --prs-color-fg: #000{ color: red; }\n  --prs-color-bg: #fff;\n}\n';
    const result = parseTokensCss(css);
    expect(result.values.has('--prs-color-fg')).toBe(false);
    expect(result.values.get('--prs-color-bg')).toBe('#fff');
    expect(result.values.size).toBe(1);
    expect(result.issues).toHaveLength(1);
    const issue = result.issues[0]!;
    expect(issue.reason).toBe('invalid-value');
    expect(issue.token).toBe('--prs-color-fg');
    expect(issue.message).toContain('{');
    expect(issue.message).toContain('--prs-color-fg');
    // The offending character is the `{` right after `#000`: line 2, column 23.
    expect({ line: issue.line, column: issue.column }).toEqual({ line: 2, column: 23 });
    expect(issue.offset).toBe(css.indexOf('{', css.indexOf('#000')));
    expect(result.declarations.map((decl) => decl.name)).toEqual(['--prs-color-bg']);

    const l015 = validateTokensCss(css);
    expect(l015).toHaveLength(1);
    expect(l015[0]).toMatchObject({ rule: 'L015', severity: 'error', code: 'E219', line: 2, column: 23 });
    expect(l015[0]?.metrics).toMatchObject({ reason: 'invalid-value', token: '--prs-color-fg' });
  });

  it('«{» вместо значения (сразу после «:») → invalid-value на «{»; значение не принято', () => {
    const css = '.prs-slide {\n  --prs-color-fg: { color: red; }\n}\n';
    const result = parseTokensCss(css);
    expect(result.values.has('--prs-color-fg')).toBe(false);
    expect(result.values.size).toBe(0);
    const issue = result.issues.find((item) => item.reason === 'invalid-value');
    expect(issue).toBeDefined();
    expect(issue?.token).toBe('--prs-color-fg');
    expect(issue?.offset).toBe(css.indexOf('{', css.indexOf(':')));
    expect({ line: issue?.line, column: issue?.column }).toEqual(locOf(css, '{ color'));
  });

  it('незакрытый комментарий после валидного блока → unclosed-comment ровно в начале комментария', () => {
    const css = '.prs-slide {\n  --prs-color-fg: #000;\n}\n/* начало комментария\n';
    const result = parseTokensCss(css);
    expect(result.issues).toHaveLength(1);
    const issue = result.issues[0]!;
    expect(issue.reason).toBe('unclosed-comment');
    expect(issue.message).toContain('незакрытый комментарий');
    expect(issue.offset).toBe(css.indexOf('/*'));
    expect({ line: issue.line, column: issue.column }).toEqual(locOf(css, '/*'));
    expect(result.values.get('--prs-color-fg')).toBe('#000');

    const l015 = validateTokensCss(css);
    expect(l015).toHaveLength(1);
    expect(l015[0]).toMatchObject({ rule: 'L015', severity: 'error', code: 'E219', line: 4, column: 1 });
    expect(l015[0]?.metrics).toMatchObject({ reason: 'unclosed-comment', code: 'E219' });
    expectAt(l015[0], css, '/*');
  });

  it('незакрытый комментарий внутри блока → позиция начала комментария; значение до него принято, после — нет', () => {
    const css = '.prs-slide {\n  --prs-color-fg: #000;\n  /* нет конца\n  --prs-color-bg: #fff;\n}\n';
    const result = parseTokensCss(css);
    const issue = result.issues.find((item) => item.reason === 'unclosed-comment');
    expect(issue).toBeDefined();
    expect(issue?.offset).toBe(css.indexOf('/*'));
    expect({ line: issue?.line, column: issue?.column }).toEqual(locOf(css, '/*'));
    expect(result.values.get('--prs-color-fg')).toBe('#000');
    expect(result.values.has('--prs-color-bg')).toBe(false);
    // The comment also swallowed the closing `}` — the unclosed block is reported as a cascade.
    expect(result.issues.some((item) => item.reason === 'syntax')).toBe(true);
    expect(result.issues.filter((item) => item.reason === 'unclosed-comment')).toHaveLength(1);
  });

  it('незакрытый комментарий внутри значения → unclosed-comment на начале комментария; значение не принято, без invalid-value/empty-value', () => {
    const css = '.prs-slide {\n  --prs-color-fg: #000 /* нет конца\n}\n';
    const result = parseTokensCss(css);
    const issue = result.issues.find((item) => item.reason === 'unclosed-comment');
    expect(issue).toBeDefined();
    expect(issue?.offset).toBe(css.indexOf('/*'));
    expect({ line: issue?.line, column: issue?.column }).toEqual(locOf(css, '/*'));
    expect(result.values.has('--prs-color-fg')).toBe(false);
    expect(result.issues.some((item) => item.reason === 'invalid-value' || item.reason === 'empty-value')).toBe(false);
    expect(result.issues.filter((item) => item.reason === 'unclosed-comment')).toHaveLength(1);
  });

  it('незакрытый комментарий между «:» и значением → unclosed-comment на начале комментария; без empty-value', () => {
    const css = '.prs-slide {\n  --prs-color-fg: /* нет конца\n}\n';
    const result = parseTokensCss(css);
    const issue = result.issues.find((item) => item.reason === 'unclosed-comment');
    expect(issue).toBeDefined();
    expect(issue?.offset).toBe(css.indexOf('/*'));
    expect({ line: issue?.line, column: issue?.column }).toEqual(locOf(css, '/*'));
    expect(result.values.size).toBe(0);
    expect(result.issues.some((item) => item.reason === 'empty-value')).toBe(false);
    expect(result.issues.filter((item) => item.reason === 'unclosed-comment')).toHaveLength(1);
  });

  it('незакрытый комментарий между именем токена и «:» → unclosed-comment на начале комментария (не только syntax)', () => {
    const css = '.prs-slide {\n  --prs-color-fg /* нет конца\n}\n';
    const result = parseTokensCss(css);
    const issue = result.issues.find((item) => item.reason === 'unclosed-comment');
    expect(issue).toBeDefined();
    expect(issue?.offset).toBe(css.indexOf('/*'));
    expect({ line: issue?.line, column: issue?.column }).toEqual(locOf(css, '/*'));
    expect(result.values.size).toBe(0);
    expect(result.issues.filter((item) => item.reason === 'unclosed-comment')).toHaveLength(1);
  });

  it('незакрытый комментарий в начале файла (до блока) → позиция 1:1, без блока-каскада', () => {
    const css = '/* начало\n.prs-slide { --prs-color-fg: #000; }\n';
    const result = parseTokensCss(css);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ reason: 'unclosed-comment', line: 1, column: 1, offset: 0 });
  });
});

describe('validateTokensCss: параметры и контракт', () => {
  it('slideId/file переопределяются; по умолчанию — theme/tokens.css', () => {
    const issues = validateTokensCss('.x { color: red; }\n', { slideId: 'slide-1', file: 'theme/custom.css' });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      slideId: 'slide-1',
      file: 'theme/custom.css',
      rule: 'L015',
      severity: 'error',
      code: 'E219',
      line: 1,
      column: 1,
    });
    expect(issues[0]?.metrics).toMatchObject({ reason: 'foreign-selector', code: 'E219' });
    expect(typeof issues[0]?.message).toBe('string');
  });

  it('loadTokens: default-бандл (T1.3) безусловно читается в Map из 38 имён', () => {
    // The default tokens file exists since T1.3 — no try/catch fallback any more (T1.2b, item 10).
    const tokens = loadTokens();
    expect(tokens).toBeInstanceOf(Map);
    expect(tokens.size).toBe(38);
    expect([...tokens.keys()].sort()).toEqual([...THEME_TOKEN_NAMES].sort());
    for (const name of THEME_TOKEN_NAMES) expect(typeof tokens.get(name), name).toBe('string');
  });

  it('loadTokens: неизвестный бандл → E010; недопустимый идентификатор темы → E220', () => {
    try {
      loadTokens('no-such-theme');
      throw new Error('ожидалась ошибка');
    } catch (error) {
      expect(error).toBeInstanceOf(PresentationError);
      expect((error as PresentationError).code).toBe('E010');
    }
    try {
      loadTokens('../evil');
      throw new Error('ожидалась ошибка');
    } catch (error) {
      expect(error).toBeInstanceOf(PresentationError);
      expect((error as PresentationError).code).toBe('E220');
    }
  });

  it('L015-сообщения на русском и содержат имя токена/селектора', () => {
    const issues = validateTokensCss('.prs-slide {\n  --prs-unknown: #fff;\n  --prs-color-fg: nope;\n}\n');
    expect(issues).toHaveLength(2);
    expect(issues[0]?.message).toContain('--prs-unknown');
    expect(issues[1]?.message).toContain('--prs-color-fg');
    expect(issues[1]?.message).toMatch(/[А-Яа-яЁё]/);
    expect(locOf('a\nb', 'b')).toEqual({ line: 2, column: 1 });
  });
});
