/**
 * YAML front end (ADR-02): `yaml` 2.9.1 with the JSON schema — only JSON types,
 * no custom tags, no merge keys. Error positions come from the parser error
 * (`pos` offset / `linePos`) and are reported as 1-based `line:column`.
 *
 * @module yaml
 */

import { Schema, isMap, isScalar, isSeq, parseDocument, type ParseOptions, type DocumentOptions, type SchemaOptions, type Tags } from 'yaml';

import { PresentationError, locationAt, lineStarts } from './errors.js';
import type { SourceRange } from './model.js';

export interface YamlKeyInfo {
  readonly key: string;
  /** Range of the key token in the YAML text. */
  readonly range: SourceRange;
}

export interface YamlParseResult {
  /** Plain JS value (`undefined` for an empty document). */
  readonly data: unknown;
  /** Top-level mapping keys with their ranges (empty for non-mappings). */
  readonly keys: YamlKeyInfo[];
}

export interface YamlParseOptions {
  readonly file: string;
  /** Number of lines that precede `text` inside `file` (front matter starts after `---`). */
  readonly lineOffset?: number;
}

type YamlOptions = ParseOptions & DocumentOptions & SchemaOptions;

/**
 * JSON schema of ADR-02 — with a workaround for `yaml` 2.9.1: its built-in
 * `'json'` schema has no `test` on the `str` tag, so the catch-all
 * `jsonError` tag (`/^/`) matches every plain scalar and `parse()` throws
 * "Unresolved plain scalar" on `id: x`. Dropping that catch-all (the only tag
 * with an empty `tag`) restores the intended behaviour: JSON literals only,
 * everything else is a string; unknown tags surface as `TAG_RESOLVE_FAILED`.
 */
export const JSON_SCHEMA = new Schema({
  schema: 'json',
  customTags: (tags: Tags): Tags => tags.filter((tag) => typeof tag !== 'string' && tag.tag !== ''),
});

/** JSON schema, strict parsing, no custom tags (ADR-02). */
const YAML_OPTIONS: YamlOptions = {
  schema: JSON_SCHEMA,
  prettyErrors: false,
  strict: true,
  uniqueKeys: true,
  // Keep `<<` as an ordinary key at every depth; the `<<` check below rejects it as E002.
  // With merging enabled a nested `<<` would be silently merged away instead of rejected.
  merge: false,
};

function readPosOffset(error: Error & { pos?: unknown }): number | undefined {
  const pos = error.pos;
  if (typeof pos === 'number') return pos;
  if (Array.isArray(pos) && typeof pos[0] === 'number') return pos[0];
  return undefined;
}

function readLinePos(error: Error & { linePos?: unknown }): { line: number; column: number } | undefined {
  const lp = error.linePos;
  if (Array.isArray(lp) && lp.length > 0) {
    const first = lp[0] as { line?: unknown; column?: unknown } | undefined;
    if (first && typeof first.line === 'number' && typeof first.column === 'number') {
      return { line: first.line, column: first.column };
    }
  }
  return undefined;
}

/**
 * First `<<` merge key anywhere in the document: nested maps and sequences, and complex keys
 * (`? { <<: … }`) — a merge key inside a key node is still a merge key.
 */
function findMergeKey(node: unknown): { readonly start: number } | undefined {
  if (isMap(node)) {
    for (const pair of node.items) {
      if (isScalar(pair.key) && pair.key.value === '<<') return { start: pair.key.range?.[0] ?? 0 };
      const inKey = findMergeKey(pair.key);
      if (inKey) return inKey;
      const nested = findMergeKey(pair.value);
      if (nested) return nested;
    }
    return undefined;
  }
  if (isSeq(node)) {
    for (const item of node.items) {
      const nested = findMergeKey(item);
      if (nested) return nested;
    }
  }
  return undefined;
}

function toYamlError(error: unknown, text: string, options: YamlParseOptions): PresentationError {
  const lineOffset = options.lineOffset ?? 0;
  if (error instanceof PresentationError) return error;
  if (!(error instanceof Error)) {
    return new PresentationError({ code: 'E001', file: options.file, message: String(error) });
  }
  const err = error as Error & { code?: string; pos?: unknown; linePos?: unknown };
  const message = err.message.replace(/\s+\(\d+:\d+\)$/, '');
  // Unknown tag (`!!js/...`, `!include`) = outside the JSON schema → E002.
  const code = err.code === 'TAG_RESOLVE_FAILED' && /^Unresolved tag\b/i.test(message) ? 'E002' : 'E001';
  const offset = readPosOffset(err);
  if (offset !== undefined) {
    const loc = locationAt(options.file, text, offset);
    return new PresentationError({ code,
      file: loc.file,
      line: loc.line + lineOffset,
      column: loc.column,
      message,
      details: { yamlCode: err.code ?? null },
    });
  }
  const lp = readLinePos(err);
  if (lp) {
    return new PresentationError({ code,
      file: options.file,
      line: lp.line + lineOffset,
      column: lp.column,
      message,
      details: { yamlCode: err.code ?? null },
    });
  }
  return new PresentationError({ code, file: options.file, message, details: { yamlCode: err.code ?? null } });
}

/** Parses YAML text; throws `PresentationError` (E001/E002) with a position on failure. */
export function parseYaml(text: string, options: YamlParseOptions): YamlParseResult {
  let doc;
  try {
    doc = parseDocument(text, { ...YAML_OPTIONS } as YamlOptions);
  } catch (error) {
    throw toYamlError(error, text, options);
  }
  // Unknown tags are reported by `yaml` as *warnings* (the value is coerced to a
  // string) — for us they are errors; every other warning is an error too.
  const first = doc.errors[0] ?? doc.warnings[0];
  if (first) throw toYamlError(first, text, options);

  const contents = doc.contents;
  const keys: YamlKeyInfo[] = [];
  if (contents && isMap(contents)) {
    for (const pair of contents.items) {
      const key = pair.key;
      const range = pair.key?.range;
      const start = range?.[0] ?? 0;
      const end = range?.[1] ?? start;
      const value = key && 'value' in key ? (key as { value?: unknown }).value : undefined;
      if (value === '<<') {
        const loc = locationAt(options.file, text, start);
        throw new PresentationError({ code: 'E002',
          file: loc.file,
          line: loc.line + (options.lineOffset ?? 0),
          column: loc.column,
          message: 'merge-ключи (`<<`) не разрешены',
        });
      }
      keys.push({ key: String(value ?? ''), range: { start, end } });
    }
  }
  const merge = findMergeKey(contents);
  if (merge) {
    const loc = locationAt(options.file, text, merge.start);
    throw new PresentationError({ code: 'E002',
      file: loc.file,
      line: loc.line + (options.lineOffset ?? 0),
      column: loc.column,
      message: 'merge-ключи (`<<`) не разрешены',
    });
  }
  return { data: doc.toJS(), keys };
}

/** Parses YAML and requires a mapping (object) at the top level; `empty` is allowed if `allowEmpty`. */
export function parseYamlMap(
  text: string,
  options: YamlParseOptions & { readonly code: 'E005' | 'E008'; readonly emptyMessage: string },
): YamlParseResult & { data: Record<string, unknown> } {
  const result = parseYaml(text, options);
  if (result.data === undefined || result.data === null) {
    return { ...result, data: {} };
  }
  if (typeof result.data !== 'object' || Array.isArray(result.data)) {
    const loc = locationAt(options.file, text, 0);
    throw new PresentationError({ code: options.code,
      file: loc.file,
      line: loc.line + (options.lineOffset ?? 0),
      column: loc.column,
      message: `${options.emptyMessage} (получен ${Array.isArray(result.data) ? 'список' : typeof result.data})`,
    });
  }
  return { ...result, data: result.data as Record<string, unknown> };
}

/**
 * Reserved YAML 1.1/1.2 literals that must stay strings when a value is written
 * as a scalar (`true`, `null`, `yes`, `on`, `~`, …).
 */
export const YAML_RESERVED = new Set(['true', 'false', 'null', 'yes', 'no', 'on', 'off', '~']);

/** Conservative plain-scalar whitelist: a letter first, then letters/digits and a few safe symbols. */
const PLAIN_YAML_RE = /^[\p{L}][\p{L}\p{N} ._()+\/-]*$/u;

/** Strings that look like numbers (`123`, `-1.5`, `1e3`, `.5`, `0x1F`) must be quoted. */
const YAML_NUMBER_RE = /^[+-]?(?:0[xX][0-9a-fA-F]+|0[oO][0-7]+|0[bB][01]+|(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/;

/**
 * Writes a front-matter string scalar (ADR-01 §2): plain only when it is
 * unambiguous for YAML readers; reserved literals (`true`, `false`, `null`,
 * `yes`, `no`, `on`, `off`, `~`), number-like strings, empty/leading-space and
 * multiline values are double-quoted JSON strings. Used by `scaffoldSlide` and
 * `setFrontMatter` so both write the same format.
 */
export function yamlScalar(value: string): string {
  // A plain scalar cannot end with a space (YAML trims it), so trailing blanks force quoting.
  if (PLAIN_YAML_RE.test(value) && value === value.trimEnd() && !YAML_RESERVED.has(value.toLowerCase()) && !YAML_NUMBER_RE.test(value)) return value;
  return JSON.stringify(value);
}

export { lineStarts };
