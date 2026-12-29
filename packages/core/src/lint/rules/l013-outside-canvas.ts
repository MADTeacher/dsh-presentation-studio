/**
 * L013 — элемент выходит за холст, error. Холст — `m.canvas` (1920×1080 у
 * `.prs-slide`; если корня нет — viewport страницы). Действует во всех
 * раскладках, включая `free` и `locked` (SPEC §5).
 *
 * Исключение: таблица в не-`free` раскладке, которая шире своего слота, уже
 * наказана L010 (`isTableWiderThanSlot`); L013 её пропускает, чтобы один дефект
 * давал одно срабатывание. Таблица, вышедшая за холст не из-за ширины (сдвиг
 * `transform`, `top` и т.п.), по-прежнему получает L013.
 *
 * Допуск 0.01px: subpixel-округление `getBoundingClientRect` на границе холста
 * не считается выходом. Одно срабатывание на элемент; в сообщении перечислены
 * все нарушенные стороны, например `right=1934 > 1920`.
 */

import type { Rule } from '../types.js';
import { fmt, isTableMetrics, isTableWiderThanSlot, makeViolation, round } from './context.js';

const EDGE_EPS = 0.01;

export const l013: Rule = {
  id: 'L013',
  severity: 'error',
  run(m, ctx) {
    const out = [];
    const { width: canvasWidth, height: canvasHeight } = m.canvas;
    for (const e of m.elements) {
      if (ctx.layout !== 'free' && isTableMetrics(e) && isTableWiderThanSlot(m, e, ctx)) continue;
      const left = e.box.left;
      const top = e.box.top;
      const right = left + e.box.width;
      const bottom = top + e.box.height;
      const parts: string[] = [];
      if (left < -EDGE_EPS) parts.push(`left=${fmt(left)} < 0`);
      if (top < -EDGE_EPS) parts.push(`top=${fmt(top)} < 0`);
      if (right > canvasWidth + EDGE_EPS) parts.push(`right=${fmt(right)} > ${fmt(canvasWidth)}`);
      if (bottom > canvasHeight + EDGE_EPS) parts.push(`bottom=${fmt(bottom)} > ${fmt(canvasHeight)}`);
      if (parts.length === 0) continue;
      out.push(
        makeViolation(
          e.id,
          `Элемент «${e.id}» выходит за холст: ${parts.join(', ')}`,
          {
            left: round(left),
            top: round(top),
            right: round(right),
            bottom: round(bottom),
            canvasWidth: round(canvasWidth),
            canvasHeight: round(canvasHeight),
          },
        ),
      );
    }
    return out;
  },
};
