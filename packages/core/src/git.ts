/**
 * Git CLI runner and repository-level helpers for decks (T5.1; SPEC §16, D1–D4, D8).
 *
 * Everything goes through the system `git` CLI with `node:child_process.execFile`
 * — no shell, no new dependencies (ADR-07). The runner never throws on a missing
 * binary, a non-zero exit code, a timeout or an over-limit output: it returns
 * `{ok:false, unavailable, exitCode, stdout, stderr, timedOut?}` so callers can
 * degrade explicitly (`E411` when git is absent, `E412` for any other failure).
 *
 * Repository boundary (D2): a deck repo exists only when `<root>/.git` exists
 * **and** `git -C <root> rev-parse --show-toplevel` resolves to the canonical
 * `<root>`. A parent repository (monorepo, fixtures inside it, home directory)
 * is never treated as the deck repo and `ensureDeckRepo` never runs `git init`
 * when `<root>/.git` is present.
 *
 * @module git
 */

import { execFile } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import { toPosix } from './slides.js';

export const GIT_AUTHOR_NAME = 'Presentation Studio';
export const GIT_AUTHOR_EMAIL = 'prs@localhost';

/** `.gitignore` of a deck (Q1): build artefacts and `deck.json` stay local; `thumbnails/` and `export/` are committed. */
export const DECK_GITIGNORE = 'build/\ndeck.json\n*.tmp\n';
/** `.gitattributes` of a deck (ADR-01): text files are stored with LF, checked out per platform policy unless overridden. */
export const DECK_GITATTRIBUTES = '* text=auto eol=lf\n';

/** Allowlist of tracked deck paths (POSIX, relative to the deck root) for source commits (`agent`, `manual`). */
export const SOURCE_PATHS = ['deck.yaml', 'slides', 'assets', 'theme', 'thumbnails', '.gitignore', '.gitattributes'] as const;
/** Allowlist for `deck: init` and `export:` commits: source paths plus `export/`. */
export const INIT_PATHS = [...SOURCE_PATHS, 'export'] as const;

/** Lines that must be present in a deck `.gitignore`; old decks are migrated by appending the missing ones. */
const GITIGNORE_REQUIRED_LINES = ['build/', 'deck.json', '*.tmp'] as const;

const DEFAULT_GIT_EXECUTABLE = 'git';
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
/** Identity and signing flags for every write command (D4): the machine's global git config is not required. */
const IDENTITY_ARGS = [
  '-c',
  `user.name=${GIT_AUTHOR_NAME}`,
  '-c',
  `user.email=${GIT_AUTHOR_EMAIL}`,
  '-c',
  'commit.gpgsign=false',
] as const;

export interface GitRunOptions {
  /** Git executable (default `'git'`); tests pass a missing binary to exercise degradation. */
  gitExecutable?: string | undefined;
  /** Per-command timeout in milliseconds (default 60 000). */
  timeoutMs?: number | undefined;
  /** `maxBuffer` in bytes (default 16 MiB). */
  maxBufferBytes?: number | undefined;
  /** `'utf8'` text output (default) or `'buffer'` for binary blobs. */
  encoding?: 'utf8' | 'buffer' | undefined;
  /** Extra environment variables merged over `process.env` (e.g. isolated `GIT_CONFIG_GLOBAL`/`HOME`). */
  env?: Readonly<Record<string, string>> | undefined;
  /**
   * T8.2: data written to the child's stdin and closed right away, e.g. one
   * `<sha>:<path>` query per line for `git cat-file --batch`. A write error
   * (EPIPE when git exits before reading stdin) is ignored: the process exit
   * code/stderr alone decides the result.
   */
  input?: string | Buffer | undefined;
}

export interface GitRunResult {
  ok: boolean;
  /** `true` only when the executable itself could not be started (`ENOENT`). */
  unavailable: boolean;
  exitCode: number | null;
  stdout: string | Buffer;
  stderr: string;
  /** `true` when the command was killed by the timeout. */
  timedOut?: boolean;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeExecutable(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_GIT_EXECUTABLE;
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Runs `git <args>` in `root` through `execFile` (no shell) with the mandatory
 * options of D1: `-c core.quotepath=false`, `-c core.longpaths=true`,
 * `GIT_TERMINAL_PROMPT=0`, a timeout and a bounded output buffer. Never throws
 * for a missing binary, non-zero exit, timeout or `maxBuffer` overflow.
 */
export async function runGit(root: string, args: readonly string[], options: GitRunOptions = {}): Promise<GitRunResult> {
  const executable = normalizeExecutable(options.gitExecutable);
  const encoding = options.encoding ?? 'utf8';
  const emptyOutput = (): string | Buffer => (encoding === 'buffer' ? Buffer.alloc(0) : '');
  const cwd = typeof root === 'string' ? root : '';
  const fail = (stderr: string, extra: Partial<GitRunResult> = {}): GitRunResult => ({
    ok: false,
    unavailable: false,
    exitCode: null,
    stdout: emptyOutput(),
    stderr,
    ...extra,
  });
  if (cwd === '' || !isDirectory(cwd)) return fail(`каталог для запуска git не существует: ${String(root)}`);
  if (!Array.isArray(args)) return fail('runGit: args должен быть массивом аргументов git');

  const maxBuffer = Math.floor(positiveNumber(options.maxBufferBytes, DEFAULT_MAX_BUFFER_BYTES));
  const timeout = Math.floor(positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(options.env ?? {}),
    // Never ask for credentials: a background autocommit must not hang on a prompt.
    GIT_TERMINAL_PROMPT: '0',
  };
  const fullArgs = ['-c', 'core.quotepath=false', '-c', 'core.longpaths=true', ...args];

  return new Promise<GitRunResult>((resolvePromise) => {
    try {
      const child = execFile(
        executable,
        fullArgs,
        { cwd, windowsHide: true, encoding, maxBuffer, timeout, killSignal: 'SIGKILL', env },
        (error, stdout, stderr) => {
          const out: string | Buffer =
            encoding === 'buffer'
              ? Buffer.isBuffer(stdout)
                ? stdout
                : Buffer.from(typeof stdout === 'string' ? stdout : '', 'utf8')
              : typeof stdout === 'string'
                ? stdout
                : Buffer.isBuffer(stdout)
                  ? stdout.toString('utf8')
                  : '';
          const errText: string =
            typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString('utf8') : '';
          if (error === null || error === undefined) {
            resolvePromise({ ok: true, unavailable: false, exitCode: 0, stdout: out, stderr: errText });
            return;
          }
          const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; status?: number };
          const code: unknown = failure.code;
          const unavailable = code === 'ENOENT';
          const timedOut = failure.killed === true || code === 'ETIMEDOUT' || failure.signal === 'SIGKILL';
          const exitCode = typeof code === 'number' ? code : typeof failure.status === 'number' ? failure.status : null;
          const message = failure.message || 'git завершился с ошибкой';
          const stderrText = errText.trim() === '' ? message : errText;
          resolvePromise({
            ok: false,
            unavailable,
            exitCode,
            stdout: out,
            stderr: stderrText,
            ...(timedOut ? { timedOut: true } : {}),
          });
        },
      );
      if (options.input !== undefined) {
        const stdin = child.stdin;
        if (stdin !== null) {
          // git may exit before consuming stdin (bad arguments, timeout): EPIPE
          // is not a failure by itself — the callback's exit code/stderr is.
          stdin.on('error', () => undefined);
          stdin.end(options.input);
        }
      }
    } catch (error) {
      // Programmer-level errors of execFile (bad option types) are reported, never thrown.
      resolvePromise(fail(error instanceof Error ? error.message : String(error)));
    }
  });
}

function resultText(result: GitRunResult): string {
  return typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8');
}

function resultDetail(result: GitRunResult): string {
  const stderr = result.stderr.trim();
  if (stderr !== '') return stderr;
  if (result.timedOut === true) return 'команда git превысила таймаут';
  return `git завершился с кодом ${String(result.exitCode ?? 'null')}`;
}

/** `git --version`: `{available, version, error}`; a missing binary yields `available:false` (never throws). */
export async function gitVersion(options: GitRunOptions = {}): Promise<{ available: boolean; version: string | null; error: string | null }> {
  const result = await runGit(process.cwd(), ['--version'], options);
  if (!result.ok) {
    return {
      available: false,
      version: null,
      error: result.unavailable
        ? `git не найден или не запускается (${normalizeExecutable(options.gitExecutable)}): ${resultDetail(result)}`
        : resultDetail(result),
    };
  }
  const text = resultText(result).trim();
  const match = /^git version\s+(\S+)/i.exec(text);
  return { available: true, version: match?.[1] ?? text, error: null };
}

/** Canonical path for repo-boundary comparison: realpath, resolved, case-insensitive on Windows. */
function canonicalPath(path: string): string {
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    real = resolve(path);
  }
  const resolved = resolve(real);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * `true` only when `<root>/.git` exists **and** `git -C root rev-parse
 * --show-toplevel` resolves to the canonical `<root>` **and** the git dir really
 * belongs to this worktree (D2). A parent repo, a broken `.git`, a `.git` file
 * pointing at a parent's main repository, or a symlink/junction `.git` yields
 * `false`. A `.git` FILE is accepted only for a linked git worktree (its admin
 * dir contains `commondir`); a plain `gitdir:` pointer to `<parent>/.git` would
 * otherwise let git treat the deck as a worktree of the parent repository.
 */
export async function isGitRepo(root: string, options: GitRunOptions = {}): Promise<boolean> {
  const abs = resolve(root);
  const dotGit = join(abs, '.git');
  let stats: ReturnType<typeof lstatSync>;
  try {
    stats = lstatSync(dotGit);
  } catch {
    return false;
  }
  let adminDir: string;
  if (stats.isDirectory()) {
    // A real `.git` directory directly inside the deck root (symlinks/junctions were rejected above).
    adminDir = dotGit;
  } else if (stats.isFile()) {
    let pointerText: string;
    try {
      pointerText = readFileSync(dotGit, 'utf8');
    } catch {
      return false;
    }
    const match = /^\s*gitdir:\s*(.+?)\s*$/m.exec(pointerText);
    const pointer = match?.[1] ?? '';
    if (pointer === '') return false;
    const target = isAbsolute(pointer) ? resolve(pointer) : resolve(abs, pointer);
    // Only a linked worktree's admin dir (with `commondir`) is a legitimate `.git` file for D2.
    if (!existsSync(join(target, 'commondir'))) return false;
    adminDir = target;
  } else {
    return false;
  }
  const result = await runGit(abs, ['rev-parse', '--show-toplevel'], options);
  if (!result.ok) return false;
  const top = resultText(result).trim().split(/\r?\n/)[0] ?? '';
  if (top === '') return false;
  const topPath = resolve(top);
  if (canonicalPath(topPath) !== canonicalPath(abs)) return false;
  const dirResult = await runGit(abs, ['rev-parse', '--absolute-git-dir'], options);
  if (!dirResult.ok) return false;
  const gitDir = resultText(dirResult).trim().split(/\r?\n/)[0] ?? '';
  if (gitDir === '') return false;
  return canonicalPath(resolve(gitDir)) === canonicalPath(adminDir);
}

/**
 * Ensures `.gitattributes` (only when missing) and `.gitignore` (missing or
 * migrated: missing canonical lines are appended; existing lines/order are
 * preserved; line endings become LF). Returns `true` when `.gitignore` changed.
 */
function ensureDeckGitFiles(root: string): boolean {
  const attributesPath = join(root, '.gitattributes');
  if (!existsSync(attributesPath)) writeFileSync(attributesPath, DECK_GITATTRIBUTES, 'utf8');

  const ignorePath = join(root, '.gitignore');
  let existing: string | undefined;
  if (existsSync(ignorePath)) {
    try {
      existing = readFileSync(ignorePath, 'utf8');
    } catch (error) {
      throw new Error(`не удалось прочитать .gitignore: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const rawLines = existing === undefined ? [] : (existing.charCodeAt(0) === 0xfeff ? existing.slice(1) : existing).split(/\r\n|\r|\n/);
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const present = new Set(rawLines.map((line) => line.trim()));
  const missing = GITIGNORE_REQUIRED_LINES.filter((line) => !present.has(line));
  if (existing !== undefined && missing.length === 0) return false;
  const lines = [...rawLines, ...missing];
  writeFileSync(ignorePath, lines.length === 0 ? '' : `${lines.join('\n')}\n`, 'utf8');
  return true;
}

export interface EnsureRepoResult {
  ok: boolean;
  created: boolean;
  committed: boolean;
  commit: string | null;
  error?: { code: 'E411' | 'E412'; message: string };
}

function ensureError(code: 'E411' | 'E412', message: string): EnsureRepoResult {
  return { ok: false, created: false, committed: false, commit: null, error: { code, message } };
}

/**
 * Ensures the deck's git repo (D2, D3): `.gitattributes`/`.gitignore` files,
 * `git init` and the first commit `deck: init` (default `initialMessage`) only
 * when `<root>/.git` is absent. An existing repo is only validated and its
 * ignore files ensured — no commits are made. A present but invalid `.git`
 * (broken, or toplevel ≠ root) is `E412`; nothing is deleted or re-initialised.
 * Never throws for git/fs problems.
 */
export async function ensureDeckRepo(root: string, options: GitRunOptions & { initialMessage?: string | undefined } = {}): Promise<EnsureRepoResult> {
  const abs = resolve(root);
  if (!isDirectory(abs)) return ensureError('E412', `корень деки не существует или не является каталогом: ${abs}`);
  const gitOptions: GitRunOptions = {};
  if (options.gitExecutable !== undefined) gitOptions.gitExecutable = options.gitExecutable;
  if (options.timeoutMs !== undefined) gitOptions.timeoutMs = options.timeoutMs;
  if (options.maxBufferBytes !== undefined) gitOptions.maxBufferBytes = options.maxBufferBytes;
  if (options.encoding !== undefined) gitOptions.encoding = options.encoding;
  if (options.env !== undefined) gitOptions.env = options.env;
  const initialMessage = typeof options.initialMessage === 'string' && options.initialMessage.trim() !== '' ? options.initialMessage : 'deck: init';
  const dotGit = join(abs, '.git');

  if (existsSync(dotGit)) {
    if (!(await isGitRepo(abs, gitOptions))) {
      return ensureError(
        'E412',
        `репозиторий деки повреждён или указывает на другой корень (toplevel ≠ ${abs}): ${dotGit}; ничего не удалено и не переинициализировано`,
      );
    }
    try {
      ensureDeckGitFiles(abs);
    } catch (error) {
      return ensureError('E412', `не удалось подготовить .gitignore/.gitattributes деки: ${error instanceof Error ? error.message : String(error)}`);
    }
    return { ok: true, created: false, committed: false, commit: null };
  }

  const init = await runGit(abs, ['init', '-q'], gitOptions);
  if (!init.ok) {
    if (init.unavailable) {
      return ensureError('E411', `git не найден или не запускается (${normalizeExecutable(options.gitExecutable)}): ${resultDetail(init)}`);
    }
    return ensureError('E412', `не удалось инициализировать git-репозиторий деки: ${resultDetail(init)}`);
  }
  try {
    ensureDeckGitFiles(abs);
  } catch (error) {
    return ensureError('E412', `не удалось подготовить .gitignore/.gitattributes деки: ${error instanceof Error ? error.message : String(error)}`);
  }
  const first = await commitPaths(abs, { message: initialMessage, paths: INIT_PATHS }, gitOptions);
  if (!first.committed) {
    if (first.reason === 'clean') return { ok: true, created: true, committed: false, commit: null };
    const code = first.error?.code ?? 'E412';
    return {
      ok: false,
      created: true,
      committed: false,
      commit: first.sha,
      error: { code, message: first.error?.message ?? 'не удалось создать первый коммит деки' },
    };
  }
  return { ok: true, created: true, committed: true, commit: first.sha };
}

export interface GitStatusEntry {
  /** Porcelain v1 status: `'??'` untracked, `' M'`, `'A '`, `'D '`, `'R '`… */
  status: string;
  /** Deck-relative POSIX path. */
  path: string;
  /** Original path of a rename/copy entry. */
  origPath?: string;
}

export interface GitStatus {
  ok: boolean;
  unavailable?: boolean;
  branch: string | null;
  head: string | null;
  entries: GitStatusEntry[];
  error?: string;
}

function parsePorcelainZ(output: string): GitStatusEntry[] {
  const tokens = output.split('\0');
  const entries: GitStatusEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (token === '') continue;
    if (token.length < 4) continue;
    const status = token.slice(0, 2);
    const path = toPosix(token.slice(3));
    const entry: GitStatusEntry = { status, path };
    if (status.includes('R') || status.includes('C')) {
      const next = tokens[index + 1];
      if (next !== undefined && next !== '') {
        entry.origPath = toPosix(next);
        index += 1;
      }
    }
    entries.push(entry);
  }
  return entries;
}

/**
 * `git status --porcelain=v1 -z --untracked-files=all` plus current branch
 * (`symbolic-ref --short HEAD`, `null` on detached HEAD) and HEAD sha (`null`
 * on an unborn branch). Paths are decoded UTF-8 (core.quotepath=false), so
 * spaces/Cyrillic work. Never throws.
 */
export async function readGitStatus(root: string, options: GitRunOptions = {}): Promise<GitStatus> {
  const abs = resolve(root);
  const status = await runGit(abs, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], options);
  if (!status.ok) {
    return {
      ok: false,
      ...(status.unavailable ? { unavailable: true } : {}),
      branch: null,
      head: null,
      entries: [],
      error: resultDetail(status),
    };
  }
  const entries = parsePorcelainZ(resultText(status));
  let branch: string | null = null;
  let head: string | null = null;
  const branchResult = await runGit(abs, ['symbolic-ref', '--short', 'HEAD'], options);
  if (branchResult.ok) {
    const value = resultText(branchResult).trim();
    if (value !== '') branch = value;
  }
  const headResult = await runGit(abs, ['rev-parse', '--verify', '-q', 'HEAD'], options);
  if (headResult.ok) {
    const value = resultText(headResult).trim();
    if (value !== '') head = value;
  }
  return { ok: true, branch, head, entries };
}

export interface GitCommitRequest {
  message: string;
  /** Paths (POSIX, relative to the deck root) to stage and commit, e.g. `SOURCE_PATHS`. */
  paths: readonly string[];
  /** `true` for `external:` commits: only the exact given files are staged/committed (no directory expansion). */
  exactPaths?: boolean | undefined;
}

export interface GitCommitOutcome {
  committed: boolean;
  sha: string | null;
  shortSha: string | null;
  subject: string | null;
  /** Paths actually changed in the new commit (`git diff-tree --root`), never the whole allowlist. */
  files: string[];
  reason?: 'clean' | 'unavailable' | 'failed';
  error?: { code: 'E411' | 'E412'; message: string };
}

function cleanOutcome(): GitCommitOutcome {
  return { committed: false, sha: null, shortSha: null, subject: null, files: [], reason: 'clean' };
}

function failureOutcome(result: GitRunResult, prefix: string): GitCommitOutcome {
  const code: 'E411' | 'E412' = result.unavailable ? 'E411' : 'E412';
  const message = result.unavailable
    ? `${prefix}: git не найден или не запускается: ${resultDetail(result)}`
    : `${prefix}: ${resultDetail(result)}`;
  return {
    committed: false,
    sha: null,
    shortSha: null,
    subject: null,
    files: [],
    reason: result.unavailable ? 'unavailable' : 'failed',
    error: { code, message },
  };
}

/** Normalises a requested path to POSIX; `null` for absolute paths / `..` segments. */
function safeRelativePath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const posix = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (posix === '' || posix === '.') return null;
  if (posix.startsWith('/') || /^[A-Za-z]:/.test(posix)) return null;
  const segments = posix.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) return null;
  return posix;
}

/**
 * Stages and commits only `request.paths` (D8): filters to paths that exist or
 * are tracked (so deletions work and absent allowlist entries are never passed
 * to git), `git add -A -- …`, a staged-changes check, then
 * `git commit --no-verify -q -m <message> -- …` with the fixed identity (D4).
 * Returns the real changed files of the commit. Never throws for git problems.
 */
export async function commitPaths(root: string, request: GitCommitRequest, options: GitRunOptions = {}): Promise<GitCommitOutcome> {
  if (typeof request !== 'object' || request === null) throw new TypeError('commitPaths: request должен быть объектом');
  if (typeof request.message !== 'string' || request.message.trim() === '') throw new TypeError('commitPaths: message должен быть непустой строкой');
  if (!Array.isArray(request.paths)) throw new TypeError('commitPaths: paths должен быть массивом');
  const abs = resolve(root);
  const candidates: string[] = [];
  for (const raw of request.paths) {
    const path = safeRelativePath(raw);
    if (path !== null && !candidates.includes(path)) candidates.push(path);
  }
  if (candidates.length === 0) return cleanOutcome();

  // A path is kept when it exists on disk or is tracked (a deleted tracked file
  // must still be passed to `git add -A -- <path>`); absent allowlist entries
  // (`assets`, `theme`, `export` in a fresh deck) are never passed to git.
  const tracked = new Set<string>();
  const missing = candidates.filter((path) => !existsSync(join(abs, ...path.split('/'))));
  if (missing.length > 0) {
    const listed = await runGit(abs, ['ls-files', '-z', '--', ...missing], options);
    if (listed.ok) {
      for (const token of resultText(listed).split('\0')) {
        if (token !== '') tracked.add(toPosix(token));
      }
    }
  }
  const paths = candidates.filter((path) => {
    if (existsSync(join(abs, ...path.split('/')))) return true;
    if (tracked.has(path)) return true;
    for (const file of tracked) {
      if (file.startsWith(`${path}/`)) return true;
    }
    return false;
  });
  if (paths.length === 0) return cleanOutcome();

  const add = await runGit(abs, ['add', '-A', '--', ...paths], options);
  if (!add.ok) return failureOutcome(add, 'не удалось проиндексировать изменения деки');

  const staged = await runGit(abs, ['diff', '--cached', '--quiet', '--', ...paths], options);
  if (staged.ok) return cleanOutcome();
  if (staged.exitCode !== 1) {
    if (staged.unavailable) return failureOutcome(staged, 'не удалось проверить проиндексированные изменения');
    return {
      committed: false,
      sha: null,
      shortSha: null,
      subject: null,
      files: [],
      reason: 'failed',
      error: { code: 'E412', message: `не удалось проверить проиндексированные изменения: ${resultDetail(staged)}` },
    };
  }

  const commit = await runGit(
    abs,
    [...IDENTITY_ARGS, 'commit', '--no-verify', '-q', '-m', request.message, '--', ...paths],
    options,
  );
  if (!commit.ok) return failureOutcome(commit, 'не удалось создать коммит деки');

  const [shaResult, shortResult, subjectResult, filesResult] = await Promise.all([
    runGit(abs, ['rev-parse', 'HEAD'], options),
    runGit(abs, ['rev-parse', '--short', 'HEAD'], options),
    runGit(abs, ['log', '-1', '--format=%s'], options),
    runGit(abs, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', 'HEAD'], options),
  ]);
  const sha = shaResult.ok ? resultText(shaResult).trim() || null : null;
  const shortSha = shortResult.ok ? resultText(shortResult).trim() || null : sha === null ? null : sha.slice(0, 7);
  const subject = subjectResult.ok ? resultText(subjectResult).trim() || null : request.message.split(/\r?\n/)[0] ?? null;
  const files = filesResult.ok
    ? resultText(filesResult)
        .split('\0')
        .filter((token) => token !== '')
        .map((token) => toPosix(token))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    : [];
  return { committed: true, sha, shortSha, subject, files };
}
