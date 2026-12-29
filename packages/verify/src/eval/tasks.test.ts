/**
 * T3.4 — tasks v1 manifest: 7 tasks with exact numbers, self-describing Russian
 * prompts, ingest source, update seed (5 slides, one locked `pinned-note`) and
 * the clean seed baseline (`prs lint --json` → 0 errors / 0 warnings).
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';
import { LAYOUT_IDS } from '@prs/core';

import {
  REPO,
  SEED_DECK,
  SOURCE_MD,
  TASKS_MANIFEST,
  cleanupTempRoots,
  copyFixture,
  loadEvalLib,
  runCli,
  tempRoot,
  type EvalTask,
  type TasksLib,
} from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const tasksLib = await loadEvalLib<TasksLib>('tasks.mjs');
const manifest = tasksLib.loadManifest({ manifestPath: TASKS_MANIFEST });
const byId = new Map(manifest.tasks.map((task) => [task.id, task] as const));

afterAll(cleanupTempRoots);

function task(id: string): EvalTask {
  const found = byId.get(id);
  if (found === undefined) throw new Error(`в манифесте нет задачи ${id}`);
  return found;
}

const EXPECTED_IDS = [
  'hash-tables',
  'graphs-bfs-dfs',
  'dynamic-programming',
  'agent-harness',
  'complexity-refresher',
  'ingest-amortized',
  'update-existing-deck',
] as const;

interface ExpectedTask {
  slug: string;
  scenario: 'topic' | 'ingest' | 'update';
  slides: [number, number];
  layouts: Record<string, number>;
  content: Record<string, number>;
  notesMin: number;
  maxFreeSlides: number;
}

/** The exact table from docs/tasks/T3.4.md §2. */
const EXPECTED: Record<string, ExpectedTask> = {
  'hash-tables': {
    slug: 'hash-tables',
    scenario: 'topic',
    slides: [10, 12],
    layouts: { title: 1, bullets: 1, 'two-col': 1, 'code-walk': 1, table: 1, diagram: 1, steps: 1, summary: 1 },
    content: { code: 2, table: 1, diagram: 1, math: 1, fragments: 3 },
    notesMin: 6,
    maxFreeSlides: 0,
  },
  'graphs-bfs-dfs': {
    slug: 'graphs-bfs-dfs',
    scenario: 'topic',
    slides: [9, 12],
    layouts: { title: 1, section: 1, bullets: 1, 'code-walk': 1, 'code-full': 1, steps: 1, comparison: 1, diagram: 1, summary: 1 },
    content: { code: 2, diagram: 1, math: 1, fragments: 3 },
    notesMin: 5,
    maxFreeSlides: 0,
  },
  'dynamic-programming': {
    slug: 'dynamic-programming',
    scenario: 'topic',
    slides: [10, 12],
    layouts: { title: 1, section: 1, bullets: 1, 'code-walk': 1, 'code-full': 1, table: 1, steps: 1, diagram: 1, summary: 1 },
    content: { code: 2, table: 1, diagram: 1, math: 2, fragments: 3 },
    notesMin: 5,
    maxFreeSlides: 0,
  },
  'agent-harness': {
    slug: 'agent-harness',
    scenario: 'topic',
    slides: [10, 12],
    layouts: { title: 1, section: 1, bullets: 1, 'two-col': 1, diagram: 2, table: 1, comparison: 1, quote: 1, summary: 1 },
    content: { diagram: 2, table: 1, quote: 1 },
    notesMin: 6,
    maxFreeSlides: 0,
  },
  'complexity-refresher': {
    slug: 'complexity-refresher',
    scenario: 'topic',
    slides: [8, 10],
    layouts: { title: 1, bullets: 1, 'code-walk': 1, table: 2, steps: 1, diagram: 1, summary: 1 },
    content: { code: 1, table: 2, diagram: 1, math: 3, fragments: 2 },
    notesMin: 4,
    maxFreeSlides: 0,
  },
  'ingest-amortized': {
    slug: 'amortized-analysis',
    scenario: 'ingest',
    slides: [9, 11],
    layouts: { title: 1, section: 1, bullets: 1, 'code-walk': 1, table: 1, diagram: 1, steps: 1, summary: 1 },
    content: { code: 2, table: 1, diagram: 1, math: 2, fragments: 3 },
    notesMin: 5,
    maxFreeSlides: 0,
  },
  'update-existing-deck': {
    slug: 'sorting-basics',
    scenario: 'update',
    slides: [7, 8],
    layouts: { title: 1, bullets: 1, 'code-walk': 1, table: 1, free: 1, comparison: 1, summary: 1 },
    content: { code: 1, table: 1 },
    notesMin: 5,
    maxFreeSlides: 1,
  },
};

const CONTENT_PROMPT_WORDS: Record<string, readonly string[]> = {
  code: ['код', 'code', 'листинг'],
  table: ['таблиц'],
  diagram: ['схем', 'диаграмм'],
  image: ['изображен', 'картин'],
  math: ['формул'],
  quote: ['цитат'],
  fragments: ['шаг', 'фрагмент'],
};

function cloneRaw(): { version: number; name: string; tasks: EvalTask[] } {
  return JSON.parse(JSON.stringify(manifest.raw)) as { version: number; name: string; tasks: EvalTask[] };
}

describe('fixtures/eval/tasks.v1.json', () => {
  it('манифест: eval-v1, ровно 7 задач, id/slug уникальны, scenario валиден', () => {
    expect(manifest.version).toBe(1);
    expect(manifest.name).toBe('eval-v1');
    expect(manifest.tasks).toHaveLength(7);
    expect(manifest.tasks.map((item) => item.id)).toEqual([...EXPECTED_IDS]);
    expect(manifest.path).toBe(TASKS_MANIFEST);
    expect(manifest.displayPath).toBe('fixtures/eval/tasks.v1.json');

    const ids = new Set<string>();
    const slugs = new Set<string>();
    for (const item of manifest.tasks) {
      expect(item.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(item.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(ids.has(item.id), `повтор id ${item.id}`).toBe(false);
      expect(slugs.has(item.slug), `повтор slug ${item.slug}`).toBe(false);
      ids.add(item.id);
      slugs.add(item.slug);
      expect(['topic', 'ingest', 'update']).toContain(item.scenario);
      expect(item.title.trim().length).toBeGreaterThan(0);
    }
    expect(ids.size).toBe(7);
    expect(slugs.size).toBe(7);
    // No id collides with another task's slug.
    for (const item of manifest.tasks) {
      for (const other of manifest.tasks) {
        if (other.id !== item.id) expect(item.id).not.toBe(other.slug);
      }
    }
  });

  it('LAYOUT_IDS harness совпадает с каталогом @prs/core; content-ключи известны', () => {
    expect([...tasksLib.LAYOUT_IDS]).toEqual([...LAYOUT_IDS]);
    expect(tasksLib.LAYOUT_IDS).toHaveLength(15);
    expect([...tasksLib.CONTENT_KINDS].sort()).toEqual(['code', 'diagram', 'fragments', 'image', 'math', 'quote', 'table']);
    expect([...tasksLib.SCENARIOS]).toEqual(['topic', 'ingest', 'update']);
  });

  it('таблица задач v1: точные числа, раскладки, контент, заметки, free, экспорт', () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...EXPECTED_IDS].sort());
    for (const [id, expected] of Object.entries(EXPECTED)) {
      const item = task(id);
      expect(item.slug, id).toBe(expected.slug);
      expect(item.scenario, id).toBe(expected.scenario);
      expect(item.slides, id).toEqual({ min: expected.slides[0], max: expected.slides[1] });
      expect(item.layouts, id).toEqual(expected.layouts);
      expect(item.content, id).toEqual(expected.content);
      expect(item.notesMin, id).toBe(expected.notesMin);
      expect(item.maxFreeSlides, id).toBe(expected.maxFreeSlides);
      expect(item.maxLintWarnings, id).toBe(0);
      expect(item.export, id).toEqual(['html', 'pdf']);

      // Generic invariants from §1.
      expect(item.slides.min).toBeGreaterThanOrEqual(1);
      expect(item.slides.min).toBeLessThanOrEqual(item.slides.max);
      expect(item.maxFreeSlides).toBeLessThanOrEqual(item.slides.max);
      expect(item.notesMin).toBeLessThanOrEqual(item.slides.max);
      const layoutSum = Object.values(item.layouts).reduce((sum, value) => sum + value, 0);
      expect(layoutSum, `${id}: сумма layouts ≤ max`).toBeLessThanOrEqual(item.slides.max);
      expect(layoutSum, `${id}: сумма layouts ≤ min`).toBeLessThanOrEqual(item.slides.min);
      for (const [layout, min] of Object.entries(item.layouts)) {
        expect(LAYOUT_IDS, `${id}: ${layout} из каталога`).toContain(layout);
        expect(Number.isInteger(min) && min >= 1, `${id}: ${layout} ≥ 1`).toBe(true);
      }
      for (const [kind, min] of Object.entries(item.content)) {
        expect(tasksLib.CONTENT_KINDS, `${id}: content.${kind}`).toContain(kind);
        expect(Number.isInteger(min) && min >= 0, `${id}: content.${kind} ≥ 0`).toBe(true);
      }
      expect(item.content.fragments ?? 0, `${id}: fragments ≤ 20`).toBeLessThanOrEqual(20);
      expect(item.export.length).toBeGreaterThan(0);
    }
  });

  it('ingest-задача: source/ingest-поля по контракту', () => {
    const item = task('ingest-amortized');
    expect(item.source).toEqual({ kind: 'md', path: 'fixtures/eval/sources/amortized-analysis.md' });
    expect(item.ingest).toEqual({
      minSections: 4,
      outlineMinChars: 400,
      minSectionTitlesInOutline: 4,
      minLayoutIdsInOutline: 6,
    });
    expect(existsSync(SOURCE_MD)).toBe(true);
    expect(join(REPO, item.source?.path ?? '')).toBe(SOURCE_MD);
  });

  it('update-задача: seed, preserveSlideIds, lockedElementId, addedLayouts', () => {
    const item = task('update-existing-deck');
    expect(item.seed).toBe('fixtures/eval/seeds/sorting-basics');
    expect(item.update).toEqual({
      preserveSlideIds: ['opening', 'why-sort', 'insertion-code', 'costs-table', 'locked-takeaways'],
      lockedElementId: 'pinned-note',
      addedLayouts: { comparison: 1, summary: 1 },
    });
    expect(join(REPO, item.seed ?? '')).toBe(SEED_DECK);
    // Additions are part of the required layouts list; `free` stays allowed once.
    for (const layout of Object.keys(item.update?.addedLayouts ?? {})) {
      expect(item.layouts[layout], `addedLayouts.${layout} в layouts`).toBeGreaterThanOrEqual(1);
    }
    expect(item.layouts.free).toBe(1);
    expect(item.maxFreeSlides).toBe(1);
  });

  it('промпты: ≥150 символов, slug, диапазон, все раскладки, lint 0/0, HTML+PDF, заметки, контент, запрет free', () => {
    for (const item of manifest.tasks) {
      const prompt = item.prompt;
      const lower = prompt.toLowerCase();
      const where = item.id;

      expect(prompt.length, `${where}: длина ≥ 150`).toBeGreaterThanOrEqual(150);
      expect(prompt, `${where}: slug`).toContain(item.slug);
      expect(prompt, `${where}: диапазон слайдов`).toMatch(new RegExp(`${item.slides.min}\\s*[–—-]\\s*${item.slides.max}\\s*слайд`));
      for (const layout of Object.keys(item.layouts)) {
        expect(prompt, `${where}: раскладка ${layout}`).toContain(layout);
      }

      // Lint and export requirements.
      expect(lower, `${where}: lint`).toContain('lint');
      expect(prompt, `${where}: 0 ошибок`).toContain('0 ошибок');
      expect(prompt, `${where}: 0 предупреждений`).toContain('0 предупреждений');
      expect(prompt, `${where}: HTML`).toContain('HTML');
      expect(prompt, `${where}: PDF`).toContain('PDF');

      // Notes count in plain words.
      if (item.notesMin > 0) {
        expect(new RegExp(`не менее\\s+${item.notesMin}\\s+[^.;\\n]{0,25}замет`, 'i').test(prompt), `${where}: заметки ≥ ${item.notesMin}`).toBe(true);
      }

      // Every content key is stated in understandable words with its number.
      for (const [kind, min] of Object.entries(item.content)) {
        if (min <= 0) continue;
        const words = CONTENT_PROMPT_WORDS[kind] ?? [];
        expect(words.length, `${where}: словарь для content.${kind}`).toBeGreaterThan(0);
        const re = new RegExp(`не менее\\s+${min}\\s+[^.;\\n]{0,40}?(?:${words.join('|')})`, 'i');
        expect(re.test(prompt), `${where}: content.${kind} ≥ ${min} в промпте`).toBe(true);
      }

      // Free prohibition for fresh topics (fresh-topic tasks never ask for free).
      if (item.maxFreeSlides === 0) {
        expect(lower, `${where}: упоминает free`).toContain('free');
        expect(lower, `${where}: запрещает free`).toMatch(/не использ|не примен|запрещ/);
        expect(item.layouts.free ?? 0, `${where}: free не требуется`).toBe(0);
      }

      // Placeholders: only {{sourcePath}}, only for ingest.
      const placeholders = [...prompt.matchAll(/\{\{([^{}]*)\}\}/g)].map((match) => match[1]);
      if (item.scenario === 'ingest') {
        expect(placeholders.length, `${where}: {{sourcePath}}`).toBeGreaterThan(0);
        expect(placeholders.every((name) => name === 'sourcePath'), `${where}: только sourcePath`).toBe(true);
      } else {
        expect(placeholders, `${where}: без плейсхолдеров`).toEqual([]);
      }

      // No leakage of harness internals / scores / exact markup hints.
      expect(prompt, `${where}: не раскрывает harness`).not.toMatch(/fixtures\/eval|eval\/run|runbook|критери|балл/i);
      expect(prompt, `${where}: без data-id/data-locked/pinned-note`).not.toMatch(/pinned-note|data-id|data-locked|data-slot/);

      // The harness' own prompt checker agrees with the independent checks above.
      expect(tasksLib.promptProblems(item), `${where}: promptProblems`).toEqual([]);
    }
  });

  it('ingest-промпт: ingest_prepare → ingest_read → outline_write, заголовки исходника, без выдумок', () => {
    const prompt = task('ingest-amortized').prompt;
    for (const tool of ['ingest_prepare', 'ingest_read', 'outline_write']) expect(prompt).toContain(tool);
    expect(prompt).toContain('{{sourcePath}}');
    expect(prompt).toMatch(/заголовк/i);
    expect(prompt).toMatch(/по одному разделу на слайд/i);
    expect(prompt).toMatch(/не выдумывай/i);
    expect(prompt.indexOf('ingest_prepare')).toBeLessThan(prompt.indexOf('ingest_read'));
    expect(prompt.indexOf('ingest_read')).toBeLessThan(prompt.indexOf('outline_write'));
  });

  it('update-промпт: открыть существующую деку, сохранить id, не трогать locked, добавить comparison+summary', () => {
    const prompt = task('update-existing-deck').prompt;
    expect(prompt).toContain('deck_manifest');
    expect(prompt).toContain('slide_read');
    expect(prompt).toContain('locked');
    expect(prompt).toMatch(/сохрани все исходные слайды/i);
    expect(prompt).toMatch(/закреплённ/i);
    expect(prompt).not.toContain('pinned-note');
    expect(prompt).not.toMatch(/data-id|data-locked/);
    expect(prompt).toContain('5 слайдов');
    expect(prompt).toContain('7–8 слайдов');
  });
});

describe('fixtures/eval/sources/amortized-analysis.md', () => {
  const source = readFileSync(SOURCE_MD, 'utf8');

  it('авторский конспект: 3500–5000 символов, 6 содержательных заголовков ##, без CRLF/BOM', () => {
    expect(source.length).toBeGreaterThanOrEqual(3500);
    expect(source.length).toBeLessThanOrEqual(5000);
    expect(source.charCodeAt(0)).not.toBe(0xfeff);
    expect(source).not.toContain('\r');
    const headings = [...source.matchAll(/^##[ \t]+(.+?)[ \t]*$/gm)].map((match) => (match[1] ?? '').trim());
    expect(headings).toEqual([
      'Динамический массив',
      'Стоимость push',
      'Метод агрегирования',
      'Метод потенциалов',
      'Удвоение ёмкости',
      'Итоги',
    ]);
    expect(new Set(headings).size).toBe(6);
    for (const heading of headings) expect(heading.length, heading).toBeGreaterThan(3);
    const ingest = task('ingest-amortized').ingest;
    expect(headings.length).toBeGreaterThanOrEqual(ingest?.minSections ?? 1);
    expect(source.split(/\n\s*\n/).length).toBeGreaterThanOrEqual(12);
  });

  it('содержит пример кода, таблицу, Big-O и ловушку с pop/уменьшением ёмкости', () => {
    expect(source).toContain('```ts');
    expect(source).toContain('class DynamicArray');
    expect(source).toMatch(/^\|\s*Добавление\s*\|/m);
    expect(source).toMatch(/\$O\(1\)\$|\$O\(n\)\$|\$O\(n \^ 2\)\$|\$O\(n\)\$/);
    expect(source).toContain('O(1)');
    expect(source).toContain('O(n)');
    expect(source).toContain('push');
    expect(source).toContain('pop');
    expect(source).toContain('ловушка');
    expect(source).toContain('Метод агрегирования');
    expect(source).toContain('Метод потенциалов');
  });

  it('README фикстур и исходников существуют', () => {
    for (const relative of ['fixtures/eval/README.md', 'fixtures/eval/sources/README.md']) {
      const path = join(REPO, relative);
      expect(existsSync(path), relative).toBe(true);
      expect(readFileSync(path, 'utf8').trim().length, relative).toBeGreaterThan(100);
    }
  });
});

describe('fixtures/eval/seeds/sorting-basics', () => {
  const slideNames = ['01-opening.html', '02-why-sort.html', '03-insertion-code.html', '04-costs-table.html', '05-locked-takeaways.html'];
  const expectedSlides = [
    { file: '01-opening.html', id: 'opening', layout: 'title' },
    { file: '02-why-sort.html', id: 'why-sort', layout: 'bullets' },
    { file: '03-insertion-code.html', id: 'insertion-code', layout: 'code-walk' },
    { file: '04-costs-table.html', id: 'costs-table', layout: 'table' },
    { file: '05-locked-takeaways.html', id: 'locked-takeaways', layout: 'free' },
  ] as const;
  const readSlide = (file: string): string => readFileSync(join(SEED_DECK, 'slides', file), 'utf8');

  it('deck.yaml, .gitattributes и ровно 5 слайдов с нужными id/layout/notes', () => {
    expect(readdirSync(join(SEED_DECK, 'slides')).filter((name) => name.endsWith('.html')).sort()).toEqual([...slideNames].sort());
    const deckYaml = readFileSync(join(SEED_DECK, 'deck.yaml'), 'utf8');
    expect(deckYaml).toMatch(/^format: 1$/m);
    expect(deckYaml).toMatch(/^id: sorting-basics$/m);
    expect(deckYaml).toMatch(/^theme: default$/m);
    expect(deckYaml).toMatch(/^aspect: "16:9"$/m);
    expect(deckYaml).toMatch(/^title: .+\S.*$/m);
    expect(readFileSync(join(SEED_DECK, '.gitattributes'), 'utf8').trim()).toBe('* text=auto eol=lf');

    for (const slide of expectedSlides) {
      const text = readSlide(slide.file);
      expect(text.startsWith('---\n'), `${slide.file}: front matter`).toBe(true);
      const frontMatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
      expect(frontMatter, `${slide.file}: id`).toMatch(new RegExp(`^id: ${slide.id}$`, 'm'));
      expect(frontMatter, `${slide.file}: layout`).toMatch(new RegExp(`^layout: ${slide.layout}$`, 'm'));
      expect(frontMatter, `${slide.file}: title`).toMatch(/^title: .+\S.*$/m);
      expect(frontMatter, `${slide.file}: notes`).toMatch(/^notes: \|$/m);
      const notesBody = frontMatter.slice(frontMatter.indexOf('notes: |') + 'notes: |'.length).trim();
      expect(notesBody.length, `${slide.file}: непустые заметки`).toBeGreaterThan(20);
      expect(text.endsWith('\n'), `${slide.file}: LF в конце`).toBe(true);
      expect(text, `${slide.file}: без CRLF`).not.toContain('\r');
    }
    expect(task('update-existing-deck').update?.preserveSlideIds).toEqual(expectedSlides.map((slide) => slide.id));
  });

  it('ровно один data-locked="true" — pinned-note одной строкой <p …>…</p> в 05-locked-takeaways', () => {
    let lockedCount = 0;
    for (const slide of expectedSlides) {
      const text = readSlide(slide.file);
      const count = (text.match(/data-locked="true"/g) ?? []).length;
      if (slide.file === '05-locked-takeaways.html') expect(count).toBe(1);
      else expect(count, `${slide.file}: без locked`).toBe(0);
      lockedCount += count;
    }
    expect(lockedCount).toBe(1);

    const text05 = readSlide('05-locked-takeaways.html');
    const baseline = tasksLib.extractLockedHtml(text05, 'pinned-note');
    expect(typeof baseline).toBe('string');
    const html = baseline ?? '';
    expect(html.startsWith('<p ')).toBe(true);
    expect(html.endsWith('</p>')).toBe(true);
    expect(html).not.toContain('\n');
    expect(html).toContain('data-id="pinned-note"');
    expect(html).toContain('data-locked="true"');
    expect(html).toMatch(/style="left: 160px; top: 760px; width: 1500px; height: 120px"/);
    // The element is exactly one line of the source file (byte-for-byte baseline extraction).
    expect(text05.split('\n')).toContain(html);
    // Exactly one element in the slide is locked; the title is not locked.
    expect(text05).toMatch(/<h2 data-id="takeaways-title">/);
    expect([...text05.matchAll(/<p\b[^>]*data-id="pinned-note"[^>]*>.*?<\/p>/g)]).toHaveLength(1);

    // Extraction is anchored to data-id + data-locked and requires a single line.
    expect(tasksLib.extractLockedHtml(text05, 'other-id')).toBeNull();
    expect(tasksLib.extractLockedHtml('<p data-id="pinned-note">без замка</p>', 'pinned-note')).toBeNull();
    expect(tasksLib.extractLockedHtml('<p data-id="pinned-note" data-locked="true"\n style="left: 0px">многострочный</p>', 'pinned-note')).toBeNull();
  });

  it('слайды seed: 3 пункта bullets, корректный TS insertion sort ≤ 18 строк, таблица ≤ 6×5 и ячейки ≤ 40, 2–3 пояснения', () => {
    const bullets = readSlide('02-why-sort.html');
    const items = [...bullets.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/g)].map((match) => (match[1] ?? '').replace(/<[^>]+>/g, '').trim());
    expect(items).toHaveLength(3);
    for (const item of items) {
      expect(item.length).toBeGreaterThan(0);
      expect(item.split(/\s+/).length, `слов в пункте: ${item}`).toBeLessThanOrEqual(12);
    }

    const codeSlide = readSlide('03-insertion-code.html');
    const codeMatch = /<code class="language-ts">([\s\S]*?)<\/code>/.exec(codeSlide);
    expect(codeMatch, 'код на TS с language-ts').not.toBeNull();
    const code = codeMatch?.[1] ?? '';
    const lines = code.split('\n');
    expect(lines.length).toBeGreaterThanOrEqual(10);
    expect(lines.length).toBeLessThanOrEqual(18);
    expect(code).toContain('function insertionSort(a: number[]): number[]');
    expect(code).toContain('while (j &gt;= 0 &amp;&amp; out[j]! &gt; key)');
    expect(code).toContain('return out;');
    const codeNotes = /<ul data-slot="notes"[^>]*>([\s\S]*?)<\/ul>/.exec(codeSlide)?.[1] ?? '';
    const codeNotesCount = [...codeNotes.matchAll(/<li\b/g)].length;
    expect(codeNotesCount).toBeGreaterThanOrEqual(2);
    expect(codeNotesCount).toBeLessThanOrEqual(3);

    const tableSlide = readSlide('04-costs-table.html');
    const rows = [...tableSlide.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((match) => match[1] ?? '');
    expect(rows.length).toBeGreaterThanOrEqual(2);
    expect(rows.length).toBeLessThanOrEqual(6);
    for (const row of rows) {
      const cells = [...row.matchAll(/<(?:th|td)>([\s\S]*?)<\/(?:th|td)>/g)].map((match) => (match[1] ?? '').replace(/<[^>]+>/g, '').trim());
      expect(cells.length).toBeGreaterThan(0);
      expect(cells.length, 'колонок ≤ 5').toBeLessThanOrEqual(5);
      for (const cell of cells) expect(cell.length, `ячейка ≤ 40: ${cell}`).toBeLessThanOrEqual(40);
    }
  });

  it('seed baseline проходит prs lint --json: exit 0, 0 ошибок, 0 предупреждений', async () => {
    const root = join(tempRoot('prs-eval-seed-lint-'), 'sorting-basics');
    copyFixture(SEED_DECK, root);
    const lint = await runCli(['lint', root, '--json'], { timeoutMs: 180_000 });
    expect(lint.code, `stderr: ${lint.stderr}`).toBe(0);
    const issues = JSON.parse(lint.stdout) as Array<{ severity: string }>;
    expect(Array.isArray(issues)).toBe(true);
    expect(issues.filter((issue) => issue.severity === 'error')).toHaveLength(0);
    expect(issues.filter((issue) => issue.severity === 'warn')).toHaveLength(0);
    expect(lint.stdout.trim()).toBe('[]');
    expect(lint.stderr).toContain('Ошибок: 0, предупреждений: 0');
  });
});

describe('validateManifest (pure schema checks)', () => {
  it('исходный манифест валиден', () => {
    expect(tasksLib.validateManifest(cloneRaw())).toEqual([]);
    expect(tasksLib.validateManifest(manifest.raw)).toEqual([]);
  });

  it('отклоняет испорченные манифесты (структура, числа, раскладки, контент, промпты, scenario-поля)', () => {
    interface Mutation {
      readonly name: string;
      readonly mutate: (raw: { version: number; name: string; tasks: EvalTask[] }, t: (index: number) => EvalTask) => void;
    }
    const mutations: Mutation[] = [
      { name: 'не объект', mutate: () => undefined },
      { name: 'дублирующийся id', mutate: (_raw, t) => { t(1).id = t(0).id; } },
      { name: 'дублирующийся slug', mutate: (_raw, t) => { t(1).slug = t(0).slug; } },
      { name: 'неизвестный scenario', mutate: (_raw, t) => { t(0).scenario = 'bogus' as EvalTask['scenario']; } },
      { name: 'min > max', mutate: (_raw, t) => { t(0).slides = { min: 13, max: 12 }; } },
      { name: 'min < 1', mutate: (_raw, t) => { t(0).slides = { min: 0, max: 12 }; } },
      { name: 'неизвестная раскладка', mutate: (_raw, t) => { t(0).layouts = { ...t(0).layouts, 'bogus-layout': 1 }; } },
      { name: 'неизвестный content', mutate: (_raw, t) => { t(0).content = { ...t(0).content, bogus: 1 }; } },
      { name: 'fragments > 20', mutate: (_raw, t) => { t(0).content = { ...t(0).content, fragments: 21 }; } },
      { name: 'сумма layouts > max', mutate: (_raw, t) => { t(0).layouts = { ...t(0).layouts, title: 99 }; } },
      { name: 'notesMin > max', mutate: (_raw, t) => { t(0).notesMin = 13; } },
      { name: 'maxFreeSlides > max', mutate: (_raw, t) => { t(0).maxFreeSlides = 13; } },
      { name: 'пустой export', mutate: (_raw, t) => { t(0).export = []; } },
      { name: 'неизвестная цель экспорта', mutate: (_raw, t) => { t(0).export = ['html', 'docx']; } },
      { name: 'короткий prompt', mutate: (_raw, t) => { t(0).prompt = 'Сделай деку'; } },
      { name: 'prompt без раскладки', mutate: (_raw, t) => { t(0).prompt = t(0).prompt.replaceAll('diagram', 'схема'); } },
      { name: 'prompt без 0 предупреждений', mutate: (_raw, t) => { t(0).prompt = t(0).prompt.replace('0 предупреждений', 'чисто'); } },
      { name: 'prompt без запрета free', mutate: (_raw, t) => { t(0).prompt = t(0).prompt.replace('не используй раскладку free', 'используй что угодно'); } },
      { name: 'prompt с data-id', mutate: (_raw, t) => { t(0).prompt += ' Используй data-id="foo".'; } },
      { name: 'prompt с чужим плейсхолдером', mutate: (_raw, t) => { t(0).prompt = `${t(0).prompt} {{other}}`; } },
      { name: 'ingest без source', mutate: (_raw, t) => { delete t(5).source; } },
      { name: 'ingest без ingest-критериев', mutate: (_raw, t) => { delete t(5).ingest; } },
      { name: 'update без seed', mutate: (_raw, t) => { delete t(6).seed; } },
      { name: 'update без addedLayouts', mutate: (_raw, t) => { const update = t(6).update; if (update) delete (update as { addedLayouts?: Record<string, number> }).addedLayouts; } },
      { name: 'update c дублирующимися preserveSlideIds', mutate: (_raw, t) => {
        const update = t(6).update;
        if (update) update.preserveSlideIds = ['opening', 'opening'];
      } },
      { name: 'topic c полем seed', mutate: (_raw, t) => { t(0).seed = 'fixtures/eval/seeds/sorting-basics'; } },
    ];

    for (const mutation of mutations) {
      if (mutation.name === 'не объект') {
        expect(tasksLib.validateManifest(null), mutation.name).not.toEqual([]);
        expect(tasksLib.validateManifest('nope'), mutation.name).not.toEqual([]);
        expect(tasksLib.validateManifest({}), mutation.name).not.toEqual([]);
        continue;
      }
      const raw = cloneRaw();
      const at = (index: number): EvalTask => {
        const item = raw.tasks[index];
        if (item === undefined) throw new Error(`в манифесте нет задачи с индексом ${index}`);
        return item;
      };
      mutation.mutate(raw, at);
      const problems = tasksLib.validateManifest(raw);
      expect(problems.length, `${mutation.name}: ${JSON.stringify(problems)}`).toBeGreaterThan(0);
    }
  });
});
