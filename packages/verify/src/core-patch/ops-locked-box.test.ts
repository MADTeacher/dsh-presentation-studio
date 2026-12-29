import { describe, expect, it } from 'vitest';

import { apply, throwsWithCode } from './helpers.js';
import { applyPatches } from '@prs/core';

const FREE_FM = `---\nid: t\nlayout: free\ntitle: T\n---\n`;
const BULLETS_FM = `---\nid: t\nlayout: bullets\ntitle: T\n---\n`;

const BOX = { left: 120, top: 240, width: 640, height: 360 };
const BOX_STYLE = `left: 120px; top: 240px; width: 640px; height: 360px`;

describe('setBox — ADR-04 «до/после» (criterion 2)', () => {
  const before = `${FREE_FM}<h2 data-id="h-1">Архитектура</h2>\n<img data-id="img-1" src="../assets/arch.svg" alt="Схема">\n<p data-id="p-1">Три слоя: ядро, плагин, дека.</p>\n`;
  const after = `${FREE_FM}<h2 data-id="h-1">Архитектура</h2>\n<img data-id="img-1" src="../assets/arch.svg" alt="Схема" data-locked="true" style="${BOX_STYLE}">\n<p data-id="p-1">Три слоя: ядро, плагин, дека.</p>\n`;

  it('first lock appends data-locked and style at the end of the opening tag, byte-for-byte', () => {
    const result = apply(before, [{ op: 'setBox', elementId: 'img-1', box: BOX }]);
    expect(result.source).toBe(after);
  });

  it('inverse restores the ADR-04 «до» source byte-for-byte', () => {
    const result = apply(before, [{ op: 'setBox', elementId: 'img-1', box: BOX }]);
    expect(result.inverse.length).toBe(1);
    expect(applyPatches(result.source, result.inverse)).toBe(before);
  });
});

describe('setBox — updates and preservation', () => {
  const free = `${FREE_FM}<img data-id="img-1" src="a.png">\n`;

  it('repeated setBox replaces the four numbers on place, other bytes unchanged', () => {
    const locked = apply(free, [{ op: 'setBox', elementId: 'img-1', box: BOX }]).source;
    const result = apply(locked, [{ op: 'setBox', elementId: 'img-1', box: { left: 8, top: 16, width: 800, height: 450 } }]);
    expect(result.source).toBe(`${FREE_FM}<img data-id="img-1" src="a.png" data-locked="true" style="left: 8px; top: 16px; width: 800px; height: 450px">\n`);
    expect(result.inverse.length).toBe(1);
  });

  it('keeps other inline properties in front, appends box props', () => {
    const source = `${FREE_FM}<img data-id="img-1" src="a.png" style="opacity: 0.5">\n`;
    const result = apply(source, [{ op: 'setBox', elementId: 'img-1', box: { left: 8, top: 16, width: 32, height: 64 } }]);
    expect(result.source).toBe(
      `${FREE_FM}<img data-id="img-1" src="a.png" style="opacity: 0.5; left: 8px; top: 16px; width: 32px; height: 64px" data-locked="true">\n`,
    );
  });

  it('flips an existing data-locked="false" to "true"', () => {
    const source = `${FREE_FM}<p data-id="p-1" data-locked="false">x</p>\n`;
    const result = apply(source, [{ op: 'setBox', elementId: 'p-1', box: { left: 0, top: 0, width: 100, height: 50 } }]);
    expect(result.source).toBe(`${FREE_FM}<p data-id="p-1" data-locked="true" style="left: 0px; top: 0px; width: 100px; height: 50px">x</p>\n`);
  });

  it('outside free throws E013; fractional box values throw E014', () => {
    const source = `${BULLETS_FM}<p data-id="p-1">x</p>\n`;
    throwsWithCode(source, [{ op: 'setBox', elementId: 'p-1', box: BOX }], 'E013');
    throwsWithCode(free, [{ op: 'setBox', elementId: 'img-1', box: { left: 1.5, top: 0, width: 10, height: 10 } }], 'E014');
  });

  it('unknown elementId throws E012', () => {
    throwsWithCode(free, [{ op: 'setBox', elementId: 'ghost', box: BOX }], 'E012');
  });
});

describe('setLocked — add/remove data-locked and box properties', () => {
  const free = `${FREE_FM}<p data-id="p-1">Текст</p>\n`;

  it('setLocked true adds data-locked="true" only', () => {
    const result = apply(free, [{ op: 'setLocked', elementId: 'p-1', locked: true }]);
    expect(result.source).toBe(`${FREE_FM}<p data-id="p-1" data-locked="true">Текст</p>\n`);
  });

  it('setLocked true on already-true is a no-op', () => {
    const locked = apply(free, [{ op: 'setLocked', elementId: 'p-1', locked: true }]).source;
    const result = apply(locked, [{ op: 'setLocked', elementId: 'p-1', locked: true }]);
    expect(result.changed).toBe(false);
    expect(result.inverse).toEqual([]);
  });

  it('setLocked false removes data-locked and box props, keeps other style props', () => {
    const locked = apply(`${FREE_FM}<p data-id="p-1" style="color: red">Текст</p>\n`, [
      { op: 'setBox', elementId: 'p-1', box: { left: 8, top: 16, width: 32, height: 64 } },
    ]).source;
    const result = apply(locked, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE_FM}<p data-id="p-1" style="color: red">Текст</p>\n`);
  });

  it('setLocked false removes an all-box style attribute entirely', () => {
    const source = `${FREE_FM}<p data-id="p-1" data-locked="true" style="${BOX_STYLE}">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE_FM}<p data-id="p-1">x</p>\n`);
  });

  it('outside free throws E013 for both directions', () => {
    const source = `${BULLETS_FM}<p data-id="p-1">x</p>\n`;
    throwsWithCode(source, [{ op: 'setLocked', elementId: 'p-1', locked: true }], 'E013');
    throwsWithCode(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }], 'E013');
  });

  it('unknown elementId throws E012', () => {
    throwsWithCode(free, [{ op: 'setLocked', elementId: 'ghost', locked: true }], 'E012');
  });
});
