/**
 * L015 — недопустимый `theme/tokens.css` (новое имя токена, посторонний CSS,
 * `@import`, неверное значение…), error.
 *
 * Прокси к `validateTokensCss` (T1.2, ADR-06 §3): правило берёт issues `L015`
 * из `ctx.tokenIssues` или валидирует сырой `ctx.tokensCss` (если он передан).
 * Без сырого CSS правило молчит — `lintCompiledSlide(input, { tokensCss })` или
 * `lintDeck(root)` передают его; `validateSlide` tokens.css не проверяет.
 * Сообщение/metrics — из validate без изменений; `slides`/`rule`/`severity` — из `runRules`.
 */

import type { Rule } from '../types.js';
import { makeViolation, tokenValidationIssues } from './context.js';

export const l015: Rule = {
  id: 'L015',
  severity: 'error',
  run(_m, ctx) {
    const out = [];
    for (const issue of tokenValidationIssues(ctx)) {
      if (issue.rule !== 'L015') continue;
      out.push(makeViolation(issue.elementId, issue.message, { ...issue.metrics }));
    }
    return out;
  },
};
