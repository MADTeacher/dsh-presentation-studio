/**
 * L009 — контраст текста меньше 4.5, warn.
 *
 * Упрощение v1 (T1.5, риски): эффективный фон — фон самого элемента, а если он
 * прозрачный/полупрозрачный — фон слайда `--prs-color-bg` (или композиция
 * полупрозрачного фона элемента поверх него). Предки с собственным фоном не
 * обходятся: у измеряемых контейнеров (кроме `pre`, у которого фон свой) его нет.
 * Цвета — computed `color`/`background-color` из `measure`; `var(--prs-*)` в
 * токенах разворачивается. Неразбираемый цвет → элемент пропускается.
 * `free` не проверяется (SPEC §5: только L001–L003, L013).
 */

import type { Rgba } from './color.js';
import { compositeOver, contrastRatio, formatRgb, parseCssColor } from './color.js';
import type { Rule } from '../types.js';
import { getToken, makeViolation, round } from './context.js';

/** Минимальный контраст обычного текста WCAG AA. */
export const MIN_CONTRAST = 4.5;
const EPS = 1e-9;

/** Токен-цвет с разворачиванием `var(--prs-…)` (до 5 уровней). */
function tokenColor(ctx: Parameters<Rule['run']>[1], name: string, fallback: string): Rgba | undefined {
  let raw = getToken(ctx, name, fallback).trim();
  for (let depth = 0; depth < 5; depth += 1) {
    const ref = /^var\(\s*--prs-([a-z0-9-]+)\s*\)$/.exec(raw);
    if (ref === null) break;
    raw = getToken(ctx, ref[1] ?? '', fallback).trim();
  }
  return parseCssColor(raw);
}

export const l009: Rule = {
  id: 'L009',
  severity: 'warn',
  run(m, ctx) {
    if (ctx.layout === 'free') return [];
    const slideBg = tokenColor(ctx, 'color-bg', '#ffffff') ?? { r: 255, g: 255, b: 255, a: 1 };
    const out = [];
    for (const e of m.elements) {
      if (e.textChars <= 0) continue;
      const rawFg = parseCssColor(e.color);
      if (rawFg === undefined) continue;
      const rawBg = parseCssColor(e.backgroundColor);
      let bg: Rgba;
      if (rawBg === undefined || rawBg.a <= 0) bg = slideBg;
      else if (rawBg.a < 1) bg = compositeOver(rawBg, slideBg);
      else bg = { r: rawBg.r, g: rawBg.g, b: rawBg.b, a: 1 };
      const fg = rawFg.a < 1 ? compositeOver(rawFg, bg) : rawFg;
      const ratio = contrastRatio(fg, bg);
      if (!(ratio < MIN_CONTRAST - EPS)) continue;
      // Отображение с усечением вниз: 4.499 → «4.49 < 4.5», а не «4.5 < 4.5».
      const shownRatio = Math.floor(ratio * 100) / 100;
      out.push(
        makeViolation(
          e.id,
          `Низкий контраст текста элемента «${e.id}»: ${shownRatio} < ${MIN_CONTRAST} (текст ${formatRgb(fg)} на фоне ${formatRgb(bg)})`,
          {
            contrastRatio: round(ratio, 3),
            threshold: MIN_CONTRAST,
            color: formatRgb(fg),
            backgroundColor: formatRgb(bg),
          },
        ),
      );
    }
    return out;
  },
};
