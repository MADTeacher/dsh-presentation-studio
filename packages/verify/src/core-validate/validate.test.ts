import { describe, expect, it } from 'vitest';

import {
  PresentationError,
  assetPathFromSrc,
  getLayout,
  parseSlide,
  slideFromParsed,
  validateSlide,
  type LayoutDef,
  type LayoutSlot,
  type ValidationIssue,
} from '@prs/core';

import { expectAt, locOf, rulesOf, slideFromSource, slideOf, slideSource } from './helpers';

const TITLE = '<h2 data-slot="title" data-id="title">Заголовок</h2>';
const BULLETS_OK = `${TITLE}\n<ul data-slot="bullets" data-id="bullets">\n  <li data-id="b1">Пункт</li>\n</ul>\n`;

function validate(layout: string, body: string): { source: string; issues: ValidationIssue[] } {
  const source = slideSource(layout, body);
  return { source, issues: validateSlide(slideFromSource(source)) };
}

function errorsOf(issues: readonly ValidationIssue[], rule = 'L012'): ValidationIssue[] {
  return issues.filter((issue) => issue.rule === rule);
}

interface ForbiddenCase {
  readonly name: string;
  readonly layout: string;
  readonly body: string;
  /** First occurrence of this text marks the expected `line:column` of the issue. */
  readonly at: string;
  readonly contains: string;
  readonly code: string;
  readonly severity?: 'error' | 'warn';
}

const FORBIDDEN: readonly ForbiddenCase[] = [
  {
    name: '<script> запрещён всегда',
    layout: 'free',
    body: '<script>alert(1)</script>\n',
    at: '<script>',
    contains: 'запрещён всегда',
    code: 'E210',
  },
  {
    name: '<iframe> запрещён всегда',
    layout: 'free',
    body: '<iframe src="https://example.com"></iframe>\n',
    at: '<iframe',
    contains: 'запрещён всегда',
    code: 'E210',
  },
  {
    name: '<object> запрещён всегда',
    layout: 'free',
    body: '<object data="x"></object>\n',
    at: '<object',
    contains: 'запрещён всегда',
    code: 'E210',
  },
  {
    name: 'инлайн-обработчик onclick',
    layout: 'free',
    body: '<div data-id="box-1" onclick="alert(1)">x</div>\n',
    at: 'onclick',
    contains: 'инлайн-обработчики',
    code: 'E211',
  },
  {
    name: 'неизвестный тег <custom>',
    layout: 'free',
    body: '<custom data-id="el-1">x</custom>\n',
    at: '<custom',
    contains: 'не входит в подмножество HTML',
    code: 'E210',
  },
  {
    name: 'неизвестный атрибут foo',
    layout: 'free',
    body: '<p data-id="p-1" foo="1">x</p>\n',
    at: 'foo',
    contains: 'атрибут «foo»',
    code: 'E211',
  },
  {
    name: '<style> в bullets',
    layout: 'bullets',
    body: `${BULLETS_OK}<style>p { color: red; }</style>\n`,
    at: '<style>',
    contains: 'разрешён только в free-слайде',
    code: 'E214',
  },
  {
    name: '@import в <style>',
    layout: 'free',
    body: '<style>@import url("https://example.com/a.css");</style>\n',
    at: '@import',
    contains: '@import запрещён',
    code: 'E214',
  },
  {
    name: 'внешний url(http…) в <style>',
    layout: 'free',
    body: '<style>.x { background-image: url(http://example.com/a.png); }</style>\n',
    at: 'url(',
    contains: 'внешний url',
    code: 'E214',
  },
  {
    name: '@font-face с внешним путём',
    layout: 'free',
    body: '<style>@font-face { font-family: "X"; src: url("https://example.com/x.woff2"); }</style>\n',
    at: 'url(',
    contains: '@font-face',
    code: 'E214',
  },
  {
    name: 'data-locked в bullets',
    layout: 'bullets',
    body: BULLETS_OK.replace('<li data-id="b1">', '<li data-id="b1" data-locked="true">'),
    at: 'data-locked',
    contains: 'data-locked допустим только в free',
    code: 'E215',
  },
  {
    name: 'инлайн left в bullets',
    layout: 'bullets',
    body: BULLETS_OK.replace('<li data-id="b1">', '<li data-id="b1" style="left: 10px">'),
    at: 'left: 10px',
    contains: 'инлайн-свойство «left»',
    code: 'E215',
  },
  {
    name: 'инлайн top/width/height в bullets',
    layout: 'bullets',
    body: BULLETS_OK.replace('<li data-id="b1">', '<li data-id="b1" style="color: red; top: 20px; width: 100px; height: 50px">'),
    at: 'top: 20px',
    contains: 'инлайн-свойство «top»',
    code: 'E215',
  },
  {
    name: 'javascript: в href',
    layout: 'free',
    body: '<p data-id="p-1"><a href="javascript:alert(1)">ссылка</a></p>\n',
    at: 'javascript:alert(1)',
    contains: 'javascript:',
    code: 'E211',
  },
];

describe('запрещённые конструкции §4/ADR-01/ADR-04 → L012 с позицией', () => {
  it.each(FORBIDDEN)('$name', ({ layout, body, at, contains, code, severity }) => {
    const source = slideSource(layout, body);
    const issues = validateSlide(slideFromSource(source));
    const errors = issues.filter((issue) => issue.rule === 'L012' && issue.severity === (severity ?? 'error'));
    expect(errors.length, `нет L012: ${JSON.stringify(issues)}`).toBeGreaterThan(0);
    const matching = errors.filter((issue) => issue.message.includes(contains));
    expect(matching.length, `нет L012 с «${contains}»: ${errors.map((issue) => issue.message).join(' | ')}`).toBeGreaterThan(0);
    expect(matching[0]?.code).toBe(code);
    expect(matching[0]?.file).toBe('slides/01-test.html');
    const expected = locOf(source, at);
    for (const issue of matching) {
      expect({ line: issue.line, column: issue.column }, issue.message).toEqual(expected);
      expect(issue.severity).toBe('error');
      expect(issue.file).toBe('slides/01-test.html');
    }
    // A valid body + one violation must not produce unrelated L006/L014 warnings.
    expect(issues.filter((issue) => issue.rule === 'L006')).toEqual([]);
  });

  it('позиция <style> в bullets — строка 10, колонка 1 (тело после front matter)', () => {
    const body = `${BULLETS_OK}<style>p { color: red; }</style>\n`;
    const { source, issues } = validate('bullets', body);
    const issue = errorsOf(issues).find((item) => item.message.includes('<style>'));
    expectAt(issue, source, '<style>');
    expect(issue?.line).toBe(10);
    expect(issue?.column).toBe(1);
  });

  it('сообщения L012 перечисляют допустимое; severity error, code E2xx', () => {
    const { issues } = validate('free', '<p data-id="p-1" foo="1">x</p>\n');
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({
      slideId: expect.any(String),
      elementId: 'p-1',
      rule: 'L012',
      severity: 'error',
      file: 'slides/01-test.html',
      code: 'E211',
    });
    expect(issue.message).toContain('data-*');
    expect(typeof issue.line).toBe('number');
    expect(typeof issue.column).toBe('number');
    expect(issue.metrics).toMatchObject({ code: 'E211', tag: 'p', attribute: 'foo' });
  });
});

describe('разрешённые конструкции §4', () => {
  it('все разрешённые теги и атрибуты в free-слайде → 0 issues', () => {
    const body = [
      '<h2 data-id="h-1" class="title" style="color: var(--prs-color-accent)" lang="ru" data-anything="ok">Заголовок</h2>',
      '<h3 data-id="h-2">Подзаголовок</h3>',
      '<h4 data-id="h-3">Мелкий заголовок</h4>',
      '<h1 data-id="h-0">Крупный заголовок</h1>',
      '<p data-id="p-1">Текст <strong>жирный</strong> <em>курсив</em> <code>код</code> <a href="https://example.com">ссылка</a> <span>спан</span><br><sup>1</sup><sub>2</sub><kbd>Ctrl</kbd><mark>mark</mark></p>',
      '<hr>',
      '<ul data-id="list-1"><li data-id="li-1">x</li></ul>',
      '<ol data-id="list-2"><li data-id="li-2">y</li></ol>',
      '<pre data-id="code-1"><code class="language-ts">const x = 1;</code></pre>',
      '<table data-id="table-1"><thead><tr><th>A</th></tr></thead><tbody><tr><td>B</td></tr></tbody></table>',
      '<figure data-id="img-1"><img data-id="img-2" src="../assets/a.png" alt="A" width="640" height="360"><figcaption>Подпись</figcaption></figure>',
      '<blockquote data-id="quote-1">Цитата</blockquote>',
      '<div data-id="box-1"><p data-id="p-2">x</p></div>',
      '',
    ].join('\n');
    const { issues } = validate('free', body);
    expect(issues.map((issue) => `${issue.rule} @${issue.line}:${issue.column} ${issue.message}`)).toEqual([]);
  });

  it('data-* атрибуты разрешены; inline style без box-свойств разрешён и в не-free', () => {
    const body = `${TITLE}\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1" data-custom="yes" style="color: var(--prs-color-accent)">Пункт</li></ul>\n`;
    expect(validate('bullets', body).issues).toEqual([]);
  });

  it('стилизованный free: data-locked + инлайн-бокс и один <style> с относительным @font-face → 0 issues', () => {
    const body = [
      '<style>',
      '  @font-face { font-family: "Local"; src: url("../assets/fonts/local.woff2"); }',
      '  .accent { color: var(--prs-color-accent); background-image: url(../assets/bg.png); }',
      '</style>',
      '<h2 data-id="title">Свободный слайд</h2>',
      '<img data-id="figure" src="../assets/scheme.svg" alt="Схема" data-locked="true" style="left: 120px; top: 240px; width: 640px; height: 360px">',
      '<p data-id="note" class="accent">Подпись</p>',
      '',
    ].join('\n');
    expect(validate('free', body).issues).toEqual([]);
  });
});

describe('<style> (ADR-01 §3)', () => {
  it('два <style> в free → ошибка на втором с позицией', () => {
    const body = '<style>.a { color: red; }</style>\n<p data-id="p-1">x</p>\n<style>.b { color: blue; }</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue.rule).toBe('L012');
    expect(issue.code).toBe('E214');
    expect(issue.message).toContain('только один <style>');
    expectAt(issue, source, '<style>.b');
  });

  it('вложенный <style> в free → ошибка «только на верхнем уровне»', () => {
    const body = '<div data-id="box-1"><style>.a { color: red; }</style></div>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('только на верхнем уровне');
    expectAt(issues[0], source, '<style>');
  });

  it('@import в free <style> запрещён; относительные url(../assets/…) и data: разрешены', () => {
    const bad = validate('free', '<style>@import "x.css";</style>\n');
    expect(bad.issues).toHaveLength(1);
    expect(bad.issues[0]?.code).toBe('E214');
    expect(bad.issues[0]?.message).toContain('@import');
    expectAt(bad.issues[0], bad.source, '@import');

    const good = validate('free', '<style>.x { background: url(../assets/a.png); } .y { background: url("data:image/svg+xml,%3Csvg%3E"); }</style>\n');
    expect(good.issues).toEqual([]);
  });

  it('@import внутри комментария не считается нарушением', () => {
    const { issues } = validate('free', '<style>/* @import "x.css"; */ .a { color: red; }</style>\n');
    expect(issues).toEqual([]);
  });
});

describe('CSS-сканер <style> (T1.2b, m1): строки, escape, https, url()', () => {
  it('строка с url(http…) не считается вызовом url(): ровно один внешний URL (E214), не ошибка url()', () => {
    const body = '<style>.x::after { content: "url(http://example.com/a.png)"; }</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toContain('внешний URL');
    expect(issue.message).not.toContain('url(…)');
    expectAt(issue, source, 'http://example.com/a.png');
  });

  it('строки не считаются кодом: content:"url(secret.png) url(../../x)" → 0 issues', () => {
    const body = '<style>.x::after { content: "url(secret.png) url(../../x)"; }</style>\n';
    expect(validate('free', body).issues).toEqual([]);
  });

  it('@import внутри строки не считается @import: content:"@import \\"x.css\\"" → 0 issues', () => {
    const body = '<style>.x::after { content: "@import \\"x.css\\""; }</style>\n';
    expect(validate('free', body).issues).toEqual([]);
  });

  it('@\\69mport (CSS escape) → @import запрещён; позиция — сырой @', () => {
    const body = '<style>@\\69mport "x.css";</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toContain('@import запрещён');
    expectAt(issue, source, '@\\69mport');
  });

  it('u\\72l(http…) и ht\\74p://… (CSS escape) → внешний url(); позиция — сырое начало url(', () => {
    const body = '<style>.x { background: u\\72l(ht\\74p://example.com/a.png); }</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toContain('внешний url');
    expect(issue.message).toContain('http://example.com/a.png');
    expectAt(issue, source, 'u\\72l(');
    expect(issue.metrics).toMatchObject({ target: 'http://example.com/a.png', external: true });
  });

  it('T1.11 M2: URL(https://…) — внешний url(); URL(../assets/…) и u\\72l(../assets/…) разрешены', () => {
    const bad = validate('free', '<style>.x { background: URL(https://cdn.example/x.png); }</style>\n');
    expect(bad.issues).toHaveLength(1);
    const issue = bad.issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toContain('внешний url');
    expect(issue.message).toContain('https://cdn.example/x.png');
    expectAt(issue, bad.source, 'URL(');
    expect(issue.metrics).toMatchObject({ target: 'https://cdn.example/x.png', external: true });

    const good = validate(
      'free',
      '<style>.a { background: URL(../assets/bg.svg); } .b { background: u\\72l("../assets/bg.svg"); }</style>\n',
    );
    expect(good.issues).toEqual([]);
  });

  it('image-set("https://…") → E214 на URL внутри строки', () => {
    const body = '<style>.x { background-image: image-set("https://example.com/a.png" 1x); }</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toContain('внешний URL');
    expect(issue.message).toContain('../assets/<файл>');
    expectAt(issue, source, 'https://example.com/a.png');
  });

  it('два https-URL в image-set → две E214 с точными позициями', () => {
    const body =
      '<style>.x { background-image: image-set("https://example.com/a.png" 1x, "http://cdn.example.com/b.png" 2x); }</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(2);
    expect(issues.map((issue) => issue.code)).toEqual(['E214', 'E214']);
    expectAt(issues[0], source, 'https://example.com/a.png');
    expectAt(issues[1], source, 'http://cdn.example.com/b.png');
  });

  it.each([
    'url(../../secret.png)',
    'url(secret.png)',
    'url(../../x)',
    'url(../assets/../secret.png)',
    'url(../assets/)',
    'url(../images/a.png)',
    'url(/etc/passwd)',
    'url(//example.com/a.png)',
    'url(ftp://example.com/a.png)',
  ])('недопустимый url %s → E214 на url(); сообщение перечисляет ../assets/<файл>, #<id>, data:', (target) => {
    const body = `<style>.x { background: ${target}; }</style>\n`;
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toMatch(/url\(…\)/);
    expect(issue.message).toContain('../assets/<файл>');
    expect(issue.message).toContain('#<id>');
    expect(issue.message).toContain('data:');
    expectAt(issue, source, 'url(');
  });

  it('url(../../secret.png) и url(secret.png) — не «внешний url», а недопустимый (E214); сообщение как в SPEC §4', () => {
    for (const target of ['../../secret.png', 'secret.png']) {
      const { source, issues } = validate('free', `<style>.x { background: url(${target}); }</style>\n`);
      expect(issues, target).toHaveLength(1);
      expect(issues[0]?.message, target).toContain(`недопустимый url(…) внутри <style>: url(«${target}»)`);
      expect(issues[0]?.message, target).toContain('допустимы только ../assets/<файл>, #<id> и data:');
      expect(issues[0]?.metrics, target).toMatchObject({ target, external: false });
      expectAt(issues[0], source, 'url(');
    }
  });

  it.each([
    'url(../assets/a.png)',
    'url("../assets/sub/a.png?v=1")',
    "url('../assets/a.png#frag')",
    'url(#grad)',
    'url("#grad")',
    'url("data:image/svg+xml,%3Csvg%3E")',
    'url(data:image/png;base64,AAAA)',
  ])('допустимый url %s → 0 issues', (target) => {
    expect(validate('free', `<style>.x { background: ${target}; }</style>\n`).issues).toEqual([]);
  });

  it('data:-URL со встроенным namespace http:// внутри url() допустим (внешний запрос не выполняется)', () => {
    const body =
      '<style>.x { background: url("data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\'%3E%3C/svg%3E"); }</style>\n';
    expect(validate('free', body).issues).toEqual([]);
  });

  it('@import url("https://…") → ровно 2 ошибки: @import и внешний url (без дубля за https://)', () => {
    const body = '<style>@import url("https://example.com/a.css");</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(2);
    const importIssue = issues.find((issue) => issue.message.includes('@import запрещён'));
    const urlIssue = issues.find((issue) => issue.message.includes('внешний url'));
    expect(importIssue, JSON.stringify(issues)).toBeDefined();
    expect(urlIssue, JSON.stringify(issues)).toBeDefined();
    expect(importIssue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(urlIssue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(importIssue?.message).not.toContain('https://');
    expect(urlIssue?.message).toContain('https://example.com/a.css');
    expect(urlIssue?.message).toContain('../assets/<файл>');
    expectAt(importIssue, source, '@import');
    expectAt(urlIssue, source, 'url(');
    // No third error from the generic https:// scan: the URL sits inside url().
    expect(issues.some((issue) => issue.message.includes('внешний URL'))).toBe(false);
    expect(issues.map((issue) => issue.code)).toEqual(['E214', 'E214']);
  });

  it('@import url("../assets/a.css") → только @import (цель url допустима); @import url(secret.css) → @import + недопустимый url', () => {
    const allowed = validate('free', '<style>@import url("../assets/a.css");</style>\n');
    expect(allowed.issues).toHaveLength(1);
    expect(allowed.issues[0]?.message).toContain('@import запрещён');

    const disallowed = validate('free', '<style>@import url(secret.css);</style>\n');
    expect(disallowed.issues).toHaveLength(2);
    expect(disallowed.issues[0]?.message).toContain('@import запрещён');
    expect(disallowed.issues[1]?.message).toContain('недопустимый url(…) внутри <style>: url(«secret.css»)');
  });

  it('URL в комментарии не считается: /* url(https://…) @import */ → 0 issues', () => {
    const body = '<style>/* url(https://example.com/a.png) @import "x.css"; */ .x { color: red; }</style>\n';
    expect(validate('free', body).issues).toEqual([]);
  });

  it('обычный url(...) c http внутри комментария или в @font-face: внешний путь в @font-face — E214 на url( с упоминанием @font-face', () => {
    const body = '<style>@font-face { font-family: "X"; src: url("https://example.com/x.woff2"); }</style>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('@font-face');
    expect(issues[0]?.message).toContain('../assets/<файл>');
    expect(issues[0]?.metrics).toMatchObject({ fontFace: true, external: true });
    expectAt(issues[0], source, 'url(');
  });
});

describe('инлайн-бокс в style (T1.2b, m2): комментарии, escape, url(), сущности', () => {
  const li = (style: string): string =>
    `${TITLE}\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1" style="${style}">Пункт</li></ul>\n`;

  it('left/**/: 10px → E215 на left (комментарий убран)', () => {
    const { source, issues } = validate('bullets', li('left/**/: 10px'));
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E215', elementId: 'b1' });
    expect(issue.message).toContain('инлайн-свойство «left»');
    expectAt(issue, source, 'left/**/:');
  });

  it('l\\65ft: 10px → E215 на l (escape декодирован в left)', () => {
    const { source, issues } = validate('bullets', li('l\\65ft: 10px'));
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E215', elementId: 'b1' });
    expect(issue.message).toContain('инлайн-свойство «left»');
    expectAt(issue, source, 'l\\65ft:');
  });

  it('background:url(../assets/a;left:1px.png) → 0 issues (содержимое url() не сканируется; цель — допустимый ../assets/…, T1.10 M3)', () => {
    expect(validate('bullets', li('background:url(../assets/a;left:1px.png); color: red')).issues).toEqual([]);
  });

  it('строка с left:1px не сканируется: content:"left: 1px; width: 2px" → 0 issues', () => {
    expect(validate('bullets', li('content:&quot;left: 1px; width: 2px&quot;; color: red')).issues).toEqual([]);
  });

  it('сущность &quot; перед left: колонка считается в сырых координатах (длина &quot; = 6)', () => {
    const style = 'content:&quot;left:1px&quot;; left: 10px';
    const { source, issues } = validate('bullets', li(style));
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E215', elementId: 'b1' });
    expect(issue.message).toContain('«left»');
    expectAt(issue, source, 'left: 10px');
    // Raw column differs from the decoded-value column by the 5 extra chars of each &quot; entity.
    const decodedPrefix = 'content:"left:1px"; ';
    expect(issue.column).toBe(locOf(source, style).column + decodedPrefix.length + 5 * 2);
  });

  it('top/width/height вне free: позиции каждого свойства точные (не только первого)', () => {
    const { source, issues } = validate('bullets', li('color: red; top: 20px; width: 100px; height: 50px'));
    expect(issues).toHaveLength(3);
    expect(issues.map((issue) => issue.metrics.property)).toEqual(['top', 'width', 'height']);
    expect(issues.every((issue) => issue.code === 'E215' && issue.rule === 'L012' && issue.elementId === 'b1')).toBe(true);
    expectAt(issues[0], source, 'top: 20px');
    expectAt(issues[1], source, 'width: 100px');
    expectAt(issues[2], source, 'height: 50px');
  });

  it('комментарий и &quot; перед width/height не сдвигают позиции; left внутри url() и строки игнорируется', () => {
    const style =
      'background:url(../assets/x;height:9px.png); content:&quot;top:1px&quot;; /* width: 2px */ left: 3px; height: 4px';
    const { source, issues } = validate('bullets', li(style));
    expect(issues).toHaveLength(2);
    expect(issues.map((issue) => issue.metrics.property)).toEqual(['left', 'height']);
    expectAt(issues[0], source, 'left: 3px');
    expectAt(issues[1], source, 'height: 4px');
  });
});

describe('слоты (SPEC §5): принадлежность, виды, кратность, обязательность', () => {
  it('неизвестный слот → L012 с позицией data-slot', () => {
    const body = `${TITLE}\n<p data-slot="nope" data-id="p-1">x</p>\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Пункт</li></ul>\n`;
    const { source, issues } = validate('bullets', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue.rule).toBe('L012');
    expect(issue.code).toBe('E212');
    expect(issue.message).toContain('слот «nope» не определён');
    expect(issue.message).toContain('title, bullets');
    expectAt(issue, source, 'data-slot="nope"');
  });

  it('несовместимый kind → L012; слот при этом не считается пустым', () => {
    const body = `${TITLE}\n<p data-slot="bullets" data-id="p-1">Абзац вместо списка</p>\n`;
    const { source, issues } = validate('bullets', body);
    expect(rulesOf(issues)).toEqual(['L012']);
    const issue = issues[0]!;
    expect(issue.code).toBe('E212');
    expect(issue.message).toContain('не подходит слоту «bullets»');
    expect(issue.message).toContain('list');
    expectAt(issue, source, 'data-slot="bullets"');
  });

  it('элемент без data-slot в не-free → L012 с позицией элемента', () => {
    const body = `${BULLETS_OK}<p data-id="p-1">Лишний абзац</p>\n`;
    const { source, issues } = validate('bullets', body);
    expect(rulesOf(issues)).toEqual(['L012']);
    expect(issues[0]?.code).toBe('E212');
    expect(issues[0]?.message).toContain('без data-slot');
    expectAt(issues[0], source, '<p data-id="p-1">');
  });

  it('multiple: false — второй элемент того же слота → L012 на втором', () => {
    const body = `${TITLE}\n<h2 data-slot="title" data-id="title-2">Второй заголовок</h2>\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Пункт</li></ul>\n`;
    const { source, issues } = validate('bullets', body);
    expect(rulesOf(issues)).toEqual(['L012']);
    expect(issues[0]?.code).toBe('E212');
    expect(issues[0]?.elementId).toBe('title-2');
    expect(issues[0]?.message).toContain('только один элемент');
    expectAt(issues[0], source, '<h2 data-slot="title" data-id="title-2">');
  });

  it('max: 2 (синтетическая раскладка) — третий элемент → L012; второй допустим', () => {
    const slot: LayoutSlot = { id: 'items', required: true, kinds: ['text'], multiple: true, max: 2 };
    const custom: LayoutDef = {
      id: 'custom',
      name: 'Custom',
      purpose: 'test',
      slots: [slot],
      constraints: {},
      template: '',
      example: '',
    };
    const okSource = slideSource('custom', '<p data-slot="items" data-id="p-1">1</p>\n<p data-slot="items" data-id="p-2">2</p>\n');
    expect(validateSlide(slideFromSource(okSource), custom)).toEqual([]);
    const badSource = slideSource('custom', '<p data-slot="items" data-id="p-1">1</p>\n<p data-slot="items" data-id="p-2">2</p>\n<p data-slot="items" data-id="p-3">3</p>\n');
    const issues = validateSlide(slideFromSource(badSource), custom);
    expect(rulesOf(issues)).toEqual(['L012']);
    expect(issues[0]?.elementId).toBe('p-3');
    expect(issues[0]?.message).toContain('не более 2');
    expectAt(issues[0], badSource, '<p data-slot="items" data-id="p-3">');
  });

  it('free: data-slot запрещён; вложенный data-slot запрещён', () => {
    const free = validate('free', '<p data-slot="title" data-id="p-1">x</p>\n');
    expect(rulesOf(free.issues)).toEqual(['L012']);
    expect(free.issues[0]?.message).toContain('не имеет слотов');
    expectAt(free.issues[0], free.source, 'data-slot="title"');

    const nestedBody = `${TITLE}\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1" data-slot="bullets">Пункт</li></ul>\n`;
    const nested = validate('bullets', nestedBody);
    expect(rulesOf(nested.issues)).toEqual(['L012']);
    expect(nested.issues[0]?.message).toContain('вложенного');
    expectAt(nested.issues[0], nested.source, 'data-slot="bullets">Пункт');
  });

  it('неизвестная раскладка → L012/E200, а не исключение', () => {
    const slide = slideOf('mystery', '<p data-id="p-1">x</p>');
    const issues = validateSlide(slide);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E200', line: 1, column: 1 });
    expect(issues[0]?.message).toContain('неизвестная раскладка «mystery»');
    // explicit unknown layout argument
    const free = slideOf('free', '<p data-id="p-1">x</p>');
    expect(validateSlide(free, 'mystery')[0]?.code).toBe('E200');
    // explicit LayoutDef and layout id are both accepted
    const bullets = slideOf('bullets', BULLETS_OK);
    expect(validateSlide(bullets, getLayout('bullets')!)).toEqual([]);
    expect(validateSlide(bullets, 'bullets')).toEqual([]);
  });

  it('синтезированный parse5 <tbody> не элемент и не ошибка: table без <tbody> валиден', () => {
    const body = `${TITLE}\n<table data-slot="table" data-id="table"><tr><td>A</td><td>B</td></tr></table>\n`;
    const parsed = parseSlide(slideSource('table', body), { file: 'slides/01-test.html' });
    expect(parsed.allElements.some((el) => el.tag === 'tbody')).toBe(false);
    expect(parsed.allElements.some((el) => el.tag === 'tr' && el.id === undefined)).toBe(true);
    const { issues } = validate('table', body);
    expect(issues).toEqual([]);
  });

  it('T3.6: table.caption — необязательный text-слот (один элемент); без caption валидно, второй caption / не тот вид → L012/E212', () => {
    const table = '<table data-slot="table" data-id="table"><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>';
    // Без caption — валидно: существующие деки не меняются (слот необязательный, не L006).
    expect(validate('table', `${TITLE}\n${table}\n`).issues).toEqual([]);
    // С caption — валидно; пустой необязательный caption не даёт L006.
    expect(validate('table', `${TITLE}\n${table}\n<p data-slot="caption" data-id="caption">Вывод по таблице</p>\n`).issues).toEqual([]);
    expect(validate('table', `${TITLE}\n${table}\n<p data-slot="caption" data-id="caption"></p>\n`).issues).toEqual([]);
    // Вид слота — только text: заголовок в caption не подходит (L012/E212).
    const wrongKind = validate('table', `${TITLE}\n${table}\n<h3 data-slot="caption" data-id="caption">Вывод</h3>\n`);
    expect(rulesOf(wrongKind.issues)).toEqual(['L012']);
    expect(wrongKind.issues[0]).toMatchObject({ code: 'E212', severity: 'error', elementId: 'caption' });
    expect(wrongKind.issues[0]?.message).toContain('не подходит слоту «caption»');
    expect(wrongKind.issues[0]?.message).toContain('допустимые виды: text');
    // Слот вмещает только один элемент: второй caption → L012/E212.
    const two = validate('table', `${TITLE}\n${table}\n<p data-slot="caption" data-id="caption">Раз</p>\n<p data-slot="caption" data-id="caption-2">Два</p>\n`);
    expect(rulesOf(two.issues)).toEqual(['L012']);
    expect(two.issues[0]).toMatchObject({ code: 'E212', elementId: 'caption-2' });
    expect(two.issues[0]?.message).toContain('слот «caption» допускает только один элемент');
  });
});

describe('L006 — пустой обязательный слот', () => {
  it('слот отсутствует → L006, позиция — начало тела слайда', () => {
    const source = slideSource('bullets', `${TITLE}\n`);
    const issues = validateSlide(slideFromSource(source));
    expect(rulesOf(issues)).toEqual(['L006']);
    const issue = issues[0]!;
    expect(issue.severity).toBe('error');
    expect(issue.code).toBe('E213');
    expect(issue.message).toContain('обязательный слот «bullets»');
    expect({ line: issue.line, column: issue.column }).toEqual(locOf(source, '<h2'));
    expect(issue.elementId).toBeUndefined();
    expect(issue.metrics).toMatchObject({ slot: 'bullets', layout: 'bullets', elements: 0 });
  });

  it('пустой <ul data-slot="bullets"> → L006 на элементе; пустой <li> — тоже пусто', () => {
    const emptyUl = validate('bullets', `${TITLE}\n<ul data-slot="bullets" data-id="bullets"></ul>\n`);
    expect(rulesOf(emptyUl.issues)).toEqual(['L006']);
    expect(emptyUl.issues[0]?.elementId).toBe('bullets');
    expect(emptyUl.issues[0]?.message).toContain('<ul> не содержит');
    expectAt(emptyUl.issues[0], emptyUl.source, '<ul data-slot="bullets"');

    const whitespace = validate('bullets', `${TITLE}\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1">   </li></ul>\n`);
    expect(rulesOf(whitespace.issues)).toEqual(['L006']);
    expectAt(whitespace.issues[0], whitespace.source, '<ul data-slot="bullets"');
  });

  it('пустой заголовок → L006 на заголовке; title layout без subtitle → L006', () => {
    const emptyTitle = validate('bullets', '<h2 data-slot="title" data-id="title">  </h2>\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Пункт</li></ul>\n');
    expect(rulesOf(emptyTitle.issues)).toEqual(['L006']);
    expect(emptyTitle.issues[0]?.elementId).toBe('title');
    expect(emptyTitle.issues[0]?.message).toContain('слот «title»');
    expectAt(emptyTitle.issues[0], emptyTitle.source, '<h2 data-slot="title"');

    const noSubtitle = validate('title', '<h1 data-slot="title" data-id="title">Заголовок</h1>\n<p data-slot="meta" data-id="meta">Автор</p>\n');
    expect(rulesOf(noSubtitle.issues)).toEqual(['L006']);
    expect(noSubtitle.issues[0]?.message).toContain('слот «subtitle»');
  });

  it('необязательный пустой слот (image-focus.caption) не даёт L006', () => {
    const body = `${TITLE}\n<img data-slot="image" data-id="image" src="../assets/a.png" alt="A">\n<p data-slot="caption" data-id="caption"></p>\n`;
    expect(validate('image-focus', body).issues).toEqual([]);
  });

  it('image в обязательном слоте считается содержимым (img — не пустой)', () => {
    const body = `${TITLE}\n<img data-slot="image" data-id="image" src="../assets/a.png" alt="A">\n`;
    expect(validate('image-focus', body).issues).toEqual([]);
  });
});

describe('фрагменты (L014)', () => {
  it('bullets с data-fragment → warn L014 с позицией атрибута; ошибок нет', () => {
    const body = `${TITLE}\n<ul data-slot="bullets" data-id="bullets">\n  <li data-id="b1" data-fragment="1">Пункт</li>\n</ul>\n`;
    const { source, issues } = validate('bullets', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L014', severity: 'warn', code: 'E217', elementId: 'b1' });
    expect(issue.message).toContain('steps и free');
    expectAt(issue, source, 'data-fragment="1"');
  });

  it('code-walk с data-fragment на верхнеуровневом элементе → L014; L006 не появляется', () => {
    const body = `${TITLE}\n<pre data-slot="code" data-id="code-main" data-fragment="1"><code class="language-ts">x</code></pre>\n<ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение</li></ul>\n`;
    const { source, issues } = validate('code-walk', body);
    expect(rulesOf(issues)).toEqual(['L014']);
    expectAt(issues[0], source, 'data-fragment="1"');
  });

  it('steps с фрагментами → 0 issues; free с data-fragment → 0 issues', () => {
    const steps = [
      TITLE,
      '<div data-slot="steps" data-id="step-1" data-fragment="1"><p>Шаг 1</p></div>',
      '<div data-slot="steps" data-id="step-2" data-fragment="2"><p>Шаг 2</p></div>',
      '',
    ].join('\n');
    expect(validate('steps', steps).issues).toEqual([]);
    expect(validate('free', '<p data-id="p-1" data-fragment="1">x</p>\n').issues).toEqual([]);
  });

  it('T1.11 m1: старая форма steps (ul/ol[data-slot="steps"] с li) → E212 (шаг — только верхнеуровневый элемент слота); каталожная форма и вложенный список чисты', () => {
    for (const tag of ['ul', 'ol']) {
      const old = `${TITLE}\n<${tag} data-slot="steps" data-id="steps">\n  <li data-id="s1">Шаг 1</li>\n  <li data-id="s2">Шаг 2</li>\n</${tag}>\n`;
      const { source, issues } = validate('steps', old);
      expect(rulesOf(issues), tag).toEqual(['L012']);
      expect(issues[0], tag).toMatchObject({ rule: 'L012', severity: 'error', code: 'E212', elementId: 'steps' });
      expect(issues[0]!.message).toContain('шаг');
      expect(issues[0]!.message).toContain('верхнеуровневый');
      expect(issues[0]!.message).toContain('старая форма');
      expect(issues[0]!.metrics).toMatchObject({ tag, slot: 'steps', layout: 'steps', reason: 'old-steps-list' });
      expectAt(issues[0], source, 'data-slot="steps" data-id="steps"');
    }
    // Catalog form: top-level elements of the steps slot (no list container) → clean.
    const catalog = [
      TITLE,
      '<div data-slot="steps" data-id="step-1" data-fragment="1"><p>Шаг 1</p></div>',
      '<div data-slot="steps" data-id="step-2" data-fragment="2"><p>Шаг 2</p></div>',
      '',
    ].join('\n');
    expect(validate('steps', catalog).issues).toEqual([]);
    // A list nested inside a step is content, not a step container.
    const nestedList = `${TITLE}\n<div data-slot="steps" data-id="step-1"><ul><li>Пункт</li></ul></div>\n`;
    expect(validate('steps', nestedList).issues).toEqual([]);
  });
});

describe('img src — относительный путь внутри assets/ (существование проверяет компилятор)', () => {
  it.each(['../assets/a.png', '../assets/sub/a.svg', '../assets/a.png?v=1#frag', '../assets/a%20b.png'])(
    'валидный src %s → 0 issues',
    (src) => {
      const { issues } = validate('free', `<img data-id="img-1" src="${src}" alt="A">\n`);
      expect(issues).toEqual([]);
    },
  );

  it.each([
    'assets/a.png',
    '../images/a.png',
    'https://example.com/a.png',
    'http://example.com/a.png',
    '//example.com/a.png',
    '/assets/a.png',
    '../assets/../secret.png',
    '../assets/',
    '../assets/%2e%2e/x.png',
    'data:image/png;base64,AAAA',
    '..\\assets\\a.png',
    'javascript:alert(1)',
  ])('невалидный src %s → L012/E216 с позицией значения', (src) => {
    const source = slideSource('free', `<img data-id="img-1" src="${src}" alt="A">\n`);
    const issues = validateSlide(slideFromSource(source));
    expect(rulesOf(issues)).toEqual(['L012']);
    const issue = issues[0]!;
    expect(issue.code).toBe('E216');
    expect(issue.elementId).toBe('img-1');
    expect(issue.message).toContain('недопустимый img src');
    expect({ line: issue.line, column: issue.column }).toEqual(locOf(source, src));
  });

  it('img без src → L012/E216 на теге; вложенный img валидируется; figure с img — ok', () => {
    const noSrc = validate('free', '<img data-id="img-1" alt="A">\n');
    expect(rulesOf(noSrc.issues)).toEqual(['L012']);
    expect(noSrc.issues[0]?.code).toBe('E216');
    expect(noSrc.issues[0]?.message).toContain('нет атрибута src');
    expectAt(noSrc.issues[0], noSrc.source, '<img');

    const nestedBad = validate('free', '<figure data-id="img-1"><img data-id="img-2" src="/etc/passwd" alt="A"></figure>\n');
    expect(rulesOf(nestedBad.issues)).toEqual(['L012']);
    expect(nestedBad.issues[0]?.elementId).toBe('img-2');
    expectAt(nestedBad.issues[0], nestedBad.source, '/etc/passwd');

    expect(validate('free', '<figure data-id="img-1"><img data-id="img-2" src="../assets/a.png" alt="A"><figcaption>Подпись</figcaption></figure>\n').issues).toEqual([]);
  });

  it('assetPathFromSrc: нормализация ../ и запрет выхода из assets/', () => {
    expect(assetPathFromSrc('../assets/a.png')).toBe('assets/a.png');
    expect(assetPathFromSrc('../assets/sub/a.svg?v=1')).toBe('assets/sub/a.svg');
    expect(assetPathFromSrc('assets/a.png')).toBeNull();
    expect(assetPathFromSrc('../../assets/a.png')).toBeNull();
    expect(assetPathFromSrc('../assets/../a.png')).toBeNull();
    expect(assetPathFromSrc('../assets/')).toBeNull();
    expect(assetPathFromSrc('')).toBeNull();
    expect(assetPathFromSrc('https://x/a.png')).toBeNull();
  });
});

describe('язык кода (L011 warn)', () => {
  it('pre code без language-* → один warn L011 с позицией <pre> и elementId', () => {
    const { source, issues } = validate('free', '<pre data-id="code-1"><code>let x = 1;</code></pre>\n');
    expect(rulesOf(issues)).toEqual(['L011']);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ severity: 'warn', code: 'E218', elementId: 'code-1' });
    expect(issue.message).toContain('class="language-');
    expect(issue.metrics).toMatchObject({ reason: 'missing-language' });
    expectAt(issue, source, '<pre data-id="code-1">');
    expect(errorsOf(issues)).toEqual([]);
  });

  it('pre с code.language-ts или language-* в списке классов → 0 issues; mermaid не предупреждается', () => {
    expect(validate('free', '<pre data-id="code-1"><code class="language-ts">let x = 1;</code></pre>\n').issues).toEqual([]);
    expect(validate('free', '<pre data-id="code-1"><code class="hljs language-ts">x</code></pre>\n').issues).toEqual([]);
    expect(validate('free', '<pre data-id="diagram-1" class="mermaid">flowchart LR\n  A --> B\n</pre>\n').issues).toEqual([]);
    expect(validate('free', '<p data-id="p-1"><code class="language-ts">inline</code></p>\n').issues).toEqual([]);
  });

  it('pre без <code> → warn; code-walk с правильным кодом → 0 issues', () => {
    const noCode = validate('free', '<pre data-id="code-1">просто текст</pre>\n');
    expect(rulesOf(noCode.issues)).toEqual(['L011']);
    const body = `${TITLE}\n<pre data-slot="code" data-id="code-main"><code class="language-ts">const x = 1;</code></pre>\n<ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение</li></ul>\n`;
    expect(validate('code-walk', body).issues).toEqual([]);
  });
});

describe('сортировка и контракт Issue', () => {
  it('issues отсортированы по позиции; каждая имеет rule/severity/message/metrics/file/line/column/code', () => {
    const body = '<p data-id="p-1" foo="1">x</p>\n<script>alert(1)</script>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(2);
    expect(issues.map((issue) => issue.message)).toEqual([
      expect.stringContaining('foo'),
      expect.stringContaining('script'),
    ]);
    expect({ line: issues[0]?.line, column: issues[0]?.column }).toEqual(locOf(source, 'foo'));
    expect({ line: issues[1]?.line, column: issues[1]?.column }).toEqual(locOf(source, '<script>'));
    for (const issue of issues) {
      for (const key of ['slideId', 'rule', 'severity', 'message', 'metrics', 'file', 'line', 'column', 'code'] as const) {
        expect(issue[key], key).toBeDefined();
      }
      expect(issue.message).toMatch(/[А-Яа-яЁё]/);
    }
  });

  it('parseSlide-ошибки (неизвестный ключ front matter) пробрасываются как PresentationError', () => {
    const good = '---\nid: s1\nlayout: free\ntitle: T\n---\n<p data-id="p-1">x</p>\n';
    const slide = slideFromParsed(parseSlide(good, { file: 'slides/01-test.html' }), { index: 0, file: 'slides/01-test.html' });
    expect(slide.id).toBe('s1');
    expect(() => validateSlide({ ...slide, source: '---\nid: s1\nlayout: free\ntitle: T\nextra: 1\n---\n<p>x</p>\n' })).toThrow(PresentationError);
  });
});

describe('T1.10 D8 — у <style> не может быть атрибутов', () => {
  it('<style> без атрибутов в free → 0 issues', () => {
    expect(validate('free', '<style>.x { color: var(--prs-color-fg); }</style>\n<div data-id="box-1">x</div>\n').issues).toEqual([]);
  });

  it('<style onload="…"> → L012 error E211 на onload (инлайн-обработчик)', () => {
    const body = '<style onload="alert(1)">.x { color: red; }</style>\n<div data-id="box-1">x</div>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E211', metrics: { tag: 'style', attribute: 'onload' } });
    expect(issue.message).toContain('onload');
    expect(issue.message).toContain('запрещён');
    expectAt(issue, source, 'onload');
  });

  it.each(['src="x.css"', 'type="text/css"', 'media="screen"'])('<style %s> → L012 error E214 на атрибут', (attr) => {
    const body = `<style ${attr}>.x { color: red; }</style>\n<div data-id="box-1">x</div>\n`;
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const name = attr.slice(0, attr.indexOf('='));
    expect(issues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214', metrics: { tag: 'style', attribute: name } });
    expect(issues[0]?.message).toContain(name);
    expectAt(issues[0], source, name);
  });

  it('атрибут <style> в не-free слайде → и «только в free» E214, и ошибка атрибута', () => {
    const { issues } = validate('bullets', `${BULLETS_OK}<style media="screen">.x{}</style>\n`);
    expect(issues.map((issue) => [issue.rule, issue.code, issue.metrics.tag ?? null, issue.metrics.attribute ?? null])).toEqual([
      ['L012', 'E214', null, null],
      ['L012', 'E214', 'style', 'media'],
    ]);
    expect(issues[0]?.message).toContain('только в free');
    expect(issues[1]?.message).toContain('media');
  });
});

describe('T1.10 M3 — строковые аргументы URL-функций (E214)', () => {
  const styleBody = (decl: string): string => `<style>.x { background-image: ${decl}; }</style>\n<div data-id="box-1">x</div>\n`;

  it.each([
    ['image-set("//evil.example/a.png" 1x)', '//evil.example/a.png', 'image-set'],
    ['-webkit-image-set("//evil.example/a.png" 1x)', '//evil.example/a.png', '-webkit-image-set'],
    ['image("https://evil.example/a.png")', 'https://evil.example/a.png', 'image'],
    ['-webkit-image("//evil.example/a.png")', '//evil.example/a.png', '-webkit-image'],
    ['cross-fade("https://evil.example/a.png", url(../assets/b.png), 50%)', 'https://evil.example/a.png', 'cross-fade'],
  ])('%s → E214 «внешний URL» на значение строки', (decl, url, fn) => {
    const { source, issues } = validate('free', styleBody(decl));
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toContain('внешний URL');
    expect(issue.message).toContain(url);
    expect(issue.message).toContain(fn);
    expect(issue.metrics).toMatchObject({ target: url, function: fn, external: true });
    expectAt(issue, source, url);
  });

  it.each([
    ['image-set("secret.png" 1x)', 'secret.png'],
    ['image("../../secret.png")', '../../secret.png'],
    ['image-set("../assets/../secret.png" 1x)', '../assets/../secret.png'],
    ['cross-fade("images/a.png", url(../assets/b.png), 50%)', 'images/a.png'],
  ])('%s → E214 «недопустимый путь» (не внешний)', (decl, expected) => {
    const { source, issues } = validate('free', styleBody(decl));
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214' });
    expect(issue.message).toContain('недопустимый путь');
    expect(issue.metrics).toMatchObject({ external: false });
    expectAt(issue, source, expected);
  });

  it.each([
    'image-set("../assets/a.png" 1x)',
    "-webkit-image-set('../assets/a.png' 1x, '../assets/a@2x.png' 2x)",
    'image("../assets/a.png", red)',
    'image-set("../assets/a.png" type("image/png") 1x)',
    'cross-fade("../assets/a.png", "../assets/b.png", 50%)',
    'image-set("data:image/png;base64,AAAA" 1x)',
    'image-set("#grad" 1x)',
  ])('%s → 0 issues (те же правила, что url())', (decl) => {
    expect(validate('free', styleBody(decl)).issues).toEqual([]);
  });

  it('type("image/png") внутри image-set не считается URL; url() внутри cross-fade проверяется как url()', () => {
    expect(validate('free', styleBody('image-set("../assets/a.png" type("image/png") 1x)')).issues).toEqual([]);
    const badFont = '<style>@font-face { font-family: "X"; src: image-set("https://evil.example/x.woff2" 1x); }</style>\n<div data-id="box-1">x</div>\n';
    const { issues } = validate('free', badFont);
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('внешний URL');
    expect(issues[0]?.metrics).toMatchObject({ target: 'https://evil.example/x.woff2', function: 'image-set', external: true });
  });
});

describe('T1.10 M3 — inline style: url() и URL-функции (E214, сходится с checkExport)', () => {
  it('inline style="…url(https://…)" → E214 на url(; позиция в сырых координатах атрибута', () => {
    const body =
      '<div data-id="bg" style="position: absolute; left: 0; top: 0; background: url(https://cdn.example/bg.png)"></div>\n';
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214', elementId: 'bg' });
    expect(issue.message).toContain('внешний url(…)');
    expect(issue.message).toContain('https://cdn.example/bg.png');
    expect(issue.metrics).toMatchObject({ target: 'https://cdn.example/bg.png', external: true, context: 'inline-style' });
    expectAt(issue, source, 'url(https://cdn.example/bg.png)');
  });

  it.each([
    ["background: image-set('https://cdn.example/a.png' 1x)", 'https://cdn.example/a.png', 'image-set'],
    ["background-image: -webkit-image-set('//cdn.example/a.png' 1x)", '//cdn.example/a.png', '-webkit-image-set'],
    ["background-image: image('https://cdn.example/a.png')", 'https://cdn.example/a.png', 'image'],
    ["background: -webkit-image('//cdn.example/a.png')", '//cdn.example/a.png', '-webkit-image'],
    ["background: cross-fade('//cdn.example/a.png', url(../assets/b.png), 50%)", '//cdn.example/a.png', 'cross-fade'],
  ])('inline style с %s → E214', (decl, url, fn) => {
    const body = `<div data-id="bg" style="position: absolute; left: 0; top: 0; ${decl}"></div>\n`;
    const { source, issues } = validate('free', body);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({
      rule: 'L012',
      severity: 'error',
      code: 'E214',
      elementId: 'bg',
      metrics: { target: url, function: fn, external: true, context: 'inline-style' },
    });
    expect(issue.message).toContain('внешний URL');
    expectAt(issue, source, url);
  });

  it.each([
    "background: url('../assets/a.png')",
    'background: url(../assets/a.png)',
    "background-image: image-set('../assets/a.png' 1x)",
    "background-image: -webkit-image-set('../assets/a.png' 1x)",
    "background: image('../assets/a.png', red)",
    "background: cross-fade('../assets/a.png', '../assets/b.png', 50%)",
    "background: url('data:image/png;base64,AAAA')",
    'fill: url(#grad)',
  ])('inline style с допустимым %s → 0 issues', (decl) => {
    const body = `<div data-id="bg" style="position: absolute; left: 0; top: 0; ${decl}"></div>\n`;
    expect(validate('free', body).issues).toEqual([]);
  });

  it("inline style с url('secret.png') / image-set('secret.png' 1x) → E214 «недопустимый» (не внешний)", () => {
    for (const [decl, target] of [
      ["background: url('secret.png')", 'secret.png'],
      ["background-image: image-set('secret.png' 1x)", 'secret.png'],
      ["background-image: image('../../x.png')", '../../x.png'],
    ] as const) {
      const body = `<div data-id="bg" style="position: absolute; left: 0; top: 0; ${decl}"></div>\n`;
      const { issues } = validate('free', body);
      expect(issues, decl).toHaveLength(1);
      expect(issues[0]?.code, decl).toBe('E214');
      expect(issues[0]?.message, decl).toContain('недопустимый');
      expect(issues[0]?.metrics, decl).toMatchObject({ target, external: false, context: 'inline-style' });
    }
  });

  it('inline url(https://…) вне free (bullets li) → E214 тоже (плюс бокс-свойства, если есть)', () => {
    const body = `${TITLE}\n<ul data-slot="bullets" data-id="bullets"><li data-id="b1" style="background: url(https://cdn.example/x.png)">Пункт</li></ul>\n`;
    const { issues } = validate('bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E214', elementId: 'b1' });
    expect(issues[0]?.message).toContain('https://cdn.example/x.png');
  });
});
