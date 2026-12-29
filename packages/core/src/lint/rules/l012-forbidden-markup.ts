/**
 * L012 — запрещённый тег/атрибут и прочие ошибки подмножества HTML (SPEC §4),
 * error. Прокси к `validateSlide` (T1.2): правило берёт issues `L012` из
 * `ctx.validation` (или вызывает validate по `ctx.slide`) без переписывания
 * сообщения/metrics; `slideId`/`rule` проставляет `runRules`, а `severity`
 * берётся из issue валидации (T1.5c: unknown-token — warn, остальные — error).
 * Действует и в `free` (подмножество HTML и ограничения `<style>` обязательны везде).
 */

import type { Rule } from '../types.js';
import { makeViolation, validationIssues } from './context.js';

export const l012: Rule = {
  id: 'L012',
  severity: 'error',
  run(_m, ctx) {
    const out = [];
    for (const issue of validationIssues(ctx)) {
      if (issue.rule !== 'L012') continue;
      out.push(makeViolation(issue.elementId, issue.message, { ...issue.metrics }, issue.severity));
    }
    return out;
  },
};
