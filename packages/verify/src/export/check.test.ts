import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkExport,
  findCssImageUrlStrings,
  findCssImports,
  findCssUrls,
  findExternalUrls,
  findHtmlCssUrls,
  findHtmlRefs,
  formatViolations,
  maskComments,
} from '@prs/core';
import { collectRuntimeAssets } from '@prs/runtime';

const temps: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'prs-export-check-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(dir: string, rel: string, text: string): void {
  const file = join(dir, rel);
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

describe('export/check: http(s) outside comments', () => {
  it('raw scanner findExternalUrls ignores HTML and block comments, finds URLs in HTML/CSS/JS with line:column, does not treat // as a comment', () => {
    const html = '<!-- https://comment.example -->\n<p>ok</p>\n<p>https://shown.example/a</p>\n';
    expect(findExternalUrls(html, 'html')).toEqual([
      { value: 'https://shown.example/a', index: html.indexOf('https://shown'), line: 3, column: 4 },
    ]);

    const css = 'a{/* http://hidden */background:url(https://cdn.example/x.png)}';
    expect(findExternalUrls(css, 'css')).toEqual([
      { value: 'https://cdn.example/x.png', index: css.indexOf('https://'), line: 1, column: css.indexOf('https://') + 1 },
    ]);

    // `//` starts no comment for us: a URL inside a string literal is still found.
    const js = "var a = 'http://example.com/x';\n/* https://hidden.example */\n";
    expect(findExternalUrls(js, 'js')).toEqual([
      { value: 'http://example.com/x', index: js.indexOf('http://'), line: 1, column: 10 },
    ]);
    expect(findExternalUrls('var x = 1; // plain comment', 'js')).toEqual([]);
  });

  it('maskComments keeps the text length and line breaks (offsets stay valid)', () => {
    const text = 'a<!-- x\ny -->b/* c\nd */e';
    const masked = maskComments(text, 'html');
    expect(masked).toHaveLength(text.length);
    expect(masked.split('\n')).toHaveLength(3);
    expect(masked).toBe('a      \n     b    \n    e');
    expect(maskComments('/* unterminated', 'css')).toBe('               ');
  });

  it('formats violations as file:line:column lines', () => {
    const dir = tempDir();
    // T1.9 п.3: an external URL is a violation in a resource position (`src` of img).
    write(dir, 'a.html', '<img src="https://x.example/a.png">');
    const result = checkExport(dir);
    expect(formatViolations(result.violations)).toEqual([
      'a.html:1:11 [external-url] Внешний URL «https://x.example/a.png» в позиции ресурса — экспорт должен работать офлайн (только относительные пути)',
    ]);
    expect(result.violations).toHaveLength(1);
  });
});

describe('export/check: T1.10 M3 — строковые аргументы CSS image-функций', () => {
  it('findCssImageUrlStrings: top-level строки image-set/-webkit-image-set/image/-webkit-image/cross-fade; type()/url()/строки/комментарии не путает', () => {
    const css = [
      '.a{background-image: image-set("a.png" 1x, "b.png" 2x)}',
      ".b{background-image: -webkit-image-set('c.png' 1x)}",
      '.c{background-image: image("d.png", red)}',
      '.d{background-image: -webkit-image("e.png")}',
      '.e{background-image: cross-fade("f.png", "g.png", 50%)}',
      '.f{background-image: image("h.png" type("image/png") 1x)}',
      '.g{content: "image-set(\'x.png\' 1x)"; background: url("i.png")}',
      '/* image-set("comment.png" 1x) */',
      '.h{background-image: myimage("y.png")}',
    ].join('\n');
    const found = findCssImageUrlStrings(css);
    expect(found.map((url) => [url.value, url.line])).toEqual([
      ['a.png', 1],
      ['b.png', 1],
      ['c.png', 2],
      ['d.png', 3],
      ['e.png', 4],
      ['f.png', 5],
      ['g.png', 5],
      ['h.png', 6],
    ]);
    // index/column point at the value inside the quotes
    for (const url of found) {
      expect(css.slice(url.index, url.index + url.value.length)).toBe(url.value);
      expect(css.split('\n')[url.line - 1]!.slice(url.column - 1, url.column - 1 + url.value.length)).toBe(url.value);
    }
    // findCssUrls stays url()-only: the function strings are a separate, explicit API.
    expect(findCssUrls(css).map((url) => url.value)).toEqual(['i.png']);
  });

  it('checkExport: внешние URL в image-set/-webkit-image-set/image/-webkit-image/cross-fade в <style>, inline style и .css → external-url с позицией (content-строка не ресурс)', () => {
    const dir = tempDir();
    const htmlLines = [
      '<!doctype html><html><head>',
      '<style>',
      '.a{background-image: image-set("https://cdn.example/a.png" 1x, "https://cdn.example/b.png" 2x)}',
      '.b{background-image: cross-fade("https://cdn.example/c.png", url("https://cdn.example/d.png"), 50%)}',
      '.c{background-image: image("https://cdn.example/e.png", red)}',
      '.d{background-image: -webkit-image("https://cdn.example/f.png")}',
      '</style>',
      '<div style="background-image: -webkit-image-set(\'https://cdn.example/g.png\' 1x)"></div>',
      '</head><body></body></html>',
    ];
    write(dir, 'deck.html', htmlLines.join('\n'));
    const cssLines = [
      '.a{background-image: image-set("https://cdn.example/h.png" 1x)}',
      '.b{content:"image-set(\'https://cdn.example/text.png\' 1x)"}',
    ];
    write(dir, 'assets/theme.css', cssLines.join('\n'));

    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    const at = (line: number, needle: string) => ({
      line,
      column: (htmlLines[line - 1] ?? '').indexOf(needle) + 1,
    });
    const cssAt = (line: number, needle: string) => ({
      line,
      column: (cssLines[line - 1] ?? '').indexOf(needle) + 1,
    });
    expect(result.violations.map((v) => [v.kind, v.file, v.value, v.line, v.column])).toEqual([
      ['external-url', 'assets/theme.css', 'https://cdn.example/h.png', 1, cssAt(1, 'https://cdn.example/h.png').column],
      // inline style attributes are scanned before <style> blocks (same order as url()).
      ['external-url', 'deck.html', 'https://cdn.example/g.png', 8, at(8, 'https://cdn.example/g.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/a.png', 3, at(3, 'https://cdn.example/a.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/b.png', 3, at(3, 'https://cdn.example/b.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/c.png', 4, at(4, 'https://cdn.example/c.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/d.png', 4, at(4, 'https://cdn.example/d.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/e.png', 5, at(5, 'https://cdn.example/e.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/f.png', 6, at(6, 'https://cdn.example/f.png').column],
    ]);
    // The URL inside the CSS content string (code text, not a resource) is not flagged.
    expect(result.violations.some((v) => v.value.includes('text.png'))).toBe(false);
  });

  it('checkExport: относительные строки URL-функций — файлы (missing-ref/invalid-ref), data:/# — нет; существующие — ok', () => {
    const dir = tempDir();
    write(dir, 'assets/img/ok.svg', '<svg/>');
    const html = [
      '<style>',
      '.ok{background-image: image-set("assets/img/ok.svg" 1x)}',
      '.missing{background-image: image-set("assets/img/missing.svg" 1x, "assets/img/ok.svg" 2x)}',
      '.abs{background-image: image("/abs.svg")}',
      '.escape{background-image: cross-fade("../outside.svg", url("assets/img/ok.svg"), 50%)}',
      '.data{background-image: image("data:image/png;base64,AAA")}',
      '.frag{fill: image("#grad")}',
      '.type{background-image: image-set("assets/img/ok.svg" type("image/png") 1x)}',
      '</style>',
      '<div style="background-image: -webkit-image-set(\'assets/img/missing2.svg\' 1x)"></div>',
    ].join('\n');
    write(dir, 'deck.html', html);

    const result = checkExport(dir);
    expect(result.violations.map((v) => [v.kind, v.file, v.value, v.line])).toEqual([
      ['missing-ref', 'deck.html', 'assets/img/missing.svg', 3],
      ['invalid-ref', 'deck.html', '/abs.svg', 4],
      ['invalid-ref', 'deck.html', '../outside.svg', 5],
      ['missing-ref', 'deck.html', 'assets/img/missing2.svg', 10],
    ]);
    // Columns point at the value inside the quotes; the type("image/png") string is not a URL.
    for (const violation of result.violations) {
      const line = html.split('\n')[violation.line - 1]!;
      expect(line.slice(violation.column - 1, violation.column - 1 + violation.value.length)).toBe(violation.value);
    }
    expect(result.violations.some((v) => v.value === 'image/png')).toBe(false);
  });

  it('checkExport: строки URL-функций в .css проверяются на существование; @import/url() — как раньше', () => {
    const dir = tempDir();
    // In a .css file URLs are relative to the stylesheet: `assets/theme.css` → `img/ok.svg`.
    write(dir, 'assets/theme.css', '.a{background:image-set("img/ok.svg" 1x)} .b{background:image("img/nope.svg")}\n');
    write(dir, 'assets/img/ok.svg', '<svg/>');
    write(dir, 'deck.html', '<p>ok</p>');
    const result = checkExport(dir);
    expect(result.violations.map((v) => [v.kind, v.file, v.value])).toEqual([
      ['missing-ref', 'assets/theme.css', 'img/nope.svg'],
    ]);
  });
});

describe('export/check: external URLs only in resource positions (T1.9 п.3)', () => {
  it('внешние <a href>, обычный текст, Shiki-код и xmlns не являются нарушениями (0 нарушений)', () => {
    const dir = tempDir();
    write(
      dir,
      'deck.html',
      [
        '<!doctype html><html><head><title>Ссылки</title></head><body>',
        '<a href="https://example.com/doc">Внешняя ссылка</a>',
        '<a href="//example.com/proto">Протокол-относительная ссылка</a>',
        '<p>Документация: https://example.com/docs</p>',
        '<pre><code>const u = "https://api.example.com"; // см. https://example.com/ref</code></pre>',
        '<p title="https://example.com/title">Заголовок с URL в title</p>',
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="10" height="10"><use xlink:href="#a"/></svg>',
        '<!-- https://comment.example/hidden -->',
        '</body></html>',
      ].join('\n'),
    );
    const result = checkExport(dir);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.checked).toEqual(['deck.html']);
  });

  it('T1.9 BLOCKER: raw-сканер не считает xmlns/xmlns:xlink/MathML внешними URL; текст и код с https он по-прежнему видит', () => {
    const html = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><path d="M0 0"/></svg>',
      '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>',
      '<p>Документация: https://example.com/docs</p>',
      '<pre><code>const u = "https://api.example.com";</code></pre>',
    ].join('\n');
    expect(findExternalUrls(html, 'html').map((url) => [url.value, url.line])).toEqual([
      ['https://example.com/docs', 3],
      ['https://api.example.com', 4],
    ]);

    // checkExport does not scan text/code at all and ignores namespace declarations → ok.
    const dir = tempDir();
    write(dir, 'deck.html', html);
    const result = checkExport(dir);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it('внешний ресурс в src/href/srcset/style/url()/style-блоке → external-url с позицией; <a href> и текст — нет', () => {
    const dir = tempDir();
    const htmlLines = [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="https://cdn.example/a.css">',
      '</head><body>',
      '<img src="https://cdn.example/a.png" alt="">',
      '<script src="https://cdn.example/a.js"></script>',
      '<iframe src="https://cdn.example/embed"></iframe>',
      '<img srcset="https://cdn.example/a.png 1x, https://cdn.example/a2.png 2x" alt="">',
      '<div style="background:url(https://cdn.example/bg.png)"></div>',
      '<style>.x{background:url(https://cdn.example/s.png)}</style>',
      '<a href="https://example.com/nav">навигация — можно</a>',
      '<p>Текст: https://example.com/docs</p>',
      '<pre><code>const u = "https://api.example.com";</code></pre>',
      '<svg xmlns="http://www.w3.org/2000/svg"><use href="#a"/></svg>',
      '</body></html>',
    ];
    write(dir, 'deck.html', htmlLines.join('\n'));
    const cssLines = [
      '/* url(https://comment.example/x.png) — комментарий */',
      '.a{background:url(https://cdn.example/c.png)}',
      '.b{content:"https://example.com/text";background:url(fonts/a.woff2)}',
      '@import "https://cdn.example/imp.css";',
    ];
    write(dir, 'assets/theme.css', cssLines.join('\n'));
    write(dir, 'assets/fonts/a.woff2', 'font');

    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    const at = (line: number, needle: string) => ({
      line,
      column: (htmlLines[line - 1] ?? '').indexOf(needle) + 1,
    });
    const cssAt = (line: number, needle: string) => ({
      line,
      column: (cssLines[line - 1] ?? '').indexOf(needle) + 1,
    });
    expect(result.violations.map((v) => [v.kind, v.file, v.value, v.line, v.column])).toEqual([
      ['external-url', 'assets/theme.css', 'https://cdn.example/c.png', 2, cssAt(2, 'https://cdn.example/c.png').column],
      ['external-url', 'assets/theme.css', 'https://cdn.example/imp.css', 4, cssAt(4, 'https://cdn.example/imp.css').column],
      ['external-url', 'deck.html', 'https://cdn.example/a.css', 2, at(2, 'https://cdn.example/a.css').column],
      ['external-url', 'deck.html', 'https://cdn.example/a.png', 4, at(4, 'https://cdn.example/a.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/a.js', 5, at(5, 'https://cdn.example/a.js').column],
      ['external-url', 'deck.html', 'https://cdn.example/embed', 6, at(6, 'https://cdn.example/embed').column],
      ['external-url', 'deck.html', 'https://cdn.example/a.png', 7, at(7, 'https://cdn.example/a.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/a2.png', 7, at(7, 'https://cdn.example/a2.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/bg.png', 8, at(8, 'https://cdn.example/bg.png').column],
      ['external-url', 'deck.html', 'https://cdn.example/s.png', 9, at(9, 'https://cdn.example/s.png').column],
    ]);
    // The anchor, the text, the code and the SVG namespace attributes are not flagged.
    expect(result.violations.some((v) => /example\.com\/(nav|docs)|api\.example\.com|w3\.org/.test(v.value))).toBe(false);
  });

  it('протокол-относительные внешние ресурсы (//cdn…) тоже external-url; относительная <a href> проверяется как файл', () => {
    const dir = tempDir();
    write(dir, 'deck.html', '<img src="//cdn.example/a.png" alt="">\n<a href="//example.com/nav">nav</a>');
    const external = checkExport(dir);
    expect(external.violations.map((v) => [v.kind, v.value])).toEqual([['external-url', '//cdn.example/a.png']]);

    const dir2 = tempDir();
    write(dir2, 'deck.html', '<a href="docs/x.html">docs</a>\n<a href="//example.com/nav">nav</a>');
    const missing = checkExport(dir2);
    expect(missing.violations.map((v) => [v.kind, v.file, v.value])).toEqual([['missing-ref', 'deck.html', 'docs/x.html']]);
    write(dir2, 'docs/x.html', '<p>ok</p>');
    const ok = checkExport(dir2);
    expect(ok.violations).toEqual([]);
    expect(ok.ok).toBe(true);
  });
});

describe('export/check: refs', () => {
  it('extracts src/href from tags only (not data-src), quoted or bare, and url(...) from CSS', () => {
    const html =
      '<link href="a.css"><img data-id="x" src=\'b.png\'><img src=c.svg><div data-src="no.png"></div><a href="#anchor">a</a>';
    expect(findHtmlRefs(html).map((ref) => [ref.tag, ref.attr, ref.value])).toEqual([
      ['link', 'href', 'a.css'],
      ['img', 'src', 'b.png'],
      ['img', 'src', 'c.svg'],
      ['a', 'href', '#anchor'],
    ]);
    expect(
      findCssUrls('@font-face{src:url("fonts/a.woff2")} .b{background:url(fonts/b.svg)} .c{background:url(data:image/png;base64,AAA)}'),
    ).toEqual([
      expect.objectContaining({ value: 'fonts/a.woff2', line: 1, column: 16 }),
      expect.objectContaining({ value: 'fonts/b.svg', line: 1 }),
      expect.objectContaining({ value: 'data:image/png;base64,AAA', line: 1 }),
    ]);
  });

  it('reports missing, absolute and escaping refs; fragments and data: are not file refs', () => {
    const dir = tempDir();
    write(dir, 'assets/theme.css', '.x{background:url(fonts/a.woff2)}');
    write(dir, 'assets/fonts/a.woff2', 'font');
    write(dir, 'assets/runtime.js', 'void 0;');
    write(
      dir,
      'deck.html',
      [
        '<!doctype html><html><head><link rel="stylesheet" href="assets/theme.css"></head><body>',
        '<a href="#top">top</a>',
        '<img src="data:image/png;base64,AAA" alt="">',
        '<img src="assets/img/missing.png" alt="">',
        '<img src="/absolute.png" alt="">',
        '<img src="../outside.png" alt="">',
        '<script src="assets/runtime.js"></script>',
        '</body></html>',
      ].join('\n'),
    );
    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => [v.kind, v.file, v.value])).toEqual([
      ['missing-ref', 'deck.html', 'assets/img/missing.png'],
      ['invalid-ref', 'deck.html', '/absolute.png'],
      ['invalid-ref', 'deck.html', '../outside.png'],
    ]);
    expect(result.violations[0]?.line).toBe(4);
    expect(result.checked).toEqual(['assets/runtime.js', 'assets/theme.css', 'deck.html']);
    expect(result.skipped).toEqual([]);
  });

  it('valid directory passes: relative refs, fragments, data:, comments with URLs, CSS urls', () => {
    const dir = tempDir();
    write(dir, 'assets/theme.css', '/* https://comment.example */ @font-face{src:url(fonts/a.woff2)}');
    write(dir, 'assets/fonts/a.woff2', 'font');
    write(dir, 'assets/img/pic.svg', '<svg/>');
    write(dir, 'assets/runtime.js', '// no URLs here\nvoid 0;');
    write(
      dir,
      'deck.html',
      [
        '<!doctype html><html><head>',
        '<!-- https://comment.example -->',
        '<link rel="stylesheet" href="assets/theme.css">',
        '</head><body>',
        '<a href="#top">top</a><img src="data:image/png;base64,AAA" alt="">',
        '<img src="assets/img/pic.svg" alt="">',
        '<script src="assets/runtime.js"></script>',
        '</body></html>',
      ].join('\n'),
    );
    const result = checkExport(dir);
    expect(result.violations).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe('export/check: url() в <style> и style= (T1.6b п.1)', () => {
  it('findHtmlCssUrls: url() только из <style> и style=, с позициями; комментарии, текст и src не путает', () => {
    const html = [
      '<link rel="stylesheet" href="assets/theme.css">',
      '<style>.a{background:url(assets/img/a.svg)} .b{background:url("assets/img/b.svg")} /* url(assets/img/comment.svg) */</style>',
      '<div style="background: url(assets/img/c.svg); color: red"></div>',
      '<p>url(assets/img/text.svg)</p>',
      '<img src="assets/img/d.svg" alt="">',
      '<script>const u = "url(assets/img/script.svg)";</script>',
    ].join('\n');
    const urls = findHtmlCssUrls(html);
    expect(urls.map((url) => [url.where, url.value, url.line])).toEqual([
      ['style-block', 'assets/img/a.svg', 2],
      ['style-block', 'assets/img/b.svg', 2],
      ['style-attr', 'assets/img/c.svg', 3],
    ]);
    for (const url of urls) {
      expect(html.slice(url.index, url.index + 4)).toBe('url(');
      expect(html.split('\n')[url.line - 1]!.slice(url.column - 1, url.column + 3)).toBe('url(');
    }
  });

  it('относительные url() в <style>/style= проверяются на существование и выход за папку; data: и #id — не файлы', () => {
    const dir = tempDir();
    write(dir, 'assets/img/ok.svg', '<svg/>');
    write(
      dir,
      'deck.html',
      [
        '<style>',
        '.ok{background:url(assets/img/ok.svg)}',
        '.missing{background:url(assets/img/missing.svg)}',
        '.abs{background:url(/abs.svg)}',
        '.escape{background:url(../outside.svg)}',
        '.data{background:url(data:image/png;base64,AAA)}',
        '.frag{fill:url(#grad)}',
        '</style>',
        '<div style="background:url(assets/img/ok.svg)"></div>',
        '<div style="background:url(assets/img/missing2.svg)"></div>',
      ].join('\n'),
    );
    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => [v.kind, v.file, v.value, v.line])).toEqual([
      ['missing-ref', 'deck.html', 'assets/img/missing.svg', 3],
      ['invalid-ref', 'deck.html', '/abs.svg', 4],
      ['invalid-ref', 'deck.html', '../outside.svg', 5],
      ['missing-ref', 'deck.html', 'assets/img/missing2.svg', 10],
    ]);
    // Columns point at the start of `url(`, not at the URL value.
    for (const violation of result.violations) {
      const line = violation.file === 'deck.html' ? readFileSync(join(dir, violation.file), 'utf8').split('\n')[violation.line - 1]! : '';
      expect(line.slice(violation.column - 1, violation.column + 3)).toBe('url(');
    }
  });
});

describe('export/check: vendored reveal.js files (pinned sha256, T1.6b п.5)', () => {
  /** Real reveal.js files from `@prs/runtime` — byte-identical to what exportDeck writes. */
  function vendorDeck(): string {
    const dir = tempDir();
    for (const asset of collectRuntimeAssets()) {
      const to = join(dir, asset.target);
      mkdirSync(join(to, '..'), { recursive: true });
      copyFileSync(asset.source, to);
    }
    write(dir, 'assets/theme.css', '.x{color:#000}');
    write(
      dir,
      'deck.html',
      '<!doctype html><html><head><link rel="stylesheet" href="assets/reveal/reveal.css"><link rel="stylesheet" href="assets/theme.css"></head><body><script src="assets/reveal/reveal.js"></script><script src="assets/reveal/plugin/notes.js"></script></body></html>',
    );
    return dir;
  }

  it('skips assets/reveal by default: only byte-identical copies matching pinned sha256 are trusted', () => {
    const dir = vendorDeck();
    const result = checkExport(dir);
    expect(result.ok).toBe(true);
    expect(result.checked).toEqual(['assets/theme.css', 'deck.html']);
    expect(result.skipped).toEqual([
      'assets/reveal/plugin/notes.js',
      'assets/reveal/reset.css',
      'assets/reveal/reveal.css',
      'assets/reveal/reveal.js',
    ]);
  });

  it('skip: [] scans the vendor files too: the banner comment is ignored, the notes.js string URL is reported', () => {
    const dir = vendorDeck();
    const result = checkExport(dir, { skip: [] });
    expect(result.ok).toBe(false);
    expect(result.skipped).toEqual([]);
    expect(result.violations.map((v) => [v.kind, v.file, v.value])).toEqual([
      ['external-url', 'assets/reveal/plugin/notes.js', 'http://'],
      ['external-url', 'assets/reveal/plugin/notes.js', 'https://github.com/markedjs/marked.'],
    ]);
    expect(result.violations[0]?.line).toBeGreaterThan(0);
  });

  it('изменённый vendor-файл (sha256 ≠ pinned) → сканируется и даёт external-url; остальные три остаются skipped', () => {
    const dir = vendorDeck();
    const notes = join(dir, 'assets/reveal/plugin/notes.js');
    writeFileSync(notes, `${readFileSync(notes, 'utf8')}\nconst injected = "https://evil.example/vendor.js";\n`, 'utf8');
    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    expect(result.checked).toEqual(['assets/reveal/plugin/notes.js', 'assets/theme.css', 'deck.html']);
    expect(result.skipped).toEqual(['assets/reveal/reset.css', 'assets/reveal/reveal.css', 'assets/reveal/reveal.js']);
    const injected = result.violations.filter((v) => v.value === 'https://evil.example/vendor.js');
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ kind: 'external-url', file: 'assets/reveal/plugin/notes.js' });
  });

  it('лишний/неизвестный файл под assets/reveal сканируется (hash-skip не распространяется на каталог); явный skip по пути работает', () => {
    const dir = vendorDeck();
    write(dir, 'assets/reveal/extra.js', 'const u = "https://extra.example/x.js";\n');
    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => [v.kind, v.file, v.value])).toEqual([
      ['external-url', 'assets/reveal/extra.js', 'https://extra.example/x.js'],
    ]);
    expect(result.checked).toContain('assets/reveal/extra.js');
    expect(result.skipped).toHaveLength(4);

    const explicit = checkExport(dir, { skip: ['assets/reveal'] });
    expect(explicit.ok).toBe(true);
    expect(explicit.skipped).toContain('assets/reveal/extra.js');
  });
});

describe('export/check: T1.11 M2 — регистр/escape CSS url() и @import', () => {
  it('URL(, Url(, u\\72l(, @IMPORT, @\\69mport находятся; значения декодированы, индексы — сырые', () => {
    const css = [
      '.a{background:URL(../assets/a.svg)}',
      '.b{background:Url("../assets/b.svg")}',
      '.c{background:u\\72l(../assets/c.svg)}',
      '@IMPORT "one.css";',
      '@\\69mport "two.css";',
      '.d{content:"URL(https://not-a-request.example/x.png)";}',
      '/* URL(https://comment.example/x.png) */',
    ].join('\n');
    const urls = findCssUrls(css);
    expect(urls.map((u) => u.value)).toEqual(['../assets/a.svg', '../assets/b.svg', '../assets/c.svg']);
    expect(urls.map((u) => u.line)).toEqual([1, 2, 3]);
    expect(css.slice(urls[0]!.index, urls[0]!.index + 3)).toBe('URL');
    expect(css.slice(urls[2]!.index, urls[2]!.index + 6)).toBe('u\\72l(');

    const imports = findCssImports(css);
    expect(imports.map((i) => i.value)).toEqual(['one.css', 'two.css']);
    expect(imports.map((i) => i.line)).toEqual([4, 5]);
    expect(css.slice(imports[0]!.index, imports[0]!.index + 7)).toBe('@IMPORT');
    expect(css.slice(imports[1]!.index, imports[1]!.index + 4)).toBe('@\\69');

    const html = [
      '<style>.a{background:URL(assets/img/a.svg)} .b{background:u\\72l(assets/img/b.svg)}</style>',
      '<div style="background:Url(assets/img/c.svg)"></div>',
    ].join('\n');
    const htmlUrls = findHtmlCssUrls(html);
    expect(htmlUrls.map((u) => [u.where, u.value])).toEqual([
      ['style-block', 'assets/img/a.svg'],
      ['style-block', 'assets/img/b.svg'],
      ['style-attr', 'assets/img/c.svg'],
    ]);
    for (const url of htmlUrls) expect(html.slice(url.valueStart, url.valueEnd)).toBe(url.value);
    expect(html.slice(htmlUrls[1]!.index, htmlUrls[1]!.index + 6)).toBe('u\\72l(');
  });

  it('checkExport: URL()/u\\72l()/@IMPORT/@\\69mport в HTML <style>, style= и CSS-файле — существование, external-url и missing-ref', () => {
    const dir = tempDir();
    write(dir, 'assets/img/a.svg', '<svg/>');
    write(dir, 'assets/img/b.svg', '<svg/>');
    write(dir, 'assets/fonts/a.woff2', 'font');
    write(dir, 'assets/ok.css', '.x{}');
    const themeLines = [
      '@IMPORT "ok.css";',
      '@\\69mport "missing.css";',
      '.f{background:URL(fonts/a.woff2)}',
      '.g{background:u\\72l(fonts/missing.woff2)}',
      '.h{background:URL(https://cdn.example/h.png)}',
      '@\\69mport "https://cdn.example/imp.css";',
    ];
    write(dir, 'assets/theme.css', themeLines.join('\n'));
    const htmlLines = [
      '<style>',
      '.a{background:URL(assets/img/a.svg)}',
      '.b{background:u\\72l(assets/img/b.svg)}',
      '.c{background:Url("assets/img/missing-css.svg")}',
      '.d{background:URL(https://cdn.example/d.png)}',
      '@\\69mport "missing-inline.css";',
      '</style>',
      '<div style="background:u\\72l(assets/img/missing-inline.svg)"></div>',
    ];
    write(dir, 'deck.html', htmlLines.join('\n'));
    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => [v.kind, v.file, v.value]).sort()).toEqual(
      [
        ['external-url', 'assets/theme.css', 'https://cdn.example/h.png'],
        ['external-url', 'assets/theme.css', 'https://cdn.example/imp.css'],
        ['external-url', 'deck.html', 'https://cdn.example/d.png'],
        ['missing-ref', 'assets/theme.css', 'fonts/missing.woff2'],
        ['missing-ref', 'assets/theme.css', 'missing.css'],
        ['missing-ref', 'deck.html', 'assets/img/missing-css.svg'],
        ['missing-ref', 'deck.html', 'assets/img/missing-inline.svg'],
        ['missing-ref', 'deck.html', 'missing-inline.css'],
      ].sort(),
    );
    const at = (file: 'deck.html' | 'assets/theme.css', value: string) =>
      result.violations.find((v) => v.file === file && v.value === value)!;
    const deckLine = (line: number): string => htmlLines[line - 1]!;
    const themeLine = (line: number): string => themeLines[line - 1]!;
    // Existence positions point at the token (`url(` / `@import`); external CSS values at the URL.
    expect(at('assets/theme.css', 'fonts/missing.woff2')).toMatchObject({ kind: 'missing-ref', line: 4, column: themeLine(4).indexOf('u\\72l(') + 1 });
    expect(at('assets/theme.css', 'missing.css')).toMatchObject({ kind: 'missing-ref', line: 2, column: themeLine(2).indexOf('@\\69mport') + 1 });
    expect(at('assets/theme.css', 'https://cdn.example/h.png')).toMatchObject({ kind: 'external-url', line: 5, column: themeLine(5).indexOf('https://') + 1 });
    expect(at('assets/theme.css', 'https://cdn.example/imp.css')).toMatchObject({ kind: 'external-url', line: 6, column: themeLine(6).indexOf('https://') + 1 });
    expect(at('deck.html', 'assets/img/missing-css.svg')).toMatchObject({ kind: 'missing-ref', line: 4, column: deckLine(4).indexOf('Url(') + 1 });
    expect(at('deck.html', 'assets/img/missing-inline.svg')).toMatchObject({ kind: 'missing-ref', line: 8, column: deckLine(8).indexOf('u\\72l(') + 1 });
    expect(at('deck.html', 'missing-inline.css')).toMatchObject({ kind: 'missing-ref', line: 6, column: deckLine(6).indexOf('@\\69mport') + 1 });
    expect(at('deck.html', 'https://cdn.example/d.png')).toMatchObject({ kind: 'external-url', line: 5, column: deckLine(5).indexOf('https://') + 1 });
  });
});

describe('export/check: T1.11 M5 — ресурсные позиции poster/data/xlink:href/srcset/@import/meta refresh/svg image', () => {
  const htmlLines = [
    '<!doctype html><html><head>',
    '<style>',
    '@import "assets/ok.css";',
    '@import "assets/missing-inline.css";',
    '</style></head><body>',
    '<img src="assets/img/pic.svg" srcset="assets/img/pic.svg 1x, assets/img/missing-2x.png 2x" alt="">',
    '<img src="assets/img/pic.svg" srcset="data:image/png;base64,AAAA 1x, assets/img/pic.svg 2x" alt="">',
    '<video poster="assets/img/missing-poster.png"></video>',
    '<object data="assets/img/missing-data.svg"></object>',
    '<div data="ignored-not-a-resource"></div>',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image href="assets/img/missing-image.svg"/><use xlink:href="assets/img/missing-xlink.svg#a"/></svg>',
    '<meta http-equiv="refresh" content="0; url=https://evil.example/go">',
    '<meta http-equiv="Refresh" content="5;URL=\'//evil.example/two\'">',
    '<meta http-equiv="refresh" content="0; url=assets/img/pic.svg">',
    '</body></html>',
  ];
  const themeLines = ['@import "ok.css";', '@import "missing.css";'];

  it('poster, <object data>, xlink:href, srcset-кандидаты, @import "missing.css", meta refresh, <svg><image href> — ловятся с позициями; data: в srcset и data= вне <object> — нет', () => {
    const dir = tempDir();
    write(dir, 'assets/img/pic.svg', '<svg/>');
    write(dir, 'assets/ok.css', '.x{}');
    write(dir, 'assets/theme.css', themeLines.join('\n'));
    write(dir, 'deck.html', htmlLines.join('\n'));
    const result = checkExport(dir);
    expect(result.ok).toBe(false);
    expect(result.violations.map((v) => [v.kind, v.file, v.value])).toEqual([
      ['missing-ref', 'assets/theme.css', 'missing.css'],
      ['external-url', 'deck.html', 'https://evil.example/go'],
      ['external-url', 'deck.html', '//evil.example/two'],
      ['missing-ref', 'deck.html', 'assets/missing-inline.css'],
      ['missing-ref', 'deck.html', 'assets/img/missing-image.svg'],
      ['missing-ref', 'deck.html', 'assets/img/missing-2x.png'],
      ['missing-ref', 'deck.html', 'assets/img/missing-poster.png'],
      ['missing-ref', 'deck.html', 'assets/img/missing-data.svg'],
      ['missing-ref', 'deck.html', 'assets/img/missing-xlink.svg#a'],
    ]);
    const line = (n: number): string => htmlLines[n - 1]!;
    const get = (value: string) => result.violations.find((v) => v.value === value)!;
    expect(get('missing.css')).toMatchObject({ kind: 'missing-ref', file: 'assets/theme.css', line: 2, column: themeLines[1]!.indexOf('@import') + 1 });
    expect(get('https://evil.example/go')).toMatchObject({ kind: 'external-url', line: 12, column: line(12).indexOf('https://') + 1 });
    expect(get('//evil.example/two')).toMatchObject({ kind: 'external-url', line: 13, column: line(13).indexOf('//evil.example/two') + 1 });
    expect(get('assets/missing-inline.css')).toMatchObject({ kind: 'missing-ref', line: 4, column: line(4).indexOf('@import') + 1 });
    // <image href> is a plain `href` reference: the position is the attribute name (as for any src/href).
    expect(get('assets/img/missing-image.svg')).toMatchObject({ kind: 'missing-ref', line: 11, column: line(11).indexOf('href="assets/img/missing-image.svg"') + 1 });
    expect(get('assets/img/missing-2x.png')).toMatchObject({ kind: 'missing-ref', line: 6, column: line(6).indexOf('assets/img/missing-2x.png') + 1 });
    expect(get('assets/img/missing-poster.png')).toMatchObject({ kind: 'missing-ref', line: 8, column: line(8).indexOf('assets/img/missing-poster.png') + 1 });
    expect(get('assets/img/missing-data.svg')).toMatchObject({ kind: 'missing-ref', line: 9, column: line(9).indexOf('assets/img/missing-data.svg') + 1 });
    expect(get('assets/img/missing-xlink.svg#a')).toMatchObject({ kind: 'missing-ref', line: 11, column: line(11).indexOf('assets/img/missing-xlink.svg') + 1 });
  });

  it('валидные poster/data/xlink:href/srcset/data:-srcset/@import/meta refresh (относительный) проходят без нарушений; внешний xlink:href и <image href> — external-url', () => {
    const dir = tempDir();
    write(dir, 'assets/img/pic.svg', '<svg/>');
    write(dir, 'assets/ok.css', '.x{}');
    write(dir, 'assets/theme.css', themeLines[0]!);
    write(
      dir,
      'deck.html',
      [
        '<!doctype html><html><head><style>@import "assets/ok.css";</style></head><body>',
        '<img src="assets/img/pic.svg" srcset="data:image/png;base64,AAAA 1x, assets/img/pic.svg 2x" alt="">',
        '<video poster="assets/img/pic.svg"></video>',
        '<object data="assets/img/pic.svg"></object>',
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image href="assets/img/pic.svg"/><use xlink:href="assets/img/pic.svg#a"/></svg>',
        '<meta http-equiv="refresh" content="0; url=assets/img/pic.svg">',
        '</body></html>',
      ].join('\n'),
    );
    expect(checkExport(dir).violations).toEqual([]);

    write(
      dir,
      'deck.html',
      [
        '<!doctype html><html><body>',
        '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image href="https://cdn.example/img.png"/><use xlink:href="https://cdn.example/use.svg#x"/></svg>',
        '</body></html>',
      ].join('\n'),
    );
    const external = checkExport(dir);
    expect(external.violations.map((v) => [v.kind, v.value])).toEqual([
      ['external-url', 'https://cdn.example/img.png'],
      ['external-url', 'https://cdn.example/use.svg#x'],
    ]);
  });
});
