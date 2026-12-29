import { describe, expect, it } from 'vitest';

import { apply, applyFailure, fm, parse, throwsWithCode } from './helpers.js';
import { PresentationError } from '@prs/core';

describe('setFrontMatter — add / replace / delete (SPEC §12)', () => {
  const base = `${fm()}<h2 data-id="h-1">Заголовок</h2>\n`;

  it('adds a new key at the end without touching the others', () => {
    const result = apply(base, [{ op: 'setFrontMatter', key: 'transition', value: 'fade' }]);
    expect(result.source).toBe(`---\nid: t\nlayout: bullets\ntitle: Доклад\ntransition: fade\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
    expect(result.changed).toBe(true);
  });

  it('replaces an existing key in place', () => {
    const result = apply(base, [{ op: 'setFrontMatter', key: 'title', value: 'Новый' }]);
    expect(result.source).toBe(`---\nid: t\nlayout: bullets\ntitle: Новый\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
  });

  it('deletes a key by omitted value, line with its newline', () => {
    const source = `---\nid: t\nlayout: bullets\ntitle: T\ntransition: fade\n---\n<p data-id="p-1">x</p>\n`;
    const result = apply(source, [{ op: 'setFrontMatter', key: 'transition' }]);
    expect(result.source).toBe(`---\nid: t\nlayout: bullets\ntitle: T\n---\n<p data-id="p-1">x</p>\n`);
  });

  it('writes notes as a block scalar with explicit indent and strip chomping (`|2-`)', () => {
    const result = apply(base, [{ op: 'setFrontMatter', key: 'notes', value: 'строка 1\nстрока 2' }]);
    expect(result.source).toBe(
      `---\nid: t\nlayout: bullets\ntitle: Доклад\nnotes: |2-\n  строка 1\n  строка 2\n---\n<h2 data-id="h-1">Заголовок</h2>\n`,
    );
    expect(parse(result.source).frontMatter.notes).toBe('строка 1\nстрока 2');
  });

  it('quotes scalars that are not safe as plain YAML', () => {
    const result = apply(base, [{ op: 'setFrontMatter', key: 'title', value: 'a: b "c"' }]);
    expect(result.source).toBe(`---\nid: t\nlayout: bullets\ntitle: "a: b \\"c\\""\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
    expect(parse(result.source).frontMatter.title).toBe('a: b "c"');
  });

  it('creates a front matter block for a slide without one', () => {
    const body = `<h1 data-id="h-1">X</h1>\n`;
    const result = apply(body, [{ op: 'setFrontMatter', key: 'layout', value: 'free' }]);
    expect(result.source).toBe(`---\nlayout: free\n---\n<h1 data-id="h-1">X</h1>\n`);
    expect(parse(result.source).frontMatter.layout).toBe('free');
  });

  it('unknown key and missing-key delete throw E014', () => {
    throwsWithCode(base, [{ op: 'setFrontMatter', key: 'author', value: 'x' }], 'E014');
    throwsWithCode(base, [{ op: 'setFrontMatter', key: 'transition' }], 'E014');
  });

  it('re-parsed front matter of the result keeps the other keys', () => {
    const result = apply(base, [{ op: 'setFrontMatter', key: 'transition', value: 'fade' }]);
    const parsed = parse(result.source);
    expect(parsed.frontMatter).toEqual({ id: 't', layout: 'bullets', title: 'Доклад', transition: 'fade' });
  });
});

describe('replaceElement — whole element range (ADR-04)', () => {
  it('replaces a paired element byte-exactly', () => {
    const source = `${fm()}<p data-id="p-1">Старый текст</p>\n`;
    const result = apply(source, [{ op: 'replaceElement', elementId: 'p-1', html: '<p data-id="p-1">Новый текст</p>' }]);
    expect(result.source).toBe(`${fm()}<p data-id="p-1">Новый текст</p>\n`);
  });

  it('replaces a void element (self-closing range to `>`)', () => {
    const source = `${fm('free')}<img data-id="img-1" src="a.png">\n`;
    const result = apply(source, [{ op: 'replaceElement', elementId: 'img-1', html: '<img data-id="img-1" src="b.png">' }]);
    expect(result.source).toBe(`${fm('free')}<img data-id="img-1" src="b.png">\n`);
  });

  it('replaces an <li> without touching the list structure', () => {
    const source = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;
    const result = apply(source, [{ op: 'replaceElement', elementId: 'n2', html: '<li data-id="n2">Два (исправлено)</li>' }]);
    expect(result.source).toBe(
      `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два (исправлено)</li>\n</ul>\n`,
    );
  });

  it('unknown elementId throws E012 with details', () => {
    const error = throwsWithCode(`${fm()}<p data-id="p-1">x</p>\n`, [{ op: 'replaceElement', elementId: 'nope', html: '<p>x</p>' }], 'E012');
    expect(error.message).toContain('nope');
  });

  it('identical replacement is a no-op: changed=false', () => {
    const source = `${fm()}<p data-id="p-1">x</p>\n`;
    const result = apply(source, [{ op: 'replaceElement', elementId: 'p-1', html: '<p data-id="p-1">x</p>' }]);
    expect(result.changed).toBe(false);
  });
});

describe('replaceRange — direct range patch (SPEC §3)', () => {
  const source = `${fm()}<p data-id="p-1">Привет, мир</p>\n`;

  it('replaces the given byte range', () => {
    const start = source.indexOf('мир');
    const end = start + 'мир'.length;
    const result = apply(source, [{ op: 'replaceRange', start, end, text: 'всем' }]);
    expect(result.source).toBe(`${fm()}<p data-id="p-1">Привет, всем</p>\n`);
  });

  it('start > end and out-of-file ranges throw E015', () => {
    throwsWithCode(source, [{ op: 'replaceRange', start: 5, end: 2, text: 'x' }], 'E015');
    throwsWithCode(source, [{ op: 'replaceRange', start: 0, end: source.length + 10, text: 'x' }], 'E015');
  });

  it('non-integer offsets throw E015', () => {
    throwsWithCode(source, [{ op: 'replaceRange', start: 1.5, end: 3, text: 'x' }], 'E015');
  });
});

describe('setSlot — attribute patch or insertion at the end of the opening tag', () => {
  it('patches the existing data-slot value, quotes kept', () => {
    const source = `${fm('two-col')}<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'setSlot', elementId: 'box-1', slot: 'right' }]);
    expect(result.source).toBe(`${fm('two-col')}<div data-slot="right" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n`);
  });

  it('inserts data-slot before `>` when the attribute is absent', () => {
    const source = `${fm('two-col')}<div data-id="box-1">\n  <h3>Массив</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'setSlot', elementId: 'box-1', slot: 'left' }]);
    // ADR-01 §4: data-id stays right after the tag name, new attributes go to the end.
    expect(result.source).toBe(`${fm('two-col')}<div data-id="box-1" data-slot="left">\n  <h3>Массив</h3>\n</div>\n`);
  });

  it('inserts before `/>` of a self-closing tag', () => {
    const source = `${fm('free')}<img data-id="img-1" src="a.png" />\n`;
    const result = apply(source, [{ op: 'setSlot', elementId: 'img-1', slot: 'image' }]);
    expect(result.source).toBe(`${fm('free')}<img data-id="img-1" src="a.png" data-slot="image" />\n`);
  });

  it('empty slot value throws E014', () => {
    throwsWithCode(`${fm()}<p data-id="p-1">x</p>\n`, [{ op: 'setSlot', elementId: 'p-1', slot: '' }], 'E014');
  });
});

describe('insertElement — before the end of the slot / after afterId, neighbor indent', () => {
  const base = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;

  it('inserts after the last element of the slot, before `</ul>`', () => {
    const result = apply(base, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>' }]);
    expect(result.source).toBe(
      `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n  <li data-id="n3">Три</li>\n</ul>\n`,
    );
  });

  it('inserts after afterId at the line of the next sibling', () => {
    const result = apply(base, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>', afterId: 'n1' }]);
    expect(result.source).toBe(
      `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n3">Три</li>\n  <li data-id="n2">Два</li>\n</ul>\n`,
    );
  });

  it('inserts into a flat slot after its last element', () => {
    const source = `${fm('two-col')}<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n`;
    const result = apply(source, [
      { op: 'insertElement', slot: 'right', html: '<div data-slot="right" data-id="box-4">\n  <h3>Новый</h3>\n</div>' },
    ]);
    expect(result.source).toBe(
      `${fm('two-col')}<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n<div data-slot="right" data-id="box-4">\n  <h3>Новый</h3>\n</div>\n`,
    );
  });

  it('unknown slot throws E016', () => {
    throwsWithCode(base, [{ op: 'insertElement', slot: 'nowhere', html: '<li>x</li>' }], 'E016');
  });

  it('afterId outside the slot throws E016', () => {
    const source = `${fm('two-col')}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="right" data-id="box-2">\n  <h3>С</h3>\n</div>\n`;
    throwsWithCode(source, [{ op: 'insertElement', slot: 'right', html: '<p data-id="p-9">x</p>', afterId: 'h-1' }], 'E016');
  });

  it('empty html throws E014', () => {
    throwsWithCode(base, [{ op: 'insertElement', slot: 'bullets', html: '  ' }], 'E014');
  });
});

describe('removeElement — element block (ADR-04 §1)', () => {
  const base = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n  <li data-id="n3">Три</li>\n</ul>\n`;

  it('removes a middle item without leaving empty lines', () => {
    const result = apply(base, [{ op: 'removeElement', elementId: 'n2' }]);
    expect(result.source).toBe(`${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n3">Три</li>\n</ul>\n`);
  });

  it('removes the last item together with its trailing newline', () => {
    const result = apply(base, [{ op: 'removeElement', elementId: 'n3' }]);
    expect(result.source).toBe(`${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`);
  });

  it('removes a top-level element block between neighbors', () => {
    const source = `${fm('free')}<h2 data-id="h-1">A</h2>\n<p data-id="p-1">B</p>\n<p data-id="p-2">C</p>\n`;
    const result = apply(source, [{ op: 'removeElement', elementId: 'p-1' }]);
    expect(result.source).toBe(`${fm('free')}<h2 data-id="h-1">A</h2>\n<p data-id="p-2">C</p>\n`);
  });

  it('unknown elementId throws E012', () => {
    throwsWithCode(base, [{ op: 'removeElement', elementId: 'zzz' }], 'E012');
  });
});

describe('validate — rollback on validator errors (ADR-04, criterion 4)', () => {
  const source = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ul>\n`;

  function failingValidate(parsed: ReturnType<typeof parse>): readonly PresentationError[] {
    const target = parsed.elements.find((el) => el.id === 'n1')!;
    void target;
    return [
      new PresentationError({ code: 'E019', file: parsed.file, line: 6, column: 3, message: 'слишком много пунктов' }),
    ];
  }

  it('returns ok:false with original source byte-for-byte and errors', () => {
    const result = applyFailure(source, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n2">Два</li>' }], {
      validate: failingValidate,
    });
    expect(result.source).toBe(source);
    expect(result.changed).toBe(false);
    expect(result.code).toBe('E019');
    expect(result.patches).toEqual([]);
    expect(result.inverse).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.line).toBe(6);
    expect(result.errors[0]!.column).toBe(3);
  });

  it('empty validator result keeps ok:true', () => {
    const result = apply(source, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n2">Два</li>' }], {
      validate: () => [],
    });
    expect(result.ok).toBe(true);
    expect(result.source).toContain('n2');
  });

  it('validate is called once on the re-parsed final slide', () => {
    let calls = 0;
    let seenId: string | undefined;
    apply(source, [{ op: 'replaceElement', elementId: 'n1', html: '<li data-id="n1">Раз</li>' }], {
      validate: (parsed) => {
        calls += 1;
        seenId = parsed.elements.find((el) => el.id === 'n1')?.id;
        return [];
      },
    });
    expect(calls).toBe(1);
    expect(seenId).toBe('n1');
  });
});
