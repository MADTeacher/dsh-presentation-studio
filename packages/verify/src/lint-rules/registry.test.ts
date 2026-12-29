/**
 * Реестр правил T1.5b: id/severity по SPEC §7 (+ L016/L017, T7.4 — L018), `getRule`,
 * L005 с двумя порогами (warn/error) через `RuleViolation.severity`.
 */

import { describe, expect, it } from 'vitest';

import { RULE_IDS, allRules, getRule, getRules, runRules, type Issue } from '@prs/core';
import { EMPTY_MEASUREMENTS, SPEC_SEVERITIES, ctxFor, makeMeasurements } from './helpers';

describe('реестр правил lint', () => {
  it('allRules: 18 правил L001–L018 в порядке id, без дублей', () => {
    expect(allRules).toHaveLength(18);
    expect(allRules.map((rule) => rule.id)).toEqual([
      'L001', 'L002', 'L003', 'L004', 'L005', 'L006', 'L007', 'L008', 'L009',
      'L010', 'L011', 'L012', 'L013', 'L014', 'L015', 'L016', 'L017', 'L018',
    ]);
    expect(RULE_IDS).toEqual(allRules.map((rule) => rule.id));
    expect(new Set(RULE_IDS).size).toBe(18);
    for (const rule of allRules) {
      expect(rule.id).toMatch(/^L0\d\d$/);
      expect(typeof rule.run).toBe('function');
    }
  });

  it('таблица id → severity совпадает с SPEC §7 (+L016/L017/L018) посимвольно', () => {
    // Эталон — таблица SPEC §7 (L001–L015) + дополнение оркестратора: L016 warn, L017 warn + T7.4: L018 warn.
    // L005 — «warn/error»: два порога, см. тесты ниже.
    const expected: Record<string, string> = {
      L001: 'error', // Горизонтальное переполнение элемента (scrollWidth > clientWidth)
      L002: 'error', // Вертикальное переполнение
      L003: 'error', // Наложение прямоугольников элементов, не locked и не вложенных
      L004: 'warn', // Шрифт < --prs-size-small × 0.75 (18px в теме default)
      L005: 'warn/error', // Плотность текста: > 600 warn, > 900 error
      L006: 'error', // Пустой обязательный слот
      L007: 'warn', // Слайд без заголовка (кроме title, quote, image-focus)
      L008: 'warn', // Искажение пропорций картинки > 2%
      L009: 'warn', // Контраст текста < 4.5
      L010: 'error', // Таблица шире слота
      L011: 'warn', // Код длиннее лимита раскладки
      L012: 'error', // Запрещённый тег/атрибут (на этапе валидации)
      L013: 'error', // Элемент выходит за холст
      L014: 'warn', // Фрагменты вне steps/free
      L015: 'error', // Недопустимый theme/tokens.css
      L016: 'warn', // Превышен лимит раскладки (maxItems/таблица/symmetricLists)
      L017: 'warn', // Слишком много слов в пункте (bullets.maxWords)
      L018: 'warn', // Сырой LaTeX из-за currency-правила (v2): `$`+цифра … `$`+не-цифра или TeX-маркер между; суммы чисты
    };
    const actual = Object.fromEntries(allRules.map((rule) => [rule.id, rule.severity]));
    expect(actual).toEqual(expected);
    expect(SPEC_SEVERITIES).toEqual(expected);
    // «Посимаольно»: порядок ключей и значения совпадают с эталонной таблицей.
    expect(JSON.stringify(actual)).toBe(JSON.stringify(SPEC_SEVERITIES));
    expect(Object.keys(actual)).toEqual(Object.keys(expected));
    expect(Object.keys(expected)).toHaveLength(18);
  });

  it('getRule возвращает то же правило; неизвестный id → undefined; getRules сохраняет порядок', () => {
    for (const rule of allRules) expect(getRule(rule.id)).toBe(rule);
    expect(getRule('L999')).toBeUndefined();
    expect(getRule('l001')).toBeUndefined();
    expect(getRule('')).toBeUndefined();
    expect(getRules(['L013', 'L001', 'L999', 'L005']).map((rule) => rule.id)).toEqual(['L013', 'L001', 'L005']);
  });

  it('каждое правило на пустых измерениях возвращает массив (не бросает)', () => {
    for (const rule of allRules) {
      const result = rule.run(makeMeasurements(), ctxFor('bullets'));
      expect(Array.isArray(result), rule.id).toBe(true);
    }
    // Единственное срабатывание на пустом слайде bullets — L007 (нет заголовка).
    const issues = runRules(allRules, EMPTY_MEASUREMENTS, ctxFor('bullets'), 'empty');
    expect(issues.map((issue) => issue.rule)).toEqual(['L007']);
  });
});

describe('L005 — два порога (warn >600 / error >900) через override severity', () => {
  const l005 = getRule('L005');
  if (l005 === undefined) throw new Error('L005 не найден в реестре');
  const run = (textChars: number): Issue[] =>
    runRules([l005], makeMeasurements([{ id: 'text-root', textChars }]), ctxFor('two-col'), 'density');

  it('600 символов — молчит; 601 — warn', () => {
    expect(run(600)).toEqual([]);
    const issues = run(601);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L005', severity: 'warn', slideId: 'density' });
    expect(issues[0]?.metrics).toMatchObject({ textChars: 601, threshold: 600, severity: 'warn' });
    expect(issues[0]?.message).toContain('601');
    expect(issues[0]?.message).toContain('600');
    expect(issues[0]?.message).toMatch(/warn/);
    expect(issues[0]?.elementId).toBeUndefined();
  });

  it('900 символов — ещё warn; 901 — error', () => {
    const at900 = run(900);
    expect(at900).toHaveLength(1);
    expect(at900[0]).toMatchObject({ rule: 'L005', severity: 'warn' });
    expect(at900[0]?.metrics).toMatchObject({ threshold: 600, severity: 'warn' });

    const at901 = run(901);
    expect(at901).toHaveLength(1);
    expect(at901[0]).toMatchObject({ rule: 'L005', severity: 'error' });
    expect(at901[0]?.metrics).toMatchObject({ textChars: 901, threshold: 900, severity: 'error' });
    expect(at901[0]?.message).toContain('901');
    expect(at901[0]?.message).toContain('900');
    expect(at901[0]?.message).toMatch(/error/);
  });

  it('SLIDE-уровень: L005 не имеет elementId, но содержит число и id самого «тяжёлого» элемента', () => {
    const issues = runRules(
      [l005],
      makeMeasurements([
        { id: 'title', kind: 'heading', textChars: 10 },
        { id: 'heavy', kind: 'text', textChars: 700 },
      ]),
      ctxFor('two-col'),
      'density',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.elementId).toBeUndefined();
    expect(issues[0]?.message).toContain('«heavy»');
    expect(issues[0]?.metrics.topElement).toBe('heavy');
  });

  it('вложенные элементы не удваивают счёт: ul + li + отдельный p → 650, а не 1050', () => {
    const issues = runRules(
      [l005],
      makeMeasurements([
        { id: 'title', kind: 'heading', textChars: 10 },
        { id: 'bullets', kind: 'list', textChars: 400 },
        { id: 'b1', kind: 'list', textChars: 200, parentId: 'bullets' },
        { id: 'b2', kind: 'list', textChars: 200, parentId: 'bullets' },
        { id: 'extra', kind: 'text', textChars: 250 },
      ]),
      ctxFor('bullets'),
      'nested',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L005', severity: 'warn' });
    expect(issues[0]?.metrics.textChars).toBe(660);
    expect(issues[0]?.message).toContain('660');
    expect(issues[0]?.message).not.toContain('1060');
  });
});
