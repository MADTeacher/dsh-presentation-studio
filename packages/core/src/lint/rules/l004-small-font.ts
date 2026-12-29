/**
 * L004 — шрифт меньше `--prs-size-small × 0.75` (18px в теме `default`), warn.
 * Порог читается из токенов темы (`tokens['size-small']`, допускается ключ
 * `--prs-size-small`); для `free` не применяется (SPEC §5: только L001–L003, L013).
 * T1.5c (nit): проверяются только элементы с видимым текстом (`textChars > 0`):
 * пустой служебный элемент с мелким шрифтом — не дефект читаемости.
 */

import type { Rule } from '../types.js';
import { fmt, getToken, makeViolation, round } from './context.js';

/** Множитель порога из ADR-06 §3: минимально допустимый размер = small × 0.75. */
export const SMALL_FONT_FACTOR = 0.75;

/** Допуск сравнения: ровно 18px — ещё допустимо (`< 18`). */
const EPS = 1e-9;

export const l004: Rule = {
  id: 'L004',
  severity: 'warn',
  run(m, ctx) {
    if (ctx.layout === 'free') return [];
    const raw = getToken(ctx, 'size-small', '24px');
    const parsed = Number.parseFloat(raw);
    const sizeSmall = Number.isFinite(parsed) && parsed > 0 ? parsed : 24;
    const threshold = sizeSmall * SMALL_FONT_FACTOR;
    const out = [];
    for (const e of m.elements) {
      if (e.textChars <= 0) continue;
      if (!(e.fontSize < threshold - EPS)) continue;
      out.push(
        makeViolation(
          e.id,
          `Шрифт элемента «${e.id}» слишком мелкий: ${fmt(e.fontSize)}px < ${fmt(threshold)}px (--prs-size-small ${fmt(sizeSmall)}px × ${SMALL_FONT_FACTOR})`,
          { fontSize: round(e.fontSize), threshold: round(threshold), sizeSmall: round(sizeSmall) },
        ),
      );
    }
    return out;
  },
};
