/**
 * T5.1 — autocommit scenarios of `DeckService` + `VersioningController` on
 * temp mini-decks with REAL git and Chromium thumbnails: `deck: init` on open,
 * manual debounce (60 s default, shortened in tests), series/cancel/flush,
 * agent end-of-turn flow via `agent/inbox/claimed` + tools + status events,
 * idempotency/in-flight dedupe, descriptions/fallback/truncation, multiple
 * decks/sessions, manual-before-agent on `status(true)`, export commits, and
 * explicit degradation without git / with a broken `.git`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DECK_GITATTRIBUTES, DECK_GITIGNORE } from '@prs/core';
import {
  MANUAL_AUTOCOMMIT_MS,
  VersioningController,
  registerVersioning,
} from '@madteacher/dsh-presentation-studio/host';
import type { DeckService } from '@madteacher/dsh-presentation-studio/host';
import type { PresentationTool } from '@madteacher/dsh-presentation-studio/tools';

import { disposeHostCtx, emitHostEvent, fakeHostCtx } from '../plugin/helpers';
import type { FakeHost } from '../plugin/helpers';
import {
  catFile,
  claimedPayload,
  cleanupTempRoots,
  logEntries,
  logFiles,
  makeService,
  makeTempRoot,
  manualPut,
  replaceOp,
  runTool,
  sleep,
  statusPorcelain,
  subjects,
  toolMap,
  ui,
  userMessage,
  waitFor,
  writeMiniDeck,
} from './helpers';
import type { EnvelopeLike } from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const MISSING_GIT = 'prs-no-such-git-binary-autocommit';

let tempRoot = '';
let service: DeckService;
let tools: Map<string, PresentationTool>;
let host: FakeHost;

beforeAll(() => {
  tempRoot = makeTempRoot('prs-autocommit-');
  service = makeService(tempRoot, { manualDebounceMs: 60, externalQuietMs: 80 });
  tools = toolMap(service);
  host = fakeHostCtx();
  registerVersioning(host.ctx, service);
});

afterAll(async () => {
  await service.close();
  await disposeHostCtx(host);
  cleanupTempRoots();
});

function expectOk<T extends { ok: boolean; error?: { code: string; message: string } }>(env: T): asserts env is T & { ok: true } {
  if (!env.ok) throw new Error(`expected ok, got ${env.error?.code ?? '?'}: ${env.error?.message ?? 'no error'}`);
}

/** Opens a deck through the UI command (`prs_deck_open`); returns its root. */
async function openDeck(svc: DeckService, deckId: string): Promise<string> {
  const env = await ui(svc, 'prs_deck_open', { deckId });
  expectOk(env);
  return join(tempRoot, deckId);
}

async function patchBullets(svc: DeckService, tm: Map<string, PresentationTool>, deckId: string, sessionId: string, text: string): Promise<EnvelopeLike> {
  const op = await replaceOp(svc, deckId, 'bullets', 'Первый тезис', text);
  return runTool(tm, 'slide_patch', { deckId, slideId: 'bullets', ops: [op] }, sessionId);
}

/* -------------------------------------------------------------------------- */
/* 1. deck: init on first open of an existing deck without .git               */
/* -------------------------------------------------------------------------- */

describe('openDeck: ensureGit + deck: init (T5.1 criteria 5, 13)', () => {
  it('prs_deck_open initialises .git/.gitignore/.gitattributes, commits deck: init with sources+existing thumbnails/export; second open adds nothing', async () => {
    const deckId = 'open-init';
    const root = writeMiniDeck(tempRoot, deckId, {
      files: {
        'assets/logo.txt': 'logo bytes\n',
        'thumbnails/01.png': 'pre-existing thumbnail placeholder',
        'export/open-init/index.html': '<!doctype html><title>old export</title>\n',
        'build/stale.txt': 'ignored build output\n',
        'deck.json': '{"ignored":true}\n',
      },
    });
    expect(existsSync(join(root, '.git'))).toBe(false);
    const env = await ui(service, 'prs_deck_open', { deckId });
    expectOk(env);
    expect(existsSync(join(root, '.git'))).toBe(true);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe(DECK_GITIGNORE);
    expect(readFileSync(join(root, '.gitattributes'), 'utf8')).toBe(DECK_GITATTRIBUTES);

    expect(subjects(root)).toEqual(['deck: init']);
    const initFiles = logFiles(root);
    for (const expected of [
      '.gitattributes',
      '.gitignore',
      'assets/logo.txt',
      'deck.yaml',
      'export/open-init/index.html',
      'slides/01-title.html',
      'slides/02-bullets.html',
      'thumbnails/01.png',
    ]) {
      expect(initFiles, `deck: init must contain ${expected}`).toContain(expected);
    }
    for (const ignored of ['build/stale.txt', 'deck.json']) expect(initFiles).not.toContain(ignored);

    const state = service.getState();
    expect(state.git.available).toBe(true);
    expect(state.git.error).toBeNull();
    expect(state.git.lastCommit).toMatchObject({ deckId, subject: 'deck: init' });
    expect(state.git.lastCommit?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(state.git.lastCommit?.shortSha.length).toBeGreaterThanOrEqual(7);
    expect(typeof state.git.lastCommit?.at).toBe('number');
    const firstHead = state.git.lastCommit?.sha;

    // A second open is idempotent: no new commit, same HEAD, same state record.
    const again = await ui(service, 'prs_deck_open', { deckId });
    expectOk(again);
    expect(subjects(root)).toEqual(['deck: init']);
    expect(service.getState().git.lastCommit?.sha).toBe(firstHead);
  });

  it('records deck: created for a new deck when versioning is enabled; .gitignore has the Q1 lines', async () => {
    const created = await service.createDeck({ title: 'Versioned Create', slug: 'versioned-create' });
    expectOk(created);
    const root = join(tempRoot, 'versioned-create');
    expect(subjects(root)).toEqual(['deck: created']);
    expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('build/\ndeck.json\n*.tmp\n');
    expect(service.getState().git.lastCommit).toMatchObject({ deckId: 'versioned-create', subject: 'deck: created' });
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Manual autocommit: 60 s debounce (shortened), summary, allowlist        */
/* -------------------------------------------------------------------------- */

describe('manual autocommit (T5.1 criterion 6; D6, D8)', () => {
  it('a successful prs_slide_source_put starts the debounce; one manual: 02-bullets commit with thumbnails and a clean tree; flushManual no-op is clean', async () => {
    const deckId = 'manual-one';
    const root = writeMiniDeck(tempRoot, deckId);
    await openDeck(service, deckId);
    // Nothing changed: flushManual is a clean no-op (no build, no commit).
    const clean = await service.versioning.flushManual(deckId);
    expect(clean).toMatchObject({ committed: false, reason: 'clean', sha: null, files: [] });
    expect(subjects(root)).toEqual(['deck: init']);

    const revisionBefore = service.getState().revision;
    const put = await manualPut(service, deckId, 'bullets', 'Первый тезис', 'Первый тезис (ручная правка)');
    expectOk(put);

    await waitFor(() => subjects(root).includes('manual: 02-bullets'), 'manual: 02-bullets', 30_000);
    expect(subjects(root)).toEqual(['deck: init', 'manual: 02-bullets']);
    const commit = logEntries(root).find((entry) => entry.subject === 'manual: 02-bullets');
    if (commit === undefined) throw new Error('manual commit not found');
    const files = logFiles(root, commit.sha);
    expect(files).toContain('slides/02-bullets.html');
    expect(files.some((file) => file.startsWith('thumbnails/'))).toBe(true);
    for (const file of files) {
      expect(file.startsWith('build/'), `build/ leaked: ${file}`).toBe(false);
      expect(file, `deck.json leaked: ${file}`).not.toBe('deck.json');
      expect(file.endsWith('.tmp'), `tmp leaked: ${file}`).toBe(false);
    }
    await waitFor(() => statusPorcelain(root) === '', 'clean git status after manual commit', 10_000);
    expect(catFile(root, 'HEAD:slides/02-bullets.html')).toContain('Первый тезис (ручная правка)');

    const state = service.getState();
    await waitFor(() => service.getState().git.lastCommit?.subject === 'manual: 02-bullets', 'state.git.lastCommit = manual commit', 10_000);
    expect(state.git.available).toBe(true);
    expect(state.git.error).toBeNull();
    const updated = service.getState();
    expect(updated.git.lastCommit).toMatchObject({ deckId, sha: commit.sha, subject: 'manual: 02-bullets' });
    expect(updated.revision).toBeGreaterThan(revisionBefore);

    // A second explicit flush without changes → clean, no extra commit.
    const noop = await service.versioning.flushManual(deckId);
    expect(noop).toMatchObject({ committed: false, reason: 'clean' });
    // Timer was one-shot: no duplicate manual commit appears.
    await sleep(400);
    expect(subjects(root)).toEqual(['deck: init', 'manual: 02-bullets']);
  });

  it('a series of manual edits inside the debounce coalesces into ONE commit; cancelManual suppresses it and flushManual commits on demand', async () => {
    const svc = makeService(tempRoot, { manualDebounceMs: 1200, externalQuietMs: 80 });
    try {
      svc.versioning.enable();
      const deckId = 'manual-series';
      const root = writeMiniDeck(tempRoot, deckId);
      await openDeck(svc, deckId);
      // Two edits in quick succession (each command compiles a single slide, far below 1200 ms).
      expectOk(await manualPut(svc, deckId, 'bullets', 'Первый тезис', 'Первый тезис (серия 1)'));
      expectOk(await manualPut(svc, deckId, 'title', 'Мини-дека manual-series', 'Мини-дека manual-series (правка)'));
      await waitFor(() => subjects(root).includes('manual: 01-title, 02-bullets'), 'single coalesced manual commit', 40_000);
      expect(subjects(root)).toEqual(['deck: init', 'manual: 01-title, 02-bullets']);
      expect(statusPorcelain(root)).toBe('');

      // A third edit is cancelled before the debounce expires: no commit appears.
      expectOk(await manualPut(svc, deckId, 'bullets', 'Первый тезис (серия 1)', 'Первый тезис (отменённый таймер)'));
      svc.versioning.cancelManual(deckId);
      await sleep(1500);
      expect(subjects(root)).toEqual(['deck: init', 'manual: 01-title, 02-bullets']);

      // Explicit flush commits the pending edit immediately.
      const flushed = await svc.versioning.flushManual(deckId);
      expect(flushed).toMatchObject({ committed: true, subject: 'manual: 02-bullets' });
      expect(flushed.durationMs).toEqual(expect.any(Number));
      expect(subjects(root)).toEqual(['deck: init', 'manual: 01-title, 02-bullets', 'manual: 02-bullets']);
      expect(statusPorcelain(root)).toBe('');
      expect((await svc.versioning.flushManual(deckId)).reason).toBe('clean');
    } finally {
      await svc.close();
    }
  });

  it('production debounce is 60 000 ms; close() cancels a pending manual timer without flushing and is idempotent', async () => {
    expect(MANUAL_AUTOCOMMIT_MS).toBe(60_000);
    const svc = makeService(tempRoot);
    expect(svc.gitExecutable).toBe('git');
    expect(svc.versioning).toBeInstanceOf(VersioningController);
    expect(svc.versioning.enabled).toBe(false);
    svc.versioning.enable();
    expect(svc.versioning.enabled).toBe(true);
    const deckId = 'manual-default';
    const root = writeMiniDeck(tempRoot, deckId);
    await openDeck(svc, deckId);
    expectOk(await manualPut(svc, deckId, 'bullets', 'Первый тезис', 'Первый тезис (до close)'));
    // Well below the production 60 s debounce: no commit yet.
    await sleep(500);
    expect(subjects(root)).toEqual(['deck: init']);

    const revisionBeforeClose = svc.getState().revision;
    await svc.close();
    await svc.close(); // idempotent
    await sleep(500);
    // The pending manual timer was cancelled, not flushed.
    expect(subjects(root)).toEqual(['deck: init']);
    // After close the watcher is stopped too: an external edit neither commits nor changes state.
    writeFileSync(join(root, 'slides', '02-bullets.html'), `${readFileSync(join(root, 'slides', '02-bullets.html'), 'utf8')}<!-- после close -->\n`, 'utf8');
    await sleep(500);
    expect(subjects(root)).toEqual(['deck: init']);
    const state = svc.getState();
    expect(state.git.externalChange).toBeNull();
    expect(state.revision).toBeGreaterThanOrEqual(revisionBeforeClose);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Agent end-of-turn autocommit (events + tool exec.agent.id)               */
/* -------------------------------------------------------------------------- */

describe('agent autocommit (T5.1 criterion 7; Q4, D5)', () => {
  it('inbox/claimed + a successful tool with exec.agent.id + status(false) → exactly one agent: <task> commit at the end of the turn', async () => {
    const deckId = 'agent-flow';
    const root = writeMiniDeck(tempRoot, deckId);
    await openDeck(service, deckId);

    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s1', userMessage('Перепиши слайд 7 короче'), 1));
    const patched = await patchBullets(service, tools, deckId, 's1', 'Первый тезис (агент)');
    expectOk(patched);
    // No per-tool commit: the agent commit happens at the end of the turn.
    await sleep(500);
    expect(subjects(root)).toEqual(['deck: init']);

    emitHostEvent(host, 'api-session/status', 's1', false);
    await waitFor(() => subjects(root).includes('agent: Перепиши слайд 7 короче'), 'agent: Перепиши слайд 7 короче', 40_000);
    expect(subjects(root)).toEqual(['deck: init', 'agent: Перепиши слайд 7 короче']);
    const commit = logEntries(root)[1];
    if (commit === undefined) throw new Error('agent commit not found');
    const files = logFiles(root, commit.sha);
    expect(files).toContain('slides/02-bullets.html');
    expect(files.some((file) => file.startsWith('thumbnails/'))).toBe(true);
    expect(files.some((file) => file.startsWith('build/'))).toBe(false);
    expect(files).not.toContain('deck.json');
    await waitFor(() => statusPorcelain(root) === '', 'clean status after agent commit', 10_000);
    await waitFor(() => service.getState().git.lastCommit?.subject === 'agent: Перепиши слайд 7 короче', 'state.git.lastCommit = agent commit', 10_000);
    expect(service.getState().git.lastCommit).toMatchObject({ deckId, sha: commit.sha, subject: 'agent: Перепиши слайд 7 короче' });

    // Repeated end-of-turn signals are idempotent: flushSession returns [] and no duplicate commit appears.
    expect(await service.versioning.flushSession('s1')).toEqual([]);
    emitHostEvent(host, 'agent/turn-stopping', { agent: { id: 's1' }, turn: 1, signal: new AbortController().signal });
    emitHostEvent(host, 'agent/disposed', { agent: { id: 's1' } });
    await sleep(400);
    expect(subjects(root)).toEqual(['deck: init', 'agent: Перепиши слайд 7 короче']);
  });

  it('turn-stopping and status(false) are fire-and-forget and in-flight deduplicated; flushSession returns the same promise while running', async () => {
    const deckId = 'agent-idem';
    const root = writeMiniDeck(tempRoot, deckId);
    await openDeck(service, deckId);
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s2', userMessage('Проверь слайд'), 1));
    expectOk(await patchBullets(service, tools, deckId, 's2', 'Первый тезис (идемпотентность)'));

    const first = service.versioning.flushSession('s2');
    const second = service.versioning.flushSession('s2');
    expect(second).toBe(first);
    // Event handlers return synchronously (undefined) and never hand a promise to the serial turn-stopping hook.
    expect(service.versioning.onTurnStopping({ agent: { id: 's2' }, turn: 1, signal: new AbortController().signal })).toBeUndefined();
    expect(service.versioning.onSessionStatus('s2', false)).toBeUndefined();
    expect(service.versioning.onAgentDisposed({ agent: { id: 's2' } })).toBeUndefined();

    const results = await first;
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ committed: true, subject: 'agent: Проверь слайд' });
    // No duplicate from the concurrent turn-stopping/status/disposed signals.
    await sleep(500);
    expect(subjects(root)).toEqual(['deck: init', 'agent: Проверь слайд']);
    expect(await service.versioning.flushSession('s2')).toEqual([]);
  });

  it('agent/turn-stopping alone flushes the turn; a later api-session/status(false) adds no duplicate', async () => {
    const deckId = 'agent-turn-stopping';
    const root = writeMiniDeck(tempRoot, deckId);
    await openDeck(service, deckId);
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s7', userMessage('Ранний конец хода'), 1));
    expectOk(await patchBullets(service, tools, deckId, 's7', 'Первый тезис (turn-stopping)'));
    // The serial turn-stopping hook calls the listener synchronously; the listener itself only schedules the flush.
    emitHostEvent(host, 'agent/turn-stopping', { agent: { id: 's7' }, turn: 1, signal: new AbortController().signal });
    await waitFor(() => subjects(root).includes('agent: Ранний конец хода'), 'turn-stopping commit', 40_000);
    expect(subjects(root)).toEqual(['deck: init', 'agent: Ранний конец хода']);
    // The regular status(false) that follows sees no pending mutations and creates nothing.
    emitHostEvent(host, 'api-session/status', 's7', false);
    await sleep(500);
    expect(subjects(root)).toEqual(['deck: init', 'agent: Ранний конец хода']);
  });

  it('a failed tool does not mark the deck; read-only tools do not mark it either', async () => {
    const deckId = 'agent-errors';
    const root = writeMiniDeck(tempRoot, deckId);
    await openDeck(service, deckId);
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s3', userMessage('Сделай что-то'), 1));
    const bad = await runTool(tools, 'slide_patch', { deckId, slideId: 'no-such-slide', ops: [{ op: 'setFrontMatter', key: 'title', value: 'x' }] }, 's3');
    expect(bad.ok).toBe(false);
    const badType = await runTool(tools, 'slide_patch', { deckId, slideId: 'bullets', ops: 'not-an-array' }, 's3');
    expect(badType.ok).toBe(false);
    // Read-only tools succeed but must not accumulate a mutation.
    expect((await runTool(tools, 'slide_read', { deckId, slideId: 'bullets' }, 's3')).ok).toBe(true);
    expect((await runTool(tools, 'deck_manifest', { deckId }, 's3')).ok).toBe(true);
    emitHostEvent(host, 'api-session/status', 's3', false);
    await sleep(500);
    expect(subjects(root)).toEqual(['deck: init']);
    expect(await service.versioning.flushSession('s3')).toEqual([]);
  });

  it('selection messages never become the task; a real user message wins; without one the fallback is «agent: правки агента»', async () => {
    // a) selection-only turn + valid mutation → fallback
    const fallbackDeck = 'agent-fallback';
    const fallbackRoot = writeMiniDeck(tempRoot, fallbackDeck);
    await openDeck(service, fallbackDeck);
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s4', userMessage('User selected elements in Presentation Studio — deck "x"', { selection: true }), 1));
    expectOk(await patchBullets(service, tools, fallbackDeck, 's4', 'Первый тезис (fallback)'));
    emitHostEvent(host, 'api-session/status', 's4', false);
    await waitFor(() => subjects(fallbackRoot).includes('agent: правки агента'), 'fallback agent commit', 40_000);
    expect(subjects(fallbackRoot)).toEqual(['deck: init', 'agent: правки агента']);

    // b) selection message first, then the real user message of the same turn → the real text is the description
    const realDeck = 'agent-selection-then-user';
    const realRoot = writeMiniDeck(tempRoot, realDeck);
    await openDeck(service, realDeck);
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s5', userMessage('User selected elements in Presentation Studio', { selection: true }), 1));
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s5', userMessage('Сократи вступление'), 1));
    // A second non-selection message of the same turn must not override the first one.
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s5', userMessage('Второе сообщение того же хода'), 1));
    expectOk(await patchBullets(service, tools, realDeck, 's5', 'Первый тезис (real msg)'));
    emitHostEvent(host, 'api-session/status', 's5', false);
    await waitFor(() => subjects(realRoot).includes('agent: Сократи вступление'), 'agent commit uses the first real user message', 40_000);
    expect(subjects(realRoot)).toEqual(['deck: init', 'agent: Сократи вступление']);
  });

  it('normalises a long multiline description and truncates it to ≤ 72 characters with an ellipsis', async () => {
    const deckId = 'agent-long';
    const root = writeMiniDeck(tempRoot, deckId);
    await openDeck(service, deckId);
    const longText =
      '  Перепиши   слайд 7\nкороче, пожалуйста, и добавь пример кода на Python\nс комментариями и выводами, а также проверь орфографию  ';
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('s6', userMessage(longText), 3));
    expectOk(await patchBullets(service, tools, deckId, 's6', 'Первый тезис (long)'));
    emitHostEvent(host, 'api-session/status', 's6', false);
    await waitFor(() => subjects(root).some((subject) => subject.startsWith('agent: Перепиши слайд 7')), 'truncated agent commit', 40_000);
    const subject = subjects(root)[1] ?? '';
    const description = subject.slice('agent: '.length);
    const normalized = longText.replace(/\s+/g, ' ').trim();
    const expected = `${Array.from(normalized).slice(0, 71).join('').trimEnd()}…`;
    expect(subject).toBe(`agent: ${expected}`);
    expect(description.endsWith('…')).toBe(true);
    expect(Array.from(description).length).toBeLessThanOrEqual(72);
    expect(description).not.toMatch(/[\r\n]/);
    expect(description).not.toMatch(/ {2}/);
  });

  it('flushes pending agent mutations to every touched deck and keeps two sessions separate', async () => {
    const multiA = 'agent-multi-a';
    const multiB = 'agent-multi-b';
    const rootA = writeMiniDeck(tempRoot, multiA);
    const rootB = writeMiniDeck(tempRoot, multiB);
    await openDeck(service, multiA);
    await openDeck(service, multiB);
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('sm', userMessage('Правки в двух деках'), 1));
    expectOk(await patchBullets(service, tools, multiA, 'sm', 'A (multi)'));
    expectOk(await patchBullets(service, tools, multiB, 'sm', 'B (multi)'));
    emitHostEvent(host, 'api-session/status', 'sm', false);
    await waitFor(
      () => subjects(rootA).includes('agent: Правки в двух деках') && subjects(rootB).includes('agent: Правки в двух деках'),
      'one agent commit per touched deck',
      50_000,
    );
    expect(subjects(rootA)).toEqual(['deck: init', 'agent: Правки в двух деках']);
    expect(subjects(rootB)).toEqual(['deck: init', 'agent: Правки в двух деках']);

    const sessA = 'agent-sess-a';
    const sessB = 'agent-sess-b';
    const rootSessA = writeMiniDeck(tempRoot, sessA);
    const rootSessB = writeMiniDeck(tempRoot, sessB);
    await openDeck(service, sessA);
    await openDeck(service, sessB);
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('sa', userMessage('Задача сессии A'), 1));
    emitHostEvent(host, 'agent/inbox/claimed', claimedPayload('sb', userMessage('Задача сессии B'), 1));
    expectOk(await patchBullets(service, tools, sessA, 'sa', 'A (session)'));
    expectOk(await patchBullets(service, tools, sessB, 'sb', 'B (session)'));
    // Session A ends: only its deck is committed, with its own description.
    emitHostEvent(host, 'api-session/status', 'sa', false);
    await waitFor(() => subjects(rootSessA).includes('agent: Задача сессии A'), 'session A commit', 40_000);
    expect(subjects(rootSessA)).toEqual(['deck: init', 'agent: Задача сессии A']);
    await sleep(400);
    expect(subjects(rootSessB)).toEqual(['deck: init']);
    // Session B ends later: its own description is still remembered.
    emitHostEvent(host, 'agent/disposed', { agent: { id: 'sb' } });
    await waitFor(() => subjects(rootSessB).includes('agent: Задача сессии B'), 'session B commit', 40_000);
    expect(subjects(rootSessB)).toEqual(['deck: init', 'agent: Задача сессии B']);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Manual pending vs. agent start (status true)                            */
/* -------------------------------------------------------------------------- */

describe('api-session/status(true) flushes the pending manual timer before the agent edits (D5)', () => {
  it('pending manual edit → status(true) → agent tool edit → status(false): manual: first, agent: second', async () => {
    const svc = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: 80 });
    try {
      svc.versioning.enable();
      const deckId = 'manual-before-agent';
      const root = writeMiniDeck(tempRoot, deckId);
      await openDeck(svc, deckId);
      expectOk(await manualPut(svc, deckId, 'bullets', 'Первый тезис', 'Первый тезис (ручная до агента)'));
      svc.versioning.onUserMessage(claimedPayload('sx', userMessage('Правки агента после ручных'), 1));
      // The agent starts: pending manual timer is flushed as manual: before any agent edit is queued.
      svc.versioning.onSessionStatus('sx', true);
      const tm = toolMap(svc);
      expectOk(await patchBullets(svc, tm, deckId, 'sx', 'Первый тезис (агент после ручной)'));
      svc.versioning.onSessionStatus('sx', false);
      await waitFor(() => subjects(root).length === 3, 'manual then agent commit', 60_000);
      expect(subjects(root)).toEqual(['deck: init', 'manual: 02-bullets', 'agent: Правки агента после ручных']);
      expect(statusPorcelain(root)).toBe('');
      // The manual timer is gone (flushed); no extra commit appears after the debounce would have fired.
      await sleep(300);
      expect(subjects(root)).toHaveLength(3);
    } finally {
      await svc.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Export commit (D7; criterion 8)                                         */
/* -------------------------------------------------------------------------- */

describe('export: one commit export: <targets> with pending sources + thumbnails + export/ (T5.1 criterion 8)', () => {
  it('manual pending edit + prs_export_run [html,pdf] → only export: html,pdf; includes slide, thumbnails, export/; no extra manual/agent commit', async () => {
    const svc = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: 80 });
    try {
      svc.versioning.enable();
      const deckId = 'export-both';
      const root = writeMiniDeck(tempRoot, deckId);
      await openDeck(svc, deckId);
      expectOk(await manualPut(svc, deckId, 'bullets', 'Первый тезис', 'Первый тезис (перед экспортом)'));
      const exported = await ui(svc, 'prs_export_run', { deckId, targets: ['html', 'pdf'] });
      expectOk(exported);
      expect(subjects(root)).toEqual(['deck: init', 'export: html,pdf']);
      const commit = logEntries(root)[1];
      if (commit === undefined) throw new Error('export commit not found');
      const files = logFiles(root, commit.sha);
      expect(files).toContain('slides/02-bullets.html');
      expect(files.some((file) => file.startsWith('thumbnails/'))).toBe(true);
      expect(files.some((file) => file.startsWith('export/'))).toBe(true);
      expect(files.some((file) => file.endsWith('.pdf'))).toBe(true);
      expect(files.some((file) => file.endsWith('.html') && file.startsWith('export/'))).toBe(true);
      expect(files.some((file) => file.startsWith('build/') || file === 'deck.json' || file.endsWith('.tmp'))).toBe(false);
      expect(statusPorcelain(root)).toBe('');
      expect(svc.getState().git.lastCommit).toMatchObject({ deckId, sha: commit.sha, subject: 'export: html,pdf' });
      // The pending manual timer was cancelled by the successful export commit: no manual: duplicate.
      await sleep(600);
      expect(subjects(root)).toEqual(['deck: init', 'export: html,pdf']);
    } finally {
      await svc.close();
    }
  });

  it('agent tool export_run [html] commits pending sources as export: html; the end-of-turn agent flush adds no duplicate', async () => {
    const svc = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: 80 });
    try {
      svc.versioning.enable();
      const deckId = 'export-html-agent';
      const root = writeMiniDeck(tempRoot, deckId);
      await openDeck(svc, deckId);
      const tm = toolMap(svc);
      svc.versioning.onUserMessage(claimedPayload('se', userMessage('Агентская правка перед экспортом'), 1));
      expectOk(await patchBullets(svc, tm, deckId, 'se', 'Первый тезис (агент + экспорт)'));
      const exported = await runTool(tm, 'export_run', { deckId, targets: ['html'] }, 'se');
      expectOk(exported);
      expect(subjects(root)).toEqual(['deck: init', 'export: html']);
      const files = logFiles(root, logEntries(root)[1]?.sha ?? 'HEAD');
      expect(files).toContain('slides/02-bullets.html');
      expect(files.some((file) => file.startsWith('export/') && file.endsWith('.html'))).toBe(true);
      expect(files.some((file) => file.startsWith('thumbnails/'))).toBe(true);
      // End of turn: flushSession sees a clean source and creates no `agent:` duplicate.
      const results = await svc.versioning.flushSession('se');
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ committed: false, reason: 'clean' });
      await sleep(500);
      expect(subjects(root)).toEqual(['deck: init', 'export: html']);
      expect(statusPorcelain(root)).toBe('');
    } finally {
      await svc.close();
    }
  });

  it('a failed export creates NO commit and leaves the pending source change uncommitted', async () => {
    const svc = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: 80 });
    try {
      svc.versioning.enable();
      const deckId = 'export-fail';
      const root = writeMiniDeck(tempRoot, deckId);
      await openDeck(svc, deckId);
      // Break the deck YAML: the export's build cannot read the deck, so exportRun fails before any commit.
      writeFileSync(join(root, 'deck.yaml'), 'format: 1\nid: [broken yaml\n', 'utf8');
      const failed = await ui(svc, 'prs_export_run', { deckId, targets: ['html'] });
      expect(failed.ok).toBe(false);
      expect(subjects(root)).toEqual(['deck: init']);
      expect(existsSync(join(root, 'export'))).toBe(false);
      expect(statusPorcelain(root)).toContain('deck.yaml');
      expect(svc.getState().git.lastCommit?.subject).toBe('deck: init');
    } finally {
      await svc.close();
    }
  });

  it('without enable() (old-service behaviour) exportRun makes no git commit and openDeck does not even initialise .git', async () => {
    const svc = makeService(tempRoot);
    try {
      const deckId = 'export-disabled';
      const root = writeMiniDeck(tempRoot, deckId);
      const opened = await ui(svc, 'prs_deck_open', { deckId });
      expectOk(opened);
      expect(existsSync(join(root, '.git'))).toBe(false);
      expect(svc.versioning.enabled).toBe(false);
      const exported = await ui(svc, 'prs_export_run', { deckId, targets: ['html'] });
      expectOk(exported);
      expect(existsSync(join(root, 'export'))).toBe(true);
      expect(existsSync(join(root, '.git'))).toBe(false);
      expect(svc.getState().git).toEqual({ available: null, error: null, lastCommit: null, externalChange: null });
    } finally {
      await svc.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Degradation: missing git / broken .git                                  */
/* -------------------------------------------------------------------------- */

describe('explicit degradation without git / with a broken .git (T5.1 criteria 5, 10; D10)', () => {
  it('missing git: deck opens and edits, state.git.available=false with E411, manual/agent flushes return E411 and create no .git, no throw', async () => {
    const svc = makeService(tempRoot, { gitExecutable: MISSING_GIT, manualDebounceMs: 50, externalQuietMs: 80 });
    try {
      svc.versioning.enable();
      const deckId = 'nogit-deck';
      const root = writeMiniDeck(tempRoot, deckId);
      expectOk(await ui(svc, 'prs_deck_open', { deckId }));
      expect(existsSync(join(root, '.git'))).toBe(false);
      let state = svc.getState();
      expect(state.git.available).toBe(false);
      expect(state.git.error).toContain('E411');
      expect(state.git.lastCommit).toBeNull();

      // Manual edit still writes the slide; the timer fires, git is unavailable → explicit failed result, no .git.
      expectOk(await manualPut(svc, deckId, 'bullets', 'Первый тезис', 'Первый тезис (без git)'));
      const manual = await svc.versioning.flushManual(deckId);
      expect(manual).toMatchObject({ committed: false, reason: 'unavailable', error: { code: 'E411' } });
      expect(manual.durationMs).toEqual(expect.any(Number));
      expect(existsSync(join(root, '.git'))).toBe(false);
      expect(readFileSync(join(root, 'slides', '02-bullets.html'), 'utf8')).toContain('Первый тезис (без git)');
      state = svc.getState();
      expect(state.git.available).toBe(false);
      expect(state.git.error).toContain('E411');

      // Agent tools work without git; end-of-turn flush fails gracefully to E411 (no throw, no unhandled rejection).
      const tm = toolMap(svc);
      svc.versioning.onUserMessage(claimedPayload('sn', userMessage('Правка без git'), 1));
      expectOk(await patchBullets(svc, tm, deckId, 'sn', 'Первый тезис (агент без git)'));
      const results = await svc.versioning.flushSession('sn');
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ committed: false, reason: 'unavailable', error: { code: 'E411' } });
      expect(existsSync(join(root, '.git'))).toBe(false);
      expect(svc.getState().git.lastCommit).toBeNull();
    } finally {
      await svc.close();
    }
  });

  it('a broken .git opens the deck, reports available=true with an E412 state error, keeps .git untouched and never re-initialises it', async () => {
    const svc = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: 80 });
    try {
      svc.versioning.enable();
      const deckId = 'broken-git';
      const root = writeMiniDeck(tempRoot, deckId);
      mkdirSync(join(root, '.git'));
      expectOk(await ui(svc, 'prs_deck_open', { deckId }));
      const state = svc.getState();
      expect(state.git.available).toBe(true);
      expect(state.git.error).toContain('E412');
      expect(existsSync(join(root, '.gitignore'))).toBe(false);
      expect(existsSync(join(root, '.git', 'HEAD'))).toBe(false);

      // The deck still edits; flushing reports E412 and does not "repair" the repository.
      expectOk(await manualPut(svc, deckId, 'bullets', 'Первый тезис', 'Первый тезис (сломанный git)'));
      const flushed = await svc.versioning.flushManual(deckId);
      expect(flushed).toMatchObject({ committed: false, reason: 'failed', error: { code: 'E412' } });
      expect(existsSync(join(root, '.gitignore'))).toBe(false);
      expect(existsSync(join(root, '.git', 'HEAD'))).toBe(false);
      expect(svc.getState().git.error).toContain('E412');
    } finally {
      await svc.close();
    }
  });
});
