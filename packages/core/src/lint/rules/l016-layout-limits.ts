/**
 * L016 — превышен лимит раскладки, warn (маппинг `constraints` каталога T1.2 на lint).
 *
 * Покрывает (SPEC §5, дополнение §7 L016):
 * - `maxItems` — bullets (6), summary (5): число пунктов в **целевом** слоте-списке
 *   раскладки (первый слот с kind `list`: `bullets` / `points`); необязательные
 *   слоты вроде `summary.next` не считаются (T1.5c, m8). Для `ul`/`ol` считаются
 *   непосредственные `li`; для группы/`div` — все `li` вложенного списка (T1.10 m1,
 *   как `countListItems`), иначе — пункты `countItems`;
 * - `maxRows` / `maxColumns` / `maxCellChars` — table (6 / 5 / 40): строки `<tr>`
 *   (включая шапку), максимум ячеек в строке, максимум видимых символов в ячейке;
 * - `symmetricLists` — comparison: число пунктов в слотах `left` и `right` равно.
 *
 * `maxLines` покрывает L011, `maxWords` — L017. Пороги — из `ctx.constraints`
 * (адаптер T1.5b заполняет их из `getLayout(layout)?.constraints`).
 * `minImageAreaPct`/`fragmentPerStep` в L016 не входят (см. отчёт T1.5b).
 * `free` не проверяется (SPEC §5: только L001–L003, L013).
 *
 * Одно срабатывание на элемент/таблицу; для таблицы в сообщении перечислены все
 * превышенные лимиты сразу.
 */

import { getLayout } from '../../layouts/index.js';
import type { Rule, RuleViolation } from '../types.js';
import { makeViolation } from './context.js';
import { countItems, countListItems, parsedSlideOf, slotElements, tableStats } from './structure.js';

function numberConstraint(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * Целевой слот-список раскладки для `maxItems`: первый слот с kind `list`
 * (`bullets` → `bullets`, `summary` → `points`). `undefined`, если в раскладке
 * нет слота-списка (тогда `maxItems` не применяется).
 */
export function maxItemsSlot(layout: string): string | undefined {
  const def = getLayout(layout);
  return def?.slots.find((slot) => slot.kinds.includes('list'))?.id;
}

/** Русская форма слова «пункт» для числа (nit T1.5c: «2 пункта», а не «2 пунктов»). */
export function pointsWord(count: number): string {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'пункт';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'пункта';
  return 'пунктов';
}

export const l016: Rule = {
  id: 'L016',
  severity: 'warn',
  run(_m, ctx) {
    if (ctx.layout === 'free') return [];
    const parsed = parsedSlideOf(ctx);
    if (parsed === undefined) return [];
    const out: RuleViolation[] = [];
    const constraints = ctx.constraints;
    const layout = ctx.layout;

    // maxItems: bullets (6), summary (5) — число пунктов в целевом слоте-списке.
    const maxItems = numberConstraint(constraints.maxItems);
    if (maxItems !== undefined) {
      const targetSlot = maxItemsSlot(layout);
      for (const el of parsed.allElements) {
        if (el.slot === undefined || el.slot !== targetSlot) continue;
        const itemLike =
          el.tag === 'ul' || el.tag === 'ol' || el.kind === 'list' || el.kind === 'group' || el.kind === 'text';
        if (!itemLike) continue;
        // T1.10 m1 (D5): a group/`div` slot (e.g. `summary.points` with a nested
        // `<ul>`) counts the `li` of the nested list, like `countListItems`; a list
        // slot keeps counting its direct `li`, a text item — 1.
        const count = el.kind === 'group' ? countListItems(el) : countItems(el);
        if (count <= maxItems) continue;
        out.push(
          makeViolation(
            el.id,
            `Элемент «${el.id ?? '?'}» (слот «${el.slot}») превышает лимит maxItems раскладки «${layout}»: ${count} > ${maxItems}`,
            { constraint: 'maxItems', value: count, limit: maxItems, slot: el.slot, layout },
          ),
        );
      }
    }

    // symmetricLists: comparison — число пунктов в left и right.
    if (constraints.symmetricLists === true) {
      const leftEl = slotElements(parsed, 'left')[0];
      const rightEl = slotElements(parsed, 'right')[0];
      if (leftEl !== undefined && rightEl !== undefined) {
        const leftCount = countListItems(leftEl);
        const rightCount = countListItems(rightEl);
        if (leftCount !== rightCount) {
          const leftId = leftEl.id ?? 'left';
          const rightId = rightEl.id ?? 'right';
          out.push(
            makeViolation(
              rightEl.id,
              `Списки в колонках несимметричны: «${leftId}» — ${leftCount} ${pointsWord(leftCount)}, «${rightId}» — ${rightCount} ${pointsWord(rightCount)} (раскладка «${layout}», symmetricLists)`,
              {
                constraint: 'symmetricLists',
                left: leftCount,
                right: rightCount,
                diff: Math.abs(leftCount - rightCount),
                leftId,
                rightId,
                layout,
              },
            ),
          );
        }
      }
    }

    // maxRows / maxColumns / maxCellChars: table (6 / 5 / 40).
    const maxRows = numberConstraint(constraints.maxRows);
    const maxColumns = numberConstraint(constraints.maxColumns);
    const maxCellChars = numberConstraint(constraints.maxCellChars);
    if (maxRows !== undefined || maxColumns !== undefined || maxCellChars !== undefined) {
      for (const table of parsed.allElements) {
        if (table.tag !== 'table') continue;
        const stats = tableStats(table);
        const parts: string[] = [];
        const exceeded: string[] = [];
        if (maxRows !== undefined && stats.rows > maxRows) {
          exceeded.push('maxRows');
          parts.push(`строк ${stats.rows} > ${maxRows}`);
        }
        if (maxColumns !== undefined && stats.columns > maxColumns) {
          exceeded.push('maxColumns');
          parts.push(`колонок ${stats.columns} > ${maxColumns}`);
        }
        if (maxCellChars !== undefined && stats.maxCellChars > maxCellChars) {
          exceeded.push('maxCellChars');
          parts.push(`символов в ячейке ${stats.maxCellChars} > ${maxCellChars}`);
        }
        if (parts.length === 0) continue;
        const metrics: Record<string, string | number | null> = {
          constraint: exceeded.join(','),
          rows: stats.rows,
          columns: stats.columns,
          maxCellChars: stats.maxCellChars,
          maxRows: maxRows ?? null,
          maxColumns: maxColumns ?? null,
          maxCellCharsLimit: maxCellChars ?? null,
          layout,
        };
        if (stats.maxCellId !== undefined) metrics.maxCellId = stats.maxCellId;
        out.push(
          makeViolation(
            table.id,
            `Таблица «${table.id ?? '?'}» превышает лимит раскладки «${layout}»: ${parts.join('; ')}`,
            metrics,
          ),
        );
      }
    }

    return out;
  },
};
