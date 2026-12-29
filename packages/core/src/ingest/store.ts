/**
 * Ingest storage: ids, cache paths, deterministic `sections.json`, atomic
 * writes and the optional deck mirror / pointer (T3.3 §3).
 *
 * - canonical cache: `<decksRoot>/.ingest/<ingestId>/sections.json`;
 * - deck mirror: `<deckRoot>/build/ingest/<ingestId>/sections.json` (a
 *   byte-for-byte copy), an empty `outline.md` template created only when it
 *   does not exist yet, and `<deckRoot>/build/ingest/current.json` =
 *   `{"ingestId":"<id>"}\n` pointing at the last attached ingest;
 * - `sections.json` is UTF-8, LF, no BOM, `JSON.stringify(doc, null, 2) + "\n"`
 *   with a fixed key order and no timestamps, so identical input gives
 *   identical bytes;
 * - any write failure is `PresentationError E011`; writes go through a temp
 *   file + rename so a failed write does not corrupt the previous file.
 *
 * @module ingest/store
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { PresentationError } from '../errors.js';
import {
  DECK_FILE,
  INGEST_BUILD_DIR,
  INGEST_CACHE_DIR,
  INGEST_CURRENT_FILE,
  INGEST_ID_PATTERN,
  INGEST_LIMITS,
  INGEST_OUTLINE_FILE,
  INGEST_SECTIONS_FILE,
} from './limits.js';
import { errorMessage, ingestFail, sha256Hex } from './extract/common.js';
import type { IngestKind, IngestSection, IngestSectionSummary, IngestStoredSource, StoredSectionsFile } from './types.js';

/* -------------------------------------------------------------------------- */
/* Ids and coordinates                                                         */
/* -------------------------------------------------------------------------- */

/**
 * `ingestId = kind + "-" + sha256(kind + "\n" + sourceKey + "\n" + sourceHash).slice(0, 16)`,
 * where `sourceHash` is the SHA-256 hex of the original bytes, `sourceKey` is
 * the absolute normalized path (files), the final URL after redirects (url) or
 * `"text"` (text).
 */
export function computeIngestId(kind: IngestKind, sourceKey: string, sourceHashHex: string): string {
  const digest = sha256Hex(`${kind}\n${sourceKey}\n${sourceHashHex}`).slice(0, 16);
  return `${kind}-${digest}`;
}

/** `sourceHash` as stored in `sections.json`: `sha256:<64 hex>`. */
export function sourceHashField(sourceHashHex: string): string {
  return `sha256:${sourceHashHex}`;
}

/** Safe `ingestId` for `ingest_read` / `current.json` (no separators, no traversal). */
export function isIngestId(value: unknown): value is string {
  return typeof value === 'string' && INGEST_ID_PATTERN.test(value);
}

export function ingestCacheDir(decksRoot: string, ingestId: string): string {
  return join(decksRoot, INGEST_CACHE_DIR, ingestId);
}

export function ingestCacheSectionsPath(decksRoot: string, ingestId: string): string {
  return join(ingestCacheDir(decksRoot, ingestId), INGEST_SECTIONS_FILE);
}

export function ingestMirrorDir(deckRoot: string, ingestId: string): string {
  return join(deckRoot, ...INGEST_BUILD_DIR.split('/'), ingestId);
}

export function ingestMirrorSectionsPath(deckRoot: string, ingestId: string): string {
  return join(ingestMirrorDir(deckRoot, ingestId), INGEST_SECTIONS_FILE);
}

export function ingestMirrorOutlinePath(deckRoot: string, ingestId: string): string {
  return join(ingestMirrorDir(deckRoot, ingestId), INGEST_OUTLINE_FILE);
}

export function ingestCurrentPath(deckRoot: string): string {
  return join(deckRoot, ...INGEST_BUILD_DIR.split('/'), INGEST_CURRENT_FILE);
}

export function ingestFallbackOutlinePath(deckRoot: string): string {
  return join(deckRoot, ...INGEST_BUILD_DIR.split('/'), INGEST_OUTLINE_FILE);
}

/** Compact pointer `{"ingestId":"<id>"}\n`. */
export function serializeCurrent(ingestId: string): string {
  return `${JSON.stringify({ ingestId })}\n`;
}

/* -------------------------------------------------------------------------- */
/* sections.json: deterministic serialization and validation                   */
/* -------------------------------------------------------------------------- */

/** Fixed key order: `format, ingestId, kind, source, title?, sourceHash, sections, warnings`. */
export function serializeSections(doc: StoredSectionsFile): string {
  const ordered: Record<string, unknown> = {
    format: 1,
    ingestId: doc.ingestId,
    kind: doc.kind,
    source: doc.source,
  };
  if (doc.title !== undefined) ordered['title'] = doc.title;
  ordered['sourceHash'] = doc.sourceHash;
  ordered['sections'] = doc.sections.map(({ idx, title, chars, text }) => ({ idx, title, chars, text }));
  ordered['warnings'] = [...doc.warnings];
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** Builds the stored document with the fixed field order (`title` only when present). */
export function buildStoredSections(input: {
  ingestId: string;
  kind: IngestKind;
  source: IngestStoredSource;
  title?: string;
  sourceHashField: string;
  sections: IngestSection[];
  warnings?: string[];
}): StoredSectionsFile {
  const doc: StoredSectionsFile = {
    format: 1,
    ingestId: input.ingestId,
    kind: input.kind,
    source: input.source,
    ...(input.title !== undefined && input.title !== '' ? { title: input.title } : {}),
    sourceHash: input.sourceHashField,
    sections: input.sections,
    warnings: input.warnings ?? [],
  };
  return doc;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validity of a stored `sections.json` (T3.3 §3): `format === 1`, `ingestId`
 * equals the expected one, `sections` is a non-empty array of at most
 * `MAX_SECTIONS`, `idx` runs 0…N−1 in order, `title` is a string,
 * `chars === text.length` and `text` is a non-empty string. `kind`, `source`,
 * `sourceHash` and `warnings` are not required for reading; `prepareIngest`
 * additionally requires `sourceHash` to match the current source.
 */
export function isValidStoredSections(value: unknown, expectedIngestId: string): value is StoredSectionsFile {
  if (!isPlainObject(value)) return false;
  if (value['format'] !== 1) return false;
  if (typeof value['ingestId'] !== 'string' || value['ingestId'] !== expectedIngestId) return false;
  const sections = value['sections'];
  if (!Array.isArray(sections) || sections.length === 0 || sections.length > INGEST_LIMITS.MAX_SECTIONS) return false;
  return sections.every((section, index) => {
    if (!isPlainObject(section)) return false;
    if (section['idx'] !== index) return false;
    if (typeof section['title'] !== 'string') return false;
    if (typeof section['text'] !== 'string' || section['text'].length === 0) return false;
    return section['chars'] === section['text'].length;
  });
}

/** Parses `sections.json` text; `null` when the text is not valid JSON or fails the validity rules. */
export function parseSectionsText(raw: string, expectedIngestId: string): StoredSectionsFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return isValidStoredSections(parsed, expectedIngestId) ? parsed : null;
}

export type SectionsCandidate =
  | { readonly status: 'missing' }
  | { readonly status: 'corrupt'; readonly path: string }
  | { readonly status: 'ok'; readonly path: string; readonly doc: StoredSectionsFile; readonly bytes: Buffer };

/** Reads one `sections.json` candidate without throwing: missing / corrupt / valid. */
export function readSectionsCandidate(path: string, expectedIngestId: string): SectionsCandidate {
  let bytes: Buffer;
  try {
    if (!statSync(path).isFile()) return { status: 'corrupt', path };
    bytes = readFileSync(path);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { status: 'missing' };
    return { status: 'corrupt', path };
  }
  const doc = parseSectionsText(bytes.toString('utf8'), expectedIngestId);
  if (doc === null) return { status: 'corrupt', path };
  return { status: 'ok', path, doc, bytes };
}

/** Summaries returned by `ingest_prepare` (`idx`, `title`, `chars` only). */
export function summarizeSections(sections: readonly IngestSection[]): IngestSectionSummary[] {
  return sections.map(({ idx, title, chars }) => ({ idx, title, chars }));
}

/* -------------------------------------------------------------------------- */
/* Atomic writes (E011)                                                        */
/* -------------------------------------------------------------------------- */

function ioError(path: string, error: unknown): PresentationError {
  const code = (error as { code?: string } | null)?.code;
  return new PresentationError({
    code: 'E011',
    file: path,
    message: `не удалось записать «${path}»: ${errorMessage(error)}`,
    details: { reason: typeof code === 'string' ? code : 'io' },
    cause: error,
  });
}

function writeAtomic(path: string, data: string | Uint8Array): void {
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw ioError(path, error);
  }
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* temp cleanup is best-effort */
    }
    throw ioError(path, error);
  }
}

/** Writes UTF-8 text through a temp file + rename; any failure → E011. */
export function writeTextAtomic(path: string, text: string): void {
  writeAtomic(path, text);
}

/** Writes bytes through a temp file + rename; any failure → E011. */
export function writeBytesAtomic(path: string, bytes: Uint8Array): void {
  writeAtomic(path, bytes);
}

/* -------------------------------------------------------------------------- */
/* Deck mirror, outline template, current.json                                 */
/* -------------------------------------------------------------------------- */

function sameBytes(path: string, bytes: Uint8Array): boolean {
  try {
    return readFileSync(path).equals(bytes);
  } catch {
    return false;
  }
}

/**
 * Ensures the attached deck mirror for `ingestId`: `build/ingest/<id>/sections.json`
 * equals `cacheBytes` byte-for-byte, `outline.md` exists (an empty template is
 * created only when the file is absent — a written plan is never overwritten),
 * and `current.json` points at `ingestId`. Returns the mirror `sections.json` path.
 */
export function ensureAttachedMirror(deckRoot: string, ingestId: string, cacheBytes: Uint8Array): string {
  const dir = ingestMirrorDir(deckRoot, ingestId);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw ioError(dir, error);
  }
  const mirrorSections = ingestMirrorSectionsPath(deckRoot, ingestId);
  if (!sameBytes(mirrorSections, cacheBytes)) writeBytesAtomic(mirrorSections, cacheBytes);
  const outline = ingestMirrorOutlinePath(deckRoot, ingestId);
  if (!existsSync(outline)) writeTextAtomic(outline, '');
  writeTextAtomic(ingestCurrentPath(deckRoot), serializeCurrent(ingestId));
  return mirrorSections;
}

/** Reads `current.json`; returns its `ingestId` only when it is a valid pointer object and id pattern. */
export function readCurrentIngestId(deckRoot: string): string | undefined {
  let raw: string;
  try {
    raw = readFileSync(ingestCurrentPath(deckRoot), 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const id = parsed['ingestId'];
  return isIngestId(id) ? id : undefined;
}

/**
 * Target of `outline_write`: `<deckRoot>/build/ingest/<id>/outline.md` when
 * `current.json` is valid and `<id>/sections.json` exists, otherwise
 * `<deckRoot>/build/ingest/outline.md`.
 */
export function resolveOutlineTarget(deckRoot: string): string {
  const current = readCurrentIngestId(deckRoot);
  if (current !== undefined) {
    const sections = ingestMirrorSectionsPath(deckRoot, current);
    try {
      if (statSync(sections).isFile()) return ingestMirrorOutlinePath(deckRoot, current);
    } catch {
      /* stale current.json → fallback */
    }
  }
  return ingestFallbackOutlinePath(deckRoot);
}

/** Absolute `deck.yaml` path of a deck directory (read-only marker used by `ingest_read`). */
export function deckMarkerPath(deckRoot: string): string {
  return join(deckRoot, DECK_FILE);
}

/** E502 `corrupt-sections` helper shared by `read.ts` and callers. */
export function corruptSections(ingestId: string): never {
  return ingestFail('E502', `файл разделов ingest «${ingestId}» повреждён или не соответствует формату`, { reason: 'corrupt-sections', ingestId });
}
