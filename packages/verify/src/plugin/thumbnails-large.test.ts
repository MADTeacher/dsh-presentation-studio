/**
 * T7.4 — hi-res thumbnails in REAL decks (host integration, real git + real build).
 *
 * Red before T7.4: `openDeck` / `commitSource` built only `thumbnails/NN.png`
 * (320×180), so `thumbnails/large/NN.png` existed only on the T5.5 stand and
 * `prs_variant_compare` returned no `thumbLargeUrl` for real decks — compare and
 * zoom fell back to the blurred 320 px cover. Now the host build enables
 * `thumbnailsLarge` next to every regular thumbnail build:
 *   1. `openDeck` writes `thumbnails/large/NN.png` (1280×720) for every slide;
 *   2. the `manual: thumbnails` service commit (the pre-branch-change bookkeeping)
 *      carries `thumbnails/large/**` together with the 320 px covers and is still
 *      classified `kind:'thumbnails'` / `service:true`; the agent commit carries
 *      the changed hi-res render too;
 *   3. `prs_variant_compare` exposes `thumbLargeUrl` on both sides and the
 *      `thumb/<NN>-large.png` route serves the committed 1280×720 PNG (the 320 px
 *      `thumbUrl` covers stay unchanged);
 *   4. detached HEAD is safe: `openDeck` rebuilds the large renders without
 *      creating a commit, moving HEAD or leaving the worktree dirty.
 *
 * Real Chromium is used through `DeckService` (same as `host-service.test.ts`);
 * a 3-slide mini deck keeps it fast. Temp dirs only.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DECK_GITATTRIBUTES, DECK_GITIGNORE, SOURCE_PATHS, commitPaths, runGit } from '@prs/core';
import { DeckService, readCommitThumbnail, runUiCommand } from '@madteacher/dsh-presentation-studio/host';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const FIXTURE_BASIC = join(REPO_ROOT, 'fixtures', 'decks', 'basic');
const DECK_ID = 'hires-deck';

let root = '';
let deckRoot = '';
let service: DeckService;

/** IHDR dimensions of a PNG buffer. */
function pngSize(buf: Buffer): { width: number; height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 24 || signature.some((byte, i) => buf[i] !== byte)) throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

interface UiEnvelope {
  ok: boolean;
  [key: string]: unknown;
}

async function ui(name: string, args: unknown = {}): Promise<UiEnvelope> {
  return (await runUiCommand(service, name, JSON.stringify(args), 't74-session', false)) as unknown as UiEnvelope;
}

async function gitText(args: readonly string[]): Promise<string> {
  const result = await runGit(deckRoot, args);
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8');
}

async function gitBuffer(args: readonly string[]): Promise<Buffer> {
  const result = await runGit(deckRoot, args, { encoding: 'buffer' });
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  if (!Buffer.isBuffer(result.stdout)) throw new Error('git output is not a buffer');
  return result.stdout;
}

/** Files changed in a commit (`diff-tree --root`, NUL-separated, untouched by rename detection). */
async function commitFiles(sha: string): Promise<string[]> {
  const raw = await gitText(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', '--root', sha]);
  return raw.split('\0').filter((name) => name !== '').sort();
}

/** Writes the 3-slide deck (title, bullets, steps from the basic fixture) and commits the sources. */
async function seedDeck(): Promise<void> {
  deckRoot = join(root, DECK_ID);
  mkdirSync(join(deckRoot, 'slides'), { recursive: true });
  writeFileSync(
    join(deckRoot, 'deck.yaml'),
    ['format: 1', `id: ${DECK_ID}`, 'title: Hi-res deck', 'theme: default', 'aspect: "16:9"', ''].join('\n'),
    'utf8',
  );
  writeFileSync(join(deckRoot, '.gitignore'), DECK_GITIGNORE, 'utf8');
  writeFileSync(join(deckRoot, '.gitattributes'), DECK_GITATTRIBUTES, 'utf8');
  for (const [from, to] of [
    ['01-title.html', '01-title.html'],
    ['03-bullets.html', '02-bullets.html'],
    ['11-steps.html', '03-steps.html'],
  ] as const) {
    writeFileSync(join(deckRoot, 'slides', to), readFileSync(join(FIXTURE_BASIC, 'slides', from), 'utf8'), 'utf8');
  }
  await runGit(deckRoot, ['init', '-q', '-b', 'main']);
  const init = await commitPaths(deckRoot, { message: 'deck: created', paths: [...SOURCE_PATHS] });
  expect(init.committed, `init: ${init.error?.message ?? init.reason ?? ''}`).toBe(true);
}

beforeAll(async () => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-hires-')));
  service = new DeckService({ decksRoot: root });
  await seedDeck();
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (root !== '') rmSync(root, { recursive: true, force: true });
});

describe('T7.4 — hi-res thumbnails in real decks: build, service commits, compare 1280, detached-safe', () => {
  const LARGE = ['thumbnails/large/01.png', 'thumbnails/large/02.png', 'thumbnails/large/03.png'];
  const SMALL = ['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png'];
  let rootSha = '';
  let manualSha = '';
  let variantSha = '';

  it('openDeck builds thumbnails/large/NN.png 1280×720 next to the 320 px covers; before they are committed compare has no thumbLargeUrl', async () => {
    const opened = await ui('prs_deck_open', { deckId: DECK_ID });
    expect(opened.ok, `openDeck: ${JSON.stringify(opened.error ?? '')}`).toBe(true);
    const deck = opened['deck'] as { slides: Array<{ id: string; thumbUrl: string | null }> };
    expect(deck.slides).toHaveLength(3);

    for (const [index, rel] of LARGE.entries()) {
      const bytes = readFileSync(join(deckRoot, rel));
      expect(pngSize(bytes), rel).toEqual({ width: 1280, height: 720 });
      expect(bytes.length, rel).toBeGreaterThan(5_000);
      const small = readFileSync(join(deckRoot, SMALL[index]!));
      expect(pngSize(small), SMALL[index]).toEqual({ width: 320, height: 180 });
      expect(small.equals(bytes), `${rel} differs from the 320 px cover`).toBe(false);
    }
    // The list/view still uses the 320 px covers (no API change there).
    expect(deck.slides.map((slide) => slide.thumbUrl)).toEqual([
      expect.stringMatching(/\/presentation-studio\/thumbs\/hires-deck\/01\.png\?v=/),
      expect.stringMatching(/\/presentation-studio\/thumbs\/hires-deck\/02\.png\?v=/),
      expect.stringMatching(/\/presentation-studio\/thumbs\/hires-deck\/03\.png\?v=/),
    ]);

    // The fresh build is untracked (no commit yet) → the root commit has no large renders.
    rootSha = (await gitText(['rev-parse', 'main'])).trim();
    const before = await ui('prs_variant_compare', { deckId: DECK_ID, a: 'main', b: 'main', slideId: 'why-algorithms' });
    expect(before.ok).toBe(true);
    const side = before['a'] as Record<string, unknown>;
    expect(side['thumbUrl']).toBe(`/presentation-studio/history/${DECK_ID}/thumb/02.png?ref=${rootSha}`);
    expect(side).not.toHaveProperty('thumbLargeUrl');
    expect((await gitText(['status', '--porcelain']))).toContain('?? thumbnails/');
  });

  it('manual: thumbnails (pre-branch bookkeeping) commits thumbnails/large/** and stays a thumbnails-only service commit; an agent commit carries the changed large render; compare exposes and serves 1280', async () => {
    // Creating a variant first commits the pending thumbnails on main as `manual: thumbnails`.
    expect(manualSha).toBe('');
    const created = await ui('prs_variant_create', { deckId: DECK_ID, name: 'alt', switch: true });
    expect(created.ok, `variant_create: ${JSON.stringify(created.error ?? '')}`).toBe(true);
    expect(created).toMatchObject({ branch: 'variant/alt', created: true, switched: true });
    manualSha = (await gitText(['rev-parse', 'main'])).trim();
    expect(manualSha).not.toBe(rootSha);
    expect((await gitText(['log', '-1', '--format=%s', 'main'])).trim()).toBe('manual: thumbnails');
    expect(await commitFiles(manualSha)).toEqual([...LARGE, ...SMALL].sort());
    expect((await gitText(['log', '-1', '--format=%s'])).trim()).toBe('manual: thumbnails');

    // Still a service commit recognised by its actual paths (`thumbnails/**`, large included).
    const listed = await ui('prs_history_list', { deckId: DECK_ID });
    expect(listed.ok).toBe(true);
    const commits = listed['commits'] as Array<{ sha: string; subject: string; kind?: string; service?: boolean }>;
    const serviceRow = commits.find((commit) => commit.sha === manualSha);
    expect(serviceRow, 'manual: thumbnails listed').toBeDefined();
    expect(serviceRow).toMatchObject({ subject: 'manual: thumbnails', kind: 'thumbnails', service: true });

    // Edit the bullets slide on variant/alt → the agent commit rebuilds the changed renders.
    const got = (await ui('prs_slide_source_get', { deckId: DECK_ID, slideId: 'why-algorithms' })) as unknown as { ok: boolean; source: string; hash: string };
    expect(got.ok).toBe(true);
    const edited = got.source.replace(
      'Correctness always matters more than cleverness',
      'VARIANT HI-RES: correctness always matters more than cleverness',
    );
    expect(edited).not.toBe(got.source);
    const put = await ui('prs_slide_source_put', { deckId: DECK_ID, slideId: 'why-algorithms', source: edited, baseHash: got.hash });
    expect(put.ok, `source_put: ${JSON.stringify(put.error ?? '')}`).toBe(true);
    const agentOutcome = await service.commitSource(DECK_ID, 'agent', { description: 'variant hi-res edit' });
    expect(agentOutcome).toMatchObject({ committed: true, subject: 'agent: variant hi-res edit' });
    variantSha = (await gitText(['rev-parse', 'variant/alt'])).trim();
    expect(variantSha).toBe(agentOutcome.sha);
    // Bullets is slide 02: the variant text changed thumbnails/02.png and its 1280 px render.
    const agentFiles = await commitFiles(variantSha);
    expect(agentFiles).toEqual(['slides/02-bullets.html', 'thumbnails/02.png', 'thumbnails/large/02.png']);

    // Compare main ↔ variant/alt: both sides advertise their OWN hi-res URL, covers stay 320 px.
    const cmp = await ui('prs_variant_compare', { deckId: DECK_ID, a: 'main', b: 'variant/alt', slideId: 'why-algorithms' });
    expect(cmp.ok, `compare: ${JSON.stringify(cmp.error ?? '')}`).toBe(true);
    const a = cmp['a'] as Record<string, unknown>;
    const b = cmp['b'] as Record<string, unknown>;
    expect(a['thumbUrl']).toBe(`/presentation-studio/history/${DECK_ID}/thumb/02.png?ref=${manualSha}`);
    expect(b['thumbUrl']).toBe(`/presentation-studio/history/${DECK_ID}/thumb/02.png?ref=${variantSha}`);
    expect(a['thumbLargeUrl']).toBe(`/presentation-studio/history/${DECK_ID}/thumb/02-large.png?ref=${manualSha}`);
    expect(b['thumbLargeUrl']).toBe(`/presentation-studio/history/${DECK_ID}/thumb/02-large.png?ref=${variantSha}`);

    // The compare route serves the committed hi-res PNG for each side (real 1280×720, the variant differs).
    const largeA = await readCommitThumbnail(service, DECK_ID, manualSha, '02-large');
    const largeB = await readCommitThumbnail(service, DECK_ID, variantSha, '02-large');
    expect(largeA.ok, 'main large readable').toBe(true);
    expect(largeB.ok, 'variant large readable').toBe(true);
    if (largeA.ok && largeB.ok) {
      expect(pngSize(largeA.data)).toEqual({ width: 1280, height: 720 });
      expect(pngSize(largeB.data)).toEqual({ width: 1280, height: 720 });
      expect(largeA.data.equals(await gitBuffer(['show', `${manualSha}:thumbnails/large/02.png`]))).toBe(true);
      expect(largeB.data.equals(await gitBuffer(['show', `${variantSha}:thumbnails/large/02.png`]))).toBe(true);
      expect(largeA.data.equals(largeB.data), 'variant hi-res differs from main (its own text)').toBe(false);
    }
    // The regular cover route still serves 320×180 (list/grid fallback unchanged).
    const cover = await readCommitThumbnail(service, DECK_ID, manualSha, '02');
    expect(cover.ok).toBe(true);
    if (cover.ok) expect(pngSize(cover.data)).toEqual({ width: 320, height: 180 });
  });

  it('detached-safe: openDeck on a detached HEAD rebuilds the 1280 px renders without committing, moving HEAD or dirtying the worktree', async () => {
    expect(manualSha).not.toBe('');
    expect(variantSha).not.toBe('');
    // Detach at main's tip (the worktree then matches that commit's content + large renders).
    const detached = await runGit(deckRoot, ['checkout', '-q', '--detach', manualSha]);
    expect(detached.ok, `detach: ${detached.stderr}`).toBe(true);
    expect((await runGit(deckRoot, ['symbolic-ref', '--short', 'HEAD'])).ok, 'HEAD is detached').toBe(false);
    const headBefore = (await gitText(['rev-parse', 'HEAD'])).trim();
    const countBefore = (await gitText(['rev-list', '--count', 'HEAD'])).trim();
    const statusBefore = await gitText(['status', '--porcelain']);

    const reopened = await ui('prs_deck_open', { deckId: DECK_ID });
    expect(reopened.ok, `openDeck detached: ${JSON.stringify(reopened.error ?? '')}`).toBe(true);
    expect((reopened['deck'] as { slides: unknown[] }).slides).toHaveLength(3);

    // Large renders are on disk at 1280×720 and identical to the committed main blobs.
    for (const [index, rel] of LARGE.entries()) {
      const bytes = readFileSync(join(deckRoot, rel));
      expect(pngSize(bytes), rel).toEqual({ width: 1280, height: 720 });
      expect(bytes.equals(await gitBuffer(['show', `${manualSha}:${rel}`])), `${rel} is the committed render`).toBe(true);
      expect(pngSize(readFileSync(join(deckRoot, SMALL[index]!))), SMALL[index]).toEqual({ width: 320, height: 180 });
    }
    // No commit was created, HEAD did not move, the branch-less state is intact and the worktree is clean.
    expect((await gitText(['rev-parse', 'HEAD'])).trim()).toBe(headBefore);
    expect((await gitText(['rev-list', '--count', 'HEAD'])).trim()).toBe(countBefore);
    expect((await gitText(['log', '-1', '--format=%s'])).trim()).toBe('manual: thumbnails');
    expect((await runGit(deckRoot, ['symbolic-ref', '--short', 'HEAD'])).ok, 'still detached').toBe(false);
    expect(await gitText(['status', '--porcelain'])).toBe(statusBefore === '' ? '' : statusBefore);

    // Compare still resolves both branches and advertises the 1280 px renders while HEAD is detached.
    const cmp = await ui('prs_variant_compare', { deckId: DECK_ID, a: 'main', b: 'variant/alt', slideId: 'why-algorithms' });
    expect(cmp.ok).toBe(true);
    expect((cmp['a'] as Record<string, unknown>)['thumbLargeUrl']).toBe(`/presentation-studio/history/${DECK_ID}/thumb/02-large.png?ref=${manualSha}`);
    expect((cmp['b'] as Record<string, unknown>)['thumbLargeUrl']).toBe(`/presentation-studio/history/${DECK_ID}/thumb/02-large.png?ref=${variantSha}`);
  });
});
