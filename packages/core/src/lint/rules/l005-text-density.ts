/**
 * L005 — плотность текста: > 600 символов на слайд — warn, > 900 — error.
 *
 * Считаются видимые символы верхнеуровневых измеренных элементов (`parentId`
 * не указывает на другой измеренный элемент): `ul` уже включает текст своих
 * `li`, поэтому наивная сумма по всем элементам удвоила бы список. Если
 * измеренный предок отсутствует (`parentId` не из измерений), элемент считается
 * корневым. `textChars` элемента — из `measure` (пробелы схлопнуты).
 *
 * `free` не проверяется (SPEC §5: только L001–L003, L013).
 */

import type { Rule } from '../types.js';
import { makeViolation } from './context.js';

export const TEXT_WARN_CHARS = 600;
export const TEXT_ERROR_CHARS = 900;

export const l005: Rule = {
  id: 'L005',
  severity: 'warn/error',
  run(m, ctx) {
    if (ctx.layout === 'free') return [];
    const measured = new Set(m.elements.map((e) => e.id));
    let chars = 0;
    let topId: string | undefined;
    let topChars = 0;
    for (const e of m.elements) {
      const isRoot = e.parentId === null || !measured.has(e.parentId);
      if (!isRoot) continue;
      chars += e.textChars;
      if (e.textChars > topChars || topId === undefined) {
        topId = e.id;
        topChars = e.textChars;
      }
    }
    const top = topId === undefined ? '' : `; больше всего текста — в элементе «${topId}» (${topChars} симв.)`;
    if (chars > TEXT_ERROR_CHARS) {
      return [
        makeViolation(
          undefined,
          `Слишком много текста на слайде: ${chars} символов > ${TEXT_ERROR_CHARS} (порог error)${top}`,
          {
            textChars: chars,
            threshold: TEXT_ERROR_CHARS,
            severity: 'error',
            warnThreshold: TEXT_WARN_CHARS,
            errorThreshold: TEXT_ERROR_CHARS,
            topElement: topId ?? null,
            topElementChars: topChars,
            layout: ctx.layout,
          },
          'error',
        ),
      ];
    }
    if (chars > TEXT_WARN_CHARS) {
      return [
        makeViolation(
          undefined,
          `Много текста на слайде: ${chars} символов > ${TEXT_WARN_CHARS} (порог warn)${top}`,
          {
            textChars: chars,
            threshold: TEXT_WARN_CHARS,
            severity: 'warn',
            warnThreshold: TEXT_WARN_CHARS,
            errorThreshold: TEXT_ERROR_CHARS,
            topElement: topId ?? null,
            topElementChars: topChars,
            layout: ctx.layout,
          },
          'warn',
        ),
      ];
    }
    return [];
  },
};
