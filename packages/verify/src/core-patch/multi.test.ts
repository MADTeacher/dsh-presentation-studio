import { describe, expect, it } from 'vitest';

import { applyPatches, type Op } from '@prs/core';

import { apply, fm, throwsWithCode } from './helpers.js';

const BULLETS = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;

describe('several ops in one applyOps (criterion 1)', () => {
  it('front matter + body ops compose into one exact source', () => {
    const result = apply(BULLETS, [
      { op: 'setFrontMatter', key: 'transition', value: 'fade' },
      { op: 'replaceElement', elementId: 'n2', html: '<li data-id="n2">Второй</li>' },
      { op: 'setSlot', elementId: 'list-1', slot: 'points' },
    ]);
    expect(result.source).toBe(
      `---\nid: t\nlayout: bullets\ntitle: Доклад\ntransition: fade\n---\n<ul data-slot="points" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Второй</li>\n</ul>\n`,
    );
    expect(result.changed).toBe(true);
  });

  it('ranges are recomputed after each op (re-parse between ops)', () => {
    const result = apply(BULLETS, [
      { op: 'insertElement', slot: 'bullets', html: '<li data-id="n0">Ноль</li>' },
      { op: 'replaceElement', elementId: 'n2', html: '<li data-id="n2">Второй</li>' },
    ]);
    expect(result.source).toBe(
      `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Второй</li>\n  <li data-id="n0">Ноль</li>\n</ul>\n`,
    );
  });

  it('patches apply from the larger start to the smaller: two disjoint insertions both land', () => {
    const source = `${fm('free')}<p data-id="p-1">AB</p>\n<p data-id="p-2">CD</p>\n`;
    const start1 = source.indexOf('B');
    const start2 = source.indexOf('D');
    expect(start2).toBeGreaterThan(start1);
    const result = apply(source, [
      { op: 'replaceRange', start: start1, end: start1 + 1, text: 'X' },
      { op: 'replaceRange', start: start2, end: start2 + 1, text: 'Y' },
    ]);
    expect(result.source).toBe(`${fm('free')}<p data-id="p-1">AX</p>\n<p data-id="p-2">CY</p>\n`);
  });

  it('overlapping scenario: replaceElement then attribute op on the new content', () => {
    const source = `${fm('two-col')}<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n`;
    const result = apply(source, [
      { op: 'replaceElement', elementId: 'box-1', html: '<div data-slot="left" data-id="box-1">\n  <p data-id="p-9">Новый</p>\n</div>' },
      { op: 'setSlot', elementId: 'p-9', slot: 'extra' },
    ]);
    expect(result.source).toBe(`${fm('two-col')}<div data-slot="left" data-id="box-1">\n  <p data-id="p-9" data-slot="extra">Новый</p>\n</div>\n`);
  });

  it('op error in the middle throws and leaves the file unpatched (no partial result returned)', () => {
    throwsWithCode(BULLETS, [
      { op: 'setFrontMatter', key: 'transition', value: 'fade' },
      { op: 'removeElement', elementId: 'ghost' },
    ], 'E012');
  });
});

describe('P2 — patches grouped per op (T1.1e)', () => {
  const insertOp: Op = { op: 'insertElement', slot: 'bullets', afterId: 'n1', html: '<li data-id="n3">Три</li>' };
  const replaceOp: Op = { op: 'replaceElement', elementId: 'n2', html: '<li data-id="n2">Второй</li>' };

  it('каждая изменившая исходник op — группа { op, patches }; координаты — снапшот перед этой op', () => {
    const result = apply(BULLETS, [insertOp, replaceOp]);
    expect(result.patches).toHaveLength(2);
    expect(result.patches.map((group) => group.op)).toEqual([insertOp, replaceOp]);
    const afterInsert = apply(BULLETS, [insertOp]).source;
    // Группа 1 — координаты исходного BULLETS: вставка строкой перед n2 (начало строки n2).
    const n2Line = BULLETS.indexOf('  <li data-id="n2">Два</li>');
    expect(result.patches[0]!.patches).toEqual([{ start: n2Line, end: n2Line, text: '  <li data-id="n3">Три</li>\n' }]);
    // Группа 2 — координаты уже после вставки: смещение сдвинуто на длину вставленного текста.
    expect(result.patches[1]!.patches).toHaveLength(1);
    expect(result.patches[1]!.patches[0]!.start).toBe(afterInsert.indexOf('<li data-id="n2">Два</li>'));
    expect(result.patches[1]!.patches[0]!.end).toBe(afterInsert.indexOf('<li data-id="n2">Два</li>') + '<li data-id="n2">Два</li>'.length);
    expect(result.patches[1]!.patches[0]!.text).toBe('<li data-id="n2">Второй</li>');
    expect(result.patches[1]!.patches[0]!.start).toBeGreaterThan(n2Line);
    // Токен n2 сдвинулся ровно на длину вставленного текста (n2Line — начало строки, сам тег — на 2 пробела правее).
    expect(result.patches[1]!.patches[0]!.start - BULLETS.indexOf('<li data-id="n2">Два</li>')).toBe(result.patches[0]!.patches[0]!.text.length);
    expect(applyPatches(result.source, result.inverse)).toBe(BULLETS);
  });

  it('redo батча = повтор ops: тот же source, те же patches и inverse', () => {
    const ops: Op[] = [insertOp, replaceOp, { op: 'setFrontMatter', key: 'title', value: 'Новый' }];
    const first = apply(BULLETS, ops);
    const redo = apply(BULLETS, ops);
    expect(redo.source).toBe(first.source);
    expect(redo.patches).toEqual(first.patches);
    expect(redo.inverse).toEqual(first.inverse);
    expect(redo.changed).toBe(true);
  });

  it('no-op op не даёт группу: move на то же место + replace → одна группа (replace)', () => {
    const noopMove: Op = { op: 'moveElement', elementId: 'n1', beforeId: 'n2' };
    const result = apply(BULLETS, [noopMove, replaceOp]);
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]!.op).toEqual(replaceOp);
    expect(result.patches[0]!.patches[0]!.start).toBe(BULLETS.indexOf('<li data-id="n2">Два</li>'));
  });

  it('все op — no-op: patches [], inverse [], changed=false', () => {
    const result = apply(BULLETS, [
      { op: 'moveElement', elementId: 'n1', beforeId: 'n2' },
      { op: 'replaceElement', elementId: 'n2', html: '<li data-id="n2">Два</li>' },
    ]);
    expect(result.changed).toBe(false);
    expect(result.patches).toEqual([]);
    expect(result.inverse).toEqual([]);
    expect(result.source).toBe(BULLETS);
  });

  it('пересекающиеся патчи → E018 (applyPatches); смежные диапазоны допустимы', () => {
    expect(() => applyPatches('abcdefgh', [
      { start: 2, end: 6, text: 'X' },
      { start: 5, end: 8, text: 'Y' },
    ])).toThrowError(expect.objectContaining({ code: 'E018' }));
    expect(() => applyPatches('abcdefgh', [
      { start: 2, end: 5, text: 'X' },
      { start: 2, end: 5, text: 'Y' },
    ])).toThrowError(expect.objectContaining({ code: 'E018' }));
    expect(applyPatches('abcdefgh', [
      { start: 2, end: 4, text: 'X' },
      { start: 4, end: 6, text: 'Y' },
    ])).toBe('abXYgh');
    // Пересечение после сжимающего патча — всё ещё E018, а не ложный E015 по уменьшившейся длине.
    expect(() => applyPatches('0123456789abcdefghij', [
      { start: 10, end: 20, text: '' },
      { start: 5, end: 15, text: 'X' },
    ])).toThrowError(expect.objectContaining({ code: 'E018' }));
    // Настоящий выход за длину исходника — E015.
    expect(() => applyPatches('abc', [{ start: 2, end: 5, text: '' }])).toThrowError(expect.objectContaining({ code: 'E015' }));
  });
});
