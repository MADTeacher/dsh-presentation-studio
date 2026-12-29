/**
 * Прокси к validate (T1.2): L006 (пустой обязательный слот — детекция validate,
 * lint-сообщение с числами/id), L012 (запрещённый тег/атрибут — дословный прокси
 * validateSlide), L015 (tokens.css — прокси validateTokensCss через ctx.tokensCss).
 * Плюс адаптер `validateSlideAsFn` → `ValidateFn` (E225 VALIDATION_FAILED).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ERROR_CODES,
  PresentationError,
  allRules,
  createEngine,
  createLintFn,
  createValidateFn,
  getRule,
  lintCompiledSlide,
  lintTokensCss,
  runRules,
  validateSlide,
  validateSlideAsFn,
  validateTokensCss,
  type Issue,
  type LintInput,
} from '@prs/core';
import {
  CLEAN_TITLE,
  DEFAULT_TOKENS,
  EMPTY_MEASUREMENTS,
  ctxFor,
  lintRendered,
  makeSlide,
  slideSource,
} from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let engine: ReturnType<typeof createEngine>;
beforeAll(() => {
  engine = createEngine();
});
afterAll(async () => {
  await engine.close();
});

const rule = (id: string) => {
  const found = getRule(id);
  if (found === undefined) throw new Error(`Правило ${id} не найдено`);
  return found;
};

const strip = (issues: readonly Issue[]) =>
  issues.map((issue) => ({
    slideId: issue.slideId,
    ...(issue.elementId !== undefined ? { elementId: issue.elementId } : {}),
    rule: issue.rule,
    severity: issue.severity,
    message: issue.message,
    metrics: issue.metrics,
  }));

/** Сравнение без учёта порядка: validate сортирует по позиции, runRules — по elementId/message. */
const byRuleElement = (a: ReturnType<typeof strip>[number], b: ReturnType<typeof strip>[number]) =>
  `${a.rule}|${a.elementId ?? ''}|${a.message}`.localeCompare(`${b.rule}|${b.elementId ?? ''}|${b.message}`);

const BAD_TOKENS_CSS = '.prs-slide {\n  --prs-color-brand: #123456;\n}\n';
const GOOD_TOKENS_CSS = '.prs-slide {\n  --prs-color-bg: #fafafa;\n  --prs-size-body: 30px;\n}\n';

describe('L006 — пустой обязательный слот (детекция validate, lint-сообщение)', () => {
  it('дефект: пустой <ul data-slot="bullets"> → один L006 error с id, слотом и числом элементов', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"></ul>`;
    const { issues, slide } = await lintRendered(engine, 'bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      slideId: slide.id,
      elementId: 'bullets',
      rule: 'L006',
      severity: 'error',
      metrics: { code: 'E213', slot: 'bullets', layout: 'bullets', elements: 1 },
    });
    expect(issues[0]?.message).toContain('«bullets»');
    expect(issues[0]?.message).toContain('элемент «bullets»');
    expect(issues[0]?.message).toContain('элементов в слоте: 1');
    expect(issues[0]?.message).toMatch(/пуст/);
    // Детекция — из validateSlide: metrics совпадают с issues validate.
    const validation = validateSlide(slide).filter((issue) => issue.rule === 'L006');
    expect(validation).toHaveLength(1);
    expect(issues[0]?.metrics).toEqual(validation[0]?.metrics);
  });

  it('дефект: обязательный слот отсутствует вовсе → L006 с числом 0, без elementId', async () => {
    // У summary обязателен points; next без points → L006 (и нет других ошибок).
    const { issues } = await lintRendered(engine, 'summary', `${CLEAN_TITLE}<p data-slot="next" data-id="next">Нет списка</p>`);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L006', severity: 'error', metrics: { slot: 'points', layout: 'summary', elements: 0 } });
    expect(issues[0]?.elementId).toBeUndefined();
    expect(issues[0]?.message).toContain('«points»');
    expect(issues[0]?.message).toContain('элементов в слоте 0');
  });

  it('чисто: bullets с содержимым → L006 молчит', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Первый тезис</li></ul>`;
    expect((await lintRendered(engine, 'bullets', body)).issues).toEqual([]);
  });

  it('L006 не зависит от L012: пустой слот без прочих нарушений → только L006', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"></ul>`;
    const { issues } = await lintRendered(engine, 'bullets', body, { rules: allRules });
    expect(issues.map((issue) => issue.rule)).toEqual(['L006']);
  });
});

describe('L012 — запрещённый тег/атрибут (дословный прокси validateSlide)', () => {
  it('дефект: неизвестный тег <widget> в free → один L012 error с id и metrics validate', async () => {
    const body = '<h2 data-id="title">Свободный слайд</h2><widget data-id="w">Содержимое</widget>';
    const { issues, slide } = await lintRendered(engine, 'free', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'w',
      rule: 'L012',
      severity: 'error',
      metrics: { code: 'E210', tag: 'widget' },
    });
    expect(issues[0]?.message).toContain('<widget>');
    expect(issues[0]?.message).toMatch(/подмножество HTML/);
    const validation = validateSlide(slide).filter((issue) => issue.rule === 'L012');
    expect(validation).toHaveLength(1);
    expect(issues[0]?.message).toBe(validation[0]?.message);
    expect(issues[0]?.metrics).toEqual(validation[0]?.metrics);
  });

  it('дефект: инлайн-обработчик onclick в free → L012 error с id и именем атрибута', async () => {
    const body = '<h2 data-id="title">Свободный слайд</h2><p data-id="p1" onclick="alert(1)">Текст</p>';
    const { issues, slide } = await lintRendered(engine, 'free', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ elementId: 'p1', rule: 'L012', severity: 'error', metrics: { tag: 'p', attribute: 'onclick' } });
    expect(issues[0]?.message).toContain('onclick');
    expect(issues[0]?.message).toMatch(/запрещён/);
    const validation = validateSlide(slide).filter((issue) => issue.rule === 'L012');
    expect(issues[0]?.message).toBe(validation[0]?.message);
  });

  it('прокси: L012 в lint совпадает с validateSlide по elementId/message/metrics/severity (включая несколько нарушений)', () => {
    const slide = makeSlide(
      slideSource('free', '<h2 data-id="title">T</h2><widget data-id="w1">x</widget><p data-id="p1" onclick="x()">y</p>'),
    );
    const validation = validateSlide(slide).filter((issue) => issue.rule === 'L012');
    expect(validation.length).toBeGreaterThanOrEqual(2);
    const lintIssues = runRules([rule('L012')], EMPTY_MEASUREMENTS, ctxFor('free', { slide }), slide.id);
    expect(strip(lintIssues).sort(byRuleElement)).toEqual(strip(validation).sort(byRuleElement));
  });

  it('чисто: валидный free-слайд → L012 молчит', async () => {
    const body = '<h2 data-id="title">Свободный слайд</h2><p data-id="p1">Текст</p>';
    expect((await lintRendered(engine, 'free', body)).issues).toEqual([]);
  });
});

describe('L015 — недопустимый theme/tokens.css (прокси validateTokensCss)', () => {
  it('дефект: новое имя токена → один L015 error, сообщение/metrics совпадают с validateTokensCss', () => {
    const expected = validateTokensCss(BAD_TOKENS_CSS);
    expect(expected).toHaveLength(1);
    const issues = runRules([rule('L015')], EMPTY_MEASUREMENTS, ctxFor('free', { tokensCss: BAD_TOKENS_CSS }), 'theme/tokens.css');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ slideId: 'theme/tokens.css', rule: 'L015', severity: 'error' });
    expect(issues[0]?.elementId).toBeUndefined();
    expect(issues[0]?.message).toBe(expected[0]?.message);
    expect(issues[0]?.metrics).toEqual(expected[0]?.metrics);
    expect(issues[0]?.message).toContain('--prs-color-brand');
    expect(issues[0]?.message).toMatch(/tokens\.css/);
  });

  it('дефект: @import / посторонний CSS → L015; количество совпадает с validateTokensCss', () => {
    const css = '@import url("evil.css");\n.card { color: red; }\n';
    const expected = validateTokensCss(css);
    expect(expected.length).toBeGreaterThanOrEqual(1);
    const issues = runRules([rule('L015')], EMPTY_MEASUREMENTS, ctxFor('free', { tokensCss: css }), 's');
    expect(issues).toHaveLength(expected.length);
    expect(issues.map((issue) => issue.message)).toEqual(expected.map((issue) => issue.message));
    expect(issues.every((issue) => issue.rule === 'L015' && issue.severity === 'error')).toBe(true);
  });

  it('чисто: валидные переопределения существующих токенов → L015 молчит', () => {
    expect(runRules([rule('L015')], EMPTY_MEASUREMENTS, ctxFor('free', { tokensCss: GOOD_TOKENS_CSS }), 's')).toEqual([]);
    expect(validateTokensCss(GOOD_TOKENS_CSS)).toEqual([]);
  });

  it('без сырого tokensCss правило молчит; lintTokensCss — тот же прокси на уровне деки (slideId theme/tokens.css)', () => {
    expect(runRules([rule('L015')], EMPTY_MEASUREMENTS, ctxFor('free'), 's')).toEqual([]);
    const issues = lintTokensCss(BAD_TOKENS_CSS);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ slideId: 'theme/tokens.css', rule: 'L015', severity: 'error' });
    expect(issues[0]?.message).toBe(validateTokensCss(BAD_TOKENS_CSS)[0]?.message);
  });

  it('createLintFn({ tokensCss }) без измерений (measure:false): L015 приходит с slideId слайда, прочие правила молчат', () => {
    const slide = makeSlide(slideSource('free', '<h2 data-id="title">T</h2><p data-id="p1">Текст</p>'));
    const input: LintInput = {
      slide,
      staticHtml: '',
      measurements: undefined,
      codeLines: {},
      images: [],
      tokens: DEFAULT_TOKENS,
    };
    const issues = createLintFn({ tokensCss: BAD_TOKENS_CSS })(input) as Issue[];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ slideId: slide.id, rule: 'L015', severity: 'error' });
    expect(issues[0]?.message).toBe(validateTokensCss(BAD_TOKENS_CSS)[0]?.message);
    // Без tokensCss и без измерений — пусто (free-слайд валиден, DOM-правила не выполняются).
    expect(lintCompiledSlide(input)).toEqual([]);
  });
});

describe('K9 (T1.5c) — var(--prs-…) с неизвестным именем токена → warn L012 (E214, unknown-token)', () => {
  const positionOf = (source: string, needle: string) => {
    const offset = source.indexOf(needle);
    const before = source.slice(0, offset);
    return { line: before.split('\n').length, column: offset - before.lastIndexOf('\n') };
  };
  const styleBody = (decl: string) =>
    `<style>.prs-slide [data-id="lead"] { color: ${decl}; }</style><h2 data-id="title">Заголовок</h2><p data-id="lead">Текст</p>`;

  it('validateSlide: --prs-color-surface-2 в <style> → ровно один L012 warn, code E214, reason unknown-token, позиция токена', () => {
    const source = slideSource('free', styleBody('var(--prs-color-surface-2)'));
    const slide = makeSlide(source);
    const issues = validateSlide(slide, 'free');
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({
      rule: 'L012',
      severity: 'warn',
      code: 'E214',
      metrics: { reason: 'unknown-token', token: '--prs-color-surface-2', context: 'style' },
    });
    expect(issue.message).toContain('неизвестный токен «--prs-color-surface-2»');
    expect(issue.message).toContain('--prs-color-bg');
    expect({ line: issue.line, column: issue.column }).toEqual(positionOf(source, '--prs-color-surface-2'));
    // warn не блокирует компиляцию: validateSlideAsFn молчит.
    expect(validateSlideAsFn()(slide)).toBeUndefined();
  });

  it('validateSlide: известный --prs-color-bg в <style> → 0 issues (37 токенов ADR-06)', () => {
    const slide = makeSlide(slideSource('free', styleBody('var(--prs-color-bg)')));
    expect(validateSlide(slide, 'free')).toEqual([]);
  });

  it('real Chromium: free <style> с неизвестным токеном → один L012 warn (allRules), с известным → 0 issues', async () => {
    const bad = await lintRendered(engine, 'free', styleBody('var(--prs-color-surface-2)'));
    expect(bad.issues).toHaveLength(1);
    expect(bad.issues[0]).toMatchObject({
      rule: 'L012',
      severity: 'warn',
      metrics: { reason: 'unknown-token', token: '--prs-color-surface-2', context: 'style' },
    });
    expect(bad.issues[0]?.elementId).toBeUndefined();
    expect(bad.issues[0]?.message).toContain('неизвестный токен «--prs-color-surface-2»');
    const good = await lintRendered(engine, 'free', styleBody('var(--prs-color-bg)'));
    expect(good.issues).toEqual([]);
  });

  it('inline style: var(--prs-color-surface-2) → L012 warn с elementId и позицией атрибута; --prs-color-bg → 0', async () => {
    const badSource = slideSource(
      'free',
      '<h2 data-id="title">Заголовок</h2><p data-id="lead" style="color: var(--prs-color-surface-2)">Текст</p>',
    );
    const badIssues = validateSlide(makeSlide(badSource), 'free');
    expect(badIssues).toHaveLength(1);
    expect(badIssues[0]).toMatchObject({
      rule: 'L012',
      severity: 'warn',
      code: 'E214',
      elementId: 'lead',
      metrics: { reason: 'unknown-token', token: '--prs-color-surface-2', context: 'inline-style', tag: 'p' },
    });
    expect({ line: badIssues[0]!.line, column: badIssues[0]!.column }).toEqual(positionOf(badSource, '--prs-color-surface-2'));
    // Позиция — в сыром исходнике даже при HTML-сущностях в style (m2).
    const entitySource = slideSource(
      'free',
      '<h2 data-id="title">Заголовок</h2><p data-id="lead" style="font-family: &quot;Inter&quot;; color: var(--prs-nope)">Текст</p>',
    );
    const entityIssues = validateSlide(makeSlide(entitySource), 'free');
    expect(entityIssues).toHaveLength(1);
    expect({ line: entityIssues[0]!.line, column: entityIssues[0]!.column }).toEqual(positionOf(entitySource, '--prs-nope'));

    const bad = await lintRendered(
      engine,
      'free',
      '<h2 data-id="title">Заголовок</h2><p data-id="lead" style="color: var(--prs-color-surface-2)">Текст</p>',
    );
    expect(bad.issues).toHaveLength(1);
    expect(bad.issues[0]).toMatchObject({
      rule: 'L012',
      severity: 'warn',
      elementId: 'lead',
      metrics: { reason: 'unknown-token', token: '--prs-color-surface-2', context: 'inline-style' },
    });
    const good = await lintRendered(
      engine,
      'free',
      '<h2 data-id="title">Заголовок</h2><p data-id="lead" style="color: var(--prs-color-bg)">Текст</p>',
    );
    expect(good.issues).toEqual([]);
  });

  it('inline style в не-free раскладке: неизвестный токен → L012 warn (не E215), известный → 0 issues', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1" style="color: var(--prs-color-surface-2)">Тезис</li></ul>`;
    const bad = await lintRendered(engine, 'bullets', body);
    expect(bad.issues).toHaveLength(1);
    expect(bad.issues[0]).toMatchObject({
      rule: 'L012',
      severity: 'warn',
      elementId: 'b1',
      metrics: { reason: 'unknown-token', token: '--prs-color-surface-2', context: 'inline-style', tag: 'li' },
    });
    // Известный токен: --prs-color-fg (bg дал бы L009 — белый текст на белом фоне, это не про K9).
    const goodBody = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1" style="color: var(--prs-color-fg)">Тезис</li></ul>`;
    expect((await lintRendered(engine, 'bullets', goodBody)).issues).toEqual([]);
  });

  it('комментарии/строки не считаются использованием токена; несколько var() → по срабатыванию на имя', () => {
    const body = `<style>/* var(--prs-comment-only) */ .prs-slide [data-id="lead"] { content: "var(--prs-string-only)"; color: var(--prs-unknown-a); border-color: var(--prs-unknown-b, var(--prs-color-bg)); }</style><h2 data-id="title">Заголовок</h2><p data-id="lead">Текст</p>`;
    const issues = validateSlide(makeSlide(slideSource('free', body)), 'free');
    expect(issues.map((issue) => [issue.rule, issue.severity, issue.metrics.reason, issue.metrics.token])).toEqual([
      ['L012', 'warn', 'unknown-token', '--prs-unknown-a'],
      ['L012', 'warn', 'unknown-token', '--prs-unknown-b'],
    ]);
  });
});

describe('validateSlideAsFn / createValidateFn — адаптер под ValidateFn компилятора', () => {
  const clean = makeSlide(slideSource('bullets', `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>`));
  const warningOnly = makeSlide(
    slideSource(
      'bullets',
      `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1" data-fragment="1">Тезис</li></ul>`,
    ),
  );
  const invalid = makeSlide(slideSource('free', '<h2 data-id="title">T</h2><widget data-id="w">x</widget>'));

  it('E225 зарегистрирован в ERROR_CODES', () => {
    expect(ERROR_CODES.E225).toBe('VALIDATION_FAILED');
  });

  it('чистый слайд → undefined (не бросает)', () => {
    const fn = validateSlideAsFn();
    expect(fn(clean)).toBeUndefined();
    expect(validateSlide(clean)).toEqual([]);
  });

  it('только предупреждения (L014) → undefined: validateSlideAsFn не блокирует компиляцию warn-issues', () => {
    const validation = validateSlide(warningOnly);
    expect(validation.map((issue) => [issue.rule, issue.severity])).toEqual([['L014', 'warn']]);
    expect(validateSlideAsFn()(warningOnly)).toBeUndefined();
  });

  it('ошибка валидации → PresentationError E225 с message, позицией первой ошибки и details.issues', () => {
    const fn = validateSlideAsFn();
    let caught: unknown;
    try {
      fn(invalid);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PresentationError);
    const error = caught as PresentationError;
    expect(error.code).toBe('E225');
    expect(error.codeName).toBe('E225 VALIDATION_FAILED');
    expect(error.message).toContain('не прошёл валидацию');
    expect(error.message).toContain(invalid.id);
    expect(error.message).toContain('<widget>');
    const validationErrors = validateSlide(invalid).filter((issue) => issue.severity === 'error');
    expect(validationErrors).toHaveLength(1);
    const first = validationErrors[0];
    expect(error.file).toBe(first?.file);
    expect(error.line).toBe(first?.line);
    expect(error.column).toBe(first?.column);
    expect(error.details).toMatchObject({ slideId: invalid.id });
    const detailsIssues = error.details?.['issues'] as Issue[];
    expect(detailsIssues).toHaveLength(1);
    expect(detailsIssues[0]).toMatchObject({ rule: 'L012', severity: 'error', elementId: 'w' });
    expect(detailsIssues[0]?.message).toBe(first?.message);
  });

  it('пустой обязательный слот → E225, details.issues содержит L006', () => {
    const slide = makeSlide(slideSource('bullets', `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"></ul>`));
    let caught: unknown;
    try {
      validateSlideAsFn()(slide);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PresentationError);
    const error = caught as PresentationError;
    expect(error.code).toBe('E225');
    const detailsIssues = error.details?.['issues'] as Issue[];
    expect(detailsIssues.map((issue) => issue.rule)).toEqual(['L006']);
    expect(error.message).toContain('обязательный слот');
  });

  it('T1.5c: E225.details.warnings несёт warn-issues валидации невалидного слайда (L014), issues — только error', () => {
    const slide = makeSlide(
      slideSource('bullets', `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets" data-fragment="abc"></ul>`),
    );
    let caught: unknown;
    try {
      validateSlideAsFn()(slide);
    } catch (error) {
      caught = error;
    }
    const error = caught as PresentationError;
    expect(error.code).toBe('E225');
    const errors = error.details?.['issues'] as Issue[];
    const warnings = error.details?.['warnings'] as Issue[];
    expect(errors.map((issue) => [issue.rule, issue.severity])).toEqual([['L006', 'error']]);
    expect(warnings.map((issue) => [issue.rule, issue.severity])).toEqual([['L014', 'warn']]);
  });

  it('createValidateFn — синоним validateSlideAsFn (тот же контракт)', () => {
    expect(createValidateFn).toBe(validateSlideAsFn);
    const fn = createValidateFn();
    expect(fn(clean)).toBeUndefined();
    expect(() => fn(invalid)).toThrow(PresentationError);
  });
});
