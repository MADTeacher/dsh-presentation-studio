/**
 * T3.4 — `--prepare`: run-dir structure, run.json, runbook.md with exact
 * prompts, `--force` semantics, argument errors, corrupted manifests.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  SEED_DECK,
  SOURCE_MD,
  TASKS_MANIFEST,
  cleanupTempRoots,
  loadEvalLib,
  readJsonFile,
  runEval,
  sha256File,
  tempRoot,
  writeJsonFile,
  type EvalTask,
  type TasksLib,
} from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const tasksLib = await loadEvalLib<TasksLib>('tasks.mjs');
const manifest = tasksLib.loadManifest({ manifestPath: TASKS_MANIFEST });
const DATE = '2026-12-27';

afterAll(cleanupTempRoots);

interface RunJson {
  version: number;
  profile: string;
  model: string;
  date: string;
  tasks: Record<string, { deck: string; session: string | null; notes: string }>;
}

function expectedRunJson(profile = 'cloud', model = 'deepseek-flash', date = DATE): RunJson {
  const tasks: RunJson['tasks'] = {};
  for (const item of manifest.tasks) tasks[item.id] = { deck: `decks/${item.slug}`, session: null, notes: '' };
  return { version: 1, profile, model, date, tasks };
}

const SEED_FILES = [
  'deck.yaml',
  '.gitattributes',
  'slides/01-opening.html',
  'slides/02-why-sort.html',
  'slides/03-insertion-code.html',
  'slides/04-costs-table.html',
  'slides/05-locked-takeaways.html',
];

function prepareArgs(runDir: string, extra: readonly string[] = []): string[] {
  return ['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, ...extra];
}

describe('eval/run.mjs --help', () => {
  it('--help → exit 0, короткая справка с режимами и кодами выхода', async () => {
    const result = await runEval(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Eval harness Presentation Studio');
    expect(result.stdout).toContain('--prepare');
    expect(result.stdout).toContain('--score');
    expect(result.stdout).toContain('--screenshots');
    expect(result.stdout).toContain('--force');
    expect(result.stdout).toContain('Коды выхода');
    expect(result.stdout).toContain('eval/T3.5-runbook.md');
    expect(result.stderr).toBe('');
  });
});

describe('--prepare: структура run-dir, run.json, runbook.md', () => {
  it('создаёт run.json (7 задач, фиксированный порядок, deck-пути), runbook.md, копии source и seed; decks/ пуст для topic', async () => {
    const runDir = join(tempRoot('prs-eval-prepare-'), 'run');
    const result = await runEval(prepareArgs(runDir));
    expect(result.code, result.stderr).toBe(0);

    expect(readdirSync(runDir).sort()).toEqual(['decks', 'run.json', 'runbook.md', 'sources']);

    const runJson = readJsonFile<RunJson>(join(runDir, 'run.json'));
    expect(runJson).toEqual(expectedRunJson());
    expect(Object.keys(runJson.tasks)).toEqual(manifest.tasks.map((item) => item.id));
    expect(runJson.tasks['update-existing-deck']?.deck).toBe('decks/sorting-basics');
    expect(runJson.tasks['ingest-amortized']?.deck).toBe('decks/amortized-analysis');
    for (const item of manifest.tasks) {
      expect(runJson.tasks[item.id]?.session).toBeNull();
      expect(runJson.tasks[item.id]?.notes).toBe('');
    }

    // Source copy is byte-identical; absolute path is substituted into the prompt.
    const copiedSource = join(runDir, 'sources', 'amortized-analysis.md');
    expect(existsSync(copiedSource)).toBe(true);
    expect(readFileSync(copiedSource).equals(readFileSync(SOURCE_MD))).toBe(true);

    // Seed copy is byte-identical and excludes VCS/build/export artefacts.
    const seedCopy = join(runDir, 'decks', 'sorting-basics');
    for (const relative of SEED_FILES) {
      expect(readFileSync(join(seedCopy, relative)).equals(readFileSync(join(SEED_DECK, relative))), relative).toBe(true);
    }
    expect(readdirSync(join(seedCopy, 'slides')).sort()).toEqual(SEED_FILES.filter((file) => file.startsWith('slides/')).map((file) => file.slice('slides/'.length)).sort());
    for (const excluded of ['build', 'export', 'thumbnails', 'deck.json', '.git']) {
      expect(existsSync(join(seedCopy, excluded)), excluded).toBe(false);
    }
    // Only the update seed deck exists before sessions; topic decks are created by the agent.
    expect(readdirSync(join(runDir, 'decks'))).toEqual(['sorting-basics']);

    // Runbook: exact prompts (with {{sourcePath}} substituted), 7 prompt blocks, orchestrator instructions.
    const runbook = readFileSync(join(runDir, 'runbook.md'), 'utf8');
    expect(runbook.split('```text').length - 1).toBe(manifest.tasks.length);
    for (const item of manifest.tasks) {
      const prompt = item.prompt.replaceAll('{{sourcePath}}', copiedSource);
      expect(runbook, `${item.id}: точный промпт`).toContain(`\`\`\`text\n${prompt}\n\`\`\``);
      expect(runbook, `${item.id}: id задачи`).toContain(`\`${item.id}\``);
    }
    expect(runbook).not.toContain('{{sourcePath}}');
    expect(runbook).toContain(copiedSource);
    expect(runbook).toContain(join(runDir, 'decks', 'sorting-basics'));
    expect(runbook).toContain('decks/amortized-analysis');
    expect(runbook).toContain('decks/hash-tables');
    expect(runbook).toContain('--score');
    expect(runbook).toContain('--screenshots');
    expect(runbook).toContain('run.json');
    expect(runbook).toContain('fixtures/eval');
    expect(runbook).toContain('eval/');
    expect(runbook).toContain('docs/eval/2026-12-27-cloud.md');
    expect(runbook).toContain('отдельная свежая сессия');
    expect(runbook).toContain('decksRoot');
    expect(runbook).toContain('pinned-note');
    expect(runbook).toContain('sections.json');
    // Prompt-only secrets stay out of the task prompts; criteria section is orchestrator-only.
    expect(runbook.indexOf('Формальные критерии')).toBeGreaterThan(runbook.lastIndexOf('```text'));
    for (const item of manifest.tasks) {
      expect(item.prompt).not.toContain('pinned-note');
    }
  });

  it('runbook.md и run.json детерминированы: тот же вход → байт-в-байт те же файлы', async () => {
    const root = tempRoot('prs-eval-determinism-');
    const first = join(root, 'a');
    const second = join(root, 'b');
    expect((await runEval(prepareArgs(first))).code).toBe(0);
    expect((await runEval(prepareArgs(second))).code).toBe(0);
    expect(sha256File(join(first, 'run.json'))).toBe(sha256File(join(second, 'run.json')));
    const runbookA = readFileSync(join(first, 'runbook.md'), 'utf8').replaceAll(first, '<RUN>');
    const runbookB = readFileSync(join(second, 'runbook.md'), 'utf8').replaceAll(second, '<RUN>');
    expect(runbookA).toBe(runbookB);
  });

  it('--profile local: model по умолчанию local, дата по умолчанию — локальная YYYY-MM-DD', async () => {
    const runDir = join(tempRoot('prs-eval-local-'), 'run');
    const result = await runEval(['--profile', 'local', '--prepare', '--run-dir', runDir]);
    expect(result.code, result.stderr).toBe(0);
    const runJson = readJsonFile<RunJson>(join(runDir, 'run.json'));
    expect(runJson.profile).toBe('local');
    expect(runJson.model).toBe('local');
    expect(runJson.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(tasksLib.isValidDateString(runJson.date)).toBe(true);
    expect(runJson.tasks).toEqual(expectedRunJson('local', 'local', runJson.date).tasks);
    const runbook = readFileSync(join(runDir, 'runbook.md'), 'utf8');
    expect(runbook).toContain(`# Eval runbook — local — ${runJson.date}`);
    expect(runbook).toContain(`docs/eval/${runJson.date}-local.md`);
  });

  it('--model переопределяет модель в run.json и runbook', async () => {
    const runDir = join(tempRoot('prs-eval-model-'), 'run');
    const result = await runEval(['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, '--model', 'deepseek-test-model']);
    expect(result.code, result.stderr).toBe(0);
    const runJson = readJsonFile<RunJson>(join(runDir, 'run.json'));
    expect(runJson.model).toBe('deepseek-test-model');
    expect(readFileSync(join(runDir, 'runbook.md'), 'utf8')).toContain('deepseek-test-model');
  });
});

describe('--prepare: непустой run-dir, --force', () => {
  it('повторный prepare без --force → exit 2, файлы не тронуты', async () => {
    const runDir = join(tempRoot('prs-eval-nonempty-'), 'run');
    const first = await runEval(prepareArgs(runDir));
    expect(first.code, first.stderr).toBe(0);
    const sentinel = join(runDir, 'orchestrator-notes.txt');
    writeFileSync(sentinel, 'не удалять\n', 'utf8');
    const before = {
      runJson: sha256File(join(runDir, 'run.json')),
      runbook: sha256File(join(runDir, 'runbook.md')),
      source: sha256File(join(runDir, 'sources', 'amortized-analysis.md')),
      seed: sha256File(join(runDir, 'decks', 'sorting-basics', 'slides', '05-locked-takeaways.html')),
      notes: sha256File(sentinel),
    };

    const second = await runEval(prepareArgs(runDir));
    expect(second.code).toBe(2);
    expect(second.stderr).toMatch(/не пуст|--force/);
    expect(sha256File(join(runDir, 'run.json'))).toBe(before.runJson);
    expect(sha256File(join(runDir, 'runbook.md'))).toBe(before.runbook);
    expect(sha256File(join(runDir, 'sources', 'amortized-analysis.md'))).toBe(before.source);
    expect(sha256File(join(runDir, 'decks', 'sorting-basics', 'slides', '05-locked-takeaways.html'))).toBe(before.seed);
    expect(sha256File(sentinel)).toBe(before.notes);
    expect(existsSync(sentinel)).toBe(true);
  });

  it('--force на своём run-dir: артефакты harness перезаписаны, чужие файлы и деки сохранены', async () => {
    const runDir = join(tempRoot('prs-eval-force-'), 'run');
    const first = await runEval(prepareArgs(runDir));
    expect(first.code, first.stderr).toBe(0);
    const firstHashes = {
      runJson: sha256File(join(runDir, 'run.json')),
      runbook: sha256File(join(runDir, 'runbook.md')),
    };

    // Damage harness artefacts and add foreign files/decks.
    writeFileSync(join(runDir, 'run.json'), '{"broken":true}\n', 'utf8');
    writeFileSync(join(runDir, 'runbook.md'), 'stale runbook\n', 'utf8');
    writeFileSync(join(runDir, 'sources', 'amortized-analysis.md'), 'stale source\n', 'utf8');
    rmSync(join(runDir, 'decks', 'sorting-basics', 'slides', '05-locked-takeaways.html'));
    writeFileSync(join(runDir, 'sources', 'orchestrator-note.md'), 'foreign note\n', 'utf8');
    mkdirSync(join(runDir, 'decks', 'foreign-deck'), { recursive: true });
    writeFileSync(join(runDir, 'decks', 'foreign-deck', 'keep.txt'), 'foreign deck\n', 'utf8');
    const sentinel = join(runDir, 'orchestrator-notes.txt');
    writeFileSync(sentinel, 'keep\n', 'utf8');

    const forced = await runEval(prepareArgs(runDir, ['--force']));
    expect(forced.code, forced.stderr).toBe(0);

    // Harness artefacts restored byte-for-byte.
    expect(sha256File(join(runDir, 'run.json'))).toBe(firstHashes.runJson);
    expect(sha256File(join(runDir, 'runbook.md'))).toBe(firstHashes.runbook);
    expect(readFileSync(join(runDir, 'decks', 'sorting-basics', 'slides', '05-locked-takeaways.html')).equals(readFileSync(join(SEED_DECK, 'slides', '05-locked-takeaways.html')))).toBe(true);
    expect(readFileSync(join(runDir, 'sources', 'amortized-analysis.md')).equals(readFileSync(SOURCE_MD))).toBe(true);
    // Foreign files/decks survive.
    expect(existsSync(sentinel)).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep\n');
    expect(existsSync(join(runDir, 'sources', 'orchestrator-note.md'))).toBe(true);
    expect(readFileSync(join(runDir, 'decks', 'foreign-deck', 'keep.txt'), 'utf8')).toBe('foreign deck\n');
    expect(readdirSync(join(runDir, 'decks')).sort()).toEqual(['foreign-deck', 'sorting-basics']);
  });
});

describe('--prepare: ошибки аргументов (exit 2) и испорченный манифест', () => {
  it('неверные аргументы → exit 2, ничего не создано', async () => {
    const cases: Array<{ name: string; args: (runDir: string) => string[] }> = [
      { name: 'profile bogus', args: (dir) => ['--profile', 'bogus', '--prepare', '--run-dir', dir] },
      { name: 'date bad', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, '--date', 'bad'] },
      { name: 'date несуществующая', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, '--date', '2026-13-40'] },
      { name: 'нет --profile', args: (dir) => ['--prepare', '--run-dir', dir] },
      { name: 'нет --run-dir', args: () => ['--profile', 'cloud', '--prepare'] },
      { name: 'нет режима', args: (dir) => ['--profile', 'cloud', '--run-dir', dir] },
      { name: '--prepare и --score вместе', args: (dir) => ['--profile', 'cloud', '--prepare', '--score', '--run-dir', dir] },
      { name: 'неизвестный флаг', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, '--nope'] },
      { name: 'позиционный аргумент', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, 'extra'] },
      { name: '--out с prepare', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, '--out', join(dir, 'x.md')] },
      { name: '--screenshots с prepare', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, '--screenshots'] },
      { name: 'нет значения --date', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, '--date'] },
      { name: 'несуществующий --tasks', args: (dir) => ['--profile', 'cloud', '--prepare', '--run-dir', dir, '--tasks', join(dir, 'nope.json')] },
    ];
    for (const item of cases) {
      const runDir = join(tempRoot('prs-eval-badargs-'), 'run');
      const result = await runEval(item.args(runDir));
      expect(result.code, `${item.name}: stderr=${result.stderr}`).toBe(2);
      expect(result.stderr.length, item.name).toBeGreaterThan(0);
      expect(existsSync(join(runDir, 'run.json')), item.name).toBe(false);
      expect(existsSync(join(runDir, 'runbook.md')), item.name).toBe(false);
    }
  });

  it('--prepare отклоняет испорченный манифест (exit 2, run-dir не создан)', async () => {
    interface Corruption {
      name: string;
      mutate?: (t: (index: number) => EvalTask) => void;
      rawText?: string;
    }
    const corruptions: Corruption[] = [
      { name: 'невалидный JSON', rawText: '{ not json' },
      { name: 'min > max', mutate: (t) => { t(0).slides = { min: 14, max: 12 }; } },
      { name: 'неизвестный content', mutate: (t) => { t(0).content = { ...t(0).content, bogus: 1 }; } },
      { name: 'неизвестная раскладка', mutate: (t) => { t(0).layouts = { ...t(0).layouts, 'bogus-layout': 1 }; } },
      { name: 'короткий prompt', mutate: (t) => { t(0).prompt = 'Сделай деку'; } },
      { name: 'дублирующийся slug', mutate: (t) => { t(1).slug = t(0).slug; } },
      { name: 'fragments > 20', mutate: (t) => { t(0).content = { ...t(0).content, fragments: 21 }; } },
      { name: 'update без seed', mutate: (t) => { delete t(6).seed; } },
    ];
    for (const corruption of corruptions) {
      const root = tempRoot('prs-eval-badmanifest-');
      const manifestPath = join(root, 'tasks.bad.json');
      if (corruption.rawText !== undefined) {
        writeFileSync(manifestPath, corruption.rawText, 'utf8');
      } else {
        const raw = JSON.parse(JSON.stringify(manifest.raw)) as { version: number; name: string; tasks: EvalTask[] };
        corruption.mutate?.((index) => {
          const item = raw.tasks[index];
          if (item === undefined) throw new Error(`в манифесте нет задачи с индексом ${index}`);
          return item;
        });
        writeJsonFile(manifestPath, raw);
      }
      const runDir = join(root, 'run');
      const result = await runEval(['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, '--tasks', manifestPath]);
      expect(result.code, `${corruption.name}: stderr=${result.stderr}`).toBe(2);
      expect(result.stderr, corruption.name).toMatch(/манифест/);
      expect(existsSync(join(runDir, 'run.json')), corruption.name).toBe(false);
      expect(existsSync(join(runDir, 'runbook.md')), corruption.name).toBe(false);
    }
  });

  it('--tasks с альтернативным манифестом: в run.json только его задачи, source/seed не копируются для topic', async () => {
    const root = tempRoot('prs-eval-altmanifest-');
    const alt = {
      version: 1,
      name: 'eval-alt',
      tasks: [
        {
          id: 'alt-task',
          slug: 'alt-task',
          scenario: 'topic',
          title: 'Альтернативная задача',
          prompt:
            'Сделай учебную деку со slug `alt-task` — 2–2 слайда. Обязательные раскладки: `title` — 1, `bullets` — 1. Заметки докладчика (notes) — не менее 2 заметок. Не используй раскладку free. Проверь деку через lint: 0 ошибок и 0 предупреждений. Экспортируй готовую деку в HTML и PDF.',
          slides: { min: 2, max: 2 },
          layouts: { title: 1, bullets: 1 },
          content: {},
          notesMin: 2,
          maxFreeSlides: 0,
          maxLintWarnings: 0,
          export: ['html', 'pdf'],
        },
      ],
    };
    expect(tasksLib.validateManifest(alt), JSON.stringify(tasksLib.validateManifest(alt))).toEqual([]);
    const manifestPath = join(root, 'alt.json');
    writeJsonFile(manifestPath, alt);
    const runDir = join(root, 'run');
    const result = await runEval(['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, '--tasks', manifestPath]);
    expect(result.code, result.stderr).toBe(0);
    const runJson = readJsonFile<RunJson>(join(runDir, 'run.json'));
    expect(runJson.tasks).toEqual({ 'alt-task': { deck: 'decks/alt-task', session: null, notes: '' } });
    expect(readdirSync(runDir).sort()).toEqual(['decks', 'run.json', 'runbook.md']);
    expect(readdirSync(join(runDir, 'decks'))).toEqual([]);
    const runbook = readFileSync(join(runDir, 'runbook.md'), 'utf8');
    expect(runbook).toContain('# Eval runbook — cloud — 2026-12-27');
    expect(runbook).toContain('`alt-task` — `alt-task` (topic)');
  });

  it('отсутствующий source/seed в манифесте → exit 3 (внутренняя ошибка harness), run-dir не создан', async () => {
    const brokenUpdate: Record<string, unknown> = {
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
    };
    const brokenIngest: Record<string, unknown> = {
      id: 'broken-ingest',
      slug: 'broken-ingest',
      scenario: 'ingest',
      title: 'Битый ingest',
      prompt:
        'Подготовь учебную деку по конспекту `{{sourcePath}}` про динамический массив. Сначала создай деку со slug `broken-ingest`, затем вызови `ingest_prepare` для файла по этому пути (kind `md`) с привязкой к деке, прочитай разделы через `ingest_read` по одному и запиши план через `outline_write`. План в `outline_write` должен содержать по одному разделу на слайд с указанием `layout` и тезисов и опираться на заголовки исходника. Объём — 1–1 слайдов. Обязательные раскладки: `title` — 1. Заметки докладчика (notes) — не менее 1 заметки. Не используй раскладку free. Проверь деку через lint: 0 ошибок и 0 предупреждений. Экспортируй готовую деку в HTML и PDF.',
      slides: { min: 1, max: 1 },
      layouts: { title: 1 },
      content: {},
      notesMin: 1,
      maxFreeSlides: 0,
      maxLintWarnings: 0,
      export: ['html', 'pdf'],
      source: { kind: 'md', path: 'fixtures/eval/sources/does-not-exist.md' },
      ingest: { minSections: 4, outlineMinChars: 400, minSectionTitlesInOutline: 4, minLayoutIdsInOutline: 6 },
    };

    for (const [name, task] of [
      ['seed', brokenUpdate],
      ['source', brokenIngest],
    ] as const) {
      const root = tempRoot(`prs-eval-badrefs-${name}-`);
      const manifestPath = join(root, 'tasks.json');
      writeJsonFile(manifestPath, { version: 1, name: 'eval-badrefs', tasks: [task] });
      expect(tasksLib.validateManifest({ version: 1, name: 'eval-badrefs', tasks: [task] })).toEqual([]);
      const runDir = join(root, 'run');
      const result = await runEval(['--profile', 'cloud', '--prepare', '--run-dir', runDir, '--date', DATE, '--tasks', manifestPath]);
      expect(result.code, `${name}: stderr=${result.stderr}`).toBe(3);
      expect(result.stderr, name).toContain('внутренняя ошибка harness');
      expect(result.stderr, name).toMatch(name === 'seed' ? /seed/ : /источник/);
      expect(existsSync(join(runDir, 'run.json')), name).toBe(false);
      expect(existsSync(join(runDir, 'runbook.md')), name).toBe(false);
    }
  });
});
