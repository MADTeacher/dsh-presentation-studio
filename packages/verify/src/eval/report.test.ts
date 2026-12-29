/**
 * T3.4 — report builder (`eval/lib/report.mjs`): Markdown + JSON structure,
 * 7/7 and partial-fail wording, failures, per-task evidence, `Not checked`,
 * Cyrillic, determinism, no `undefined`/NaN, and graceful handling of missing
 * metrics (deck.json unavailable).
 */

import { describe, expect, it } from 'vitest';

import {
  TASKS_MANIFEST,
  loadEvalLib,
  loadScreenshotsModule,
  type CriteriaLib,
  type EvalCheck,
  type EvalFailure,
  type EvalMetrics,
  type EvalResult,
  type EvalTask,
  type Observation,
  type ReportInput,
  type ReportLib,
  type TasksLib,
} from './helpers';

const tasksLib = await loadEvalLib<TasksLib>('tasks.mjs');
const reportLib = await loadEvalLib<ReportLib>('report.mjs');
const criteriaLib = await loadEvalLib<CriteriaLib>('criteria.mjs');
const manifest = tasksLib.loadManifest({ manifestPath: TASKS_MANIFEST });
const tasks = manifest.tasks;
const byId = new Map(tasks.map((item) => [item.id, item] as const));

function task(id: string): EvalTask {
  const found = byId.get(id);
  if (found === undefined) throw new Error(`нет задачи ${id}`);
  return found;
}

const RUN_DIR = 'C:\\runs\\eval-2026-12-27-cloud';

function okResult(item: EvalTask): EvalResult {
  const slides = item.slides.min + (item.scenario === 'update' ? 0 : 1);
  const layouts: Record<string, number> = {};
  for (const layout of tasksLib.LAYOUT_IDS) layouts[layout] = item.layouts[layout] ?? 0;
  if (item.id === 'hash-tables') layouts.bullets = 2;

  const content: Record<string, number | null> = { code: 0, table: 0, diagram: 0, image: 0, math: 0, quote: 0, fragments: 0 };
  for (const kind of tasksLib.CONTENT_KINDS) content[kind] = item.content[kind] ?? 0;
  if (item.id === 'hash-tables') {
    content.math = 3;
    content.fragments = 4;
  }

  const notes = item.notesMin + 1;
  const htmlBytes = item.id === 'hash-tables' ? 1_258_291 : 60_000;
  const metrics: EvalMetrics = {
    slides,
    lintErrors: 0,
    lintWarnings: 0,
    layouts,
    content,
    notes,
    freeSlides: item.maxFreeSlides,
    pdfPages: slides,
    htmlBytes,
    pdfBytes: 2_000_000,
  };

  const checks: EvalCheck[] = [
    { id: 'run-entry', ok: true, expected: 'запись задачи в run.json с непустым полем deck', actual: `deck: decks/${item.slug}` },
    { id: 'deck-exists', ok: true, expected: 'каталог деки с deck.yaml и slides/', actual: 'каталог деки, deck.yaml, slides/ — есть' },
    { id: 'slides-count', ok: true, expected: `${item.slides.min}–${item.slides.max}`, actual: String(slides) },
    { id: 'lint-parse', ok: true, expected: 'stdout — валидный JSON-массив Issue[]', actual: 'JSON-массив (0 issues)' },
    { id: 'lint-errors', ok: true, expected: 'exit 0 and errors 0', actual: 'exit 0, errors 0', details: { exit: 0, errors: 0 } },
    { id: 'lint-warnings', ok: true, expected: `≤ ${item.maxLintWarnings}`, actual: '0' },
    { id: 'layouts', ok: true, expected: '…', actual: '…', details: { counts: layouts, missing: [] } },
    { id: 'free-limit', ok: true, expected: `≤ ${item.maxFreeSlides}`, actual: String(item.maxFreeSlides) },
    { id: 'content', ok: true, expected: '…', actual: '…', details: { actual: content, missing: [] } },
    { id: 'notes', ok: true, expected: `≥ ${item.notesMin}`, actual: String(notes) },
    {
      id: 'export',
      ok: true,
      expected: 'exit 0; экспорт html+pdf; pdf pages = slides',
      actual: `exit 0; html ${htmlBytes} B; pdf 2000000 B, ${slides} pages`,
      details: {
        exit: 0,
        targets: item.export,
        html: { exists: true, bytes: htmlBytes, path: null },
        pdf: { exists: true, bytes: 2_000_000, pages: slides, path: null },
      },
    },
  ];
  if (item.ingest !== undefined) {
    checks.push({
      id: 'ingest',
      ok: true,
      expected: 'секций ≥ 4; outline ≥ 400 символов; заголовков секций ≥ 4; раскладок ≥ 6',
      actual: 'секций 6, outline 650 символов, заголовков 5, раскладок 7',
      details: {
        chosen: {
          sectionsPath: 'build/ingest/md-0123456789abcdef/sections.json',
          outlinePath: 'build/ingest/md-0123456789abcdef/outline.md',
          sectionsCount: 6,
          outlineChars: 650,
          matchedTitles: 5,
          matchedLayouts: 7,
        },
      },
    });
  }
  if (item.update !== undefined) {
    checks.push({
      id: 'update',
      ok: true,
      expected: '…',
      actual: '…',
      details: {
        preserveSlideIds: item.update.preserveSlideIds,
        missingPreserveIds: [],
        lockedElementId: item.update.lockedElementId,
        lockedOk: true,
        addedLayouts: Object.entries(item.update.addedLayouts).map(([layout, min]) => ({ layout, min, actual: min })),
      },
    });
  }
  return { id: item.id, pass: true, checks, metrics, failures: [] };
}

function input(results: EvalResult[], overrides: Partial<ReportInput> = {}): ReportInput {
  const base: ReportInput = {
    date: '2026-12-27',
    profile: 'cloud',
    model: 'deepseek-flash',
    harnessName: 'eval-v1',
    tasksPath: 'fixtures/eval/tasks.v1.json',
    runDir: RUN_DIR,
    tasks,
    results,
  };
  return { ...base, ...overrides };
}

function failCheck(result: EvalResult, id: string, ok: boolean, actual?: string): EvalCheck {
  const found = result.checks.find((item) => item.id === id);
  if (found === undefined) throw new Error(`нет проверки ${id}`);
  found.ok = ok;
  if (actual !== undefined) found.actual = actual;
  return found;
}

describe('buildReport: 7/7 PASS', () => {
  const results = tasks.map((item) => okResult(item));
  const report = reportLib.buildReport(input(results));
  const { markdown, json, jsonText } = report;

  it('Markdown: заголовок, шапка, summary-таблица, 7/7, per-task evidence, Not checked', () => {
    expect(markdown.startsWith('# Eval report — cloud — 2026-12-27\n')).toBe(true);
    expect(markdown).toContain('- Profile: cloud');
    expect(markdown).toContain('- Model: deepseek-flash');
    expect(markdown).toContain('- Harness: eval-v1 (7 tasks), tasks `fixtures/eval/tasks.v1.json`');
    expect(markdown).toContain(`- Run dir: \`${RUN_DIR}\``);
    expect(markdown).toContain('- Result: **7/7 tasks passed**');
    expect(markdown).not.toContain('failed:');

    expect(markdown).toContain('## Summary\n');
    expect(markdown).toContain('| Task | Scenario | Verdict | Slides | Lint E/W | Layouts | Content | Export | Notes |');
    expect(markdown).toContain('|---|---|---:|---:|---:|---|---|---|---|');
    const rows = [
      '| `hash-tables` | topic | PASS | 11 | 0/0 | ✓ 8/8 | ✓ 5/5 | ✓ html+pdf | ✓ 7/6 |',
      '| `graphs-bfs-dfs` | topic | PASS | 10 | 0/0 | ✓ 9/9 | ✓ 4/4 | ✓ html+pdf | ✓ 6/5 |',
      '| `dynamic-programming` | topic | PASS | 11 | 0/0 | ✓ 9/9 | ✓ 5/5 | ✓ html+pdf | ✓ 6/5 |',
      '| `agent-harness` | topic | PASS | 11 | 0/0 | ✓ 9/9 | ✓ 3/3 | ✓ html+pdf | ✓ 7/6 |',
      '| `complexity-refresher` | topic | PASS | 9 | 0/0 | ✓ 7/7 | ✓ 5/5 | ✓ html+pdf | ✓ 5/4 |',
      '| `ingest-amortized` | ingest | PASS | 10 | 0/0 | ✓ 8/8 | ✓ 5/5 | ✓ html+pdf | ✓ 6/5 |',
      '| `update-existing-deck` | update | PASS | 7 | 0/0 | ✓ 7/7 | ✓ 2/2 | ✓ html+pdf | ✓ 6/5 |',
    ];
    for (const row of rows) expect(markdown, row).toContain(row);

    expect(markdown).toContain('## Failures\n\nНет — все задачи прошли формальные критерии.');
    expect(markdown).toContain('## Per-task evidence');
    for (const item of tasks) expect(markdown).toContain(`### \`${item.id}\` — PASS`);
    expect(markdown).not.toContain(' — FAIL');

    // Per-task evidence of hash-tables (exact example-like lines).
    const hashStart = markdown.indexOf('### `hash-tables` — PASS');
    const hashEnd = markdown.indexOf('### `graphs-bfs-dfs` — PASS');
    expect(hashStart).toBeGreaterThan(0);
    expect(hashEnd).toBeGreaterThan(hashStart);
    const hashBlock = markdown.slice(hashStart, hashEnd);
    expect(hashBlock).toContain('- title: Хеш-таблицы: коллизии и открытая адресация');
    expect(hashBlock).toContain('- checks: 11/11 passed');
    expect(hashBlock).toContain('- slides: 11 (10–12)');
    expect(hashBlock).toContain('- lint: errors 0, warnings 0 (exit 0)');
    expect(hashBlock).toContain('- layouts: title 1, bullets 2, two-col 1, code-walk 1, table 1, steps 1, diagram 1, summary 1');
    expect(hashBlock).toContain('- content: code 2, table 1, diagram 1, math 3, fragments 4');
    expect(hashBlock).toContain('- notes: 7; free: 0');
    expect(hashBlock).toContain('- export: html 1.2 MB, pdf 11 pages (slides 11)');

    // Scenario-specific evidence.
    expect(markdown).toContain('- ingest: секций 6, outline 650 символов, заголовков 5, раскладок 7 → `build/ingest/md-0123456789abcdef/sections.json`, `build/ingest/md-0123456789abcdef/outline.md`');
    expect(markdown).toContain('- update: preserve 5/5 ids; locked «pinned-note» байт-в-байт; added comparison 1/1, summary 1/1');

    // Not checked section.
    const notChecked = markdown.slice(markdown.indexOf('## Not checked by the harness'));
    expect(notChecked).toContain('Visual quality, didactics, factual accuracy, language quality');
    expect(notChecked).toContain('reviewer with vision');
    expect(notChecked).toContain('Real deck #2');
    expect(notChecked).toContain('Local profile evaluation');
    expect(notChecked.length).toBeGreaterThan(200);

    // Cyrillic survives; no service strings.
    expect(markdown).toContain('Хеш-таблицы: коллизии и открытая адресация');
    expect(markdown).toContain('Нет — все задачи прошли формальные критерии.');
    expect(markdown).not.toContain('\uFFFD');
    expect(Buffer.from(markdown, 'utf8').toString('utf8')).toBe(markdown);
    expect(markdown).not.toMatch(/undefined|NaN|\[object Object\]/);
    expect(markdown.endsWith('\n')).toBe(true);
    expect(markdown.endsWith('\n\n')).toBe(false);
  });

  it('JSON: структура, порядок ключей и задач, summary 7/7, смысл совпадает с Markdown', () => {
    expect(Object.keys(json)).toEqual(['version', 'date', 'profile', 'model', 'harness', 'tasksPath', 'runDir', 'tasks', 'summary']);
    expect(json.version).toBe(1);
    expect(json.date).toBe('2026-12-27');
    expect(json.profile).toBe('cloud');
    expect(json.model).toBe('deepseek-flash');
    expect(json.harness).toBe('eval-v1');
    expect(json.tasksPath).toBe('fixtures/eval/tasks.v1.json');
    expect(json.runDir).toBe(RUN_DIR);
    expect(json.summary).toEqual({ total: 7, passed: 7, failed: 0 });
    expect(Object.keys(json.summary)).toEqual(['total', 'passed', 'failed']);
    expect(json.tasks.map((item) => item.id)).toEqual(tasks.map((item) => item.id));
    for (const [index, item] of json.tasks.entries()) {
      expect(Object.keys(item)).toEqual(['id', 'pass', 'checks', 'metrics', 'failures']);
      expect(item.pass, item.id).toBe(true);
      expect(item.failures, item.id).toEqual([]);
      expect(item.checks.length, item.id).toBeGreaterThanOrEqual(11);
      expect(item.checks.every((check) => check.ok), item.id).toBe(true);
      expect(item.metrics.slides, item.id).toBe(results[index]?.metrics.slides);
    }
    expect(json.tasks[0]?.metrics).toEqual(results[0]?.metrics);
    expect(json.tasks[0]?.checks).toEqual(results[0]?.checks);
    // JSON text is canonical and round-trips to the same object.
    expect(jsonText.endsWith('\n')).toBe(true);
    expect(JSON.parse(jsonText)).toEqual(json);
    expect(jsonText).not.toMatch(/NaN|undefined/);
    // Fixed task order and deterministic JSON text.
    expect(JSON.stringify(json)).toBe(JSON.stringify(reportLib.buildReportJson(input(results))));
  });

  it('детерминизм: повторный вызов даёт байт-в-байт те же Markdown и JSON', () => {
    const again = reportLib.buildReport(input(results));
    expect(again.markdown).toBe(markdown);
    expect(again.jsonText).toBe(jsonText);
    expect(JSON.stringify(again.json)).toBe(JSON.stringify(json));
  });
});

describe('buildReport: частичный fail (5/7)', () => {
  const results = tasks.map((item) => okResult(item));

  // dynamic-programming: missing code-full layout + 2 lint warnings.
  const dp = results[2] as EvalResult;
  dp.pass = false;
  const dpLayouts = failCheck(dp, 'layouts', false, '…');
  dpLayouts.details = { counts: { ...dp.metrics.layouts, 'code-full': 0 }, missing: [{ layout: 'code-full', min: 1, actual: 0 }] };
  const dpWarnings = failCheck(dp, 'lint-warnings', false, '2');
  dpWarnings.details = { warnings: 2, max: 0 };
  dp.metrics.lintWarnings = 2;
  dp.metrics.layouts = { ...dp.metrics.layouts, 'code-full': 0 };
  dp.metrics.content = { ...dp.metrics.content, code: 1 };
  dp.failures = [
    { id: 'layouts', message: 'expected code-full ≥ 1, actual 0' },
    { id: 'lint-warnings', message: 'expected ≤ 0, actual 2' },
  ] satisfies EvalFailure[];

  // ingest-amortized: outline too short.
  const ing = results[5] as EvalResult;
  ing.pass = false;
  failCheck(ing, 'ingest', false, 'секций 6, outline 320 символов, заголовков 5, раскладок 7');
  ing.failures = [{ id: 'ingest', message: 'outline 320 символов < 400' }];

  const report = reportLib.buildReport(input(results));
  const { markdown, json } = report;

  it('Markdown: 5/7, список failed, Failures с сообщениями, verdict FAIL в summary и evidence', () => {
    expect(markdown).toContain('- Result: **5/7 tasks passed**; failed: `dynamic-programming`, `ingest-amortized`');
    expect(markdown).toContain('| `dynamic-programming` | topic | FAIL | 11 | 0/2 | ✗ 8/9 | ✓ 5/5 | ✓ html+pdf | ✓ 6/5 |');
    expect(markdown).toContain('| `ingest-amortized` | ingest | FAIL | 10 | 0/0 | ✓ 8/8 | ✓ 5/5 | ✓ html+pdf | ✓ 6/5 |');
    expect(markdown).toContain('| `hash-tables` | topic | PASS | 11 | 0/0 | ✓ 8/8 | ✓ 5/5 | ✓ html+pdf | ✓ 7/6 |');

    const failuresStart = markdown.indexOf('## Failures');
    const failuresEnd = markdown.indexOf('## Per-task evidence');
    const failuresSection = markdown.slice(failuresStart, failuresEnd);
    expect(failuresSection).toContain('### `dynamic-programming`\n- `layouts`: expected code-full ≥ 1, actual 0\n- `lint-warnings`: expected ≤ 0, actual 2');
    expect(failuresSection).toContain('### `ingest-amortized`\n- `ingest`: outline 320 символов < 400');
    expect(failuresSection).not.toContain('`hash-tables`');
    expect(failuresSection).not.toContain('Нет — все задачи прошли');
    expect(markdown).toContain('### `dynamic-programming` — FAIL');
    expect(markdown).toContain('### `ingest-amortized` — FAIL');
    expect(markdown).toContain('### `hash-tables` — PASS');
    expect(markdown).not.toMatch(/undefined|NaN|\[object Object\]/);
  });

  it('JSON: summary 5/7, failures и checks согласованы, порядок задач сохранён', () => {
    expect(json.summary).toEqual({ total: 7, passed: 5, failed: 2 });
    expect(json.tasks.map((item) => item.id)).toEqual(tasks.map((item) => item.id));
    expect(json.tasks.filter((item) => !item.pass).map((item) => item.id)).toEqual(['dynamic-programming', 'ingest-amortized']);
    expect(json.tasks[2]?.failures).toEqual([
      { id: 'layouts', message: 'expected code-full ≥ 1, actual 0' },
      { id: 'lint-warnings', message: 'expected ≤ 0, actual 2' },
    ]);
    expect(json.tasks[2]?.metrics.lintWarnings).toBe(2);
    expect(json.tasks[5]?.failures).toEqual([{ id: 'ingest', message: 'outline 320 символов < 400' }]);
    expect(json.tasks.filter((item) => !item.pass).every((item) => item.checks.some((check) => !check.ok))).toBe(true);
    expect(JSON.parse(report.jsonText)).toEqual(json);
  });
});

describe('buildReport: 1/1, отсутствующие метрики и диагностика', () => {
  it('1/1 PASS: единственная задача, singular «1 task», строка 1/1', () => {
    const item = task('hash-tables');
    const report = reportLib.buildReport(input([okResult(item)], { tasks: [item], harnessName: 'eval-synthetic', tasksPath: 'tmp/tasks.json' }));
    expect(report.markdown).toContain('# Eval report — cloud — 2026-12-27');
    expect(report.markdown).toContain('- Harness: eval-synthetic (1 task), tasks `tmp/tasks.json`');
    expect(report.markdown).toContain('- Result: **1/1 tasks passed**');
    expect(report.markdown).toContain('| `hash-tables` | topic | PASS | 11 | 0/0 | ✓ 8/8 | ✓ 5/5 | ✓ html+pdf | ✓ 7/6 |');
    expect(report.markdown).not.toContain('failed:');
    expect(report.markdown).not.toContain(' — FAIL');
    expect(report.json.summary).toEqual({ total: 1, passed: 1, failed: 0 });
    expect(report.json.tasks).toHaveLength(1);
  });

  it('deck.json недоступен: null-метрики не превращаются в undefined/NaN; отчёт остаётся читаемым', () => {
    const hash = task('hash-tables');
    const broken: Observation = {
      runEntry: true,
      runDeck: 'decks/hash-tables',
      deckDirExists: true,
      deckYamlExists: true,
      slidesDirExists: true,
      lint: { exit: 1, parseOk: false, issues: [] },
      build: { exit: 1 },
      manifest: null,
      sources: [],
      staticHtml: {},
      export: {
        exit: 1,
        targets: ['html', 'pdf'],
        html: { exists: false, bytes: 0, path: null },
        pdf: { exists: false, bytes: 0, pages: null, path: null },
      },
      ingest: { buildIngestDirExists: false, sectionsFiles: [], outlineFiles: [] },
      screenshots: null,
    };
    const result = criteriaLib.evaluateTask(hash, broken, null);
    expect(result.pass).toBe(false);
    const report = reportLib.buildReport(input([result], { tasks: [hash] }));
    const { markdown, json, jsonText } = report;

    expect(markdown).toContain('- Result: **0/1 tasks passed**; failed: `hash-tables`');
    expect(markdown).toContain('| `hash-tables` | topic | FAIL | — | — | — | — | ✗ html+pdf | — |');
    expect(markdown).toContain('- slides: n/a (deck.json недоступен)');
    expect(markdown).toContain('- lint: errors n/a, warnings n/a (exit 1)');
    expect(markdown).toContain('- layouts: n/a (deck.json недоступен)');
    expect(markdown).toContain('- content: n/a (deck.json недоступен)');
    expect(markdown).toContain('- notes: n/a; free: n/a');
    expect(markdown).toContain('- export: html n/a, pdf n/a pages (slides n/a)');
    expect(markdown).toContain('- `slides-count`: expected 10–12, actual n/a (deck.json недоступен)');
    expect(markdown).toContain('- `lint-errors`: lint exit 1 ≠ 0');
    expect(markdown).toContain('- `export`: export exit 1 ≠ 0');
    expect(markdown).not.toMatch(/undefined|NaN|\[object Object\]/);
    expect(markdown).not.toMatch(/\bnull\b/);

    expect(json.summary).toEqual({ total: 1, passed: 0, failed: 1 });
    expect(json.tasks[0]?.metrics.slides).toBeNull();
    expect(json.tasks[0]?.metrics.lintErrors).toBeNull();
    expect(json.tasks[0]?.metrics.pdfPages).toBeNull();
    expect(json.tasks[0]?.pass).toBe(false);
    expect(json.tasks[0]?.failures.length).toBeGreaterThan(0);
    expect(jsonText).not.toMatch(/NaN|undefined/);
    expect(JSON.parse(jsonText)).toEqual(json);
  });

  it('CLI diagnostics (ограниченно) попадают в Markdown и JSON только для задач с диагностикой', () => {
    const results = tasks.map((item) => okResult(item));
    // Mark dynamic-programming as failed with a lint diagnostic.
    const dp = results[2] as EvalResult;
    dp.pass = false;
    dp.checks = dp.checks.map((check) => (check.id === 'lint-errors' ? { ...check, ok: false, actual: 'exit 1, errors 1', details: { exit: 1, errors: 1 } } : check));
    dp.failures = [{ id: 'lint-errors', message: 'lint exit 1 ≠ 0' }];
    dp.metrics.lintErrors = 1;
    const diagnostics: NonNullable<ReportInput['diagnostics']> = {
      'dynamic-programming': [{ command: 'lint', exit: 1, timedOut: false, stdout: '[]', stderr: 'Ошибок: 1, предупреждений: 0' }],
    };
    const report = reportLib.buildReport(input(results, { diagnostics }));
    expect(report.markdown).toContain('CLI diagnostics (truncated):');
    expect(report.markdown).toContain('[lint] exit 1');
    expect(report.markdown).toContain('stderr:\nОшибок: 1, предупреждений: 0');
    expect(report.markdown).toContain('- `lint-errors`: lint exit 1 ≠ 0');
    expect(report.markdown).toContain('| `dynamic-programming` | topic | FAIL | 11 | 1/0 | ✓ 9/9 | ✓ 5/5 | ✓ html+pdf | ✓ 6/5 |');
    expect(report.json.tasks[2]?.diagnostics).toEqual(diagnostics['dynamic-programming']);
    expect(report.json.tasks[0]?.diagnostics).toBeUndefined();
    expect(report.json.tasks[2]?.diagnostics).toHaveLength(1);
    // Diagnostics do not break determinism.
    const again = reportLib.buildReport(input(results, { diagnostics }));
    expect(again.markdown).toBe(report.markdown);
    expect(again.jsonText).toBe(report.jsonText);
  });
});

describe('formatBytes', () => {
  it('детерминированное форматирование размеров', () => {
    expect(reportLib.formatBytes(0)).toBe('0 B');
    expect(reportLib.formatBytes(512)).toBe('512 B');
    expect(reportLib.formatBytes(1024)).toBe('1 KB');
    expect(reportLib.formatBytes(62_588)).toBe('61 KB');
    expect(reportLib.formatBytes(1_258_291)).toBe('1.2 MB');
    expect(reportLib.formatBytes(2_000_000)).toBe('1.9 MB');
    expect(reportLib.formatBytes(Number.NaN)).toBe('n/a');
    expect(reportLib.formatBytes(-1)).toBe('n/a');
  });
});

describe('report: аргументы/поведение', () => {
  it('результат без соответствующей задачи → понятная ошибка, а не молчаливый отчёт', () => {
    const item = task('hash-tables');
    expect(() => reportLib.buildReport(input([okResult(item)], { tasks: [item, task('graphs-bfs-dfs')] }))).toThrow(/нет результата оценки для задачи graphs-bfs-dfs/);
  });

  it('screenshots-строка evidence появляется, когда есть проверка screenshots', () => {
    const item = task('hash-tables');
    const result = okResult(item);
    result.checks.push({
      id: 'screenshots',
      ok: true,
      expected: '11 PNG 1280×720 (> 0 байт)',
      actual: '11/11 PNG',
      details: { dir: 'screenshots/hash-tables', expected: 11, produced: 11, shots: [] },
    });
    const report = reportLib.buildReport(input([result], { tasks: [item] }));
    expect(report.markdown).toContain('- screenshots: 11/11 PNG 1280×720 → `screenshots/hash-tables`');
  });
});

// Keep the screenshots module loaded (also verifies `eval/screenshots.mjs` is importable as ESM).
describe('eval/screenshots.mjs: модуль импортируем и экспортирует parseScreenshotsArgs', () => {
  it('экспортирует HELP_TEXT и parseScreenshotsArgs; импорт не запускает CLI', async () => {
    const mod = await loadScreenshotsModule();
    expect(typeof mod.parseScreenshotsArgs).toBe('function');
    expect(mod.DEFAULT_WIDTH).toBe(1280);
    expect(mod.HELP_TEXT).toContain('--deck');
  });
});
