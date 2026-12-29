/**
 * `md` extractor: `.md` / `.markdown` / `.txt` read as UTF-8 text and passed
 * through as Markdown unchanged (normalization happens in `split.ts`). ATX
 * headings become section titles; the first heading (or the file stem) becomes
 * the optional top-level `title`.
 *
 * @module ingest/extract/md
 */

import { readSourceFile, sourceStem, decodeUtf8Strict } from './common.js';
import type { ExtractedText, FileSource } from './common.js';
import { findFirstHeading } from '../split.js';

export const MD_EXTENSIONS = ['.md', '.markdown', '.txt'] as const;

export function readMdFile(rawPath: string, cwd: string): FileSource {
  return readSourceFile('md', rawPath, cwd, MD_EXTENSIONS);
}

export function extractMarkdownFile(file: FileSource): ExtractedText {
  const text = decodeUtf8Strict(file.bytes);
  const heading = findFirstHeading(text);
  return { text, markdown: true, title: heading ?? sourceStem(file.path) };
}
