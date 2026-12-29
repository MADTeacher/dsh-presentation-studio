import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  PresentationError,
  createEngine,
  lintSlide,
  runRules,
  sortIssues,
  summarize,
  type Issue,
  type Measurements,
  type Rule,
  type RuleContext,
} from '@prs/core';

import { SLIDE_DOCUMENT } from './fixture';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const ctx: RuleContext = {
  layout: 'bullets',
  constraints: { maxItems: 6 },
  tokens: { '--prs-size-small': '24px' },
};

/** Образцы правил (не L001–L015 — их делает T1.5b): проверяют контракт `Rule`. */
const overflowRule: Rule = {
  id: 'X001',
  severity: 'error',
  run: (m) =>
    m.elements
      .filter((e) => e.scrollWidth > e.clientWidth)
      .map((e) => ({
        elementId: e.id,
        message: `Элемент «${e.id}» переполнен по горизонтали: ${e.scrollWidth} > ${e.clientWidth}`,
        metrics: { scrollWidth: e.scrollWidth, clientWidth: e.clientWidth },
      })),
};
const smallFontRule: Rule = {
  id: 'X002',
  severity: 'warn',
  run: (m, c) =>
    m.elements
      .filter((e) => e.fontSize < parseFloat(c.tokens['--prs-size-small'] ?? '24') * 0.75)
      .map((e) => ({ elementId: e.id, message: `Мелкий шрифт: ${e.fontSize}px`, metrics: { fontSize: e.fontSize } })),
};
const slideRule: Rule = {
  id: 'X000',
  severity: 'warn',
  run: (m) =>
    m.elements.reduce((n, e) => n + e.textChars, 0) > 20
      ? [{ message: 'Много текста', metrics: { chars: m.elements.reduce((n, e) => n + e.textChars, 0) } }]
      : [],
};

const fakeMeasurements: Measurements = {
  canvas: { width: 1920, height: 1080 },
  fontsStatus: 'loaded',
  rootFound: true,
  elements: [
      { id: 'b', tagName: 'div', box: { left: 0, top: 0, width: 10, height: 10 }, scrollWidth: 20, clientWidth: 10, scrollHeight: 10, clientHeight: 10, fontSize: 32, textChars: 21, locked: false, slot: null, kind: 'other', fragment: null, parentId: null, color: '#000', backgroundColor: '#fff', objectFit: 'fill', complete: true, naturalWidth: 0, naturalHeight: 0 },
      { id: 'a', tagName: 'p', box: { left: 0, top: 0, width: 10, height: 10 }, scrollWidth: 10, clientWidth: 10, scrollHeight: 10, clientHeight: 10, fontSize: 10, textChars: 0, locked: false, slot: null, kind: 'text', fragment: null, parentId: null, color: '#000', backgroundColor: '#fff', objectFit: 'fill', complete: true, naturalWidth: 0, naturalHeight: 0 },
      { id: 'c', tagName: 'p', box: { left: 0, top: 0, width: 10, height: 10 }, scrollWidth: 30, clientWidth: 10, scrollHeight: 10, clientHeight: 10, fontSize: 10, textChars: 0, locked: false, slot: null, kind: 'text', fragment: null, parentId: null, color: '#000', backgroundColor: '#fff', objectFit: 'fill', complete: true, naturalWidth: 0, naturalHeight: 0 },
  ],
};

describe('runRules / summarize (чистые функции)', () => {
  it('поля Issue по SPEC §7, severity и rule — из объекта правила', () => {
    const issues = runRules([overflowRule], fakeMeasurements, ctx, 's-01');
    expect(issues).toHaveLength(2);
    expect(issues[0]).toMatchObject({
      slideId: 's-01',
      elementId: 'b',
      rule: 'X001',
      severity: 'error',
      metrics: { scrollWidth: 20, clientWidth: 10 },
    });
    expect(issues[0]?.message).toBe('Элемент «b» переполнен по горизонтали: 20 > 10');
    expect(Object.keys(issues[0] as Issue).sort()).toEqual(
      ['elementId', 'message', 'metrics', 'rule', 'severity', 'slideId'].sort(),
    );
  });

  it('сортировка по rule, затем elementId (без elementId — первым)', () => {
    const sorted = runRules([overflowRule, smallFontRule, slideRule], fakeMeasurements, ctx, 's');
    expect(sorted.map((i) => [i.rule, i.elementId])).toEqual([
      ['X000', undefined],
      ['X001', 'b'],
      ['X001', 'c'],
      ['X002', 'a'],
      ['X002', 'c'],
    ]);
    expect(runRules([overflowRule, smallFontRule, slideRule], fakeMeasurements, ctx, 's')).toEqual(sorted);
  });

  it('sortIssues не мутирует вход', () => {
    const input: Issue[] = [
      { slideId: 's', rule: 'L002', severity: 'error', message: 'b', metrics: {} },
      { slideId: 's', rule: 'L001', severity: 'error', message: 'a', metrics: {} },
    ];
    const out = sortIssues(input);
    expect(out.map((i) => i.rule)).toEqual(['L001', 'L002']);
    expect(input.map((i) => i.rule)).toEqual(['L002', 'L001']);
  });

  it('summarize считает errors/warnings; severity из правила', () => {
    const issues = runRules([overflowRule, smallFontRule, slideRule], fakeMeasurements, ctx, 's');
    expect(summarize(issues)).toEqual({ errors: 2, warnings: 3 });
    expect(summarize([])).toEqual({ errors: 0, warnings: 0 });
  });

  it('правило без metrics получает {}', () => {
    const bare: Rule = { id: 'X9', severity: 'error', run: () => [{ message: 'x' }] };
    expect(runRules([bare], fakeMeasurements, ctx, 's')[0]?.metrics).toEqual({});
  });

  it('упавшее правило → PresentationError E101 с id правила в details', () => {
    const broken: Rule = {
      id: 'X8',
      severity: 'error',
      run: () => {
        throw new TypeError('boom');
      },
    };
    expect(() => runRules([broken], fakeMeasurements, ctx, 's')).toThrow(PresentationError);
    try {
      runRules([broken], fakeMeasurements, ctx, 's');
    } catch (error) {
      expect(error).toMatchObject({ code: 'E101', details: { rule: 'X8', slideId: 's' } });
      expect((error as PresentationError).cause).toBeInstanceOf(TypeError);
    }
  });
});

describe('lintSlide: движок + правила за один withPage', () => {
  let engine: ReturnType<typeof createEngine>;
  beforeAll(() => {
    engine = createEngine();
  });
  afterAll(async () => {
    await engine.close();
  });

  it('находит переполнения и мелкий шрифт на реальном слайде, один launch', async () => {
    const issues = await lintSlide(engine, SLIDE_DOCUMENT, ctx, [overflowRule, smallFontRule], 'intro');
    expect(issues.map((i) => [i.rule, i.elementId])).toEqual([
      ['X001', 'ovf-x'],
      ['X002', 'small'],
    ]);
    expect(issues[0]?.message).toContain('«ovf-x»');
    expect(issues[0]?.metrics).toEqual({ scrollWidth: 300, clientWidth: 100 });
    expect(new Set(issues.map((i) => i.slideId))).toEqual(new Set(['intro']));
    await lintSlide(engine, SLIDE_DOCUMENT, ctx, [overflowRule], 'intro');
    expect(engine.launches).toBe(1);
  });
});
