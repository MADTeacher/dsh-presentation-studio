/**
 * L002 — вертикальное переполнение элемента (`scrollHeight > clientHeight`), error.
 * Применяется ко всем элементам, включая `locked` и `free` (SPEC §5).
 *
 * Исключение (T1.5c): блок кода в не-`free` раскладке с лимитом строк
 * (`maxLines`: `code-walk`/`code-full` — 18 = измеренная ёмкость слота) и
 * **известным для этого элемента `codeLines`** (компилятор посчитал строки).
 * Тогда вертикальный размер регулирует L011 «код длиннее лимита раскладки»:
 * иначе 19 строк давали бы L002 вместе с L011. Если `codeLines` для элемента
 * нет (например, нет `class="language-…"` / прямой `lintRendered` без
 * компилятора) или раскладка без `maxLines` (`steps`) / `free` — L002
 * применяется к коду как к обычному элементу.
 */

import type { Rule } from '../types.js';
import { isCodeMetrics, lintContext, makeViolation } from './context.js';

export const l002: Rule = {
  id: 'L002',
  severity: 'error',
  run(m, ctx) {
    const codeLines = lintContext(ctx).codeLines;
    const governedByL011 = (id: string): boolean =>
      ctx.layout !== 'free' &&
      typeof ctx.constraints.maxLines === 'number' &&
      codeLines !== undefined &&
      Object.prototype.hasOwnProperty.call(codeLines, id);
    const out = [];
    for (const e of m.elements) {
      if (isCodeMetrics(e) && governedByL011(e.id)) continue;
      if (e.scrollHeight <= e.clientHeight) continue;
      out.push(
        makeViolation(
          e.id,
          `Элемент «${e.id}» переполнен по вертикали: scrollHeight=${e.scrollHeight} > clientHeight=${e.clientHeight}`,
          {
            scrollHeight: e.scrollHeight,
            clientHeight: e.clientHeight,
            overflowPx: e.scrollHeight - e.clientHeight,
            layout: ctx.layout,
          },
        ),
      );
    }
    return out;
  },
};
