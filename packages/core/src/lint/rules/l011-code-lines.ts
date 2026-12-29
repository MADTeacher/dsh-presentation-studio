/**
 * L011 — код длиннее лимита раскладки, warn.
 *
 * Два источника (оба — `L011`/warn):
 * 1) `codeLines` компилятора T1.3 (`transformSlide`: число строк каждого
 *    подсвеченного `<pre><code class="language-…">`) против `constraints.maxLines`
 *    раскладки: `code-walk`/`code-full` — 18 (измеренная ёмкость слота, T1.5c);
 * 2) предупреждение `validateSlide` T1.2 «`<pre>` без `<code class="language-…">`»
 *    (`metrics.reason: 'missing-language'`) — чтобы предупреждение валидации не
 *    терялось в lint-выводе.
 *
 * `free` не проверяется по лимиту строк (SPEC §5: только L001–L003, L013), но
 * `missing-language` — проверка компиляции, поэтому сообщается и в `free`
 * (SPEC §7, T1.5c).
 */

import type { Rule } from '../types.js';
import { lintContext, makeViolation, validationIssues } from './context.js';

export const l011: Rule = {
  id: 'L011',
  severity: 'warn',
  run(_m, ctx) {
    const out = [];
    if (ctx.layout !== 'free') {
      const maxLines = typeof ctx.constraints.maxLines === 'number' ? ctx.constraints.maxLines : undefined;
      const codeLines = lintContext(ctx).codeLines;
      if (maxLines !== undefined && codeLines !== undefined) {
        for (const [key, lines] of Object.entries(codeLines)) {
          if (typeof lines !== 'number' || !Number.isFinite(lines) || !(lines > maxLines)) continue;
          const shownId = key === '' ? '?' : key;
          out.push(
            makeViolation(
              key,
              `Код «${shownId}» длиннее лимита раскладки «${ctx.layout}»: ${lines} строк > ${maxLines}`,
              { lines, maxLines, overflowLines: lines - maxLines, layout: ctx.layout },
            ),
          );
        }
      }
    }
    // missing-language — проверка компиляции (validate), действует и в free.
    for (const issue of validationIssues(ctx)) {
      if (issue.rule !== 'L011') continue;
      out.push(makeViolation(issue.elementId, issue.message, { ...issue.metrics }));
    }
    return out;
  },
};
