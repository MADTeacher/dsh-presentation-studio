/**
 * T5.2 — golden tests of the History layer (criterion 7):
 *  (a) host: a scripted temp history `deck: created` → `manual: 01-bullets` →
 *      `agent: …` → `export: html,pdf` → `external: …` → `restore: …` on a REAL
 *      git repo: the exact `prs_history_list` (subjects/sources/shas/parents/
 *      cover URLs; only the author date is normalized to <DATE>) and the exact
 *      unified diffs of `prs_history_show` for the agent commit and for the
 *      restore commit (only the `index <old>..<new>` line is normalized);
 *  (b) VM: exact inline expectations for the pure helpers of `42-history.js`
 *      (`prsHistorySourceOf`, `prsHistorySourceLabelKey`, `prsHistoryDiffRows`,
 *      `prsHistoryShortDate`, `prsHistoryFilesSummary`, `prsHistoryFileLabel`,
 *      `prsHistoryValidateVariantName`, `prsHistoryPickDefaultSlide`).
 *
 * No snapshot files: every expectation is inline and exact.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService } from '@madteacher/dsh-presentation-studio/host';
import type { HistoryListResult, HistoryRestoreResult, HistoryShowResult } from '@madteacher/dsh-presentation-studio/host';

import { REPO_ROOT, cleanupTempRoots, makeTempRoot, seedHistoryLight, ui, type HistoryEnvelope } from './helpers';

// T5.6: budget 120 s → 240 s. With the fast-import light seed the slowest test
// here measured 98.2 s under two parallel full verify runs (82 % of the old
// budget; the baseline seed exceeded 120 s); 240 s keeps ≥ 2× headroom.
vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

function okOf<T>(env: HistoryEnvelope, label = ''): T {
  if (!env.ok) throw new Error(`${label}: expected ok, got ${env.error.code}: ${env.error.message}`);
  return env as unknown as T;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$/;

let root = '';
let service: DeckService;

beforeAll(() => {
  root = makeTempRoot('prs-history-golden-');
  service = new DeckService({ decksRoot: root });
});

afterAll(async () => {
  await service.close();
  cleanupTempRoots();
});

/* -------------------------------------------------------------------------- */
/* (a) host golden scenario                                                    */
/* -------------------------------------------------------------------------- */

describe('T5.2 host golden — scripted temp history on a real git repo', () => {
  it('prs_history_list is exactly the scripted six commits after the restore: (subject, source, sha, shortSha, parents, cover URL)', async () => {
    const seed = await seedHistoryLight(root, 'golden-deck');
    const deckId = seed.deckId;
    const restored = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }), 'restore');
    expect(restored.created).toBe(true);
    const restoreSha = restored.commit.sha;
    const restoreShort = restored.commit.shortSha;
    expect(restoreSha).toMatch(/^[0-9a-f]{40}$/);

    const raw = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'list');
    const normalized = {
      deckId: raw.deckId,
      currentBranch: raw.currentBranch,
      head: raw.head,
      hasMore: raw.hasMore,
      commits: raw.commits.map((commit) => ({
        sha: commit.sha,
        shortSha: commit.shortSha,
        subject: commit.subject,
        body: commit.body,
        author: commit.author,
        date: commit.date.replace(ISO_RE, '<DATE>'),
        parents: commit.parents,
        source: commit.source,
        thumbUrl: commit.thumbUrl,
      })),
    };
    const cover = (sha: string, shortSha: string): string => `/presentation-studio/history/golden-deck/thumb/01.png?ref=${sha}&v=${shortSha}`;
    const expected = {
      deckId: 'golden-deck',
      currentBranch: 'main',
      head: restoreSha,
      hasMore: false,
      commits: [
        {
          sha: restoreSha,
          shortSha: restoreShort,
          subject: `restore: ${seed.commits.manual.shortSha} manual: 01-bullets`,
          body: '',
          author: 'Presentation Studio',
          date: '<DATE>',
          parents: [seed.commits.external.sha],
          source: 'restore',
          thumbUrl: cover(restoreSha, restoreShort),
        },
        {
          sha: seed.commits.external.sha,
          shortSha: seed.commits.external.shortSha,
          subject: 'external: 03-free',
          body: '',
          author: 'Presentation Studio',
          date: '<DATE>',
          parents: [seed.commits.export.sha],
          source: 'external',
          thumbUrl: cover(seed.commits.external.sha, seed.commits.external.shortSha),
        },
        {
          sha: seed.commits.export.sha,
          shortSha: seed.commits.export.shortSha,
          subject: 'export: html,pdf',
          body: '',
          author: 'Presentation Studio',
          date: '<DATE>',
          parents: [seed.commits.agent.sha],
          source: 'export',
          thumbUrl: cover(seed.commits.export.sha, seed.commits.export.shortSha),
        },
        {
          sha: seed.commits.agent.sha,
          shortSha: seed.commits.agent.shortSha,
          subject: 'agent: add scaling comparison',
          body: '',
          author: 'Presentation Studio',
          date: '<DATE>',
          parents: [seed.commits.manual.sha],
          source: 'agent',
          thumbUrl: cover(seed.commits.agent.sha, seed.commits.agent.shortSha),
        },
        {
          sha: seed.commits.manual.sha,
          shortSha: seed.commits.manual.shortSha,
          subject: 'manual: 01-bullets',
          body: '',
          author: 'Presentation Studio',
          date: '<DATE>',
          parents: [seed.commits.deck.sha],
          source: 'manual',
          thumbUrl: cover(seed.commits.manual.sha, seed.commits.manual.shortSha),
        },
        {
          sha: seed.commits.deck.sha,
          shortSha: seed.commits.deck.shortSha,
          subject: 'deck: created',
          body: '',
          author: 'Presentation Studio',
          date: '<DATE>',
          parents: [],
          source: 'deck',
          thumbUrl: cover(seed.commits.deck.sha, seed.commits.deck.shortSha),
        },
      ],
    };
    expect(normalized).toEqual(expected);
    // The raw date is a real ISO 8601 author date.
    for (const commit of raw.commits) expect(commit.date).toMatch(ISO_RE);

    // hasMore: limit 5 → 6 commits exist; limit 6 → no more.
    const five = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId, limit: 5 }), 'limit 5');
    expect(five.hasMore).toBe(true);
    expect(five.commits).toHaveLength(5);
    const six = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId, limit: 6 }), 'limit 6');
    expect(six.hasMore).toBe(false);
    expect(six.commits).toHaveLength(6);
  });

  it('prs_history_show of the agent commit: exact changed files, changed slide and unified diff of 01-bullets', async () => {
    const seed = await seedHistoryLight(root, 'golden-diff-deck');
    const deckId = seed.deckId;
    const show = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId, commit: seed.commits.agent.sha, slideId: 'why-algorithms' }),
      'show',
    );
    expect(show.commit).toEqual({
      sha: seed.commits.agent.sha,
      shortSha: seed.commits.agent.shortSha,
      subject: 'agent: add scaling comparison',
      body: '',
      author: 'Presentation Studio',
      date: expect.stringMatching(ISO_RE),
      parents: [seed.commits.manual.sha],
      source: 'agent',
      thumbUrl: `/presentation-studio/history/golden-diff-deck/thumb/01.png?ref=${seed.commits.agent.sha}&v=${seed.commits.agent.shortSha}`,
      service: false,
      kind: 'source',
      changed: [{ path: 'slides/01-bullets.html', status: 'M', area: 'slide' }],
      changedSlides: [
        {
          slideId: 'why-algorithms',
          file: 'slides/01-bullets.html',
          status: 'M',
          title: 'Why algorithms matter',
          thumbBeforeUrl: `/presentation-studio/history/golden-diff-deck/thumb/01.png?ref=${seed.commits.manual.sha}`,
          thumbAfterUrl: `/presentation-studio/history/golden-diff-deck/thumb/01.png?ref=${seed.commits.agent.sha}`,
        },
      ],
      changedSlidesTruncated: false,
      changedSlidesTotal: 1,
    });
    expect(show.slide).not.toBeNull();
    expect(show.slide?.file).toBe('slides/01-bullets.html');
    expect(show.slide?.slideId).toBe('why-algorithms');
    expect(show.slide?.status).toBe('M');
    expect(show.slide?.truncated).toBe(false);
    const normalized = String(show.slide?.diff).replace(/^index [0-9a-f]+\.\.[0-9a-f]+/m, 'index <OLD>..<NEW>');
    const expectedDiff = [
      'diff --git a/slides/01-bullets.html b/slides/01-bullets.html',
      'index <OLD>..<NEW> 100644',
      '--- a/slides/01-bullets.html',
      '+++ b/slides/01-bullets.html',
      '@@ -13,5 +13,5 @@ notes: |',
      '   <li data-id="b2">Correctness always matters more than cleverness — and so does clarity</li>',
      '   <li data-id="b3">Running time grows with the input size $n$</li>',
      '   <li data-id="b4">We compare growth rates and ignore constant factors</li>',
      '-  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling</li>',
      '+  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling, while $O(n^2)$ grows much faster</li>',
      ' </ul>',
      '',
    ].join('\n');
    expect(normalized).toBe(expectedDiff);
  });

  it('prs_history_show of the restore: commit: exact reverse diff of the restored slide; the history shows `restore:` on top', async () => {
    const seed = await seedHistoryLight(root, 'golden-restore-deck');
    const deckId = seed.deckId;
    const restored = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }), 'restore');
    expect(restored.created).toBe(true);
    const restoreSha = restored.commit.sha;
    const show = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId, commit: restoreSha, slideId: 'why-algorithms' }),
      'show restore',
    );
    expect(show.commit.subject).toBe(`restore: ${seed.commits.manual.shortSha} manual: 01-bullets`);
    expect(show.commit.source).toBe('restore');
    expect(show.commit.parents).toEqual([seed.commits.external.sha]);
    expect(show.commit.changedSlides).toEqual([
      {
        slideId: 'why-algorithms',
        file: 'slides/01-bullets.html',
        status: 'M',
        title: 'Why algorithms matter',
        thumbBeforeUrl: `/presentation-studio/history/golden-restore-deck/thumb/01.png?ref=${seed.commits.external.sha}`,
        thumbAfterUrl: `/presentation-studio/history/golden-restore-deck/thumb/01.png?ref=${restoreSha}`,
      },
      {
        slideId: 'analysis-toolkit',
        file: 'slides/03-free.html',
        status: 'M',
        title: 'Algorithm analysis toolkit',
        thumbBeforeUrl: `/presentation-studio/history/golden-restore-deck/thumb/03.png?ref=${seed.commits.external.sha}`,
        thumbAfterUrl: `/presentation-studio/history/golden-restore-deck/thumb/03.png?ref=${restoreSha}`,
      },
    ]);
    const normalized = String(show.slide?.diff).replace(/^index [0-9a-f]+\.\.[0-9a-f]+/m, 'index <OLD>..<NEW>');
    const expectedDiff = [
      'diff --git a/slides/01-bullets.html b/slides/01-bullets.html',
      'index <OLD>..<NEW> 100644',
      '--- a/slides/01-bullets.html',
      '+++ b/slides/01-bullets.html',
      '@@ -13,5 +13,5 @@ notes: |',
      '   <li data-id="b2">Correctness always matters more than cleverness — and so does clarity</li>',
      '   <li data-id="b3">Running time grows with the input size $n$</li>',
      '   <li data-id="b4">We compare growth rates and ignore constant factors</li>',
      '-  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling, while $O(n^2)$ grows much faster</li>',
      '+  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling</li>',
      ' </ul>',
      '',
    ].join('\n');
    expect(normalized).toBe(expectedDiff);
  });
});

/* -------------------------------------------------------------------------- */
/* (b) VM: pure client helpers                                                 */
/* -------------------------------------------------------------------------- */

interface HistoryVmApi {
  DICT: { ru: Record<string, string>; en: Record<string, string> };
  prsCreateTranslator: (locale: unknown) => (key: string, ...args: unknown[]) => string;
  prsHistorySourceOf: (subject: unknown) => string;
  prsHistorySourceLabelKey: (source: unknown) => string;
  prsHistoryStatusKey: (status: unknown) => string;
  prsHistoryStatusLabelKey: (status: unknown) => string;
  prsHistoryDiffRows: (diff: unknown) => { kind: string; text: string }[];
  prsHistoryShortDate: (iso: unknown, locale?: unknown) => string;
  prsHistoryFilesSummary: (files: unknown, t: unknown) => string;
  prsHistoryFileLabel: (path: unknown) => string;
  prsHistoryValidateVariantName: (name: unknown) => boolean;
  prsHistoryPickDefaultSlide: (changedSlides: unknown) => string | null;
  prsHistoryBusyLabelKey: (action: unknown) => string;
}

function loadHistoryVm(): HistoryVmApi {
  const parts = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts');
  const prelude = readFileSync(join(parts, '00-prelude.js'), 'utf8');
  const history = readFileSync(join(parts, '42-history.js'), 'utf8');
  const sandbox: Record<string, unknown> = { console: { log() {}, warn() {}, error() {} } };
  const source =
    prelude +
    '\n' +
    history +
    '\nglobalThis.__prsHistoryVm = { DICT: DICT, prsCreateTranslator: prsCreateTranslator, prsHistorySourceOf: prsHistorySourceOf, prsHistorySourceLabelKey: prsHistorySourceLabelKey, prsHistoryStatusKey: prsHistoryStatusKey, prsHistoryStatusLabelKey: prsHistoryStatusLabelKey, prsHistoryDiffRows: prsHistoryDiffRows, prsHistoryShortDate: prsHistoryShortDate, prsHistoryFilesSummary: prsHistoryFilesSummary, prsHistoryFileLabel: prsHistoryFileLabel, prsHistoryValidateVariantName: prsHistoryValidateVariantName, prsHistoryPickDefaultSlide: prsHistoryPickDefaultSlide, prsHistoryBusyLabelKey: prsHistoryBusyLabelKey };\n';
  runInNewContext(source, sandbox, { filename: 'history-golden-vm.js' });
  return sandbox['__prsHistoryVm'] as HistoryVmApi;
}

const vmApi = loadHistoryVm();
const tRu = vmApi.prsCreateTranslator({ getLocale: () => ({ active: 'ru' }), bind: () => null });
const tEn = vmApi.prsCreateTranslator({ getLocale: () => ({ active: 'en' }), bind: () => null });

describe('T5.2 VM golden — pure helpers of 42-history.js', () => {
  it('prsHistorySourceOf: subject prefix → source (agent|manual|export|external|restore|deck), anything else → other', () => {
    const cases: [unknown, string][] = [
      ['agent: add scaling comparison', 'agent'],
      ['manual: 01-bullets', 'manual'],
      ['export: html,pdf', 'export'],
      ['external: 03-free', 'external'],
      ['restore: 25dc54c manual: 01-bullets', 'restore'],
      ['deck: created', 'deck'],
      ['deck: init', 'deck'],
      ['agent:no-space', 'agent'],
      ['other: something', 'other'],
      ['Agent: capitalised', 'other'],
      ['agent', 'other'],
      ['', 'other'],
      [null, 'other'],
      [undefined, 'other'],
      [42, 'other'],
    ];
    for (const [subject, source] of cases) expect(vmApi.prsHistorySourceOf(subject), String(subject)).toBe(source);
  });

  it('prsHistorySourceLabelKey / prsHistoryStatusKey / prsHistoryStatusLabelKey / prsHistoryBusyLabelKey map to real DICT keys', () => {
    expect(vmApi.prsHistorySourceLabelKey('agent')).toBe('historySourceAgent');
    expect(vmApi.prsHistorySourceLabelKey('manual')).toBe('historySourceManual');
    expect(vmApi.prsHistorySourceLabelKey('export')).toBe('historySourceExport');
    expect(vmApi.prsHistorySourceLabelKey('external')).toBe('historySourceExternal');
    expect(vmApi.prsHistorySourceLabelKey('restore')).toBe('historySourceRestore');
    expect(vmApi.prsHistorySourceLabelKey('deck')).toBe('historySourceDeck');
    expect(vmApi.prsHistorySourceLabelKey('other')).toBe('historySourceOther');
    expect(vmApi.prsHistorySourceLabelKey('???')).toBe('historySourceOther');
    expect(vmApi.prsHistoryStatusKey('A')).toBe('historyStatusA');
    expect(vmApi.prsHistoryStatusKey('M')).toBe('historyStatusM');
    expect(vmApi.prsHistoryStatusKey('D')).toBe('historyStatusD');
    expect(vmApi.prsHistoryStatusLabelKey('A')).toBe('historyStatusAdded');
    expect(vmApi.prsHistoryStatusLabelKey('M')).toBe('historyStatusModified');
    expect(vmApi.prsHistoryStatusLabelKey('D')).toBe('historyStatusDeleted');
    expect(vmApi.prsHistoryBusyLabelKey('restore')).toBe('gitBusyRestore');
    expect(vmApi.prsHistoryBusyLabelKey('switch')).toBe('gitBusySwitch');
    expect(vmApi.prsHistoryBusyLabelKey('create')).toBe('gitBusyCreate');
    for (const key of ['historySourceAgent', 'historySourceManual', 'historySourceExport', 'historySourceExternal', 'historySourceRestore', 'historySourceDeck', 'historySourceOther', 'historyStatusA', 'historyStatusM', 'historyStatusD', 'historyStatusAdded', 'historyStatusModified', 'historyStatusDeleted', 'gitBusyRestore', 'gitBusySwitch', 'gitBusyCreate']) {
      expect(vmApi.DICT.ru[key], `ru.${key}`).toBeTypeOf('string');
      expect(vmApi.DICT.en[key], `en.${key}`).toBeTypeOf('string');
    }
    expect(tRu('historySourceManual')).toBe('Вручную');
    expect(tEn('historySourceManual')).toBe('Manual');
  });

  it('prsHistoryDiffRows: exact add/del/ctx/hunk/meta classification and raw line texts (no newlines; empty line → ctx "")', () => {
    const diff = [
      'diff --git a/slides/01-bullets.html b/slides/01-bullets.html',
      'index 1111111..2222222 100644',
      '--- a/slides/01-bullets.html',
      '+++ b/slides/01-bullets.html',
      '@@ -13,5 +13,5 @@',
      '   <li data-id="b2">same</li>',
      '-  <li data-id="b5">old</li>',
      '+  <li data-id="b5">new</li>',
      '',
      '+added after an empty line',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    expect(vmApi.prsHistoryDiffRows(diff)).toEqual([
      { kind: 'meta', text: 'diff --git a/slides/01-bullets.html b/slides/01-bullets.html' },
      { kind: 'meta', text: 'index 1111111..2222222 100644' },
      { kind: 'meta', text: '--- a/slides/01-bullets.html' },
      { kind: 'meta', text: '+++ b/slides/01-bullets.html' },
      { kind: 'hunk', text: '@@ -13,5 +13,5 @@' },
      { kind: 'ctx', text: '   <li data-id="b2">same</li>' },
      { kind: 'del', text: '-  <li data-id="b5">old</li>' },
      { kind: 'add', text: '+  <li data-id="b5">new</li>' },
      { kind: 'ctx', text: '' },
      { kind: 'add', text: '+added after an empty line' },
      { kind: 'meta', text: '\\ No newline at end of file' },
    ]);
    // More meta prefixes and CRLF normalisation.
    const meta = ['new file mode 100644', 'deleted file mode 100644', 'similarity index 100%', 'rename from a', 'rename to b', 'old mode 100644', 'new mode 100755'];
    expect(vmApi.prsHistoryDiffRows(meta.join('\r\n')).map((row) => row.kind)).toEqual(['meta', 'meta', 'meta', 'meta', 'meta', 'meta', 'meta']);
    expect(vmApi.prsHistoryDiffRows('+one\r\n-two\r\n three\r\n')).toEqual([
      { kind: 'add', text: '+one' },
      { kind: 'del', text: '-two' },
      { kind: 'ctx', text: ' three' },
    ]);
    // Empty diff / non-string → no rows. T5.4 MIN-7: only `--- a/…`/`+++ b/…`/`--- /dev/null`/
    // `+++ /dev/null` are file headers; a bare "+++"/"---" or a removed `--custom-prop` line
    // (`---custom-prop: …`) is ordinary content → add/del.
    expect(vmApi.prsHistoryDiffRows('')).toEqual([]);
    expect(vmApi.prsHistoryDiffRows(null)).toEqual([]);
    expect(vmApi.prsHistoryDiffRows('+++\n---')).toEqual([
      { kind: 'add', text: '+++' },
      { kind: 'del', text: '---' },
    ]);
    expect(vmApi.prsHistoryDiffRows('---custom-prop: #ff0000;\n+++custom-prop: #00ff00;')).toEqual([
      { kind: 'del', text: '---custom-prop: #ff0000;' },
      { kind: 'add', text: '+++custom-prop: #00ff00;' },
    ]);
    // The real golden diff lines map to exact kinds.
    const golden = vmApi.prsHistoryDiffRows(
      ['diff --git a/x b/x', 'index 1..2 100644', '--- a/x', '+++ b/x', '@@ -1,1 +1,1 @@', '-old', '+new'].join('\n'),
    );
    expect(golden.map((row) => row.kind)).toEqual(['meta', 'meta', 'meta', 'meta', 'hunk', 'del', 'add']);
  });

  it('prsHistoryShortDate: timezone-stable short date (ru DD.MM.YYYY HH:MM, en YYYY-MM-DD HH:MM)', () => {
    expect(vmApi.prsHistoryShortDate('2026-12-27T07:22:22+03:00', 'ru')).toBe('27.12.2026 07:22');
    expect(vmApi.prsHistoryShortDate('2026-12-27T07:22:22+03:00', 'en')).toBe('2026-12-27 07:22');
    expect(vmApi.prsHistoryShortDate('2026-01-05T23:59:59-08:00')).toBe('05.01.2026 23:59');
    expect(vmApi.prsHistoryShortDate('2026-01-05T23:59:59Z', 'en-US')).toBe('2026-01-05 23:59');
    expect(vmApi.prsHistoryShortDate('2026-01-05T23:59:59Z')).toBe('05.01.2026 23:59');
    expect(vmApi.prsHistoryShortDate('not-a-date')).toBe('not-a-date');
    expect(vmApi.prsHistoryShortDate(null)).toBe('');
    expect(vmApi.prsHistoryShortDate(undefined)).toBe('');
    expect(vmApi.DICT.ru['historyDateLocale']).toBe('ru');
    expect(vmApi.DICT.en['historyDateLocale']).toBe('en');
  });

  it('prsHistoryFileLabel / prsHistoryFilesSummary: slide labels, unique, >4 → +N, empty → localized "deck files"', () => {
    expect(vmApi.prsHistoryFileLabel('slides/03-bullets.html')).toBe('03-bullets');
    expect(vmApi.prsHistoryFileLabel('slides/100-long-slide-name.html')).toBe('100-long-slide-name');
    expect(vmApi.prsHistoryFileLabel('slides/notes.txt')).toBe('slides/notes.txt');
    expect(vmApi.prsHistoryFileLabel('deck.yaml')).toBe('deck.yaml');
    expect(vmApi.prsHistoryFileLabel(null)).toBe('');
    expect(vmApi.prsHistoryFilesSummary(['slides/03-bullets.html', 'deck.yaml'], tRu)).toBe('03-bullets, deck.yaml');
    expect(vmApi.prsHistoryFilesSummary(['slides/03-bullets.html', 'slides/03-bullets.html'], tEn)).toBe('03-bullets');
    expect(vmApi.prsHistoryFilesSummary(['slides/01-a.html', 'slides/02-b.html', 'slides/03-c.html', 'slides/04-d.html', 'slides/05-e.html'], tRu)).toBe('01-a, 02-b, 03-c +2');
    expect(vmApi.prsHistoryFilesSummary([], tRu)).toBe('файлы деки');
    expect(vmApi.prsHistoryFilesSummary([], tEn)).toBe('deck files');
    expect(vmApi.prsHistoryFilesSummary(null, tRu)).toBe('файлы деки');
    expect(vmApi.DICT.ru['historyUnknownFiles']).toBe('файлы деки');
    expect(vmApi.DICT.en['historyUnknownFiles']).toBe('deck files');
  });

  it('prsHistoryValidateVariantName mirrors the host rule: ^[a-z0-9]+(?:-[a-z0-9]+)*$, 1…32', () => {
    for (const name of ['a', 'alt', 'alt-2', 'a-b-c', 'x'.repeat(32), '0', 'v2-beta']) {
      expect(vmApi.prsHistoryValidateVariantName(name), `valid: ${name}`).toBe(true);
    }
    for (const name of ['', 'Alt', 'alt_x', 'alt x', 'a--b', '-alt', 'alt-', 'x'.repeat(33), 'кириллица', 'alt/extra', 'alt.dot', ' alt', 'alt ', 42, null, undefined, ['alt']]) {
      expect(vmApi.prsHistoryValidateVariantName(name), `invalid: ${String(name)}`).toBe(false);
    }
  });

  it('prsHistoryPickDefaultSlide: first A/M slide with an id, otherwise the first D slide with an id', () => {
    expect(
      vmApi.prsHistoryPickDefaultSlide([
        { slideId: null, status: 'M' },
        { slideId: 'deleted-one', status: 'D' },
        { slideId: 'added-one', status: 'A' },
        { slideId: 'modified-one', status: 'M' },
      ]),
    ).toBe('added-one');
    expect(vmApi.prsHistoryPickDefaultSlide([{ slideId: 'deleted-one', status: 'D' }, { slideId: '', status: 'A' }])).toBe('deleted-one');
    expect(vmApi.prsHistoryPickDefaultSlide([{ slideId: null, status: 'A' }, { slideId: '', status: 'D' }])).toBeNull();
    expect(vmApi.prsHistoryPickDefaultSlide([])).toBeNull();
    expect(vmApi.prsHistoryPickDefaultSlide(null)).toBeNull();
  });
});
