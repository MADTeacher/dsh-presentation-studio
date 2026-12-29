import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  THUMBNAILS_LARGE_DIR,
  THUMBNAILS_DIR,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_LARGE_HEIGHT,
  THUMBNAIL_LARGE_WIDTH,
  THUMBNAIL_WIDTH,
  buildDeck,
  compileDeck,
  createEngine,
  readDeck,
  renderLargeThumbnails,
  renderThumbnails,
  thumbnailLargePath,
  thumbnailPath,
  type RenderEngine,
} from '@prs/core';

import { MINI_DECK_YAML, MINI_SLIDE_B, pngSize, writeDeck } from './fixture';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const roots: string[] = [];
function tempRoot(prefix = 'prs-thumbs-'): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}
function tempDeck(): string {
  const root = writeDeck();
  roots.push(root);
  return root;
}

let engine: RenderEngine;
beforeAll(() => {
  engine = createEngine();
});
afterAll(async () => {
  await engine.close();
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const sha = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
const thumbNames = (root: string): string[] => readdirSync(join(root, THUMBNAILS_DIR)).sort();
const setMtime = (file: string, at: Date): void => utimesSync(file, at, at);
const mtimeIs = (file: string, at: Date): boolean => Math.abs(statSync(file).mtimeMs - at.getTime()) < 1;

const PAST = new Date('2020-01-01T00:00:00.000Z');

describe('миниатюры: buildDeck { thumbnails: true, manifest: true }', () => {
  it('3 PNG 320×180 (IHDR) в thumbnails/NN.png по номеру файла; manifest.thumb указывает на них; байты детерминированы', async () => {
    const root = tempDeck();
    const first = await buildDeck(root, { engine, thumbnails: true, manifest: true });
    expect(first.compiled.errors).toEqual([]);

    expect(thumbNames(root)).toEqual(['01.png', '02.png', '03.png']);
    const expectedThumbs = ['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png'];
    expect(first.thumbnails).toEqual(expectedThumbs);
    expect(first.written).toEqual(expect.arrayContaining([...expectedThumbs, 'deck.json']));

    const firstBytes = new Map<string, Buffer>();
    for (const rel of expectedThumbs) {
      const png = readFileSync(join(root, rel));
      firstBytes.set(rel, png);
      expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect(pngSize(png)).toEqual({ width: 320, height: 180 });
      expect(pngSize(png)).toEqual({ width: THUMBNAIL_WIDTH, height: THUMBNAIL_HEIGHT });
      expect(png.length).toBeGreaterThan(1_000);
    }
    // Three different slides → three different pictures.
    expect(new Set([...firstBytes.values()].map(sha)).size).toBe(3);

    // Manifest (returned and on disk) maps each slide to the file that exists.
    expect(first.manifest).toBeDefined();
    const onDisk = JSON.parse(readFileSync(join(root, 'deck.json'), 'utf8')) as typeof first.manifest;
    expect(onDisk).toEqual(first.manifest);
    expect(first.manifest!.slides_detail.map((slide) => slide.thumb)).toEqual(expectedThumbs);
    for (const slide of first.manifest!.slides_detail) expect(existsSync(join(root, slide.thumb))).toBe(true);

    // Second build: identical bytes, unchanged files are not rewritten (mtime stays at PAST).
    for (const rel of [...expectedThumbs, 'deck.json']) setMtime(join(root, rel), PAST);
    const second = await buildDeck(root, { engine, thumbnails: true, manifest: true });
    expect(second.compiled.errors).toEqual([]);
    expect(second.thumbnails).toEqual(expectedThumbs);
    for (const rel of expectedThumbs) {
      expect(sha(readFileSync(join(root, rel)))).toBe(sha(firstBytes.get(rel)!));
      expect(mtimeIs(join(root, rel), PAST)).toBe(true);
    }
    expect(mtimeIs(join(root, 'deck.json'), PAST)).toBe(true);
    expect(second.written).not.toContain('deck.json');
    expect(second.written).not.toEqual(expect.arrayContaining(expectedThumbs));
    expect(second.manifest).toEqual(first.manifest);
  });

  it('изменение слайда перезаписывает только его миниатюру и deck.json; остальные mtime не трогает', async () => {
    const root = tempDeck();
    const first = await buildDeck(root, { engine, thumbnails: true, manifest: true });
    const before = new Map(
      ['01.png', '02.png', '03.png'].map((name) => [name, sha(readFileSync(join(root, THUMBNAILS_DIR, name)))]),
    );
    for (const rel of ['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png', 'deck.json']) setMtime(join(root, rel), PAST);

    // Slide b changes: visible text and its manifest `chars` (6 → 7).
    writeFileSync(join(root, 'slides', '02-b.html'), MINI_SLIDE_B.replace('Привет', 'Привет!'), 'utf8');
    const second = await buildDeck(root, { engine, thumbnails: true, manifest: true });
    expect(second.compiled.errors).toEqual([]);

    const after = new Map(
      ['01.png', '02.png', '03.png'].map((name) => [name, sha(readFileSync(join(root, THUMBNAILS_DIR, name)))]),
    );
    expect(after.get('02.png')).not.toBe(before.get('02.png'));
    expect(after.get('01.png')).toBe(before.get('01.png'));
    expect(after.get('03.png')).toBe(before.get('03.png'));
    // Only 02.png (and deck.json) were rewritten; 01/03 keep the old mtime.
    expect(mtimeIs(join(root, 'thumbnails/01.png'), PAST)).toBe(true);
    expect(mtimeIs(join(root, 'thumbnails/03.png'), PAST)).toBe(true);
    expect(statSync(join(root, 'thumbnails/02.png')).mtimeMs).toBeGreaterThan(PAST.getTime());
    expect(statSync(join(root, 'deck.json')).mtimeMs).toBeGreaterThan(PAST.getTime());

    expect(second.written).toEqual(expect.arrayContaining(['thumbnails/02.png', 'deck.json']));
    expect(second.written).not.toContain('thumbnails/01.png');
    expect(second.written).not.toContain('thumbnails/03.png');
    expect(second.manifest!.slides_detail[1]!.elements[0]).toEqual({ id: 'p', kind: 'text', chars: 7 });
    expect(second.manifest).not.toEqual(first.manifest);
  });

  it('флаги независимы: thumbnails без manifest → deck.json нет; добавление manifest не перезаписывает готовые миниатюры', async () => {
    const root = tempDeck();
    const thumbsOnly = await buildDeck(root, { engine, thumbnails: true });
    expect(thumbsOnly.compiled.errors).toEqual([]);
    expect(thumbsOnly.manifest).toBeUndefined();
    expect(thumbsOnly.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
    expect(thumbNames(root)).toEqual(['01.png', '02.png', '03.png']);
    expect(existsSync(join(root, 'deck.json'))).toBe(false);
    expect(thumbsOnly.written).toContain('thumbnails/01.png');

    for (const rel of thumbsOnly.thumbnails) setMtime(join(root, rel), PAST);
    const both = await buildDeck(root, { engine, thumbnails: true, manifest: true });
    expect(existsSync(join(root, 'deck.json'))).toBe(true);
    expect(both.written).toContain('deck.json');
    for (const rel of both.thumbnails) expect(mtimeIs(join(root, rel), PAST)).toBe(true);
    expect(both.written).not.toEqual(expect.arrayContaining(both.thumbnails));
  });

  it('thumbnails: true без engine → шаг пропускается (thumbnails пуст, файлов нет), deck.json пишется', async () => {
    const root = tempDeck();
    const result = await buildDeck(root, { manifest: true, thumbnails: true });
    expect(result.compiled.errors).toEqual([]);
    expect(result.thumbnails).toEqual([]);
    expect(existsSync(join(root, THUMBNAILS_DIR))).toBe(false);
    expect(existsSync(join(root, 'deck.json'))).toBe(true);
    // The manifest still carries the canonical thumb paths (no file was rendered without an engine).
    expect(result.manifest!.slides_detail.map((slide) => slide.thumb)).toEqual([
      'thumbnails/01.png',
      'thumbnails/02.png',
      'thumbnails/03.png',
    ]);
  });

  it('слайд с ошибкой компиляции миниатюру не получает; manifest перечисляет оба слайда', async () => {
    const slides = {
      '01-good.html': '---\nid: good\nlayout: free\ntitle: Good\n---\n<p data-id="p">ok</p>\n',
      '02-bad.html': [
        '---',
        'id: bad',
        'layout: diagram',
        'title: Bad',
        '---',
        '<h2 data-slot="title" data-id="title">Bad</h2>',
        '<pre class="mermaid" data-slot="diagram" data-id="flow">this is not a diagram @@@</pre>',
        '',
      ].join('\n'),
    };
    const root = writeDeck(slides, MINI_DECK_YAML);
    roots.push(root);
    const result = await buildDeck(root, { engine, thumbnails: true, manifest: true });
    expect(result.compiled.errors.map((error) => error.code)).toEqual(['E600']);
    expect(result.thumbnails).toEqual(['thumbnails/01.png']);
    expect(thumbNames(root)).toEqual(['01.png']);
    expect(pngSize(readFileSync(join(root, 'thumbnails/01.png')))).toEqual({ width: 320, height: 180 });
    expect(result.manifest!.slides_detail.map((slide) => slide.id)).toEqual(['good', 'bad']);
    expect(result.manifest!.slides_detail[1]!.thumb).toBe('thumbnails/02.png');
    expect(existsSync(join(root, 'thumbnails/02.png'))).toBe(false);
    // T1.10 M2: E600 of the failed slide is visible in the manifest and in report.ok.
    expect(result.manifest!.slides_detail[1]!.lint).toEqual([{ rule: 'E600', severity: 'error' }]);
    expect(result.manifest!.lint).toEqual({ errors: 1, warnings: 0 });
    expect(result.report.ok).toBe(false);
    expect(result.report.ok).toBe(result.manifest!.lint.errors === 0);
  });
});

describe('renderThumbnails и thumbnailPath', () => {
  it('renderThumbnails(engine, compiled, { width: 320 }): root берётся из compiled.root, 320×180; повторный вызов ничего не пишет', async () => {
    const root = tempDeck();
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { engine, measure: false });
    expect(compiled.errors).toEqual([]);
    expect(compiled.root).toBe(deck.root);

    const first = await renderThumbnails(engine, compiled, { width: 320 });
    expect(first.files).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
    expect(first.written).toEqual(first.files);
    for (const rel of first.files) expect(pngSize(readFileSync(join(root, rel)))).toEqual({ width: 320, height: 180 });

    for (const rel of first.files) setMtime(join(root, rel), PAST);
    const second = await renderThumbnails(engine, compiled, { width: 320 });
    expect(second.files).toEqual(first.files);
    expect(second.written).toEqual([]);
    for (const rel of first.files) expect(mtimeIs(join(root, rel), PAST)).toBe(true);
  });

  it('width и root переопределяются: { width: 160, root: out } → PNG 160×90 в другом каталоге; дека не тронута', async () => {
    const root = tempDeck();
    const out = tempRoot('prs-thumbs-out-');
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { engine, measure: false });
    const result = await renderThumbnails(engine, compiled, { width: 160, root: out });
    expect(result.files).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
    for (const rel of result.files) expect(pngSize(readFileSync(join(out, rel)))).toEqual({ width: 160, height: 90 });
    expect(existsSync(join(root, THUMBNAILS_DIR))).toBe(false);
  });

  it('thumbnailPath: NN = номер файла слайда (2 цифры до 99, 3 — от 100); запасной вариант — позиция слайда', () => {
    expect(thumbnailPath({ file: 'slides/01-a.html', index: 0 })).toBe('thumbnails/01.png');
    expect(thumbnailPath({ file: 'slides/07-intro.html', index: 6 })).toBe('thumbnails/07.png');
    expect(thumbnailPath({ file: 'slides/99-end.html', index: 98 })).toBe('thumbnails/99.png');
    expect(thumbnailPath({ file: 'slides/100-big.html', index: 99 })).toBe('thumbnails/100.png');
    expect(thumbnailPath({ file: 'slides/no-number.html', index: 4 })).toBe('thumbnails/05.png');
    expect(thumbnailPath({ file: 'slides\\03-win.html', index: 2 })).toBe('thumbnails/03.png');
    expect(THUMBNAILS_DIR).toBe('thumbnails');
    expect(THUMBNAIL_WIDTH).toBe(320);
    expect(THUMBNAIL_HEIGHT).toBe(180);
  });
});

describe('очистка устаревших миниатюр (T1.6b п.6, T1.4)', () => {
  it('удаление слайда → его thumbnails/NN.png удаляется и попадает в removed; чужие файлы в thumbnails/ не тронуты; written его не содержит', async () => {
    const root = tempDeck();
    const first = await buildDeck(root, { engine, thumbnails: true });
    expect(first.compiled.errors).toEqual([]);
    expect(first.removed).toEqual([]);
    expect(first.written).toEqual(expect.arrayContaining(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']));

    // Foreign entries that must survive; `100.png` matches ^\d{2,3}\.png$ and is stale,
    // so it is removed together with the deleted slide's 03.png.
    mkdirSync(join(root, THUMBNAILS_DIR, 'notes'), { recursive: true });
    writeFileSync(join(root, THUMBNAILS_DIR, 'keep.txt'), 'keep\n', 'utf8');
    writeFileSync(join(root, THUMBNAILS_DIR, 'custom.png'), 'custom', 'utf8');
    writeFileSync(join(root, THUMBNAILS_DIR, '1.png'), 'one', 'utf8');
    // Case-only names (`01.PNG`) are the same file on Windows, so use a non-matching extension.
    writeFileSync(join(root, THUMBNAILS_DIR, '01.png.bak'), 'backup', 'utf8');
    writeFileSync(join(root, THUMBNAILS_DIR, 'notes', '05.png'), 'nested', 'utf8');
    writeFileSync(join(root, THUMBNAILS_DIR, '100.png'), 'stale-3-digit', 'utf8');
    rmSync(join(root, 'slides', '03-c.html'));

    const second = await buildDeck(root, { engine, thumbnails: true });
    expect(second.compiled.errors).toEqual([]);
    expect(second.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/02.png']);
    expect(second.removed).toEqual(['thumbnails/03.png', 'thumbnails/100.png']);
    expect(second.written).not.toContain('thumbnails/03.png');
    expect(second.written).not.toContain('thumbnails/100.png');
    expect(existsSync(join(root, THUMBNAILS_DIR, '03.png'))).toBe(false);
    expect(existsSync(join(root, THUMBNAILS_DIR, '100.png'))).toBe(false);

    for (const [rel, text] of [
      ['keep.txt', 'keep\n'],
      ['custom.png', 'custom'],
      ['1.png', 'one'],
      ['01.png.bak', 'backup'],
      ['notes/05.png', 'nested'],
    ] as const) {
      expect(readFileSync(join(root, THUMBNAILS_DIR, rel), 'utf8'), rel).toBe(text);
    }
    // Slides 01/02 are unchanged → their thumbnails are not rewritten, only stale ones removed.
    expect(second.written).not.toEqual(expect.arrayContaining(second.thumbnails));
  });

  it('без thumbnails: true или без engine очистка не выполняется (removed: []): устаревший PNG остаётся; включение thumbnails чистит его', async () => {
    const root = tempDeck();
    await buildDeck(root, { engine, thumbnails: true });
    rmSync(join(root, 'slides', '03-c.html'));

    const noEngine = await buildDeck(root, { thumbnails: true });
    expect(noEngine.thumbnails).toEqual([]);
    expect(noEngine.removed).toEqual([]);
    expect(existsSync(join(root, THUMBNAILS_DIR, '03.png'))).toBe(true);

    const off = await buildDeck(root, { engine });
    expect(off.thumbnails).toEqual([]);
    expect(off.removed).toEqual([]);
    expect(existsSync(join(root, THUMBNAILS_DIR, '03.png'))).toBe(true);

    const on = await buildDeck(root, { engine, thumbnails: true });
    expect(on.removed).toEqual(['thumbnails/03.png']);
    expect(on.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/02.png']);
    expect(existsSync(join(root, THUMBNAILS_DIR, '03.png'))).toBe(false);
  });

  it('renderThumbnails: removed перечисляет только устаревшие NN.png в root (строго ^\\d{2,3}\\.png$), чужие файлы и дека не тронуты', async () => {
    const root = tempDeck();
    const out = tempRoot('prs-thumbs-clean-');
    mkdirSync(join(out, THUMBNAILS_DIR), { recursive: true });
    writeFileSync(join(out, THUMBNAILS_DIR, '99.png'), 'stale', 'utf8');
    writeFileSync(join(out, THUMBNAILS_DIR, 'keep.txt'), 'keep', 'utf8');
    writeFileSync(join(out, THUMBNAILS_DIR, '007.png'), 'stale-3-digit', 'utf8');
    writeFileSync(join(out, THUMBNAILS_DIR, '7.png'), 'one-digit-foreign', 'utf8');

    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { engine, measure: false });
    const result = await renderThumbnails(engine, compiled, { root: out });
    expect(result.files).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
    expect(result.removed).toEqual(['thumbnails/007.png', 'thumbnails/99.png']);
    expect(existsSync(join(out, THUMBNAILS_DIR, '99.png'))).toBe(false);
    expect(existsSync(join(out, THUMBNAILS_DIR, '007.png'))).toBe(false);
    expect(readFileSync(join(out, THUMBNAILS_DIR, 'keep.txt'), 'utf8')).toBe('keep');
    expect(readFileSync(join(out, THUMBNAILS_DIR, '7.png'), 'utf8')).toBe('one-digit-foreign');
    // The deck itself (root) was not touched by a root-override render.
    expect(existsSync(join(root, THUMBNAILS_DIR))).toBe(false);
  });

  it('T1.11 m6: слайд с ошибкой компиляции сохраняет старую миниатюру; удаляются только номера слайдов, которых больше нет в деке', async () => {
    const root = tempDeck();
    const first = await buildDeck(root, { engine, thumbnails: true });
    expect(first.compiled.errors).toEqual([]);
    expect(thumbNames(root)).toEqual(['01.png', '02.png', '03.png']);
    const old02 = readFileSync(join(root, THUMBNAILS_DIR, '02.png'));
    // A stale thumbnail of a number that is NOT a slide of the deck: still removed.
    writeFileSync(join(root, THUMBNAILS_DIR, '99.png'), 'stale', 'utf8');

    // Slide 02 now fails to compile (bad Mermaid → E600): it is not rendered again,
    // but it is still a slide of the deck → its old thumbnail must survive.
    const BAD_DIAGRAM = [
      '---', 'id: b', 'layout: diagram', 'title: B', '---',
      '<h2 data-slot="title" data-id="title">B</h2>',
      '<pre class="mermaid" data-slot="diagram" data-id="flow">this is not a diagram @@@</pre>',
      '',
    ].join('\n');
    writeFileSync(join(root, 'slides', '02-b.html'), BAD_DIAGRAM, 'utf8');
    const second = await buildDeck(root, { engine, thumbnails: true });
    expect(second.compiled.errors.map((error) => error.code)).toEqual(['E600']);
    expect(second.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/03.png']);
    expect(second.written).not.toContain('thumbnails/02.png');
    expect(second.removed).toEqual(['thumbnails/99.png']);
    expect(thumbNames(root)).toEqual(['01.png', '02.png', '03.png']);
    expect(readFileSync(join(root, THUMBNAILS_DIR, '02.png')).equals(old02)).toBe(true);

    // Slide 03 is deleted from the deck while 02 still has a compile error: only
    // 03.png is removed; the failed slide's old 02.png stays.
    rmSync(join(root, 'slides', '03-c.html'));
    const third = await buildDeck(root, { engine, thumbnails: true });
    expect(third.compiled.errors.map((error) => error.code)).toEqual(['E600']);
    expect(third.thumbnails).toEqual(['thumbnails/01.png']);
    expect(third.removed).toEqual(['thumbnails/03.png']);
    expect(third.written).not.toContain('thumbnails/02.png');
    expect(thumbNames(root)).toEqual(['01.png', '02.png']);
    expect(existsSync(join(root, THUMBNAILS_DIR, '03.png'))).toBe(false);
    expect(readFileSync(join(root, THUMBNAILS_DIR, '02.png')).equals(old02)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* T7.4 — hi-res миниатюры thumbnails/large/NN.png (1280×720)                   */
/* -------------------------------------------------------------------------- */

const BAD_DIAGRAM_SLIDE = [
  '---', 'id: b', 'layout: diagram', 'title: B', '---',
  '<h2 data-slot="title" data-id="title">B</h2>',
  '<pre class="mermaid" data-slot="diagram" data-id="flow">this is not a diagram @@@</pre>',
  '',
].join('\n');

describe('T7.4 — hi-res миниатюры thumbnails/large/NN.png (1280×720, thumbnailsLarge)', () => {
  const LARGE = ['thumbnails/large/01.png', 'thumbnails/large/02.png', 'thumbnails/large/03.png'];

  it('по умолчанию выключены: buildDeck({thumbnails:true}) не создаёт thumbnails/large/ и возвращает thumbnailsLarge: []', async () => {
    const root = tempDeck();
    const result = await buildDeck(root, { engine, thumbnails: true, manifest: true });
    expect(result.compiled.errors).toEqual([]);
    expect(result.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
    expect(result.thumbnailsLarge).toEqual([]);
    expect(existsSync(join(root, THUMBNAILS_LARGE_DIR))).toBe(false);
    expect(thumbNames(root)).toEqual(['01.png', '02.png', '03.png']);
    // thumbnailsLarge without engine is skipped just like thumbnails.
    const noEngine = await buildDeck(root, { thumbnailsLarge: true });
    expect(noEngine.thumbnailsLarge).toEqual([]);
    expect(existsSync(join(root, THUMBNAILS_LARGE_DIR))).toBe(false);
  });

  it('thumbnailsLarge: true → 3 PNG 1280×720 в thumbnails/large/NN.png; 320-миниатюры и manifest.thumb не меняются; байты детерминированы', async () => {
    const root = tempDeck();
    const first = await buildDeck(root, { engine, thumbnails: true, manifest: true, thumbnailsLarge: true });
    expect(first.compiled.errors).toEqual([]);
    expect(first.thumbnailsLarge).toEqual(LARGE);
    expect(first.written).toEqual(expect.arrayContaining([...LARGE, 'thumbnails/01.png', 'deck.json']));
    expect(thumbNames(root)).toEqual(['01.png', '02.png', '03.png', 'large']);

    const firstLarge = new Map<string, Buffer>();
    for (const rel of LARGE) {
      const png = readFileSync(join(root, rel));
      firstLarge.set(rel, png);
      expect(pngSize(png), rel).toEqual({ width: 1280, height: 720 });
      expect(pngSize(png), rel).toEqual({ width: THUMBNAIL_LARGE_WIDTH, height: THUMBNAIL_LARGE_HEIGHT });
      expect(png.length, rel).toBeGreaterThan(5_000);
    }
    // Three different slides → three different hi-res pictures; 1280 ≠ 320 bytes.
    expect(new Set([...firstLarge.values()].map(sha)).size).toBe(3);
    expect(sha(firstLarge.get(LARGE[0]!)!)).not.toBe(sha(readFileSync(join(root, 'thumbnails/01.png'))));
    // The manifest keeps pointing at the 320 px covers only.
    expect(first.manifest!.slides_detail.map((slide) => slide.thumb)).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);

    // Second build: identical bytes, neither the large nor the small set is rewritten.
    const allFiles = [...LARGE, 'thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png', 'deck.json'];
    for (const rel of allFiles) setMtime(join(root, rel), PAST);
    const second = await buildDeck(root, { engine, thumbnails: true, manifest: true, thumbnailsLarge: true });
    expect(second.thumbnailsLarge).toEqual(LARGE);
    expect(second.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
    // build/ artefacts are always rewritten; none of the thumbnails (large or small) nor deck.json changed.
    expect(second.written.filter((file) => file.startsWith('thumbnails/') || file === 'deck.json')).toEqual([]);
    for (const rel of LARGE) expect(sha(readFileSync(join(root, rel))), rel).toBe(sha(firstLarge.get(rel)!));
    for (const rel of allFiles) expect(mtimeIs(join(root, rel), PAST), `${rel} untouched`).toBe(true);
  });

  it('флаги независимы: thumbnailsLarge без thumbnails создаёт только large; изменение слайда перезаписывает только его large-файл', async () => {
    const root = tempDeck();
    const largeOnly = await buildDeck(root, { engine, thumbnailsLarge: true });
    expect(largeOnly.compiled.errors).toEqual([]);
    expect(largeOnly.thumbnails).toEqual([]);
    expect(largeOnly.thumbnailsLarge).toEqual(LARGE);
    expect(existsSync(join(root, 'thumbnails', '01.png'))).toBe(false);
    expect(thumbNames(root)).toEqual(['large']); // only the large/ subdirectory exists, no 320 px files
    for (const rel of LARGE) expect(pngSize(readFileSync(join(root, rel)))).toEqual({ width: 1280, height: 720 });

    for (const rel of LARGE) setMtime(join(root, rel), PAST);
    const before = new Map(LARGE.map((rel) => [rel, sha(readFileSync(join(root, rel)))]));
    // Slide b changes: only large/02.png is rewritten; 01/03 keep bytes and mtime.
    writeFileSync(join(root, 'slides', '02-b.html'), MINI_SLIDE_B.replace('Привет', 'Привет!'), 'utf8');
    const second = await buildDeck(root, { engine, thumbnailsLarge: true });
    expect(second.compiled.errors).toEqual([]);
    expect(second.written).toContain('thumbnails/large/02.png');
    expect(second.written).not.toContain('thumbnails/large/01.png');
    expect(second.written).not.toContain('thumbnails/large/03.png');
    expect(second.thumbnailsLarge).toEqual(LARGE);
    expect(sha(readFileSync(join(root, 'thumbnails/large/02.png')))).not.toBe(before.get('thumbnails/large/02.png'));
    expect(sha(readFileSync(join(root, 'thumbnails/large/01.png')))).toBe(before.get('thumbnails/large/01.png'));
    expect(sha(readFileSync(join(root, 'thumbnails/large/03.png')))).toBe(before.get('thumbnails/large/03.png'));
    expect(mtimeIs(join(root, 'thumbnails/large/01.png'), PAST)).toBe(true);
    expect(mtimeIs(join(root, 'thumbnails/large/03.png'), PAST)).toBe(true);
    expect(existsSync(join(root, 'thumbnails', '02.png'))).toBe(false);
  });

  it('очистка large: удалённый слайд и лишний NN.png → removed; чужие файлы и вложенные каталоги не тронуты; слайд с ошибкой компиляции сохраняет старую large-миниатюру', async () => {
    const root = tempDeck();
    const first = await buildDeck(root, { engine, thumbnails: true, thumbnailsLarge: true });
    expect(first.compiled.errors).toEqual([]);
    const largeDir = join(root, THUMBNAILS_LARGE_DIR);
    // Foreign entries that must survive the large cleanup (and the small cleanup, which ignores the large/ directory).
    mkdirSync(join(largeDir, 'notes'), { recursive: true });
    writeFileSync(join(largeDir, 'keep.txt'), 'keep\n', 'utf8');
    writeFileSync(join(largeDir, 'custom.png'), 'custom', 'utf8');
    writeFileSync(join(largeDir, '1.png'), 'one', 'utf8');
    writeFileSync(join(largeDir, 'notes', '05.png'), 'nested', 'utf8');
    writeFileSync(join(largeDir, '99.png'), 'stale-large', 'utf8');
    writeFileSync(join(root, THUMBNAILS_DIR, 'keep.txt'), 'keep-small\n', 'utf8');
    const old01 = readFileSync(join(largeDir, '01.png'));
    const old02 = readFileSync(join(largeDir, '02.png'));
    rmSync(join(root, 'slides', '03-c.html'));

    const second = await buildDeck(root, { engine, thumbnails: true, thumbnailsLarge: true });
    expect(second.compiled.errors).toEqual([]);
    expect(second.thumbnailsLarge).toEqual(['thumbnails/large/01.png', 'thumbnails/large/02.png']);
    expect(second.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/02.png']);
    expect(second.removed).toEqual(['thumbnails/03.png', 'thumbnails/large/03.png', 'thumbnails/large/99.png']);
    expect(existsSync(join(largeDir, '03.png'))).toBe(false);
    expect(existsSync(join(largeDir, '99.png'))).toBe(false);
    expect(second.written).not.toEqual(expect.arrayContaining(['thumbnails/large/01.png', 'thumbnails/large/02.png', 'thumbnails/01.png', 'thumbnails/02.png']));
    for (const [rel, text] of [
      ['keep.txt', 'keep\n'],
      ['custom.png', 'custom'],
      ['1.png', 'one'],
      ['notes/05.png', 'nested'],
    ] as const) {
      expect(readFileSync(join(largeDir, rel), 'utf8'), rel).toBe(text);
    }
    expect(readFileSync(join(root, THUMBNAILS_DIR, 'keep.txt'), 'utf8')).toBe('keep-small\n');
    expect(readFileSync(join(largeDir, '01.png')).equals(old01)).toBe(true);
    expect(readFileSync(join(largeDir, '02.png')).equals(old02)).toBe(true);

    // A compile-error slide keeps its previous large render (it is still a slide of the deck).
    writeFileSync(join(root, 'slides', '02-b.html'), BAD_DIAGRAM_SLIDE, 'utf8');
    const third = await buildDeck(root, { engine, thumbnails: true, thumbnailsLarge: true });
    expect(third.compiled.errors.map((error) => error.code)).toEqual(['E600']);
    expect(third.thumbnailsLarge).toEqual(['thumbnails/large/01.png']);
    expect(third.removed).toEqual([]);
    // The failed slide is still in the deck → its large 02.png survives; no new stale large files remain.
    expect(third.written).not.toContain('thumbnails/large/02.png');
    expect(readFileSync(join(largeDir, '02.png')).equals(old02)).toBe(true);
    expect(existsSync(join(largeDir, '03.png'))).toBe(false);
    expect(existsSync(join(largeDir, '01.png'))).toBe(true);
  });

  it('renderLargeThumbnails(engine, compiled, {root, width}): 1280×720 по умолчанию, переопределения работают; thumbnailLargePath = thumbnails/large/NN.png', async () => {
    const root = tempDeck();
    const out = tempRoot('prs-thumbs-large-out-');
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { engine, measure: false });
    expect(compiled.errors).toEqual([]);

    const first = await renderLargeThumbnails(engine, compiled);
    expect(first.files).toEqual(LARGE);
    expect(first.written).toEqual(LARGE);
    for (const rel of LARGE) expect(pngSize(readFileSync(join(root, rel)))).toEqual({ width: 1280, height: 720 });
    expect(existsSync(join(root, 'thumbnails', '01.png'))).toBe(false); // the 320 px set is not touched

    // Second run: nothing rewritten (changed bytes only), removed stays empty.
    for (const rel of LARGE) setMtime(join(root, rel), PAST);
    const second = await renderLargeThumbnails(engine, compiled);
    expect(second.written).toEqual([]);
    for (const rel of LARGE) expect(mtimeIs(join(root, rel), PAST)).toBe(true);

    // Width and root overrides: 960×540 into another directory; the deck is untouched.
    const small = await renderLargeThumbnails(engine, compiled, { width: 960, root: out });
    expect(small.files).toEqual(LARGE);
    for (const rel of small.files) expect(pngSize(readFileSync(join(out, rel)))).toEqual({ width: 960, height: 540 });
    expect(existsSync(join(out, THUMBNAILS_LARGE_DIR))).toBe(true);

    expect(thumbnailLargePath({ file: 'slides/01-a.html', index: 0 })).toBe('thumbnails/large/01.png');
    expect(thumbnailLargePath({ file: 'slides/07-intro.html', index: 6 })).toBe('thumbnails/large/07.png');
    expect(thumbnailLargePath({ file: 'slides/100-big.html', index: 99 })).toBe('thumbnails/large/100.png');
    expect(thumbnailLargePath({ file: 'slides/no-number.html', index: 4 })).toBe('thumbnails/large/05.png');
    expect(thumbnailLargePath({ file: 'slides\\03-win.html', index: 2 })).toBe('thumbnails/large/03.png');
    expect(THUMBNAILS_LARGE_DIR).toBe('thumbnails/large');
    expect(THUMBNAIL_LARGE_WIDTH).toBe(1280);
    expect(THUMBNAIL_LARGE_HEIGHT).toBe(720);
  });
});
