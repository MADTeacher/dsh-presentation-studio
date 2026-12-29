/**
 * Запуск правил над измерениями (SPEC §7). Сортировка детерминирована:
 * по `rule`, затем `elementId` (без elementId — первым), затем `message`.
 */

import { PresentationError } from '../errors';
import type { RenderEngine } from '../engine/index';
import type { Measurements, MeasureApi } from './measure';
import type { Issue, IssueSummary, Rule, RuleContext, RuleViolation } from './types';

export function sortIssues(issues: readonly Issue[]): Issue[] {
  return [...issues].sort((a, b) => {
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    const ae = a.elementId ?? '';
    const be = b.elementId ?? '';
    if (ae !== be) return ae < be ? -1 : 1;
    return a.message < b.message ? -1 : a.message > b.message ? 1 : 0;
  });
}

/** Применить все правила к одному слайду; ошибки правил — `PresentationError` (E101). */
export function runRules(
  rules: readonly Rule[],
  m: Measurements,
  ctx: RuleContext,
  slideId: string,
): Issue[] {
  const issues: Issue[] = [];
  for (const rule of rules) {
    try {
      for (const violation of rule.run(m, ctx)) {
        issues.push(normalizeIssue(violation, slideId, rule));
      }
    } catch (error) {
      throw new PresentationError({ code: 'E101',
        message: `Правило ${rule.id} упало на слайде «${slideId}»`,
        cause: error,
        details: { rule: rule.id, slideId },
      });
    }
  }
  return sortIssues(issues);
}

/**
 * `rule` — всегда из объекта правила; `severity` — из `RuleViolation.severity`,
 * если правило с двумя порогами (L005) переопределило её, иначе из правила
 * (`'warn/error'` без override трактуется как `warn`).
 */
function normalizeIssue(v: RuleViolation, slideId: string, rule: Rule): Issue {
  const severity = v.severity ?? (rule.severity === 'error' ? 'error' : 'warn');
  const out: Issue = {
    slideId,
    rule: rule.id,
    severity,
    message: v.message,
    metrics: v.metrics ?? {},
  };
  if (v.elementId !== undefined) out.elementId = v.elementId;
  return out;
}

export function summarize(issues: readonly Issue[]): IssueSummary {
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    if (issue.severity === 'error') errors += 1;
    else warnings += 1;
  }
  return { errors, warnings };
}

/**
 * Измерить статичный HTML слайда через движок и применить правила.
 * Один `withPage`: страница → шрифты → измерения → правила.
 */
export async function lintSlide(
  engine: RenderEngine,
  staticHtml: string,
  ctx: RuleContext,
  rules: readonly Rule[],
  slideId = 'slide',
): Promise<Issue[]> {
  return engine.withPage(staticHtml, async (measure: MeasureApi) => {
    const m = await measure();
    return runRules(rules, m, ctx, slideId);
  });
}
