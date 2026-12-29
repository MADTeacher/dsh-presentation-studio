/**
 * Public types of ingest (T3.3, SPEC §13, T3.3 §1/§3).
 *
 * @module ingest/types
 */

/** Supported source kinds. */
export type IngestKind = 'md' | 'docx' | 'pdf' | 'url' | 'text';

/** Source descriptor passed to `prepareIngest` (exactly one matching field). */
export interface IngestSource {
  kind: IngestKind;
  /** md/docx/pdf: absolute path, or relative to `cwd` of the process. */
  path?: string;
  /** url: http(s) URL. */
  url?: string;
  /** text: inline source text. */
  text?: string;
}

/** Section summary returned by `ingest_prepare`. */
export interface IngestSectionSummary {
  idx: number;
  title: string;
  chars: number;
}

/** One stored section (`idx` 0…N−1, `chars === text.length`, `text.length ≤ TARGET_SECTION_CHARS`). */
export interface IngestSection extends IngestSectionSummary {
  text: string;
}

/** Result of `prepareIngest`. */
export interface IngestPrepared {
  /** `^(md|docx|pdf|url|text)-[0-9a-f]{16}$`. */
  ingestId: string;
  sections: IngestSectionSummary[];
  /** Absolute path to `sections.json`: deck mirror when attached, cache otherwise. */
  path: string;
  /** `true` — cache hit: no extraction / Readability / splitting was run. */
  cached: boolean;
}

/** Result of `ingest_read`. */
export interface IngestReadResult {
  ingestId: string;
  sectionIdx: number;
  title: string;
  text: string;
  /** Length of the returned `text`. */
  chars: number;
  /** Length of the full section text in `sections.json`. */
  totalChars: number;
  /** `true` only when MAX_READ_CHARS cut the section. */
  truncated: boolean;
  sectionCount: number;
}

/** Result of `outline_write`. */
export interface OutlineWriteResult {
  /** Absolute path to the written `outline.md`. */
  path: string;
}

/** What an injectable (or the default Playwright) Readability extractor returns. */
export interface ReadabilityResult {
  title?: string;
  text: string;
}

/** Test seam: replaces the isolated Playwright Readability run. */
export type ReadabilityExtractor = (html: string, url: string) => Promise<ReadabilityResult>;

/** Options of `prepareIngest`. `fetchImpl` / `readabilityExtractor` are test seams only. */
export interface PrepareIngestOptions {
  source: IngestSource;
  /** Canonical absolute root of decks; only `<decksRoot>/.ingest/**` is created there. */
  decksRoot: string;
  /** Canonical deck root when the material is attached to a deck (`build/ingest/**` mirror). */
  deckRoot?: string;
  /** Directory for relative `source.path`; default `process.cwd()`. */
  cwd?: string;
  /** Replaces network fetch; DNS/SSRF address checks of the host are then skipped. */
  fetchImpl?: typeof fetch;
  /** Replaces the Playwright Readability step for URL sources. */
  readabilityExtractor?: ReadabilityExtractor;
}

/** `source` record stored in `sections.json`. */
export type IngestStoredSource =
  | { kind: 'md' | 'docx' | 'pdf'; path: string }
  | { kind: 'url'; url: string }
  | { kind: 'text'; chars: number };

/** On-disk shape of `sections.json` (format 1). */
export interface StoredSectionsFile {
  format: 1;
  ingestId: string;
  kind: IngestKind;
  source: IngestStoredSource;
  title?: string;
  /** `sha256:<64 hex>` of the original source bytes (file / UTF-8 text / URL body). */
  sourceHash: string;
  sections: IngestSection[];
  warnings: string[];
}
