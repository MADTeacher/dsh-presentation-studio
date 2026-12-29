/**
 * L006 — пустой обязательный слот, error. Источник срабатывания — `validateSlide`
 * (T1.2, `L006`/`E213`): правило не переизобретает проверку слотов, а берёт
 * issues `L006` из `ctx.validation` (или вызывает validate по `ctx.slide`).
 * Сообщение — lint-форма с числом элементов слота и id элемента, если он есть.
 */

import type { Rule } from '../types.js';
import { makeViolation, validationIssues } from './context.js';

export const l006: Rule = {
  id: 'L006',
  severity: 'error',
  run(_m, ctx) {
    const out = [];
    for (const issue of validationIssues(ctx)) {
      if (issue.rule !== 'L006') continue;
      const slot = String(issue.metrics.slot ?? '?');
      const layout = String(issue.metrics.layout ?? ctx.layout);
      const elements = typeof issue.metrics.elements === 'number' ? issue.metrics.elements : 0;
      const id = issue.elementId;
      const message =
        id !== undefined
          ? `Обязательный слот «${slot}» раскладки «${layout}» пуст: элемент «${id}» не содержит текста или изображения (элементов в слоте: ${elements})`
          : `Обязательный слот «${slot}» раскладки «${layout}» пуст: элементов в слоте ${elements} (нужен хотя бы один элемент с текстом или изображением)`;
      out.push(makeViolation(id, message, { ...issue.metrics }));
    }
    return out;
  },
};
