/**
 * CLI orchestration for the eval harness (`eval/run.mjs`):
 *   --prepare → validate args/manifest, prepare the run-dir;
 *   --run     → execute the tasks against a real model profile (T6.1; the only
 *               network-touching mode: OpenAI-compatible chat completions +
 *               the real Presentation Studio host tools in-process);
 *   --score   → observe every deck (lint/build/export/render), evaluate the
 *               pure criteria, write Markdown + JSON reports and return 0/1.
 *
 * Exit codes: 0 — all tasks pass (or --help; for --run — every task finished
 * with a final answer); 1 — evaluation done, some task failed (the report is
 * still written) / --run: a task errored, timed out or did not finish; 2 — bad
 * arguments / manifest / run.json / profile; 3 — internal harness error.
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { buildReport } from './report.mjs';
import { loadBaseline, observeTask } from './observe.mjs';
import { prepareRun } from './prepare.mjs';
import { evaluateTask } from './criteria.mjs';
import {
  EvalError,
  InternalError,
  REPO_ROOT,
  defaultModelFor,
  isValidDateString,
  loadManifest,
  localDateString,
} from './tasks.mjs';

export const HELP_TEXT = [
  'Eval harness Presentation Studio — eval-v1',
  '',
  'Использование:',
  '  node eval/run.mjs --profile cloud|local --prepare --run-dir <dir> [--date YYYY-MM-DD]',
  '                    [--model <name>] [--tasks <json>] [--force]',
  '  node eval/run.mjs --profile local|cloud --run --run-dir <dir> [--model <name>]',
  '                    [--tasks <json>] [--only <id,id>]',
  '  node eval/run.mjs --profile cloud|local --run-dir <dir> --score [--out <md>]',
  '                    [--date YYYY-MM-DD] [--tasks <json>] [--screenshots] [--no-json]',
  '  node eval/run.mjs --help',
  '',
  'Команды:',
  '  --prepare  подготовить изолированный run-dir: run.json, runbook.md с точными промптами,',
  '             копии seed-деки (update) и исходника (ingest); непустой run-dir без --force —',
  '             ошибка (exit 2), с --force перезаписываются только артефакты harness.',
  '  --run      выполнить задачи из подготовленного run-dir через реальную модель (T6.1):',
  '             профиль из eval/profiles/<profile>.json + env EVAL_<PROFILE>_*; один запрос за раз',
  '             (par=1), агент вызывает 18 настоящих инструментов Presentation Studio in-process,',
  '             пишет деки в <runDir>/decks/, логи в <runDir>/logs/, сводку в <runDir>/run-summary.json.',
  '             Для local ключ не нужен; для cloud нужен EVAL_CLOUD_APIKEY (или DEEPSEEK_API_KEY).',
  '  --score    оценить готовые деки в run-dir: prs lint --json, prs build, prs export и',
  '             (при --screenshots) prs render 1280×720; пишет Markdown + JSON отчёт.',
  '',
  'Опции:',
  '  --profile      cloud|local (обязательно)',
  '  --run-dir      каталог прогона (обязательно)',
  '  --date         YYYY-MM-DD; по умолчанию локальная дата (--prepare) или run.json.date (--score)',
  '  --model        модель для run.json/--run (по умолчанию: cloud → deepseek-flash, local → local;',
  '                 для --run без --model берётся model из профиля)',
  '  --tasks        альтернативный манифест задач (по умолчанию fixtures/eval/tasks.v1.json)',
  '  --force        только с --prepare: перезаписать артефакты harness в непустом run-dir',
  '  --only         только с --run: выполнить перечисленные id задач (через запятую)',
  '  --out          только с --score: путь Markdown-отчёта (по умолчанию docs/eval/<date>-<profile>.md)',
  '  --no-json      только с --score: не писать JSON рядом с отчётом',
  '  --screenshots  только с --score: PNG 1280×720 каждого слайда в <runDir>/screenshots/<taskId>/',
  '  --help, -h     эта справка',
  '',
  'Коды выхода:',
  '  0 — успех; для --score все задачи прошли формальные критерии',
  '  1 — оценка выполнена, есть fail (отчёт всё равно пишется); --run: задача не завершилась',
  '  2 — неверные аргументы / манифест / run.json / профиль (нет ключа, par≠1, таймаут < 300 с)',
  '  3 — внутренняя ошибка harness',
  '',
  'Примеры:',
  '  node eval/run.mjs --profile cloud --prepare --run-dir "$env:TEMP\\prs-eval-run" --date 2026-12-27',
  '  node eval/run.mjs --profile cloud --run-dir "$env:TEMP\\prs-eval-run" --score --date 2026-12-27 --out docs/eval/2026-12-27-cloud.md',
  '  node eval/run.mjs --profile local --prepare --run-dir eval/runs/2026-12-27-local-baseline --date 2026-12-27',
  '  node eval/run.mjs --profile local --run --run-dir eval/runs/2026-12-27-local-baseline',
  '  node eval/screenshots.mjs --deck fixtures/decks/real/binary-search --out docs/reports/img/stage-3/real-binary-search --width 1280',
  '',
  'Подробнее: eval/README.md; пошаговый сценарий T3.5: eval/T3.5-runbook.md.',
].join('\n');

const VALUE_FLAGS = new Set(['profile', 'run-dir', 'date', 'model', 'tasks', 'out', 'only']);
const BOOL_FLAGS = new Set(['prepare', 'score', 'run', 'force', 'screenshots', 'no-json']);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function displayPath(abs) {
  for (const base of [process.cwd(), REPO_ROOT]) {
    const rel = relative(base, abs);
    if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) return rel.split(sep).join('/');
  }
  return abs;
}

/**
 * Parses and validates `eval/run.mjs` arguments (help is handled by `main`).
 * @param {string[]} argv
 */
export function parseRunArgs(argv) {
  const flags = {};
  const unknown = [];
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    const name = eq >= 0 ? body.slice(0, eq) : body;
    let value = eq >= 0 ? body.slice(eq + 1) : undefined;
    if (BOOL_FLAGS.has(name)) {
      if (value !== undefined) throw new EvalError(`флаг --${name} не принимает значение`, 2);
      if (flags[name] === true) throw new EvalError(`флаг --${name} указан дважды`, 2);
      flags[name] = true;
      continue;
    }
    if (VALUE_FLAGS.has(name)) {
      if (value === undefined) {
        index += 1;
        if (index >= argv.length) throw new EvalError(`флагу --${name} нужно значение`, 2);
        value = argv[index];
      }
      if (value === '') throw new EvalError(`пустое значение флага --${name}`, 2);
      if (flags[name] !== undefined) throw new EvalError(`флаг --${name} указан дважды`, 2);
      flags[name] = value;
      continue;
    }
    unknown.push(arg);
  }
  if (unknown.length > 0) throw new EvalError(`неизвестные аргументы: ${unknown.join(' ')}`, 2);
  if (positionals.length > 0) throw new EvalError(`лишние позиционные аргументы: ${positionals.join(' ')}`, 2);
  if (flags.help === true) return { mode: 'help' };

  const prepare = flags.prepare === true;
  const score = flags.score === true;
  const run = flags.run === true;
  const modes = [prepare ? '--prepare' : null, score ? '--score' : null, run ? '--run' : null].filter((m) => m !== null);
  if (modes.length > 1) throw new EvalError(`${modes.join(' и ')} нельзя указывать вместе`, 2);
  if (!prepare && !score && !run) throw new EvalError('нужен режим: --prepare, --run или --score (см. --help)', 2);
  if (flags.profile === undefined) throw new EvalError('--profile обязателен (cloud|local)', 2);
  if (flags.profile !== 'cloud' && flags.profile !== 'local') {
    throw new EvalError(`--profile должен быть cloud или local (получено «${flags.profile}»)`, 2);
  }
  if (flags['run-dir'] === undefined) throw new EvalError('--run-dir обязателен', 2);
  if (flags.date !== undefined && !isValidDateString(flags.date)) {
    throw new EvalError(`--date должен быть реальной датой YYYY-MM-DD (получено «${flags.date}»)`, 2);
  }
  if (flags.model !== undefined && flags.model.trim() === '') throw new EvalError('--model не может быть пустым', 2);

  if (prepare) {
    for (const name of ['out', 'screenshots', 'no-json']) {
      if (flags[name] !== undefined) throw new EvalError(`--${name} допустим только с --score`, 2);
    }
    if (flags.only !== undefined) throw new EvalError('--only допустим только с --run', 2);
  }
  if (score) {
    if (flags.force !== undefined) throw new EvalError('--force допустим только с --prepare', 2);
    if (flags.model !== undefined) throw new EvalError('--model допустим только с --prepare', 2);
    if (flags.only !== undefined) throw new EvalError('--only допустим только с --run', 2);
  }
  if (run) {
    if (flags.force !== undefined) throw new EvalError('--force допустим только с --prepare', 2);
    for (const name of ['out', 'screenshots', 'no-json']) {
      if (flags[name] !== undefined) throw new EvalError(`--${name} допустим только с --score`, 2);
    }
  }

  let only = null;
  if (flags.only !== undefined) {
    const ids = flags.only.split(',').map((id) => id.trim());
    if (ids.length === 0 || ids.some((id) => id === '')) throw new EvalError('--only: ожидается список id через запятую без пустых элементов', 2);
    if (new Set(ids).size !== ids.length) throw new EvalError('--only: id повторяется', 2);
    only = ids;
  }

  return {
    mode: prepare ? 'prepare' : run ? 'run' : 'score',
    profile: flags.profile,
    runDir: flags['run-dir'],
    date: flags.date ?? null,
    model: flags.model ?? null,
    tasksPath: flags.tasks ?? null,
    force: flags.force === true,
    out: flags.out ?? null,
    screenshots: flags.screenshots === true,
    noJson: flags['no-json'] === true,
    only,
  };
}

async function runExecute(options) {
  const manifest = loadManifest({ manifestPath: options.tasksPath });
  const { loadProfile } = await import('./profile.mjs');
  const profileConfig = loadProfile(options.profile);
  const { runLocal } = await import('./local-run.mjs');
  const result = await runLocal({
    profile: options.profile,
    profileConfig,
    runDir: options.runDir,
    manifest,
    date: options.date,
    model: options.model,
    taskIds: options.only,
    log: (line) => process.stdout.write(`${line}\n`),
  });
  return result.exitCode;
}

async function runPrepare(options) {
  const manifest = loadManifest({ manifestPath: options.tasksPath });
  const profile = options.profile;
  const date = options.date ?? localDateString();
  const model = options.model ?? defaultModelFor(profile);
  const summary = prepareRun({
    profile,
    model,
    date,
    tasks: manifest.tasks,
    tasksPath: manifest.displayPath,
    harnessName: manifest.name,
    runDir: options.runDir,
    force: options.force,
    repoRoot: REPO_ROOT,
  });
  const lines = [];
  lines.push(`Run-dir готов: ${summary.runDirAbs}`);
  lines.push(`Профиль: ${profile}; модель: ${model}; дата: ${date}; задач: ${manifest.tasks.length} (${manifest.displayPath})`);
  if (summary.sources.length > 0) {
    lines.push(`Источники: ${summary.sources.map((source) => displayPath(source.dest)).join(', ')}`);
  }
  if (summary.seeds.length > 0) {
    lines.push(`Seed-деки: ${summary.seeds.map((seed) => displayPath(seed.dest)).join(', ')}`);
  }
  lines.push('Дальше: откройте отдельные сессии по runbook.md, заполните run.json, затем:');
  lines.push(`  node eval/run.mjs --profile ${profile} --run-dir "${options.runDir}" --date ${date} --out docs/eval/${date}-${profile}.md`);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function runScore(options) {
  const manifest = loadManifest({ manifestPath: options.tasksPath });
  const runDirAbs = resolve(process.cwd(), options.runDir);
  if (!isDir(runDirAbs)) throw new EvalError(`--run-dir не найден или не является каталогом: ${runDirAbs}`, 2);
  const runJsonPath = join(runDirAbs, 'run.json');
  let runJsonText;
  try {
    runJsonText = readFileSync(runJsonPath, 'utf8');
  } catch (error) {
    throw new EvalError(`не удалось прочитать run.json (${runJsonPath}): ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  if (runJsonText.charCodeAt(0) === 0xfeff) runJsonText = runJsonText.slice(1);
  let runJson;
  try {
    runJson = JSON.parse(runJsonText);
  } catch (error) {
    throw new EvalError(`run.json (${runJsonPath}) — невалидный JSON: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  if (!isObject(runJson) || !isObject(runJson.tasks)) {
    throw new EvalError(`run.json должен быть объектом с полем tasks: ${runJsonPath}`, 2);
  }

  const profile = options.profile;
  const date = options.date ?? (isValidDateString(runJson.date) ? runJson.date : localDateString());
  const model = typeof runJson.model === 'string' && runJson.model.trim() !== '' ? runJson.model.trim() : defaultModelFor(profile);

  // Baselines are read from the ORIGINAL seed in the repository before any CLI run.
  // A missing seed/locked baseline is a harness integrity error (exit 3).
  const baselines = new Map();
  for (const task of manifest.tasks) {
    if (task.update !== undefined) baselines.set(task.id, loadBaseline(task, { repoRoot: REPO_ROOT }));
  }

  const results = [];
  const diagnostics = {};
  for (const task of manifest.tasks) {
    const entry = isObject(runJson.tasks[task.id]) ? runJson.tasks[task.id] : null;
    const observed = await observeTask(task, {
      runDir: runDirAbs,
      runEntry: entry,
      repoRoot: REPO_ROOT,
      screenshots: options.screenshots,
    });
    results.push(evaluateTask(task, observed.observation, baselines.get(task.id) ?? null));
    if (observed.diagnostics.length > 0) diagnostics[task.id] = observed.diagnostics;
  }

  const report = buildReport({
    date,
    profile,
    model,
    harnessName: manifest.name,
    tasksPath: manifest.displayPath,
    runDir: options.runDir,
    tasks: manifest.tasks,
    results,
    diagnostics,
  });

  const outAbs = options.out !== null ? resolve(process.cwd(), options.out) : resolve(REPO_ROOT, 'docs', 'eval', `${date}-${profile}.md`);
  const jsonAbs = options.noJson ? null : `${outAbs.endsWith('.md') ? outAbs.slice(0, -3) : outAbs}.json`;
  try {
    mkdirSync(dirname(outAbs), { recursive: true });
    writeFileSync(outAbs, report.markdown, 'utf8');
    if (jsonAbs !== null) writeFileSync(jsonAbs, report.jsonText, 'utf8');
  } catch (error) {
    throw new InternalError(`не удалось записать отчёт: ${error instanceof Error ? error.message : String(error)}`);
  }

  const { passed, total } = report.json.summary;
  const failedIds = results.filter((result) => result.pass !== true).map((result) => result.id);
  process.stdout.write(`Оценка: ${passed}/${total} passed${failedIds.length > 0 ? `; failed: ${failedIds.join(', ')}` : ''}\n`);
  process.stdout.write(`Отчёт: ${displayPath(outAbs)}\n`);
  if (jsonAbs !== null) process.stdout.write(`JSON: ${displayPath(jsonAbs)}\n`);
  return passed === total ? 0 : 1;
}

/**
 * Runs the CLI and returns the process exit code (never throws).
 * @param {string[]} argv arguments without `node eval/run.mjs`
 */
export async function main(argv) {
  try {
    if (argv.includes('--help') || argv.includes('-h')) {
      process.stdout.write(`${HELP_TEXT}\n`);
      return 0;
    }
    const options = parseRunArgs(argv);
    if (options.mode === 'prepare') return await runPrepare(options);
    if (options.mode === 'run') return await runExecute(options);
    return await runScore(options);
  } catch (error) {
    if (error instanceof EvalError) {
      process.stderr.write(`eval: ${error.message}\n`);
      if (error.exitCode === 3) process.stderr.write('eval: внутренняя ошибка harness\n');
      else if (error.exitCode === 2) process.stderr.write('Подсказка: node eval/run.mjs --help\n');
      return error.exitCode;
    }
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`eval: внутренняя ошибка harness\n${message}\n`);
    return 3;
  }
}
