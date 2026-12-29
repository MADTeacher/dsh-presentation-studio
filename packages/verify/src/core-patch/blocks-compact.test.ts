import { describe, expect, it } from 'vitest';

import { applyPatches, type Op } from '@prs/core';

import { apply, fm, locOf, parse, throwsWithCode } from './helpers.js';

const FREE = fm('free');
const TWO_COL = fm('two-col');

describe('B1 — blockRange не поглощает комментарии и <style> (ADR-04 §1)', () => {
  it('removeElement: комментарий сразу после элемента остаётся байт-в-байт', () => {
    const source = `${FREE}<p data-id="p-1">A</p>\n<!-- keep me -->\n<p data-id="p-2">B</p>\n`;
    const result = apply(source, [{ op: 'removeElement', elementId: 'p-1' }]);
    expect(result.source).toBe(`${FREE}<!-- keep me -->\n<p data-id="p-2">B</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('removeElement: <style> сразу после элемента остаётся байт-в-байт', () => {
    const source = `${FREE}<p data-id="p-1">A</p>\n<style>\n.p { color: red; }\n</style>\n<p data-id="p-2">B</p>\n`;
    const result = apply(source, [{ op: 'removeElement', elementId: 'p-1' }]);
    expect(result.source).toBe(`${FREE}<style>\n.p { color: red; }\n</style>\n<p data-id="p-2">B</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('removeElement последнего элемента перед <style>: стиль не тронут', () => {
    const source = `${FREE}<p data-id="p-1">A</p>\n<style>.x { color: red; }</style>\n`;
    const result = apply(source, [{ op: 'removeElement', elementId: 'p-1' }]);
    expect(result.source).toBe(`${FREE}<style>.x { color: red; }</style>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('moveElement: комментарий между элементами не переезжает вместе с блоком', () => {
    const source = `${FREE}<p data-id="p-1">A</p>\n<!-- keep me -->\n<p data-id="p-2">B</p>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'p-1', afterId: 'p-2' }]);
    expect(result.source).toBe(`${FREE}<!-- keep me -->\n<p data-id="p-2">B</p>\n<p data-id="p-1">A</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('moveElement: <style> между элементами остаётся на месте', () => {
    const source = `${FREE}<p data-id="p-1">A</p>\n<style>\n.p { color: red; }\n</style>\n<p data-id="p-2">B</p>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'p-1', afterId: 'p-2' }]);
    expect(result.source).toBe(`${FREE}<style>\n.p { color: red; }\n</style>\n<p data-id="p-2">B</p>\n<p data-id="p-1">A</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('moveElement before: комментарий после перемещаемого блока сохраняется', () => {
    const source = `${FREE}<p data-id="p-1">A</p>\n<!-- keep me -->\n<p data-id="p-2">B</p>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'p-2', beforeId: 'p-1' }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-2">B</p>\n<p data-id="p-1">A</p>\n<!-- keep me -->\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('insertElement afterId: вставка перед комментарием, а не после него', () => {
    const source = `${TWO_COL}<div data-slot="right" data-id="box-1">\n  <h3>П1</h3>\n</div>\n<!-- keep -->\n<div data-slot="right" data-id="box-2">\n  <h3>П2</h3>\n</div>\n`;
    const result = apply(source, [
      { op: 'insertElement', slot: 'right', afterId: 'box-1', html: '<div data-slot="right" data-id="box-3">\n  <h3>Н</h3>\n</div>' },
    ]);
    expect(result.source).toBe(
      `${TWO_COL}<div data-slot="right" data-id="box-1">\n  <h3>П1</h3>\n</div>\n<div data-slot="right" data-id="box-3">\n  <h3>Н</h3>\n</div>\n<!-- keep -->\n<div data-slot="right" data-id="box-2">\n  <h3>П2</h3>\n</div>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('insertElement afterId: вставка перед <style>, стиль остаётся байт-в-байт', () => {
    const source = `${FREE}<div data-slot="x" data-id="b-1">\n  <p>1</p>\n</div>\n<style>.a { color: red; }</style>\n<div data-slot="x" data-id="b-2">\n  <p>2</p>\n</div>\n`;
    const result = apply(source, [
      { op: 'insertElement', slot: 'x', afterId: 'b-1', html: '<div data-slot="x" data-id="b-3">\n  <p>3</p>\n</div>' },
    ]);
    expect(result.source).toBe(
      `${FREE}<div data-slot="x" data-id="b-1">\n  <p>1</p>\n</div>\n<div data-slot="x" data-id="b-3">\n  <p>3</p>\n</div>\n<style>.a { color: red; }</style>\n<div data-slot="x" data-id="b-2">\n  <p>2</p>\n</div>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('insertElement без afterId: последний элемент слота вставляется после него, комментарий не перепрыгивается', () => {
    const source = `${TWO_COL}<div data-slot="right" data-id="box-1">\n  <h3>П1</h3>\n</div>\n<!-- keep -->\n<div data-slot="right" data-id="box-2">\n  <h3>П2</h3>\n</div>\n`;
    const result = apply(source, [
      { op: 'insertElement', slot: 'right', html: '<div data-slot="right" data-id="box-3">\n  <h3>Н</h3>\n</div>' },
    ]);
    expect(result.source).toBe(
      `${TWO_COL}<div data-slot="right" data-id="box-1">\n  <h3>П1</h3>\n</div>\n<!-- keep -->\n<div data-slot="right" data-id="box-2">\n  <h3>П2</h3>\n</div>\n<div data-slot="right" data-id="box-3">\n  <h3>Н</h3>\n</div>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});

describe('B2 — компактный HTML: block-ops дают E017 с позицией, исходник не меняется', () => {
  // «Все 5 кейсов ревью» на однострочном слайде: remove первого/второго, move в обе стороны, remove в однострочном списке.
  const oneLine = `${fm()}<h2 data-id="h-1">A</h2><p data-id="p-1">B</p>\n`;
  const oneLineList = `${fm()}<ul data-slot="bullets" data-id="list-1"><li data-id="n1">Один</li><li data-id="n2">Два</li></ul>\n`;

  function expectE017(source: string, ops: Op[], needle: string, reason?: string): void {
    const error = throwsWithCode(source, ops, 'E017');
    expect({ line: error.line, column: error.column }, error.message).toEqual(locOf(source, needle));
    expect(error.message).toContain('компактн');
    if (reason !== undefined) expect(error.details?.reason, error.message).toBe(reason);
    // Исходник не изменён: повторный parse даёт тот же текст (applyOps не вернул результат).
    expect(parse(source).source).toBe(source);
  }

  it('1) removeElement первого элемента однострочного слайда → E017 в позиции элемента', () => {
    expectE017(oneLine, [{ op: 'removeElement', elementId: 'h-1' }], '<h2 data-id="h-1">', 'same-line-after');
  });

  it('2) removeElement второго элемента однострочного слайда → E017 в позиции элемента', () => {
    expectE017(oneLine, [{ op: 'removeElement', elementId: 'p-1' }], '<p data-id="p-1">', 'not-first-on-line');
  });

  it('3) moveElement первого элемента после второго → E017 (не перестановка и не порча)', () => {
    expectE017(oneLine, [{ op: 'moveElement', elementId: 'h-1', afterId: 'p-1' }], '<h2 data-id="h-1">', 'same-line-after');
  });

  it('4) moveElement второго элемента перед первым → E017', () => {
    expectE017(oneLine, [{ op: 'moveElement', elementId: 'p-1', beforeId: 'h-1' }], '<p data-id="p-1">', 'not-first-on-line');
  });

  it('5) removeElement <li> в однострочном списке → E017 в позиции li', () => {
    expectE017(oneLineList, [{ op: 'removeElement', elementId: 'n1' }], '<li data-id="n1">', 'not-first-on-line');
    expectE017(oneLineList, [{ op: 'moveElement', elementId: 'n1', afterId: 'n2' }], '<li data-id="n1">', 'not-first-on-line');
  });

  it('два <li> на одной строке (список открыт на предыдущей): remove/move → E017', () => {
    const source = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li><li data-id="n2">Два</li>\n</ul>\n`;
    expectE017(source, [{ op: 'removeElement', elementId: 'n1' }], '<li data-id="n1">', 'same-line-after');
    expectE017(source, [{ op: 'moveElement', elementId: 'n1', beforeId: 'n2' }], '<li data-id="n1">', 'same-line-after');
    expectE017(source, [{ op: 'removeElement', elementId: 'n2' }], '<li data-id="n2">', 'not-first-on-line');
  });

  it('replaceElement в однострочном слайде работает по точному диапазону', () => {
    const result = apply(oneLine, [{ op: 'replaceElement', elementId: 'p-1', html: '<p data-id="p-1">B2</p>' }]);
    expect(result.source).toBe(`${fm()}<h2 data-id="h-1">A</h2><p data-id="p-1">B2</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(oneLine);
  });

  it('insertElement в однострочный список вставляет inline перед следующим <li> / перед </ul>', () => {
    const middle = apply(oneLineList, [{ op: 'insertElement', slot: 'bullets', afterId: 'n1', html: '<li data-id="n3">Три</li>' }]);
    expect(middle.source).toBe(
      `${fm()}<ul data-slot="bullets" data-id="list-1"><li data-id="n1">Один</li><li data-id="n3">Три</li><li data-id="n2">Два</li></ul>\n`,
    );
    expect(applyPatches(middle.source, middle.inverse)).toBe(oneLineList);
    const last = apply(oneLineList, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>' }]);
    expect(last.source).toBe(
      `${fm()}<ul data-slot="bullets" data-id="list-1"><li data-id="n1">Один</li><li data-id="n2">Два</li><li data-id="n3">Три</li></ul>\n`,
    );
    expect(applyPatches(last.source, last.inverse)).toBe(oneLineList);
  });

  it('removeElement последнего <li> перед закрывающим </ul> на той же строке → E017 (не режет разметку)', () => {
    const source = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li></ul>\n`;
    expectE017(source, [{ op: 'removeElement', elementId: 'n2' }], '<li data-id="n2">', 'same-line-after');
  });

  it('insertElement в однострочном слайде со слотами вставляет inline и не портит разметку', () => {
    const source = `${fm()}<h2 data-slot="title" data-id="h-1">A</h2><ul data-slot="bullets" data-id="list-1"><li data-id="n1">Один</li></ul>\n`;
    const afterTitle = apply(source, [
      { op: 'insertElement', slot: 'title', afterId: 'h-1', html: '<h2 data-slot="title" data-id="h-2">A2</h2>' },
    ]);
    expect(afterTitle.source).toBe(
      `${fm()}<h2 data-slot="title" data-id="h-1">A</h2><h2 data-slot="title" data-id="h-2">A2</h2><ul data-slot="bullets" data-id="list-1"><li data-id="n1">Один</li></ul>\n`,
    );
    expect(applyPatches(afterTitle.source, afterTitle.inverse)).toBe(source);
    const inList = apply(source, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n2">Два</li>' }]);
    expect(inList.source).toBe(
      `${fm()}<h2 data-slot="title" data-id="h-1">A</h2><ul data-slot="bullets" data-id="list-1"><li data-id="n1">Один</li><li data-id="n2">Два</li></ul>\n`,
    );
    expect(applyPatches(inList.source, inList.inverse)).toBe(source);
  });
});

describe('B2 — вложенные inline-элементы: точный диапазон без хвостового trivia', () => {
  const inline = `${fm()}<p data-id="p-1">a <strong data-id="s-1">b</strong> c</p>\n`;

  it('removeElement вложенного <strong> удаляет ровно элемент (соседние пробелы не трогаются)', () => {
    const result = apply(inline, [{ op: 'removeElement', elementId: 's-1' }]);
    expect(result.source).toBe(`${fm()}<p data-id="p-1">a  c</p>\n`);
    expect(result.patches[0]!.patches[0]).toEqual({
      start: inline.indexOf('<strong data-id="s-1">'),
      end: inline.indexOf('</strong>') + '</strong>'.length,
      text: '',
    });
    expect(applyPatches(result.source, result.inverse)).toBe(inline);
  });

  it('removeElement вложенного inline на однострочном слайде не требует E017 (это не block-op)', () => {
    const source = `${fm()}<p data-id="p-1">x <em data-id="e-1">y</em> z</p><p data-id="p-2">w</p>\n`;
    const result = apply(source, [{ op: 'removeElement', elementId: 'e-1' }]);
    expect(result.source).toBe(`${fm()}<p data-id="p-1">x  z</p><p data-id="p-2">w</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('replaceElement вложенного <strong> изменяет только его', () => {
    const result = apply(inline, [{ op: 'replaceElement', elementId: 's-1', html: '<strong data-id="s-1">B</strong>' }]);
    expect(result.source).toBe(`${fm()}<p data-id="p-1">a <strong data-id="s-1">B</strong> c</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(inline);
  });

  it('вложенный inline у края родителя удаляется без хвостового перевода строки', () => {
    const source = `${fm()}<p data-id="p-1">\n  <em data-id="e-1">x</em>\n  текст\n</p>\n`;
    const result = apply(source, [{ op: 'removeElement', elementId: 'e-1' }]);
    expect(result.source).toBe(`${fm()}<p data-id="p-1">\n  \n  текст\n</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('moveElement вложенного inline по-прежнему E017 (v1: только верхний уровень и <li>)', () => {
    const error = throwsWithCode(inline, [{ op: 'moveElement', elementId: 's-1', afterId: 'p-1' }], 'E017');
    expect({ line: error.line, column: error.column }).toEqual(locOf(inline, '<strong data-id="s-1">'));
  });
});
