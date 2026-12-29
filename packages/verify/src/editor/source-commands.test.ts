/**
 * T4.1 `test:edit-golden` — host contract of the four live-editing UI commands
 * on temp copies of fixtures (`fixtures/**` is never modified):
 *
 *   prs_slide_source_get, prs_slide_preview, prs_slide_patch, prs_slide_source_put
 *
 * Covers acceptance criterion 4: registration/args/busy (E400/E401/E402/E403/
 * E407/E409/E014/E016/E019/E225), canonicalization + hash, elements/editables
 * (table cells without ids with the implied tbody in domPath, list addressing),
 * layoutInfo, parseError on a broken slide, preview html/lint/boxes without
 * writing, golden before → ops → after for replaceRange / moveElement li /
 * setBox / setLocked with inverse restoring the source byte-for-byte, changed:
 * false, reconcile on source_put, repair of a parse-broken slide, atomicity
 * (no *.tmp, file bytes intact on every error), noteOperation/lastOperation
 * and `prs_deck_build` seeing an edit.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyPatches } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import {
  copyBasicDeck,
  errorOf,
  makeTempRoot,
  payloadOf,
  readBytes,
  readText,
  runUi,
  sha256Hex,
  tmpFiles,
  writeMiniDeck,
  type EditorEnvelope,
} from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const GOLDEN_BULLETS = [
  '---',
  'id: golden-bullets',
  'layout: bullets',
  'title: Golden bullets',
  '---',
  '<h2 data-slot="title" data-id="title">Golden bullets</h2>',
  '<ul data-slot="bullets" data-id="bullets">',
  '  <li data-id="n1">First item</li>',
  '  <li data-id="n2">Second item</li>',
  '  <li data-id="n3">Third item</li>',
  '</ul>',
  '',
].join('\n');

const GOLDEN_BULLETS_EDITED = GOLDEN_BULLETS.replace('First item', 'First item (edited)');
const GOLDEN_BULLETS_MOVED = [
  '---',
  'id: golden-bullets',
  'layout: bullets',
  'title: Golden bullets',
  '---',
  '<h2 data-slot="title" data-id="title">Golden bullets</h2>',
  '<ul data-slot="bullets" data-id="bullets">',
  '  <li data-id="n3">Third item</li>',
  '  <li data-id="n1">First item</li>',
  '  <li data-id="n2">Second item</li>',
  '</ul>',
  '',
].join('\n');

const GOLDEN_FREE = [
  '---',
  'id: golden-free',
  'layout: free',
  'title: Golden free',
  '---',
  '<h2 data-id="h-1">Free heading</h2>',
  '<p data-id="p-1">Move me around</p>',
  '<p data-id="p-locked" data-locked="true" style="left: 40px; top: 500px; width: 300px; height: 60px">Locked note</p>',
  '',
].join('\n');

const GOLDEN_FREE_BOX = [
  '---',
  'id: golden-free',
  'layout: free',
  'title: Golden free',
  '---',
  '<h2 data-id="h-1">Free heading</h2>',
  '<p data-id="p-1" data-locked="true" style="left: 120px; top: 240px; width: 640px; height: 360px">Move me around</p>',
  '<p data-id="p-locked" data-locked="true" style="left: 40px; top: 500px; width: 300px; height: 60px">Locked note</p>',
  '',
].join('\n');

const GOLDEN_FREE_UNLOCKED = [
  '---',
  'id: golden-free',
  'layout: free',
  'title: Golden free',
  '---',
  '<h2 data-id="h-1">Free heading</h2>',
  '<p data-id="p-1" data-locked="true" style="left: 120px; top: 240px; width: 640px; height: 360px">Move me around</p>',
  '<p data-id="p-locked">Locked note</p>',
  '',
].join('\n');

const BROKEN_FRONT_MATTER = ['---', 'id: golden-bullets', 'layout: bullets', 'title: "oops', '---', '<p>x</p>', ''].join('\n');
const BROKEN_FRONT_MATTER_PRINT = '---\nid: why-algorithms\nlayout: bullets\ntitle: "oops\n---\n<p>x</p>\n';

let root = '';
let service: DeckService;

/** Creates a fresh mini deck with a unique id (each mutating test owns its copy). */
function mini(deckId: string, slides: readonly { file: string; source: string }[]): string {
  return writeMiniDeck(root, deckId, slides);
}

const goldenSlides = (): { file: string; source: string }[] => [
  { file: '01-bullets.html', source: GOLDEN_BULLETS },
  { file: '02-free.html', source: GOLDEN_FREE },
];

async function hashOf(deckId: string, slideId: string): Promise<string> {
  const env = await runUi(service, 'prs_slide_source_get', { deckId, slideId });
  return String(payloadOf(env)['hash']);
}

beforeAll(() => {
  root = makeTempRoot('prs-editor-');
  service = new DeckService({ decksRoot: root });
  copyBasicDeck(root, 'basic');
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (root !== '') {
    // All tests leave no temp files behind.
    expect(tmpFiles(root)).toEqual([]);
  }
});

describe('prs_slide_source_get', () => {
  it('canonicalizes BOM/CRLF, hashes canonical UTF-8, lists addressable elements + list editables, never writes', async () => {
    const deckId = 'case-get-canon';
    const deckRoot = copyBasicDeck(root, deckId);
    const file = join(deckRoot, 'slides', '03-bullets.html');
    const original = readText(file);
    // BOM + CRLF + no trailing newline on disk: canonicalization is in memory only.
    const rawOnDisk = '\uFEFF' + original.replace(/\n/g, '\r\n').replace(/\r\n$/, '');
    writeFileSync(file, rawOnDisk, 'utf8');
    const bytesBefore = readBytes(file);

    const env = await runUi(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' });
    const p = payloadOf(env);
    const source = p['source'] as string;
    expect(source).not.toContain('\uFEFF');
    expect(source).not.toContain('\r');
    expect(source.endsWith('\n')).toBe(true);
    expect(source).toBe(original);
    expect(p['hash']).toBe(sha256Hex(source));
    expect(p['hash']).toMatch(/^[0-9a-f]{64}$/);
    expect(p['deckId']).toBe(deckId);
    expect(p['slideId']).toBe('why-algorithms');
    expect(p['file']).toBe('slides/03-bullets.html');
    expect(p['layout']).toBe('bullets');
    expect(p['title']).toBe('Why algorithms matter');
    expect(p['index']).toBe(2);
    expect(p['parseError']).toBeUndefined();
    // The read never writes: the raw BOM/CRLF bytes are still on disk.
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    expect(readText(file)).toBe(rawOnDisk);

    // Addressable elements in source order with ranges into the canonical source.
    const elements = p['elements'] as Array<Record<string, unknown>>;
    expect(elements.map((el) => el['id'])).toEqual(['title', 'bullets', 'b1', 'b2', 'b3', 'b4', 'b5']);
    const title = elements[0] as {
      kind: string;
      tag: string;
      slot?: string;
      locked: boolean;
      editable: boolean;
      sourceRange: { start: number; end: number };
      contentRange?: { start: number; end: number };
    };
    expect(title).toMatchObject({ id: 'title', kind: 'heading', tag: 'h2', slot: 'title', locked: false, editable: true });
    expect(source.slice(title.sourceRange.start, title.sourceRange.end)).toBe('<h2 data-slot="title" data-id="title">Why algorithms matter</h2>');
    expect(title.contentRange).toBeDefined();
    expect(source.slice(title.contentRange!.start, title.contentRange!.end)).toBe('Why algorithms matter');
    const ul = elements[1] as { kind: string; tag: string; slot?: string; editable: boolean; sourceRange: { start: number; end: number }; contentRange?: { start: number; end: number } };
    expect(ul).toMatchObject({ id: 'bullets', kind: 'list', tag: 'ul', slot: 'bullets', editable: false });
    expect(ul.contentRange).toBeUndefined();
    const b1 = elements[2] as { kind: string; tag: string; editable: boolean; sourceRange: { start: number; end: number }; contentRange: { start: number; end: number } };
    expect(b1).toMatchObject({ id: 'b1', kind: 'list-item', tag: 'li', editable: true });
    expect(source.slice(b1.sourceRange.start, b1.sourceRange.end)).toBe('<li data-id="b1">An algorithm is a finite sequence of unambiguous steps</li>');
    expect(source.slice(b1.contentRange.start, b1.contentRange.end)).toBe('An algorithm is a finite sequence of unambiguous steps');

    // Editables: h2 + five li (all with ids) with the list addressing.
    const editables = p['editables'] as Array<Record<string, unknown>>;
    expect(editables.map((item) => [item['tag'], item['id']])).toEqual([
      ['h2', 'title'],
      ['li', 'b1'],
      ['li', 'b2'],
      ['li', 'b3'],
      ['li', 'b4'],
      ['li', 'b5'],
    ]);
    const firstLi = editables[1] as {
      domPath: Array<{ tag: string; index: number }>;
      listId?: string;
      listTag?: string;
      listSlot?: string;
      itemTag?: string;
      itemIndex?: number;
      sourceRange: { start: number; end: number };
      contentRange: { start: number; end: number };
    };
    expect(firstLi.domPath).toEqual([
      { tag: 'ul', index: 0 },
      { tag: 'li', index: 0 },
    ]);
    expect(firstLi).toMatchObject({ listId: 'bullets', listTag: 'ul', listSlot: 'bullets', itemTag: 'li', itemIndex: 0 });
    expect((editables[5] as { itemIndex?: number }).itemIndex).toBe(4);
    expect(source.slice(firstLi.contentRange.start, firstLi.contentRange.end)).toBe('An algorithm is a finite sequence of unambiguous steps');

    // layoutInfo comes from the catalog; constraints are a plain object.
    const layoutInfo = p['layoutInfo'] as { id: string; name?: string; slots: Array<Record<string, unknown>>; constraints: Record<string, unknown> };
    expect(layoutInfo.id).toBe('bullets');
    expect(typeof layoutInfo.name).toBe('string');
    expect(layoutInfo.slots.map((slot) => slot['id'])).toEqual(['title', 'bullets']);
    expect(layoutInfo.slots[0]).toMatchObject({ id: 'title', required: true, multiple: false });
    expect(Array.isArray(layoutInfo.slots[0]?.['kinds'])).toBe(true);
    expect(typeof layoutInfo.constraints).toBe('object');
    expect(layoutInfo.constraints['maxItems']).toBe(6);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('editables cover table cells without data-id: tableId/rowIndex/cellIndex and domPath with the implied tbody', async () => {
    const env = await runUi(service, 'prs_slide_source_get', { deckId: 'basic', slideId: 'operations-table' });
    const p = payloadOf(env);
    const source = p['source'] as string;
    const editables = p['editables'] as Array<{
      tag: string;
      id?: string;
      domPath: Array<{ tag: string; index: number }>;
      sourceRange: { start: number; end: number };
      contentRange: { start: number; end: number };
      tableId?: string;
      rowIndex?: number;
      cellIndex?: number;
    }>;
    const cells = editables.filter((item) => item.tag === 'th' || item.tag === 'td');
    expect(cells).toHaveLength(25);
    // No table cell has a data-id in the fixture — editables still address every one.
    expect(cells.every((cell) => cell.id === undefined)).toBe(true);
    const firstHeader = cells[0]!;
    expect(firstHeader.tag).toBe('th');
    expect(firstHeader.domPath).toEqual([
      { tag: 'table', index: 0 },
      { tag: 'thead', index: 0 },
      { tag: 'tr', index: 0 },
      { tag: 'th', index: 0 },
    ]);
    expect(firstHeader).toMatchObject({ tableId: 'table', rowIndex: 0, cellIndex: 0 });
    expect(source.slice(firstHeader.contentRange.start, firstHeader.contentRange.end)).toBe('Operation');
    // First body cell: the browser auto-inserts <tbody>, the domPath accounts for it.
    const firstBody = cells[5]!;
    expect(firstBody.tag).toBe('td');
    expect(firstBody.domPath).toEqual([
      { tag: 'table', index: 0 },
      { tag: 'tbody', index: 0 },
      { tag: 'tr', index: 0 },
      { tag: 'td', index: 0 },
    ]);
    expect(firstBody).toMatchObject({ tableId: 'table', rowIndex: 1, cellIndex: 0 });
    expect(source.slice(firstBody.contentRange.start, firstBody.contentRange.end)).toBe('Search');
    const lastCell = cells[24]!;
    expect(lastCell).toMatchObject({ rowIndex: 4, cellIndex: 4, tableId: 'table' });
    expect(source.slice(lastCell.contentRange.start, lastCell.contentRange.end)).toBe('$O(\\log n)$');
    // The table itself is an addressable, non-editable element.
    const elements = p['elements'] as Array<Record<string, unknown>>;
    const table = elements.find((el) => el['id'] === 'table');
    expect(table).toMatchObject({ kind: 'table', tag: 'table', editable: false });
    const layoutInfo = p['layoutInfo'] as { id: string; slots: Array<{ id: string }> };
    expect(layoutInfo.id).toBe('table');
    expect(layoutInfo.slots.map((slot) => slot.id)).toEqual(expect.arrayContaining(['title', 'table']));
  });

  it('returns parseError (not an error envelope) when the canonical text cannot be parsed; HTML parser tolerance keeps elements', async () => {
    // 1) Unparseable front matter (YAML quote): source_get opens the broken slide, preview errors.
    const deckId = 'case-get-broken-fm';
    const deckRoot = copyBasicDeck(root, deckId);
    const file = join(deckRoot, 'slides', '03-bullets.html');
    writeFileSync(file, BROKEN_FRONT_MATTER_PRINT, 'utf8');
    const bytesBefore = readBytes(file);
    const broken = await runUi(service, 'prs_slide_source_get', { deckId, slideId: 'why-algorithms' });
    const p = payloadOf(broken);
    expect(p['source']).toBe(BROKEN_FRONT_MATTER_PRINT);
    expect(p['hash']).toBe(sha256Hex(BROKEN_FRONT_MATTER_PRINT));
    expect(p['elements']).toEqual([]);
    expect(p['editables']).toEqual([]);
    expect(p['layoutInfo']).toBeNull();
    expect(p['parseError']).toMatchObject({ code: 'E001' });
    expect(typeof (p['parseError'] as { message?: unknown }).message).toBe('string');
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    const previewBroken = await runUi(service, 'prs_slide_preview', { deckId, slideId: 'why-algorithms' });
    expect(errorOf(previewBroken).code).toBe('E001');
    expect(readBytes(file).equals(bytesBefore)).toBe(true);

    // 2) HTML with an unbalanced tag: parse5 recovers, so source_get succeeds with elements
    // (no parseError); preview reports the validation error with a position and does not write.
    const tagDeck = 'case-get-broken-tag';
    const tagRoot = copyBasicDeck(root, tagDeck);
    const tagFile = join(tagRoot, 'slides', '03-bullets.html');
    const badTagSource = GOLDEN_BULLETS.replace('</ul>\n', '</ul>\n<foo>bad</foo>\n');
    writeFileSync(tagFile, badTagSource, 'utf8');
    const tagBytes = readBytes(tagFile);
    const tolerant = await runUi(service, 'prs_slide_source_get', { deckId: tagDeck, slideId: 'golden-bullets' });
    const tp = payloadOf(tolerant);
    expect(tp['parseError']).toBeUndefined();
    expect((tp['elements'] as Array<{ id: string }>).map((el) => el.id)).toEqual(['title', 'bullets', 'n1', 'n2', 'n3', 'el-1']);
    expect((tp['source'] as string)).toContain('<foo data-id="el-1">bad</foo>');
    expect(readBytes(tagFile).equals(tagBytes)).toBe(true);
    const previewBad = await runUi(service, 'prs_slide_preview', { deckId: tagDeck, slideId: 'golden-bullets' });
    const err = errorOf(previewBad);
    expect(err.code).toBe('E225');
    expect(Array.isArray(err.details?.['issues'])).toBe(true);
    expect(JSON.stringify(err.details?.['issues'])).toContain('E210');
    expect(readBytes(tagFile).equals(tagBytes)).toBe(true);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('unknown layout → layoutInfo null; E402/E401/E407 for missing slide/deck/unsafe deckId', async () => {
    const deckId = 'case-get-unknown-layout';
    const deckRoot = mini(deckId, [
      {
        file: '01-bullets.html',
        source: ['---', 'id: odd', 'layout: no-such-layout', 'title: Odd', '---', '<p data-id="p-1">Hello</p>', ''].join('\n'),
      },
    ]);
    const env = await runUi(service, 'prs_slide_source_get', { deckId, slideId: 'odd' });
    const p = payloadOf(env);
    expect(p['layoutInfo']).toBeNull();
    expect(p['layout']).toBe('no-such-layout');
    expect((p['elements'] as Array<{ id: string }>).map((el) => el.id)).toEqual(['p-1']);
    expect(existsSync(join(deckRoot, 'build'))).toBe(false);
    expect(errorOf(await runUi(service, 'prs_slide_source_get', { deckId, slideId: 'nope' })).code).toBe('E402');
    expect(errorOf(await runUi(service, 'prs_slide_source_get', { deckId: 'missing-deck', slideId: 'x' })).code).toBe('E401');
    expect(errorOf(await runUi(service, 'prs_slide_source_get', { deckId: '../evil', slideId: 'x' })).code).toBe('E407');
  });
});

describe('prs_slide_preview', () => {
  it('compiles only the target slide: html/lint/boxes, 1920×1080, never writes the slide file or build artefacts', async () => {
    const deckRoot = join(root, 'basic');
    const file = join(deckRoot, 'slides', '03-bullets.html');
    const bytesBefore = readBytes(file);
    const get = payloadOf(await runUi(service, 'prs_slide_source_get', { deckId: 'basic', slideId: 'why-algorithms' }));
    const env = await runUi(service, 'prs_slide_preview', { deckId: 'basic', slideId: 'why-algorithms' });
    const p = payloadOf(env);
    expect(p['source']).toBe(get['source']);
    expect(p['hash']).toBe(get['hash']);
    expect(p['deckId']).toBe('basic');
    expect(p['slideId']).toBe('why-algorithms');
    expect(p['width']).toBe(1920);
    expect(p['height']).toBe(1080);
    const html = p['html'] as string;
    expect(html).toContain('prs-slide');
    expect(html).toContain('data-id="title"');
    expect(html).toContain('Why algorithms matter');
    expect(html).not.toContain('file://');
    const lint = p['lint'] as { errors: number; warnings: number; issues: Array<Record<string, unknown>> };
    expect(lint.errors).toBe(0);
    expect(lint.warnings).toBe(0);
    expect(lint.issues).toEqual([]);
    const boxes = p['boxes'] as Record<string, { left: number; top: number; width: number; height: number }>;
    const ids = (p['elements'] as Array<{ id: string }>).map((el) => el.id);
    expect(ids).toEqual(['title', 'bullets', 'b1', 'b2', 'b3', 'b4', 'b5']);
    for (const id of ids) {
      const box = boxes[id];
      expect(box, `boxes[${id}]`).toBeDefined();
      for (const key of ['left', 'top', 'width', 'height'] as const) expect(typeof box?.[key]).toBe('number');
      expect(Number.isFinite(box?.left)).toBe(true);
    }
    expect(boxes['title']!.width).toBeGreaterThan(100);
    expect(boxes['title']!.left).toBeGreaterThanOrEqual(0);
    expect(boxes['title']!.top).toBeGreaterThanOrEqual(0);
    expect((p['editables'] as unknown[]).length).toBe(6);
    expect(p['parseError']).toBeUndefined();
    // Read-only: slide file untouched, no build/ or deck.json written for a non-Mermaid slide.
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    expect(existsSync(join(deckRoot, 'build'))).toBe(false);
    expect(existsSync(join(deckRoot, 'deck.json'))).toBe(false);
    expect(tmpFiles(root)).toEqual([]);
    // lastOperation recorded by runUiCommand.
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_preview', deckId: 'basic', ok: true });
  });

  it('validation/compile errors come as core codes with details (E225/E210, E402/E401); the file is untouched', async () => {
    const badDeck = 'case-preview-invalid';
    const deckRoot = mini(badDeck, [
      {
        file: '01-bullets.html',
        source: GOLDEN_BULLETS.replace('</ul>\n', '</ul>\n<foo>bad</foo>\n'),
      },
    ]);
    const file = join(deckRoot, 'slides', '01-bullets.html');
    const bytes = readBytes(file);
    const env = await runUi(service, 'prs_slide_preview', { deckId: badDeck, slideId: 'golden-bullets' });
    const err = errorOf(env);
    expect(err.code).toBe('E225');
    expect(Array.isArray(err.details?.['issues'])).toBe(true);
    expect(JSON.stringify(err.details?.['issues'])).toContain('E210');
    expect(readBytes(file).equals(bytes)).toBe(true);
    expect(existsSync(join(deckRoot, 'build'))).toBe(false);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_preview', ok: false, errorCode: 'E225' });
    expect(errorOf(await runUi(service, 'prs_slide_preview', { deckId: badDeck, slideId: 'nope' })).code).toBe('E402');
    expect(errorOf(await runUi(service, 'prs_slide_preview', { deckId: 'no-deck', slideId: 'x' })).code).toBe('E401');
  });
});

describe('prs_slide_patch — golden before → ops → after + inverse', () => {
  it('replaceRange: golden text edit, hash/file/html/lint updated, inverse restores before; identical op → changed:false', async () => {
    const deckId = 'case-patch-replace';
    const deckRoot = mini(deckId, goldenSlides());
    const file = join(deckRoot, 'slides', '01-bullets.html');
    const before = readText(file);
    expect(before).toBe(GOLDEN_BULLETS);
    const hashBefore = await hashOf(deckId, 'golden-bullets');
    expect(hashBefore).toBe(sha256Hex(before));
    const start = before.indexOf('First item');
    const ops = [{ op: 'replaceRange', start, end: start + 'First item'.length, text: 'First item (edited)' }];

    const env = await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops, baseHash: hashBefore });
    const p = payloadOf(env);
    expect(p['source']).toBe(GOLDEN_BULLETS_EDITED);
    expect(p['hash']).toBe(sha256Hex(GOLDEN_BULLETS_EDITED));
    expect(p['changed']).toBe(true);
    expect(readText(file)).toBe(GOLDEN_BULLETS_EDITED);
    expect(p['html'] as string).toContain('First item (edited)');
    expect(p['width']).toBe(1920);
    expect(p['height']).toBe(1080);
    expect((p['lint'] as { errors: number; warnings: number }).errors).toBe(0);
    expect((p['elements'] as Array<{ id: string }>).map((el) => el.id)).toEqual(['title', 'bullets', 'n1', 'n2', 'n3']);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_patch', deckId, ok: true });

    // Golden inverse: applyPatches(sourceAfter, inverse) === sourceBefore.
    const inverse = p['inverse'] as Array<{ start: number; end: number; text: string }>;
    expect(Array.isArray(inverse)).toBe(true);
    expect(inverse.length).toBeGreaterThan(0);
    expect(applyPatches(GOLDEN_BULLETS_EDITED, inverse)).toBe(before);
    expect(inverse).toEqual([{ start: 185, end: 204, text: 'First item' }]);
    const patches = p['patches'] as Array<{ op: Record<string, unknown>; patches: Array<{ start: number; end: number; text: string }> }>;
    expect(patches).toHaveLength(1);
    expect(patches[0]!.op).toMatchObject({ op: 'replaceRange', start, end: start + 'First item'.length });
    expect(patches[0]!.patches).toEqual([{ start, end: start + 'First item'.length, text: 'First item (edited)' }]);

    // Identical replacement is a no-op: changed:false, no write, no inverse/patches.
    const again = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-bullets',
      ops: [{ op: 'replaceRange', start: 185, end: 204, text: 'First item (edited)' }],
      baseHash: String(p['hash']),
    });
    const p2 = payloadOf(again);
    expect(p2['changed']).toBe(false);
    expect(p2['source']).toBe(GOLDEN_BULLETS_EDITED);
    expect(p2['hash']).toBe(sha256Hex(GOLDEN_BULLETS_EDITED));
    expect(p2['inverse']).toEqual([]);
    expect(p2['patches']).toEqual([]);
    expect(readText(file)).toBe(GOLDEN_BULLETS_EDITED);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('moveElement li: golden n3 before n1, updated element order, inverse restores before', async () => {
    const deckId = 'case-patch-move';
    const deckRoot = mini(deckId, goldenSlides());
    const file = join(deckRoot, 'slides', '01-bullets.html');
    const hashBefore = await hashOf(deckId, 'golden-bullets');
    const env = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-bullets',
      ops: [{ op: 'moveElement', elementId: 'n3', beforeId: 'n1' }],
      baseHash: hashBefore,
    });
    const p = payloadOf(env);
    expect(p['source']).toBe(GOLDEN_BULLETS_MOVED);
    expect(p['changed']).toBe(true);
    expect(readText(file)).toBe(GOLDEN_BULLETS_MOVED);
    expect((p['elements'] as Array<{ id: string }>).map((el) => el.id)).toEqual(['title', 'bullets', 'n3', 'n1', 'n2']);
    const editables = p['editables'] as Array<{ id?: string; itemIndex?: number }>;
    expect(editables.filter((item) => item.id).map((item) => [item.id, item.itemIndex])).toEqual([
      ['title', undefined],
      ['n3', 0],
      ['n1', 1],
      ['n2', 2],
    ]);
    expect(p['inverse']).toEqual([
      { start: 166, end: 201, text: '' },
      { start: 272, end: 272, text: '  <li data-id="n3">Third item</li>\n' },
    ]);
    expect(applyPatches(GOLDEN_BULLETS_MOVED, p['inverse'] as Array<{ start: number; end: number; text: string }>)).toBe(GOLDEN_BULLETS);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('setBox + setLocked in free: golden inline style/locked format, measured boxes, inverse restores; no-op setLocked → changed:false', async () => {
    const deckId = 'case-patch-free';
    const deckRoot = mini(deckId, goldenSlides());
    const file = join(deckRoot, 'slides', '02-free.html');
    const hash0 = await hashOf(deckId, 'golden-free');
    const boxed = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-free',
      ops: [{ op: 'setBox', elementId: 'p-1', box: { left: 120, top: 240, width: 640, height: 360 } }],
      baseHash: hash0,
    });
    const p1 = payloadOf(boxed);
    expect(p1['source']).toBe(GOLDEN_FREE_BOX);
    expect(readText(file)).toBe(GOLDEN_FREE_BOX);
    expect(p1['changed']).toBe(true);
    expect(applyPatches(GOLDEN_FREE_BOX, p1['inverse'] as Array<{ start: number; end: number; text: string }>)).toBe(GOLDEN_FREE);
    // boxes are measured from the compiled candidate (p-1 is locked at 120/240, 640×360).
    const boxes = p1['boxes'] as Record<string, { left: number; top: number; width: number; height: number }>;
    expect(boxes['p-1']).toBeDefined();
    expect(Math.abs(boxes['p-1']!.left - 120)).toBeLessThanOrEqual(1);
    expect(Math.abs(boxes['p-1']!.top - 240)).toBeLessThanOrEqual(1);
    expect(Math.abs(boxes['p-1']!.width - 640)).toBeLessThanOrEqual(1);
    expect(Math.abs(boxes['p-1']!.height - 360)).toBeLessThanOrEqual(1);
    expect(boxes['h-1']).toBeDefined();

    const unlocked = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-free',
      ops: [{ op: 'setLocked', elementId: 'p-locked', locked: false }],
      baseHash: String(p1['hash']),
    });
    const p2 = payloadOf(unlocked);
    expect(p2['source']).toBe(GOLDEN_FREE_UNLOCKED);
    expect(readText(file)).toBe(GOLDEN_FREE_UNLOCKED);
    expect(p2['changed']).toBe(true);
    expect(applyPatches(GOLDEN_FREE_UNLOCKED, p2['inverse'] as Array<{ start: number; end: number; text: string }>)).toBe(GOLDEN_FREE_BOX);

    // setLocked true is already the state → no-op, changed:false, no write.
    const noop = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-free',
      ops: [{ op: 'setLocked', elementId: 'p-1', locked: true }],
      baseHash: String(p2['hash']),
    });
    const p3 = payloadOf(noop);
    expect(p3['changed']).toBe(false);
    expect(p3['source']).toBe(GOLDEN_FREE_UNLOCKED);
    expect(readText(file)).toBe(GOLDEN_FREE_UNLOCKED);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('errors E019/E014/E016/E409/E400/E402/E407 leave the file byte-for-byte and no *.tmp', async () => {
    const deckId = 'case-patch-errors';
    const deckRoot = mini(deckId, goldenSlides());
    const file = join(deckRoot, 'slides', '01-bullets.html');
    const bytesBefore = readBytes(file);
    const hash = await hashOf(deckId, 'golden-bullets');
    const zeros = '0'.repeat(64);

    // E019: validation of the candidate fails (unknown tag), details.errors from the validator.
    const invalid = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-bullets',
      ops: [{ op: 'replaceRange', start: GOLDEN_BULLETS.length, end: GOLDEN_BULLETS.length, text: '<foo>bad</foo>\n' }],
      baseHash: hash,
    });
    const e019 = errorOf(invalid);
    expect(e019.code).toBe('E019');
    expect(Array.isArray(e019.details?.['errors'])).toBe(true);
    expect(JSON.stringify(e019.details?.['errors'])).toContain('E210');
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_patch', deckId, ok: false, errorCode: 'E019' });

    // E014: unknown op (validated by applyOps, not by the command args).
    expect(errorOf(await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: [{ op: 'nope' }], baseHash: hash })).code).toBe('E014');
    // E016: the anchor is not a member of the target slot.
    expect(
      errorOf(await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: [{ op: 'moveElement', elementId: 'n1', beforeId: 'title' }], baseHash: hash })).code,
    ).toBe('E016');
    // E013: setBox outside a free slide is rejected by the op engine.
    expect(
      errorOf(await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: [{ op: 'setBox', elementId: 'title', box: { left: 1, top: 2, width: 3, height: 4 } }], baseHash: hash })).code,
    ).toBe('E013');

    // E409: stale baseHash → conflict with expected/actual; nothing written.
    const stale = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-bullets',
      ops: [{ op: 'replaceRange', start: 185, end: 195, text: 'Changed' }],
      baseHash: zeros,
    });
    const e409 = errorOf(stale);
    expect(e409.code).toBe('E409');
    expect(e409.message).toContain('исходник изменён вне этого редактора');
    expect(e409.details).toEqual({ expected: zeros, actual: hash });
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_patch', deckId, ok: false, errorCode: 'E409' });

    // E400: command-level argument validation.
    expect(errorOf(await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: [], baseHash: hash })).code).toBe('E400');
    expect(errorOf(await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: [{ op: 'nope' }], baseHash: 'xyz' })).code).toBe('E400');
    expect(errorOf(await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: new Array(65).fill({ op: 'nope' }), baseHash: hash })).code).toBe('E400');
    // E402/E401/E407 after argument validation.
    expect(errorOf(await runUi(service, 'prs_slide_patch', { deckId, slideId: 'missing', ops: [{ op: 'nope' }], baseHash: hash })).code).toBe('E402');
    expect(errorOf(await runUi(service, 'prs_slide_patch', { deckId: 'missing-deck', slideId: 'x', ops: [{ op: 'nope' }], baseHash: hash })).code).toBe('E401');
    expect(errorOf(await runUi(service, 'prs_slide_patch', { deckId: '../evil', slideId: 'x', ops: [{ op: 'nope' }], baseHash: hash })).code).toBe('E407');

    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    expect(tmpFiles(root)).toEqual([]);
  });
});

describe('prs_slide_source_put — golden text → diff, reconcile, repair', () => {
  it('saves the whole source: changed:true, canonical file/hash, html/lint/elements updated; same source → changed:false; CRLF/BOM normalized', async () => {
    const deckId = 'case-put';
    const deckRoot = mini(deckId, goldenSlides());
    const file = join(deckRoot, 'slides', '01-bullets.html');
    const before = readText(file);
    const hashBefore = await hashOf(deckId, 'golden-bullets');
    const newSource = before.replace('Second item', 'Second item (edited)');
    const env = await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: newSource, baseHash: hashBefore });
    const p = payloadOf(env);
    expect(p['changed']).toBe(true);
    expect(p['source']).toBe(newSource);
    expect(p['hash']).toBe(sha256Hex(newSource));
    expect(p['hash']).not.toBe(hashBefore);
    expect(readText(file)).toBe(newSource);
    expect(p['html'] as string).toContain('Second item (edited)');
    const lint = p['lint'] as { errors: number; warnings: number; issues: unknown[] };
    expect(lint.errors).toBe(0);
    expect(lint.warnings).toBe(0);
    expect(lint.issues).toEqual([]);
    expect((p['elements'] as Array<{ id: string }>).map((el) => el.id)).toEqual(['title', 'bullets', 'n1', 'n2', 'n3']);
    expect(p['inverse']).toBeUndefined();
    expect(p['patches']).toBeUndefined();
    expect(p['width']).toBe(1920);
    expect(p['height']).toBe(1080);
    expect(typeof (p['boxes'] as Record<string, unknown>)['title']).toBe('object');
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_source_put', deckId, ok: true });

    // Same canonical source again → changed:false, nothing rewritten.
    const same = await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: newSource, baseHash: String(p['hash']) });
    const ps = payloadOf(same);
    expect(ps['changed']).toBe(false);
    expect(ps['source']).toBe(newSource);
    expect(ps['hash']).toBe(sha256Hex(newSource));
    expect(readText(file)).toBe(newSource);

    // CRLF + BOM input is normalized to LF/no BOM before ops and written canonically.
    const deckId2 = 'case-put-crlf';
    const deckRoot2 = mini(deckId2, goldenSlides());
    const file2 = join(deckRoot2, 'slides', '01-bullets.html');
    const before2 = readText(file2);
    const crlfSource = '\uFEFF' + before2.replace('Third item', 'Third item (crlf)').replace(/\n/g, '\r\n');
    const crlf = await runUi(service, 'prs_slide_source_put', { deckId: deckId2, slideId: 'golden-bullets', source: crlfSource, baseHash: await hashOf(deckId2, 'golden-bullets') });
    const pc = payloadOf(crlf);
    const expected2 = before2.replace('Third item', 'Third item (crlf)');
    expect(pc['source']).toBe(expected2);
    expect(readText(file2)).toBe(expected2);
    expect(readText(file2)).not.toContain('\r');
    expect(readText(file2).charCodeAt(0)).not.toBe(0xfeff);
    expect(pc['changed']).toBe(true);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('reconciles ids of the new text: a new li gets li-1, a new top-level p in free gets p-2; returns canonical source and writes it', async () => {
    // li without data-id inside the top-level list → li-1 (smallest free list-item id).
    const bulletsDeck = 'case-put-reconcile-li';
    const bulletsRoot = mini(bulletsDeck, goldenSlides());
    const bulletsFile = join(bulletsRoot, 'slides', '01-bullets.html');
    const before = readText(bulletsFile);
    const hashB = await hashOf(bulletsDeck, 'golden-bullets');
    const withLi = before.replace('</ul>\n', '  <li>Fourth item</li>\n</ul>\n');
    expect(withLi).not.toContain('data-id="li-1"');
    const envLi = await runUi(service, 'prs_slide_source_put', { deckId: bulletsDeck, slideId: 'golden-bullets', source: withLi, baseHash: hashB });
    const pLi = payloadOf(envLi);
    const expectedLi = before.replace('</ul>\n', '  <li data-id="li-1">Fourth item</li>\n</ul>\n');
    expect(pLi['source']).toBe(expectedLi);
    expect(readText(bulletsFile)).toBe(expectedLi);
    expect(pLi['hash']).toBe(sha256Hex(expectedLi));
    expect(pLi['changed']).toBe(true);
    expect((pLi['elements'] as Array<{ id: string; kind: string }>).find((el) => el.id === 'li-1')).toMatchObject({ id: 'li-1', kind: 'list-item' });
    const editables = pLi['editables'] as Array<{ id?: string; itemIndex?: number; contentRange: { start: number; end: number } }>;
    const newLi = editables.find((item) => item.id === 'li-1');
    expect(newLi).toBeDefined();
    expect(newLi?.itemIndex).toBe(3);
    expect(expectedLi.slice(newLi!.contentRange.start, newLi!.contentRange.end)).toBe('Fourth item');
    // The next read sees the same canonical source/hash.
    const afterGet = payloadOf(await runUi(service, 'prs_slide_source_get', { deckId: bulletsDeck, slideId: 'golden-bullets' }));
    expect(afterGet['source']).toBe(expectedLi);
    expect(afterGet['hash']).toBe(pLi['hash']);

    // A new top-level <p> without data-id in a free slide → p-2 (p-1 and p-locked are taken).
    const freeDeck = 'case-put-reconcile-p';
    const freeRoot = mini(freeDeck, goldenSlides());
    const freeFile = join(freeRoot, 'slides', '02-free.html');
    const freeBefore = readText(freeFile);
    const hashF = await hashOf(freeDeck, 'golden-free');
    const withP = freeBefore + '<p>Fresh paragraph</p>\n';
    const envP = await runUi(service, 'prs_slide_source_put', { deckId: freeDeck, slideId: 'golden-free', source: withP, baseHash: hashF });
    const pP = payloadOf(envP);
    const expectedP = freeBefore + '<p data-id="p-2">Fresh paragraph</p>\n';
    expect(pP['source']).toBe(expectedP);
    expect(readText(freeFile)).toBe(expectedP);
    expect(pP['changed']).toBe(true);
    expect((pP['elements'] as Array<{ id: string }>).map((el) => el.id)).toEqual(['h-1', 'p-1', 'p-locked', 'p-2']);
    // source_get on a file with an id-less top-level p reconciles in memory and does not write.
    const rawDeck = 'case-get-reconcile-memory';
    const rawRoot = mini(rawDeck, goldenSlides());
    const rawFile = join(rawRoot, 'slides', '02-free.html');
    writeFileSync(rawFile, withP, 'utf8');
    const rawBytes = readBytes(rawFile);
    const rawGet = payloadOf(await runUi(service, 'prs_slide_source_get', { deckId: rawDeck, slideId: 'golden-free' }));
    expect(rawGet['source']).toBe(expectedP);
    expect(rawGet['hash']).toBe(sha256Hex(expectedP));
    expect(readBytes(rawFile).equals(rawBytes)).toBe(true);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('invalid new text → E019, stale baseHash → E409 (file byte-for-byte intact); a parse-broken slide can be repaired', async () => {
    const deckId = 'case-put-errors';
    const deckRoot = mini(deckId, goldenSlides());
    const file = join(deckRoot, 'slides', '01-bullets.html');
    const before = readText(file);
    const bytesBefore = readBytes(file);
    const hash = await hashOf(deckId, 'golden-bullets');

    // Validation failure (forbidden <script>): E019 with details.errors, file untouched, no tmp.
    const invalid = await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: before + '<script>alert(1)</script>\n', baseHash: hash });
    const e019 = errorOf(invalid);
    expect(e019.code).toBe('E019');
    expect(JSON.stringify(e019.details?.['errors'])).toContain('E210');
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_source_put', deckId, ok: false, errorCode: 'E019' });

    // Stale baseHash: E409 with expected/actual, file untouched.
    const stale = await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: before.replace('First item', 'Nope'), baseHash: 'f'.repeat(64) });
    const e409 = errorOf(stale);
    expect(e409.code).toBe('E409');
    expect(e409.details).toEqual({ expected: 'f'.repeat(64), actual: hash });
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    expect(readText(file)).toBe(before);

    // Plain syntax error in the new text (unclosed front matter): core E003, file untouched.
    const syntax = errorOf(await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: '---\nid: golden-bullets\nlayout: bullets\ntitle: "oops\n---\n<p>x</p>\n', baseHash: hash }));
    expect(syntax.code).toBe('E001');
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
    expect(tmpFiles(root)).toEqual([]);

    // Repair: the file on disk is unparseable → source_get returns parseError + hash of the normalized raw text;
    // source_put with that hash writes the valid source again.
    const broken = BROKEN_FRONT_MATTER;
    writeFileSync(file, broken, 'utf8');
    expect(readText(file)).toBe(broken);
    const brokenGet = payloadOf(await runUi(service, 'prs_slide_source_get', { deckId, slideId: 'golden-bullets' }));
    expect(brokenGet['parseError']).toMatchObject({ code: 'E001' });
    expect(brokenGet['hash']).toBe(sha256Hex(broken));
    const repaired = await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: before, baseHash: String(brokenGet['hash']) });
    const pr = payloadOf(repaired);
    expect(pr['changed']).toBe(true);
    expect(pr['source']).toBe(before);
    expect(readText(file)).toBe(before);
    expect(pr['hash']).toBe(sha256Hex(before));
    expect((pr['elements'] as Array<{ id: string }>).map((el) => el.id)).toEqual(['title', 'bullets', 'n1', 'n2', 'n3']);
    const preview = await runUi(service, 'prs_slide_preview', { deckId, slideId: 'golden-bullets' });
    expect(payloadOf(preview)['html'] as string).toContain('Golden bullets');
    expect(tmpFiles(root)).toEqual([]);
  });
});

describe('busy matrix, noteOperation and prs_deck_build after an edit', () => {
  it('reads are allowed while busy; patch/source_put are E403 for service.setBusy and agentRunning, file untouched', async () => {
    const deckId = 'case-busy';
    const slides = goldenSlides();
    const deckRoot = mini(deckId, slides);
    const file = join(deckRoot, 'slides', '01-bullets.html');
    const bytes = readBytes(file);
    const hash = await hashOf(deckId, 'golden-bullets');
    const session = 'busy-session';
    service.setBusy(session, true);
    try {
      expect((await runUi(service, 'prs_slide_source_get', { deckId, slideId: 'golden-bullets' }, session)).ok).toBe(true);
      expect((await runUi(service, 'prs_slide_preview', { deckId, slideId: 'golden-bullets' }, session)).ok).toBe(true);
      const patch = await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: [{ op: 'replaceRange', start: 0, end: 0, text: 'x' }], baseHash: hash }, session);
      expect(errorOf(patch).code).toBe('E403');
      expect(patch.ok === false ? patch.error.details : undefined).toMatchObject({ sessionId: session });
      const put = await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: GOLDEN_BULLETS.replace('First item', 'Busy'), baseHash: hash }, session);
      expect(errorOf(put).code).toBe('E403');
      expect(readBytes(file).equals(bytes)).toBe(true);
      expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_source_put', deckId, ok: false, errorCode: 'E403' });
    } finally {
      service.setBusy(session, false);
    }
    // agentRunning=true (no busy flag) blocks the same mutations.
    const agentPatch = await runUi(service, 'prs_slide_patch', { deckId, slideId: 'golden-bullets', ops: [{ op: 'replaceRange', start: 0, end: 0, text: 'x' }], baseHash: hash }, session, true);
    expect(errorOf(agentPatch).code).toBe('E403');
    const agentPut = await runUi(service, 'prs_slide_source_put', { deckId, slideId: 'golden-bullets', source: GOLDEN_BULLETS.replace('First item', 'Agent busy'), baseHash: hash }, session, true);
    expect(errorOf(agentPut).code).toBe('E403');
    expect(readBytes(file).equals(bytes)).toBe(true);
    expect(tmpFiles(root)).toEqual([]);
  });

  it('prs_deck_build after an edit sees the change: static HTML, deck.json manifest and thumbnails are rebuilt', async () => {
    const deckId = 'case-build';
    const deckRoot = mini(deckId, goldenSlides());
    const hash = await hashOf(deckId, 'golden-bullets');
    const edited = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'golden-bullets',
      ops: [{ op: 'replaceRange', start: GOLDEN_BULLETS.indexOf('Second item'), end: GOLDEN_BULLETS.indexOf('Second item') + 'Second item'.length, text: 'Second item (built)' }],
      baseHash: hash,
    });
    expect(payloadOf(edited)['changed']).toBe(true);
    const built = await runUi(service, 'prs_deck_build', { deckId });
    const buildPayload = payloadOf(built);
    const deckView = buildPayload['deck'] as { id: string; slides: Array<{ id: string }>; lint: { errors: number; warnings: number } };
    expect(deckView.id).toBe(deckId);
    expect(deckView.slides.length).toBe(2);
    expect(existsSync(join(deckRoot, 'build', 'slides', 'golden-bullets.static.html'))).toBe(true);
    expect(readText(join(deckRoot, 'build', 'slides', 'golden-bullets.static.html'))).toContain('Second item (built)');
    expect(existsSync(join(deckRoot, 'deck.json'))).toBe(true);
    expect(JSON.parse(readText(join(deckRoot, 'deck.json')))).toMatchObject({ id: deckId });
    expect(existsSync(join(deckRoot, 'thumbnails', '01.png'))).toBe(true);
    // The full build reconciles/writes back, so a following source_get still sees the edited text and hash.
    const after = payloadOf(await runUi(service, 'prs_slide_source_get', { deckId, slideId: 'golden-bullets' }));
    expect(after['source']).toBe(readText(join(deckRoot, 'slides', '01-bullets.html')));
    expect(after['hash']).toBe(sha256Hex(after['source'] as string));
    expect(tmpFiles(root)).toEqual([]);
  });

  it('noteOperation: runUiCommand records lastOperation for every new command attempt (success and failure)', async () => {
    const env1 = await runUi(service, 'prs_slide_preview', { deckId: 'basic', slideId: 'why-algorithms' });
    expect(env1.ok).toBe(true);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_preview', deckId: 'basic', ok: true });
    const env2 = await runUi(service, 'prs_slide_patch', { deckId: 'basic', slideId: 'why-algorithms', ops: [{ op: 'nope' }], baseHash: '0'.repeat(64) });
    expect(env2.ok).toBe(false);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_patch', deckId: 'basic', ok: false, errorCode: 'E409' });
    const env3 = await runUi(service, 'prs_slide_source_get', { deckId: 'basic', slideId: 'no-such-slide' });
    expect(env3.ok).toBe(false);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_source_get', deckId: 'basic', ok: false, errorCode: 'E402' });
    const env4: EditorEnvelope = await runUi(service, 'prs_slide_source_put', { deckId: 'basic', slideId: 'why-algorithms', source: 'x', baseHash: 'not-a-hash' });
    expect(errorOf(env4).code).toBe('E400');
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_slide_source_put', ok: false, errorCode: 'E400' });
  });
});
