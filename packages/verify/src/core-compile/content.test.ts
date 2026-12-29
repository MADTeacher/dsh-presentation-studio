import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DEFAULT_CODE_THEME,
  ERROR_CODES,
  PresentationError,
  classifyLink,
  countRenderedCodeLines,
  highlightCode,
  imageDistortion,
  parseSlide,
  renderMathText,
  resolveImageFile,
  slideFromParsed,
  transformSlide,
} from '@prs/core';

import { CODE_SOURCE, MATH_SOURCE, PNG_2X1_BASE64, STEPS_EXAMPLE, STEPS_SOURCE, slide } from './fixture';

const tokens = {};
const svg = new Map();
const imageSizes = new Map();
const run = (source: string, layout: string, extra: Partial<Parameters<typeof transformSlide>[0]> = {}) =>
  transformSlide({ parsed: parseSlide(source, { file: 'slides/01-test.html' }), layout, tokens, svg, imageSizes, deckRoot: process.cwd(), ...extra });

describe('content: Shiki', () => {
  it('language-ts → <pre class="shiki github-light"> с ≥ 5 токенами и инлайн-цветами', async () => {
    const { html, lines, highlighted } = await highlightCode('function f(a: number) {\n  return a;\n}', 'ts');
    expect(highlighted).toBe(true);
    expect(lines).toBe(3);
    expect(html).toMatch(new RegExp(`^<pre class="shiki ${DEFAULT_CODE_THEME}"[^>]*style="[^"]*color:`));
    const spans = html.match(/<span style="color:/g) ?? [];
    expect(spans.length).toBeGreaterThanOrEqual(5);
    expect(html).not.toContain('--shiki-');
    expect(html.match(/<span class="line">/g)).toHaveLength(3);
  });

  it('сохраняет <, >, & экранированными и переносы строк', async () => {
    const code = 'if (a < b && c > d) {\n  x = "&";\n}';
    const { html } = await highlightCode(code, 'ts');
    expect(html).toContain('&#x3C;');
    expect(html).toContain('&#x26;&#x26;');
    expect(html).not.toContain('<b ');
    expect(html).not.toContain('< d');
    expect(html).not.toContain('"&"');
    expect(html).toContain('&#x26;');
    expect(html).not.toContain('<b &&');
    expect(html.split('\n')).toHaveLength(3);
  });

  it('неизвестный язык → экранированный текст без подсветки;主题 меняет класс', async () => {
    const plain = await highlightCode('<x>', 'no-such-lang');
    expect(plain.highlighted).toBe(false);
    expect(plain.html).toContain('&lt;x&gt;');
    expect(plain.html).toContain('class="language-no-such-lang"');
    const dark = await highlightCode('a', 'js', 'github-dark');
    expect(dark.html).toContain('github-dark');
  });

  it('в слайде: pre заменяется, data-id/data-slot сохранены, строки посчитаны', async () => {
    const parsed = parseSlide(CODE_SOURCE, { file: 'slides/01-test.html' });
    const content = await transformSlide({ parsed, layout: 'code-walk', tokens, svg, imageSizes, deckRoot: process.cwd() });
    expect(content.codeLines['code-main']).toBe(5);
    expect(content.body).toMatch(/<pre data-id="code-main" data-slot="code" class="shiki github-light" style="[^"]*">/);
    expect(content.body).toContain('<code class="language-ts">');
    expect(content.body).toContain('language-ts"><span class="line">');
    expect(content.body).not.toContain('language-ts">function');
    expect(content.body).toContain('<li data-id="n1">Инвариант');
    expect(content.body).not.toContain('class="katex');
  });
});

describe('content: KaTeX', () => {
  const where = { file: 'slides/01-test.html', source: MATH_SOURCE, range: { start: 0, end: 0 } };

  it('$…$ → .katex (inline), $$…$$ → .katex-display', () => {
    const inline = renderMathText('Сложность $O(n)$ тут', where);
    expect(inline).toContain('class="katex"');
    expect(inline).not.toContain('katex-display');
    expect(inline).toContain('Сложность ');
    expect(inline).not.toContain('$O(n)$');
    const display = renderMathText('$$x^2$$', where);
    expect(display).toContain('class="katex-display"');
    expect(display).toContain('<span class="katex-html" aria-hidden="true">');
  });

  it('экранирование \\$ и валюта $5 … $10 не формула', () => {
    expect(renderMathText('цена \\$5 и $10', where)).toBe('цена $5 и $10');
    expect(renderMathText('$5 и $10', where)).not.toContain('katex');
    expect(renderMathText('$x$ и $10', where)).toMatch(/^<span class="katex">.*<\/span> и \$10$/);
  });

  it('незакрытый $ остаётся текстом; текст экранируется как HTML', () => {
    expect(renderMathText('a < b & $x', where)).toBe('a &lt; b &amp; $x');
    expect(renderMathText('$$<b>', where)).toBe('$$&lt;b&gt;');
  });

  it('в слайде: p/li/h* рендерятся, <code> не трогается, вложенный span тоже', async () => {
    const content = await run(MATH_SOURCE, 'free');
    expect(content.hasMath).toBe(true);
    expect(content.body).toMatch(/<p data-id="m1">Сложность <span class="katex">/);
    expect(content.body).toContain('<span class="katex-display">');
    expect(content.body).toContain('<code>$not math$</code>');
    expect(content.body).toMatch(/<span data-id="s1"><span class="katex">/);
    expect(content.body).toContain('цена $5.');
  });

  it('T3.6: правило валюты m6 — формула не открывается цифрой сразу после $; рабочие формы — ${2}^{32}$, ${0}{,}75$ и $$…$$', () => {
    // Verified against renderMathText: a `$` immediately followed by a digit is currency and stays literal.
    expect(renderMathText('$2^{32}$', where)).toBe('$2^{32}$');
    expect(renderMathText('$0{,}75$', where)).toBe('$0{,}75$');
    expect(renderMathText('$0.75$', where)).toBe('$0.75$');
    // The working inline forms: brace the leading digit so the `$` is followed by `{`, not a digit.
    const power = renderMathText('${2}^{32}$', where);
    expect(power).toContain('class="katex"');
    expect(power).not.toContain('katex-display');
    expect(power).not.toContain('${2}');
    expect(power).not.toContain('$');
    const decimal = renderMathText('${0}{,}75$', where);
    expect(decimal).toContain('class="katex"');
    expect(decimal).not.toContain('$');
    // `\(…\)` is NOT a delimiter: no math is recognised, the backslashes stay literal text.
    expect(renderMathText('\\(2^{32}\\)', where)).toBe('\\(2^{32}\\)');
    expect(renderMathText('\\(2^{32}\\)', where)).not.toContain('katex');
    // Display math has no currency rule: both $$2^{32}$$ and $${2}^{32}$$ render, braces optional.
    for (const form of ['$$2^{32}$$', '$${2}^{32}$$', '$$0{,}75$$']) {
      const html = renderMathText(form, where);
      expect(html, form).toContain('class="katex-display"');
    }
    // A stray unescaped `$` later in the same text node can pair with the `$` after a literal
    // "$2^{32}" and turn the following text into math: the power itself is still not rendered.
    const stray = renderMathText('$2^{32}$ x$', where);
    expect(stray.startsWith('$2^{32}<span class="katex">')).toBe(true);
    // Two currency amounts stay literal (each `$` is followed by a digit); `\$` is the explicit escape.
    expect(renderMathText('$5 and $10', where)).toBe('$5 and $10');
    expect(renderMathText('$0.75, $1.25', where)).toBe('$0.75, $1.25');
    expect(renderMathText('price \\$5', where)).toBe('price $5');
  });

  it('T3.6: в слайде $2^{32}$/$0{,}75$ остаются текстом, ${2}^{32}$/${0}{,}75$ рендерятся KaTeX', async () => {
    const source = [
      '---',
      'id: currency-forms',
      'layout: free',
      'title: Currency forms',
      '---',
      '<p data-id="m1">$2^{32}$</p>',
      '<p data-id="m2">${2}^{32}$</p>',
      '<p data-id="m3">$0{,}75$</p>',
      '<p data-id="m4">${0}{,}75$</p>',
      '',
    ].join('\n');
    const content = await run(source, 'free');
    expect(content.hasMath).toBe(true);
    expect(content.body).toContain('<p data-id="m1">$2^{32}$</p>');
    expect(content.body).toContain('<p data-id="m3">$0{,}75$</p>');
    expect(content.body).toMatch(/<p data-id="m2"><span class="katex">/);
    expect(content.body).toMatch(/<p data-id="m4"><span class="katex">/);
  });

  it('ошибка KaTeX → E602 с позицией', () => {
    expect(ERROR_CODES.E602).toBe('CONTENT_KATEX');
    expect(ERROR_CODES.E603).toBe('CONTENT_SHIKI');
    expect(ERROR_CODES.E604).toBe('CONTENT_LINK_UNSAFE');
    expect(ERROR_CODES.E600).toBe('CONTENT_MERMAID');
    expect(ERROR_CODES.E601).toBe('CONTENT_IMAGE_MISSING');
  });
});

describe('content: ссылки, изображения, фрагменты', () => {
  it('classifyLink: http(s)/относительные — можно, javascript:/data: — нельзя', () => {
    expect(classifyLink('https://a.b/c')).toBe('external');
    expect(classifyLink('http://a.b')).toBe('external');
    expect(classifyLink('../assets/x.html#a')).toBe('relative');
    expect(classifyLink('#top')).toBe('relative');
    expect(classifyLink('javascript:alert(1)')).toBe('unsafe');
    expect(classifyLink('DATA:text/html,x')).toBe('unsafe');
    expect(classifyLink('//cdn.example/x')).toBe('unsafe');
  });

  it('B2 classifyLink: URL-parser normalization — all C0/space stripped, backslash = slash, NBSP/BOM trimmed like core trim()', () => {
    // Review table: these reach the browser as protocol-relative `//evil`
    // (`\evil` with ONE leading backslash is only the root-relative path `/evil`).
    for (const href of ['/\t/evil', '/\n/evil', '/\r/evil', '/\t\r\n /evil', '/\\evil', '\\\\evil', '\\/evil', '/\\/evil', ' \t//evil', '\t//evil', '\u0000//evil']) {
      expect(classifyLink(href), JSON.stringify(href)).toBe('unsafe');
    }
    // Obfuscated http(s) URLs are real external targets: compiler adds target/rel.
    for (const href of [
      'ht\ntps' + '://example.test/x',
      'ht\ttps' + '://example.test/x',
      'h\nt\ntp\ts' + '://example.test/x',
      'http:/\\' + 'example.test/x',
      'https:\\\\' + 'example.test/x',
      ' \n\thttps' + '://example.test/x',
      '\u00a0https' + '://example.test/x',
      '\ufeffhttps' + '://example.test/x',
    ]) {
      expect(classifyLink(href), JSON.stringify(href)).toBe('external');
    }
    // Leading NBSP/BOM must not hide a scheme or a protocol-relative prefix.
    for (const href of ['\u00a0javascript:alert(1)', '\ufeffjavascript:alert(1)', '\u00a0/\t/evil', '\ufeff//evil']) {
      expect(classifyLink(href), JSON.stringify(href)).toBe('unsafe');
    }
    // Relative paths (including Windows-style backslashes) stay relative/safe:
    // a single leading `\` is a root-relative path `/evil` on the same origin.
    for (const href of ['../assets/x.html#a', '#top', '/abs/path', 'page.html?x=1', 'assets\\pic.html', '\\evil']) {
      expect(classifyLink(href), JSON.stringify(href)).toBe('relative');
    }
    // Other schemes remain unsafe.
    expect(classifyLink('mailto:a@b.c')).toBe('unsafe');
    expect(classifyLink('ftp://example.test/x')).toBe('unsafe');
  });

  it('внешняя ссылка получает target=_blank rel=noopener; javascript: → E604 с позицией', async () => {
    const src = '---\nid: a\nlayout: free\ntitle: t\n---\n<p data-id="p"><a href="https://x.y" target="_top">1</a> <a href="javascript:x" data-id="bad">2</a></p>';
    const parsed = parseSlide(src, { file: 'slides/01-test.html' });
    const ok = await run(src.replace('javascript:x', 'about.html'), 'free');
    expect(ok.body).toContain('<a href="https://x.y" target="_blank" rel="noopener noreferrer">1</a>');
    expect(ok.body).toContain('<a href="about.html" data-id="bad">2</a>');
    await expect(transformSlide({ parsed, layout: 'free', tokens, svg, imageSizes, deckRoot: process.cwd() })).rejects.toMatchObject({
      code: 'E604',
      line: 6,
      column: expect.any(Number),
    });
  });

  it('B2: obfuscated hrefs — `ht\\ntps://…` becomes an external link with target/rel; `/<tab>/evil`, `/\\evil`, `\\\\evil` are rejected with E604', async () => {
    const page = (href: string): string => '---\nid: a\nlayout: free\ntitle: t\n---\n<p data-id="p"><a href="' + href + '">1</a></p>';
    // Tab/newline inside the scheme is stripped by the URL parser → external https link.
    const external = await run(page('ht\ntps' + '://x.y/a'), 'free');
    expect(external.body).toContain('<a href="ht\ntps' + '://x.y/a" target="_blank" rel="noopener noreferrer">1</a>');
    const backslashExternal = await run(page('http:/\\' + 'x.y/a'), 'free');
    expect(backslashExternal.body).toContain('target="_blank" rel="noopener noreferrer"');
    // Protocol-relative obfuscation must never be accepted as a relative link.
    for (const bad of ['/\t/evil', '/\n/evil', '/\\evil', '\\\\evil', '\\/evil', '\u00a0javascript:alert(1)', '\ufeffjavascript:alert(1)']) {
      await expect(run(page(bad), 'free'), JSON.stringify(bad)).rejects.toMatchObject({
        code: 'E604',
        line: 6,
        column: expect.any(Number),
      });
    }
  });

  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'prs-img-'));
    mkdirSync(join(dir, 'assets'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('отсутствующая картинка → E601 с позицией src', async () => {
    const src = '---\nid: a\nlayout: free\ntitle: t\n---\n<figure data-id="f"><img src="missing.png" alt=""></figure>';
    await expect(run(src, 'free', { deckRoot: dir })).rejects.toMatchObject({ code: 'E601', line: 6, details: { src: 'missing.png' } });
  });

  it('img: %20 и ?query#hash нормализуются (T1.2), src в теле остаётся авторским; выход из assets → E601 с позицией', async () => {
    writeFileSync(join(dir, 'assets', 'a b.png'), Buffer.from(PNG_2X1_BASE64, 'base64'));
    writeFileSync(join(dir, 'secret.png'), Buffer.from(PNG_2X1_BASE64, 'base64'));
    const okSource = '---\nid: a\nlayout: free\ntitle: t\n---\n<img data-id="i" src="../assets/a%20b.png?v=1#frag" alt="">';
    const ok = await run(okSource, 'free', { deckRoot: dir });
    expect(ok.images).toHaveLength(1);
    expect(ok.images[0]!.file).toBe(join(dir, 'assets', 'a b.png'));
    expect(ok.images[0]!.src).toBe('../assets/a%20b.png?v=1#frag');
    // The body keeps the authored deck-relative src; renderStatic rewrites it for the target.
    expect(ok.body).toContain('src="../assets/a%20b.png?v=1#frag"');
    // `../assets/../secret.png` must not read a file outside assets/ even though it exists.
    const badSource = '---\nid: a\nlayout: free\ntitle: t\n---\n<img data-id="i" src="../assets/../secret.png" alt="">';
    await expect(run(badSource, 'free', { deckRoot: dir })).rejects.toMatchObject({
      code: 'E601',
      line: 6,
      column: 18,
      details: { src: '../assets/../secret.png' },
    });
  });

  it('resolveImageFile и imageDistortion', () => {
    // m7: T1.2 normalization — canonical `../assets/…`, %20 decoded, query/hash dropped.
    expect(resolveImageFile(dir, '../assets/pic.png')).toBe(join(dir, 'assets', 'pic.png'));
    expect(resolveImageFile(dir, '../assets/a%20b.png')).toBe(join(dir, 'assets', 'a b.png'));
    expect(resolveImageFile(dir, '../assets/a.png?v=1#frag')).toBe(join(dir, 'assets', 'a.png'));
    expect(resolveImageFile(dir, '../assets/sub/pic.png')).toBe(join(dir, 'assets', 'sub', 'pic.png'));
    // Paths outside assets/ (escapes, old-style forms, schemes) are rejected, never read.
    for (const bad of ['../assets/../secret.png', '../images/pic.png', 'assets/pic.png', 'pic.png', '../assets/%2e%2e/x.png', 'https://x.y/a.png']) {
      expect(() => resolveImageFile(dir, bad), bad).toThrow(PresentationError);
      try {
        resolveImageFile(dir, bad);
      } catch (error) {
        expect(error).toMatchObject({ code: 'E601', details: { src: bad } });
      }
    }
    expect(imageDistortion({ width: 200, height: 100 }, { width: 400, height: 200 })).toBe(0);
    expect(imageDistortion({ width: 200, height: 101 }, { width: 400, height: 200 })).toBeCloseTo(0.0099, 4);
    expect(imageDistortion({ width: 200 }, { width: 400, height: 200 })).toBeUndefined();
    expect(imageDistortion({ width: 0, height: 0 }, { width: 400, height: 200 })).toBeUndefined();
  });

  it('фрагменты: data-fragment → class="fragment" data-fragment-index; steps — по порядку', async () => {
    // STEPS_SOURCE — `getLayout('steps').template` (catalog): 3 top-level steps with
    // explicit 1-based data-fragment="1…3", normalized to 0-based 0…2 (B2).
    const content = await run(STEPS_SOURCE, 'steps');
    expect(content.fragments).toBe(3);
    expect(content.body).toContain('<div class="fragment" data-fragment-index="0" data-slot="steps" data-id="step-1" data-fragment="1">');
    expect(content.body).toContain('<div class="fragment" data-fragment-index="1" data-slot="steps" data-id="step-2" data-fragment="2">');
    expect(content.body).toContain('<div class="fragment" data-fragment-index="2" data-slot="steps" data-id="step-3" data-fragment="3">');
    expect(content.body.match(/class="fragment"/g)).toHaveLength(3);
    // children of steps are content, never fragments
    expect(content.body).not.toMatch(/<(?:h3|p)[^>]*class="fragment"/);
    expect(content.body.match(/data-fragment-index=/g)).toHaveLength(3);
    const explicit = await run('---\nid: a\nlayout: bullets\ntitle: t\n---\n<p data-slot="bullets" data-id="p" class="lead" data-fragment="2">x</p>', 'bullets');
    expect(explicit.body).toContain('<p data-fragment-index="2" data-slot="bullets" data-id="p" class="lead fragment" data-fragment="2">');
    // Outside `steps` the explicit data-fragment stays as authored (1-based ordinals are a steps rule).
    const other = await run(STEPS_SOURCE, 'bullets');
    expect(other.body).not.toContain('data-fragment-index="0"');
    expect(other.body).toContain('data-fragment-index="1"');
    expect(other.body).toContain('data-fragment-index="3"');
    // The catalog example (4 top-level steps) gives 4 fragments and indices 0…3.
    const example = await run(STEPS_EXAMPLE, 'steps');
    expect(example.fragments).toBe(4);
    expect(example.body.match(/class="fragment"/g)).toHaveLength(4);
    for (let index = 0; index < 4; index += 1) {
      expect(example.body).toContain(`data-fragment-index="${index}"`);
    }
  });

  it('T1.11 M4: вложенный data-fragment внутри Shiki-<pre> переносится на заменяющий <pre> (free и code-walk), fragments честный', async () => {
    const nested = (layout: string): string =>
      `---\nid: nested\nlayout: ${layout}\ntitle: t\n---\n<pre data-id="code-main"><code class="language-ts" data-fragment="1">const x = 1;</code></pre>\n`;
    for (const layout of ['free', 'code-walk']) {
      const content = await run(nested(layout), layout);
      // The fragment lives on the replacement `<pre>`, not on a swallowed `<code>`.
      expect(content.body, layout).toContain('class="shiki github-light fragment"');
      expect(content.body, layout).toContain('data-fragment-index="1"');
      expect(content.body.match(/class="[^"]*\bfragment\b[^"]*"/g) ?? [], layout).toHaveLength(1);
      expect(content.body.match(/data-fragment-index="/g) ?? [], layout).toHaveLength(1);
      expect(content.body, layout).not.toContain('class="language-ts fragment"');
      expect(content.body, layout).not.toMatch(/<code[^>]*data-fragment-index/);
      // `fragments` matches what is rendered: index 1 as authored → 2 slots (0 absent, 1 on the pre).
      expect(content.fragments, layout).toBe(2);
    }

    // Two nested fragments inside one replaced <pre>: the first index moves to the
    // <pre>, the rest are dropped and NOT counted — `fragments` stays honest (1 + 1).
    const twoNested =
      '---\nid: two\nlayout: free\ntitle: t\n---\n<pre data-id="code-main"><code class="language-ts" data-fragment="1">const x = 1;</code><span data-fragment="3">tail</span></pre>\n';
    const two = await run(twoNested, 'free');
    expect(two.fragments).toBe(2);
    expect(two.body.match(/data-fragment-index="/g) ?? []).toHaveLength(1);
    expect(two.body).toContain('data-fragment-index="1"');
    expect(two.body).not.toContain('data-fragment-index="3"');

    // A fragment outside a replaced <pre> keeps working as before.
    const outside =
      '---\nid: out\nlayout: free\ntitle: t\n---\n<p data-id="p1" data-fragment="0">do</p>\n<pre data-id="code-main"><code class="language-ts" data-fragment="2">const x = 1;</code></pre>\n<p data-id="p2" data-fragment="1">after</p>\n';
    const out = await run(outside, 'free');
    expect(out.fragments).toBe(3);
    expect(out.body).toContain('<p class="fragment" data-fragment-index="0" data-id="p1" data-fragment="0">do</p>');
    expect(out.body).toContain('class="shiki github-light fragment"');
    expect(out.body).toContain('data-fragment-index="2"');
    expect(out.body).toContain('<p class="fragment" data-fragment-index="1" data-id="p2" data-fragment="1">after</p>');
    expect(out.body.match(/data-fragment-index="/g) ?? []).toHaveLength(3);
  });

  it('шапка: slide() строит LoadedSlide как readDeck', () => {
    const s = slide(CODE_SOURCE, 3, 'slides/04-code.html');
    expect(s).toBeInstanceOf(Object);
    expect(slideFromParsed(parseSlide(CODE_SOURCE, { file: 'slides/04-code.html' }), { index: 3, file: 'slides/04-code.html' }).id).toBe(s.id);
    expect(s).toMatchObject({ id: 'code', layout: 'code-walk', index: 3, title: 'Бинарный поиск' });
  });

  it('PresentationError E6xx — объектная форма', () => {
    const error = new PresentationError({ code: 'E601', file: 'a', line: 1, column: 2, message: 'm' });
    expect(error.toString()).toBe('E601 CONTENT_IMAGE_MISSING at a:1:2: m');
  });
});

describe('BodyPatcher: один проход правок (B1)', () => {
  it('free: удаление <style> не сдвигает target/rel внешней ссылки', async () => {
    const src = [
      '---',
      'id: a',
      'layout: free',
      'title: t',
      '---',
      '<style>',
      '  .lead { color: var(--prs-color-accent); }',
      '</style>',
      '<p data-id="p">Смотри <a href="https://example.com/doc" data-id="link">док</a>.</p>',
      '',
    ].join('\n');
    const content = await run(src, 'free');
    expect(content.body).not.toContain('<style');
    expect(content.styles).toHaveLength(1);
    expect(content.body).toContain(
      '<a href="https://example.com/doc" target="_blank" rel="noopener noreferrer" data-id="link">док</a>',
    );
    expect(content.body).toContain('<p data-id="p">Смотри <a href="https://example.com/doc"');
    expect(content.body.endsWith('</p>\n')).toBe(true);
  });

  it('внешняя ссылка: существующие target/rel заменяются в любом порядке атрибутов и не дублируются', async () => {
    const anchors = [
      '<a target="_top" rel="nofollow" href="https://x.y/z" data-id="l">x</a>',
      '<a href="https://x.y/z" target="_blank" rel="noopener" data-id="l">x</a>',
      '<a rel="nofollow" target="_self" href="https://x.y/z" data-id="l">x</a>',
      '<a href="https://x.y/z" rel="nofollow" target="_top">x</a>',
    ];
    for (const anchor of anchors) {
      const content = await run(`---\nid: a\nlayout: free\ntitle: t\n---\n<p data-id="p">${anchor}</p>`, 'free');
      const tag = /<a\b[^>]*>/.exec(content.body)?.[0] ?? '';
      expect(tag, anchor).toMatch(/^<a\b/);
      expect(tag.match(/\btarget=/g), anchor).toHaveLength(1);
      expect(tag.match(/\brel=/g), anchor).toHaveLength(1);
      expect(tag, anchor).toContain('href="https://x.y/z"');
      expect(tag, anchor).toContain('target="_blank"');
      expect(tag, anchor).toContain('rel="noopener noreferrer"');
      expect(tag, anchor).not.toContain('_top');
      expect(tag, anchor).not.toContain('_self');
      expect(tag, anchor).not.toContain('nofollow');
      expect(content.body, anchor).toContain('>x</a></p>');
    }
  });

  it('steps с кодом (Shiki): шаг-<pre> — fragment 0, следующие шаги не съезжают от длинной замены', async () => {
    const src = [
      '---',
      'id: steps-code',
      'layout: steps',
      'title: Код',
      '---',
      '<h2 data-slot="title" data-id="title">Код</h2>',
      '<pre data-slot="steps" data-id="code-step"><code class="language-ts">function f(a: number) {',
      '  return a + 1;',
      '}</code></pre>',
      '<div data-slot="steps" data-id="step-2"><p>После кода</p></div>',
      '<p data-slot="steps" data-id="step-3" data-fragment="3">Третий шаг</p>',
      '',
    ].join('\n');
    const content = await run(src, 'steps');
    expect(content.fragments).toBe(3);
    expect(content.codeLines['code-step']).toBe(3);
    expect(content.body).toMatch(
      /<pre data-id="code-step" data-slot="steps" class="shiki github-light fragment" style="[^"]*" data-fragment-index="0">/,
    );
    expect(content.body).toMatch(/<code class="language-ts">/);
    // children of the code step (the Shiki lines) are not fragments; only the three steps are
    expect(content.body.match(/\bclass="[^"]*\bfragment\b[^"]*"/g)).toHaveLength(3);
    expect(content.body).not.toMatch(/<code[^>]*class="[^"]*\bfragment\b/);
    expect(content.body).not.toMatch(/<span[^>]*class="[^"]*\bfragment\b/);
    expect(content.body).toContain('<div class="fragment" data-fragment-index="1" data-slot="steps" data-id="step-2">');
    expect(content.body).toContain(
      '<p class="fragment" data-fragment-index="2" data-slot="steps" data-id="step-3" data-fragment="3">',
    );
    // the long Shiki replacement did not swallow the tail: all three steps are intact, in order
    const endOfCode = content.body.indexOf('</code></pre>');
    const second = content.body.indexOf('data-id="step-2"');
    const third = content.body.indexOf('data-id="step-3"');
    expect(endOfCode).toBeGreaterThan(0);
    expect(second).toBeGreaterThan(endOfCode);
    expect(third).toBeGreaterThan(second);
    expect(content.body.endsWith('</p>\n')).toBe(true);
  });

  it('ссылка в notes после Shiki: target/rel на месте, список и хвост слайда не битые', async () => {
    const src = [
      '---',
      'id: cw',
      'layout: code-walk',
      'title: t',
      '---',
      '<h2 data-slot="title" data-id="title">Код</h2>',
      '<pre data-slot="code" data-id="code-main"><code class="language-ts">const a = 1;',
      'const b = 2;</code></pre>',
      '<ul data-slot="notes" data-id="notes-list">',
      '  <li data-id="n1">См. <a href="https://example.com/spec" data-id="spec-link">спецификацию</a></li>',
      '</ul>',
      '',
    ].join('\n');
    const content = await run(src, 'code-walk');
    expect(content.body).toContain('</code></pre>\n<ul data-slot="notes" data-id="notes-list">');
    expect(content.body).toContain(
      '<a href="https://example.com/spec" target="_blank" rel="noopener noreferrer" data-id="spec-link">спецификацию</a>',
    );
    expect(content.body).toContain('</li>\n</ul>\n');
    const reparsed = parseSlide(`---\nid: cw\nlayout: code-walk\ntitle: t\n---\n${content.body}`, {
      file: 'slides/01-test.html',
    });
    expect(reparsed.elements.map((el) => el.id)).toEqual(
      expect.arrayContaining(['title', 'code-main', 'notes-list', 'n1', 'spec-link']),
    );
    expect(content.body).not.toContain('rel="noopener noreferrer" target');
  });
});

describe('steps из каталога: фрагменты только шагам (B2)', () => {
  it('дети шагов не получают fragment, даже со своим data-fragment; шаги — 0…N-1', async () => {
    const src = [
      '---',
      'id: steps-kids',
      'layout: steps',
      'title: t',
      '---',
      '<h2 data-slot="title" data-id="title">Шаг</h2>',
      '<div data-slot="steps" data-id="step-1"><h3>Шаг 1</h3><p data-id="s1" data-fragment="2">Один</p></div>',
      '<div data-slot="steps" data-id="step-2"><p data-id="s2" data-fragment="1">Два</p></div>',
      '',
    ].join('\n');
    const content = await run(src, 'steps');
    expect(content.fragments).toBe(2);
    expect(content.body).toContain('<div class="fragment" data-fragment-index="0" data-slot="steps" data-id="step-1">');
    expect(content.body).toContain('<div class="fragment" data-fragment-index="1" data-slot="steps" data-id="step-2">');
    // children keep their authored data-fragment attribute but get neither class nor index
    expect(content.body).toContain('<p data-id="s1" data-fragment="2">Один</p>');
    expect(content.body).toContain('<p data-id="s2" data-fragment="1">Два</p>');
    expect(content.body.match(/class="fragment"/g)).toHaveLength(2);
    expect(content.body).not.toMatch(/<p[^>]*data-fragment-index/);
  });

  it('явные data-fragment у шагов — 1-based ординалы: 2,1 → индексы 1,0; пропуск и выход за 1…N добираются по порядку', async () => {
    const src = [
      '---',
      'id: steps-order',
      'layout: steps',
      'title: t',
      '---',
      '<h2 data-slot="title" data-id="title">Шаг</h2>',
      '<div data-slot="steps" data-id="step-1" data-fragment="2"><p>Первый</p></div>',
      '<div data-slot="steps" data-id="step-2" data-fragment="1"><p>Второй</p></div>',
      '<div data-slot="steps" data-id="step-3"><p>Третий</p></div>',
      '<div data-slot="steps" data-id="step-4" data-fragment="9"><p>Четвёртый</p></div>',
      '',
    ].join('\n');
    const content = await run(src, 'steps');
    expect(content.fragments).toBe(4);
    expect(content.body).toContain('<div class="fragment" data-fragment-index="1" data-slot="steps" data-id="step-1" data-fragment="2">');
    expect(content.body).toContain('<div class="fragment" data-fragment-index="0" data-slot="steps" data-id="step-2" data-fragment="1">');
    expect(content.body).toContain('<div class="fragment" data-fragment-index="2" data-slot="steps" data-id="step-3">');
    expect(content.body).toContain('<div class="fragment" data-fragment-index="3" data-slot="steps" data-id="step-4" data-fragment="9">');
    // every index 0…3 occurs exactly once
    for (let index = 0; index < 4; index += 1) {
      expect(content.body.match(new RegExp(`data-fragment-index="${index}"`, 'g'))).toHaveLength(1);
    }
  });
});

describe('content: валюта, hasMath, codeLines, E602 (m5, m6, m9)', () => {
  const where = { file: 'slides/01-test.html', source: '', range: { start: 0, end: 0 } };

  it('валюта: $ перед цифрой не открывает inline-формулу; смешанный текст рендерит только настоящие формулы', () => {
    const html = renderMathText('Цена $5 и $x$ при скидке $10, затем $y^2$.', where);
    expect(html.match(/class="katex"/g)).toHaveLength(2);
    expect(html).toContain('Цена $5 и ');
    expect(html).toContain(' при скидке $10, затем ');
    expect(html).not.toContain('$x$');
    expect(html).not.toContain('$y^2$');
    expect(renderMathText('$5 и $10', where)).toBe('$5 и $10');
    expect(renderMathText('50$', where)).toBe('50$');
    // a closing `$` is not blocked by a following digit any more
    expect(renderMathText('$x$5', where)).toMatch(/^<span class="katex">[\s\S]*<\/span>5$/);
  });

  it('hasMath — только при реальной формуле: \\$ и валюта не считаются формулами', async () => {
    const currency = await run(
      '---\nid: a\nlayout: free\ntitle: t\n---\n<p data-id="p1">Цена $5 и $10, скидка \\$20.</p>',
      'free',
    );
    expect(currency.hasMath).toBe(false);
    expect(currency.body).not.toContain('class="katex');
    expect(currency.body).toContain('Цена $5 и $10');
    expect(currency.body).toContain('$20');
    const mixed = await run(
      '---\nid: a\nlayout: free\ntitle: t\n---\n<p data-id="p1">Цена $5 и $x$, скидка \\$10.</p>',
      'free',
    );
    expect(mixed.hasMath).toBe(true);
    expect(mixed.body.match(/class="katex"/g)).toHaveLength(1);
  });

  it('m5 (T1.5c): codeLines = логические строки; завершающая пустая строка Shiki от \\n не считается', async () => {
    const code = 'const a = 1;\n\nconst b = 2;\n';
    const highlighted = await highlightCode(code, 'ts');
    expect(highlighted.lines).toBe(3);
    expect(highlighted.lines).toBe(countRenderedCodeLines(highlighted.html));
    // В HTML Shiki по-прежнему 4 <span class="line"> — последняя пустая; в codeLines она не входит.
    expect(highlighted.html.match(/<span class="line">/g)).toHaveLength(4);
    expect(countRenderedCodeLines(`<pre><code><span class="line">a</span>\n<span class="line"></span></code></pre>`)).toBe(1);
    // Логические строки без завершающего \n: пустая строка в середине считается.
    expect(countRenderedCodeLines(`<pre><code><span class="line">a</span>\n<span class="line"></span>\n<span class="line">b</span></code></pre>`)).toBe(3);
    // Строка из пробелов без завершающего \n — настоящая строка, не отбрасывается.
    expect(countRenderedCodeLines(`<pre><code><span class="line">a</span>\n<span class="line">   </span></code></pre>`)).toBe(2);
    const src = `---\nid: a\nlayout: free\ntitle: t\n---\n<pre data-id="code-main"><code class="language-ts">${code}</code></pre>\n`;
    const content = await run(src, 'free');
    expect(content.codeLines['code-main']).toBe(3);
    expect(content.body.match(/<span class="line">/g)).toHaveLength(4);
    // Unknown language keeps the same contract: trailing empty line is not counted.
    const plain = await highlightCode('x\ny', 'no-such-lang');
    expect(plain.highlighted).toBe(false);
    expect(plain.lines).toBe(2);
    expect(countRenderedCodeLines(plain.html)).toBe(2);
    expect(plain.html).toContain('<span class="line">x</span>');
    const plainNewline = await highlightCode('x\ny\n', 'no-such-lang');
    expect(plainNewline.lines).toBe(2);
    expect(countRenderedCodeLines(plainNewline.html)).toBe(2);
    expect(plainNewline.html.match(/<span class="line">/g)).toHaveLength(3);
  });

  it('E602: реальный сбой KaTeX (переполнение стека) → PresentationError с file:line:column и details', async () => {
    const deep = '{'.repeat(8000) + 'x' + '}'.repeat(8000);
    const source = `---\nid: a\nlayout: free\ntitle: t\n---\n<p data-id="p">до $${deep}$ после</p>\n`;
    const parsed = parseSlide(source, { file: 'slides/01-test.html' });
    let caught: unknown;
    try {
      await transformSlide({ parsed, layout: 'free', tokens, svg, imageSizes, deckRoot: process.cwd() });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PresentationError);
    expect(caught).toMatchObject({
      code: 'E602',
      file: 'slides/01-test.html',
      line: 6,
      column: 16,
      details: { display: false },
    });
    expect((caught as PresentationError).message).toContain('KaTeX');
    expect((caught as PresentationError).details?.['tex']).toContain('x');
  });
});
