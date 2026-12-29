/**
 * T5.5 — host part of the rev-ux5b fixes (M1 hi-res compare render, m1–m14 host-visible bits).
 *
 * M1: compare sides expose an OPTIONAL `thumbLargeUrl` (`…/thumb/<NN>-large.png?ref=<sha>`)
 * only when the commit carries `thumbnails/large/<NN>.png`; the regular 320 px list cover
 * (`thumbUrl`) is unchanged, and the thumbnail route (`readCommitThumbnail` + the shared
 * `HISTORY_THUMB_FILE_RE` that routes.ts passes through) serves the large blob, falling
 * back to the regular cover when the commit has no large file. Old comparisons without
 * the large file keep the exact T5.4 response shape (no extra key).
 *
 * Real git on temp decks only (`fixtures/**` is read, never written).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService, HISTORY_THUMB_FILE_RE, PNG_SIGNATURE, readCommitThumbnail } from '@madteacher/dsh-presentation-studio/host';
import type { VariantCompareResult } from '@madteacher/dsh-presentation-studio/host';

import { cleanupTempRoots, commitPathsTest, git, gitText, makeTempRoot, seedHistoryLight, ui, type HistoryEnvelope } from './helpers';

// T5.6: budget 180 s → 360 s. With the fast-import light seed the slowest test
// here measured 174.3 s under two parallel full verify runs (97 % of the old
// budget; the baseline seed timed out at 180 s); 360 s keeps ≥ 2× headroom.
vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

let root = '';
let service: DeckService;

beforeAll(() => {
  root = makeTempRoot('prs-history-ux5b-');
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

/** A PNG-shaped blob: signature + marker payload (the route only checks the signature/size). */
function png(marker: string): Buffer {
  return Buffer.concat([PNG_SIGNATURE, Buffer.from(marker, 'utf8')]);
}

describe('T5.5 M1 — hi-res compare render: optional thumbLargeUrl + thumb/NN-large.png route', () => {
  it('HISTORY_THUMB_FILE_RE passes `<NN>.png` and `<NN>-large.png` through (group 1 = nn or nn-large) and rejects everything else', () => {
    expect(HISTORY_THUMB_FILE_RE.exec('01.png')?.[1]).toBe('01');
    expect(HISTORY_THUMB_FILE_RE.exec('120.png')?.[1]).toBe('120');
    expect(HISTORY_THUMB_FILE_RE.exec('01-large.png')?.[1]).toBe('01-large');
    expect(HISTORY_THUMB_FILE_RE.exec('120-large.png')?.[1]).toBe('120-large');
    for (const bad of ['1-large.png', '0001-large.png', '01-Large.png', '01-large.PNG', '01-large.jpg', '01--large.png', 'large.png', '-large.png', '01-large.pngx']) {
      expect(HISTORY_THUMB_FILE_RE.exec(bad), bad).toBeNull();
    }
  });

  it('omits thumbLargeUrl when the commit has no thumbnails/large (T5.4 shape intact), exposes it on both sides once present, and serves the large PNG with regular fallback', async () => {
    const deckId = 'ux5b-hires';
    const seed = await seedHistoryLight(root, deckId);
    const mainBefore = gitText(seed.root, ['rev-parse', 'main']);

    // 1) Before any thumbnails/large exists: the compare response is the T5.4 shape — no thumbLargeUrl key.
    const plain = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'main', slideId: 'why-algorithms' }), 'plain');
    expect(plain.a.thumbUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01.png?ref=${mainBefore}`);
    expect(plain.a).not.toHaveProperty('thumbLargeUrl');
    expect(plain.b).not.toHaveProperty('thumbLargeUrl');

    // Regular 320 px cover + a hi-res compare render, committed as a service (thumbnails-only) commit on main.
    mkdirSync(join(seed.root, 'thumbnails', 'large'), { recursive: true });
    const regular02 = png('REGULAR-02-320PX');
    writeFileSync(join(seed.root, 'thumbnails', '02.png'), regular02);
    const large01 = png('LARGE-01-1280PX-COMPARE-RENDER');
    writeFileSync(join(seed.root, 'thumbnails', 'large', '01.png'), large01);
    await commitPathsTest(seed.root, 'manual: thumbnails', ['thumbnails']);
    const mainSha = gitText(seed.root, ['rev-parse', 'main']);
    expect(mainSha).not.toBe(mainBefore);

    // Route-level read: `<NN>-large` → thumbnails/large/<NN>.png; missing large → regular cover fallback.
    const largeRead = await readCommitThumbnail(service, deckId, mainSha, '01-large');
    expect(largeRead.ok).toBe(true);
    if (largeRead.ok) expect(largeRead.data.equals(large01)).toBe(true);
    const fallbackRead = await readCommitThumbnail(service, deckId, mainSha, '02-large');
    expect(fallbackRead.ok).toBe(true);
    if (fallbackRead.ok) expect(fallbackRead.data.equals(regular02)).toBe(true);
    const regularRead = await readCommitThumbnail(service, deckId, mainSha, '01');
    // No regular 01.png was committed, only thumbnails/large/01.png → 404 (the large file is not the list cover).
    expect(regularRead.ok).toBe(false);
    // Unknown slide / malformed nn → 404, never a throw.
    expect((await readCommitThumbnail(service, deckId, mainSha, '99-large')).ok).toBe(false);
    expect((await readCommitThumbnail(service, deckId, mainSha, '01-Large')).ok).toBe(false);
    expect((await readCommitThumbnail(service, deckId, mainSha, '01-large.png')).ok).toBe(false);

    // 2) Variant from the main tip with the large file → both compare sides advertise their own hi-res URL.
    okOf(await ui(service, 'prs_variant_create', { deckId, name: 'alt' }), 'create alt');
    const got = (await ui(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' })) as unknown as { source: string; hash: string };
    const edited = got.source.replace(
      'Correctness always matters more than cleverness — and so does clarity',
      'VARIANT: correctness and clarity always matter more than cleverness',
    );
    expect(edited).not.toBe(got.source);
    expect((await ui(service, 'prs_slide_source_put', { deckId, slideId: 'why-algorithms', source: edited, baseHash: got.hash })).ok).toBe(true);
    await commitPathsTest(seed.root, 'manual: 01-bullets', ['slides/01-bullets.html']);
    const variantSha = gitText(seed.root, ['rev-parse', 'variant/alt']);
    git(seed.root, ['checkout', '-q', 'main']);

    const both = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'variant/alt', slideId: 'why-algorithms' }), 'both');
    expect(both.a.thumbLargeUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01-large.png?ref=${mainSha}`);
    expect(both.b.thumbLargeUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01-large.png?ref=${variantSha}`);
    // The regular 320 px cover URLs are untouched (list/grid fallback stays 320 px).
    expect(both.a.thumbUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01.png?ref=${mainSha}`);
    expect(both.b.thumbUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01.png?ref=${variantSha}`);
    // An older commit without the large file still omits the field: compare main vs that commit through a branch.
    git(seed.root, ['branch', 'old-tip', mainBefore]);
    const withOld = okOf<VariantCompareResult>(await ui(service, 'prs_variant_compare', { deckId, a: 'main', b: 'old-tip', slideId: 'why-algorithms' }), 'old');
    expect(withOld.a.thumbLargeUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01-large.png?ref=${mainSha}`);
    expect(withOld.b).not.toHaveProperty('thumbLargeUrl');
    expect(withOld.b.thumbUrl).toBe(`/presentation-studio/history/${deckId}/thumb/01.png?ref=${mainBefore}`);
  });
});
