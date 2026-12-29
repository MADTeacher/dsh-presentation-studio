/**
 * Lint view of a compiled deck (T2.1): turns a `CompiledDeck` into the flat
 * `Issue[]` + `{errors, warnings}` summary of `DeckView` / `lintRun`, mirroring
 * `compiledLintSummary` of `@prs/core`:
 *
 * - issues of every compiled slide (`CompiledSlide.lint`);
 * - an `E225` compile error expands its `details.issues` / `details.warnings`
 *   into `Issue` entries (no extra synthetic E225 when the arrays yield at least
 *   one item);
 * - any other compile error (`E600`, `E101`, `E219`, …) or an `E225` with empty
 *   arrays becomes one synthetic error `{rule: <code>, severity: 'error'}`.
 *
 * The summary is the count by `severity` over those issues and therefore equals
 * `manifest.lint` / `compiledLintSummary(compiled)`.
 *
 * @module host/lint-view
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CompiledDeck, Issue as CoreIssue } from '@prs/core';

import type { Issue, LintSummary } from './contracts.js';

export interface LintView {
  issues: Issue[];
  summary: LintSummary;
}

/** Counts issues by severity: `severity === 'error'` → errors, anything else → warnings. */
export function summarizeIssues(issues: readonly Issue[]): LintSummary {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    if (issue.severity === 'error') errors += 1;
    else warnings += 1;
  }
  return { errors, warnings };
}

/** Converts a core `Issue` to the JSON-serializable host shape (clones `metrics`). */
export function toHostIssue(raw: CoreIssue, fallbackSlideId = ''): Issue {
  const out: Issue = {
    slideId: typeof raw.slideId === 'string' && raw.slideId !== '' ? raw.slideId : fallbackSlideId,
    rule: raw.rule,
    severity: raw.severity === 'error' ? 'error' : 'warn',
    message: raw.message,
    metrics: { ...raw.metrics },
  };
  if (typeof raw.elementId === 'string' && raw.elementId !== '') out.elementId = raw.elementId;
  return out;
}

/** One validation issue out of `E225.details.issues` / `details.warnings`; `null` for a malformed item. */
function validationIssue(raw: unknown, slideId: string): Issue | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const rule = record['rule'];
  if (typeof rule !== 'string' || rule === '') return null;
  const out: Issue = {
    slideId,
    rule,
    severity: record['severity'] === 'warn' ? 'warn' : 'error',
    message: typeof record['message'] === 'string' ? record['message'] : '',
    metrics: {},
  };
  if (typeof record['elementId'] === 'string' && record['elementId'] !== '') out.elementId = record['elementId'];
  const metrics = record['metrics'];
  if (typeof metrics === 'object' && metrics !== null && !Array.isArray(metrics)) {
    out.metrics = { ...(metrics as Record<string, unknown>) };
  }
  return out;
}

/**
 * Builds the deck lint view. `deckSlides` (id + deck-relative file) resolves a
 * compile error without `details.slideId` (e.g. `E600` with `file`) to its slide.
 */
export function buildLintView(compiled: CompiledDeck, deckSlides: readonly { readonly id: string; readonly file: string }[]): LintView {
  const issues: Issue[] = [];
  for (const item of compiled.slides) {
    for (const raw of item.lint) issues.push(toHostIssue(raw, item.slide.id));
  }

  const slideIdByFile = new Map<string, string>();
  for (const slide of deckSlides) slideIdByFile.set(slide.file, slide.id);

  for (const error of compiled.errors) {
    const fromDetails = error.details?.['slideId'];
    const slideId =
      typeof fromDetails === 'string' ? fromDetails : error.file !== undefined ? (slideIdByFile.get(error.file) ?? '') : '';
    if (error.code === 'E225') {
      const expanded: Issue[] = [];
      for (const key of ['issues', 'warnings'] as const) {
        const raw: unknown = error.details?.[key];
        if (!Array.isArray(raw)) continue;
        for (const item of raw) {
          const issue = validationIssue(item, slideId);
          if (issue !== null) expanded.push(issue);
        }
      }
      if (expanded.length > 0) {
        issues.push(...expanded);
        continue;
      }
    }
    issues.push({ slideId, rule: error.code, severity: 'error', message: error.message, metrics: {} });
  }

  return { issues, summary: summarizeIssues(issues) };
}

/**
 * `deck.json.lint` of a deck when `<root>/deck.json` is readable and contains
 * `lint: {errors, warnings}` as numbers, otherwise `null` (used by `listDecks`).
 */
export function readDeckLintSummary(root: string): LintSummary | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(root, 'deck.json'), 'utf8')) as unknown;
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const lint = (raw as Record<string, unknown>)['lint'];
  if (typeof lint !== 'object' || lint === null || Array.isArray(lint)) return null;
  const record = lint as Record<string, unknown>;
  const errors = record['errors'];
  const warnings = record['warnings'];
  if (typeof errors !== 'number' || !Number.isFinite(errors) || typeof warnings !== 'number' || !Number.isFinite(warnings)) {
    return null;
  }
  return { errors, warnings };
}
