/**
 * L003 — наложение прямоугольников элементов, не помеченных `locked` и не
 * вложенных (DOM-иерархия из `parentId`), error.
 *
 * Правила пары:
 * - `locked`-элементы (и их потомки — `locked` в measure наследуется) не участвуют;
 * - вложенные (любой предок с `data-id`) не считаются наложением;
 * - касание границами (нулевая площадь) — не наложение; порог 0.01px отсекает
 *   ошибки округления subpixel-геометрии;
 * - пара с одинаковым `id` пропускается (дубликат id — не забота L003).
 * - T1.5c: в не-`free` раскладках не участвуют таблица шире своего слота и
 *   контейнер, чьё переполнение вызвано вложенной таблицей (`isTableOverflowCarrier`):
 *   таблица в колонке → только L010, а не L003 с соседней колонкой.
 *
 * Одно срабатывание на пару; `elementId` — первый элемент пары в порядке DOM,
 * второй — в `metrics.otherId` и в сообщении.
 */

import type { ElementMetrics, Measurements } from '../measure.js';
import type { Rule } from '../types.js';
import { fmt, isTableOverflowCarrier, makeViolation, round } from './context.js';

/** Допуск геометрии, px: касание/погрешность округления не считается наложением. */
export const OVERLAP_EPS = 0.01;

function ancestorIds(element: ElementMetrics, byId: ReadonlyMap<string, ElementMetrics>): Set<string> {
  const ids = new Set<string>();
  let current = element.parentId;
  // Ограничение на глубину — защита от цикла в повреждённых измерениях.
  for (let guard = 0; current !== null && guard < 1000; guard += 1) {
    if (ids.has(current)) break;
    ids.add(current);
    current = byId.get(current)?.parentId ?? null;
  }
  return ids;
}

function isNested(a: ElementMetrics, b: ElementMetrics, byId: ReadonlyMap<string, ElementMetrics>): boolean {
  return ancestorIds(a, byId).has(b.id) || ancestorIds(b, byId).has(a.id);
}

export const l003: Rule = {
  id: 'L003',
  severity: 'error',
  run(m: Measurements, ctx) {
    const out = [];
    const byId = new Map(m.elements.map((e) => [e.id, e] as const));
    const candidates = m.elements.filter((e) => !e.locked && e.box.width > 0 && e.box.height > 0);
    const tableCarrier = (e: ElementMetrics): boolean =>
      ctx.layout !== 'free' && isTableOverflowCarrier(m, e, ctx);
    for (let i = 0; i < candidates.length; i += 1) {
      const a = candidates[i];
      if (a === undefined) continue;
      if (tableCarrier(a)) continue;
      for (let j = i + 1; j < candidates.length; j += 1) {
        const b = candidates[j];
        if (b === undefined) continue;
        if (a.id === b.id) continue;
        if (tableCarrier(b)) continue;
        if (isNested(a, b, byId)) continue;
        const aRight = a.box.left + a.box.width;
        const aBottom = a.box.top + a.box.height;
        const bRight = b.box.left + b.box.width;
        const bBottom = b.box.top + b.box.height;
        const overlapWidth = Math.min(aRight, bRight) - Math.max(a.box.left, b.box.left);
        const overlapHeight = Math.min(aBottom, bBottom) - Math.max(a.box.top, b.box.top);
        if (!(overlapWidth > OVERLAP_EPS && overlapHeight > OVERLAP_EPS)) continue;
        const area = overlapWidth * overlapHeight;
        out.push(
          makeViolation(
            a.id,
            `Элементы «${a.id}» и «${b.id}» перекрываются: область ${fmt(overlapWidth)}×${fmt(overlapHeight)} px, площадь ${fmt(area)} px²`,
            {
              otherId: b.id,
              overlapWidth: round(overlapWidth),
              overlapHeight: round(overlapHeight),
              overlapArea: round(area),
            },
          ),
        );
      }
    }
    return out;
  },
};
