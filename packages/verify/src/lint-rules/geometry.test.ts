/**
 * L001/L002/L003/L013 — геометрия на реальных измерениях Chromium.
 * Inline-слайды в `free` (SPEC §5: в free действуют только L001–L003, L013),
 * поэтому `allRules` на них даёт ровно срабатывания проверяемого правила.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { allRules, createEngine, getRule, runRules } from '@prs/core';
import { ctxFor, lintHtml, makeMeasurements, minimalHtml } from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let engine: ReturnType<typeof createEngine>;
beforeAll(() => {
  engine = createEngine();
});
afterAll(async () => {
  await engine.close();
});

const free = ctxFor('free');

describe('L001 — горизонтальное переполнение', () => {
  it('дефект: scrollWidth 300 > clientWidth 100 → error с id и числами', async () => {
    const html = minimalHtml(`
      <div data-id="ovf-x" style="position:absolute;left:100px;top:100px;width:100px;height:20px;overflow:hidden">
        <div style="width:300px;height:10px;background:#eee"></div>
      </div>`);
    const issues = await lintHtml(engine, html, free, allRules, 'overflow-x');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      slideId: 'overflow-x',
      elementId: 'ovf-x',
      rule: 'L001',
      severity: 'error',
      metrics: { scrollWidth: 300, clientWidth: 100, overflowPx: 200 },
    });
    expect(issues[0]?.message).toContain('«ovf-x»');
    expect(issues[0]?.message).toContain('300');
    expect(issues[0]?.message).toContain('100');
    expect(issues[0]?.message).toMatch(/горизонтал/);
  });

  it('чисто: содержимое помещается (80 ≤ 100) → L001 молчит', async () => {
    const html = minimalHtml(`
      <div data-id="ok-x" style="position:absolute;left:100px;top:100px;width:100px;height:20px;overflow:hidden">
        <div style="width:80px;height:10px;background:#eee"></div>
      </div>`);
    expect(await lintHtml(engine, html, free, allRules, 'clean-x')).toEqual([]);
  });

  it('free-таблица с горизонтальным переполнением ловится L001 (L010 в free не применяется)', () => {
    const l001 = getRule('L001');
    if (l001 === undefined) throw new Error('L001 не найден');
    const m = makeMeasurements([{ id: 'tbl', kind: 'table', tagName: 'table', scrollWidth: 2000, clientWidth: 1728 }]);
    expect(runRules([l001], m, ctxFor('free'), 's').map((issue) => issue.rule)).toEqual(['L001']);
    // В не-free раскладке горизонтальное переполнение таблицы — зона L010, L001 молчит.
    expect(runRules([l001], m, ctxFor('table'), 's')).toEqual([]);
  });
});

describe('L002 — вертикальное переполнение', () => {
  it('дефект: scrollHeight 60 > clientHeight 20 → error с id и числами', async () => {
    const html = minimalHtml(`
      <div data-id="ovf-y" style="position:absolute;left:100px;top:100px;width:100px;height:20px;overflow:hidden">
        <div style="width:10px;height:60px;background:#eee"></div>
      </div>`);
    const issues = await lintHtml(engine, html, free, allRules, 'overflow-y');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'ovf-y',
      rule: 'L002',
      severity: 'error',
      metrics: { scrollHeight: 60, clientHeight: 20, overflowPx: 40 },
    });
    expect(issues[0]?.message).toContain('«ovf-y»');
    expect(issues[0]?.message).toContain('60');
    expect(issues[0]?.message).toContain('20');
    expect(issues[0]?.message).toMatch(/вертикал/);
  });

  it('чисто: содержимое помещается (10 ≤ 20) → L002 молчит', async () => {
    const html = minimalHtml(`
      <div data-id="ok-y" style="position:absolute;left:100px;top:100px;width:100px;height:20px;overflow:hidden">
        <div style="width:10px;height:10px;background:#eee"></div>
      </div>`);
    expect(await lintHtml(engine, html, free, allRules, 'clean-y')).toEqual([]);
  });

  it('код в code-walk/code-full: при известном codeLines вертикальный размер — зона L011 (L002 не дублирует); без codeLines и в steps/free L002 применяется', () => {
    const l002 = getRule('L002');
    if (l002 === undefined) throw new Error('L002 не найден');
    const m = makeMeasurements([
      { id: 'code-main', kind: 'code', tagName: 'pre', scrollHeight: 1062, clientHeight: 880 },
    ]);
    // T1.5c: исключение L002 действует только если для элемента известно codeLines.
    expect(runRules([l002], m, ctxFor('code-walk', { codeLines: { 'code-main': 27 } }), 's')).toEqual([]);
    expect(runRules([l002], m, ctxFor('code-full', { codeLines: { 'code-main': 27 } }), 's')).toEqual([]);
    // Без codeLines (компилятор не считал строки / живой lint) переполнение кода ловит L002.
    expect(runRules([l002], m, ctxFor('code-walk'), 's').map((issue) => issue.elementId)).toEqual(['code-main']);
    expect(runRules([l002], m, ctxFor('code-full'), 's').map((issue) => issue.elementId)).toEqual(['code-main']);
    // codeLines есть, но для другого элемента — этот код всё равно проверяется L002.
    expect(runRules([l002], m, ctxFor('code-walk', { codeLines: { other: 3 } }), 's').map((issue) => issue.elementId)).toEqual(['code-main']);
    // В steps (нет maxLines) и free L011 не применяется — переполнение кода ловит L002.
    expect(runRules([l002], m, ctxFor('steps'), 's').map((issue) => issue.elementId)).toEqual(['code-main']);
    expect(runRules([l002], m, ctxFor('free'), 's').map((issue) => issue.elementId)).toEqual(['code-main']);
  });
});

describe('L003 — наложение прямоугольников', () => {
  it('дефект: два не-locked элемента пересекаются → error, id обоих и площадь', async () => {
    const html = minimalHtml(`
      <div data-id="a" style="position:absolute;left:100px;top:100px;width:300px;height:100px"></div>
      <div data-id="b" style="position:absolute;left:200px;top:150px;width:300px;height:100px"></div>`);
    const issues = await lintHtml(engine, html, free, allRules, 'overlap');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'a',
      rule: 'L003',
      severity: 'error',
      metrics: { otherId: 'b', overlapWidth: 200, overlapHeight: 50, overlapArea: 10000 },
    });
    expect(issues[0]?.message).toContain('«a»');
    expect(issues[0]?.message).toContain('«b»');
    expect(issues[0]?.message).toContain('200');
    expect(issues[0]?.message).toContain('50');
    expect(issues[0]?.message).toContain('10000');
    expect(issues[0]?.message).toMatch(/перекрыва/);
  });

  it('чисто: вложенные элементы (parent → child) не считаются наложением', async () => {
    const html = minimalHtml(`
      <div data-id="parent" style="position:absolute;left:100px;top:100px;width:300px;height:300px">
        <div data-id="child" style="position:absolute;left:110px;top:110px;width:50px;height:50px"></div>
      </div>`);
    const issues = await lintHtml(engine, html, free, allRules, 'nested');
    expect(issues).toEqual([]);
  });

  it('чисто: вложенность по цепочке parentId (a → b → c) — ни одна пара не наложение', () => {
    const l003 = getRule('L003');
    if (l003 === undefined) throw new Error('L003 не найден');
    const box = (id: string, parentId: string | null) => ({
      id,
      parentId,
      box: { left: 100, top: 100, width: 300, height: 300 },
    });
    const m = makeMeasurements([box('a', null), box('b', 'a'), box('c', 'b')]);
    expect(runRules([l003], m, ctxFor('free'), 's')).toEqual([]);
  });

  it('чисто: locked-элементы игнорируются (даже если перекрываются)', async () => {
    const html = minimalHtml(`
      <div data-id="l1" data-locked="true" style="position:absolute;left:100px;top:100px;width:300px;height:100px"></div>
      <div data-id="l2" data-locked="true" style="position:absolute;left:200px;top:150px;width:300px;height:100px"></div>`);
    expect(await lintHtml(engine, html, free, allRules, 'locked')).toEqual([]);
  });

  it('чисто: один locked, второй нет — наложение не считается; касание границами (площадь 0) — не наложение', async () => {
    const html = minimalHtml(`
      <div data-id="lock" data-locked="true" style="position:absolute;left:100px;top:100px;width:300px;height:100px"></div>
      <div data-id="free-el" style="position:absolute;left:200px;top:150px;width:300px;height:100px"></div>
      <div data-id="touch-a" style="position:absolute;left:100px;top:400px;width:100px;height:50px"></div>
      <div data-id="touch-b" style="position:absolute;left:200px;top:400px;width:100px;height:50px"></div>`);
    expect(await lintHtml(engine, html, free, allRules, 'locked-and-touch')).toEqual([]);
  });

  it('несколько пар: три перекрывающихся прямоугольника дают три срабатывания (по паре)', () => {
    const l003 = getRule('L003');
    if (l003 === undefined) throw new Error('L003 не найден');
    const m = makeMeasurements([
      { id: 'a', box: { left: 0, top: 0, width: 100, height: 100 } },
      { id: 'b', box: { left: 50, top: 0, width: 100, height: 100 } },
      { id: 'c', box: { left: 25, top: 50, width: 100, height: 100 } },
    ]);
    const issues = runRules([l003], m, ctxFor('free'), 's');
    expect(issues.map((issue) => issue.elementId)).toEqual(['a', 'a', 'b']);
    expect(issues.every((issue) => issue.rule === 'L003' && issue.severity === 'error')).toBe(true);
  });
});

describe('L013 — элемент выходит за холст', () => {
  it('дефект: right=2000 > 1920 → error с id и числами', async () => {
    const html = minimalHtml(
      '<div data-id="off" style="position:absolute;left:1900px;top:100px;width:100px;height:50px"></div>',
    );
    const issues = await lintHtml(engine, html, free, allRules, 'canvas');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'off',
      rule: 'L013',
      severity: 'error',
      metrics: { left: 1900, top: 100, right: 2000, bottom: 150, canvasWidth: 1920, canvasHeight: 1080 },
    });
    expect(issues[0]?.message).toBe('Элемент «off» выходит за холст: right=2000 > 1920');
    // Issue по SPEC §7: slideId, elementId?, rule, severity, message, metrics — ровно эти поля.
    expect(Object.keys(issues[0] as object).sort()).toEqual(['elementId', 'message', 'metrics', 'rule', 'severity', 'slideId']);
  });

  it('чисто: элемент целиком в холсте (left=1700, width=200 → right=1900) → L013 молчит', async () => {
    const html = minimalHtml(
      '<div data-id="inside" style="position:absolute;left:1700px;top:100px;width:200px;height:50px"></div>',
    );
    expect(await lintHtml(engine, html, free, allRules, 'inside')).toEqual([]);
  });

  it('дефект: left<0 и bottom>1080 — все нарушенные стороны в сообщении и metrics', async () => {
    const html = minimalHtml(
      '<div data-id="corner" style="position:absolute;left:-10px;top:1070px;width:50px;height:20px"></div>',
    );
    const issues = await lintHtml(engine, html, free, [getRule('L013')!], 'corner');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('«corner»');
    expect(issues[0]?.message).toContain('left=-10 < 0');
    expect(issues[0]?.message).toContain('bottom=1090 > 1080');
    expect(issues[0]?.metrics).toMatchObject({ left: -10, top: 1070, right: 40, bottom: 1090 });
  });

  it('locked-элемент тоже проверяется: data-locked не исключение для L013', async () => {
    const html = minimalHtml(
      '<div data-id="locked-off" data-locked="true" style="position:absolute;left:100px;top:1040px;width:100px;height:60px"></div>',
    );
    const issues = await lintHtml(engine, html, free, [getRule('L013')!], 'locked-off');
    expect(issues.map((issue) => issue.elementId)).toEqual(['locked-off']);
    expect(issues[0]?.message).toContain('bottom=1100 > 1080');
  });
});
