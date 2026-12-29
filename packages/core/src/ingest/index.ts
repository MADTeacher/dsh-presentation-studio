/**
 * Ingest of Presentation Studio (T3.3, SPEC §13): deterministic extraction of
 * `md` / `text` / `docx` / `pdf` / `url` sources, normalization, splitting
 * into ≤ 6000-char sections, canonical cache + deck mirror, section reading
 * and deck outline writing. No DSH imports, no embeddings, no model calls.
 *
 * @module ingest
 */

export {
  INGEST_BUILD_DIR,
  INGEST_CACHE_DIR,
  INGEST_CURRENT_FILE,
  INGEST_GENERATED_ID_PATTERN,
  INGEST_ID_PATTERN,
  INGEST_LIMITS,
  INGEST_OUTLINE_FILE,
  INGEST_SECTIONS_FILE,
} from './limits.js';
export type {
  IngestKind,
  IngestPrepared,
  IngestReadResult,
  IngestSection,
  IngestSectionSummary,
  IngestSource,
  IngestStoredSource,
  OutlineWriteResult,
  PrepareIngestOptions,
  ReadabilityExtractor,
  ReadabilityResult,
  StoredSectionsFile,
} from './types.js';
export { normalizeExtractedText } from './normalize.js';
export { findFirstHeading, parseHeadingLine, splitIntoSections } from './split.js';
export { prepareIngest, validateIngestSource } from './prepare.js';
export { readIngestSection } from './read.js';
export type { ReadIngestSectionOptions } from './read.js';
export { writeDeckOutline } from './outline.js';
export type { WriteDeckOutlineOptions } from './outline.js';
export {
  buildStoredSections,
  computeIngestId,
  ensureAttachedMirror,
  ingestCacheDir,
  ingestCacheSectionsPath,
  ingestCurrentPath,
  ingestFallbackOutlinePath,
  ingestMirrorDir,
  ingestMirrorOutlinePath,
  ingestMirrorSectionsPath,
  isIngestId,
  isValidStoredSections,
  parseSectionsText,
  readCurrentIngestId,
  readSectionsCandidate,
  resolveOutlineTarget,
  serializeCurrent,
  serializeSections,
  sourceHashField,
  summarizeSections,
} from './store.js';
export {
  assertUrlAllowed,
  extractFetchedContent,
  extractWithReadability,
  fetchPublicHtml,
  fetchUrl,
  isPrivateAddress,
} from './url.js';
export type {
  DnsLookup,
  FetchedPublicHtml,
  FetchedUrl,
  FetchPublicHtmlOptions,
  UrlContent,
  UrlContentOptions,
  UrlFetchOptions,
  UrlGuardOptions,
  UrlMediaType,
} from './url.js';
