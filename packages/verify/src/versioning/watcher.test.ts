/**
 * T5.1 — slides watcher (`SlidesWatcher` + `VersioningController` wiring) on
 * temp mini-decks with REAL git: external write / rapid writes / new file /
 * rename / delete, ignored `*.tmp`/dot-files, own writes and build reconciliation
 * not external, exact-path external commits next to pending manual edits,
 * `state.git.externalChange`, missing-git notice without a commit, and
 * `close()` stopping the watcher.
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { scaffoldSlide } from '@prs/core';
import { SlidesWatcher } from '@madteacher/dsh-presentation-studio/host';
import type { DeckService } from '@madteacher/dsh-presentation-studio/host';

import {
  catFile,
  cleanupTempRoots,
  logEntries,
  logFiles,
  makeService,
  makeTempRoot,
  manualPut,
  sleep,
  statusPorcelain,
  subjects,
  ui,
  waitFor,
  writeMiniDeck,
} from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const MISSING_GIT = 'prs-no-such-git-binary-watcher';
const QUIET_MS = 70;

let tempRoot = '';
let service: DeckService;

beforeAll(() => {
  tempRoot = makeTempRoot('prs-watcher-');
  service = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: QUIET_MS });
  service.versioning.enable();
});

afterAll(async () => {
  await service.close();
  cleanupTempRoots();
});

async function openMini(svc: DeckService, deckId: string, options: Parameters<typeof writeMiniDeck>[2] = {}): Promise<string> {
  if (!existsSync(join(tempRoot, deckId))) writeMiniDeck(tempRoot, deckId, options);
  const opened = await svc.openDeck(deckId);
  if (!opened.ok) throw new Error(`openDeck ${deckId} failed: ${opened.error.code}: ${opened.error.message}`);
  return join(tempRoot, deckId);
}

function slide(root: string, name: string): string {
  return join(root, 'slides', name);
}

/**
 * Waits until the plugin has finished an external commit for `deckId` with the
 * expected files (state.externalChange, set just before the queue task returns)
 * and then lets the own-work window close, so the next fs mutation in a test
 * never races into the documented «external edit inside plugin work» window.
 */
async function waitExternalCommit(svc: DeckService, deckId: string, root: string, files: string[]): Promise<void> {
  await waitFor(
    () => {
      const ext = svc.getState().git.externalChange;
      return ext !== null && ext.deckId === deckId && ext.commit !== null && JSON.stringify(ext.files) === JSON.stringify(files) ? ext : null;
    },
    `external commit of ${deckId}: ${files.join(', ')}`,
    25_000,
  );
  await sleep(QUIET_MS * 2);
  expect(subjects(root).some((subject) => subject.startsWith('external: ')), 'external: subject present').toBe(true);
}

/* -------------------------------------------------------------------------- */
/* External edits → external: commits                                         */
/* -------------------------------------------------------------------------- */

describe('external edits (T5.1 criterion 9; D8, D12)', () => {
  it('a direct writeFileSync to slides/02-bullets.html → ONE external: 02-bullets commit with exactly that file; state.externalChange + revision + lastCommit', async () => {
    const deckId = 'ext-one';
    const root = await openMini(service, deckId);
    const before = service.getState();
    expect(before.git.externalChange).toBeNull();
    const target = slide(root, '02-bullets.html');
    writeFileSync(target, `${readFileSync(target, 'utf8')}<!-- внешняя правка -->\n`, 'utf8');

    await waitFor(() => subjects(root).includes('external: 02-bullets'), 'external: 02-bullets commit', 20_000);
    await waitFor(() => service.getState().git.externalChange?.commit != null, 'state.externalChange after external commit', 10_000);
    expect(subjects(root)).toEqual(['deck: init', 'external: 02-bullets']);
    const commit = logEntries(root)[1];
    if (commit === undefined) throw new Error('external commit not found');
    // Exact file only: no thumbnails (they are not rebuilt by external commits), no other slide, no build/deck.json.
    expect(logFiles(root, commit.sha)).toEqual(['slides/02-bullets.html']);
    expect(catFile(root, 'HEAD:slides/02-bullets.html')).toContain('внешняя правка');

    await waitFor(() => service.getState().git.externalChange?.commit === commit.sha, 'state.git.externalChange.commit', 10_000);
    const after = service.getState();
    expect(after.git.externalChange).toMatchObject({
      deckId,
      files: ['slides/02-bullets.html'],
      commit: commit.sha,
      commitShort: commit.sha.slice(0, 7),
    });
    expect(after.git.externalChange?.commitShort?.length).toBeGreaterThanOrEqual(7);
    expect(typeof after.git.externalChange?.at).toBe('number');
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.git.available).toBe(true);
    expect(after.git.error).toBeNull();
    expect(after.git.lastCommit).toMatchObject({ deckId, sha: commit.sha, subject: 'external: 02-bullets' });
    // Thumbnails from the open build are still untracked (not committed by an external commit).
    expect(statusPorcelain(root)).toContain('?? thumbnails/');
  });

  it('two rapid external writes are coalesced into one commit with the final content', async () => {
    const deckId = 'ext-rapid';
    const root = await openMini(service, deckId);
    const target = slide(root, '02-bullets.html');
    const original = readFileSync(target, 'utf8');
    writeFileSync(target, `${original}<!-- rapid 1 -->\n`, 'utf8');
    await sleep(15); // well inside the 70 ms quiet window
    writeFileSync(target, `${original}<!-- rapid 2 (final) -->\n`, 'utf8');
    await waitFor(() => subjects(root).includes('external: 02-bullets'), 'single coalesced external commit', 20_000);
    await sleep(QUIET_MS * 4);
    expect(subjects(root)).toEqual(['deck: init', 'external: 02-bullets']);
    expect(logFiles(root, logEntries(root)[1]?.sha ?? 'HEAD')).toEqual(['slides/02-bullets.html']);
    expect(catFile(root, 'HEAD:slides/02-bullets.html')).toContain('rapid 2 (final)');
    expect(catFile(root, 'HEAD:slides/02-bullets.html')).not.toContain('rapid 1');
  });

  it('catches a new file, a rename and a deletion (exact paths each time)', async () => {
    const deckId = 'ext-mod';
    const root = await openMini(service, deckId, {
      slides: [
        { slug: 'title', layout: 'title', title: 'Мини-дека ext-mod' },
        { slug: 'bullets', layout: 'bullets', title: 'Тезисы' },
        { slug: 'extra', layout: 'bullets', title: 'Доп' },
      ],
    });
    // New untracked slide file.
    writeFileSync(slide(root, '04-new.html'), '<p data-id="p1">Новый файл</p>\n', 'utf8');
    await waitExternalCommit(service, deckId, root, ['slides/04-new.html']);
    expect(subjects(root)).toEqual(['deck: init', 'external: 04-new']);
    expect(logFiles(root, logEntries(root)[1]?.sha ?? 'HEAD')).toEqual(['slides/04-new.html']);

    // Rename: both the removed old path and the added new path are in one external commit.
    renameSync(slide(root, '04-new.html'), slide(root, '05-renamed.html'));
    await waitExternalCommit(service, deckId, root, ['slides/04-new.html', 'slides/05-renamed.html']);
    expect(subjects(root)).toContain('external: 04-new, 05-renamed');
    expect(logFiles(root, logEntries(root)[2]?.sha ?? 'HEAD')).toEqual(['slides/04-new.html', 'slides/05-renamed.html']);

    // Deletion of a tracked slide.
    unlinkSync(slide(root, '05-renamed.html'));
    await waitExternalCommit(service, deckId, root, ['slides/05-renamed.html']);
    expect(subjects(root)).toContain('external: 05-renamed');
    expect(logFiles(root, logEntries(root)[3]?.sha ?? 'HEAD')).toEqual(['slides/05-renamed.html']);
    expect(existsSync(slide(root, '05-renamed.html'))).toBe(false);
    // No pending changes remain among the tracked slides of these three commits.
    expect(statusPorcelain(root)).not.toContain('slides/04-new.html');
    expect(statusPorcelain(root)).not.toContain('slides/05-renamed.html');
    expect(subjects(root)).toEqual(['deck: init', 'external: 04-new', 'external: 04-new, 05-renamed', 'external: 05-renamed']);
  });

  it('ignores *.tmp and dot-files completely (no external commit, no externalChange)', async () => {
    const deckId = 'ext-ignore';
    const root = await openMini(service, deckId);
    const externalBefore = service.getState().git.externalChange;
    writeFileSync(slide(root, '02-bullets.html.tmp'), 'tmp\n', 'utf8');
    writeFileSync(slide(root, '.hidden.html'), '<p data-id="p1">hidden</p>\n', 'utf8');
    await sleep(QUIET_MS * 6);
    expect(subjects(root)).toEqual(['deck: init']);
    expect(service.getState().git.externalChange).toEqual(externalBefore);
    // Removing them is ignored as well (they were never part of the baseline).
    unlinkSync(slide(root, '02-bullets.html.tmp'));
    unlinkSync(slide(root, '.hidden.html'));
    await sleep(QUIET_MS * 6);
    expect(subjects(root)).toEqual(['deck: init']);
    expect(service.getState().git.externalChange).toEqual(externalBefore);
  });
});

/* -------------------------------------------------------------------------- */
/* Own writes must not be external                                            */
/* -------------------------------------------------------------------------- */

describe('own writes are never external (D12: own-work counter + baseline resync)', () => {
  it('prs_slide_source_put and prs_deck_build (including a reconcile write) do not produce external: commits or externalChange', async () => {
    const deckId = 'ext-own';
    const root = await openMini(service, deckId);
    const externalBefore = service.getState().git.externalChange;
    expectOk(await manualPut(service, deckId, 'bullets', 'Первый тезис', 'Первый тезис (своя запись)'));
    await sleep(QUIET_MS * 8);
    expect(subjects(root)).toEqual(['deck: init']);
    expect(service.getState().git.externalChange).toEqual(externalBefore);
    expect(readFileSync(slide(root, '02-bullets.html'), 'utf8')).toContain('своя запись');

    // Explicit rebuild (own work in the deck queue) — no external: either.
    const rebuilt = await ui(service, 'prs_deck_build', { deckId });
    expect(rebuilt.ok).toBe(true);
    await sleep(QUIET_MS * 8);
    expect(subjects(root)).toEqual(['deck: init']);
    expect(service.getState().git.externalChange).toEqual(externalBefore);

    // The rebuild with reconcile: openDeck/build writes data-id back into the source. Start from a deck
    // whose slide has NO data-ids, so the first open's build really rewrites the file; the watcher
    // starts only after that build and the second build must stay silent as well.
    const reconcileDeck = 'ext-reconcile';
    const reconcileRoot = writeMiniDeck(tempRoot, reconcileDeck, {
      slides: [
        {
          slug: 'bullets',
          layout: 'bullets',
          title: 'Тезисы без id',
          source: scaffoldSlide('bullets', { title: 'Тезисы без id', id: 'bullets' }).replace(/ data-id="[^"]*"/g, ''),
        },
      ],
    });
    expect(readFileSync(slide(reconcileRoot, '01-bullets.html'), 'utf8')).not.toContain('data-id=');
    const opened = await service.openDeck(reconcileDeck);
    if (!opened.ok) throw new Error(`openDeck reconcile failed: ${opened.error.code}: ${opened.error.message}`);
    // buildDeck wrote reconciled data-ids back into the source, after deck: init.
    expect(readFileSync(slide(reconcileRoot, '01-bullets.html'), 'utf8')).toContain('data-id=');
    await sleep(QUIET_MS * 8);
    expect(subjects(reconcileRoot)).toEqual(['deck: init']);
    expect(service.getState().git.externalChange).toEqual(externalBefore);
    const rebuiltReconcile = await ui(service, 'prs_deck_build', { deckId: reconcileDeck });
    expect(rebuiltReconcile.ok).toBe(true);
    await sleep(QUIET_MS * 8);
    expect(subjects(reconcileRoot)).toEqual(['deck: init']);
    expect(service.getState().git.externalChange).toEqual(externalBefore);
    // Do not let the 5 s manual timer of this test fire during later tests.
    service.versioning.cancelManual('ext-own');
    service.versioning.cancelManual(reconcileDeck);
  });

  it('a pending manual edit on slide 01 stays uncommitted while an external edit on slide 02 is committed alone; flushManual then commits slide 01', async () => {
    const deckId = 'ext-mixed';
    const root = await openMini(service, deckId);
    expectOk(await manualPut(service, deckId, 'title', 'Мини-дека ext-mixed', 'Мини-дека ext-mixed (ручная, ждёт)'));
    // With the 5 s test debounce the manual timer is still pending here.
    expect(statusPorcelain(root)).toContain(' M slides/01-title.html');
    writeFileSync(slide(root, '02-bullets.html'), `${readFileSync(slide(root, '02-bullets.html'), 'utf8')}<!-- внешняя, пока ручная ждёт -->\n`, 'utf8');

    await waitExternalCommit(service, deckId, root, ['slides/02-bullets.html']);
    expect(subjects(root)).toEqual(['deck: init', 'external: 02-bullets']);
    // ONLY the external file is in the commit; the pending manual edit is still a pending change.
    expect(logFiles(root, logEntries(root)[1]?.sha ?? 'HEAD')).toEqual(['slides/02-bullets.html']);
    const status = statusPorcelain(root);
    expect(status).toContain(' M slides/01-title.html');
    expect(status).not.toContain('slides/02-bullets.html');
    expect(service.getState().git.externalChange).toMatchObject({
      deckId,
      files: ['slides/02-bullets.html'],
    });

    const manual = await service.versioning.flushManual(deckId);
    expect(manual).toMatchObject({ committed: true, subject: 'manual: 01-title' });
    expect(subjects(root)).toEqual(['deck: init', 'external: 02-bullets', 'manual: 01-title']);
    const manualFiles = logFiles(root, logEntries(root)[2]?.sha ?? 'HEAD');
    expect(manualFiles).toContain('slides/01-title.html');
    expect(manualFiles).not.toContain('slides/02-bullets.html');
    expect(manualFiles.some((file) => file.startsWith('thumbnails/'))).toBe(true);
    expect(statusPorcelain(root)).toBe('');
  });
});

/* -------------------------------------------------------------------------- */
/* Missing git + close                                                        */
/* -------------------------------------------------------------------------- */

describe('watcher degradation and lifecycle (T5.1 criteria 9, 10, 13)', () => {
  it('without git: an external write is still reported in state.git.externalChange with commit:null and no .git appears', async () => {
    const svc = makeService(tempRoot, { gitExecutable: MISSING_GIT, manualDebounceMs: 5000, externalQuietMs: QUIET_MS });
    try {
      svc.versioning.enable();
      const deckId = 'ext-nogit';
      const root = await openMini(svc, deckId);
      expect(existsSync(join(root, '.git'))).toBe(false);
      writeFileSync(slide(root, '02-bullets.html'), `${readFileSync(slide(root, '02-bullets.html'), 'utf8')}<!-- без git -->\n`, 'utf8');
      await waitFor(() => svc.getState().git.externalChange !== null, 'externalChange without git', 20_000);
      const state = svc.getState();
      expect(state.git.externalChange).toMatchObject({
        deckId,
        files: ['slides/02-bullets.html'],
        commit: null,
        commitShort: null,
      });
      expect(typeof state.git.externalChange?.at).toBe('number');
      expect(state.git.available).toBe(false);
      expect(state.git.error).toContain('E411');
      expect(state.git.lastCommit).toBeNull();
      expect(existsSync(join(root, '.git'))).toBe(false);
      expect(readFileSync(slide(root, '02-bullets.html'), 'utf8')).toContain('без git');
    } finally {
      await svc.close();
    }
  });

  it('close() stops the watcher and is idempotent: an external write afterwards is neither committed nor reflected in state; the process is not held', async () => {
    const svc = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: QUIET_MS });
    try {
      svc.versioning.enable();
      const deckId = 'ext-close';
      const root = await openMini(svc, deckId);
      // First prove the watcher is live.
      writeFileSync(slide(root, '02-bullets.html'), `${readFileSync(slide(root, '02-bullets.html'), 'utf8')}<!-- до close -->\n`, 'utf8');
      await waitFor(() => svc.getState().git.externalChange?.commit != null, 'external commit before close', 20_000);
      const before = svc.getState();
      const subjectsBefore = subjects(root);
      expect(subjectsBefore).toEqual(['deck: init', 'external: 02-bullets']);

      await svc.close();
      await svc.close(); // idempotent
      writeFileSync(slide(root, '02-bullets.html'), `${readFileSync(slide(root, '02-bullets.html'), 'utf8')}<!-- после close -->\n`, 'utf8');
      await sleep(QUIET_MS * 8);
      expect(subjects(root)).toEqual(subjectsBefore);
      const after = svc.getState();
      expect(after.git.externalChange).toEqual(before.git.externalChange);
      expect(after.revision).toBe(before.revision);
      expect(readFileSync(slide(root, '02-bullets.html'), 'utf8')).toContain('после close');
    } finally {
      await svc.close();
    }
  });

  it('SlidesWatcher: start/stop are idempotent and safe on a missing slides directory; snapshot() maps slides/<name> → sha256', async () => {
    const emptyRoot = makeTempRoot('prs-watcher-constructor-');
    const calls: string[][] = [];
    const watcher = new SlidesWatcher('empty', emptyRoot, { quietMs: 30, onExternal: (files) => void calls.push(files) });
    expect(() => watcher.start()).not.toThrow();
    expect(watcher.snapshot()).toEqual({});
    watcher.start(); // idempotent, still no slides/
    watcher.stop();
    watcher.stop(); // idempotent

    const root = writeMiniDeck(makeTempRoot('prs-watcher-snapshot-'), 'snap');
    const snapWatcher = new SlidesWatcher('snap', root, { quietMs: 30, onExternal: () => undefined });
    snapWatcher.start();
    const snap = snapWatcher.snapshot();
    expect(Object.keys(snap).sort()).toEqual(['slides/01-title.html', 'slides/02-bullets.html']);
    for (const hash of Object.values(snap)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    snapWatcher.stop();
    expect(calls).toEqual([]);
  });
});

function expectOk(env: { ok: boolean; error?: { code: string; message: string } }): void {
  if (!env.ok) throw new Error(`expected ok, got ${env.error?.code ?? '?'}: ${env.error?.message ?? 'no error'}`);
}
