/**
 * Интеграция T1.5b с компилятором T1.3 и `lintDeck` (контракт для T1.7/T1.8):
 * `compileDeck` + `validateSlideAsFn()` + `createLintFn()` на чистой деке из всех
 * доступных раскладок; L008/L011 получают данные компилятора (`images`, `codeLines`);
 * `lintDeck(root)` — L015 один раз на деку, L012/L006 на невалидных слайдах из E225.
 *
 * T1.5c: clean-набор — все 15 шаблонов каталога (`getLayout(id).template`) через
 * `compileDeck + allRules` → 0 issues / 0 errors (тест «T1.5c (m5)» ниже);
 * ручная чистая дека из 13 раскладок остаётся как независимая проверка.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  LAYOUT_IDS,
  compileDeck,
  createEngine,
  createLintFn,
  getLayout,
  lintCompiledSlide,
  lintDeck,
  readDeck,
  validateSlideAsFn,
  type LintInput,
  type LoadedDeck,
  type LoadedSlide,
} from '@prs/core';
import {
  CLEAN_CODE,
  CLEAN_TITLE,
  DEFAULT_TOKENS,
  makeSlide,
  slideSource,
} from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let engine: ReturnType<typeof createEngine>;
let baseDir: string;
let cleanRoot: string;
let png: Buffer;

const BAD_TOKENS_CSS = '.prs-slide {\n  --prs-color-brand: #123456;\n}\n';

interface SlideSpec {
  readonly id: string;
  readonly layout: string;
  readonly body: string;
}

const PIC = '<img data-slot="image" data-id="image" src="../assets/pic.png" alt="Рисунок">';

/** Ручные чистые слайды 13 раскладок (без steps/summary; все 15 шаблонов — в тесте T1.5c (m5)). */
const CLEAN_SLIDES: readonly SlideSpec[] = [
  {
    id: 'title',
    layout: 'title',
    body: '<h1 data-slot="title" data-id="title">Чистый заголовок</h1><p data-slot="subtitle" data-id="subtitle">Подзаголовок доклада</p><p data-slot="meta" data-id="meta">Автор · 2026</p>',
  },
  {
    id: 'section',
    layout: 'section',
    body: '<p data-slot="number" data-id="number">01</p><h2 data-slot="title" data-id="title">Название раздела</h2>',
  },
  {
    id: 'bullets',
    layout: 'bullets',
    body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Первый тезис</li><li data-id="b2">Второй тезис</li><li data-id="b3">Третий тезис</li></ul>`,
  },
  {
    id: 'two-col',
    layout: 'two-col',
    body: `${CLEAN_TITLE}<div data-slot="left" data-id="left"><h3>Левая колонка</h3><p>Текст левой колонки</p></div><div data-slot="right" data-id="right"><h3>Правая колонка</h3><p>Текст правой колонки</p></div>`,
  },
  {
    id: 'code-walk',
    layout: 'code-walk',
    body: `${CLEAN_TITLE}<pre data-slot="code" data-id="code-main"><code class="language-ts">function bsearch(a: number[], x: number) {\n  return a.indexOf(x);\n}</code></pre><ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение к коду</li></ul>`,
  },
  { id: 'code-full', layout: 'code-full', body: `${CLEAN_TITLE}${CLEAN_CODE}` },
  { id: 'image-focus', layout: 'image-focus', body: `${CLEAN_TITLE}${PIC}` },
  {
    id: 'image-side',
    layout: 'image-side',
    body: `${CLEAN_TITLE}${PIC}<div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`,
  },
  {
    id: 'table',
    layout: 'table',
    body: `${CLEAN_TITLE}<table data-slot="table" data-id="table"><thead><tr><th>Критерий</th><th>Вариант A</th><th>Вариант B</th></tr></thead><tbody><tr><td>Скорость</td><td>Высокая</td><td>Средняя</td></tr><tr><td>Память</td><td>O(n)</td><td>O(log n)</td></tr></tbody></table>`,
  },
  {
    id: 'comparison',
    layout: 'comparison',
    body: `${CLEAN_TITLE}<div data-slot="left" data-id="left"><h3>Цикл</h3><ul><li data-id="left-1">Нет риска переполнения стека</li><li data-id="left-2">Чуть быстрее на практике</li></ul></div><div data-slot="right" data-id="right"><h3>Рекурсия</h3><ul><li data-id="right-1">Ближе к математическому описанию</li><li data-id="right-2">Нужен базовый случай</li></ul></div>`,
  },
  {
    id: 'quote',
    layout: 'quote',
    body: '<blockquote data-slot="text" data-id="quote">Короткая цитата, которая задаёт тон.</blockquote><p data-slot="author" data-id="author">— Автор цитаты</p>',
  },
  {
    id: 'diagram',
    layout: 'diagram',
    body: `${CLEAN_TITLE}<pre class="mermaid" data-slot="diagram" data-id="flow">flowchart LR\n  A[Начало] --&gt; B[Конец]</pre>`,
  },
  {
    id: 'free',
    layout: 'free',
    body: '<h2 data-id="title">Свободный слайд</h2><p data-id="body">Текст свободного слайда</p>',
  },
];

function writeDeck(root: string, slides: readonly SlideSpec[], options: { tokensCss?: string } = {}): void {
  mkdirSync(join(root, 'slides'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'assets', 'pic.png'), png);
  // Шаблоны каталога image-side/image-focus ссылаются на ../assets/image.png.
  writeFileSync(join(root, 'assets', 'image.png'), png);
  writeFileSync(
    join(root, 'deck.yaml'),
    ['format: 1', 'id: lint-test', 'title: Тестовая дека', 'theme: default', 'aspect: 16:9', ''].join('\n'),
    'utf8',
  );
  slides.forEach((slide, index) => {
    const file = `slides/${String(index + 1).padStart(2, '0')}-${slide.id}.html`;
    const source = slideSource(slide.layout, slide.body, slide.id);
    writeFileSync(join(root, file), source, 'utf8');
  });
  if (options.tokensCss !== undefined) {
    mkdirSync(join(root, 'theme'), { recursive: true });
    writeFileSync(join(root, 'theme', 'tokens.css'), options.tokensCss, 'utf8');
  }
}

/** `LoadedDeck` для `compileDeck` из inline-слайдов (без чтения с диска). */
function loadedDeck(root: string, specs: readonly SlideSpec[]): LoadedDeck {
  const slides = specs.map((spec) => makeSlide(slideSource(spec.layout, spec.body, spec.id), spec.id, `slides/${spec.id}.html`));
  return {
    id: 'lint-test',
    slug: 'lint-test',
    title: 'Тестовая дека',
    theme: 'default',
    root,
    format: 1,
    slides,
    warnings: [],
  } as LoadedDeck;
}

async function compileWithLint(deck: LoadedDeck) {
  return compileDeck(deck, { engine, validate: validateSlideAsFn(), lint: createLintFn() });
}

beforeAll(async () => {
  engine = createEngine();
  baseDir = mkdtempSync(join(tmpdir(), 'prs-lint-rules-'));
  cleanRoot = join(baseDir, 'clean');
  png = await engine.screenshot(
    '<!doctype html><html><body style="margin:0;width:1920px;height:1080px;background:linear-gradient(135deg,#2563eb,#eef1f4)"></body></html>',
  );
  writeDeck(cleanRoot, CLEAN_SLIDES);
});

afterAll(async () => {
  await engine.close();
  rmSync(baseDir, { recursive: true, force: true });
});

describe('compileDeck + validateSlideAsFn + createLintFn (контракт T1.3 → T1.5b)', () => {
  it('чистая дека из 13 раскладок: 0 ошибок компиляции и 0 lint-issues (0 ложных)', async () => {
    const deck = readDeck(cleanRoot);
    expect(deck.slides.map((slide) => slide.layout)).toEqual(CLEAN_SLIDES.map((slide) => slide.layout));
    const compiled = await compileWithLint(deck);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    expect(compiled.slides).toHaveLength(CLEAN_SLIDES.length);
    const table = compiled.slides.map((item) => ({
      id: item.slide.id,
      layout: item.slide.layout,
      issues: item.lint.map((issue) => `${issue.rule} ${issue.elementId ?? '-'}: ${issue.message}`),
    }));
    expect(table).toEqual(CLEAN_SLIDES.map((slide) => ({ id: slide.id, layout: slide.layout, issues: [] })));
    // L008/L011 получили данные компилятора: чистые картинки и код в лимите.
    const imageSlide = compiled.slides.find((item) => item.slide.id === 'image-side');
    expect(imageSlide?.images).toHaveLength(1);
    expect(imageSlide?.images[0]?.natural).toEqual({ width: 1920, height: 1080 });
    expect(imageSlide?.images[0]?.distortion).toBeUndefined();
    const codeSlide = compiled.slides.find((item) => item.slide.id === 'code-walk');
    expect(codeSlide?.codeLines).toEqual({ 'code-main': 3 });
  });

  it('L011 через компилятор: code-walk 19 строк > 18 → ровно один L011 warn (codeLines из transformSlide)', async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
    const spec = (n: number): SlideSpec => ({
      id: 'code-walk',
      layout: 'code-walk',
      body: `${CLEAN_TITLE}<pre data-slot="code" data-id="code-main"><code class="language-ts">${lines(n)}</code></pre><ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение к коду</li></ul>`,
    });
    const over = await compileWithLint(loadedDeck(cleanRoot, [spec(19)]));
    expect(over.errors).toEqual([]);
    expect(over.slides[0]?.codeLines).toEqual({ 'code-main': 19 });
    const issues = over.slides[0]?.lint ?? [];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      slideId: 'code-walk',
      elementId: 'code-main',
      rule: 'L011',
      severity: 'warn',
      metrics: { lines: 19, maxLines: 18, overflowLines: 1, layout: 'code-walk' },
    });
    expect(issues[0]?.message).toContain('19 строк > 18');

    // 18 строк — в пределах измеренной ёмкости слота: ни L011, ни L002 (код — зона L011).
    const within = await compileWithLint(loadedDeck(cleanRoot, [spec(18)]));
    expect(within.errors).toEqual([]);
    expect(within.slides[0]?.lint).toEqual([]);
    // 18 строк + завершающий \n — те же 18 логических строк (пустая строка Shiki не считается).
    const withNewline = await compileWithLint(
      loadedDeck(cleanRoot, [
        {
          id: 'code-walk',
          layout: 'code-walk',
          body: `${CLEAN_TITLE}<pre data-slot="code" data-id="code-main"><code class="language-ts">${lines(18)}\n</code></pre><ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение к коду</li></ul>`,
        },
      ]),
    );
    expect(withNewline.errors).toEqual([]);
    expect(withNewline.slides[0]?.codeLines).toEqual({ 'code-main': 18 });
    expect(withNewline.slides[0]?.lint).toEqual([]);
  });

  it('T1.5c: code-full — шрифт 24px, ёмкость 20 строк: 20 → чисто, 21 → L011, 19 (слайд реальной деки) → чисто и без L002', async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
    const spec = (n: number): SlideSpec => ({
      id: 'code-full',
      layout: 'code-full',
      body: `${CLEAN_TITLE}<pre data-slot="code" data-id="code-main"><code class="language-ts">${lines(n)}</code></pre>`,
    });
    const twenty = await compileWithLint(loadedDeck(cleanRoot, [spec(20)]));
    expect(twenty.errors).toEqual([]);
    expect(twenty.slides[0]?.codeLines).toEqual({ 'code-main': 20 });
    expect(twenty.slides[0]?.lint).toEqual([]);
    const pre20 = twenty.slides[0]?.measurements?.elements.find((el) => el.id === 'code-main');
    expect(pre20?.fontSize).toBe(24);
    expect(pre20?.scrollHeight).toBeLessThanOrEqual(pre20?.clientHeight ?? 0);

    const over = await compileWithLint(loadedDeck(cleanRoot, [spec(21)]));
    expect(over.errors).toEqual([]);
    expect(over.slides[0]?.codeLines).toEqual({ 'code-main': 21 });
    const issues = over.slides[0]?.lint ?? [];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      slideId: 'code-full',
      elementId: 'code-main',
      rule: 'L011',
      severity: 'warn',
      metrics: { lines: 21, maxLines: 20, overflowLines: 1, layout: 'code-full' },
    });
    expect(issues[0]?.message).toContain('21 строк > 20');
    const pre21 = over.slides[0]?.measurements?.elements.find((el) => el.id === 'code-main');
    // T3.7: карточка auto-height — 21 строка = 806px > 785.59 области тела (низ 1004.39 < 1080);
    // переполнение видно по боксу, а не scrollHeight (L002/L013 не дублируют L011).
    expect(pre21?.box.height).toBeGreaterThan(785.59);
    expect(pre21?.scrollHeight).toBeLessThanOrEqual(pre21?.clientHeight ?? 0);

    // 19 строк — как в 07-code-full-ts реальной деки: помещаются, ни L011, ни L002.
    const nineteen = await compileWithLint(loadedDeck(cleanRoot, [spec(19)]));
    expect(nineteen.errors).toEqual([]);
    expect(nineteen.slides[0]?.codeLines).toEqual({ 'code-main': 19 });
    expect(nineteen.slides[0]?.lint).toEqual([]);
    const pre19 = nineteen.slides[0]?.measurements?.elements.find((el) => el.id === 'code-main');
    expect(pre19?.scrollHeight).toBeLessThanOrEqual(pre19?.clientHeight ?? 0);
  });

  it('L008 через компилятор: image-side с width=640 height=480 при натуральных 1920×1080 → contain → 0 L008; object-fit: fill → L008 по измеренному боксу', async () => {
    const spec: SlideSpec = {
      id: 'image-side',
      layout: 'image-side',
      body: `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="../assets/pic.png" alt="Рисунок" width="640" height="480"><div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`,
    };
    const compiled = await compileWithLint(loadedDeck(cleanRoot, [spec]));
    expect(compiled.errors).toEqual([]);
    const image = compiled.slides[0]?.images[0];
    expect(image?.declared).toEqual({ width: 640, height: 480 });
    expect(image?.natural).toEqual({ width: 1920, height: 1080 });
    // distortion в метаданных компилятора — fallback по атрибутам (25%).
    expect(image?.distortion).toBeCloseTo(0.25, 5);
    // Шаблонный img-слот получает object-fit: contain → искажения нет, несмотря на атрибуты.
    expect(compiled.slides[0]?.lint).toEqual([]);
    const measured = compiled.slides[0]?.measurements?.elements.find((el) => el.id === 'image');
    expect(measured?.objectFit).toBe('contain');
    expect(measured?.complete).toBe(true);
    expect(measured?.naturalWidth).toBe(1920);

    // Явный object-fit: fill (inline) — бокс 832×785.59 при натуральных 16:9: 40.43% → L008.
    const fillSpec: SlideSpec = {
      ...spec,
      body: `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="../assets/pic.png" alt="Рисунок" width="640" height="480" style="object-fit: fill"><div data-slot="text" data-id="text"><h3>Подзаголовок</h3><p>Поясняющий текст</p></div>`,
    };
    const filled = await compileWithLint(loadedDeck(cleanRoot, [fillSpec]));
    expect(filled.errors).toEqual([]);
    const issues = filled.slides[0]?.lint ?? [];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      rule: 'L008',
      severity: 'warn',
      elementId: 'image',
      metrics: {
        source: 'box',
        distortion: 0.4043,
        distortionPct: 40.43,
        measuredWidth: 832,
        measuredHeight: 785.59,
        naturalWidth: 1920,
        naturalHeight: 1080,
        objectFit: 'fill',
      },
    });
    expect(issues[0]?.message).toContain('измеренный бокс 832×785.59');
    expect(issues[0]?.message).toContain('1920×1080');
    expect(issues[0]?.message).toContain('40.43% > 2%');
    expect(issues[0]?.message).toContain('object-fit: fill');
  });

  it('T1.5c (m5): clean-набор — все 15 шаблонов каталога через compileDeck + allRules → 0 errors / 0 issues; lintDeck → []', async () => {
    const root = join(baseDir, 'catalog-clean');
    const specs: SlideSpec[] = LAYOUT_IDS.map((id) => {
      const def = getLayout(id);
      if (def === undefined) throw new Error(`Нет раскладки ${id}`);
      return { id, layout: id, body: def.template };
    });
    expect(specs).toHaveLength(15);
    writeDeck(root, specs);
    const compiled = await compileWithLint(readDeck(root));
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    expect(compiled.slides).toHaveLength(15);
    const table = compiled.slides.map((item) => ({
      id: item.slide.id,
      layout: item.slide.layout,
      issues: item.lint.map((issue) => `${issue.rule} ${issue.elementId ?? '-'}: ${issue.message}`),
    }));
    expect(table).toEqual(specs.map((spec) => ({ id: spec.id, layout: spec.layout, issues: [] })));
    // Шаблоны с картинками: реальный PNG 16:9 загружен, object-fit: contain, 0 L008.
    for (const id of ['image-side', 'image-focus']) {
      const slide = compiled.slides.find((item) => item.slide.id === id);
      const image = slide?.measurements?.elements.find((el) => el.id === 'image');
      expect(image?.objectFit, id).toBe('contain');
      expect(image?.complete, id).toBe(true);
      expect(image?.naturalWidth, id).toBe(1920);
    }
    const linted = await lintDeck(root, { engine });
    expect(linted.errors).toEqual([]);
    expect(linted.issues).toEqual([]);
    expect(linted.summary).toEqual({ errors: 0, warnings: 0 });
    expect(linted.slides.map((slide) => [slide.id, slide.issues])).toEqual(specs.map((spec) => [spec.id, []]));
  });

  it('compileDeck с validateSlideAsFn: невалидный слайд → E225, не рендерится; чистый слайд компилируется; lint не вызывается для невалидного', async () => {
    const symptoms = await compileWithLint(
      loadedDeck(cleanRoot, [
        { id: 'bad', layout: 'free', body: '<h2 data-id="title">T</h2><widget data-id="w">x</widget>' },
        { id: 'good', layout: 'bullets', body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>` },
      ]),
    );
    expect(symptoms.errors.map((error) => error.code)).toEqual(['E225']);
    const error = symptoms.errors[0];
    expect(error?.details?.['slideId']).toBe('bad');
    const issues = error?.details?.['issues'] as Array<{ rule: string; elementId?: string }>;
    expect(issues.map((issue) => issue.rule)).toEqual(['L012']);
    expect(symptoms.slides.map((item) => item.slide.id)).toEqual(['good']);
    expect(symptoms.slides[0]?.staticHtml).toBeDefined();
    expect(symptoms.slides[0]?.lint).toEqual([]);
  });

  it('lintCompiledSlide без measurements (measure:false): DOM-правила не выполняются, структурные (L016) и validate-прокси работают', () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets">${Array.from({ length: 7 }, (_, i) => `<li data-id="b${i + 1}">Тезис ${i + 1}</li>`).join('')}</ul>`;
    const slide: LoadedSlide = makeSlide(slideSource('bullets', body));
    const input: LintInput = {
      slide,
      staticHtml: '',
      measurements: undefined,
      codeLines: {},
      images: [],
      tokens: DEFAULT_TOKENS,
    };
    const issues = lintCompiledSlide(input);
    // L016 (структура) срабатывает; L005/L007/L009 и прочие DOM-правила — нет.
    expect(issues.map((issue) => issue.rule)).toEqual(['L016']);
    expect(issues[0]?.elementId).toBe('bullets');

    // Без measurements HTML-слайд без заголовка не получает L007 (это DOM-правило).
    const noTitle: LoadedSlide = makeSlide(slideSource('code-full', CLEAN_CODE));
    expect(lintCompiledSlide({ ...input, slide: noTitle, codeLines: { 'code-main': 2 } })).toEqual([]);
  });
});

describe('lintDeck(root, opts) → { issues, summary, slides, errors }', () => {
  it('чистая дека (13 раскладок) → 0 issues, 0 errors; внешний engine переиспользуется и не закрывается', async () => {
    const first = await lintDeck(cleanRoot, { engine });
    expect(first.issues).toEqual([]);
    expect(first.summary).toEqual({ errors: 0, warnings: 0 });
    expect(first.errors).toEqual([]);
    expect(first.slides.map((slide) => slide.id)).toEqual(CLEAN_SLIDES.map((slide) => slide.id));
    expect(first.slides.every((slide) => slide.issues.length === 0)).toBe(true);
    expect(engine.launches).toBe(1);
    // Движок после lintDeck с внешним engine продолжает работать (не закрыт).
    const again = await lintDeck(cleanRoot, { engine });
    expect(again.issues).toEqual([]);
    expect(engine.launches).toBe(1);
  });

  it('дефект L016: 7 пунктов bullets → один L016 warn; summary { errors: 0, warnings: 1 }; slides[0].issues', async () => {
    const root = join(baseDir, 'defect-l016');
    writeDeck(root, [
      {
        id: 'defect',
        layout: 'bullets',
        body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets">${Array.from({ length: 7 }, (_, i) => `<li data-id="b${i + 1}">Тезис ${i + 1}</li>`).join('')}</ul>`,
      },
    ]);
    const result = await lintDeck(root, { engine });
    expect(result.errors).toEqual([]);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ slideId: 'defect', elementId: 'bullets', rule: 'L016', severity: 'warn' });
    expect(result.summary).toEqual({ errors: 0, warnings: 1 });
    expect(result.slides).toHaveLength(1);
    expect(result.slides[0]).toMatchObject({ id: 'defect', layout: 'bullets' });
    expect(result.slides[0]?.issues).toEqual(result.issues);
  });

  it('L015 один раз на деку (theme/tokens.css), не на каждый слайд; собственный engine создаётся и закрывается', async () => {
    const root = join(baseDir, 'bad-tokens');
    const cleanBullet: SlideSpec = {
      id: 'clean',
      layout: 'bullets',
      body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>`,
    };
    writeDeck(root, [cleanBullet, { ...cleanBullet, id: 'clean-two' }], { tokensCss: BAD_TOKENS_CSS });
    const result = await lintDeck(root); // без engine: lintDeck создаёт свой и закрывает
    // T1.9 п.1: невалидный tokens.css — deck-level E219 ровно один раз; слайды всё
    // равно компилируются (fallback на токены бандла), поэтому L016/L012 видны сразу.
    expect(result.errors.map((error) => error.code)).toEqual(['E219']);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ code: 'E219', file: 'theme/tokens.css', line: 2, column: 3 });
    expect(result.errors[0]?.message).toContain('--prs-color-brand');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ slideId: 'theme/tokens.css', rule: 'L015', severity: 'error' });
    expect(result.issues[0]?.message).toContain('--prs-color-brand');
    expect(result.issues.filter((issue) => issue.rule === 'L015')).toHaveLength(1);
    expect(result.slides).toHaveLength(2);
    expect(result.slides.every((slide) => slide.issues.length === 0)).toBe(true);
    expect(result.summary).toEqual({ errors: 1, warnings: 0 });
  });

  it('T1.9 п.1: невалидный tokens.css → errors = [E219] один раз, L015 один раз и L016 для слайда с дефектом (слайды компилируются на fallback-токенах)', async () => {
    const root = join(baseDir, 'bad-tokens-defect');
    writeDeck(
      root,
      [
        {
          id: 'defect',
          layout: 'bullets',
          body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets">${Array.from({ length: 7 }, (_, i) => `<li data-id="b${i + 1}">Тезис ${i + 1}</li>`).join('')}</ul>`,
        },
        {
          id: 'clean',
          layout: 'bullets',
          body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>`,
        },
      ],
      { tokensCss: BAD_TOKENS_CSS },
    );
    const result = await lintDeck(root, { engine });
    expect(result.errors.map((error) => error.code)).toEqual(['E219']);
    expect(result.errors).toHaveLength(1);
    expect(result.issues.map((issue) => [issue.rule, issue.slideId, issue.severity])).toEqual([
      ['L015', 'theme/tokens.css', 'error'],
      ['L016', 'defect', 'warn'],
    ]);
    expect(result.issues.filter((issue) => issue.rule === 'L015')).toHaveLength(1);
    expect(result.slides.map((slide) => slide.id)).toEqual(['defect', 'clean']);
    expect(result.slides[0]?.issues.map((issue) => issue.rule)).toEqual(['L016']);
    expect(result.slides[1]?.issues).toEqual([]);
    expect(result.summary).toEqual({ errors: 1, warnings: 1 });
  });

  it('невалидный слайд (L012): issue из E225.details.issues, errors содержит E225; валидный слайд компилируется; L015 нет', async () => {
    const root = join(baseDir, 'bad-markup');
    writeDeck(root, [
      { id: 'bad', layout: 'free', body: '<h2 data-id="title">T</h2><widget data-id="w">x</widget>' },
      { id: 'good', layout: 'bullets', body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>` },
    ]);
    const result = await lintDeck(root, { engine });
    expect(result.errors.map((error) => error.code)).toEqual(['E225']);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ slideId: 'bad', elementId: 'w', rule: 'L012', severity: 'error' });
    expect(result.issues[0]?.message).toContain('<widget>');
    expect(result.slides.map((slide) => slide.id)).toEqual(['bad', 'good']);
    expect(result.slides[0]?.issues).toEqual(result.issues);
    expect(result.slides[1]?.issues).toEqual([]);
    expect(result.summary).toEqual({ errors: 1, warnings: 0 });
  });

  it('невалидный слайд (L006): пустой обязательный слот → issue L006 из E225', async () => {
    const root = join(baseDir, 'empty-slot');
    writeDeck(root, [
      { id: 'empty', layout: 'bullets', body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"></ul>` },
    ]);
    const result = await lintDeck(root, { engine });
    expect(result.errors.map((error) => error.code)).toEqual(['E225']);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({ slideId: 'empty', elementId: 'bullets', rule: 'L006', severity: 'error' });
    expect(result.issues[0]?.message).toContain('«bullets»');
    expect(result.slides[0]?.issues).toEqual(result.issues);
  });

  it('T1.5c: невалидный слайд → warn-issues валидации тоже в issues (E225.details.warnings); errors фильтруются по slide', async () => {
    const root = join(baseDir, 'invalid-with-warnings');
    writeDeck(root, [
      // L006 (пустой слот) + L014 warn (data-fragment="abc" вне steps/free): слайд невалиден.
      { id: 'bad', layout: 'bullets', body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets" data-fragment="abc"></ul>` },
      { id: 'good', layout: 'bullets', body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>` },
    ]);
    const result = await lintDeck(root, { engine });
    expect(result.errors.map((error) => error.code)).toEqual(['E225']);
    const e225 = result.errors[0];
    expect(e225?.details?.['slideId']).toBe('bad');
    // details.issues — только ошибки валидации; warn отдельно в details.warnings.
    expect((e225?.details?.['issues'] as Array<{ rule: string }>).map((issue) => issue.rule)).toEqual(['L006']);
    expect((e225?.details?.['warnings'] as Array<{ rule: string }>).map((issue) => issue.rule)).toEqual(['L014']);
    // В issues попадают и error, и warn; сортировка по rule (L006 → L014).
    expect(result.issues.map((issue) => [issue.rule, issue.slideId, issue.severity, issue.elementId])).toEqual([
      ['L006', 'bad', 'error', 'bullets'],
      ['L014', 'bad', 'warn', 'bullets'],
    ]);
    expect(result.summary).toEqual({ errors: 1, warnings: 1 });
    expect(result.slides.map((slide) => [slide.id, slide.issues.map((issue) => issue.rule)])).toEqual([
      ['bad', ['L006', 'L014']],
      ['good', []],
    ]);
    // errors фильтруются по slide: E225 «bad» не попадает в выборку good.
    const onlyGood = await lintDeck(root, { engine, slide: 'good' });
    expect(onlyGood.slides.map((slide) => slide.id)).toEqual(['good']);
    expect(onlyGood.issues).toEqual([]);
    expect(onlyGood.errors).toEqual([]);
    const onlyBad = await lintDeck(root, { engine, slide: 'bad' });
    expect(onlyBad.errors.map((error) => error.code)).toEqual(['E225']);
    expect(onlyBad.issues.map((issue) => issue.rule)).toEqual(['L006', 'L014']);
    const missing = await lintDeck(root, { engine, slide: 'nope' });
    expect(missing.errors).toEqual([]);
    expect(missing.issues).toEqual([]);
  });

  it('T1.5c: битая картинка — компилятор даёт E601 (не L008); E6xx привязан к слайду и фильтруется по slide', async () => {
    const root = join(baseDir, 'broken-image');
    writeDeck(root, [
      {
        id: 'broken',
        layout: 'image-side',
        body: `${CLEAN_TITLE}<img data-slot="image" data-id="image" src="../assets/missing.png" alt="Рисунок"><div data-slot="text" data-id="text"><h3>Заголовок</h3><p>Текст</p></div>`,
      },
      { id: 'clean', layout: 'bullets', body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>` },
    ]);
    const compiled = await compileWithLint(readDeck(root));
    expect(compiled.errors.map((error) => error.code)).toEqual(['E601']);
    expect(compiled.slides.map((item) => item.slide.id)).toEqual(['clean']);
    expect(compiled.slides[0]?.lint).toEqual([]);
    const all = await lintDeck(root, { engine });
    expect(all.errors.map((error) => [error.code, error.file])).toEqual([['E601', 'slides/01-broken.html']]);
    expect(all.issues).toEqual([]);
    expect(all.slides.map((slide) => [slide.id, slide.issues])).toEqual([
      ['broken', []],
      ['clean', []],
    ]);
    const cleanOnly = await lintDeck(root, { engine, slide: 'clean' });
    expect(cleanOnly.errors).toEqual([]);
    expect(cleanOnly.issues).toEqual([]);
    const brokenOnly = await lintDeck(root, { engine, slide: 'broken' });
    expect(brokenOnly.errors.map((error) => error.code)).toEqual(['E601']);
    expect(brokenOnly.issues).toEqual([]);
  });

  it('опция slide: только выбранный слайд; L016 считается по нему; L015 (дека) остаётся', async () => {
    const root = join(baseDir, 'filter');
    writeDeck(
      root,
      [
        {
          id: 'defect',
          layout: 'bullets',
          body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets">${Array.from({ length: 7 }, (_, i) => `<li data-id="b${i + 1}">Тезис ${i + 1}</li>`).join('')}</ul>`,
        },
        { id: 'clean', layout: 'bullets', body: `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>` },
      ],
      { tokensCss: BAD_TOKENS_CSS },
    );
    const cleanOnly = await lintDeck(root, { engine, slide: 'clean' });
    expect(cleanOnly.slides.map((slide) => slide.id)).toEqual(['clean']);
    expect(cleanOnly.issues.map((issue) => issue.rule)).toEqual(['L015']); // тема — на уровне деки
    expect(cleanOnly.errors.map((error) => error.code)).toEqual(['E219']);
    const defectOnly = await lintDeck(root, { engine, slide: 'defect' });
    expect(defectOnly.slides.map((slide) => slide.id)).toEqual(['defect']);
    expect(defectOnly.issues.map((issue) => issue.rule)).toEqual(['L015', 'L016']);
    expect(defectOnly.errors.map((error) => error.code)).toEqual(['E219']);
    expect(defectOnly.summary).toEqual({ errors: 1, warnings: 1 });
    const missing = await lintDeck(root, { engine, slide: 'nope' });
    expect(missing.slides).toEqual([]);
    expect(missing.issues.map((issue) => issue.rule)).toEqual(['L015']);
    expect(missing.errors.map((error) => error.code)).toEqual(['E219']);
  });
});
