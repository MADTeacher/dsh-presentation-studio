/**
 * `--prepare`: creates an isolated run-dir for the T3.5 orchestrator:
 *   run.json, runbook.md (exact prompts, deterministic), decks/<seed-slug>/
 *   (copy of the update seed), sources/<source-file> (copy of the ingest source)
 *   and an empty decks/ for the topic decks the agent will create.
 *
 * The harness never calls a model or opens a session; it only prepares inputs.
 * `--force` on a non-empty run-dir overwrites only harness artefacts — foreign
 * files and decks are left untouched.
 */

import { copyFileSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { EvalError, InternalError, REPO_ROOT } from './tasks.mjs';

const SEED_EXCLUDES = new Set(['.git', 'build', 'export', 'thumbnails', 'node_modules', '.ingest', 'deck.json']);

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Recursive copy of a seed deck, skipping VCS/build/export artefacts. */
export function copySeedDir(src, dest) {
  mkdirSync(dest, { recursive: true });
  const entries = readdirSync(src, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (SEED_EXCLUDES.has(entry.name)) continue;
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) copySeedDir(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
  }
}

/**
 * Builds the deterministic `runbook.md` for a prepared run-dir.
 * No timestamps: inputs are profile/model/date/tasks/runDir and the manifest.
 *
 * @param {{
 *   profile: string, model: string, date: string, tasks: any[], prompts: Map<string,string>,
 *   tasksPath: string, harnessName: string, runDirAbs: string,
 *   sourcePlan: Map<string, {abs: string, dest: string}>,
 *   seedPlan: Map<string, {seedAbs: string, dest: string}>,
 * }} input
 */
export function buildRunbook(input) {
  const { profile, model, date, tasks, prompts, tasksPath, harnessName, runDirAbs, sourcePlan, seedPlan } = input;
  const reportBase = `docs/eval/${date}-${profile}`;
  const L = [];
  L.push(`# Eval runbook — ${profile} — ${date}`, '');
  L.push(`Это runbook оркестратора T3.5 для прогона \`${harnessName}\`: ${tasks.length} задач «тема/материал → дека».`);
  L.push('Harness не вызывает модель, не выбирает её и не создаёт сессии: он подготовил этот run-dir и оценит готовые деки. Сессии DSH запускает оркестратор.', '');
  L.push(`- Профиль: \`${profile}\``);
  L.push(`- Модель: \`${model}\``);
  L.push(`- Дата прогона: \`${date}\``);
  L.push(`- Run-dir: \`${runDirAbs}\``);
  L.push(`- Набор задач: \`${tasksPath}\``);
  L.push(`- Отчёт по умолчанию: \`${reportBase}.md\` (JSON рядом: \`${reportBase}.json\`)`, '');

  L.push('## Как запускать сессии (для оркестратора)', '');
  L.push('1. Для каждой задачи — отдельная свежая сессия DSH на облачной модели `deepseek-flash` с чистым контекстом (не в сессии разработки). `decksRoot` плагина Presentation Studio указывает на `' + runDirAbs + '/decks` (либо зафиксируйте фактические пути дек в `run.json`).');
  L.push('2. Вставьте агенту ровно текст из блока «Промпт» нужной задачи — целиком и без изменений. Остальной runbook агенту не показывайте: формальные критерии и служебные детали — только для оркестратора.');
  L.push('3. Напоминание агенту (добавьте перед промптом): «Работай только через инструменты Presentation Studio. Не читай каталоги `fixtures/eval` и `eval/` и не запускай harness — это служебные файлы оценки, а не материалы задачи.»');
  L.push('4. Topic-задачи: агент создаёт деку через `deck_create` со slug из промпта (папка `decks/<slug>`). Ingest-задача: источник уже лежит в `sources/`, абсолютный путь подставлен в промпт; деку агент создаёт сам. Update-задача: seed-дека уже лежит в `decks/sorting-basics` — агент открывает её через `deck_manifest` и дополняет.');
  L.push('5. Сессии можно вести параллельно в пределах лимита, но контекст задач не смешивать. Если несколько задач пришлось вести в одной сессии — запишите это в `run.json.tasks.<id>.notes` как отклонение от протокола.');
  L.push('6. Если агент создал деку не в `decks/<slug>`, исправьте `deck` в `run.json` (путь относительно run-dir или абсолютный).', '');

  L.push('## Задачи и точные промпты', '');
  L.push('> Агенту передаётся только блок «Промпт» соответствующего раздела (плюс напоминание из п. 3).', '');
  tasks.forEach((task, index) => {
    L.push(`### ${index + 1}. \`${task.id}\` — \`${task.slug}\` (${task.scenario})`, '');
    if (task.scenario === 'update') {
      const seed = seedPlan.get(task.id);
      L.push(`- Дека: \`decks/${task.slug}\` — seed уже подготовлен: \`${seed ? seed.dest : ''}\` (slug \`${task.slug}\`)`);
      L.push('- Сессия: отдельная свежая сессия DSH; модель — как указано в шапке runbook.');
    } else if (task.scenario === 'ingest') {
      const source = sourcePlan.get(task.id);
      L.push(`- Дека: \`decks/${task.slug}\` (создаёт агент; slug \`${task.slug}\`)`);
      L.push(`- Источник: \`${source ? source.dest : ''}\` — абсолютный путь уже подставлен в промпт`);
      L.push('- Сессия: отдельная свежая сессия DSH; модель — как указано в шапке runbook.');
    } else {
      L.push(`- Дека: \`decks/${task.slug}\` (создаёт агент; slug \`${task.slug}\`)`);
      L.push('- Сессия: отдельная свежая сессия DSH; модель — как указано в шапке runbook.');
    }
    L.push(`- Проверка после сессии: \`node eval/run.mjs --profile ${profile} --run-dir "${runDirAbs}" --date ${date}\``, '');
    L.push('Промпт (вставить целиком):', '');
    L.push('```text');
    L.push(prompts.get(task.id));
    L.push('```', '');
  });

  L.push('## После сессий: заполнить run.json', '');
  L.push(`\`run.json\` лежит в \`${join(runDirAbs, 'run.json')}\`. Для каждой задачи заполните \`session\` (id или метка сессии) и \`notes\` (отклонения; пустая строка, если их нет), при необходимости поправьте \`deck\`:`, '');
  L.push('```json');
  const runPreview = { version: 1, profile, model, date, tasks: {} };
  for (const task of tasks) runPreview.tasks[task.id] = { deck: `decks/${task.slug}`, session: '<session-id>', notes: '' };
  L.push(JSON.stringify(runPreview, null, 2));
  L.push('```', '');
  L.push('`deck` — путь относительно run-dir (или абсолютный). `session` и `notes` заполняет оркестратор вручную; harness их не оценивает.', '');

  L.push('## Оценка', '');
  L.push('```powershell');
  L.push(`node eval/run.mjs --profile ${profile} --run-dir "${runDirAbs}" --date ${date} --out ${reportBase}.md`);
  L.push('```', '');
  L.push('- `--screenshots` дополнительно отрендерит PNG 1280×720 каждого слайда в `' + runDirAbs + '/screenshots/<taskId>/<NN>-<slideId>.png` и добавит критерий `screenshots` в отчёт (для eval-дек — по желанию; для реальной деки №2 используйте `eval/screenshots.mjs`).');
  L.push('- `--no-json` отключает JSON-файл рядом с отчётом.');
  L.push('- Коды выхода: `0` — все задачи прошли формальные критерии; `1` — оценка выполнена и есть fail (отчёт и JSON всё равно пишутся); `2` — неверные аргументы/манифест/run.json; `3` — внутренняя ошибка harness.');
  L.push(`- Отчёт: \`${reportBase}.md\`, JSON: \`${reportBase}.json\`. Закоммитьте оба и разберите каждый fail: дефект навыка/инструмента/модели/задачи → fix-задача или записанное ограничение.`);
  L.push('- Если в корне уже доступен скрипт `eval` (T3.3), ту же команду можно запускать как `npm run eval -- --profile ' + profile + ' --run-dir ...`; до этого — `node eval/run.mjs ...`.', '');

  L.push('## Формальные критерии (для оркестратора; агенту не показывать)', '');
  L.push('| Задача | Слайды | Обязательные раскладки (мин.) | Контент (мин.) | Заметки | Free | Экспорт |');
  L.push('|---|---:|---|---|---:|---:|---|');
  for (const task of tasks) {
    const layouts = Object.entries(task.layouts ?? {}).map(([id, min]) => `${id} ${min}`).join(', ');
    const content = Object.entries(task.content ?? {}).map(([kind, min]) => `${kind} ${min}`).join(', ') || '—';
    L.push(`| \`${task.id}\` | ${task.slides.min}–${task.slides.max} | ${layouts} | ${content} | ${task.notesMin} | ${task.maxFreeSlides ?? 0} | ${task.export.join('+')} |`);
  }
  L.push('');
  L.push('Общие проверки для каждой задачи: запись в `run.json` и наличие деки (`deck.yaml`, `slides/`); число слайдов в диапазоне; `lint` — exit 0 и 0 ошибок (warnings ≤ `maxLintWarnings`); минимумы раскладок; `free` ≤ `maxFreeSlides`; минимумы контента; заметки ≥ `notesMin`; экспорт: exit 0, файлы HTML/PDF непустые, PDF pages = число слайдов. Дополнительно:');
  L.push('');
  for (const task of tasks) {
    if (task.scenario === 'ingest') {
      const cfg = task.ingest;
      L.push(`- \`${task.id}\`: в \`<deck>/build/ingest/**\` должен быть валидный \`sections.json\` (format 1, ≥ ${cfg.minSections} секций, \`chars === text.length\`) и хотя бы один \`outline.md\` (≥ ${cfg.outlineMinChars} символов), содержащий ≥ ${cfg.minSectionTitlesInOutline} заголовков секций из \`sections.json\` и ≥ ${cfg.minLayoutIdsInOutline} различных id раскладок.`);
    }
    if (task.scenario === 'update') {
      const cfg = task.update;
      L.push(`- \`${task.id}\`: все \`preserveSlideIds\` (${cfg.preserveSlideIds.join(', ')}) на месте; закреплённый элемент \`${cfg.lockedElementId}\` из оригинального seed присутствует байт-в-байт; добавлены раскладки ${Object.entries(cfg.addedLayouts).map(([layout, min]) => `\`${layout}\` ≥ ${min}`).join(', ')}.`);
    }
  }
  L.push('- При `--screenshots`: PNG 1280×720 для каждого слайда существуют и непусты.');
  L.push('');
  L.push('Harness не оценивает визуальное качество, дидактику, фактическую точность и язык — это второй эшелон (vision-ревьюер T3.5, `docs/reports/stage-3.md`). Подробности о критериях, exit-кодах и схеме run-dir — в `eval/README.md`.', '');

  L.push('## Чек-лист T3.5 (кратко)', '');
  L.push('- [ ] Отдельные свежие сессии DSH на облачной модели для всех 7 задач; `session`/`notes` заполнены в `run.json`.');
  L.push(`- [ ] \`--score\` выполнен; \`${reportBase}.md\` и \`${reportBase}.json\` созданы и закоммичены (даже при exit 1); цель — 7/7 формально, каждый fail разобран.`);
  L.push('- [ ] Реальная дека №2 по `eval/T3.5-runbook.md`: 30–40 слайдов, lint 0/0, HTML+PDF, скриншоты всех слайдов 1280×720, vision-ревьюер, находки — в `docs/reports/stage-3.md`.');
  L.push('- [ ] T3.5 не потребовал правок кода; если потребовал — это находка, а не тихая правка.');
  L.push('');
  return L.join('\n');
}

/**
 * Prepares a run-dir. Returns a summary for the CLI; throws `EvalError` (2) on
 * arguments/non-empty run-dir without `--force` and `InternalError` (3) when a
 * source or seed referenced by the manifest is missing (nothing is written in
 * that case — all inputs are checked before the first write).
 *
 * @param {{
 *   profile: 'cloud'|'local', model: string, date: string, tasks: any[],
 *   tasksPath: string, harnessName: string, runDir: string, force?: boolean, repoRoot?: string,
 * }} options
 */
export function prepareRun(options) {
  const { profile, model, date, tasks, tasksPath, harnessName, runDir, force = false } = options;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  if (typeof runDir !== 'string' || runDir.trim() === '') throw new EvalError('--run-dir обязателен', 2);
  const runDirAbs = resolve(process.cwd(), runDir);

  let exists = false;
  try {
    const stats = statSync(runDirAbs);
    exists = true;
    if (!stats.isDirectory()) throw new EvalError(`--run-dir не является каталогом: ${runDirAbs}`, 2);
  } catch (error) {
    if (error instanceof EvalError) throw error;
    exists = false;
  }
  if (exists) {
    let entries;
    try {
      entries = readdirSync(runDirAbs);
    } catch (error) {
      throw new EvalError(`не удалось прочитать run-dir ${runDirAbs}: ${error instanceof Error ? error.message : String(error)}`, 2);
    }
    if (entries.length > 0 && !force) {
      throw new EvalError(
        `run-dir не пуст: ${runDirAbs}. Для нового прогона укажите новый каталог; перезаписать артефакты harness можно с --force (чужие файлы и деки не удаляются).`,
        2,
      );
    }
  }

  // Validate all referenced inputs BEFORE writing anything.
  const sourcePlan = new Map();
  for (const task of tasks) {
    if (task.scenario !== 'ingest' || !task.source) continue;
    const srcAbs = isAbsolute(task.source.path) ? task.source.path : resolve(repoRoot, task.source.path);
    if (!isFile(srcAbs)) throw new InternalError(`источник ingest-задачи ${task.id} не найден: ${srcAbs}`);
    sourcePlan.set(task.id, { abs: srcAbs, dest: join(runDirAbs, 'sources', basename(srcAbs)) });
  }
  const seedPlan = new Map();
  for (const task of tasks) {
    if (task.scenario !== 'update' || !task.seed) continue;
    const seedAbs = isAbsolute(task.seed) ? task.seed : resolve(repoRoot, task.seed);
    if (!isDir(seedAbs)) throw new InternalError(`seed-дека для ${task.id} не найдена: ${seedAbs}`);
    seedPlan.set(task.id, { seedAbs, dest: join(runDirAbs, 'decks', task.slug) });
  }

  // Writes: only harness artefacts.
  mkdirSync(runDirAbs, { recursive: true });
  mkdirSync(join(runDirAbs, 'decks'), { recursive: true });
  for (const source of sourcePlan.values()) {
    mkdirSync(dirname(source.dest), { recursive: true });
    copyFileSync(source.abs, source.dest);
  }
  for (const seed of seedPlan.values()) {
    rmSync(seed.dest, { recursive: true, force: true });
    copySeedDir(seed.seedAbs, seed.dest);
  }

  const runTasks = {};
  for (const task of tasks) runTasks[task.id] = { deck: `decks/${task.slug}`, session: null, notes: '' };
  const runJson = { version: 1, profile, model, date, tasks: runTasks };
  const runJsonText = `${JSON.stringify(runJson, null, 2)}\n`;
  writeFileSync(join(runDirAbs, 'run.json'), runJsonText, 'utf8');

  const prompts = new Map();
  for (const task of tasks) {
    let prompt = task.prompt;
    if (task.scenario === 'ingest') {
      const source = sourcePlan.get(task.id);
      if (source !== undefined) prompt = prompt.replaceAll('{{sourcePath}}', source.dest);
    }
    prompts.set(task.id, prompt);
  }
  const runbook = buildRunbook({ profile, model, date, tasks, prompts, tasksPath, harnessName, runDirAbs, sourcePlan, seedPlan });
  writeFileSync(join(runDirAbs, 'runbook.md'), runbook, 'utf8');

  return {
    runDirAbs,
    runJson,
    runJsonText,
    runbook,
    prompts,
    sources: [...sourcePlan.values()],
    seeds: [...seedPlan.values()],
  };
}
