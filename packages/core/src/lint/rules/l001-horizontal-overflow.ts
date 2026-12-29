/**
 * L001 — горизонтальное переполнение элемента (`scrollWidth > clientWidth`), error.
 *
 * Исключение: таблицы в не-`free` раскладках. Их горизонтальное переполнение —
 * это L010 «таблица шире слота»; L001 не дублирует его, чтобы один дефект давал
 * одно срабатывание. В `free` L010 не применяется (SPEC §5: только L001–L003,
 * L013), поэтому переполнение таблицы там ловит L001.
 *
 * T1.5c: контейнер, чьё переполнение вызвано вложенной широкой таблицей
 * (`left`/`text` с таблицей 1200px в колонке 832px), тоже пропускается: его
 * `scrollWidth` ≈ `scrollWidth` таблицы, дефект — L010 (`isTableOverflowCarrier`).
 */

import type { Rule } from '../types.js';
import { isTableMetrics, isTableOverflowCarrier, makeViolation } from './context.js';

export const l001: Rule = {
  id: 'L001',
  severity: 'error',
  run(m, ctx) {
    const tablesHandledByL010 = ctx.layout !== 'free';
    const out = [];
    for (const e of m.elements) {
      if (e.scrollWidth <= e.clientWidth) continue;
      if (tablesHandledByL010 && (isTableMetrics(e) || isTableOverflowCarrier(m, e, ctx))) continue;
      out.push(
        makeViolation(
          e.id,
          `Элемент «${e.id}» переполнен по горизонтали: scrollWidth=${e.scrollWidth} > clientWidth=${e.clientWidth}`,
          {
            scrollWidth: e.scrollWidth,
            clientWidth: e.clientWidth,
            overflowPx: e.scrollWidth - e.clientWidth,
            layout: ctx.layout,
          },
        ),
      );
    }
    return out;
  },
};
