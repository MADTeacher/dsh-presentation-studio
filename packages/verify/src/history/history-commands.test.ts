/**
 * T5.2 — host golden tests of the history commands on a REAL system git CLI
 * (`prs_history_list`, `prs_history_show`, `prs_history_restore`) plus the
 * busy/gitBusy lock and the E411/E412 degradation.
 *
 * Every test uses temp copies only (`fixtures/**` is read); the seed deck and
 * the five seed commits are described in `helpers.ts`. No skips.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService, MAX_DIFF_CHARS } from '@madteacher/dsh-presentation-studio/host';
import type { CommitDetail, DeckView, HistoryListResult, HistoryRestoreResult, HistoryShowResult, SlideDiffView } from '@madteacher/dsh-presentation-studio/host';

import {
  catFile,
  cleanupTempRoots,
  commitPathsTest,
  fastImportCommits,
  git,
  gitText,
  logEntries,
  makeTempRoot,
  seedHistoryDeck,
  seedHistoryLight,
  statusPorcelain,
  ui,
  uiRaw,
  writeHistoryDeck,
  type HistoryEnvelope,
} from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let root = '';
let service: DeckService;

beforeAll(() => {
  root = makeTempRoot('prs-history-cmd-');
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

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)$/;

/* -------------------------------------------------------------------------- */
/* prs_history_list                                                            */
/* -------------------------------------------------------------------------- */

describe('prs_history_list', () => {
  it('lists the current branch newest → oldest with exact subjects/sources/shas/parents/date and cover thumbUrl', async () => {
    const seed = await seedHistoryLight(root, 'list-deck');
    const env = await ui(service, 'prs_history_list', { deckId: seed.deckId });
    const res = okOf<HistoryListResult>(env, 'list');
    expect(env).toMatchObject({ ok: true, deckId: 'list-deck' });
    expect(res.currentBranch).toBe('main');
    expect(res.head).toBe(seed.commits.external.sha);
    expect(res.hasMore).toBe(false);
    expect(res.commits.map((c) => c.subject)).toEqual([
      'external: 03-free',
      'export: html,pdf',
      'agent: add scaling comparison',
      'manual: 01-bullets',
      'deck: created',
    ]);
    expect(res.commits.map((c) => c.source)).toEqual(['external', 'export', 'agent', 'manual', 'deck']);
    expect(res.commits.map((c) => c.sha)).toEqual([
      seed.commits.external.sha,
      seed.commits.export.sha,
      seed.commits.agent.sha,
      seed.commits.manual.sha,
      seed.commits.deck.sha,
    ]);
    // Parents: every commit has exactly the previous one; the root commit has none.
    expect(res.commits.map((c) => c.parents)).toEqual([
      [seed.commits.export.sha],
      [seed.commits.agent.sha],
      [seed.commits.manual.sha],
      [seed.commits.deck.sha],
      [],
    ]);
    for (const commit of res.commits) {
      expect(commit.sha).toMatch(/^[0-9a-f]{40}$/);
      expect(commit.shortSha.length).toBeGreaterThanOrEqual(7);
      expect(commit.sha.startsWith(commit.shortSha), 'shortSha is a prefix of sha').toBe(true);
      expect(commit.author).toBe('Presentation Studio');
      expect(commit.body).toBe('');
      expect(commit.date).toMatch(ISO_RE);
      expect(commit.thumbUrl).toBe(
        `/presentation-studio/history/list-deck/thumb/01.png?ref=${commit.sha}&v=${commit.shortSha}`,
      );
    }
    // The list is exactly what `git log` says (no invented commits).
    expect(res.commits.map((c) => c.sha)).toEqual(logEntries(seed.root).map((e) => e.sha).reverse());
  });

  it('limit: default 50, 1..200 integers; hasMore = more than limit; extra keys and bad limits → E400', async () => {
    const seed = await seedHistoryLight(root, 'limit-deck');
    const two = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId: seed.deckId, limit: 2 }), 'limit 2');
    expect(two.commits.map((c) => c.subject)).toEqual(['external: 03-free', 'export: html,pdf']);
    expect(two.hasMore).toBe(true);
    const five = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId: seed.deckId, limit: 5 }), 'limit 5');
    expect(five.commits).toHaveLength(5);
    expect(five.hasMore).toBe(false);
    const max = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId: seed.deckId, limit: 200 }), 'limit 200');
    expect(max.commits).toHaveLength(5);
    expect(max.hasMore).toBe(false);
    const one = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId: seed.deckId, limit: 1 }), 'limit 1');
    expect(one.commits).toHaveLength(1);
    expect(one.hasMore).toBe(true);

    for (const bad of [0, -1, 201, 1.5, '5', null, true]) {
      const env = await ui(service, 'prs_history_list', { deckId: seed.deckId, limit: bad });
      expect(errOf(env).code, `limit=${JSON.stringify(bad)}`).toBe('E400');
    }
    expect(errOf(await ui(service, 'prs_history_list', { deckId: seed.deckId, limit: 5, extra: 1 })).code).toBe('E400');
    expect(errOf(await ui(service, 'prs_history_list', {})).code).toBe('E400');
    expect(errOf(await ui(service, 'prs_history_list', { deckId: 42 })).code).toBe('E400');
    expect(errOf(await ui(service, 'prs_history_list', { deckId: 'no-such-deck' })).code).toBe('E401');
    expect(errOf(await ui(service, 'prs_history_list', { deckId: '../escape' })).code).toBe('E407');
  });

  it('initialises a deck without a repository (deck: init) and lists an unborn repository as empty', async () => {
    writeHistoryDeck(root, 'fresh-deck');
    const fresh = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId: 'fresh-deck' }), 'fresh');
    expect(fresh.head).not.toBeNull();
    expect(fresh.commits).toHaveLength(1);
    expect(fresh.commits[0]).toMatchObject({ subject: 'deck: init', source: 'deck', parents: [] });
    expect(fresh.currentBranch).not.toBeNull();
    expect(fresh.hasMore).toBe(false);

    const emptyRoot = writeHistoryDeck(root, 'empty-deck');
    git(emptyRoot, ['init', '-q', '-b', 'main']);
    const empty = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId: 'empty-deck' }), 'empty');
    expect(empty).toEqual({ ok: true, deckId: 'empty-deck', currentBranch: 'main', head: null, commits: [], hasMore: false, detached: false });
  });
});

/* -------------------------------------------------------------------------- */
/* prs_history_show                                                            */
/* -------------------------------------------------------------------------- */

describe('prs_history_show', () => {
  it('M commit: changed/changedSlides, before/after thumbnails, unified diff of the selected slide; no slideId → slide:null', async () => {
    const seed = await seedHistoryLight(root, 'show-deck');
    const env = await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.agent.sha, slideId: 'why-algorithms' });
    const res = okOf<HistoryShowResult>(env, 'show agent');
    const detail: CommitDetail = res.commit;
    expect(detail.subject).toBe('agent: add scaling comparison');
    expect(detail.source).toBe('agent');
    expect(detail.parents).toEqual([seed.commits.manual.sha]);
    expect(detail.changed).toEqual([{ path: 'slides/01-bullets.html', status: 'M', area: 'slide' }]);
    expect(detail.changedSlides).toEqual([
      {
        slideId: 'why-algorithms',
        file: 'slides/01-bullets.html',
        status: 'M',
        title: 'Why algorithms matter',
        thumbBeforeUrl: `/presentation-studio/history/show-deck/thumb/01.png?ref=${seed.commits.manual.sha}`,
        thumbAfterUrl: `/presentation-studio/history/show-deck/thumb/01.png?ref=${seed.commits.agent.sha}`,
      },
    ]);
    const slide = res.slide as SlideDiffView;
    expect(slide).not.toBeNull();
    expect(slide).toMatchObject({ file: 'slides/01-bullets.html', slideId: 'why-algorithms', status: 'M', truncated: false });
    expect(slide.diff).toContain(
      '-  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling</li>',
    );
    expect(slide.diff).toContain(
      '+  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling, while $O(n^2)$ grows much faster</li>',
    );
    expect(slide.diff).toMatch(/^diff --git a\/slides\/01-bullets\.html b\/slides\/01-bullets\.html$/m);
    expect(slide.diff).toMatch(/^@@ -\d+,\d+ \+\d+,\d+ @@/m);
    expect(slide.diff).toMatch(/^--- a\/slides\/01-bullets\.html$/m);
    expect(slide.diff).toMatch(/^\+\+\+ b\/slides\/01-bullets\.html$/m);

    // No slideId: metadata + changed slides only, no diff.
    const bare = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.agent.sha }), 'show bare');
    expect(bare.slide).toBeNull();
    expect(bare.commit.changedSlides).toHaveLength(1);
    // Short sha (7 chars) is accepted and resolved to the full sha.
    const short = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.agent.sha.slice(0, 7), slideId: 'why-algorithms' }),
      'show short',
    );
    expect(short.commit.sha).toBe(seed.commits.agent.sha);
    expect(short.slide?.diff).toBe(slide.diff);
  });

  it('manual commit diff: -старая / +новая and the before thumbnail points to the parent (root) commit', async () => {
    const seed = await seedHistoryLight(root, 'show-manual-deck');
    const res = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.manual.sha, slideId: 'why-algorithms' }),
      'show manual',
    );
    expect(res.commit.changedSlides[0]).toMatchObject({
      slideId: 'why-algorithms',
      file: 'slides/01-bullets.html',
      status: 'M',
      thumbBeforeUrl: `/presentation-studio/history/show-manual-deck/thumb/01.png?ref=${seed.commits.deck.sha}`,
      thumbAfterUrl: `/presentation-studio/history/show-manual-deck/thumb/01.png?ref=${seed.commits.manual.sha}`,
    });
    const diff = res.slide?.diff ?? '';
    expect(diff).toContain('-  <li data-id="b2">Correctness always matters more than cleverness</li>');
    expect(diff).toContain(
      '+  <li data-id="b2">Correctness always matters more than cleverness — and so does clarity</li>',
    );
    expect(diff).not.toContain('grows much faster');
  });

  it('root commit: every slide is A with thumbBeforeUrl:null, the diff is an added file; export noise is filtered out', async () => {
    const seed = await seedHistoryLight(root, 'show-root-deck');
    const rootShow = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.deck.sha, slideId: 'why-algorithms' }),
      'show root',
    );
    expect(rootShow.commit.parents).toEqual([]);
    expect(rootShow.commit.changedSlides.map((s) => [s.file, s.status, s.slideId, s.title])).toEqual([
      ['slides/01-bullets.html', 'A', 'why-algorithms', 'Why algorithms matter'],
      ['slides/02-steps.html', 'A', 'merge-sort-steps', 'Merge sort step by step'],
      ['slides/03-free.html', 'A', 'analysis-toolkit', 'Algorithm analysis toolkit'],
    ]);
    for (const slide of rootShow.commit.changedSlides) {
      expect(slide.thumbBeforeUrl).toBeNull();
      expect(slide.thumbAfterUrl).toBe(`/presentation-studio/history/show-root-deck/thumb/0${rootShow.commit.changedSlides.indexOf(slide) + 1}.png?ref=${seed.commits.deck.sha}`);
    }
    // Areas of the root commit: slide/deck/asset/meta only; no generated noise.
    const areas = new Set(rootShow.commit.changed.map((c) => c.area));
    expect([...areas].sort()).toEqual(['asset', 'deck', 'meta', 'slide']);
    for (const changed of rootShow.commit.changed) {
      expect(changed.path).not.toMatch(/^(thumbnails|export|build)\//);
      expect(changed.path).not.toBe('deck.json');
    }
    expect(rootShow.commit.changed).toContainEqual({ path: 'deck.yaml', status: 'A', area: 'deck' });
    expect(rootShow.commit.changed).toContainEqual({ path: '.gitignore', status: 'A', area: 'meta' });
    expect(rootShow.commit.changed).toContainEqual({ path: '.gitattributes', status: 'A', area: 'meta' });
    const slide = rootShow.slide as SlideDiffView;
    expect(slide.status).toBe('A');
    expect(slide.truncated).toBe(false);
    expect(slide.diff).toContain('new file mode 100644');
    expect(slide.diff).toContain('--- /dev/null');
    expect(slide.diff).toContain('+++ b/slides/01-bullets.html');
    expect(slide.diff).toContain('+<h2 data-slot="title" data-id="title">Why algorithms matter</h2>');
    expect(slide.diff).not.toMatch(/^-<h2/);

    // The export commit touches only export/** (filtered noise): no changed files, no slides.
    const exportShow = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.export.sha }),
      'show export',
    );
    expect(exportShow.commit.subject).toBe('export: html,pdf');
    expect(exportShow.commit.source).toBe('export');
    expect(exportShow.commit.changed).toEqual([]);
    expect(exportShow.commit.changedSlides).toEqual([]);
    expect(exportShow.slide).toBeNull();
    const exportSlide = await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.export.sha, slideId: 'why-algorithms' });
    expect(errOf(exportSlide).code).toBe('E400');

    // The external commit (exact slides path) is visible with its own before/after refs.
    const extShow = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.external.sha, slideId: 'analysis-toolkit' }),
      'show external',
    );
    expect(extShow.commit.changed).toEqual([{ path: 'slides/03-free.html', status: 'M', area: 'slide' }]);
    expect(extShow.commit.changedSlides[0]).toMatchObject({
      slideId: 'analysis-toolkit',
      title: 'Algorithm analysis toolkit',
      status: 'M',
      thumbBeforeUrl: `/presentation-studio/history/show-root-deck/thumb/03.png?ref=${seed.commits.export.sha}`,
      thumbAfterUrl: `/presentation-studio/history/show-root-deck/thumb/03.png?ref=${seed.commits.external.sha}`,
    });
    expect(extShow.slide?.diff).toContain('-<div data-id="badge" class="badge" data-locked="true" style="left: 508px; top: 492px; width: 232px; height: 52px">Invariant first</div>');
    expect(extShow.slide?.diff).toContain('+<div data-id="badge" class="badge" data-locked="true" style="left: 508px; top: 492px; width: 232px; height: 52px">Invariant first — edited externally</div>');
  });

  it('D and A slides: deleted slide keeps the before thumbnail and a pure deletion diff; added slide has no before thumbnail', async () => {
    const seed = await seedHistoryLight(root, 'show-shape-deck');
    const base = seed.texts.bullets;
    const extra = base
      .replace('id: why-algorithms', 'id: extra-slide')
      .replace('Why algorithms matter', 'Extra slide about scaling');
    writeFileSync(join(seed.root, 'slides', '04-extra.html'), extra, 'utf8');
    rmSync(join(seed.root, 'slides', '02-steps.html'));
    const shapeSha = await commitPathsTest(seed.root, 'manual: 02-steps, 04-extra', ['slides']);
    const shape = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: shapeSha, slideId: 'merge-sort-steps' }),
      'show D',
    );
    expect(shape.commit.changedSlides.map((s) => [s.file, s.status])).toEqual([
      ['slides/02-steps.html', 'D'],
      ['slides/04-extra.html', 'A'],
    ]);
    expect(shape.commit.changedSlides[0]).toMatchObject({
      slideId: 'merge-sort-steps',
      title: 'Merge sort step by step',
      status: 'D',
      thumbBeforeUrl: `/presentation-studio/history/show-shape-deck/thumb/02.png?ref=${seed.commits.external.sha}`,
      thumbAfterUrl: null,
    });
    expect(shape.slide).toMatchObject({ file: 'slides/02-steps.html', slideId: 'merge-sort-steps', status: 'D', truncated: false });
    expect(shape.slide?.diff).toContain('deleted file mode 100644');
    expect(shape.slide?.diff).toContain('+++ /dev/null');
    expect(shape.slide?.diff).toMatch(/^-<h2 data-slot="title" data-id="title">Merge sort step by step<\/h2>$/m);
    expect(shape.slide?.diff).not.toMatch(/^\+<h2/);

    const added = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: shapeSha, slideId: 'extra-slide' }),
      'show A',
    );
    expect(added.commit.changedSlides[1]).toMatchObject({
      slideId: 'extra-slide',
      title: 'Extra slide about scaling',
      status: 'A',
      thumbBeforeUrl: null,
      thumbAfterUrl: `/presentation-studio/history/show-shape-deck/thumb/04.png?ref=${shapeSha}`,
    });
    expect(added.slide).toMatchObject({ file: 'slides/04-extra.html', slideId: 'extra-slide', status: 'A' });
    expect(added.slide?.diff).toContain('new file mode 100644');
    expect(added.slide?.diff).toContain('+id: extra-slide');
  });

  it('T8.2 binary slide sources: byte-exact batched read — unparseable binary → null meta, valid front matter in a binary blob → parsed, following text slide unaffected; a deleted binary slide keeps the parent version meta', async () => {
    const seed = await seedHistoryLight(root, 'show-binary-deck');
    const deckId = seed.deckId;
    // 05: binary garbage without front matter → no slide id/title (parse fails).
    const broken = Buffer.concat([Buffer.from([0x00, 0xff, 0xfe, 0x0a, 0x80, 0x00]), Buffer.from('not a slide\n', 'utf8')]);
    // 06: valid front matter + a binary body with NUL, invalid UTF-8 and bytes that look like
    // `cat-file --batch` headers/replies (`<40 hex> blob 5\n…`, `<ref> missing\n`), no trailing LF.
    // The meta is parsed from the same UTF-8-decoded bytes as the old `git show <sha>:<path>` gave;
    // a line-based batch parser would desync here and break the following slide.
    const binary = Buffer.concat([
      Buffer.from('---\nid: binary-slide\ntitle: Binary payload\n---\n<p>', 'utf8'),
      Buffer.from([0x00, 0xff, 0xfe, 0x0a]),
      Buffer.from(`\n${'0'.repeat(40)} blob 5\nhello\n${'f'.repeat(40)}:slides/06-binary.html missing\n`, 'utf8'),
      Buffer.from([0x00, 0x0d, 0x0a, 0x80]),
      Buffer.from('</p>', 'utf8'),
    ]);
    // 07: an ordinary text slide AFTER the binary ones (proves the batch stayed in sync).
    const after = readFileSync(join(seed.root, 'slides', '02-steps.html'), 'utf8')
      .replace('id: merge-sort-steps', 'id: after-binary')
      .replace('Merge sort step by step', 'After binary');
    const bulk = fastImportCommits(
      seed.root,
      'main',
      [
        {
          subject: 'agent: binary slides and a text slide',
          files: { 'slides/05-broken.html': broken, 'slides/06-binary.html': binary, 'slides/07-after.html': after },
        },
      ],
      { from: seed.commits.external.sha },
    );

    const show = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', { deckId, commit: bulk.tip }), 'binary show');
    expect(show.commit.changedSlides.map((s) => [s.file, s.status, s.slideId, s.title])).toEqual([
      ['slides/05-broken.html', 'A', null, null],
      ['slides/06-binary.html', 'A', 'binary-slide', 'Binary payload'],
      ['slides/07-after.html', 'A', 'after-binary', 'After binary'],
    ]);
    expect(show.commit.changedSlides.map((s) => s.thumbAfterUrl)).toEqual([
      `/presentation-studio/history/show-binary-deck/thumb/05.png?ref=${bulk.tip}`,
      `/presentation-studio/history/show-binary-deck/thumb/06.png?ref=${bulk.tip}`,
      `/presentation-studio/history/show-binary-deck/thumb/07.png?ref=${bulk.tip}`,
    ]);
    for (const slide of show.commit.changedSlides) expect(slide.thumbBeforeUrl).toBeNull();

    // Delete the binary slide (D): the slide id/title come from the PARENT's binary blob through the same batch.
    rmSync(join(seed.root, 'slides', '06-binary.html'));
    const deletedSha = await commitPathsTest(seed.root, 'manual: delete 06-binary', ['slides']);
    const deleted = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', { deckId, commit: deletedSha }), 'binary deleted show');
    expect(deleted.commit.changedSlides).toHaveLength(1);
    expect(deleted.commit.changedSlides[0]).toMatchObject({
      file: 'slides/06-binary.html',
      status: 'D',
      slideId: 'binary-slide',
      title: 'Binary payload',
      thumbBeforeUrl: `/presentation-studio/history/show-binary-deck/thumb/06.png?ref=${bulk.tip}`,
      thumbAfterUrl: null,
    });
    expect(deleted.slide).toBeNull();
  });

  it('truncates a diff longer than 64 KiB (truncated:true, diff.length === MAX_DIFF_CHARS)', async () => {
    const seed = await seedHistoryLight(root, 'show-big-deck');
    const huge = `${readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')}\n<!-- T5.2 huge diff filler: ${'x'.repeat(70_000)} -->\n`;
    writeFileSync(join(seed.root, 'slides', '01-bullets.html'), huge, 'utf8');
    const sha = await commitPathsTest(seed.root, 'manual: 01-bullets', ['slides/01-bullets.html']);
    const full = String(git(seed.root, ['show', '--format=', '--no-color', '--no-ext-diff', '--no-renames', '-U3', sha, '--', 'slides/01-bullets.html'], { encoding: 'utf8' }));
    expect(full.length).toBeGreaterThan(MAX_DIFF_CHARS);
    const res = okOf<HistoryShowResult>(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: sha, slideId: 'why-algorithms' }),
      'show big',
    );
    expect(res.slide?.truncated).toBe(true);
    expect(res.slide?.diff.length).toBe(MAX_DIFF_CHARS);
    expect(res.slide?.diff).toBe(full.slice(0, MAX_DIFF_CHARS));
    expect(res.slide?.diff).toContain('+<!-- T5.2 huge diff filler:');
  });

  it('errors: unknown commit → E413, bad arguments → E400, a slide not changed by the commit → E400, missing deck → E401', async () => {
    const seed = await seedHistoryLight(root, 'show-errors-deck');
    const unknown = await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: 'deadbeef' });
    const e413 = errOf(unknown);
    expect(e413.code).toBe('E413');
    expect(e413.message).toContain('deadbeef');
    // Unknown but valid sha in restore is E413 too (no revision created).
    expect(errOf(await ui(service, 'prs_history_restore', { deckId: seed.deckId, commit: 'deadbeef' })).code).toBe('E413');
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(seed.commits.external.sha);

    for (const [args, why] of [
      [{ deckId: seed.deckId, commit: 'xyz' }, 'non-hex'],
      [{ deckId: seed.deckId, commit: 'ABCDEF0' }, 'uppercase'],
      [{ deckId: seed.deckId, commit: 'abc' }, 'too short'],
      [{ deckId: seed.deckId, commit: 'a'.repeat(41) }, 'too long'],
      [{ deckId: seed.deckId, commit: 42 }, 'non-string'],
      [{ deckId: seed.deckId }, 'missing commit'],
      [{ deckId: seed.deckId, commit: seed.commits.agent.sha, slideId: 42 }, 'non-string slideId'],
      [{ deckId: seed.deckId, commit: seed.commits.agent.sha, extra: 1 }, 'extra key'],
    ] as const) {
      expect(errOf(await ui(service, 'prs_history_show', args)).code, why).toBe('E400');
    }

    const notChanged = errOf(
      await ui(service, 'prs_history_show', { deckId: seed.deckId, commit: seed.commits.agent.sha, slideId: 'merge-sort-steps' }),
    );
    expect(notChanged.code).toBe('E400');
    expect(notChanged.message).toContain('не изменён');
    expect(notChanged.details).toMatchObject({ slideId: 'merge-sort-steps', commit: seed.commits.agent.sha });

    expect(errOf(await ui(service, 'prs_history_show', { deckId: 'missing-deck', commit: seed.commits.agent.sha })).code).toBe('E401');
    expect(errOf(await ui(service, 'prs_history_show', { deckId: '../x', commit: seed.commits.agent.sha })).code).toBe('E407');
  });
});

/* -------------------------------------------------------------------------- */
/* prs_history_restore                                                         */
/* -------------------------------------------------------------------------- */

describe('prs_history_restore', () => {
  it('creates a new restore: commit on the current branch, restores content, rebuilds thumbnails, keeps export/ and the branch; repeat is a no-op', async () => {
    const seed = await seedHistoryDeck(service, root, 'restore-heavy');
    const deckId = seed.deckId;
    const target = seed.commits.manual.sha;
    const exportFile = join(seed.root, 'export', deckId, `${deckId}.html`);
    const exportBefore = readFileSync(exportFile, 'utf8');
    const beforeLog = logEntries(seed.root);

    const env = await ui(service, 'prs_history_restore', { deckId, commit: target });
    const res = okOf<HistoryRestoreResult>(env, 'restore');
    expect(env).toMatchObject({ ok: true, created: true });
    const info = res.commit;
    expect(info.subject).toBe(`restore: ${seed.commits.manual.shortSha} manual: 01-bullets`);
    expect(info.source).toBe('restore');
    expect(info.parents).toEqual([seed.commits.external.sha]);
    expect(info.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(info.thumbUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01.png?ref=${info.sha}&v=${info.shortSha}`);

    // Content of the worktree == the target commit (every content file).
    for (const file of ['slides/01-bullets.html', 'slides/02-steps.html', 'slides/03-free.html', 'deck.yaml']) {
      expect(readFileSync(join(seed.root, file), 'utf8'), file).toBe(catFile(seed.root, `${target}:${file}`));
    }
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).not.toContain('grows much faster');
    expect(readFileSync(join(seed.root, 'slides', '03-free.html'), 'utf8')).not.toContain('edited externally');

    // export/ is NOT rolled back; the worktree is clean; the branch did not change.
    expect(readFileSync(exportFile, 'utf8')).toBe(exportBefore);
    expect(existsSync(join(seed.root, 'export', deckId, `${deckId}.pdf`))).toBe(true);
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(statusPorcelain(seed.root)).toBe('');

    // Exactly one new commit — the restore: commit — and no history rewrite.
    const afterLog = logEntries(seed.root);
    expect(afterLog.length).toBe(beforeLog.length + 1);
    expect(afterLog.slice(0, beforeLog.length)).toEqual(beforeLog);
    expect(afterLog[afterLog.length - 1]).toMatchObject({ sha: info.sha, subject: info.subject });

    // Thumbnails were rebuilt from the restored content and committed: the blob
    // at the restore commit equals the file on disk and differs from the old one.
    const thumbDisk = readFileSync(join(seed.root, 'thumbnails', '01.png'));
    expect(thumbDisk.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(thumbDisk.equals(git(seed.root, ['show', `${info.sha}:thumbnails/01.png`], { encoding: 'buffer' }) as Buffer)).toBe(true);
    expect(thumbDisk.equals(git(seed.root, ['show', `${seed.commits.external.sha}:thumbnails/01.png`], { encoding: 'buffer' }) as Buffer)).toBe(false);
    expect(git(seed.root, ['show', `${info.sha}:thumbnails/02.png`], { encoding: 'buffer' }).length).toBeGreaterThan(1000);

    // deck view corresponds to the restored state.
    const deck = res.deck as DeckView;
    expect(deck.id).toBe(deckId);
    expect(deck.slides.map((s) => s.id)).toEqual(['why-algorithms', 'merge-sort-steps', 'analysis-toolkit']);
    expect(deck.slides.map((s) => s.title)).toEqual(['Why algorithms matter', 'Merge sort step by step', 'Algorithm analysis toolkit']);
    for (const slide of deck.slides) expect(slide.thumbUrl).toMatch(new RegExp(`^/presentation-studio/thumbs/${deckId}/0[123]\\.png\\?v=`));
    expect(service.getState().git?.lastCommit).toMatchObject({ deckId, sha: info.sha, subject: info.subject });

    // The list now starts with the restore: commit and HEAD is the new commit.
    const list = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'list after restore');
    expect(list.head).toBe(info.sha);
    expect(list.commits[0]).toMatchObject({ sha: info.sha, subject: info.subject, source: 'restore' });

    // Repeat restore to the same target: the content tree equals HEAD → created:false, no commit.
    const repeatEnv = await ui(service, 'prs_history_restore', { deckId, commit: target });
    const repeat = okOf<HistoryRestoreResult>(repeatEnv, 'repeat');
    expect(repeat.created).toBe(false);
    expect(repeat.commit.sha).toBe(info.sha);
    expect(repeat.deck.slides.map((s) => s.id)).toEqual(['why-algorithms', 'merge-sort-steps', 'analysis-toolkit']);
    expect(logEntries(seed.root).length).toBe(afterLog.length);

    // Restore to the current HEAD is a no-op as well.
    const headNoop = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: info.sha }), 'head noop');
    expect(headNoop.created).toBe(false);
    expect(headNoop.commit.sha).toBe(info.sha);
    expect(logEntries(seed.root).length).toBe(afterLog.length);
    expect(statusPorcelain(seed.root)).toBe('');
  });

  it('removes slides added after the target and brings deleted ones back; the restore commit records D/A; the deck view follows', async () => {
    const seed = await seedHistoryLight(root, 'restore-shape');
    const deckId = seed.deckId;
    const extra = seed.texts.bullets.replace('id: why-algorithms', 'id: extra-slide');
    writeFileSync(join(seed.root, 'slides', '04-extra.html'), extra, 'utf8');
    rmSync(join(seed.root, 'slides', '02-steps.html'));
    await commitPathsTest(seed.root, 'manual: 02-steps, 04-extra', ['slides']);
    expect(existsSync(join(seed.root, 'slides', '04-extra.html'))).toBe(true);
    expect(existsSync(join(seed.root, 'slides', '02-steps.html'))).toBe(false);

    const target = seed.commits.agent.sha;
    const res = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: target }), 'restore shape');
    expect(res.created).toBe(true);
    expect(res.commit.subject).toBe(`restore: ${seed.commits.agent.shortSha} agent: add scaling comparison`);
    // Added-later slide removed; deleted slide restored; content == target.
    expect(existsSync(join(seed.root, 'slides', '04-extra.html'))).toBe(false);
    expect(existsSync(join(seed.root, 'slides', '01-bullets.html'))).toBe(true);
    for (const file of ['slides/01-bullets.html', 'slides/02-steps.html', 'slides/03-free.html']) {
      expect(readFileSync(join(seed.root, file), 'utf8'), file).toBe(catFile(seed.root, `${target}:${file}`));
    }
    // The restore commit itself has D for the later slide and A for the restored one.
    const statusRaw = String(git(seed.root, ['show', '--format=', '--name-status', '--no-renames', '-z', res.commit.sha], { encoding: 'utf8' }));
    const tokens = statusRaw.split('\0');
    const pairs: string[][] = [];
    for (let i = 0; i + 1 < tokens.length; i += 2) pairs.push([tokens[i] ?? '', tokens[i + 1] ?? '']);
    expect(pairs).toContainEqual(['D', 'slides/04-extra.html']);
    expect(pairs).toContainEqual(['A', 'slides/02-steps.html']);
    // deck view == target slides (no 04-extra); no stale 04-extra thumbnail is referenced.
    expect(res.deck.slides.map((s) => s.id)).toEqual(['why-algorithms', 'merge-sort-steps', 'analysis-toolkit']);
    expect(res.deck.slides.map((s) => s.file)).toEqual(['slides/01-bullets.html', 'slides/02-steps.html', 'slides/03-free.html']);
    // No deleted-slide thumbnail remains committed in the restore commit.
    const committedThumbs = String(git(seed.root, ['ls-tree', '-r', '--name-only', '-z', res.commit.sha, '--', 'thumbnails'], { encoding: 'utf8' }))
      .split('\0')
      .filter((p) => p !== '');
    // T7.4: the same restore build also committed the hi-res 1280×720 compare/zoom renders
    // (`thumbnails/large/**`); the 320 px covers are unchanged.
    expect(committedThumbs.sort()).toEqual([
      'thumbnails/01.png',
      'thumbnails/02.png',
      'thumbnails/03.png',
      'thumbnails/large/01.png',
      'thumbnails/large/02.png',
      'thumbnails/large/03.png',
    ]);
    expect(statusPorcelain(seed.root)).toBe('');
  });

  it('commits pending sources on the current branch first (manual:) and keeps them recoverable', async () => {
    const seed = await seedHistoryLight(root, 'restore-pending');
    const deckId = seed.deckId;
    const pendingText = seed.texts.bullets.replace(
      'We compare growth rates and ignore constant factors',
      'PENDING: we compare growth rates and ignore constant factors',
    );
    writeFileSync(join(seed.root, 'slides', '01-bullets.html'), pendingText, 'utf8');
    expect(statusPorcelain(seed.root)).toContain('slides/01-bullets.html');
    const before = logEntries(seed.root).length;

    const res = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }), 'restore pending');
    expect(res.created).toBe(true);
    const log = logEntries(seed.root);
    expect(log.length).toBe(before + 2);
    // 1) the pending sources were committed on the current branch…
    expect(log[before]).toMatchObject({ subject: 'manual: 01-bullets' });
    expect(catFile(seed.root, `${log[before]!.sha}:slides/01-bullets.html`)).toBe(pendingText);
    // 2) …then the restore: commit was made on top of it.
    expect(log[before + 1]).toMatchObject({ sha: res.commit.sha, subject: `restore: ${seed.commits.manual.shortSha} manual: 01-bullets` });
    expect(log[before + 1]!.sha).toBe(res.commit.sha);
    expect(res.commit.parents).toEqual([log[before]!.sha]);
    // The worktree is the target; the pending state is recoverable from history.
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).toBe(catFile(seed.root, `${seed.commits.manual.sha}:slides/01-bullets.html`));
    expect(statusPorcelain(seed.root)).toBe('');
    const recovered = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: log[before]!.sha }), 'recover pending');
    expect(recovered.created).toBe(true);
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).toBe(pendingText);
    // The list shows the pending manual: commit.
    const list = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId, limit: 10 }), 'list');
    expect(list.commits.map((c) => c.subject)).toContain('manual: 01-bullets');
  });

  it('restore on a variant branch commits on the variant only; main stays untouched and switching back restores main content', async () => {
    const seed = await seedHistoryLight(root, 'restore-variant');
    const deckId = seed.deckId;
    const created = await ui(service, 'prs_variant_create', { deckId, name: 'alt' });
    expect(created.ok).toBe(true);
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
    const mainTipBefore = gitText(seed.root, ['rev-parse', 'main']);
    const mainCountBefore = logEntries(seed.root).length;

    const res = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }), 'restore on variant');
    expect(res.created).toBe(true);
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).toBe(res.commit.sha);
    // main did not move and got no restore: commit.
    expect(gitText(seed.root, ['rev-parse', 'main'])).toBe(mainTipBefore);
    expect(gitText(seed.root, ['rev-parse', 'main'])).toBe(seed.commits.external.sha);
    // On the variant the checkout build produced untracked thumbnails (light seed
    // never committed any); the pre-commit rule commits them as `manual: thumbnails`
    // on the variant BEFORE the restore: commit — two new commits on the variant.
    const variantLog = logEntries(seed.root);
    expect(variantLog.length).toBe(mainCountBefore + 2);
    expect(variantLog[mainCountBefore]).toMatchObject({ subject: 'manual: thumbnails' });
    expect(variantLog[mainCountBefore + 1]).toMatchObject({ sha: res.commit.sha, subject: res.commit.subject });
    expect(res.commit.parents).toEqual([variantLog[mainCountBefore]!.sha]);
    const list = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'list variant');
    expect(list.currentBranch).toBe('variant/alt');
    expect(list.commits[0]).toMatchObject({ sha: res.commit.sha, source: 'restore' });
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).toBe(catFile(seed.root, `${seed.commits.manual.sha}:slides/01-bullets.html`));

    // Back to main: main content (external HEAD) is on disk again; the variant keeps its restore commit.
    const back = await ui(service, 'prs_variant_switch', { deckId, branch: 'main' });
    expect(back.ok).toBe(true);
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(gitText(seed.root, ['rev-parse', 'main'])).toBe(seed.commits.external.sha);
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).toBe(catFile(seed.root, `${seed.commits.external.sha}:slides/01-bullets.html`));
    expect(readFileSync(join(seed.root, 'slides', '03-free.html'), 'utf8')).toContain('edited externally');
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).toBe(res.commit.sha);
    expect(logEntries(seed.root).length).toBe(mainCountBefore);
    // main was never committed with thumbnails (light seed): the rebuild after the
    // switch leaves only untracked thumbnails in the worktree — no tracked change
    // and nothing from the variant's content.
    const statusLines = statusPorcelain(seed.root)
      .split(/\r?\n/)
      .filter((line) => line.trim() !== '');
    expect(statusLines.length).toBeGreaterThan(0);
    for (const line of statusLines) expect(line, 'only untracked thumbnails after switching back').toMatch(/^\?\? thumbnails\//);
    for (const file of ['slides/01-bullets.html', 'slides/02-steps.html', 'slides/03-free.html']) {
      expect(gitText(seed.root, ['diff', '--name-only', '--', file]), file).toBe('');
    }
  });

  it('E412: a commit without a deck (no deck.yaml / no slide) is refused and nothing changes', async () => {
    const seed = await seedHistoryLight(root, 'restore-nodeck');
    const deckId = seed.deckId;
    git(seed.root, ['checkout', '-q', '-b', 'nodeck']);
    rmSync(join(seed.root, 'deck.yaml'));
    rmSync(join(seed.root, 'slides'), { recursive: true, force: true });
    const nodeckSha = await commitPathsTest(seed.root, 'manual: remove deck', ['deck.yaml', 'slides']);
    git(seed.root, ['checkout', '-q', 'main']);
    const before = logEntries(seed.root);
    const env = await ui(service, 'prs_history_restore', { deckId, commit: nodeckSha });
    const err = errOf(env);
    expect(err.code).toBe('E412');
    expect(err.message).toContain('не содержит деку');
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(seed.commits.external.sha);
    expect(logEntries(seed.root)).toEqual(before);
    expect(statusPorcelain(seed.root)).toBe('');
    expect(service.getState().gitBusy).toBeNull();
    expect(service.isGitBusy(deckId)).toBe(false);
  });

  it('E400/E401/E407 for bad arguments and decks; lastOperation is recorded for every attempt', async () => {
    const seed = await seedHistoryLight(root, 'restore-errors');
    const deckId = seed.deckId;
    const head = seed.commits.external.sha;
    for (const [args, why] of [
      [{ deckId, commit: 'zzz' }, 'bad commit'],
      [{ deckId, commit: 'ABCDEF0' }, 'uppercase commit'],
      [{ deckId }, 'missing commit'],
      [{ deckId, commit: head, extra: true }, 'extra key'],
      [{ commit: head }, 'missing deckId'],
      [{ deckId: 42, commit: head }, 'non-string deckId'],
    ] as const) {
      expect(errOf(await ui(service, 'prs_history_restore', args)).code, why).toBe('E400');
    }
    expect(errOf(await ui(service, 'prs_history_restore', { deckId: 'no-such-deck', commit: head })).code).toBe('E401');
    expect(errOf(await ui(service, 'prs_history_restore', { deckId: '../escape', commit: head })).code).toBe('E407');
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(head);

    // lastOperation for an ok attempt (read) and for a failed attempt (E413).
    const list = await ui(service, 'prs_history_list', { deckId });
    expect(list.ok).toBe(true);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_history_list', deckId, ok: true });
    const unknown = await ui(service, 'prs_history_restore', { deckId, commit: 'deadbeef' });
    expect(errOf(unknown).code).toBe('E413');
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_history_restore', deckId, ok: false, errorCode: 'E413' });
    expect(service.getState().gitBusy).toBeNull();
    // Bad JSON / non-object rawInput / unknown history-like command: E400 + lastOperation.
    expect(errOf(await uiRaw(service, 'prs_history_list', '{')).code).toBe('E400');
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_history_list', ok: false, errorCode: 'E400' });
    expect(errOf(await uiRaw(service, 'prs_history_list', '[]')).code).toBe('E400');
    expect(errOf(await uiRaw(service, 'prs_history_list', 'null')).code).toBe('E400');
    expect(errOf(await uiRaw(service, 'prs_history_bogus', '{}')).code).toBe('E400');
  });
});

/* -------------------------------------------------------------------------- */
/* Busy / gitBusy lock (D8)                                                    */
/* -------------------------------------------------------------------------- */

describe('busy and gitBusy lock', () => {
  it('agent busy: read-only commands work, mutations → E403 with details.sessionId; nothing changes', async () => {
    const seed = await seedHistoryLight(root, 'lock-busy');
    const deckId = seed.deckId;
    const before = logEntries(seed.root);
    service.setBusy('s1', true);
    try {
      expect((await ui(service, 'prs_history_list', { deckId })).ok).toBe(true);
      expect((await ui(service, 'prs_history_show', { deckId, commit: seed.commits.agent.sha, slideId: 'why-algorithms' })).ok).toBe(true);
      expect((await ui(service, 'prs_variant_list', { deckId })).ok).toBe(true);
      const blocked = errOf(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }));
      expect(blocked.code).toBe('E403');
      expect(blocked.details).toMatchObject({ sessionId: 's1' });
      for (const [name, args] of [
        ['prs_variant_create', { deckId, name: 'alt' }],
        ['prs_variant_switch', { deckId, branch: 'main' }],
      ] as const) {
        expect(errOf(await ui(service, name, args)).code, name).toBe('E403');
      }
      // `agentRunning` (status fallback) also blocks.
      expect(errOf(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }, 'other-session', true)).code).toBe('E403');
      expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(seed.commits.external.sha);
      expect(logEntries(seed.root)).toEqual(before);
      expect(gitText(seed.root, ['branch', '--list', 'variant/alt'])).toBe('');
      expect(statusPorcelain(seed.root)).toBe('');
    } finally {
      service.setBusy('s1', false);
    }
  });

  it('gitBusy: state/revision, E403 for every UI mutation (incl. deck_build/export/patch/source_put), read-only allowed, cleared after the operation', async () => {
    const seed = await seedHistoryLight(root, 'lock-gitbusy');
    const deckId = seed.deckId;
    const before = logEntries(seed.root);
    const source = okOf<{ hash: string; source: string }>(await ui(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' }), 'source');
    const revBefore = service.getState().revision;

    service.setGitBusy(deckId, 'switch');
    expect(service.isGitBusy(deckId)).toBe(true);
    const busyState = service.getState();
    expect(busyState.gitBusy).toMatchObject({ deckId, action: 'switch' });
    expect(typeof busyState.gitBusy?.at).toBe('number');
    expect(busyState.revision).toBeGreaterThan(revBefore);
    expect(service.getState().gitBusy).not.toBe(busyState.gitBusy); // snapshot copy

    // All mutating UI commands → E403 while gitBusy is held.
    const newText = source.source.replace('>Why algorithms matter</h2>', '>Why algorithms matter (blocked)</h2>');
    const mutations: [string, Record<string, unknown>][] = [
      ['prs_history_restore', { deckId, commit: seed.commits.manual.sha }],
      ['prs_variant_create', { deckId, name: 'alt' }],
      ['prs_variant_switch', { deckId, branch: 'main' }],
      ['prs_deck_build', { deckId }],
      ['prs_export_run', { deckId, targets: ['html'] }],
      ['prs_slide_source_put', { deckId, slideId: 'why-algorithms', source: newText, baseHash: source.hash }],
      ['prs_slide_patch', { deckId, slideId: 'why-algorithms', ops: [{ op: 'replaceRange', start: 0, end: 3, text: '---' }], baseHash: source.hash }],
    ];
    for (const [name, args] of mutations) {
      const err = errOf(await ui(service, name, args));
      expect(err.code, name).toBe('E403');
      expect(err.message, name).toContain('выполняется операция с версиями');
      expect(err.message, name).toContain('переключение варианта');
      expect(err.details, name).toMatchObject({ deckId, gitBusy: 'switch' });
      expect(service.getState().lastOperation, name).toMatchObject({ op: name, deckId, ok: false, errorCode: 'E403' });
    }
    // Nothing changed on disk: no commit, no branch, no build/export, the slide keeps its source.
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(seed.commits.external.sha);
    expect(logEntries(seed.root)).toEqual(before);
    expect(existsSync(join(seed.root, 'build'))).toBe(false);
    expect(existsSync(join(seed.root, 'deck.json'))).toBe(false);
    expect(existsSync(join(seed.root, 'export'))).toBe(true); // seed's export/ is untouched, export_run did not run
    expect(existsSync(join(seed.root, 'export', deckId, 'blocked'))).toBe(false);
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).not.toContain('(blocked)');

    // Read-only commands are allowed while gitBusy.
    expect((await ui(service, 'prs_history_list', { deckId })).ok).toBe(true);
    expect((await ui(service, 'prs_history_show', { deckId, commit: seed.commits.agent.sha, slideId: 'why-algorithms' })).ok).toBe(true);
    expect((await ui(service, 'prs_variant_list', { deckId })).ok).toBe(true);
    expect((await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'main', slideId: 'why-algorithms' })).ok).toBe(true);

    // After the lock is released the same mutations work again.
    service.setGitBusy(deckId, null);
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
    const restored = await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha });
    expect(restored.ok).toBe(true);
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).not.toBe(seed.commits.external.sha);
    expect(service.getState().gitBusy).toBeNull();
    expect(service.isGitBusy(deckId)).toBe(false);
  });

  it('a real concurrent switch holds gitBusy: a UI edit during it gets E403, and an agent-style queued mutation runs after the switch on the new branch', async () => {
    const seed = await seedHistoryLight(root, 'lock-concurrent');
    const deckId = seed.deckId;
    const created = await ui(service, 'prs_variant_create', { deckId, name: 'alt', switch: false });
    expect(created.ok).toBe(true);
    expect(gitText(seed.root, ['branch', '--list', 'variant/alt'])).toContain('variant/alt');
    const got = okOf<{ hash: string; source: string }>(await ui(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' }), 'source');
    const anchor = got.source.indexOf('>Why algorithms matter</h2>');
    expect(anchor).toBeGreaterThan(-1);
    const rangeStart = anchor + 1;
    const queuedHeading = 'Why algorithms matter — queued edit';

    // Start the switch (it sets gitBusy synchronously before entering the queue).
    const switching = ui(service, 'prs_variant_switch', { deckId, branch: 'variant/alt' });
    expect(service.isGitBusy(deckId)).toBe(true);
    // A UI edit attempted during the switch → E403 (files/branches unchanged by it).
    const blockedSource = got.source.replace('>Why algorithms matter</h2>', '>Why algorithms matter (blocked)</h2>');
    const blocked = errOf(await ui(service, 'prs_slide_source_put', { deckId, slideId: 'why-algorithms', source: blockedSource, baseHash: got.hash }));
    expect(blocked.code).toBe('E403');
    expect(service.getState().gitBusy).toMatchObject({ deckId, action: 'switch' });
    // An agent-style mutation does not check the UI lock: it enters the SAME deck
    // queue and therefore runs after the switch, on the new branch.
    const { applySlideOps } = await import('@madteacher/dsh-presentation-studio/host');
    const queued = applySlideOps(service, {
      deckId,
      slideId: 'why-algorithms',
      baseHash: got.hash,
      ops: [
        {
          op: 'replaceRange',
          start: rangeStart,
          end: rangeStart + 'Why algorithms matter'.length,
          text: queuedHeading,
        },
      ],
    });
    const [switched, applied] = await Promise.all([switching, queued]);
    expect(switched.ok).toBe(true);
    expect(switched).toMatchObject({ current: 'variant/alt' });
    if (!applied.ok) throw new Error(`queued agent edit failed: ${applied.error.code} ${applied.error.message}`);
    await waitForBranch(seed.root, 'variant/alt');
    // The queued edit landed in the variant worktree (the branch checked out before it ran).
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).toContain('Why algorithms matter — queued edit');
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(service.getState().gitBusy).toBeNull();
    // main does not contain the queued edit.
    expect(catFile(seed.root, 'main:slides/01-bullets.html')).not.toContain('queued edit');

    // Switching back to main commits the pending variant edit on the VARIANT
    // branch first (manual:), then checks out main: main content is clean.
    const back = await ui(service, 'prs_variant_switch', { deckId, branch: 'main' });
    expect(back.ok).toBe(true);
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    expect(readFileSync(join(seed.root, 'slides', '01-bullets.html'), 'utf8')).not.toContain('queued edit');
    expect(catFile(seed.root, 'variant/alt:slides/01-bullets.html')).toContain('queued edit');
    expect(catFile(seed.root, 'main:slides/01-bullets.html')).not.toContain('queued edit');
    // main was never committed with thumbnails in this light seed: only untracked
    // thumbnails (rebuilt for main content) remain — no tracked modification.
    for (const line of statusPorcelain(seed.root).split(/\r?\n/).filter((l) => l.trim() !== '')) {
      expect(line, 'only untracked thumbnails after switching back').toMatch(/^\?\? thumbnails\//);
    }
  });
});

async function waitForBranch(root: string, branch: string): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    if (gitText(root, ['symbolic-ref', '--short', 'HEAD']) === branch) return;
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  throw new Error(`waitForBranch: HEAD is not ${branch}`);
}

/* -------------------------------------------------------------------------- */
/* Degradation: E411 (no git) / E412 (broken repo)                             */
/* -------------------------------------------------------------------------- */

describe('git degradation', () => {
  it('E411 when git cannot be started: every history command returns E411, state.git says unavailable, nothing throws', async () => {
    const noGitRoot = makeTempRoot('prs-history-nogit-');
    writeHistoryDeck(noGitRoot, 'nogit-deck');
    const noGit = new DeckService({ decksRoot: noGitRoot, gitExecutable: 'prs-missing-git-binary-xyz' });
    try {
      const expected = [
        ['prs_history_list', { deckId: 'nogit-deck' }],
        ['prs_history_show', { deckId: 'nogit-deck', commit: 'abcdef1' }],
        ['prs_variant_list', { deckId: 'nogit-deck' }],
        ['prs_variant_compare', { deckId: 'nogit-deck', a: 'main', b: 'main', slideId: 'why-algorithms' }],
        ['prs_history_restore', { deckId: 'nogit-deck', commit: 'abcdef1' }],
        ['prs_variant_create', { deckId: 'nogit-deck', name: 'alt' }],
        ['prs_variant_switch', { deckId: 'nogit-deck', branch: 'main' }],
      ] as const;
      for (const [name, args] of expected) {
        const env = await ui(noGit, name, args);
        const err = errOf(env);
        expect(err.code, name).toBe('E411');
        expect(noGit.isGitBusy('nogit-deck'), `${name}: gitBusy cleared`).toBe(false);
        expect(noGit.getState().gitBusy).toBeNull();
      }
      // state.git records the degradation (available:false, E411 text); the last
      // attempt (variant_switch) is in lastOperation.
      const state = noGit.getState();
      expect(state.git.available).toBe(false);
      expect(state.git.error).toContain('E411');
      expect(state.lastOperation).toMatchObject({ op: 'prs_variant_switch', ok: false, errorCode: 'E411' });
      // Read commands still validate arguments before touching git.
      expect(errOf(await ui(noGit, 'prs_history_list', { deckId: 'nogit-deck', limit: 0 })).code).toBe('E400');
      expect(errOf(await ui(noGit, 'prs_variant_create', { deckId: 'nogit-deck', name: 'Bad Name' })).code).toBe('E400');
      // No repository was created by the failed attempts, and the deck files are intact.
      expect(existsSync(join(noGitRoot, 'nogit-deck', '.git'))).toBe(false);
      expect(existsSync(join(noGitRoot, 'nogit-deck', 'deck.yaml'))).toBe(true);
      expect(readFileSync(join(noGitRoot, 'nogit-deck', 'slides', '01-bullets.html'), 'utf8')).toContain('Why algorithms matter');
    } finally {
      await noGit.close();
    }
  });

  it('E412 for a broken repository: list/show/list-variants/restore return E412 with a short message, no stack, gitBusy cleared', async () => {
    const brokenRoot = makeTempRoot('prs-history-broken-');
    const deckRoot = writeHistoryDeck(brokenRoot, 'broken-deck');
    mkdirSync(join(deckRoot, '.git'), { recursive: true });
    writeFileSync(join(deckRoot, '.git', 'HEAD'), 'not a git repository\n', 'utf8');
    const broken = new DeckService({ decksRoot: brokenRoot });
    try {
      for (const [name, args] of [
        ['prs_history_list', { deckId: 'broken-deck' }],
        ['prs_history_show', { deckId: 'broken-deck', commit: 'abcdef1' }],
        ['prs_variant_list', { deckId: 'broken-deck' }],
        ['prs_history_restore', { deckId: 'broken-deck', commit: 'abcdef1' }],
      ] as const) {
        const err = errOf(await ui(broken, name, args));
        expect(err.code, name).toBe('E412');
        expect(err.message.length, name).toBeGreaterThan(10);
        expect(err.message, name).not.toContain('\n');
        expect(err.message, name).not.toContain('    at ');
        expect(broken.isGitBusy('broken-deck'), name).toBe(false);
      }
      const state = broken.getState();
      expect(state.git.available).toBe(true);
      expect(state.git.error).toContain('E412');
      expect(existsSync(join(deckRoot, 'slides', '01-bullets.html'))).toBe(true);
    } finally {
      await broken.close();
    }
  });
});
