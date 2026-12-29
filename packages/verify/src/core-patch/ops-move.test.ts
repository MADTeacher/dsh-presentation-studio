import { describe, expect, it } from 'vitest';

import { apply, throwsWithCode } from './helpers.js';
import { applyPatches } from '@prs/core';

const BULLETS_FM = `---\nid: t\nlayout: bullets\ntitle: T\n---\n`;
const TWOCOL_FM = `---\nid: t\nlayout: two-col\ntitle: T\n---\n`;

describe('moveElement — ADR-04 «до/после» (criterion 2)', () => {
  const before = `${BULLETS_FM}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Инвариант: ответ в [lo, hi]</li>\n  <li data-id="n1b">Сложность O(log n)</li>\n  <li data-id="n1c">Память O(1)</li>\n</ul>\n`;
  const after = `${BULLETS_FM}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1b">Сложность O(log n)</li>\n  <li data-id="n1">Инвариант: ответ в [lo, hi]</li>\n  <li data-id="n1c">Память O(1)</li>\n</ul>\n`;

  it('inside the slot: block moved before beforeId, byte-for-byte per ADR-04', () => {
    const result = apply(before, [{ op: 'moveElement', elementId: 'n1b', beforeId: 'n1' }]);
    expect(result.source).toBe(after);
  });

  it('inverse restores the ADR-04 «до» source byte-for-byte', () => {
    const result = apply(before, [{ op: 'moveElement', elementId: 'n1b', beforeId: 'n1' }]);
    expect(result.inverse.length).toBeGreaterThan(0);
    expect(applyPatches(result.source, result.inverse)).toBe(before);
  });
});

describe('moveElement — ADR-04 between slots (criterion 2)', () => {
  const before = `${TWOCOL_FM}<h2 data-slot="title" data-id="h-1">Сравнение подходов</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n<div data-slot="left" data-id="box-3">\n  <h3>Хеш</h3>\n</div>\n`;
  const after = `${TWOCOL_FM}<h2 data-slot="title" data-id="h-1">Сравнение подходов</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n<div data-slot="right" data-id="box-3">\n  <h3>Хеш</h3>\n</div>\n`;

  it('block moved after afterId with data-slot rewritten, byte-for-byte per ADR-04', () => {
    const result = apply(before, [{ op: 'moveElement', elementId: 'box-3', slot: 'right', afterId: 'box-2' }]);
    expect(result.source).toBe(after);
  });

  it('two forward patches: block removal + insertion', () => {
    const result = apply(before, [{ op: 'moveElement', elementId: 'box-3', slot: 'right', afterId: 'box-2' }]);
    expect(result.patches).toHaveLength(1);
    expect(result.patches[0]!.op).toEqual({ op: 'moveElement', elementId: 'box-3', slot: 'right', afterId: 'box-2' });
    expect(result.patches[0]!.patches[0]).toEqual({
      start: before.indexOf('<div data-slot="left" data-id="box-3">'),
      end: before.length,
      text: '',
    });
    expect(result.patches[0]!.patches[1]!.text).toContain('data-slot="right" data-id="box-3"');
  });
});

describe('moveElement — constraints and other cases', () => {
  const bullets = `${BULLETS_FM}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n  <li data-id="n2">Два</li>\n  <li data-id="n3">Три</li>\n</ul>\n`;

  it('moves down: insert at the higher offset first, then remove', () => {
    const result = apply(bullets, [{ op: 'moveElement', elementId: 'n1', beforeId: 'n3' }]);
    expect(result.source).toBe(
      `${BULLETS_FM}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n2">Два</li>\n  <li data-id="n1">Один</li>\n  <li data-id="n3">Три</li>\n</ul>\n`,
    );
  });

  it('moves to the end of its slot without beforeId/afterId', () => {
    const result = apply(bullets, [{ op: 'moveElement', elementId: 'n1' }]);
    expect(result.source).toBe(
      `${BULLETS_FM}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n2">Два</li>\n  <li data-id="n3">Три</li>\n  <li data-id="n1">Один</li>\n</ul>\n`,
    );
  });

  it('moves a top-level element to another slot keeping inner lines', () => {
    const source = `${TWOCOL_FM}<div data-slot="left" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n`;
    const result = apply(source, [{ op: 'moveElement', elementId: 'box-1', slot: 'right' }]);
    expect(result.source).toBe(
      `${TWOCOL_FM}<div data-slot="right" data-id="box-2">\n  <h3>Список</h3>\n</div>\n<div data-slot="right" data-id="box-1">\n  <h3>Массив</h3>\n</div>\n`,
    );
  });

  it('li to another list throws E017', () => {
    const source = `${BULLETS_FM}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ul>\n<ul data-slot="other" data-id="list-2">\n  <li data-id="m1">Раз</li>\n</ul>\n`;
    throwsWithCode(source, [{ op: 'moveElement', elementId: 'n1', slot: 'other' }], 'E017');
  });

  it('nested non-li element throws E017', () => {
    const source = `${TWOCOL_FM}<div data-slot="right" data-id="box-2">\n  <h3 data-id="h-9">Список</h3>\n</div>\n`;
    throwsWithCode(source, [{ op: 'moveElement', elementId: 'h-9', afterId: 'box-2' }], 'E017');
  });

  it('self-anchor throws E014; both anchors throw E014', () => {
    throwsWithCode(bullets, [{ op: 'moveElement', elementId: 'n1', beforeId: 'n1' }], 'E014');
    throwsWithCode(bullets, [{ op: 'moveElement', elementId: 'n1', beforeId: 'n2', afterId: 'n3' }], 'E014');
  });

  it('unknown elementId throws E012', () => {
    throwsWithCode(bullets, [{ op: 'moveElement', elementId: 'ghost', beforeId: 'n2' }], 'E012');
  });

  it('moving to the same place is a no-op: changed=false, patches and inverse empty', () => {
    const same = apply(bullets, [{ op: 'moveElement', elementId: 'n1', beforeId: 'n2' }]);
    expect(same.source).toBe(bullets);
    expect(same.changed).toBe(false);
    // A move that leaves the source byte-for-byte identical yields no patches and no inverse.
    expect(same.patches).toEqual([]);
    expect(same.inverse).toEqual([]);
    expect(applyPatches(same.source, same.inverse)).toBe(bullets);
  });
});
