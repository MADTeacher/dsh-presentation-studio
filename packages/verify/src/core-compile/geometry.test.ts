import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  LAYOUT_IDS,
  compileDeck,
  createEngine,
  createLintFn,
  getLayout,
  readDeck,
  validateSlide,
  validateSlideAsFn,
  type ElementMetrics,
  type RenderEngine,
} from '@prs/core';

import { catalogSource, deck, png2x1, slide } from './fixture';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

let engine: RenderEngine;
let root: string;

beforeAll(async () => {
  engine = createEngine();
  root = mkdtempSync(join(tmpdir(), 'prs-geometry-'));
  writeFileSync(join(root, 'deck.yaml'), 'id: geometry\ntitle: Геометрия\n');
  mkdirSync(join(root, 'slides'));
  mkdirSync(join(root, 'assets'));
  // image-focus / image-side templates reference ../assets/image.png (valid 2×1 PNG).
  writeFileSync(join(root, 'assets', 'image.png'), png2x1());
  LAYOUT_IDS.forEach((id, index) => {
    writeFileSync(join(root, 'slides', `${String(index + 1).padStart(2, '0')}-${id}.html`), catalogSource(id, 'template'));
  });
});

/** Run a measurement script in Chromium on a compiled static slide (T3.7 vision fixes). */
async function probeSlide<T>(html: string, script: string): Promise<T> {
  const result = (await engine.withPage(html, async (_measure, page) => page.evaluate(script))) as T | null;
  expect(result).not.toBeNull();
  return result as T;
}

/**
 * T3.7 — Chromium-замеры системной вёрстки по vision-ревью реальной деки №2:
 * таблицы (строки по контенту, вертикальное центрирование), code-карточки
 * (auto-height), подписи ≥ 18px в PNG 1280 (28px CSS; 18.7px), инлайн-код 0.9em
 * и без лишнего зазора, KaTeX в h2 = кегль/цвет заголовка, two-col — общий
 * верх контента колонок. Значения — измеренные (Chromium, canvas 1920×1080).
 */
describe('T3.7: системная вёрстка по vision-ревью — Chromium-замеры', () => {
  // Те же 6×5, что в T3.6 structure.test.ts: ячейки до 2 строк (≤ 40 символов), таблица 464.5px.
  const TABLE_HEADERS = ['Критерий', 'Массив', 'Связный список', 'Хеш-таблица', 'Дерево'];
  const tableRows = [
    ['Поиск элемента', 'O(n), без доп. памяти', 'O(n), обход узлов', 'O(1) в среднем', 'O(log n) в худшем'],
    ['Вставка в конец', 'O(n), копирование', 'O(1) при хвосте', 'O(1) в среднем', 'O(log n) в худшем'],
    ['Удаление элемента', 'O(n), сдвиг хвоста', 'O(n), поиск узла', 'O(1) в среднем', 'O(log n) в худшем'],
    ['Минимум и максимум', 'O(n) или O(1) с сортировкой', 'O(n), обход списка', 'O(n), обход таблицы', 'O(log n) в худшем'],
    ['Память на элемент', 'Только данные, компактно', 'Данные и два указателя', 'Ключ, значение, запас', 'Ключ, значение, ссылки'],
  ];
  const tableHtml = `<table data-slot="table" data-id="table"><thead><tr>${TABLE_HEADERS.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${tableRows
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;

  it('таблица 6×5: строки по контенту (~64 / ~103px), ячейки vertical-align: middle, бокс 464.5px, не растянут на 785.59px', async () => {
    const source = inlineSource('t37-table', 'table', `<h2 data-slot="title" data-id="title">Таблица T3.7</h2>${tableHtml}`);
    const compiled = await compileInline([source]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    expect(compiled.slides[0]?.lint).toEqual([]);
    type Probe = {
      table: { top: number; bottom: number; height: number; scrollHeight: number; clientHeight: number };
      rows: { height: number; cells: { verticalAlign: string; gapTop: number; gapBottom: number }[] }[];
    };
    const p = await probeSlide<Probe>(
      compiled.slides[0]!.staticHtml!,
      `(() => {
        const r2 = (v) => Math.round(v * 100) / 100;
        const contentRect = (el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          const rs = [...range.getClientRects()].filter((x) => x.width > 0 && x.height > 0);
          return { top: Math.min(...rs.map((x) => x.top)), bottom: Math.max(...rs.map((x) => x.bottom)) };
        };
        const table = document.querySelector('table');
        const tr = table.getBoundingClientRect();
        return {
          table: { top: r2(tr.top), bottom: r2(tr.bottom), height: r2(tr.height), scrollHeight: table.scrollHeight, clientHeight: table.clientHeight },
          rows: [...table.querySelectorAll('tr')].map((row) => ({
            height: r2(row.getBoundingClientRect().height),
            cells: [...row.children].map((cell) => {
              const c = cell.getBoundingClientRect();
              const cr = contentRect(cell);
              return { verticalAlign: getComputedStyle(cell).verticalAlign, gapTop: r2(cr.top - c.top), gapBottom: r2(c.bottom - cr.bottom) };
            }),
          })),
        };
      })()`,
    );
    expect(p.rows).toHaveLength(6);
    // Было: таблица растянута на 785.59px, строки 95–165px, текст прижат к верху (gapBottom 90–191px).
    expect(p.table.top).toBeCloseTo(198.39, 1);
    // Заголовок и однострочные строки — ~64px; строки с 2-строчными ячейками — ~103px.
    for (const index of [0, 1, 2, 3]) {
      expect(p.rows[index]!.height).toBeGreaterThan(60);
      expect(p.rows[index]!.height).toBeLessThan(70);
    }
    for (const index of [4, 5]) {
      expect(p.rows[index]!.height).toBeGreaterThan(95);
      expect(p.rows[index]!.height).toBeLessThan(115);
    }
    expect(p.table.height).toBeCloseTo(464.5, 1); // сумма строк + padding, а не 785.59px
    expect(p.table.bottom).toBeCloseTo(p.table.top + p.table.height, 1);
    expect(p.table.bottom).toBeCloseTo(662.89, 1);
    expect(p.table.bottom).toBeLessThan(984);
    expect(p.table.scrollHeight).toBeLessThanOrEqual(p.table.clientHeight);
    for (const row of p.rows) {
      for (const cell of row.cells) {
        expect(cell.verticalAlign).toBe('middle');
        // Текст по центру ячейки: зазор сверху ≈ снизу (раньше 12.5 сверху и 90–191 снизу).
        expect(Math.abs(cell.gapTop - cell.gapBottom)).toBeLessThan(2.5);
      }
    }
  });

  it('code-карточки: <pre> по высоте контента (7 строк → 323px, 10 строк → 410px), без пустоты в рамке', async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
    const compiled = await compileInline([
      inlineSource(
        't37-code-walk',
        'code-walk',
        `<h2 data-slot="title" data-id="title">Код</h2><pre data-slot="code" data-id="code-main"><code class="language-ts">${lines(7)}</code></pre><ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение</li></ul>`,
      ),
      inlineSource(
        't37-code-full',
        'code-full',
        `<h2 data-slot="title" data-id="title">Код</h2><pre data-slot="code" data-id="code-main"><code class="language-ts">${lines(10)}</code></pre>`,
      ),
    ]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    type Probe = { top: number; bottom: number; height: number; fontSize: string; lineHeight: string; scrollHeight: number; clientHeight: number };
    const walk = compiled.slides.find((item) => item.slide.layout === 'code-walk')!;
    const full = compiled.slides.find((item) => item.slide.layout === 'code-full')!;
    expect(walk.lint).toEqual([]);
    expect(full.lint).toEqual([]);
    const script = `(() => { const pre = document.querySelector('[data-id="code-main"]'); const r = pre.getBoundingClientRect(); const cs = getComputedStyle(pre); return { top: r.top, bottom: r.bottom, height: r.height, fontSize: cs.fontSize, lineHeight: cs.lineHeight, scrollHeight: pre.scrollHeight, clientHeight: pre.clientHeight }; })()`;
    const pWalk = await probeSlide<Probe>(walk.staticHtml!, script);
    const pFull = await probeSlide<Probe>(full.staticHtml!, script);
    // Было: обе карточки 785.59px (7 строк → 465px пустоты в рамке, 10 строк → 386px).
    expect(pWalk.fontSize).toBe('26px');
    expect(pWalk.lineHeight).toBe('39px');
    expect(pWalk.top).toBeCloseTo(198.39, 1);
    expect(pWalk.height).toBeCloseTo(7 * 39 + 48 + 2, 1); // 323
    expect(pWalk.bottom).toBeCloseTo(521.39, 1);
    expect(pWalk.height).toBeLessThan(785.59);
    expect(pWalk.scrollHeight).toBeLessThanOrEqual(pWalk.clientHeight + 1);
    expect(pFull.fontSize).toBe('24px');
    expect(pFull.lineHeight).toBe('36px');
    expect(pFull.top).toBeCloseTo(198.39, 1);
    expect(pFull.height).toBeCloseTo(10 * 36 + 48 + 2, 1); // 410
    expect(pFull.bottom).toBeCloseTo(608.39, 1);
    expect(pFull.height).toBeLessThan(785.59);
    expect(pFull.scrollHeight).toBeLessThanOrEqual(pFull.clientHeight + 1);
  });

  it('подпись image-focus: 28px CSS (18.7px в PNG 1280×720), полоса 944.4…984, зазор до картинки ≈24px, KaTeX в подписи 28px', async () => {
    const source = inlineSource(
      't37-caption',
      'image-focus',
      `<h2 data-slot="title" data-id="title">Схема с подписью</h2><img data-slot="image" data-id="image" src="../assets/image.png" alt="Схема"><p data-slot="caption" data-id="caption">Подпись с формулой $h(ape) \\bmod 8 = 6$ и текстом</p>`,
    );
    const compiled = await compileInline([source]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    expect(compiled.slides[0]?.lint).toEqual([]);
    type Probe = {
      imageBottom: number;
      caption: { top: number; bottom: number; height: number; fontSize: string; color: string };
      katexFontSize: string | null;
      gap: number;
    };
    const p = await probeSlide<Probe>(
      compiled.slides[0]!.staticHtml!,
      `(() => {
        const img = document.querySelector('[data-slot="image"]');
        const cap = document.querySelector('[data-slot="caption"]');
        const katex = cap.querySelector('.katex');
        const c = cap.getBoundingClientRect();
        const cs = getComputedStyle(cap);
        return {
          imageBottom: img.getBoundingClientRect().bottom,
          caption: { top: c.top, bottom: c.bottom, height: c.height, fontSize: cs.fontSize, color: cs.color },
          katexFontSize: katex ? getComputedStyle(katex).fontSize : null,
          gap: c.top - img.getBoundingClientRect().bottom,
        };
      })()`,
    );
    // Было: 24px CSS (16px в PNG 1280×720); формула в подписи — 32px (больше текста подписи).
    expect(p.caption.fontSize).toBe('28px');
    expect(p.caption.color).toBe('rgb(89, 99, 110)');
    expect(p.caption.bottom).toBeCloseTo(984, 1);
    expect(p.caption.top).toBeGreaterThan(940);
    expect(p.caption.height).toBeGreaterThan(38);
    expect(p.caption.height).toBeLessThan(41);
    expect(p.gap).toBeGreaterThan(22.5);
    expect(p.gap).toBeLessThan(25);
    expect(p.katexFontSize).toBe('28px'); // KaTeX в подписи — в кегль подписи, а не body 32px
    expect(p.imageBottom).toBeCloseTo(920.78, 1);
  });

  it('инлайн-код: 0.9em текста (28.8px), 0.9em h2 (50.4px ≥ 0.8em), padding 3px 4px симметричный, margin 0, baseline; h2 с KaTeX = 56px/цвет заголовка', async () => {
    const source = inlineSource(
      't37-inline',
      'bullets',
      `<h2 data-slot="title" data-id="title">Заголовок с $O(n \\log n)$ и <code>None</code></h2><ul data-slot="bullets" data-id="bullets"><li data-id="b1">Текст с <code>get</code>, затем <code>None</code>.</li><li data-id="b2">Второй пункт списка</li></ul>`,
    );
    const compiled = await compileInline([source]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    expect(compiled.slides[0]?.lint).toEqual([]);
    type Probe = {
      h2: { fontSize: string; color: string; top: number; bottom: number; height: number };
      katex: { fontSize: string; color: string } | null;
      h2Code: { fontSize: string } | null;
      li: { fontSize: string; scrollHeight: number; clientHeight: number };
      code: { fontSize: string; paddingLeft: string; paddingRight: string; paddingTop: string; marginLeft: string; marginRight: string; verticalAlign: string } | null;
      bulletsTop: number;
    };
    const p = await probeSlide<Probe>(
      compiled.slides[0]!.staticHtml!,
      `(() => {
        const slide = document.querySelector('.prs-slide');
        const h2 = slide.querySelector('h2');
        const li = slide.querySelector('li[data-id="b1"]');
        const code = li.querySelector('code');
        const h2Code = h2.querySelector('code');
        const katex = h2.querySelector('.katex');
        const h2r = h2.getBoundingClientRect();
        const cs = getComputedStyle(code);
        return {
          h2: { fontSize: getComputedStyle(h2).fontSize, color: getComputedStyle(h2).color, top: h2r.top, bottom: h2r.bottom, height: h2r.height },
          katex: katex ? { fontSize: getComputedStyle(katex).fontSize, color: getComputedStyle(katex).color } : null,
          h2Code: h2Code ? { fontSize: getComputedStyle(h2Code).fontSize } : null,
          li: { fontSize: getComputedStyle(li).fontSize, scrollHeight: li.scrollHeight, clientHeight: li.clientHeight },
          code: { fontSize: cs.fontSize, paddingLeft: cs.paddingLeft, paddingRight: cs.paddingRight, paddingTop: cs.paddingTop, marginLeft: cs.marginLeft, marginRight: cs.marginRight, verticalAlign: cs.verticalAlign },
          bulletsTop: slide.querySelector('[data-slot="bullets"]').getBoundingClientRect().top,
        };
      })()`,
    );
    // KaTeX в h2 (было 32px при заголовке 56px): кегль и цвет заголовка.
    expect(p.h2.fontSize).toBe('56px');
    expect(p.katex).not.toBeNull();
    expect(p.katex!.fontSize).toBe('56px');
    expect(p.katex!.fontSize).toBe(p.h2.fontSize);
    expect(p.katex!.color).toBe(p.h2.color);
    // h2 code (было 26px = 0.46em): 0.9em заголовка ≥ 0.8em; заголовок не раздувается и не наезжает на тело.
    expect(p.h2Code).not.toBeNull();
    expect(p.h2Code!.fontSize).toBe('50.4px');
    expect(parseFloat(p.h2Code!.fontSize) / parseFloat(p.h2.fontSize)).toBeGreaterThanOrEqual(0.8);
    expect(p.h2.height).toBeLessThan(102.39);
    expect(p.h2.bottom).toBeLessThan(p.bulletsTop);
    // Инлайн-код в тексте (было 26px = 0.81em; padding 4px 8px): 0.9em, горизонтальный padding 4px симметрично,
    // margin 0, baseline; строка не раздувается (было scrollHeight 46 > clientHeight 45 → L002).
    expect(p.li.fontSize).toBe('32px');
    expect(p.code).not.toBeNull();
    expect(p.code!.fontSize).toBe('28.8px');
    expect(parseFloat(p.code!.fontSize) / parseFloat(p.li.fontSize)).toBeGreaterThanOrEqual(0.9);
    expect(p.code!.paddingLeft).toBe('4px');
    expect(p.code!.paddingRight).toBe('4px');
    expect(p.code!.paddingTop).toBe('3px');
    expect(p.code!.marginLeft).toBe('0px');
    expect(p.code!.marginRight).toBe('0px');
    expect(p.code!.verticalAlign).toBe('baseline');
    expect(p.li.scrollHeight).toBeLessThanOrEqual(p.li.clientHeight);
  });

  it('two-col: оба заголовка колонок 112px (2 строки), списки стартуют на одной высоте (334.39px)', async () => {
    const source = inlineSource(
      't37-two-col',
      'two-col',
      `<h2 data-slot="title" data-id="title">Две колонки</h2>
      <div data-slot="left" data-id="left"><h3>Короткий заголовок</h3><ul><li data-id="l1">Первый пункт</li></ul></div>
      <div data-slot="right" data-id="right"><h3>Длинный заголовок колонки, который переносится на вторую строку</h3><ul><li data-id="r1">Второй пункт</li></ul></div>`,
    );
    const compiled = await compileInline([source]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    expect(compiled.slides[0]?.lint).toEqual([]);
    type Probe = {
      leftH: { height: number };
      rightH: { height: number };
      leftListTop: number;
      rightListTop: number;
      leftScroll: { scrollHeight: number; clientHeight: number };
      rightScroll: { scrollHeight: number; clientHeight: number };
    };
    const p = await probeSlide<Probe>(
      compiled.slides[0]!.staticHtml!,
      `(() => {
        const slide = document.querySelector('.prs-slide');
        const left = slide.querySelector('[data-slot="left"]');
        const right = slide.querySelector('[data-slot="right"]');
        return {
          leftH: { height: left.querySelector('h3').getBoundingClientRect().height },
          rightH: { height: right.querySelector('h3').getBoundingClientRect().height },
          leftListTop: left.querySelector('ul').getBoundingClientRect().top,
          rightListTop: right.querySelector('ul').getBoundingClientRect().top,
          leftScroll: { scrollHeight: left.scrollHeight, clientHeight: left.clientHeight },
          rightScroll: { scrollHeight: right.scrollHeight, clientHeight: right.clientHeight },
        };
      })()`,
    );
    // Было (08-two-col): слева h3 56px → p на 278.39; справа h3 112px → ul на 334.39 (разница 56px).
    expect(p.leftH.height).toBeCloseTo(112, 1);
    expect(p.rightH.height).toBeCloseTo(112, 1);
    expect(p.leftListTop).toBeCloseTo(334.39, 1);
    expect(p.rightListTop).toBeCloseTo(334.39, 1);
    expect(Math.abs(p.leftListTop - p.rightListTop)).toBeLessThan(0.5);
    expect(p.leftScroll.scrollHeight).toBeLessThanOrEqual(p.leftScroll.clientHeight);
    expect(p.rightScroll.scrollHeight).toBeLessThanOrEqual(p.rightScroll.clientHeight);
  });
});

afterAll(async () => {
  await engine.close();
  rmSync(root, { recursive: true, force: true });
});

function right(el: ElementMetrics): number {
  return el.box.left + el.box.width;
}
function bottom(el: ElementMetrics): number {
  return el.box.top + el.box.height;
}

/** `a` is a DOM ancestor of `b` (nearest data-id parent chain from the measurements). */
function isAncestor(a: ElementMetrics, b: ElementMetrics, byId: ReadonlyMap<string, ElementMetrics>): boolean {
  let current = b.parentId;
  const seen = new Set<string>();
  while (current !== null && !seen.has(current)) {
    if (current === a.id) return true;
    seen.add(current);
    current = byId.get(current)?.parentId ?? null;
  }
  return false;
}

/**
 * M3 geometry check through the real engine (T1.3b):
 * all 15 catalog templates → validateSlide 0 issues; compile with Chromium;
 * every measured element is inside the 1920×1080 canvas; no two elements of a
 * slide overlap unless one is nested in the other (DOM hierarchy); no element's
 * content overflows its own box (scrollWidth/scrollHeight — L001/L002 inputs).
 */
describe('T1.3b M3: геометрия всех 15 шаблонов каталога через движок', () => {
  it('15 шаблонов: validateSlide=0, все боксы внутри холста, пары не пересекаются (кроме вложенных), нет scroll-переполнения', async () => {
    const deck = readDeck(root);
    expect(deck.slides.map((slide) => slide.layout)).toEqual([...LAYOUT_IDS]);
    // validateSlide is the real T1.2 validator (no adapter needed here).
    for (const slide of deck.slides) {
      expect(
        validateSlide(slide).map((issue) => `${issue.rule} ${issue.line}:${issue.column} ${issue.message}`),
        slide.layout,
      ).toEqual([]);
    }

    const result = await compileDeck(deck, { engine });
    expect(
      result.errors.map((error) => `${error.code} ${error.file ?? ''}:${error.line ?? ''}:${error.column ?? ''} ${error.message}`),
    ).toEqual([]);
    expect(result.slides).toHaveLength(LAYOUT_IDS.length);

    for (const compiled of result.slides) {
      const layout = compiled.slide.layout;
      const measurements = compiled.measurements;
      expect(measurements, layout).toBeDefined();
      expect(measurements!.fontsStatus).toBe('loaded');
      expect(measurements!.rootFound).toBe(true);
      expect(measurements!.canvas).toEqual({ width: 1920, height: 1080 });
      const elements = measurements!.elements;
      expect(elements.length, layout).toBeGreaterThan(0);
      const byId = new Map(elements.map((el) => [el.id, el]));

      for (const el of elements) {
        // inside the canvas (half-pixel tolerance for subpixel line heights)
        expect(el.box.left, `${layout}/${el.id}: left`).toBeGreaterThanOrEqual(-0.01);
        expect(el.box.top, `${layout}/${el.id}: top`).toBeGreaterThanOrEqual(-0.01);
        expect(right(el), `${layout}/${el.id}: right`).toBeLessThanOrEqual(1920.01);
        expect(bottom(el), `${layout}/${el.id}: bottom`).toBeLessThanOrEqual(1080.01);
        // no element scrolls beyond its own box (L001/L002 inputs)
        expect(el.scrollWidth, `${layout}/${el.id}: scrollWidth > clientWidth`).toBeLessThanOrEqual(el.clientWidth + 1);
        expect(el.scrollHeight, `${layout}/${el.id}: scrollHeight > clientHeight`).toBeLessThanOrEqual(el.clientHeight + 1);
      }

      for (let i = 0; i < elements.length; i += 1) {
        const a = elements[i]!;
        for (let j = i + 1; j < elements.length; j += 1) {
          const b = elements[j]!;
          if (isAncestor(a, b, byId) || isAncestor(b, a, byId)) continue;
          const overlapX = Math.min(right(a), right(b)) - Math.max(a.box.left, b.box.left);
          const overlapY = Math.min(bottom(a), bottom(b)) - Math.max(a.box.top, b.box.top);
          // >0.5 px in both axes = a real intersection (touching edges are not an overlap)
          expect(
            overlapX > 0.5 && overlapY > 0.5,
            `${layout}: «${a.id}» (${a.box.left},${a.box.top} ${a.box.width}×${a.box.height}) пересекается с «${b.id}» (${b.box.left},${b.box.top} ${b.box.width}×${b.box.height})`,
          ).toBe(false);
        }
      }
    }
  });
});

/** Inline-слайд с front matter; id должен быть уникальным в деке. */
function inlineSource(id: string, layout: string, body: string): string {
  return `---\nid: ${id}\nlayout: ${layout}\ntitle: Тест\n---\n${body.trim()}\n`;
}

/** Скомпилировать inline-слайды с валидацией и всеми правилами lint (реальный Chromium). */
async function compileInline(sources: readonly string[]) {
  const slides = sources.map((source, index) => slide(source, index, `slides/${String(index + 1).padStart(2, '0')}-inline.html`));
  return compileDeck(deck(root, slides), { engine, validate: validateSlideAsFn(), lint: createLintFn() });
}

describe('T1.5c: K2 (locked margin), K3 (title height), quote/summary flow, ёмкость кода', () => {
  it('K2: data-locked в free не сдвигается потоковым margin-top: top:160 → измеренный top 160 (и top:300 → 300)', async () => {
    const source = inlineSource(
      'k2-locked',
      'free',
      `<p data-id="lead">Вводный текст перед locked-блоками.</p>
      <h2 data-id="locked-title" data-locked="true" style="left: 96px; top: 160px; width: 1200px; height: 80px">Заголовок в координатах холста</h2>
      <h2 data-id="locked-note" data-locked="true" style="left: 96px; top: 300px; width: 600px; height: 80px">Второй locked-блок</h2>`,
    );
    const compiled = await compileInline([source]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    const slide0 = compiled.slides[0];
    expect(slide0?.lint).toEqual([]);
    const byId = new Map((slide0?.measurements?.elements ?? []).map((el) => [el.id, el] as const));
    // До K2 `* + * { margin-top: 24px }` давал 184 и 324.
    expect(byId.get('locked-title')?.box).toMatchObject({ left: 96, top: 160 });
    expect(byId.get('locked-note')?.box).toMatchObject({ left: 96, top: 300 });
    expect(byId.get('locked-title')?.locked).toBe(true);
    expect(byId.get('locked-note')?.locked).toBe(true);
    // Потоковый элемент остаётся потоковым: lead на top = space-slide (96).
    expect(byId.get('lead')?.box.left).toBe(96);
    expect(byId.get('lead')?.box.top).toBe(96);
  });

  it('K3: h2 с <code> и с KaTeX в title → 0 L002 и 0 issues; height: auto растёт под inline-элементы', async () => {
    const sources = [
      inlineSource(
        'k3-code',
        'bullets',
        `<h2 data-slot="title" data-id="title">Сложность <code>O(log n)</code> и <code>O(1)</code></h2>
        <ul data-slot="bullets" data-id="bullets"><li data-id="b1">Первый тезис</li><li data-id="b2">Второй тезис</li></ul>`,
      ),
      inlineSource(
        'k3-math',
        'bullets',
        `<h2 data-slot="title" data-id="title">Сложность $O(n \\log n)$ и $O(1)$</h2>
        <ul data-slot="bullets" data-id="bullets"><li data-id="b1">Первый тезис</li><li data-id="b2">Второй тезис</li></ul>`,
      ),
    ];
    const compiled = await compileInline(sources);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    expect(compiled.slides).toHaveLength(2);
    for (const item of compiled.slides) {
      const label = item.slide.id;
      expect(item.lint, label).toEqual([]);
      const title = item.measurements?.elements.find((el) => el.id === 'title');
      expect(title, label).toBeDefined();
      expect(title!.box.top, label).toBe(96);
      // min-height = line-height (78.4), height: auto: inline <code>/KaTeX делают бокс выше, но не режутся.
      expect(title!.box.height, label).toBeGreaterThan(78.4);
      expect(title!.box.top + title!.box.height, label).toBeLessThan(198.39);
      expect(title!.scrollHeight, label).toBeLessThanOrEqual(title!.clientHeight);
      // clientHeight округляется Chromium до целого (78), поэтому минимум проверяем по box.height.
      expect(title!.box.height, label).toBeGreaterThanOrEqual(78.4);
      expect(title!.clientHeight, label).toBeGreaterThanOrEqual(78);
    }
  });

  it('quote flow: атрибуция идёт сразу за цитатой (зазор 24px, кегль 28px), не перекрывает → 0 L003; 4 строки и 1 строка', async () => {
    const fourLines = inlineSource(
      'quote-four',
      'quote',
      `<blockquote data-slot="text" data-id="quote">Первая строка цитаты<br>Вторая строка цитаты<br>Третья строка цитаты<br>Четвёртая строка цитаты</blockquote>
      <p data-slot="author" data-id="author">— Автор цитаты</p>`,
    );
    const oneLine = inlineSource(
      'quote-one',
      'quote',
      `<blockquote data-slot="text" data-id="quote">Короткая цитата, задающая тон.</blockquote>
      <p data-slot="author" data-id="author">— Автор цитаты</p>`,
    );
    const compiled = await compileInline([fourLines, oneLine]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    const [four, one] = compiled.slides;
    expect(four?.lint, 'quote-four').toEqual([]);
    expect(one?.lint, 'quote-one').toEqual([]);
    const q4 = four?.measurements?.elements.find((el) => el.id === 'quote');
    const a4 = four?.measurements?.elements.find((el) => el.id === 'author');
    expect(q4?.box.top).toBe(96);
    expect(q4?.box.height).toBeCloseTo(313.59, 1);
    // T3.7: автор — сразу за цитатой через row-gap 24px, не прижат к низу (было bottom = 984).
    expect(a4?.box.top).toBeCloseTo((q4?.box.top ?? 0) + (q4?.box.height ?? 0) + 24, 1);
    expect(a4?.box.height).toBeCloseTo(39.2, 1);
    expect(a4?.fontSize).toBe(28);
    expect(a4?.box.top).toBeLessThan(700);
    expect((a4?.box.top ?? 0) + (a4?.box.height ?? 0)).toBeLessThan(500);
    expect(a4?.scrollHeight ?? 0).toBeLessThanOrEqual(a4?.clientHeight ?? 0);
    const q1 = one?.measurements?.elements.find((el) => el.id === 'quote');
    const a1 = one?.measurements?.elements.find((el) => el.id === 'author');
    expect(q1?.box.top).toBe(96);
    expect(q1?.box.height).toBeCloseTo(78.39, 1);
    // 1 строка: автор на 198.39…237.59, зазор 24px (отрыв от цитаты больше не ~700px).
    expect(a1?.box.top).toBeCloseTo((q1?.box.top ?? 0) + (q1?.box.height ?? 0) + 24, 1);
    expect(a1?.box.height).toBeCloseTo(39.2, 1);
    expect(a1?.box.top).toBeLessThan(300);
  });

  it('summary flow (п.14): next из h3+p → 0 L003; next из 1 p → 0; next внизу тела, points растягивается до его полосы', async () => {
    const title = '<h2 data-slot="title" data-id="title">Итоги и что дальше</h2>';
    const points = `<ul data-slot="points" data-id="list-points">
      <li data-id="n1">Бинарный поиск: O(log n) на отсортированных данных, память O(1)</li>
      <li data-id="n2">Основа корректности — инвариант и согласованные границы</li>
      <li data-id="n3">Два шаблона: точный поиск и поиск границы</li>
    </ul>`;
    const nextGroup = `<div data-slot="next" data-id="box-next"><h3>Следующая лекция</h3><p>Сортировки: почему быстрее O(n log n) не бывает — и сравним quicksort и mergesort.</p></div>`;
    const nextOne = '<p data-slot="next" data-id="next"><strong>Следующая лекция.</strong> Сортировки: quicksort и mergesort.</p>';
    const compiled = await compileInline([
      inlineSource('summary-group', 'summary', `${title}${points}${nextGroup}`),
      inlineSource('summary-one', 'summary', `${title}${points}${nextOne}`),
    ]);
    expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
    const [group, one] = compiled.slides;
    expect(group?.lint, 'summary-next-group').toEqual([]);
    expect(one?.lint, 'summary-next-one').toEqual([]);

    const g = new Map((group?.measurements?.elements ?? []).map((el) => [el.id, el] as const));
    expect(g.get('title')?.box.top).toBe(96);
    expect(g.get('list-points')?.box.top).toBeCloseTo(198.39, 1);
    // next = h3 (56) + margin-bottom 24 + p (44.8) = 124.8 → полоса next 859.2…984.
    expect(g.get('box-next')?.box.height).toBeCloseTo(124.8, 1);
    expect(g.get('box-next')?.box.top).toBeCloseTo(859.2, 1);
    expect((g.get('box-next')?.box.top ?? 0) + (g.get('box-next')?.box.height ?? 0)).toBeCloseTo(984, 1);
    // points растянулся на остаток (198.4…835.2); зазор до next = --prs-space-element (24).
    expect((g.get('list-points')?.box.top ?? 0) + (g.get('list-points')?.box.height ?? 0)).toBeCloseTo(835.2, 1);
    expect(g.get('box-next')!.box.top - ((g.get('list-points')?.box.top ?? 0) + (g.get('list-points')?.box.height ?? 0))).toBeCloseTo(24, 1);
    expect(g.get('box-next')!.box.top).toBeGreaterThan((g.get('list-points')?.box.top ?? 0) + (g.get('list-points')?.box.height ?? 0));

    const o = new Map((one?.measurements?.elements ?? []).map((el) => [el.id, el] as const));
    // next из одного p (44.8) → полоса 939.2…984; points 198.4…915.2.
    expect(o.get('next')?.box.height).toBeCloseTo(44.8, 1);
    expect(o.get('next')?.box.top).toBeCloseTo(939.2, 1);
    expect((o.get('next')?.box.top ?? 0) + (o.get('next')?.box.height ?? 0)).toBeCloseTo(984, 1);
    expect((o.get('list-points')?.box.top ?? 0) + (o.get('list-points')?.box.height ?? 0)).toBeCloseTo(915.2, 1);
    expect((o.get('next')?.box.top ?? 0)).toBeGreaterThan((o.get('list-points')?.box.top ?? 0) + (o.get('list-points')?.box.height ?? 0));
  });

  it('ёмкость кода: Chromium — code-walk 26px/39 → 18 строк; code-full 24px/36 → 20 строк; maxLines YAML = измеренному floor; карточка авто-высоты', async () => {
    const expected = {
      'code-walk': { capacity: 18, lineHeight: 39, fontSize: 26 },
      'code-full': { capacity: 20, lineHeight: 36, fontSize: 24 },
    } as const;
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `const v${i} = ${i};`).join('\n');
    const bodyFor = (layout: 'code-walk' | 'code-full', n: number): string =>
      layout === 'code-walk'
        ? `<h2 data-slot="title" data-id="title">Код</h2><pre data-slot="code" data-id="code-main"><code class="language-ts">${lines(n)}</code></pre><ul data-slot="notes" data-id="notes"><li data-id="n1">Пояснение</li></ul>`
        : `<h2 data-slot="title" data-id="title">Код</h2><pre data-slot="code" data-id="code-main"><code class="language-ts">${lines(n)}</code></pre>`;
    for (const layout of ['code-walk', 'code-full'] as const) {
      const { capacity, lineHeight, fontSize } = expected[layout];
      const compiled = await compileInline([
        inlineSource(`capacity-${layout}-one`, layout, bodyFor(layout, 1)),
        inlineSource(`capacity-${layout}-max`, layout, bodyFor(layout, capacity)),
        inlineSource(`capacity-${layout}-over`, layout, bodyFor(layout, capacity + 1)),
      ]);
      expect(compiled.errors.map((error) => `${error.code}: ${error.message}`)).toEqual([]);
      const [one, max, over] = compiled.slides;
      expect(one?.lint, `${layout}: 1 строка`).toEqual([]);
      expect(max?.lint, `${layout}: ${capacity} строк`).toEqual([]);
      expect(over?.lint.map((issue) => issue.rule), `${layout}: ${capacity + 1} строка`).toEqual(['L011']);

      type Probe = {
        top: number; bottom: number; height: number; fontSize: number; lineHeight: number;
        paddingTop: number; paddingBottom: number; borderTop: number; borderBottom: number;
        scrollHeight: number; clientHeight: number;
      };
      const probe = async (item: (typeof compiled.slides)[number] | undefined): Promise<Probe> => {
        const html = item?.staticHtml;
        expect(html, layout).toBeDefined();
        const result = (await engine.withPage(html ?? '', async (_m, page) =>
          page.evaluate(
            `(() => { const pre = document.querySelector('[data-id="code-main"]'); if (!pre) return null; const cs = getComputedStyle(pre); const r = pre.getBoundingClientRect(); return { top: r.top, bottom: r.bottom, height: r.height, fontSize: parseFloat(cs.fontSize), lineHeight: parseFloat(cs.lineHeight), paddingTop: parseFloat(cs.paddingTop), paddingBottom: parseFloat(cs.paddingBottom), borderTop: parseFloat(cs.borderTopWidth), borderBottom: parseFloat(cs.borderBottomWidth), scrollHeight: pre.scrollHeight, clientHeight: pre.clientHeight }; })()`,
          ),
        )) as Probe | null;
        expect(result, layout).not.toBeNull();
        return result as Probe;
      };
      const oneProbe = await probe(one);
      const maxProbe = await probe(max);
      const overProbe = await probe(over);
      expect(getLayout(layout)?.constraints.maxLines, layout).toBe(capacity);
      for (const item of [oneProbe, maxProbe, overProbe]) {
        expect(item.fontSize, layout).toBe(fontSize);
        expect(item.lineHeight, layout).toBe(lineHeight);
        expect(item.paddingTop).toBe(24);
        expect(item.paddingBottom).toBe(24);
        expect(item.borderTop).toBe(1);
        expect(item.borderBottom).toBe(1);
        // T3.7: карточка auto-height — внутреннего скролла нет (overflow: hidden слота);
        // переполнение >maxLines видно по нижней границе карточки, а не по scrollHeight.
        expect(item.scrollHeight, `${layout}: без внутреннего скролла`).toBeLessThanOrEqual(item.clientHeight + 1);
      }
      // 1 строка: высота = строка + padding 48 + border 2, а не 785.59 (слот больше не тянет карточку).
      expect(oneProbe.top, layout).toBeCloseTo(198.39, 1);
      expect(oneProbe.height, layout).toBeCloseTo(lineHeight + 48 + 2, 1);
      // Ёмкость области тела (785.59 = 984 − 198.39): max строк ещё в полосе тела
      // (code-walk 18×39+50 = 752 → bottom 950.39; code-full 20×36+50 = 770 → 968.39),
      // max+1 — уже ниже 984 (791 → 989.39; 806 → 1004.39), но ещё в холсте 1080.
      expect(maxProbe.bottom, layout).toBeLessThanOrEqual(984.01);
      expect(maxProbe.height, layout).toBeCloseTo(capacity * lineHeight + 50, 1);
      expect(overProbe.bottom, layout).toBeGreaterThan(984);
      expect(overProbe.height, layout).toBeCloseTo((capacity + 1) * lineHeight + 50, 1);
      expect(overProbe.bottom, layout).toBeLessThanOrEqual(1080);
    }
  });
});
