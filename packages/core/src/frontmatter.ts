/**
 * Front matter splitter (ADR-01 §2, ADR-02 §1): the file starts with a line
 * `---`; the block ends at the next line that is exactly `---`. Everything after
 * it is the HTML body. Offsets are in the whole `source` string.
 *
 * @module frontmatter
 */

import { PresentationError, offsetToLineColumn } from './errors.js';
import type { SourceRange } from './model.js';

export interface FrontMatterSplit {
  /** YAML text between the two `---` lines (without the trailing newline). */
  readonly frontMatter: string;
  /** Offset of `frontMatter` inside `source`. */
  readonly frontMatterOffset: number;
  /** Offset of the HTML body inside `source`. */
  readonly bodyOffset: number;
  /** Range of the whole block, opening line included, closing line's newline included. */
  readonly range: SourceRange;
  /** Range of the closing `---` line. */
  readonly closeRange: SourceRange;
}

export interface FrontMatterOptions {
  readonly file: string;
}

const OPEN_RE = /^---[ \t]*(\r?\n|$)/;
/** A closing line inside the block (lines are split on `\n`, so a `\r` may trail). */
const CLOSE_LINE_RE = /^---[ \t]*\r?$/;

/** Removes one trailing `\r?\n` from `text`. */
function stripTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, '');
}

/**
 * Splits a slide source into front matter and body. Returns `null` when the file
 * does not start with `---`. Throws `E003` when the block is never closed.
 */
export function splitFrontMatter(source: string, options: FrontMatterOptions): FrontMatterSplit | null {
  const open = OPEN_RE.exec(source);
  if (!open) return null;

  const openLength = open[0].length;
  const openLine = offsetToLineColumn(source, 0);
  // A fresh non-global regex per line: no `lastIndex` state leaks between calls.
  const rest = source.slice(openLength);
  const close = findCloseLine(rest);
  if (!close) {
    throw new PresentationError({ code: 'E003',
      file: options.file,
      line: openLine.line,
      column: openLine.column,
      message: 'незакрытый блок front matter: нет закрывающей строки `---`',
    });
  }

  const closeStart = openLength + close.start;
  const closeEnd = openLength + close.end;
  const frontMatterRaw = source.slice(openLength, closeStart);
  return {
    frontMatter: stripTrailingNewline(frontMatterRaw),
    frontMatterOffset: openLength,
    bodyOffset: closeEnd,
    range: { start: 0, end: closeEnd },
    closeRange: { start: closeStart, end: closeEnd },
  };
}

/** First line of `text` that is exactly `---` (trailing spaces allowed); offsets relative to `text`. */
function findCloseLine(text: string): { start: number; end: number } | null {
  let offset = 0;
  for (const line of text.split('\n')) {
    if (CLOSE_LINE_RE.test(line)) {
      const lineEnd = offset + line.length;
      return { start: offset, end: lineEnd < text.length ? lineEnd + 1 : lineEnd };
    }
    offset += line.length + 1;
  }
  return null;
}
