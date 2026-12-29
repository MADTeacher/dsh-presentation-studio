/**
 * Pure evaluation of one task: `evaluateTask(task, observation, baseline)`.
 *
 * No filesystem, no CLI, no Chromium: the observation is produced by
 * `observe.mjs` (or hand-built in tests) and everything here is deterministic.
 * Each check is `{id, ok, expected, actual, details?}`; `pass` is exactly
 * `checks.every(ok)`; `failures` lists `{id, message}` for every failed check.
 *
 * Observation shape (see `eval/README.md`):
 *   {
 *     runEntry: boolean, runDeck: string|null,
 *     deckDirExists, deckYamlExists, slidesDirExists: boolean,
 *     lint: { exit: number|null, parseOk: boolean, issues: Issue[], stdout?, stderr? },
 *     build: { exit: number|null, stdout?, stderr? },
 *     manifest: DeckManifest|null,
 *     sources: [{file, text}],
 *     staticHtml: { [slideId]: string },
 *     export: { exit: number|null, targets: string[],
 *               html: {exists, bytes, path}, pdf: {exists, bytes, pages, path} },
 *     ingest: { buildIngestDirExists: boolean,
 *               sectionsFiles: [{path, data, error}], outlineFiles: [{path, text}] },
 *     screenshots: { dir: string, shots: [{slideId, path, exists, bytes}] } | null
 *   }
 */

import { CONTENT_KINDS, LAYOUT_IDS } from './tasks.mjs';

const KATEX_RE = /class="katex"/g;
// Theme CSS in build/slides/*.static.html mentions `<pre>` in comments; only the
// slide body can contain a code block. Strip comments and <style>/<script> first.
const NON_CONTENT_RE = /<!--[\s\S]*?-->|<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const PRE_BLOCK_RE = /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi;
const CODE_TAG_RE = /<code\b([^>]*)>/gi;
const CLASS_ATTR_RE = /\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A manifest that can be used for structural checks. */
function usableManifest(observation) {
  const manifest = observation?.manifest;
  if (!isObject(manifest)) return null;
  if (!Array.isArray(manifest.slides_detail) || typeof manifest.slides !== 'number') return null;
  return manifest;
}

/** Full layout counts over the catalog (plus any unknown layout ids). */
function countLayouts(slidesDetail) {
  const counts = {};
  for (const id of LAYOUT_IDS) counts[id] = 0;
  for (const slide of slidesDetail) {
    if (isObject(slide) && typeof slide.layout === 'string') {
      counts[slide.layout] = (counts[slide.layout] ?? 0) + 1;
    }
  }
  return counts;
}

/**
 * True when static slide HTML contains a code block: a `<pre>` element wrapping
 * a `<code>` whose class has a non-empty `language-…` token (the same marker
 * lint L011 uses). Inline `<code>` outside `<pre>`, `<code>` without
 * `language-…` and `<pre>` without such a `<code>` are not code blocks; `<pre>`
 * mentions in embedded CSS/JS/comments are ignored.
 */
function hasStaticCodeBlock(html) {
  if (typeof html !== 'string' || html === '') return false;
  const body = html.replace(NON_CONTENT_RE, '');
  for (const pre of body.matchAll(PRE_BLOCK_RE)) {
    const inner = pre[1] ?? '';
    for (const code of inner.matchAll(CODE_TAG_RE)) {
      const classAttr = CLASS_ATTR_RE.exec(code[1] ?? '');
      const classValue = classAttr === null ? '' : (classAttr[1] ?? classAttr[2] ?? '');
      const hasLanguage = classValue
        .split(/\s+/)
        .some((token) => token.startsWith('language-') && token.length > 'language-'.length);
      if (hasLanguage) return true;
    }
  }
  return false;
}

/**
 * Content metrics.
 *
 * - `code` — number of slides with a code block: an element `kind: 'code'` in
 *   `slides_detail[].elements[]` OR a `<pre>` with `<code class="language-…">`
 *   in the slide's static HTML (`staticHtml[slide.id]`; `observe.mjs` keys
 *   staticHtml by slide id, not by index). The HTML fallback is needed for code
 *   nested in `group` slots (`two-col`, `image-side`, `steps`): `elements[]`
 *   exposes only the group. A slide is counted once even with several blocks or
 *   both sources. Inline `<code>` without `language-…` is not a code block.
 * - `table`/`diagram`/`quote` — number of elements with the matching `kind`;
 * - `image` — slides with an image element or an image layout (once per slide);
 * - `math` — occurrences of `class="katex"` across all static HTML values
 *   (key-agnostic, unchanged);
 * - `fragments` — sum of `slides_detail[].fragments`.
 */
function countContent(slidesDetail, staticHtml) {
  const counts = { code: 0, table: 0, diagram: 0, image: 0, math: 0, quote: 0, fragments: 0 };
  const htmlBySlide = isObject(staticHtml) ? staticHtml : {};
  for (const slide of slidesDetail) {
    if (!isObject(slide)) continue;
    const elements = Array.isArray(slide.elements) ? slide.elements : [];
    let imageSlide = slide.layout === 'image-focus' || slide.layout === 'image-side';
    let codeSlide = false;
    for (const element of elements) {
      if (!isObject(element)) continue;
      if (element.kind === 'code') codeSlide = true;
      else if (element.kind === 'table') counts.table += 1;
      else if (element.kind === 'diagram') counts.diagram += 1;
      else if (element.kind === 'quote') counts.quote += 1;
      else if (element.kind === 'image') imageSlide = true;
    }
    if (codeSlide || hasStaticCodeBlock(htmlBySlide[slide.id])) counts.code += 1;
    if (imageSlide) counts.image += 1;
    counts.fragments += Number.isFinite(slide.fragments) ? slide.fragments : 0;
  }
  let math = 0;
  if (isObject(staticHtml)) {
    for (const html of Object.values(staticHtml)) {
      if (typeof html === 'string') math += (html.match(KATEX_RE) ?? []).length;
    }
  }
  counts.math = math;
  return counts;
}

function nullContent() {
  const content = {};
  for (const kind of CONTENT_KINDS) content[kind] = null;
  return content;
}

function lintInfo(observation) {
  const lint = isObject(observation?.lint) ? observation.lint : {};
  const exit = Number.isInteger(lint.exit) ? lint.exit : null;
  const parseOk = lint.parseOk === true && Array.isArray(lint.issues);
  const issues = parseOk ? lint.issues : [];
  return {
    exit,
    parseOk,
    issuesCount: issues.length,
    errors: parseOk ? issues.filter((issue) => isObject(issue) && issue.severity === 'error').length : null,
    warnings: parseOk ? issues.filter((issue) => isObject(issue) && issue.severity === 'warn').length : null,
  };
}

function exportInfo(observation) {
  const exp = isObject(observation?.export) ? observation.export : {};
  const html = isObject(exp.html) ? exp.html : {};
  const pdf = isObject(exp.pdf) ? exp.pdf : {};
  return {
    exit: Number.isInteger(exp.exit) ? exp.exit : null,
    targets: Array.isArray(exp.targets) ? exp.targets.filter((target) => typeof target === 'string') : [],
    html: {
      exists: html.exists === true,
      bytes: Number.isFinite(html.bytes) ? html.bytes : 0,
      path: typeof html.path === 'string' ? html.path : null,
    },
    pdf: {
      exists: pdf.exists === true,
      bytes: Number.isFinite(pdf.bytes) ? pdf.bytes : 0,
      pages: Number.isInteger(pdf.pages) ? pdf.pages : null,
      path: typeof pdf.path === 'string' ? pdf.path : null,
    },
  };
}

function makeCheck(id, ok, expected, actual, details, messages) {
  const check = { id, ok: Boolean(ok), expected: String(expected), actual: String(actual) };
  if (details !== undefined || (Array.isArray(messages) && messages.length > 0)) {
    check.details = { ...(details ?? {}) };
    if (Array.isArray(messages) && messages.length > 0) check.details.messages = messages.map(String);
  }
  return check;
}

function finish(task, checks, metrics) {
  const failures = [];
  for (const check of checks) {
    if (check.ok) continue;
    const messages = isObject(check.details) && Array.isArray(check.details.messages) ? check.details.messages : [];
    if (messages.length > 0) {
      for (const message of messages) failures.push({ id: check.id, message });
    } else {
      failures.push({ id: check.id, message: `expected ${check.expected}, actual ${check.actual}` });
    }
  }
  return { id: task.id, pass: checks.every((check) => check.ok), checks, metrics, failures };
}

function buildMetrics(observation, manifest, lint, exp) {
  const slidesDetail = manifest ? manifest.slides_detail : null;
  const layouts = slidesDetail ? countLayouts(slidesDetail) : {};
  const content = slidesDetail ? countContent(slidesDetail, observation?.staticHtml) : nullContent();
  const notes = slidesDetail ? slidesDetail.filter((slide) => isObject(slide) && slide.notes === true).length : null;
  const freeSlides = slidesDetail ? (layouts.free ?? 0) : null;
  return {
    slides: manifest ? manifest.slides : null,
    lintErrors: lint.errors,
    lintWarnings: lint.warnings,
    layouts,
    content,
    notes,
    freeSlides,
    pdfPages: exp.pdf.pages,
    htmlBytes: exp.html.bytes > 0 ? exp.html.bytes : null,
    pdfBytes: exp.pdf.bytes > 0 ? exp.pdf.bytes : null,
  };
}

// ── layout / content / export checks ────────────────────────────────────────

function layoutsCheck(task, manifest, layouts) {
  const entries = Object.entries(task.layouts ?? {});
  const expected = entries.length > 0 ? entries.map(([layout, min]) => `${layout} ≥ ${min}`).join(', ') : 'нет обязательных раскладок';
  if (layouts === null) {
    return makeCheck('layouts', false, expected, 'n/a (deck.json недоступен)', { counts: {}, missing: [] }, [
      'манифест деки недоступен — раскладки не посчитаны',
    ]);
  }
  const missing = [];
  for (const [layout, min] of entries) {
    const actual = layouts[layout] ?? 0;
    if (actual < min) missing.push({ layout, min, actual });
  }
  const actual = entries.length > 0 ? entries.map(([layout]) => `${layout} ${layouts[layout] ?? 0}`).join(', ') : '—';
  return makeCheck(
    'layouts',
    missing.length === 0,
    expected,
    actual,
    { counts: layouts, missing },
    missing.map((item) => `expected ${item.layout} ≥ ${item.min}, actual ${item.actual}`),
  );
}

function contentCheck(task, manifest, content) {
  const entries = Object.entries(task.content ?? {});
  const expected = entries.length > 0 ? entries.map(([kind, min]) => `${kind} ≥ ${min}`).join(', ') : 'нет требований к контенту';
  if (content === null) {
    return makeCheck('content', false, expected, 'n/a (deck.json недоступен)', { actual: null, expected: Object.fromEntries(entries), missing: [] }, [
      'манифест деки недоступен — контент не посчитан',
    ]);
  }
  const missing = [];
  for (const [kind, min] of entries) {
    const actual = content[kind] ?? 0;
    if (actual < min) missing.push({ kind, min, actual });
  }
  const actual = entries.length > 0 ? entries.map(([kind]) => `${kind} ${content[kind] ?? 0}`).join(', ') : '—';
  return makeCheck(
    'content',
    missing.length === 0,
    expected,
    actual,
    { actual: content, expected: Object.fromEntries(entries), missing },
    missing.map((item) => `expected ${item.kind} ≥ ${item.min}, actual ${item.actual}`),
  );
}

function exportCheck(task, manifest, exp) {
  const targets = Array.isArray(task.export) ? task.export : [];
  const wantHtml = targets.includes('html');
  const wantPdf = targets.includes('pdf');
  const slides = manifest ? manifest.slides : null;
  const expected = `exit 0; экспорт ${targets.join('+')}${wantPdf ? '; pdf pages = slides' : ''}`;
  const parts = [`exit ${exp.exit ?? 'n/a'}`];
  parts.push(`html ${wantHtml ? (exp.html.exists ? `${exp.html.bytes} B` : 'нет') : 'не требуется'}`);
  if (wantPdf) parts.push(`pdf ${exp.pdf.exists ? `${exp.pdf.bytes} B, ${exp.pdf.pages ?? '?'} pages` : 'нет'}`);
  const messages = [];
  const exitOk = exp.exit === 0;
  if (!exitOk) messages.push(`export exit ${exp.exit ?? 'n/a'} ≠ 0`);
  const htmlOk = !wantHtml || (exp.html.exists && exp.html.bytes > 0);
  if (wantHtml && !exp.html.exists) messages.push('HTML-файл экспорта не найден');
  else if (wantHtml && exp.html.bytes <= 0) messages.push('HTML-файл экспорта пуст');
  let pdfOk = true;
  if (wantPdf) {
    if (!exp.pdf.exists) {
      pdfOk = false;
      messages.push('PDF-файл экспорта не найден');
    } else if (exp.pdf.bytes <= 0) {
      pdfOk = false;
      messages.push('PDF-файл экспорта пуст');
    } else if (exp.pdf.pages === null) {
      pdfOk = false;
      messages.push('не удалось подсчитать страницы PDF');
    } else if (slides === null) {
      pdfOk = false;
      messages.push('неизвестно число слайдов (deck.json недоступен) — pdf pages не с чем сверить');
    } else if (exp.pdf.pages !== slides) {
      pdfOk = false;
      messages.push(`pdf pages ${exp.pdf.pages} ≠ slides ${slides}`);
    }
  }
  return makeCheck(
    'export',
    exitOk && htmlOk && pdfOk,
    expected,
    parts.join('; '),
    {
      exit: exp.exit,
      targets,
      html: exp.html,
      pdf: exp.pdf,
      slides,
    },
    messages,
  );
}

// ── ingest ──────────────────────────────────────────────────────────────────

function sectionsRecord(file, cfg, outline) {
  const data = file.data;
  const outlineText = typeof outline.text === 'string' ? outline.text : '';
  const outlineLower = outlineText.toLowerCase();
  const valid =
    isObject(data) &&
    data.format === 1 &&
    Array.isArray(data.sections) &&
    data.sections.length > 0 &&
    data.sections.every((section) => isObject(section) && typeof section.text === 'string' && section.chars === section.text.length);
  const titles = [];
  if (valid) {
    const seen = new Set();
    for (const section of data.sections) {
      if (typeof section.title === 'string' && section.title.trim() !== '') {
        const normalized = section.title.trim().toLowerCase();
        if (!seen.has(normalized)) {
          seen.add(normalized);
          titles.push(normalized);
        }
      }
    }
  }
  const matchedTitleList = titles.filter((title) => outlineLower.includes(title));
  const matchedLayoutList = LAYOUT_IDS.filter((layout) => outlineLower.includes(layout));
  const sectionsCount = valid ? data.sections.length : null;
  const checks = {
    sectionsValid: valid,
    sectionsEnough: valid && sectionsCount >= cfg.minSections,
    outlineLongEnough: outlineText.length >= cfg.outlineMinChars,
    titlesEnough: matchedTitleList.length >= cfg.minSectionTitlesInOutline,
    layoutsEnough: matchedLayoutList.length >= cfg.minLayoutIdsInOutline,
  };
  return {
    sectionsPath: file.path,
    sectionsError: typeof file.error === 'string' ? file.error : null,
    outlinePath: outline.path,
    valid,
    sectionsCount,
    sectionTitlesCount: titles.length,
    outlineChars: outlineText.length,
    matchedTitles: matchedTitleList.length,
    matchedLayouts: matchedLayoutList.length,
    matchedTitleList,
    matchedLayoutList,
    checks,
    ok: Object.values(checks).every(Boolean),
  };
}

function pickBestRecord(records) {
  let best = null;
  for (const record of records) {
    if (record.ok) return record;
    if (best === null) {
      best = record;
      continue;
    }
    const satisfied = (item) => Object.values(item.checks).filter(Boolean).length;
    const diff = satisfied(record) - satisfied(best);
    if (diff > 0) best = record;
    else if (diff === 0 && record.matchedTitles + record.matchedLayouts > best.matchedTitles + best.matchedLayouts) best = record;
  }
  return best;
}

function ingestCheck(task, observation) {
  const cfg = task.ingest;
  const info = isObject(observation?.ingest) ? observation.ingest : {};
  const sectionsFiles = Array.isArray(info.sectionsFiles) ? [...info.sectionsFiles].sort((a, b) => String(a.path).localeCompare(String(b.path))) : [];
  const outlineFiles = Array.isArray(info.outlineFiles) ? [...info.outlineFiles].sort((a, b) => String(a.path).localeCompare(String(b.path))) : [];
  const expected = `секций ≥ ${cfg.minSections}; outline ≥ ${cfg.outlineMinChars} символов; заголовков секций ≥ ${cfg.minSectionTitlesInOutline}; раскладок ≥ ${cfg.minLayoutIdsInOutline}`;
  const baseDetails = {
    buildIngestDirExists: info.buildIngestDirExists === true,
    sectionsFiles: sectionsFiles.map((file) => file.path),
    outlineFiles: outlineFiles.map((file) => file.path),
  };
  if (info.buildIngestDirExists !== true) {
    return makeCheck('ingest', false, expected, 'build/ingest не найден', { ...baseDetails, chosen: null }, [
      'каталог build/ingest не найден — ingest_prepare/outline_write не выполнялись',
    ]);
  }
  if (sectionsFiles.length === 0 || outlineFiles.length === 0) {
    const messages = [];
    if (sectionsFiles.length === 0) messages.push('sections.json не найден в build/ingest/**');
    if (outlineFiles.length === 0) messages.push('outline.md не найден в build/ingest/**');
    return makeCheck(
      'ingest',
      false,
      expected,
      `sections.json: ${sectionsFiles.length}, outline.md: ${outlineFiles.length}`,
      { ...baseDetails, chosen: null },
      messages,
    );
  }
  const records = [];
  for (const outline of outlineFiles) {
    for (const sectionFile of sectionsFiles) records.push(sectionsRecord(sectionFile, cfg, outline));
  }
  const chosen = pickBestRecord(records);
  const actual = `секций ${chosen.sectionsCount ?? 'n/a'}, outline ${chosen.outlineChars} символов, заголовков ${chosen.matchedTitles}, раскладок ${chosen.matchedLayouts}`;
  const messages = [];
  if (!chosen.ok) {
    if (!chosen.valid) {
      messages.push(`sections.json невалиден или не читается: ${chosen.sectionsPath}${chosen.sectionsError ? ` (${chosen.sectionsError})` : ''}`);
    } else if (!chosen.checks.sectionsEnough) {
      messages.push(`секций в sections.json ${chosen.sectionsCount} < ${cfg.minSections}`);
    }
    if (!chosen.checks.outlineLongEnough) messages.push(`outline ${chosen.outlineChars} символов < ${cfg.outlineMinChars}`);
    if (!chosen.checks.titlesEnough) {
      messages.push(`заголовков секций из sections.json в outline ${chosen.matchedTitles} < ${cfg.minSectionTitlesInOutline}`);
    }
    if (!chosen.checks.layoutsEnough) messages.push(`id раскладок в outline ${chosen.matchedLayouts} < ${cfg.minLayoutIdsInOutline}`);
  }
  return makeCheck('ingest', chosen.ok, expected, actual, { ...baseDetails, chosen }, messages);
}

// ── update ──────────────────────────────────────────────────────────────────

function updateCheck(task, observation, baseline, manifest, layouts) {
  const cfg = task.update;
  const sources = Array.isArray(observation?.sources) ? observation.sources : [];
  const baselineHtml =
    typeof baseline === 'string'
      ? baseline
      : isObject(baseline) && typeof baseline.lockedHtml === 'string' && baseline.lockedHtml.length > 0
        ? baseline.lockedHtml
        : null;
  const preserveIds = Array.isArray(cfg.preserveSlideIds) ? cfg.preserveSlideIds : [];
  const addedEntries = Object.entries(cfg.addedLayouts ?? {});
  const presentIds = manifest ? manifest.slides_detail.map((slide) => slide.id) : null;
  const missingPreserve = presentIds === null ? [...preserveIds] : preserveIds.filter((id) => !presentIds.includes(id));
  const lockedOk = baselineHtml !== null && sources.some((source) => isObject(source) && typeof source.text === 'string' && source.text.includes(baselineHtml));
  const missingAdded = [];
  if (layouts !== null) {
    for (const [layout, min] of addedEntries) {
      const actual = layouts[layout] ?? 0;
      if (actual < min) missingAdded.push({ layout, min, actual });
    }
  }
  const addedActual = addedEntries.map(([layout, min]) => ({
    layout,
    min,
    actual: layouts === null ? null : (layouts[layout] ?? 0),
  }));
  const ok = presentIds !== null && missingPreserve.length === 0 && lockedOk && missingAdded.length === 0;
  const expected = `preserve: ${preserveIds.join(', ')}; locked «${cfg.lockedElementId}» байт-в-байт; added: ${addedEntries.map(([layout, min]) => `${layout} ≥ ${min}`).join(', ')}`;
  const actual =
    presentIds === null
      ? 'n/a (deck.json недоступен)'
      : `preserve ${preserveIds.length - missingPreserve.length}/${preserveIds.length}; locked ${lockedOk ? 'байт-в-байт' : 'изменён или удалён'}; added ${addedEntries.map(([layout]) => `${layout} ${layouts === null ? 'n/a' : (layouts[layout] ?? 0)}`).join(', ')}`;
  const messages = [];
  if (presentIds === null) messages.push('манифест деки недоступен — preserveSlideIds не проверены');
  else for (const id of missingPreserve) messages.push(`потерян исходный слайд с id «${id}»`);
  if (!lockedOk) {
    messages.push(
      baselineHtml === null
        ? `baseline закреплённого элемента «${cfg.lockedElementId}» не передан — проверка невозможна`
        : `закреплённый элемент «${cfg.lockedElementId}» изменён или удалён: нет совпадения байт-в-байт`,
    );
  }
  for (const item of missingAdded) messages.push(`expected added layout ${item.layout} ≥ ${item.min}, actual ${item.actual}`);
  return makeCheck(
    'update',
    ok,
    expected,
    actual,
    {
      preserveSlideIds: preserveIds,
      presentSlideIds: presentIds,
      missingPreserveIds: missingPreserve,
      lockedElementId: cfg.lockedElementId,
      lockedOk,
      baselineFound: baselineHtml !== null,
      addedLayouts: addedActual,
      missingAddedLayouts: missingAdded,
    },
    messages,
  );
}

// ── screenshots ─────────────────────────────────────────────────────────────

function screenshotsCheck(task, observation, manifest) {
  const info = isObject(observation?.screenshots) ? observation.screenshots : {};
  const shots = Array.isArray(info.shots) ? info.shots : [];
  const dir = typeof info.dir === 'string' ? info.dir : `screenshots/${task.id}`;
  const expectedCount = manifest ? manifest.slides : null;
  const expected = expectedCount === null ? 'PNG 1280×720 для каждого слайда' : `${expectedCount} PNG 1280×720 (> 0 байт)`;
  const okShots = shots.filter((shot) => isObject(shot) && shot.exists === true && Number.isFinite(shot.bytes) && shot.bytes > 0);
  const messages = [];
  if (manifest === null) {
    messages.push('манифест деки недоступен — скриншоты не созданы');
  } else {
    for (const slide of manifest.slides_detail) {
      const shot = shots.find((item) => isObject(item) && item.slideId === slide.id);
      if (shot === undefined) messages.push(`не создан PNG для слайда «${slide.id}»`);
      else if (!(shot.exists === true && Number.isFinite(shot.bytes) && shot.bytes > 0)) messages.push(`PNG для слайда «${slide.id}» отсутствует или пуст`);
    }
    if (shots.length !== expectedCount) messages.push(`создано ${shots.length} PNG из ${expectedCount} ожидаемых`);
  }
  const ok = manifest !== null && shots.length === expectedCount && okShots.length === expectedCount && messages.length === 0;
  return makeCheck(
    'screenshots',
    ok,
    expected,
    `${okShots.length}/${expectedCount ?? '?'} PNG`,
    {
      dir,
      expected: expectedCount,
      produced: okShots.length,
      shots: shots.map((shot) => ({
        slideId: shot?.slideId ?? null,
        path: shot?.path ?? null,
        exists: shot?.exists === true,
        bytes: Number.isFinite(shot?.bytes) ? shot.bytes : 0,
      })),
    },
    messages,
  );
}

// ── public API ──────────────────────────────────────────────────────────────

/**
 * Evaluates one task against an observation. Pure and deterministic.
 *
 * @param {Record<string, any>} task normalized manifest task
 * @param {Record<string, any>} observation
 * @param {{lockedHtml: string, lockedElementId?: string}|string|null} [baseline]
 * @returns {{id: string, pass: boolean, checks: any[], metrics: any, failures: {id: string, message: string}[]}}
 */
export function evaluateTask(task, observation, baseline = null) {
  const obs = isObject(observation) ? observation : {};
  const manifest = usableManifest(obs);
  const checks = [];

  const runDeck = typeof obs.runDeck === 'string' && obs.runDeck.trim() !== '' ? obs.runDeck : null;
  const runEntryOk = obs.runEntry === true && runDeck !== null;
  checks.push(
    makeCheck(
      'run-entry',
      runEntryOk,
      'запись задачи в run.json с непустым полем deck',
      runDeck === null ? 'нет записи в run.json.tasks' : `deck: ${runDeck}`,
      { deck: runDeck },
      runDeck === null ? ['в run.json нет записи о задаче с полем deck'] : [],
    ),
  );

  const dirOk = obs.deckDirExists === true;
  const yamlOk = obs.deckYamlExists === true;
  const slidesDirOk = obs.slidesDirExists === true;
  const deckOk = runDeck !== null && dirOk && yamlOk && slidesDirOk;
  let deckActual;
  if (runDeck === null) deckActual = 'путь к деке не задан';
  else if (!dirOk) deckActual = `каталог деки не найден: ${runDeck}`;
  else {
    const missing = [];
    if (!yamlOk) missing.push('deck.yaml');
    if (!slidesDirOk) missing.push('slides/');
    deckActual = missing.length === 0 ? 'каталог деки, deck.yaml, slides/ — есть' : `нет: ${missing.join(', ')}`;
  }
  checks.push(
    makeCheck('deck-exists', deckOk, 'каталог деки с deck.yaml и slides/', deckActual, { deck: runDeck, dir: dirOk, deckYaml: yamlOk, slidesDir: slidesDirOk }, deckOk ? [] : [deckActual]),
  );

  const lint = lintInfo(obs);
  const exp = exportInfo(obs);

  if (!runEntryOk || !dirOk) {
    const metrics = buildMetrics({}, null, lint, exp);
    return finish(task, checks, metrics);
  }

  // slides-count
  const slides = manifest ? manifest.slides : null;
  const slidesOk = slides !== null && slides >= task.slides.min && slides <= task.slides.max;
  checks.push(
    makeCheck('slides-count', slidesOk, `${task.slides.min}–${task.slides.max}`, slides === null ? 'n/a (deck.json недоступен)' : String(slides), {
      min: task.slides.min,
      max: task.slides.max,
      slides,
    }),
  );

  // lint-parse / lint-errors / lint-warnings
  checks.push(
    makeCheck(
      'lint-parse',
      lint.parseOk,
      'stdout — валидный JSON-массив Issue[]',
      lint.parseOk ? `JSON-массив (${lint.issuesCount} issues)` : `stdout не разобран как JSON-массив (exit ${lint.exit ?? 'n/a'})`,
      { exit: lint.exit, parseOk: lint.parseOk, issues: lint.issuesCount },
    ),
  );
  const lintErrorsOk = lint.exit === 0 && lint.errors === 0;
  checks.push(
    makeCheck(
      'lint-errors',
      lintErrorsOk,
      'exit 0 and errors 0',
      `exit ${lint.exit ?? 'n/a'}, errors ${lint.errors ?? 'n/a'}`,
      { exit: lint.exit, errors: lint.errors },
      lintErrorsOk
        ? []
        : [
            lint.exit !== 0
              ? `lint exit ${lint.exit ?? 'n/a'} ≠ 0`
              : lint.errors === null
                ? 'lint errors не определены: stdout не разобран как JSON'
                : `lint errors ${lint.errors} > 0`,
          ],
    ),
  );
  const lintWarningsOk = lint.warnings !== null && lint.warnings <= task.maxLintWarnings;
  checks.push(
    makeCheck(
      'lint-warnings',
      lintWarningsOk,
      `≤ ${task.maxLintWarnings}`,
      lint.warnings === null ? 'n/a (stdout не разобран)' : String(lint.warnings),
      { warnings: lint.warnings, max: task.maxLintWarnings },
    ),
  );

  // layouts / free / content / notes
  const layouts = manifest ? countLayouts(manifest.slides_detail) : null;
  checks.push(layoutsCheck(task, manifest, layouts));

  const freeSlides = layouts === null ? null : (layouts.free ?? 0);
  const freeOk = freeSlides !== null && freeSlides <= task.maxFreeSlides;
  checks.push(
    makeCheck(
      'free-limit',
      freeOk,
      `≤ ${task.maxFreeSlides}`,
      freeSlides === null ? 'n/a (deck.json недоступен)' : String(freeSlides),
      { freeSlides, maxFreeSlides: task.maxFreeSlides },
      slugMessages(freeOk, freeSlides === null ? ['манифест деки недоступен — число free-слайдов не посчитано'] : [`free-слайдов ${freeSlides} > ${task.maxFreeSlides}`]),
    ),
  );

  const content = manifest ? countContent(manifest.slides_detail, obs.staticHtml) : null;
  checks.push(contentCheck(task, manifest, content));

  const notes = manifest ? manifest.slides_detail.filter((slide) => isObject(slide) && slide.notes === true).length : null;
  const notesOk = notes !== null && notes >= task.notesMin;
  checks.push(
    makeCheck('notes', notesOk, `≥ ${task.notesMin}`, notes === null ? 'n/a (deck.json недоступен)' : String(notes), {
      notes,
      notesMin: task.notesMin,
    }),
  );

  checks.push(exportCheck(task, manifest, exp));

  if (task.ingest !== undefined) checks.push(ingestCheck(task, obs));
  if (task.update !== undefined) checks.push(updateCheck(task, obs, baseline, manifest, layouts));
  if (obs.screenshots !== null && obs.screenshots !== undefined) checks.push(screenshotsCheck(task, obs, manifest));

  const metrics = buildMetrics(obs, manifest, lint, exp);
  return finish(task, checks, metrics);
}

function slugMessages(ok, messages) {
  return ok ? [] : messages;
}

/** Exposed for tests / report: content metrics from a manifest + static HTML. */
export function contentMetrics(manifest, staticHtml) {
  if (!manifest || !Array.isArray(manifest.slides_detail)) return null;
  return countContent(manifest.slides_detail, staticHtml);
}

/** Exposed for tests / report: layout counts from a manifest. */
export function layoutMetrics(manifest) {
  if (!manifest || !Array.isArray(manifest.slides_detail)) return null;
  return countLayouts(manifest.slides_detail);
}
