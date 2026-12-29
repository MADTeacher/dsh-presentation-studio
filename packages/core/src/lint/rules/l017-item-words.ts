/**
 * L017 — слишком много слов в пункте списка, warn (маппинг `constraints.maxWords`
 * каталога T1.2: bullets — 12 слов на пункт).
 *
 * Слова считаются по видимому тексту `li` (пробельные токены) из разобранного
 * исходника слайда; порог — `ctx.constraints.maxWords`. `free` не проверяется
 * (SPEC §5: только L001–L003, L013).
 */

import type { Rule } from '../types.js';
import { makeViolation } from './context.js';
import { listItemsOf, parsedSlideOf, textOf, visibleChars, wordCount } from './structure.js';

export const l017: Rule = {
  id: 'L017',
  severity: 'warn',
  run(_m, ctx) {
    if (ctx.layout === 'free') return [];
    const maxWords = typeof ctx.constraints.maxWords === 'number' ? ctx.constraints.maxWords : undefined;
    if (maxWords === undefined) return [];
    const parsed = parsedSlideOf(ctx);
    if (parsed === undefined) return [];
    const out = [];
    for (const el of parsed.allElements) {
      if (el.slot === undefined) continue;
      for (const li of listItemsOf(el)) {
        const text = textOf(li);
        const words = wordCount(text);
        if (!(words > maxWords)) continue;
        out.push(
          makeViolation(
            li.id,
            `Пункт «${li.id ?? '?'}» слишком длинный: ${words} слов > ${maxWords} (раскладка «${ctx.layout}», слот «${el.slot}»)`,
            { words, maxWords, chars: visibleChars(text), layout: ctx.layout, slot: el.slot },
          ),
        );
      }
    }
    return out;
  },
};
