/**
 * T3.4 — pure criteria (`evaluateTask`): no CLI, no Chromium, no filesystem
 * writes. A complete valid observation passes; every criterion has a negative
 * case; `pass === checks.every(ok)`; `failures` matches the failed checks.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  REPO,
  SEED_DECK,
  SOURCE_MD,
  TASKS_MANIFEST,
  cleanupTempRoots,
  loadEvalLib,
  type CriteriaLib,
  type EvalBaseline,
  type EvalCheck,
  type EvalResult,
  type EvalTask,
  type ManifestLike,
  type ManifestSlideLike,
  type Observation,
  type ObservationIngest,
  type ObserveLib,
  type TasksLib,
} from './helpers';

const tasksLib = await loadEvalLib<TasksLib>('tasks.mjs');
const criteriaLib = await loadEvalLib<CriteriaLib>('criteria.mjs');
const observeLib = await loadEvalLib<ObserveLib>('observe.mjs');
const manifest = tasksLib.loadManifest({ manifestPath: TASKS_MANIFEST });
const byId = new Map(manifest.tasks.map((item) => [item.id, item] as const));

afterAll(cleanupTempRoots);

function task(id: string): EvalTask {
  const found = byId.get(id);
  if (found === undefined) throw new Error(`в манифесте нет задачи ${id}`);
  return found;
}

const hashTask = task('hash-tables');
const ingestTask = task('ingest-amortized');
const updateTask = task('update-existing-deck');

function check(result: EvalResult, id: string): EvalCheck {
  const found = result.checks.find((item) => item.id === id);
  if (found === undefined) throw new Error(`в результате нет проверки ${id} (есть: ${result.checks.map((item) => item.id).join(', ')})`);
  return found;
}

function detailsOf<T>(item: EvalCheck): T {
  return (item.details ?? {}) as T;
}

function slide(id: string, layout: string, kinds: readonly string[], options: { notes?: boolean; fragments?: number } = {}): ManifestSlideLike {
  return {
    id,
    layout,
    notes: options.notes ?? true,
    fragments: options.fragments ?? 0,
    elements: kinds.map((kind) => ({ kind })),
  };
}

function cloneObs(observation: Observation): Observation {
  return structuredClone(observation);
}

/** Every result must satisfy: pass === all ok; failures = failed check ids; JSON-safe. */
function expectConsistent(result: EvalResult): void {
  const failing = result.checks.filter((item) => !item.ok).map((item) => item.id);
  expect(result.pass).toBe(result.checks.every((item) => item.ok));
  expect(new Set(result.failures.map((failure) => failure.id))).toEqual(new Set(failing));
  if (result.pass) expect(result.failures).toEqual([]);
  else expect(result.failures.length).toBeGreaterThan(0);
  expect(result.id.length).toBeGreaterThan(0);
  expect(JSON.stringify(result)).not.toMatch(/NaN|undefined|\[object Object\]/);
}

// ── hash-tables observation ─────────────────────────────────────────────────

function hashManifest(): ManifestLike {
  return {
    slides: 11,
    slides_detail: [
      slide('title', 'title', ['heading', 'text', 'text']),
      slide('bullets', 'bullets', ['heading', 'list']),
      slide('two-col', 'two-col', ['heading', 'group', 'group']),
      slide('code-walk', 'code-walk', ['heading', 'code', 'list']),
      slide('code-2', 'code-full', ['heading', 'code']),
      slide('table', 'table', ['heading', 'table']),
      slide('diagram', 'diagram', ['heading', 'diagram']),
      slide('steps', 'steps', ['heading', 'group', 'group', 'group'], { fragments: 3 }),
      slide('summary', 'summary', ['heading', 'list', 'text']),
      slide('extra-1', 'bullets', ['heading', 'list']),
      slide('extra-2', 'quote', ['quote'], { notes: false }),
    ],
  };
}

function hashObservation(): Observation {
  return {
    runEntry: true,
    runDeck: 'decks/hash-tables',
    deckDirExists: true,
    deckYamlExists: true,
    slidesDirExists: true,
    lint: { exit: 0, parseOk: true, issues: [] },
    build: { exit: 0 },
    manifest: hashManifest(),
    sources: [],
    staticHtml: {
      'code-walk': '<span class="katex">O(1)</span>',
      table: '<span class="katex">O(n)</span><span class="katex">O(1)</span>',
    },
    export: {
      exit: 0,
      targets: ['html', 'pdf'],
      html: { exists: true, bytes: 120_000, path: 'export/hash-tables/hash-tables.html' },
      pdf: { exists: true, bytes: 250_000, pages: 11, path: 'export/hash-tables/hash-tables.pdf' },
    },
    ingest: { buildIngestDirExists: false, sectionsFiles: [], outlineFiles: [] },
    screenshots: null,
  };
}

// ── valid observation ───────────────────────────────────────────────────────

describe('evaluateTask: полный корректный observation', () => {
  it('pass=true, все проверки ok, failures пуст, метрики точные и детерминированные', () => {
    const obs = hashObservation();
    const before = JSON.stringify(obs);
    const result = criteriaLib.evaluateTask(hashTask, obs, null);

    expect(result.id).toBe('hash-tables');
    expect(result.pass).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.checks.map((item) => item.id)).toEqual([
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
    for (const item of result.checks) {
      expect(item.ok, `${item.id}: ${JSON.stringify(item)}`).toBe(true);
      expect(item.expected.length).toBeGreaterThan(0);
      expect(item.actual.length).toBeGreaterThan(0);
      expect(Object.keys(item)).toEqual(expect.arrayContaining(['id', 'ok', 'expected', 'actual']));
    }
    expect(result.metrics).toEqual({
      slides: 11,
      lintErrors: 0,
      lintWarnings: 0,
      layouts: {
        title: 1,
        section: 0,
        bullets: 2,
        'two-col': 1,
        'code-walk': 1,
        'code-full': 1,
        'image-focus': 0,
        'image-side': 0,
        table: 1,
        comparison: 0,
        steps: 1,
        diagram: 1,
        quote: 1,
        summary: 1,
        free: 0,
      },
      content: { code: 2, table: 1, diagram: 1, image: 0, math: 3, quote: 1, fragments: 3 },
      notes: 10,
      freeSlides: 0,
      pdfPages: 11,
      htmlBytes: 120_000,
      pdfBytes: 250_000,
    });
    expectConsistent(result);

    // Deterministic and does not mutate the observation.
    const again = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(again).toEqual(result);
    expect(JSON.stringify(obs)).toBe(before);
    // JSON round-trip preserves the result shape.
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('contentMetrics/layoutMetrics — чистые функции подсчёта', () => {
    const obs = hashObservation();
    if (obs.manifest === null) throw new Error('нет манифеста');
    expect(criteriaLib.contentMetrics(obs.manifest, obs.staticHtml)).toEqual({ code: 2, table: 1, diagram: 1, image: 0, math: 3, quote: 1, fragments: 3 });
    expect(criteriaLib.layoutMetrics(obs.manifest)?.bullets).toBe(2);
    expect(criteriaLib.layoutMetrics(obs.manifest)?.free).toBe(0);

    // image: an image element or image layout counts a slide once, even with two images.
    const imageManifest: ManifestLike = {
      slides: 3,
      slides_detail: [
        slide('a', 'image-focus', ['heading', 'image']),
        slide('b', 'two-col', ['heading', 'image', 'image']),
        slide('c', 'image-side', ['heading', 'text']),
      ],
    };
    expect(criteriaLib.contentMetrics(imageManifest, {})?.image).toBe(3);
    // math: occurrences of class="katex" across static HTML files.
    expect(criteriaLib.contentMetrics(hashManifest(), { a: '<span class="katex">x</span>', b: 'class="katex-display" и <span class="katex">y</span>' })?.math).toBe(2);
    // fragments: sum over slides; zero when absent.
    expect(criteriaLib.contentMetrics(hashManifest(), {})?.fragments).toBe(3);
  });
});

// ── slides-count ────────────────────────────────────────────────────────────

describe('evaluateTask: slides-count', () => {
  it('fail при slides < min', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides = 9;
    m.slides_detail = m.slides_detail.slice(0, 9);
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'slides-count').ok).toBe(false);
    expect(check(result, 'slides-count').expected).toBe('10–12');
    expect(check(result, 'slides-count').actual).toBe('9');
    expect(result.failures).toContainEqual({ id: 'slides-count', message: 'expected 10–12, actual 9' });
    expectConsistent(result);
  });

  it('fail при slides > max', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides = 13;
    m.slides_detail = [
      ...m.slides_detail,
      slide('extra-3', 'bullets', ['heading', 'list']),
      slide('extra-4', 'bullets', ['heading', 'list']),
    ];
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'slides-count').ok).toBe(false);
    expect(check(result, 'slides-count').actual).toBe('13');
    expect(result.failures).toContainEqual({ id: 'slides-count', message: 'expected 10–12, actual 13' });
    expectConsistent(result);
  });
});

// ── lint ────────────────────────────────────────────────────────────────────

describe('evaluateTask: lint', () => {
  it('lint-errors: exit≠0 при 0 issues → fail; errors > 0 → fail; только warnings при exit 0 → lint-errors ok', () => {
    let obs = hashObservation();
    obs.lint = { exit: 1, parseOk: true, issues: [] };
    let result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'lint-errors').ok).toBe(false);
    expect(check(result, 'lint-errors').actual).toContain('exit 1');
    expect(check(result, 'lint-warnings').ok).toBe(true);
    expect(result.failures.map((failure) => failure.id)).toEqual(['lint-errors']);
    expect(result.failures[0]?.message).toContain('lint exit 1');
    expectConsistent(result);

    obs = hashObservation();
    obs.lint = { exit: 1, parseOk: true, issues: [{ severity: 'error' }, { severity: 'error' }, { severity: 'warn' }] };
    result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(check(result, 'lint-errors').ok).toBe(false);
    expect(check(result, 'lint-warnings').ok).toBe(false);
    expect(result.metrics.lintErrors).toBe(2);
    expect(result.metrics.lintWarnings).toBe(1);
    expect(result.failures.some((failure) => failure.id === 'lint-errors' && failure.message.includes('exit 1'))).toBe(true);
    expectConsistent(result);

    // errors > 0 even with exit 0 → lint-errors still fails with an explicit errors message.
    obs = hashObservation();
    obs.lint = { exit: 0, parseOk: true, issues: [{ severity: 'error' }] };
    result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(check(result, 'lint-errors').ok).toBe(false);
    expect(result.failures).toContainEqual({ id: 'lint-errors', message: 'lint errors 1 > 0' });
    expectConsistent(result);

    obs = hashObservation();
    obs.lint = { exit: 0, parseOk: true, issues: [{ severity: 'warn' }] };
    result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(check(result, 'lint-errors').ok).toBe(true);
    expect(check(result, 'lint-warnings').ok).toBe(false);
    expect(result.failures).toEqual([{ id: 'lint-warnings', message: 'expected ≤ 0, actual 1' }]);
    expectConsistent(result);
  });

  it('lint-warnings: warnings ≤ maxLintWarnings; maxLintWarnings=1 допускает одно предупреждение', () => {
    const obs = hashObservation();
    obs.lint = { exit: 0, parseOk: true, issues: [{ severity: 'warn' }] };
    const lenient: EvalTask = { ...hashTask, maxLintWarnings: 1 };
    let result = criteriaLib.evaluateTask(lenient, obs, null);
    expect(result.pass).toBe(true);
    expect(check(result, 'lint-warnings').ok).toBe(true);
    expect(check(result, 'lint-warnings').actual).toBe('1');
    expectConsistent(result);

    obs.lint.issues = [{ severity: 'warn' }, { severity: 'warn' }];
    result = criteriaLib.evaluateTask(lenient, obs, null);
    expect(check(result, 'lint-warnings').ok).toBe(false);
    expect(result.failures).toEqual([{ id: 'lint-warnings', message: 'expected ≤ 1, actual 2' }]);
    expectConsistent(result);
  });

  it('lint-parse: stdout не разобран как JSON-массив → lint-parse, lint-errors, lint-warnings fail; код сохранён', () => {
    const obs = hashObservation();
    obs.lint = { exit: 1, parseOk: false, issues: [], stdout: 'не json', stderr: 'Ошибок: 1' };
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'lint-parse').ok).toBe(false);
    expect(check(result, 'lint-errors').ok).toBe(false);
    expect(check(result, 'lint-warnings').ok).toBe(false);
    expect(detailsOf<{ exit: number | null; parseOk: boolean }>(check(result, 'lint-parse')).exit).toBe(1);
    expect(check(result, 'lint-parse').actual).toContain('exit 1');
    expect(result.metrics.lintErrors).toBeNull();
    expect(result.metrics.lintWarnings).toBeNull();
    expect(new Set(result.failures.map((failure) => failure.id))).toEqual(new Set(['lint-parse', 'lint-errors', 'lint-warnings']));
    expect(result.failures.find((failure) => failure.id === 'lint-parse')?.message).toMatch(/JSON/);
    expectConsistent(result);
  });
});

// ── layouts / free ──────────────────────────────────────────────────────────

describe('evaluateTask: layouts и free-limit', () => {
  it('layouts: нехватка раскладки → fail; details содержит полный counts и missing', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item) => (item.id === 'table' ? { ...item, layout: 'quote' } : item));
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'layouts').ok).toBe(false);
    const details = detailsOf<{ counts: Record<string, number>; missing: Array<{ layout: string; min: number; actual: number }> }>(check(result, 'layouts'));
    expect(Object.keys(details.counts).sort()).toEqual([...tasksLib.LAYOUT_IDS].sort());
    expect(details.counts.table).toBe(0);
    expect(details.missing).toEqual([{ layout: 'table', min: 1, actual: 0 }]);
    expect(result.failures).toContainEqual({ id: 'layouts', message: 'expected table ≥ 1, actual 0' });
    // The `table` element is still in the slide elements, so content.table still counts it.
    expect(check(result, 'content').ok).toBe(true);
    expectConsistent(result);
  });

  it('layouts: несколько недостающих раскладок → отдельные failures; required count > 1 проверяется', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item) => {
      if (item.id === 'table') return { ...item, layout: 'quote' };
      if (item.id === 'diagram') return { ...item, layout: 'quote' };
      return item;
    });
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(check(result, 'layouts').ok).toBe(false);
    expect(result.failures.filter((failure) => failure.id === 'layouts').map((failure) => failure.message)).toEqual([
      'expected table ≥ 1, actual 0',
      'expected diagram ≥ 1, actual 0',
    ]);
    expectConsistent(result);
  });

  it('free-limit: free-слайд сверх лимита → fail; maxFreeSlides=1 разрешает один', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item) => (item.id === 'extra-2' ? { ...item, layout: 'free', elements: [] } : item));
    let result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'free-limit').ok).toBe(false);
    expect(check(result, 'free-limit').expected).toBe('≤ 0');
    expect(check(result, 'free-limit').actual).toBe('1');
    expect(result.failures).toContainEqual({ id: 'free-limit', message: 'free-слайдов 1 > 0' });
    expect(check(result, 'layouts').ok).toBe(true);
    expectConsistent(result);

    const allowed: EvalTask = { ...hashTask, maxFreeSlides: 1 };
    result = criteriaLib.evaluateTask(allowed, obs, null);
    expect(result.pass).toBe(true);
    expect(result.metrics.freeSlides).toBe(1);

    m.slides_detail = m.slides_detail.map((item) => (item.id === 'extra-1' ? { ...item, layout: 'free', elements: [] } : item));
    result = criteriaLib.evaluateTask(allowed, obs, null);
    expect(check(result, 'free-limit').ok).toBe(false);
    expect(check(result, 'free-limit').actual).toBe('2');
    expect(result.failures).toContainEqual({ id: 'free-limit', message: 'free-слайдов 2 > 1' });
    expectConsistent(result);
  });
});

// ── content ─────────────────────────────────────────────────────────────────

describe('evaluateTask: content', () => {
  function richObservation(): Observation {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides = 12;
    m.slides_detail = [...m.slides_detail, slide('image-1', 'image-side', ['heading', 'image', 'image'])];
    obs.export.pdf.pages = 12;
    return obs;
  }

  const actualBase = { code: 2, table: 1, diagram: 1, image: 1, math: 3, quote: 1, fragments: 3 };
  const requireAll: Record<string, number> = { code: 2, table: 1, diagram: 1, image: 1, math: 1, quote: 1, fragments: 3 };
  const allTask: EvalTask = { ...hashTask, content: requireAll };

  it('все виды контента (code/table/diagram/image/math/quote/fragments) проходят на богатой деке', () => {
    const obs = richObservation();
    const result = criteriaLib.evaluateTask(allTask, obs, null);
    expect(result.pass).toBe(true);
    expect(check(result, 'content').ok).toBe(true);
    expect(result.metrics.content).toEqual(actualBase);
    expectConsistent(result);
  });

  it('каждый вид контента даёт fail при нехватке', () => {
    const mutations: Array<{ kind: string; mutate: (obs: Observation) => void }> = [
      {
        kind: 'code',
        mutate: (obs) => {
          const m = obs.manifest as ManifestLike;
          m.slides_detail = m.slides_detail.map((item) => (item.id === 'code-2' ? { ...item, elements: [{ kind: 'heading' }, { kind: 'text' }] } : item));
        },
      },
      {
        kind: 'table',
        mutate: (obs) => {
          const m = obs.manifest as ManifestLike;
          m.slides_detail = m.slides_detail.map((item) => (item.id === 'table' ? { ...item, elements: [{ kind: 'heading' }, { kind: 'text' }] } : item));
        },
      },
      {
        kind: 'diagram',
        mutate: (obs) => {
          const m = obs.manifest as ManifestLike;
          m.slides_detail = m.slides_detail.map((item) => (item.id === 'diagram' ? { ...item, elements: [{ kind: 'heading' }, { kind: 'text' }] } : item));
        },
      },
      {
        kind: 'image',
        mutate: (obs) => {
          const m = obs.manifest as ManifestLike;
          m.slides_detail = m.slides_detail.map((item) =>
            item.id === 'image-1' ? { ...item, layout: 'two-col', elements: [{ kind: 'heading' }, { kind: 'group' }, { kind: 'group' }] } : item,
          );
        },
      },
      {
        kind: 'math',
        mutate: (obs) => {
          obs.staticHtml = {};
        },
      },
      {
        kind: 'quote',
        mutate: (obs) => {
          const m = obs.manifest as ManifestLike;
          m.slides_detail = m.slides_detail.map((item) => (item.id === 'extra-2' ? { ...item, elements: [{ kind: 'text' }] } : item));
        },
      },
      {
        kind: 'fragments',
        mutate: (obs) => {
          const m = obs.manifest as ManifestLike;
          m.slides_detail = m.slides_detail.map((item) => (item.id === 'steps' ? { ...item, fragments: 0 } : item));
        },
      },
    ];

    for (const { kind, mutate } of mutations) {
      const obs = cloneObs(richObservation());
      mutate(obs);
      const result = criteriaLib.evaluateTask(allTask, obs, null);
      expect(result.pass, kind).toBe(false);
      expect(check(result, 'content').ok, kind).toBe(false);
      const details = detailsOf<{ missing: Array<{ kind: string; min: number; actual: number }>; actual: Record<string, number> }>(check(result, 'content'));
      expect(details.missing.some((item) => item.kind === kind), kind).toBe(true);
      const expected = requireAll[kind] ?? 0;
      expect(
        result.failures.some((failure) => failure.id === 'content' && failure.message === `expected ${kind} ≥ ${expected}, actual ${details.actual[kind] ?? 'n/a'}`),
        `${kind}: ${JSON.stringify(result.failures)}`,
      ).toBe(true);
      expectConsistent(result);
    }
  });

  it('увеличенный минимум каждого вида контента → fail даже на богатой деке', () => {
    for (const kind of Object.keys(requireAll)) {
      const actual = actualBase[kind as keyof typeof actualBase];
      const strictTask: EvalTask = { ...hashTask, content: { [kind]: actual + 1 } };
      const result = criteriaLib.evaluateTask(strictTask, richObservation(), null);
      expect(check(result, 'content').ok, kind).toBe(false);
      expect(
        result.failures.some((failure) => failure.id === 'content' && failure.message === `expected ${kind} ≥ ${actual + 1}, actual ${actual}`),
        `${kind}: ${JSON.stringify(result.failures)}`,
      ).toBe(true);
      expectConsistent(result);
    }
  });

  it('content: пустой content-объект не требует контента', () => {
    const emptyTask: EvalTask = { ...hashTask, content: {} };
    const result = criteriaLib.evaluateTask(emptyTask, hashObservation(), null);
    expect(result.pass).toBe(true);
    expect(check(result, 'content').ok).toBe(true);
    expect(check(result, 'content').expected).toBe('нет требований к контенту');
  });
});

// ── content.code: блоки кода в group-слотах (T8.5) ──────────────────────────

describe('content.code: блоки кода внутри group-слотов (T8.5)', () => {
  // Real build/slides/*.static.html embeds theme CSS whose comment mentions `<pre>`
  // literally; that noise must not be taken for a code block.
  const STYLE_WITH_PRE_COMMENT =
    '<style>/* --- code-walk / code-full: карточка <pre> (он же слот code) --- */ .prs-slide { display: block; }</style>';

  function page(slideId: string, layout: string, body: string): string {
    return (
      `<!doctype html><html><head>${STYLE_WITH_PRE_COMMENT}</head><body>` +
      `<div class="prs-slide" data-slide-id="${slideId}" data-layout="${layout}">${body}</div></body></html>`
    );
  }

  const twoColManifest: ManifestLike = {
    slides: 2,
    slides_detail: [
      slide('two-col', 'two-col', ['heading', 'group', 'group']),
      slide('inline', 'bullets', ['heading', 'list']),
    ],
  };

  function twoColPage(left: string): string {
    return page(
      'two-col',
      'two-col',
      `<h2 data-slot="title" data-id="title">Код в колонке</h2><div data-slot="left" data-id="left">${left}</div>` +
        '<div data-slot="right" data-id="right"><p data-id="p">Пояснение</p></div>',
    );
  }

  function twoColHtml(left: string): Record<string, string> {
    return {
      'two-col': twoColPage(left),
      inline: page(
        'inline',
        'bullets',
        '<h2 data-slot="title" data-id="title">Инлайн-код</h2><ul data-slot="bullets" data-id="bullets"><li data-id="li">Вызов <code>push</code></li></ul>',
      ),
    };
  }

  it('two-col с вложенным <pre><code class="language-ts"> → code = 1 (до T8.5 было 0: group без спуска)', () => {
    const html = twoColHtml('<pre data-id="code-grow"><code class="language-ts">const next = this.buf.length * 2;</code></pre>');
    expect(criteriaLib.contentMetrics(twoColManifest, html)).toEqual({
      code: 1,
      table: 0,
      diagram: 0,
      image: 0,
      math: 0,
      quote: 0,
      fragments: 0,
    });
  });

  it('несколько блоков кода на одном слайде → слайд считается один раз', () => {
    const html = twoColHtml(
      '<pre data-id="code-a" class="shiki github-light"><code class="language-ts"><span class="line">a()</span></code></pre>' +
        '<pre data-id="code-b"><code class="language-python">b()</code></pre>',
    );
    expect(criteriaLib.contentMetrics(twoColManifest, html)?.code).toBe(1);
  });

  it('слайд только с инлайн <code>foo</code> (без language-) → code = 0', () => {
    const html = twoColHtml('<p data-id="p">Вызов <code>push</code> амортизирован</p>');
    expect(criteriaLib.contentMetrics(twoColManifest, html)?.code).toBe(0);
  });

  it('инлайн <code class="language-…"> вне <pre> и <pre><code> без language-… → code = 0', () => {
    const inlineOnly = twoColHtml('<p data-id="p">Вызов <code class="language-ts">push</code> амортизирован</p>');
    expect(criteriaLib.contentMetrics(twoColManifest, inlineOnly)?.code, 'инлайн вне <pre>').toBe(0);
    // CSS-комментарий с `<pre>` + инлайн-код с language- + настоящий <pre> без language-:
    // ни один из них не блок кода; шум в <style> не должен давать ложное срабатывание.
    const tricky = twoColHtml(
      '<p data-id="p">Вызов <code class="language-ts">push</code> амортизирован</p><pre data-id="code-grow"><code>const x = 1;</code></pre>',
    );
    expect(criteriaLib.contentMetrics(twoColManifest, tricky)?.code, 'шум в <style> + <pre> без language-').toBe(0);
  });

  it('обычный code-walk с элементом kind code → code = 1 (старое поведение)', () => {
    const manifest: ManifestLike = { slides: 1, slides_detail: [slide('code-walk', 'code-walk', ['heading', 'code', 'list'])] };
    expect(criteriaLib.contentMetrics(manifest, {})?.code).toBe(1);
  });

  it('code-walk: kind code и <pre><code class="language-…"> на одном слайде → всё равно 1', () => {
    const manifest: ManifestLike = { slides: 1, slides_detail: [slide('code-walk', 'code-walk', ['heading', 'code', 'list'])] };
    const html = {
      'code-walk': page(
        'code-walk',
        'code-walk',
        '<h2 data-slot="title" data-id="title">Код</h2><pre data-slot="code" data-id="code-main"><code class="language-ts">const x = 1;</code></pre>',
      ),
    };
    expect(criteriaLib.contentMetrics(manifest, html)?.code).toBe(1);
  });

  it('evaluateTask: content.code видит код в two-col, даже когда в elements только group', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item) =>
      item.id === 'code-walk' || item.id === 'code-2' ? { ...item, elements: [{ kind: 'heading' }, { kind: 'text' }] } : item,
    );
    obs.staticHtml = { 'two-col': twoColPage('<pre data-id="code-grow"><code class="language-ts">const next = this.buf.length * 2;</code></pre>') };
    const result = criteriaLib.evaluateTask({ ...hashTask, content: { code: 1 } }, obs, null);
    expect(result.metrics.content.code).toBe(1);
    expect(check(result, 'content').ok).toBe(true);
    expect(check(result, 'content').actual).toBe('code 1');
    expectConsistent(result);
  });
});

// ── notes ───────────────────────────────────────────────────────────────────

describe('evaluateTask: notes', () => {
  it('notes < notesMin → fail; notes считаются по slides_detail[].notes === true', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item, index) => (index < 5 ? { ...item, notes: false } : item));
    const result = criteriaLib.evaluateTask({ ...hashTask, notesMin: 6 }, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'notes').ok).toBe(false);
    expect(check(result, 'notes').actual).toBe('5');
    expect(result.metrics.notes).toBe(5);
    expect(result.failures).toContainEqual({ id: 'notes', message: 'expected ≥ 6, actual 5' });
    expectConsistent(result);
  });

  it('notesMin = 0 проходит без заметок', () => {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item) => ({ ...item, notes: false }));
    const result = criteriaLib.evaluateTask({ ...hashTask, notesMin: 0 }, obs, null);
    expect(check(result, 'notes').ok).toBe(true);
    expect(result.metrics.notes).toBe(0);
  });
});

// ── export ──────────────────────────────────────────────────────────────────

describe('evaluateTask: export', () => {
  interface ExportCase {
    name: string;
    mutate: (obs: Observation) => void;
    messagePart: string;
  }

  const cases: ExportCase[] = [
    { name: 'exit 1', mutate: (obs) => { obs.export.exit = 1; }, messagePart: 'export exit 1' },
    { name: 'html missing', mutate: (obs) => { obs.export.html.exists = false; obs.export.html.bytes = 0; }, messagePart: 'HTML' },
    { name: 'html empty', mutate: (obs) => { obs.export.html.bytes = 0; }, messagePart: 'HTML' },
    { name: 'pdf missing', mutate: (obs) => { obs.export.pdf.exists = false; obs.export.pdf.bytes = 0; obs.export.pdf.pages = null; }, messagePart: 'PDF' },
    { name: 'pdf empty', mutate: (obs) => { obs.export.pdf.bytes = 0; }, messagePart: 'PDF' },
    { name: 'pdf pages mismatch', mutate: (obs) => { obs.export.pdf.pages = 10; }, messagePart: 'pdf pages 10 ≠ slides 11' },
    { name: 'pdf pages unknown', mutate: (obs) => { obs.export.pdf.pages = null; }, messagePart: 'PDF' },
    { name: 'export timeout (exit null)', mutate: (obs) => { obs.export.exit = null; }, messagePart: 'export exit' },
  ];

  it('fail при exit≠0, отсутствии/пустоте html/pdf, pdf pages ≠ slides', () => {
    for (const item of cases) {
      const obs = hashObservation();
      item.mutate(obs);
      const result = criteriaLib.evaluateTask(hashTask, obs, null);
      expect(result.pass, item.name).toBe(false);
      expect(check(result, 'export').ok, item.name).toBe(false);
      expect(
        result.failures.some((failure) => failure.id === 'export' && failure.message.includes(item.messagePart)),
        `${item.name}: ${JSON.stringify(result.failures)}`,
      ).toBe(true);
      expectConsistent(result);
    }
  });

  it('html-only задача не требует PDF; pdf-поля игнорируются', () => {
    const htmlOnlyTask: EvalTask = { ...hashTask, export: ['html'] };
    const obs = hashObservation();
    obs.export = {
      exit: 0,
      targets: ['html'],
      html: { exists: true, bytes: 5000, path: 'export/hash-tables/hash-tables.html' },
      pdf: { exists: false, bytes: 0, pages: null, path: null },
    };
    expect(criteriaLib.evaluateTask(htmlOnlyTask, obs, null).pass).toBe(true);

    obs.export.html.exists = false;
    obs.export.html.bytes = 0;
    const missing = criteriaLib.evaluateTask(htmlOnlyTask, obs, null);
    expect(check(missing, 'export').ok).toBe(false);
    expectConsistent(missing);

    const withStalePdf = hashObservation();
    withStalePdf.export.pdf.pages = 3;
    expect(criteriaLib.evaluateTask(htmlOnlyTask, withStalePdf, null).pass).toBe(true);
  });
});

// ── ingest ──────────────────────────────────────────────────────────────────

function sourceSections(): Array<{ idx: number; title: string; chars: number; text: string }> {
  const source = readFileSync(SOURCE_MD, 'utf8');
  const parts = source.split(/^##[ \t]+/m).slice(1);
  return parts.map((part, index) => {
    const newline = part.indexOf('\n');
    const title = part.slice(0, newline).trim();
    const text = part.slice(newline + 1).trim();
    return { idx: index, title, chars: text.length, text };
  });
}

function validSectionsData(): { format: number; sections: Array<{ idx: number; title: string; chars: number; text: string }> } {
  return { format: 1, sections: sourceSections() };
}

const LAYOUTS_IN_OUTLINE = ['title', 'section', 'bullets', 'code-walk', 'table', 'diagram', 'steps', 'summary'];

function longOutline(): string {
  const sections = sourceSections();
  const lines: string[] = ['# План деки «Амортизационный анализ»', ''];
  sections.forEach((section, index) => {
    const layout = LAYOUTS_IN_OUTLINE[index % LAYOUTS_IN_OUTLINE.length] ?? 'bullets';
    lines.push(`## ${index + 1}. ${section.title}`);
    lines.push(`- layout: ${layout}`);
    lines.push(`- тезисы: ключевые определения, оценки и примеры из раздела «${section.title}»; перенести главную мысль и одну иллюстрацию.`);
    lines.push('');
  });
  return lines.join('\n');
}

function ingestManifest(): ManifestLike {
  return {
    slides: 10,
    slides_detail: [
      slide('title', 'title', ['heading', 'text', 'text']),
      slide('section', 'section', ['heading', 'text']),
      slide('bullets', 'bullets', ['heading', 'list']),
      slide('code-walk', 'code-walk', ['heading', 'code', 'list']),
      slide('code-full', 'code-full', ['heading', 'code']),
      slide('table', 'table', ['heading', 'table']),
      slide('diagram', 'diagram', ['heading', 'diagram']),
      slide('steps', 'steps', ['heading', 'group', 'group', 'group'], { fragments: 3 }),
      slide('summary', 'summary', ['heading', 'list', 'text']),
      slide('extra', 'bullets', ['heading', 'list']),
    ],
  };
}

function ingestObservation(ingest: ObservationIngest): Observation {
  return {
    runEntry: true,
    runDeck: 'decks/amortized-analysis',
    deckDirExists: true,
    deckYamlExists: true,
    slidesDirExists: true,
    lint: { exit: 0, parseOk: true, issues: [] },
    build: { exit: 0 },
    manifest: ingestManifest(),
    sources: [],
    staticHtml: { 'code-walk': '<span class="katex">T(n) ≤ 3n</span>', table: '<span class="katex">O(1)</span>' },
    export: {
      exit: 0,
      targets: ['html', 'pdf'],
      html: { exists: true, bytes: 60_000, path: 'export/amortized-analysis/amortized-analysis.html' },
      pdf: { exists: true, bytes: 200_000, pages: 10, path: 'export/amortized-analysis/amortized-analysis.pdf' },
    },
    ingest,
    screenshots: null,
  };
}

function defaultIngest(): ObservationIngest {
  return {
    buildIngestDirExists: true,
    sectionsFiles: [{ path: 'build/ingest/md-0123456789abcdef/sections.json', data: validSectionsData(), error: null }],
    outlineFiles: [{ path: 'build/ingest/md-0123456789abcdef/outline.md', text: longOutline() }],
  };
}

describe('evaluateTask: ingest', () => {
  it('валидные sections.json + outline.md (6 секций, заголовки, ≥6 раскладок) → ingest ok, вся задача pass', () => {
    const obs = ingestObservation(defaultIngest());
    const result = criteriaLib.evaluateTask(ingestTask, obs, null);
    expect(result.pass).toBe(true);
    expect(result.checks.map((item) => item.id)).toContain('ingest');
    const ingest = check(result, 'ingest');
    expect(ingest.ok).toBe(true);
    const details = detailsOf<{ chosen: { sectionsPath: string; outlinePath: string; sectionsCount: number; matchedTitles: number; matchedLayouts: number; outlineChars: number } }>(ingest);
    expect(details.chosen.sectionsPath).toBe('build/ingest/md-0123456789abcdef/sections.json');
    expect(details.chosen.outlinePath).toBe('build/ingest/md-0123456789abcdef/outline.md');
    expect(details.chosen.sectionsCount).toBe(6);
    expect(details.chosen.matchedTitles).toBeGreaterThanOrEqual(4);
    expect(details.chosen.matchedLayouts).toBeGreaterThanOrEqual(6);
    expect(details.chosen.outlineChars).toBeGreaterThanOrEqual(400);
    expectConsistent(result);
  });

  it('build/ingest отсутствует → ingest fail с понятной причиной', () => {
    const result = criteriaLib.evaluateTask(ingestTask, ingestObservation({ buildIngestDirExists: false, sectionsFiles: [], outlineFiles: [] }), null);
    expect(result.pass).toBe(false);
    const ingest = check(result, 'ingest');
    expect(ingest.ok).toBe(false);
    expect(ingest.actual).toBe('build/ingest не найден');
    expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message.includes('build/ingest'))).toBe(true);
    expectConsistent(result);
  });

  it('нет sections.json / нет outline.md → отдельные понятные причины', () => {
    let result = criteriaLib.evaluateTask(
      ingestTask,
      ingestObservation({ buildIngestDirExists: true, sectionsFiles: [], outlineFiles: [{ path: 'build/ingest/outline.md', text: longOutline() }] }),
      null,
    );
    expect(check(result, 'ingest').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message.includes('sections.json'))).toBe(true);
    expectConsistent(result);

    result = criteriaLib.evaluateTask(
      ingestTask,
      ingestObservation({ buildIngestDirExists: true, sectionsFiles: defaultIngest().sectionsFiles, outlineFiles: [] }),
      null,
    );
    expect(check(result, 'ingest').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message.includes('outline.md'))).toBe(true);
    expectConsistent(result);
  });

  it('невалидный sections.json (format/структура/chars) → ingest fail', () => {
    const cases: Array<{ name: string; data: unknown; error?: string | null }> = [
      { name: 'format !== 1', data: { format: 0, sections: sourceSections() } },
      { name: 'sections не массив', data: { format: 1, sections: 'нет' } },
      { name: 'chars !== text.length', data: { format: 1, sections: sourceSections().map((section, index) => (index === 0 ? { ...section, chars: section.chars + 1 } : section)) } },
      { name: 'пустой массив', data: { format: 1, sections: [] } },
      { name: 'не JSON', data: null, error: 'Unexpected token' },
    ];
    for (const item of cases) {
      const info = defaultIngest();
      info.sectionsFiles = [{ path: 'build/ingest/md-0123456789abcdef/sections.json', data: item.data, error: item.error ?? null }];
      const result = criteriaLib.evaluateTask(ingestTask, ingestObservation(info), null);
      expect(check(result, 'ingest').ok, item.name).toBe(false);
      expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message.includes('sections.json невалиден')), `${item.name}: ${JSON.stringify(result.failures)}`).toBe(true);
      expectConsistent(result);
    }
  });

  it('мало секций (< minSections) → fail', () => {
    const info = defaultIngest();
    info.sectionsFiles = [{ path: 'build/ingest/md-0123456789abcdef/sections.json', data: { format: 1, sections: sourceSections().slice(0, 2) }, error: null }];
    const result = criteriaLib.evaluateTask(ingestTask, ingestObservation(info), null);
    expect(check(result, 'ingest').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message === 'секций в sections.json 2 < 4')).toBe(true);
    expectConsistent(result);
  });

  it('короткий outline (< outlineMinChars) → fail', () => {
    const info = defaultIngest();
    const shortOutline = `${LAYOUTS_IN_OUTLINE.join(' ')}\n${sourceSections().map((section) => `## ${section.title}`).join('\n')}`;
    expect(shortOutline.length).toBeLessThan(400);
    info.outlineFiles = [{ path: 'build/ingest/md-0123456789abcdef/outline.md', text: shortOutline }];
    const result = criteriaLib.evaluateTask(ingestTask, ingestObservation(info), null);
    expect(check(result, 'ingest').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message.includes('outline') && failure.message.includes('< 400'))).toBe(true);
    expectConsistent(result);
  });

  it('мало заголовков секций в outline → fail', () => {
    const info = defaultIngest();
    const filler = `${'title bullets code-walk table diagram steps summary '.repeat(8)}${'подробный план слайдов и тезисы. '.repeat(10)}`;
    info.outlineFiles = [{ path: 'build/ingest/md-0123456789abcdef/outline.md', text: `# План\n\n${filler}` }];
    const result = criteriaLib.evaluateTask(ingestTask, ingestObservation(info), null);
    expect(check(result, 'ingest').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message.includes('заголовков секций') && failure.message.includes('< 4'))).toBe(true);
    expectConsistent(result);
  });

  it('мало id раскладок в outline → fail', () => {
    const info = defaultIngest();
    const outline = sourceSections()
      .slice(0, 4)
      .map((section) => `## ${section.title}\n- layout: bullets\n- тезисы: ${'подробное описание раздела и его главной мысли. '.repeat(4)}`)
      .join('\n');
    expect(outline.length).toBeGreaterThanOrEqual(400);
    info.outlineFiles = [{ path: 'build/ingest/md-0123456789abcdef/outline.md', text: outline }];
    const result = criteriaLib.evaluateTask(ingestTask, ingestObservation(info), null);
    expect(check(result, 'ingest').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'ingest' && failure.message.includes('раскладок в outline') && failure.message.includes('< 6'))).toBe(true);
    expectConsistent(result);
  });

  it('любой валидный sections.json + любой outline.md (fallback build/ingest/outline.md, несколько файлов)', () => {
    const info: ObservationIngest = {
      buildIngestDirExists: true,
      sectionsFiles: [
        { path: 'build/ingest/md-aaaaaaaaaaaaaaaa/sections.json', data: { format: 1, sections: sourceSections().slice(0, 2) }, error: null },
        { path: 'build/ingest/md-bbbbbbbbbbbbbbbb/sections.json', data: validSectionsData(), error: null },
      ],
      outlineFiles: [
        { path: 'build/ingest/md-aaaaaaaaaaaaaaaa/outline.md', text: 'короткий' },
        { path: 'build/ingest/outline.md', text: longOutline() },
      ],
    };
    const result = criteriaLib.evaluateTask(ingestTask, ingestObservation(info), null);
    const ingest = check(result, 'ingest');
    expect(ingest.ok).toBe(true);
    const details = detailsOf<{ chosen: { sectionsPath: string; outlinePath: string; sectionsCount: number } }>(ingest);
    expect(details.chosen.sectionsPath).toBe('build/ingest/md-bbbbbbbbbbbbbbbb/sections.json');
    expect(details.chosen.outlinePath).toBe('build/ingest/outline.md');
    expect(details.chosen.sectionsCount).toBe(6);
    expect(result.pass).toBe(true);
    expectConsistent(result);
  });

  it('заголовки секций сравниваются trim/lower и как подстроки; регистр outline не важен', () => {
    const info = defaultIngest();
    const outline = `ПЛАН: ДИНАМИЧЕСКИЙ МАССИВ, СТОИМОСТЬ PUSH, МЕТОД АГРЕГИРОВАНИЯ, МЕТОД ПОТЕНЦИАЛОВ.\n${'title section bullets code-walk table diagram steps summary '.repeat(8)}${'тезисы и пояснения к каждому слайду. '.repeat(8)}`;
    info.outlineFiles = [{ path: 'build/ingest/md-0123456789abcdef/outline.md', text: outline }];
    const ingest = check(criteriaLib.evaluateTask(ingestTask, ingestObservation(info), null), 'ingest');
    expect(ingest.ok).toBe(true);
    expect(detailsOf<{ chosen: { matchedTitles: number; matchedLayouts: number } }>(ingest).chosen.matchedTitles).toBeGreaterThanOrEqual(4);
  });
});

// ── update ──────────────────────────────────────────────────────────────────

function updateBaseline(): EvalBaseline {
  const baseline = observeLib.loadBaseline(updateTask, { repoRoot: REPO });
  if (baseline === null) throw new Error('loadBaseline вернул null для update-задачи');
  return baseline;
}

const seedTakeaways = readFileSync(join(SEED_DECK, 'slides/05-locked-takeaways.html'), 'utf8');

function updateObservation(): Observation {
  return {
    runEntry: true,
    runDeck: 'decks/sorting-basics',
    deckDirExists: true,
    deckYamlExists: true,
    slidesDirExists: true,
    lint: { exit: 0, parseOk: true, issues: [] },
    build: { exit: 0 },
    manifest: {
      slides: 7,
      slides_detail: [
        slide('opening', 'title', ['heading', 'text', 'text']),
        slide('why-sort', 'bullets', ['heading', 'list']),
        slide('insertion-code', 'code-walk', ['heading', 'code', 'list']),
        slide('costs-table', 'table', ['heading', 'table']),
        slide('locked-takeaways', 'free', ['heading', 'text']),
        slide('compare-new', 'comparison', ['heading', 'group', 'group']),
        slide('summary-new', 'summary', ['heading', 'list', 'text']),
      ],
    },
    sources: [
      { file: 'slides/01-opening.html', text: '<h1>Сортировки</h1>' },
      { file: 'slides/05-locked-takeaways.html', text: seedTakeaways },
      { file: 'slides/06-compare-new.html', text: '<h2>Сравнение</h2>' },
    ],
    staticHtml: {},
    export: {
      exit: 0,
      targets: ['html', 'pdf'],
      html: { exists: true, bytes: 18_000, path: 'export/sorting-basics/sorting-basics.html' },
      pdf: { exists: true, bytes: 150_000, pages: 7, path: 'export/sorting-basics/sorting-basics.pdf' },
    },
    ingest: { buildIngestDirExists: false, sectionsFiles: [], outlineFiles: [] },
    screenshots: null,
  };
}

describe('evaluateTask: update', () => {
  it('валидный результат (preserve ids, locked байт-в-байт, added comparison+summary) → pass', () => {
    const baseline = updateBaseline();
    const result = criteriaLib.evaluateTask(updateTask, updateObservation(), baseline);
    expect(result.pass).toBe(true);
    const update = check(result, 'update');
    expect(update.ok).toBe(true);
    expect(result.checks.map((item) => item.id)).toContain('update');
    const details = detailsOf<{
      preserveSlideIds: string[];
      missingPreserveIds: string[];
      lockedElementId: string;
      lockedOk: boolean;
      addedLayouts: Array<{ layout: string; min: number; actual: number }>;
    }>(update);
    expect(details.preserveSlideIds).toEqual(['opening', 'why-sort', 'insertion-code', 'costs-table', 'locked-takeaways']);
    expect(details.missingPreserveIds).toEqual([]);
    expect(details.lockedElementId).toBe('pinned-note');
    expect(details.lockedOk).toBe(true);
    expect(details.addedLayouts).toEqual([
      { layout: 'comparison', min: 1, actual: 1 },
      { layout: 'summary', min: 1, actual: 1 },
    ]);
    expectConsistent(result);

    // A plain baseline string is accepted as well (byte-for-byte substring).
    const asString = criteriaLib.evaluateTask(updateTask, updateObservation(), baseline.lockedHtml);
    expect(asString.pass).toBe(true);
    // Baseline is extracted from the original seed file, exactly one line.
    expect(baseline.lockedHtml.startsWith('<p ')).toBe(true);
    expect(baseline.lockedHtml).not.toContain('\n');
    expect(seedTakeaways.split('\n')).toContain(baseline.lockedHtml);
  });

  it('пропал preserve id → update fail с понятным сообщением', () => {
    const obs = updateObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item) => (item.id === 'why-sort' ? { ...item, id: 'why-sort-renamed' } : item));
    const result = criteriaLib.evaluateTask(updateTask, obs, updateBaseline());
    expect(result.pass).toBe(false);
    expect(check(result, 'update').ok).toBe(false);
    expect(result.failures).toContainEqual({ id: 'update', message: 'потерян исходный слайд с id «why-sort»' });
    const details = detailsOf<{ missingPreserveIds: string[] }>(check(result, 'update'));
    expect(details.missingPreserveIds).toEqual(['why-sort']);
    expectConsistent(result);
  });

  it('locked изменён (текст, пробелы/атрибуты), удалён или отсутствует baseline → update fail', () => {
    const baseline = updateBaseline();

    // Text changed.
    let obs = updateObservation();
    obs.sources = obs.sources.map((source) => (source.file === 'slides/05-locked-takeaways.html' ? { ...source, text: seedTakeaways.replace('не заучивать код', 'выучить код') } : source));
    let result = criteriaLib.evaluateTask(updateTask, obs, baseline);
    expect(result.pass).toBe(false);
    expect(check(result, 'update').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'update' && failure.message.includes('«pinned-note»') && failure.message.includes('изменён или удалён'))).toBe(true);
    expectConsistent(result);

    // Attribute formatting changed (byte-for-byte, no normalization).
    obs = updateObservation();
    obs.sources = obs.sources.map((source) =>
      source.file === 'slides/05-locked-takeaways.html'
        ? { ...source, text: seedTakeaways.replace('style="left: 160px; top: 760px; width: 1500px; height: 120px"', 'style="left:160px; top:760px; width:1500px; height:120px"') }
        : source,
    );
    result = criteriaLib.evaluateTask(updateTask, obs, baseline);
    expect(check(result, 'update').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'update' && failure.message.includes('изменён или удалён'))).toBe(true);
    expectConsistent(result);

    // Locked element removed.
    obs = updateObservation();
    obs.sources = obs.sources.map((source) => (source.file === 'slides/05-locked-takeaways.html' ? { ...source, text: '<h2 data-id="takeaways-title">Что запомнить</h2>\n' } : source));
    result = criteriaLib.evaluateTask(updateTask, obs, baseline);
    expect(check(result, 'update').ok).toBe(false);
    expect(detailsOf<{ lockedOk: boolean }>(check(result, 'update')).lockedOk).toBe(false);
    expectConsistent(result);

    // No baseline passed → cannot verify → fail (not a silent pass).
    result = criteriaLib.evaluateTask(updateTask, updateObservation(), null);
    expect(result.pass).toBe(false);
    expect(check(result, 'update').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'update' && failure.message.includes('baseline'))).toBe(true);
    expectConsistent(result);
  });

  it('нет добавленной раскладки comparison/summary → update fail', () => {
    const obs = updateObservation();
    const m = obs.manifest as ManifestLike;
    m.slides_detail = m.slides_detail.map((item) => (item.id === 'compare-new' ? { ...item, layout: 'two-col' } : item));
    const result = criteriaLib.evaluateTask(updateTask, obs, updateBaseline());
    expect(result.pass).toBe(false);
    expect(check(result, 'update').ok).toBe(false);
    const details = detailsOf<{ missingAddedLayouts: Array<{ layout: string; min: number; actual: number }> }>(check(result, 'update'));
    expect(details.missingAddedLayouts).toEqual([{ layout: 'comparison', min: 1, actual: 0 }]);
    expect(result.failures).toContainEqual({ id: 'update', message: 'expected added layout comparison ≥ 1, actual 0' });
    expect(check(result, 'layouts').ok).toBe(false);
    expectConsistent(result);
  });
});

// ── screenshots ─────────────────────────────────────────────────────────────

describe('evaluateTask: screenshots', () => {
  function withScreenshots(): Observation {
    const obs = hashObservation();
    const m = obs.manifest as ManifestLike;
    obs.screenshots = {
      dir: 'screenshots/hash-tables',
      shots: m.slides_detail.map((item, index) => ({
        slideId: item.id,
        path: `screenshots/hash-tables/${String(index + 1).padStart(2, '0')}-${item.id}.png`,
        exists: true,
        bytes: 10_000 + index,
      })),
    };
    return obs;
  }

  it('без --screenshots проверка отсутствует; с полным набором PNG → ok', () => {
    const without = criteriaLib.evaluateTask(hashTask, hashObservation(), null);
    expect(without.checks.map((item) => item.id)).not.toContain('screenshots');

    const obs = withScreenshots();
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(true);
    const screenshots = check(result, 'screenshots');
    expect(screenshots.ok).toBe(true);
    expect(screenshots.actual).toBe('11/11 PNG');
    const details = detailsOf<{ dir: string; expected: number; produced: number; shots: Array<{ path: string; exists: boolean; bytes: number }> }>(screenshots);
    expect(details.dir).toBe('screenshots/hash-tables');
    expect(details.expected).toBe(11);
    expect(details.produced).toBe(11);
    expect(details.shots).toHaveLength(11);
    expect(details.shots[0]?.path).toBe('screenshots/hash-tables/01-title.png');
    expectConsistent(result);
  });

  it('отсутствующий/пустой PNG или неполный набор → screenshots fail', () => {
    // One PNG missing.
    let obs = withScreenshots();
    if (obs.screenshots !== null) {
      obs.screenshots.shots = obs.screenshots.shots.map((shot, index) => (index === 0 ? { ...shot, exists: false, bytes: 0 } : shot));
    }
    let result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'screenshots').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'screenshots' && failure.message.includes('«title»'))).toBe(true);
    expect(check(result, 'screenshots').actual).toBe('10/11 PNG');
    expectConsistent(result);

    // Zero bytes.
    obs = withScreenshots();
    if (obs.screenshots !== null) {
      obs.screenshots.shots = obs.screenshots.shots.map((shot, index) => (index === 1 ? { ...shot, bytes: 0 } : shot));
    }
    result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(check(result, 'screenshots').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'screenshots' && failure.message.includes('отсутствует или пуст'))).toBe(true);
    expectConsistent(result);

    // Incomplete shot list (fewer files than slides).
    obs = withScreenshots();
    if (obs.screenshots !== null) obs.screenshots.shots = obs.screenshots.shots.slice(0, 8);
    result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(check(result, 'screenshots').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'screenshots' && failure.message.includes('создано 8 PNG из 11'))).toBe(true);
    expectConsistent(result);

    // No manifest → screenshots cannot be verified.
    obs = withScreenshots();
    obs.manifest = null;
    result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(check(result, 'screenshots').ok).toBe(false);
    expect(result.failures.some((failure) => failure.id === 'screenshots' && failure.message.includes('манифест деки недоступен'))).toBe(true);
    expectConsistent(result);
  });
});

// ── missing deck / structural failures ──────────────────────────────────────

describe('evaluateTask: отсутствующая дека и структурные ошибки', () => {
  function emptyExport(): Observation['export'] {
    return {
      exit: null,
      targets: ['html', 'pdf'],
      html: { exists: false, bytes: 0, path: null },
      pdf: { exists: false, bytes: 0, pages: null, path: null },
    };
  }

  it('нет записи в run.json → только run-entry + deck-exists fail; остальные проверки не выполняются и не падают', () => {
    const obs = hashObservation();
    obs.runEntry = false;
    obs.runDeck = null;
    obs.deckDirExists = false;
    obs.deckYamlExists = false;
    obs.slidesDirExists = false;
    obs.lint = { exit: null, parseOk: false, issues: [] };
    obs.build = { exit: null };
    obs.manifest = null;
    obs.staticHtml = {};
    obs.export = emptyExport();
    obs.ingest = { buildIngestDirExists: false, sectionsFiles: [], outlineFiles: [] };
    obs.screenshots = null;
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(result.checks.map((item) => item.id)).toEqual(['run-entry', 'deck-exists']);
    expect(result.checks.every((item) => !item.ok)).toBe(true);
    expect(result.failures.map((failure) => failure.id)).toEqual(['run-entry', 'deck-exists']);
    expect(result.metrics.slides).toBeNull();
    expect(result.metrics.lintErrors).toBeNull();
    expect(result.metrics.layouts).toEqual({});
    expect(result.metrics.pdfPages).toBeNull();
    expectConsistent(result);
  });

  it('запись есть, каталога деки нет → run-entry ok, deck-exists fail, только две проверки', () => {
    const obs = hashObservation();
    obs.deckDirExists = false;
    obs.deckYamlExists = false;
    obs.slidesDirExists = false;
    obs.manifest = null;
    obs.lint = { exit: null, parseOk: false, issues: [] };
    obs.build = { exit: null };
    obs.export = emptyExport();
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(result.checks.map((item) => item.id)).toEqual(['run-entry', 'deck-exists']);
    expect(check(result, 'run-entry').ok).toBe(true);
    expect(check(result, 'deck-exists').ok).toBe(false);
    expect(check(result, 'deck-exists').actual).toContain('каталог деки не найден');
    expect(result.failures.map((failure) => failure.id)).toEqual(['deck-exists']);
    expectConsistent(result);
  });

  it('каталог есть, но нет deck.yaml/slides/манифеста → deck-exists fail, остальные проверки не падают и тоже fail', () => {
    const obs = hashObservation();
    obs.deckYamlExists = false;
    obs.manifest = null;
    obs.staticHtml = {};
    obs.lint = { exit: 1, parseOk: false, issues: [] };
    obs.build = { exit: 1 };
    obs.export = { exit: 1, targets: ['html', 'pdf'], html: { exists: false, bytes: 0, path: null }, pdf: { exists: false, bytes: 0, pages: null, path: null } };
    const result = criteriaLib.evaluateTask(hashTask, obs, null);
    expect(result.pass).toBe(false);
    expect(check(result, 'deck-exists').ok).toBe(false);
    expect(check(result, 'deck-exists').actual).toContain('deck.yaml');
    for (const id of ['slides-count', 'lint-parse', 'lint-errors', 'lint-warnings', 'layouts', 'free-limit', 'content', 'notes', 'export']) {
      expect(check(result, id).ok, id).toBe(false);
    }
    expect(result.metrics.slides).toBeNull();
    expectConsistent(result);
  });

  it('неизвестный ключ content в задаче не ломает evaluateTask (контракт ловит validateManifest)', () => {
    // evaluateTask is pure and defensive: an unknown content kind is simply never required.
    const oddTask: EvalTask = { ...hashTask, content: { code: 2 } };
    const result = criteriaLib.evaluateTask(oddTask, hashObservation(), null);
    expect(result.pass).toBe(true);
    expectConsistent(result);
  });
});
