import { describe, expect, it } from 'vitest';

import { applyOps, parseSlide, slideFromParsed, validateSlide, type ApplyOptions, type Op } from '@prs/core';

import { fm, parse, throwsWithCode } from './helpers.js';

/**
 * Настоящий `validateSlide` T1.2 как `ApplyOptions.validate`: структурный тип
 * `{ code, file?, line?, column?, message }[]` принимает `ValidationIssue[]`.
 * Позиции ошибок относятся к кандидату (финальному перечитанному слайду).
 */
function realValidate(layout: string): NonNullable<ApplyOptions['validate']> {
  return (parsed) => validateSlide(slideFromParsed(parsed, { index: 0, file: parsed.file }), layout);
}

const BULLETS = `${fm()}<h2 data-slot="title" data-id="h-1">Заголовок</h2>\n<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ul>\n`;
const TWO_COL = `${fm('two-col')}<h2 data-slot="title" data-id="h-1">T</h2>\n<div data-slot="left" data-id="box-1">\n  <h3>Л</h3>\n</div>\n<div data-slot="right" data-id="box-2">\n  <h3>П</h3>\n</div>\n`;

describe('P2 — ApplyOptions.validate принимает настоящий validateSlide T1.2', () => {
  it('валидный insertElement (<li> в bullets) проходит validateSlide: ok:true, 0 ошибок', () => {
    const outcome = applyOps(parse(BULLETS), [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n2">Второй</li>' }], {
      layout: 'bullets',
      validate: realValidate('bullets'),
    });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.source).toContain('<li data-id="n2">Второй</li>');
    expect(realValidate('bullets')(parseSlide(outcome.source, { file: 'slides/03-t.html' }))).toEqual([]);
  });

  const INVALID_INSERT: Op[] = [
    { op: 'insertElement', slot: 'title', afterId: 'h-1', html: '<p data-slot="title" data-id="p-9">x</p>' },
  ];

  it('невалидный insertElement (<p data-slot="title">: kind text не подходит слоту heading) → откат, E019, E212 с позицией кандидата', () => {
    const outcome = applyOps(parse(BULLETS), INVALID_INSERT, { layout: 'bullets', validate: realValidate('bullets') });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('E019');
    expect(outcome.source).toBe(BULLETS);
    expect(outcome.changed).toBe(false);
    expect(outcome.patches).toEqual([]);
    expect(outcome.inverse).toEqual([]);
    expect(outcome.errors.length).toBeGreaterThan(0);
    // Кандидат: p вставлен строкой 7 перед <ul>; в исходнике на строке 7 — `<ul data-slot="bullets" …>`.
    for (const error of outcome.errors) expect(error.line, error.message).toBe(7);
    expect(BULLETS.split('\n')[6]).toBe('<ul data-slot="bullets" data-id="list-1">');
    const issue = outcome.errors.find((error) => error.message.includes('не подходит слоту'))!;
    expect(issue).toBeDefined();
    expect(issue.code).toBe('E212');
    // Позиция — начало атрибута data-slot (колонка 4: `<p `) вставленного <p>.
    expect({ line: issue.line, column: issue.column }).toEqual({ line: 7, column: 4 });
    expect(issue.message).toContain('не подходит слоту «title»');
    expect(issue.message).toContain('text');
    // Второй E212 — превышение multiple:false для title (тот же вставленный p).
    expect(outcome.errors.some((error) => error.code === 'E212' && error.message.includes('только один элемент'))).toBe(true);
  });

  it('ошибки валидатора возвращаются как есть (rule/severity/elementId доступны), source — исходный', () => {
    const outcome = applyOps(parse(BULLETS), INVALID_INSERT, {
      validate: realValidate('bullets'),
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    const issue = outcome.errors.find((error) => error.message.includes('не подходит слоту')) as {
      rule?: string;
      severity?: string;
      elementId?: string;
      file?: string;
    };
    expect(issue).toBeDefined();
    expect(issue.rule).toBe('L012');
    expect(issue.severity).toBe('error');
    expect(issue.elementId).toBe('p-9');
    expect(issue.file).toBe('slides/03-t.html');
  });

  it('moveElement, опустошающий обязательный слот right, отклоняется validateSlide → откат с E213', () => {
    const ops: Op[] = [{ op: 'moveElement', elementId: 'box-2', slot: 'left', afterId: 'box-1' }];
    const outcome = applyOps(parse(TWO_COL), ops, { layout: 'two-col', validate: realValidate('two-col') });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.code).toBe('E019');
    expect(outcome.source).toBe(TWO_COL);
    expect(outcome.inverse).toEqual([]);
    expect(outcome.patches).toEqual([]);
    expect(outcome.errors.map((error) => error.code)).toContain('E213');
    const empty = outcome.errors.find((error) => error.code === 'E213')!;
    expect(empty.message).toContain('right');
    // В откатанном исходнике box-2 всё ещё в right; в кандидате right пуст.
    const originalParsed = parseSlide(outcome.source, { file: 'slides/03-t.html' });
    expect(originalParsed.allElements.filter((el) => el.slot === 'right').map((el) => el.id)).toEqual(['box-2']);
  });

  it('валидатор получает финальный перечитанный слайд (одна проверка на весь батч)', () => {
    let calls = 0;
    let seenIds: (string | undefined)[] = [];
    const outcome = applyOps(
      parse(BULLETS),
      [
        { op: 'insertElement', slot: 'bullets', html: '<li data-id="n2">Два</li>' },
        { op: 'replaceElement', elementId: 'n1', html: '<li data-id="n1">Раз</li>' },
      ],
      {
        layout: 'bullets',
        validate: (parsed) => {
          calls += 1;
          seenIds = parsed.allElements.filter((el) => el.depth > 0).map((el) => el.id);
          return realValidate('bullets')(parsed);
        },
      },
    );
    expect(outcome.ok).toBe(true);
    expect(calls).toBe(1);
    expect(seenIds).toEqual(['n1', 'n2']);
  });

  it('без validate ошибка валидации не возникает: applyOps не валидирует сам', () => {
    const result = applyOps(parse(BULLETS), INVALID_INSERT, { layout: 'bullets' });
    expect(result.ok).toBe(true);
  });

  it('throwsWithCode helper по-прежнему видит ошибки op (E013 вне free для setLocked)', () => {
    throwsWithCode(BULLETS, [{ op: 'setLocked', elementId: 'h-1', locked: true }], 'E013');
  });
});
