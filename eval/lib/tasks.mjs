/**
 * Eval task manifest (eval-v1): constants, schema validation, prompt checks and
 * pure helpers. Node built-ins only — the harness must run with plain `node`
 * (no loader, no tsx, no dependencies).
 *
 * `LAYOUT_IDS` mirrors `@prs/core`'s catalog (T1.2) so the harness can validate
 * manifests without importing TypeScript; `packages/verify/src/eval/tasks.test.ts`
 * asserts that this list equals `LAYOUT_IDS` from `@prs/core`.
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Repository root (the directory that contains `eval/`, `fixtures/`, `packages/`). */
export const REPO_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

/** Layout catalog ids in SPEC §5 order (must equal `LAYOUT_IDS` from `@prs/core`). */
export const LAYOUT_IDS = Object.freeze([
  'title',
  'section',
  'bullets',
  'two-col',
  'code-walk',
  'code-full',
  'image-focus',
  'image-side',
  'table',
  'comparison',
  'steps',
  'diagram',
  'quote',
  'summary',
  'free',
]);

/** Content keys supported by the `content` criterion. */
export const CONTENT_KINDS = Object.freeze(['code', 'table', 'diagram', 'image', 'math', 'quote', 'fragments']);

export const SCENARIOS = Object.freeze(['topic', 'ingest', 'update']);
export const EXPORT_TARGETS = Object.freeze(['html', 'pdf']);

export const DEFAULT_MANIFEST = 'fixtures/eval/tasks.v1.json';
export const DEFAULT_MODEL_BY_PROFILE = Object.freeze({ cloud: 'deepseek-flash', local: 'local' });

/** Words that make a content requirement understandable in a Russian prompt. */
export const CONTENT_PROMPT_KEYWORDS = Object.freeze({
  code: ['код', 'code', 'листинг'],
  table: ['таблиц', 'table'],
  diagram: ['схем', 'диаграмм', 'mermaid'],
  image: ['изображен', 'картин', 'рисун', 'image'],
  math: ['формул', 'math', 'katex'],
  quote: ['цитат', 'quote'],
  fragments: ['фрагмент', 'шаг', 'fragment'],
});

/** CLI/usage errors (exit 2) and internal harness errors (exit 3). */
export class EvalError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'EvalError';
    this.exitCode = exitCode;
  }
}

export class InternalError extends EvalError {
  constructor(message) {
    super(message, 3);
    this.name = 'InternalError';
  }
}

const KEBAB_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ELEMENT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInt(value) {
  return typeof value === 'number' && Number.isInteger(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** `YYYY-MM-DD` that names a real calendar date (UTC arithmetic). */
export function isValidDateString(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** Local date as `YYYY-MM-DD` (the `--prepare`/`--score` default). */
export function localDateString(now = new Date()) {
  const year = String(now.getFullYear()).padStart(4, '0');
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function defaultModelFor(profile) {
  return DEFAULT_MODEL_BY_PROFILE[profile] ?? DEFAULT_MODEL_BY_PROFILE.cloud;
}

/**
 * Problems of a task prompt, as required by the manifest contract (T3.4 §1):
 * ≥ 150 chars, names the slug, the slide range, every required layout, the
 * `lint 0 errors / 0 warnings` requirement, HTML + PDF, notes count, every
 * content key and the `free` prohibition when `maxFreeSlides` is 0.
 * The prompt must stay a natural task statement: no internal criterion names,
 * no `data-id` hints for `update`, no placeholders other than `{{sourcePath}}`.
 *
 * @param {Record<string, any>} task
 * @returns {string[]}
 */
export function promptProblems(task) {
  const problems = [];
  if (!isPlainObject(task)) return ['задача должна быть объектом'];
  const prompt = task.prompt;
  if (typeof prompt !== 'string') return ['prompt должен быть строкой'];
  const lower = prompt.toLowerCase();

  if (prompt.length < 150) problems.push(`prompt короче 150 символов (${prompt.length})`);

  // Placeholders: only {{sourcePath}}, and only for the ingest scenario.
  const placeholders = [...prompt.matchAll(/\{\{([^{}]*)\}\}/g)].map((match) => match[1]);
  const badPlaceholders = placeholders.filter((name) => name !== 'sourcePath');
  if (badPlaceholders.length > 0) problems.push(`неизвестные плейсхолдеры в prompt: ${badPlaceholders.map((name) => `{{${name}}}`).join(', ')}`);
  if (task.scenario === 'ingest') {
    if (!prompt.includes('{{sourcePath}}')) problems.push('prompt ingest-задачи должен содержать {{sourcePath}}');
  } else if (prompt.includes('{{sourcePath}}')) {
    problems.push('{{sourcePath}} допустим только в ingest-задаче');
  }

  if (typeof task.slug === 'string' && !prompt.includes(task.slug)) problems.push(`prompt не содержит slug «${task.slug}»`);

  // Slide range, e.g. "10–12 слайдов" (also accepts a hyphen or em dash).
  const slides = isPlainObject(task.slides) ? task.slides : {};
  if (isInt(slides.min) && isInt(slides.max)) {
    if (!prompt.includes(String(slides.min)) || !prompt.includes(String(slides.max))) {
      problems.push(`prompt не содержит диапазон слайдов ${slides.min}–${slides.max}`);
    } else if (!new RegExp(`${slides.min}\\s*[–—-]\\s*${slides.max}\\s*слайд`).test(prompt)) {
      problems.push(`prompt не содержит диапазон слайдов ${slides.min}–${slides.max} в виде «${slides.min}–${slides.max} слайдов»`);
    }
  }

  // Every required layout id must be named (for update: inherited + added ones).
  if (isPlainObject(task.layouts)) {
    for (const layout of Object.keys(task.layouts)) {
      if (!prompt.includes(layout)) problems.push(`prompt не называет обязательную раскладку «${layout}»`);
    }
  }

  // Lint requirement.
  if (!lower.includes('lint')) problems.push('prompt не содержит требование lint');
  if (!prompt.includes('0 ошибок')) problems.push('prompt не содержит «0 ошибок»');
  if (!prompt.includes('0 предупреждений')) problems.push('prompt не содержит «0 предупреждений»');

  // Export targets.
  if (!prompt.includes('HTML')) problems.push('prompt не содержит требование экспорта в HTML');
  if (!prompt.includes('PDF')) problems.push('prompt не содержит требование экспорта в PDF');

  // Notes count.
  const notesMin = isInt(task.notesMin) ? task.notesMin : 0;
  if (notesMin > 0) {
    const notesRe = new RegExp(`не менее\\s+${notesMin}\\s+[^.;\\n]{0,25}замет`, 'i');
    if (!notesRe.test(prompt)) problems.push(`prompt не содержит требование заметок «не менее ${notesMin} …замет…»`);
  }

  // Every content requirement must be understandable in plain words.
  if (isPlainObject(task.content)) {
    for (const [kind, min] of Object.entries(task.content)) {
      if (!isInt(min) || min <= 0) continue;
      const keywords = CONTENT_PROMPT_KEYWORDS[kind];
      if (keywords === undefined) {
        problems.push(`prompt: неизвестный ключ content «${kind}»`);
        continue;
      }
      const contentRe = new RegExp(`не менее\\s+${min}\\s+[^.;\\n]{0,40}?(?:${keywords.join('|')})`, 'i');
      if (!contentRe.test(prompt)) {
        problems.push(`prompt не содержит понятное требование по content.${kind}: «не менее ${min} …${keywords[0]}…»`);
      }
    }
  }

  // `free` prohibition for fresh topics (maxFreeSlides = 0).
  const maxFreeSlides = isInt(task.maxFreeSlides) ? task.maxFreeSlides : 0;
  if (maxFreeSlides === 0) {
    if (!lower.includes('free')) problems.push('prompt не упоминает запрет раскладки free');
    else if (!/не использ|не примен|запрещ|без\s+(?:раскладки\s+)?free/.test(lower)) {
      problems.push('prompt не содержит запрет «не используй раскладку free»');
    }
  }

  // Scenario-specific prompt requirements.
  if (task.scenario === 'ingest') {
    for (const tool of ['ingest_prepare', 'ingest_read', 'outline_write']) {
      if (!prompt.includes(tool)) problems.push(`prompt ingest-задачи не называет инструмент ${tool}`);
    }
    if (!/заголовк/i.test(prompt)) problems.push('prompt ingest-задачи не требует опираться на заголовки исходника');
    if (!/по одному разделу на слайд/i.test(prompt)) problems.push('prompt ingest-задачи не требует по одному разделу outline на слайд');
  }
  if (task.scenario === 'update') {
    if (!lower.includes('locked')) problems.push('prompt update-задачи не упоминает закреплённый (locked) элемент');
    if (!prompt.includes('deck_manifest')) problems.push('prompt update-задачи не предлагает открыть деку через deck_manifest');
  }

  // Do not leak internal harness names, scores or exact markup hints to the agent.
  if (/fixtures\/eval|eval\/run|runbook|критери|балл/i.test(prompt)) {
    problems.push('prompt раскрывает внутренние имена harness/критериев/баллов');
  }
  if (/data-id|data-locked|data-slot|pinned-note/.test(prompt)) {
    problems.push('prompt не должен подсказывать точные data-id/HTML-атрибуты');
  }

  return problems;
}

/**
 * Validates a parsed manifest object. Returns a list of problems (empty = valid).
 * Pure: no filesystem access (existence of source/seed files is checked by
 * `--prepare` and by the update baseline loader, exit 3 — harness integrity).
 *
 * @param {unknown} data
 * @returns {string[]}
 */
export function validateManifest(data) {
  const problems = [];
  if (!isPlainObject(data)) return ['манифест должен быть JSON-объектом'];
  if (data.version !== 1) problems.push('version должен быть целым числом 1');
  if (!isNonEmptyString(data.name)) problems.push('name должен быть непустой строкой');
  if (!Array.isArray(data.tasks) || data.tasks.length === 0) {
    problems.push('tasks должен быть непустым массивом');
    return problems;
  }

  const seenIds = new Set();
  const seenSlugs = new Set();

  data.tasks.forEach((task, index) => {
    const label = isPlainObject(task) && typeof task.id === 'string' ? `tasks[${index}] (${task.id})` : `tasks[${index}]`;
    if (!isPlainObject(task)) {
      problems.push(`${label}: задача должна быть объектом`);
      return;
    }
    // Identity.
    if (typeof task.id !== 'string' || !KEBAB_RE.test(task.id)) problems.push(`${label}: id должен быть kebab-case`);
    if (typeof task.slug !== 'string' || !KEBAB_RE.test(task.slug)) problems.push(`${label}: slug должен быть kebab-case`);
    if (typeof task.id === 'string') {
      if (seenIds.has(task.id)) problems.push(`${label}: id «${task.id}» повторяется`);
      seenIds.add(task.id);
    }
    if (typeof task.slug === 'string') {
      if (seenSlugs.has(task.slug)) problems.push(`${label}: slug «${task.slug}» повторяется`);
      seenSlugs.add(task.slug);
    }
    if (typeof task.id === 'string' && typeof task.slug === 'string' && task.id !== task.slug && seenSlugs.has(task.id)) {
      problems.push(`${label}: id «${task.id}» совпадает с slug другой задачи`);
    }
    if (!SCENARIOS.includes(task.scenario)) problems.push(`${label}: scenario должен быть одним из ${SCENARIOS.join('|')}`);
    if (!isNonEmptyString(task.title)) problems.push(`${label}: title должен быть непустой строкой`);

    // Slides.
    const slides = task.slides;
    let slidesValid = false;
    if (!isPlainObject(slides) || !isInt(slides.min) || !isInt(slides.max)) {
      problems.push(`${label}: slides должен быть объектом {min, max} с целыми числами`);
    } else if (slides.min < 1 || slides.min > slides.max) {
      problems.push(`${label}: slides требует 1 ≤ min ≤ max (получено ${slides.min}–${slides.max})`);
    } else {
      slidesValid = true;
    }

    // Layouts: {layoutId: minCount}, only catalog ids, integer ≥ 1; sum ≤ max.
    let layoutMinSum = 0;
    if (task.layouts !== undefined || task.scenario === 'topic') {
      if (!isPlainObject(task.layouts)) {
        problems.push(`${label}: layouts должен быть объектом {layoutId: minCount}`);
      } else {
        for (const [layout, min] of Object.entries(task.layouts)) {
          if (!LAYOUT_IDS.includes(layout)) problems.push(`${label}: неизвестная раскладка «${layout}» в layouts (допустимы: ${LAYOUT_IDS.join(', ')})`);
          if (!isInt(min) || min < 1) problems.push(`${label}: layouts.${layout} должен быть целым числом ≥ 1`);
          else layoutMinSum += min;
        }
        if (slidesValid && layoutMinSum > slides.max) {
          problems.push(`${label}: сумма минимумов layouts (${layoutMinSum}) больше max слайдов (${slides.max})`);
        }
      }
    } else if (!isPlainObject(task.layouts)) {
      problems.push(`${label}: layouts должен быть объектом {layoutId: minCount}`);
    }

    // Content: only known keys, integers ≥ 0, fragments ≤ 20.
    if (task.content !== undefined) {
      if (!isPlainObject(task.content)) {
        problems.push(`${label}: content должен быть объектом`);
      } else {
        for (const [kind, min] of Object.entries(task.content)) {
          if (!CONTENT_KINDS.includes(kind)) {
            problems.push(`${label}: неизвестный ключ content «${kind}» (допустимы: ${CONTENT_KINDS.join(', ')})`);
          } else if (!isInt(min) || min < 0) {
            problems.push(`${label}: content.${kind} должен быть целым числом ≥ 0`);
          }
        }
        if (isInt(task.content.fragments) && task.content.fragments > 20) {
          problems.push(`${label}: content.fragments не может превышать 20 (получено ${task.content.fragments})`);
        }
      }
    }

    // Notes / free / warnings bounds.
    const notesMin = task.notesMin ?? 0;
    if (!isInt(notesMin) || notesMin < 0) problems.push(`${label}: notesMin должен быть целым числом ≥ 0`);
    else if (slidesValid && notesMin > slides.max) problems.push(`${label}: notesMin (${notesMin}) больше max слайдов (${slides.max})`);
    const maxFreeSlides = task.maxFreeSlides ?? 0;
    if (!isInt(maxFreeSlides) || maxFreeSlides < 0) problems.push(`${label}: maxFreeSlides должен быть целым числом ≥ 0`);
    else if (slidesValid && maxFreeSlides > slides.max) problems.push(`${label}: maxFreeSlides (${maxFreeSlides}) больше max слайдов (${slides.max})`);
    const maxLintWarnings = task.maxLintWarnings ?? 0;
    if (!isInt(maxLintWarnings) || maxLintWarnings < 0) problems.push(`${label}: maxLintWarnings должен быть целым числом ≥ 0`);

    // Export.
    if (!Array.isArray(task.export) || task.export.length === 0) {
      problems.push(`${label}: export должен быть непустым массивом (html, pdf)`);
    } else {
      const seen = new Set();
      for (const target of task.export) {
        if (!EXPORT_TARGETS.includes(target)) problems.push(`${label}: неизвестная цель экспорта «${String(target)}» (допустимы: html, pdf)`);
        if (seen.has(target)) problems.push(`${label}: цель экспорта «${String(target)}» указана дважды`);
        seen.add(target);
      }
    }

    // Scenario-specific fields.
    if (task.scenario === 'ingest') {
      if (!isPlainObject(task.source) || task.source.kind !== 'md' || !isNonEmptyString(task.source.path)) {
        problems.push(`${label}: ingest-задача требует source = {kind: "md", path: "…"}`);
      }
      if (!isPlainObject(task.ingest)) {
        problems.push(`${label}: ingest-задача требует объект ingest`);
      } else {
        for (const key of ['minSections', 'outlineMinChars', 'minSectionTitlesInOutline', 'minLayoutIdsInOutline']) {
          if (!isInt(task.ingest[key]) || task.ingest[key] < 1) problems.push(`${label}: ingest.${key} должен быть целым числом ≥ 1`);
        }
        if (isInt(task.ingest.minSectionTitlesInOutline) && isInt(task.ingest.minSections) && task.ingest.minSectionTitlesInOutline > task.ingest.minSections) {
          problems.push(`${label}: ingest.minSectionTitlesInOutline не может быть больше ingest.minSections`);
        }
        if (isInt(task.ingest.minLayoutIdsInOutline) && task.ingest.minLayoutIdsInOutline > LAYOUT_IDS.length) {
          problems.push(`${label}: ingest.minLayoutIdsInOutline не может превышать число раскладок (${LAYOUT_IDS.length})`);
        }
      }
    } else if (task.source !== undefined || task.ingest !== undefined) {
      problems.push(`${label}: поля source/ingest допустимы только для scenario «ingest»`);
    }

    if (task.scenario === 'update') {
      if (!isNonEmptyString(task.seed)) problems.push(`${label}: update-задача требует seed (путь к seed-деке)`);
      if (!isPlainObject(task.update)) {
        problems.push(`${label}: update-задача требует объект update`);
      } else {
        const preserve = task.update.preserveSlideIds;
        if (!Array.isArray(preserve) || preserve.length === 0) {
          problems.push(`${label}: update.preserveSlideIds должен быть непустым массивом id`);
        } else {
          const seen = new Set();
          for (const id of preserve) {
            if (typeof id !== 'string' || !ELEMENT_ID_RE.test(id)) problems.push(`${label}: update.preserveSlideIds содержит некорректный id ${JSON.stringify(id)}`);
            if (seen.has(id)) problems.push(`${label}: update.preserveSlideIds содержит повтор id «${String(id)}»`);
            seen.add(id);
          }
        }
        if (typeof task.update.lockedElementId !== 'string' || !ELEMENT_ID_RE.test(task.update.lockedElementId)) {
          problems.push(`${label}: update.lockedElementId должен быть корректным data-id`);
        }
        const added = task.update.addedLayouts;
        if (!isPlainObject(added) || Object.keys(added).length === 0) {
          problems.push(`${label}: update.addedLayouts должен быть непустым объектом {layoutId: minCount}`);
        } else {
          for (const [layout, min] of Object.entries(added)) {
            if (!LAYOUT_IDS.includes(layout)) problems.push(`${label}: неизвестная раскладка «${layout}» в update.addedLayouts`);
            if (!isInt(min) || min < 1) problems.push(`${label}: update.addedLayouts.${layout} должен быть целым числом ≥ 1`);
            if (isPlainObject(task.layouts) && !(layout in task.layouts)) {
              problems.push(`${label}: update.addedLayouts.${layout} отсутствует в task.layouts`);
            }
          }
        }
      }
    } else if (task.seed !== undefined || task.update !== undefined) {
      problems.push(`${label}: поля seed/update допустимы только для scenario «update»`);
    }

    // Prompt: content requirements.
    for (const problem of promptProblems(task)) problems.push(`${label}: ${problem}`);
  });

  for (const id of seenIds) {
    if (seenSlugs.has(id) && !data.tasks.some((task) => isPlainObject(task) && task.id === id && task.slug === id)) {
      problems.push(`id «${id}» совпадает со slug другой задачи`);
    }
  }

  return problems;
}

/** Applies defaults (`notesMin`, `maxFreeSlides`, `maxLintWarnings`, `content`, `layouts`) without mutating the input. */
export function normalizeTask(task) {
  return {
    ...task,
    layouts: task.layouts ?? {},
    content: task.content ?? {},
    notesMin: task.notesMin ?? 0,
    maxFreeSlides: task.maxFreeSlides ?? 0,
    maxLintWarnings: task.maxLintWarnings ?? 0,
    export: [...task.export],
  };
}

/**
 * Loads and validates a manifest. Default manifest is
 * `<repoRoot>/fixtures/eval/tasks.v1.json`; an explicit `manifestPath` is
 * resolved from `process.cwd()` (absolute paths are used as is).
 *
 * @param {{manifestPath?: string|null, repoRoot?: string}} [options]
 */
export function loadManifest(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const explicit = options.manifestPath ?? null;
  const abs = explicit !== null ? resolve(process.cwd(), explicit) : join(repoRoot, DEFAULT_MANIFEST);
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (error) {
    throw new EvalError(`не удалось прочитать манифест задач ${abs}: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let data;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new EvalError(`манифест задач ${abs} — невалидный JSON: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  const problems = validateManifest(data);
  if (problems.length > 0) {
    throw new EvalError(`невалидный манифест задач ${abs}:\n- ${problems.join('\n- ')}`, 2);
  }
  const rel = relative(repoRoot, abs);
  const insideRepo = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  const displayPath = insideRepo ? rel.split(sep).join('/') : (explicit !== null ? explicit : abs);
  return {
    version: data.version,
    name: data.name,
    tasks: data.tasks.map(normalizeTask),
    path: abs,
    displayPath,
    raw: data,
  };
}

/**
 * Extracts the locked baseline element from a slide source: a single-line
 * `<p … data-id="<elementId>" …>…</p>` that also carries `data-locked="true"`.
 * Returns the exact bytes of that line slice or `null`. Never normalizes
 * whitespace/quotes — the baseline is compared byte-for-byte.
 *
 * @param {string} text
 * @param {string} elementId
 * @returns {string|null}
 */
export function extractLockedHtml(text, elementId) {
  if (typeof text !== 'string' || typeof elementId !== 'string' || !ELEMENT_ID_RE.test(elementId)) return null;
  const re = new RegExp(`<p\\b[^>\\r\\n]*\\bdata-id="${elementId}"[^>\\r\\n]*>[^\\r\\n]*?<\\/p>`, 'g');
  const matches = text.match(re);
  if (matches === null) return null;
  const locked = matches.filter((match) => /\bdata-locked="true"/.test(match));
  return locked.length > 0 ? locked[0] : null;
}
