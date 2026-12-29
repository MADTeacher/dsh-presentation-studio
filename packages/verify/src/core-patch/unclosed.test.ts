import { describe, expect, it } from 'vitest';

import { applyPatches, elementEnd } from '@prs/core';

import { apply, fm, parse, throwsWithCode } from './helpers.js';

const BULLETS = fm();
const FREE = fm('free');
const TWO_COL = fm('two-col');

/** `<li>` без закрывающих тегов: n1 и n2 «поглощают» перевод строки и отступ до следующего тега. */
const UNCLOSED_LI = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один\n  <li data-id="n2">Два\n  <li data-id="n3">Три\n</ul>\n`;

function roundTrip(source: string, result: { source: string; inverse: Parameters<typeof applyPatches>[1] }): void {
  expect(applyPatches(result.source, result.inverse)).toBe(source);
}

describe('B4 — unclosed <li> (endTag === undefined): range без хвостового trivia', () => {
  it('parse5 включает хвостовой trivia в range, но elementEnd его отсекает', () => {
    const parsed = parse(UNCLOSED_LI);
    const n1 = parsed.allElements.find((el) => el.id === 'n1')!;
    expect(n1.endTag).toBeUndefined();
    expect(UNCLOSED_LI.slice(n1.range.start, n1.range.end)).toBe('<li data-id="n1">Один\n  ');
    expect(elementEnd(UNCLOSED_LI, n1)).toBe(UNCLOSED_LI.indexOf('Один') + 'Один'.length);
    const n3 = parsed.allElements.find((el) => el.id === 'n3')!;
    expect(UNCLOSED_LI.slice(n3.range.start, n3.range.end)).toBe('<li data-id="n3">Три\n');
    expect(UNCLOSED_LI.slice(elementEnd(UNCLOSED_LI, n3))).toBe('\n</ul>\n');
  });

  it('replaceElement первого <li>: перевод строки и отступ перед следующим li сохранены', () => {
    const result = apply(UNCLOSED_LI, [{ op: 'replaceElement', elementId: 'n1', html: '<li data-id="n1">Один!</li>' }]);
    expect(result.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один!</li>\n  <li data-id="n2">Два\n  <li data-id="n3">Три\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, result);
  });

  it('replaceElement последнего <li>: `\\n</ul>` остаётся после нового закрывающего тега', () => {
    const result = apply(UNCLOSED_LI, [{ op: 'replaceElement', elementId: 'n3', html: '<li data-id="n3">Три!</li>' }]);
    expect(result.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один\n  <li data-id="n2">Два\n  <li data-id="n3">Три!</li>\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, result);
  });

  it('removeElement среднего и последнего <li> — точные строки', () => {
    const middle = apply(UNCLOSED_LI, [{ op: 'removeElement', elementId: 'n2' }]);
    expect(middle.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один\n  <li data-id="n3">Три\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, middle);
    const last = apply(UNCLOSED_LI, [{ op: 'removeElement', elementId: 'n3' }]);
    expect(last.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один\n  <li data-id="n2">Два\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, last);
  });

  it('insertElement afterId: новый li встаёт строкой перед следующим li, хвостовой trivia не съеден', () => {
    const result = apply(UNCLOSED_LI, [
      { op: 'insertElement', slot: 'bullets', afterId: 'n1', html: '<li data-id="n4">Четыре</li>' },
    ]);
    expect(result.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один\n  <li data-id="n4">Четыре</li>\n  <li data-id="n2">Два\n  <li data-id="n3">Три\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, result);
  });

  it('insertElement без afterId: новый li перед `</ul>` (последний unclosed li не трогается)', () => {
    const result = apply(UNCLOSED_LI, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n4">Четыре</li>' }]);
    expect(result.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один\n  <li data-id="n2">Два\n  <li data-id="n3">Три\n  <li data-id="n4">Четыре</li>\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, result);
  });

  it('moveElement afterId: перенос unclosed li сохраняет ровно один `\\n` перед `</ul>`', () => {
    const result = apply(UNCLOSED_LI, [{ op: 'moveElement', elementId: 'n1', afterId: 'n3' }]);
    expect(result.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n2">Два\n  <li data-id="n3">Три\n  <li data-id="n1">Один\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, result);
  });

  it('moveElement beforeId: unclosed li переносится строкой с тем же отступом', () => {
    const result = apply(UNCLOSED_LI, [{ op: 'moveElement', elementId: 'n3', beforeId: 'n1' }]);
    expect(result.source).toBe(
      `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n3">Три\n  <li data-id="n1">Один\n  <li data-id="n2">Два\n</ul>\n`,
    );
    roundTrip(UNCLOSED_LI, result);
  });

  it('moveElement на то же место — no-op: patches и inverse пусты', () => {
    const same = apply(UNCLOSED_LI, [{ op: 'moveElement', elementId: 'n1', beforeId: 'n2' }]);
    expect(same.source).toBe(UNCLOSED_LI);
    expect(same.changed).toBe(false);
    expect(same.patches).toEqual([]);
    expect(same.inverse).toEqual([]);
  });
});

describe('B4 — unclosed <p> (endTag === undefined): replace/remove/move/insert', () => {
  const UNCLOSED_P = `${FREE}<p data-id="p-1">Текст\n<h2 data-id="h-1">T</h2>\n`;

  it('parse5 range `<p>` включает `\\n`, elementEnd — нет', () => {
    const p = parse(UNCLOSED_P).allElements.find((el) => el.id === 'p-1')!;
    expect(p.endTag).toBeUndefined();
    expect(UNCLOSED_P.slice(p.range.start, p.range.end)).toBe('<p data-id="p-1">Текст\n');
    expect(UNCLOSED_P.slice(elementEnd(UNCLOSED_P, p))).toBe('\n<h2 data-id="h-1">T</h2>\n');
  });

  it('replaceElement <p> без </p>: перевод строки перед h2 сохраняется', () => {
    const result = apply(UNCLOSED_P, [{ op: 'replaceElement', elementId: 'p-1', html: '<p data-id="p-1">Новый</p>' }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1">Новый</p>\n<h2 data-id="h-1">T</h2>\n`);
    roundTrip(UNCLOSED_P, result);
  });

  it('removeElement <p> без </p>: h2 остаётся на своей строке', () => {
    const result = apply(UNCLOSED_P, [{ op: 'removeElement', elementId: 'p-1' }]);
    expect(result.source).toBe(`${FREE}<h2 data-id="h-1">T</h2>\n`);
    roundTrip(UNCLOSED_P, result);
  });

  it('moveElement <p> без </p> после h2: хвостовой `\\n` не теряется и не дублируется', () => {
    const result = apply(UNCLOSED_P, [{ op: 'moveElement', elementId: 'p-1', afterId: 'h-1' }]);
    expect(result.source).toBe(`${FREE}<h2 data-id="h-1">T</h2>\n<p data-id="p-1">Текст\n`);
    roundTrip(UNCLOSED_P, result);
  });

  it('moveElement h2 перед unclosed <p>: блок h2 встаёт перед p, p сохраняет `\\n` перед `</...>`/EOF', () => {
    const result = apply(UNCLOSED_P, [{ op: 'moveElement', elementId: 'h-1', beforeId: 'p-1' }]);
    expect(result.source).toBe(`${FREE}<h2 data-id="h-1">T</h2>\n<p data-id="p-1">Текст\n`);
    roundTrip(UNCLOSED_P, result);
  });

  it('unclosed <p> как якорь вставки в слот: новый элемент встаёт перед следующим узлом, `\\n` сохранён', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<p data-slot="left" data-id="p-1">Текст\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;
    const result = apply(source, [
      { op: 'insertElement', slot: 'left', afterId: 'p-1', html: '<p data-slot="left" data-id="p-2">Второй</p>' },
    ]);
    expect(result.source).toBe(
      `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<p data-slot="left" data-id="p-1">Текст\n<p data-slot="left" data-id="p-2">Второй</p>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`,
    );
    roundTrip(source, result);
  });

  it('unclosed <p> в конце файла без `\\n`: replace не добавляет и не теряет символы', () => {
    const source = `${FREE}<h2 data-id="h-1">T</h2>\n<p data-id="p-1">Текст`;
    const result = apply(source, [{ op: 'replaceElement', elementId: 'p-1', html: '<p data-id="p-1">Новый</p>' }]);
    expect(result.source).toBe(`${FREE}<h2 data-id="h-1">T</h2>\n<p data-id="p-1">Новый</p>`);
    roundTrip(source, result);
  });

  it('unclosed <p> в конце файла: move сохраняет отсутствие финального `\\n`', () => {
    const source = `${FREE}<h2 data-id="h-1">T</h2>\n<p data-id="p-1">Текст`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'p-1', beforeId: 'h-1' }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1">Текст\n<h2 data-id="h-1">T</h2>\n`);
    roundTrip(source, result);
  });

  it('void/self-closing элементы не считаются unclosed: elementEnd = range.end', () => {
    const source = `${FREE}<img data-id="img-1" src="a.png">\n<br>\n`;
    const parsed = parse(source);
    const img = parsed.allElements.find((el) => el.id === 'img-1')!;
    expect(img.endTag).toBeUndefined();
    expect(elementEnd(source, img)).toBe(img.range.end);
    const result = apply(source, [{ op: 'replaceElement', elementId: 'img-1', html: '<img data-id="img-1" src="b.png">' }]);
    expect(result.source).toBe(`${FREE}<img data-id="img-1" src="b.png">\n<br>\n`);
  });
});

describe('B4 — незакрытые теги не ломают соседние операции', () => {
  it('setBox/setLocked на unclosed <p> в free работают по startTag', () => {
    const source = `${FREE}<p data-id="p-1">Текст\n<h2 data-id="h-1">T</h2>\n`;
    const boxed = apply(source, [{ op: 'setBox', elementId: 'p-1', box: { left: 1, top: 2, width: 3, height: 4 } }]);
    expect(boxed.source).toBe(
      `${FREE}<p data-id="p-1" data-locked="true" style="left: 1px; top: 2px; width: 3px; height: 4px">Текст\n<h2 data-id="h-1">T</h2>\n`,
    );
    roundTrip(source, boxed);
  });

  it('вложенный unclosed inline удаляется без хвостового `\\n`', () => {
    const source = `${FREE}<p data-id="p-1">a <strong data-id="s-1">b\n</p>\n`;
    const result = apply(source, [{ op: 'removeElement', elementId: 's-1' }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1">a \n</p>\n`);
    roundTrip(source, result);
  });

  it('block-op по unclosed <p>, за которым следующий <p> на той же строке, → E017 (compact)', () => {
    const source = `${FREE}<p data-id="p-1">Текст<p data-id="p-2">Ещё\n`;
    throwsWithCode(source, [{ op: 'removeElement', elementId: 'p-1' }], 'E017');
  });
});
