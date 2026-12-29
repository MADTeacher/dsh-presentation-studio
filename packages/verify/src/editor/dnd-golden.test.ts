/**
 * T4.3 `test:edit-golden` — DnD golden «operation → diff» on temp deck copies
 * (`fixtures/**` is only read; every test owns its deck).
 *
 * Covers acceptance criteria 2 and the host half of 4:
 *  - the REAL deck slide `hash-tables-lru/02-bullets.html`: `b2` before `b1`
 *    and `b6` after `b1` swap/move only the `<li>` blocks (every other line,
 *    indentation and the `<ul>` opening stay byte-identical); `inverse`
 *    restores the source byte-for-byte; a no-op move reports `changed:false`;
 *  - own `two-col` fixture with several top-level elements in the slots plus
 *    group containers: `{l2, slot:'right', afterId:'r1'}` rewrites only l2's
 *    `data-slot` and moves its block after r1; `inverse` restores; the
 *    restore via `prs_slide_source_put(sourceBefore, {baseHash: hashAfter})`
 *    and the redo via `prs_slide_source_put(sourceAfter, {baseHash:
 *    hashBefore})` — the T4.3 undo/redo snapshots — round-trip exactly;
 *  - required-last → E019 (file untouched); wrong-slot anchor → E016 (file
 *    untouched); compact one-line HTML → E017 (file untouched);
 *  - `steps`: the DnD resolver refuses (`dndStepsDisabled`) and the file stays
 *    untouched; a separate host probe documents that core itself would accept
 *    the move and keep `data-fragment` with the block (why the client guard is
 *    mandatory in v1);
 *  - `li` into another list of the SAME slot: the resolver refuses with
 *    `cross-list` and the DnD layer never sends the op; a separate host probe
 *    documents that core currently accepts that move (T4.3 precheck is the
 *    guard; see the report);
 *  - empty flat slot: `moveElement {elementId, slot}` without an anchor +
 *    layout context appends the block to the end of the body (core contract).
 */
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyOps, applyPatches, getLayout, parseSlide, slideFromParsed, validateSlide, type Patch } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import {
  errorOf,
  makeTempRoot,
  payloadOf,
  readBytes,
  readText,
  REPO_ROOT,
  runUi,
  sha256Hex,
  tmpFiles,
  writeMiniDeck,
  type EditorEnvelope,
} from './helpers';
import { loadDndVm, readDndFixture, type DndForbidden, type DndResolution, type DndState } from './dnd-undo.helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const REAL_DECK = join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru');
const dndVm = loadDndVm();

let root = '';
let service: DeckService;

beforeAll(() => {
  root = makeTempRoot('prs-dnd-golden-');
  service = new DeckService({ decksRoot: root });
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

function copyRealDeck(deckId: string): string {
  const dest = join(root, deckId);
  cpSync(REAL_DECK, dest, { recursive: true });
  return dest;
}

function miniDeck(deckId: string, source: string): string {
  return writeMiniDeck(root, deckId, [{ file: '01-slide.html', source }]);
}

function slideFile(deckId: string, file = '01-slide.html'): string {
  return join(root, deckId, 'slides', file);
}

async function preview(deckId: string, slideId: string): Promise<Record<string, unknown>> {
  return payloadOf(await runUi(service, 'prs_slide_preview', { deckId, slideId }));
}

async function patch(deckId: string, slideId: string, ops: unknown[], baseHash: unknown): Promise<EditorEnvelope> {
  return runUi(service, 'prs_slide_patch', { deckId, slideId, ops, baseHash });
}

async function sourcePut(deckId: string, slideId: string, source: string, baseHash: unknown): Promise<EditorEnvelope> {
  return runUi(service, 'prs_slide_source_put', { deckId, slideId, source, baseHash });
}

function inverseOf(payload: Record<string, unknown>): Patch[] {
  return payload['inverse'] as Patch[];
}

function expectRestored(sourceAfter: string, payload: Record<string, unknown>, sourceBefore: string): void {
  expect(applyPatches(sourceAfter, inverseOf(payload))).toBe(sourceBefore);
}

function stateOf(payload: Record<string, unknown>): DndState {
  return {
    layout: String(payload['layout'] ?? ''),
    layoutInfo: (payload['layoutInfo'] ?? null) as DndState['layoutInfo'],
    elements: (payload['elements'] ?? []) as DndState['elements'],
    source: String(payload['source'] ?? ''),
  };
}

function forbidden(res: DndResolution): DndForbidden {
  if (res.ok) throw new Error(`expected a forbidden drop, got ${JSON.stringify(res)}`);
  return res;
}

function lineOf(source: string, id: string): string {
  const line = source.split('\n').find((item) => item.includes(`data-id="${id}"`));
  if (line === undefined) throw new Error(`line for ${id} not found`);
  return line;
}

function lineIndex(source: string, id: string): number {
  return source.split('\n').findIndex((item) => item.includes(`data-id="${id}"`));
}

/* -------------------------------------------------------------------------- */
/* bullets (real deck)                                                        */
/* -------------------------------------------------------------------------- */

describe('golden bullets — real deck hash-tables-lru, slide 02-bullets (bullets)', () => {
  it('b2 before b1 swaps only the two <li> blocks; front matter/ul/indentation are byte-identical; inverse restores', async () => {
    const deckId = 'golden-bullets-b2';
    copyRealDeck(deckId);
    const slideId = 'bullets';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const h0 = String(p0['hash']);
    const file = slideFile(deckId, '02-bullets.html');
    const bytesBefore = readBytes(file);
    expect(s0).toContain('<li data-id="b1">');
    expect(s0).toContain('<li data-id="b2">');

    const lines = s0.split('\n');
    const i1 = lineIndex(s0, 'b1');
    const i2 = lineIndex(s0, 'b2');
    expect(i2).toBe(i1 + 1);
    const expectedLines = lines.slice();
    const b1 = expectedLines[i1]!;
    const b2 = expectedLines[i2]!;
    expectedLines[i1] = b2;
    expectedLines[i2] = b1;
    const expected = expectedLines.join('\n');

    const env = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'b2', beforeId: 'b1' }], h0);
    const p1 = payloadOf(env);
    expect(p1['source']).toBe(expected);
    expect(p1['hash']).toBe(sha256Hex(expected));
    expect(p1['changed']).toBe(true);
    expect(p1['patches']).toHaveLength(1);
    expect(readText(file)).toBe(expected);
    // Only the order of two lines changed: the multiset of lines is identical.
    expect(expected.split('\n').slice().sort()).toEqual(s0.split('\n').slice().sort());
    // Byte-level invariants called out by the acceptance criteria.
    expect(lineOf(expected, 'b1')).toBe(b1);
    expect(lineOf(expected, 'b2')).toBe(b2);
    expect(expected.slice(0, expected.indexOf('<ul'))).toBe(s0.slice(0, s0.indexOf('<ul')));
    expect(lineOf(expected, 'b1').startsWith('  <li data-id="b1">')).toBe(true);
    expect(lineOf(expected, 'b2').startsWith('  <li data-id="b2">')).toBe(true);
    expect(expected).not.toContain('data-slot="b1"');
    expect(expected).not.toContain('data-slot="b2"');
    for (const id of ['b3', 'b4', 'b5', 'b6']) expect(lineOf(expected, id)).toBe(lineOf(s0, id));
    // `inverse` (result coordinates) restores the original byte-for-byte.
    expectRestored(expected, p1, s0);
    // The real file changed only in the temp copy; the fixture is untouched.
    expect(readBytes(file).equals(bytesBefore)).toBe(false);

    // Undo/redo snapshots (T4.3 mechanics): source_put with explicit baseHash.
    const h1 = String(p1['hash']);
    const undo = payloadOf(await sourcePut(deckId, slideId, s0, h1));
    expect(undo['source']).toBe(s0);
    expect(undo['hash']).toBe(h0);
    expect(readText(file)).toBe(s0);
    const redo = payloadOf(await sourcePut(deckId, slideId, expected, h0));
    expect(redo['source']).toBe(expected);
    expect(redo['hash']).toBe(h1);
    expect(readText(file)).toBe(expected);
  });

  it('b6 after b1 moves exactly the b6 block after b1; inverse restores; other blocks byte-identical', async () => {
    const deckId = 'golden-bullets-b6';
    copyRealDeck(deckId);
    const slideId = 'bullets';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const h0 = String(p0['hash']);
    const lines = s0.split('\n');
    const b6 = lineOf(s0, 'b6');
    const expectedLines = lines.filter((line) => line !== b6);
    const i1 = expectedLines.findIndex((line) => line.includes('data-id="b1"'));
    expectedLines.splice(i1 + 1, 0, b6);
    const expected = expectedLines.join('\n');

    const env = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'b6', afterId: 'b1' }], h0);
    const p1 = payloadOf(env);
    expect(p1['source']).toBe(expected);
    expect(p1['changed']).toBe(true);
    expect(readText(slideFile(deckId, '02-bullets.html'))).toBe(expected);
    expect(expected.split('\n').slice().sort()).toEqual(s0.split('\n').slice().sort());
    // b6 went from the end of the list to right after b1; everything else keeps order.
    expect(lineIndex(expected, 'b1')).toBe(9);
    expect(lineIndex(expected, 'b6')).toBe(10);
    expect(lineIndex(expected, 'b2')).toBe(11);
    expect(lineOf(expected, 'b6')).toBe(b6);
    for (const id of ['b1', 'b2', 'b3', 'b4', 'b5']) expect(lineOf(expected, id)).toBe(lineOf(s0, id));
    expectRestored(expected, p1, s0);
  });

  it('a no-op move (b1 before b2, where b1 is already immediately before b2) reports changed:false and writes nothing', async () => {
    const deckId = 'golden-bullets-noop';
    copyRealDeck(deckId);
    const slideId = 'bullets';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const file = slideFile(deckId, '02-bullets.html');
    const bytes = readBytes(file);
    const env = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'b1', beforeId: 'b2' }], p0['hash']);
    const p1 = payloadOf(env);
    expect(p1['changed']).toBe(false);
    expect(p1['source']).toBe(s0);
    expect(p1['patches']).toEqual([]);
    expect(p1['inverse']).toEqual([]);
    expect(readBytes(file).equals(bytes)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* two-col (own fixture with several top-level elements + group containers)   */
/* -------------------------------------------------------------------------- */

describe('golden two-col — own fixture with top-level elements in both slots + group containers', () => {
  const SOURCE = readDndFixture('two-col-multi.html');

  it('moveElement {l2, slot:right, afterId:r1}: only l2 data-slot changes and its block lands after r1; inverse restores; undo/redo snapshots round-trip', async () => {
    const deckId = 'golden-two-col';
    miniDeck(deckId, SOURCE);
    const slideId = 'two-col-dnd';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const h0 = String(p0['hash']);
    expect(s0).toBe(SOURCE);
    const file = slideFile(deckId);

    // Build the expected diff independently: remove l2's line, insert it after r1
    // with data-slot left → right. No other line changes.
    const l2Before = lineOf(s0, 'l2');
    expect(l2Before).toContain('data-slot="left"');
    const l2After = l2Before.replace('data-slot="left"', 'data-slot="right"');
    const lines = s0.split('\n').filter((line) => line !== l2Before);
    const r1 = lines.findIndex((line) => line.includes('data-id="r1"'));
    lines.splice(r1 + 1, 0, l2After);
    const expected = lines.join('\n');

    const op = { op: 'moveElement', elementId: 'l2', slot: 'right', afterId: 'r1' };
    const env = await patch(deckId, slideId, [op], h0);
    const p1 = payloadOf(env);
    expect(p1['source']).toBe(expected);
    expect(p1['hash']).toBe(sha256Hex(expected));
    expect(p1['changed']).toBe(true);
    expect(readText(file)).toBe(expected);

    // Only l2 changed: every other line is byte-identical and in the same order.
    const strip = (text: string): string[] => text.split('\n').filter((line) => !line.includes('data-id="l2"'));
    expect(strip(expected)).toEqual(strip(s0));
    expect((expected.match(/data-slot="right"/g) ?? []).length).toBe((s0.match(/data-slot="right"/g) ?? []).length + 1);
    expect((expected.match(/data-slot="left"/g) ?? []).length).toBe((s0.match(/data-slot="left"/g) ?? []).length - 1);
    // Parsed model: l2 is the only element whose slot changed; the anchor is still `right`.
    const movedParsed = parseSlide(expected, { file: 'slides/01-slide.html' });
    const beforeParsed = parseSlide(s0, { file: 'slides/01-slide.html' });
    const slotsOf = (parsed: ReturnType<typeof parseSlide>): Record<string, string | undefined> => {
      const out: Record<string, string | undefined> = {};
      for (const el of parsed.allElements) if (el.id) out[el.id] = el.slot;
      return out;
    };
    const beforeSlots = slotsOf(beforeParsed);
    const afterSlots = slotsOf(movedParsed);
    expect(afterSlots['l2']).toBe('right');
    for (const id of Object.keys(beforeSlots)) if (id !== 'l2') expect(afterSlots[id], `slot of ${id}`).toBe(beforeSlots[id]);
    expect(validateSlide(slideFromParsed(movedParsed, { index: 0, file: 'slides/01-slide.html' }), 'two-col').filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(lineIndex(expected, 'r1')).toBe(lineIndex(expected, 'l2') - 1);
    // inverse in result coordinates restores sourceBefore byte-for-byte.
    expectRestored(expected, p1, s0);

    // Snapshot undo/redo that the T4.3 hook performs via saveSource(historyOp):
    const h1 = String(p1['hash']);
    const undo = payloadOf(await sourcePut(deckId, slideId, s0, h1));
    expect(undo['source']).toBe(s0);
    expect(undo['hash']).toBe(h0);
    expect(readText(file)).toBe(s0);
    const redo = payloadOf(await sourcePut(deckId, slideId, expected, h0));
    expect(redo['source']).toBe(expected);
    expect(redo['hash']).toBe(h1);
    expect(readText(file)).toBe(expected);
  });

  it('moving l2 after the right group container (anchor = slot member) is accepted: moveElement{slot:right, afterId:right}', async () => {
    const deckId = 'golden-two-col-container';
    miniDeck(deckId, SOURCE);
    const slideId = 'two-col-dnd';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const env = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'l2', slot: 'right', afterId: 'right' }], p0['hash']);
    const p1 = payloadOf(env);
    const s1 = String(p1['source']);
    expect(p1['changed']).toBe(true);
    const moved = parseSlide(s1, { file: 'slides/01-slide.html' }).allElements.find((el) => el.id === 'l2');
    expect(moved?.slot).toBe('right');
    // after `right`, before r1 (which is the next top-level node after right in the source).
    expect(lineIndex(s1, 'right')).toBeLessThan(lineIndex(s1, 'l2'));
    expect(lineIndex(s1, 'l2')).toBeLessThan(lineIndex(s1, 'r1'));
    expectRestored(s1, p1, s0);
  });

  it('moving the last remaining element of a required slot → E019 and the file is untouched (left container and title)', async () => {
    const deckId = 'golden-two-col-required';
    miniDeck(deckId, readDndFixture('two-col-required.html'));
    const slideId = 'two-col-required';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const file = slideFile(deckId);
    const bytes = readBytes(file);

    const envLeft = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'left', slot: 'right', afterId: 'right' }], p0['hash']);
    const errLeft = errorOf(envLeft);
    expect(errLeft.code).toBe('E019');
    expect(Array.isArray(errLeft.details?.['errors'])).toBe(true);
    expect(JSON.stringify(errLeft.details?.['errors'])).toContain('left');
    expect(readBytes(file).equals(bytes)).toBe(true);
    expect(readText(file)).toBe(s0);

    // The required title is a single element as well: moving it to left is also E019.
    const envTitle = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'title', slot: 'left', afterId: 'left' }], p0['hash']);
    expect(errorOf(envTitle).code).toBe('E019');
    expect(readBytes(file).equals(bytes)).toBe(true);

    // And the pure precheck refuses the same moves before anything is sent.
    const state: DndState = stateOf(p0);
    const refusedLeft = forbidden(
      dndVm.prsDndResolveDrop({
        state,
        sourceId: 'left',
        targetId: 'right',
        placement: 'after',
        moving: { topLevel: true, slot: 'left' },
        target: { topLevel: true, slot: 'right' },
        members: ['left', 'right'],
      }),
    );
    expect(refusedLeft.reason).toBe('required-last');
    expect(refusedLeft.noticeKey).toBe('dndRequiredLast');
    const refusedTitle = forbidden(
      dndVm.prsDndResolveDrop({
        state,
        sourceId: 'title',
        targetId: 'left',
        placement: 'after',
        moving: { topLevel: true, slot: 'title' },
        target: { topLevel: true, slot: 'left' },
        members: ['left', 'right', 'title'],
      }),
    );
    expect(refusedTitle.reason).toBe('required-last');
  });

  it('an anchor from another slot → E016 and the file is untouched', async () => {
    const deckId = 'golden-two-col-e016';
    miniDeck(deckId, SOURCE);
    const slideId = 'two-col-dnd';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const file = slideFile(deckId);
    const bytes = readBytes(file);
    const env = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'l2', slot: 'right', beforeId: 'l1' }], p0['hash']);
    const error = errorOf(env);
    expect(error.code).toBe('E016');
    expect(error.message).toContain('l1');
    expect(readBytes(file).equals(bytes)).toBe(true);
    expect(readText(file)).toBe(s0);
  });
});

/* -------------------------------------------------------------------------- */
/* steps / compact HTML / cross-list                                          */
/* -------------------------------------------------------------------------- */

describe('golden refusals — steps, compact HTML, li cross-list', () => {
  it('steps (`data-fragment`): resolver refuses with dndStepsDisabled and no patch is sent; host probe shows core would reorder and keep data-fragment with the block', async () => {
    const deckId = 'golden-steps';
    const source = readDndFixture('steps.html');
    miniDeck(deckId, source);
    const slideId = 'dnd-steps';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const state = stateOf(p0);
    expect((p0['elements'] as Array<Record<string, unknown>>).filter((el) => el['fragment'] !== undefined).map((el) => el['id'])).toEqual(['step-1', 'step-2', 'step-3']);

    for (const [sourceId, targetId, placement] of [
      ['step-2', 'step-1', 'before'],
      ['step-1', 'step-3', 'after'],
    ] as const) {
      const res = forbidden(
        dndVm.prsDndResolveDrop({
          state,
          sourceId,
          targetId,
          placement,
          moving: { topLevel: true, slot: 'steps' },
          target: { topLevel: true, slot: 'steps' },
          members: ['step-1', 'step-2', 'step-3'],
        }),
      );
      expect(res.reason).toBe('steps');
      expect(res.noticeKey).toBe('dndStepsDisabled');
      expect(res.op).toBeNull();
    }
    // The resolver is pure: no command was sent and the slide file/source is unchanged.
    expect(readText(slideFile(deckId))).toBe(s0);

    // Host probe on a SEPARATE temp copy: core knows nothing about data-fragment,
    // so it would happily move step-2 before step-1 (fragments then read 2,1,3).
    const probeDeck = 'golden-steps-probe';
    miniDeck(probeDeck, source);
    const pp = await preview(probeDeck, slideId);
    const probe = payloadOf(await patch(probeDeck, slideId, [{ op: 'moveElement', elementId: 'step-2', beforeId: 'step-1' }], pp['hash']));
    const movedSource = String(probe['source']);
    const fragments = Array.from(movedSource.matchAll(/data-id="step-(\d)" data-fragment="(\d)"/g), (m) => [Number(m[1]), Number(m[2])]);
    expect(fragments).toEqual([
      [2, 2],
      [1, 1],
      [3, 3],
    ]);
    expect(probe['changed']).toBe(true);
  });

  it('compact one-line list: resolver refuses with dndCompactHtml and the host rejects a direct move with E017; file untouched', async () => {
    const deckId = 'golden-compact';
    miniDeck(deckId, readDndFixture('bullets-compact.html'));
    const slideId = 'bullets-compact';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const file = slideFile(deckId);
    const bytes = readBytes(file);
    const res = forbidden(
      dndVm.prsDndResolveDrop({
        state: stateOf(p0),
        sourceId: 'c2',
        targetId: 'c1',
        placement: 'before',
        moving: { topLevel: false, listSlot: 'bullets', listId: 'bullets', listKey: 'list-a', listTopLevel: true },
        target: { topLevel: false, listSlot: 'bullets', listId: 'bullets', listKey: 'list-a', listTopLevel: true },
        members: ['c1', 'c2'],
      }),
    );
    expect(res.reason).toBe('compact-html');
    expect(res.noticeKey).toBe('dndCompactHtml');

    const env = await patch(deckId, slideId, [{ op: 'moveElement', elementId: 'c2', beforeId: 'c1' }], p0['hash']);
    const error = errorOf(env);
    expect(error.code).toBe('E017');
    expect(error.details?.['reason']).toBe('not-first-on-line');
    expect(readBytes(file).equals(bytes)).toBe(true);
    expect(readText(file)).toBe(s0);
  });

  it('li into another list of the same slot: resolver refuses (cross-list) and DnD sends nothing; host probe documents that core currently allows it', async () => {
    const deckId = 'golden-cross-list';
    const source = readDndFixture('two-col-two-lists.html');
    miniDeck(deckId, source);
    const slideId = 'two-col-two-lists';
    const p0 = await preview(deckId, slideId);
    const s0 = String(p0['source']);
    const state = stateOf(p0);

    const moving = { topLevel: false, listKey: 'list-a', listId: 'list-a', listSlot: 'left', listTopLevel: true };
    const target = { topLevel: false, listKey: 'list-b', listId: 'list-b', listSlot: 'left', listTopLevel: true };
    for (const [sourceId, targetId, placement] of [
      ['a1', 'b1', 'before'],
      ['a2', 'b2', 'after'],
    ] as const) {
      const res = forbidden(
        dndVm.prsDndResolveDrop({
          state,
          sourceId,
          targetId,
          placement,
          moving,
          target,
          members: ['a1', 'a2', 'b1', 'b2'],
        }),
      );
      expect(res.reason).toBe('cross-list');
      expect(res.noticeKey).toBe('dndCrossListDisabled');
      expect(res.op).toBeNull();
    }
    // A same-list reorder in list-a is allowed, proving the refusal is about the
    // list identity and not about the slot: a2 after a1 would be a no-op, a1
    // after a2 is a real swap.
    const same = dndVm.prsDndResolveDrop({
      state,
      sourceId: 'a1',
      targetId: 'a2',
      placement: 'after',
      moving: { topLevel: false, listKey: 'list-a', listId: 'list-a', listSlot: 'left', listTopLevel: true },
      target: { topLevel: false, listKey: 'list-a', listId: 'list-a', listSlot: 'left', listTopLevel: true },
      members: ['a1', 'a2', 'b1', 'b2'],
    });
    expect(same.ok).toBe(true);
    if (same.ok) expect(same.op).toEqual({ op: 'moveElement', elementId: 'a1', afterId: 'a2' });
    // Nothing was sent; the file is byte-identical.
    expect(readText(slideFile(deckId))).toBe(s0);

    // Host probe on a separate copy. Core sees one li pool for `left` (both
    // lists are tagged `left`), so `moveElement a1 after b1` currently succeeds
    // and moves a1 INTO list-b. That is exactly why v1 refuses cross-list moves
    // in the client precheck; see the report / proposal for core.
    const probeDeck = 'golden-cross-list-probe';
    miniDeck(probeDeck, source);
    const pp = await preview(probeDeck, slideId);
    const probe = payloadOf(await patch(probeDeck, slideId, [{ op: 'moveElement', elementId: 'a1', afterId: 'b1' }], pp['hash']));
    const movedSource = String(probe['source']);
    expect(movedSource.indexOf('data-id="a1"')).toBeGreaterThan(movedSource.indexOf('data-id="list-b"'));
    expect(movedSource.indexOf('data-id="a1"')).toBeLessThan(movedSource.indexOf('data-id="b2"'));
    expect(probe['changed']).toBe(true);
    // The probe deck is a separate temp copy: the golden deck stayed untouched.
    expect(readText(slideFile(deckId))).toBe(s0);
  });
});

/* -------------------------------------------------------------------------- */
/* empty flat slot — core contract with layout context                        */
/* -------------------------------------------------------------------------- */

describe('empty flat slot + layout context (core contract used by the resolver’s no-anchor branch)', () => {
  const EMPTY_RIGHT = [
    '---',
    'id: empty-right',
    'layout: two-col',
    'title: "Empty right"',
    '---',
    '<h2 data-slot="title" data-id="title">Empty right</h2>',
    '<p data-slot="left" data-id="l1">One</p>',
    '<p data-slot="left" data-id="l2">Two</p>',
    '',
  ].join('\n');

  it('moveElement {l2, slot:right} without an anchor appends the block to the end of the body; data-slot is rewritten; inverse restores', () => {
    const parsed = parseSlide(EMPTY_RIGHT, { file: 'slides/01-slide.html' });
    const layout = getLayout('two-col');
    expect(layout).toBeDefined();
    const result = applyOps(parsed, [{ op: 'moveElement', elementId: 'l2', slot: 'right' }], { layout: layout ?? 'two-col' });
    if (!result.ok) throw new Error(`applyOps failed: ${result.code}`);
    expect(result.changed).toBe(true);
    expect(result.source).toContain('<p data-slot="right" data-id="l2">Two</p>');
    expect(result.source.indexOf('data-id="l2"')).toBeGreaterThan(result.source.indexOf('data-id="l1"'));
    expect(applyPatches(result.source, result.inverse)).toBe(EMPTY_RIGHT);
    // The result is a valid two-col slide (both required slots are non-empty).
    const reparsed = parseSlide(result.source, { file: 'slides/01-slide.html' });
    expect(validateSlide(slideFromParsed(reparsed, { index: 0, file: 'slides/01-slide.html' }), 'two-col')).toEqual([]);
  });

  it('without layout context the same op is E016 (the resolver always has layoutInfo in non-free slides)', () => {
    const parsed = parseSlide(EMPTY_RIGHT, { file: 'slides/01-slide.html' });
    let error: unknown = null;
    try {
      applyOps(parsed, [{ op: 'moveElement', elementId: 'l2', slot: 'right' }]);
    } catch (caught) {
      error = caught;
    }
    expect(error).not.toBeNull();
    expect((error as { code?: string }).code).toBe('E016');
  });

});
