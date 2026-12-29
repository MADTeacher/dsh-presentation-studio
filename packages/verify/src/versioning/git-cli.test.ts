/**
 * T5.1 — core git CLI runner and deck repository helpers on REAL git and temp
 * decks: runner degradation (ENOENT / non-zero / timeout / maxBuffer / binary /
 * spaces+Cyrillic), `ensureDeckRepo` (`deck: init`, idempotency, `.gitignore`
 * migration, `.gitattributes` immutability), parent-repo isolation, broken
 * `.git` / toplevel mismatch, long paths, CRLF→LF, identity without global git
 * config, and `commitPaths` (clean/new/modified/deleted/exactPaths).
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  DECK_GITATTRIBUTES,
  DECK_GITIGNORE,
  GIT_AUTHOR_EMAIL,
  GIT_AUTHOR_NAME,
  INIT_PATHS,
  SOURCE_PATHS,
  commitPaths,
  ensureDeckRepo,
  gitVersion,
  isGitRepo,
  readGitStatus,
  runGit,
} from '@prs/core';
import type { GitRunResult } from '@prs/core';

import {
  catFile,
  cleanupTempRoots,
  commitAuthor,
  git,
  gitText,
  headCommitInfo,
  logFiles,
  makeTempRoot,
  statusPorcelain,
  subjects,
  trackedPaths,
  waitFor,
  writeMiniDeck,
} from './helpers';

/*
 * T5.3 C — real git, wall-clock budget. The default 5 s vitest timeout covers
 * spawning git + init/commit/status sequences per test (some tests run a dozen
 * `git` processes). Under a loaded machine / parallel layers the 5 s wall-clock
 * budget was exceeded twice (T5.2 runs №10/№11), although the file is green in
 * isolation. The operations themselves are unchanged; the per-test budget is
 * 30 s so scheduling/IO latency is not reported as a git failure. The runner's
 * own `runGit({timeoutMs})` contract is tested separately below and untouched.
 *
 * T5.5: 26.6 c изолированно при лимите 30 c — запас 3 с; полный verify под
 * параллельной нагрузкой превышал (30.4–31.0 c в №3–№5); сокращение числа
 * git-spawn'ов — отдельная задача T5.6. Бюджет поднят до 90 c, семантика
 * проверок не менялась.
 *
 * T5.6: число git-spawn'ов сокращено, а не только бюджет: один подготовленный
 * репозиторий на файл (тесты, которым нужна уже инициализированная дека,
 * копируют его вместе с `.git` вместо повторного `ensureDeckRepo`), проверки
 * после коммита объединены в один `git log -1` (sha/shortSha/subject/author) и
 * один `git ls-files -z` (вместо трёх `--error-unmatch`). Утверждения те же:
 * те же коммиты, файлы, автор, clean/pending-статусы. Бюджет возвращён к
 * 60 c (было 90 c в T5.5): под двумя параллельными verify самый долгий тест
 * файла (`commitPaths…`) занял 21.4 c = 36 % бюджета, остальные ≤ 24 c.
 */
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

afterAll(() => {
  cleanupTempRoots();
});

/*
 * T5.6 — общий подготовленный репозиторий на файл. `ensureDeckRepo` для новой
 * деки стоит ~9 git-spawn'ов (init + add + diff + commit + 4 проверки). Тесты
 * ниже, которые проверяют операции на УЖЕ инициализированной деке
 * (`commitPaths`, `readGitStatus`, длинные пути, CRLF), получают собственную
 * изолированную копию этого шаблона (файлы + `.git`) через `freshDeck` — без
 * повторного init/commit. Сами `ensureDeckRepo`/миграция/изоляция родителя/
 * идентичность по-прежнему тестируются на свежих деках отдельными тестами.
 *
 * Шаблон — дека, в которой уже есть отслеживаемые файлы во всех корнях
 * allowlist (`assets/`, `theme/`, `thumbnails/`, `export/`), как у реальной
 * деки после первой правки/экспорта: тогда `commitPaths` не тратит
 * `ls-files`-пробу на отсутствующие пути, а `git commit -- <paths>` находит
 * pathspec. Контракт «отсутствующие пути allowlist отфильтровываются»
 * по-прежнему проверяется отдельным тестом `absent/untrusted pathspecs are
 * filtered…` на свежей деке без этих каталогов.
 */
let preparedDeckRoot = '';

beforeAll(async () => {
  const templateRoot = makeTempRoot('prs-git-cli-template-');
  preparedDeckRoot = writeMiniDeck(templateRoot, 'commit-demo', {
    files: {
      'assets/seed.txt': 'seed asset\n',
      'theme/tokens.css': ':root { --seed: 1; }\n',
      'thumbnails/01.png': 'png-bytes',
      'export/commit-demo/index.html': '<!doctype html><html></html>\n',
    },
  });
  const ensured = await ensureDeckRepo(preparedDeckRoot);
  if (!ensured.ok || !ensured.committed || ensured.commit === null) {
    throw new Error(`git-cli template: ensureDeckRepo failed: ${JSON.stringify(ensured)}`);
  }
});

/** T5.6: isolated copy of the file-wide prepared deck repo (deck files + real `.git` history). */
function freshDeck(decksRoot: string, deckId: string): string {
  const root = join(decksRoot, deckId);
  cpSync(preparedDeckRoot, root, { recursive: true });
  return root;
}

function out(result: GitRunResult): string {
  return typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8');
}

const MISSING_GIT = 'prs-no-such-git-binary-xyz-123';

describe('runGit / gitVersion: CLI runner (T5.1 D1)', () => {
  it('runs real git via execFile; a missing binary, non-zero exit, timeout and maxBuffer degrade to results (no throw)', async () => {
    const root = makeTempRoot('prs-git-runner-');
    const version = await gitVersion();
    expect(version.available).toBe(true);
    expect(version.version).toMatch(/^\d+\.\d+/);
    expect(version.error).toBeNull();

    const okResult = await runGit(root, ['--version']);
    expect(okResult.ok).toBe(true);
    expect(okResult.unavailable).toBe(false);
    expect(okResult.exitCode).toBe(0);
    expect(out(okResult)).toContain('git version');

    const missing = await runGit(root, ['--version'], { gitExecutable: MISSING_GIT });
    expect(missing.ok).toBe(false);
    expect(missing.unavailable).toBe(true);
    expect(missing.exitCode).toBeNull();
    expect(missing.stderr).not.toBe('');
    const missingVersion = await gitVersion({ gitExecutable: MISSING_GIT });
    expect(missingVersion).toMatchObject({ available: false, version: null });
    expect(missingVersion.error).toEqual(expect.any(String));

    // Non-zero exit is a failed result, not an exception.
    const nonZero = await runGit(root, ['rev-parse', '--verify', 'HEAD']);
    expect(nonZero.ok).toBe(false);
    expect(nonZero.unavailable).toBe(false);
    expect(typeof nonZero.exitCode).toBe('number');
    expect(nonZero.exitCode).not.toBe(0);
    expect(nonZero.stderr.length).toBeGreaterThan(0);

    // A 1 ms timeout kills the spawned git process; no exception, timedOut is reported.
    const timedOut = await runGit(root, ['--version'], { timeoutMs: 1 });
    expect(timedOut.ok).toBe(false);
    expect(timedOut.timedOut).toBe(true);
    expect(timedOut.unavailable).toBe(false);

    // maxBuffer overflow is a failed result (not a throw, not a hang).
    const tooLarge = await runGit(root, ['--version'], { maxBufferBytes: 8 });
    expect(tooLarge.ok).toBe(false);
    expect(tooLarge.unavailable).toBe(false);
    expect(tooLarge.timedOut).not.toBe(true);
    expect(tooLarge.stderr.length).toBeGreaterThan(0);

    // A missing working directory is NOT misreported as a missing git binary.
    const badCwd = await runGit(join(root, 'no-such-dir'), ['--version']);
    expect(badCwd.ok).toBe(false);
    expect(badCwd.unavailable).toBe(false);
  });

  it('supports spaces/Cyrillic paths and binary stdout; paths are decoded UTF-8 (core.quotepath=false)', async () => {
    const parent = makeTempRoot('prs git тест-');
    const decksRoot = join(parent, 'деки с пробелами');
    mkdirSync(decksRoot, { recursive: true });
    const cyrSlide = '<p data-id="p1">Привет мир</p>\n';
    const root = writeMiniDeck(decksRoot, 'space deck', {
      files: { 'slides/03-привет мир.html': cyrSlide },
    });
    const ensured = await ensureDeckRepo(root);
    expect(ensured, JSON.stringify(ensured)).toMatchObject({ ok: true, created: true, committed: true });
    expect(subjects(root)).toEqual(['deck: init']);

    // Buffer output for binary-safe reads.
    const bufferResult = await runGit(root, ['cat-file', '-p', 'HEAD:deck.yaml'], { encoding: 'buffer' });
    expect(bufferResult.ok).toBe(true);
    expect(Buffer.isBuffer(bufferResult.stdout)).toBe(true);
    expect((bufferResult.stdout as Buffer).toString('utf8')).toContain('title:');

    // Cyrillic/space path in status (raw output, not C-style octal escapes).
    const cyrPath = 'slides/03-привет мир.html';
    writeFileSync(join(root, ...cyrPath.split('/')), `${cyrSlide}<!-- правка -->\n`, 'utf8');
    const rawStatus = await runGit(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    expect(rawStatus.ok).toBe(true);
    expect(out(rawStatus)).toContain(cyrPath);
    expect(out(rawStatus)).not.toContain('\\320');
    const status = await readGitStatus(root);
    expect(status.ok).toBe(true);
    expect(status.entries).toEqual([{ status: ' M', path: cyrPath }]);

    const committed = await commitPaths(root, { message: 'test: кириллица и пробелы', paths: [cyrPath], exactPaths: true });
    expect(committed).toMatchObject({ committed: true, subject: 'test: кириллица и пробелы', files: [cyrPath] });
    expect(statusPorcelain(root)).toBe('');
    expect(gitText(root, ['log', '-1', '--format=%s'])).toBe('test: кириллица и пробелы');
    expect(logFiles(root)).toEqual([cyrPath]);
  });

  it('T8.2: `input` feeds the child stdin and closes it (cat-file --batch); a child that exits without reading stdin (EPIPE) still reports its exit code, never throws', async () => {
    const root = makeTempRoot('prs-git-stdin-');
    git(root, ['init', '-q', '-b', 'main']);
    writeFileSync(join(root, 'note.txt'), 'hello\n', 'utf8');
    git(root, ['add', '--', 'note.txt']);
    git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'note']);
    const oid = gitText(root, ['rev-parse', 'HEAD:note.txt']);

    // Two queries in ONE `cat-file --batch` process: a found blob (`<oid> blob 6\nhello\n\n`)
    // and a missing object (`<input> missing\n`); the output is returned as a raw Buffer.
    const batch = await runGit(root, ['cat-file', '--batch'], { encoding: 'buffer', input: `${oid}\n${oid}:missing\n` });
    expect(batch.ok).toBe(true);
    expect(Buffer.isBuffer(batch.stdout)).toBe(true);
    expect((batch.stdout as Buffer).toString('utf8')).toBe(`${oid} blob 6\nhello\n\n${oid}:missing missing\n`);

    // `--version` exits without reading stdin: closing a large stdin may fail with
    // EPIPE inside the child; that must not reject/hang the runner — the exit
    // code/stderr delivered to the callback decides the result.
    const earlyExit = await runGit(root, ['--version'], { input: 'x'.repeat(1_000_000) });
    expect(earlyExit.ok).toBe(true);
    expect(out(earlyExit)).toContain('git version');

    // A genuinely failing git call with input (bad option; exits before reading
    // stdin) is a failed result with git's exit code/stderr, not a throw.
    const failed = await runGit(root, ['cat-file', '--no-such-option'], { input: 'not-a-rev\n' });
    expect(failed.ok).toBe(false);
    expect(failed.unavailable).toBe(false);
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toContain('unknown option');
  });
});

describe('ensureDeckRepo: первый коммит deck: init, идемпотентность (T5.1 D2/D3/D4)', () => {
  it('initialises a repo, commits sources+thumbnails+export as deck: init, author Presentation Studio, clean tree, dynamic branch', async () => {
    const decksRoot = makeTempRoot('prs-ensure-');
    const root = writeMiniDeck(decksRoot, 'init-demo', {
      files: {
        'assets/logo.bin': 'binary-ish',
        'theme/tokens.css': ':root { --prs-color-accent: #123456; }\n',
        'thumbnails/01.png': 'png-bytes',
        'export/init-demo/index.html': '<!doctype html><html></html>\n',
        // Ignored by Q1 .gitignore and must never appear in the commit:
        'build/report.json': '{}\n',
        'deck.json': '{}\n',
        'slides/should-not-be-committed.tmp': 'tmp\n',
      },
    });
    const ensured = await ensureDeckRepo(root);
    expect(ensured, JSON.stringify(ensured)).toMatchObject({ ok: true, created: true, committed: true });
    expect(ensured.commit).toMatch(/^[0-9a-f]{40}$/);

    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(DECK_GITIGNORE);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('build/\ndeck.json\n*.tmp\n');
    expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(DECK_GITATTRIBUTES);
    expect(existsSync(join(root, '.git'))).toBe(true);

    expect(subjects(root)).toEqual(['deck: init']);
    expect(logFiles(root)).toEqual([
      '.gitattributes',
      '.gitignore',
      'assets/logo.bin',
      'deck.yaml',
      'export/init-demo/index.html',
      'slides/01-title.html',
      'slides/02-bullets.html',
      'theme/tokens.css',
      'thumbnails/01.png',
    ]);
    expect(statusPorcelain(root)).toBe('');
    expect(commitAuthor(root)).toEqual({ name: GIT_AUTHOR_NAME, email: GIT_AUTHOR_EMAIL });
    expect(commitAuthor(root)).toEqual({ name: 'Presentation Studio', email: 'prs@localhost' });

    // The branch is whatever git init created — never hardcoded main/master.
    const branch = gitText(root, ['symbolic-ref', '--short', 'HEAD']);
    expect(branch.length).toBeGreaterThan(0);
    const status = await readGitStatus(root);
    expect(status).toMatchObject({ ok: true, branch, head: ensured.commit, entries: [] });
    expect(await isGitRepo(root)).toBe(true);

    // Idempotent: a second ensure validates only — no commits, no file changes.
    const before = readFileSync(join(root, '.gitignore'), 'utf8');
    const again = await ensureDeckRepo(root);
    expect(again).toEqual({ ok: true, created: false, committed: false, commit: null });
    expect(subjects(root)).toEqual(['deck: init']);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(before);
    expect(statusPorcelain(root)).toBe('');
  });

  it('migrates .gitignore (appends only missing canonical lines, preserves custom lines/order, LF) and never overwrites an existing .gitattributes', async () => {
    const decksRoot = makeTempRoot('prs-ignore-migrate-');
    const customAttributes = '# custom attributes\n* -text\n';
    const root = writeMiniDeck(decksRoot, 'old-deck', {
      gitignore: 'build/\n# custom\nnode_modules/\r\n',
      gitattributes: customAttributes,
    });
    const ensured = await ensureDeckRepo(root);
    expect(ensured, JSON.stringify(ensured)).toMatchObject({ ok: true, created: true, committed: true });
    const ignore = readFileSync(join(root, '.gitignore'), 'utf8');
    expect(ignore).toBe('build/\n# custom\nnode_modules/\ndeck.json\n*.tmp\n');
    expect(ignore).not.toContain('\r');
    expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(customAttributes);
    // Existing .gitignore lines keep their order; only missing canonical lines were appended.
    expect(ignore.split('\n').slice(0, 3)).toEqual(['build/', '# custom', 'node_modules/']);
    expect(logFiles(root)).toContain('.gitignore');
    expect(logFiles(root)).toContain('.gitattributes');

    // A complete .gitignore is left untouched (including custom trailing lines).
    const completeRoot = writeMiniDeck(decksRoot, 'complete-ignore', {
      gitignore: 'build/\ndeck.json\n*.tmp\n# mine\n',
      gitattributes: '',
    });
    const complete = await ensureDeckRepo(completeRoot);
    expect(complete).toMatchObject({ ok: true, created: true, committed: true });
    expect(readFileSync(join(completeRoot, '.gitignore'), 'utf8')).toBe('build/\ndeck.json\n*.tmp\n# mine\n');
    // An existing empty .gitattributes is existing: it is not overwritten.
    expect(readFileSync(join(completeRoot, '.gitattributes'), 'utf8')).toBe('');

    // Missing both files on an existing repo (created earlier without them): ensure creates them,
    // makes no commits (an existing repo is only validated), and they remain untracked until a real event.
    const existingRoot = writeMiniDeck(decksRoot, 'existing-repo');
    git(existingRoot, ['init', '-q']);
    git(existingRoot, ['add', '--', 'deck.yaml', 'slides']);
    git(existingRoot, [
      '-c',
      'user.name=Seed',
      '-c',
      'user.email=seed@example.com',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--no-verify',
      '-q',
      '-m',
      'seed: existing repo',
    ]);
    const repaired = await ensureDeckRepo(existingRoot);
    expect(repaired).toEqual({ ok: true, created: false, committed: false, commit: null });
    expect(readFileSync(join(existingRoot, '.gitignore'), 'utf8')).toBe(DECK_GITIGNORE);
    expect(readFileSync(join(existingRoot, '.gitattributes'), 'utf8')).toBe(DECK_GITATTRIBUTES);
    expect(subjects(existingRoot)).toEqual(['seed: existing repo']);
    expect(statusPorcelain(existingRoot)).toContain('?? .gitignore');
    expect(statusPorcelain(existingRoot)).toContain('?? .gitattributes');
  });
});

describe('parent-repo isolation (T5.1 D2; critical: fixtures live inside the monorepo)', () => {
  it('a deck without its own .git inside a parent repo is never treated as part of the parent; ensure initialises ONLY the deck', async () => {
    const parent = makeTempRoot('prs-parent-');
    git(parent, ['init', '-q']);
    git(parent, ['-c', 'user.name=Parent Repo', '-c', 'user.email=parent@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'parent: initial']);
    const parentHead = gitText(parent, ['rev-parse', 'HEAD']);
    expect(parentHead).toMatch(/^[0-9a-f]{40}$/);

    const decksRoot = join(parent, 'decks');
    const deckRoot = writeMiniDeck(decksRoot, 'nested');
    // git would resolve the parent toplevel if asked; the deck boundary requires <deck>/.git first.
    const norm = (path: string): string => path.replace(/\\/g, '/').toLowerCase();
    expect(norm(gitText(deckRoot, ['rev-parse', '--show-toplevel']))).toBe(norm(parent));
    expect(await isGitRepo(deckRoot)).toBe(false);

    const ensured = await ensureDeckRepo(deckRoot);
    expect(ensured, JSON.stringify(ensured)).toMatchObject({ ok: true, created: true, committed: true });
    expect(subjects(deckRoot)).toEqual(['deck: init']);
    expect(subjects(parent)).toEqual(['parent: initial']);
    expect(gitText(parent, ['rev-parse', 'HEAD'])).toBe(parentHead);
    expect(gitText(parent, ['ls-files'])).toBe('');
    expect(statusPorcelain(parent)).toContain('?? decks/');
    // The deck got its OWN repository, not a pointer into the parent one.
    expect(statSync(join(deckRoot, '.git')).isDirectory()).toBe(true);
    expect(norm(gitText(deckRoot, ['rev-parse', '--show-toplevel']))).toBe(norm(deckRoot));
    expect(existsSync(join(deckRoot, '.gitignore'))).toBe(true);

    // A parent-relative pathspec never leaks: committing in the deck changes nothing in the parent.
    writeFileSync(join(deckRoot, 'slides', '01-title.html'), `${readFileSync(join(deckRoot, 'slides', '01-title.html'), 'utf8')}<!-- локальная -->\n`, 'utf8');
    const committed = await commitPaths(deckRoot, { message: 'manual: 01-title', paths: ['slides'] });
    expect(committed.committed).toBe(true);
    expect(committed.files).toEqual(['slides/01-title.html']);
    expect(subjects(deckRoot)).toEqual(['deck: init', 'manual: 01-title']);
    expect(gitText(parent, ['rev-parse', 'HEAD'])).toBe(parentHead);
    expect(gitText(parent, ['ls-files'])).toBe('');
  });
});

describe('broken .git / toplevel mismatch → E412, nothing deleted or re-initialised (T5.1 D2)', () => {
  it('a broken .git directory is reported as E412, the deck is not re-initialised and the parent repo stays untouched', async () => {
    const parent = makeTempRoot('prs-broken-parent-');
    git(parent, ['init', '-q']);
    git(parent, ['-c', 'user.name=Parent', '-c', 'user.email=parent@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'parent: initial']);
    const parentHead = gitText(parent, ['rev-parse', 'HEAD']);
    const decksRoot = join(parent, 'decks');
    const root = writeMiniDeck(decksRoot, 'broken');
    mkdirSync(join(root, '.git'));
    const entriesBefore = readdirSync(join(root, '.git'));

    expect(await isGitRepo(root)).toBe(false);
    const ensured = await ensureDeckRepo(root);
    expect(ensured.ok).toBe(false);
    expect(ensured.error?.code).toBe('E412');
    expect(ensured.created).toBe(false);
    expect(ensured.committed).toBe(false);
    expect(ensured.error?.message).toMatch(/поврежд|toplevel|репозитор/i);
    // Nothing was deleted or "repaired": the broken .git is still the same empty directory, no ignore files written.
    expect(readdirSync(join(root, '.git'))).toEqual(entriesBefore);
    expect(entriesBefore).toEqual([]);
    expect(existsSync(join(root, '.gitignore'))).toBe(false);
    // `git -C <broken deck>` would fall through to the parent repo, so assert the parent itself is untouched.
    expect(subjects(parent)).toEqual(['parent: initial']);
    expect(gitText(parent, ['rev-parse', 'HEAD'])).toBe(parentHead);
    expect(statusPorcelain(parent)).toContain('?? decks/');
  });

  it('a .git file pointing at the parent repository (toplevel mismatch) is E412; both repos stay untouched', async () => {
    const parent = makeTempRoot('prs-mismatch-');
    git(parent, ['init', '-q']);
    git(parent, ['-c', 'user.name=Parent', '-c', 'user.email=parent@example.com', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'parent: initial']);
    const parentHead = gitText(parent, ['rev-parse', 'HEAD']);
    const decksRoot = join(parent, 'decks');
    const root = writeMiniDeck(decksRoot, 'mismatch');
    const pointer = `gitdir: ${join(parent, '.git')}\n`;
    writeFileSync(join(root, '.git'), pointer, 'utf8');

    expect(await isGitRepo(root)).toBe(false);
    const ensured = await ensureDeckRepo(root);
    expect(ensured.ok).toBe(false);
    expect(ensured.error?.code).toBe('E412');
    // The .git file is left exactly as it was (no deletion, no git init in the deck).
    expect(readFileSync(join(root, '.git'), 'utf8')).toBe(pointer);
    expect(gitText(parent, ['rev-parse', 'HEAD'])).toBe(parentHead);
    expect(subjects(parent)).toEqual(['parent: initial']);
    expect(existsSync(join(root, '.gitignore'))).toBe(false);
  });
});

describe('Windows / filesystem: long paths, CRLF→LF, identity without global git config (T5.1 D1/D4)', () => {
  it('commits and reads status with nested worktree paths longer than 260 characters (core.longpaths=true)', async () => {
    const decksRoot = makeTempRoot('prs-longpath-');
    // T5.6: already initialised copy of the file-wide prepared repo.
    const root = freshDeck(decksRoot, 'long-deck');
    expect(subjects(root)).toEqual(['deck: init']);
    const status = await readGitStatus(root);
    expect(status).toMatchObject({ ok: true, entries: [] });

    // Git for Windows cannot even getcwd()/chdir() into a working directory > 260 chars while the OS
    // LongPathsEnabled policy is off; core.longpaths=true is exercised where Git supports it — on long
    // paths INSIDE the repository (here a deep asset file > 260 chars; the deck root stays short).
    let deepRel = 'assets';
    for (let index = 0; index < 6; index += 1) deepRel += `/lv${index}-${'p'.repeat(29)}`;
    deepRel += '/deep-asset.bin';
    const deepAbs = join(root, ...deepRel.split('/'));
    expect(deepAbs.length).toBeGreaterThanOrEqual(260);
    mkdirSync(join(root, ...deepRel.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(deepAbs, 'deep asset bytes\n', 'utf8');
    const dirty = await readGitStatus(root);
    expect(dirty.ok).toBe(true);
    expect(dirty.entries.some((entry) => entry.path === deepRel)).toBe(true);

    const committed = await commitPaths(root, { message: 'test: deep asset', paths: ['assets'] });
    expect(committed).toMatchObject({ committed: true, files: [deepRel] });
    expect(catFile(root, `HEAD:${deepRel}`)).toBe('deep asset bytes\n');
    expect(statusPorcelain(root)).toBe('');
    expect(gitText(root, ['ls-files'])).toContain(deepRel);
  });

  it('writeSlide output is committed with LF, also with repo-local core.autocrlf=true; blob has no CR', async () => {
    const decksRoot = makeTempRoot('prs-crlf-');
    // T5.6: already initialised copy of the file-wide prepared repo.
    const root = freshDeck(decksRoot, 'crlf-deck');
    const slideFile = join(root, 'slides', '02-bullets.html');
    const original = readFileSync(slideFile, 'utf8');
    const edited = original.replace('Первый тезис', 'Первый тезис (CRLF-тест)');

    // Simulate a CRLF working copy; writeSlide (used by every editing path) normalises to LF.
    writeFileSync(slideFile, edited.replace(/\n/g, '\r\n'), 'utf8');
    const { writeSlide } = await import('@prs/core');
    writeSlide(slideFile, edited);
    expect(readFileSync(slideFile, 'utf8')).not.toContain('\r');

    const firstCommit = await commitPaths(root, { message: 'manual: 02-bullets', paths: ['slides'] });
    expect(firstCommit).toMatchObject({ committed: true, files: ['slides/02-bullets.html'] });
    expect(catFile(root, 'HEAD:slides/02-bullets.html')).not.toContain('\r');
    expect(catFile(root, 'HEAD:slides/02-bullets.html')).toContain('Первый тезис (CRLF-тест)');
    expect(statusPorcelain(root)).toBe('');

    // Repo-local autocrlf=true must not turn the stored blob into CRLF: .gitattributes eol=lf wins.
    git(root, ['config', 'core.autocrlf', 'true']);
    writeFileSync(slideFile, edited.replace('CRLF-тест', 'autocrlf-тест').replace(/\n/g, '\r\n'), 'utf8');
    writeSlide(slideFile, edited.replace('CRLF-тест', 'autocrlf-тест'));
    const secondCommit = await commitPaths(root, { message: 'manual: 02-bullets', paths: ['slides'] });
    expect(secondCommit).toMatchObject({ committed: true, files: ['slides/02-bullets.html'] });
    const blob = catFile(root, 'HEAD:slides/02-bullets.html');
    expect(blob).not.toContain('\r');
    expect(blob).toContain('autocrlf-тест');
    expect(statusPorcelain(root)).toBe('');
  });

  it('autocommits do not depend on a global git identity (empty GIT_CONFIG_GLOBAL, private HOME)', async () => {
    const base = makeTempRoot('prs-identity-');
    const decksRoot = join(base, 'decks');
    const emptyConfig = join(base, 'empty.gitconfig');
    writeFileSync(emptyConfig, '', 'utf8');
    const home = join(base, 'home');
    mkdirSync(home, { recursive: true });
    const env = { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1', HOME: home, USERPROFILE: home };

    // Control: without our -c identity, an empty global config cannot commit.
    const controlRoot = writeMiniDeck(decksRoot, 'identity-control');
    const rawInit = await runGit(controlRoot, ['init', '-q'], { env });
    expect(rawInit.ok).toBe(true);
    const control = await runGit(controlRoot, ['commit', '--allow-empty', '-q', '-m', 'control'], { env });
    expect(control.ok).toBe(false);

    const root = writeMiniDeck(decksRoot, 'no-identity');
    const ensured = await ensureDeckRepo(root, { env });
    expect(ensured, JSON.stringify(ensured)).toMatchObject({ ok: true, created: true, committed: true });
    expect(commitAuthor(root)).toEqual({ name: 'Presentation Studio', email: 'prs@localhost' });
    writeFileSync(join(root, 'slides', '02-bullets.html'), `${readFileSync(join(root, 'slides', '02-bullets.html'), 'utf8')}<!-- identity -->\n`, 'utf8');
    const committed = await commitPaths(root, { message: 'manual: 02-bullets', paths: ['slides'] }, { env });
    expect(committed).toMatchObject({ committed: true, subject: 'manual: 02-bullets' });
    expect(commitAuthor(root)).toEqual({ name: 'Presentation Studio', email: 'prs@localhost' });
    expect(subjects(root)).toEqual(['deck: init', 'manual: 02-bullets']);
  });
});

describe('commitPaths: clean/new/modified/deleted/exactPaths/ignored files (T5.1 D3/D8)', () => {
  it('clean no-op; then new+modified files over allowlist only; deletions; exactPaths leaves other edits pending', async () => {
    const decksRoot = makeTempRoot('prs-commit-');
    // T5.6: isolated copy of the file-wide prepared repo (real `deck: init`
    // created once by `ensureDeckRepo`) instead of re-initialising it here.
    const root = freshDeck(decksRoot, 'commit-demo');

    // Nothing to commit → clean, no new commit.
    const clean = await commitPaths(root, { message: 'manual: nothing', paths: SOURCE_PATHS });
    expect(clean).toEqual({ committed: false, sha: null, shortSha: null, subject: null, files: [], reason: 'clean' });
    expect(subjects(root)).toEqual(['deck: init']);

    // New + modified over several allowlist roots; ignored artefacts never enter the commit.
    const slide2 = join(root, 'slides', '02-bullets.html');
    writeFileSync(slide2, `${readFileSync(slide2, 'utf8')}<!-- modified -->\n`, 'utf8');
    writeFileSync(join(root, 'slides', '03-extra.html'), '<p data-id="p1">Новый</p>\n', 'utf8');
    mkdirSync(join(root, 'assets'), { recursive: true });
    writeFileSync(join(root, 'assets', 'logo.txt'), 'asset\n', 'utf8');
    mkdirSync(join(root, 'theme'), { recursive: true });
    writeFileSync(join(root, 'theme', 'tokens.css'), ':root {}\n', 'utf8');
    mkdirSync(join(root, 'build'), { recursive: true });
    writeFileSync(join(root, 'build', 'out.txt'), 'build output\n', 'utf8');
    writeFileSync(join(root, 'deck.json'), '{"ignored":true}\n', 'utf8');
    writeFileSync(join(root, 'slides', 'x.tmp'), 'tmp\n', 'utf8');

    const batch = await commitPaths(root, { message: 'test: batch', paths: SOURCE_PATHS });
    expect(batch.committed, JSON.stringify(batch)).toBe(true);
    expect(batch.subject).toBe('test: batch');
    expect(batch.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(batch.shortSha).toMatch(/^[0-9a-f]{7,}$/);
    // T5.6: ONE `git log -1` checks the returned sha/shortSha/subject/author
    // against the real commit (was: 2× rev-parse + log + commitAuthor = 4 spawns).
    const head = headCommitInfo(root);
    expect(batch.sha).toBe(head.sha);
    expect(batch.shortSha).toBe(head.shortSha);
    expect(head.subject).toBe('test: batch');
    expect(head.author).toEqual({ name: GIT_AUTHOR_NAME, email: GIT_AUTHOR_EMAIL });
    expect(head.author).toEqual({ name: 'Presentation Studio', email: 'prs@localhost' });
    expect(batch.files).toEqual(['assets/logo.txt', 'slides/02-bullets.html', 'slides/03-extra.html', 'theme/tokens.css']);
    // T5.6: ONE `git ls-files -z` lists everything tracked; ignored artefacts
    // must be absent from both the outcome and the real index (was: 3 ×
    // `ls-files --error-unmatch` spawns). The full list also proves that only
    // allowlisted files were committed.
    const tracked = trackedPaths(root);
    for (const ignored of ['build/out.txt', 'deck.json', 'slides/x.tmp']) {
      expect(batch.files).not.toContain(ignored);
      expect(tracked).not.toContain(ignored);
    }
    expect(tracked).toEqual([
      '.gitattributes',
      '.gitignore',
      'assets/logo.txt',
      'assets/seed.txt',
      'deck.yaml',
      'export/commit-demo/index.html',
      'slides/01-title.html',
      'slides/02-bullets.html',
      'slides/03-extra.html',
      'theme/tokens.css',
      'thumbnails/01.png',
    ]);
    expect(statusPorcelain(root)).toBe('');

    // Deletion of a tracked file is committed through the allowlist path.
    unlinkSync(join(root, 'slides', '03-extra.html'));
    const deletion = await commitPaths(root, { message: 'test: delete', paths: ['slides'] });
    expect(deletion).toMatchObject({ committed: true, files: ['slides/03-extra.html'] });
    expect(statusPorcelain(root)).toBe('');

    // exactPaths: only the given file is committed; another modified slide stays pending.
    const slide1 = join(root, 'slides', '01-title.html');
    writeFileSync(slide1, `${readFileSync(slide1, 'utf8')}<!-- exact 1 -->\n`, 'utf8');
    writeFileSync(slide2, `${readFileSync(slide2, 'utf8')}<!-- pending 2 -->\n`, 'utf8');
    const exact = await commitPaths(root, { message: 'external: 01-title', paths: ['slides/01-title.html'], exactPaths: true });
    expect(exact).toMatchObject({ committed: true, files: ['slides/01-title.html'] });
    expect(exact.files).not.toContain('slides/02-bullets.html');
    expect(statusPorcelain(root)).toBe(' M slides/02-bullets.html');

    // The pending edit is committed by its own event over the directory allowlist.
    const manual = await commitPaths(root, { message: 'manual: 02-bullets', paths: ['slides'] });
    expect(manual).toMatchObject({ committed: true, files: ['slides/02-bullets.html'] });
    expect(statusPorcelain(root)).toBe('');
    expect(subjects(root)).toEqual(['deck: init', 'test: batch', 'test: delete', 'external: 01-title', 'manual: 02-bullets']);
  });

  it('absent/untrusted pathspecs are filtered (no git pathspec error, no throw); tracked deletion outside existing dirs still commits', async () => {
    const decksRoot = makeTempRoot('prs-commit-absent-');
    // No allowlist directories exist in this deck (assets/, theme/, export/,
    // thumbnails/ are absent): deliberately a fresh deck, not the prepared
    // template, so absent-pathspec filtering is exercised as before.
    const root = writeMiniDeck(decksRoot, 'absent-demo');
    expect((await ensureDeckRepo(root)).ok).toBe(true);

    // assets/, theme/, export/ do not exist in this deck; '../../etc' and absolute paths are rejected.
    const absent = await commitPaths(root, {
      message: 'manual: nothing',
      paths: ['assets', 'theme', 'export', 'nope/missing.html', '../outside.txt', '/abs/path', 'C:/Windows/win.ini', ''],
    });
    expect(absent).toEqual({ committed: false, sha: null, shortSha: null, subject: null, files: [], reason: 'clean' });
    expect(subjects(root)).toEqual(['deck: init']);

    // Tracked deleted file under a directory that is gone is still staged via `git add -A -- <path>`.
    mkdirSync(join(root, 'assets'), { recursive: true });
    writeFileSync(join(root, 'assets', 'only.txt'), 'asset\n', 'utf8');
    const add = await commitPaths(root, { message: 'test: add asset', paths: ['assets'] });
    expect(add).toMatchObject({ committed: true, files: ['assets/only.txt'] });
    unlinkSync(join(root, 'assets', 'only.txt'));
    // Remove the now-empty directory as well; the path no longer exists on disk but stays tracked.
    rmSync(join(root, 'assets'), { recursive: true, force: true });
    expect(existsSync(join(root, 'assets'))).toBe(false);
    const deletion = await commitPaths(root, { message: 'test: delete asset', paths: ['assets'] });
    expect(deletion).toMatchObject({ committed: true, files: ['assets/only.txt'] });
    expect(statusPorcelain(root)).toBe('');

    // INIT_PATHS includes export; a clean deck commits nothing with it too.
    const initClean = await commitPaths(root, { message: 'export: html', paths: INIT_PATHS });
    expect(initClean).toMatchObject({ committed: false, reason: 'clean' });
    expect(subjects(root)).toEqual(['deck: init', 'test: add asset', 'test: delete asset']);
  });

  it('readGitStatus reports untracked and modified entries with branch/head; after commit it is clean', async () => {
    const decksRoot = makeTempRoot('prs-status-');
    // T5.6: already initialised copy of the file-wide prepared repo.
    const root = freshDeck(decksRoot, 'status-demo');
    const head = gitText(root, ['rev-parse', 'HEAD']);
    const branch = gitText(root, ['symbolic-ref', '--short', 'HEAD']);
    const clean = await readGitStatus(root);
    expect(clean).toEqual({ ok: true, branch, head, entries: [] });

    writeFileSync(join(root, 'slides', '01-title.html'), `${readFileSync(join(root, 'slides', '01-title.html'), 'utf8')}<!-- edit -->\n`, 'utf8');
    writeFileSync(join(root, 'slides', '04-new.html'), '<p data-id="p1">new</p>\n', 'utf8');
    const dirty = await readGitStatus(root);
    expect(dirty.ok).toBe(true);
    expect(dirty.branch).toBe(branch);
    expect(dirty.head).toBe(head);
    const byPath = new Map(dirty.entries.map((entry) => [entry.path, entry.status]));
    expect(byPath.get('slides/01-title.html')).toBe(' M');
    expect(byPath.get('slides/04-new.html')).toBe('??');

    await commitPaths(root, { message: 'manual: 01-title, 04-new', paths: ['slides'] });
    const after = await readGitStatus(root);
    expect(after.ok).toBe(true);
    expect(after.entries).toEqual([]);
    expect(after.head).not.toBe(head);
    expect(await waitFor(async () => (await readGitStatus(root)).ok, 'readGitStatus ok')).toBe(true);
  });
});
