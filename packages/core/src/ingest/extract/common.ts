/**
 * Shared helpers of ingest extractors: source file reading with limits,
 * SHA-256, strict UTF-8 decoding and stable `E5xx` errors.
 *
 * @module ingest/extract/common
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';

import { PresentationError } from '../../errors.js';
import { INGEST_LIMITS } from '../limits.js';
import type { ErrorCode } from '../../errors.js';
import type { IngestKind } from '../types.js';

export type IngestErrorCode = Extract<ErrorCode, 'E500' | 'E501' | 'E502' | 'E503' | 'E504'>;

/** Throws a `PresentationError` with an ingest code and stable `details`. */
export function ingestFail(code: IngestErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new PresentationError({ code, message, ...(details !== undefined ? { details } : {}) });
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export interface ExtractedText {
  readonly text: string;
  /** `true` for md/text (ATX headings and fenced code are recognised), `false` otherwise. */
  readonly markdown: boolean;
  readonly title?: string;
}

/** Strict UTF-8 decode (`TextDecoder('utf-8', { fatal: true })`); invalid bytes → E502 `invalid-utf8`. */
export function decodeUtf8Strict(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return ingestFail('E502', 'источник не является корректным UTF-8', { reason: 'invalid-utf8' });
  }
}

export interface FileSource {
  readonly kind: 'md' | 'docx' | 'pdf';
  /** Absolute normalized path (`resolve(cwd, path)`). */
  readonly path: string;
  readonly bytes: Buffer;
  /** SHA-256 hex of the original file bytes. */
  readonly sourceHashHex: string;
}

function extensionOf(path: string): string {
  return extname(path).toLowerCase();
}

/**
 * Validates the extension and reads a regular source file: wrong extension →
 * E500 `extension`; missing file / directory / no permission → E502
 * `read-failed`; larger than MAX_SOURCE_BYTES → E501 `source-bytes`.
 */
export function readSourceFile(kind: 'md' | 'docx' | 'pdf', rawPath: string, cwd: string, allowedExtensions: readonly string[]): FileSource {
  const absPath = resolve(cwd, rawPath);
  const extension = extensionOf(absPath);
  if (!allowedExtensions.includes(extension)) {
    return ingestFail('E500', `неподходящее расширение «${extension || '(нет)'}» для источника ${kind}; ожидается ${allowedExtensions.join(', ')}`, {
      reason: 'extension',
      kind,
      path: absPath,
    });
  }

  let size: number;
  try {
    const stats = statSync(absPath);
    if (!stats.isFile()) {
      return ingestFail('E502', `источник «${absPath}» не является обычным файлом`, { reason: 'read-failed', path: absPath });
    }
    size = stats.size;
  } catch (error) {
    return ingestFail('E502', `не удалось прочитать файл «${absPath}»: ${errorMessage(error)}`, { reason: 'read-failed', path: absPath });
  }
  if (size > INGEST_LIMITS.MAX_SOURCE_BYTES) {
    return ingestFail('E501', `файл «${basename(absPath)}» больше допустимых ${INGEST_LIMITS.MAX_SOURCE_BYTES} байт`, {
      limit: 'source-bytes',
      actual: size,
      max: INGEST_LIMITS.MAX_SOURCE_BYTES,
    });
  }

  let bytes: Buffer;
  try {
    bytes = readFileSync(absPath);
  } catch (error) {
    return ingestFail('E502', `не удалось прочитать файл «${absPath}»: ${errorMessage(error)}`, { reason: 'read-failed', path: absPath });
  }
  if (bytes.length > INGEST_LIMITS.MAX_SOURCE_BYTES) {
    return ingestFail('E501', `файл «${basename(absPath)}» больше допустимых ${INGEST_LIMITS.MAX_SOURCE_BYTES} байт`, {
      limit: 'source-bytes',
      actual: bytes.length,
      max: INGEST_LIMITS.MAX_SOURCE_BYTES,
    });
  }
  return { kind, path: absPath, bytes, sourceHashHex: sha256Hex(bytes) };
}

/** File stem used as the optional `title` for md/docx/pdf when the source has no heading/article title. */
export function sourceStem(absPath: string): string {
  const base = basename(absPath);
  const extension = extname(base);
  const stem = extension === '' ? base : base.slice(0, -extension.length);
  return stem;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Casts the kind of a file source; keeps `IngestKind` referenced from one place. */
export function fileKind(kind: IngestKind): 'md' | 'docx' | 'pdf' {
  if (kind === 'md' || kind === 'docx' || kind === 'pdf') return kind;
  throw new RangeError(`not a file kind: ${kind}`);
}
