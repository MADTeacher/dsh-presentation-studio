/**
 * Deterministic report builder: Markdown (`docs/eval/<date>-<profile>.md`) and
 * the sibling JSON. No timings, random ids or wall-clock values are included;
 * given fixed `--date`, run.json and decks the output is byte-identical.
 *
 * Inputs are the manifest tasks (in manifest order), the `evaluateTask`
 * results (same order) and optional diagnostics of failed CLI commands
 * (already sanitized by `observe.mjs`).
 */

import { CONTENT_KINDS, LAYOUT_IDS } from './tasks.mjs';

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Human-readable byte size for evidence (deterministic rounding). */
export function formatBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return 'n/a';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function checkOf(result, id) {
  if (!isObject(result) || !Array.isArray(result.checks)) return null;
  return result.checks.find((check) => isObject(check) && check.id === id) ?? null;
}

function detailsOf(check) {
  return check !== null && isObject(check.details) ? check.details : {};
}

function resultMap(results, tasks) {
  const byId = new Map();
  for (const result of Array.isArray(results) ? results : []) {
    if (isObject(result) && typeof result.id === 'string') byId.set(result.id, result);
  }
  return tasks.map((task) => {
    const result = byId.get(task.id);
    if (result === undefined) throw new Error(`report: нет результата оценки для задачи ${task.id}`);
    return result;
  });
}

function passedCount(results) {
  return results.filter((result) => result.pass === true).length;
}

function diagnosticsOf(taskId, diagnostics) {
  if (!isObject(diagnostics)) return [];
  const list = diagnostics[taskId];
  return Array.isArray(list) ? list : [];
}

/**
 * JSON report object (fixed key order).
 *
 * @param {{
 *   date: string, profile: string, model: string, harnessName?: string, tasksPath: string,
 *   runDir: string, tasks: any[], results: any[], diagnostics?: Record<string, any[]>,
 * }} input
 */
export function buildReportJson(input) {
  const { date, profile, model, harnessName = 'eval-v1', tasksPath = 'fixtures/eval/tasks.v1.json', runDir, tasks, diagnostics } = input;
  const results = resultMap(input.results, tasks);
  const outTasks = tasks.map((task, index) => {
    const result = results[index];
    const item = {
      id: task.id,
      pass: result.pass === true,
      checks: Array.isArray(result.checks) ? result.checks : [],
      metrics: isObject(result.metrics) ? result.metrics : {},
      failures: Array.isArray(result.failures) ? result.failures : [],
    };
    const diag = diagnosticsOf(task.id, diagnostics);
    if (diag.length > 0) item.diagnostics = diag;
    return item;
  });
  const passed = outTasks.filter((task) => task.pass).length;
  return {
    version: 1,
    date,
    profile,
    model,
    harness: harnessName,
    tasksPath,
    runDir,
    tasks: outTasks,
    summary: { total: outTasks.length, passed, failed: outTasks.length - passed },
  };
}

function mdCell(value) {
  return String(value).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
}

function summaryCells(task, result) {
  const metrics = isObject(result.metrics) ? result.metrics : {};
  const slides = metrics.slides;
  const hasSlides = typeof slides === 'number';

  const lintCell = typeof metrics.lintErrors === 'number' && typeof metrics.lintWarnings === 'number' ? `${metrics.lintErrors}/${metrics.lintWarnings}` : '—';

  let layoutsCell = '—';
  const layoutsCheck = checkOf(result, 'layouts');
  const layoutsTotal = Object.keys(task.layouts ?? {}).length;
  if (layoutsCheck !== null && layoutsTotal > 0 && hasSlides) {
    const missing = Array.isArray(detailsOf(layoutsCheck).missing) ? detailsOf(layoutsCheck).missing.length : layoutsCheck.ok ? 0 : layoutsTotal;
    layoutsCell = `${layoutsCheck.ok ? '✓' : '✗'} ${Math.max(0, layoutsTotal - missing)}/${layoutsTotal}`;
  }

  let contentCell = '—';
  const contentCheck = checkOf(result, 'content');
  const contentTotal = Object.keys(task.content ?? {}).length;
  if (contentCheck !== null && contentTotal > 0 && hasSlides) {
    const missing = Array.isArray(detailsOf(contentCheck).missing) ? detailsOf(contentCheck).missing.length : contentCheck.ok ? 0 : contentTotal;
    contentCell = `${contentCheck.ok ? '✓' : '✗'} ${Math.max(0, contentTotal - missing)}/${contentTotal}`;
  }

  let exportCell = '—';
  const exportCheck = checkOf(result, 'export');
  if (exportCheck !== null) exportCell = `${exportCheck.ok ? '✓' : '✗'} ${(task.export ?? []).join('+')}`;

  let notesCell = '—';
  const notesCheck = checkOf(result, 'notes');
  if (notesCheck !== null && typeof metrics.notes === 'number') notesCell = `${notesCheck.ok ? '✓' : '✗'} ${metrics.notes}/${task.notesMin}`;

  return {
    scenario: task.scenario,
    verdict: result.pass === true ? 'PASS' : 'FAIL',
    slides: hasSlides ? String(slides) : '—',
    lint: lintCell,
    layouts: layoutsCell,
    content: contentCell,
    export: exportCell,
    notes: notesCell,
  };
}

function evidenceLines(task, result, diagnostics) {
  const metrics = isObject(result.metrics) ? result.metrics : {};
  const checks = Array.isArray(result.checks) ? result.checks : [];
  const okCount = checks.filter((check) => check && check.ok === true).length;
  const lines = [];
  lines.push(`- title: ${task.title}`);
  lines.push(`- checks: ${okCount}/${checks.length} passed`);

  const slides = metrics.slides;
  lines.push(typeof slides === 'number' ? `- slides: ${slides} (${task.slides.min}–${task.slides.max})` : '- slides: n/a (deck.json недоступен)');

  const lintCheck = checkOf(result, 'lint-errors');
  const lintExit = detailsOf(lintCheck).exit;
  lines.push(
    `- lint: errors ${typeof metrics.lintErrors === 'number' ? metrics.lintErrors : 'n/a'}, warnings ${typeof metrics.lintWarnings === 'number' ? metrics.lintWarnings : 'n/a'} (exit ${lintExit ?? 'n/a'})`,
  );

  if (typeof slides === 'number' && isObject(metrics.layouts)) {
    const layouts = metrics.layouts;
    const keys = [];
    for (const id of LAYOUT_IDS) if ((layouts[id] ?? 0) > 0 || id in (task.layouts ?? {})) keys.push(id);
    for (const id of Object.keys(layouts)) if (!keys.includes(id)) keys.push(id);
    lines.push(`- layouts: ${keys.length > 0 ? keys.map((id) => `${id} ${layouts[id] ?? 0}`).join(', ') : '—'}`);
  } else {
    lines.push('- layouts: n/a (deck.json недоступен)');
  }

  if (typeof slides === 'number' && isObject(metrics.content)) {
    const content = metrics.content;
    const keys = [];
    for (const kind of CONTENT_KINDS) if ((content[kind] ?? 0) > 0) keys.push(kind);
    for (const kind of Object.keys(content)) if (!keys.includes(kind) && (content[kind] ?? 0) > 0) keys.push(kind);
    lines.push(`- content: ${keys.length > 0 ? keys.map((kind) => `${kind} ${content[kind]}`).join(', ') : '—'}`);
  } else {
    lines.push('- content: n/a (deck.json недоступен)');
  }

  lines.push(`- notes: ${typeof metrics.notes === 'number' ? metrics.notes : 'n/a'}; free: ${typeof metrics.freeSlides === 'number' ? metrics.freeSlides : 'n/a'}`);

  const exportCheck = checkOf(result, 'export');
  if (exportCheck === null) {
    lines.push('- export: n/a (оценка не выполнялась)');
  } else {
    const targets = Array.isArray(task.export) ? task.export : [];
    const parts = [];
    if (targets.includes('html')) parts.push(`html ${typeof metrics.htmlBytes === 'number' ? formatBytes(metrics.htmlBytes) : 'n/a'}`);
    if (targets.includes('pdf')) parts.push(`pdf ${typeof metrics.pdfPages === 'number' ? metrics.pdfPages : 'n/a'} pages (slides ${typeof slides === 'number' ? slides : 'n/a'})`);
    lines.push(`- export: ${parts.join(', ') || 'n/a'}`);
  }

  if (task.ingest !== undefined) {
    const ingestCheck = checkOf(result, 'ingest');
    const chosen = detailsOf(ingestCheck).chosen;
    if (isObject(chosen)) {
      lines.push(
        `- ingest: секций ${chosen.sectionsCount ?? 'n/a'}, outline ${chosen.outlineChars ?? 'n/a'} символов, заголовков ${chosen.matchedTitles ?? 'n/a'}, раскладок ${chosen.matchedLayouts ?? 'n/a'} → \`${chosen.sectionsPath ?? 'n/a'}\`, \`${chosen.outlinePath ?? 'n/a'}\``,
      );
    } else {
      lines.push(`- ingest: n/a (${ingestCheck === null ? 'проверка не выполнялась' : 'build/ingest не найден'})`);
    }
  }

  if (task.update !== undefined) {
    const updateCheck = checkOf(result, 'update');
    const details = detailsOf(updateCheck);
    if (updateCheck !== null && isObject(details)) {
      const preserve = Array.isArray(details.preserveSlideIds) ? details.preserveSlideIds : [];
      const missing = Array.isArray(details.missingPreserveIds) ? details.missingPreserveIds : [];
      const added = Array.isArray(details.addedLayouts) ? details.addedLayouts : [];
      lines.push(
        `- update: preserve ${preserve.length - missing.length}/${preserve.length} ids; locked «${details.lockedElementId ?? '?'}» ${details.lockedOk === true ? 'байт-в-байт' : 'изменён или удалён'}; added ${added.length > 0 ? added.map((item) => `${item.layout} ${item.actual ?? 'n/a'}/${item.min}`).join(', ') : '—'}`,
      );
    } else {
      lines.push('- update: n/a (проверка не выполнялась)');
    }
  }

  const screenshotsCheck = checkOf(result, 'screenshots');
  if (screenshotsCheck !== null) {
    const details = detailsOf(screenshotsCheck);
    lines.push(`- screenshots: ${details.produced ?? 'n/a'}/${details.expected ?? 'n/a'} PNG 1280×720 → \`${details.dir ?? 'n/a'}\``);
  }

  const diag = diagnosticsOf(task.id, diagnostics);
  if (diag.length > 0) {
    const blocks = [];
    for (const item of diag) {
      if (!isObject(item)) continue;
      let head = `[${String(item.command ?? 'command')}] exit ${item.exit ?? 'null'}${item.timedOut === true ? ' (timeout)' : ''}`;
      if (typeof item.slideId === 'string') head += ` slide=${item.slideId}`;
      if (typeof item.note === 'string' && item.note !== '') head += ` — ${item.note}`;
      const parts = [head];
      if (typeof item.stdout === 'string' && item.stdout !== '') parts.push(`stdout:\n${item.stdout}`);
      if (typeof item.stderr === 'string' && item.stderr !== '') parts.push(`stderr:\n${item.stderr}`);
      blocks.push(parts.join('\n'));
    }
    if (blocks.length > 0) {
      lines.push('', 'CLI diagnostics (truncated):', '', '```text', blocks.join('\n\n'), '```');
    }
  }

  return lines;
}

const NOT_CHECKED = [
  'Visual quality, didactics, factual accuracy, language quality — reviewer with vision (T3.5 / `docs/reports/stage-3.md`).',
  'Live DSH sessions, cloud/local model behaviour and prompt adherence beyond formal structure — orchestrator (T3.5); the harness does not call a model or the network.',
  'Semantic quality of the ingest outline and factual fidelity of slides to the source: section titles and layout ids are matched as substrings only.',
  'Image layouts in fresh-topic tasks: not required in v1 (`image` criterion is supported if a future task asks for it).',
  'Real deck #2 (30–40 slides, lint 0/0, HTML+PDF, screenshots 1280×720, vision review) — T3.5 runbook (`eval/T3.5-runbook.md`), not this harness.',
  'Local profile evaluation — stage 6.',
];

/**
 * Markdown report (deterministic for fixed inputs; no timings/random values).
 *
 * @param {{
 *   date: string, profile: string, model: string, harnessName?: string, tasksPath: string,
 *   runDir: string, tasks: any[], results: any[], diagnostics?: Record<string, any[]>,
 * }} input
 */
export function buildReportMarkdown(input) {
  const { date, profile, model, harnessName = 'eval-v1', tasksPath = 'fixtures/eval/tasks.v1.json', runDir, tasks, diagnostics } = input;
  const results = resultMap(input.results, tasks);
  const total = tasks.length;
  const passed = passedCount(results);
  const failedIds = tasks.filter((task, index) => results[index].pass !== true).map((task) => `\`${task.id}\``);

  const lines = [];
  lines.push(`# Eval report — ${profile} — ${date}`, '');
  lines.push(`- Profile: ${profile}`);
  lines.push(`- Model: ${model}`);
  lines.push(`- Harness: ${harnessName} (${total} ${total === 1 ? 'task' : 'tasks'}), tasks \`${tasksPath}\``);
  lines.push(`- Run dir: \`${runDir}\``);
  lines.push(`- Result: **${passed}/${total} tasks passed**${failedIds.length > 0 ? `; failed: ${failedIds.join(', ')}` : ''}`, '');

  lines.push('## Summary', '');
  lines.push('| Task | Scenario | Verdict | Slides | Lint E/W | Layouts | Content | Export | Notes |');
  lines.push('|---|---|---:|---:|---:|---|---|---|---|');
  tasks.forEach((task, index) => {
    const result = results[index];
    const cells = summaryCells(task, result);
    lines.push(
      `| \`${task.id}\` | ${mdCell(cells.scenario)} | ${cells.verdict} | ${mdCell(cells.slides)} | ${mdCell(cells.lint)} | ${mdCell(cells.layouts)} | ${mdCell(cells.content)} | ${mdCell(cells.export)} | ${mdCell(cells.notes)} |`,
    );
  });
  lines.push('');

  lines.push('## Failures', '');
  const failed = tasks.map((task, index) => ({ task, result: results[index] })).filter((item) => item.result.pass !== true);
  if (failed.length === 0) {
    lines.push('Нет — все задачи прошли формальные критерии.', '');
  } else {
    for (const { task, result } of failed) {
      lines.push(`### \`${task.id}\``);
      const failures = Array.isArray(result.failures) ? result.failures : [];
      if (failures.length === 0) {
        lines.push('- задача не прошла проверки (подробности в checks)');
      } else {
        for (const failure of failures) lines.push(`- \`${failure.id}\`: ${mdCell(failure.message)}`);
      }
      lines.push('');
    }
  }

  lines.push('## Per-task evidence', '');
  tasks.forEach((task, index) => {
    const result = results[index];
    lines.push(`### \`${task.id}\` — ${result.pass === true ? 'PASS' : 'FAIL'}`);
    lines.push(...evidenceLines(task, result, diagnostics));
    lines.push('');
  });

  lines.push('## Not checked by the harness', '');
  for (const item of NOT_CHECKED) lines.push(`- ${item}`);
  lines.push('');

  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

/** Builds both Markdown and JSON reports. */
export function buildReport(input) {
  const json = buildReportJson(input);
  const markdown = buildReportMarkdown(input);
  const jsonText = `${JSON.stringify(json, null, 2)}\n`;
  return { markdown, json, jsonText };
}
