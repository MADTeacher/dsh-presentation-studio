/**
 * Deck-level git helpers of the Presentation Studio host (T5.1; SPEC §16).
 *
 * Thin, testable layer over `@prs/core` git functions: initialisation of an
 * existing deck (`deck: init`), source commits (`agent:`, `manual:`, `export:`),
 * exact-path external commits (`external:`), and the user-facing message
 * summaries of D8. The actual queueing, thumbnail builds and in-memory state
 * live in `DeckService`; this module never takes the per-deck queue itself.
 *
 * Message prefixes (Q5): `agent:`, `manual:`, `export:`, `external:`,
 * `deck: init` here; `deck: created` is made by `core.createDeck`; `restore:` is
 * T5.2.
 *
 * @module host/git
 */

import {
  INIT_PATHS,
  SOURCE_PATHS,
  commitPaths,
  ensureDeckRepo,
  readGitStatus,
  runGit,
} from '@prs/core';
import type {
  EnsureRepoResult,
  ExportTarget,
  GitCommitOutcome,
  GitRunOptions,
  GitStatus,
} from '@prs/core';

/** What `commitSource` may commit as: used by T5.2 pre-commit (`agent`/`manual`), `exportRun` (`export`). */
export type DeckCommitKind = 'agent' | 'manual' | 'export';

export interface DeckGitOptions {
  gitExecutable?: string | undefined;
  timeoutMs?: number | undefined;
}

/** Fallback description of an agent turn without a non-selection user message (Q4). */
export const AGENT_FALLBACK_DESCRIPTION = 'правки агента';
/** Maximum length of the task description in `agent: <desc>` (characters, ellipsis included). */
export const MAX_AGENT_DESCRIPTION_LENGTH = 72;
/** Maximum number of items listed in `manual:`/`external:` summaries before ` +N`. */
export const MAX_SUMMARY_ITEMS = 8;
/** Maximum total length of a summary (characters). */
export const MAX_SUMMARY_LENGTH = 120;

const SLIDE_LABEL_RE = /^slides\/(\d{2,3})-([a-z0-9]+(?:-[a-z0-9]+)*)\.html$/;
const SLIDES_FILE_RE = /^slides\/([^/]+)$/;

/** Relative source paths whose changes produce a `manual:` summary (thumbnails are not "содержательные"). */
const CONTENT_ROOTS = ['deck.yaml', 'slides', 'assets', 'theme', '.gitignore', '.gitattributes'] as const;

function normalizePosixPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\//, '');
}

function underRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

/**
 * `true` for a deck source path that carries user/agent content: `deck.yaml`,
 * `slides/…`, `assets/…`, `theme/…`, `.gitignore`, `.gitattributes`. Excludes
 * `thumbnails/` (committed, but never part of a `manual:` summary) and `export/`.
 */
export function isSourceContentPath(path: string): boolean {
  if (typeof path !== 'string' || path === '') return false;
  const normalized = normalizePosixPath(path);
  return CONTENT_ROOTS.some((root) => underRoot(normalized, root));
}

/**
 * `true` for a direct child of `slides/` that the watcher may commit as
 * `external:`: no subdirectories, no dot-files, no `*.tmp` (D12).
 */
export function isSlidesFile(path: string): boolean {
  if (typeof path !== 'string') return false;
  const match = SLIDES_FILE_RE.exec(normalizePosixPath(path));
  if (match === null) return false;
  const name = match[1] ?? '';
  if (name === '' || name.startsWith('.') || name.toLowerCase().endsWith('.tmp')) return false;
  return true;
}

/** Validates and normalises the watcher's file list to sorted unique `slides/…` POSIX paths. */
export function normalizeExternalFiles(files: readonly string[]): string[] {
  const out = new Set<string>();
  if (!Array.isArray(files)) return [];
  for (const raw of files) {
    if (typeof raw !== 'string') continue;
    const path = normalizePosixPath(raw);
    if (isSlidesFile(path)) out.add(path);
  }
  return [...out].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Label of a changed path in a summary: `slides/03-bullets.html` → `03-bullets`, otherwise the path as is. */
export function labelForChangedPath(path: string): string {
  const normalized = normalizePosixPath(path);
  const match = SLIDE_LABEL_RE.exec(normalized);
  return match === null ? normalized : `${match[1]}-${match[2]}`;
}

function truncateEllipsis(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return '…'.slice(0, Math.max(0, maxLength));
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

/**
 * Builds the `manual:` / `external:` summary of D8: slide labels `NN-slug`
 * sorted by number first, then all other paths alphabetically; at most 8 items
 * followed by ` +N`; total length at most 120 characters. Returns `''` when
 * there are no paths.
 */
export function summarizeChangedPaths(
  paths: readonly string[],
  options: { readonly maxItems?: number | undefined; readonly maxLength?: number | undefined } = {},
): string {
  const maxItems = typeof options.maxItems === 'number' && options.maxItems > 0 ? Math.floor(options.maxItems) : MAX_SUMMARY_ITEMS;
  const maxLength = typeof options.maxLength === 'number' && options.maxLength > 0 ? Math.floor(options.maxLength) : MAX_SUMMARY_LENGTH;
  const unique = new Map<string, { path: string; label: string; slide: boolean; number: number }>();
  for (const raw of Array.isArray(paths) ? paths : []) {
    if (typeof raw !== 'string' || raw.trim() === '') continue;
    const path = normalizePosixPath(raw);
    if (unique.has(path)) continue;
    const match = SLIDE_LABEL_RE.exec(path);
    unique.set(path, {
      path,
      label: match === null ? path : `${match[1]}-${match[2]}`,
      slide: match !== null,
      number: match === null ? Number.POSITIVE_INFINITY : Number.parseInt(match[1] ?? '', 10),
    });
  }
  const items = [...unique.values()].sort((a, b) => {
    if (a.slide && b.slide) return a.number - b.number || (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
    if (a.slide !== b.slide) return a.slide ? -1 : 1;
    return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  });
  if (items.length === 0) return '';
  const labels: string[] = [];
  for (const item of items) {
    if (!labels.includes(item.label)) labels.push(item.label);
  }
  const total = labels.length;
  const compose = (keep: number): string => {
    const head = labels.slice(0, keep).join(', ');
    const omitted = total - keep;
    return omitted > 0 ? `${head} +${omitted}` : head;
  };
  let keep = Math.min(maxItems, total);
  let text = compose(keep);
  while (text.length > maxLength && keep > 1) {
    keep -= 1;
    text = compose(keep);
  }
  return text.length > maxLength ? truncateEllipsis(text, maxLength) : text;
}

export function buildManualMessage(summary: string): string {
  return `manual: ${summary}`;
}

export function buildExternalMessage(files: readonly string[]): string {
  return `external: ${summarizeChangedPaths(files)}`;
}

/** `export: html`, `export: pdf` or `export: html,pdf` — targets in the normalised argument order. */
export function buildExportMessage(targets: readonly ExportTarget[]): string {
  return `export: ${targets.join(',')}`;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Text of a `UserMessage`-like payload: all `{type:'text', text}` content blocks
 * joined with spaces, falling back to `message.text` when it is a string (D5).
 */
export function userMessageText(message: unknown): string {
  if (typeof message !== 'object' || message === null) return '';
  const record = message as { content?: unknown; text?: unknown };
  const parts: string[] = [];
  if (Array.isArray(record.content)) {
    for (const block of record.content) {
      if (typeof block !== 'object' || block === null) continue;
      const candidate = block as { type?: unknown; text?: unknown };
      if (candidate.type === 'text' && typeof candidate.text === 'string') parts.push(candidate.text);
    }
  }
  const fromBlocks = normalizeWhitespace(parts.join(' '));
  if (fromBlocks !== '') return fromBlocks;
  return typeof record.text === 'string' ? normalizeWhitespace(record.text) : '';
}

/** `true` when the message was injected by the Presentation Studio selection bridge (never a task description). */
export function isSelectionMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  const source = (message as { source?: unknown }).source;
  if (typeof source !== 'object' || source === null) return false;
  return (source as { kind?: unknown }).kind === 'presentation-studio';
}

/**
 * Normalises a task description (whitespace runs → one space, trimmed) and
 * truncates it to 72 characters with `…`; an empty description becomes the
 * fallback `правки агента` (Q4/D5).
 */
export function normalizeAgentDescription(raw: unknown): string {
  const text = typeof raw === 'string' ? normalizeWhitespace(raw) : '';
  if (text === '') return AGENT_FALLBACK_DESCRIPTION;
  const chars = Array.from(text);
  if (chars.length <= MAX_AGENT_DESCRIPTION_LENGTH) return text;
  return `${chars.slice(0, MAX_AGENT_DESCRIPTION_LENGTH - 1).join('').trimEnd()}…`;
}

export function buildAgentMessage(description?: string | null): string {
  return `agent: ${normalizeAgentDescription(description ?? '')}`;
}

/** Summary status of pending source content (allowlist minus `thumbnails/`), used before the Q3 build. */
export interface DeckSourceStatus {
  ok: boolean;
  unavailable?: boolean | undefined;
  /** Sorted source paths with pending changes (empty when clean). */
  entries: string[];
  /** `manual:`-style summary of `entries` (at most 8 + `+N`). */
  summary: string;
  error?: string | undefined;
}

function errorCodeForUnavailable(unavailable: boolean | undefined): 'E411' | 'E412' {
  return unavailable === true ? 'E411' : 'E412';
}

/**
 * Deck-scoped git helper. Stateless apart from `root`/options; every method
 * maps git failures to `E411`/`E412` results (never throws for git problems).
 */
export class DeckGit {
  readonly root: string;
  private readonly options: GitRunOptions;

  constructor(root: string, options: DeckGitOptions = {}) {
    this.root = root;
    const gitExecutable =
      typeof options.gitExecutable === 'string' && options.gitExecutable.trim() !== '' ? options.gitExecutable.trim() : 'git';
    this.options = { gitExecutable };
    if (typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
      this.options.timeoutMs = Math.floor(options.timeoutMs);
    }
  }

  /** Ensures the deck repo (`deck: init` when `<root>/.git` is absent); never throws. */
  ensure(initialMessage = 'deck: init'): Promise<EnsureRepoResult> {
    return ensureDeckRepo(this.root, { ...this.options, initialMessage });
  }

  readStatus(): Promise<GitStatus> {
    return readGitStatus(this.root, this.options);
  }

  /** HEAD commit of the repo, or `null` on an unborn branch/unavailable git. */
  async headCommit(): Promise<{ sha: string; shortSha: string; subject: string } | null> {
    const sha = await runGit(this.root, ['rev-parse', '--verify', '-q', 'HEAD'], this.options);
    if (!sha.ok) return null;
    const shaText = typeof sha.stdout === 'string' ? sha.stdout.trim() : sha.stdout.toString('utf8').trim();
    if (shaText === '') return null;
    const [shortResult, subjectResult] = await Promise.all([
      runGit(this.root, ['rev-parse', '--short', 'HEAD'], this.options),
      runGit(this.root, ['log', '-1', '--format=%s'], this.options),
    ]);
    const shortText = shortResult.ok && typeof shortResult.stdout === 'string' ? shortResult.stdout.trim() : '';
    const subject = subjectResult.ok && typeof subjectResult.stdout === 'string' ? subjectResult.stdout.trim() : '';
    return { sha: shaText, shortSha: shortText === '' ? shaText.slice(0, 7) : shortText, subject };
  }

  /**
   * Pending content changes of the deck (D8): status entries of source paths
   * except `thumbnails/` (plus both sides of renames), sorted, with their
   * `manual:` summary. A status failure is returned as `{ok:false, …}`.
   */
  async sourceStatus(): Promise<DeckSourceStatus> {
    const status = await this.readStatus();
    if (!status.ok) {
      return {
        ok: false,
        ...(status.unavailable === true ? { unavailable: true } : {}),
        entries: [],
        summary: '',
        error: status.error ?? 'не удалось прочитать состояние git',
      };
    }
    const paths = new Set<string>();
    for (const entry of status.entries) {
      if (isSourceContentPath(entry.path)) paths.add(entry.path);
      if (entry.origPath !== undefined && isSourceContentPath(entry.origPath)) paths.add(entry.origPath);
    }
    const entries = [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { ok: true, entries, summary: summarizeChangedPaths(entries) };
  }

  /**
   * Commits one source event:
   * - `agent` → `agent: <description>` over `SOURCE_PATHS`;
   * - `manual` → `manual: <summary of pending content paths>`, no commit when
   *   only thumbnails changed (`reason:'clean'`);
   * - `export` → `export: <targets>` over `INIT_PATHS` (pending sources +
   *   thumbnails + `export/`).
   */
  async commitSource(
    kind: DeckCommitKind,
    options: { readonly description?: string | undefined; readonly targets?: readonly ExportTarget[] | undefined } = {},
  ): Promise<GitCommitOutcome> {
    let message: string;
    let paths: readonly string[];
    if (kind === 'export') {
      paths = INIT_PATHS;
      message = buildExportMessage(options.targets ?? []);
    } else {
      paths = SOURCE_PATHS;
      if (kind === 'manual') {
        const pending = await this.sourceStatus();
        if (!pending.ok) {
          return {
            committed: false,
            sha: null,
            shortSha: null,
            subject: null,
            files: [],
            reason: pending.unavailable === true ? 'unavailable' : 'failed',
            error: {
              code: errorCodeForUnavailable(pending.unavailable),
              message: `не удалось прочитать состояние git перед manual-коммитом: ${pending.error ?? 'неизвестная ошибка'}`,
            },
          };
        }
        if (pending.summary === '') {
          return { committed: false, sha: null, shortSha: null, subject: null, files: [], reason: 'clean' };
        }
        message = buildManualMessage(pending.summary);
      } else {
        message = buildAgentMessage(options.description);
      }
    }
    return commitPaths(this.root, { message, paths }, this.options);
  }

  /**
   * Commits only the exact external `slides/…` files (D8): pending edits on
   * other slides stay uncommitted until their own event; no thumbnails are
   * rebuilt. Invalid/non-slide paths are ignored; an empty list is clean.
   */
  commitExternal(files: readonly string[]): Promise<GitCommitOutcome> {
    const exact = normalizeExternalFiles(files);
    if (exact.length === 0) {
      return Promise.resolve({ committed: false, sha: null, shortSha: null, subject: null, files: [], reason: 'clean' });
    }
    return commitPaths(this.root, { message: buildExternalMessage(exact), paths: exact, exactPaths: true }, this.options);
  }
}
