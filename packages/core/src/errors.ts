/**
 * Errors and warnings of Presentation Studio (SPEC §3, ADR-01).
 *
 * Every error carries a stable `code` (documented in `packages/core/README.md`),
 * a human-readable `message` and — when the error is bound to a file — the
 * 1-based `line`/`column` of the offending character. Positions are counted from
 * the start of the file, front matter included (ADR-01 §1).
 *
 * Code ranges: `E0xx` — deck reading / model (T1.1), slide patches (E012–E019)
 * and deck-level slide id uniqueness (E022, T1.2b); `E1xx` — render engine
 * (T1.5a: E100 launch, E101 page/render, E102 timeout, E103 argument, E104 mermaid);
 * `E2xx` — validation (front matter, HTML subset, slots, styles, data-id, tokens),
 * layout catalog and scaffold / deck creation (T1.2, T1.2b: E200–E224);
 * `E3xx` — export / CLI;
 * `E5xx` — ingest (T3.3: E500 invalid source, E501 limit, E502 extraction failed,
 * E503 URL blocked, E504 not found);
 * `E6xx` — content compilation (T1.3: E600 mermaid, E601 image missing, E602 katex, E603 shiki, E604 unsafe link).
 *
 * @module errors
 */

import { relative } from 'node:path';

import type { SourceRange } from './model.js';

export const ERROR_CODES = {
  E001: 'YAML_PARSE',
  E002: 'YAML_TAG',
  E003: 'FRONTMATTER_UNCLOSED',
  E004: 'FRONTMATTER_UNKNOWN_KEY',
  E005: 'FRONTMATTER_SHAPE',
  E006: 'DECK_FORMAT_UNSUPPORTED',
  E007: 'DECK_UNKNOWN_KEY',
  E008: 'DECK_FIELD_INVALID',
  E009: 'SLIDE_NUMBER_DUPLICATE',
  E010: 'NOT_FOUND',
  E011: 'IO_ERROR',
  // E0xx — slide_patch operations (T1.1b)
  E012: 'PATCH_ELEMENT_NOT_FOUND',
  E013: 'PATCH_SLIDE_NOT_FREE',
  E014: 'PATCH_OP_INVALID',
  E015: 'PATCH_RANGE_INVALID',
  E016: 'PATCH_SLOT_NOT_FOUND',
  E017: 'PATCH_MOVE_FORBIDDEN',
  E018: 'PATCH_APPLY_MISMATCH',
  E019: 'PATCH_VALIDATION_FAILED',
  // E0xx — deck-level slide id uniqueness (T1.2b)
  E022: 'SLIDE_ID_DUPLICATE',
  // E1xx — render engine (T1.5a)
  E100: 'ENGINE_LAUNCH',
  E101: 'ENGINE_RENDER',
  E102: 'ENGINE_TIMEOUT',
  E103: 'ENGINE_ARGUMENT',
  E104: 'ENGINE_MERMAID',
  // E2xx — validation, layout catalog, scaffold / deck creation (T1.2)
  E200: 'LAYOUT_UNKNOWN',
  E201: 'LAYOUT_INVALID',
  E202: 'SCAFFOLD_ARGUMENT',
  E203: 'DECK_SLUG_REQUIRED',
  E204: 'DECK_SLUG_INVALID',
  E205: 'DECK_EXISTS',
  E206: 'GIT_FAILED',
  E210: 'TAG_FORBIDDEN',
  E211: 'ATTRIBUTE_FORBIDDEN',
  E212: 'SLOT_INVALID',
  E213: 'SLOT_EMPTY',
  E214: 'STYLE_FORBIDDEN',
  E215: 'LOCKED_FORBIDDEN',
  E216: 'IMAGE_SRC_INVALID',
  E217: 'FRAGMENT_FORBIDDEN',
  E218: 'CODE_LANGUAGE_MISSING',
  E219: 'TOKENS_CSS_INVALID',
  E220: 'TOKENS_BUNDLE_INVALID',
  // E2xx — front matter / data-id validation (T1.2b), validation adapter (T1.5b)
  E221: 'FRONTMATTER_INVALID',
  E222: 'SLIDE_ID_INVALID',
  E223: 'DATA_ID_INVALID',
  E224: 'DATA_ID_DUPLICATE',
  E225: 'VALIDATION_FAILED',
  // E3xx — export (T1.6 a2)
  E300: 'EXPORT_BLOCKED',
  E301: 'EXPORT_CHECK_FAILED',
  E302: 'EXPORT_ARGUMENT',
  E303: 'EXPORT_PDF_PAGES',
  E304: 'EXPORT_IO',
  // E5xx — ingest (T3.3, SPEC §13)
  E500: 'INGEST_INVALID_SOURCE',
  E501: 'INGEST_LIMIT',
  E502: 'INGEST_EXTRACTION_FAILED',
  E503: 'INGEST_URL_BLOCKED',
  E504: 'INGEST_NOT_FOUND',
  // E6xx — content compilation (T1.3)
  E600: 'CONTENT_MERMAID',
  E601: 'CONTENT_IMAGE_MISSING',
  E602: 'CONTENT_KATEX',
  E603: 'CONTENT_SHIKI',
  E604: 'CONTENT_LINK_UNSAFE',
} as const;

export type ErrorCode = keyof typeof ERROR_CODES;

export const WARNING_CODES = {
  W001: 'SLIDE_FILE_IGNORED',
  W002: 'SLIDE_NUMBER_GAP',
} as const;

export type WarningCode = keyof typeof WARNING_CODES;

export interface ErrorLocation {
  readonly file?: string | undefined;
  /** 1-based line, counted from the start of the file (front matter included). */
  readonly line?: number | undefined;
  /** 1-based column in UTF-16 code units. */
  readonly column?: number | undefined;
}

export interface PresentationErrorInit extends ErrorLocation {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Record<string, unknown> | undefined;
  readonly cause?: unknown;
}

/** A location with all three fields known. */
export interface PreciseLocation {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

/** Flat JSON form of an error: a missing location field is `null`, never an invented value. */
export interface PresentationErrorJson {
  readonly code: ErrorCode;
  readonly message: string;
  readonly file: string | null;
  readonly line: number | null;
  readonly column: number | null;
  readonly details: Record<string, unknown>;
}

export class PresentationError extends Error {
  override readonly name = 'PresentationError';
  readonly code: ErrorCode;
  readonly file: string | undefined;
  readonly line: number | undefined;
  readonly column: number | undefined;
  readonly details: Record<string, unknown> | undefined;

  /** The only form (T1.1c): `{ code, message, file?, line?, column?, details?, cause? }`. */
  constructor(init: PresentationErrorInit) {
    super(init.message, { cause: init.cause });
    this.code = init.code;
    this.file = init.file;
    this.line = init.line;
    this.column = init.column;
    this.details = init.details;
  }

  /** `file:line:column` when known, otherwise `file` or `<unknown>`. */
  get location(): string {
    const file = this.file ?? '<unknown>';
    return this.line !== undefined && this.column !== undefined
      ? `${file}:${this.line}:${this.column}`
      : file;
  }

  get codeName(): string {
    return `${this.code} ${ERROR_CODES[this.code]}`;
  }

  override toString(): string {
    return `${this.code} ${ERROR_CODES[this.code]} at ${this.location}: ${this.message}`;
  }

  toJSON(): PresentationErrorJson {
    return {
      code: this.code,
      message: this.message,
      file: this.file ?? null,
      line: this.line ?? null,
      column: this.column ?? null,
      details: this.details ?? {},
    };
  }
}

export interface PresentationWarning {
  readonly code: WarningCode;
  readonly message: string;
  readonly file: string;
  readonly details?: Record<string, unknown> | undefined;
  readonly cause?: unknown;
}

/** Builds a line-start table for `text` (used to convert offsets to `line:column`). */
export function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\n') {
      starts.push(i + 1);
    } else if (ch === '\r' && text[i + 1] !== '\n') {
      starts.push(i + 1);
    }
  }
  return starts;
}

/** Converts a UTF-16 offset in `text` into a 1-based `{ line, column }`. */
export function offsetToLineColumn(text: string, offset: number, starts?: number[]): { line: number; column: number } {
  const table = starts ?? lineStarts(text);
  const clamped = Math.max(0, Math.min(offset, text.length));
  // Binary search for the last line start <= offset.
  let lo = 0;
  let hi = table.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if ((table[mid] as number) <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: clamped - (table[lo] as number) + 1 };
}

/** Location for an offset (or range start) in `text`. */
export function locationAt(file: string, text: string, offset: number, starts?: number[]): PreciseLocation {
  const { line, column } = offsetToLineColumn(text, offset, starts);
  return { file, line, column };
}

export function locationOfRange(file: string, text: string, range: SourceRange, starts?: number[]): PreciseLocation {
  return locationAt(file, text, range.start, starts);
}

/**
 * Re-throws Node I/O failures as `E011` PresentationError. With `root` (the deck root)
 * the reported `file` is relative to it (`deck.yaml`, `slides/NN-x.html`).
 */
export function wrapIoError(file: string, error: unknown, root?: string): never {
  if (error instanceof PresentationError) throw error;
  const code = (error as { code?: string } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  const shown = root === undefined ? file : relative(root, file).split('\\').join('/');
  throw new PresentationError({ code: 'E011', file: shown, message, details: { reason: code } });
}
/** Коды ошибок движка рендера (T1.5a) — те же E100–E104, что в ERROR_CODES. */
export const ENGINE_ERROR = {
  launch: 'E100',
  render: 'E101',
  timeout: 'E102',
  argument: 'E103',
  mermaid: 'E104',
} as const;
