/**
 * `docx` extractor: `word-extractor@1.0.4` (pure JS, MIT) reads the zipped
 * `word/document.xml` and returns plain body text (`getBody()`). Heading
 * structure is not preserved, so sections are split by length/paragraphs
 * (`markdown: false`). Broken zip / unreadable XML → E502 `docx-unreadable`;
 * empty body → E502 `empty-text`.
 *
 * @module ingest/extract/docx
 */

// `word-extractor` ships no types. The ambient declaration lives at `ingest/word-extractor.d.ts`
// (the task contract); this reference pulls it into any program that compiles core sources
// transitively (e.g. the plugin-dsh typecheck, which imports `@prs/core` as source).
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- local ambient .d.ts for an untyped CJS package
/// <reference path="../word-extractor.d.ts" />

import WordExtractor from 'word-extractor';

import { errorMessage, ingestFail, readSourceFile, sourceStem } from './common.js';
import type { ExtractedText, FileSource } from './common.js';

export const DOCX_EXTENSIONS = ['.docx'] as const;

export function readDocxFile(rawPath: string, cwd: string): FileSource {
  return readSourceFile('docx', rawPath, cwd, DOCX_EXTENSIONS);
}

export async function extractDocxFile(file: FileSource): Promise<ExtractedText> {
  let body: string;
  try {
    const document = await new WordExtractor().extract(file.bytes);
    body = document.getBody();
  } catch (error) {
    return ingestFail('E502', `не удалось извлечь текст из DOCX: ${errorMessage(error)}`, { reason: 'docx-unreadable' });
  }
  if (typeof body !== 'string' || body.trim() === '') {
    return ingestFail('E502', 'DOCX не содержит текста', { reason: 'empty-text' });
  }
  // Plain text only: DOCX headings are not extracted, so the file stem is the title.
  return { text: body, markdown: false, title: sourceStem(file.path) };
}
