/**
 * History and variants of a deck (T5.2; SPEC §11 п.7–8, §16; D3–D8).
 *
 * Seven UI commands on top of the T5.1 git layer (`@prs/core` git + `DeckGit`):
 * - read-only: `prs_history_list`, `prs_history_show`, `prs_variant_list`,
 *   `prs_variant_compare` — allowed while the agent/session is busy and while
 *   another version operation holds `gitBusy`; they never take the deck queue
 *   (only `ensureGitLocked`, which validates/initialises the repo);
 * - mutating: `prs_history_restore`, `prs_variant_create`, `prs_variant_switch`
 *   — argument validation → `resolveDeck` → busy/gitBusy (`E403`) → `gitBusy`
 *   lock + `service.runExclusive` → `finally` clears the lock.
 *
 * The source of truth is git itself (there is no separate journal). Every read
 * goes through `runGit` (execFile, no shell, `core.quotepath=false`,
 * `core.longpaths=true`, `GIT_TERMINAL_PROMPT=0`, timeouts). Git failures are
 * mapped to `E411` (missing binary) / `E412` (any other git failure), unknown
 * commits/branches to `E413`, an existing variant branch to `E414`; expected
 * errors are returned as envelopes and never thrown.
 *
 * T8.2: `prs_history_show` lists the changed paths with ONE `git diff-tree -r
 * --name-status` and reads the sources of the changed slides with ONE `git
 * cat-file --batch` (stdin: `<sha>:<path>` per line; `<parent>:<path>` for a
 * deleted slide; stdout: `<sha> <type> <size>\n<content>\n` or `<input>
 * missing\n`), instead of up to 200 sequential `git show` spawns. A commit with
 * 200 changed slides therefore costs the same fixed number of git processes as
 * a one-slide commit. If the batch read fails or its output is not the expected
 * protocol, the old per-slide `git show` loop is used as a fallback, so error
 * and `missing`/binary behaviour stay exactly as before.
 *
 * Restore is a NEW commit on the current branch (`restore: <shortSha> <subject>`):
 * it only touches content paths (`slides/`, `deck.yaml`, `theme/`, `assets/`),
 * never `.gitignore`/`.gitattributes`/`thumbnails/`/`export/`/`build/`/`deck.json`;
 * pending sources are committed first (`manual:`) so the current state stays
 * recoverable. Renames are not detected (`--no-renames`): a moved slide is D+A.
 *
 * `readCommitThumbnail` serves `GET /presentation-studio/history/<deckId>/thumb/<NN>.png?ref=<sha>`
 * straight from a commit blob (`git cat-file blob`, binary-safe, PNG signature
 * checked, ≤ 2 MiB). T5.5 M1: `<NN>-large.png` is the hi-res compare render
 * (`thumbnails/large/<NN>.png` in the commit, 960–1280 px; falls back to the
 * 320 px cover when the commit has no large file). `prs_variant_compare` exposes
 * it as the optional `thumbLargeUrl`; the regular list covers stay 320 px.
 *
 * @module host/history
 */

import { SLIDE_FILE_RE, SOURCE_PATHS, commitPaths, parseSlide, runGit } from '@prs/core';
import type { GitRunOptions, GitRunResult } from '@prs/core';

import type {
  ChangedFile,
  ChangedSlide,
  CommitDetail,
  CommitInfo,
  CommitSource,
  DeckView,
  Envelope,
  GitBusyAction,
  HistoryListResult,
  HistoryRestoreResult,
  HistoryRestoreScope,
  HistoryRestoreTarget,
  HistoryShowResult,
  SlideDiffView,
  VariantCompareResult,
  VariantCompareSide,
  VariantCreateResult,
  VariantInfo,
  VariantListResult,
  VariantSlideOption,
  VariantSwitchResult,
} from './contracts.js';
import { HostError, PRS_ERROR_CODES, ok, toEnvelope } from './errors.js';
import { DeckGit } from './git.js';
import { isDeckSlug } from './paths.js';
import type { DeckService } from './service.js';

const { INVALID_ARGUMENT, BUSY, SLIDE_NOT_FOUND, GIT_UNAVAILABLE, GIT_FAILED, REVISION_NOT_FOUND, BRANCH_EXISTS, INTERNAL } = PRS_ERROR_CODES;

/* -------------------------------------------------------------------------- */
/* Public constants                                                            */
/* -------------------------------------------------------------------------- */

/** The seven T5.2 UI commands (`UI_COMMAND_NAMES` = 10 T2.1/T4.1 + these 7 = 17). */
export const HISTORY_COMMAND_NAMES = [
  'prs_history_list',
  'prs_history_show',
  'prs_history_restore',
  'prs_variant_list',
  'prs_variant_create',
  'prs_variant_switch',
  'prs_variant_compare',
] as const;

export type HistoryCommandName = (typeof HISTORY_COMMAND_NAMES)[number];

/** `prs_history_list.limit` default. */
export const DEFAULT_HISTORY_LIMIT = 50;
/** `prs_history_list.limit` maximum (no pagination beyond `hasMore`). */
export const MAX_HISTORY_LIMIT = 200;
/** `SlideDiffView.diff` is truncated to this many characters (`truncated: true`). */
export const MAX_DIFF_CHARS = 65_536;
/** `CommitDetail.changedSlides` is capped at this many entries (only their sources are read). */
export const MAX_CHANGED_SLIDES = 200;
/** `readCommitThumbnail` refuses PNG blobs larger than this (bytes). */
export const MAX_THUMBNAIL_BYTES = 2 * 1024 * 1024;
/** `ref` query argument of the history thumbnail route: 7–40 lowercase hex characters. */
export const HISTORY_THUMB_REF_RE = /^[0-9a-f]{7,40}$/;
/**
 * `thumb/<NN>.png` of the history thumbnail route (2–3 digits) or its T5.5 M1 hi-res
 * compare variant `<NN>-large.png` (served from `thumbnails/large/<NN>.png`).
 * The captured group is passed to `readCommitThumbnail` as-is (`01` or `01-large`).
 */
export const HISTORY_THUMB_FILE_RE = /^(\d{2,3}(?:-large)?)\.png$/;
/** `commit` argument of `prs_history_show` / `prs_history_restore`. */
export const HISTORY_COMMIT_ARG_RE = /^[0-9a-f]{7,40}$/;
/** `name` of `prs_variant_create` (`variant/<name>` is created). */
export const VARIANT_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Maximum length of the `name` of `prs_variant_create`. */
export const VARIANT_NAME_MAX_LENGTH = 32;
/** PNG signature (`\x89PNG\r\n\x1a\n`). */
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Content roots restored by `prs_history_restore` (no `.gitignore`/`.gitattributes`/thumbnails/export). */
export const RESTORE_CONTENT_ROOTS = ['slides', 'deck.yaml', 'theme', 'assets'] as const;

/** T5.4 M2: the full human scope of a restore — everything below is restored (`slides/`, `theme/`, `assets/` recursively). */
export const RESTORE_SCOPE: readonly string[] = ['slides/', 'deck.yaml', 'theme/', 'assets/'];
/** T5.4 M2: what a restore never touches (the export stays as it is; rebuild it after restoring if needed). */
export const RESTORE_UNTOUCHED: readonly string[] = ['export/'];
/** T5.4 MIN-9: `details.reason` of the E412 returned by restore/create in a detached HEAD. */
export const DETACHED_HEAD_REASON = 'detached-head';

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

/** `true` for one of the seven T5.2 command names. */
export function isHistoryCommandName(name: unknown): name is HistoryCommandName {
  return typeof name === 'string' && (HISTORY_COMMAND_NAMES as readonly string[]).includes(name);
}

/**
 * History thumbnail URL of a deck commit: `/presentation-studio/history/<deckId>/thumb/<NN>.png?ref=<sha>`
 * (+ `&v=<version>` when a cache-busting version is given — the list cover passes `shortSha`).
 * The route answers 404 when `thumbnails/<NN>.png` does not exist in that commit (UI placeholder).
 */
export function historyThumbUrl(deckId: string, sha: string, nn: string | number, version?: string): string {
  const padded = typeof nn === 'number' ? String(nn).padStart(2, '0') : String(nn);
  let url = `/presentation-studio/history/${encodeURIComponent(deckId)}/thumb/${padded}.png?ref=${encodeURIComponent(sha)}`;
  if (typeof version === 'string' && version !== '') url += `&v=${encodeURIComponent(version)}`;
  return url;
}

/**
 * T5.5 M1: URL of the hi-res compare render of a slide at a commit:
 * `/presentation-studio/history/<deckId>/thumb/<NN>-large.png?ref=<sha>`.
 * Served from `thumbnails/large/<NN>.png` when the commit has it (the T5.2 route
 * falls back to the regular 320 px cover otherwise, so old clients/decks keep working).
 */
export function historyLargeThumbUrl(deckId: string, sha: string, nn: string | number, version?: string): string {
  const padded = typeof nn === 'number' ? String(nn).padStart(2, '0') : String(nn);
  let url = `/presentation-studio/history/${encodeURIComponent(deckId)}/thumb/${padded}-large.png?ref=${encodeURIComponent(sha)}`;
  if (typeof version === 'string' && version !== '') url += `&v=${encodeURIComponent(version)}`;
  return url;
}

const COMMIT_SOURCES: ReadonlySet<string> = new Set(['agent', 'manual', 'export', 'external', 'restore', 'deck']);

/**
 * Commit source by the subject prefix: `agent:`, `manual:`, `export:`,
 * `external:`, `restore:`, `deck:` → the prefix; anything else → `other`.
 */
export function commitSourceOf(subject: unknown): CommitSource {
  const text = typeof subject === 'string' ? subject : '';
  const match = /^([a-z]+):/.exec(text);
  if (match !== null && match[1] !== undefined && COMMIT_SOURCES.has(match[1])) return match[1] as CommitSource;
  return 'other';
}

/** `true` when `name` is a syntactically valid branch argument (empty/`-`-prefix/`..`/control/`>`128 chars → false). */
export function isValidBranchArgument(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  if (name.length === 0 || name.length > 128) return false;
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name.endsWith('.lock')) return false;
  if (name === '@' || name === 'HEAD' || name.includes('..') || name.includes('//') || name.includes('@{')) return false;
  // Whitespace, control characters and the characters git forbids in ref names.
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return true;
}

/* -------------------------------------------------------------------------- */
/* Argument validation (E400)                                                  */
/* -------------------------------------------------------------------------- */

const hasOwn = (record: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkKeys(args: Record<string, unknown>, required: readonly string[], optional: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw new HostError(INVALID_ARGUMENT, `лишний аргумент «${key}»`, { key });
    }
  }
  for (const key of required) {
    if (!hasOwn(args, key)) throw new HostError(INVALID_ARGUMENT, `не хватает обязательного аргумента «${key}»`, { key });
  }
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new HostError(INVALID_ARGUMENT, `${key}: ожидается строка`, { param: key });
  return value;
}

function requireCommit(args: Record<string, unknown>, key = 'commit'): string {
  const value = requireString(args, key);
  if (!HISTORY_COMMIT_ARG_RE.test(value)) {
    throw new HostError(INVALID_ARGUMENT, `${key}: ожидается sha коммита ^[0-9a-f]{7,40}$`, { param: key });
  }
  return value;
}

function requireBranch(args: Record<string, unknown>, key: string): string {
  const value = requireString(args, key);
  if (!isValidBranchArgument(value)) {
    throw new HostError(INVALID_ARGUMENT, `${key}: недопустимое имя ветки`, { param: key });
  }
  return value;
}

interface HistoryListArgs {
  deckId: string;
  limit: number;
}
interface HistoryShowArgs {
  deckId: string;
  commit: string;
  slideId?: string | undefined;
}
interface HistoryRestoreArgs {
  deckId: string;
  commit: string;
}
interface VariantListArgs {
  deckId: string;
}
interface VariantCreateArgs {
  deckId: string;
  name: string;
  switch: boolean;
}
interface VariantSwitchArgs {
  deckId: string;
  branch: string;
}
interface VariantCompareArgs {
  deckId: string;
  a: string;
  b: string;
  slideId: string;
}

function parseHistoryListArgs(raw: unknown): HistoryListArgs {
  if (!isRecord(raw)) throw new HostError(INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект');
  checkKeys(raw, ['deckId'], ['limit']);
  const deckId = requireString(raw, 'deckId');
  let limit = DEFAULT_HISTORY_LIMIT;
  if (hasOwn(raw, 'limit') && raw['limit'] !== undefined) {
    const value = raw['limit'];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_HISTORY_LIMIT) {
      throw new HostError(INVALID_ARGUMENT, `limit: ожидается целое число от 1 до ${MAX_HISTORY_LIMIT}`, { param: 'limit' });
    }
    limit = value;
  }
  return { deckId, limit };
}

function parseHistoryShowArgs(raw: unknown): HistoryShowArgs {
  if (!isRecord(raw)) throw new HostError(INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект');
  checkKeys(raw, ['deckId', 'commit'], ['slideId']);
  const deckId = requireString(raw, 'deckId');
  const commit = requireCommit(raw);
  let slideId: string | undefined;
  if (hasOwn(raw, 'slideId') && raw['slideId'] !== undefined) {
    slideId = requireString(raw, 'slideId');
  }
  return { deckId, commit, ...(slideId !== undefined ? { slideId } : {}) };
}

function parseHistoryRestoreArgs(raw: unknown): HistoryRestoreArgs {
  if (!isRecord(raw)) throw new HostError(INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект');
  checkKeys(raw, ['deckId', 'commit'], []);
  return { deckId: requireString(raw, 'deckId'), commit: requireCommit(raw) };
}

function parseVariantListArgs(raw: unknown): VariantListArgs {
  if (!isRecord(raw)) throw new HostError(INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект');
  checkKeys(raw, ['deckId'], []);
  return { deckId: requireString(raw, 'deckId') };
}

function parseVariantCreateArgs(raw: unknown): VariantCreateArgs {
  if (!isRecord(raw)) throw new HostError(INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект');
  checkKeys(raw, ['deckId', 'name'], ['switch']);
  const deckId = requireString(raw, 'deckId');
  const name = requireString(raw, 'name');
  if (name.length < 1 || name.length > VARIANT_NAME_MAX_LENGTH || !VARIANT_NAME_RE.test(name)) {
    throw new HostError(INVALID_ARGUMENT, `name: ожидается slug ^[a-z0-9]+(?:-[a-z0-9]+)*$ длиной 1…${VARIANT_NAME_MAX_LENGTH}`, { param: 'name' });
  }
  let shouldSwitch = true;
  if (hasOwn(raw, 'switch') && raw['switch'] !== undefined) {
    if (typeof raw['switch'] !== 'boolean') throw new HostError(INVALID_ARGUMENT, 'switch: ожидается boolean', { param: 'switch' });
    shouldSwitch = raw['switch'];
  }
  return { deckId, name, switch: shouldSwitch };
}

function parseVariantSwitchArgs(raw: unknown): VariantSwitchArgs {
  if (!isRecord(raw)) throw new HostError(INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект');
  checkKeys(raw, ['deckId', 'branch'], []);
  return { deckId: requireString(raw, 'deckId'), branch: requireBranch(raw, 'branch') };
}

function parseVariantCompareArgs(raw: unknown): VariantCompareArgs {
  if (!isRecord(raw)) throw new HostError(INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект');
  checkKeys(raw, ['deckId', 'a', 'b', 'slideId'], []);
  const deckId = requireString(raw, 'deckId');
  const a = requireBranch(raw, 'a');
  const b = requireBranch(raw, 'b');
  const slideId = requireString(raw, 'slideId');
  if (slideId.trim() === '') throw new HostError(INVALID_ARGUMENT, 'slideId: ожидается непустая строка', { param: 'slideId' });
  return { deckId, a, b, slideId };
}

/* -------------------------------------------------------------------------- */
/* Git plumbing                                                                */
/* -------------------------------------------------------------------------- */

interface GitContext {
  readonly root: string;
  readonly options: GitRunOptions;
}

function makeGitContext(service: DeckService, root: string): GitContext {
  return { root, options: { gitExecutable: service.gitExecutable } };
}

function git(ctx: GitContext, args: readonly string[], extra: GitRunOptions = {}): Promise<GitRunResult> {
  return runGit(ctx.root, args, { ...ctx.options, ...extra });
}

function stdoutText(result: GitRunResult): string {
  if (typeof result.stdout === 'string') return result.stdout;
  return Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : '';
}

function gitDetail(result: GitRunResult): string {
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  if (stderr !== '') return stderr.split(/\r?\n/)[0] ?? stderr;
  if (result.timedOut === true) return 'превышен таймаут git';
  return `git завершился с кодом ${result.exitCode === null ? '?' : result.exitCode}`;
}

/** `E411` for a missing binary, `E412` for any other git failure (with the first line of git's stderr). */
function gitError(result: GitRunResult, action: string): HostError {
  if (result.unavailable) return new HostError(GIT_UNAVAILABLE, `${action}: git не найден или не запускается (${gitDetail(result)})`);
  return new HostError(GIT_FAILED, `${action}: ${gitDetail(result)}`);
}

function missingRevision(commitArg: string, what = 'коммит'): HostError {
  return new HostError(REVISION_NOT_FOUND, `${what} «${commitArg}» не найден`, { commit: commitArg });
}

/** Maps a failed `git rev-parse --verify <x>^{commit}` to `E413` (unknown revision) or `E411`/`E412`. */
function revisionError(result: GitRunResult, arg: string, what: string): HostError {
  if (result.unavailable) return gitError(result, `не удалось проверить ${what} «${arg}»`);
  const stderr = (typeof result.stderr === 'string' ? result.stderr : '').toLowerCase();
  if (
    result.exitCode === 1 ||
    result.exitCode === 128 ||
    /unknown revision|needed a single revision|ambiguous argument|not a valid object name|bad revision|no such branch/.test(stderr)
  ) {
    return missingRevision(arg, what);
  }
  return gitError(result, `не удалось проверить ${what} «${arg}»`);
}

/** Resolves a 7–40 hex `commit` argument to the full 40-hex commit sha; unknown → `E413`. */
async function resolveCommit(ctx: GitContext, commitArg: string): Promise<string> {
  const result = await git(ctx, ['rev-parse', '--verify', `${commitArg}^{commit}`]);
  if (!result.ok) throw revisionError(result, commitArg, 'коммит');
  const sha = stdoutText(result).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw missingRevision(commitArg);
  return sha;
}

/** Full sha of `HEAD`, or `null` for an unborn branch; git-unavailable → `E411`. */
async function headCommit(ctx: GitContext): Promise<string | null> {
  const result = await git(ctx, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (result.unavailable) throw gitError(result, 'не удалось определить HEAD');
  if (!result.ok) return null;
  const sha = stdoutText(result).trim();
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/** Current branch name, or `null` on a detached HEAD; git-unavailable → `E411`. */
async function currentBranchOf(ctx: GitContext): Promise<string | null> {
  const result = await git(ctx, ['symbolic-ref', '--short', '-q', 'HEAD']);
  if (result.unavailable) throw gitError(result, 'не удалось определить текущую ветку');
  if (!result.ok) {
    if (result.exitCode === 1) return null;
    throw gitError(result, 'не удалось определить текущую ветку');
  }
  const name = stdoutText(result).trim();
  return name === '' ? null : name;
}

/**
 * T5.4 MIN-9: `true` when HEAD points at a commit but is not on a branch.
 * An unborn branch has a symbolic HEAD (`main`) and is NOT detached.
 */
async function isDetachedHead(ctx: GitContext): Promise<{ detached: boolean; head: string | null; branch: string | null }> {
  const head = await headCommit(ctx);
  const branch = await currentBranchOf(ctx);
  return { detached: head !== null && branch === null, head, branch };
}

/** T5.4 MIN-9: restore/create in a detached HEAD → E412 with a clear `details.reason`. */
function detachedHeadError(action: 'restore' | 'create'): HostError {
  const what = action === 'restore' ? 'возврат к коммиту' : 'создание варианта';
  return new HostError(
    GIT_FAILED,
    `репозиторий в состоянии detached HEAD (не на ветке): ${what} недоступен — сначала переключитесь на ветку`,
    { reason: DETACHED_HEAD_REASON, detached: true },
  );
}

interface LogRecord {
  sha: string;
  shortSha: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
  body: string;
}

/** Parses one record of `--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%b`; `null` when malformed. */
function parseLogRecord(raw: string): LogRecord | null {
  const text = raw.replace(/^\r?\n+/, '');
  const parts = text.split('\x1f');
  if (parts.length < 7) return null;
  const [sha = '', shortSha = '', parentsRaw = '', author = '', date = '', subject = '', bodyRaw = ''] = parts;
  if (!/^[0-9a-f]{40}$/.test(sha)) return null;
  const body = bodyRaw.replace(/^\r?\n+/, '').replace(/\s+$/, '');
  return {
    sha,
    shortSha: shortSha !== '' ? shortSha : sha.slice(0, 7),
    parents: parentsRaw.trim() === '' ? [] : parentsRaw.trim().split(/\s+/),
    author,
    date,
    subject,
    body,
  };
}

/** Splits `git log …%x1e` output into records (the record separator is `\x1e`). */
function parseLogRecords(text: string): LogRecord[] {
  const records: LogRecord[] = [];
  for (const chunk of text.split('\x1e')) {
    if (chunk.trim() === '') continue;
    const record = parseLogRecord(chunk);
    if (record !== null) records.push(record);
  }
  return records;
}

/**
 * T5.4 M3: a commit is a SERVICE commit only when its actual changed paths are
 * non-empty and ALL of them are under `thumbnails/`. The subject is never
 * consulted: `deck: created`, `export: html,pdf`, `manual: empty` and any
 * content commit stay regular (`source`) even if their subject suggests noise.
 */
function isServicePaths(paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  return paths.every((path) => path.replace(/\\/g, '/').startsWith('thumbnails/'));
}

/** T5.4 M3: the kind derived from the actual paths (`thumbnails` only → service). */
function commitKindOf(service: boolean): CommitInfo['kind'] {
  return service ? 'thumbnails' : 'source';
}

function toCommitInfo(deckId: string, record: LogRecord, service = false): CommitInfo {
  return {
    sha: record.sha,
    shortSha: record.shortSha,
    subject: record.subject,
    body: record.body,
    author: record.author,
    date: record.date,
    parents: [...record.parents],
    source: commitSourceOf(record.subject),
    thumbUrl: historyThumbUrl(deckId, record.sha, '01', record.shortSha),
    service,
    kind: commitKindOf(service),
  };
}

/** Actual changed paths of one commit (`git show --format= --name-only -z`), POSIX-normalised. */
async function commitChangedPaths(ctx: GitContext, sha: string): Promise<string[]> {
  const result = await git(ctx, ['show', '--format=', '--name-only', '-z', sha]);
  if (!result.ok) throw gitError(result, `не удалось прочитать изменённые файлы коммита ${sha.slice(0, 7)}`);
  return stdoutText(result)
    .split('\0')
    .filter((path) => path !== '')
    .map((path) => path.replace(/\\/g, '/'));
}

/**
 * T5.4 M3: service flags of the newest `count` commits of HEAD, derived from the
 * actual paths. ONE extra `git log --name-only` (no per-commit spawns):
 * `\x1e<sha>\n\n<path>\n<path>…` records.
 */
async function readServiceFlags(ctx: GitContext, count: number): Promise<Map<string, boolean>> {
  const flags = new Map<string, boolean>();
  if (count <= 0) return flags;
  const result = await git(ctx, ['log', '-n', String(count), '--format=%x1e%H', '--name-only', 'HEAD']);
  if (!result.ok) throw gitError(result, 'не удалось прочитать изменённые файлы истории');
  for (const chunk of stdoutText(result).split('\x1e')) {
    const text = chunk.replace(/^\r?\n+/, '');
    if (text === '') continue;
    const lines = text.split(/\r?\n/);
    const sha = (lines[0] ?? '').trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) continue;
    const paths = lines.slice(1).map((line) => line.trim()).filter((line) => line !== '');
    flags.set(sha, isServicePaths(paths));
  }
  return flags;
}

/** Commit metadata record of one resolved sha (`git show -s --format=…`, same fields as the log format). */
async function readCommitRecord(ctx: GitContext, sha: string): Promise<LogRecord> {
  const result = await git(ctx, ['show', '-s', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%b', sha]);
  if (!result.ok) {
    if (!result.unavailable && /bad object|unknown revision|invalid object/i.test(String(result.stderr))) throw missingRevision(sha);
    throw gitError(result, `не удалось прочитать коммит ${sha.slice(0, 7)}`);
  }
  const record = parseLogRecord(stdoutText(result).replace(/\n+$/, ''));
  if (record === null) throw new HostError(GIT_FAILED, `не удалось разобрать метаданные коммита ${sha.slice(0, 7)}`);
  return record;
}

/** Commit metadata + `service` flag derived from the actual changed paths (`show -s` + `show --name-only`). */
async function readCommitInfo(ctx: GitContext, deckId: string, sha: string): Promise<CommitInfo> {
  const record = await readCommitRecord(ctx, sha);
  const paths = await commitChangedPaths(ctx, sha);
  return toCommitInfo(deckId, record, isServicePaths(paths));
}

interface RefEntry {
  name: string;
  sha: string;
  subject: string;
  date: string;
  author: string;
}

/**
 * Local branches (`refs/heads`) via `git for-each-ref`. NOTE: for-each-ref uses
 * `%1f` (not the pretty-format `%x1f`) for a raw 0x1f separator — verified on
 * git 2.56; `%x1f` would be printed literally.
 */
async function readLocalBranches(ctx: GitContext): Promise<RefEntry[]> {
  const result = await git(ctx, [
    'for-each-ref',
    '--format=%(refname:short)%1f%(objectname)%1f%(subject)%1f%(creatordate:iso-strict)%1f%(authorname)',
    'refs/heads',
  ]);
  if (!result.ok) throw gitError(result, 'не удалось прочитать локальные ветки');
  const entries: RefEntry[] = [];
  for (const line of stdoutText(result).split(/\r?\n/)) {
    if (line === '') continue;
    const parts = line.split('\x1f');
    const name = parts[0] ?? '';
    const sha = parts[1] ?? '';
    if (name === '' || !/^[0-9a-f]{40}$/.test(sha)) continue;
    entries.push({ name, sha, subject: parts[2] ?? '', date: parts[3] ?? '', author: parts[4] ?? '' });
  }
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/* -------------------------------------------------------------------------- */
/* Changed files / slides                                                      */
/* -------------------------------------------------------------------------- */

/** `true` for a direct `slides/NN-slug.html` child of the deck (SLIDE_FILE_RE on the basename). */
function isSlidePath(path: string): boolean {
  if (!/^slides\/[^/]+$/.test(path)) return false;
  return SLIDE_FILE_RE.test(path.slice('slides/'.length));
}

/** `NN` of `slides/NN-slug.html`, or `null` when the file name does not carry a number. */
function slideNumberOf(file: string): string | null {
  const match = /^slides\/(\d{2,3})-[^/]+\.html$/.exec(file);
  return match === null || match[1] === undefined ? null : match[1];
}

function slideNum(file: string): number {
  const nn = slideNumberOf(file);
  return nn === null ? Number.POSITIVE_INFINITY : Number.parseInt(nn, 10);
}

/** Area of a changed path after the T5.2 noise filter; `null` = not shown (`thumbnails/`, `export/`, `build/`, `deck.json`). */
function areaOfPath(path: string): ChangedFile['area'] | null {
  if (path === 'deck.yaml') return 'deck';
  if (path === '.gitignore' || path === '.gitattributes') return 'meta';
  if (path.startsWith('theme/')) return 'theme';
  if (path.startsWith('assets/')) return 'asset';
  if (/^slides\/[^/]+\.html$/.test(path)) return 'slide';
  return null;
}

function normalizeChangeStatus(raw: string): ChangedFile['status'] {
  const code = raw.slice(0, 1).toUpperCase();
  if (code === 'A' || code === 'M' || code === 'D' || code === 'T') return code;
  return 'M';
}

/** Parses `git show --format= --name-status --no-renames -z <sha>` (`A\0path\0M\0path\0…`). */
function parseNameStatusZ(text: string): { status: string; path: string }[] {
  const tokens = text.split('\0');
  const out: { status: string; path: string }[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i] ?? '';
    const path = (tokens[i + 1] ?? '').replace(/\\/g, '/');
    if (status === '' || path === '') continue;
    out.push({ status, path });
  }
  return out;
}

/** Changed paths after the noise filter, in git order (alphabetical), `T` kept as a type change. */
function filterChangedFiles(entries: readonly { status: string; path: string }[]): ChangedFile[] {
  const out: ChangedFile[] = [];
  for (const entry of entries) {
    const area = areaOfPath(entry.path);
    if (area === null) continue;
    out.push({ path: entry.path, status: normalizeChangeStatus(entry.status), area });
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* T8.2: batched reading of changed slide sources                              */
/* -------------------------------------------------------------------------- */

/**
 * Maximum stdout of the batched slide read (bytes). Only pathological commits
 * (hundreds of slides of hundreds of KiB each) can reach it; on overflow the
 * batch fails and the legacy per-slide `git show` fallback takes over.
 */
const SLIDE_BATCH_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/**
 * Object expression (`<sha>:<path>`) whose source carries the front matter of a
 * changed slide: the parent's version for a deleted slide (`null` when there is
 * no parent — a root commit cannot delete), the commit's own version otherwise.
 */
function slideSourceRef(sha: string, parent: string | null, entry: Pick<ChangedFile, 'path' | 'status'>): string | null {
  if (entry.status === 'D') return parent !== null ? `${parent}:${entry.path}` : null;
  return `${sha}:${entry.path}`;
}

/**
 * T8.2: parses the stdout of `git cat-file --batch` requested for `refs` (one
 * `<sha>:<path>` per input line, responses in the same order).
 *
 * Protocol per ref:
 * - found: `<oid> <type> <size>\n<size bytes of content>\n`;
 * - absent in that tree / unknown object: `<input> missing\n`.
 *
 * Found blobs are decoded as UTF-8 and stored under their ref. `missing`
 * replies and non-blob objects (a tree, a gitlink) are simply absent from the
 * map, which gives `{slideId:null,title:null}` exactly like a failed/unsuitable
 * `git show` did before. Content is sliced by the declared byte size, never by
 * lines, so binary blobs (NUL bytes, invalid UTF-8, header-looking text) stay
 * byte-exact. Returns `null` when the output does not follow the protocol; the
 * caller then falls back to per-slide `git show`.
 *
 * Exported as a pure function so the protocol (including `missing` replies and
 * binary content that looks like a header) can be unit-tested directly.
 */
export function parseCatFileBatchOutput(out: Buffer, refs: readonly string[]): Map<string, string> | null {
  const sources = new Map<string, string>();
  let pos = 0;
  for (const ref of refs) {
    const nl = out.indexOf(0x0a, pos);
    if (nl < 0) return null;
    const header = out.toString('latin1', pos, nl);
    pos = nl + 1;
    if (header === `${ref} missing`) continue;
    const match = /^([0-9a-f]{40}) (blob|tree|commit|tag) (\d+)$/.exec(header);
    if (match === null) return null;
    const size = Number(match[3]);
    if (!Number.isSafeInteger(size) || size < 0 || pos + size >= out.length) return null;
    if (out[pos + size] !== 0x0a) return null; // the content is followed by exactly one LF
    if (match[2] === 'blob') sources.set(ref, out.toString('utf8', pos, pos + size));
    pos += size + 1;
  }
  return pos === out.length ? sources : null;
}

/**
 * T8.2: reads the sources of all `refs` with ONE `git cat-file --batch`
 * (stdin: `<sha>:<path>` per line). Returns `null` when git fails (unavailable,
 * timeout, buffer overflow, bad object protocol) so the caller can repeat the
 * read with the legacy per-slide `git show` loop — the old failure semantics.
 */
async function readSlideSourcesBatch(ctx: GitContext, refs: readonly string[]): Promise<Map<string, string> | null> {
  if (refs.length === 0) return new Map();
  const result = await git(ctx, ['cat-file', '--batch'], {
    encoding: 'buffer',
    input: refs.map((ref) => `${ref}\n`).join(''),
    maxBufferBytes: SLIDE_BATCH_MAX_BUFFER_BYTES,
  });
  if (!result.ok || !Buffer.isBuffer(result.stdout)) return null;
  return parseCatFileBatchOutput(result.stdout, refs);
}

/** Pre-T8.2 per-slide read (`git show <sha>:<path>`), kept as the batch fallback (failures → no meta). */
async function readSlideSourcesOneByOne(ctx: GitContext, refs: readonly string[]): Promise<Map<string, string>> {
  const sources = new Map<string, string>();
  for (const ref of refs) {
    const blob = await git(ctx, ['show', ref]);
    if (blob.ok) sources.set(ref, stdoutText(blob));
  }
  return sources;
}

interface SlideMeta {
  slideId: string | null;
  title: string | null;
}

/** Front matter `id`/`title` of a slide source through `parseSlide`; parse errors → `null`s. */
function parseSlideMeta(source: string, file: string): SlideMeta {
  try {
    const parsed = parseSlide(source, { file });
    const fm = parsed.frontMatter;
    const rawId = fm['id'];
    const rawTitle = fm['title'];
    const slideId = typeof rawId === 'string' && rawId.trim() !== '' ? rawId.trim() : rawId === undefined || rawId === null ? null : String(rawId);
    const title = typeof rawTitle === 'string' && rawTitle !== '' ? rawTitle : rawTitle === undefined || rawTitle === null ? null : String(rawTitle);
    return { slideId, title };
  } catch {
    return { slideId: null, title: null };
  }
}

/** The `exclude` guard for `git grep -E`: escapes POSIX ERE metacharacters of a slide id. */
function escapeEre(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/* -------------------------------------------------------------------------- */
/* History: list / show                                                        */
/* -------------------------------------------------------------------------- */

/**
 * `prs_history_list {deckId, limit?}` → `{deckId, currentBranch, head, commits, hasMore}`.
 * One `git log -n <limit+1>` over HEAD (the current branch only); `hasMore` =
 * more than `limit` commits exist. Read-only, no queue, no lock.
 */
export async function historyList(service: DeckService, rawArgs: unknown): Promise<Envelope<HistoryListResult>> {
  try {
    const args = parseHistoryListArgs(rawArgs);
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const ensured = await service.ensureGitLocked(args.deckId);
    if (!ensured.ok) throw new HostError(ensured.error?.code ?? GIT_FAILED, ensured.error?.message ?? 'не удалось подготовить git-репозиторий деки');
    const ctx = makeGitContext(service, resolved.root);
    const { detached, head, branch: currentBranch } = await isDetachedHead(ctx);
    if (head === null) {
      return ok({ deckId: args.deckId, currentBranch, head: null, commits: [], hasMore: false, detached: false });
    }
    const log = await git(ctx, [
      'log',
      '-n',
      String(args.limit + 1),
      '--format=%H%x1f%h%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%b%x1e',
      'HEAD',
    ]);
    if (!log.ok) throw gitError(log, 'не удалось прочитать историю коммитов');
    const records = parseLogRecords(stdoutText(log));
    const hasMore = records.length > args.limit;
    const pageRecords = records.slice(0, args.limit);
    // T5.4 M3: ONE `git log --name-only` derives `service`/`kind` from the actual paths.
    const serviceFlags = await readServiceFlags(ctx, pageRecords.length);
    const commits = pageRecords.map((record) => toCommitInfo(args.deckId, record, serviceFlags.get(record.sha) === true));
    return ok({ deckId: args.deckId, currentBranch, head, commits, hasMore, detached });
  } catch (error) {
    return toEnvelope(error);
  }
}

/**
 * `prs_history_show {deckId, commit, slideId?}` → `{commit: CommitDetail, slide: SlideDiffView|null}`.
 * `changed` keeps only `slides/*.html`, `deck.yaml`, `theme/**`, `assets/**`,
 * `.gitignore`, `.gitattributes`; `changedSlides` only `SLIDE_FILE_RE` slides
 * (≤ `MAX_CHANGED_SLIDES`, sources read only for those). `slideId` selects the
 * diff (A/M preferred over D); a slide id not changed by the commit is `E400`,
 * an unknown commit `E413`. Without `slideId` the `slide` is `null`.
 *
 * T8.2: fixed number of git processes, independent of the number of changed
 * slides — repo probes (2), `rev-parse --verify` of the commit (1), commit
 * metadata (`show -s`, 1), changed paths (`diff-tree -r -c --root
 * --no-commit-id --name-status --no-renames -z`, 1) and the sources of all
 * listed slides (`cat-file --batch`, 1): 6 without `slideId`, 7 with it (the
 * `show … -U3` diff of the selected slide). Previously the sources took up to
 * 200 separate `git show` spawns, plus one `show --name-only` for `service`.
 */
export async function historyShow(service: DeckService, rawArgs: unknown): Promise<Envelope<HistoryShowResult>> {
  try {
    const args = parseHistoryShowArgs(rawArgs);
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const ensured = await service.ensureGitLocked(args.deckId);
    if (!ensured.ok) throw new HostError(ensured.error?.code ?? GIT_FAILED, ensured.error?.message ?? 'не удалось подготовить git-репозиторий деки');
    const ctx = makeGitContext(service, resolved.root);
    const sha = await resolveCommit(ctx, args.commit);
    const record = await readCommitRecord(ctx, sha);
    const parent = record.parents[0] ?? null;

    // T8.2: ONE `git diff-tree -r --name-status` lists the changed paths (the same
    // git order as the former `git show --name-status`). `--root` makes the root
    // commit diff against the empty tree; `--no-commit-id` keeps the output to
    // `status\0path\0…`; `-c` keeps merge commits on the combined diff the former
    // `git show --name-status` produced (statuses like `MM` → `M`). The raw paths
    // also decide `service`, so the separate `git show --name-only` is gone.
    const statusResult = await git(ctx, [
      'diff-tree',
      '-r',
      '-c',
      '--root',
      '--no-commit-id',
      '--name-status',
      '--no-renames',
      '-z',
      sha,
    ]);
    if (!statusResult.ok) throw gitError(statusResult, 'не удалось прочитать изменения коммита');
    const statusEntries = parseNameStatusZ(stdoutText(statusResult));
    const info = toCommitInfo(args.deckId, record, isServicePaths(statusEntries.map((entry) => entry.path)));
    const changed = filterChangedFiles(statusEntries);

    const slideEntries = changed.filter(
      (entry): entry is ChangedFile & { status: 'A' | 'M' | 'D' } =>
        entry.area === 'slide' && (entry.status === 'A' || entry.status === 'M' || entry.status === 'D') && isSlidePath(entry.path),
    );
    // T5.4 transparency: order by slide number first, then keep the first MAX_CHANGED_SLIDES
    // (the badge says «показаны первые 200 из N» — so it really is the first 200 in deck order).
    const limited = [...slideEntries]
      .sort((a, b) => slideNum(a.path) - slideNum(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .slice(0, MAX_CHANGED_SLIDES);

    // T8.2: ONE `git cat-file --batch` reads the sources of all listed slides
    // (deleted slides are read from the parent, as before) instead of ≤200
    // sequential `git show` spawns. If the batch fails as a whole, the old
    // per-slide loop repeats the read — same results and failure semantics.
    const refs: string[] = [];
    for (const entry of limited) {
      const ref = slideSourceRef(sha, parent, entry);
      if (ref !== null) refs.push(ref);
    }
    const sources = (await readSlideSourcesBatch(ctx, refs)) ?? (await readSlideSourcesOneByOne(ctx, refs));

    const changedSlides: ChangedSlide[] = limited.map((entry) => {
      const nn = slideNumberOf(entry.path);
      const ref = slideSourceRef(sha, parent, entry);
      const source = ref !== null ? sources.get(ref) : undefined;
      const meta: SlideMeta = source !== undefined ? parseSlideMeta(source, entry.path) : { slideId: null, title: null };
      return {
        slideId: meta.slideId,
        file: entry.path,
        status: entry.status,
        title: meta.title,
        thumbBeforeUrl: entry.status === 'A' || parent === null || nn === null ? null : historyThumbUrl(args.deckId, parent, nn),
        thumbAfterUrl: entry.status === 'D' || nn === null ? null : historyThumbUrl(args.deckId, sha, nn),
      };
    });

    // T5.4 transparency: the real number of changed slides + whether the 200 cap cut the list.
    const detail: CommitDetail = {
      ...info,
      changed,
      changedSlides,
      changedSlidesTotal: slideEntries.length,
      changedSlidesTruncated: slideEntries.length > limited.length,
    };

    let slide: SlideDiffView | null = null;
    if (args.slideId !== undefined) {
      const candidates = changedSlides.filter((item) => item.slideId === args.slideId);
      const chosen = candidates.find((item) => item.status === 'A' || item.status === 'M') ?? candidates[0];
      if (chosen === undefined) {
        throw new HostError(INVALID_ARGUMENT, `слайд «${args.slideId}» не изменён в коммите ${info.shortSha}`, {
          slideId: args.slideId,
          commit: sha,
        });
      }
      const diffResult = await git(ctx, ['show', '--format=', '--no-color', '--no-ext-diff', '--no-renames', '-U3', sha, '--', chosen.file]);
      if (!diffResult.ok) throw gitError(diffResult, 'не удалось построить diff слайда');
      let diff = stdoutText(diffResult).replace(/\r\n/g, '\n');
      let truncated = false;
      if (diff.length > MAX_DIFF_CHARS) {
        diff = diff.slice(0, MAX_DIFF_CHARS);
        truncated = true;
      }
      slide = { file: chosen.file, slideId: chosen.slideId, status: chosen.status, diff, truncated };
    }

    return ok({ commit: detail, slide });
  } catch (error) {
    return toEnvelope(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Git lock helpers for mutating commands                                      */
/* -------------------------------------------------------------------------- */

/** Human action label for the `E403` "выполняется операция с версиями: …" message. */
export function gitBusyActionLabel(action: GitBusyAction): string {
  return action === 'restore' ? 'возврат слайдов' : action === 'switch' ? 'переключение варианта' : 'создание варианта';
}

/** Agent busy (session/running) or another version operation of the deck → `E403` before any queue entry. */
function assertCanMutate(service: DeckService, actor: HistoryActor, deckId: string, action: GitBusyAction, command: string): void {
  if (actor.agentRunning || service.isBusy(actor.sessionId)) {
    throw new HostError(BUSY, `агент работает: команда «${command}» недоступна, пока сессия занята`, { sessionId: actor.sessionId });
  }
  if (service.isGitBusy(deckId)) {
    const active = service.getState().gitBusy;
    const effective = active !== null && active.deckId === deckId ? active.action : action;
    throw new HostError(BUSY, `выполняется операция с версиями: ${gitBusyActionLabel(effective)}`, { deckId, gitBusy: effective });
  }
}

/** Minimal caller context of the mutating history commands (`runUiCommand` supplies the session id/running flag). */
export interface HistoryActor {
  sessionId: string;
  agentRunning: boolean;
}

const DEFAULT_ACTOR: HistoryActor = { sessionId: '', agentRunning: false };

/**
 * Sets `gitBusy` BEFORE the queue (so the polling UI locks immediately, even
 * while an agent tool is queued ahead), runs `fn` (normally `runExclusive`) and
 * clears the lock in `finally` — also when the operation throws.
 */
async function runWithGitBusy<T extends object>(service: DeckService, deckId: string, action: GitBusyAction, fn: () => Promise<Envelope<T>>): Promise<Envelope<T>> {
  service.setGitBusy(deckId, action);
  try {
    return await fn();
  } catch (error) {
    return toEnvelope(error) as Envelope<T>;
  } finally {
    service.setGitBusy(deckId, null);
  }
}

/** `ensureGitLocked` mapped to a thrown `E411`/`E412` (callers inside the queue). */
async function ensureGitOrThrow(service: DeckService, deckId: string): Promise<void> {
  const ensured = await service.ensureGitLocked(deckId);
  if (!ensured.ok) {
    throw new HostError(ensured.error?.code ?? GIT_FAILED, ensured.error?.message ?? 'не удалось подготовить git-репозиторий деки');
  }
}

async function runExclusiveEnvelope<T extends object>(service: DeckService, deckId: string, fn: () => Promise<Envelope<T>>): Promise<Envelope<T>> {
  return service.runExclusive(deckId, async () => {
    try {
      return await fn();
    } catch (error) {
      return toEnvelope(error) as Envelope<T>;
    }
  });
}

/** All tracked files of a commit (POSIX), one `git ls-tree -r --name-only -z`. */
async function treeFiles(ctx: GitContext, rev: string): Promise<string[]> {
  const result = await git(ctx, ['ls-tree', '-r', '--name-only', '-z', rev]);
  if (!result.ok) throw gitError(result, `не удалось прочитать дерево ${rev.slice(0, 7)}`);
  return stdoutText(result)
    .split('\0')
    .filter((path) => path !== '')
    .map((path) => path.replace(/\\/g, '/'));
}

/** Content files of a commit (`slides/**`, `deck.yaml`, `theme/**`, `assets/**`) — the restore union. */
async function contentPaths(ctx: GitContext, rev: string): Promise<string[]> {
  const files = await treeFiles(ctx, rev);
  return files.filter(
    (path) =>
      path === 'deck.yaml' ||
      path.startsWith('slides/') ||
      path.startsWith('theme/') ||
      path.startsWith('assets/'),
  );
}

/** `true` when `slides`, `deck.yaml`, `theme`, `assets` are identical between two commits (`git diff --quiet`). */
async function contentTreesEqual(ctx: GitContext, a: string, b: string): Promise<boolean> {
  const result = await git(ctx, ['diff', '--quiet', a, b, '--', ...RESTORE_CONTENT_ROOTS]);
  if (result.unavailable) throw gitError(result, 'не удалось сравнить деревья коммитов');
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw gitError(result, 'не удалось сравнить деревья коммитов');
}

function isInAllowlist(path: string): boolean {
  for (const root of SOURCE_PATHS) {
    if (path === root || path.startsWith(`${root}/`)) return true;
  }
  return false;
}

/**
 * D6/D7 step 3: commits pending work on the CURRENT branch before a restore or
 * a branch switch/create so nothing is lost and branches do not mix:
 * - `cancelManual` first (the pending timer must not fire mid-operation);
 * - pending source content (allowlist minus `thumbnails/`) → `commitSourceLocked('manual')`
 *   (builds thumbnails, `manual: <summary>`, records `lastCommit`);
 * - only `thumbnails/` pending → `commitPaths` with the allowlist and
 *   `manual: thumbnails` (+ `recordCommit`); `export/` or other non-allowlisted
 *   noise never produces a commit.
 */
interface PendingSaveResult {
  /** `true` only when pending SOURCE content became a `manual: <summary>` commit (not thumbnails-only bookkeeping). */
  saved: boolean;
  /** Sha of the created commit (source or `manual: thumbnails`), or `null` when nothing was committed. */
  sha: string | null;
}

async function commitPendingBeforeBranchChange(service: DeckService, deckId: string, ctx: GitContext): Promise<PendingSaveResult> {
  service.versioning.cancelManual(deckId);
  const deckGit = new DeckGit(ctx.root, { gitExecutable: service.gitExecutable });
  const pending = await deckGit.sourceStatus();
  if (!pending.ok) {
    const code = pending.unavailable === true ? GIT_UNAVAILABLE : GIT_FAILED;
    throw new HostError(code, `не удалось прочитать состояние git перед сменой ветки: ${pending.error ?? 'неизвестная ошибка'}`);
  }
  if (pending.entries.length > 0) {
    const saved = await service.commitSourceLocked(deckId, 'manual');
    if (!saved.committed && saved.reason !== 'clean') {
      throw new HostError(saved.error?.code ?? GIT_FAILED, saved.error?.message ?? 'не удалось сохранить текущие правки перед сменой ветки');
    }
    service.versioning.cancelManual(deckId);
    return { saved: saved.committed, sha: typeof saved.sha === 'string' ? saved.sha : null };
  }
  const status = await deckGit.readStatus();
  if (!status.ok) {
    const code = status.unavailable === true ? GIT_UNAVAILABLE : GIT_FAILED;
    throw new HostError(code, `не удалось прочитать состояние git перед сменой ветки: ${status.error ?? 'неизвестная ошибка'}`);
  }
  const hasAllowlisted = status.entries.some(
    (entry) => isInAllowlist(entry.path) || (entry.origPath !== undefined && isInAllowlist(entry.origPath)),
  );
  if (!hasAllowlisted) return { saved: false, sha: null };
  // Only thumbnails (or other allowlisted bookkeeping) are pending; sources are clean.
  const outcome = await commitPaths(ctx.root, { message: 'manual: thumbnails', paths: SOURCE_PATHS }, ctx.options);
  if (!outcome.committed) {
    if (outcome.reason === 'clean') return { saved: false, sha: null };
    throw new HostError(outcome.error?.code ?? GIT_FAILED, outcome.error?.message ?? 'не удалось сохранить миниатюры перед сменой ветки');
  }
  if (outcome.sha !== null) {
    service.recordCommit(deckId, {
      sha: outcome.sha,
      shortSha: outcome.shortSha ?? outcome.sha.slice(0, 7),
      subject: outcome.subject ?? 'manual: thumbnails',
    });
  }
  service.versioning.cancelManual(deckId);
  return { saved: false, sha: outcome.sha };
}

/* -------------------------------------------------------------------------- */
/* History: restore                                                            */
/* -------------------------------------------------------------------------- */

/**
 * `prs_history_restore {deckId, commit}` → `{commit, created, deck}` (D6).
 * Restores only the content of `<commit>` as a NEW commit on the current
 * branch: `restore: <shortSha> <subject>`; pending sources are committed first
 * (`manual:`), thumbnails are rebuilt and committed, `export/`/`build/`/
 * `deck.json`/`.gitignore`/`.gitattributes`/other branches are untouched.
 * The same content tree as HEAD is a no-op (`created:false`, no commit).
 */
export async function historyRestore(
  service: DeckService,
  rawArgs: unknown,
  actor: HistoryActor = DEFAULT_ACTOR,
): Promise<Envelope<HistoryRestoreResult>> {
  try {
    const args = parseHistoryRestoreArgs(rawArgs);
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    assertCanMutate(service, actor, args.deckId, 'restore', 'prs_history_restore');
    return await runWithGitBusy(service, args.deckId, 'restore', () =>
      runExclusiveEnvelope(service, args.deckId, async () => {
        await ensureGitOrThrow(service, args.deckId);
        const again = service.resolveDeck(args.deckId);
        if (!again.ok) return again;
        const base = makeGitContext(service, again.root);
        const ctx = base;
        // T5.4 MIN-9: in a detached HEAD the restore is refused with a clear E412 reason.
        const headState = await isDetachedHead(ctx);
        if (headState.detached) throw detachedHeadError('restore');
        const target = await resolveCommit(ctx, args.commit);
        const targetInfo = await readCommitInfo(ctx, args.deckId, target);
        const targetShort = targetInfo.shortSha !== '' ? targetInfo.shortSha : target.slice(0, 7);
        const targetRef: HistoryRestoreTarget = { sha: target, shortSha: targetShort, subject: targetInfo.subject };
        const scope: HistoryRestoreScope = { restored: [...RESTORE_SCOPE], untouched: [...RESTORE_UNTOUCHED] };
        const resultBase = { target: targetRef, scope, detached: false };

        const targetTree = await treeFiles(ctx, target);
        if (!targetTree.includes('deck.yaml') || !targetTree.some(isSlidePath)) {
          throw new HostError(GIT_FAILED, `коммит ${targetShort} не содержит деку (нужны deck.yaml и хотя бы один слайд slides/NN-*.html)`, {
            commit: target,
          });
        }

        const head = headState.head;
        if (head === null) throw new HostError(GIT_FAILED, 'в репозитории деки нет HEAD — возврат невозможен');

        if (await contentTreesEqual(ctx, target, head)) {
          // D6 step 2: nothing to restore at the tree level — no commit. The view is
          // rebuilt from the current worktree and the current HEAD info is returned.
          const headInfo = await readCommitInfo(ctx, args.deckId, head);
          const deck = await service.rebuildView(args.deckId);
          return ok({ commit: headInfo, created: false, deck, ...resultBase, savedCurrent: false, savedCommit: null });
        }

        const pendingSave = await commitPendingBeforeBranchChange(service, args.deckId, base);
        const headNow = await headCommit(ctx);
        if (headNow === null) throw new HostError(GIT_FAILED, 'в репозитории деки нет HEAD — возврат невозможен');
        // T5.4 M2: `savedCurrent` only when pending SOURCES became a `manual: <summary>` commit;
        // the automatic `manual: thumbnails` bookkeeping is not promised to the user as saved edits.
        const savedCurrent = pendingSave.saved;
        const savedCommit = savedCurrent && pendingSave.sha !== null ? await readCommitInfo(ctx, args.deckId, pendingSave.sha) : null;

        // D6 step 4: restore ONLY content files — union of the target tree and the
        // current HEAD tree (so files added later are removed and deleted ones are
        // restored); `.gitignore`/`.gitattributes` are never rolled back.
        const union = [...new Set([...(await contentPaths(ctx, target)), ...(await contentPaths(ctx, headNow))])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
        if (union.length === 0) throw new HostError(GIT_FAILED, 'в целевом коммите и HEAD нет файлов контента для восстановления');
        const restoreResult = await git(ctx, ['restore', `--source=${target}`, '--staged', '--worktree', '--', ...union]);
        if (!restoreResult.ok) throw gitError(restoreResult, 'не удалось восстановить файлы коммита');

        // D6 step 5: the build must not lose the restore; a failure is recorded and
        // the commit still happens (the view is retried after the commit).
        let deck: DeckView | undefined;
        let buildError: string | undefined;
        try {
          deck = await service.rebuildView(args.deckId);
        } catch (error) {
          buildError = error instanceof Error ? error.message : String(error);
        }

        // D6 step 6: NEW commit on the current branch over the T5.1 allowlist.
        const message = `restore: ${targetShort} ${targetInfo.subject}`.trimEnd();
        const outcome = await commitPaths(ctx.root, { message, paths: SOURCE_PATHS }, ctx.options);
        if (!outcome.committed) {
          if (outcome.reason === 'clean') {
            const unchangedHead = (await headCommit(ctx)) ?? headNow;
            if (deck === undefined) {
              try {
                deck = await service.rebuildView(args.deckId);
              } catch (error) {
                buildError = error instanceof Error ? error.message : String(error);
              }
            }
            if (deck === undefined) {
              throw new HostError(GIT_FAILED, `возврат выполнен, но не удалось пересобрать деку: ${buildError ?? 'неизвестная ошибка'}`);
            }
            return ok({ commit: await readCommitInfo(ctx, args.deckId, unchangedHead), created: false, deck, ...resultBase, savedCurrent, savedCommit });
          }
          throw new HostError(outcome.error?.code ?? GIT_FAILED, outcome.error?.message ?? 'не удалось создать коммит restore');
        }
        if (outcome.sha === null) throw new HostError(GIT_FAILED, 'git не вернул sha коммита restore');
        const newSha = outcome.sha;
        service.recordCommit(args.deckId, {
          sha: newSha,
          shortSha: outcome.shortSha ?? newSha.slice(0, 7),
          subject: outcome.subject ?? message,
        });
        if (deck === undefined) {
          try {
            deck = await service.rebuildView(args.deckId);
          } catch (error) {
            buildError = error instanceof Error ? error.message : String(error);
          }
        }
        const commitInfo = await readCommitInfo(ctx, args.deckId, newSha);
        if (deck === undefined) {
          // The commit exists, but the restored deck cannot be built at all. The
          // client gets E412 with `details.created` so it can refresh and report.
          return {
            ok: false,
            error: {
              code: GIT_FAILED,
              message: `возврат выполнен (коммит ${commitInfo.shortSha}), но не удалось пересобрать деку: ${buildError ?? 'неизвестная ошибка'}`,
              details: { created: true, sha: newSha, commit: commitInfo, buildError: buildError ?? null },
            },
          };
        }
        return ok({ commit: commitInfo, created: true, deck, ...resultBase, savedCurrent, savedCommit });
      }),
    );
  } catch (error) {
    return toEnvelope(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Variants: list / create / switch / compare                                  */
/* -------------------------------------------------------------------------- */

function variantInfoOf(entry: RefEntry, current: string | null): VariantInfo {
  return {
    name: entry.name,
    isVariant: entry.name.startsWith('variant/'),
    current: current !== null && entry.name === current,
    sha: entry.sha,
    shortSha: entry.sha.slice(0, 7),
    subject: entry.subject,
    date: entry.date,
    source: commitSourceOf(entry.subject),
  };
}

/**
 * `prs_variant_list {deckId}` → `{current, base, branches}`. `base` prefers
 * `main`/`master` among non-variant branches, else the first non-variant branch
 * alphabetically, else `null`; order: base, other non-variants, `variant/*`.
 */
export async function variantList(service: DeckService, rawArgs: unknown): Promise<Envelope<VariantListResult>> {
  try {
    const args = parseVariantListArgs(rawArgs);
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const ensured = await service.ensureGitLocked(args.deckId);
    if (!ensured.ok) throw new HostError(ensured.error?.code ?? GIT_FAILED, ensured.error?.message ?? 'не удалось подготовить git-репозиторий деки');
    const ctx = makeGitContext(service, resolved.root);
    const refs = await readLocalBranches(ctx);
    const current = await currentBranchOf(ctx);
    const head = await headCommit(ctx);
    // T5.4 MIN-9: detached HEAD → `current:null`, `detached:true`; an unborn branch is not detached.
    const detached = head !== null && current === null;
    const nonVariants = refs.filter((entry) => !entry.name.startsWith('variant/'));
    const variants = refs.filter((entry) => entry.name.startsWith('variant/'));
    let base: string | null = null;
    if (nonVariants.some((entry) => entry.name === 'main')) base = 'main';
    else if (nonVariants.some((entry) => entry.name === 'master')) base = 'master';
    else if (nonVariants.length > 0) base = nonVariants[0]?.name ?? null;

    const ordered: RefEntry[] = [];
    const seen = new Set<string>();
    const push = (entry: RefEntry | undefined): void => {
      if (entry === undefined || seen.has(entry.name)) return;
      seen.add(entry.name);
      ordered.push(entry);
    };
    if (base !== null) push(refs.find((entry) => entry.name === base));
    for (const entry of nonVariants) push(entry);
    for (const entry of variants) push(entry);

    return ok({ current, base, branches: ordered.map((entry) => variantInfoOf(entry, current)), detached });
  } catch (error) {
    return toEnvelope(error);
  }
}

async function variantCreateLocked(service: DeckService, deckId: string, name: string, shouldSwitch: boolean): Promise<Envelope<VariantCreateResult>> {
  await ensureGitOrThrow(service, deckId);
  const resolved = service.resolveDeck(deckId);
  if (!resolved.ok) return resolved;
  const ctx = makeGitContext(service, resolved.root);
  // T5.4 MIN-9: a variant is always a branch from a branch; create is refused in detached HEAD.
  const headState = await isDetachedHead(ctx);
  if (headState.detached) throw detachedHeadError('create');
  const branch = `variant/${name}`;
  const refs = await readLocalBranches(ctx);
  if (refs.some((entry) => entry.name === branch)) {
    throw new HostError(BRANCH_EXISTS, `ветка «${branch}» уже существует`, { branch });
  }
  await commitPendingBeforeBranchChange(service, deckId, ctx);
  const created = await git(ctx, ['branch', '--', branch]);
  if (!created.ok) throw gitError(created, `не удалось создать ветку ${branch}`);
  if (!shouldSwitch) {
    const current = await currentBranchOf(ctx);
    return ok({ branch, created: true as const, switched: false, current, deck: null });
  }
  const checkout = await git(ctx, ['checkout', '-q', branch]);
  if (!checkout.ok) throw gitError(checkout, `ветка ${branch} создана, но переключиться на неё не удалось`);
  const deck = await service.rebuildView(deckId);
  return ok({ branch, created: true as const, switched: true, current: branch, deck });
}

/**
 * `prs_variant_create {deckId, name, switch?}` → `{branch: 'variant/<name>', created:true, switched, current, deck}`.
 * `variant/<name>` is branched from HEAD after pending sources were committed
 * on the current branch (`manual:`); by default the new branch is checked out
 * and the deck view is rebuilt. Existing branch → `E414`; bad name → `E400`.
 */
export async function variantCreate(
  service: DeckService,
  rawArgs: unknown,
  actor: HistoryActor = DEFAULT_ACTOR,
): Promise<Envelope<VariantCreateResult>> {
  try {
    const args = parseVariantCreateArgs(rawArgs);
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    assertCanMutate(service, actor, args.deckId, 'create', 'prs_variant_create');
    return await runWithGitBusy(service, args.deckId, 'create', () =>
      runExclusiveEnvelope(service, args.deckId, () => variantCreateLocked(service, args.deckId, args.name, args.switch)),
    );
  } catch (error) {
    return toEnvelope(error);
  }
}

async function variantSwitchLocked(service: DeckService, deckId: string, branch: string): Promise<Envelope<VariantSwitchResult>> {
  await ensureGitOrThrow(service, deckId);
  const resolved = service.resolveDeck(deckId);
  if (!resolved.ok) return resolved;
  const ctx = makeGitContext(service, resolved.root);
  const refs = await readLocalBranches(ctx);
  if (!refs.some((entry) => entry.name === branch)) {
    throw new HostError(REVISION_NOT_FOUND, `ветка «${branch}» не найдена`, { branch });
  }
  const current = await currentBranchOf(ctx);
  if (current === branch) {
    const deck = await service.rebuildView(deckId);
    return ok({ current: branch, deck });
  }
  await commitPendingBeforeBranchChange(service, deckId, ctx);
  // No `-f`: untracked/user files must never be discarded; a checkout that would
  // overwrite them fails with git's own text → E412, the branch is unchanged.
  const checkout = await git(ctx, ['checkout', '-q', branch]);
  if (!checkout.ok) throw gitError(checkout, `не удалось переключиться на ветку ${branch}`);
  const deck = await service.rebuildView(deckId);
  return ok({ current: branch, deck });
}

/**
 * `prs_variant_switch {deckId, branch}` → `{current, deck}`. Unknown local
 * branch → `E413`, syntactically bad branch → `E400`, busy/gitBusy → `E403`.
 * Pending sources are committed on the CURRENT branch first (`manual:`); then
 * `git checkout -q <branch>` (never `-f`), then the view/cache/thumbnails are
 * rebuilt for the new branch.
 */
export async function variantSwitch(
  service: DeckService,
  rawArgs: unknown,
  actor: HistoryActor = DEFAULT_ACTOR,
): Promise<Envelope<VariantSwitchResult>> {
  try {
    const args = parseVariantSwitchArgs(rawArgs);
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    assertCanMutate(service, actor, args.deckId, 'switch', 'prs_variant_switch');
    return await runWithGitBusy(service, args.deckId, 'switch', () =>
      runExclusiveEnvelope(service, args.deckId, () => variantSwitchLocked(service, args.deckId, args.branch)),
    );
  } catch (error) {
    return toEnvelope(error);
  }
}

/** Reads the branch tip sha through `git rev-parse <branch>^{commit}` (E413 when it disappears). */
async function resolveBranchSha(ctx: GitContext, branch: string): Promise<string> {
  const result = await git(ctx, ['rev-parse', '--verify', `${branch}^{commit}`]);
  if (!result.ok) throw revisionError(result, branch, 'ветка');
  const sha = stdoutText(result).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new HostError(REVISION_NOT_FOUND, `ветка «${branch}» не найдена`, { branch });
  return sha;
}

/**
 * One side of `prs_variant_compare`: finds the slide with `slideId` in the
 * branch tip tree. Fast path: one `git grep -l -E '^id: …' <sha> -- slides`
 * (and one `git show` for the title); fallback when grep does not match:
 * `ls-tree` the slide files and read them one by one with early exit.
 * Missing slide → `{available:false, reason:'slide-missing', file:null, title:null, thumbUrl:null}`.
 */
async function compareSide(ctx: GitContext, deckId: string, branch: string, sha: string, slideId: string): Promise<VariantCompareSide> {
  const base: VariantCompareSide = {
    ref: branch,
    branch,
    sha,
    shortSha: sha.slice(0, 7),
    slideId,
    file: null,
    title: null,
    available: false,
    reason: 'slide-missing',
    thumbUrl: null,
  };

  let file: string | null = null;
  let title: string | null = null;
  let titleRead = false;

  // Fast path: id line of the front matter. `git grep <tree> -- slides` prefixes
  // each match with `<sha>:`; only real `slides/NN-slug.html` paths are accepted.
  const pattern = `^id:[[:space:]]*["']?${escapeEre(slideId)}["']?[[:space:]]*$`;
  const grep = await git(ctx, ['grep', '-l', '-E', pattern, sha, '--', 'slides']);
  if (grep.unavailable) throw gitError(grep, 'не удалось прочитать слайды ветки');
  if (grep.ok) {
    for (const line of stdoutText(grep).split(/\r?\n/)) {
      if (line === '') continue;
      const at = line.indexOf(':slides/');
      const candidate = at >= 0 ? line.slice(at + 1) : line;
      if (isSlidePath(candidate)) {
        file = candidate;
        break;
      }
    }
  }
  if (file === null) {
    // Fallback: enumerate slide files of the branch and read them with early exit.
    const tree = await git(ctx, ['ls-tree', '-r', '--name-only', '-z', sha, '--', 'slides']);
    if (!tree.ok) throw gitError(tree, 'не удалось прочитать дерево ветки');
    const files = stdoutText(tree)
      .split('\0')
      .filter((path) => path !== '' && isSlidePath(path.replace(/\\/g, '/')))
      .map((path) => path.replace(/\\/g, '/'))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const candidate of files) {
      const blob = await git(ctx, ['show', `${sha}:${candidate}`]);
      if (!blob.ok) continue;
      const meta = parseSlideMeta(stdoutText(blob), candidate);
      if (meta.slideId === slideId) {
        file = candidate;
        title = meta.title;
        titleRead = true;
        break;
      }
    }
  }
  if (file === null) return base;
  if (!titleRead) {
    const blob = await git(ctx, ['show', `${sha}:${file}`]);
    if (blob.ok) title = parseSlideMeta(stdoutText(blob), file).title;
    else title = null;
  }
  const nn = slideNumberOf(file) ?? '01';
  // T5.5 M1: only advertise the hi-res compare render when this commit actually has it.
  const large = await git(ctx, ['cat-file', '-e', `${sha}:thumbnails/large/${nn}.png`]);
  const thumbLargeUrl = large.ok ? historyLargeThumbUrl(deckId, sha, nn) : null;
  // `reason` is only present when the slide is missing (`available:false`).
  return {
    ref: base.ref,
    branch: base.branch,
    sha: base.sha,
    shortSha: base.shortSha,
    slideId: base.slideId,
    file,
    title,
    available: true,
    thumbUrl: historyThumbUrl(deckId, sha, nn),
    ...(thumbLargeUrl !== null ? { thumbLargeUrl } : {}),
  };
}

interface SlideOptionEntry {
  slideId: string;
  title: string | null;
  file: string;
}

/** Unquotes a simple YAML scalar of the `id:`/`title:` line captured by `git grep`. */
function parseYamlScalar(raw: string): string {
  const text = raw.trim();
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    try {
      return String(JSON.parse(text));
    } catch {
      return text.slice(1, -1);
    }
  }
  if (text.length >= 2 && text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

/**
 * T5.4 M1: all slides of one branch (id + title + file) for the compare select.
 * Fast path: ONE `git grep -n -E '^(id|title):'`; fallback (no matches / unusual
 * front matter) reads the slide files with `parseSlide`. Sorted by slide number.
 */
async function listSlideOptions(ctx: GitContext, sha: string): Promise<SlideOptionEntry[]> {
  const grep = await git(ctx, ['grep', '-n', '-E', '^(id|title):[[:space:]]', sha, '--', 'slides']);
  if (grep.unavailable) throw gitError(grep, 'не удалось прочитать слайды ветки');
  const byFile = new Map<string, { id?: string; title?: string }>();
  if (grep.ok) {
    const prefix = `${sha}:`;
    for (const line of stdoutText(grep).split(/\r?\n/)) {
      if (!line.startsWith(prefix)) continue;
      const match = /^(slides\/[^:]+):\d+:(id|title):[ \t]?(.*)$/.exec(line.slice(prefix.length));
      if (match === null) continue;
      const file = (match[1] ?? '').replace(/\\/g, '/');
      if (!isSlidePath(file)) continue;
      const entry = byFile.get(file) ?? {};
      if (match[2] === 'id') entry.id = parseYamlScalar(match[3] ?? '');
      else entry.title = parseYamlScalar(match[3] ?? '');
      byFile.set(file, entry);
    }
  }
  const out: SlideOptionEntry[] = [];
  for (const [file, entry] of byFile) {
    if (entry.id === undefined || entry.id.trim() === '') continue;
    out.push({ slideId: entry.id.trim(), title: entry.title !== undefined && entry.title !== '' ? entry.title : null, file });
  }
  if (out.length === 0) {
    // Fallback: enumerate the slide files of the branch and parse their front matter.
    const tree = await git(ctx, ['ls-tree', '-r', '--name-only', '-z', sha, '--', 'slides']);
    if (!tree.ok) throw gitError(tree, 'не удалось прочитать дерево ветки');
    const files = stdoutText(tree)
      .split('\0')
      .filter((path) => path !== '' && isSlidePath(path.replace(/\\/g, '/')))
      .map((path) => path.replace(/\\/g, '/'));
    for (const file of files) {
      const blob = await git(ctx, ['show', `${sha}:${file}`]);
      if (!blob.ok) continue;
      const meta = parseSlideMeta(stdoutText(blob), file);
      if (meta.slideId !== null && meta.slideId.trim() !== '') out.push({ slideId: meta.slideId.trim(), title: meta.title, file });
    }
  }
  return out.sort((a, b) => slideNum(a.file) - slideNum(b.file) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/**
 * `prs_variant_compare {deckId, a, b, slideId}` → `{a, b, diff, truncated, slides}`.
 * Both `a`/`b` are existing local branches (`E413` when missing, `E400` when not
 * valid names); a slide missing in one branch yields `available:false,
 * reason:'slide-missing'`; missing in both → `E402` (its `details.slides` still
 * lists the A∪B options). `diff` is the unified A→B diff of the selected slide
 * (`git diff shaA shaB -- <file(s)>`, capped at `MAX_DIFF_CHARS`); `slides` is
 * the A∪B union for the UI select. A and B may be the same branch (empty diff).
 */
export async function variantCompare(service: DeckService, rawArgs: unknown): Promise<Envelope<VariantCompareResult>> {
  try {
    const args = parseVariantCompareArgs(rawArgs);
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const ensured = await service.ensureGitLocked(args.deckId);
    if (!ensured.ok) throw new HostError(ensured.error?.code ?? GIT_FAILED, ensured.error?.message ?? 'не удалось подготовить git-репозиторий деки');
    const ctx = makeGitContext(service, resolved.root);
    const refs = await readLocalBranches(ctx);
    if (!refs.some((entry) => entry.name === args.a)) throw new HostError(REVISION_NOT_FOUND, `ветка «${args.a}» не найдена`, { branch: args.a });
    if (!refs.some((entry) => entry.name === args.b)) throw new HostError(REVISION_NOT_FOUND, `ветка «${args.b}» не найдена`, { branch: args.b });
    const shaA = await resolveBranchSha(ctx, args.a);
    const shaB = await resolveBranchSha(ctx, args.b);
    const sideA = await compareSide(ctx, args.deckId, args.a, shaA, args.slideId);
    const sideB = await compareSide(ctx, args.deckId, args.b, shaB, args.slideId);
    // T5.4 M1: the A∪B slide options for the compare select (A order first, then B-only).
    const optionsA = await listSlideOptions(ctx, shaA);
    // A = B (same tip sha) → reuse the options; no second grep, and the diff is empty by definition.
    const optionsB = shaA === shaB ? optionsA : await listSlideOptions(ctx, shaB);
    const idsB = new Set(optionsB.map((option) => option.slideId));
    const slides: VariantSlideOption[] = [];
    const seen = new Set<string>();
    for (const option of optionsA) {
      if (seen.has(option.slideId)) continue;
      seen.add(option.slideId);
      slides.push({ slideId: option.slideId, title: option.title, inA: true, inB: idsB.has(option.slideId) });
    }
    for (const option of optionsB) {
      if (seen.has(option.slideId)) continue;
      seen.add(option.slideId);
      slides.push({ slideId: option.slideId, title: option.title, inA: false, inB: true });
    }
    if (!sideA.available && !sideB.available) {
      throw new HostError(SLIDE_NOT_FOUND, `слайд «${args.slideId}» не найден ни в ветке ${args.a}, ни в ветке ${args.b}`, {
        slideId: args.slideId,
        branches: [args.a, args.b],
        slides,
      });
    }
    // T5.4 M1: the unified A→B text diff of the selected slide (both file names when
    // the slide lives under different names or only in one branch).
    const diffPaths = [...new Set([sideA.file, sideB.file].filter((file): file is string => file !== null))].sort();
    let diff = '';
    if (diffPaths.length > 0 && shaA !== shaB) {
      const diffResult = await git(ctx, ['diff', '--no-color', '--no-ext-diff', '--no-renames', '-U3', shaA, shaB, '--', ...diffPaths]);
      if (!diffResult.ok) throw gitError(diffResult, 'не удалось построить diff слайда между ветками');
      diff = stdoutText(diffResult).replace(/\r\n/g, '\n');
    }
    let truncated = false;
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS);
      truncated = true;
    }
    return ok({ a: sideA, b: sideB, diff, truncated, slides });
  } catch (error) {
    return toEnvelope(error);
  }
}

/* -------------------------------------------------------------------------- */
/* Thumbnails of commits (HTTP route)                                          */
/* -------------------------------------------------------------------------- */

export type HistoryThumbnailRead =
  | { ok: true; data: Buffer; sha: string }
  | { ok: false; status: 400 | 404; reason: string };

/**
 * Reads `thumbnails/<nn>.png` from the tree of commit `<ref>` (short or full
 * sha; resolved through `git rev-parse --verify <ref>^{commit}`) with a
 * binary-safe `git cat-file blob` (no textconv). The blob is returned only when
 * it is a PNG (signature checked) and at most `MAX_THUMBNAIL_BYTES`; anything
 * else — bad ref (400), unknown deck/commit/blob, missing git, oversize,
 * non-PNG (404) — is a status without any absolute path or stack.
 *
 * T5.5 M1: `nn` may be `<NN>-large` — the hi-res compare render is read from
 * `thumbnails/large/<NN>.png`; when the commit has no large file the regular
 * `thumbnails/<NN>.png` is served instead (graceful fallback for old commits).
 */
export async function readCommitThumbnail(service: DeckService, deckId: string, ref: string, nn: string): Promise<HistoryThumbnailRead> {
  try {
    if (typeof ref !== 'string' || !HISTORY_THUMB_REF_RE.test(ref)) return { ok: false, status: 400, reason: 'bad-ref' };
    if (typeof nn !== 'string' || !/^\d{2,3}(?:-large)?$/.test(nn)) return { ok: false, status: 404, reason: 'bad-file' };
    if (typeof deckId !== 'string' || !isDeckSlug(deckId)) return { ok: false, status: 404, reason: 'bad-deck' };
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) return { ok: false, status: 404, reason: 'deck-not-found' };
    const ensured = await service.ensureGitLocked(deckId);
    if (!ensured.ok) return { ok: false, status: 404, reason: 'git-unavailable' };
    const ctx = makeGitContext(service, resolved.root);
    const rev = await git(ctx, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (!rev.ok) return { ok: false, status: 404, reason: 'commit-not-found' };
    const sha = stdoutText(rev).trim();
    if (!/^[0-9a-f]{40}$/.test(sha)) return { ok: false, status: 404, reason: 'commit-not-found' };
    const largeMatch = /^(\d{2,3})-large$/.exec(nn);
    const candidates =
      largeMatch !== null
        ? [`thumbnails/large/${largeMatch[1] ?? ''}.png`, `thumbnails/${largeMatch[1] ?? ''}.png`]
        : [`thumbnails/${nn}.png`];
    for (const candidate of candidates) {
      const blob = await git(ctx, ['cat-file', 'blob', `${sha}:${candidate}`], {
        encoding: 'buffer',
        maxBufferBytes: 4 * MAX_THUMBNAIL_BYTES,
      });
      if (!blob.ok) continue;
      const data = Buffer.isBuffer(blob.stdout) ? blob.stdout : Buffer.from(String(blob.stdout), 'utf8');
      if (data.length === 0 || data.length > MAX_THUMBNAIL_BYTES) return { ok: false, status: 404, reason: 'too-large' };
      if (data.length < PNG_SIGNATURE.length || !data.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        return { ok: false, status: 404, reason: 'not-png' };
      }
      return { ok: true, data, sha };
    }
    return { ok: false, status: 404, reason: 'blob-not-found' };
  } catch {
    return { ok: false, status: 404, reason: 'error' };
  }
}

/* -------------------------------------------------------------------------- */
/* Command dispatcher                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Executes one T5.2 history/variant UI command: parses `rawInput` JSON (E400),
 * dispatches to the typed function (arguments are validated there), records
 * `lastOperation` for EVERY attempt (also `E403`/`E400`/unknown command) and
 * never throws. Called by `runUiCommand` for the seven history names; kept
 * self-contained so the history layer is testable without the T2.1 dispatcher.
 */
export async function runHistoryCommand(
  service: DeckService,
  name: string,
  rawInput: unknown,
  sessionId = '',
  agentRunning = false,
): Promise<Envelope> {
  let env: Envelope = toEnvelope(new HostError(INTERNAL, 'команда не выполнена'));
  let deckId: string | undefined;
  const commandName = typeof name === 'string' ? name : String(name);
  try {
    if (!isHistoryCommandName(name)) throw new HostError(INVALID_ARGUMENT, `неизвестная команда «${commandName}»`);
    if (rawInput !== undefined && rawInput !== null && typeof rawInput !== 'string') {
      throw new HostError(INVALID_ARGUMENT, 'rawInput: ожидается строка с JSON-аргументами');
    }
    const text = typeof rawInput === 'string' ? rawInput.trim() : '';
    let parsed: unknown = {};
    if (text !== '') {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new HostError(INVALID_ARGUMENT, 'rawInput: невалидный JSON');
      }
    }
    if (!isRecord(parsed)) throw new HostError(INVALID_ARGUMENT, 'rawInput: ожидается JSON-объект');
    if (typeof parsed['deckId'] === 'string') deckId = parsed['deckId'];
    const actor: HistoryActor = { sessionId: typeof sessionId === 'string' ? sessionId : '', agentRunning: agentRunning === true };
    switch (name) {
      case 'prs_history_list':
        env = await historyList(service, parsed);
        break;
      case 'prs_history_show':
        env = await historyShow(service, parsed);
        break;
      case 'prs_history_restore':
        env = await historyRestore(service, parsed, actor);
        break;
      case 'prs_variant_list':
        env = await variantList(service, parsed);
        break;
      case 'prs_variant_create':
        env = await variantCreate(service, parsed, actor);
        break;
      case 'prs_variant_switch':
        env = await variantSwitch(service, parsed, actor);
        break;
      case 'prs_variant_compare':
        env = await variantCompare(service, parsed);
        break;
    }
  } catch (error) {
    env = toEnvelope(error);
  }
  try {
    service.noteOperation({
      op: commandName,
      ...(deckId !== undefined ? { deckId } : {}),
      ok: env.ok,
      ...(env.ok ? {} : { errorCode: env.error.code }),
    });
  } catch {
    // State bookkeeping must never mask the command result.
  }
  return env;
}
