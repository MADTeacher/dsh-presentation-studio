/**
 * Limits, id patterns and storage names of ingest (T3.3, SPEC §13, T3.3 §2).
 *
 * All limits are hard: they are checked before or while reading the source, so
 * an oversized source never gets fully buffered / extracted. `INGEST_LIMITS`
 * is frozen and re-exported from `@prs/core` for tests and callers.
 *
 * @module ingest/limits
 */

/** Hard limits of `ingest_prepare` / `ingest_read` / `outline_write`. */
export const INGEST_LIMITS = Object.freeze({
  /** Max size of a source file (md/docx/pdf) and of inline `text` in UTF-8 bytes: 20 MiB. */
  MAX_SOURCE_BYTES: 20 * 1024 * 1024,
  /** Max size of a URL response body (HTML): 5 MiB. */
  MAX_URL_BYTES: 5 * 1024 * 1024,
  /** Max length of `source.text` and of any extracted text before splitting: 1_500_000 code units. */
  MAX_TEXT_CHARS: 1_500_000,
  /** Max number of pages in a PDF; more → E501. */
  MAX_PDF_PAGES: 300,
  /** Target and hard maximum size of one section: 6000 code units. */
  TARGET_SECTION_CHARS: 6000,
  /** Max number of sections after splitting; more → E501. */
  MAX_SECTIONS: 400,
  /** `ingest_read`: a longer section is cut to this many code units with a trailing `…`. */
  MAX_READ_CHARS: 8000,
  /** Max length of `outline_write.markdown` in UTF-16 code units: 100_000. */
  MAX_OUTLINE_CHARS: 100_000,
  /** Max number of HTTP redirects followed manually for one URL. */
  MAX_URL_REDIRECTS: 5,
  /** Timeout of one URL (fetch + redirects), ms. */
  URL_TIMEOUT_MS: 20_000,
} as const);

/** Safe `ingestId` accepted by `ingest_read` / `outline_write` pointers: no traversal, no separators. */
export const INGEST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Shape of an id produced by `prepareIngest`: `<kind>-<16 hex>`. */
export const INGEST_GENERATED_ID_PATTERN = /^(md|docx|pdf|url|text)-[0-9a-f]{16}$/;

/** Hidden cache directory under `decksRoot`. */
export const INGEST_CACHE_DIR = '.ingest';
/** Deck-relative directory of the attached mirror: `<deckRoot>/build/ingest`. */
export const INGEST_BUILD_DIR = 'build/ingest';
export const INGEST_SECTIONS_FILE = 'sections.json';
export const INGEST_OUTLINE_FILE = 'outline.md';
export const INGEST_CURRENT_FILE = 'current.json';
/** File name of a deck marker (a directory without it is not a deck for `ingest_read` mirrors). */
export const DECK_FILE = 'deck.yaml';
