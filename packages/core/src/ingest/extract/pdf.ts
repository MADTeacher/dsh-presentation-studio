/**
 * `pdf` extractor: `unpdf@3.1.0` (MIT, bundles the serverless PDF.js
 * 6.5.438 text layer; no `pdfjs-dist`, no `@napi-rs/canvas`) with
 * `verbosity: 0`. Only the text layer is read; there is no OCR. More than
 * `MAX_PDF_PAGES` pages → E501 `pdf-pages`; encrypted → E502 `pdf-encrypted`;
 * broken / unreadable → E502 `pdf-unreadable`; empty text (a scan or an
 * image-only PDF) → E502 `empty-text` with a hint. `loadingTask.destroy()` is
 * awaited in `finally` in every case.
 *
 * @module ingest/extract/pdf
 */

import { extractText, getDocumentProxy } from 'unpdf';

import { errorMessage, ingestFail, readSourceFile, sourceStem } from './common.js';
import type { ExtractedText, FileSource } from './common.js';
import { INGEST_LIMITS } from '../limits.js';

export const PDF_EXTENSIONS = ['.pdf'] as const;

export function readPdfFile(rawPath: string, cwd: string): FileSource {
  return readSourceFile('pdf', rawPath, cwd, PDF_EXTENSIONS);
}

function isPasswordError(error: unknown): boolean {
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  if (candidate === null || typeof candidate !== 'object') return false;
  if (candidate.name === 'PasswordException' || candidate.code === 'PasswordException') return true;
  const message = typeof candidate.message === 'string' ? candidate.message.toLowerCase() : '';
  return message.includes('password') || message.includes('encrypted');
}

export async function extractPdfFile(file: FileSource): Promise<ExtractedText> {
  let pdf: Awaited<ReturnType<typeof getDocumentProxy>> | undefined;
  let text = '';
  try {
    try {
      pdf = await getDocumentProxy(new Uint8Array(file.bytes), { verbosity: 0 });
    } catch (error) {
      if (isPasswordError(error)) {
        return ingestFail('E502', 'PDF защищён паролем — извлечение текста невозможно', { reason: 'pdf-encrypted' });
      }
      return ingestFail('E502', `не удалось открыть PDF: ${errorMessage(error)}`, { reason: 'pdf-unreadable' });
    }

    const pages = pdf.numPages;
    if (pages > INGEST_LIMITS.MAX_PDF_PAGES) {
      return ingestFail('E501', `PDF содержит ${pages} страниц — больше максимума ${INGEST_LIMITS.MAX_PDF_PAGES}`, {
        limit: 'pdf-pages',
        actual: pages,
        max: INGEST_LIMITS.MAX_PDF_PAGES,
      });
    }

    try {
      const extracted = await extractText(pdf, { mergePages: true });
      text = typeof extracted.text === 'string' ? extracted.text : '';
    } catch (error) {
      if (isPasswordError(error)) {
        return ingestFail('E502', 'PDF защищён паролем — извлечение текста невозможно', { reason: 'pdf-encrypted' });
      }
      return ingestFail('E502', `не удалось извлечь текст из PDF: ${errorMessage(error)}`, { reason: 'pdf-unreadable' });
    }
  } finally {
    try {
      await pdf?.loadingTask.destroy();
    } catch {
      /* destroying a failed loading task must not mask the original error */
    }
  }

  if (text.trim() === '') {
    return ingestFail('E502', 'PDF не содержит текстового слоя: это скан или PDF из изображений; OCR не поддерживается — предоставьте текст', {
      reason: 'empty-text',
      hint: 'scanned or image-only PDF; OCR is not supported — provide text',
    });
  }
  // Plain text only (no heading structure is recovered from the PDF): title = file stem.
  return { text, markdown: false, title: sourceStem(file.path) };
}
