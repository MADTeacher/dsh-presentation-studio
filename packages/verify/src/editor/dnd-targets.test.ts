/**
 * T4.3 `test:edit-golden` — VM tests of the DOM-free DnD target resolver and
 * drop precheck (`src/client/dnd/targets.js`) plus structural checks of the
 * feature registration/gesture.
 *
 * The `state` snapshots come from real host previews of the T4.3 fixtures
 * (`elements`/`layoutInfo`/`source`/`hash` are exactly what `surface.getState()`
 * exposes); the only DOM-derived input the resolver needs is the small
 * descriptor supplied by the drag layer (`moving`/`target`: top-level flag, list
 * identity and slot for `<li>`), plus optional ordered `members` for no-op
 * detection. Every branch of the precheck is covered:
 *   - placement: before/after by coordinate on the vertical/horizontal main axis;
 *   - bullets: same-list reorder, before/after, no-op adjacency, self/descendant;
 *   - two-col: cross-slot (slot + anchor), anchor = group container (slot
 *     member), same-slot reorder, required-last, non-multiple, kind mismatch;
 *   - `<li>`: only the same list (cross-list refused even in one slot) and only
 *     a list target; `ul/ol` containers and nested elements are refused;
 *   - `steps`/fragment, compact HTML, `free`, missing layout/slot/element;
 *   - empty-slot/own-slot append without an anchor (`moveElement {elementId,
 *     slot}` / `{elementId}`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { makeTempRoot, payloadOf, runUi, tmpFiles, writeMiniDeck } from './helpers';
import { loadDndVm, readDndFixture, readDndSource, type DndForbidden, type DndResolution, type DndState } from './dnd-undo.helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const FIXTURES = [
  ['bullets', 'bullets.html', 'dnd-bullets'],
  ['two-col-multi', 'two-col-multi.html', 'two-col-dnd'],
  ['two-col-required', 'two-col-required.html', 'two-col-required'],
  ['two-col-two-lists', 'two-col-two-lists.html', 'two-col-two-lists'],
  ['steps', 'steps.html', 'dnd-steps'],
  ['compact', 'bullets-compact.html', 'bullets-compact'],
  ['free', 'free.html', 'free-dnd'],
] as const;

type FixtureName = (typeof FIXTURES)[number][0];
const dndVm = loadDndVm();
const previews = new Map<FixtureName, Record<string, unknown>>();

let root = '';
let service: DeckService;

beforeAll(async () => {
  root = makeTempRoot('prs-dnd-targets-');
  service = new DeckService({ decksRoot: root });
  writeMiniDeck(
    root,
    'dnd-vm',
    FIXTURES.map(([, fixture], index) => ({ file: `${String(index + 1).padStart(2, '0')}-${fixture}`, source: readDndFixture(fixture) })),
  );
  for (const [name, , slideId] of FIXTURES) {
    previews.set(name, payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'dnd-vm', slideId })));
  }
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

function stateOf(name: FixtureName): DndState {
  const payload = previews.get(name);
  if (payload === undefined) throw new Error(`no preview for ${name}`);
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

const BULLETS = ['b1', 'b2', 'b3', 'b4', 'b5', 'b6'];
function li(key = 'list-1', listId = 'bullets'): Record<string, unknown> {
  return { topLevel: false, listKey: key, listId, listSlot: 'bullets', listTopLevel: true };
}
function top(slot: string): Record<string, unknown> {
  return { topLevel: true, slot };
}

function resolveBullets(sourceId: string, targetId: string, placement: 'before' | 'after', extra: Record<string, unknown> = {}): DndResolution {
  return dndVm.prsDndResolveDrop({
    state: stateOf('bullets'),
    sourceId,
    targetId,
    placement,
    moving: li(),
    target: li(),
    members: BULLETS,
    ...extra,
  });
}

const LEFT_MEMBERS = ['left', 'lh', 'l1', 'l2'];
const RIGHT_MEMBERS = ['right', 'r1'];

function resolveTwoCol(sourceId: string, targetId: string | null, placement: 'before' | 'after', sourceSlot: string, targetSlot: string | null, extra: Record<string, unknown> = {}): DndResolution {
  const members = targetSlot === 'left' ? LEFT_MEMBERS : targetSlot === 'right' ? RIGHT_MEMBERS : undefined;
  return dndVm.prsDndResolveDrop({
    state: stateOf('two-col-multi'),
    sourceId,
    targetId,
    placement,
    moving: top(sourceSlot),
    target: targetSlot === null ? undefined : top(targetSlot),
    ...(targetId === null && targetSlot !== null ? { targetSlot } : {}),
    ...(members === undefined ? {} : { members }),
    ...extra,
  });
}

/* -------------------------------------------------------------------------- */
/* Registration + structural contract                                         */
/* -------------------------------------------------------------------------- */

describe('DnD feature registration and gesture structure', () => {
  it('pushes {id:"dnd", install} into prsExtensions.canvasFeatures; PRS_DND_FEATURE is "dnd"', () => {
    expect(dndVm.PRS_DND_FEATURE).toBe('dnd');
    const entries = dndVm.prsExtensions.canvasFeatures;
    expect(Array.isArray(entries)).toBe(true);
    const dnd = entries.filter((entry) => entry.id === 'dnd');
    expect(dnd).toHaveLength(1);
    expect(typeof dnd[0]?.install).toBe('function');
    expect(dndVm.PRS_DND_THRESHOLD_PX).toBe(4);
  });

  it('extraDict has matching ru/en DnD notice keys (move label, steps uses the T4.1 DICT key, refusals)', () => {
    const ru = dndVm.prsExtensions.extraDict.ru;
    const en = dndVm.prsExtensions.extraDict.en;
    const keys = ['dndMoveLabel', 'dndListContainer', 'dndNestedDisabled', 'dndCompactHtml', 'dndCrossListDisabled', 'dndSlotSingle', 'dndSlotKind', 'dndRequiredLast', 'dndDropForbidden', 'dndMoveFailed'];
    for (const key of keys) {
      expect(typeof ru[key], `ru.${key}`).toBe('string');
      expect(ru[key]!.length).toBeGreaterThan(0);
      expect(typeof en[key], `en.${key}`).toBe('string');
      expect(en[key]!.length).toBeGreaterThan(0);
    }
    expect(ru['dndMoveLabel']).toContain('Перемещение');
    expect(ru['dndStepsDisabled']).toBeUndefined(); // T4.1 DICT owns it
  });

  it('gesture source: pointer listeners with cleanup, claimClick, overlay/getScale/applyOps, no direct commands/fetch/timers/literal colours', () => {
    const drag = readDndSource('drag.js');
    const targets = readDndSource('targets.js');
    const index = readDndSource('index.js');
    // Listener set and its removals (disposer).
    for (const event of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel', 'keydown']) {
      expect(drag, `add ${event}`).toContain(`window.addEventListener('${event}'`);
      expect(drag, `remove ${event}`).toContain(`window.removeEventListener('${event}'`);
    }
    expect(drag).toContain("window.addEventListener('blur'");
    expect(drag).toContain("window.removeEventListener('blur'");
    // T4.1 surface usage.
    for (const token of ['surface.claimClick', 'surface.overlayEl', 'surface.getScale', 'surface.applyOps', 'surface.notify', 'prs-dnd-dragging', 'prs-drag-ghost', 'prs-drop-before', 'prs-drop-after']) {
      expect(drag, `drag uses ${token}`).toContain(token);
    }
    for (const token of ["op: 'moveElement'", 'elementId: sourceId', 'slot: targetSlot', 'beforeId', 'afterId']) {
      expect(targets, `targets builds the moveElement op (${token})`).toContain(token);
    }
    // No direct command execution / network / timers / literal colours in any DnD fragment.
    for (const [name, text] of [
      ['drag.js', drag],
      ['targets.js', targets],
      ['index.js', index],
    ] as const) {
      for (const banned of ['prsExecuteCommand', 'prs_slide_patch', 'fetch(', 'XMLHttpRequest', 'setTimeout', 'setInterval', 'eval(', 'new Function', 'document.body', 'http://', 'https://']) {
        expect(text, `${name} must not contain ${banned}`).not.toContain(banned);
      }
      expect(text, `${name}: literal hex colour`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(text, `${name}: rgb/hsl colour`).not.toMatch(/\b(?:rgba?|hsla?)\(/);
    }
    // The gesture must not call history.record itself (workbench does it), and
    // must not pass historyOp (DnD drops are ordinary undoable operations).
    expect(drag).not.toContain('history.record');
    expect(drag).not.toContain('historyOp');
    // Feature registration + translations live in index.js.
    expect(index).toContain("const PRS_DND_FEATURE = 'dnd'");
    expect(index).toContain("prsExtensions.canvasFeatures.push({ id: PRS_DND_FEATURE, install: prsInstallDnd })");
    // `free` is explicitly excluded before any drag is started.
    expect(drag).toContain("st.layout === 'free'");
    expect(drag).toContain('st.editing === true');
    expect(drag).toContain('st.pending === true');
    expect(drag).toContain('st.readOnly === true');
    expect(drag).toContain('st.busy === true');
  });

  it('install/dispose is safe on a bare fake surface (no shadow/slide/overlay → no-op disposer)', () => {
    const dispose = dndVm.prsInstallDnd(null);
    expect(typeof dispose).toBe('function');
    expect(() => dispose()).not.toThrow();
    const dispose2 = dndVm.prsInstallDnd({ shadowRoot: null, slideEl: null, overlayEl: null });
    expect(() => dispose2()).not.toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/* Block check, axis, placement                                                */
/* -------------------------------------------------------------------------- */

describe('prsDndCheckBlock — client mirror of the E017 compact-HTML rule', () => {
  it('multiline list items and top-level blocks are clean; comments/next lines are fine', () => {
    const state = stateOf('bullets');
    for (const id of BULLETS) {
      const el = state.elements.find((item) => item.id === id);
      expect(el, id).toBeDefined();
      expect(dndVm.prsDndCheckBlock(state.source, el!.sourceRange), id).toEqual({ ok: true });
    }
    const twoCol = stateOf('two-col-multi');
    for (const id of ['title', 'left', 'lh', 'l1', 'l2', 'right', 'r1']) {
      const el = twoCol.elements.find((item) => item.id === id);
      expect(dndVm.prsDndCheckBlock(twoCol.source, el!.sourceRange), id).toEqual({ ok: true });
    }
    const withComment = '<ul data-slot="bullets" data-id="bullets">\n  <!-- note -->\n  <li data-id="x">A</li>\n</ul>\n';
    expect(dndVm.prsDndCheckBlock(withComment, { start: withComment.indexOf('<li'), end: withComment.indexOf('</li>') + 5 })).toEqual({ ok: true });
  });

  it('compact one-line list: not-first-on-line; first-on-line with a sibling on the same line: same-line-after', () => {
    const compact = stateOf('compact');
    for (const id of ['c1', 'c2']) {
      const el = compact.elements.find((item) => item.id === id);
      expect(dndVm.prsDndCheckBlock(compact.source, el!.sourceRange), id).toMatchObject({ ok: false, reason: 'not-first-on-line' });
    }
    const sameLine = '<ul data-slot="bullets" data-id="bullets">\n  <li data-id="x">A</li><li data-id="y">B</li>\n</ul>\n';
    const range = { start: sameLine.indexOf('<li'), end: sameLine.indexOf('</li>') + 5 };
    expect(dndVm.prsDndCheckBlock(sameLine, range)).toEqual({ ok: false, reason: 'same-line-after' });
    // Last element of the file, trailing newline only → clean.
    const last = '<h2 data-slot="title" data-id="t">T</h2>\n<p data-slot="left" data-id="p">P</p>\n';
    const p = { start: last.indexOf('<p'), end: last.indexOf('</p>') + 4 };
    expect(dndVm.prsDndCheckBlock(last, p)).toEqual({ ok: true });
    expect(dndVm.prsDndCheckBlock('', null as unknown as { start: number; end: number })).toMatchObject({ ok: false });
  });
});

describe('prsDndPlacementAt / prsDndChooseAxis — before/after by coordinate and main axis', () => {
  const rect = { left: 100, top: 200, right: 500, bottom: 260 };

  it('vertical (default): above the midpoint is before, below is after, tie goes to after', () => {
    expect(dndVm.prsDndPlacementAt({ x: 300, y: 210 }, rect, 'y')).toBe('before');
    expect(dndVm.prsDndPlacementAt({ x: 300, y: 250 }, rect, 'y')).toBe('after');
    expect(dndVm.prsDndPlacementAt({ x: 300, y: 229.9 }, rect, 'y')).toBe('before');
    expect(dndVm.prsDndPlacementAt({ x: 300, y: 230 }, rect, 'y')).toBe('after');
    expect(dndVm.prsDndPlacementAt({ x: 300, y: 259 }, rect)).toBe('after');
  });

  it('horizontal: left of the midpoint is before, right is after', () => {
    expect(dndVm.prsDndPlacementAt({ x: 120, y: 230 }, rect, 'x')).toBe('before');
    expect(dndVm.prsDndPlacementAt({ x: 480, y: 230 }, rect, 'x')).toBe('after');
    expect(dndVm.prsDndPlacementAt({ x: 300, y: 230 }, rect, 'x')).toBe('after');
  });

  it('axis: vertical list → y; horizontal row → x; overlapping rects / one rect → y', () => {
    const vertical = [0, 1, 2].map((i) => ({ left: 100, top: 100 + i * 70, right: 900, bottom: 150 + i * 70 }));
    expect(dndVm.prsDndChooseAxis(vertical)).toBe('y');
    const horizontal = [0, 1, 2].map((i) => ({ left: 100 + i * 260, top: 300, right: 320 + i * 260, bottom: 360 }));
    expect(dndVm.prsDndChooseAxis(horizontal)).toBe('x');
    // two-col top-level elements share the slot rectangle (overlap) → default vertical.
    const overlap = [
      { left: 96, top: 198, right: 924, bottom: 984 },
      { left: 96, top: 198, right: 924, bottom: 984 },
    ];
    expect(dndVm.prsDndChooseAxis(overlap)).toBe('y');
    expect(dndVm.prsDndChooseAxis(horizontal.slice(0, 1))).toBe('y');
    expect(dndVm.prsDndChooseAxis([])).toBe('y');
  });
});

/* -------------------------------------------------------------------------- */
/* Slot members + source validation                                            */
/* -------------------------------------------------------------------------- */

describe('prsDndSlotElements — mirror of core slotElements', () => {
  it('bullets → li items; two-col flat → tagged top-level elements; two lists in one slot → li of both; steps → steps', () => {
    expect(dndVm.prsDndSlotElements(stateOf('bullets'), 'bullets').map((el) => el.id)).toEqual(BULLETS);
    expect(dndVm.prsDndSlotElements(stateOf('two-col-multi'), 'left').map((el) => el.id)).toEqual(LEFT_MEMBERS);
    expect(dndVm.prsDndSlotElements(stateOf('two-col-multi'), 'right').map((el) => el.id)).toEqual(RIGHT_MEMBERS);
    expect(dndVm.prsDndSlotElements(stateOf('two-col-two-lists'), 'left').map((el) => el.id)).toEqual(['a1', 'a2', 'b1', 'b2']);
    expect(dndVm.prsDndSlotElements(stateOf('steps'), 'steps').map((el) => el.id)).toEqual(['step-1', 'step-2', 'step-3']);
    expect(dndVm.prsDndSlotElements(stateOf('bullets'), 'nope')).toEqual([]);
    expect(dndVm.prsDndSlotElements({ elements: [] }, 'left')).toEqual([]);
  });
});

describe('prsDndValidateSource — what may be dragged at all', () => {
  it('bullets li is a valid source (currentSlot from the parent list); two-col top-level and required container are valid sources', () => {
    const b = dndVm.prsDndValidateSource(stateOf('bullets'), 'b2', li());
    expect(b).toMatchObject({ ok: true, currentSlot: 'bullets', isLi: true });
    const t = dndVm.prsDndValidateSource(stateOf('two-col-multi'), 'l2', top('left'));
    expect(t).toMatchObject({ ok: true, currentSlot: 'left', isLi: false });
    const req = dndVm.prsDndValidateSource(stateOf('two-col-required'), 'left', top('left'));
    expect(req).toMatchObject({ ok: true, currentSlot: 'left' });
  });

  it('list containers (ul/ol) are refused with dndListContainer', () => {
    const res = forbidden(dndVm.prsDndResolveDrop({ state: stateOf('bullets'), sourceId: 'bullets', targetId: 'b1', placement: 'before', moving: { topLevel: true, slot: 'bullets' }, target: li(), members: BULLETS }));
    expect(res.reason).toBe('container-list');
    expect(res.noticeKey).toBe('dndListContainer');
    const v = dndVm.prsDndValidateSource(stateOf('bullets'), 'bullets', { topLevel: true });
    expect(v).toMatchObject({ ok: false, reason: 'container-list', noticeKey: 'dndListContainer' });
  });

  it('steps / any fragment element is refused with dndStepsDisabled; entire steps layout is refused even for a non-fragment title', () => {
    const step = forbidden(dndVm.prsDndResolveDrop({ state: stateOf('steps'), sourceId: 'step-2', targetId: 'step-1', placement: 'before', moving: top('steps'), target: top('steps'), members: ['step-1', 'step-2', 'step-3'] }));
    expect(step.reason).toBe('steps');
    expect(step.noticeKey).toBe('dndStepsDisabled');
    // steps layout itself is enough: a hypothetical heading in a steps slide would also be refused.
    const title = forbidden(dndVm.prsDndResolveDrop({ state: stateOf('steps'), sourceId: 'title', targetId: 'step-1', placement: 'before', moving: top('title'), target: top('steps'), members: ['step-1', 'step-2', 'step-3'] }));
    expect(title.reason).toBe('steps');
    // A fragment property alone (even outside a steps layout) blocks the source.
    const state = stateOf('bullets');
    const withFragment: DndState = {
      ...state,
      elements: state.elements.map((el) => (el.id === 'b3' ? { ...el, fragment: 1 } : el)),
    };
    const frag = forbidden(dndVm.prsDndResolveDrop({ state: withFragment, sourceId: 'b3', targetId: 'b1', placement: 'before', moving: li(), target: li(), members: BULLETS }));
    expect(frag.reason).toBe('steps');
    expect(frag.noticeKey).toBe('dndStepsDisabled');
  });

  it('free slides: DnD is disabled entirely (reason free, silent, no layoutInfo requirement)', () => {
    const res = forbidden(dndVm.prsDndResolveDrop({ state: stateOf('free'), sourceId: 'p1', targetId: 'p2', placement: 'after', moving: { topLevel: true }, target: { topLevel: true } }));
    expect(res.reason).toBe('free');
    expect(res.noticeKey).toBeNull();
    expect(res.op).toBeNull();
    expect(dndVm.prsDndValidateSource(stateOf('free'), 'p1', { topLevel: true })).toMatchObject({ ok: false, reason: 'free', noticeKey: null });
  });

  it('compact HTML is refused at the source with dndCompactHtml', () => {
    const res = forbidden(dndVm.prsDndResolveDrop({ state: stateOf('compact'), sourceId: 'c2', targetId: 'c1', placement: 'before', moving: li('list-1', 'bullets'), target: li('list-1', 'bullets'), members: ['c1', 'c2'] }));
    expect(res.reason).toBe('compact-html');
    expect(res.noticeKey).toBe('dndCompactHtml');
  });

  it('nested elements are refused: non-top-level non-li, li of a non-top-level list, unknown id, missing layoutInfo', () => {
    const state = stateOf('two-col-multi');
    const nested = forbidden(dndVm.prsDndResolveDrop({ state, sourceId: 'l2', targetId: 'l1', placement: 'before', moving: { topLevel: false, slot: 'left' }, target: top('left'), members: LEFT_MEMBERS }));
    expect(nested.reason).toBe('nested');
    expect(nested.noticeKey).toBe('dndNestedDisabled');
    const nestedList = forbidden(
      dndVm.prsDndResolveDrop({
        state: stateOf('bullets'),
        sourceId: 'b2',
        targetId: 'b1',
        placement: 'before',
        moving: { topLevel: false, listSlot: 'bullets', listId: 'bullets', listKey: 'list-1', listTopLevel: false },
        target: li(),
        members: BULLETS,
      }),
    );
    expect(nestedList.reason).toBe('nested');
    expect(dndVm.prsDndValidateSource(state, 'no-such-id', top('left'))).toMatchObject({ ok: false, reason: 'missing-source', noticeKey: null });
    const noLayout = forbidden(dndVm.prsDndResolveDrop({ state: { ...state, layoutInfo: null }, sourceId: 'l2', targetId: 'l1', placement: 'before', moving: top('left'), target: top('left'), members: LEFT_MEMBERS }));
    expect(noLayout.reason).toBe('no-layout');
    expect(noLayout.noticeKey).toBe('dndDropForbidden');
    // unknown layout (not free) → no layoutInfo → no-layout
    expect(dndVm.prsDndValidateSource({ ...state, layout: 'mystery', layoutInfo: null }, 'l2', top('left'))).toMatchObject({ ok: false, reason: 'no-layout' });
  });
});

/* -------------------------------------------------------------------------- */
/* bullets: same-list reorder, no-op, self/descendant                        */
/* -------------------------------------------------------------------------- */

describe('resolver — bullets same-list reorder', () => {
  it('b2 before b1: op has beforeId, NO slot property (same list/slot); reported target slot is bullets', () => {
    const res = resolveBullets('b2', 'b1', 'before');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.noop).toBe(false);
    expect(res.elementId).toBe('b2');
    expect(res.slot).toBe('bullets');
    expect(res.currentSlot).toBe('bullets');
    expect(res.crossSlot).toBe(false);
    expect(res.placement).toBe('before');
    expect(res.anchorId).toBe('b1');
    expect(res.beforeId).toBe('b1');
    expect(res.afterId).toBeNull();
    expect(res.op).toEqual({ op: 'moveElement', elementId: 'b2', beforeId: 'b1' });
    expect(res.op !== null && Object.prototype.hasOwnProperty.call(res.op, 'slot')).toBe(false);
  });

  it('b6 after b1: op has afterId only; no slot property', () => {
    const res = resolveBullets('b6', 'b1', 'after');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.noop).toBe(false);
    expect(res.op).toEqual({ op: 'moveElement', elementId: 'b6', afterId: 'b1' });
    expect(res.op !== null && Object.prototype.hasOwnProperty.call(res.op, 'slot')).toBe(false);
    expect(res.afterId).toBe('b1');
    expect(res.beforeId).toBeNull();
  });

  it('non-adjacent moves are real ops: b3 before b2 (swap) and b3 after b4 (swap)', () => {
    const before = resolveBullets('b3', 'b2', 'before');
    expect(before.ok && before.noop === false && before.op).toEqual({ op: 'moveElement', elementId: 'b3', beforeId: 'b2' });
    const after = resolveBullets('b3', 'b4', 'after');
    expect(after.ok && after.noop === false && after.op).toEqual({ op: 'moveElement', elementId: 'b3', afterId: 'b4' });
    const b2AfterB3 = resolveBullets('b2', 'b3', 'after');
    expect(b2AfterB3.ok && b2AfterB3.noop === false && b2AfterB3.op).toEqual({ op: 'moveElement', elementId: 'b2', afterId: 'b3' });
  });

  it('adjacent no-ops: target is the next item and placement=before, or previous item and placement=after', () => {
    for (const [sourceId, targetId, placement] of [
      ['b2', 'b3', 'before'],
      ['b3', 'b4', 'before'],
      ['b6', 'b5', 'after'],
      ['b2', 'b1', 'after'],
      ['b5', 'b4', 'after'],
    ] as const) {
      const res = resolveBullets(sourceId, targetId, placement);
      expect(res.ok, `${sourceId} ${placement} ${targetId}`).toBe(true);
      if (!res.ok) continue;
      expect(res.noop, `${sourceId} ${placement} ${targetId}`).toBe(true);
      expect(res.op, `${sourceId} ${placement} ${targetId}`).toBeNull();
      expect(res.reason).toBe('noop');
      expect(res.noticeKey).toBeNull();
      expect(res.crossSlot).toBe(false);
      expect(res.slot).toBe('bullets');
    }
  });

  it('default members derivation works without DOM hints (input.members omitted)', () => {
    const res = dndVm.prsDndResolveDrop({ state: stateOf('bullets'), sourceId: 'b3', targetId: 'b4', placement: 'before', moving: li(), target: li() });
    expect(res.ok && res.noop).toBe(true);
    const res2 = dndVm.prsDndResolveDrop({ state: stateOf('bullets'), sourceId: 'b2', targetId: 'b1', placement: 'before', moving: li(), target: li() });
    expect(res2.ok && res2.noop === false && res2.op).toEqual({ op: 'moveElement', elementId: 'b2', beforeId: 'b1' });
  });

  it('self and descendant targets are silent refusals (no indicator, no notice)', () => {
    const self = resolveBullets('b2', 'b2', 'before');
    expect(forbidden(self)).toMatchObject({ reason: 'self', noticeKey: null, op: null });
    const state = stateOf('bullets');
    const b2 = state.elements.find((el) => el.id === 'b2')!;
    const inner = { id: 'inner', kind: 'text', tag: 'code', sourceRange: { start: b2.sourceRange.start + 5, end: b2.sourceRange.start + 8 } };
    const withInner: DndState = { ...state, elements: [...state.elements, inner] };
    const descendant = forbidden(dndVm.prsDndResolveDrop({ state: withInner, sourceId: 'b2', targetId: 'inner', placement: 'after', moving: li(), target: { topLevel: false }, members: BULLETS }));
    expect(descendant.reason).toBe('descendant');
    expect(descendant.noticeKey).toBeNull();
    // The DOM descriptor flag is honoured as well.
    const flagged = forbidden(dndVm.prsDndResolveDrop({ state, sourceId: 'b2', targetId: 'b1', placement: 'before', moving: li(), target: { ...li(), descendantOfSource: true }, members: BULLETS }));
    expect(flagged.reason).toBe('descendant');
  });
});

/* -------------------------------------------------------------------------- */
/* two-col: cross-slot, containers, required-last, non-multiple, kind         */
/* -------------------------------------------------------------------------- */

describe('resolver — two-col flat slots', () => {
  it('l2 → right after r1: cross-slot op {elementId, slot, afterId}; currentSlot left, target slot right', () => {
    const res = resolveTwoCol('l2', 'r1', 'after', 'left', 'right');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.noop).toBe(false);
    expect(res.elementId).toBe('l2');
    expect(res.slot).toBe('right');
    expect(res.currentSlot).toBe('left');
    expect(res.crossSlot).toBe(true);
    expect(res.placement).toBe('after');
    expect(res.anchorId).toBe('r1');
    expect(res.op).toEqual({ op: 'moveElement', elementId: 'l2', slot: 'right', afterId: 'r1' });
  });

  it('l2 → before the right group container: anchor = container (a flat-slot member); slot right is included', () => {
    const res = resolveTwoCol('l2', 'right', 'before', 'left', 'right');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.noop).toBe(false);
    expect(res.crossSlot).toBe(true);
    expect(res.op).toEqual({ op: 'moveElement', elementId: 'l2', slot: 'right', beforeId: 'right' });
  });

  it('same-slot reorder of top-level elements: no slot property; anchor may be the group container', () => {
    const afterLeft = resolveTwoCol('l2', 'left', 'after', 'left', 'left');
    expect(afterLeft.ok).toBe(true);
    if (!afterLeft.ok) return;
    expect(afterLeft.crossSlot).toBe(false);
    expect(afterLeft.noop).toBe(false);
    expect(afterLeft.op).toEqual({ op: 'moveElement', elementId: 'l2', afterId: 'left' });
    expect(afterLeft.op !== null && Object.prototype.hasOwnProperty.call(afterLeft.op, 'slot')).toBe(false);

    const beforeL1 = resolveTwoCol('l2', 'l1', 'before', 'left', 'left');
    expect(beforeL1.ok && beforeL1.noop === false && beforeL1.op).toEqual({ op: 'moveElement', elementId: 'l2', beforeId: 'l1' });
    // l2 is already directly after l1 → after l1 is a no-op; l1 is directly before l2 → before l2 is a no-op.
    const noopAfterL1 = resolveTwoCol('l2', 'l1', 'after', 'left', 'left');
    expect(noopAfterL1.ok && noopAfterL1.noop === true && noopAfterL1.op === null).toBe(true);
    const noopBeforeL2 = resolveTwoCol('l1', 'l2', 'before', 'left', 'left');
    expect(noopBeforeL2.ok && noopBeforeL2.noop === true && noopBeforeL2.op === null).toBe(true);
    // l1 is before l2, so moving l1 after l2 is a real swap.
    const swap = resolveTwoCol('l1', 'l2', 'after', 'left', 'left');
    expect(swap.ok && swap.noop === false && swap.op).toEqual({ op: 'moveElement', elementId: 'l1', afterId: 'l2' });
  });

  it('a flat-slot group container (div[data-slot]) is a slot member: moving `left` to right is allowed only while the source slot keeps other members; the typical sole container is refused by required-last', () => {
    // In our multi fixture left has [left, lh, l1, l2]; moving the container leaves 3 members → valid per core.
    const allowed = resolveTwoCol('left', 'r1', 'after', 'left', 'right');
    expect(allowed.ok).toBe(true);
    if (allowed.ok) {
      expect(allowed.op).toEqual({ op: 'moveElement', elementId: 'left', slot: 'right', afterId: 'r1' });
    }
    // In the typical two-col template each slot has exactly one group container → source slot would be empty.
    const req = forbidden(
      dndVm.prsDndResolveDrop({
        state: stateOf('two-col-required'),
        sourceId: 'left',
        targetId: 'right',
        placement: 'after',
        moving: top('left'),
        target: top('right'),
        members: ['left', 'right'],
      }),
    );
    expect(req.reason).toBe('required-last');
    expect(req.noticeKey).toBe('dndRequiredLast');
  });

  it('required-last: moving the only element of a required slot through the resolver is refused (title → left)', () => {
    // title is the sole member of required slot `title`; left accepts heading + multiple → only required-last blocks it.
    const title = forbidden(resolveTwoCol('title', 'lh', 'before', 'title', 'left'));
    expect(title.reason).toBe('required-last');
    expect(title.noticeKey).toBe('dndRequiredLast');
    expect(title.op).toBeNull();
    // lh is one of four left members → leaving left is allowed (left still has left, l1, l2).
    const lh = resolveTwoCol('lh', 'r1', 'after', 'left', 'right');
    expect(lh.ok).toBe(true);
    if (lh.ok) expect(lh.op).toEqual({ op: 'moveElement', elementId: 'lh', slot: 'right', afterId: 'r1' });
  });

  it('non-multiple target slot (title, occupied): moving a heading from left into title is refused with dndSlotSingle', () => {
    const res = forbidden(resolveTwoCol('lh', 'title', 'before', 'left', 'title'));
    expect(res.reason).toBe('non-multiple');
    expect(res.noticeKey).toBe('dndSlotSingle');
    expect(res.op).toBeNull();
    // The source slot is required but still has other members; still refused because title is single.
    const res2 = forbidden(resolveTwoCol('lh', 'title', 'after', 'left', 'title'));
    expect(res2.reason).toBe('non-multiple');
  });

  it('kind mismatch: title (heading) into bullets (list) or l2 (text) after a list target is refused with dndSlotKind; li is also refused as a non-list target', () => {
    // title h2 → bullets: bullets accepts only `list`.
    const kind = forbidden(
      dndVm.prsDndResolveDrop({
        state: stateOf('bullets'),
        sourceId: 'title',
        targetId: 'b1',
        placement: 'after',
        moving: top('title'),
        target: li(),
        members: BULLETS,
      }),
    );
    // `b1` is an <li>: the target slot is bullets, kind [list] rejects heading before any li-specific rule.
    expect(kind.reason).toBe('kind');
    expect(kind.noticeKey).toBe('dndSlotKind');
    // l2 text onto the two-lists state is not needed for the kind branch; a heading into `two-col-two-lists` right is accepted by kinds.
    const ok = dndVm.prsDndResolveDrop({
      state: stateOf('two-col-two-lists'),
      sourceId: 'title',
      targetId: 'right',
      placement: 'after',
      moving: top('title'),
      target: top('right'),
      members: ['right'],
    });
    // title is required-last; right accepts heading + multiple → required-last, not kind.
    expect(forbidden(ok).reason).toBe('required-last');
  });

  it('an `ul` list container is not an anchor for a non-li element (target-container)', () => {
    // `title` heading over the list-a container in two-col-two-lists: left accepts heading + multiple,
    // but a ul container is never a member/anchor (slotElements returns its li).
    const res = forbidden(
      dndVm.prsDndResolveDrop({
        state: stateOf('two-col-two-lists'),
        sourceId: 'title',
        targetId: 'list-a',
        placement: 'before',
        moving: top('title'),
        target: top('left'),
        members: ['a1', 'a2', 'b1', 'b2'],
      }),
    );
    expect(res.reason).toBe('target-container');
    expect(res.noticeKey).toBe('dndDropForbidden');
  });

  it('a non-li element dropped over an <li> target is refused (li-target) even when the slot accepts its kind and is multiple', () => {
    // Synthetic state: l2 (text) from two-col-multi, with an extra li in the right slot so the target slot is right.
    const base = stateOf('two-col-multi');
    const liTarget = { id: 'li-x', kind: 'list-item', tag: 'li', sourceRange: { start: 0, end: 1 } };
    const state: DndState = {
      ...base,
      elements: [...base.elements, liTarget],
    };
    const res = forbidden(
      dndVm.prsDndResolveDrop({
        state,
        sourceId: 'l2',
        targetId: 'li-x',
        placement: 'after',
        moving: top('left'),
        target: { topLevel: false, listKey: 'list-x', listId: 'list-x', listSlot: 'right', listTopLevel: true },
        members: ['li-x'],
      }),
    );
    expect(res.reason).toBe('li-target');
    expect(res.noticeKey).toBe('dndDropForbidden');
  });

  it('nested target descriptor and missing target element are refused', () => {
    const state = stateOf('two-col-multi');
    const nested = forbidden(
      dndVm.prsDndResolveDrop({
        state,
        sourceId: 'l2',
        targetId: 'l1',
        placement: 'before',
        moving: top('left'),
        target: { topLevel: false },
        members: LEFT_MEMBERS,
      }),
    );
    expect(nested.reason).toBe('nested-target');
    const missing = forbidden(
      dndVm.prsDndResolveDrop({
        state,
        sourceId: 'l2',
        targetId: 'ghost',
        placement: 'before',
        moving: top('left'),
        target: top('left'),
        members: LEFT_MEMBERS,
      }),
    );
    expect(missing.reason).toBe('target-missing');
    expect(missing.noticeKey).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* li cross-list and li → non-li                                              */
/* -------------------------------------------------------------------------- */

describe('resolver — <li> stays inside its own list', () => {
  const LIST_STATE = () => stateOf('two-col-two-lists');
  const listA = { topLevel: false, listKey: 'list-a', listId: 'list-a', listSlot: 'left', listTopLevel: true };
  const listB = { topLevel: false, listKey: 'list-b', listId: 'list-b', listSlot: 'left', listTopLevel: true };

  it('a1 over b1 (another list, same slot left): refused with cross-list and dndCrossListDisabled — regardless of placement', () => {
    for (const placement of ['before', 'after'] as const) {
      const res = forbidden(
        dndVm.prsDndResolveDrop({
          state: LIST_STATE(),
          sourceId: 'a1',
          targetId: 'b1',
          placement,
          moving: listA,
          target: listB,
          members: ['a1', 'a2', 'b1', 'b2'],
        }),
      );
      expect(res.reason, placement).toBe('cross-list');
      expect(res.noticeKey, placement).toBe('dndCrossListDisabled');
      expect(res.op).toBeNull();
    }
  });

  it('same-list swap still works (a1 after a2) and no slot is emitted; adjacent placement is a no-op', () => {
    const res = dndVm.prsDndResolveDrop({ state: LIST_STATE(), sourceId: 'a1', targetId: 'a2', placement: 'after', moving: listA, target: listA, members: ['a1', 'a2', 'b1', 'b2'] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.noop).toBe(false);
      expect(res.op).toEqual({ op: 'moveElement', elementId: 'a1', afterId: 'a2' });
      expect(res.crossSlot).toBe(false);
      expect(res.slot).toBe('left');
    }
    const noop = dndVm.prsDndResolveDrop({ state: LIST_STATE(), sourceId: 'a1', targetId: 'a2', placement: 'before', moving: listA, target: listA, members: ['a1', 'a2', 'b1', 'b2'] });
    expect(noop.ok && noop.noop === true && noop.op === null).toBe(true);
  });

  it('li dropped over a non-li element in another slot: cross-list (a list item can never change slot)', () => {
    const res = forbidden(
      dndVm.prsDndResolveDrop({
        state: stateOf('bullets'),
        sourceId: 'b1',
        targetId: 'title',
        placement: 'after',
        moving: li(),
        target: top('title'),
        members: BULLETS,
      }),
    );
    expect(res.reason).toBe('cross-list');
    expect(res.noticeKey).toBe('dndCrossListDisabled');
  });

  it('li over a non-li element in the same slot (synthetic): li-target, no slot change', () => {
    const base = stateOf('two-col-two-lists');
    const extra = { id: 'p-left', kind: 'text', tag: 'p', slot: 'left', sourceRange: { start: 0, end: 1 } };
    const state: DndState = { ...base, elements: [...base.elements, extra] };
    const res = forbidden(
      dndVm.prsDndResolveDrop({
        state,
        sourceId: 'a1',
        targetId: 'p-left',
        placement: 'after',
        moving: listA,
        target: top('left'),
        members: ['a1', 'a2', 'b1', 'b2'],
      }),
    );
    expect(res.reason).toBe('li-target');
  });

  it('nested list item (listTopLevel=false) is refused as nested', () => {
    const res = forbidden(
      dndVm.prsDndResolveDrop({
        state: LIST_STATE(),
        sourceId: 'a1',
        targetId: 'b1',
        placement: 'before',
        moving: { ...listA, listTopLevel: false },
        target: listB,
        members: ['a1', 'a2', 'b1', 'b2'],
      }),
    );
    expect(res.reason).toBe('nested');
    expect(res.noticeKey).toBe('dndNestedDisabled');
  });
});

/* -------------------------------------------------------------------------- */
/* empty-slot / own-slot append (no anchor)                                   */
/* -------------------------------------------------------------------------- */

describe('resolver — append without an anchor (empty slot / own slot tail)', () => {
  it('targetId=null + targetSlot=right: op {elementId, slot} (no anchor) for a declared multiple slot', () => {
    const res = resolveTwoCol('l2', null, 'after', 'left', 'right');
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.noop).toBe(false);
    expect(res.op).toEqual({ op: 'moveElement', elementId: 'l2', slot: 'right' });
    expect(res.placement).toBeNull();
    expect(res.anchorId).toBeNull();
    expect(res.beforeId).toBeNull();
    expect(res.afterId).toBeNull();
    expect(res.crossSlot).toBe(true);
  });

  it('targetId=null + own slot: appends to the tail; a no-op when already last, no slot property otherwise', () => {
    const noop = resolveTwoCol('l2', null, 'after', 'left', 'left');
    expect(noop.ok && noop.noop === true && noop.op === null).toBe(true);
    // lh is not last in left ([left, lh, l1, l2]) → moving it to the tail is a real op without a slot.
    const move = resolveTwoCol('lh', null, 'after', 'left', 'left');
    expect(move.ok).toBe(true);
    if (move.ok) {
      expect(move.noop).toBe(false);
      expect(move.crossSlot).toBe(false);
      expect(move.op).toEqual({ op: 'moveElement', elementId: 'lh' });
      expect(move.op !== null && Object.prototype.hasOwnProperty.call(move.op, 'slot')).toBe(false);
    }
  });

  it('empty-slot branch prechecks: unknown slot, non-multiple target, kind mismatch, required-last', () => {
    const unknown = forbidden(resolveTwoCol('l2', null, 'after', 'left', 'nope'));
    expect(unknown.reason).toBe('unknown-slot');
    const single = forbidden(resolveTwoCol('lh', null, 'after', 'left', 'title'));
    expect(single.reason).toBe('non-multiple');
    expect(single.noticeKey).toBe('dndSlotSingle');
    const kind = forbidden(resolveTwoCol('l2', null, 'after', 'left', 'title'));
    expect(kind.reason).toBe('kind');
    // title is the sole member of the required title slot: even appending into left (multiple, heading) is required-last.
    const required = forbidden(resolveTwoCol('title', null, 'after', 'title', 'left'));
    expect(required.reason).toBe('required-last');
    expect(required.noticeKey).toBe('dndRequiredLast');
    // No target at all (neither targetId nor targetSlot) → silent no-target.
    const none = forbidden(resolveTwoCol('l2', null, 'after', 'left', null));
    expect(none.reason).toBe('no-target');
    expect(none.noticeKey).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b M5/m2 — overlay sizes in screen px + ghost clamped into the canvas    */
/* -------------------------------------------------------------------------- */

describe('T4.7b M5/m2: DnD overlay metrics (screen px) and prsDndClampGhost', () => {
  it('insertion line / ghost border are ≥ 2 screen px and the label font ≥ 12 screen px at 0.25/0.5/1/2', () => {
    for (const scale of [0.25, 0.5, 1, 2]) {
      const m = dndVm.prsDndOverlayMetrics(scale);
      expect(m.scale).toBe(scale);
      expect(m.inv).toBeCloseTo(1 / scale, 10);
      expect(m.line * scale).toBeGreaterThanOrEqual(2 - 1e-9);
      expect(m.ghostBorder * scale).toBeGreaterThanOrEqual(2 - 1e-9);
      expect(m.font * scale).toBeGreaterThanOrEqual(12 - 1e-9);
      // 1/scale compensation in canvas px; borders are rounded UP to whole CSS px
      // (Chromium lays borders out in whole px), fonts keep the exact 12/scale size.
      expect(m.line).toBe(Math.ceil(3 / scale));
      expect(m.ghostBorder).toBe(Math.ceil(2 / scale));
      expect(m.font).toBeCloseTo(12 / scale, 1);
    }
    // real page scale 0.35: line 9 canvas px = 3.15 screen px (8.57 rounded up),
    // ghost border 6 canvas px = 2.1 screen px.
    const at035 = dndVm.prsDndOverlayMetrics(0.35);
    expect(at035.line).toBe(9);
    expect(at035.line * 0.35).toBeGreaterThanOrEqual(3);
    expect(at035.ghostBorder).toBe(6);
    expect(at035.ghostBorder * 0.35).toBeGreaterThanOrEqual(2);
    // invalid scales degrade to 1, never NaN
    expect(dndVm.prsDndOverlayMetrics(0).line).toBe(3);
  });

  it('prsDndClampGhost keeps the whole ghost inside 1920×1080 (left/top ≥ 0, right ≤ 1920, bottom ≤ 1080)', () => {
    const cases = [
      { left: -50, top: -30, width: 300, height: 80 },
      { left: 1900, top: 500, width: 300, height: 80 },
      { left: 100, top: 1050, width: 300, height: 80 },
      { left: 500, top: 400, width: 300, height: 80 },
      { left: 100, top: 100, width: 5000, height: 5000 },
      { left: 1800, top: 1000, width: 400, height: 400 },
    ];
    for (const item of cases) {
      const out = dndVm.prsDndClampGhost(item);
      expect(out.left, JSON.stringify(item)).toBeGreaterThanOrEqual(0);
      expect(out.top, JSON.stringify(item)).toBeGreaterThanOrEqual(0);
      expect(out.width, JSON.stringify(item)).toBeLessThanOrEqual(1920);
      expect(out.height, JSON.stringify(item)).toBeLessThanOrEqual(1080);
      expect(out.left + out.width, JSON.stringify(item)).toBeLessThanOrEqual(1920);
      expect(out.top + out.height, JSON.stringify(item)).toBeLessThanOrEqual(1080);
    }
    // an in-canvas ghost is unchanged (fractional px kept to 0.01)
    expect(dndVm.prsDndClampGhost({ left: 500, top: 400, width: 300, height: 80 })).toEqual({ left: 500, top: 400, width: 300, height: 80 });
    // beyond the right/bottom edge → pinned to the edge; oversized ghost clamped to the canvas
    expect(dndVm.prsDndClampGhost({ left: 1900, top: 1050, width: 300, height: 80 })).toEqual({ left: 1620, top: 1000, width: 300, height: 80 });
    expect(dndVm.prsDndClampGhost({ left: 100, top: 100, width: 5000, height: 5000 })).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });
    // non-finite numbers never leak NaN into the style
    expect(dndVm.prsDndClampGhost({ left: Number.NaN, top: Number.POSITIVE_INFINITY, width: 100, height: 50 })).toEqual({ left: 0, top: 0, width: 100, height: 50 });
  });
});
