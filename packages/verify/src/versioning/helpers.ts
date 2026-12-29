/**
 * Shared helpers of the T5.1 versioning layer (`test:versioning`).
 *
 * Every test runs against a REAL system `git` CLI on temp copies of the decks
 * (`fixtures/**` is only read, never written). The module checks `git --version`
 * at import time and throws a clear error when git is missing — the layer never
 * skips itself.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { scaffoldSlide, writeDeckYaml, writeSlide } from '@prs/core';
import { DeckService, runUiCommand } from '@madteacher/dsh-presentation-studio/host';
import type { DeckServiceOptions } from '@madteacher/dsh-presentation-studio/host';
import { createPresentationTools } from '@madteacher/dsh-presentation-studio/tools';
import type { PresentationTool, ToolRunContext } from '@madteacher/dsh-presentation-studio/tools';

/** Absolute repository root (`packages/verify/src/versioning/helpers.ts` → `../../../..`). */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../..', import.meta.url));

/** Environment of every git invocation in tests: never prompt for credentials. */
export function gitEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  return { ...process.env, ...(extra ?? {}), GIT_TERMINAL_PROMPT: '0' };
}

function assertGitAvailable(): void {
  try {
    execFileSync('git', ['--version'], { encoding: 'utf8', windowsHide: true, env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    throw new Error('git CLI не найден в PATH: тесты T5.1 требуют настоящий git');
  }
}

assertGitAvailable();

/* -------------------------------------------------------------------------- */
/* Temp roots and fixture copies                                              */
/* -------------------------------------------------------------------------- */

const tempRoots: string[] = [];

/**
 * Fresh temp root (`prs-versioning-…`); removed by `cleanupTempRoots()` or explicitly.
 * Canonicalised because Windows `%TEMP%` can be an 8.3 short path
 * while git and DeckService report paths resolved to the long form.
 */
export function makeTempRoot(prefix = 'prs-versioning-'): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(root);
  return root;
}

/** Removes every temp root created by `makeTempRoot` (best effort, retries Windows locks). */
export function cleanupTempRoots(): void {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root === undefined) continue;
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // A leftover temp dir on Windows must not fail an otherwise green test run.
    }
  }
}

/** Removes one temp root immediately (e.g. for the "watcher does not hold the process" tests). */
export function removeTempRoot(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  } catch {
    // best effort
  }
}

export interface DeckRef {
  deckId: string;
  root: string;
}

/** Copies `fixtures/decks/<segments…>` to `<destRoot>/<destName>`; returns the copy's root. */
export function copyFixtureDeck(segments: readonly string[], destRoot: string, destName?: string): DeckRef {
  const source = join(REPO_ROOT, 'fixtures', 'decks', ...segments);
  const deckId = destName ?? basename(source);
  const root = join(destRoot, deckId);
  cpSync(source, root, { recursive: true });
  return { deckId, root };
}

/** Temp copy of `fixtures/decks/basic` → `<destRoot>/basic` (15 slides, real HTML/CSS). */
export function copyBasicDeck(destRoot: string, destName = 'basic'): DeckRef {
  return copyFixtureDeck(['basic'], destRoot, destName);
}

/** Temp copy of `fixtures/decks/real/hash-tables-lru` (40 slides) → `<destRoot>/hash-tables-lru`. */
export function copyRealDeck(destRoot: string, destName = 'hash-tables-lru'): DeckRef {
  return copyFixtureDeck(['real', 'hash-tables-lru'], destRoot, destName);
}

/* -------------------------------------------------------------------------- */
/* Mini decks (no .git, no Chromium)                                          */
/* -------------------------------------------------------------------------- */

export interface MiniSlide {
  /** Slug/id of the slide; file is `NN-<slug>.html` (NN = 2-digit index). */
  slug: string;
  /** Layout id of `scaffoldSlide` (default `'title'` for the first slide, `'bullets'` otherwise). */
  layout?: string | undefined;
  title?: string | undefined;
  /** Explicit source instead of `scaffoldSlide(layout, {title, id})` (written through `writeSlide`, LF). */
  source?: string | undefined;
}

export interface MiniDeckOptions {
  title?: string | undefined;
  slides?: readonly MiniSlide[] | undefined;
  /** Raw `deck.yaml` (default: `writeDeckYaml({format:1, id, title, theme:'default', aspect:'16:9'})`). */
  deckYaml?: string | undefined;
  /** Content of `.gitignore`; omitted → the deck has none (ensure creates/migrates it). */
  gitignore?: string | undefined;
  /** Content of `.gitattributes`; omitted → the deck has none (ensure creates it). */
  gitattributes?: string | undefined;
  /** Extra files relative to the deck root (POSIX keys), written UTF-8. */
  files?: Readonly<Record<string, string>> | undefined;
}

/**
 * Writes a small valid deck directly under `decksRoot/<deckId>` WITHOUT `.git`
 * (so `ensureDeckRepo` sees an existing deck without a repository). Default:
 * `slides/01-title.html` (layout `title`) and `slides/02-bullets.html` (layout
 * `bullets`, title «Тезисы»). Returns the deck root.
 */
export function writeMiniDeck(decksRoot: string, deckId: string, options: MiniDeckOptions = {}): string {
  const root = join(decksRoot, deckId);
  mkdirSync(join(root, 'slides'), { recursive: true });
  const title = options.title ?? `Мини-дека ${deckId}`;
  if (options.deckYaml !== undefined) writeFileSync(join(root, 'deck.yaml'), options.deckYaml, 'utf8');
  else writeDeckYaml(root, { format: 1, id: deckId, title, theme: 'default', aspect: '16:9' });
  if (options.gitignore !== undefined) writeFileSync(join(root, '.gitignore'), options.gitignore, 'utf8');
  if (options.gitattributes !== undefined) writeFileSync(join(root, '.gitattributes'), options.gitattributes, 'utf8');
  const slides: readonly MiniSlide[] =
    options.slides ??
    [
      { slug: 'title', layout: 'title', title },
      { slug: 'bullets', layout: 'bullets', title: 'Тезисы' },
    ];
  for (const [index, slide] of slides.entries()) {
    const layout = slide.layout ?? (index === 0 ? 'title' : 'bullets');
    const source = slide.source ?? scaffoldSlide(layout, { ...(slide.title !== undefined ? { title: slide.title } : {}), id: slide.slug });
    writeSlide(join(root, 'slides', `${String(index + 1).padStart(2, '0')}-${slide.slug}.html`), source);
  }
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    const absolute = join(root, ...relative.split('/'));
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content, 'utf8');
  }
  return root;
}

/* -------------------------------------------------------------------------- */
/* Git CLI (synchronous helpers for assertions)                                */
/* -------------------------------------------------------------------------- */

export interface GitCallOptions {
  encoding?: 'utf8' | 'buffer' | undefined;
  env?: Readonly<Record<string, string>> | undefined;
  /** Extra arguments inserted BEFORE the subcommand (e.g. `-c core.autocrlf=true`). */
  prefix?: readonly string[] | undefined;
}

/**
 * Runs the system `git` CLI in `root` through `execFileSync` (no shell,
 * `windowsHide`, `GIT_TERMINAL_PROMPT=0`, `core.quotepath=false`,
 * `core.longpaths=true`). Throws on a non-zero exit (tests assert with `expect`).
 */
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
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  return encoding === 'buffer' ? (output as Buffer) : String(output);
}

/** `gitText`: trimmed UTF-8 stdout of a successful git command. */
export function gitText(root: string, args: readonly string[], options: GitCallOptions = {}): string {
  return String(git(root, args, { ...options, encoding: 'utf8', prefix: options.prefix })).trim();
}

/** Commit subjects oldest → newest (`git log --reverse --format=%s`); `[]` on an unborn branch. */
export function subjects(root: string): string[] {
  try {
    const text = gitText(root, ['log', '--reverse', '--format=%s']);
    return text === '' ? [] : text.split(/\r?\n/);
  } catch {
    return [];
  }
}

/** Files changed in a commit (`git diff-tree --root -r --name-only -z`), POSIX, sorted. */
export function logFiles(root: string, rev = 'HEAD'): string[] {
  const raw = String(git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', rev], { encoding: 'utf8' }));
  return raw
    .split('\0')
    .filter((token) => token !== '')
    .map((token) => token.replace(/\\/g, '/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** `git status --porcelain` with its final newline removed; `''` means a clean worktree/index. Leading status columns are preserved. */
export function statusPorcelain(root: string): string {
  return String(git(root, ['status', '--porcelain'], { encoding: 'utf8' })).replace(/\r?\n$/, '');
}

/** Author of a commit (`{name, email}`). */
export function commitAuthor(root: string, rev = 'HEAD'): { name: string; email: string } {
  const raw = String(git(root, ['log', '-1', '--format=%an%x00%ae', rev], { encoding: 'utf8' }));
  const [name = '', email = ''] = raw.split('\0');
  return { name: name.trim(), email: email.trim() };
}

/** Commit subjects with their shas, oldest → newest (for golden assertions without dates). */
export function logEntries(root: string): { sha: string; subject: string }[] {
  const text = gitText(root, ['log', '--reverse', '--format=%H%x09%s']);
  if (text === '') return [];
  return text.split(/\r?\n/).map((line) => {
    const [sha = '', subject = ''] = line.split('\t');
    return { sha, subject };
  });
}

/** `git cat-file -p <rev>:<path>` as UTF-8 text (no textconv, exact blob bytes). */
export function catFile(root: string, spec: string): string {
  return String(git(root, ['cat-file', '-p', spec], { encoding: 'utf8' }));
}

/* -------------------------------------------------------------------------- */
/* T5.6 — batched verification queries (one git spawn instead of several)      */
/* -------------------------------------------------------------------------- */

export interface HeadCommitInfo {
  sha: string;
  shortSha: string;
  subject: string;
  author: { name: string; email: string };
}

/**
 * T5.6: metadata of the newest commit through ONE `git log -1` instead of
 * separate `rev-parse HEAD`, `rev-parse --short HEAD`, `log -1 --format=%s`
 * and `commitAuthor` spawns. Same values real git reports; `shortSha` is git's
 * own abbreviation (`%h`, same rule as `rev-parse --short`).
 */
export function headCommitInfo(root: string, rev = 'HEAD'): HeadCommitInfo {
  const raw = String(git(root, ['log', '-1', '--format=%H%x00%h%x00%s%x00%an%x00%ae', rev], { encoding: 'utf8' })).replace(/\r?\n$/, '');
  const [sha = '', shortSha = '', subject = '', name = '', email = ''] = raw.split('\0');
  return { sha, shortSha, subject, author: { name: name.trim(), email: email.trim() } };
}

/** T5.6: every tracked path (`git ls-files -z`) in one spawn, POSIX-normalised and sorted. */
export function trackedPaths(root: string): string[] {
  const raw = String(git(root, ['ls-files', '-z'], { encoding: 'utf8' }));
  return raw
    .split('\0')
    .filter((token) => token !== '')
    .map((token) => token.replace(/\\/g, '/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/* -------------------------------------------------------------------------- */
/* Polling                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Polls `predicate` until it returns a truthy value (async predicates allowed),
 * then returns it; throws a labelled error after `timeoutMs`. Preferred over
 * fixed sleeps for watcher/timer/background autocommit tests (D12).
 */
export async function waitFor<T>(
  predicate: () => T | false | null | undefined | Promise<T | false | null | undefined>,
  label: string,
  timeoutMs = 12_000,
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

/** Short real pause (only for negative assertions such as "no commit appeared"); prefer `waitFor` otherwise. */
export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));
}

/* -------------------------------------------------------------------------- */
/* Services, tools, agent events                                               */
/* -------------------------------------------------------------------------- */

/** `new DeckService({decksRoot, ...options})` (versioning stays off until `enable()`/`registerVersioning`). */
export function makeService(decksRoot: string, options: Omit<DeckServiceOptions, 'decksRoot'> = {}): DeckService {
  return new DeckService({ decksRoot, ...options });
}

/** `name → tool` map of `createPresentationTools(service)`. */
export function toolMap(service: DeckService): Map<string, PresentationTool> {
  return new Map(createPresentationTools(service).map((tool) => [tool.name, tool]));
}

/** `ToolRunContext` fake with an agent id (the same `exec.agent.id` DSH passes to `execute`). */
export function fakeExec(sessionId = 's1'): ToolRunContext {
  return { agent: { id: sessionId }, signal: new AbortController().signal };
}

/** Executes a tool as `sessionId` (through the public tool surface, like DSH). */
export async function runTool(
  tools: Map<string, PresentationTool>,
  name: string,
  args: unknown,
  sessionId = 's1',
): Promise<EnvelopeLike> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool named ${name}`);
  return (await tool.execute(args, fakeExec(sessionId))) as unknown as EnvelopeLike;
}

export type EnvelopeLike =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/** Runs one UI command (`runUiCommand`) on a session (default `'s1'`, not busy). */
export async function ui(
  service: DeckService,
  name: string,
  args: unknown,
  sessionId = 's1',
  agentRunning = false,
): Promise<EnvelopeLike> {
  return (await runUiCommand(service, name, JSON.stringify(args), sessionId, agentRunning)) as unknown as EnvelopeLike;
}

/** User message payload for `agent/inbox/claimed`; `selection: true` marks the Presentation Studio bridge source. */
export function userMessage(
  text: string,
  options: { selection?: boolean; id?: string } = {},
): { id: string; role: 'user'; content: { type: 'text'; text: string }[]; source: { kind: string } } {
  return {
    id: options.id ?? 'msg-1',
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: options.selection === true ? 'presentation-studio' : 'user' },
  };
}

/** `agent/inbox/claimed` payload (DSH `UserMessage` + turn). */
export function claimedPayload(sessionId: string, message: unknown, turn = 1): Record<string, unknown> {
  return { agent: { id: sessionId }, message, turn };
}

/** `agent/turn-stopping` payload (DSH: `{agent, turn, signal}`). */
export function turnStoppingPayload(sessionId: string, turn = 1): Record<string, unknown> {
  return { agent: { id: sessionId }, turn, signal: new AbortController().signal };
}

/** `agent/disposed` payload (`{agent}`). */
export function disposedPayload(sessionId: string): Record<string, unknown> {
  return { agent: { id: sessionId } };
}

/** Text source of a slide in the deck (for computing patch offsets in tests). */
export async function readSlideSource(service: DeckService, deckId: string, slideId: string): Promise<string> {
  const read = await service.readSlide({ deckId, slideId, withSource: true });
  if (!read.ok) throw new Error(`readSlide failed: ${read.error.code}: ${read.error.message}`);
  return read.slide.source ?? '';
}

/** Replaces the first occurrence of `needle` in a slide via `prs_slide_source_put` (keeps the base hash fresh). */
export async function manualPut(
  service: DeckService,
  deckId: string,
  slideId: string,
  needle: string,
  replacement: string,
  sessionId = 's1',
): Promise<EnvelopeLike> {
  const source = await readSlideSource(service, deckId, slideId);
  if (!source.includes(needle)) throw new Error(`manualPut: «${needle}» not found in ${deckId}/${slideId}`);
  const next = source.replace(needle, replacement);
  const got = await ui(service, 'prs_slide_source_get', { deckId, slideId }, sessionId);
  if (!got.ok) throw new Error(`source_get failed: ${got.error.code}`);
  return ui(service, 'prs_slide_source_put', { deckId, slideId, source: next, baseHash: String(got['hash']) }, sessionId);
}

/** Builds a `replaceRange` op for the first occurrence of `needle` in the slide source. */
export async function replaceOp(
  service: DeckService,
  deckId: string,
  slideId: string,
  needle: string,
  replacement: string,
): Promise<{ op: 'replaceRange'; start: number; end: number; text: string }> {
  const source = await readSlideSource(service, deckId, slideId);
  const start = source.indexOf(needle);
  if (start === -1) throw new Error(`replaceOp: «${needle}» not found in ${deckId}/${slideId}`);
  return { op: 'replaceRange', start, end: start + needle.length, text: replacement };
}
