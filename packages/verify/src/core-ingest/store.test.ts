/**
 * T3.3 §3: cache, mirror, `current.json`, `ingest_read`, `outline_write`
 * (temp workspaces; no network, no Chromium).
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { INGEST_LIMITS, PresentationError, prepareIngest, readIngestSection, writeDeckOutline } from '@prs/core';
import type { ReadabilityExtractor } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { copyDeckFixture, fixtureSource, makeTempRoot } from './helpers';

let root = '';
let seq = 0;

beforeAll(() => {
  root = makeTempRoot('prs-ingest-store-');
});

afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true });
});

/** Fresh isolated workspace: `<root>/wsN` with an existing empty `decks` directory. */
function workspace(): { base: string; decksRoot: string } {
  seq += 1;
  const base = join(root, `ws${seq}`);
  const decksRoot = join(base, 'decks');
  mkdirSync(decksRoot, { recursive: true });
  return { base, decksRoot };
}

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function cacheFile(decksRoot: string, ingestId: string): string {
  return join(decksRoot, '.ingest', ingestId, 'sections.json');
}

function mirrorDir(deckRoot: string, ingestId: string): string {
  return join(deckRoot, 'build', 'ingest', ingestId);
}

function currentFile(deckRoot: string): string {
  return join(deckRoot, 'build', 'ingest', 'current.json');
}

async function failure(promise: Promise<unknown>): Promise<PresentationError> {
  try {
    await promise;
  } catch (error) {
    expect(error, 'expected PresentationError').toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('expected rejection');
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** All files under `dir` (relative, POSIX-ish), sorted; `[]` when the dir does not exist. */
function listFiles(dir: string, base: string = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(relative(base, full).split('\\').join('/'));
  }
  return out.sort();
}

function snapshotTree(dir: string): Map<string, Buffer> {
  const map = new Map<string, Buffer>();
  for (const file of listFiles(dir)) map.set(file, readFileSync(join(dir, file)));
  return map;
}

function fakeHtmlFetch(body: string) {
  const calls: string[] = [];
  const fetchImpl = (async (input: Parameters<typeof fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    return new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/* -------------------------------------------------------------------------- */
/* Deckless cache                                                             */
/* -------------------------------------------------------------------------- */

describe('deckless prepare: <decksRoot>/.ingest/<id>/sections.json and cache hits', () => {
  it('writes only the canonical cache, returns summaries without text, and a repeat is a cache hit with untouched bytes/mtime', async () => {
    const { decksRoot } = workspace();
    const text = '# Hello\n\nFirst paragraph.\n\nSecond paragraph.';
    const first = await prepareIngest({ source: { kind: 'text', text }, decksRoot });
    expect(first.cached).toBe(false);
    expect(first.ingestId).toMatch(/^text-[0-9a-f]{16}$/);
    expect(first.path).toBe(cacheFile(decksRoot, first.ingestId));
    expect(existsSync(first.path)).toBe(true);
    expect(first.sections).toEqual([{ idx: 0, title: 'Hello', chars: 'First paragraph.\n\nSecond paragraph.'.length }]);
    expect(Object.keys(first.sections[0] ?? {})).toEqual(['idx', 'title', 'chars']);
    // Only `.ingest/<id>/sections.json` was created — no mirror, no outline, no build dir.
    expect(readdirSync(decksRoot)).toEqual(['.ingest']);
    expect(readdirSync(join(decksRoot, '.ingest', first.ingestId))).toEqual(['sections.json']);
    expect(existsSync(join(decksRoot, 'build'))).toBe(false);

    const bytes = readFileSync(first.path);
    const mtime = statSync(first.path).mtimeMs;
    const second = await prepareIngest({ source: { kind: 'text', text }, decksRoot });
    expect(second).toEqual({ ...first, cached: true });
    expect(second.ingestId).toBe(first.ingestId);
    expect(second.path).toBe(first.path);
    expect(readFileSync(first.path).equals(bytes)).toBe(true);
    expect(statSync(first.path).mtimeMs).toBe(mtime);
  });

  it('a changed text or file gives a new id and keeps the old cache readable', async () => {
    const { decksRoot } = workspace();
    const first = await prepareIngest({ source: { kind: 'text', text: '# A\n\nAlpha.' }, decksRoot });
    const changed = await prepareIngest({ source: { kind: 'text', text: '# A\n\nAlpha changed.' }, decksRoot });
    expect(changed.ingestId).not.toBe(first.ingestId);
    expect(changed.cached).toBe(false);
    expect(existsSync(first.path)).toBe(true);
    const oldRead = await readIngestSection({ decksRoot, ingestId: first.ingestId, sectionIdx: 0 });
    expect(oldRead.text).toBe('Alpha.');
    const newRead = await readIngestSection({ decksRoot, ingestId: changed.ingestId, sectionIdx: 0 });
    expect(newRead.text).toBe('Alpha changed.');

    // md file: same path, changed bytes → new id.
    const dir = join(root, 'changed-md');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'notes.md');
    writeFileSync(file, '## One\n\nOriginal body.');
    const md1 = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot });
    writeFileSync(file, '## One\n\nUpdated body.');
    const md2 = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot });
    expect(md2.ingestId).not.toBe(md1.ingestId);
    expect(md2.cached).toBe(false);
    expect(md1.ingestId).toMatch(/^md-[0-9a-f]{16}$/);
    expect(md2.ingestId).toMatch(/^md-[0-9a-f]{16}$/);
  });

  it('URL cache hit does not run Readability/again; changed HTML gives a new id and runs it again', async () => {
    const { decksRoot } = workspace();
    let extractorCalls = 0;
    const extractor: ReadabilityExtractor = async () => {
      extractorCalls += 1;
      return { title: 'Counter article', text: `Extracted body ${extractorCalls}.` };
    };
    const html = '<html><body><article><p>Hello counter</p></article></body></html>';
    const net = fakeHtmlFetch(html);
    const first = await prepareIngest({ source: { kind: 'url', url: 'https://example.test/counter' }, fetchImpl: net.fetchImpl, readabilityExtractor: extractor, decksRoot });
    expect(first.cached).toBe(false);
    expect(extractorCalls).toBe(1);
    const mtime = statSync(first.path).mtimeMs;
    const second = await prepareIngest({ source: { kind: 'url', url: 'https://example.test/counter' }, fetchImpl: net.fetchImpl, readabilityExtractor: extractor, decksRoot });
    expect(second.cached).toBe(true);
    expect(second.ingestId).toBe(first.ingestId);
    expect(extractorCalls).toBe(1); // not called on the cache hit
    expect(statSync(first.path).mtimeMs).toBe(mtime);
    expect(net.calls).toHaveLength(2); // fetch still runs to hash the current page

    const changed = await prepareIngest({
      source: { kind: 'url', url: 'https://example.test/counter' },
      fetchImpl: fakeHtmlFetch(html.replace('Hello counter', 'Hello changed')).fetchImpl,
      readabilityExtractor: extractor,
      decksRoot,
    });
    expect(changed.cached).toBe(false);
    expect(changed.ingestId).not.toBe(first.ingestId);
    expect(extractorCalls).toBe(2);
  });

  it('a corrupt or hash-mismatched cache is not a hit: extraction runs and the cache is rewritten', async () => {
    const { decksRoot } = workspace();
    const text = '# Cache\n\nGood body.';
    const first = await prepareIngest({ source: { kind: 'text', text }, decksRoot });
    const good = readFileSync(first.path);
    writeFileSync(first.path, '{ definitely not json');
    const repaired = await prepareIngest({ source: { kind: 'text', text }, decksRoot });
    expect(repaired.cached).toBe(false);
    expect(repaired.ingestId).toBe(first.ingestId);
    expect(readFileSync(first.path).equals(good)).toBe(true);

    // Valid shape but a different sourceHash → not a hit; the file is overwritten with the real hash.
    const doc = JSON.parse(good.toString('utf8')) as { sourceHash: string };
    doc.sourceHash = `sha256:${'0'.repeat(64)}`;
    writeFileSync(first.path, `${JSON.stringify(doc, null, 2)}\n`);
    const again = await prepareIngest({ source: { kind: 'text', text }, decksRoot });
    expect(again.cached).toBe(false);
    expect(readFileSync(first.path).equals(good)).toBe(true);
  });

  it('sections.json is deterministic, with fixed key order and no timestamps/absolute paths outside source', async () => {
    const a = workspace();
    const b = workspace();
    const text = 'Вступление.\n\n## Раздел\n\nТекст раздела.';
    const first = await prepareIngest({ source: { kind: 'text', text }, decksRoot: a.decksRoot });
    const second = await prepareIngest({ source: { kind: 'text', text }, decksRoot: b.decksRoot });
    expect(first.ingestId).toBe(second.ingestId);
    const rawA = readFileSync(first.path, 'utf8');
    const rawB = readFileSync(second.path, 'utf8');
    expect(rawB).toBe(rawA);
    expect(rawA.endsWith('\n')).toBe(true);
    expect(rawA).not.toContain('\r');
    const doc = JSON.parse(rawA) as Record<string, unknown>;
    expect(rawA).toBe(`${JSON.stringify(doc, null, 2)}\n`);
    expect(Object.keys(doc)).toEqual(['format', 'ingestId', 'kind', 'source', 'title', 'sourceHash', 'sections', 'warnings']);
    expect(Object.keys(doc['source'] as object)).toEqual(['kind', 'chars']);
    expect(JSON.stringify(doc)).not.toMatch(/timestamp|createdAt|updatedAt|\d{4}-\d{2}-\d{2}T/);
    expect(rawA).not.toContain(a.decksRoot.replace(/\\/g, '\\\\'));
    expect(doc['sourceHash']).toBe(`sha256:${sha256(Buffer.from(text, 'utf8'))}`);
    const sections = doc['sections'] as Record<string, unknown>[];
    for (const section of sections) expect(Object.keys(section)).toEqual(['idx', 'title', 'chars', 'text']);
    // md source stores the absolute path; text stores only chars.
    const file = fixtureSource('notes.txt');
    const md = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot: a.decksRoot });
    const mdDoc = JSON.parse(readFileSync(md.path, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(mdDoc)).toEqual(['format', 'ingestId', 'kind', 'source', 'title', 'sourceHash', 'sections', 'warnings']);
    expect(mdDoc['source']).toEqual({ kind: 'md', path: file });
  });
});

/* -------------------------------------------------------------------------- */
/* Attached mirror                                                            */
/* -------------------------------------------------------------------------- */

describe('attached prepare: build/ingest mirror, outline template, current.json', () => {
  it('writes cache + mirror byte-for-byte + empty outline template + current.json, and never touches deck sources', async () => {
    const { decksRoot } = workspace();
    const deckRoot = copyDeckFixture('basic', decksRoot);
    const sourcesBefore = snapshotTree(join(deckRoot, 'slides'));
    const yamlBefore = readFileSync(join(deckRoot, 'deck.yaml'));

    const text = '# Attached\n\nFirst body.';
    const prepared = await prepareIngest({ source: { kind: 'text', text }, decksRoot, deckRoot });
    expect(prepared.cached).toBe(false);
    expect(prepared.ingestId).toMatch(/^text-[0-9a-f]{16}$/);
    const mirror = join(mirrorDir(deckRoot, prepared.ingestId), 'sections.json');
    const outline = join(mirrorDir(deckRoot, prepared.ingestId), 'outline.md');
    const cache = cacheFile(decksRoot, prepared.ingestId);
    expect(prepared.path).toBe(mirror);
    expect(existsSync(cache)).toBe(true);
    expect(existsSync(mirror)).toBe(true);
    expect(existsSync(outline)).toBe(true);
    expect(readFileSync(outline, 'utf8')).toBe('');
    expect(readFileSync(mirror).equals(readFileSync(cache))).toBe(true);
    expect(readFileSync(currentFile(deckRoot), 'utf8')).toBe(`{"ingestId":"${prepared.ingestId}"}\n`);
    expect(JSON.parse(readFileSync(currentFile(deckRoot), 'utf8'))).toEqual({ ingestId: prepared.ingestId });

    // Deck sources and deck.json are untouched; new files live only under build/ingest.
    expect(snapshotTree(join(deckRoot, 'slides'))).toEqual(sourcesBefore);
    expect(readFileSync(join(deckRoot, 'deck.yaml')).equals(yamlBefore)).toBe(true);
    expect(existsSync(join(deckRoot, 'deck.json'))).toBe(false);
    const all = listFiles(deckRoot);
    const added = all.filter((file) => !file.startsWith('slides/') && !file.startsWith('assets/') && file !== 'deck.yaml' && file !== '.gitattributes');
    expect(added.every((file) => file.startsWith('build/ingest/'))).toBe(true);
    expect(added).toEqual(expect.arrayContaining([
      `build/ingest/${prepared.ingestId}/sections.json`,
      `build/ingest/${prepared.ingestId}/outline.md`,
      'build/ingest/current.json',
    ]));
  });

  it('a repeat is cached:true, restores a missing mirror, keeps a written outline and does not rewrite it', async () => {
    const { decksRoot } = workspace();
    const deckRoot = copyDeckFixture('cyrillic', decksRoot);
    const prepared = await prepareIngest({ source: { kind: 'text', text: '# Keep\n\nBody.' }, decksRoot, deckRoot });
    const outline = join(mirrorDir(deckRoot, prepared.ingestId), 'outline.md');
    const mirror = join(mirrorDir(deckRoot, prepared.ingestId), 'sections.json');
    expect(readFileSync(outline, 'utf8')).toBe('');
    const plan = '# План\n\n## Слайд 1\n- layout: bullets\n';
    const written = await writeDeckOutline({ deckRoot, markdown: plan });
    expect(written.path).toBe(outline);
    expect(readFileSync(outline, 'utf8')).toBe(plan);
    const outlineMtime = statSync(outline).mtimeMs;
    const mirrorBytes = readFileSync(mirror);

    const repeat = await prepareIngest({ source: { kind: 'text', text: '# Keep\n\nBody.' }, decksRoot, deckRoot });
    expect(repeat.cached).toBe(true);
    expect(repeat.path).toBe(mirror);
    expect(readFileSync(outline, 'utf8')).toBe(plan); // template never overwrites a written plan
    expect(statSync(outline).mtimeMs).toBe(outlineMtime);
    expect(readFileSync(currentFile(deckRoot), 'utf8')).toBe(`{"ingestId":"${prepared.ingestId}"}\n`);

    // Cache hit also repairs a missing mirror copy (`cached:true`, bytes equal to the cache).
    rmSync(mirror, { force: true });
    const repaired = await prepareIngest({ source: { kind: 'text', text: '# Keep\n\nBody.' }, decksRoot, deckRoot });
    expect(repaired.cached).toBe(true);
    expect(readFileSync(mirror).equals(readFileSync(cacheFile(decksRoot, prepared.ingestId)))).toBe(true);
    expect(readFileSync(mirror).equals(mirrorBytes)).toBe(true);
    expect(readFileSync(outline, 'utf8')).toBe(plan);
  });

  it('attaching a new ingest moves current.json to the new id, creates a new outline template and keeps the old outline', async () => {
    const { decksRoot } = workspace();
    const deckRoot = copyDeckFixture('basic', decksRoot);
    const first = await prepareIngest({ source: { kind: 'text', text: '# First\n\nOne.' }, decksRoot, deckRoot });
    const firstOutline = join(mirrorDir(deckRoot, first.ingestId), 'outline.md');
    await writeDeckOutline({ deckRoot, markdown: '# Plan one\n' });

    const second = await prepareIngest({ source: { kind: 'text', text: '# Second\n\nTwo.' }, decksRoot, deckRoot });
    expect(second.ingestId).not.toBe(first.ingestId);
    expect(second.path).toBe(join(mirrorDir(deckRoot, second.ingestId), 'sections.json'));
    expect(readFileSync(currentFile(deckRoot), 'utf8')).toBe(`{"ingestId":"${second.ingestId}"}\n`);
    expect(readFileSync(firstOutline, 'utf8')).toBe('# Plan one\n');
    expect(readFileSync(join(mirrorDir(deckRoot, second.ingestId), 'outline.md'), 'utf8')).toBe('');

    const secondOutline = join(mirrorDir(deckRoot, second.ingestId), 'outline.md');
    const writeSecond = await writeDeckOutline({ deckRoot, markdown: '# Plan two\n' });
    expect(writeSecond.path).toBe(secondOutline);
    expect(readFileSync(secondOutline, 'utf8')).toBe('# Plan two\n');
    expect(readFileSync(firstOutline, 'utf8')).toBe('# Plan one\n');
  });

  it('rejects a missing or non-directory deckRoot with E500 deck-root and writes nothing', async () => {
    const { base, decksRoot } = workspace();
    const missing = await failure(prepareIngest({ source: { kind: 'text', text: 'x' }, decksRoot, deckRoot: join(base, 'no-deck') }));
    expect(missing.code).toBe('E500');
    expect(missing.details).toMatchObject({ reason: 'deck-root' });
    expect(existsSync(join(decksRoot, '.ingest'))).toBe(false);

    const file = join(base, 'a-file.txt');
    writeFileSync(file, 'not a dir');
    const notDir = await failure(prepareIngest({ source: { kind: 'text', text: 'x' }, decksRoot, deckRoot: file }));
    expect(notDir.code).toBe('E500');
    expect(notDir.details).toMatchObject({ reason: 'deck-root' });
    expect(existsSync(join(decksRoot, '.ingest'))).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* ingest_read                                                                */
/* -------------------------------------------------------------------------- */

describe('readIngestSection: cache, mirrors, truncation and errors', () => {
  it('reads a section from the canonical cache with the exact IngestReadResult shape and makes no writes', async () => {
    const { decksRoot } = workspace();
    const prepared = await prepareIngest({ source: { kind: 'text', text: '# A\n\nAlpha.\n\n# B\n\nBeta body.' }, decksRoot });
    const before = snapshotTree(decksRoot);
    const read = await readIngestSection({ decksRoot, ingestId: prepared.ingestId, sectionIdx: 0 });
    expect(read).toEqual({
      ingestId: prepared.ingestId,
      sectionIdx: 0,
      title: 'A',
      text: 'Alpha.',
      chars: 6,
      totalChars: 6,
      truncated: false,
      sectionCount: 2,
    });
    expect(Object.keys(read)).toEqual(['ingestId', 'sectionIdx', 'title', 'text', 'chars', 'totalChars', 'truncated', 'sectionCount']);
    const second = await readIngestSection({ decksRoot, ingestId: prepared.ingestId, sectionIdx: 1 });
    expect(second).toMatchObject({ sectionIdx: 1, title: 'B', text: 'Beta body.', chars: 10, totalChars: 10, truncated: false, sectionCount: 2 });
    expect(snapshotTree(decksRoot)).toEqual(before); // no writes
  });

  it('falls back to the deck mirror when the canonical cache is gone', async () => {
    const { decksRoot } = workspace();
    const deckRoot = copyDeckFixture('basic', decksRoot);
    const prepared = await prepareIngest({ source: { kind: 'text', text: '# Mirrored\n\nMirror body.' }, decksRoot, deckRoot });
    rmSync(join(decksRoot, '.ingest', prepared.ingestId), { recursive: true, force: true });
    const read = await readIngestSection({ decksRoot, ingestId: prepared.ingestId, sectionIdx: 0 });
    expect(read).toMatchObject({ ingestId: prepared.ingestId, title: 'Mirrored', text: 'Mirror body.', sectionCount: 1 });
    // Mirror-only lookup writes nothing.
    expect(existsSync(join(decksRoot, '.ingest', prepared.ingestId))).toBe(false);
  });

  it('picks the first valid mirror: skips corrupt deck mirrors and non-deck directories (sorted by name)', async () => {
    const { decksRoot } = workspace();
    const id = 'text-0123456789abcdef';
    const doc = (text: string) => ({
      format: 1,
      ingestId: id,
      kind: 'text',
      source: { kind: 'text', chars: text.length },
      sourceHash: `sha256:${'a'.repeat(64)}`,
      sections: [{ idx: 0, title: 'T', chars: text.length, text }],
      warnings: [],
    });
    // 0-ignored: has a mirror but no deck.yaml → not a deck, must be ignored.
    writeJson(join(decksRoot, '0-ignored', 'build', 'ingest', id, 'sections.json'), doc('NOT_A_DECK'));
    // a-corrupt: a deck with a corrupt mirror.
    mkdirSync(join(decksRoot, 'a-corrupt'), { recursive: true });
    writeFileSync(join(decksRoot, 'a-corrupt', 'deck.yaml'), 'format: 1\nid: a-corrupt\ntitle: A\n');
    mkdirSync(join(decksRoot, 'a-corrupt', 'build', 'ingest', id), { recursive: true });
    writeFileSync(join(decksRoot, 'a-corrupt', 'build', 'ingest', id, 'sections.json'), '{broken');
    // b-valid: a deck with a valid mirror.
    mkdirSync(join(decksRoot, 'b-valid'), { recursive: true });
    writeFileSync(join(decksRoot, 'b-valid', 'deck.yaml'), 'format: 1\nid: b-valid\ntitle: B\n');
    writeJson(join(decksRoot, 'b-valid', 'build', 'ingest', id, 'sections.json'), doc('FROM_B_VALID'));

    const read = await readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 });
    expect(read.text).toBe('FROM_B_VALID');

    // A corrupt canonical cache is skipped in favour of a valid mirror.
    mkdirSync(dirname(cacheFile(decksRoot, id)), { recursive: true });
    writeFileSync(join(cacheFile(decksRoot, id)), 'not json');
    expect((await readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 })).text).toBe('FROM_B_VALID');
  });

  it('unknown id → E504 {ingestId}; out-of-range section → E504; bad id/non-integer sectionIdx in core → E500', async () => {
    const { decksRoot } = workspace();
    const prepared = await prepareIngest({ source: { kind: 'text', text: 'only one section' }, decksRoot });

    const unknown = await failure(readIngestSection({ decksRoot, ingestId: 'text-0000000000000000', sectionIdx: 0 }));
    expect(unknown.code).toBe('E504');
    expect(unknown.details).toEqual({ ingestId: 'text-0000000000000000' });
    expect(unknown.message).not.toContain('    at ');

    const outOfRange = await failure(readIngestSection({ decksRoot, ingestId: prepared.ingestId, sectionIdx: 1 }));
    expect(outOfRange.code).toBe('E504');
    expect(outOfRange.details).toMatchObject({ ingestId: prepared.ingestId, sectionIdx: 1, sectionCount: 1 });

    for (const ingestId of ['../evil', 'x/y', '', 'a b', 'UPPER', 'x'.repeat(65), '.ingest', '-bad']) {
      const error = await failure(readIngestSection({ decksRoot, ingestId, sectionIdx: 0 }));
      expect(error.code, ingestId).toBe('E500');
      expect(error.details?.['reason'], ingestId).toBe('invalid-ingest-id');
    }
    for (const sectionIdx of [1.5, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const error = await failure(readIngestSection({ decksRoot, ingestId: prepared.ingestId, sectionIdx }));
      expect(error.code, String(sectionIdx)).toBe('E500');
      expect(error.details?.['reason'], String(sectionIdx)).toBe('invalid-section-idx');
    }
    // The id is validated before the index.
    const badIdBadIdx = await failure(readIngestSection({ decksRoot, ingestId: '../evil', sectionIdx: 1.5 }));
    expect(badIdBadIdx.code).toBe('E500');
    expect(badIdBadIdx.details?.['reason']).toBe('invalid-ingest-id');

    // A non-existent decksRoot is simply "not found", not a crash.
    const noRoot = await failure(readIngestSection({ decksRoot: join(root, 'no-such-decks-root'), ingestId: 'text-0000000000000000', sectionIdx: 0 }));
    expect(noRoot.code).toBe('E504');
  });

  it('invalid sections.json → E502 corrupt-sections (JSON, format, id, sections shape, idx, chars, text, title, N > 400)', async () => {
    const { decksRoot } = workspace();
    const id = 'text-0123456789abcdef';
    const file = cacheFile(decksRoot, id);
    const base = {
      format: 1,
      ingestId: id,
      kind: 'text',
      source: { kind: 'text', chars: 1 },
      sourceHash: `sha256:${'b'.repeat(64)}`,
      sections: [{ idx: 0, title: 'T', chars: 1, text: 'x' }],
      warnings: [],
    };
    writeJson(file, base);
    expect((await readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 })).text).toBe('x');

    const tooMany = Array.from({ length: 401 }, (_, index) => ({ idx: index, title: `T${index}`, chars: 1, text: 'x' }));
    const badBodies: string[] = [
      '{ not json',
      JSON.stringify({ ...base, format: 2 }),
      JSON.stringify({ ...base, ingestId: 'text-ffffffffffffffff' }),
      JSON.stringify({ ...base, sections: [] }),
      JSON.stringify({ ...base, sections: [{ idx: 0, title: 'A', chars: 1, text: 'a' }, { idx: 2, title: 'B', chars: 1, text: 'b' }] }),
      JSON.stringify({ ...base, sections: [{ idx: 0, title: 'A', chars: 2, text: 'a' }] }),
      JSON.stringify({ ...base, sections: [{ idx: 0, title: 'A', chars: 0, text: '' }] }),
      JSON.stringify({ ...base, sections: [{ idx: 0, title: 7, chars: 1, text: 'x' }] }),
      JSON.stringify({ ...base, sections: 'nope' }),
      JSON.stringify({ ...base, sections: tooMany }),
      JSON.stringify([base]),
    ];
    for (const body of badBodies) {
      writeFileSync(file, body);
      const error = await failure(readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 }));
      expect(error.code, body.slice(0, 60)).toBe('E502');
      expect(error.details, body.slice(0, 60)).toEqual({ reason: 'corrupt-sections', ingestId: id });
    }
    // A directory at the cache path is corrupt too.
    rmSync(file, { recursive: true, force: true });
    mkdirSync(file, { recursive: true });
    const dirError = await failure(readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 }));
    expect(dirError.code).toBe('E502');
    expect(dirError.details).toEqual({ reason: 'corrupt-sections', ingestId: id });
  });

  it('truncates only sections longer than MAX_READ_CHARS (8000): slice(0, 7999) + "…", totalChars = full length', async () => {
    const { decksRoot } = workspace();
    const id = 'text-1111111111111111';
    const file = cacheFile(decksRoot, id);
    const put = (text: string): void => {
      writeJson(file, {
        format: 1,
        ingestId: id,
        kind: 'text',
        source: { kind: 'text', chars: text.length },
        sourceHash: `sha256:${'c'.repeat(64)}`,
        sections: [{ idx: 0, title: 'Long', chars: text.length, text }],
        warnings: [],
      });
    };

    put('x'.repeat(9000));
    const before = readFileSync(file);
    const long = await readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 });
    expect(long).toMatchObject({ ingestId: id, sectionIdx: 0, title: 'Long', chars: 8000, totalChars: 9000, truncated: true, sectionCount: 1 });
    expect(long.text).toBe(`${'x'.repeat(7999)}…`);
    expect(long.text.length).toBe(8000);
    expect(readFileSync(file).equals(before)).toBe(true); // read never rewrites

    put('y'.repeat(8000));
    const exact = await readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 });
    expect(exact).toMatchObject({ chars: 8000, totalChars: 8000, truncated: false });
    expect(exact.text).toBe('y'.repeat(8000));

    put('z'.repeat(8001));
    const over = await readIngestSection({ decksRoot, ingestId: id, sectionIdx: 0 });
    expect(over).toMatchObject({ chars: 8000, totalChars: 8001, truncated: true });
    expect(over.text).toBe(`${'z'.repeat(7999)}…`);
  });

  it('.ingest is invisible to DeckService.listDecks / deck_list', async () => {
    const { decksRoot } = workspace();
    copyDeckFixture('basic', decksRoot);
    const prepared = await prepareIngest({ source: { kind: 'text', text: 'cache only' }, decksRoot });
    expect(existsSync(join(decksRoot, '.ingest', prepared.ingestId, 'sections.json'))).toBe(true);
    const service = new DeckService({ decksRoot });
    try {
      const listed = await service.listDecks();
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        expect((listed as unknown as { decks: { id: string }[] }).decks.map((deck) => deck.id)).toEqual(['basic']);
      }
    } finally {
      await service.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* outline_write                                                              */
/* -------------------------------------------------------------------------- */

describe('writeDeckOutline: latest ingest dir, fallback, normalization, limits and errors', () => {
  it('writes to the latest attached ingest dir and normalizes BOM/CRLF, keeping the content itself', async () => {
    const { decksRoot } = workspace();
    const deckRoot = copyDeckFixture('basic', decksRoot);
    const prepared = await prepareIngest({ source: { kind: 'text', text: '# Source\n\nSome body.' }, decksRoot, deckRoot });
    const target = join(mirrorDir(deckRoot, prepared.ingestId), 'outline.md');
    const markdown = '\uFEFF# План\r\n\r\n## Слайд 1\r\n- layout: bullets\r\n- пункт 1  \r\n- пункт 2\r\n\r\n```ts\r\nconst x = 1;\r\n```\r\n\r\n\r\n';
    const result = await writeDeckOutline({ deckRoot, markdown });
    expect(result).toEqual({ path: target });
    expect(target.startsWith(deckRoot)).toBe(true);
    const written = readFileSync(target, 'utf8');
    // BOM removed, CRLF → LF, trailing blank lines trimmed, exactly one final newline; inner content untouched.
    expect(written).toBe('# План\n\n## Слайд 1\n- layout: bullets\n- пункт 1  \n- пункт 2\n\n```ts\nconst x = 1;\n```\n');
    expect(written).not.toContain('\r');
    expect(written.startsWith('\uFEFF')).toBe(false);

    // Second write replaces the same file.
    const second = await writeDeckOutline({ deckRoot, markdown: '# Final\n' });
    expect(second.path).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe('# Final\n');
    // Slides/deck.yaml/deck.json untouched.
    expect(existsSync(join(deckRoot, 'deck.json'))).toBe(false);
    expect(listFiles(deckRoot).filter((file) => file.startsWith('slides/')).length).toBeGreaterThan(0);
  });

  it('falls back to <deckRoot>/build/ingest/outline.md without current.json, with a corrupt current, or a stale pointer', async () => {
    const { decksRoot } = workspace();
    const deckRoot = copyDeckFixture('cyrillic', decksRoot);
    const fallback = join(deckRoot, 'build', 'ingest', 'outline.md');

    // No current.json at all.
    const first = await writeDeckOutline({ deckRoot, markdown: '# Fallback one\n' });
    expect(first.path).toBe(fallback);
    expect(readFileSync(fallback, 'utf8')).toBe('# Fallback one\n');

    // Corrupt current.json.
    writeFileSync(currentFile(deckRoot), '{ not json');
    const second = await writeDeckOutline({ deckRoot, markdown: '# Fallback two\n' });
    expect(second.path).toBe(fallback);
    expect(readFileSync(fallback, 'utf8')).toBe('# Fallback two\n');

    // Valid pointer to an id whose sections.json does not exist.
    writeFileSync(currentFile(deckRoot), '{"ingestId":"text-0000000000000000"}\n');
    const third = await writeDeckOutline({ deckRoot, markdown: '# Fallback three\n' });
    expect(third.path).toBe(fallback);
    expect(readFileSync(fallback, 'utf8')).toBe('# Fallback three\n');

    // Pointer with a traversal-ish id is invalid → fallback, and nothing is written outside build/ingest.
    writeFileSync(currentFile(deckRoot), '{"ingestId":"../../evil"}\n');
    const fourth = await writeDeckOutline({ deckRoot, markdown: '# Fallback four\n' });
    expect(fourth.path).toBe(fallback);
    expect(existsSync(join(deckRoot, '..', 'evil', 'outline.md'))).toBe(false);

    // After a real attach, writes move to the ingest dir again.
    const attached = await prepareIngest({ source: { kind: 'text', text: '# Attached\n\nBody.' }, decksRoot, deckRoot });
    const latest = await writeDeckOutline({ deckRoot, markdown: '# Latest\n' });
    expect(latest.path).toBe(join(mirrorDir(deckRoot, attached.ingestId), 'outline.md'));
    expect(readFileSync(fallback, 'utf8')).toBe('# Fallback four\n'); // old fallback untouched
  });

  it('accepts exactly MAX_OUTLINE_CHARS and rejects empty, NUL and longer markdown', async () => {
    const { decksRoot } = workspace();
    const deckRoot = copyDeckFixture('basic', decksRoot);

    for (const markdown of ['', '   \n\t ', '\uFEFF']) {
      const error = await failure(writeDeckOutline({ deckRoot, markdown }));
      expect(error.code, JSON.stringify(markdown)).toBe('E500');
      expect(error.details?.['reason'], JSON.stringify(markdown)).toBe('empty-markdown');
    }
    const nul = await failure(writeDeckOutline({ deckRoot, markdown: '# a\u0000b' }));
    expect(nul.code).toBe('E500');
    expect(nul.details).toEqual({ reason: 'nul-byte' });

    const tooLong = await failure(writeDeckOutline({ deckRoot, markdown: 'a'.repeat(INGEST_LIMITS.MAX_OUTLINE_CHARS + 1) }));
    expect(tooLong.code).toBe('E501');
    expect(tooLong.details).toEqual({ limit: 'outline-chars', actual: INGEST_LIMITS.MAX_OUTLINE_CHARS + 1, max: INGEST_LIMITS.MAX_OUTLINE_CHARS });
    expect(existsSync(join(deckRoot, 'build', 'ingest'))).toBe(false);

    const exact = await writeDeckOutline({ deckRoot, markdown: 'b'.repeat(INGEST_LIMITS.MAX_OUTLINE_CHARS) });
    expect(readFileSync(exact.path, 'utf8')).toBe(`${'b'.repeat(INGEST_LIMITS.MAX_OUTLINE_CHARS)}\n`);
  });

  it('E500 for a missing / non-directory deckRoot and bad options; write failure → E011 without corrupting the old file', async () => {
    const { base, decksRoot } = workspace();
    const missing = await failure(writeDeckOutline({ deckRoot: join(base, 'no-deck'), markdown: '# x' }));
    expect(missing.code).toBe('E500');
    expect(missing.details).toMatchObject({ reason: 'deck-root' });

    const file = join(base, 'plain.txt');
    writeFileSync(file, 'x');
    const notDir = await failure(writeDeckOutline({ deckRoot: file, markdown: '# x' }));
    expect(notDir.code).toBe('E500');
    expect(notDir.details).toMatchObject({ reason: 'deck-root' });

    const notObject = await failure(writeDeckOutline(null as never));
    expect(notObject.code).toBe('E500');
    expect(notObject.details?.['reason']).toBe('invalid-options');
    const badMarkdown = await failure(writeDeckOutline({ deckRoot: decksRoot, markdown: 42 as never }));
    expect(badMarkdown.code).toBe('E500');
    expect(badMarkdown.details?.['reason']).toBe('invalid-markdown');

    // `build` is a file → mkdir/write fails with E011.
    const deckA = join(base, 'deck-a');
    mkdirSync(deckA, { recursive: true });
    writeFileSync(join(deckA, 'build'), 'not a directory');
    const ioA = await failure(writeDeckOutline({ deckRoot: deckA, markdown: '# x' }));
    expect(ioA.code).toBe('E011');
    expect(ioA.message).not.toContain('    at ');

    // `outline.md` is a directory → temp file + rename fails with E011, the temp file is cleaned up and no old file is damaged.
    const deckB = join(base, 'deck-b');
    const outlineDir = join(deckB, 'build', 'ingest', 'outline.md');
    mkdirSync(outlineDir, { recursive: true });
    const ioB = await failure(writeDeckOutline({ deckRoot: deckB, markdown: '# x' }));
    expect(ioB.code).toBe('E011');
    expect(readdirSync(join(deckB, 'build', 'ingest'))).toEqual(['outline.md']);
    expect(existsSync(outlineDir)).toBe(true);
  });
});
