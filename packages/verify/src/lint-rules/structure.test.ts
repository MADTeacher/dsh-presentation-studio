/**
 * L008 (искажение картинки), L010 (таблица шире слота), L011 (длина кода),
 * L014 (фрагменты вне steps/free), L016 (лимиты раскладки), L017 (слова в пункте).
 * Inline-слайды `renderStatic` + реальный Chromium; компиляторные данные
 * (`images`, `codeLines`) передаются в контекст так же, как их кладёт адаптер.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  countRenderedCodeLines,
  createEngine,
  getRule,
  highlightCode,
  runRules,
  slotWidthPx,
  type ImageInfo,
} from '@prs/core';
import {
  CLEAN_TITLE,
  DEFAULT_TOKENS,
  EMPTY_MEASUREMENTS,
  ctxFor,
  lintRendered,
  makeMeasurements,
  makeSlide,
  slideSource,
} from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let engine: ReturnType<typeof createEngine>;
/** Настоящий PNG 1920×1080 (16:9) как data-URI: страница `lintRendered` грузит его без assets-деки. */
let png16x9: string;
beforeAll(async () => {
  engine = createEngine();
  const png = await engine.screenshot(
    '<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:linear-gradient(135deg,#2563eb,#eef1f4)"></body></html>',
  );
  png16x9 = `data:image/png;base64,${png.toString('base64')}`;
});
afterAll(async () => {
  await engine.close();
});

const rule = (id: string) => {
  const found = getRule(id);
  if (found === undefined) throw new Error(`Правило ${id} не найдено`);
  return found;
};

const IMAGE: ImageInfo = {
  id: 'image',
  src: '../assets/pic.png',
  file: 'C:/tmp/assets/pic.png',
  declared: { width: 640, height: 480 },
  natural: { width: 640, height: 360 },
  distortion: 0.25,
};

describe('L008 — искажение пропорций картинки > 2%', () => {
  it('дефект: 640×480 при натуральных 640×360 → warn «на 25% > 2%» с id', () => {
    const issues = runRules([rule('L008')], EMPTY_MEASUREMENTS, ctxFor('image-side', { images: [IMAGE] }), 's');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'image',
      rule: 'L008',
      severity: 'warn',
      metrics: {
        distortion: 0.25,
        distortionPct: 25,
        thresholdPct: 2,
        declaredWidth: 640,
        declaredHeight: 480,
        naturalWidth: 640,
        naturalHeight: 360,
      },
    });
    expect(issues[0]?.message).toContain('«image»');
    expect(issues[0]?.message).toContain('640×480');
    expect(issues[0]?.message).toContain('640×360');
    expect(issues[0]?.message).toContain('25% > 2%');
    expect(issues[0]?.message).toMatch(/искаж/);
  });

  it('чисто: distortion 1% (≤ 2%) и неопределённый distortion молчат; ровно 2% — не дефект', () => {
    const l008 = rule('L008');
    const withDistortion = (distortion: number | undefined): ImageInfo => ({ ...IMAGE, distortion });
    expect(runRules([l008], EMPTY_MEASUREMENTS, ctxFor('image-side', { images: [withDistortion(0.01)] }), 's')).toEqual([]);
    expect(runRules([l008], EMPTY_MEASUREMENTS, ctxFor('image-side', { images: [withDistortion(undefined)] }), 's')).toEqual([]);
    expect(runRules([l008], EMPTY_MEASUREMENTS, ctxFor('image-side', { images: [withDistortion(0.02)] }), 's')).toEqual([]);
    expect(runRules([l008], EMPTY_MEASUREMENTS, ctxFor('image-side', { images: [] }), 's')).toEqual([]);
    const over = runRules([l008], EMPTY_MEASUREMENTS, ctxFor('image-side', { images: [withDistortion(0.0201)] }), 's');
    expect(over).toHaveLength(1);
    expect(over[0]?.message).toContain('2.01% > 2%');
  });

  const NATURAL_16_9 = { width: 1920, height: 1080 };
  const naturalImage = (overrides: Partial<ImageInfo> = {}): ImageInfo => ({
    id: 'image',
    src: png16x9,
    file: 'C:/tmp/assets/image.png',
    declared: {},
    natural: NATURAL_16_9,
    ...overrides,
  });
  const objectFitOf = async (html: string, selector: string): Promise<string> =>
    engine.withPage(html, async (_m, page) =>
      String(await page.evaluate(`getComputedStyle(document.querySelector(${JSON.stringify(selector)})).objectFit`)),
    );

  it('T1.5c: шаблоны image-side/image-focus с реальным PNG 16:9 → object-fit: contain и 0 L008 (даже с width=640 height=480)', async () => {
    const templates: { layout: string; body: string }[] = [
      {
        layout: 'image-side',
        body: `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="${png16x9}" alt="Рисунок" width="640" height="480"><div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`,
      },
      {
        layout: 'image-focus',
        body: `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="${png16x9}" alt="Рисунок" width="640" height="480"><p data-slot="caption" data-id="caption">Подпись к изображению</p>`,
      },
    ];
    for (const template of templates) {
      const image = naturalImage({
        declared: { width: 640, height: 480 },
        natural: NATURAL_16_9,
        distortion: 0.25,
      });
      const { html, issues } = await lintRendered(engine, template.layout, template.body, {
        rules: [rule('L008')],
        extra: { images: [image] },
      });
      expect(issues, template.layout).toEqual([]);
      expect(await objectFitOf(html, '[data-id="image"]'), template.layout).toBe('contain');
    }
  });

  it('T1.5c: img с object-fit: fill и боксом 640×480 при натуральных 16:9 → L008 по измеренному боксу, не по атрибутам', async () => {
    // Атрибуты 640×360 дают declared distortion 0 (16:9), но бокс 640×480 — 25%.
    const body = `${CLEAN_TITLE}
      <img data-slot="image" data-id="image" src="${png16x9}" alt="Рисунок" width="640" height="360" style="object-fit: fill; width: 640px; height: 480px">
      <div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`;
    const image = naturalImage({ declared: { width: 640, height: 360 }, distortion: 0 });
    const { issues } = await lintRendered(engine, 'image-side', body, { rules: [rule('L008')], extra: { images: [image] } });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      rule: 'L008',
      severity: 'warn',
      elementId: 'image',
      metrics: {
        source: 'box',
        distortion: 0.25,
        distortionPct: 25,
        thresholdPct: 2,
        measuredWidth: 640,
        measuredHeight: 480,
        naturalWidth: 1920,
        naturalHeight: 1080,
        objectFit: 'fill',
        declaredWidth: 640,
        declaredHeight: 360,
      },
    });
    expect(issues[0]?.message).toContain('измеренный бокс 640×480');
    expect(issues[0]?.message).toContain('1920×1080');
    expect(issues[0]?.message).toContain('25% > 2%');
    expect(issues[0]?.message).toContain('object-fit: fill');
  });

  it('T1.5c: объявленные 640×480 (distortion 25%), но измеренный бокс 640×360 при fill → 0 L008 (атрибуты — только fallback)', async () => {
    const body = `${CLEAN_TITLE}
      <img data-slot="image" data-id="image" src="${png16x9}" alt="Рисунок" width="640" height="480" style="object-fit: fill; width: 640px; height: 360px">
      <div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`;
    const image = naturalImage({ declared: { width: 640, height: 480 }, distortion: 0.25 });
    const { issues } = await lintRendered(engine, 'image-side', body, { rules: [rule('L008')], extra: { images: [image] } });
    expect(issues).toEqual([]);
  });

  it('T1.5c: object-fit cover/contain при боксе 640×480 и натуральных 16:9 → искажения нет', async () => {
    for (const fit of ['cover', 'contain']) {
      const body = `${CLEAN_TITLE}
        <img data-slot="image" data-id="image" src="${png16x9}" alt="Рисунок" width="640" height="480" style="object-fit: ${fit}; width: 640px; height: 480px">
        <div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`;
      const image = naturalImage({ declared: { width: 640, height: 480 }, distortion: 0.25 });
      const { issues } = await lintRendered(engine, 'image-side', body, { rules: [rule('L008')], extra: { images: [image] } });
      expect(issues, fit).toEqual([]);
    }
  });

  it('T1.5c: figure > img получает object-fit: contain → 0 L008 при объявленных 640×480', async () => {
    const body = `${CLEAN_TITLE}
      <figure data-slot="image" data-id="image"><img src="${png16x9}" alt="Рисунок" width="640" height="480"></figure>
      <div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`;
    // У img внутри figure нет data-id → id картинки в метаданных компилятора пустой.
    const image: ImageInfo = { ...naturalImage({ declared: { width: 640, height: 480 }, distortion: 0.25 }), id: '' };
    const { html, issues } = await lintRendered(engine, 'image-side', body, { rules: [rule('L008')], extra: { images: [image] } });
    expect(issues).toEqual([]);
    expect(await objectFitOf(html, '[data-id="image"] img')).toBe('contain');
  });

  it('T1.5c: битая картинка (naturalWidth === 0 в измерениях) → L008 error «не загружено», reason: not-loaded', async () => {
    const body = `${CLEAN_TITLE}
      <img data-slot="image" data-id="image" src="../assets/missing.png" alt="Рисунок">
      <div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`;
    const image = naturalImage({ src: '../assets/missing.png', natural: undefined, declared: {}, distortion: undefined });
    const { issues } = await lintRendered(engine, 'image-side', body, { rules: [rule('L008')], extra: { images: [image] } });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      rule: 'L008',
      severity: 'error',
      elementId: 'image',
      metrics: { reason: 'not-loaded', naturalWidth: 0, src: '../assets/missing.png' },
    });
    expect(issues[0]?.message).toContain('не загружено');
    expect(issues[0]?.message).toContain('naturalWidth=0');
  });

  it('free: искажение не проверяется (SPEC §5)', () => {
    expect(runRules([rule('L008')], EMPTY_MEASUREMENTS, ctxFor('free', { images: [IMAGE] }), 's')).toEqual([]);
  });
});

describe('L010 — таблица шире слота', () => {
  const wideBody = `${CLEAN_TITLE}
    <table data-slot="table" data-id="table">
      <thead><tr>${Array.from({ length: 5 }, (_, i) => `<th>Колонка ${i + 1}</th>`).join('')}</tr></thead>
      <tbody><tr>${Array.from({ length: 5 }, () => `<td>${'B'.repeat(30)}</td>`).join('')}</tr></tbody>
    </table>`;

  it('дефект: неразрывные ячейки расширяют таблицу за слот (1728px) → один L010 error, без L001/L013', async () => {
    const { issues } = await lintRendered(engine, 'table', wideBody);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'table',
      rule: 'L010',
      severity: 'error',
      metrics: { slotWidth: 1728, layout: 'table', slot: 'table' },
    });
    expect(Number(issues[0]?.metrics.tableWidth)).toBeGreaterThan(1728);
    expect(issues[0]?.message).toContain('«table»');
    expect(issues[0]?.message).toContain('ширина таблицы');
    expect(issues[0]?.message).toContain('> ширина слота 1728px');
    expect(issues[0]?.message).toContain('раскладка «table»');
    // 5 колонок × 30 символов — в лимитах L016 (6/5/40), поэтому других срабатываний нет.
    expect(issues.map((issue) => issue.rule)).toEqual(['L010']);
  });

  it('чисто: обычная таблица в пределах слота → L010 молчит (allRules → [])', async () => {
    const body = `${CLEAN_TITLE}<table data-slot="table" data-id="table"><thead><tr><th>Критерий</th><th>A</th><th>B</th></tr></thead><tbody><tr><td>Скорость</td><td>Высокая</td><td>Средняя</td></tr></tbody></table>`;
    expect((await lintRendered(engine, 'table', body)).issues).toEqual([]);
  });

  it('чистая функция: scrollWidth > clientWidth при ширине в слоте → L010; free — не проверяется', () => {
    const l010 = rule('L010');
    const m = makeMeasurements([
      { id: 'table', kind: 'table', tagName: 'table', slot: 'table', box: { left: 96, top: 198, width: 1728, height: 882 }, scrollWidth: 1900, clientWidth: 1728 },
    ]);
    const issues = runRules([l010], m, ctxFor('table'), 's');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('содержимое 1900px > 1728px');
    expect(runRules([l010], m, ctxFor('free'), 's')).toEqual([]);
    const narrow = makeMeasurements([
      { id: 'table', kind: 'table', tagName: 'table', slot: 'table', box: { left: 96, top: 198, width: 1728, height: 882 } },
    ]);
    expect(runRules([l010], narrow, ctxFor('table'), 's')).toEqual([]);
  });

  it('таблица внутри измеренного предка сравнивается с его шириной (left в two-col = 832px)', () => {
    const m = makeMeasurements([
      { id: 'left', kind: 'group', box: { left: 96, top: 198, width: 832, height: 882 }, clientWidth: 832, scrollWidth: 832, slot: 'left' },
      { id: 'table', kind: 'table', tagName: 'table', parentId: 'left', box: { left: 96, top: 198, width: 900, height: 300 } },
    ]);
    const issues = runRules([rule('L010')], m, ctxFor('two-col'), 's');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.metrics).toMatchObject({ slotWidth: 832 });
    expect(issues[0]?.message).toContain('ширина таблицы 900px > ширина слота 832px');
  });

  it('T1.5c: slotWidthPx(two-col.left/right, image-side.text) = 832 совпадает с измеренной шириной div в слоте; table = 1728', async () => {
    expect(slotWidthPx('two-col', 'left', DEFAULT_TOKENS)).toBe(832);
    expect(slotWidthPx('two-col', 'right', DEFAULT_TOKENS)).toBe(832);
    expect(slotWidthPx('image-side', 'text', DEFAULT_TOKENS)).toBe(832);
    expect(slotWidthPx('table', 'table', DEFAULT_TOKENS)).toBe(1728);
    const twoCol = await lintRendered(
      engine,
      'two-col',
      `${CLEAN_TITLE}<div data-slot="left" data-id="left"><p>Левая колонка</p></div><div data-slot="right" data-id="right"><p>Правая колонка</p></div>`,
    );
    const m2 = await engine.withPage(twoCol.html, async (measure) => measure());
    const left = m2.elements.find((e) => e.id === 'left');
    const right = m2.elements.find((e) => e.id === 'right');
    expect(left?.box.width).toBe(832);
    expect(right?.box.width).toBe(832);
    expect(slotWidthPx('two-col', 'left', DEFAULT_TOKENS)).toBe(left?.box.width);
    const side = await lintRendered(
      engine,
      'image-side',
      `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="../assets/pic.png" alt="Рисунок"><div data-slot="text" data-id="text"><h3>Заголовок</h3><p>Текст</p></div>`,
    );
    const ms = await engine.withPage(side.html, async (measure) => measure());
    const text = ms.elements.find((e) => e.id === 'text');
    expect(text?.box.width).toBe(832);
    expect(slotWidthPx('image-side', 'text', DEFAULT_TOKENS)).toBe(text?.box.width);
  });

  it('T1.10 m3 (D6): slotWidthPx — title/subtitle/meta = 1920 (ширина холста), image-side.image = 832; совпадает с измеренными боксами', async () => {
    expect(slotWidthPx('title', 'title', DEFAULT_TOKENS)).toBe(1920);
    expect(slotWidthPx('title', 'subtitle', DEFAULT_TOKENS)).toBe(1920);
    expect(slotWidthPx('title', 'meta', DEFAULT_TOKENS)).toBe(1920);
    expect(slotWidthPx('image-side', 'image', DEFAULT_TOKENS)).toBe(832);
    // Default canvas is 1920; the title layout's slots are `width: 100%` (not the body 1728).
    const title = await lintRendered(
      engine,
      'title',
      '<h1 data-slot="title" data-id="title">Заголовок</h1><p data-slot="subtitle" data-id="subtitle">Подзаголовок</p><p data-slot="meta" data-id="meta">Автор</p>',
    );
    const mt = await engine.withPage(title.html, async (measure) => measure());
    for (const id of ['title', 'subtitle', 'meta']) {
      const box = mt.elements.find((element) => element.id === id)?.box;
      expect(box?.width, id).toBe(1920);
      expect(slotWidthPx('title', id, DEFAULT_TOKENS), id).toBe(box?.width);
    }
    const side = await lintRendered(
      engine,
      'image-side',
      `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="../assets/pic.png" alt="Рисунок"><div data-slot="text" data-id="text"><h3>Заголовок</h3><p>Текст</p></div>`,
    );
    const ms = await engine.withPage(side.html, async (measure) => measure());
    const image = ms.elements.find((element) => element.id === 'image');
    expect(image?.box.width).toBe(832);
    expect(slotWidthPx('image-side', 'image', DEFAULT_TOKENS)).toBe(image?.box.width);
  });

  // ~1200px: две колонки неразрывных «B» (29+«1» и 30+«1»), реальная ширина 1200.16px.
  const c1 = `${'B'.repeat(29)}1`;
  const c2 = `${'B'.repeat(30)}1`;
  const wideCells = `<thead><tr><th>${c1}</th><th>${c2}</th></tr></thead><tbody><tr><td>${c1}</td><td>${c2}</td></tr></tbody>`;
  const RIGHT_COL = '<div data-slot="right" data-id="right"><p>Правая колонка</p></div>';

  it('T1.5c: таблица ~1200px прямо в two-col.left → ровно один L010 с slotWidth: 832 (L001/L003/L013 молчат)', async () => {
    const body = `${CLEAN_TITLE}<table data-slot="left" data-id="tbl">${wideCells}</table>${RIGHT_COL}`;
    const { issues } = await lintRendered(engine, 'two-col', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'tbl',
      rule: 'L010',
      severity: 'error',
      metrics: { tableWidth: 1200.16, slotWidth: 832, slot: 'left', layout: 'two-col' },
    });
    expect(issues[0]?.message).toContain('Таблица «tbl» шире слота «left»');
    expect(issues[0]?.message).toContain('ширина таблицы 1200.16px > ширина слота 832px');
  });

  it('T1.5c: вложенная таблица ~1200px без data-id в two-col.left → ровно один L010 (id left-table), без L001/L003/L013', async () => {
    const body = `${CLEAN_TITLE}<div data-slot="left" data-id="left"><table>${wideCells}</table></div>${RIGHT_COL}`;
    const { issues } = await lintRendered(engine, 'two-col', body);
    expect(issues.map((issue) => [issue.rule, issue.elementId])).toEqual([['L010', 'left-table']]);
    expect(issues[0]).toMatchObject({
      rule: 'L010',
      severity: 'error',
      metrics: { tableWidth: 1200.16, slotWidth: 832, slot: 'left', layout: 'two-col' },
    });
    expect(issues[0]?.message).toContain('Таблица «left-table» шире слота «left»');
    // left.scrollWidth ≈ left-table.scrollWidth → L001 на контейнере молчит; таблица не L003/L013.
    const issuesTable = await lintRendered(engine, 'two-col', body, { rules: ['L001', 'L003', 'L013'].map((id) => rule(id)) });
    expect(issuesTable.issues).toEqual([]);
  });

  it('T1.5c: вложенная таблица ~1200px без data-id в image-side.text → ровно один L010 (slotWidth 832, слот text)', async () => {
    const body = `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="../assets/pic.png" alt="Рисунок"><div data-slot="text" data-id="text"><table>${wideCells}</table></div>`;
    // L008 здесь не проверяется намеренно: картинка в inline-HTML не загружена; проверяем прецедент таблиц.
    const rules = ['L001', 'L003', 'L010', 'L013'].map((id) => rule(id));
    const { issues } = await lintRendered(engine, 'image-side', body, { rules });
    expect(issues.map((issue) => [issue.rule, issue.elementId])).toEqual([['L010', 'text-table']]);
    expect(issues[0]).toMatchObject({
      rule: 'L010',
      severity: 'error',
      metrics: { tableWidth: 1200.16, slotWidth: 832, slot: 'text', layout: 'image-side' },
    });
    expect(issues[0]?.message).toContain('Таблица «text-table» шире слота «text»');
  });
});

describe('L011 — код длиннее лимита раскладки', () => {
  // T1.5c: измеренная ёмкость слота code — 18 строк (785.59 − 2×1 − 2×24 = 735.59; /39 = 18.86).
  const makeCode = (n: number) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
  const makeBody = (n: number) => {
    const code = makeCode(n);
    return `${CLEAN_TITLE}<pre data-slot="code" data-id="code-main"><code class="language-ts">${code}</code></pre><ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение к коду</li></ul>`;
  };
  const body19 = makeBody(19);
  const body18 = makeBody(18);

  it('дефект: code-walk, 19 строк > 18 → один L011 warn (L002 не дублирует код)', async () => {
    const { issues } = await lintRendered(engine, 'code-walk', body19, { extra: { codeLines: { 'code-main': 19 } } });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'code-main',
      rule: 'L011',
      severity: 'warn',
      metrics: { lines: 19, maxLines: 18, overflowLines: 1, layout: 'code-walk' },
    });
    expect(issues[0]?.message).toContain('«code-main»');
    expect(issues[0]?.message).toContain('19 строк > 18');
    expect(issues[0]?.message).toContain('code-walk');
    expect(issues[0]?.message).toMatch(/длиннее лимита/);
  });

  it('чисто: code-walk ровно 18 строк (ёмкость слота) → ни L011, ни L002', async () => {
    const { issues } = await lintRendered(engine, 'code-walk', body18, { extra: { codeLines: { 'code-main': 18 } } });
    expect(issues).toEqual([]);
  });

  it('лимиты раскладок: code-walk maxLines = 18, code-full maxLines = 20 (шрифт 24px) — граница; +1 → warn', () => {
    const l011 = rule('L011');
    const at = (layout: string, lines: number) =>
      runRules([l011], EMPTY_MEASUREMENTS, ctxFor(layout, { codeLines: { 'code-main': lines } }), 's');
    const limits: Readonly<Record<string, number>> = { 'code-walk': 18, 'code-full': 20 };
    for (const [layout, limit] of Object.entries(limits)) {
      expect(at(layout, limit), layout).toEqual([]);
      const over = at(layout, limit + 1);
      expect(over, layout).toHaveLength(1);
      expect(over[0]?.message).toContain(`${limit + 1} строк > ${limit}`);
      expect(over[0]?.metrics).toMatchObject({ lines: limit + 1, maxLines: limit, overflowLines: 1, layout });
    }
  });

  it('T1.5c: 25 строк + завершающий \\n → 25 логических строк → 0 issues; 26 строк → L011 (граница 25 на codeLines)', async () => {
    const lines25 = makeCode(25);
    const withNewline = await highlightCode(`${lines25}\n`, 'ts');
    expect(withNewline.lines).toBe(25);
    expect(countRenderedCodeLines(withNewline.html)).toBe(25);
    const ctx25 = ctxFor('code-walk', { constraints: { maxLines: 25 }, codeLines: { 'code-main': withNewline.lines } });
    expect(runRules([rule('L011')], EMPTY_MEASUREMENTS, ctx25, 's')).toEqual([]);
    const twentySix = await highlightCode(`${lines25}\nconst extra = 26;`, 'ts');
    expect(twentySix.lines).toBe(26);
    const over = runRules(
      [rule('L011')],
      EMPTY_MEASUREMENTS,
      ctxFor('code-walk', { constraints: { maxLines: 25 }, codeLines: { 'code-main': twentySix.lines } }),
      's',
    );
    expect(over).toHaveLength(1);
    expect(over[0]?.message).toContain('26 строк > 25');
  });

  it('T3.7: карточка auto-height — 19 строк без codeLines не дают scroll-переполнения; L011 ловит по codeLines; 18 строк — чисто', async () => {
    // T3.7: <pre> больше не растянут на 785.59px — scrollHeight == clientHeight,
    // поэтому L002-фолбэк «без codeLines» не срабатывает: 19 строк = 791px, низ 989.39 < 1080.
    const over = await lintRendered(engine, 'code-walk', body19);
    expect(over.issues).toEqual([]);
    // В компиляторе codeLines всегда известны (transformSlide): 19 строк → ровно L011.
    const withLines = await lintRendered(engine, 'code-walk', body19, { extra: { codeLines: { 'code-main': 19 } } });
    expect(withLines.issues.map((issue) => [issue.rule, issue.elementId])).toEqual([['L011', 'code-main']]);
    expect(withLines.issues[0]?.severity).toBe('warn');
    const fits = await lintRendered(engine, 'code-walk', body18);
    expect(fits.issues).toEqual([]);
  });

  it('прокси validate: <pre> без <code class="language-…"> → L011 warn с id и reason', () => {
    const slide = makeSlide(
      slideSource(
        'code-walk',
        '<h2 data-slot="title" data-id="title">Заголовок</h2><pre data-slot="code" data-id="code-main"><code>const x = 1;</code></pre><ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение</li></ul>',
      ),
    );
    const issues = runRules([rule('L011')], EMPTY_MEASUREMENTS, ctxFor('code-walk', { slide }), 's');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L011', severity: 'warn', elementId: 'code-main', metrics: { reason: 'missing-language' } });
    expect(issues[0]?.message).toContain('language-');
  });

  it('T1.5c: free — лимит строк не проверяется, missing-language сообщается (проверка компиляции)', () => {
    const slide = makeSlide(
      slideSource('free', '<pre data-id="code-main"><code>x</code></pre>'),
    );
    const ctx = ctxFor('free', { slide, codeLines: { 'code-main': 100 } });
    const issues = runRules([rule('L011')], EMPTY_MEASUREMENTS, ctx, 's');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L011', severity: 'warn', elementId: 'code-main', metrics: { reason: 'missing-language' } });
    // С language-… в free L011 молчит (лимит строк в free не применяется, хотя codeLines = 100).
    const withLang = makeSlide(
      slideSource('free', '<pre data-id="code-main"><code class="language-ts">x</code></pre>'),
    );
    expect(runRules([rule('L011')], EMPTY_MEASUREMENTS, ctxFor('free', { slide: withLang, codeLines: { 'code-main': 100 } }), 's')).toEqual([]);
  });
});

describe('L014 — data-fragment вне steps/free', () => {
  it('дефект: bullets с data-fragment="1" на li → один L014 warn с id и числом', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1" data-fragment="1">Первый тезис</li><li data-id="b2">Второй тезис</li></ul>`;
    const { issues } = await lintRendered(engine, 'bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'b1',
      rule: 'L014',
      severity: 'warn',
      metrics: { fragment: 1, layout: 'bullets' },
    });
    expect(issues[0]?.message).toContain('«b1»');
    expect(issues[0]?.message).toContain('data-fragment=1');
    expect(issues[0]?.message).toContain('steps и free');
    expect(issues[0]?.message).toContain('«bullets»');
    expect(issues[0]?.message).toMatch(/не будет учтён/);
  });

  it('чисто: bullets без фрагментов → L014 молчит', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Первый тезис</li></ul>`;
    expect((await lintRendered(engine, 'bullets', body)).issues).toEqual([]);
  });

  it('чисто: free с data-fragment разрешён (allRules → [])', async () => {
    const body = '<h2 data-id="title">Свободный слайд</h2><p data-id="p1" data-fragment="1">Текст</p>';
    expect((await lintRendered(engine, 'free', body)).issues).toEqual([]);
  });

  it('чистая функция: steps и free молчат; несколько фрагментов вне steps → по срабатыванию на элемент', () => {
    const l014 = rule('L014');
    const m = makeMeasurements([
      { id: 'x1', fragment: 1 },
      { id: 'x2', fragment: 2 },
    ]);
    expect(runRules([l014], m, ctxFor('steps'), 's')).toEqual([]);
    expect(runRules([l014], m, ctxFor('free'), 's')).toEqual([]);
    const issues = runRules([l014], m, ctxFor('bullets'), 's');
    expect(issues.map((issue) => issue.elementId)).toEqual(['x1', 'x2']);
    expect(issues.map((issue) => issue.metrics.fragment)).toEqual([1, 2]);
  });

  it('вложенный data-fragment без data-id (нет в измерениях) тоже ловится — из дерева слайда', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис <span data-fragment="2">вложенный</span></li></ul>`;
    const { issues } = await lintRendered(engine, 'bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L014', severity: 'warn', metrics: { fragment: 2, layout: 'bullets', tag: 'span' } });
    expect(issues[0]?.elementId).toBeUndefined();
    expect(issues[0]?.message).toContain('data-fragment=2');
    expect(issues[0]?.message).toContain('без data-id');
  });

  it('T1.5c: data-fragment="abc" на li → L014 warn (проверяется наличие атрибута, а не число)', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1" data-fragment="abc">Первый тезис</li><li data-id="b2">Второй тезис</li></ul>`;
    const { issues } = await lintRendered(engine, 'bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'b1',
      rule: 'L014',
      severity: 'warn',
      metrics: { fragment: 'abc', layout: 'bullets', tag: 'li' },
    });
    expect(issues[0]?.message).toContain('data-fragment="abc"');
    expect(issues[0]?.message).toContain('«b1»');
  });

  it('T1.5c: data-fragment="" на вложенном span без data-id → L014 warn; steps/free с "abc" молчат', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис <span data-fragment="">пустое значение</span></li></ul>`;
    const { issues } = await lintRendered(engine, 'bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L014', severity: 'warn', metrics: { fragment: '', layout: 'bullets', tag: 'span' } });
    expect(issues[0]?.elementId).toBeUndefined();
    expect(issues[0]?.message).toContain('data-fragment=""');
    expect(issues[0]?.message).toContain('без data-id');
    // В steps/free фрагменты разрешены при любом значении.
    for (const layout of ['steps', 'free']) {
      const src = slideSource(layout, '<div data-id="el" data-fragment="abc">Текст</div>');
      const slide = makeSlide(src);
      const m = makeMeasurements([{ id: 'el', fragment: null }]);
      expect(runRules([rule('L014')], m, ctxFor(layout, { slide }), 's'), layout).toEqual([]);
    }
  });
});

describe('L016 — превышен лимит раскладки', () => {
  const bulletsBody = (n: number) =>
    `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets">${Array.from({ length: n }, (_, i) => `<li data-id="b${i + 1}">Тезис ${i + 1}</li>`).join('')}</ul>`;

  it('bullets.maxItems: 7 пунктов > 6 → один L016 warn; 6 — чисто', async () => {
    const { issues } = await lintRendered(engine, 'bullets', bulletsBody(7));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'bullets',
      rule: 'L016',
      severity: 'warn',
      metrics: { constraint: 'maxItems', value: 7, limit: 6, slot: 'bullets', layout: 'bullets' },
    });
    expect(issues[0]?.message).toContain('«bullets»');
    expect(issues[0]?.message).toContain('maxItems');
    expect(issues[0]?.message).toContain('7 > 6');
    expect((await lintRendered(engine, 'bullets', bulletsBody(6))).issues).toEqual([]);
  });

  it('summary.maxItems: 6 пунктов > 5 → один L016 warn (без next, чтобы не зависеть от T1.3b); 5 — чисто', async () => {
    const summaryBody = (n: number) =>
      `${CLEAN_TITLE}<ul data-slot="points" data-id="points">${Array.from({ length: n }, (_, i) => `<li data-id="s${i + 1}">Вывод ${i + 1}</li>`).join('')}</ul>`;
    const { issues } = await lintRendered(engine, 'summary', summaryBody(6));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'points',
      rule: 'L016',
      severity: 'warn',
      metrics: { constraint: 'maxItems', value: 6, limit: 5, slot: 'points', layout: 'summary' },
    });
    expect(issues[0]?.message).toContain('6 > 5');
    expect((await lintRendered(engine, 'summary', summaryBody(5))).issues).toEqual([]);
  });

  it('T1.10 m1 (D5): summary.points как div с вложенным ul из 7 li → L016 (countListItems), 5 li — чисто', async () => {
    const pointsInDiv = (n: number) =>
      `${CLEAN_TITLE}<div data-slot="points" data-id="points"><ul>${Array.from({ length: n }, (_, i) => `<li data-id="d${i + 1}">Вывод ${i + 1}</li>`).join('')}</ul></div>`;
    const over = await lintRendered(engine, 'summary', pointsInDiv(7));
    expect(over.issues).toHaveLength(1);
    expect(over.issues[0]).toMatchObject({
      elementId: 'points',
      rule: 'L016',
      severity: 'warn',
      metrics: { constraint: 'maxItems', value: 7, limit: 5, slot: 'points', layout: 'summary' },
    });
    expect(over.issues[0]?.message).toContain('7 > 5');
    expect((await lintRendered(engine, 'summary', pointsInDiv(5))).issues).toEqual([]);
  });

  it('T1.5c (m8): maxItems — только слот-список points; summary.next с 6 пунктами молчит', async () => {
    const points = (n: number) =>
      `<ul data-slot="points" data-id="points">${Array.from({ length: n }, (_, i) => `<li data-id="s${i + 1}">Вывод ${i + 1}</li>`).join('')}</ul>`;
    // next — не слот-список (kind list не первый): 6 inline-пунктов в одном div не дают L016.
    const next = `<div data-slot="next" data-id="next">${Array.from({ length: 6 }, (_, i) => `<span>${i + 1}</span>`).join(' ')}</div>`;
    const clean = await lintRendered(engine, 'summary', `${CLEAN_TITLE}${points(3)}${next}`);
    expect(clean.issues).toEqual([]);
    // 6 пунктов в points + те же 6 в next → ровно одно L016 (points), next не считается.
    const over = await lintRendered(engine, 'summary', `${CLEAN_TITLE}${points(6)}${next}`);
    expect(over.issues.map((issue) => [issue.rule, issue.elementId])).toEqual([['L016', 'points']]);
    expect(over.issues[0]?.metrics).toMatchObject({ constraint: 'maxItems', value: 6, limit: 5, slot: 'points', layout: 'summary' });
    // Чистая функция: ul из 6 li в next при 3 пунктах в points → молчит.
    const nextList = `<ul data-slot="next" data-id="next">${Array.from({ length: 6 }, (_, i) => `<li data-id="n${i + 1}">Далее ${i + 1}</li>`).join('')}</ul>`;
    const slide = makeSlide(slideSource('summary', `${CLEAN_TITLE}${points(3)}${nextList}`));
    expect(runRules([rule('L016')], EMPTY_MEASUREMENTS, ctxFor('summary', { slide }), 's')).toEqual([]);
    const slideOver = makeSlide(slideSource('summary', `${CLEAN_TITLE}${points(6)}${nextList}`));
    const pure = runRules([rule('L016')], EMPTY_MEASUREMENTS, ctxFor('summary', { slide: slideOver }), 's');
    expect(pure.map((issue) => [issue.elementId, issue.metrics.slot])).toEqual([['points', 'points']]);
  });

  it('comparison.symmetricLists: left 2 / right 3 → один L016 warn с id и числами; 2/2 — чисто', async () => {
    const comparisonBody = (left: number, right: number) => `${CLEAN_TITLE}
      <div data-slot="left" data-id="left"><h3>Цикл</h3><ul>${Array.from({ length: left }, (_, i) => `<li data-id="left-${i + 1}">Пункт A${i + 1}</li>`).join('')}</ul></div>
      <div data-slot="right" data-id="right"><h3>Рекурсия</h3><ul>${Array.from({ length: right }, (_, i) => `<li data-id="right-${i + 1}">Пункт B${i + 1}</li>`).join('')}</ul></div>`;
    const { issues } = await lintRendered(engine, 'comparison', comparisonBody(2, 3));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'right',
      rule: 'L016',
      severity: 'warn',
      metrics: { constraint: 'symmetricLists', left: 2, right: 3, diff: 1, leftId: 'left', rightId: 'right', layout: 'comparison' },
    });
    expect(issues[0]?.message).toContain('«left» — 2');
    expect(issues[0]?.message).toContain('«right» — 3');
    // Nit T1.5c: «2 пункта» / «3 пункта», а не «2 пунктов».
    expect(issues[0]?.message).toContain('«left» — 2 пункта');
    expect(issues[0]?.message).toContain('«right» — 3 пункта');
    expect(issues[0]?.message).toContain('symmetricLists');
    expect((await lintRendered(engine, 'comparison', comparisonBody(2, 2))).issues).toEqual([]);
  });

  it('table.maxRows: 7 строк > 6 → один L016 warn; 6 — чисто', async () => {
    const tableBody = (rows: number) =>
      `${CLEAN_TITLE}<table data-slot="table" data-id="table"><thead><tr><th>Критерий</th><th>Значение</th></tr></thead><tbody>${Array.from({ length: rows - 1 }, (_, i) => `<tr><td>Строка ${i + 1}</td><td>Да</td></tr>`).join('')}</tbody></table>`;
    const { issues } = await lintRendered(engine, 'table', tableBody(7));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'table',
      rule: 'L016',
      severity: 'warn',
      metrics: { constraint: 'maxRows', rows: 7, columns: 2, maxRows: 6, layout: 'table' },
    });
    expect(issues[0]?.message).toContain('строк 7 > 6');
    const clean = await lintRendered(engine, 'table', tableBody(6));
    expect(clean.issues).toEqual([]);
  });

  it('table.maxColumns: 6 колонок > 5 → один L016 warn (без L010: таблица влезает по ширине)', async () => {
    const body = `${CLEAN_TITLE}<table data-slot="table" data-id="table"><thead><tr>${Array.from({ length: 6 }, (_, i) => `<th>Колонка ${i + 1}</th>`).join('')}</tr></thead><tbody><tr>${Array.from({ length: 6 }, () => '<td>Значение</td>').join('')}</tr></tbody></table>`;
    const { issues } = await lintRendered(engine, 'table', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'table',
      rule: 'L016',
      severity: 'warn',
      metrics: { constraint: 'maxColumns', columns: 6, maxColumns: 5 },
    });
    expect(issues[0]?.message).toContain('колонок 6 > 5');
  });

  it('table.maxCellChars: ячейка из 41 символа > 40 → один L016 warn', async () => {
    const body = `${CLEAN_TITLE}<table data-slot="table" data-id="table"><thead><tr><th>Критерий</th><th>Описание</th></tr></thead><tbody><tr><td>Скорость</td><td>${'а'.repeat(41)}</td></tr></tbody></table>`;
    const { issues } = await lintRendered(engine, 'table', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'table',
      rule: 'L016',
      severity: 'warn',
      metrics: { constraint: 'maxCellChars', maxCellChars: 41, maxCellCharsLimit: 40 },
    });
    expect(issues[0]?.message).toContain('символов в ячейке 41 > 40');
  });

  it('несколько превышенных лимитов таблицы → одно срабатывание L016 со всеми числами (чистая функция)', () => {
    // «длинное слово длинное слово длинное слово» = 41 видимый символ.
    const longCell = 'длинное слово '.repeat(3).trim();
    const bodyRows = Array.from(
      { length: 5 },
      (_, i) => `<tr><td>Строка ${i + 1}</td>${Array.from({ length: 5 }, () => '<td>Значение</td>').join('')}</tr>`,
    ).join('');
    const table = `<table data-slot="table" data-id="table"><thead><tr>${Array.from({ length: 6 }, (_, i) => `<th>Колонка ${i + 1}</th>`).join('')}</tr></thead><tbody><tr><td>${longCell}</td>${Array.from({ length: 5 }, () => '<td>Значение</td>').join('')}</tr>${bodyRows}</tbody></table>`;
    const slide = makeSlide(slideSource('table', `${CLEAN_TITLE}${table}`));
    const issues = runRules([rule('L016')], EMPTY_MEASUREMENTS, ctxFor('table', { slide }), 's');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.metrics).toMatchObject({ rows: 7, columns: 6, maxCellChars: 41, constraint: 'maxRows,maxColumns,maxCellChars' });
    expect(issues[0]?.message).toContain('строк 7 > 6');
    expect(issues[0]?.message).toContain('колонок 6 > 5');
    expect(issues[0]?.message).toContain('символов в ячейке 41 > 40');
  });

  it('пустые constraints / free / неизвестные лимиты (maxLines) → L016 молчит', () => {
    const l016 = rule('L016');
    const slide = makeSlide(slideSource('bullets', `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets">${Array.from({ length: 7 }, (_, i) => `<li data-id="b${i + 1}">Тезис ${i + 1}</li>`).join('')}</ul>`));
    expect(runRules([l016], EMPTY_MEASUREMENTS, ctxFor('bullets', { slide, constraints: {} }), 's')).toEqual([]);
    expect(runRules([l016], EMPTY_MEASUREMENTS, ctxFor('free', { slide, constraints: { maxItems: 1 } }), 's')).toEqual([]);
    // maxLines покрывает L011, а не L016.
    expect(runRules([l016], EMPTY_MEASUREMENTS, ctxFor('code-walk', { slide, constraints: { maxLines: 25 } }), 's')).toEqual([]);
  });
});

describe('T3.6 — table.caption: геометрия 6×5 + подпись в 1080px (Chromium)', () => {
  const TABLE_HEADERS = ['Критерий', 'Массив', 'Связный список', 'Хеш-таблица', 'Дерево'];
  const TABLE_ROWS = [
    ['Поиск элемента', 'O(n), без доп. памяти', 'O(n), обход узлов', 'O(1) в среднем', 'O(log n) в худшем'],
    ['Вставка в конец', 'O(n), копирование', 'O(1) при хвосте', 'O(1) в среднем', 'O(log n) в худшем'],
    ['Удаление элемента', 'O(n), сдвиг хвоста', 'O(n), поиск узла', 'O(1) в среднем', 'O(log n) в худшем'],
    ['Минимум и максимум', 'O(n) или O(1) с сортировкой', 'O(n), обход списка', 'O(n), обход таблицы', 'O(log n) в худшем'],
    ['Память на элемент', 'Только данные, компактно', 'Данные и два указателя', 'Ключ, значение, запас', 'Ключ, значение, ссылки'],
  ];
  const tableHtml = (headers: readonly string[], rows: readonly (readonly string[])[]): string =>
    `<table data-slot="table" data-id="table"><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
      .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`;
  const CAPTION = '<p data-slot="caption" data-id="caption">В среднем при хорошем распределении</p>';
  const BODY_WITH_CAPTION = `${CLEAN_TITLE}${tableHtml(TABLE_HEADERS, TABLE_ROWS)}${CAPTION}`;

  it('6×5 (ячейки до двух строк) + caption: 0 lint-замечаний; таблица по контенту 464.5px, подпись в нижней полосе (28px), всё внутри холста', async () => {
    const { html, issues } = await lintRendered(engine, 'table', BODY_WITH_CAPTION);
    expect(issues).toEqual([]);
    // DOM: 6 строк × 5 колонок и подпись в своём слоте.
    expect(html.match(/<tr>/g)).toHaveLength(6);
    expect(html.match(/<th>/g)).toHaveLength(5);
    expect(html).toContain('data-slot="caption"');

    const m = await engine.withPage(html, async (measure) => measure());
    const table = m.elements.find((e) => e.id === 'table');
    const caption = m.elements.find((e) => e.id === 'caption');
    expect(table, 'измерена таблица').toBeDefined();
    expect(caption, 'измерена подпись').toBeDefined();
    if (table === undefined || caption === undefined) return;

    // T3.7: таблица — по высоте строк (height: auto): 6×5 с ячейками до 2 строк = 464.5px
    // (было 728px растяжения на слот), низ 662.89. Ширина/левый край/верх прежние.
    expect(table.slot).toBe('table');
    expect(table.box.left).toBeCloseTo(96, 1);
    expect(table.box.top).toBeCloseTo(198.39, 1);
    expect(table.box.width).toBeCloseTo(1728, 1);
    expect(table.box.height).toBeCloseTo(464.5, 1);
    expect(table.box.top + table.box.height).toBeCloseTo(662.89, 1);
    expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth);
    expect(table.scrollHeight).toBeLessThanOrEqual(table.clientHeight);

    // T3.7: caption — в собственной нижней полосе (bottom: S), кегль --prs-size-caption 28px,
    // высота 28 × 1.4 = 39.2px → 944.81…984; таблица (низ 662.89) до подписи не достаёт.
    expect(caption.slot).toBe('caption');
    expect(caption.box.left).toBeCloseTo(96, 1);
    expect(caption.box.width).toBeCloseTo(1728, 1);
    expect(caption.box.height).toBeCloseTo(39.2, 1);
    expect(caption.box.top + caption.box.height).toBeCloseTo(984, 1);
    expect(caption.box.top).toBeCloseTo(944.81, 1);
    // Зазор ≥ 24px: таблица auto-height, поэтому у короткой таблицы он больше (281.9px).
    expect(caption.box.top - (table.box.top + table.box.height)).toBeGreaterThanOrEqual(24);
    expect(caption.scrollWidth).toBeLessThanOrEqual(caption.clientWidth);
    expect(caption.scrollHeight).toBeLessThanOrEqual(caption.clientHeight);

    // Everything stays inside the 1920×1080 canvas (no L013), and the caption is visibly muted/small.
    for (const el of [table, caption]) {
      expect(el.box.left).toBeGreaterThanOrEqual(0);
      expect(el.box.top).toBeGreaterThanOrEqual(0);
      expect(el.box.left + el.box.width).toBeLessThanOrEqual(1920);
      expect(el.box.top + el.box.height).toBeLessThanOrEqual(1080);
    }
    expect(caption.fontSize).toBeCloseTo(28, 1);
    expect(caption.color).toBe('rgb(89, 99, 110)');
  });

  it('T3.7: без caption таблица тоже по высоте строк (464.5px), не растянута на 785.59px; подписи нет', async () => {
    const body = `${CLEAN_TITLE}${tableHtml(TABLE_HEADERS, TABLE_ROWS)}`;
    const { html, issues } = await lintRendered(engine, 'table', body);
    expect(issues).toEqual([]);
    const m = await engine.withPage(html, async (measure) => measure());
    const table = m.elements.find((e) => e.id === 'table');
    expect(table, 'измерена таблица').toBeDefined();
    if (table === undefined) return;
    // Таблица занимает верх области тела по контенту: 198.39…662.89, а не всю полосу до 983.98.
    expect(table.box.left).toBeCloseTo(96, 1);
    expect(table.box.top).toBeCloseTo(198.39, 1);
    expect(table.box.width).toBeCloseTo(1728, 1);
    expect(table.box.height).toBeCloseTo(464.5, 1);
    expect(table.box.top + table.box.height).toBeCloseTo(662.89, 1);
    expect(table.box.top + table.box.height).toBeLessThan(984);
    expect(m.elements.some((e) => e.id === 'caption')).toBe(false);
  });

  it('граница ёмкости: 6×5 с 3-строчными ячейками (37–40 символов) наезжает на нижнюю подпись — L003, а не L002/L013', async () => {
    const longCell = 'Очень длинное описание ячейки таблицы';
    expect(longCell.length).toBeLessThanOrEqual(40);
    const stressRows = TABLE_ROWS.map(() => [longCell, longCell, longCell, longCell, longCell]);
    const stress = `${CLEAN_TITLE}${tableHtml(TABLE_HEADERS, stressRows)}${CAPTION}`;
    const stressRules = [rule('L003'), rule('L002'), rule('L013')];
    const withCaption = await lintRendered(engine, 'table', stress, { rules: stressRules });
    expect(withCaption.issues.map((issue) => issue.rule)).toEqual(['L003']);
    expect(withCaption.issues[0]).toMatchObject({ elementId: 'table', severity: 'error', metrics: { otherId: 'caption' } });
    // Тот же контент без caption влезает: таблица вырастает до 778px < 785.59px, L003 нет.
    const withoutCaption = await lintRendered(engine, 'table', `${CLEAN_TITLE}${tableHtml(TABLE_HEADERS, stressRows)}`, { rules: stressRules });
    expect(withoutCaption.issues).toEqual([]);

    // T3.7: таблица auto-height. Двухстрочная подпись над КОРОТКОЙ таблицей (низ ~589)
    // больше не пересекается с ней (полоса подписи 905.6…984) → 0 issues;
    // над высокой таблицей (3-строчные ячейки, низ 976) та же подпись наезжает → L003.
    const twoLineCaption =
      '<p data-slot="caption" data-id="caption">Очень длинная подпись к таблице, которая заведомо не помещается в одну строку на ширине контента 1728 пикселей при размере шрифта 24 пикселя и поэтому переносится на следующую строку, перекрывая область таблицы.</p>';
    const shortRows = TABLE_ROWS.map((_, i) => [`Строка ${i + 1}`, 'Да', 'Нет', 'Да', 'Нет']);
    const longCaption = await lintRendered(engine, 'table', `${CLEAN_TITLE}${tableHtml(TABLE_HEADERS, shortRows)}${twoLineCaption}`, { rules: stressRules });
    expect(longCaption.issues).toEqual([]);
    const longCaptionTall = await lintRendered(engine, 'table', `${CLEAN_TITLE}${tableHtml(TABLE_HEADERS, stressRows)}${twoLineCaption}`, { rules: stressRules });
    expect(longCaptionTall.issues.map((issue) => issue.rule)).toEqual(['L003']);
    expect(longCaptionTall.issues[0]).toMatchObject({ elementId: 'table', metrics: { otherId: 'caption' } });
  });
});

describe('L017 — слишком много слов в пункте', () => {
  it('дефект: 13 слов в li > 12 → один L017 warn с id и числами; 12 — чисто', async () => {
    const thirteen = 'слово '.repeat(13).trim();
    const twelve = 'слово '.repeat(12).trim();
    const body = (text: string) =>
      `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">${text}</li><li data-id="b2">Короткий пункт</li></ul>`;

    const { issues } = await lintRendered(engine, 'bullets', body(thirteen));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'b1',
      rule: 'L017',
      severity: 'warn',
      metrics: { words: 13, maxWords: 12, chars: 77, layout: 'bullets', slot: 'bullets' },
    });
    expect(issues[0]?.message).toContain('«b1»');
    expect(issues[0]?.message).toContain('13 слов > 12');
    expect(issues[0]?.message).toContain('bullets');
    expect(issues[0]?.message).toMatch(/длинн/);

    expect((await lintRendered(engine, 'bullets', body(twelve))).issues).toEqual([]);
  });

  it('несколько длинных пунктов → по срабатыванию на пункт; порог берётся из constraints', () => {
    const l017 = rule('L017');
    const text = (n: number) => 'слово '.repeat(n).trim();
    const slide = makeSlide(
      slideSource(
        'bullets',
        `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">${text(14)}</li><li data-id="b2">${text(5)}</li><li data-id="b3">${text(13)}</li></ul>`,
      ),
    );
    const issues = runRules([l017], EMPTY_MEASUREMENTS, ctxFor('bullets', { slide }), 's');
    expect(issues.map((issue) => issue.elementId)).toEqual(['b1', 'b3']);
    expect(issues.map((issue) => issue.metrics.words)).toEqual([14, 13]);

    const custom = runRules([l017], EMPTY_MEASUREMENTS, ctxFor('bullets', { slide, constraints: { maxWords: 4 } }), 's');
    expect(custom.map((issue) => issue.elementId)).toEqual(['b1', 'b2', 'b3']);
    expect(custom[1]?.message).toContain('5 слов > 4');
  });

  it('чисто: free и раскладки без maxWords → L017 молчит', () => {
    const l017 = rule('L017');
    const slide = makeSlide(
      slideSource('bullets', `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">${'слово '.repeat(20).trim()}</li></ul>`),
    );
    expect(runRules([l017], EMPTY_MEASUREMENTS, ctxFor('free', { slide }), 's')).toEqual([]);
    expect(runRules([l017], EMPTY_MEASUREMENTS, ctxFor('bullets', { slide, constraints: {} }), 's')).toEqual([]);
  });
});
