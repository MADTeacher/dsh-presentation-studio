/**
 * T1.8 — экспорт фикстурных дек `basic` (15 слайдов) и `cyrillic` (8) через
 * `exportDeck` (HTML + PDF), без записи в сами фикстуры: `outDir` — временный
 * каталог вне репозитория (в деке остаётся только исходник).
 *
 * Проверяется критерий 4 T1.8: PDF = N страниц (и `result.pages`, и фактический
 * подсчёт `countPdfPages`), 0 внешних ссылок (`checkExport.ok`, `violations: []`,
 * а также `findExternalUrls(html, 'html')` — в разметке нет ни одного http(s)-URL,
 * включая навигационные), размер экспорта (`bytes.total/fixed/withoutImages`), и
 * что `deck.json` в экспорте — переданный манифест (`buildManifest`) без `thumb`
 * (T1.10 D9: деки-фикстуры source-only, файлов миниатюр нет → ключ удалён, warning), а размер
 * без картинок деки укладывается в цель SPEC §8 ≤ 5 МБ.
 *
 * Манифест передаётся так же, как в `prs export` (CLI): `buildManifest(deck, compiled)`.
 * Миниатюры в этом тесте не проверяются (деки-фикстуры — source-only, без
 * `thumbnails/`): их генерацию и копирование в экспорт проверяет `cli.test.ts`.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  buildManifest,
  compileDeck,
  countPdfPages,
  createEngine,
  createLintFn,
  exportDeck,
  findExternalUrls,
  readDeck,
  readDeckTokens,
  serializeManifest,
  validateSlideAsFn,
  type CompiledDeck,
  type ExportResult,
  type LoadedDeck,
  type RenderEngine,
} from '@prs/core';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const REPO = resolve(import.meta.dirname, '../../..');
const DECKS = join(REPO, 'fixtures/decks');
const FIVE_MIB = 5 * 1024 * 1024;

interface DeckCase {
  readonly id: 'basic' | 'cyrillic';
  readonly slides: number;
  readonly html: string;
  readonly pdf: string;
  /** Есть ли в деке картинки (assets/img/** в экспорте). */
  readonly hasImages: boolean;
  /** Ожидаемые файлы `assets/img/` — относительные пути от каталога экспорта. */
  readonly images: readonly string[];
}

const CASES: readonly DeckCase[] = [
  {
    id: 'basic',
    slides: 15,
    html: 'basic.html',
    pdf: 'basic.pdf',
    hasImages: true,
    images: ['assets/img/growth.png', 'assets/img/decision-tree.svg', 'assets/img/grid.svg'],
  },
  {
    id: 'cyrillic',
    slides: 8,
    html: 'cyrillic.html',
    pdf: 'cyrillic.pdf',
    hasImages: false,
    images: [],
  },
];

interface Exported {
  readonly deck: LoadedDeck;
  readonly compiled: CompiledDeck;
  readonly result: ExportResult;
  readonly manifestText: string;
  readonly html: string;
}

let engine: RenderEngine;
let tempBase = '';
const exported = new Map<string, Exported>();

beforeAll(async () => {
  engine = createEngine();
  tempBase = mkdtempSync(join(tmpdir(), 'prs-t18-export-'));
  for (const item of CASES) {
    const root = join(DECKS, item.id);
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, {
      engine,
      validate: validateSlideAsFn(),
      lint: createLintFn(),
      deckTokens: readDeckTokens(root),
    });
    const manifest = buildManifest(deck, compiled);
    const result = await exportDeck(deck, compiled, {
      engine,
      targets: ['html', 'pdf'],
      allowErrors: false,
      manifest,
      outDir: join(tempBase, item.id),
    });
    exported.set(item.id, {
      deck,
      compiled,
      result,
      manifestText: serializeManifest(manifest),
      html: readFileSync(result.htmlPath ?? '', 'utf8'),
    });
  }
});

afterAll(async () => {
  await engine.close();
  if (tempBase !== '') rmSync(tempBase, { recursive: true, force: true });
});

describe('export fixtures: basic (15) и cyrillic (8)', () => {
  for (const item of CASES) {
    it(
      `${item.id}: компилируется без ошибок и lint-замечаний; экспорт пишет HTML+PDF в temp (фикстуры не изменяются)`,
      () => {
        const run = exported.get(item.id);
        if (run === undefined) throw new Error(`экспорт ${item.id} не выполнен`);
        expect(run.compiled.errors).toEqual([]);
        expect(run.compiled.slides).toHaveLength(item.slides);
        for (const slide of run.compiled.slides) expect(slide.lint, slide.slide.id).toEqual([]);
        expect(run.result.lint).toEqual({ errors: 0, warnings: 0 });
        expect(run.result.compileErrors).toBe(0);
        expect(run.result.dir).toBe(join(tempBase, item.id));
        expect(run.result.htmlPath).toBe(join(run.result.dir, item.html));
        expect(run.result.pdfPath).toBe(join(run.result.dir, item.pdf));
        expect(existsSync(run.result.htmlPath ?? '')).toBe(true);
        expect(existsSync(run.result.pdfPath ?? '')).toBe(true);
        // Исходники фикстуры остаются source-only: экспорт не создал export/ в самой деке.
        expect(existsSync(join(DECKS, item.id, 'export'))).toBe(false);
        expect(existsSync(join(DECKS, item.id, 'build'))).toBe(false);
      },
      30_000,
    );

    it(
      `${item.id}: PDF = ${item.slides} страниц (result.pages и фактический подсчёт countPdfPages)`,
      () => {
        const run = exported.get(item.id);
        if (run === undefined) throw new Error(`экспорт ${item.id} не выполнен`);
        expect(run.result.pages).toBe(item.slides);
        const pdf = readFileSync(run.result.pdfPath ?? '');
        expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
        expect(countPdfPages(pdf)).toBe(item.slides);
        expect(pdf.length).toBe(run.result.bytes.pdf);
        expect(pdf.length).toBeGreaterThan(0);
        // Размер PDF на диске совпадает с учтённым в bytes.
        expect(statSync(run.result.pdfPath ?? '').size).toBe(run.result.bytes.pdf);
      },
      30_000,
    );

    it(
      `${item.id}: 0 внешних ссылок — checkExport.ok, violations [], findExternalUrls(html) пуст`,
      () => {
        const run = exported.get(item.id);
        if (run === undefined) throw new Error(`экспорт ${item.id} не выполнен`);
        expect(run.result.checks?.ok).toBe(true);
        expect(run.result.checks?.violations).toEqual([]);
        // Ни одного http(s)-URL в HTML (ни ресурс, ни навигационная ссылка, ни текст):
        // findExternalUrls пропускает комментарии и xmlns, но не ссылки.
        expect(findExternalUrls(run.html, 'html')).toEqual([]);
        // Единственные http(s)-вхождения в HTML — XML-неймспейсы inline-SVG Mermaid
        // (`xmlns="http://www.w3.org/2000/svg"` у flowchart и sequenceDiagram в basic),
        // это идентификаторы, а не сетевые ресурсы (T1.9); у cyrillic таких нет.
        const rawUrls = run.html.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
        expect(rawUrls).toHaveLength(item.id === 'basic' ? 2 : 0);
        for (const url of rawUrls) expect(url).toBe('http://www.w3.org/2000/svg');
        // Внешний CSS темы тоже без URL (локальные шрифты — только относительные пути).
        const themeCss = readFileSync(join(run.result.dir, 'assets', 'theme.css'), 'utf8');
        expect(findExternalUrls(themeCss, 'css')).toEqual([]);
        // Reveal-сборка: ровно N секций-слайдов; скрипты/стили — относительными путями.
        expect(run.html.match(/<section class="prs-slide"/g)).toHaveLength(item.slides);
        expect(run.html).toContain('src="assets/reveal/reveal.js"');
        expect(run.html).toContain('href="assets/reveal/reveal.css"');
        expect(run.html).toContain('src="assets/reveal/plugin/notes.js"');
        expect(run.html).toContain('src="assets/runtime.js"');
        expect(existsSync(join(run.result.dir, 'assets', 'reveal', 'reveal.js'))).toBe(true);
        expect(existsSync(join(run.result.dir, 'assets', 'fonts', 'KaTeX_Main-Regular.woff2'))).toBe(true);
        // Проверенные checkExport'ом файлы — HTML и theme.css (vendor reveal пропущен по sha256).
        expect(run.result.checks?.checked).toContain(item.html);
        expect(run.result.checks?.checked).toContain('assets/theme.css');
      },
      30_000,
    );

    it(
      `${item.id}: размер экспорта — total/fixed/withoutImages; withoutImages ≤ 5 МБ; картинки деки на месте`,
      () => {
        const run = exported.get(item.id);
        if (run === undefined) throw new Error(`экспорт ${item.id} не выполнен`);
        const { bytes } = run.result;
        // Раскладка размера: total = withoutImages + images; withoutImages включает fixed.
        expect(bytes.total).toBe(bytes.withoutImages + bytes.images);
        expect(bytes.withoutImages).toBeGreaterThanOrEqual(bytes.fixed);
        expect(bytes.images).toBeGreaterThanOrEqual(0);
        // Цель SPEC §8: ≤ 5 МБ без картинок деки.
        expect(bytes.withoutImages).toBeLessThanOrEqual(FIVE_MIB);
        // Фиксированная часть ≈ 770 КБ (reveal + runtime.js + theme.css + 28 шрифтов).
        expect(bytes.fixed).toBeGreaterThan(700_000);
        expect(bytes.fixed).toBeLessThan(900_000);
        // HTML и PDF непустые и согласованы с bytes.
        expect(bytes.html).toBeGreaterThan(10_000);
        expect(bytes.html).toBe(Buffer.byteLength(run.html, 'utf8'));
        expect(bytes.pdf).toBeGreaterThan(50_000);
        if (item.hasImages) {
          expect(bytes.images).toBeGreaterThan(100_000);
          for (const rel of item.images) {
            const file = join(run.result.dir, rel);
            expect(existsSync(file), rel).toBe(true);
            expect(statSync(file).size, rel).toBeGreaterThan(0);
          }
        } else {
          // У cyrillic-деки нет картинок: images = 0, withoutImages = total.
          expect(bytes.images).toBe(0);
          expect(bytes.withoutImages).toBe(bytes.total);
          expect(existsSync(join(run.result.dir, 'assets', 'img'))).toBe(false);
        }
      },
      30_000,
    );

    it(
      `${item.id}: deck.json в экспорте — манифест (buildManifest) с N слайдами и lint 0/0; thumb без файла удалён (T1.10 D9)`,
      () => {
        const run = exported.get(item.id);
        if (run === undefined) throw new Error(`экспорт ${item.id} не выполнен`);
        const deckJson = join(run.result.dir, 'deck.json');
        expect(existsSync(deckJson)).toBe(true);
        const text = readFileSync(deckJson, 'utf8');
        // T1.10 D9: the fixtures are source-only (no `thumbnails/NN.png`), so every
        // `thumb` of the passed manifest points at a missing file: the exported deck.json
        // drops those keys and reports a warning per removed thumbnail.
        expect(run.manifestText).toContain('"thumb": "thumbnails/01.png"');
        expect(text).not.toBe(run.manifestText);
        expect(text).not.toContain('"thumb"');
        expect(run.result.warnings).toHaveLength(item.slides);
        expect(run.result.warnings.join('\n')).toContain('thumbnails/01.png');
        expect(run.result.warnings.join('\n')).toContain('thumb');
        const manifest = JSON.parse(text) as {
          id: string;
          slides: number;
          lint: { errors: number; warnings: number };
          slides_detail: Array<{ id: string; thumb?: string; lint: unknown[] }>;
        };
        const passed = JSON.parse(run.manifestText) as { slides_detail: Array<{ id: string }> };
        expect(manifest.id).toBe(run.deck.id);
        expect(manifest.slides).toBe(item.slides);
        expect(manifest.lint).toEqual({ errors: 0, warnings: 0 });
        expect(manifest.slides_detail).toHaveLength(item.slides);
        expect(manifest.slides_detail.map((slide) => slide.id)).toEqual(passed.slides_detail.map((slide) => slide.id));
        for (const slide of manifest.slides_detail) {
          expect(slide.lint).toEqual([]);
          expect('thumb' in slide).toBe(false);
        }
        // Манифест лежит в списке файлов экспорта (kind manifest).
        expect(run.result.assets.find((asset) => asset.target === 'deck.json')?.kind).toBe('manifest');
      },
      30_000,
    );
  }
});
