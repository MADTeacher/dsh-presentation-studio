/**
 * T1.8 — golden-снимки компилятора по фикстурам `fixtures/decks/{basic,cyrillic}`.
 *
 * `basic` («Introduction to Algorithms», 15 слайдов) — по одному слайду на каждую
 * раскладку каталога: для каждой раскладки `<layout>.static.html` и
 * `<layout>.reveal.html` (15 × 2) + снимок манифеста `deck.basic.json`.
 * `cyrillic` («Бинарный поиск — кратко», 8 слайдов) — два снимка: формула
 * (`cyrillic-formula.static.html`, раскладка `two-col`) и таблица
 * (`cyrillic-table.static.html`) + `deck.cyrillic.json`.
 *
 * Статичный снимок — `CompiledSlide.buildHtml`: тот же static-рендер, что пишется в
 * `build/slides/*.static.html`, с относительными `../assets` и `../assets/fonts`.
 * `staticHtml` движка содержит абсолютные `file://…/assets` и путь к шрифтам
 * KaTeX в `node_modules` — для сравнимого между машинами снимка он не годится.
 * Reveal-снимок — `CompiledSlide.revealHtml` (канонические `../assets/...`).
 *
 * Детерминизм: обе фикстуры собираются дважды (без кэша Mermaid — схема
 * рендерится заново), вторая сборка сравнивается байт-в-байт (static, reveal,
 * source и deck.json). Снимки не создаются молча: отсутствующий golden-файл —
 * падение; перезапись только `UPDATE_SNAPSHOTS=1` (см.
 * `packages/verify/scripts/update-snapshots.mjs --deck basic|cyrillic|all`).
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  LAYOUT_IDS,
  buildManifest,
  compileDeck,
  createEngine,
  createLintFn,
  readDeck,
  readDeckTokens,
  serializeManifest,
  validateSlideAsFn,
  type CompiledDeck,
  type LoadedDeck,
  type RenderEngine,
} from '@prs/core';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const REPO = resolve(import.meta.dirname, '../../..');
const DECKS = join(REPO, 'fixtures/decks');
const GOLDEN = resolve(import.meta.dirname, '../snapshots/golden');
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1';

/**
 * Снимок файла: без `UPDATE_SNAPSHOTS=1` файл обязан существовать и совпадать
 * байт-в-байт (и перечитывается с диска); с переменной — перезаписывается.
 * `\r` в снимке — всегда ошибка (репозиторий LF, ADR-01).
 */
function snapshotFile(file: string, actual: string): void {
  if (UPDATE) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, actual, 'utf8');
  }
  const expected = readFileSync(file, 'utf8');
  expect(actual).toBe(expected);
  expect(readFileSync(file, 'utf8')).toBe(expected);
  expect(actual).not.toContain('\r');
}

interface BuiltDeck {
  readonly id: 'basic' | 'cyrillic';
  readonly deck: LoadedDeck;
  readonly compiled: CompiledDeck;
  readonly manifestText: string;
}

let engine: RenderEngine;

/** `readDeck` + `compileDeck` with the real validation/lint and relative build render. */
async function buildDeck(id: 'basic' | 'cyrillic'): Promise<BuiltDeck> {
  const root = join(DECKS, id);
  const deck = readDeck(root);
  const compiled = await compileDeck(deck, {
    engine,
    validate: validateSlideAsFn(),
    lint: createLintFn(),
    deckTokens: readDeckTokens(root),
    // Relative URLs only: the static golden is the build variant (no file://, no absolute paths).
    buildRender: { assetsBaseUrl: '../assets', fontsBaseUrl: '../assets/fonts' },
  });
  const manifestText = serializeManifest(buildManifest(deck, compiled));
  return { id, deck, compiled, manifestText };
}

function slideOf(compiled: CompiledDeck, layout: string) {
  const found = compiled.slides.find((item) => item.slide.layout === layout);
  if (found === undefined) throw new Error(`В деке нет слайда раскладки «${layout}»`);
  return found;
}

function staticHtmlOf(item: CompiledDeck['slides'][number]): string {
  if (item.buildHtml === undefined) throw new Error(`Слайд «${item.slide.id}» без buildHtml (нужен buildRender)`);
  return item.buildHtml;
}

beforeAll(() => {
  engine = createEngine();
});

afterAll(async () => {
  await engine.close();
});

describe('golden: basic (15 layouts)', () => {
  let first: BuiltDeck;
  let second: BuiltDeck;

  beforeAll(async () => {
    first = await buildDeck('basic');
    second = await buildDeck('basic');
  });

  it('дека собирается: 15 слайдов, все 15 раскладок по одному разу, 0 ошибок и 0 lint-замечаний', () => {
    expect(first.deck.title).toBe('Introduction to Algorithms');
    expect(first.compiled.errors).toEqual([]);
    expect(first.compiled.slides).toHaveLength(15);
    expect(first.compiled.slides.map((item) => item.slide.layout).sort()).toEqual([...LAYOUT_IDS].sort());
    expect(new Set(first.compiled.slides.map((item) => item.slide.layout)).size).toBe(15);
    for (const item of first.compiled.slides) {
      expect(item.lint, `слайд ${item.slide.id}`).toEqual([]);
      expect(item.buildHtml, `buildHtml ${item.slide.id}`).toBeTypeOf('string');
      expect(item.revealHtml, `revealHtml ${item.slide.id}`).toBeTypeOf('string');
    }
    // Покрытие типов контента декой (SPEC §4, T1.8): код ts/python, формулы, Mermaid, PNG, SVG,
    // таблица, цитата, шаги с фрагментами, сравнение, free с locked и <style>.
    const byLayout = new Map(first.compiled.slides.map((item) => [item.slide.layout, item] as const));
    expect(byLayout.get('code-walk')?.revealHtml).toContain('language-ts');
    expect(byLayout.get('code-full')?.revealHtml).toContain('language-python');
    expect(byLayout.get('bullets')?.revealHtml).toContain('class="katex"');
    expect(byLayout.get('two-col')?.revealHtml).toContain('katex-display');
    expect(byLayout.get('table')?.revealHtml).toContain('katex');
    expect(byLayout.get('diagram')?.revealHtml).toContain('prs-diagram');
    expect(byLayout.get('steps')?.revealHtml).toContain('class="fragment"');
    expect(byLayout.get('comparison')?.revealHtml).toContain('data-slot="left"');
    expect(byLayout.get('quote')?.revealHtml).toContain('<blockquote');
    expect(byLayout.get('image-focus')?.buildHtml).toContain('../assets/growth.png');
    expect(byLayout.get('image-side')?.buildHtml).toContain('../assets/decision-tree.svg');
    const free = byLayout.get('free');
    expect(free?.revealHtml).toContain('data-locked="true"');
    expect(free?.revealHtml).toContain('<style>');
    // sequenceDiagram отрендерен Mermaid в inline-SVG (исходник `pre.mermaid` заменён фигурой).
    expect(free?.revealHtml).toContain('prs-diagram');
    expect(free?.revealHtml).toContain('prs-svg-sequence-diagram');
    expect(free?.revealHtml).toContain('Client');
    expect(free?.buildHtml).toContain('url(../assets/grid.svg)');
  });

  it('15 раскладок × 2 снимка: <layout>.static.html и <layout>.reveal.html совпадают побайтово', () => {
    for (const item of first.compiled.slides) {
      const layout = item.slide.layout;
      const staticHtml = staticHtmlOf(item);
      snapshotFile(resolve(GOLDEN, `${layout}.static.html`), staticHtml);
      snapshotFile(resolve(GOLDEN, `${layout}.reveal.html`), item.revealHtml ?? '');
      // Снимок — самостоятельный документ static-рендера и секция reveal, а не пустышка.
      expect(staticHtml.startsWith('<!doctype html>'), layout).toBe(true);
      expect(staticHtml.endsWith('</html>\n'), layout).toBe(true);
      expect(item.revealHtml?.startsWith('<section '), layout).toBe(true);
    }
  });

  it('снимок манифеста deck.basic.json (buildManifest + serializeManifest)', () => {
    snapshotFile(resolve(GOLDEN, 'deck.basic.json'), first.manifestText);
    const manifest = JSON.parse(first.manifestText) as { id: string; title: string; slides: number; lint: { errors: number; warnings: number } };
    expect(manifest.id).toBe('algorithms-intro');
    expect(manifest.title).toBe('Introduction to Algorithms');
    expect(manifest.slides).toBe(15);
    expect(manifest.lint).toEqual({ errors: 0, warnings: 0 });
  });

  it('детерминизм: вторая сборка байт-в-байт равна первой (static, reveal, source, deck.json)', () => {
    expect(second.compiled.errors).toEqual([]);
    expect(second.compiled.slides).toHaveLength(first.compiled.slides.length);
    for (let i = 0; i < first.compiled.slides.length; i += 1) {
      const a = first.compiled.slides[i]!;
      const b = second.compiled.slides[i]!;
      expect(b.slide.id, `слайд #${i + 1}`).toBe(a.slide.id);
      expect(staticHtmlOf(b), `static ${a.slide.id}`).toBe(staticHtmlOf(a));
      expect(b.revealHtml, `reveal ${a.slide.id}`).toBe(a.revealHtml);
      expect(b.source, `source ${a.slide.id}`).toBe(a.source);
    }
    expect(second.manifestText).toBe(first.manifestText);
  });
});

describe('golden: cyrillic (formula + table)', () => {
  let first: BuiltDeck;
  let second: BuiltDeck;

  beforeAll(async () => {
    first = await buildDeck('cyrillic');
    second = await buildDeck('cyrillic');
  });

  it('дека собирается: 8 слайдов, кириллица, 0 ошибок и 0 lint-замечаний', () => {
    expect(first.deck.title).toBe('Бинарный поиск — кратко');
    expect(first.compiled.errors).toEqual([]);
    expect(first.compiled.slides).toHaveLength(8);
    for (const item of first.compiled.slides) {
      expect(item.lint, `слайд ${item.slide.id}`).toEqual([]);
      expect(item.buildHtml, `buildHtml ${item.slide.id}`).toBeTypeOf('string');
      expect(item.revealHtml, `revealHtml ${item.slide.id}`).toBeTypeOf('string');
    }
    // Кириллица — в тексте, комментариях кода и ячейках таблицы; формула — с \text{const}.
    expect(slideOf(first.compiled, 'two-col').buildHtml).toContain('Рекуррентное соотношение');
    expect(slideOf(first.compiled, 'code-walk').revealHtml).toContain('// ищем x в отсортированном массиве');
    expect(slideOf(first.compiled, 'table').revealHtml).toContain('Хеш-таблица');
    // Исходник формулы — с \text{const} (в отрендеренном HTML остаётся уже KaTeX-разметка).
    expect(slideOf(first.compiled, 'two-col').source).toContain('\\text{const}');
  });

  it('2 снимка: cyrillic-formula.static.html (two-col) и cyrillic-table.static.html (table)', () => {
    const formula = slideOf(first.compiled, 'two-col');
    const table = slideOf(first.compiled, 'table');
    snapshotFile(resolve(GOLDEN, 'cyrillic-formula.static.html'), staticHtmlOf(formula));
    snapshotFile(resolve(GOLDEN, 'cyrillic-table.static.html'), staticHtmlOf(table));
    // Это действительно формула (KaTeX, display + inline) и таблица с кириллицей.
    const formulaHtml = staticHtmlOf(formula);
    expect(formulaHtml).toContain('class="katex-display"');
    expect(formulaHtml).toContain('class="katex"');
    expect(formulaHtml).toContain('Сложность алгоритма');
    const tableHtml = staticHtmlOf(table);
    expect(tableHtml).toContain('<table');
    expect(tableHtml).toContain('Сложность операций');
    expect(tableHtml).toContain('Связный список');
    expect(tableHtml).toContain('katex');
  });

  it('снимок манифеста deck.cyrillic.json', () => {
    snapshotFile(resolve(GOLDEN, 'deck.cyrillic.json'), first.manifestText);
    const manifest = JSON.parse(first.manifestText) as { id: string; title: string; slides: number; lint: { errors: number; warnings: number } };
    expect(manifest.id).toBe('binary-search-ru');
    expect(manifest.title).toBe('Бинарный поиск — кратко');
    expect(manifest.slides).toBe(8);
    expect(manifest.lint).toEqual({ errors: 0, warnings: 0 });
  });

  it('детерминизм: вторая сборка байт-в-байт равна первой (все 8 слайдов, static и reveal, deck.json)', () => {
    expect(second.compiled.errors).toEqual([]);
    expect(second.compiled.slides).toHaveLength(first.compiled.slides.length);
    for (let i = 0; i < first.compiled.slides.length; i += 1) {
      const a = first.compiled.slides[i]!;
      const b = second.compiled.slides[i]!;
      expect(b.slide.id, `слайд #${i + 1}`).toBe(a.slide.id);
      expect(staticHtmlOf(b), `static ${a.slide.id}`).toBe(staticHtmlOf(a));
      expect(b.revealHtml, `reveal ${a.slide.id}`).toBe(a.revealHtml);
      expect(b.source, `source ${a.slide.id}`).toBe(a.source);
    }
    expect(second.manifestText).toBe(first.manifestText);
  });
});

describe('golden: создание снимков только явной командой', () => {
  it('снимок без golden-файла падает и не создаётся молча; создание — только при UPDATE_SNAPSHOTS=1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prs-t18-snapshot-'));
    const missing = join(dir, 'missing.static.html');
    try {
      if (UPDATE) {
        snapshotFile(missing, 'x');
        expect(existsSync(missing)).toBe(true);
      } else {
        expect(() => snapshotFile(missing, 'x')).toThrow();
        expect(existsSync(missing)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
