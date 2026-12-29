/**
 * L007 — слайд без заголовка (кроме раскладок `title`, `quote`, `image-focus`), warn.
 *
 * Заголовок — измеренный элемент вида `heading` (h1–h4) с непустым текстом.
 * `free` не проверяется (SPEC §5: только L001–L003, L013).
 */

import type { Rule } from '../types.js';
import { makeViolation } from './context.js';

/** Раскладки, которым заголовок не нужен по смыслу (SPEC §7, L007). */
export const HEADING_EXEMPT_LAYOUTS: ReadonlySet<string> = new Set(['title', 'quote', 'image-focus', 'free']);

export const l007: Rule = {
  id: 'L007',
  severity: 'warn',
  run(m, ctx) {
    if (HEADING_EXEMPT_LAYOUTS.has(ctx.layout)) return [];
    const headings = m.elements.filter((e) => e.kind === 'heading' && e.textChars > 0);
    if (headings.length > 0) return [];
    return [
      makeViolation(
        undefined,
        `Слайд без заголовка: заголовков 0, элементов на слайде ${m.elements.length} (раскладка «${ctx.layout}»); добавьте h1–h4 или используйте раскладку title, quote или image-focus`,
        { layout: ctx.layout, headings: 0, elements: m.elements.length },
      ),
    ];
  },
};
