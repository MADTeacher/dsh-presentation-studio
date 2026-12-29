/**
 * Структурные данные слайда для L016/L017: списки, пункты, таблицы, слова.
 * Источник — разобранный исходник слайда (`ctx.slide.parsed` / `parseSlide`) или
 * статичный HTML (`ctx.html`) как запасной вариант. Только чистые функции над
 * деревом parse5 (без DOM и Node API).
 *
 * @module lint/rules/structure
 */

import { parseSlide, type ParsedElement, type ParsedNode, type ParsedSlide } from '../../parser.js';
import type { RuleContext } from '../types.js';
import { lintContext } from './context.js';

/** Разобранный слайд из контекста: `slide.parsed`, иначе `parseSlide(slide.source)` / `ctx.html`. */
export function parsedSlideOf(ctx: RuleContext): ParsedSlide | undefined {
  const c = lintContext(ctx);
  if (c.slide !== undefined) {
    if (c.slide.parsed !== undefined) return c.slide.parsed;
    try {
      return parseSlide(c.slide.source, { file: c.slide.file });
    } catch {
      return undefined;
    }
  }
  if (c.html !== undefined) {
    try {
      return parseSlide(c.html, { file: 'static.html' });
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** Все элементы дерева, включая корень и вложенные (документный порядок). */
export function elementsOf(node: ParsedElement): ParsedElement[] {
  const out: ParsedElement[] = [];
  const walk = (el: ParsedElement): void => {
    out.push(el);
    for (const child of el.children) if (child.type === 'element') walk(child);
  };
  walk(node);
  return out;
}

/** Непосредственные дочерние элементы (без текстовых узлов и `<style>`). */
export function elementChildren(el: ParsedElement): ParsedElement[] {
  return el.children.filter((child): child is ParsedElement => child.type === 'element');
}

/** Все элементы `data-slot="<slot>"` (в валидном слайде они верхнеуровневые). */
export function slotElements(parsed: ParsedSlide, slot: string): ParsedElement[] {
  return parsed.allElements.filter((el) => el.slot === slot);
}

/** Текстовое содержимое элемента (без HTML-разметки; пробелы схлопываются). */
export function textOf(el: ParsedElement): string {
  const parts: string[] = [];
  const walk = (node: ParsedNode): void => {
    if (node.type === 'text') {
      parts.push(node.value);
      return;
    }
    if (node.type === 'element') for (const child of node.children) walk(child);
  };
  for (const child of el.children) walk(child);
  return parts.join('');
}

/** Видимые символы: `textContent` со схлопнутыми пробелами (как `textChars` в measure). */
export function visibleChars(text: string): number {
  return text.replace(/\s+/g, ' ').trim().length;
}

/** Число слов: токены, разделённые пробельными символами (как в требовании «≤ 12 слов»). */
export function wordCount(text: string): number {
  const trimmed = text.replace(/\s+/g, ' ').trim();
  return trimmed === '' ? 0 : trimmed.split(' ').length;
}

/**
 * Число «пунктов» в элементе-контейнере (слот bullets/points):
 * список (`ul`/`ol`) → непосредственные `li`; группа/`div` → непосредственные
 * дочерние элементы; текст/`p` → 1, если он непустой.
 */
export function countItems(el: ParsedElement): number {
  if (el.tag === 'ul' || el.tag === 'ol') {
    return elementChildren(el).filter((child) => child.tag === 'li').length;
  }
  const children = elementChildren(el);
  if (children.length > 0) return children.length;
  return visibleChars(textOf(el)) === 0 ? 0 : 1;
}

/**
 * Число пунктов списка в элементе слота: все `li` внутри (включая вложенные),
 * иначе — `countItems` (группа без `li` / одиночный текст).
 */
export function countListItems(el: ParsedElement): number {
  const items = elementsOf(el).filter((node) => node.tag === 'li');
  return items.length > 0 ? items.length : countItems(el);
}

/** Все `li` внутри элемента слота (документный порядок). */
export function listItemsOf(el: ParsedElement): ParsedElement[] {
  return elementsOf(el).filter((node) => node.tag === 'li');
}

export interface TableStats {
  /** Число строк `<tr>` (включая строку заголовка). */
  readonly rows: number;
  /** Максимальное число ячеек `<th>/<td>` в строке. */
  readonly columns: number;
  /** Максимальная длина видимого текста ячейки (пробелы схлопнуты). */
  readonly maxCellChars: number;
  /** `data-id` ячейки с самым длинным текстом (для сообщения), если он есть. */
  readonly maxCellId?: string | undefined;
}

/**
 * Статистика таблицы: строки, колонки, самая длинная ячейка. Вложенные таблицы
 * не смешиваются: строка `<tr>` учитывается только у ближайшей таблицы-владельца.
 */
export function tableStats(table: ParsedElement): TableStats {
  const rows: ParsedElement[] = [];
  const walkRows = (el: ParsedElement): void => {
    for (const child of elementChildren(el)) {
      if (child.tag === 'table') continue;
      if (child.tag === 'tr') {
        rows.push(child);
        continue;
      }
      walkRows(child);
    }
  };
  walkRows(table);

  let columns = 0;
  let maxCellChars = 0;
  let maxCellId: string | undefined;
  for (const row of rows) {
    const cells = elementChildren(row).filter((cell) => cell.tag === 'th' || cell.tag === 'td');
    columns = Math.max(columns, cells.length);
    for (const cell of cells) {
      const chars = visibleChars(textOf(cell));
      if (chars > maxCellChars) {
        maxCellChars = chars;
        maxCellId = cell.id;
      }
    }
  }
  return { rows: rows.length, columns, maxCellChars, ...(maxCellId !== undefined ? { maxCellId } : {}) };
}
