/**
 * T5.4 — host contract extensions of the history/variants layer (rev-ux5):
 *
 *  - M1: `prs_variant_compare` returns the text `diff` of the selected slide
 *        between A and B (+ `truncated`) and `slides` = A∪B for the UI select;
 *        E402 also carries the A∪B `slides` so the UI can recover;
 *  - M2: `prs_history_restore` returns the target (subject + shortSha), the
 *        full restore scope (`slides/`, `deck.yaml`, `theme/`, `assets/`;
 *        `export/` untouched) and `savedCurrent`/`savedCommit`;
 *  - M3: `service`/`kind:'thumbnails'` are derived from the ACTUAL changed
 *        paths (only `thumbnails/`), never from the subject; `deck: created`
 *        and `export:` stay regular (`source`) commits;
 *  - M4: the host already accepts limit 100/200 (60 commits → 50/100);
 *  - MIN-9: detached HEAD is reported (`detached`), restore/create → E412
 *        with `details.reason === 'detached-head'`, switch stays allowed;
 *  - transparency: `changedSlidesTruncated`/`changedSlidesTotal` on show.
 *
 * Real system git on temp decks only (`fixtures/**` is read, never written).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService, MAX_CHANGED_SLIDES, MAX_DIFF_CHARS, parseCatFileBatchOutput } from '@madteacher/dsh-presentation-studio/host';
import type { HistoryListResult, HistoryRestoreResult, HistoryShowResult, VariantCompareResult, VariantListResult } from '@madteacher/dsh-presentation-studio/host';

import {
  cleanupTempRoots,
  commitPathsTest,
  fastImportCommits,
  git,
  gitText,
  logEntries,
  makeTempRoot,
  seedHistoryLight,
  ui,
  type HistoryEnvelope,
} from './helpers';

/*
 * T8.2 — structural instrumentation of `prs_history_show`.
 *
 * The product talks to git only through `runGit` → `child_process.execFile`
 * (the test helpers' synchronous `execFileSync` stays untouched). Wrapping
 * `execFile` records every git argv AND the stdin written to it, so the
 * 201-slide test asserts the EXACT fixed set of git processes a show spawns
 * (`cat-file --batch` receives all 200 refs in ONE process) instead of trusting
 * a wall clock. `gitTrace.active` is switched on only around a traced show, so
 * seeding/commits are not counted. Same technique as the T5.6 compare test.
 */
interface TracedGitCall {
  args: string[];
  /** Data written to the child's stdin (`runGit` `input`), or `null`. */
  input: string | null;
}
const gitTrace = vi.hoisted(() => ({ active: false, calls: [] as { args: string[]; input: string | null }[] }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const execFile = ((file: string, args: readonly string[], options: unknown, callback?: unknown) => {
    const child = (actual.execFile as (...a: unknown[]) => import('node:child_process').ChildProcess)(file, args, options, callback);
    if (gitTrace.active && /^git(?:\.exe)?$/i.test(String(file))) {
      const call: { args: string[]; input: string | null } = { args: args.map(String), input: null };
      gitTrace.calls.push(call);
      // `runGit` feeds `input` to the child's stdin right after execFile returns; record
      // what is actually written there (T8.2: the 200 `<sha>:<path>` lines of the batch).
      const stdin = child.stdin;
      if (stdin !== null) {
        const originalEnd = stdin.end.bind(stdin);
        stdin.end = ((chunk?: unknown, ...rest: unknown[]) => {
          if (typeof chunk === 'string') call.input = chunk;
          else if (Buffer.isBuffer(chunk)) call.input = chunk.toString('utf8');
          return (originalEnd as (...a: unknown[]) => unknown)(chunk, ...rest);
        }) as typeof stdin.end;
      }
    }
    return child;
  }) as typeof actual.execFile;
  return { ...actual, execFile };
});

/*
 * T8.2: per-file budget stays 360 s (T5.6: under two parallel full verify runs
 * the slowest non-overridden test of this file measured 170.5 s). The 201-slide
 * transparency test now has a per-test budget of 180 s (was 540 s): T8.2
 * replaced its 200 sequential `git show` spawns with one `cat-file --batch`, so
 * the test takes seconds instead of ~40 s isolated / ~209 s under load.
 */
vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

let root = '';
let service: DeckService;

beforeAll(() => {
  root = makeTempRoot('prs-history-ux-');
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

/** T8.2: the git subcommand of a recorded `runGit` argv (skips the `-c key=value` global options). */
function gitVerb(call: readonly string[]): string {
  let index = 0;
  while (index < call.length && call[index] === '-c') index += 2;
  return call[index] ?? '';
}

/** T8.2: runs one `prs_history_show` and records every git process it spawns (argv + stdin). */
async function tracedShow(args: Record<string, unknown>): Promise<{ result: HistoryShowResult; calls: TracedGitCall[] }> {
  gitTrace.calls = [];
  gitTrace.active = true;
  try {
    const result = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', args), 'traced show');
    return { result, calls: gitTrace.calls.map((call) => ({ args: [...call.args], input: call.input })) };
  } finally {
    gitTrace.active = false;
  }
}

/* -------------------------------------------------------------------------- */
/* M1 — compare: diff + truncated + slides (A∪B)                              */
/* -------------------------------------------------------------------------- */

describe('T5.4 M1 — prs_variant_compare: diff, truncated and the A∪B slides list', () => {
  it('returns the unified diff of the selected slide between A and B, the A∪B slide options and truncated:false', async () => {
    const seed = await seedHistoryLight(root, 'ux-compare-deck');
    const deckId = seed.deckId;
    const created = okOf<{ current: string }>(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create alt');
    expect(created.current).toBe('variant/alt');
    // Variant edits 01, removes 03-free, adds 04-extra.
    const got = (await ui(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' })) as unknown as { source: string; hash: string };
    const edited = got.source.replace(
      'Correctness always matters more than cleverness — and so does clarity',
      'VARIANT: correctness and clarity always matter more than cleverness',
    );
    expect(edited).not.toBe(got.source);
    expect((await ui(service, 'prs_slide_source_put', { deckId, slideId: 'why-algorithms', source: edited, baseHash: got.hash })).ok).toBe(true);
    const extra = readFileSync(join(seed.root, 'slides', '02-steps.html'), 'utf8')
      .replace('id: merge-sort-steps', 'id: extra-slide')
      .replace('Merge sort step by step', 'Extra slide on the variant');
    writeFileSync(join(seed.root, 'slides', '04-extra.html'), extra, 'utf8');
    git(seed.root, ['rm', '-q', 'slides/03-free.html']);
    const committed = await commitPathsTest(seed.root, 'manual: 01-bullets', ['slides']);
    expect(committed).toMatch(/^[0-9a-f]{40}$/);
    git(seed.root, ['checkout', '-q', 'main']);
    const mainSha = seed.commits.external.sha;
    const variantSha = gitText(seed.root, ['rev-parse', 'variant/alt']);

    const both = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'why-algorithms' }), 'both');
    // M1: text diff of the selected slide between A and B (A→B direction, unified, -U3).
    expect(typeof both.diff).toBe('string');
    expect(both.diff.startsWith('diff --git a/slides/01-bullets.html b/slides/01-bullets.html')).toBe(true);
    expect(both.diff).toContain('--- a/slides/01-bullets.html');
    expect(both.diff).toContain('+++ b/slides/01-bullets.html');
    expect(both.diff).toContain('-  <li data-id="b2">Correctness always matters more than cleverness — and so does clarity</li>');
    expect(both.diff).toContain('+  <li data-id="b2">VARIANT: correctness and clarity always matter more than cleverness</li>');
    expect(both.diff).toContain('@@ ');
    expect(both.truncated).toBe(false);
    // M1: `slides` = all slide ids of A and B (A order first, then B-only), for the select.
    expect(both.slides).toEqual([
      { slideId: 'why-algorithms', title: 'Why algorithms matter', inA: true, inB: true },
      { slideId: 'merge-sort-steps', title: 'Merge sort step by step', inA: true, inB: true },
      { slideId: 'analysis-toolkit', title: 'Algorithm analysis toolkit', inA: true, inB: false },
      { slideId: 'extra-slide', title: 'Extra slide on the variant', inA: false, inB: true },
    ]);

    // Slide only in A (deleted in B): the diff is a deletion (A→B) and only A has a thumbnail.
    const deleted = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'analysis-toolkit' }), 'deleted');
    expect(deleted.a).toMatchObject({ available: true, file: 'slides/03-free.html', sha: mainSha });
    expect(deleted.b).toMatchObject({ available: false, reason: 'slide-missing', thumbUrl: null });
    expect(deleted.diff).toContain('diff --git a/slides/03-free.html b/slides/03-free.html');
    expect(deleted.diff).toContain('deleted file mode');
    expect(deleted.diff).toContain('+++ /dev/null');
    expect(deleted.truncated).toBe(false);

    // Slide only in B (added on the variant): the diff is an addition (A→B).
    const added = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'extra-slide' }), 'added');
    expect(added.a).toMatchObject({ available: false, reason: 'slide-missing' });
    expect(added.b).toMatchObject({ available: true, file: 'slides/04-extra.html' });
    expect(added.diff).toContain('new file mode');
    expect(added.diff).toContain('--- /dev/null');
    expect(added.diff).toContain('+++ b/slides/04-extra.html');
    expect(added.truncated).toBe(false);

    // Same branch A = B → empty diff, no truncation, slides still listed.
    const same = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'main', slideId: 'why-algorithms' }), 'same');
    expect(same.diff).toBe('');
    expect(same.truncated).toBe(false);
    expect(same.slides.map((s) => [s.slideId, s.inA, s.inB])).toEqual([
      ['why-algorithms', true, true],
      ['merge-sort-steps', true, true],
      ['analysis-toolkit', true, true],
    ]);
    expect(gitText(seed.root, ['rev-parse', 'main'])).toBe(mainSha);
    expect(gitText(seed.root, ['rev-parse', 'variant/alt'])).toBe(variantSha);
  });

  it('truncates the compare diff at MAX_DIFF_CHARS (truncated:true)', async () => {
    const seed = await seedHistoryLight(root, 'ux-compare-trunc');
    const deckId = seed.deckId;
    git(seed.root, ['branch', 'variant/alt']);
    git(seed.root, ['checkout', '-q', 'variant/alt']);
    const stepsFile = join(seed.root, 'slides', '02-steps.html');
    const original = readFileSync(stepsFile, 'utf8');
    const pad = '<!-- ' + 'x'.repeat(80_000) + ' -->\n';
    writeFileSync(stepsFile, original + pad, 'utf8');
    await commitPathsTest(seed.root, 'manual: huge slide', ['slides/02-steps.html']);
    git(seed.root, ['checkout', '-q', 'main']);

    const res = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'merge-sort-steps' }), 'truncated compare');
    expect(res.a.available).toBe(true);
    expect(res.b.available).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.diff.length).toBe(MAX_DIFF_CHARS);
    expect(res.slides.map((s) => s.slideId)).toContain('merge-sort-steps');
  });

  it('E402 (slide in neither branch) still carries the A∪B `slides` in details for the select', async () => {
    const seed = await seedHistoryLight(root, 'ux-compare-e402');
    const deckId = seed.deckId;
    const neither = errOf(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'main', slideId: 'ghost-slide' }));
    expect(neither.code).toBe('E402');
    expect(neither.details).toMatchObject({ slideId: 'ghost-slide', branches: ['main', 'main'] });
    const slides = (neither.details as { slides?: Array<{ slideId: string }> }).slides ?? [];
    expect(slides.map((s) => s.slideId)).toEqual(['why-algorithms', 'merge-sort-steps', 'analysis-toolkit']);
  });
});

/* -------------------------------------------------------------------------- */
/* M2 — restore response: target + scope + savedCurrent/savedCommit             */
/* -------------------------------------------------------------------------- */

describe('T5.4 M2 — prs_history_restore: target + full scope in the response', () => {
  const RESTORED = ['slides/', 'deck.yaml', 'theme/', 'assets/'];
  const UNTOUCHED = ['export/'];

  it('clean restore: target (shortSha + subject), scope (restored/untouched), savedCurrent:false, savedCommit:null, detached:false', async () => {
    const seed = await seedHistoryLight(root, 'ux-restore-scope');
    const deckId = seed.deckId;
    const res = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }), 'restore');
    expect(res.created).toBe(true);
    expect(res.target).toEqual({ sha: seed.commits.manual.sha, shortSha: seed.commits.manual.shortSha, subject: 'manual: 01-bullets' });
    expect(res.scope).toEqual({ restored: RESTORED, untouched: UNTOUCHED });
    expect(res.savedCurrent).toBe(false);
    expect(res.savedCommit).toBeNull();
    expect(res.detached).toBe(false);
    // export/ is not part of the restore scope and is still there.
    expect(gitText(seed.root, ['log', '-1', '--format=%s'])).toBe(`restore: ${seed.commits.manual.shortSha} manual: 01-bullets`);
  });

  it('pending sources are saved before the restore: savedCurrent:true + savedCommit (manual:), then the restore commit; repeat is a no-op', async () => {
    const seed = await seedHistoryLight(root, 'ux-restore-saved');
    const deckId = seed.deckId;
    const bullets = join(seed.root, 'slides', '01-bullets.html');
    writeFileSync(bullets, readFileSync(bullets, 'utf8') + '\n<!-- pending before restore -->\n', 'utf8');
    const before = logEntries(seed.root).length;
    const res = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }), 'restore pending');
    expect(res.created).toBe(true);
    expect(res.savedCurrent).toBe(true);
    expect(res.savedCommit).not.toBeNull();
    expect(res.savedCommit).toMatchObject({ source: 'manual', subject: 'manual: 01-bullets' });
    expect(res.savedCommit!.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(res.target).toEqual({ sha: seed.commits.manual.sha, shortSha: seed.commits.manual.shortSha, subject: 'manual: 01-bullets' });
    expect(res.scope).toEqual({ restored: RESTORED, untouched: UNTOUCHED });
    expect(res.detached).toBe(false);
    const entries = logEntries(seed.root);
    expect(entries.length).toBe(before + 2);
    // The saved current state is an ancestor of the new restore commit.
    expect(entries[entries.length - 2]?.sha).toBe(res.savedCommit!.sha);
    expect(entries[entries.length - 1]?.sha).toBe(res.commit.sha);
    expect(entries[entries.length - 1]?.subject).toBe(`restore: ${seed.commits.manual.shortSha} manual: 01-bullets`);
    // The pending edit is recoverable from the manual: commit.
    expect(String(git(seed.root, ['show', `${res.savedCommit!.sha}:slides/01-bullets.html`]))).toContain('pending before restore');

    // Repeat the same restore: the content already matches → no-op, no new commit, savedCurrent:false.
    const repeat = okOf<HistoryRestoreResult>(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }), 'repeat');
    expect(repeat.created).toBe(false);
    expect(repeat.savedCurrent).toBe(false);
    expect(repeat.savedCommit).toBeNull();
    expect(repeat.target).toEqual(res.target);
    expect(repeat.scope).toEqual({ restored: RESTORED, untouched: UNTOUCHED });
    expect(logEntries(seed.root).length).toBe(before + 2);
  });
});

/* -------------------------------------------------------------------------- */
/* M3 — service commits by actual paths                                        */
/* -------------------------------------------------------------------------- */

describe('T5.4 M3 — service commits are detected by actual paths (only thumbnails/)', () => {
  it('list + show mark thumbnails-only commits as service/kind:thumbnails; deck:created, export:, external:, empty and content commits stay source', async () => {
    const seed = await seedHistoryLight(root, 'ux-service-deck');
    const deckId = seed.deckId;
    // 1) only thumbnails/ → service
    mkdirSync(join(seed.root, 'thumbnails'), { recursive: true });
    const thumbFile = join(seed.root, 'thumbnails', '01.png');
    writeFileSync(thumbFile, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('v1')]));
    await commitPathsTest(seed.root, 'manual: thumbnails', ['thumbnails']);
    // 2) content → source
    const bullets = join(seed.root, 'slides', '01-bullets.html');
    writeFileSync(bullets, readFileSync(bullets, 'utf8') + '\n<!-- ux service deck -->\n', 'utf8');
    const contentSha = await commitPathsTest(seed.root, 'manual: 01-bullets', ['slides/01-bullets.html']);
    // 3) only thumbnails again → service
    writeFileSync(thumbFile, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('v2')]));
    const service2 = await commitPathsTest(seed.root, 'manual: thumbnails', ['thumbnails']);
    // 4) an EMPTY commit is not a thumbnails-only change → source
    git(seed.root, ['config', 'user.name', 'Presentation Studio']);
    git(seed.root, ['config', 'user.email', 'prs@localhost']);
    git(seed.root, ['commit', '-q', '--allow-empty', '-m', 'manual: empty']);
    const emptySha = gitText(seed.root, ['rev-parse', 'HEAD']);

    const list = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'list');
    expect(list.detached).toBe(false);
    const rows = list.commits.map((c) => [c.sha, c.subject, c.kind, c.service]);
    expect(rows).toEqual([
      [emptySha, 'manual: empty', 'source', false],
      [service2, 'manual: thumbnails', 'thumbnails', true],
      [contentSha, 'manual: 01-bullets', 'source', false],
      [list.commits[3]?.sha, 'manual: thumbnails', 'thumbnails', true],
      [seed.commits.external.sha, 'external: 03-free', 'source', false],
      [seed.commits.export.sha, 'export: html,pdf', 'source', false],
      [seed.commits.agent.sha, 'agent: add scaling comparison', 'source', false],
      [seed.commits.manual.sha, 'manual: 01-bullets', 'source', false],
      [seed.commits.deck.sha, 'deck: created', 'source', false],
    ]);
    for (const commit of list.commits) {
      expect(typeof commit.service).toBe('boolean');
      expect(['thumbnails', 'source']).toContain(commit.kind);
      expect(commit.kind === 'thumbnails').toBe(commit.service);
    }

    // Detail of the thumbnails-only commit: service:true, no changed slides/files (thumbnails are noise).
    const svc = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', { deckId, commit: service2 }), 'show service');
    expect(svc.commit).toMatchObject({ sha: service2, subject: 'manual: thumbnails', kind: 'thumbnails', service: true });
    expect(svc.commit.changed).toEqual([]);
    expect(svc.commit.changedSlides).toEqual([]);
    expect(svc.slide).toBeNull();
    // Content commit detail → source.
    const content = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', { deckId, commit: contentSha }), 'show content');
    expect(content.commit).toMatchObject({ kind: 'source', service: false });
    expect(content.commit.changedSlides).toHaveLength(1);
    // Root `deck: created` stays the anchor: it touches content, hence source.
    const rootShow = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', { deckId, commit: seed.commits.deck.sha }), 'show root');
    expect(rootShow.commit).toMatchObject({ subject: 'deck: created', kind: 'source', service: false });
    // `external:` touches slides only → source too.
    const externalShow = okOf<HistoryShowResult>(await ui(service, 'prs_history_show', { deckId, commit: seed.commits.external.sha }), 'show external');
    expect(externalShow.commit).toMatchObject({ kind: 'source', service: false });
  });

  it('limit 100 returns all 60 commits (host side of the «Показать ещё» 50→100 pagination); limit 50 hasMore + keeps service flags', async () => {
    const seed = await seedHistoryLight(root, 'ux-paging-deck');
    const deckId = seed.deckId;
    // T5.6: 55 more real commits (60 in total incl. the 5 seed commits) through ONE
    // `git fast-import` + `git reset --hard` instead of 55 sequential
    // `commitPaths` runs (~385 git spawns). Every note commit changes only
    // `assets/paging-notes.txt` (source, not service), exactly as before.
    fastImportCommits(
      seed.root,
      'main',
      Array.from({ length: 55 }, (_, index) => ({
        subject: `manual: note ${index + 1}`,
        files: { 'assets/paging-notes.txt': `note ${index + 1}\n` },
      })),
      { from: seed.commits.external.sha },
    );
    expect(gitText(seed.root, ['rev-list', '--count', 'HEAD'])).toBe('60');
    expect(gitText(seed.root, ['status', '--porcelain'])).toBe('');
    const first = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'first page');
    expect(first.commits).toHaveLength(50);
    expect(first.hasMore).toBe(true);
    const more = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId, limit: 100 }), 'second page');
    expect(more.commits).toHaveLength(60);
    expect(more.hasMore).toBe(false);
    expect(more.commits.every((c) => c.kind === 'source' && c.service === false)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* MIN-9 — detached HEAD                                                       */
/* -------------------------------------------------------------------------- */

describe('T5.4 MIN-9 — detached HEAD: reported, restore/create → E412 with details.reason, switch allowed', () => {
  it('detached: list/variant_list report detached:true; restore + create → E412 details.reason=detached-head; switch to a branch works', async () => {
    const seed = await seedHistoryLight(root, 'ux-detached-deck');
    const deckId = seed.deckId;
    // Normal state first.
    const normalList = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'normal list');
    const normalVariants = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId }), 'normal variants');
    expect(normalList.detached).toBe(false);
    expect(normalVariants.detached).toBe(false);
    expect(normalVariants.current).toBe('main');

    git(seed.root, ['checkout', '-q', '--detach', 'HEAD']);
    const head = gitText(seed.root, ['rev-parse', 'HEAD']);
    expect(head).toBe(seed.commits.external.sha);

    const list = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'detached list');
    expect(list.detached).toBe(true);
    expect(list.currentBranch).toBeNull();
    expect(list.head).toBe(head);
    expect(list.commits).toHaveLength(5);
    const variants = okOf<VariantListResult>(await ui(service, 'prs_variant_list', { deckId }), 'detached variants');
    expect(variants.detached).toBe(true);
    expect(variants.current).toBeNull();
    expect(variants.base).toBe('main');
    expect(variants.branches.every((b) => b.current === false)).toBe(true);

    // Restore in detached HEAD → E412 with a clear reason; nothing changes, the lock is released.
    const restore = errOf(await ui(service, 'prs_history_restore', { deckId, commit: seed.commits.manual.sha }));
    expect(restore.code).toBe('E412');
    expect(restore.details).toMatchObject({ reason: 'detached-head' });
    expect(restore.message).toMatch(/detached|не на ветке/i);
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(head);
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(logEntries(seed.root)).toHaveLength(5);

    // Create variant in detached HEAD → E412 with the same reason; no branch appears.
    const create = errOf(await ui(service, 'prs_variant_create', { deckId, name: 'never' }));
    expect(create.code).toBe('E412');
    expect(create.details).toMatchObject({ reason: 'detached-head' });
    expect(create.message).toMatch(/detached|не на ветке/i);
    expect(gitText(seed.root, ['branch', '--list', 'variant/never'])).toBe('');
    expect(service.isGitBusy(deckId)).toBe(false);
    expect(gitText(seed.root, ['rev-parse', 'HEAD'])).toBe(head);

    // Switch is allowed from a detached HEAD.
    const switched = okOf<{ current: string; deck: { id: string } }>(await ui(service, 'prs_variant_switch', { deckId, branch: 'main' }), 'switch from detached');
    expect(switched.current).toBe('main');
    expect(switched.deck.id).toBe(deckId);
    expect(gitText(seed.root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
    const after = okOf<HistoryListResult>(await ui(service, 'prs_history_list', { deckId }), 'after switch');
    expect(after.detached).toBe(false);
    expect(after.currentBranch).toBe('main');
  });
});

/* -------------------------------------------------------------------------- */
/* Transparency — changedSlidesTruncated / changedSlidesTotal                   */
/* -------------------------------------------------------------------------- */

describe('T5.4 transparency — changedSlidesTruncated / changedSlidesTotal on prs_history_show', () => {
  // T8.2: per-test budget 540 s → 180 s (file-level stays 360 s). The 200
  // sequential `git show` spawns are replaced by ONE `git diff-tree --name-status`
  // (list) + ONE `git cat-file --batch` (all sources), so the test takes seconds
  // instead of ~40 s isolated / ~209 s under load (T5.6). Payload assertions are
  // unchanged (200 of 201 shown, total 201, truncated true; small commit not
  // truncated); the structural trace below is the invariant for the git work.
  it('a commit with 201 changed slides: first 200 are shown, changedSlidesTotal:201, changedSlidesTruncated:true; fixed git processes; small commits say false', async () => {
    const seed = await seedHistoryLight(root, 'ux-many-slides');
    const deckId = seed.deckId;
    const base = readFileSync(join(seed.root, 'slides', '02-steps.html'), 'utf8');
    // T5.6: the 201 added slides are committed by ONE `git fast-import` commit
    // (+ `git reset --hard`) instead of writing 201 files and running
    // `git add`/`commit`/4 inspections (~7 spawns + hashing 201 files).
    const bulkFiles: Record<string, string> = {};
    for (let i = 4; i <= 204; i += 1) {
      const nn = String(i).padStart(2, '0');
      const body = base.replace('id: merge-sort-steps', `id: bulk-${i}`).replace('Merge sort step by step', `Bulk slide ${i}`);
      bulkFiles[`slides/${nn}-bulk-${i}.html`] = body;
    }
    const bulk = fastImportCommits(seed.root, 'main', [{ subject: 'agent: bulk slides', files: bulkFiles }], {
      from: seed.commits.external.sha,
    });
    const bulkSha = bulk.tip;

    /*
     * T8.2 structural contract for ONE `prs_history_show` without `slideId` —
     * exactly these 6 git processes, whatever the number of changed slides:
     *
     *   1–2  ensureGitLocked → isGitRepo: rev-parse --show-toplevel, rev-parse --absolute-git-dir
     *   3    resolveCommit: rev-parse --verify <sha>^{commit}
     *   4    readCommitRecord: show -s --format=… <sha>
     *   5    changed paths + service flag: diff-tree -r -c --root --no-commit-id --name-status --no-renames -z <sha>
     *   6    sources of all listed slides: cat-file --batch (stdin: one <sha>:<path> per line)
     *
     * Before T8.2 the same call spawned 206 processes for 201 changed slides:
     * 6 fixed ones (2 repo probes, resolve, metadata, `show --name-only` for
     * `service`, `show --name-status` list) + 200 × `git show <sha>:<path>`;
     * a one-slide commit took 7 (the same 6 + 1 blob). T8.2 reads the list and
     * the sources in the last two spawns (diff-tree + cat-file --batch) instead
     * of the two list/detail `git show`s + 200 blob `git show`s.
     */
    const SHOW_FIXED_VERBS = ['rev-parse', 'rev-parse', 'rev-parse', 'show', 'diff-tree', 'cat-file'];
    const byVerb = (calls: readonly TracedGitCall[], verb: string): TracedGitCall[] => calls.filter((call) => gitVerb(call.args) === verb);
    const argsAfterVerb = (call: TracedGitCall, verb: string): string[] => call.args.slice(call.args.indexOf(verb) + 1);

    const big = await tracedShow({ deckId, commit: bulkSha });
    const show = big.result;
    expect(show.commit.changedSlides).toHaveLength(MAX_CHANGED_SLIDES);
    expect(show.commit.changedSlidesTotal).toBe(201);
    expect(show.commit.changedSlidesTruncated).toBe(true);
    expect(show.commit.changedSlides[0]?.file).toBe('slides/04-bulk-4.html');
    expect(show.commit.changedSlides[MAX_CHANGED_SLIDES - 1]?.file).toBe('slides/203-bulk-203.html');
    // The 201st slide is not among the returned entries, but it is counted.
    expect(show.commit.changedSlides.some((s) => s.file === 'slides/204-bulk-204.html')).toBe(false);

    // EXACT fixed git-process structure for the 201-slide commit.
    expect(big.calls.map((call) => gitVerb(call.args)), `traced git calls: ${JSON.stringify(big.calls.map((call) => call.args))}`).toEqual(SHOW_FIXED_VERBS);
    // 2 repo-boundary probes + the commit resolution; nothing per-slide.
    expect(byVerb(big.calls, 'rev-parse').map((call) => call.args[call.args.length - 1])).toEqual([
      '--show-toplevel',
      '--absolute-git-dir',
      `${bulkSha}^{commit}`,
    ]);
    // ONE `show -s` for the commit metadata — never a `git show` per slide.
    const showCalls = byVerb(big.calls, 'show');
    expect(showCalls).toHaveLength(1);
    expect(argsAfterVerb(showCalls[0] as TracedGitCall, 'show')[0]).toBe('-s');
    expect(showCalls[0]?.args[showCalls[0].args.length - 1]).toBe(bulkSha);
    // ONE diff-tree: recursive name-status, root-safe, combined for merges, no renames, NUL records.
    const diffTreeCalls = byVerb(big.calls, 'diff-tree');
    expect(diffTreeCalls).toHaveLength(1);
    expect(argsAfterVerb(diffTreeCalls[0] as TracedGitCall, 'diff-tree')).toEqual([
      '-r',
      '-c',
      '--root',
      '--no-commit-id',
      '--name-status',
      '--no-renames',
      '-z',
      bulkSha,
    ]);
    // ONE `cat-file --batch` carrying exactly the first 200 slides in deck order — not the truncated 201st.
    const batchCalls = byVerb(big.calls, 'cat-file');
    expect(batchCalls).toHaveLength(1);
    expect(argsAfterVerb(batchCalls[0] as TracedGitCall, 'cat-file')).toEqual(['--batch']);
    const batchRefs = (batchCalls[0]?.input ?? '').split('\n').filter((line) => line !== '');
    expect(batchRefs).toHaveLength(MAX_CHANGED_SLIDES);
    expect(batchRefs[0]).toBe(`${bulkSha}:slides/04-bulk-4.html`);
    expect(batchRefs[MAX_CHANGED_SLIDES - 1]).toBe(`${bulkSha}:slides/203-bulk-203.html`);
    expect(batchRefs.every((ref) => ref.startsWith(`${bulkSha}:slides/`) && ref.endsWith('.html'))).toBe(true);
    expect(batchRefs.some((ref) => ref.endsWith('slides/204-bulk-204.html'))).toBe(false);
    // The sources really came from that batch: front matter of the first and the 200th shown slide.
    expect(show.commit.changedSlides[0]).toMatchObject({ slideId: 'bulk-4', title: 'Bulk slide 4' });
    expect(show.commit.changedSlides[MAX_CHANGED_SLIDES - 1]).toMatchObject({ slideId: 'bulk-203', title: 'Bulk slide 203' });

    // A small commit is not truncated — and spawns exactly the SAME 6 git processes:
    // the count does not depend on the number of changed slides (1 vs 201).
    const smallTrace = await tracedShow({ deckId, commit: seed.commits.agent.sha });
    const small = smallTrace.result;
    expect(small.commit.changedSlides).toHaveLength(1);
    expect(small.commit.changedSlidesTotal).toBe(1);
    expect(small.commit.changedSlidesTruncated).toBe(false);
    expect(smallTrace.calls.map((call) => gitVerb(call.args))).toEqual(SHOW_FIXED_VERBS);
    const smallBatch = byVerb(smallTrace.calls, 'cat-file');
    expect(smallBatch).toHaveLength(1);
    expect(smallBatch[0]?.input).toBe(`${seed.commits.agent.sha}:slides/01-bullets.html\n`);
    expect(byVerb(smallTrace.calls, 'show')).toHaveLength(1);
    expect(small.commit.changedSlides[0]).toMatchObject({ slideId: 'why-algorithms', title: 'Why algorithms matter' });

    // With `slideId`: the same 6 processes + ONE `git show … -U3 <sha> -- <file>` diff = 7.
    const diffTrace = await tracedShow({ deckId, commit: seed.commits.agent.sha, slideId: 'why-algorithms' });
    expect(diffTrace.result.slide?.slideId).toBe('why-algorithms');
    expect(diffTrace.result.slide?.diff).toContain('+  <li data-id="b5">');
    expect(diffTrace.calls.map((call) => gitVerb(call.args))).toEqual([...SHOW_FIXED_VERBS, 'show']);
    const diffShow = diffTrace.calls[diffTrace.calls.length - 1];
    expect(diffShow?.input).toBeNull();
    expect(diffShow?.args).toContain('-U3');
    expect(diffShow?.args.slice(-3)).toEqual([seed.commits.agent.sha, '--', 'slides/01-bullets.html']);
    expect(byVerb(diffTrace.calls, 'cat-file')).toHaveLength(1);
  }, 180_000);
});

/* -------------------------------------------------------------------------- */
/* T8.2 — `git cat-file --batch` protocol parser                                */
/* -------------------------------------------------------------------------- */

describe('T8.2 — parseCatFileBatchOutput: cat-file --batch replies (one <sha>:<path> per input line)', () => {
  const A = 'a'.repeat(40);
  const B = 'b'.repeat(40);
  const REF_A = `${A}:slides/01-a.html`;
  const REF_MISSING = `${A}:slides/02-gone.html`;
  const REF_B = `${B}:slides/03-b.html`;
  const REF_TREE = `${A}:slides`;
  const REF_BINARY = `${A}:slides/04-bin.html`;
  const REFS = [REF_A, REF_MISSING, REF_B, REF_TREE, REF_BINARY];
  const response = (oid: string, type: string, content: Buffer | string): Buffer => {
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    return Buffer.concat([Buffer.from(`${oid} ${type} ${bytes.length}\n`, 'ascii'), bytes, Buffer.from('\n', 'ascii')]);
  };

  it('maps found blobs by ref, slices binary content by the declared byte size and skips `missing`/non-blob replies', () => {
    const text = '---\nid: a\ntitle: A\n---\n<p>a</p>\n';
    const binary = Buffer.concat([
      Buffer.from('---\nid: bin\ntitle: Bin\n---\n', 'utf8'),
      Buffer.from([0x00, 0xff, 0xfe, 0x0a]),
      // Header-looking bytes INSIDE the content: a line-based parser would desync here.
      Buffer.from(`\n${B} blob 5\nhello\n${REF_B} missing\n`, 'utf8'),
      Buffer.from([0x00, 0x0d, 0x80]), // no trailing newline: cat-file still terminates the record with one LF
    ]);
    const treeBytes = Buffer.from([0x31, 0x30, 0x30, 0x36, 0x34, 0x34, 0x20, 0x30, 0x31, 0x2d, 0x61, 0x2e, 0x68, 0x74, 0x6d, 0x6c, 0x00, 0x01, 0x02]);
    const out = Buffer.concat([
      response(A, 'blob', text),
      Buffer.from(`${REF_MISSING} missing\n`, 'utf8'),
      response(B, 'blob', '---\nid: b\n---\n'),
      response(A, 'tree', treeBytes),
      response(A, 'blob', binary),
    ]);
    const parsed = parseCatFileBatchOutput(out, REFS);
    expect(parsed).not.toBeNull();
    expect([...(parsed?.keys() ?? [])]).toEqual([REF_A, REF_B, REF_BINARY]);
    expect(parsed?.get(REF_A)).toBe(text);
    expect(parsed?.get(REF_B)).toBe('---\nid: b\n---\n');
    // Byte-exact content: the embedded fake headers survive as decoded text; NUL/invalid bytes decode as UTF-8.
    expect(parsed?.get(REF_BINARY)).toBe(binary.toString('utf8'));
    expect(parsed?.get(REF_BINARY)).toContain(`${REF_B} missing`);
    expect(parsed?.has(REF_MISSING)).toBe(false);
    expect(parsed?.has(REF_TREE)).toBe(false);
    // Empty request → empty map (and no spawn in the product path).
    expect(parseCatFileBatchOutput(Buffer.alloc(0), [])?.size).toBe(0);
  });

  it('returns null for anything that is not the expected protocol (the product then falls back to per-slide git show)', () => {
    const good = response(A, 'blob', 'x');
    const cases: Array<[string, Buffer, string[]]> = [
      ['empty output for a requested ref', Buffer.alloc(0), [REF_A]],
      ['garbage header', Buffer.from('fatal: not a git repository\n'), [REF_A]],
      ['short object id', Buffer.from(`${'a'.repeat(7)} blob 1\nx\n`), [REF_A]],
      ['content shorter than the declared size', Buffer.from(`${A} blob 10\nshort\n`), [REF_A]],
      ['content not terminated by LF', Buffer.from(`${A} blob 1\nx`), [REF_A]],
      ['unknown object type', Buffer.from(`${A} weird 0\n\n`), [REF_A]],
      ['missing reply echoing some other input', Buffer.from(`${A}:slides/other.html missing\n`), [REF_A]],
      ['trailing bytes after the last reply', Buffer.concat([good, Buffer.from('extra\n')]), [REF_A]],
      ['fewer replies than refs', good, [REF_A, REF_B]],
      ['more replies than refs', Buffer.concat([good, good]), [REF_A]],
      ['ambiguous reply', Buffer.from(`${A}:slides/x.html ambiguous\n`), [REF_A]],
    ];
    for (const [why, out, refs] of cases) {
      expect(parseCatFileBatchOutput(out, refs), why).toBeNull();
    }
  });
});
