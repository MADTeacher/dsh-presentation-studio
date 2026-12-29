import { describe, expect, it } from 'vitest';

import {
  applyPatches,
  getLayout,
  parseSlide,
  slotElements,
  slideFromParsed,
  validateSlide,
} from '@prs/core';

import { apply, fm, locOf, parse, throwsWithCode } from './helpers.js';

const TWO_COL = fm('two-col');
const BULLETS = fm();
const FREE = fm('free');

const TWO_COL_SOURCE = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;

function issuesOf(source: string): ReturnType<typeof validateSlide> {
  const parsed = parseSlide(source, { file: 'slides/03-t.html' });
  return validateSlide(slideFromParsed(parsed, { index: 0, file: parsed.file }), 'two-col');
}

describe('B3/M1 — якоря moveElement: membership через slotElements(target)', () => {
  it('вложенный потомок как якорь (с slot) → E016 в позиции якоря', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3 data-id="h-9">П</h3>\n</div>\n`;
    const error = throwsWithCode(source, [{ op: 'moveElement', elementId: 'box-1', slot: 'right', beforeId: 'h-9' }], 'E016');
    expect({ line: error.line, column: error.column }).toEqual(locOf(source, '<h3 data-id="h-9">'));
    expect(error.message).toContain('h-9');
    expect(error.message).toContain('right');
  });

  it('вложенный потомок как якорь (без slot) → E016, а не перемещение в чужой слот', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3 data-id="h-9">Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;
    const error = throwsWithCode(source, [{ op: 'moveElement', elementId: 'box-1', afterId: 'h-9' }], 'E016');
    expect({ line: error.line, column: error.column }).toEqual(locOf(source, '<h3 data-id="h-9">'));
    expect(error.message).toContain('left');
  });

  it('без slot: якорь из чужого слота → E016 (якорь обязан быть членом текущего слота)', () => {
    const error = throwsWithCode(TWO_COL_SOURCE, [{ op: 'moveElement', elementId: 'box-1', afterId: 'box-2' }], 'E016');
    expect({ line: error.line, column: error.column }).toEqual(locOf(TWO_COL_SOURCE, '<div data-slot="right" data-id="box-2">'));
    expect(error.message).toContain('box-2');
    expect(error.message).toContain('left');
  });

  it('явный slot: якорь из другого слота → E016', () => {
    throwsWithCode(TWO_COL_SOURCE, [{ op: 'moveElement', elementId: 'box-1', slot: 'right', afterId: 'h-1' }], 'E016');
  });

  it('li: без slot якорь из чужого списка → E016; с slot другого списка → E017', () => {
    const source = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ul>\n<ul data-slot="other" data-id="list-2">\n  <li data-id="m1">Раз</li>\n</ul>\n`;
    const error = throwsWithCode(source, [{ op: 'moveElement', elementId: 'n1', afterId: 'm1' }], 'E016');
    expect({ line: error.line, column: error.column }).toEqual(locOf(source, '<li data-id="m1">'));
    throwsWithCode(source, [{ op: 'moveElement', elementId: 'n1', slot: 'other', afterId: 'm1' }], 'E017');
    // ни один из отказов не меняет исходник
    expect(parse(source).allElements.find((el) => el.id === 'n1')?.slot).toBeUndefined();
  });

  it('якорь = контейнер списка для его <li> → E016 (list-1 не член slotElements("bullets"))', () => {
    const source = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;
    throwsWithCode(source, [{ op: 'moveElement', elementId: 'n1', afterId: 'list-1' }], 'E016');
  });

  it('контейнер ul внутри собственного слота → E017 (перемещайте li), а не порча вложенности', () => {
    const source = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;
    const error = throwsWithCode(source, [{ op: 'moveElement', elementId: 'list-1', beforeId: 'n2' }], 'E017');
    expect(error.message).toContain('контейнер');
    expect({ line: error.line, column: error.column }).toEqual(locOf(source, '<ul data-slot="bullets"'));
  });

  it('M1: li с явным slot === parentSlotOf не получает data-slot; данные и inverse точны', () => {
    const source = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'n1', slot: 'bullets', afterId: 'n2' }]);
    expect(result.source).toBe(`${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n2">Два</li>\n  <li data-id="n1">Один</li>\n</ul>\n`);
    expect(result.source).not.toContain('data-slot="bullets" data-id="n1"');
    const moved = parse(result.source).allElements.find((el) => el.id === 'n1')!;
    expect(moved.slot).toBeUndefined();
    expect(moved.attributes['data-slot']).toBeUndefined();
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('M1: li без атрибута data-slot перемещается inside list без появления data-slot', () => {
    const source = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'n1', afterId: 'n2' }]);
    expect(result.source).toBe(`${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n2">Два</li>\n  <li data-id="n1">Один</li>\n</ul>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('moveElement между слотами beforeId: data-slot переписан, блок встал перед якорем', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n<div data-slot="left" data-id="box-3">\n  <h3>Х</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'box-3', slot: 'right', beforeId: 'box-2' }]);
    expect(result.source).toBe(
      `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-3">\n  <h3>Х</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('moveElement без slot внутри плоского слота: якорь — другой элемент того же слота', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n<div data-slot="left" data-id="box-3">\n  <h3>Х</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'box-3', beforeId: 'box-1' }]);
    expect(result.source).toBe(
      `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-3">\n  <h3>Х</h3>\n</div>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});

describe('M2 — пустой контейнерный слот ul/ol', () => {
  const EMPTY_UL = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n</ul>\n`;

  it('slotElements для пустого контейнера → [], для непустого → li, для flat two-col → сами элементы', () => {
    expect(slotElements(parse(EMPTY_UL), 'bullets')).toEqual([]);
    const full = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;
    expect(slotElements(parse(full), 'bullets').map((el) => el.id)).toEqual(['n1', 'n2']);
    expect(slotElements(parse(TWO_COL_SOURCE), 'left').map((el) => el.id)).toEqual(['box-1']);
    expect(slotElements(parse(TWO_COL_SOURCE), 'right').map((el) => el.id)).toEqual(['box-2']);
    expect(slotElements(parse(TWO_COL_SOURCE), 'nope')).toEqual([]);
  });

  it('insertElement в пустой ul: li перед `</ul>` с отступом на 2 пробела глубже закрывающего тега', () => {
    const result = apply(EMPTY_UL, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n1">Один</li>' }]);
    expect(result.source).toBe(`${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ul>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(EMPTY_UL);
    const parsed = parse(result.source);
    expect(slotElements(parsed, 'bullets').map((el) => el.id)).toEqual(['n1']);
  });

  it('после удаления всех li insertElement вставляет перед `</ul>`, а не после него', () => {
    const source = `${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ul>\n`;
    const result = apply(source, [
      { op: 'removeElement', elementId: 'n1' },
      { op: 'insertElement', slot: 'bullets', html: '<li data-id="n2">Два</li>' },
    ]);
    expect(result.source).toBe(`${BULLETS}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n2">Два</li>\n</ul>\n`);
    expect(result.patches).toHaveLength(2);
    expect(result.patches[1]!.op.op).toBe('insertElement');
    expect(result.patches[1]!.patches[0]!.text).toBe('  <li data-id="n2">Два</li>\n');
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('пустой ul с закрывающим тегом на той же строке: inline-вставка перед `</ul>`', () => {
    const source = `${BULLETS}<ul data-slot="bullets" data-id="list-1"></ul>\n`;
    const result = apply(source, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n1">Один</li>' }]);
    expect(result.source).toBe(`${BULLETS}<ul data-slot="bullets" data-id="list-1"><li data-id="n1">Один</li></ul>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('пустой <ol> обрабатывается так же, как <ul>', () => {
    const source = `${BULLETS}<ol data-slot="bullets" data-id="list-1">\n</ol>\n`;
    const result = apply(source, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n1">Один</li>' }]);
    expect(result.source).toBe(`${BULLETS}<ol data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ol>\n`);
    expect(slotElements(parse(result.source), 'bullets').map((el) => el.id)).toEqual(['n1']);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});

describe('insertElement в пустой плоский слот: контекст раскладки', () => {
  const NO_LEFT = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;
  const NEW_LEFT = '<div data-slot="left" data-id="box-9">\n  <h3>Л</h3>\n</div>';
  const APPENDED = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n<div data-slot="left" data-id="box-9">\n  <h3>Л</h3>\n</div>\n`;

  it('layout id: пустой слот left объявлен в two-col → вставка в конец тела', () => {
    const result = apply(NO_LEFT, [{ op: 'insertElement', slot: 'left', html: NEW_LEFT }], { layout: 'two-col' });
    expect(result.source).toBe(APPENDED);
    expect(applyPatches(result.source, result.inverse)).toBe(NO_LEFT);
  });

  it('layout как LayoutDef (getLayout) работает так же', () => {
    const result = apply(NO_LEFT, [{ op: 'insertElement', slot: 'left', html: NEW_LEFT }], { layout: getLayout('two-col')! });
    expect(result.source).toBe(APPENDED);
  });

  it('без контекста раскладки пустой плоский слот → E016 (как раньше)', () => {
    throwsWithCode(NO_LEFT, [{ op: 'insertElement', slot: 'left', html: NEW_LEFT }], 'E016');
  });

  it('слот, не объявленный в раскладке, → E016 даже если элементы с таким data-slot есть', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="extra" data-id="box-9">\n  <h3>Л</h3>\n</div>\n`;
    const error = throwsWithCode(source, [{ op: 'insertElement', slot: 'extra', html: NEW_LEFT }], 'E016', { layout: 'two-col' });
    expect(error.message).toContain('не объявлен');
    expect(error.message).toContain('extra');
  });

  it('free не имеет слотов: insertElement с контекстом free → E016', () => {
    const source = `${FREE}<h2 data-id="h-1">T</h2>\n`;
    throwsWithCode(source, [{ op: 'insertElement', slot: 'left', html: NEW_LEFT }], 'E016', { layout: 'free' });
  });

  it('вставка в пустой слот идёт перед `<style>` (байт-в-байт)', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n<style>.a { color: red; }</style>\n`;
    const result = apply(source, [{ op: 'insertElement', slot: 'left', html: NEW_LEFT }], { layout: 'two-col' });
    expect(result.source).toBe(
      `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n<div data-slot="left" data-id="box-9">\n  <h3>Л</h3>\n</div>\n<style>.a { color: red; }</style>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('free-слайд с <style>: слот из переданного контекста вставляется в конец тела перед <style>', () => {
    const source = `${FREE}<h2 data-id="h-1">T</h2>\n<style>.a { color: red; }</style>\n`;
    const result = apply(source, [{ op: 'insertElement', slot: 'extra', html: '<p data-id="p-9">x</p>' }], {
      layout: { id: 'free-with-extra', slots: [{ id: 'extra' }] },
    });
    expect(result.source).toBe(
      `${FREE}<h2 data-id="h-1">T</h2>\n<p data-id="p-9">x</p>\n<style>.a { color: red; }</style>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('после вставки в пустой слот two-col проходит validateSlide без ошибок', () => {
    const inserted = apply(NO_LEFT, [{ op: 'insertElement', slot: 'left', html: NEW_LEFT }], { layout: 'two-col' });
    expect(issuesOf(inserted.source)).toEqual([]);
  });
});

describe('Критерий 3 — пример ADR-04 §1 «до» и перенос box-3 в right', () => {
  const ADR_BEFORE = `${TWO_COL}<h2 data-slot="title" data-id="h-1">Сравнение подходов</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n<div data-slot="left" data-id="box-3">\n  <h3>Хеш</h3>\n</div>\n`;
  const ADR_AFTER = `${TWO_COL}<h2 data-slot="title" data-id="h-1">Сравнение подходов</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n<div data-slot="right" data-id="box-3">\n  <h3>Хеш</h3>\n</div>\n`;

  it('two-col.left/right — multiple: true без max; «до» с двумя left проходит validateSlide', () => {
    const twoCol = getLayout('two-col')!;
    expect(twoCol.slots.find((slot) => slot.id === 'left')).toMatchObject({ multiple: true });
    expect(twoCol.slots.find((slot) => slot.id === 'right')).toMatchObject({ multiple: true });
    expect(twoCol.slots.find((slot) => slot.id === 'left')?.max).toBeUndefined();
    expect(issuesOf(ADR_BEFORE)).toEqual([]);
  });

  it('moveElement box-3 → right afterId box-2 даёт ровно пример «после» ADR-04', () => {
    const result = apply(ADR_BEFORE, [{ op: 'moveElement', elementId: 'box-3', slot: 'right', afterId: 'box-2' }]);
    expect(result.source).toBe(ADR_AFTER);
    expect(applyPatches(result.source, result.inverse)).toBe(ADR_BEFORE);
  });

  it('после переноса validateSlide → 0 ошибок; applyOps с validateSlide и layout → ok:true', () => {
    expect(issuesOf(ADR_AFTER)).toEqual([]);
    const result = apply(ADR_BEFORE, [{ op: 'moveElement', elementId: 'box-3', slot: 'right', afterId: 'box-2' }], {
      layout: 'two-col',
      validate: (parsed) => validateSlide(slideFromParsed(parsed, { index: 0, file: parsed.file }), 'two-col'),
    });
    expect(result.ok).toBe(true);
    expect(result.source).toBe(ADR_AFTER);
  });
});

describe('P2 — значения атрибутов и valueless-атрибуты', () => {
  const FREE_SRC = `${FREE}<p data-id="p-1">x</p>\n`;

  it.each(["a'b", 'a&b', 'a<b', 'a"b', 'a\\b', 'a\nb'])('setSlot с %j → E014, исходник не меняется', (slot) => {
    const error = throwsWithCode(FREE_SRC, [{ op: 'setSlot', elementId: 'p-1', slot }], 'E014');
    expect(error.message).toContain('недопустимое значение слота');
    expect(parse(FREE_SRC).allElements.find((el) => el.id === 'p-1')?.slot).toBeUndefined();
  });

  it('moveElement с недопустимым значением slot → E014', () => {
    throwsWithCode(TWO_COL_SOURCE, [{ op: 'moveElement', elementId: 'box-1', slot: 'a&b', afterId: 'box-2' }], 'E014');
  });

  it('valueless `data-slot` переписывается целиком, а не в пустой диапазон значения', () => {
    const source = `${BULLETS}<div data-id="box-1" data-slot>\n  <h3>Л</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'setSlot', elementId: 'box-1', slot: 'left' }]);
    expect(result.source).toBe(`${BULLETS}<div data-id="box-1" data-slot="left">\n  <h3>Л</h3>\n</div>\n`);
    expect(parse(result.source).allElements.find((el) => el.id === 'box-1')?.slot).toBe('left');
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('moveElement между слотами с valueless `data-slot`: атрибут переписывается целиком в блоке', () => {
    const source = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n<div data-slot data-id="box-3">\n  <h3>Х</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'box-3', slot: 'right', afterId: 'box-2' }]);
    expect(result.source).toBe(
      `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n<div data-slot="right" data-id="box-3">\n  <h3>Х</h3>\n</div>\n`,
    );
    expect(parse(result.source).allElements.find((el) => el.id === 'box-3')?.slot).toBe('right');
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('одинарные кавычки существующего атрибута сохраняются при setSlot', () => {
    const source = `${BULLETS}<div data-id="box-1" data-slot='left'>\n  <h3>Л</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'setSlot', elementId: 'box-1', slot: 'right' }]);
    expect(result.source).toBe(`${BULLETS}<div data-id="box-1" data-slot='right'>\n  <h3>Л</h3>\n</div>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});

describe('T1.11 m3 — moveElement в пустой слот с layout-контекстом', () => {
  const NO_LEFT = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;
  const MOVED = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;

  it('layout id: пустой слот left объявлен в two-col → элемент переносится в конец тела (как insertElement), data-slot переписан, inverse точен', () => {
    const result = apply(NO_LEFT, [{ op: 'moveElement', elementId: 'box-2', slot: 'left' }], { layout: 'two-col' });
    expect(result.source).toBe(MOVED);
    expect(result.patches).toHaveLength(1);
    expect(applyPatches(result.source, result.inverse)).toBe(NO_LEFT);
  });

  it('layout как LayoutDef (getLayout) работает так же', () => {
    const result = apply(NO_LEFT, [{ op: 'moveElement', elementId: 'box-2', slot: 'left' }], { layout: getLayout('two-col')! });
    expect(result.source).toBe(MOVED);
  });

  it('без контекста раскладки пустой слот → E016 (как раньше), исходник не меняется', () => {
    throwsWithCode(NO_LEFT, [{ op: 'moveElement', elementId: 'box-2', slot: 'left' }], 'E016');
  });

  it('слот не объявлен в переданной раскладке → E016', () => {
    throwsWithCode(NO_LEFT, [{ op: 'moveElement', elementId: 'box-2', slot: 'left' }], 'E016', {
      layout: { id: 'only-title', slots: [{ id: 'title' }] },
    });
    throwsWithCode(NO_LEFT, [{ op: 'moveElement', elementId: 'box-2', slot: 'left' }], 'E016', { layout: 'free' });
  });

  it('вставка в пустой слот идёт в конец тела перед `<style>` (байт-в-байт)', () => {
    const source = `${NO_LEFT}<style>.a { color: red; }</style>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'box-2', slot: 'left' }], { layout: 'two-col' });
    expect(result.source).toBe(`${MOVED}<style>.a { color: red; }</style>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('слот, в котором уже есть элементы, работает как раньше: перенос в конец существующего слота', () => {
    const withLeft = `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;
    const result = apply(withLeft, [{ op: 'moveElement', elementId: 'box-2', slot: 'left' }], { layout: 'two-col' });
    expect(result.source).toBe(
      `${TWO_COL}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="left" data-id="box-2">\n  <h3>П</h3>\n</div>\n`,
    );
  });
});

describe('T1.11 m2 — пересечение патчей на вырожденном дереве → E017 nested-range', () => {
  it('moveElement верхнего шага с вложенным шагом того же слота (без validate) → E017 details.reason=nested-range, не внутренний E018', () => {
    const source = `${fm('steps')}<h2 data-slot="title" data-id="title">T</h2>\n<div data-slot="steps" data-id="step-1">\n  <div data-slot="steps" data-id="step-2"><p>Вложенный</p></div>\n</div>\n`;
    const error = throwsWithCode(source, [{ op: 'moveElement', elementId: 'step-1' }], 'E017');
    expect(error.details).toMatchObject({ reason: 'nested-range', op: 'moveElement' });
    expect(error.message).toContain('пересекаются');
    expect(error.file).toBe('slides/03-t.html');
    expect(error.line).toBeGreaterThan(0);
    expect(error.column).toBeGreaterThan(0);
    // The source is not modified: applyOps throws before returning any result.
    expect(parse(source).source).toBe(source);
  });
});
