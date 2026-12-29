import { describe, expect, it } from 'vitest';

import { applyPatches, inlineDecls } from '@prs/core';

import { apply, fm, throwsWithCode } from './helpers.js';

const FREE = fm('free');
const BOX = { left: 8, top: 16, width: 32, height: 64 };
const BOX_TEXT = 'left: 8px; top: 16px; width: 32px; height: 64px';

describe('M7 — inlineDecls: кавычки, скобки, комментарии', () => {
  it('url(\'data:…;…\') и content:\'a;b\' — по одной декларации', () => {
    const value = "background: url('data:image/svg+xml;base64,AAA'); content: 'a;b'";
    expect(inlineDecls(value)).toEqual([
      { prop: 'background', text: "background: url('data:image/svg+xml;base64,AAA')" },
      { prop: 'content', text: "content: 'a;b'" },
    ]);
  });

  it('url(data:…;…) без кавычек и вложенные скобки не режут декларацию', () => {
    const value = 'background-image: url(data:image/png;base64,AAA); transform: translate(calc(10px + 2px), 3px); color: red';
    expect(inlineDecls(value).map((decl) => decl.prop)).toEqual(['background-image', 'transform', 'color']);
    expect(inlineDecls(value)[0]!.text).toBe('background-image: url(data:image/png;base64,AAA)');
    expect(inlineDecls(value)[1]!.text).toBe('transform: translate(calc(10px + 2px), 3px)');
  });

  it('двойные кавычки, экранированная кавычка и двоеточие внутри строки', () => {
    expect(inlineDecls('content: "a;b:c"')).toEqual([{ prop: 'content', text: 'content: "a;b:c"' }]);
    expect(inlineDecls("content: 'a\\';b'")).toEqual([{ prop: 'content', text: "content: 'a\\';b'" }]);
    expect(inlineDecls('font-family: "A;B", sans-serif; color: red').map((decl) => decl.prop)).toEqual(['font-family', 'color']);
  });

  it('CSS-комментарии с `;` и `:` не создают деклараций', () => {
    expect(inlineDecls('color: red; /* ; top: 0 */ left: 1px').map((decl) => decl.prop)).toEqual(['color', 'left']);
  });

  it('пустое значение, одни пробелы и мусор без `:` → []', () => {
    expect(inlineDecls('')).toEqual([]);
    expect(inlineDecls('   ')).toEqual([]);
    expect(inlineDecls(';;;')).toEqual([]);
    expect(inlineDecls('color: red; ; top: 1px;')).toHaveLength(2);
  });

  it('имя свойства сравнивается без регистра, текст сохраняет написание', () => {
    const decls = inlineDecls('COLOR: Red; --prs-accent: #fff');
    expect(decls.map((decl) => decl.prop)).toEqual(['color', '--prs-accent']);
    expect(decls[0]!.text).toBe('COLOR: Red');
    expect(decls[1]!.text).toBe('--prs-accent: #fff');
  });
});

describe('M7 — setLocked false удаляет пустой/пробельный style даже без box-свойств', () => {
  it('style="" и data-locked="true" удаляются полностью', () => {
    const source = `${FREE}<p data-id="p-1" data-locked="true" style="">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('style="   " (только пробелы) удаляется, даже когда box-свойств нет', () => {
    const source = `${FREE}<p data-id="p-1" data-locked="true" style="   ">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('style="; ;" без деклараций удаляется; без data-locked остаётся только снятие style', () => {
    const source = `${FREE}<p data-id="p-1" style="; ;">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('valueless `style` (без значения) снимается целиком, без порчи тега', () => {
    const source = `${FREE}<p data-id="p-1" data-locked="true" style>x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('valueless `data-locked` снимается целиком, style сохраняется', () => {
    const source = `${FREE}<p data-id="p-1" data-locked style="color: red">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1" style="color: red">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('непустой style без box-свойств не трогается (no-op, changed=false)', () => {
    const source = `${FREE}<p data-id="p-1" style="opacity: 0.5">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.changed).toBe(false);
    expect(result.source).toBe(source);
    expect(result.patches).toEqual([]);
  });

  it('style с box-свойствами и не-box свойствами: остаются только не-box в исходном порядке', () => {
    const source = `${FREE}<p data-id="p-1" data-locked="true" style="opacity: 0.5; left: 8px; color: red; top: 16px; width: 32px; height: 64px">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1" style="opacity: 0.5; color: red">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});

describe('M7 — setBox/setLocked с url(data:…;…) и content:\'a;b\'', () => {
  it('setBox сохраняет декларации со скобками/кавычками впереди и дописывает box-свойства', () => {
    const source = `${FREE}<p data-id="p-1" style="background: url('data:image/svg+xml;base64,AAA'); content: 'a;b'">x</p>\n`;
    const result = apply(source, [{ op: 'setBox', elementId: 'p-1', box: BOX }]);
    expect(result.source).toBe(
      `${FREE}<p data-id="p-1" style="background: url('data:image/svg+xml;base64,AAA'); content: 'a;b'; ${BOX_TEXT}" data-locked="true">x</p>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('setLocked false снимает только box-свойства, оставляя url(data:…) и content:\'a;b\'', () => {
    const source = `${FREE}<p data-id="p-1" data-locked="true" style="background: url('data:image/svg+xml;base64,AAA'); content: 'a;b'; left: 8px; top: 16px; width: 32px; height: 64px">x</p>\n`;
    const result = apply(source, [{ op: 'setLocked', elementId: 'p-1', locked: false }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1" style="background: url('data:image/svg+xml;base64,AAA'); content: 'a;b'">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('setBox на valueless style переписывает атрибут целиком', () => {
    const source = `${FREE}<p data-id="p-1" style>x</p>\n`;
    const result = apply(source, [{ op: 'setBox', elementId: 'p-1', box: BOX }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1" style="${BOX_TEXT}" data-locked="true">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('setBox на существующем data-locked и пустом style="" заменяет значение style, не дублируя атрибут', () => {
    const source = `${FREE}<p data-id="p-1" data-locked="false" style="">x</p>\n`;
    const result = apply(source, [{ op: 'setBox', elementId: 'p-1', box: BOX }]);
    expect(result.source).toBe(`${FREE}<p data-id="p-1" data-locked="true" style="${BOX_TEXT}">x</p>\n`);
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('setBox с нецелыми/отрицательными значениями по-прежнему E014', () => {
    const source = `${FREE}<p data-id="p-1">x</p>\n`;
    throwsWithCode(source, [{ op: 'setBox', elementId: 'p-1', box: { left: -1, top: 0, width: 1, height: 1 } }], 'E014');
    throwsWithCode(source, [{ op: 'setBox', elementId: 'p-1', box: { left: 0, top: 0, width: 1.5, height: 1 } }], 'E014');
  });
});
