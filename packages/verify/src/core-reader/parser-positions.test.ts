import { describe, expect, it } from 'vitest';

import { ID_CODES, PresentationError, classifyKind, parseSlide } from '@prs/core';
import type { ParsedElement } from '@prs/core';

const FILE = 'slides/01-binary-search.html';

/** SPEC §2.1 — the file of the slide, verbatim. */
const SPEC_SLIDE = [
  '---',
  'id: binary-search          # уникален в деке; неизменен при переименовании файла',
  'layout: code-walk          # id раскладки из каталога или free',
  'title: Бинарный поиск       # для манифеста, оглавления и навигации показа',
  'transition: fade           # необязательно: none | fade | slide | convex | concave | zoom',
  'notes: |',
  '  Спросить: что будет при пустом массиве?',
  '---',
  '<h2 data-slot="title" data-id="title">Бинарный поиск</h2>',
  '<pre data-slot="code" data-id="code-main"><code class="language-ts">function bsearch(a: number[], x: number) {',
  '  // ...',
  '}</code></pre>',
  '<ul data-slot="notes">',
  '  <li data-id="n1">Инвариант: ответ в [lo, hi]</li>',
  '  <li data-id="n2">Сложность O(log n)</li>',
  '</ul>',
  '',
].join('\n');

const byTag = (els: ParsedElement[], tag: string): ParsedElement => {
  const el = els.find((e) => e.tag === tag);
  if (!el) throw new Error(`no <${tag}>`);
  return el;
};

describe('parseSlide — SPEC §2.1 example with exact positions (criterion 2)', () => {
  const slide = parseSlide(SPEC_SLIDE, { file: FILE });

  it('front matter and body offset are absolute (front matter included)', () => {
    expect(slide.bodyOffset).toBe(368);
    expect(slide.source[368]).toBe('<');
    expect(slide.frontMatter.id).toBe('binary-search');
  });

  it('<pre data-slot="code" data-id="code-main">: start-tag range and attribute value ranges', () => {
    const pre = byTag(slide.allElements, 'pre');
    expect(pre.kind).toBe('code');
    expect(pre.id).toBe('code-main');
    expect(pre.slot).toBe('code');
    expect(pre.startTag).toEqual({ start: 426, end: 468 });
    expect(SPEC_SLIDE.slice(426, 468)).toBe('<pre data-slot="code" data-id="code-main">');
    expect(pre.range).toEqual({ start: 426, end: 560 });
    expect(pre.endTag).toEqual({ start: 554, end: 560 });
    expect(SPEC_SLIDE.slice(554, 560)).toBe('</pre>');

    const slot = pre.attributes['data-slot']!;
    expect(slot.range).toEqual({ start: 431, end: 447 });
    expect(slot.nameRange).toEqual({ start: 431, end: 440 });
    expect(slot.valueRange).toEqual({ start: 442, end: 446 });
    expect(slot.quote).toBe('"');
    expect(SPEC_SLIDE.slice(slot.valueRange.start, slot.valueRange.end)).toBe('code');

    const id = pre.attributes['data-id']!;
    expect(id.range).toEqual({ start: 448, end: 467 });
    expect(id.nameRange).toEqual({ start: 448, end: 455 });
    expect(id.valueRange).toEqual({ start: 457, end: 466 });
    expect(SPEC_SLIDE.slice(id.valueRange.start, id.valueRange.end)).toBe('code-main');
    expect(pre.attributeNames).toEqual(['data-slot', 'data-id']);
  });

  it('heading, nested <code>, list items — element and text ranges are exact', () => {
    const h2 = byTag(slide.allElements, 'h2');
    expect(h2.kind).toBe('heading');
    expect(h2.range).toEqual({ start: 368, end: 425 });
    expect(h2.startTag).toEqual({ start: 368, end: 406 });
    expect(h2.endTag).toEqual({ start: 420, end: 425 });
    expect(h2.attributes['data-slot']!.valueRange).toEqual({ start: 383, end: 388 });
    expect(SPEC_SLIDE.slice(383, 388)).toBe('title');
    const text = h2.children[0]!;
    expect(text.type).toBe('text');
    expect(text.range).toEqual({ start: 406, end: 420 });
    expect(SPEC_SLIDE.slice(406, 420)).toBe('Бинарный поиск');

    const code = byTag(slide.allElements, 'code');
    expect(code.kind).toBe('other');
    expect(code.depth).toBe(1);
    expect(code.parentTag).toBe('pre');
    expect(code.addressable).toBe(false);
    expect(code.attributes.class!.valueRange).toEqual({ start: 481, end: 492 });
    expect(SPEC_SLIDE.slice(481, 492)).toBe('language-ts');
    const codeText = code.children[0]!;
    expect(codeText.type).toBe('text');
    expect(codeText.range).toEqual({ start: 494, end: 547 });
    // `<pre>` keeps newlines and indentation; the text node covers them exactly.
    expect(SPEC_SLIDE.slice(494, 547)).toBe('function bsearch(a: number[], x: number) {\n  // ...\n}');

    const ul = byTag(slide.allElements, 'ul');
    expect(ul.kind).toBe('list');
    expect(ul.range).toEqual({ start: 561, end: 684 });
    const [n1, n2] = ul.children.filter((c): c is ParsedElement => c.type === 'element') as [ParsedElement, ParsedElement];
    expect(n1.id).toBe('n1');
    expect(n1.kind).toBe('list-item');
    expect(n1.range).toEqual({ start: 586, end: 635 });
    expect(n1.endTag).toEqual({ start: 630, end: 635 });
    expect(n2.id).toBe('n2');
    expect(n2.range).toEqual({ start: 638, end: 678 });
  });

  it('addressable elements: every top-level element (the list container included) + `li` of a top-level list; nested without id are not', () => {
    expect(slide.elements.map((e) => e.id)).toEqual(['title', 'code-main', undefined, 'n1', 'n2']);
    expect(slide.elements.map((e) => e.tag)).toEqual(['h2', 'pre', 'ul', 'li', 'li']);
    expect(slide.elements.map((e) => e.requiresId)).toEqual([true, true, true, true, true]);
    // Document (source) order: an element precedes its children.
    expect(slide.allElements.map((e) => e.tag)).toEqual(['h2', 'pre', 'code', 'ul', 'li', 'li']);
    expect(slide.allElements.map((e) => e.requiresId)).toEqual([true, true, false, true, true, true]);
  });

  it('whitespace between elements is preserved as text nodes', () => {
    const between = slide.nodes[1]!;
    expect(between.type).toBe('text');
    expect(between.range).toEqual({ start: 425, end: 426 });
    expect(SPEC_SLIDE.slice(425, 426)).toBe('\n');
    expect(SPEC_SLIDE.slice(slide.nodes[3]!.range.start, slide.nodes[3]!.range.end)).toBe('\n');
  });
});

describe('parseSlide — positions on imperfect HTML (criterion 4)', () => {
  const source = [
    '<ul data-slot="notes">',
    '  <li>Инвариант: a &amp; b',
    '  <li class="x">Второй</li>',
    '</ul>',
    '<!-- комментарий агента -->',
    '<p>строка<br/>вторая</p>',
    '',
  ].join('\n');
  const slide = parseSlide(source, { file: FILE });

  it('`<li>` without `</li>` parses; its range ends where the parser closed it', () => {
    const [li1, li2] = slide.elements.filter((e) => e.tag === 'li') as [ParsedElement, ParsedElement];
    expect(li1.endTag).toBeUndefined();
    expect(li1.range).toEqual({ start: 25, end: 52 });
    expect(source.slice(25, 52)).toBe('<li>Инвариант: a &amp; b\n  ');
    expect(li1.startTag).toEqual({ start: 25, end: 29 });
    expect(li1.kind).toBe('list-item');
    expect(li1.children[0]!.type).toBe('text');
    const text = li1.children[0]!;
    expect(text.type === 'text' && text.value).toBe('Инвариант: a & b\n  ');
    expect(li2.range).toEqual({ start: 52, end: 77 });
    expect(source.slice(52, 77)).toBe('<li class="x">Второй</li>');
  });

  it('a comment is not an element; its range is reported separately and the source is untouched', () => {
    expect(slide.allElements.some((e) => e.tag === '#comment')).toBe(false);
    expect(slide.comments).toEqual([{ start: 84, end: 111 }]);
    expect(source.slice(84, 111)).toBe('<!-- комментарий агента -->');
  });

  it('`<br/>` is a void element without an end tag, range = start tag', () => {
    const br = byTag(slide.allElements, 'br');
    expect(br.endTag).toBeUndefined();
    expect(br.range).toEqual(br.startTag);
    expect(source.slice(br.range.start, br.range.end)).toBe('<br/>');
  });
});

describe('parseSlide — attributes, kinds, style', () => {
  it('unquoted and single-quoted attributes get precise value ranges', () => {
    const source = `<p SRC='x' alt=y data-id=p-1>t</p>`;
    const p = byTag(parseSlide(source, { file: FILE }).allElements, 'p');
    expect(p.attributes.src!.range).toEqual({ start: 3, end: 10 });
    expect(p.attributes.src!.valueRange).toEqual({ start: 8, end: 9 });
    expect(source.slice(8, 9)).toBe('x');
    expect(p.attributes.src!.quote).toBe("'");
    expect(p.attributes.alt!.range).toEqual({ start: 11, end: 16 });
    expect(p.attributes.alt!.valueRange).toEqual({ start: 15, end: 16 });
    expect(p.attributes.alt!.quote).toBeNull();
    expect(p.attributes['data-id']!.valueRange).toEqual({ start: 25, end: 28 });
    expect(source.slice(25, 28)).toBe('p-1');
  });

  it('spaces around `=` do not leak into name/value ranges: `<p class = "x" data-id = p-1>`', () => {
    const source = '<p class = "x" data-id = p-1>t</p>';
    const p = byTag(parseSlide(source, { file: FILE }).allElements, 'p');
    const cls = p.attributes.class!;
    expect(cls.range).toEqual({ start: 3, end: 14 });
    expect(cls.nameRange).toEqual({ start: 3, end: 8 });
    expect(cls.valueRange).toEqual({ start: 12, end: 13 });
    expect(source.slice(cls.nameRange.start, cls.nameRange.end)).toBe('class');
    expect(source.slice(cls.valueRange.start, cls.valueRange.end)).toBe('x');
    expect(cls.quote).toBe('"');
    const id = p.attributes['data-id']!;
    expect(id.range).toEqual({ start: 15, end: 28 });
    expect(id.nameRange).toEqual({ start: 15, end: 22 });
    expect(id.valueRange).toEqual({ start: 25, end: 28 });
    expect(source.slice(id.nameRange.start, id.nameRange.end)).toBe('data-id');
    expect(source.slice(id.valueRange.start, id.valueRange.end)).toBe('p-1');
    expect(id.quote).toBeNull();
    expect(p.id).toBe('p-1');
  });

  it('spaces around `=` work for single-quoted and unquoted values too', () => {
    const source = `<p class = 'x' data-foo = bar>t</p>`;
    const p = byTag(parseSlide(source, { file: FILE }).allElements, 'p');
    const cls = p.attributes.class!;
    expect(cls.range).toEqual({ start: 3, end: 14 });
    expect(cls.nameRange).toEqual({ start: 3, end: 8 });
    expect(cls.valueRange).toEqual({ start: 12, end: 13 });
    expect(cls.quote).toBe("'");
    const foo = p.attributes['data-foo']!;
    expect(foo.range).toEqual({ start: 15, end: 29 });
    expect(foo.nameRange).toEqual({ start: 15, end: 23 });
    expect(foo.valueRange).toEqual({ start: 26, end: 29 });
    expect(foo.quote).toBeNull();
    expect(foo.value).toBe('bar');
  });

  it('valueless attributes have an empty value range', () => {
    const source = '<img data-locked src="a.png">';
    const img = byTag(parseSlide(source, { file: FILE }).allElements, 'img');
    const locked = img.attributes['data-locked']!;
    expect(locked.value).toBe('');
    expect(locked.valueRange).toEqual({ start: 16, end: 16 });
    expect(locked.quote).toBeNull();
    expect(img.locked).toBe(true);
  });

  it('data-fragment, data-locked, class are decoded into fields', () => {
    const source = '<p data-fragment="2" data-locked="false" class="a b">x</p><p data-locked="true">y</p><p data-fragment="x">z</p>';
    const els = parseSlide(source, { file: FILE }).allElements;
    expect(els[0]).toMatchObject({ fragment: 2, locked: false, class: 'a b' });
    expect(els[1]).toMatchObject({ locked: true });
    expect(els[1]!.fragment).toBeUndefined();
    expect(els[2]!.fragment).toBeUndefined();
    expect(els[2]!.attributes['data-fragment']!.value).toBe('x');
  });

  it('kinds follow the tag table (heading, text, list, list-item, code, diagram, image, table, quote, group, other)', () => {
    const source = [
      '<h3>t</h3><div>текст <span>в</span></div><ol><li>1</li></ol><pre><code>x</code></pre>',
      '<pre class="mermaid">graph TD</pre><img src="a.png"><figure><img src="b.png"><figcaption>c</figcaption></figure>',
      '<blockquote>q</blockquote><table><tr><td>1</td></tr></table><svg></svg><a href="#">l</a>',
      '<div><p>block</p></div><figure><div>wrap</div></figure>',
    ].join('\n');
    const kinds = parseSlide(source, { file: FILE }).allElements.map((e) => `${e.tag}:${e.kind}`);
    expect(kinds).toEqual([
      'h3:heading', 'div:text', 'span:text', 'ol:list', 'li:list-item', 'pre:code', 'code:other',
      'pre:diagram', 'img:image', 'figure:image', 'img:image', 'figcaption:other',
      'blockquote:quote', 'table:table', 'tr:other', 'td:other', 'svg:diagram', 'a:other',
      'div:group', 'p:text', 'figure:group', 'div:text',
    ]);
    const tr = parseSlide(source, { file: FILE }).allElements.find((e) => e.tag === 'tr')!;
    expect(tr.parentTag).toBe('tbody'); // implied <tbody> has no source: its children are hoisted
    expect(tr.depth).toBe(2);
    expect(ID_CODES).toEqual({
      heading: 'h', text: 'p', list: 'list', 'list-item': 'li', code: 'code', image: 'img', table: 'table',
      math: 'math', diagram: 'diagram', quote: 'quote', group: 'box', other: 'el',
    });
  });

  it('<style> is a separate node type: range, start/end tags and CSS text, never an element', () => {
    const source = '---\nid: a\nlayout: free\ntitle: T\n---\n<style>\n.a { color: red }\n</style>\n<p data-id="p-1">x</p>\n';
    const slide = parseSlide(source, { file: FILE });
    expect(slide.styles).toHaveLength(1);
    const style = slide.styles[0]!;
    expect(style.type).toBe('style');
    expect(style.range).toEqual({ start: 36, end: 70 });
    expect(style.startTag).toEqual({ start: 36, end: 43 });
    expect(style.endTag).toEqual({ start: 62, end: 70 });
    expect(style.css).toEqual({ start: 43, end: 62 });
    expect(style.cssText).toBe('\n.a { color: red }\n');
    expect(source.slice(style.css.start, style.css.end)).toBe(style.cssText);
    expect(slide.allElements.map((e) => e.tag)).toEqual(['p']);
    expect(slide.nodes.map((n) => n.type)).toEqual(['style', 'text', 'element', 'text']);
    expect(slide.elements.map((e) => e.id)).toEqual(['p-1']);
  });

  it('nested elements with data-id become addressable; nested `li` inside a nested list do not', () => {
    const source = '<ul data-id="list-1"><li data-id="li-1"><ul><li>deep</li></ul><span data-id="s-1">x</span></li></ul>';
    const slide = parseSlide(source, { file: FILE });
    expect(slide.elements.map((e) => e.id)).toEqual(['list-1', 'li-1', 's-1']);
    const deep = slide.allElements.filter((e) => e.tag === 'li')[1]!;
    expect(deep.addressable).toBe(false);
    expect(deep.parentTag).toBe('ul');
    expect(deep.depth).toBe(3);
  });

  it('CRLF source keeps valid ranges (offsets in the source as read)', () => {
    const source = '---\r\nid: a\r\nlayout: free\r\ntitle: T\r\n---\r\n<h2 data-id="t">Hi</h2>\r\n<p>x</p>\r\n';
    const slide = parseSlide(source, { file: FILE });
    const [h2, p] = slide.allElements;
    expect(source.slice(h2!.range.start, h2!.range.end)).toBe('<h2 data-id="t">Hi</h2>');
    expect(source.slice(p!.range.start, p!.range.end)).toBe('<p>x</p>');
    expect(slide.frontMatter).toEqual({ id: 'a', layout: 'free', title: 'T' });
  });

  it('classifyKind is exported and deterministic', () => {
    expect(classifyKind({ tagName: 'pre', attrs: [{ name: 'class', value: 'mermaid' }], childNodes: [] } as never)).toBe('diagram');
    expect(classifyKind({ tagName: 'pre', attrs: [{ name: 'class', value: 'language-ts' }], childNodes: [] } as never)).toBe('code');
    expect(classifyKind({ tagName: 'div', attrs: [], childNodes: [{ tagName: 'p' }] } as never)).toBe('group');
    expect(() => parseSlide('---\nfoo: 1\n---\n', { file: FILE })).toThrow(PresentationError);
  });
});
