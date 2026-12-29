/**
 * Shared helpers of the T5.2 `test:history` layer (`packages/verify/src/history`).
 *
 * Every test runs against a REAL system `git` CLI on temp copies of fixtures
 * (`fixtures/**` is only read, never written). The module checks `git --version`
 * at import time and throws a clear error when git is missing — the layer never
 * skips itself.
 *
 * `seedHistoryDeck` builds a small real deck (`history-deck`) with a five-commit
 * seed history and REAL thumbnails:
 *
 *   deck: created            root, no thumbnails (cover → 404 → UI placeholder)
 *   manual: 01-bullets       first thumbnails + a text edit of 01-bullets
 *   agent: add scaling comparison
 *   export: html,pdf         only export/** files (noise for changedSlides)
 *   external: 03-free        exact-path commit without a thumbnail rebuild
 *
 * The browser stand (`startHistoryStandServer` + `openHistoryStand`) serves the
 * page over real HTTP so root-relative thumbnail URLs load from the REAL host
 * routes (`/presentation-studio/history/…`, `/presentation-studio/thumbs/…`);
 * UI commands still go through `window.__prsHostCall` → `runUiCommand`.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GIT_AUTHOR_EMAIL, GIT_AUTHOR_NAME, SLIDE_FILE_RE, SOURCE_PATHS, commitPaths, writeDeckYaml } from '@prs/core';
import { DeckService, registerRoutes, runUiCommand } from '@madteacher/dsh-presentation-studio/host';
import type { WebRouteDefinition } from '@madteacher/dsh-presentation-studio/host';

export const REPO_ROOT: string = fileURLToPath(new URL('../../../..', import.meta.url));
export const FIXTURE_BASIC = join(REPO_ROOT, 'fixtures', 'decks', 'basic');
export const HISTORY_DECK_ID = 'history-deck';
export const HISTORY_SESSION = 's1';

/* -------------------------------------------------------------------------- */
/* Git CLI                                                                     */
/* -------------------------------------------------------------------------- */

/** Environment of every git invocation in tests: never prompt for credentials. */
export function gitEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  return { ...process.env, ...(extra ?? {}), GIT_TERMINAL_PROMPT: '0' };
}

function assertGitAvailable(): void {
  try {
    execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('git CLI не найден в PATH: тесты T5.2 требуют настоящий git');
  }
}

assertGitAvailable();

export interface GitCallOptions {
  encoding?: 'utf8' | 'buffer' | undefined;
  env?: Readonly<Record<string, string>> | undefined;
  prefix?: readonly string[] | undefined;
  /** T5.6: raw stdin for commands such as `git fast-import` (`execFileSync({input})`). */
  input?: string | Buffer | undefined;
}

/** Runs the system `git` CLI in `root` (execFileSync, no shell, `windowsHide`, `GIT_TERMINAL_PROMPT=0`). Throws on non-zero exit. */
export function git(root: string, args: readonly string[], options: GitCallOptions = {}): string | Buffer {
  const encoding = options.encoding ?? 'utf8';
  const output = execFileSync(
    'git',
    ['-c', 'core.quotepath=false', '-c', 'core.longpaths=true', ...(options.prefix ?? []), ...args],
    {
      cwd: root,
      encoding,
      windowsHide: true,
      env: gitEnv(options.env),
      // `input` (fast-import) is only wired when stdin is a pipe; assertions never pass it.
      stdio: [options.input !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      ...(options.input !== undefined ? { input: options.input } : {}),
    },
  );
  return encoding === 'buffer' ? (output as Buffer) : String(output);
}

/** Trimmed UTF-8 stdout of a successful git command. */
export function gitText(root: string, args: readonly string[], options: GitCallOptions = {}): string {
  return String(git(root, args, { ...options, encoding: 'utf8' })).trim();
}

/** Commit subjects oldest → newest (`[]` on an unborn branch). */
export function subjects(root: string): string[] {
  try {
    const text = gitText(root, ['log', '--reverse', '--format=%s']);
    return text === '' ? [] : text.split(/\r?\n/);
  } catch {
    return [];
  }
}

/** Commits oldest → newest: `{sha, shortSha, subject}`. */
export function logEntries(root: string): { sha: string; shortSha: string; subject: string }[] {
  try {
    const text = gitText(root, ['log', '--reverse', '--format=%H%x09%h%x09%s']);
    if (text === '') return [];
    return text.split(/\r?\n/).map((line) => {
      const [sha = '', shortSha = '', subject = ''] = line.split('\t');
      return { sha, shortSha, subject };
    });
  } catch {
    return [];
  }
}

/** `git status --porcelain` without the final newline. */
export function statusPorcelain(root: string): string {
  return String(git(root, ['status', '--porcelain'], { encoding: 'utf8' })).replace(/\r?\n$/, '');
}

/** `git cat-file -p <spec>` as UTF-8 (exact blob bytes, no textconv). */
export function catFile(root: string, spec: string): string {
  return String(git(root, ['cat-file', '-p', spec], { encoding: 'utf8' }));
}

/** Stages + commits `paths` with the T5.2 test identity (`Presentation Studio <prs@localhost>`); returns the new sha. */
export async function commitPathsTest(root: string, message: string, paths: readonly string[]): Promise<string> {
  const outcome = await commitPaths(root, { message, paths }, {});
  if (!outcome.committed || outcome.sha === null) {
    throw new Error(`commitPathsTest: «${message}» did not commit (${outcome.reason ?? 'unknown'}): ${outcome.error?.message ?? ''}`);
  }
  return outcome.sha;
}

/* -------------------------------------------------------------------------- */
/* T5.6 — batch commit factory: fixture series via ONE `git fast-import`       */
/* -------------------------------------------------------------------------- */

export interface FastImportCommit {
  /** Single-line commit subject (stored as `<subject>\n`). */
  subject: string;
  /** Deck-relative POSIX paths added/modified by this commit → full new content (UTF-8 text or raw bytes). */
  files: Readonly<Record<string, string | Buffer>>;
}

export interface FastImportOptions {
  /** Parent of the first imported commit (default: the branch starts from an empty tree). */
  from?: string | undefined;
  /** Author/committer timestamp of the first commit (seconds since epoch); each next commit is +1 s. Default: now. */
  baseTimeSeconds?: number | undefined;
  /** Sync index/worktree with the new tip via `git reset --hard` (default `true`). */
  syncWorktree?: boolean | undefined;
}

export interface FastImportResult {
  /** Tip sha of `branch` after the import. */
  tip: string;
  /** Shas of the imported commits, oldest → newest. */
  shas: string[];
}

/**
 * T5.6: appends a series of REAL commits to `branch` through ONE `git
 * fast-import` process (and one marks file) instead of `commit` per entry —
 * each `commitPaths` costs ~7 git spawns (add, diff, commit, 4 inspections).
 * Every imported commit inherits the previous tree, writes the given full file
 * contents as inline blobs (binary-safe), and carries the T5.2 identity
 * `Presentation Studio <prs@localhost>`; the message is `<subject>\n`.
 *
 * The worktree/index are then brought to the new tip with one `git reset
 * --hard`, so the fixture is a clean, real deck exactly as if the commits had
 * been created one by one. Commits are ordinary git objects (same parent
 * chain, subjects, authors, file contents); nothing about the behaviour under
 * test is mocked. Fixture setup only.
 */
export function fastImportCommits(
  root: string,
  branch: string,
  commits: readonly FastImportCommit[],
  options: FastImportOptions = {},
): FastImportResult {
  if (commits.length === 0) throw new Error('fastImportCommits: нужна хотя бы одна серия коммитов');
  const baseTime = options.baseTimeSeconds ?? Math.floor(Date.now() / 1000);
  const firstMark = 1;
  const parts: Buffer[] = [];
  commits.forEach((commit, index) => {
    if (commit.subject.trim() === '' || /[\r\n]/.test(commit.subject)) {
      throw new Error(`fastImportCommits: тема коммита #${index + 1} должна быть непустой однострочной`);
    }
    const mark = firstMark + index;
    const time = baseTime + index;
    const message = Buffer.from(`${commit.subject}\n`, 'utf8');
    const header = [
      `commit refs/heads/${branch}`,
      `mark :${mark}`,
      `author ${GIT_AUTHOR_NAME} <${GIT_AUTHOR_EMAIL}> ${time} +0000`,
      `committer ${GIT_AUTHOR_NAME} <${GIT_AUTHOR_EMAIL}> ${time} +0000`,
      `data ${message.length}`,
      '',
    ].join('\n');
    parts.push(Buffer.from(header, 'utf8'), message, Buffer.from('\n', 'utf8'));
    // `from` follows the commit message: the first commit chains onto the given
    // parent (absent → empty tree), every next one onto the previous mark.
    if (index === 0 && options.from !== undefined) parts.push(Buffer.from(`from ${options.from}\n`, 'utf8'));
    if (index > 0) parts.push(Buffer.from(`from :${firstMark + index - 1}\n`, 'utf8'));
    for (const [path, content] of Object.entries(commit.files)) {
      const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      parts.push(Buffer.from(`M 100644 inline ${path}\ndata ${bytes.length}\n`, 'utf8'), bytes, Buffer.from('\n', 'utf8'));
    }
    parts.push(Buffer.from('\n', 'utf8'));
  });
  parts.push(Buffer.from('done\n', 'utf8'));

  const marksDir = mkdtempSync(join(tmpdir(), 'prs-fast-import-marks-'));
  const marksFile = join(marksDir, 'marks');
  try {
    git(root, ['fast-import', '--quiet', '--done', `--export-marks=${marksFile}`], { input: Buffer.concat(parts) });
    const shas: string[] = [];
    for (const line of readFileSync(marksFile, 'utf8').split(/\r?\n/)) {
      const match = /^:(\d+)\s+([0-9a-f]{40})$/.exec(line.trim());
      if (match === null) continue;
      const mark = Number(match[1]);
      if (mark >= firstMark && mark < firstMark + commits.length) shas[mark - firstMark] = match[2] as string;
    }
    if (shas.length !== commits.length || shas.some((sha) => !/^[0-9a-f]{40}$/.test(sha))) {
      throw new Error(`fastImportCommits: marks не содержат все ${commits.length} коммитов`);
    }
    const tip = shas[shas.length - 1] as string;
    if (options.syncWorktree !== false) git(root, ['reset', '--hard', '-q', tip]);
    // A fixture bug (wrong ref update) must fail loudly, not silently test another commit.
    const resolved = gitText(root, ['rev-parse', '--verify', `refs/heads/${branch}`]);
    if (resolved !== tip) throw new Error(`fastImportCommits: ${branch} указывает на ${resolved}, ожидался ${tip}`);
    return { tip, shas };
  } finally {
    rmSync(marksDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

/** Deck-relative POSIX paths of every file under `root`, excluding `.git/` (fixture writer for fast-import). */
function listDeckFiles(root: string, prefix = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(prefix === '' ? root : join(root, ...prefix.split('/')), { withFileTypes: true })) {
    if (prefix === '' && entry.name === '.git') continue;
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...listDeckFiles(root, relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/* -------------------------------------------------------------------------- */
/* Temp roots                                                                  */
/* -------------------------------------------------------------------------- */

const tempRoots: string[] = [];

/** Fresh temp root (`prs-history-…`); removed by `cleanupTempRoots()`. */
export function makeTempRoot(prefix = 'prs-history-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

/** Removes every temp root created by `makeTempRoot` (best effort, Windows-safe retries). */
export function cleanupTempRoots(): void {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root === undefined) continue;
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch {
      // A leftover temp dir on Windows must not fail an otherwise green test run.
    }
  }
}

/* -------------------------------------------------------------------------- */
/* History deck content (real fixture slides + assets)                         */
/* -------------------------------------------------------------------------- */

export interface HistorySeedTexts {
  bullets: string;
  steps: string;
  free: string;
}

/** Current raw texts of the three seed slides. */
export function readSeedTexts(root: string, deckId = HISTORY_DECK_ID): HistorySeedTexts {
  return {
    bullets: readFileSync(join(root, deckId, 'slides', '01-bullets.html'), 'utf8'),
    steps: readFileSync(join(root, deckId, 'slides', '02-steps.html'), 'utf8'),
    free: readFileSync(join(root, deckId, 'slides', '03-free.html'), 'utf8'),
  };
}

/**
 * Writes the deck content WITHOUT git (three real `fixtures/decks/basic` slides
 * renamed to 01-bullets / 02-steps / 03-free + their assets + `deck.yaml`).
 */
export function writeHistoryDeck(decksRoot: string, deckId = HISTORY_DECK_ID): string {
  const root = join(decksRoot, deckId);
  mkdirSync(join(root, 'slides'), { recursive: true });
  writeDeckYaml(root, { format: 1, id: deckId, title: 'History deck', theme: 'default', aspect: '16:9' });
  writeFileSync(join(root, '.gitignore'), 'build/\ndeck.json\n*.tmp\n', 'utf8');
  writeFileSync(join(root, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(join(root, 'slides', '01-bullets.html'), readFileSync(join(FIXTURE_BASIC, 'slides', '03-bullets.html'), 'utf8'), 'utf8');
  writeFileSync(join(root, 'slides', '02-steps.html'), readFileSync(join(FIXTURE_BASIC, 'slides', '11-steps.html'), 'utf8'), 'utf8');
  writeFileSync(join(root, 'slides', '03-free.html'), readFileSync(join(FIXTURE_BASIC, 'slides', '15-free.html'), 'utf8'), 'utf8');
  cpSync(join(FIXTURE_BASIC, 'assets'), join(root, 'assets'), { recursive: true, force: true });
  return root;
}

/** `git init -q -b main` + the root commit `deck: created` (deck files only — no thumbnails yet). */
export async function initHistoryRepo(decksRoot: string, deckId = HISTORY_DECK_ID): Promise<{ root: string; rootCommit: string }> {
  const root = writeHistoryDeck(decksRoot, deckId);
  git(root, ['init', '-q', '-b', 'main']);
  const rootCommit = await commitPathsTest(root, 'deck: created', SOURCE_PATHS);
  return { root, rootCommit };
}

export interface SeedHistoryCommits {
  deck: { sha: string; shortSha: string; subject: string };
  manual: { sha: string; shortSha: string; subject: string };
  agent: { sha: string; shortSha: string; subject: string };
  export: { sha: string; shortSha: string; subject: string };
  external: { sha: string; shortSha: string; subject: string };
}

export interface SeedHistoryResult {
  deckId: string;
  root: string;
  commits: SeedHistoryCommits;
  /** Texts after the seed edits (`bullets` after the agent edit, `free` after the external edit). */
  texts: HistorySeedTexts;
}

/** The manual/agent/external edits of the history seed (shared by the heavy and light seeds). */
function seedEditedTexts(base: HistorySeedTexts): { manualBullets: string; agentBullets: string; externalFree: string } {
  const manualBullets = base.bullets.replace(
    'Correctness always matters more than cleverness',
    'Correctness always matters more than cleverness — and so does clarity',
  );
  if (manualBullets === base.bullets) throw new Error('seedHistory: manual edit target not found in 01-bullets.html');
  const agentBullets = manualBullets.replace(
    'Notation such as $O(n \\log n)$ describes scaling',
    'Notation such as $O(n \\log n)$ describes scaling, while $O(n^2)$ grows much faster',
  );
  if (agentBullets === manualBullets) throw new Error('seedHistory: agent edit target not found in 01-bullets.html');
  const externalFree = base.free.replace('Invariant first', 'Invariant first — edited externally');
  if (externalFree === base.free) throw new Error('seedHistory: external edit target not found in 03-free.html');
  return { manualBullets, agentBullets, externalFree };
}

function pickSeedCommits(root: string): SeedHistoryCommits {
  const entries = logEntries(root);
  const pick = (index: number): { sha: string; shortSha: string; subject: string } => {
    const entry = entries[index];
    if (entry === undefined) throw new Error(`seedHistory: expected commit #${index} is missing`);
    return entry;
  };
  return { deck: pick(0), manual: pick(1), agent: pick(2), export: pick(3), external: pick(4) };
}

/**
 * Light seed for the command tests: the same five commits and the same file
 * contents as `seedHistoryDeck`, but committed directly with git (T5.6: ONE
 * `git fast-import`, see below) and WITHOUT thumbnail builds (`history_show`
 * only needs URLs; a restore builds the thumbnails itself). Use
 * `seedHistoryDeck` when real PNGs/thumbnails matter.
 *
 * T5.6: the five commits are created by ONE `git fast-import` process (root
 * `deck: created` + manual/agent/export/external) and one `git reset --hard`
 * instead of five `commitPaths` runs (~39 git spawns). The resulting history is
 * the same real git history: identical subjects, author/committer
 * `Presentation Studio <prs@localhost>`, parent chain, changed files and file
 * bytes on disk; only the commit objects' timestamps/shas differ (both are
 * derived dynamically by the tests). Timestamps sit a few minutes in the past,
 * so product commits made afterwards are always newer.
 */
export async function seedHistoryLight(decksRoot: string, deckId = HISTORY_DECK_ID): Promise<SeedHistoryResult> {
  const root = writeHistoryDeck(decksRoot, deckId);
  git(root, ['init', '-q', '-b', 'main']);
  const base = readSeedTexts(decksRoot, deckId);
  const edited = seedEditedTexts(base);

  // Root tree = every file `writeHistoryDeck` wrote (the same set SOURCE_PATHS
  // commits for this deck: deck.yaml, .gitignore, .gitattributes, slides/,
  // assets/; no thumbnails/export yet). Binary assets are kept byte-exact.
  const rootFiles: Record<string, string | Buffer> = {};
  for (const relative of listDeckFiles(root)) {
    rootFiles[relative] = readFileSync(join(root, ...relative.split('/')));
  }
  const exportDir = `export/${deckId}`;
  fastImportCommits(
    root,
    'main',
    [
      { subject: 'deck: created', files: rootFiles },
      { subject: 'manual: 01-bullets', files: { 'slides/01-bullets.html': edited.manualBullets } },
      { subject: 'agent: add scaling comparison', files: { 'slides/01-bullets.html': edited.agentBullets } },
      {
        subject: 'export: html,pdf',
        files: {
          [`${exportDir}/assets/runtime.js`]: 'window.__prsHistoryExport = true;\n',
          [`${exportDir}/${deckId}.html`]: '<!doctype html><html><body><h1>History deck export</h1></body></html>\n',
          [`${exportDir}/${deckId}.pdf`]: '%PDF-1.4\n% history export stub\n',
        },
      },
      { subject: 'external: 03-free', files: { 'slides/03-free.html': edited.externalFree } },
    ],
    { baseTimeSeconds: Math.floor(Date.now() / 1000) - 300 },
  );

  return {
    deckId,
    root,
    commits: pickSeedCommits(root),
    texts: { ...base, bullets: edited.agentBullets, free: edited.externalFree },
  };
}

/**
 * Builds the history deck described in the module comment with REAL thumbnail
 * builds (`service.openDeck` / `commitSource`) and REAL git commits. The given
 * `service` must be constructed with `decksRoot`; versioning may be enabled or
 * not — explicit `commitSource` calls work either way. `service.openDeck`
 * generates the thumbnails of the root content so the next commit carries them.
 */
export async function seedHistoryDeck(service: DeckService, decksRoot: string, deckId = HISTORY_DECK_ID): Promise<SeedHistoryResult> {
  const root = writeHistoryDeck(decksRoot, deckId);
  git(root, ['init', '-q', '-b', 'main']);
  const rootOutcome = await commitPaths(root, { message: 'deck: created', paths: SOURCE_PATHS }, {});
  if (!rootOutcome.committed || rootOutcome.sha === null) throw new Error('seedHistoryDeck: root commit failed');
  const opened = await service.openDeck(deckId);
  if (!opened.ok) throw new Error(`seedHistoryDeck: openDeck failed: ${opened.error.code} ${opened.error.message}`);
  const rootTexts = readSeedTexts(decksRoot, deckId);
  const edited = seedEditedTexts(rootTexts);

  // manual: 01-bullets — sharpen a bullet; `commitSource('manual')` builds all thumbnails first.
  writeFileSync(join(root, 'slides', '01-bullets.html'), edited.manualBullets, 'utf8');
  const manualOutcome = await service.commitSource(deckId, 'manual');
  if (!manualOutcome.committed || manualOutcome.sha === null) {
    throw new Error(`seedHistoryDeck: manual commit failed: ${manualOutcome.reason ?? 'unknown'} ${manualOutcome.error?.message ?? ''}`);
  }

  // agent: add scaling comparison — a second edit of 01-bullets (both thumbnails exist now).
  writeFileSync(join(root, 'slides', '01-bullets.html'), edited.agentBullets, 'utf8');
  const agentOutcome = await service.commitSource(deckId, 'agent', { description: 'add scaling comparison' });
  if (!agentOutcome.committed || agentOutcome.sha === null) {
    throw new Error(`seedHistoryDeck: agent commit failed: ${agentOutcome.reason ?? 'unknown'} ${agentOutcome.error?.message ?? ''}`);
  }

  // export: html,pdf — only export/** changes (generated noise the history UI filters out).
  const exportDir = join(root, 'export', deckId);
  mkdirSync(join(exportDir, 'assets'), { recursive: true });
  writeFileSync(join(exportDir, 'assets', 'runtime.js'), 'window.__prsHistoryExport = true;\n', 'utf8');
  writeFileSync(join(exportDir, `${deckId}.html`), '<!doctype html><html><body><h1>History deck export</h1></body></html>\n', 'utf8');
  writeFileSync(join(exportDir, `${deckId}.pdf`), '%PDF-1.4\n% history export stub\n', 'utf8');
  const exportOutcome = await service.commitSourceLocked(deckId, 'export', { targets: ['html', 'pdf'] });
  if (!exportOutcome.committed || exportOutcome.sha === null) {
    throw new Error(`seedHistoryDeck: export commit failed: ${exportOutcome.reason ?? 'unknown'} ${exportOutcome.error?.message ?? ''}`);
  }

  // external: 03-free — an exact-path commit WITHOUT a thumbnail rebuild.
  writeFileSync(join(root, 'slides', '03-free.html'), edited.externalFree, 'utf8');
  await commitPathsTest(root, 'external: 03-free', ['slides/03-free.html']);

  return {
    deckId,
    root,
    commits: pickSeedCommits(root),
    texts: { ...rootTexts, bullets: edited.agentBullets, free: edited.externalFree },
  };
}

/* -------------------------------------------------------------------------- */
/* UI command + polling                                                        */
/* -------------------------------------------------------------------------- */

export type HistoryEnvelope =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/** Runs one UI command through `runUiCommand` with JSON arguments (the client's own path). */
export async function ui(
  service: DeckService,
  name: string,
  args: unknown = {},
  sessionId = HISTORY_SESSION,
  agentRunning = false,
): Promise<HistoryEnvelope> {
  return (await runUiCommand(service, name, JSON.stringify(args ?? {}), sessionId, agentRunning)) as unknown as HistoryEnvelope;
}

/** Raw `runUiCommand` with a raw string input (for bad-JSON/unknown-command tests). */
export async function uiRaw(service: DeckService, name: string, rawInput: string, sessionId = HISTORY_SESSION, agentRunning = false): Promise<HistoryEnvelope> {
  return (await runUiCommand(service, name, rawInput, sessionId, agentRunning)) as unknown as HistoryEnvelope;
}

/** Polls `predicate` until it returns truthy; throws a labelled error after `timeoutMs`. */
export async function waitFor<T>(
  predicate: () => T | false | null | undefined | Promise<T | false | null | undefined>,
  label: string,
  timeoutMs = 15_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await predicate();
      if (value !== false && value !== null && value !== undefined) return value as T;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, intervalMs));
  }
  throw new Error(
    `waitFor: не дождались «${label}» за ${timeoutMs} мс${lastError !== undefined ? ` (последняя ошибка: ${String(lastError)})` : ''}`,
  );
}

/** Short real pause (only for negative assertions such as "no commit appeared"); prefer `waitFor`. */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** `new DeckService({decksRoot, …})`. */
export function makeService(decksRoot: string, options: Omit<ConstructorParameters<typeof DeckService>[0], 'decksRoot'> = {}): DeckService {
  return new DeckService({ decksRoot, ...options });
}

/** `true` when the slide file passes the core `SLIDE_FILE_RE` (re-exported for tests). */
export function isSlideFileName(file: string): boolean {
  return SLIDE_FILE_RE.test(file);
}

/* -------------------------------------------------------------------------- */
/* HTTP stand for the history browser tests / screenshots                      */
/* -------------------------------------------------------------------------- */

/** Fake `webServer.register` collector: the SAME definitions `registerRoutes` registers in the real plugin. */
export function collectRoutes(service: DeckService): WebRouteDefinition[] {
  const routes: WebRouteDefinition[] = [];
  const ctx = {
    get(name: string): unknown {
      if (name !== 'webServer') return undefined;
      return {
        register(definition: WebRouteDefinition): () => void {
          routes.push(definition);
          return () => {
            const index = routes.indexOf(definition);
            if (index !== -1) routes.splice(index, 1);
          };
        },
      };
    },
    effect(callback: () => unknown): unknown {
      return callback();
    },
  };
  registerRoutes(ctx, service);
  return routes;
}

export interface HistoryStandAssets {
  react: string;
  reactDom: string;
  stand: string;
  client: string;
}

export interface HistoryStandServer {
  /** Base URL of the stand (`http://127.0.0.1:<port>/`). */
  url: string;
  port: number;
  close(): Promise<void>;
}

export interface StartHistoryStandOptions {
  /** Real compiled client bundle (default: freshly read `dist/client.js`). */
  clientCode?: string | undefined;
  /** React UMD + stand runtime assets (default: the shared full-page stand fixtures). */
  assets?: HistoryStandAssets | undefined;
}

/**
 * Local HTTP server for the history browser test / screenshots:
 *  - `GET /` — the full-page stand document (same HTML/tokens as T4.7a);
 *  - `/__stand/{react,react-dom,stand,client}.js` — the vendored React UMD, the
 *    shared `browser-stand.js` runtime and the real `dist/client.js`;
 *  - `/presentation-studio/**` — the REAL host route handlers collected by
 *    `registerRoutes` (history thumbnails, `/thumbs/…`, state, …);
 *  - `/favicon.ico` → 204; anything else → 404.
 */
export async function startHistoryStandServer(service: DeckService, options: StartHistoryStandOptions = {}): Promise<HistoryStandServer> {
  const editorHelpers = await import('../editor/editor-page.helpers');
  const assets = options.assets ?? {
    react: editorHelpers.readPageStandAssets().react,
    reactDom: editorHelpers.readPageStandAssets().reactDom,
    stand: editorHelpers.readPageStandAssets().stand,
    client: options.clientCode ?? readFileSync(join(REPO_ROOT, 'packages', 'plugin-dsh', 'dist', 'client.js'), 'utf8'),
  };
  const routes = collectRoutes(service);
  const html = editorHelpers.PAGE_STAND_HTML.replace(
    '<body><div id="app"></div></body>',
    [
      '<body><div id="app"></div>',
      '<script src="/__stand/react.js"></script>',
      '<script src="/__stand/react-dom.js"></script>',
      '<script src="/__stand/stand.js"></script>',
      '<script src="/__stand/client.js"></script>',
      '</body>',
    ].join('\n'),
  );

  const send = (res: ServerResponse, status: number, type: string, body: string | Buffer): void => {
    res.statusCode = status;
    res.setHeader('content-type', type);
    res.setHeader('cache-control', 'no-store');
    res.end(body);
  };

  const matchRoute = (pathname: string): WebRouteDefinition | undefined => {
    const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname);
    if (exact !== undefined) return exact;
    let best: WebRouteDefinition | undefined;
    for (const route of routes) {
      if (route.kind !== 'prefix') continue;
      if (pathname !== route.path && !pathname.startsWith(`${route.path}/`)) continue;
      if (best === undefined || route.path.length > best.path.length) best = route;
    }
    return best;
  };

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      try {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        if (pathname === '/') {
          send(res, 200, 'text/html; charset=utf-8', html);
          return;
        }
        if (pathname === '/__stand/react.js') {
          send(res, 200, 'text/javascript; charset=utf-8', assets.react);
          return;
        }
        if (pathname === '/__stand/react-dom.js') {
          send(res, 200, 'text/javascript; charset=utf-8', assets.reactDom);
          return;
        }
        if (pathname === '/__stand/stand.js') {
          send(res, 200, 'text/javascript; charset=utf-8', assets.stand);
          return;
        }
        if (pathname === '/__stand/client.js') {
          send(res, 200, 'text/javascript; charset=utf-8', assets.client);
          return;
        }
        if (pathname === '/favicon.ico') {
          res.statusCode = 204;
          res.end();
          return;
        }
        const route = matchRoute(pathname);
        if (route === undefined) {
          send(res, 404, 'text/plain; charset=utf-8', 'Not found');
          return;
        }
        await route.handler(req, res);
      } catch {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
        }
        try {
          res.end('stand error');
        } catch {
          // socket already gone
        }
      }
    })();
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/`,
    port: address.port,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        // Sockets kept alive by Chromium must not hold the test process.
        server.closeAllConnections?.();
      }),
  };
}

/* -------------------------------------------------------------------------- */
/* Browser page (structural Playwright face used by the history tests)         */
/* -------------------------------------------------------------------------- */

export interface PgKeyboard {
  press(key: string): Promise<void>;
  type(text: string): Promise<void>;
  insertText(text: string): Promise<void>;
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
}
export interface PgMouse {
  click(x: number, y: number, options?: { clickCount?: number }): Promise<void>;
  dblclick(x: number, y: number): Promise<void>;
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
}
export interface PgDialog {
  message(): string;
  type(): string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}
export interface PgPage {
  goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  exposeFunction(name: string, fn: (...args: unknown[]) => unknown): Promise<void>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  waitForFunction?(fn: () => boolean, options?: { timeout?: number }): Promise<unknown>;
  mouse: PgMouse;
  keyboard: PgKeyboard;
  waitForTimeout(ms: number): Promise<void>;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  on(event: 'console', listener: (message: { type(): string; text(): string }) => void): void;
  on(event: 'dialog', listener: (dialog: PgDialog) => void): void;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  selectOption(selector: string, value: string | { value?: string; label?: string }): Promise<unknown>;
  focus(selector: string): Promise<void>;
  close(): Promise<void>;
  setViewportSize?(size: { width: number; height: number }): Promise<void>;
  screenshot?(options: { path?: string; fullPage?: boolean }): Promise<unknown>;
}

export interface OpenHistoryStandOptions {
  sessionId?: string;
  busy?: boolean;
  /** In-page state merged into the stand's state before boot (git/gitBusy/externalChange). */
  initialState?: Record<string, unknown>;
  /** `'ru'` (default) or `'en'` — the stand's locale. */
  locale?: 'ru' | 'en';
  viewport?: { width: number; height: number };
}

/**
 * Opens the history stand in a real page with a real service bound to
 * `__prsHostCall` (commands → `runUiCommand`): `page.goto(http://127.0.0.1:<port>/)`
 * (NOT `setContent` — the page needs a real origin for root-relative
 * thumbnails), then boots the real `dist/client.js` through the shared
 * `window.__prsPageStand.boot({…, state})` with the real host bridge.
 */
export async function openHistoryStand(
  page: PgPage,
  service: DeckService,
  server: HistoryStandServer,
  options: OpenHistoryStandOptions = {},
): Promise<void> {
  await page.exposeFunction('__prsHostCall', async (name: unknown, args: unknown) => ui(service, String(name), args));
  if (options.viewport) await page.setViewportSize?.(options.viewport);
  await page.goto(server.url, { waitUntil: 'load' });
  await page.evaluate(
    async (cfg) => {
      const w = globalThis as unknown as {
        __prsPageStand: { boot(config: Record<string, unknown>): Promise<unknown> };
      };
      if (!w.__prsPageStand || typeof w.__prsPageStand.boot !== 'function') throw new Error('__prsPageStand is not loaded');
      await w.__prsPageStand.boot(cfg);
    },
    {
      sessionId: options.sessionId ?? HISTORY_SESSION,
      busy: options.busy === true,
      locale: options.locale ?? 'ru',
      mountId: 'app',
      ...(options.initialState !== undefined ? { state: options.initialState } : {}),
    },
  );
}

/** `existsSync` re-exported to keep helper imports in tests short. */
export { existsSync };
