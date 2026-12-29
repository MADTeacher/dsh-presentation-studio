/**
 * L010 — таблица шире слота, error.
 *
 * Слот таблицы в `layouts.css` — бокс ширины контента слайда (`table`-раскладка:
 * 1920 − 2×96 = 1728px), таблица `width: 100%`. При неразрывном содержимом
 * auto-layout таблица расширяет собственный бокс за слот (`getBoundingClientRect`
 * ширины > слота); при `scrollWidth > clientWidth` содержимое не влезает в
 * клиентскую ширину. Условие L010 — любое из двух (см. `isTableWiderThanSlot`).
 *
 * T1.5c: `slotWidth` — по раскладке (`slotWidthPx`): `table`/`steps` и прочие
 * полноширинные слоты — 1728px, колонки `two-col.left/right`,
 * `comparison.left/right`, `image-side.text`, `code-walk.code/notes` — 832px.
 * Слот берётся объемлющий (`enclosingSlot`): у таблицы без `data-id` внутри
 * `div[data-slot="left"]` это `left`, а не `—`.
 *
 * Это специализированная версия L001 для таблиц: в не-`free` раскладках L001
 * таблицы пропускает, а L013 пропускает таблицу, если она уже наказана L010, —
 * один дефект даёт ровно одно срабатывание L010. `free` не проверяется (SPEC §5:
 * только L001–L003, L013; там широкую таблицу ловят L001/L013).
 */

import type { Rule } from '../types.js';
import {
  enclosingSlot,
  fmt,
  isTableMetrics,
  isTableWiderThanSlot,
  makeViolation,
  round,
  tableSlotWidth,
  TABLE_SLOT_EPS,
} from './context.js';

export const l010: Rule = {
  id: 'L010',
  severity: 'error',
  run(m, ctx) {
    if (ctx.layout === 'free') return [];
    const out = [];
    for (const e of m.elements) {
      if (!isTableMetrics(e)) continue;
      if (!isTableWiderThanSlot(m, e, ctx)) continue;
      const enclosing = enclosingSlot(m, e);
      const slot = enclosing ?? '—';
      const slotWidth = tableSlotWidth(m, e, ctx);
      const parts: string[] = [];
      if (e.box.width > slotWidth + TABLE_SLOT_EPS) {
        parts.push(`ширина таблицы ${fmt(e.box.width)}px > ширина слота ${fmt(slotWidth)}px`);
      }
      if (e.scrollWidth > e.clientWidth + TABLE_SLOT_EPS) {
        parts.push(`содержимое ${e.scrollWidth}px > ${e.clientWidth}px`);
      }
      out.push(
        makeViolation(
          e.id,
          `Таблица «${e.id}» шире слота «${slot}»: ${parts.join('; ')} (раскладка «${ctx.layout}»)`,
          {
            tableWidth: round(e.box.width),
            slotWidth: round(slotWidth),
            scrollWidth: e.scrollWidth,
            clientWidth: e.clientWidth,
            overflowPx: round(Math.max(e.box.width - slotWidth, e.scrollWidth - e.clientWidth, 0)),
            slot: enclosing,
            layout: ctx.layout,
          },
        ),
      );
    }
    return out;
  },
};
