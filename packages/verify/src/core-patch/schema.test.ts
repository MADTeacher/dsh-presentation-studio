import { describe, expect, it } from 'vitest';

import { SLIDE_PATCH_OPS_SCHEMA } from '@prs/core';

import { validAgainstSchema, validateSchema } from './schema-validate.js';

describe('SLIDE_PATCH_OPS_SCHEMA — JSON Schema (criterion 5)', () => {
  const valid: unknown[] = [
    { op: 'setFrontMatter', key: 'title', value: 'Доклад' },
    { op: 'setFrontMatter', key: 'transition' },
    { op: 'replaceElement', elementId: 'p-1', html: '<p data-id="p-1">x</p>' },
    { op: 'replaceRange', start: 10, end: 20, text: 'x' },
    { op: 'setSlot', elementId: 'p-1', slot: 'left' },
    { op: 'insertElement', slot: 'bullets', html: '<li data-id="n3">Три</li>', afterId: 'n2' },
    { op: 'removeElement', elementId: 'p-1' },
    { op: 'setLocked', elementId: 'p-1', locked: false },
    { op: 'moveElement', elementId: 'n1', beforeId: 'n2' },
    { op: 'moveElement', elementId: 'n1', slot: 'left', afterId: 'box-1' },
    { op: 'setBox', elementId: 'img-1', box: { left: 0, top: 0, width: 1920, height: 1080 } },
  ];

  it('a valid set of ops passes', () => {
    expect(validAgainstSchema(SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>, valid)).toBe(true);
  });

  it('setBox without height fails; non-integer and negative box values fail', () => {
    expect(validAgainstSchema(SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>, [
      { op: 'setBox', elementId: 'img-1', box: { left: 0, top: 0, width: 100 } },
    ])).toBe(false);
    expect(validAgainstSchema(SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>, [
      { op: 'setBox', elementId: 'img-1', box: { left: 0, top: 0, width: 1.5, height: 2 } },
    ])).toBe(false);
    expect(validAgainstSchema(SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>, [
      { op: 'setBox', elementId: 'img-1', box: { left: -1, top: 0, width: 1.5, height: 2 } },
    ])).toBe(false);
  });

  it('an unknown op fails; extra properties fail; bad elementId pattern fails', () => {
    const schema = SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>;
    expect(validAgainstSchema(schema, [{ op: 'shuffle', elementId: 'p-1' }])).toBe(false);
    expect(validAgainstSchema(schema, [{ op: 'removeElement', elementId: 'p-1', force: true }])).toBe(false);
    expect(validAgainstSchema(schema, [{ op: 'removeElement', elementId: 'Big Cat' }])).toBe(false);
  });

  it('moveElement with both beforeId and afterId fails', () => {
    expect(validAgainstSchema(SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>, [
      { op: 'moveElement', elementId: 'n1', beforeId: 'n2', afterId: 'n3' },
    ])).toBe(false);
  });

  it('the root is an array of ops: a bare object fails', () => {
    const errors = validateSchema(SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>, SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>, {
      op: 'removeElement',
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('массивный type у setFrontMatter.value проверяется: string/number/boolean проходят, null/array/object — нет', () => {
    const schema = SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>;
    for (const value of ['Доклад', 2026, true, false, 0]) {
      expect(validAgainstSchema(schema, [{ op: 'setFrontMatter', key: 'title', value }]), String(value)).toBe(true);
    }
    for (const value of [null, ['a'], { a: 1 }]) {
      const errors = validateSchema(schema, schema, [{ op: 'setFrontMatter', key: 'title', value }]);
      expect(errors.length, JSON.stringify(value)).toBeGreaterThan(0);
      expect(validAgainstSchema(schema, [{ op: 'setFrontMatter', key: 'title', value }]), JSON.stringify(value)).toBe(false);
    }
  });

  it('мини-валидатор понимает type-массив и вне схемы ops (регрессия helper)', () => {
    const schema = { type: ['string', 'number'] };
    expect(validateSchema(schema, schema, 'x')).toEqual([]);
    expect(validateSchema(schema, schema, 5)).toEqual([]);
    expect(validateSchema(schema, schema, true).length).toBeGreaterThan(0);
    expect(validateSchema(schema, schema, null).length).toBeGreaterThan(0);
    expect(validateSchema(schema, schema, [])[0]).toContain('string | number');
  });

  it('неверный тип value не проходит и через oneOf (одна ветка setFrontMatter не матчится)', () => {
    const schema = SLIDE_PATCH_OPS_SCHEMA as unknown as Record<string, unknown>;
    const errors = validateSchema(schema, schema, [{ op: 'setFrontMatter', key: 'title', value: { nested: true } }]);
    expect(errors.some((error) => error.includes('oneOf'))).toBe(true);
    expect(validAgainstSchema(schema, [{ op: 'setFrontMatter', key: 'notes', value: ['a', 'b'] }])).toBe(false);
  });
});
