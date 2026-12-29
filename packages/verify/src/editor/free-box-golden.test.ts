/**
 * T4.4 — golden «operation → diff» and real lint integration for free-slide
 * boxes, through the real host (`runUiCommand` → `prs_slide_patch`, core
 * `applyOps`, single-slide compile + Chromium measurements + lint) on temp
 * copies of fixtures. `fixtures/**` is only read.
 *
 * Golden layer (acceptance criterion 3):
 *   - first `setBox` of a flow element: `data-locked="true"` + the exact
 *     `style="left: Xpx; top: Ypx; width: Wpx; height: Hpx"` appended at the end
 *     of the opening tag (after the existing attributes, `data-id` stays right
 *     after the tag name); every other byte is unchanged; `inverse` restores
 *     the previous source; a repeated resize changes only the numbers;
 *   - existing non-box inline properties stay in front of the box properties;
 *     `setLocked false` keeps them and removes `data-locked` + the box
 *     properties; an all-box `style` (and a previously absent `style`) is
 *     removed entirely — no `style=""` and no `data-locked` remains;
 *   - non-free slide: `setBox`/`setLocked` → E013, file byte-for-byte intact.
 *
 * Lint layer (acceptance criterion 4, real single-slide compile + measure):
 *   - `setBox` beyond the canvas → L013 (error) for that element, file written;
 *     returning inside via `setBox` or `setLocked false` → L013 gone;
 *   - locked–locked overlap (15-free's badge over the cards) and locked-over-flow
 *     overlap (`sorting-basics/05-locked-takeaways`) → no L003; non-locked
 *     overlap in `free` (`fixtures/lint/L003`) → L003 is reported (control);
 *   - shrinking the h2 `title` (width 200, height 40) → L001 + L002 for it;
 *     restoring 1728×84 → both gone;
 *   - `lint`/`boxes` in the `prs_slide_patch` response match the current source.
 */
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyPatches } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import {
  FIXTURE_BASIC,
  REPO_ROOT,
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

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const FIXTURE_DIR = join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'fixtures', 'free-box');
const SORTING_SEED = join(REPO_ROOT, 'fixtures', 'eval', 'seeds', 'sorting-basics');
const L003_FIXTURE = join(REPO_ROOT, 'fixtures', 'lint', 'L003');
const FREE_SLIDE = 'analysis-toolkit';
const STYLED_SLIDE = 'styled-free';
const STYLED = readText(join(FIXTURE_DIR, '01-styled.html'));
const FREE_ORIGINAL = readText(join(FIXTURE_BASIC, 'slides', '15-free.html'));

const PLAIN_LINE = '<p data-id="plain" class="note" data-trace="keep">Plain note stays in flow.</p>';
const PLAIN_BOXED_LINE =
  '<p data-id="plain" class="note" data-trace="keep" data-locked="true" style="left: 120px; top: 240px; width: 640px; height: 360px">Plain note stays in flow.</p>';
const PLAIN_RESIZED_LINE =
  '<p data-id="plain" class="note" data-trace="keep" data-locked="true" style="left: 120px; top: 240px; width: 800px; height: 450px">Plain note stays in flow.</p>';
const STYLED_LINE = '<p data-id="styled" class="accent" style="color: #123456; opacity: 0.8">Styled note</p>';
const STYLED_BOXED_LINE =
  '<p data-id="styled" class="accent" style="color: #123456; opacity: 0.8; left: 120px; top: 240px; width: 640px; height: 360px" data-locked="true">Styled note</p>';
const STYLED_UNLOCKED_LINE = '<p data-id="styled" class="accent" style="color: #123456; opacity: 0.8">Styled note</p>';
const LOCKED_STYLED_LINE =
  '<p data-id="locked-styled" data-locked="true" style="color: #123456; opacity: 0.8; left: 120px; top: 240px; width: 640px; height: 360px">Locked styled note</p>';
const LOCKED_STYLED_MOVED_LINE =
  '<p data-id="locked-styled" data-locked="true" style="color: #123456; opacity: 0.8; left: 200px; top: 260px; width: 700px; height: 400px">Locked styled note</p>';
const LOCKED_STYLED_UNLOCKED_LINE = '<p data-id="locked-styled" style="color: #123456; opacity: 0.8">Locked styled note</p>';
const LOCKED_BARE_LINE =
  '<p data-id="locked-bare" data-locked="true" style="left: 40px; top: 500px; width: 300px; height: 60px">Locked bare note</p>';
const LOCKED_BARE_UNLOCKED_LINE = '<p data-id="locked-bare">Locked bare note</p>';

interface Patch {
  start: number;
  end: number;
  text: string;
}
interface LintIssue {
  rule: string;
  severity: string;
  elementId?: string;
  message: string;
  metrics?: Record<string, unknown>;
}
interface LintView {
  errors: number;
  warnings: number;
  issues: LintIssue[];
}
interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

let root = '';
let service: DeckService;

/** Asserts that `oldLine` occurs exactly once in `source` and replaces that one line. */
function replaceLine(source: string, oldLine: string, newLine: string): string {
  const first = source.indexOf(oldLine);
  expect(first, `source contains ${oldLine.slice(0, 50)}…`).toBeGreaterThanOrEqual(0);
  expect(source.indexOf(oldLine, first + 1), `${oldLine.slice(0, 40)}… is unique`).toBe(-1);
  return source.slice(0, first) + newLine + source.slice(first + oldLine.length);
}

function otherLines(source: string, line: string): string[] {
  return source.split('\n').filter((item) => item !== line);
}

function lintOf(payload: Record<string, unknown>): LintView {
  return payload['lint'] as LintView;
}

function boxesOf(payload: Record<string, unknown>): Record<string, Box> {
  return payload['boxes'] as Record<string, Box>;
}

function elementsOf(payload: Record<string, unknown>): Array<Record<string, unknown>> {
  return payload['elements'] as Array<Record<string, unknown>>;
}

function rulesFor(issues: readonly LintIssue[], elementId: string): string[] {
  return issues
    .filter((issue) => issue.elementId === elementId)
    .map((issue) => issue.rule)
    .sort();
}

function issue(issues: readonly LintIssue[], rule: string, elementId: string): LintIssue | undefined {
  return issues.find((item) => item.rule === rule && item.elementId === elementId);
}

function overlapArea(a: Box, b: Box): { width: number; height: number; area: number } {
  const width = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const height = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return { width, height, area: width > 0 && height > 0 ? width * height : 0 };
}

function freshStyled(deckId: string): string {
  return writeMiniDeck(root, deckId, [{ file: '01-styled.html', source: STYLED }]);
}

function copyFixture(deckId: string, from: string): string {
  const dest = join(root, deckId);
  cpSync(from, dest, { recursive: true });
  return dest;
}

async function preview(deckId: string, slideId: string): Promise<Record<string, unknown>> {
  return payloadOf(await runUi(service, 'prs_slide_preview', { deckId, slideId }));
}

async function patch(
  deckId: string,
  slideId: string,
  ops: unknown[],
  baseHash: string,
): Promise<{ payload: Record<string, unknown>; raw: EditorEnvelope }> {
  const raw = await runUi(service, 'prs_slide_patch', { deckId, slideId, ops, baseHash });
  return { payload: payloadOf(raw), raw };
}

beforeAll(() => {
  root = makeTempRoot('prs-free-box-');
  service = new DeckService({ decksRoot: root });
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (root !== '') {
    // Every test leaves the temp root clean (no *.tmp from atomic writes).
    expect(tmpFiles(root)).toEqual([]);
  }
});

/* -------------------------------------------------------------------------- */
/* Golden: setBox / setLocked → exact source diff + inverse                    */
/* -------------------------------------------------------------------------- */

describe('free-box golden: setBox/setLocked source diff (real prs_slide_patch)', () => {
  it('first setBox of a flow element: data-locked + exact box style appended at the end; data-id stays first; other bytes unchanged; inverse restores; resize changes only numbers; unlock removes the style and data-locked', async () => {
    const deckId = 'golden-flow-box';
    const deckRoot = freshStyled(deckId);
    const file = join(deckRoot, 'slides', '01-styled.html');
    expect(readText(file)).toBe(STYLED);

    const first = await preview(deckId, STYLED_SLIDE);
    expect(first['source']).toBe(STYLED);
    expect(lintOf(first).issues).toEqual([]);
    const hash0 = String(first['hash']);
    expect(hash0).toBe(sha256Hex(STYLED));

    // --- setBox on the non-locked flow paragraph -------------------------------
    const step1 = await patch(
      deckId,
      STYLED_SLIDE,
      [{ op: 'setBox', elementId: 'plain', box: { left: 120, top: 240, width: 640, height: 360 } }],
      hash0,
    );
    const p1 = step1.payload;
    const after1 = replaceLine(STYLED, PLAIN_LINE, PLAIN_BOXED_LINE);
    expect(p1['source']).toBe(after1);
    expect(readText(file)).toBe(after1);
    expect(p1['hash']).toBe(sha256Hex(after1));
    expect(p1['changed']).toBe(true);

    // exact ADR-04 format and attribute order: data-id right after `<p `, the
    // existing attributes untouched, data-locked then style at the very end.
    expect(PLAIN_BOXED_LINE).toContain('<p data-id="plain" class="note" data-trace="keep" data-locked="true" style="left: 120px; top: 240px; width: 640px; height: 360px">');
    expect(PLAIN_BOXED_LINE.endsWith('>Plain note stays in flow.</p>')).toBe(true);
    // every byte outside that one line is identical (including the <style> block and siblings).
    expect(otherLines(after1, PLAIN_BOXED_LINE)).toEqual(otherLines(STYLED, PLAIN_LINE));
    expect(after1.length - STYLED.length).toBe(PLAIN_BOXED_LINE.length - PLAIN_LINE.length);

    const inverse1 = p1['inverse'] as Patch[];
    expect(inverse1.length).toBeGreaterThan(0);
    expect(applyPatches(after1, inverse1)).toBe(STYLED);

    // the response's boxes/elements/lint describe the current source.
    const boxes1 = boxesOf(p1);
    expect(boxes1['plain']).toEqual({ left: 120, top: 240, width: 640, height: 360 });
    expect(elementsOf(p1).find((el) => el['id'] === 'plain')?.['locked']).toBe(true);
    expect(lintOf(p1).errors).toBe(0);
    expect(lintOf(p1).issues).toEqual([]);

    // --- repeated resize: only the numbers in style change ---------------------
    const step2 = await patch(
      deckId,
      STYLED_SLIDE,
      [{ op: 'setBox', elementId: 'plain', box: { left: 120, top: 240, width: 800, height: 450 } }],
      String(p1['hash']),
    );
    const p2 = step2.payload;
    const after2 = replaceLine(after1, PLAIN_BOXED_LINE, PLAIN_RESIZED_LINE);
    expect(p2['source']).toBe(after2);
    expect(readText(file)).toBe(after2);
    expect(p2['hash']).toBe(sha256Hex(after2));
    expect(p2['changed']).toBe(true);
    // no duplicate data-locked / style; the line differs from after1 only in the two numbers.
    expect(PLAIN_RESIZED_LINE.match(/data-locked="true"/g)).toHaveLength(1);
    expect(PLAIN_RESIZED_LINE.match(/ style="/g)).toHaveLength(1);
    expect(PLAIN_RESIZED_LINE.replace('width: 800px; height: 450px', 'width: 640px; height: 360px')).toBe(PLAIN_BOXED_LINE);
    expect(otherLines(after2, PLAIN_RESIZED_LINE)).toEqual(otherLines(after1, PLAIN_BOXED_LINE));
    const inverse2 = p2['inverse'] as Patch[];
    expect(applyPatches(after2, inverse2)).toBe(after1);

    // --- «Вернуть в поток»: data-locked and the whole style are gone -----------
    const step3 = await patch(deckId, STYLED_SLIDE, [{ op: 'setLocked', elementId: 'plain', locked: false }], String(p2['hash']));
    const p3 = step3.payload;
    expect(p3['source']).toBe(STYLED);
    expect(readText(file)).toBe(STYLED);
    expect(p3['hash']).toBe(sha256Hex(STYLED));
    expect(p3['source']).not.toContain('style=""');
    expect(PLAIN_LINE).not.toContain('data-locked');
    expect(PLAIN_LINE).not.toContain('style=');
    expect(elementsOf(p3).find((el) => el['id'] === 'plain')?.['locked']).toBe(false);
    const inverse3 = p3['inverse'] as Patch[];
    expect(inverse3.length).toBeGreaterThan(0);
    expect(applyPatches(STYLED, inverse3)).toBe(after2);
  });

  it('existing inline non-box properties stay first; setLocked false keeps them and drops data-locked + box properties; a bare box style is removed entirely; existing box values are replaced in place', async () => {
    const deckId = 'golden-styled-box';
    const deckRoot = freshStyled(deckId);
    const file = join(deckRoot, 'slides', '01-styled.html');
    let hash = sha256Hex(STYLED);

    // --- a flow element with existing inline style: color/opacity first, box appended ---
    const step1 = await patch(
      deckId,
      STYLED_SLIDE,
      [{ op: 'setBox', elementId: 'styled', box: { left: 120, top: 240, width: 640, height: 360 } }],
      hash,
    );
    const p1 = step1.payload;
    const after1 = replaceLine(STYLED, STYLED_LINE, STYLED_BOXED_LINE);
    expect(p1['source']).toBe(after1);
    expect(readText(file)).toBe(after1);
    expect(STYLED_BOXED_LINE).toContain('style="color: #123456; opacity: 0.8; left: 120px; top: 240px; width: 640px; height: 360px" data-locked="true"');
    expect((p1['inverse'] as Patch[]).length).toBeGreaterThan(0);
    expect(applyPatches(after1, p1['inverse'] as Patch[])).toBe(STYLED);
    hash = String(p1['hash']);

    // --- unlock: box properties removed, color/opacity kept, data-locked gone ---
    const step2 = await patch(deckId, STYLED_SLIDE, [{ op: 'setLocked', elementId: 'styled', locked: false }], hash);
    const p2 = step2.payload;
    const after2 = replaceLine(after1, STYLED_BOXED_LINE, STYLED_UNLOCKED_LINE);
    expect(after2).toBe(STYLED);
    expect(p2['source']).toBe(after2);
    expect(readText(file)).toBe(after2);
    expect(STYLED_UNLOCKED_LINE).toContain('style="color: #123456; opacity: 0.8"');
    expect(STYLED_UNLOCKED_LINE).not.toContain('data-locked');
    expect(applyPatches(after2, p2['inverse'] as Patch[])).toBe(after1);
    hash = String(p2['hash']);

    // --- a locked element with non-box properties: existing box values replaced, data-locked not duplicated ---
    const step3 = await patch(
      deckId,
      STYLED_SLIDE,
      [{ op: 'setBox', elementId: 'locked-styled', box: { left: 200, top: 260, width: 700, height: 400 } }],
      hash,
    );
    const p3 = step3.payload;
    const after3 = replaceLine(STYLED, LOCKED_STYLED_LINE, LOCKED_STYLED_MOVED_LINE);
    expect(p3['source']).toBe(after3);
    expect(readText(file)).toBe(after3);
    expect(LOCKED_STYLED_MOVED_LINE.match(/data-locked="true"/g)).toHaveLength(1);
    expect(LOCKED_STYLED_MOVED_LINE.indexOf('color: #123456')).toBeLessThan(LOCKED_STYLED_MOVED_LINE.indexOf('left: 200px'));
    expect(otherLines(after3, LOCKED_STYLED_MOVED_LINE)).toEqual(otherLines(STYLED, LOCKED_STYLED_LINE));
    expect(applyPatches(after3, p3['inverse'] as Patch[])).toBe(STYLED);
    hash = String(p3['hash']);

    // --- unlock that element: only color/opacity remain; no style="" / data-locked ---
    const step4 = await patch(deckId, STYLED_SLIDE, [{ op: 'setLocked', elementId: 'locked-styled', locked: false }], hash);
    const p4 = step4.payload;
    const after4 = replaceLine(after3, LOCKED_STYLED_MOVED_LINE, LOCKED_STYLED_UNLOCKED_LINE);
    expect(p4['source']).toBe(after4);
    expect(readText(file)).toBe(after4);
    expect(LOCKED_STYLED_UNLOCKED_LINE).not.toContain('data-locked');
    expect(LOCKED_STYLED_UNLOCKED_LINE).not.toContain('left:');
    expect(LOCKED_STYLED_UNLOCKED_LINE).toContain('style="color: #123456; opacity: 0.8"');
    expect(applyPatches(after4, p4['inverse'] as Patch[])).toBe(after3);
    hash = String(p4['hash']);

    // --- the bare locked element: style had only box properties → both attrs removed ---
    const step5 = await patch(deckId, STYLED_SLIDE, [{ op: 'setLocked', elementId: 'locked-bare', locked: false }], hash);
    const p5 = step5.payload;
    const after5 = replaceLine(after4, LOCKED_BARE_LINE, LOCKED_BARE_UNLOCKED_LINE);
    expect(p5['source']).toBe(after5);
    expect(readText(file)).toBe(after5);
    expect(after5).not.toContain('style=""');
    expect(LOCKED_BARE_UNLOCKED_LINE).toBe('<p data-id="locked-bare">Locked bare note</p>');
    expect(otherLines(after5, LOCKED_BARE_UNLOCKED_LINE)).toEqual(otherLines(after4, LOCKED_BARE_LINE));
    expect(applyPatches(after5, p5['inverse'] as Patch[])).toBe(after4);
    const p5source = String(p5['source']);
    expect(p5source).not.toContain('data-locked');
    expect(p5source.split('\n').find((line) => line.startsWith('<p data-id="plain"'))).toBe(PLAIN_LINE);
  });

  it('non-free slide: setBox and setLocked are rejected with E013 and leave the file byte-for-byte intact', async () => {
    const deckId = 'golden-e013';
    copyBasicDeck(root, deckId);
    const file = join(root, deckId, 'slides', '03-bullets.html');
    const before = await preview(deckId, 'why-algorithms');
    const bytesBefore = readBytes(file);
    const hash = String(before['hash']);

    const box = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'why-algorithms',
      ops: [{ op: 'setBox', elementId: 'title', box: { left: 10, top: 20, width: 300, height: 40 } }],
      baseHash: hash,
    });
    expect(errorOf(box).code).toBe('E013');
    expect(readBytes(file).equals(bytesBefore)).toBe(true);

    const lock = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'why-algorithms',
      ops: [{ op: 'setLocked', elementId: 'title', locked: false }],
      baseHash: hash,
    });
    expect(errorOf(lock).code).toBe('E013');
    expect(readBytes(file).equals(bytesBefore)).toBe(true);

    // still the same preview/hash — nothing was written by the rejected ops.
    const after = await preview(deckId, 'why-algorithms');
    expect(after['hash']).toBe(hash);
    expect(readBytes(file).equals(bytesBefore)).toBe(true);
  });
});

/* -------------------------------------------------------------------------- */
/* Lint integration                                                            */
/* -------------------------------------------------------------------------- */

describe('free-box lint integration: L013/L003/L001/L002 on real single-slide compile+measure', () => {
  it('L013: setBox beyond the canvas is written and flagged; making the box fit again clears it; boxes/lint follow the source', async () => {
    const deckId = 'lint-l013';
    copyBasicDeck(root, deckId);
    const file = join(root, deckId, 'slides', '15-free.html');
    const first = await preview(deckId, FREE_SLIDE);
    expect(first['source']).toBe(FREE_ORIGINAL);
    expect(lintOf(first).issues).toEqual([]);
    expect(boxesOf(first)['badge']).toEqual({ left: 508, top: 492, width: 232, height: 52 });

    // out of the canvas on the right: left 1800 + width 232 = 2032 > 1920.
    const step1 = await patch(
      deckId,
      FREE_SLIDE,
      [{ op: 'setBox', elementId: 'badge', box: { left: 1800, top: 492, width: 232, height: 52 } }],
      String(first['hash']),
    );
    const p1 = step1.payload;
    const lint1 = lintOf(p1);
    const l013 = issue(lint1.issues, 'L013', 'badge');
    expect(l013).toBeDefined();
    expect(l013?.severity).toBe('error');
    expect(l013?.message).toContain('right=2032');
    expect(l013?.message).toContain('1920');
    // the write happened (L013 is a lint error, not a rejected patch).
    expect(p1['changed']).toBe(true);
    expect(readText(file)).not.toBe(FREE_ORIGINAL);
    expect(readText(file)).toContain('data-id="badge" class="badge" data-locked="true" style="left: 1800px; top: 492px; width: 232px; height: 52px"');
    expect(readText(file)).toBe(String(p1['source']));
    // the response's boxes and lint describe the current source.
    expect(boxesOf(p1)['badge']).toEqual({ left: 1800, top: 492, width: 232, height: 52 });
    expect(lint1.errors).toBeGreaterThanOrEqual(1);
    expect(rulesFor(lint1.issues, 'badge')).toContain('L013');
    // the size was unchanged, so this is a pure horizontal-outside defect (no L001/L002 for the badge).
    expect(rulesFor(lint1.issues, 'badge')).toEqual(['L013']);
    // the inverse restores the exact original source.
    expect(applyPatches(String(p1['source']), p1['inverse'] as Patch[])).toBe(FREE_ORIGINAL);

    // returning into the canvas clears L013 (and the fixture is clean again).
    const step2 = await patch(
      deckId,
      FREE_SLIDE,
      [{ op: 'setBox', elementId: 'badge', box: { left: 508, top: 492, width: 232, height: 52 } }],
      String(p1['hash']),
    );
    const p2 = step2.payload;
    expect(lintOf(p2).issues).toEqual([]);
    expect(lintOf(p2).errors).toBe(0);
    expect(boxesOf(p2)['badge']).toEqual({ left: 508, top: 492, width: 232, height: 52 });
    expect(p2['source']).toBe(FREE_ORIGINAL);
    expect(readText(file)).toBe(FREE_ORIGINAL);
    expect(p2['hash']).toBe(sha256Hex(FREE_ORIGINAL));
  });

  it('L013: «Вернуть в поток» on an out-of-canvas locked element returns it to the flow and clears L013', async () => {
    const deckId = 'lint-l013-unlock';
    copyBasicDeck(root, deckId);
    const first = await preview(deckId, FREE_SLIDE);
    const step1 = await patch(
      deckId,
      FREE_SLIDE,
      [{ op: 'setBox', elementId: 'badge', box: { left: 1900, top: 100, width: 100, height: 50 } }],
      String(first['hash']),
    );
    const p1 = step1.payload;
    expect(rulesFor(lintOf(p1).issues, 'badge')).toContain('L013');
    expect(lintOf(p1).issues.some((item) => item.rule === 'L013' && item.elementId === 'badge')).toBe(true);

    const step2 = await patch(deckId, FREE_SLIDE, [{ op: 'setLocked', elementId: 'badge', locked: false }], String(p1['hash']));
    const p2 = step2.payload;
    // back in flow: data-locked + box style are gone from the source, the lint no longer reports L013.
    expect(p2['source']).not.toContain('data-locked="true" style="left: 1900px');
    const badgeLine = String(p2['source']).split('\n').find((line) => line.startsWith('<div data-id="badge"'));
    expect(badgeLine).toBe('<div data-id="badge" class="badge">Invariant first</div>');
    expect(lintOf(p2).issues.some((item) => item.rule === 'L013')).toBe(false);
    expect(rulesFor(lintOf(p2).issues, 'badge')).not.toContain('L013');
    expect(elementsOf(p2).find((el) => el['id'] === 'badge')?.['locked']).toBe(false);
    const box = boxesOf(p2)['badge'];
    expect(box).toBeDefined();
    if (box) {
      expect(box.left).toBeGreaterThanOrEqual(0);
      expect(box.top).toBeGreaterThanOrEqual(0);
      expect(box.left + box.width).toBeLessThanOrEqual(1920);
      expect(box.top + box.height).toBeLessThanOrEqual(1080);
    }
    // no other rule became an error because of the unlock.
    expect(lintOf(p2).errors).toBe(0);
    expect(readText(join(root, deckId, 'slides', '15-free.html'))).toBe(String(p2['source']));
  });

  it('T4.7b M4: «Вернуть в поток» on 15-free → a content-sized pill at its designed spot, no overlap with the heading, no L003/L013; sorting-basics/05 → the note flows BELOW the title (no overlap, no L003)', async () => {
    const BADGE_LOCKED_LINE =
      '<div data-id="badge" class="badge" data-locked="true" style="left: 508px; top: 492px; width: 232px; height: 52px">Invariant first</div>';
    const BADGE_UNLOCKED_LINE = '<div data-id="badge" class="badge">Invariant first</div>';
    const deckId = 'm4-unlock-free';
    copyBasicDeck(root, deckId);
    const first = await preview(deckId, FREE_SLIDE);
    expect(lintOf(first).issues).toEqual([]);
    const before = boxesOf(first);
    expect(before['badge']).toEqual({ left: 508, top: 492, width: 232, height: 52 });

    const unlocked = await patch(deckId, FREE_SLIDE, [{ op: 'setLocked', elementId: 'badge', locked: false }], String(first['hash']));
    const p = unlocked.payload;
    // the source diff is exactly the unlock: data-locked + the box style are gone.
    const expectedSource = replaceLine(FREE_ORIGINAL, BADGE_LOCKED_LINE, BADGE_UNLOCKED_LINE);
    expect(p['source']).toBe(expectedSource);
    expect(readText(join(root, deckId, 'slides', '15-free.html'))).toBe(expectedSource);
    // T4.7b M4: the fixture's flow-safe CSS (inline-block + width:auto + flow margins)
    // lands the unlocked badge as a ~197×50 pill at (508, 492) — NOT a 1728-px strip.
    const after = boxesOf(p);
    const badge = after['badge'];
    expect(badge).toBeDefined();
    if (badge) {
      expect(badge.left).toBe(508);
      expect(badge.top).toBe(492);
      expect(badge.width).toBeGreaterThan(150);
      expect(badge.width).toBeLessThan(320);
      expect(badge.height).toBeGreaterThan(40);
      expect(badge.height).toBeLessThan(70);
      // no overlap with the heading (or any other element): the pill returns to its
      // designed spot across the locked cards (locked elements are excluded from L003).
      expect(overlapArea(badge, after['title'] as Box).area).toBe(0);
      expect(overlapArea(badge, after['card-notation'] as Box).area).toBeGreaterThan(0);
    }
    // Every other measured box is unchanged by the unlock.
    for (const id of Object.keys(before)) {
      if (id === 'badge') continue;
      expect(after[id], id).toEqual(before[id]);
    }
    // The preview after unlock is lint-clean: no L003 (overlap), no L013, no L001/L002.
    const lintAfter = lintOf(p);
    expect(lintAfter.issues).toEqual([]);
    expect(lintAfter.errors).toBe(0);
    expect(lintAfter.issues.filter((item) => item.rule === 'L003')).toEqual([]);
    expect(elementsOf(p).find((el) => el['id'] === 'badge')?.['locked']).toBe(false);
    // re-previewing the written file gives the same clean boxes/lint.
    const second = await preview(deckId, FREE_SLIDE);
    expect(lintOf(second).issues).toEqual([]);
    expect(boxesOf(second)['badge']).toEqual(badge);

    // --- sorting-basics/05: an in-flow <p> stacks BELOW the title, no overlap, no L003 ---
    const sortDeck = 'm4-unlock-sorting';
    copyFixture(sortDeck, SORTING_SEED);
    const SORT_05 = readText(join(SORTING_SEED, 'slides', '05-locked-takeaways.html'));
    const PINNED_LOCKED_LINE =
      '<p data-id="pinned-note" data-locked="true" style="left: 160px; top: 760px; width: 1500px; height: 120px">Главное — не заучивать код, а понимать, откуда берётся сложность и когда сортировка почти бесплатна.</p>';
    const PINNED_UNLOCKED_LINE =
      '<p data-id="pinned-note">Главное — не заучивать код, а понимать, откуда берётся сложность и когда сортировка почти бесплатна.</p>';
    const sortFirst = await preview(sortDeck, 'locked-takeaways');
    expect(lintOf(sortFirst).issues).toEqual([]);
    expect(boxesOf(sortFirst)['pinned-note']).toEqual({ left: 160, top: 760, width: 1500, height: 120 });
    const sortUnlocked = await patch(sortDeck, 'locked-takeaways', [{ op: 'setLocked', elementId: 'pinned-note', locked: false }], String(sortFirst['hash']));
    const sp = sortUnlocked.payload;
    expect(sp['source']).toBe(replaceLine(SORT_05, PINNED_LOCKED_LINE, PINNED_UNLOCKED_LINE));
    const sortBoxes = boxesOf(sp);
    const titleBox = sortBoxes['takeaways-title'] as Box;
    const noteBox = sortBoxes['pinned-note'] as Box;
    expect(titleBox).toBeDefined();
    expect(noteBox).toBeDefined();
    if (titleBox && noteBox) {
      // the unlocked note returned to normal flow: it starts BELOW the title and does not overlap it.
      expect(noteBox.top).toBeGreaterThanOrEqual(titleBox.top + titleBox.height);
      expect(overlapArea(noteBox, titleBox).area).toBe(0);
      expect(noteBox.left).toBeGreaterThanOrEqual(0);
      expect(noteBox.left + noteBox.width).toBeLessThanOrEqual(1920);
      expect(noteBox.top + noteBox.height).toBeLessThanOrEqual(1080);
    }
    const sortLint = lintOf(sp);
    expect(sortLint.issues).toEqual([]);
    expect(sortLint.errors).toBe(0);
    expect(sortLint.issues.filter((item) => item.rule === 'L003')).toEqual([]);
    expect(elementsOf(sp).find((el) => el['id'] === 'pinned-note')?.['locked']).toBe(false);
  });

  it('L003 excludes locked elements: locked–locked (15-free badge over cards) and locked-over-flow (sorting-basics/05) report no L003', async () => {
    // --- locked-locked: the badge sits across two locked cards in the untouched fixture ---
    const deckA = 'lint-l003-locked';
    copyBasicDeck(root, deckA);
    const a = await preview(deckA, FREE_SLIDE);
    const aIssues = lintOf(a).issues;
    const boxesA = boxesOf(a);
    expect(aIssues).toEqual([]);
    const badge = boxesA['badge'];
    const cardNotation = boxesA['card-notation'];
    const cardRecurrences = boxesA['card-recurrences'];
    expect(badge).toBeDefined();
    expect(cardNotation).toBeDefined();
    expect(cardRecurrences).toBeDefined();
    if (badge && cardNotation && cardRecurrences) {
      // the geometric overlap exists and both elements are locked → no L003.
      expect(overlapArea(badge, cardNotation).area).toBeGreaterThan(0);
      expect(overlapArea(badge, cardRecurrences).area).toBeGreaterThan(0);
      expect(elementsOf(a).find((el) => el['id'] === 'badge')?.['locked']).toBe(true);
      expect(elementsOf(a).find((el) => el['id'] === 'card-notation')?.['locked']).toBe(true);
    }
    expect(aIssues.filter((item) => item.rule === 'L003')).toEqual([]);

    // a locked element moved over a still-locked card: again no L003 (the file changes, the rule stays silent).
    const moved = await patch(deckA, FREE_SLIDE, [{ op: 'setBox', elementId: 'badge', box: { left: 100, top: 200, width: 232, height: 52 } }], String(a['hash']));
    const movedIssues = lintOf(moved.payload).issues;
    expect(overlapArea(boxesOf(moved.payload)['badge'] as Box, boxesOf(moved.payload)['card-notation'] as Box).area).toBeGreaterThan(0);
    expect(movedIssues.filter((item) => item.rule === 'L003')).toEqual([]);

    // --- locked over flow: sorting-basics / 05-locked-takeaways ---
    const deckB = 'lint-l003-locked-flow';
    copyFixture(deckB, SORTING_SEED);
    const b = await preview(deckB, 'locked-takeaways');
    expect(lintOf(b).issues).toEqual([]);
    const titleB = boxesOf(b)['takeaways-title'];
    const movedLocked = await patch(
      deckB,
      'locked-takeaways',
      [{ op: 'setBox', elementId: 'pinned-note', box: { left: 96, top: 60, width: 1500, height: 120 } }],
      String(b['hash']),
    );
    const boxesB = boxesOf(movedLocked.payload);
    const note = boxesB['pinned-note'];
    const title = boxesB['takeaways-title'];
    expect(titleB).toBeDefined();
    expect(note).toBeDefined();
    expect(title).toBeDefined();
    if (note && title) {
      expect(overlapArea(note, title).area).toBeGreaterThan(0);
      expect(elementsOf(movedLocked.payload).find((el) => el['id'] === 'pinned-note')?.['locked']).toBe(true);
      expect(elementsOf(movedLocked.payload).find((el) => el['id'] === 'takeaways-title')?.['locked']).toBe(false);
    }
    expect(lintOf(movedLocked.payload).issues.filter((item) => item.rule === 'L003')).toEqual([]);
    expect(lintOf(movedLocked.payload).issues).toEqual([]);
  });

  it('L003 control: two non-locked overlapping elements in a free slide ARE reported (fixtures/lint/L003); the rule is not disabled', async () => {
    const deckId = 'lint-l003-control';
    copyFixture(deckId, L003_FIXTURE);
    const p = await preview(deckId, 'l003');
    const issues = lintOf(p).issues;
    const l003 = issues.filter((item) => item.rule === 'L003');
    expect(l003.length).toBeGreaterThanOrEqual(1);
    const pair = issue(issues, 'L003', 'card-a');
    expect(pair).toBeDefined();
    expect(pair?.severity).toBe('error');
    expect(pair?.metrics?.['otherId']).toBe('card-b');
    expect(overlapArea(boxesOf(p)['card-a'] as Box, boxesOf(p)['card-b'] as Box).area).toBeGreaterThan(0);
    expect(elementsOf(p).find((el) => el['id'] === 'card-a')?.['locked']).toBe(false);
    expect(elementsOf(p).find((el) => el['id'] === 'card-b')?.['locked']).toBe(false);
  });

  it('L001/L002: shrinking the h2 title to 200×40 makes it overflow horizontally and vertically; restoring 1728×84 clears both', async () => {
    const deckId = 'lint-overflow';
    copyBasicDeck(root, deckId);
    const file = join(root, deckId, 'slides', '15-free.html');
    const first = await preview(deckId, FREE_SLIDE);
    expect(lintOf(first).issues).toEqual([]);

    const shrunk = await patch(
      deckId,
      FREE_SLIDE,
      [{ op: 'setBox', elementId: 'title', box: { left: 96, top: 64, width: 200, height: 40 } }],
      String(first['hash']),
    );
    const p1 = shrunk.payload;
    const lint1 = lintOf(p1);
    const l001 = issue(lint1.issues, 'L001', 'title');
    const l002 = issue(lint1.issues, 'L002', 'title');
    expect(l001).toBeDefined();
    expect(l002).toBeDefined();
    expect(l001?.severity).toBe('error');
    expect(l002?.severity).toBe('error');
    expect(l001?.message).toContain('scrollWidth=');
    expect(l001?.message).toContain('clientWidth=');
    expect(l002?.message).toContain('scrollHeight=');
    expect(l002?.message).toContain('clientHeight=');
    expect(Number(l001?.metrics?.['overflowPx'])).toBeGreaterThan(0);
    expect(Number(l002?.metrics?.['overflowPx'])).toBeGreaterThan(0);
    expect(lint1.errors).toBeGreaterThanOrEqual(2);
    // the box is inside the canvas (96+200, 64+40): no L013; the item is locked, so its overlap with the cards is no L003.
    expect(rulesFor(lint1.issues, 'title')).toEqual(['L001', 'L002']);
    expect(lint1.issues.filter((item) => item.rule === 'L013')).toEqual([]);
    expect(boxesOf(p1)['title']).toEqual({ left: 96, top: 64, width: 200, height: 40 });
    expect(String(p1['source'])).toContain('<h2 data-id="title" data-locked="true" style="left: 96px; top: 64px; width: 200px; height: 40px">');
    expect(readText(file)).toBe(String(p1['source']));

    const restored = await patch(
      deckId,
      FREE_SLIDE,
      [{ op: 'setBox', elementId: 'title', box: { left: 96, top: 64, width: 1728, height: 84 } }],
      String(p1['hash']),
    );
    const p2 = restored.payload;
    expect(lintOf(p2).issues).toEqual([]);
    expect(lintOf(p2).issues.some((item) => item.rule === 'L001' || item.rule === 'L002')).toBe(false);
    expect(boxesOf(p2)['title']).toEqual({ left: 96, top: 64, width: 1728, height: 84 });
    // the file is byte-identical to the untouched fixture again.
    expect(p2['source']).toBe(FREE_ORIGINAL);
    expect(readText(file)).toBe(FREE_ORIGINAL);
    expect(p2['hash']).toBe(sha256Hex(FREE_ORIGINAL));
  });
});
