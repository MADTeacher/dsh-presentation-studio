/**
 * Форматирование вывода CLI: ошибки `PresentationError`, таблица lint, пути,
 * длительности и размеры PNG. Только чистые функции — их удобно проверять.
 *
 * @module output
 */

import { isAbsolute, relative } from 'node:path';

/** Минимальная форма `PresentationError` для форматирования (без импорта класса). */
export interface PresentationErrorLike {
  readonly code: string;
  readonly message: string;
  readonly file?: string | undefined;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
}

/** Строка ошибки: `file:line:col  E00X  сообщение`; без позиции — `E00X  сообщение`. */
export function formatError(error: PresentationErrorLike): string {
  const location =
    error.file !== undefined && error.line !== undefined && error.column !== undefined
      ? `${error.file}:${error.line}:${error.column}`
      : error.file;
  return location !== undefined ? `${location}  ${error.code}  ${error.message}` : `${error.code}  ${error.message}`;
}

function oneLine(text: string): string {
  return text.replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

export interface IssueRow {
  readonly slideId: string;
  readonly elementId?: string | undefined;
  readonly rule: string;
  readonly severity: string;
  readonly message: string;
}

export const ISSUE_TABLE_HEADER = ['SLIDE', 'ELEM', 'RULE', 'SEV', 'СООБЩЕНИЕ'] as const;

/**
 * Таблица `SLIDE  ELEM  RULE  SEV  СООБЩЕНИЕ`. Ширины колонок — по максимуму
 * заголовка и значений; пустой `elementId` показывается как `—`.
 */
export function formatIssuesTable(issues: readonly IssueRow[]): string {
  const rows = issues.map((issue) => [issue.slideId, issue.elementId ?? '—', issue.rule, issue.severity, oneLine(issue.message)]);
  const widths = ISSUE_TABLE_HEADER.map((title, index) =>
    Math.max(title.length, ...rows.map((row) => (row[index] as string).length)),
  );
  const line = (cells: readonly string[]): string =>
    cells
      .map((cell, index) => (index === cells.length - 1 ? cell : cell.padEnd(widths[index] as number)))
      .join('  ')
      .replace(/\s+$/, '');
  return [line([...ISSUE_TABLE_HEADER]), ...rows.map((row) => line(row))].join('\n');
}

/** Итоговая строка lint: `Ошибок: N, предупреждений: M`. */
export function formatSummary(errors: number, warnings: number): string {
  return `Ошибок: ${errors}, предупреждений: ${warnings}`;
}

/** Длительность в человеческом виде: `350 мс`, `1.8 с`. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 мс';
  if (ms < 1000) return `${Math.round(ms)} мс`;
  return `${(ms / 1000).toFixed(1)} с`;
}

/** Путь для показа пользователю: относительный от cwd, если он внутри cwd, иначе абсолютный. */
export function displayPath(target: string): string {
  const rel = relative(process.cwd(), target);
  if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) return rel;
  return target;
}

export interface PngSize {
  readonly width: number;
  readonly height: number;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

/** Размеры PNG из IHDR (big-endian, байты 16–23); проверяет сигнатуру и длину. */
export function pngSize(buffer: Buffer): PngSize {
  if (buffer.length < 24) throw new Error(`PNG повреждён: ${buffer.length} байт (нужно ≥ 24)`);
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (buffer[i] !== PNG_SIGNATURE[i]) throw new Error('PNG повреждён: неверная сигнатура');
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
