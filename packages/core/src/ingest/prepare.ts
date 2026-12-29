/**
 * `prepareIngest` (T3.3 §1/§3/§4): validates the source, computes the
 * deterministic `ingestId`, checks the canonical cache before running any
 * extractor (or Readability for URLs), extracts + normalizes + splits the
 * text, writes `<decksRoot>/.ingest/<id>/sections.json` and — when attached to
 * a deck — the `build/ingest/<id>/` mirror, outline template and
 * `current.json` pointer.
 *
 * @module ingest/prepare
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';

import { INGEST_LIMITS } from './limits.js';
import { splitIntoSections } from './split.js';
import {
  buildStoredSections,
  computeIngestId,
  ensureAttachedMirror,
  ingestCacheSectionsPath,
  readSectionsCandidate,
  serializeSections,
  sourceHashField,
  summarizeSections,
  writeTextAtomic,
} from './store.js';
import { extractInlineText } from './extract/text.js';
import { extractMarkdownFile, readMdFile } from './extract/md.js';
import { extractDocxFile, readDocxFile } from './extract/docx.js';
import { extractPdfFile, readPdfFile } from './extract/pdf.js';
import { errorMessage, ingestFail, sha256Hex } from './extract/common.js';
import type { ExtractedText, FileSource } from './extract/common.js';
import { extractFetchedContent, fetchUrl } from './url.js';
import type {
  IngestKind,
  IngestPrepared,
  IngestSource,
  IngestStoredSource,
  PrepareIngestOptions,
  ReadabilityExtractor,
} from './types.js';

const INGEST_KINDS: readonly IngestKind[] = ['md', 'docx', 'pdf', 'url', 'text'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates the raw `source` shape (T3.3 §4): known kind, exactly one matching
 * field (`path` for md/docx/pdf, `url` for url, `text` for text), no extra
 * keys, string values. Violations are E500 with a stable `reason`.
 */
export function validateIngestSource(raw: unknown): IngestSource {
  if (!isPlainObject(raw)) {
    return ingestFail('E500', 'source: ожидается объект {kind, path?, url?, text?}', { reason: 'invalid-source' });
  }
  const kindRaw = raw['kind'];
  if (typeof kindRaw !== 'string' || !(INGEST_KINDS as readonly string[]).includes(kindRaw)) {
    return ingestFail('E500', `source.kind: неизвестный вид источника «${String(kindRaw)}»; ожидается md, docx, pdf, url или text`, {
      reason: 'unknown-kind',
      kind: kindRaw ?? null,
    });
  }
  const kind = kindRaw as IngestKind;
  const field = kind === 'url' ? 'url' : kind === 'text' ? 'text' : 'path';
  const allowed = new Set(['kind', field]);
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (!allowed.has(key)) {
      const isSourceField = key === 'path' || key === 'url' || key === 'text';
      return ingestFail('E500', `source: поле «${key}» не подходит для kind «${kind}»`, {
        reason: isSourceField ? 'field-mismatch' : 'unexpected-field',
        field: key,
        kind,
      });
    }
  }
  const value = raw[field];
  if (typeof value !== 'string') {
    return ingestFail('E500', `source.${field}: ожидается строка`, { reason: 'missing-field', field, kind });
  }
  if (field !== 'text' && value === '') {
    return ingestFail('E500', `source.${field}: пустое значение`, { reason: 'missing-field', field, kind });
  }
  if (kind === 'text') return { kind, text: value };
  if (kind === 'url') return { kind, url: value };
  return { kind, path: value };
}

interface ResolvedPrepareOptions {
  readonly source: IngestSource;
  readonly decksRoot: string;
  readonly deckRoot: string | undefined;
  readonly cwd: string;
  readonly fetchImpl: typeof fetch | undefined;
  readonly readabilityExtractor: ReadabilityExtractor | undefined;
}

function resolvePrepareOptions(options: PrepareIngestOptions): ResolvedPrepareOptions {
  if (!isPlainObject(options)) {
    return ingestFail('E500', 'prepareIngest: ожидается объект настроек {source, decksRoot, deckRoot?, cwd?}', { reason: 'invalid-options' });
  }
  const source = validateIngestSource(options.source);
  if (typeof options.decksRoot !== 'string' || options.decksRoot.trim() === '') {
    return ingestFail('E500', 'decksRoot: ожидается непустой путь к корню дек', { reason: 'decks-root' });
  }
  const decksRoot = resolve(options.decksRoot);
  let deckRoot: string | undefined;
  if (options.deckRoot !== undefined) {
    if (typeof options.deckRoot !== 'string' || options.deckRoot.trim() === '') {
      return ingestFail('E500', 'deckRoot: ожидается непустой путь к корню деки', { reason: 'deck-root' });
    }
    const resolvedDeckRoot = resolve(options.deckRoot);
    let isDirectory = false;
    try {
      isDirectory = statSync(resolvedDeckRoot).isDirectory();
    } catch (error) {
      return ingestFail('E500', `deckRoot «${resolvedDeckRoot}» не существует или недоступен: ${errorMessage(error)}`, {
        reason: 'deck-root',
        deckRoot: resolvedDeckRoot,
      });
    }
    if (!isDirectory) {
      return ingestFail('E500', `deckRoot «${resolvedDeckRoot}» не является каталогом`, { reason: 'deck-root', deckRoot: resolvedDeckRoot });
    }
    deckRoot = resolvedDeckRoot;
  }
  let cwd = process.cwd();
  if (options.cwd !== undefined) {
    if (typeof options.cwd !== 'string' || options.cwd.trim() === '') {
      return ingestFail('E500', 'cwd: ожидается непустой путь', { reason: 'invalid-options', field: 'cwd' });
    }
    cwd = resolve(options.cwd);
  }
  if (options.fetchImpl !== undefined && typeof options.fetchImpl !== 'function') {
    return ingestFail('E500', 'fetchImpl: ожидается функция fetch', { reason: 'invalid-options', field: 'fetchImpl' });
  }
  if (options.readabilityExtractor !== undefined && typeof options.readabilityExtractor !== 'function') {
    return ingestFail('E500', 'readabilityExtractor: ожидается функция', { reason: 'invalid-options', field: 'readabilityExtractor' });
  }
  return {
    source,
    decksRoot,
    deckRoot,
    cwd,
    fetchImpl: options.fetchImpl,
    readabilityExtractor: options.readabilityExtractor,
  };
}

/**
 * Prepares ingest material: extract → normalize → split → cache (and mirror
 * when `deckRoot` is given). Repeating the call for an unchanged source returns
 * the same `ingestId` with `cached: true` and runs no extractor / Readability /
 * splitting; a changed file, text or URL body gives a new id.
 */
export async function prepareIngest(options: PrepareIngestOptions): Promise<IngestPrepared> {
  const { source, decksRoot, deckRoot, cwd, fetchImpl, readabilityExtractor } = resolvePrepareOptions(options);
  const kind = source.kind;

  let ingestId: string;
  let sourceHashHex: string;
  let storedSource: IngestStoredSource;
  let extract: () => Promise<ExtractedText>;

  if (kind === 'text') {
    const rawText = source.text as string;
    const bytes = Buffer.from(rawText, 'utf8');
    if (bytes.length > INGEST_LIMITS.MAX_SOURCE_BYTES) {
      return ingestFail('E501', `текст источника больше допустимых ${INGEST_LIMITS.MAX_SOURCE_BYTES} байт в UTF-8`, {
        limit: 'source-bytes',
        actual: bytes.length,
        max: INGEST_LIMITS.MAX_SOURCE_BYTES,
      });
    }
    if (rawText.length > INGEST_LIMITS.MAX_TEXT_CHARS) {
      return ingestFail('E501', `текст источника длиннее допустимых ${INGEST_LIMITS.MAX_TEXT_CHARS} символов`, {
        limit: 'text-chars',
        actual: rawText.length,
        max: INGEST_LIMITS.MAX_TEXT_CHARS,
      });
    }
    if (rawText.trim() === '') {
      return ingestFail('E500', 'source.text: пустой или состоящий из пробелов текст', { reason: 'empty-text' });
    }
    sourceHashHex = sha256Hex(bytes);
    storedSource = { kind: 'text', chars: rawText.length };
    ingestId = computeIngestId('text', 'text', sourceHashHex);
    extract = async () => extractInlineText(rawText);
  } else if (kind === 'url') {
    const fetched = await fetchUrl(source.url as string, fetchImpl !== undefined ? { fetchImpl } : {});
    sourceHashHex = sha256Hex(fetched.body);
    storedSource = { kind: 'url', url: fetched.finalUrl };
    ingestId = computeIngestId('url', fetched.finalUrl, sourceHashHex);
    extract = async (): Promise<ExtractedText> => {
      const content = await extractFetchedContent(fetched, readabilityExtractor !== undefined ? { readabilityExtractor } : {});
      return {
        text: content.text,
        markdown: false,
        ...(content.title !== undefined ? { title: content.title } : {}),
      };
    };
  } else {
    let file: FileSource;
    if (kind === 'md') file = readMdFile(source.path as string, cwd);
    else if (kind === 'docx') file = readDocxFile(source.path as string, cwd);
    else file = readPdfFile(source.path as string, cwd);
    sourceHashHex = file.sourceHashHex;
    storedSource = { kind, path: file.path };
    ingestId = computeIngestId(kind, file.path, sourceHashHex);
    if (kind === 'md') extract = async () => extractMarkdownFile(file);
    else if (kind === 'docx') extract = () => extractDocxFile(file);
    else extract = () => extractPdfFile(file);
  }

  const expectedHash = sourceHashField(sourceHashHex);
  const cachePath = ingestCacheSectionsPath(decksRoot, ingestId);
  const candidate = readSectionsCandidate(cachePath, ingestId);
  if (candidate.status === 'ok' && typeof candidate.doc.sourceHash === 'string' && candidate.doc.sourceHash === expectedHash) {
    const path = deckRoot !== undefined ? ensureAttachedMirror(deckRoot, ingestId, candidate.bytes) : cachePath;
    return { ingestId, sections: summarizeSections(candidate.doc.sections), path, cached: true };
  }

  const extracted = await extract();
  if (extracted.text.length > INGEST_LIMITS.MAX_TEXT_CHARS) {
    return ingestFail('E501', `извлечённый текст длиннее допустимых ${INGEST_LIMITS.MAX_TEXT_CHARS} символов`, {
      limit: 'text-chars',
      actual: extracted.text.length,
      max: INGEST_LIMITS.MAX_TEXT_CHARS,
    });
  }
  const sections = splitIntoSections(extracted.text, { markdown: extracted.markdown });
  const title = extracted.title !== undefined && extracted.title.trim() !== '' ? extracted.title.trim() : undefined;
  const doc = buildStoredSections({
    ingestId,
    kind,
    source: storedSource,
    ...(title !== undefined ? { title } : {}),
    sourceHashField: expectedHash,
    sections,
  });
  const serialized = serializeSections(doc);
  writeTextAtomic(cachePath, serialized);

  let path = cachePath;
  if (deckRoot !== undefined) {
    path = ensureAttachedMirror(deckRoot, ingestId, Buffer.from(serialized, 'utf8'));
  }
  return { ingestId, sections: summarizeSections(sections), path, cached: false };
}
