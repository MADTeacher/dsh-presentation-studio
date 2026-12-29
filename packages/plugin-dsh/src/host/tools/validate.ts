/**
 * Manual runtime validation of tool arguments (T2.2 §3): every failure is
 * `E400 INVALID_ARGUMENT` with `details.param`, returned to the model as an
 * envelope by the tool (never thrown through `execute`).
 *
 * The JSON Schema of `schemas.ts` is a hint for the model, not a host
 * validator: DSH does not guarantee server-side validation. Three enum-like
 * fields are intentionally checked for type/non-emptiness only, so an unknown
 * value reaches the component that owns its error code:
 * - `layout` → `scaffoldSlide` → `E200`;
 * - `guide_read.topic` → `readGuide` → `E404`;
 * - `theme` → `DeckService.themeSet` (`E405`) / `createDeck` (`E202`).
 * `export_run.targets` IS validated here (`html` | `pdf`, non-empty, unique).
 *
 * `deckId` is only type-checked: a bad slug must reach the service (`E407`)
 * or a missing deck must yield `E401`; `slideId` is not restricted either
 * (`E402` when unknown).
 *
 * @module host/tools/validate
 */

import type { Op } from '@prs/core';

import type { ExportTarget } from '../contracts.js';
import { HostError, PRS_ERROR_CODES } from '../errors.js';
import type {
  DeckCreateInput,
  DeckOnlyInput,
  DeckReorderInput,
  ExportRunInput,
  GuideReadInput,
  HighlightSetInput,
  IngestKind,
  IngestPrepareInput,
  IngestReadInput,
  LintRunInput,
  OutlineWriteInput,
  SlideCreateInput,
  SlideDeleteInput,
  SlidePatchInput,
  SlideReadInput,
  SlideRenderInput,
  ThemeSetInput,
} from './types.js';

/** The five `ingest_prepare.source.kind` values (stage 3; validated now, then `E405`). */
export const INGEST_KINDS = ['md', 'docx', 'pdf', 'url', 'text'] as const;

/** Recommended maximum of `highlight_set.elementIds` (the schema carries the same `maxItems`). */
export const MAX_HIGHLIGHT_ELEMENTS = 256;

const INVALID = PRS_ERROR_CODES.INVALID_ARGUMENT;

function invalid(param: string, message: string): HostError {
  return new HostError(INVALID, message, { param });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** `undefined` counts as an empty argument object (for tools without parameters); anything else must be a plain object. */
function asArgs(tool: string, args: unknown): Record<string, unknown> {
  if (args === undefined) return {};
  if (!isPlainObject(args)) throw invalid('args', `${tool}: аргументы должны быть JSON-объектом`);
  return args;
}

/** Rejects unexpected keys and missing (or `undefined`) required keys. */
function checkKeys(tool: string, args: Record<string, unknown>, required: readonly string[], optional: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw invalid(key, `${tool}: лишний аргумент «${key}»`);
    }
  }
  for (const key of required) {
    if (args[key] === undefined) throw invalid(key, `${tool}: не хватает обязательного аргумента «${key}»`);
  }
}

function requireString(tool: string, args: Record<string, unknown>, key: string, nonEmpty = false): string {
  const value = args[key];
  if (typeof value !== 'string') throw invalid(key, `${tool}: ${key} — ожидается строка`);
  if (nonEmpty && value === '') throw invalid(key, `${tool}: ${key} — ожидается непустая строка`);
  return value;
}

function optionalString(tool: string, args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalid(key, `${tool}: ${key} — ожидается строка`);
  return value;
}

function requireInteger(tool: string, args: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = args[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw invalid(key, `${tool}: ${key} — ожидается целое число от ${min} до ${max}`);
  }
  return value;
}

/* -------------------------------------------------------------------------- */
/* Per-tool validators                                                         */
/* -------------------------------------------------------------------------- */

/** `deck_list`, `selection_get`: no parameters at all. */
export function validateNoArgs(tool: string, args: unknown): Record<string, never> {
  checkKeys(tool, asArgs(tool, args), [], []);
  return {};
}

/** `deck_create`: `title` (non-empty string; multi-line goes to core → `E202`), optional `slug`, `theme`. */
export function validateDeckCreate(args: unknown): DeckCreateInput {
  const tool = 'deck_create';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['title'], ['slug', 'theme']);
  const title = requireString(tool, a, 'title', true);
  const slug = optionalString(tool, a, 'slug');
  const theme = optionalString(tool, a, 'theme');
  return { title, ...(slug !== undefined ? { slug } : {}), ...(theme !== undefined ? { theme } : {}) };
}

/** `deck_manifest`: `deckId` only. */
export function validateDeckManifest(args: unknown): DeckOnlyInput {
  const tool = 'deck_manifest';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId'], []);
  return { deckId: requireString(tool, a, 'deckId') };
}

/** `slide_read`: `deckId`, `slideId`, optional `withSource` (boolean, default false). */
export function validateSlideRead(args: unknown): SlideReadInput {
  const tool = 'slide_read';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'slideId'], ['withSource']);
  const deckId = requireString(tool, a, 'deckId');
  const slideId = requireString(tool, a, 'slideId');
  const withSource = a['withSource'];
  if (withSource !== undefined && typeof withSource !== 'boolean') {
    throw invalid('withSource', `${tool}: withSource — ожидается boolean`);
  }
  return { deckId, slideId, ...(withSource !== undefined ? { withSource } : {}) };
}

/** `slide_create`: `deckId`, `layout` (non-empty string; unknown → core `E200`), optional `after`, `title`. */
export function validateSlideCreate(args: unknown): SlideCreateInput {
  const tool = 'slide_create';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'layout'], ['after', 'title']);
  const deckId = requireString(tool, a, 'deckId');
  const layout = requireString(tool, a, 'layout', true);
  const after = optionalString(tool, a, 'after');
  const title = optionalString(tool, a, 'title');
  return {
    deckId,
    layout,
    ...(after !== undefined ? { after } : {}),
    ...(title !== undefined ? { title } : {}),
  };
}

/** `slide_patch`: `deckId`, `slideId`, `ops` (non-empty array of plain objects; op shapes are the core's job). */
export function validateSlidePatch(args: unknown): SlidePatchInput {
  const tool = 'slide_patch';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'slideId', 'ops'], []);
  const deckId = requireString(tool, a, 'deckId');
  const slideId = requireString(tool, a, 'slideId');
  const ops = a['ops'];
  if (!Array.isArray(ops) || ops.length === 0) throw invalid('ops', `${tool}: ops — ожидается непустой массив операций`);
  ops.forEach((op, index) => {
    if (!isPlainObject(op)) throw invalid(`ops[${index}]`, `${tool}: ops[${index}] — ожидается объект операции`);
  });
  return { deckId, slideId, ops: ops as unknown as Op[] };
}

/** `slide_delete`: `deckId`, `slideId`. */
export function validateSlideDelete(args: unknown): SlideDeleteInput {
  const tool = 'slide_delete';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'slideId'], []);
  return { deckId: requireString(tool, a, 'deckId'), slideId: requireString(tool, a, 'slideId') };
}

/**
 * `deck_reorder`: `deckId`, `order` — an array of strings. Whether it is a
 * permutation of the deck's slide ids is checked against the deck
 * (`mutations.reorderDeck` → `E400` with `details.expected`).
 */
export function validateDeckReorder(args: unknown): DeckReorderInput {
  const tool = 'deck_reorder';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'order'], []);
  const deckId = requireString(tool, a, 'deckId');
  const raw = a['order'];
  if (!Array.isArray(raw)) throw invalid('order', `${tool}: order — ожидается массив slideId`);
  const order: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw invalid('order', `${tool}: order — ожидается массив строк (slideId)`);
    order.push(item);
  }
  return { deckId, order };
}

/** `lint_run`: `deckId`, optional `slideIds` (non-empty array of unique non-empty strings). */
export function validateLintRun(args: unknown): LintRunInput {
  const tool = 'lint_run';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId'], ['slideIds']);
  const deckId = requireString(tool, a, 'deckId');
  const raw = a['slideIds'];
  if (raw === undefined) return { deckId };
  if (!Array.isArray(raw) || raw.length === 0) throw invalid('slideIds', `${tool}: slideIds — ожидается непустой массив строк`);
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item === '') throw invalid('slideIds', `${tool}: slideIds — ожидается массив непустых строк`);
    if (seen.has(item)) throw invalid('slideIds', `${tool}: slideIds — идентификатор «${item}» повторяется`);
    seen.add(item);
  }
  return { deckId, slideIds: [...seen] };
}

/** `slide_render`: `deckId`, `slideId`, optional `width` (integer 1..3840, default 768). */
export function validateSlideRender(args: unknown): SlideRenderInput {
  const tool = 'slide_render';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'slideId'], ['width']);
  const deckId = requireString(tool, a, 'deckId');
  const slideId = requireString(tool, a, 'slideId');
  const width = a['width'] === undefined ? 768 : requireInteger(tool, a, 'width', 1, 3840);
  return { deckId, slideId, width };
}

/** `export_run`: `deckId`, `targets` (non-empty unique `html`|`pdf`), optional `allowErrors` (boolean). */
export function validateExportRun(args: unknown): ExportRunInput {
  const tool = 'export_run';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'targets'], ['allowErrors']);
  const deckId = requireString(tool, a, 'deckId');
  const raw = a['targets'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('targets', `${tool}: targets — ожидается непустой массив из "html" | "pdf"`);
  }
  const targets: ExportTarget[] = [];
  for (const item of raw) {
    if (item !== 'html' && item !== 'pdf') {
      throw invalid('targets', `${tool}: targets — неизвестная цель ${JSON.stringify(item)} (допустимо: "html", "pdf")`);
    }
    if (targets.includes(item)) throw invalid('targets', `${tool}: targets — цель "${item}" указана дважды`);
    targets.push(item);
  }
  const allowErrors = a['allowErrors'];
  if (allowErrors !== undefined && typeof allowErrors !== 'boolean') {
    throw invalid('allowErrors', `${tool}: allowErrors — ожидается boolean`);
  }
  return { deckId, targets, ...(allowErrors !== undefined ? { allowErrors } : {}) };
}

/** `guide_read`: `topic` — a non-empty string; an unknown topic reaches `readGuide` → `E404`. */
export function validateGuideRead(args: unknown): GuideReadInput {
  const tool = 'guide_read';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['topic'], []);
  return { topic: requireString(tool, a, 'topic', true) };
}

/**
 * `ingest_prepare`: general shape only — `source` is an object with a valid
 * `kind`, no extra keys, string `path`/`url`/`text` when present; optional
 * `deckId`. The tool then returns `E405` (stage 3, T3.3).
 */
export function validateIngestPrepare(args: unknown): IngestPrepareInput {
  const tool = 'ingest_prepare';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['source'], ['deckId']);
  const raw = a['source'];
  if (!isPlainObject(raw)) throw invalid('source', `${tool}: source — ожидается объект {kind, path?, url?, text?}`);
  for (const key of Object.keys(raw)) {
    if (key !== 'kind' && key !== 'path' && key !== 'url' && key !== 'text') {
      throw invalid(`source.${key}`, `${tool}: лишний ключ «${key}» в source`);
    }
  }
  const kind = raw['kind'];
  if (typeof kind !== 'string' || !(INGEST_KINDS as readonly string[]).includes(kind)) {
    throw invalid('source.kind', `${tool}: source.kind — ожидается одно из: ${INGEST_KINDS.join(', ')}`);
  }
  const source: { kind: IngestKind; path?: string; url?: string; text?: string } = { kind: kind as IngestKind };
  for (const key of ['path', 'url', 'text'] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw invalid(`source.${key}`, `${tool}: source.${key} — ожидается строка`);
    source[key] = value;
  }
  const deckId = optionalString(tool, a, 'deckId');
  return { source, ...(deckId !== undefined ? { deckId } : {}) };
}

/** `ingest_read`: `ingestId` (non-empty string), `sectionIdx` (integer ≥ 0). Then `E405`. */
export function validateIngestRead(args: unknown): IngestReadInput {
  const tool = 'ingest_read';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['ingestId', 'sectionIdx'], []);
  const ingestId = requireString(tool, a, 'ingestId', true);
  const sectionIdx = requireInteger(tool, a, 'sectionIdx', 0, Number.MAX_SAFE_INTEGER);
  return { ingestId, sectionIdx };
}

/** `outline_write`: `deckId`, `markdown` (non-empty string). Then `E405`. */
export function validateOutlineWrite(args: unknown): OutlineWriteInput {
  const tool = 'outline_write';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'markdown'], []);
  return { deckId: requireString(tool, a, 'deckId'), markdown: requireString(tool, a, 'markdown', true) };
}

/** `theme_set`: `deckId`, `theme` — a non-empty string; a non-`default` theme reaches the service → `E405`. */
export function validateThemeSet(args: unknown): ThemeSetInput {
  const tool = 'theme_set';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'theme'], []);
  return { deckId: requireString(tool, a, 'deckId'), theme: requireString(tool, a, 'theme', true) };
}

/**
 * `highlight_set`: `deckId`, `slideId`, `elementIds` — an array of unique
 * non-empty strings (empty = clear, at most 256). Unknown element ids are
 * checked by the service against the slide (`E400` with `details.unknown`).
 */
export function validateHighlightSet(args: unknown): HighlightSetInput {
  const tool = 'highlight_set';
  const a = asArgs(tool, args);
  checkKeys(tool, a, ['deckId', 'slideId', 'elementIds'], []);
  const deckId = requireString(tool, a, 'deckId');
  const slideId = requireString(tool, a, 'slideId');
  const raw = a['elementIds'];
  if (!Array.isArray(raw)) throw invalid('elementIds', `${tool}: elementIds — ожидается массив строк`);
  if (raw.length > MAX_HIGHLIGHT_ELEMENTS) {
    throw invalid('elementIds', `${tool}: elementIds — не более ${MAX_HIGHLIGHT_ELEMENTS} элементов`);
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item === '') throw invalid('elementIds', `${tool}: elementIds — ожидается массив непустых строк`);
    if (seen.has(item)) throw invalid('elementIds', `${tool}: elementIds — идентификатор «${item}» повторяется`);
    seen.add(item);
  }
  return { deckId, slideId, elementIds: [...seen] };
}
