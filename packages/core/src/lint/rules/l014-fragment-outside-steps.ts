/**
 * L014 — `data-fragment` вне раскладок `steps`/`free` (фрагмент не будет учтён
 * как шаг появления), warn.
 *
 * T1.5c: проверяется **наличие атрибута** `data-fragment` в разобранном дереве
 * слайда при любом значении — `"1"`, `"abc"`, `""` (раньше учитывалось только
 * целое число в `ParsedElement.fragment`, поэтому нечисловые значения терялись).
 * Это ловит и вложенные элементы без `data-id` (их нет в измерениях). Если
 * дерева слайда нет (чистая функция по измерениям), используется `fragment` из
 * `Measurements`. `steps`/`free` разрешают фрагменты (SPEC §5); в `free` правило
 * молчит.
 */

import type { Rule, RuleViolation } from '../types.js';
import { makeViolation } from './context.js';
import { parsedSlideOf } from './structure.js';

/** Раскладки, где `data-fragment` допустим (SPEC §5). */
export const FRAGMENT_LAYOUTS: ReadonlySet<string> = new Set(['steps', 'free']);

/** Число для `data-fragment="1"` (как в измерениях), иначе — исходная строка. */
function fragmentValue(raw: string): number | string {
  const trimmed = raw.trim();
  if (trimmed !== '') {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return raw;
}

/** Подпись значения в сообщении: числа — без кавычек (`data-fragment=1`), строки — в кавычках. */
function fragmentLabel(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed !== '') {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return String(parsed);
  }
  return JSON.stringify(raw);
}

export const l014: Rule = {
  id: 'L014',
  severity: 'warn',
  run(m, ctx) {
    if (FRAGMENT_LAYOUTS.has(ctx.layout)) return [];
    const out: RuleViolation[] = [];
    const parsed = parsedSlideOf(ctx);
    if (parsed !== undefined) {
      for (const el of parsed.allElements) {
        // Наличие атрибута, а не только распознанное число (T1.5c): "abc" и "" тоже дефект.
        if (!Object.prototype.hasOwnProperty.call(el.attributes, 'data-fragment')) continue;
        const raw = el.attributes['data-fragment']?.value ?? '';
        const subject = el.id === undefined ? 'Элемент без data-id' : `Элемент «${el.id}»`;
        const metrics: Record<string, string | number> = {
          fragment: fragmentValue(raw),
          layout: ctx.layout,
          tag: el.tag,
        };
        if (el.id !== undefined) metrics.elementId = el.id;
        out.push(
          makeViolation(
            el.id,
            `${subject}: data-fragment=${fragmentLabel(raw)} допустим только в раскладках steps и free (текущая — «${ctx.layout}»); шаг появления не будет учтён`,
            metrics,
          ),
        );
      }
      return out;
    }
    // Без дерева слайда — только измерения (числовые значения, как раньше).
    for (const e of m.elements) {
      if (e.fragment === null) continue;
      out.push(
        makeViolation(
          e.id,
          `Элемент «${e.id}»: data-fragment=${e.fragment} допустим только в раскладках steps и free (текущая — «${ctx.layout}»); шаг появления не будет учтён`,
          { fragment: e.fragment, layout: ctx.layout },
        ),
      );
    }
    return out;
  },
};
