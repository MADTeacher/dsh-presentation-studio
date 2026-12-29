/**
 * T5.2 — host tests of variants as branches (`prs_variant_list`,
 * `prs_variant_create`, `prs_variant_switch`, `prs_variant_compare`) on a REAL
 * system git CLI, plus the branch isolation ("деки не смешиваются") and the
 * gitBusy lifecycle of the mutating commands.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService } from '@madteacher/dsh-presentation-studio/host';
import type {
  DeckView,
  HistoryListResult,
  HistoryRestoreResult,
  VariantCompareResult,
  VariantCreateResult,
  VariantListResult,
  VariantSwitchResult,
} from '@madteacher/dsh-presentation-studio/host';

import {
  REPO_ROOT,
  catFile,
  cleanupTempRoots,
  commitPathsTest,
  git,
  gitText,
  logEntries,
  makeTempRoot,
  seedHistoryLight,
  statusPorcelain,
  ui,
  writeHistoryDeck,
  type HistoryEnvelope,
} from './helpers';

/*
 * T5.6 — structural instrumentation of `prs_variant_compare`.
 *
 * The product talks to git only through `runGit` → `child_process.execFile`
 * (the test helpers' synchronous assertions use `execFileSync`, which stays
 * untouched). Wrapping `execFile` lets the 40-slide slow-path test assert the
 * EXACT set of git processes a compare spawns, instead of trusting a
 * wall-clock threshold on a loaded machine. `gitTrace.active` is switched on
 * only around the single traced compare, so commits/seeding are not counted.
 */
const gitTrace = vi.hoisted(() => ({ active: false, calls: [] as string[][] }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = ((file: string, args: readonly string[], options: unknown, callback?: unknown) => {
    if (gitTrace.active && /^git(?:\.exe)?$/i.test(String(file))) gitTrace.calls.push(args.map(String));
    return (actual.execFile as (...a: unknown[]) => unknown)(file, args, options, callback);
  }) as typeof actual.execFile;
  return { ...actual, execFile };
});

// T5.6: file budget 180 s → 240 s. Under two parallel full verify runs the
// slowest non-overridden test here measured 110.3 s (61 % of the old 180 s);
// the compare fast-path test overrides its own 120 s budget (see below).
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

let root = '';
let service: DeckService;

beforeAll(() => {
  root = makeTempRoot('prs-history-variants-');
  service = new DeckService({ decksRoot: root });
});

afterAll(async () => {
  await service.close();
  cleanupTempRoots();
});

function okOf<T>(env: HistoryEnvelope, label = ''): T {
  if (!env.ok) throw new Error(`${label}: expected ok, got ${env.error.code}: ${env.error.message}`);
  return env as unknown as T;
}

function errOf(env: HistoryEnvelope): { code: string; message: string; details?: Record<string, unknown> } {
  if (env.ok) throw new Error('expected an error envelope, got ok');
  return env.error;
}

/** T5.6: the git subcommand of a recorded `runGit` argv (skips the `-c key=value` global options). */
function gitVerb(call: readonly string[]): string {
  let index = 0;
  while (index < call.length && call[index] === '-c') index += 2;
  return call[index] ?? '';
}

/**
 * T5.6: runs one `prs_variant_compare` UI command and records every git process
 * it spawns (`runGit` → `execFile`). Only the compare itself is traced.
 */
async function tracedCompare(args: Record<string, unknown>): Promise<{ result: VariantCompareResult; calls: string[][] }> {
  gitTrace.calls = [];
  gitTrace.active = true;
  try {
    const result = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', args), 'traced compare');
    return { result, calls: gitTrace.calls.map((call) => [...call]) };
  } finally {
    gitTrace.active = false;
  }
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$/;

/** Subjects on a branch, newest → oldest (throws when the branch does not exist). */
function branchSubjects(repo: string, rev: string): string[] {
  const text = gitText(repo, ['log', rev, '--format=%s']);
  return text === '' ? [] : text.split(/\r?\n/);
}

/** Subjects of a branch without the T5.2 `manual: thumbnails` pre-commit bookkeeping. */
function meaningfulSubjects(repo: string, rev: string): string[] {
  return branchSubjects(repo, rev).filter((subject) => subject !== 'manual: thumbnails');
}

/** Commits reachable from `rev` and not from `other` (newest → oldest subjects). */
function subjectsOnlyIn(repo: string, rev: string, other: string): string[] {
  const text = gitText(repo, ['log', `${other}..${rev}`, '--format=%s']);
  return text === '' ? [] : text.split(/\r?\n/);
}

/** `git branch --contains <sha>` → sorted branch names. */
function branchesContaining(repo: string, sha: string): string[] {
  return gitText(repo, ['branch', '--contains', sha, '--format=%(refname:short)'])
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .sort();
}

async function readSource(deckId: string, slideId: string): Promise<string> {
  const env = okOf<{ source: string }>(await ui(service, 'prs_slide_source_get', { deckId, slideId }), 'source_get');
  return env.source;
}

/* -------------------------------------------------------------------------- */
/* prs_variant_list                                                            */
/* -------------------------------------------------------------------------- */

describe('prs_variant_list', () => {
  it('base/current and the order base → other non-variants → variants (alphabetical); flags and metadata', async () => {
    const seed = await seedHistoryLight(root, 'vlist-deck');
    const deckId = seed.deckId;
    const initial = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId }), 'initial');
    expect(initial.current).toBe('main');
    expect(initial.base).toBe('main');
    expect(initial.branches).toEqual([
      {
        name: 'main',
        isVariant: false,
        current: true,
        sha: seed.commits.external.sha,
        shortSha: seed.commits.external.shortSha,
        subject: 'external: 03-free',
        date: expect.stringMatching(ISO_RE),
        source: 'external',
      },
    ]);

    // Create two variants; the second one with switch:false (so we stay on variant/alt).
    const a = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create alt');
    expect(a.switched).toBe(true);
    expect(a.deck).not.toBeNull();
    const b = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'beta', switch: false }), 'create beta');
    expect(b).toMatchObject({ branch: 'variant/beta', created: true, switched: false, current: 'variant/alt', deck: null });

    const listed = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId }), 'listed');
    expect(listed.current).toBe('variant/alt');
    expect(listed.base).toBe('main');
    expect(listed.branches.map((x) => [x.name, x.isVariant, x.current])).toEqual([
      ['main', false, false],
      ['variant/alt', true, true],
      ['variant/beta', true, false],
    ]);
    // The `switch:false` create pre-commits the variant's not-yet-tracked build thumbnails
    // (`manual: thumbnails`) before branching, so both variants start at that new tip.
    const altTip = gitText(seed.root, ['rev-parse', 'variant/alt']);
    const altSubject = gitText(seed.root, ['log', '-1', '--format=%s', 'variant/alt']);
    expect(listed.branches[1]).toMatchObject({ sha: altTip, shortSha: expect.any(String), subject: altSubject, source: 'manual' });
    expect(listed.branches[2]).toMatchObject({ sha: altTip, subject: altSubject, source: 'manual' });
    for (const info of listed.branches) {
      expect(info.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(info.shortSha).toBe(info.sha.slice(0, info.shortSha.length));
      expect(info.date).toMatch(ISO_RE);
      expect(typeof info.subject).toBe('string');
    }

    // Dispatch: read-only, no queue; unknown/bad deck errors.
    expect(errOf(await ui(service, 'prs_variant_list', { deckId: 'missing-deck' })).code).toBe('E401');
    expect(errOf(await ui(service, 'prs_variant_list', { deckId: '../x' })).code).toBe('E407');
    expect(errOf(await ui(service, 'prs_variant_list', { deckId, extra: 1 })).code).toBe('E400');
    expect(errOf(await ui(service, 'prs_variant_list', {})).code).toBe('E400');
  });

  it('base selection: master when there is no main, main wins when both exist, first non-variant otherwise', async () => {
    // Only a non-main/master branch → first non-variant alphabetically.
    const trunkRoot = writeHistoryDeck(root, 'base-trunk');
    git(trunkRoot, ['init', '-q', '-b', 'trunk']);
    await commitPathsTest(trunkRoot, 'deck: created', ['deck.yaml', 'slides', 'assets', '.gitignore', '.gitattributes']);
    git(trunkRoot, ['branch', 'alpha']);
    git(trunkRoot, ['branch', 'zeta']);
    const trunk = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId: 'base-trunk' }), 'trunk');
    expect(trunk.current).toBe('trunk');
    expect(trunk.base).toBe('alpha');
    expect(trunk.branches.map((x) => x.name)).toEqual(['alpha', 'trunk', 'zeta']);

    // main appears → main is preferred over alpha.
    git(trunkRoot, ['branch', 'main']);
    const withMain = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId: 'base-trunk' }), 'with main');
    expect(withMain.base).toBe('main');
    expect(withMain.branches.map((x) => x.name)).toEqual(['main', 'alpha', 'trunk', 'zeta']);

    // master-only repo → master is the base.
    const masterRoot = writeHistoryDeck(root, 'base-master');
    git(masterRoot, ['init', '-q', '-b', 'master']);
    await commitPathsTest(masterRoot, 'deck: created', ['deck.yaml', 'slides', 'assets', '.gitignore', '.gitattributes']);
    const master = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId: 'base-master' }), 'master');
    expect(master.current).toBe('master');
    expect(master.base).toBe('master');
  });
});

/* -------------------------------------------------------------------------- */
/* prs_variant_create                                                          */
/* -------------------------------------------------------------------------- */

describe('prs_variant_create', () => {
  it('creates variant/<name> and switches to it by default; switch:false only creates the branch; metadata on the branch', async () => {
    const seed = await seedHistoryLight(root, 'vcreate-deck');
    const deckId = seed.deckId;
    const baseTip = gitText(seed.root, ['rev-parse', 'main']);
    const created = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create');
    expect(created).toMatchObject({ branch: 'variant/alt', created: true, switched: true, current: 'variant/alt' });
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).toBe(baseTip);
    const deck = created.deck as DeckView;
    expect(deck.id).toBe(deckId);
    expect(deck.slides.map((s) => s.id)).toEqual(['why-algorithms', 'merge-sort-steps', 'analysis-toolkit']);
    expect(deck.slides.every((s) => typeof s.thumbUrl === 'string')).toBe(true);
    // The branch starts exactly at HEAD: main has no extra commit from the create.
    expect(gitText(seed.root, ['rev-parse', 'main'])).toBe(baseTip);
    expect(meaningfulSubjects(seed.root, 'main')).toEqual([
      'external: 03-free',
      'export: html,pdf',
      'agent: add scaling comparison',
      'manual: 01-bullets',
      'deck: created',
    ]);
    // The view/cache/current slide point to the new branch (thumbnails were built).
    expect(existsSync(join(seed.root, 'thumbnails', '01.png'))).toBe(true);
    const source = await readSource(deckId, 'why-algorithms');
    expect(source).toContain('grows much faster');
  });

  it('switch:false: branch at the current state, no checkout, no build, current stays; pending sources are committed on the current branch first', async () => {
    const seed = await seedHistoryLight(root, 'vcreate-noswitch');
    const deckId = seed.deckId;
    const pending = seed.texts.bullets.replace('grows much faster', 'grows much faster (pending before create)');
    writeFileSync(join(seed.root, 'slides', '01-bullets.html'), pending, 'utf8');
    const headBefore = gitText(seed.root, ['rev-parse', 'HEAD']);
    const created = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'no-switch', switch: false }), 'create no-switch');
    expect(created).toMatchObject({ branch: 'variant/no-switch', created: true, switched: false, current: 'main', deck: null });
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    const headAfter = gitText(seed.root, ['rev-parse', 'HEAD']);
    expect(headAfter).not.toBe(headBefore);
    // Pending sources were committed on the current branch (`manual:`) before branching…
    expect(branchSubjects(seed.root, 'main')[0]).toBe('manual: 01-bullets');
    expect(catFile(seed.root, `${headAfter}:slides/01-bullets.html`)).toBe(pending);
    // …and the new branch starts at that commit (same tree).
    expect(gitText(seed.root, ['rev-parse', 'variant/no-switch'])).toBe(headAfter);
    expect(catFile(seed.root, 'variant/no-switch:slides/01-bullets.html')).toBe(pending);
    // No switch → no rebuild: the workbench view was not touched by the create.
    expect(service.getState().currentDeckId).not.toBe(deckId);
    expect(statusPorcelain(seed.root)).toBe('');
  });

  it('E414: an existing variant is refused before any side effect (pending edits stay uncommitted); E400 for bad names; no branch is created', async () => {
    const seed = await seedHistoryLight(root, 'vcreate-errors');
    const deckId = seed.deckId;
    const first = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'first');
    expect(first.branch).toBe('variant/alt');
    const branchesBefore = gitText(seed.root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split(/\r?\n/).sort();

    // Pending edit on the variant: the E414 must not commit it.
    writeFileSync(join(seed.root, 'slides', '01-bullets.html'), `${seed.texts.bullets}\n<!-- pending -->\n`, 'utf8');
    const headBefore = gitText(seed.root, ['rev-parse', 'HEAD']);
    const dup = errOf(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }));
    expect(dup.code).toBe('E414');
    expect(dup.message).toContain('variant/alt');
    expect(dup.details).toMatchObject({ branch: 'variant/alt' });
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(headBefore);
    expect(statusPorcelain(seed.root)).toContain('slides/01-bullets.html');
    git(seed.root, ['checkout', '-q', '--', 'slides/01-bullets.html']);

    const badNames: unknown[] = ['', 'Alt', 'alt_x', 'alt x', 'a--b', '-alt', 'alt-', 'a'.repeat(33), 'кириллица', 'alt/extra', 'alt.dot', 42, null];
    for (const name of badNames) {
      const err = errOf(await ui(service, 'prs_variant_create', { deckId, name }));
      expect(err.code, `name=${JSON.stringify(name)}`).toBe('E400');
    }
    expect(errOf(await ui(service, 'prs_variant_create', { deckId, name: 'ok', switch: 'yes' })).code).toBe('E400');
    expect(errOf(await ui(service, 'prs_variant_create', { deckId, name: 'ok', extra: 1 })).code).toBe('E400');
    expect((await ui(service, 'prs_variant_create', { deckId, name: 'ok' })).ok).toBe(true); // valid name works
    const branchesAfter = gitText(seed.root, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split(/\r?\n/).sort();
    expect(branchesAfter).toEqual([...branchesBefore, 'variant/ok'].sort());
    for (const name of badNames) {
      const safe = typeof name === 'string' ? name.replace(/[^a-z0-9-]/g, '') : '';
      if (safe !== '') expect(branchesAfter.includes(`variant/${safe}`), `no branch for bad name ${String(name)}`).toBe(false);
    }
    expect(errOf(await ui(service, 'prs_variant_create', { deckId: 'missing-deck', name: 'alt' })).code).toBe('E401');
    expect(errOf(await ui(service, 'prs_variant_create', { deckId: '../x', name: 'alt' })).code).toBe('E407');
  });

  it('busy/gitBusy → E403; the lock is cleared after an E413/E414/E412 error and after success', async () => {
    const seed = await seedHistoryLight(root, 'vcreate-lock');
    const deckId = seed.deckId;
    service.setBusy('s1', true);
    try {
      expect(errOf(await ui(service, 'prs_variant_create', { deckId, name: 'alt' })).code).toBe('E403');
      expect(errOf(await ui(service, 'prs_variant_switch', { deckId, branch: 'main' })).code).toBe('E403');
      expect(gitText(seed.root, ['branch', '--list', 'variant/alt'])).toBe('');
      expect(service.isGitBusy(deckId)).toBe(false);
    } finally {
      service.setBusy('s1', false);
    }
    service.setGitBusy(deckId, 'restore');
    try {
      const err = errOf(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }));
      expect(err.code).toBe('E403');
      expect(err.message).toContain('возврат слайдов');
      expect(errOf(await ui(service, 'prs_variant_switch', { deckId, branch: 'main' })).code).toBe('E403');
      expect(gitText(seed.root, ['branch', '--list', 'variant/alt'])).toBe('');
    } finally {
      service.setGitBusy(deckId, null);
    }

    // A real create sets gitBusy synchronously (before its queue turn), bumps the
    // revision and clears the lock after completion.
    const revBefore = service.getState().revision;
    const creating = ui(service, 'prs_variant_create', { deckId, name: 'alt' });
    expect(service.isGitBusy(deckId)).toBe(true);
    expect(service.getState().gitBusy).toMatchObject({ deckId, action: 'create' });
    expect(service.getState().revision).toBeGreaterThan(revBefore);
    const created = await creating;
    expect(created.ok).toBe(true);
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();

    // E413: unknown branch — lock is cleared in finally.
    const unknown = await ui(service, 'prs_variant_switch', { deckId, branch: 'variant/nope' });
    expect(errOf(unknown).code).toBe('E413');
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
    // E414: duplicate create — lock cleared.
    const dup = await ui(service, 'prs_variant_create', { deckId, name: 'alt' });
    expect(errOf(dup).code).toBe('E414');
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* Isolation: variants never mix with the base                                  */
/* -------------------------------------------------------------------------- */

describe('variants isolation (деки не смешиваются)', () => {
  it('edit + commit on variant/alt stays on the variant; main keeps base slides/history; switching back and forth keeps each branch content', async () => {
    const seed = await seedHistoryLight(root, 'isolation-deck');
    const deckId = seed.deckId;
    const baseTip = seed.commits.external.sha;

    const created = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create');
    expect(created.current).toBe('variant/alt');

    // Edit slide 01 on the variant through the UI command and commit it on the variant.
    const variantText = (await readSource(deckId, 'why-algorithms')).replace(
      'An algorithm is a finite sequence of unambiguous steps',
      'VARIANT-ONLY: an algorithm is a finite sequence of unambiguous steps',
    );
    const got = okOf<{ hash: string }>(await ui(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' }), 'hash');
    const put = await ui(service, 'prs_slide_source_put', { deckId, slideId: 'why-algorithms', source: variantText, baseHash: got.hash });
    expect(put.ok).toBe(true);
    const flushed = await service.versioning.flushManual(deckId);
    expect(flushed.committed).toBe(true);
    const variantCommit = flushed.sha as string;
    expect(flushed.subject).toBe('manual: 01-bullets');
    // (After a manual save on the variant, the host has no pending manual timer:
    // flushManual committed the pending sources on variant/alt.)
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).toBe(variantCommit);
    expect(gitText(seed.root, ['rev-parse', 'main'])).toBe(baseTip);
    // The variant commit is reachable ONLY from variant/alt.
    expect(branchesContaining(seed.root, variantCommit)).toEqual(['variant/alt']);
    expect(subjectsOnlyIn(seed.root, 'variant/alt', 'main')).toEqual(['manual: 01-bullets']);
    expect(subjectsOnlyIn(seed.root, 'main', 'variant/alt')).toEqual([]);
    expect(catFile(seed.root, 'variant/alt:slides/01-bullets.html')).toContain('VARIANT-ONLY');
    expect(catFile(seed.root, 'main:slides/01-bullets.html')).not.toContain('VARIANT-ONLY');
    const variantSubjects = meaningfulSubjects(seed.root, 'variant/alt');
    expect(variantSubjects[0]).toBe('manual: 01-bullets');
    expect(variantSubjects).toHaveLength(6);

    // Switch to main: disk/deck view/editor source/history are the base ones.
    const toMain = okOf<VariantSwitchResult>(await ui(service, 'prs_variant_switch', { deckId, branch: 'main' }), 'switch main');
    expect(toMain.current).toBe('main');
    expect(toMain.deck.slides.map((s) => s.id)).toEqual(['why-algorithms', 'merge-sort-steps', 'analysis-toolkit']);
    expect(await readSource(deckId, 'why-algorithms')).not.toContain('VARIANT-ONLY');
    expect(await readSource(deckId, 'why-algorithms')).toContain('grows much faster'); // agent state = base HEAD
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).not.toContain('VARIANT-ONLY');
    expect(readFileSync(join(seed.root, 'slides', '03-free.html'), 'utf8')).toContain('edited externally');
    expect(gitText(seed.root, ['rev-parse', 'main'])).toBe(baseTip);
    // Base history has no variant commit; the switch back only added the
    // `manual: thumbnails` bookkeeping of the main build (never the variant edit).
    expect(meaningfulSubjects(seed.root, 'main')).toEqual([
      'external: 03-free',
      'export: html,pdf',
      'agent: add scaling comparison',
      'manual: 01-bullets',
      'deck: created',
    ]);
    let ancestorCode = 0;
    try {
      git(seed.root, ['merge-base', '--is-ancestor', variantCommit, 'main']);
    } catch (error) {
      ancestorCode = (error as { status?: number }).status ?? 1;
    }
    expect(ancestorCode).toBe(1);
    const mainList = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'main history');
    expect(mainList.currentBranch).toBe('main');
    expect(mainList.commits.map((c) => c.sha)).not.toContain(variantCommit);
    const mainTipAfter = gitText(seed.root, ['rev-parse', 'main']);
    for (const line of statusPorcelain(seed.root).split(/\r?\n/).filter((l) => l.trim() !== '')) {
      expect(line, 'main worktree only has untracked rebuilt thumbnails').toMatch(/^\?\? thumbnails\//);
    }

    // Back to the variant: the variant edit and its history are there again; main's
    // bookkeeping commit is not on the variant.
    const toVariant = okOf<VariantSwitchResult>(await ui(service, 'prs_variant_switch', { deckId, branch: 'variant/alt' }), 'switch variant');
    expect(toVariant.current).toBe('variant/alt');
    expect(toVariant.deck.slides.map((s) => s.id)).toEqual(['why-algorithms', 'merge-sort-steps', 'analysis-toolkit']);
    expect(await readSource(deckId, 'why-algorithms')).toContain('VARIANT-ONLY');
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).toContain('VARIANT-ONLY');
    expect(readFileSync(join(seed.root, 'slides', '03-free.html'), 'utf8')).toContain('edited externally');
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).toBe(variantCommit);
    // main may have gained only the `manual: thumbnails` bookkeeping of the switch
    // back (never a variant commit); its meaningful history is still the base one.
    expect(gitText(seed.root, ['rev-parse', 'main'])).not.toBe(variantCommit);
    expect(branchesContaining(seed.root, variantCommit)).toEqual(['variant/alt']);
    expect(meaningfulSubjects(seed.root, 'main')).toEqual([
      'external: 03-free',
      'export: html,pdf',
      'agent: add scaling comparison',
      'manual: 01-bullets',
      'deck: created',
    ]);
    // The old main tip is an ancestor of the new one (fast-forward bookkeeping only).
    try {
      git(seed.root, ['merge-base', '--is-ancestor', mainTipAfter, 'main']);
    } catch {
      throw new Error('main history was rewritten: the previous main tip is no longer an ancestor');
    }
    expect(meaningfulSubjects(seed.root, 'variant/alt')).toEqual([
      'manual: 01-bullets',
      'external: 03-free',
      'export: html,pdf',
      'agent: add scaling comparison',
      'manual: 01-bullets',
      'deck: created',
    ]);
    // The variant is still the only branch containing the variant commit.
    expect(branchesContaining(seed.root, variantCommit)).toEqual(['variant/alt']);
    // Only thumbnail bookkeeping may differ in the worktree after the rebuild; no
    // tracked source change from the other branch.
    for (const line of statusPorcelain(seed.root).split(/\r?\n/).filter((l) => l.trim() !== '')) {
      expect(line, 'after switching back to the variant only thumbnail bookkeeping remains').toMatch(/^(?:\?\?| M) thumbnails\//);
    }
  });

  it('pending edits before switch are committed on the SOURCE branch (manual:) and do not travel to the target branch', async () => {
    const seed = await seedHistoryLight(root, 'switch-pending-deck');
    const deckId = seed.deckId;
    const created = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create');
    expect(created.current).toBe('variant/alt');
    // Back to main first (variant thumbnails are committed as manual: thumbnails on the variant).
    expect((await ui(service, 'prs_variant_switch', { deckId, branch: 'main' })).ok).toBe(true);
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).not.toBe(seed.commits.external.sha); // manual: thumbnails on the variant
    const variantTip = gitText(seed.root, ['rev-parse', 'variant/alt']);
    const mainHeadBefore = gitText(seed.root, ['rev-parse', 'main']);

    // Pending (uncommitted) edit on main via the editor command, no flush.
    const pendingText = (await readSource(deckId, 'why-algorithms')).replace(
      'Running time grows with the input size $n$',
      'PENDING-ON-MAIN: running time grows with the input size $n$',
    );
    const got = okOf<{ hash: string }>(await ui(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' }), 'hash');
    expect((await ui(service, 'prs_slide_source_put', { deckId, slideId: 'why-algorithms', source: pendingText, baseHash: got.hash })).ok).toBe(true);
    expect(statusPorcelain(seed.root)).toContain('slides/01-bullets.html');
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_source_put', ok: true });

    // Switch to the variant: the pending edit must be committed on MAIN first.
    const switched = okOf<VariantSwitchResult>(await ui(service, 'prs_variant_switch', { deckId, branch: 'variant/alt' }), 'switch');
    expect(switched.current).toBe('variant/alt');
    expect(gitText(seed.root, ['rev-parse', 'main'])).not.toBe(mainHeadBefore);
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).toBe(variantTip);
    const mainTip = gitText(seed.root, ['rev-parse', 'main']);
    // The manual: commit carries both the pending slide and the built thumbnails
    // (commitSourceLocked stages the whole SOURCE_PATHS allowlist in one commit).
    expect(branchSubjects(seed.root, 'main').slice(0, 1)).toEqual(['manual: 01-bullets']);
    expect(branchSubjects(seed.root, 'main').slice(1)).toEqual([
      'external: 03-free',
      'export: html,pdf',
      'agent: add scaling comparison',
      'manual: 01-bullets',
      'deck: created',
    ]);
    expect(branchSubjects(seed.root, 'variant/alt')).toEqual(['manual: thumbnails', 'external: 03-free', 'export: html,pdf', 'agent: add scaling comparison', 'manual: 01-bullets', 'deck: created']);
    expect(catFile(seed.root, `${mainTip}:slides/01-bullets.html`)).toBe(pendingText);
    // …and did NOT travel to the variant: variant's slide keeps its own (base) text.
    expect(await readSource(deckId, 'why-algorithms')).not.toContain('PENDING-ON-MAIN');
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).not.toContain('PENDING-ON-MAIN');
    expect(catFile(seed.root, `${variantTip}:slides/01-bullets.html`)).not.toContain('PENDING-ON-MAIN');
    expect(gitText(seed.root, ['diff', '--name-only', '--', 'slides', 'deck.yaml'])).toBe('');
    // Main got the manual: commit and is the only branch containing it.
    expect(branchesContaining(seed.root, mainTip)).toEqual(['main']);
    // Switch back: the main pending edit is now committed and appears on disk.
    expect((await ui(service, 'prs_variant_switch', { deckId, branch: 'main' })).ok).toBe(true);
    expect(await readSource(deckId, 'why-algorithms')).toContain('PENDING-ON-MAIN');
    expect(branchesContaining(seed.root, variantTip)).not.toContain('main');
    expect(catFile(seed.root, 'variant/alt:slides/01-bullets.html')).not.toContain('PENDING-ON-MAIN');
    expect(catFile(seed.root, 'main:slides/01-bullets.html')).toContain('PENDING-ON-MAIN');
  });
});

/* -------------------------------------------------------------------------- */
/* prs_variant_switch                                                          */
/* -------------------------------------------------------------------------- */

describe('prs_variant_switch', () => {
  it('switching to the current branch is a no-op rebuild without commits', async () => {
    const seed = await seedHistoryLight(root, 'vswitch-same');
    const deckId = seed.deckId;
    const head = gitText(seed.root, ['rev-parse', 'HEAD']);
    const count = logEntries(seed.root).length;
    const res = okOf<VariantSwitchResult>(await ui(service, 'prs_variant_switch', { deckId, branch: 'main' }), 'same branch');
    expect(res.current).toBe('main');
    expect(res.deck.id).toBe(deckId);
    expect(res.deck.slides).toHaveLength(3);
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(logEntries(seed.root).length).toBe(count);
    expect(service.isGitBusy(deckId)).toBe(false);
    // `current` is the exact local branch name; compare with `variant_list`.
    const list = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId }), 'list');
    expect(list.current).toBe('main');
  });

  it('errors: unknown branch → E413; bad branch arguments → E400; nothing switches and gitBusy is cleared', async () => {
    const seed = await seedHistoryLight(root, 'vswitch-errors');
    const deckId = seed.deckId;
    const head = gitText(seed.root, ['rev-parse', 'HEAD']);
    const count = logEntries(seed.root).length;
    for (const branch of ['', '-x', 'a..b', 'HEAD', 'a b', 'a~b', 'a^b', 'a:b', 'a?b', 'a*b', 'a[b', 'a\\b', 'a@{b}', 'a//b', 'a/', '/a', 'x'.repeat(129), 'a\nb', 'a\tb', 42, null]) {
      const err = errOf(await ui(service, 'prs_variant_switch', { deckId, branch }));
      expect(err.code, `branch=${JSON.stringify(branch)}`).toBe('E400');
    }
    expect(errOf(await ui(service, 'prs_variant_switch', { deckId })).code).toBe('E400');
    expect(errOf(await ui(service, 'prs_variant_switch', { deckId, branch: 'main', extra: 1 })).code).toBe('E400');
    const missing = errOf(await ui(service, 'prs_variant_switch', { deckId, branch: 'variant/nope' }));
    expect(missing.code).toBe('E413');
    expect(missing.message).toContain('variant/nope');
    expect(missing.details).toMatchObject({ branch: 'variant/nope' });
    expect(errOf(await ui(service, 'prs_variant_switch', { deckId: 'missing-deck', branch: 'main' })).code).toBe('E401');
    expect(errOf(await ui(service, 'prs_variant_switch', { deckId: '../x', branch: 'main' })).code).toBe('E407');
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(logEntries(seed.root).length).toBe(count);
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
  });

  it('E412 when checkout would overwrite an untracked user file: no -f, branch unchanged, the file survives, gitBusy cleared', async () => {
    const seed = await seedHistoryLight(root, 'vswitch-conflict');
    const deckId = seed.deckId;
    const created = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create');
    expect(created.current).toBe('variant/alt');
    // The variant commit adds export/conflict.txt (an export file is NOT in the
    // pre-commit allowlist, so an untracked file with that name can conflict).
    // Switch to main and back, so the variant is the branch that tracks export/conflict/note.html.
    expect((await ui(service, 'prs_variant_switch', { deckId, branch: 'main' })).ok).toBe(true);
    expect((await ui(service, 'prs_variant_switch', { deckId, branch: 'variant/alt' })).ok).toBe(true);
    const conflictDir = join(seed.root, 'export', 'conflict');
    cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'basic', 'slides', '03-bullets.html'), join(conflictDir, 'note.html'));
    await commitPathsTest(seed.root, 'export: html', ['export']);
    expect(gitText(seed.root, ['ls-tree', '-r', '--name-only', 'variant/alt', '--', 'export'])).not.toBe('');
    expect((await ui(service, 'prs_variant_switch', { deckId, branch: 'main' })).ok).toBe(true);
    // Untracked file with the same relative path on main (not committed: export is not in SOURCE_PATHS).
    mkdirSync(conflictDir, { recursive: true });
    writeFileSync(join(conflictDir, 'note.html'), '<!doctype html><p>untracked on main</p>\n', 'utf8');
    const err = errOf(await ui(service, 'prs_variant_switch', { deckId, branch: 'variant/alt' }));
    expect(err.code).toBe('E412');
    expect(err.message.toLowerCase()).toContain('untracked working tree file');
    // No -f: the branch is unchanged (the pre-commit of untracked thumbnails on
    // main may have added a `manual: thumbnails` commit, never a switch), the
    // untracked file is untouched, the lock is off.
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(gitText(seed.root, ['rev-parse', 'main']));
    expect(catFile(seed.root, 'main:slides/01-bullets.html')).not.toContain('untracked on main');
    expect(readFileSync(join(conflictDir, 'note.html'), 'utf8')).toContain('untracked on main');
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_variant_switch', deckId, ok: false, errorCode: 'E412' });
  });
});

/* -------------------------------------------------------------------------- */
/* prs_variant_compare                                                         */
/* -------------------------------------------------------------------------- */

describe('prs_variant_compare', () => {
  it('compares a slide by id in two branches: both sides with sha/thumbUrl, missing slide in one branch, same branch A=B; E402 when in neither', async () => {
    const seed = await seedHistoryLight(root, 'compare-deck');
    const deckId = seed.deckId;
    const created = okOf<VariantCreateResult>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create alt');
    expect(created.current).toBe('variant/alt');
    // Edit 01, remove 03-free, add 04-extra on the variant and commit there.
    const variantSource = (await readSource(deckId, 'why-algorithms')).replace(
      'Correctness always matters more than cleverness — and so does clarity',
      'VARIANT: correctness and clarity always matter more than cleverness',
    );
    const got = okOf<{ hash: string }>(await ui(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' }), 'hash');
    expect((await ui(service, 'prs_slide_source_put', { deckId, slideId: 'why-algorithms', source: variantSource, baseHash: got.hash })).ok).toBe(true);
    const extra = readFileSync(join(seed.root, 'slides', '02-steps.html'), 'utf8')
      .replace('id: merge-sort-steps', 'id: extra-slide')
      .replace('Merge sort step by step', 'Extra slide on the variant');
    writeFileSync(join(seed.root, 'slides', '04-extra.html'), extra, 'utf8');
    rmSync(join(seed.root, 'slides', '03-free.html'));
    const committed = await service.commitSource(deckId, 'manual');
    expect(committed.committed).toBe(true);
    const variantSha = committed.sha as string;
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
    git(seed.root, ['checkout', '-q', 'main']);
    // restage main's worktree / rebuild is not needed for compare (reads commits only).
    const mainSha = seed.commits.external.sha;
    const altShort = variantSha.slice(0, 7);

    // 1) Slide present in both, different content: both sides available, own sha/thumbUrl.
    const both = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'why-algorithms' }), 'both');
    expect(both.a).toEqual({
      ref: 'main',
      branch: 'main',
      sha: mainSha,
      shortSha: seed.commits.external.shortSha,
      slideId: 'why-algorithms',
      file: 'slides/01-bullets.html',
      title: 'Why algorithms matter',
      available: true,
      thumbUrl: `/presentation-studio/history/compare-deck/thumb/01.png?ref=${mainSha}`,
    });
    expect(both.b).toEqual({
      ref: 'variant/alt',
      branch: 'variant/alt',
      sha: variantSha,
      shortSha: altShort,
      slideId: 'why-algorithms',
      file: 'slides/01-bullets.html',
      title: 'Why algorithms matter',
      available: true,
      thumbUrl: `/presentation-studio/history/compare-deck/thumb/01.png?ref=${variantSha}`,
      // T7.4: the variant commit was built by the real host, so it carries the 1280×720
      // render too (thumbnails/large/01.png) and compare advertises the hi-res URL.
      // Main is the light seed's `external` commit without any thumbnails → no key there.
      thumbLargeUrl: `/presentation-studio/history/compare-deck/thumb/01-large.png?ref=${variantSha}`,
    });
    expect(both.a.thumbUrl).not.toBe(both.b.thumbUrl);
    expect(both.a).not.toHaveProperty('thumbLargeUrl');
    expect(both.a).not.toHaveProperty('reason');
    expect(both.b).not.toHaveProperty('reason');

    // 2) Slide deleted on the variant: available in A, slide-missing in B (nulls, no thumbUrl).
    const deleted = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'analysis-toolkit' }), 'deleted');
    expect(deleted.a).toMatchObject({ available: true, file: 'slides/03-free.html', title: 'Algorithm analysis toolkit', thumbUrl: `/presentation-studio/history/compare-deck/thumb/03.png?ref=${mainSha}` });
    expect(deleted.b).toEqual({
      ref: 'variant/alt',
      branch: 'variant/alt',
      sha: variantSha,
      shortSha: altShort,
      slideId: 'analysis-toolkit',
      file: null,
      title: null,
      available: false,
      reason: 'slide-missing',
      thumbUrl: null,
    });

    // 3) Slide only on the variant (added): missing in A, available in B.
    const added = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'extra-slide' }), 'added');
    expect(added.a).toMatchObject({ available: false, reason: 'slide-missing', file: null, title: null, thumbUrl: null, sha: mainSha });
    expect(added.b).toMatchObject({
      available: true,
      file: 'slides/04-extra.html',
      title: 'Extra slide on the variant',
      thumbUrl: `/presentation-studio/history/compare-deck/thumb/04.png?ref=${variantSha}`,
    });
    expect(added.b).not.toHaveProperty('reason');

    // 4) Compare is symmetric (A/B order is preserved) and A may equal B.
    const reverse = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'variant/alt', b: 'main', slideId: 'analysis-toolkit' }), 'reverse');
    expect(reverse.a).toMatchObject({ branch: 'variant/alt', available: false, reason: 'slide-missing' });
    expect(reverse.b).toMatchObject({ branch: 'main', available: true, file: 'slides/03-free.html' });
    const same = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'main', slideId: 'why-algorithms' }), 'same');
    expect(same.a).toEqual(same.b);
    expect(same.a.available).toBe(true);

    // 5) A slide which exists in neither branch → E402.
    const neither = errOf(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'ghost-slide' }));
    expect(neither.code).toBe('E402');
    expect(neither.details).toMatchObject({ slideId: 'ghost-slide', branches: ['main', 'variant/alt'] });
  });

  it('errors: unknown branch → E413, bad arguments → E400, missing deck → E401; read-only even while busy/gitBusy', async () => {
    const seed = await seedHistoryLight(root, 'compare-errors');
    const deckId = seed.deckId;
    expect(errOf(await ui(service, 'prs_variant_compare', { deckId, a: 'nope', b: 'main', slideId: 'why-algorithms' })).code).toBe('E413');
    expect(errOf(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'nope', slideId: 'why-algorithms' })).code).toBe('E413');
    for (const [args, why] of [
      [{ deckId, a: 'main', b: 'main' }, 'missing slideId'],
      [{ deckId, a: 'main', b: 'main', slideId: '' }, 'empty slideId'],
      [{ deckId, a: 'main', b: 'main', slideId: '   ' }, 'blank slideId'],
      [{ deckId, a: 'main', b: 'main', slideId: 42 }, 'non-string slideId'],
      [{ deckId, a: '-x', b: 'main', slideId: 'why-algorithms' }, 'bad a'],
      [{ deckId, a: 'main', b: 'a..b', slideId: 'why-algorithms' }, 'bad b'],
      [{ deckId, a: 1, b: 'main', slideId: 'why-algorithms' }, 'non-string a'],
      [{ deckId, a: 'main', b: 'main', slideId: 'why-algorithms', extra: 1 }, 'extra key'],
      [{ a: 'main', b: 'main', slideId: 'why-algorithms' }, 'missing deckId'],
    ] as const) {
      expect(errOf(await ui(service, 'prs_variant_compare', args)).code, why).toBe('E400');
    }
    expect(errOf(await ui(service, 'prs_variant_compare', { deckId: 'missing-deck', a: 'main', b: 'main', slideId: 'why-algorithms' })).code).toBe('E401');
    expect(errOf(await ui(service, 'prs_variant_compare', { deckId: '../x', a: 'main', b: 'main', slideId: 'why-algorithms' })).code).toBe('E407');

    service.setBusy('s1', true);
    try {
      expect((await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'main', slideId: 'why-algorithms' })).ok).toBe(true);
    } finally {
      service.setBusy('s1', false);
    }
    service.setGitBusy(deckId, 'switch');
    try {
      expect((await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'main', slideId: 'why-algorithms' })).ok).toBe(true);
      expect(service.getState().gitBusy).toMatchObject({ deckId, action: 'switch' });
    } finally {
      service.setGitBusy(deckId, null);
    }
  });

  it('40-slide real deck: compare stays on the git grep fast path — exact runGit-call structure, no per-slide spawns, no extra grep/diff', async () => {
    const realRoot = join(root, 'real-compare');
    cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru'), realRoot, { recursive: true });
    git(realRoot, ['init', '-q', '-b', 'main']);
    await commitPathsTest(realRoot, 'deck: created', ['deck.yaml', '.gitattributes', 'slides']);
    git(realRoot, ['branch', 'variant/alt']);
    expect(existsSync(join(realRoot, 'slides'))).toBe(true);
    // Warm-up (first git spawn on Windows) — not traced, not timed.
    await ui(service, 'prs_variant_compare', { deckId: 'real-compare', a: 'main', b: 'variant/alt', slideId: 'o-1' });

    // T5.6: one traced compare. The structural assertions below are the
    // invariant; the wall clock is only a generous smoke budget. Per-test
    // budget is 120 s (whole test incl. fixture copy + warm-up; measured 30.5 s
    // under two parallel full verify runs = 25 % of it); the traced compare
    // itself must stay below 30 s smoke (it passed the 20 s smoke assertion
    // under that load), and an O(40) per-slide fallback would spawn ~80+ git processes and
    // fail the exact structure regardless of machine load.
    const started = Date.now();
    const { result: res, calls } = await tracedCompare({ deckId: 'real-compare', a: 'main', b: 'variant/alt', slideId: 'o-1' });
    const elapsed = Date.now() - started;

    expect(res.a.available).toBe(true);
    expect(res.b.available).toBe(true);
    expect(res.a.file).toMatch(/^slides\/\d{2,3}-.+\.html$/);
    expect(res.a.title).toContain('O(1)');
    expect(res.a.file).toBe(res.b.file);
    const tip = gitText(realRoot, ['rev-parse', 'main']);
    const nn = res.a.file!.slice('slides/'.length, 'slides/'.length + 2);
    expect(res.a.thumbUrl).toBe(`/presentation-studio/history/real-compare/thumb/${nn}.png?ref=${tip}`);

    /*
     * T5.6 structural fast-path contract (replaces the T5.4 3500 ms / T5.5
     * 4500 ms wall-clock thresholds, which failed under parallel verify runs
     * while the command itself was fine):
     *
     * `main` and `variant/alt` point at the same commit here → A = B, so the
     * diff is empty by definition and the A∪B slide options are listed once.
     * ONE compare must spawn exactly these 12 git processes, in this order:
     *
     *   1–2  ensureGitLocked → isGitRepo: rev-parse --show-toplevel, rev-parse --absolute-git-dir
     *   3    readLocalBranches: for-each-ref refs/heads
     *   4–5  resolveBranchSha: rev-parse --verify main^{commit}, rev-parse --verify variant/alt^{commit}
     *   6–8  compareSide(A): grep -l -E '^id: …' <sha> -- slides,
     *                        show <sha>:slides/NN-….html,
     *                        cat-file -e <sha>:thumbnails/large/NN.png (T5.5 M1 hi-res probe)
     *   9–11 compareSide(B): the same three calls for B
     *   12   listSlideOptions(A): grep -n -E '^(id|title):' <sha> -- slides (reused for B: same sha)
     *
     * An O(slides) fallback would enumerate the tree (`ls-tree`) and read the
     * 40 slides one by one (`show` ×40): both would break the exact counts.
     */
    const verbs = calls.map(gitVerb);
    expect(verbs, `traced git calls: ${JSON.stringify(calls)}`).toEqual([
      'rev-parse',
      'rev-parse',
      'for-each-ref',
      'rev-parse',
      'rev-parse',
      'grep',
      'show',
      'cat-file',
      'grep',
      'show',
      'cat-file',
      'grep',
    ]);
    const countVerb = (verb: string): number => verbs.filter((entry) => entry === verb).length;
    expect(countVerb('rev-parse')).toBe(4); // 2 repo-boundary probes + 2 branch tips
    expect(countVerb('for-each-ref')).toBe(1);
    expect(countVerb('grep')).toBe(3); // 2 slide-id lookups + 1 slide-options listing
    expect(countVerb('show')).toBe(2); // one blob per side, never per slide
    expect(countVerb('cat-file')).toBe(2); // one hi-res probe per side
    expect(countVerb('diff')).toBe(0); // A = B → no `git diff` at all (not even an empty one)
    expect(countVerb('ls-tree')).toBe(0); // no tree enumeration fallback

    const byVerb = (verb: string): string[][] => calls.filter((call) => gitVerb(call) === verb);
    // The two slide lookups: grep -l -E '^id: …' <sha> -- slides; the options listing: grep -n -E '^(id|title):…' <sha> -- slides.
    const greps = byVerb('grep');
    const sideGreps = greps.filter((call) => call.includes('-l'));
    const optionGreps = greps.filter((call) => call.includes('-n'));
    expect(sideGreps).toHaveLength(2);
    expect(optionGreps).toHaveLength(1);
    const shasIn = (call: readonly string[]): string[] => call.filter((arg) => /^[0-9a-f]{40}$/.test(arg));
    expect(sideGreps.map(shasIn)).toEqual([[tip], [tip]]);
    expect(sideGreps.every((call) => call.some((arg) => arg.startsWith('^id:')) && call.slice(-2).join(' ') === '-- slides')).toBe(true);
    expect(optionGreps[0]).toContain('^(id|title):[[:space:]]');
    expect(greps.every((call) => call.slice(-2).join(' ') === '-- slides')).toBe(true);
    // Exactly TWO blob reads (`show <sha>:<file>`), both for the compared slide — never 40 per-slide reads.
    expect(byVerb('show').map((call) => call[call.length - 1])).toEqual([`${tip}:${res.a.file}`, `${tip}:${res.b.file}`]);
    // The hi-res probes target only the compared slide's large thumbnail per side.
    expect(byVerb('cat-file').map((call) => call.slice(-2))).toEqual([
      ['-e', `${tip}:thumbnails/large/${nn}.png`],
      ['-e', `${tip}:thumbnails/large/${nn}.png`],
    ]);
    // The two branch-tip resolutions are exactly main and variant/alt.
    expect(byVerb('rev-parse').map((call) => call[call.length - 1])).toEqual([
      '--show-toplevel',
      '--absolute-git-dir',
      'main^{commit}',
      'variant/alt^{commit}',
    ]);
    // The options listing is for A only; A = B means the same tip for both sides.
    expect(shasIn(optionGreps[0] ?? [])).toEqual([tip]);

    // Smoke wall-clock budget only (not the invariant): one compare of a 40-slide
    // deck is ~1–2 s cold / up to ~10–15 s under two parallel verify runs; 30 s
    // leaves ≥ 2× headroom, while the 12-call structure above is the real check.
    expect(elapsed, `one traced compare took ${elapsed} ms on a 40-slide deck (12 runGit calls)`).toBeLessThan(30_000);
  }, 120_000);
});

/* -------------------------------------------------------------------------- */
/* gitBusy lifecycle of the mutating commands                                  */
/* -------------------------------------------------------------------------- */

describe('gitBusy lifecycle', () => {
  it('restore sets gitBusy={action:"restore"} synchronously, bumps the revision, clears it in finally even on E413', async () => {
    const seed = await seedHistoryLight(root, 'gb-restore');
    const deckId = seed.deckId;
    const rev0 = service.getState().revision;
    const restoring = ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha });
    expect(service.isGitBusy(deckId)).toBe(true);
    expect(service.getState().gitBusy).toMatchObject({ deckId, action: 'restore' });
    expect(service.getState().revision).toBeGreaterThan(rev0);
    const res = okOf<HistoryRestoreResult>(await restoring, 'restore');
    expect(res.created).toBe(true);
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
    expect(service.getState().revision).toBeGreaterThan(rev0 + 1);

    const failed = await ui(service, 'prs_history_restore', { deckId, commit: 'deadbeef' });
    expect(errOf(failed).code).toBe('E413');
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
    // The failed attempt did not add a commit.
    const count = logEntries(seed.root).length;
    expect(count).toBe(6); // 5 seed commits + the restore: commit (light seed had no thumbnails to pre-commit)
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
  });
});
