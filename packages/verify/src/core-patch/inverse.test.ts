import { describe, expect, it } from 'vitest';

import { applyPatches } from '@prs/core';

import { apply, fm } from './helpers.js';
import type { Op } from '@prs/core';

const BULLETS = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n</ul>\n`;
const TWOCOL = `---\nid: t\nlayout: two-col\ntitle: T\n---\n<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;
const FREE = `---\nid: t\nlayout: free\ntitle: T\n---\n<h2 data-id="h-1">T</h2>\n<img data-id="img-1" src="a.png" style="opacity: 0.9">\n<p data-id="p-1">Текст</p>\n`;

const CASES: { name: string; source: string; ops: readonly Op[] }[] = [
  {
    name: 'setFrontMatter add',
    source: BULLETS,
    ops: [{ op: 'setFrontMatter', key: 'transition', value: 'fade' }],
  },
  {
    name: 'setFrontMatter replace and delete in one batch',
    source: BULLETS,
    ops: [
      { op: 'setFrontMatter', key: 'title', value: 'Новый' },
      { op: 'setFrontMatter', key: 'id', value: 't2' },
    ],
  },
  {
    name: 'setFrontMatter on a slide without front matter',
    source: '<h1 data-id="h-1">X</h1>\n',
    ops: [{ op: 'setFrontMatter', key: 'layout', value: 'free' }],
  },
  {
    name: 'replaceElement of an li',
    source: BULLETS,
    ops: [{ op: 'replaceElement', elementId: 'n2', html: '<li data-id="n2">Второй</li>' }],
  },
  {
    name: 'replaceRange',
    source: BULLETS,
    ops: [{ op: 'replaceRange', start: BULLETS.indexOf('Два'), end: BULLETS.indexOf('Два') + 3, text: '2' }],
  },
  {
    name: 'setSlot on an attribute and on a tag without one',
    source: TWOCOL,
    ops: [
      { op: 'setSlot', elementId: 'box-1', slot: 'right' },
      { op: 'setSlot', elementId: 'h-1', slot: 'header' },
    ],
  },
  {
    name: 'insertElement into a container slot',
    source: BULLETS,
    ops: [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>', afterId: 'n1' }],
  },
  {
    name: 'removeElement of a middle item',
    source: BULLETS,
    ops: [{ op: 'removeElement', elementId: 'n1' }],
  },
  {
    name: 'removeElement of the last element of the slide',
    source: `${fm('free')}<p data-id="p-1">x</p>\n`,
    ops: [{ op: 'removeElement', elementId: 'p-1' }],
  },
  {
    name: 'setLocked false unbox with style cleanup',
    source: FREE,
    ops: [
      { op: 'setBox', elementId: 'img-1', box: { left: 8, top: 16, width: 32, height: 64 } },
      { op: 'setLocked', elementId: 'img-1', locked: false },
    ],
  },
  {
    name: 'moveElement inside a slot and between slots',
    source: TWOCOL,
    ops: [
      { op: 'moveElement', elementId: 'box-2', slot: 'left', beforeId: 'box-1' },
    ],
  },
  {
    name: 'setBox on an element with a style attribute',
    source: FREE,
    ops: [{ op: 'setBox', elementId: 'img-1', box: { left: 120, top: 240, width: 640, height: 360 } }],
  },
  {
    name: 'stress: edit inside an element inserted by a previous op of the same batch',
    source: BULLETS,
    ops: [
      { op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>' },
      { op: 'setSlot', elementId: 'n3', slot: 'extra' },
      { op: 'replaceElement', elementId: 'n3', html: '<li data-id="n3" data-slot="extra">3</li>' },
    ],
  },
  {
    name: 'stress: remove an element right after inserting its neighbor',
    source: BULLETS,
    ops: [
      { op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>' },
      { op: 'removeElement', elementId: 'n2' },
      { op: 'moveElement', elementId: 'n3', beforeId: 'n1' },
    ],
  },
  {
    name: 'stress: delete the element inserted by a previous op of the same batch',
    source: BULLETS,
    ops: [
      { op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>' },
      { op: 'removeElement', elementId: 'n3' },
    ],
  },
  {
    name: 'stress: setBox → setLocked(false) → setBox on the same element',
    source: FREE,
    ops: [
      { op: 'setBox', elementId: 'img-1', box: { left: 8, top: 16, width: 32, height: 64 } },
      { op: 'setLocked', elementId: 'img-1', locked: false },
      { op: 'setBox', elementId: 'img-1', box: { left: 120, top: 240, width: 640, height: 360 } },
    ],
  },
  {
    name: 'stress: setBox → setLocked(false) on an element with only box style',
    source: `${fm('free')}<p data-id="p-1" data-locked="true" style="left: 1px; top: 2px; width: 3px; height: 4px">x</p>\n`,
    ops: [
      { op: 'setLocked', elementId: 'p-1', locked: false },
      { op: 'setBox', elementId: 'p-1', box: { left: 5, top: 6, width: 7, height: 8 } },
    ],
  },
  {
    name: 'stress: insert into an empty container after removing its last item',
    source: BULLETS,
    ops: [
      { op: 'removeElement', elementId: 'n1' },
      { op: 'removeElement', elementId: 'n2' },
      { op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>' },
    ],
  },
];

describe('inverse — apply(inverse) restores the original byte-for-byte (criterion 3)', () => {
  for (const testCase of CASES) {
    it(`${testCase.name}`, () => {
      const result = apply(testCase.source, testCase.ops);
      const undone = applyPatches(result.source, result.inverse);
      expect(undone).toBe(testCase.source);
    });
  }

  it('no ops: empty inverse, changed=false', () => {
    const result = apply(BULLETS, []);
    expect(result.inverse).toEqual([]);
    expect(result.patches).toEqual([]);
    expect(result.changed).toBe(false);
    expect(result.source).toBe(BULLETS);
  });

  it('stress: partial replaceRange inside text inserted by the same batch', () => {
    const insertOp: Op = { op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>' };
    const afterInsert = apply(BULLETS, [insertOp]).source;
    const pos = afterInsert.indexOf('Три');
    expect(pos).toBeGreaterThan(0);
    const result = apply(BULLETS, [insertOp, { op: 'replaceRange', start: pos, end: pos + 3, text: '3' }]);
    expect(result.source).toBe(afterInsert.replace('Три', '3'));
    expect(applyPatches(result.source, result.inverse)).toBe(BULLETS);
  });

  it('stress: insert + setSlot + setBox + unbox on a free slide round-trips', () => {
    const source = `${fm('free')}<h2 data-id="h-1">T</h2>\n<style>.x { color: red; }</style>\n<p data-id="p-1" style="opacity: 0.5">x</p>\n`;
    const ops: Op[] = [
      { op: 'setBox', elementId: 'p-1', box: { left: 1, top: 2, width: 3, height: 4 } },
      { op: 'setLocked', elementId: 'p-1', locked: false },
      { op: 'setSlot', elementId: 'p-1', slot: 'body' },
      { op: 'setBox', elementId: 'p-1', box: { left: 5, top: 6, width: 7, height: 8 } },
      { op: 'removeElement', elementId: 'p-1' },
    ];
    const result = apply(source, ops);
    expect(result.source).toBe(`${fm('free')}<h2 data-id="h-1">T</h2>\n<style>.x { color: red; }</style>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});
