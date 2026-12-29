/**
 * T3.4 — end-to-end harness runs (Chromium): `--prepare` + `--score` on real
 * fixture decks copied into temp run-dirs, `--screenshots`, missing decks,
 * run.json errors, the clean seed export baseline, and a deterministic
 * simulation of the T3.3 `build/ingest/**` artefact layout for the ingest
 * criterion. Fixtures are never written to; inputs are copied to temp dirs.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  BINARY_SEARCH_DECK,
  CYRILLIC_DECK,
  SEED_DECK,
  cleanupTempRoots,
  copyFixture,
  loadEvalLib,
  pngSize,
  readJsonFile,
  runCli,
  runEval,
  sha256File,
  tempRoot,
  writeJsonFile,
  type ObserveLib,
  type ReportJson,
  type TasksLib,
} from './helpers';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const tasksLib = await loadEvalLib<TasksLib>('tasks.mjs');
const observeLib = await loadEvalLib<ObserveLib>('observe.mjs');
const DATE = '2026-12-27';

afterAll(cleanupTempRoots);

/** Writes a synthetic manifest after validating it with the harness' own schema check. */
function writeManifest(path: string, name: string, tasks: readonly Record<string, unknown>[]): void {
  const raw = { version: 1, name, tasks };
  const problems = tasksLib.validateManifest(raw);
  expect(problems, `синтетический манифест должен быть валиден: ${JSON.stringify(problems)}`).toEqual([]);
  writeJsonFile(path, raw);
}

function missingDeckTask(): Record<string, unknown> {
  return {
    id: 'missing-deck',
    slug: 'missing-deck',
    scenario: 'topic',
    title: 'Отсутствующая дека',
    prompt:
      'Сделай учебную деку со slug `missing-deck` — 1–5 слайдов. Обязательные раскладки: `title` — 1. Заметки докладчика (notes) — не менее 1 заметки. Не используй раскладку free. Проверь деку через lint: 0 ошибок и 0 предупреждений. Экспортируй готовую деку в HTML и PDF.',
    slides: { min: 1, max: 5 },
    layouts: { title: 1 },
    content: {},
    notesMin: 1,
    maxFreeSlides: 0,
    maxLintWarnings: 0,
    export: ['html', 'pdf'],
  };
}

function binarySearchTask(): Record<string, unknown> {
  return {
    id: 'binary-search',
    slug: 'binary-search',
    scenario: 'topic',
    title: 'Бинарный поиск',
    prompt:
      'Сделай учебную деку со slug `binary-search` по бинарному поиску. Объём — 19–19 слайдов. Обязательные раскладки (не меньше указанного числа): `title` — 1, `code-walk` — 3, `steps` — 1, `table` — 1, `diagram` — 1, `summary` — 1, `free` — 1. Контент: не менее 4 слайдов с кодом, не менее 1 таблицы, не менее 1 схемы (Mermaid), не менее 2 слайдов с изображениями, не менее 1 формулы (KaTeX), не менее 1 цитаты, не менее 6 шагов/фрагментов. Заметки докладчика (notes) — не менее 19 заметок. Раскладки только из каталога. Проверь деку через lint: 0 ошибок и 0 предупреждений. Экспортируй готовую деку в HTML и PDF.',
    slides: { min: 19, max: 19 },
    layouts: { title: 1, 'code-walk': 3, steps: 1, table: 1, diagram: 1, summary: 1, free: 1 },
    content: { code: 4, table: 1, diagram: 1, image: 2, math: 1, quote: 1, fragments: 6 },
    notesMin: 19,
    maxFreeSlides: 1,
    maxLintWarnings: 0,
    export: ['html', 'pdf'],
  };
}

function miniDeckTask(): Record<string, unknown> {
  return {
    id: 'mini-deck',
    slug: 'mini-deck',
    scenario: 'topic',
    title: 'Мини-дека',
    prompt:
      'Сделай учебную деку со slug `mini-deck` — 2–2 слайда. Обязательные раскладки: `title` — 1, `bullets` — 1. Заметки докладчика (notes) — не менее 2 заметок. Не используй раскладку free. Проверь деку через lint: 0 ошибок и 0 предупреждений. Экспортируй готовую деку в HTML и PDF.',
    slides: { min: 2, max: 2 },
    layouts: { title: 1, bullets: 1 },
    content: {},
    notesMin: 2,
    maxFreeSlides: 0,
    maxLintWarnings: 0,
    export: ['html', 'pdf'],
  };
}

function ingestMiniTask(): Record<string, unknown> {
  return {
    id: 'ingest-mini',
    slug: 'ingest-mini',
    scenario: 'ingest',
    title: 'Амортизационный анализ (ingest-мини)',
    prompt:
      'Подготовь учебную деку для студентов 2 курса по конспекту `{{sourcePath}}` про амортизационный анализ динамического массива. Работай по источнику: сначала создай деку со slug `ingest-mini`, затем вызови `ingest_prepare` для файла по этому пути (kind `md`) с привязкой к этой деке, прочитай разделы через `ingest_read` по одному и запиши план через `outline_write`. План в `outline_write` должен содержать по одному разделу на слайд с указанием `layout` и тезисов и опираться на заголовки исходника. Затем наполни деку слайдами — 8–8 слайдов. Обязательные раскладки: `title` — 1. Заметки докладчика (notes) — не менее 8 заметок. Не используй раскладку free. Проверь деку через lint: 0 ошибок и 0 предупреждений. Экспортируй готовую деку в HTML и PDF.',
    slides: { min: 8, max: 8 },
    layouts: { title: 1 },
    content: {},
    notesMin: 8,
    maxFreeSlides: 1,
    maxLintWarnings: 0,
    export: ['html', 'pdf'],
    source: { kind: 'md', path: 'fixtures/eval/sources/amortized-analysis.md' },
    ingest: { minSections: 4, outlineMinChars: 400, minSectionTitlesInOutline: 4, minLayoutIdsInOutline: 6 },
  };
}

/** Writes a tiny valid 2-slide deck (title + bullets) for the `--screenshots` test. */
function writeMiniDeck(deck: string): void {
  mkdirSync(join(deck, 'slides'), { recursive: true });
  writeFileSync(join(deck, 'deck.yaml'), 'format: 1\nid: mini-deck\ntitle: "Мини-дека"\ntheme: default\naspect: "16:9"\n', 'utf8');
  writeFileSync(
    join(deck, 'slides', '01-title.html'),
    [
      '---',
      'id: mini-title',
      'layout: title',
      'title: Мини-дека',
      'notes: |',
      '  Заметка к титульному слайду: проверяем harness.',
      '---',
      '<h1 data-slot="title" data-id="title">Мини-дека</h1>',
      '<p data-slot="subtitle" data-id="subtitle">Проверка eval-harness</p>',
      '<p data-slot="meta" data-id="meta">eval · 2026</p>',
      '',
    ].join('\n'),
    'utf8',
  );
  writeFileSync(
    join(deck, 'slides', '02-points.html'),
    [
      '---',
      'id: mini-points',
      'layout: bullets',
      'title: Тезисы',
      'notes: |',
      '  Заметка ко второму слайду: двух слайдов достаточно.',
      '---',
      '<h2 data-slot="title" data-id="title">Тезисы</h2>',
      '<ul data-slot="bullets" data-id="bullets">',
      '  <li data-id="b1">Первый тезис</li>',
      '  <li data-id="b2">Второй тезис</li>',
      '  <li data-id="b3">Третий тезис</li>',
      '</ul>',
      '',
    ].join('\n'),
    'utf8',
  );
}

function check(json: ReportJson, taskIndex: number, id: string): NonNullable<ReportJson['tasks'][number]['checks'][number]> {
  const found = json.tasks[taskIndex]?.checks.find((item) => item.id === id);
  if (found === undefined) throw new Error(`в отчёте нет проверки ${id}`);
  return found;
}

// ── (a) missing deck (light) ────────────────────────────────────────────────

describe('score: отсутствующая дека и ошибки run.json', () => {
  it('деки нет → exit 1, отчёт/JSON созданы с родительскими каталогами, deck-exists fail, остальные не падают', async () => {
    const root = tempRoot('prs-eval-missing-');
    const runDir = join(root, 'run');
    mkdirSync(join(runDir, 'decks'), { recursive: true });
    const manifestPath = join(root, 'tasks.json');
    writeManifest(manifestPath, 'eval-missing', [missingDeckTask()]);
    writeJsonFile(join(runDir, 'run.json'), {
      version: 1,
      profile: 'cloud',
      model: 'deepseek-flash',
      date: DATE,
      tasks: { 'missing-deck': { deck: 'decks/missing-deck', session: 'sess-1', notes: '' } },
    });
    const out = join(root, 'reports', 'nested', 'report.md');
    const result = await runEval([
      '--profile',
      'cloud',
      '--run-dir',
      runDir,
      '--score',
      '--date',
      DATE,
      '--out',
      out,
      '--tasks',
      manifestPath,
    ]);
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toContain('0/1 passed');
    expect(result.stdout).toContain('missing-deck');
    expect(existsSync(out)).toBe(true);
    const jsonPath = out.replace(/\.md$/, '.json');
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(dirname(out))).toBe(true);

    const md = readFileSync(out, 'utf8');
    expect(md).toContain('# Eval report — cloud — 2026-12-27');
    expect(md).toContain('- Result: **0/1 tasks passed**; failed: `missing-deck`');
    expect(md).toContain('### `missing-deck` — FAIL');
    expect(md).toContain('- `deck-exists`: каталог деки не найден: decks/missing-deck');
    expect(md).toContain('## Not checked by the harness');
    expect(md).not.toMatch(/undefined|NaN|\[object Object\]/);

    const json = readJsonFile<ReportJson>(jsonPath);
    expect(json.summary).toEqual({ total: 1, passed: 0, failed: 1 });
    expect(json.tasks).toHaveLength(1);
    expect(json.tasks[0]?.id).toBe('missing-deck');
    expect(json.tasks[0]?.pass).toBe(false);
    expect(json.tasks[0]?.checks.map((item) => item.id)).toEqual(['run-entry', 'deck-exists']);
    expect(json.tasks[0]?.checks.find((item) => item.id === 'run-entry')?.ok).toBe(true);
    expect(json.tasks[0]?.checks.find((item) => item.id === 'deck-exists')?.ok).toBe(false);
    expect(json.tasks[0]?.failures.map((item) => item.id)).toEqual(['deck-exists']);
    expect(json.tasks[0]?.metrics.slides).toBeNull();
    expect(json.tasks[0]?.checks.every((item) => item.id === 'run-entry' || item.id === 'deck-exists')).toBe(true);

    // --no-json: Markdown only, exit 1 still.
    const outNoJson = join(root, 'reports', 'nojson.md');
    const noJson = await runEval([
      '--profile',
      'cloud',
      '--run-dir',
      runDir,
      '--score',
      '--date',
      DATE,
      '--out',
      outNoJson,
      '--tasks',
      manifestPath,
      '--no-json',
    ]);
    expect(noJson.code).toBe(1);
    expect(existsSync(outNoJson)).toBe(true);
    expect(existsSync(outNoJson.replace(/\.md$/, '.json'))).toBe(false);
    expect(readFileSync(outNoJson, 'utf8')).toContain('0/1 tasks passed');

    // --date / model fallbacks: run.json.date and the profile default when run.json.model is empty.
    const fallbackRun = join(root, 'run-fallback');
    mkdirSync(join(fallbackRun, 'decks'), { recursive: true });
    writeJsonFile(join(fallbackRun, 'run.json'), {
      version: 1,
      profile: 'cloud',
      model: '',
      date: DATE,
      tasks: { 'missing-deck': { deck: 'decks/missing-deck', session: null, notes: '' } },
    });
    const outFallback = join(root, 'reports', 'fallback.md');
    const fallback = await runEval(['--profile', 'cloud', '--run-dir', fallbackRun, '--score', '--out', outFallback, '--tasks', manifestPath]);
    expect(fallback.code, fallback.stderr).toBe(1);
    const fallbackMd = readFileSync(outFallback, 'utf8');
    expect(fallbackMd).toContain('# Eval report — cloud — 2026-12-27');
    expect(fallbackMd).toContain('- Model: deepseek-flash');
    expect(fallbackMd).toContain('- Result: **0/1 tasks passed**');
  });

  it('score без run.json, с битым run.json, без tasks или с несуществующим run-dir → exit 2, отчёт не пишется', async () => {
    const root = tempRoot('prs-eval-badrun-');
    const manifestPath = join(root, 'tasks.json');
    writeManifest(manifestPath, 'eval-missing', [missingDeckTask()]);
    const out = join(root, 'should-not-exist.md');
    const baseArgs = ['--profile', 'cloud', '--score', '--date', DATE, '--out', out, '--tasks', manifestPath];

    const emptyDir = join(root, 'empty');
    mkdirSync(emptyDir, { recursive: true });
    let result = await runEval([...baseArgs, '--run-dir', emptyDir]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('run.json');
    expect(existsSync(out)).toBe(false);

    writeFileSync(join(emptyDir, 'run.json'), '{oops', 'utf8');
    result = await runEval([...baseArgs, '--run-dir', emptyDir]);
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/run\.json/);
    expect(existsSync(out)).toBe(false);

    writeJsonFile(join(emptyDir, 'run.json'), { version: 1 });
    result = await runEval([...baseArgs, '--run-dir', emptyDir]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('tasks');
    expect(existsSync(out)).toBe(false);

    writeJsonFile(join(emptyDir, 'run.json'), { version: 1, tasks: {} });
    result = await runEval([...baseArgs, '--run-dir', join(root, 'nope')]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--run-dir');
    expect(existsSync(out)).toBe(false);

    // Score-only flag misuse → exit 2.
    result = await runEval(['--profile', 'cloud', '--run-dir', emptyDir, '--score', '--force', '--out', out, '--tasks', manifestPath]);
    expect(result.code).toBe(2);
    result = await runEval(['--profile', 'cloud', '--run-dir', emptyDir, '--score', '--model', 'x', '--out', out, '--tasks', manifestPath]);
    expect(result.code).toBe(2);
    result = await runEval(['--run-dir', emptyDir, '--score', '--out', out, '--tasks', manifestPath]);
    expect(result.code).toBe(2);
  });

  it('update-задача с несуществующим seed → exit 3 (внутренняя ошибка harness), отчёт не пишется', async () => {
    const root = tempRoot('prs-eval-baseline-missing-');
    const runDir = join(root, 'run');
    mkdirSync(join(runDir, 'decks'), { recursive: true });
    const manifestPath = join(root, 'tasks.json');
    writeManifest(manifestPath, 'eval-bad-baseline', [
      {
        id: 'broken-update',
        slug: 'broken-update',
        scenario: 'update',
        title: 'Битая update-задача',
        prompt:
          'Доработай существующую деку `broken-update` — 1–1 слайда. Обязательные раскладки: `free` — 1. Закреплённый (locked) элемент не трогай; открой деку через `deck_manifest`. Заметки докладчика — не менее 0 заметок. Проверь деку через lint: 0 ошибок и 0 предупреждений. Экспортируй готовую деку в HTML и PDF.',
        slides: { min: 1, max: 1 },
        layouts: { free: 1 },
        content: {},
        notesMin: 0,
        maxFreeSlides: 1,
        maxLintWarnings: 0,
        export: ['html', 'pdf'],
        seed: 'fixtures/eval/seeds/does-not-exist',
        update: { preserveSlideIds: ['opening'], lockedElementId: 'pinned-note', addedLayouts: { free: 1 } },
      },
    ]);
    writeJsonFile(join(runDir, 'run.json'), {
      version: 1,
      profile: 'cloud',
      model: 'deepseek-flash',
      date: DATE,
      tasks: { 'broken-update': { deck: 'decks/broken-update', session: null, notes: '' } },
    });
    const out = join(root, 'out', 'report.md');
    const result = await runEval(['--profile', 'cloud', '--run-dir', runDir, '--score', '--date', DATE, '--out', out, '--tasks', manifestPath]);
    expect(result.code, result.stderr).toBe(3);
    expect(result.stderr).toContain('внутренняя ошибка harness');
    expect(result.stderr).toMatch(/seed|baseline/);
    expect(existsSync(out)).toBe(false);
    expect(existsSync(out.replace(/\.md$/, '.json'))).toBe(false);
  });
});

// ── (b) seed export baseline ────────────────────────────────────────────────

describe('seed sorting-basics: экспортный baseline', () => {
  it('prs export --html --pdf на копии seed: exit 0, HTML+PDF, 5 страниц', async () => {
    const root = tempRoot('prs-eval-seed-export-');
    const deck = join(root, 'sorting-basics');
    copyFixture(SEED_DECK, deck);
    const result = await runCli(['export', deck, '--html', '--pdf'], { timeoutMs: 180_000 });
    expect(result.code, result.stderr).toBe(0);
    const exportRoot = join(deck, 'export');
    expect(readdirSync(exportRoot)).toEqual(['sorting-basics']);
    const html = join(exportRoot, 'sorting-basics', 'sorting-basics.html');
    const pdf = join(exportRoot, 'sorting-basics', 'sorting-basics.pdf');
    expect(existsSync(html)).toBe(true);
    expect(existsSync(pdf)).toBe(true);
    expect(readFileSync(html).length).toBeGreaterThan(1000);
    const pdfBytes = readFileSync(pdf);
    expect(observeLib.countPdfPages(pdfBytes)).toBe(5);
  });
});

// ── (c) binary-search (19 slides, all 15 layouts) ───────────────────────────

describe('score: binary-search (19 слайдов, все 15 раскладок) — 1/1 PASS', () => {
  const EXPECTED_LAYOUTS: Record<string, number> = {
    title: 1,
    section: 2,
    bullets: 2,
    'two-col': 1,
    'code-walk': 3,
    'code-full': 1,
    'image-focus': 1,
    'image-side': 1,
    table: 1,
    comparison: 1,
    steps: 1,
    diagram: 1,
    quote: 1,
    summary: 1,
    free: 1,
  };
  const EXPECTED_CONTENT = { code: 4, table: 1, diagram: 1, image: 2, math: 34, quote: 1, fragments: 6 };

  it('--prepare + копия деки + --score → exit 0, 1/1, метрики/отчёт/JSON корректны, исходники не изменены', async () => {
    const root = tempRoot('prs-eval-bs-');
    const runDir = join(root, 'run');
    const manifestPath = join(root, 'tasks.json');
    writeManifest(manifestPath, 'eval-synthetic', [binarySearchTask()]);

    const prepared = await runEval(['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, '--tasks', manifestPath]);
    expect(prepared.code, prepared.stderr).toBe(0);
    const deck = join(runDir, 'decks', 'binary-search');
    copyFixture(BINARY_SEARCH_DECK, deck);

    const sourceFiles = ['deck.yaml', ...readdirSync(join(deck, 'slides')).filter((name) => name.endsWith('.html')).sort().map((name) => `slides/${name}`)];
    const before = new Map(sourceFiles.map((relative) => [relative, sha256File(join(deck, relative))] as const));

    const out = join(root, 'out', 'report.md');
    const result = await runEval(['--profile', 'cloud', '--run-dir', runDir, '--score', '--date', DATE, '--out', out, '--tasks', manifestPath]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('1/1 passed');
    expect(existsSync(out)).toBe(true);
    const jsonPath = out.replace(/\.md$/, '.json');
    expect(existsSync(jsonPath)).toBe(true);

    // Sources are never modified by --score; artefacts appear only in the run-dir copy.
    for (const [relative, hash] of before) {
      expect(sha256File(join(deck, relative)), `${relative}: sha256 до/после score`).toBe(hash);
    }
    expect(existsSync(join(deck, 'deck.json'))).toBe(true);
    expect(existsSync(join(deck, 'build', 'slides'))).toBe(true);
    expect(existsSync(join(deck, 'export', 'binary-search', 'binary-search.html'))).toBe(true);
    expect(existsSync(join(deck, 'export', 'binary-search', 'binary-search.pdf'))).toBe(true);

    // Markdown report.
    const md = readFileSync(out, 'utf8');
    expect(md).toContain('# Eval report — cloud — 2026-12-27');
    expect(md).toContain('- Model: deepseek-flash');
    expect(md).toContain('- Harness: eval-synthetic (1 task)');
    expect(md).toContain('- Result: **1/1 tasks passed**');
    expect(md).toContain('### `binary-search` — PASS');
    expect(md).toContain('- title: Бинарный поиск');
    expect(md).toContain('- checks: 11/11 passed');
    expect(md).toContain('- slides: 19 (19–19)');
    expect(md).toContain('- lint: errors 0, warnings 0 (exit 0)');
    expect(md).toContain('- layouts: title 1, section 2, bullets 2, two-col 1, code-walk 3, code-full 1, image-focus 1, image-side 1, table 1, comparison 1, steps 1, diagram 1, quote 1, summary 1, free 1');
    expect(md).toContain('- content: code 4, table 1, diagram 1, image 2, math 34, quote 1, fragments 6');
    expect(md).toContain('- notes: 19; free: 1');
    expect(md).toContain('- export: html ');
    expect(md).toContain('pdf 19 pages (slides 19)');
    expect(md).toContain('## Failures\n\nНет — все задачи прошли формальные критерии.');
    expect(md).toContain('## Not checked by the harness');
    expect(md).not.toContain(' — FAIL');
    expect(md).not.toMatch(/undefined|NaN|\[object Object\]/);

    // JSON report.
    const json = readJsonFile<ReportJson>(jsonPath);
    expect(json.version).toBe(1);
    expect(json.date).toBe(DATE);
    expect(json.profile).toBe('cloud');
    expect(json.model).toBe('deepseek-flash');
    expect(json.harness).toBe('eval-synthetic');
    expect(json.summary).toEqual({ total: 1, passed: 1, failed: 0 });
    expect(json.tasks).toHaveLength(1);
    const first = json.tasks[0];
    expect(first?.id).toBe('binary-search');
    expect(first?.pass).toBe(true);
    expect(first?.failures).toEqual([]);
    expect(first?.checks.map((item) => item.id)).toEqual([
      'run-entry',
      'deck-exists',
      'slides-count',
      'lint-parse',
      'lint-errors',
      'lint-warnings',
      'layouts',
      'free-limit',
      'content',
      'notes',
      'export',
    ]);
    expect(first?.checks.every((item) => item.ok)).toBe(true);
    expect(first?.metrics.slides).toBe(19);
    expect(first?.metrics.lintErrors).toBe(0);
    expect(first?.metrics.lintWarnings).toBe(0);
    expect(first?.metrics.notes).toBe(19);
    expect(first?.metrics.freeSlides).toBe(1);
    expect(first?.metrics.pdfPages).toBe(19);
    expect(first?.metrics.layouts).toEqual(EXPECTED_LAYOUTS);
    expect(first?.metrics.content).toEqual(EXPECTED_CONTENT);
    expect(first?.metrics.htmlBytes ?? 0).toBeGreaterThan(1000);
    expect(first?.metrics.pdfBytes ?? 0).toBeGreaterThan(10_000);
    expect(JSON.parse(readFileSync(jsonPath, 'utf8'))).toEqual(json);
    expect(check(json, 0, 'slides-count').actual).toBe('19');
    expect(check(json, 0, 'slides-count').expected).toBe('19–19');
    expect(check(json, 0, 'export').ok).toBe(true);
    expect(check(json, 0, 'export').details?.pdf).toEqual({ exists: true, bytes: first?.metrics.pdfBytes, pages: 19, path: 'export/binary-search/binary-search.pdf' });
  });
});

// ── (d) --screenshots on a mini deck ────────────────────────────────────────

describe('score --screenshots: мини-дека (2 слайда)', () => {
  it('создаёт 2 PNG 1280×720 в <runDir>/screenshots/<taskId>/, критерий screenshots ok', async () => {
    const root = tempRoot('prs-eval-mini-');
    const runDir = join(root, 'run');
    const manifestPath = join(root, 'tasks.json');
    writeManifest(manifestPath, 'eval-mini', [miniDeckTask()]);
    const prepared = await runEval(['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, '--tasks', manifestPath]);
    expect(prepared.code, prepared.stderr).toBe(0);
    writeMiniDeck(join(runDir, 'decks', 'mini-deck'));

    const out = join(root, 'out', 'report.md');
    const result = await runEval(['--profile', 'cloud', '--run-dir', runDir, '--score', '--date', DATE, '--out', out, '--tasks', manifestPath, '--screenshots']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('1/1 passed');

    const shotsDir = join(runDir, 'screenshots', 'mini-deck');
    const files = readdirSync(shotsDir).filter((name) => name.endsWith('.png')).sort();
    expect(files).toEqual(['01-mini-title.png', '02-mini-points.png']);
    for (const file of files) {
      const png = readFileSync(join(shotsDir, file));
      expect(png.length, file).toBeGreaterThan(1000);
      expect(pngSize(png), file).toEqual({ width: 1280, height: 720 });
    }

    const json = readJsonFile<ReportJson>(out.replace(/\.md$/, '.json'));
    expect(json.summary).toEqual({ total: 1, passed: 1, failed: 0 });
    const taskJson = json.tasks[0];
    expect(taskJson?.metrics.slides).toBe(2);
    expect(taskJson?.metrics.pdfPages).toBe(2);
    expect(taskJson?.checks.map((item) => item.id)).toContain('screenshots');
    const screenshots = check(json, 0, 'screenshots');
    expect(screenshots.ok).toBe(true);
    expect(screenshots.actual).toBe('2/2 PNG');
    expect(screenshots.details?.dir).toBe('screenshots/mini-deck');
    expect(screenshots.details?.expected).toBe(2);
    expect(screenshots.details?.produced).toBe(2);
    const shots = screenshots.details?.shots as Array<{ slideId: string; path: string; exists: boolean; bytes: number }>;
    expect(shots.map((shot) => shot.slideId)).toEqual(['mini-title', 'mini-points']);
    expect(shots.map((shot) => shot.path)).toEqual(['screenshots/mini-deck/01-mini-title.png', 'screenshots/mini-deck/02-mini-points.png']);
    expect(shots.every((shot) => shot.exists && shot.bytes > 0)).toBe(true);

    const md = readFileSync(out, 'utf8');
    expect(md).toContain('- Result: **1/1 tasks passed**');
    expect(md).toContain('| `mini-deck` | topic | PASS | 2 | 0/0 | ✓ 2/2 | — | ✓ html+pdf | ✓ 2/2 |');
    expect(md).toContain('- screenshots: 2/2 PNG 1280×720 → `screenshots/mini-deck`');
    expect(md).not.toContain(' — FAIL');
  });
});

// ── (e) ingest artefacts (simulated T3.3 storage layout) ────────────────────

describe('score: ingest-задача на смоделированных артефактах T3.3 (build/ingest/**)', () => {
  it('sections.json + outline.md из build/ingest/<id>/ → ingest ok; --prepare подставил абсолютный sourcePath в промпт', async () => {
    const root = tempRoot('prs-eval-ingest-');
    const runDir = join(root, 'run');
    const manifestPath = join(root, 'tasks.json');
    writeManifest(manifestPath, 'eval-ingest', [ingestMiniTask()]);
    const prepared = await runEval(['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, '--tasks', manifestPath]);
    expect(prepared.code, prepared.stderr).toBe(0);

    // The copied source and the absolute path in the runbook prompt.
    const copiedSource = join(runDir, 'sources', 'amortized-analysis.md');
    expect(existsSync(copiedSource)).toBe(true);
    const runbook = readFileSync(join(runDir, 'runbook.md'), 'utf8');
    expect(runbook).toContain(copiedSource);
    expect(runbook).toContain('Подготовь учебную деку для студентов 2 курса по конспекту `' + copiedSource + '`');
    expect(runbook).not.toContain('{{sourcePath}}');

    // The "agent" produced the deck + T3.3-style build/ingest artefacts.
    const deck = join(runDir, 'decks', 'ingest-mini');
    copyFixture(CYRILLIC_DECK, deck);
    const ingestDir = join(deck, 'build', 'ingest', 'md-0123456789abcdef');
    mkdirSync(ingestDir, { recursive: true });
    const sourceText = readFileSync(copiedSource, 'utf8');
    const sections = sourceText
      .split(/^##[ \t]+/m)
      .slice(1)
      .map((part, index) => {
        const newline = part.indexOf('\n');
        const title = part.slice(0, newline).trim();
        const text = part.slice(newline + 1).trim();
        return { idx: index, title, chars: text.length, text };
      });
    expect(sections).toHaveLength(6);
    writeJsonFile(join(ingestDir, 'sections.json'), {
      format: 1,
      ingestId: 'md-0123456789abcdef',
      kind: 'md',
      source: { kind: 'md', path: copiedSource },
      title: 'Амортизационный анализ динамического массива',
      sourceHash: `sha256:${'0'.repeat(64)}`,
      sections,
      warnings: [],
    });
    const layouts = ['title', 'code-walk', 'table', 'diagram', 'steps', 'summary'];
    const outlineLines = ['# План деки «Амортизационный анализ»', '', 'Раскладки: section, bullets — вводные слайды.', ''];
    sections.forEach((section, index) => {
      outlineLines.push(`## ${index + 1}. ${section.title}`);
      outlineLines.push(`- layout: ${layouts[index] ?? 'bullets'}`);
      outlineLines.push(`- тезисы: главная мысль раздела «${section.title}», определения, оценка сложности и пример.`);
      outlineLines.push('');
    });
    const outline = outlineLines.join('\n');
    expect(outline.length).toBeGreaterThanOrEqual(400);
    writeFileSync(join(ingestDir, 'outline.md'), outline, 'utf8');

    const out = join(root, 'out', 'report.md');
    const result = await runEval(['--profile', 'cloud', '--run-dir', runDir, '--score', '--date', DATE, '--out', out, '--tasks', manifestPath]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('1/1 passed');

    const json = readJsonFile<ReportJson>(out.replace(/\.md$/, '.json'));
    expect(json.summary).toEqual({ total: 1, passed: 1, failed: 0 });
    expect(json.tasks[0]?.id).toBe('ingest-mini');
    expect(json.tasks[0]?.pass).toBe(true);
    expect(json.tasks[0]?.checks.map((item) => item.id)).toContain('ingest');
    expect(json.tasks[0]?.metrics.slides).toBe(8);
    expect(json.tasks[0]?.metrics.pdfPages).toBe(8);
    const ingest = check(json, 0, 'ingest');
    expect(ingest.ok).toBe(true);
    expect(ingest.actual).toContain('секций 6');
    const details = ingest.details as {
      buildIngestDirExists: boolean;
      sectionsFiles: string[];
      outlineFiles: string[];
      chosen: { sectionsPath: string; outlinePath: string; sectionsCount: number; matchedTitles: number; matchedLayouts: number; outlineChars: number };
    };
    expect(details.buildIngestDirExists).toBe(true);
    expect(details.sectionsFiles).toEqual(['build/ingest/md-0123456789abcdef/sections.json']);
    expect(details.outlineFiles).toEqual(['build/ingest/md-0123456789abcdef/outline.md']);
    expect(details.chosen.sectionsPath).toBe('build/ingest/md-0123456789abcdef/sections.json');
    expect(details.chosen.outlinePath).toBe('build/ingest/md-0123456789abcdef/outline.md');
    expect(details.chosen.sectionsCount).toBe(6);
    expect(details.chosen.matchedTitles).toBeGreaterThanOrEqual(4);
    expect(details.chosen.matchedLayouts).toBeGreaterThanOrEqual(6);
    expect(details.chosen.outlineChars).toBeGreaterThanOrEqual(400);

    const md = readFileSync(out, 'utf8');
    expect(md).toContain('- Result: **1/1 tasks passed**');
    expect(md).toContain('- ingest: секций 6, outline ');
    expect(md).toContain('`build/ingest/md-0123456789abcdef/sections.json`');
    expect(md).not.toContain(' — FAIL');
  });
});
