/*
 * T4.3 DnD — pure target resolution and drop precheck (no DOM, no React).
 *
 * The drag layer (drag.js) does hit-testing and DOM measurement, then calls
 * `prsDndResolveDrop` with a `getState()` snapshot plus small DOM-derived
 * descriptors (`moving` / `target`: top-level flag, list identity for `<li>`).
 * Keeping the rules here makes them testable in a DOM-less VM.
 *
 * Model (ADR-04 §1, core `moveElement`):
 *   - order = physical source order; a reorder is `{op:'moveElement', elementId,
 *     beforeId|afterId}` inside the target slot; a cross-slot move adds
 *     `slot: targetSlot`; an append into an empty/own slot has no anchor.
 *   - only top-level elements and top-level-list `<li>` items can move; list
 *     containers (`ul`/`ol`), nested elements, `steps`/fragment elements and
 *     `free` slides are refused with a user-facing notice key.
 *   - before showing an indicator the client prechecks `layoutInfo`
 *     (slot exists, kinds, multiple, required-last), list identity, no-op and
 *     compact-HTML block rules; the host stays the source of truth (E016/E017/
 *     E019/E409 are still handled as normal errors by the workbench).
 */

/* Distance in CSS px the pointer must travel before a press becomes a drag. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by dnd/drag.js (shared factory scope)
const PRS_DND_THRESHOLD_PX = 4;

/*
 * T4.7b M5/m2 — DnD overlay sizes are defined in SCREEN px and converted to
 * canvas px through 1 / scale (`prsDndOverlayMetrics`): the overlay lives inside
 * `transform: scale()`, so raw canvas-px lines/ghost borders would be < 1 screen
 * px at the real page scale (≈0.35–0.43). Minimums: insertion line and ghost
 * border ≥ 2 screen px, ghost label font ≥ 12 screen px.
 */
const PRS_DND_LINE_PX = 3;
const PRS_DND_GHOST_BORDER_PX = 2;
const PRS_DND_LABEL_FONT_PX = 12;
const PRS_DND_CANVAS_W = 1920;
const PRS_DND_CANVAS_H = 1080;

function prsDndRound2(value) {
  return Math.round(value * 100) / 100;
}

/** Canvas-px metrics of the DnD overlay for a canvas scale (screenPx / scale). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by dnd/drag.js (shared factory scope)
function prsDndOverlayMetrics(scale) {
  const raw = typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : 1;
  const s = Math.max(0.05, Math.min(raw, 20));
  const inv = 1 / s;
  return {
    scale: s,
    inv: inv,
    // Chromium lays borders out in whole CSS px: round UP so border × scale
    // never drops below the 2-screen-px minimum (2/0.35 = 5.71 → 6 canvas px).
    line: Math.ceil(PRS_DND_LINE_PX * inv),
    ghostBorder: Math.ceil(PRS_DND_GHOST_BORDER_PX * inv),
    font: prsDndRound2(PRS_DND_LABEL_FONT_PX * inv),
    radius: prsDndRound2(4 * inv),
  };
}

/**
 * T4.7b m2 — clamps the drag ghost (canvas px) into the 1920×1080 canvas: the
 * size never exceeds the canvas and left/top keep the whole ghost visible.
 * Non-finite/negative inputs collapse to 0; coordinates are rounded to 0.01 px.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by dnd/drag.js (shared factory scope)
function prsDndClampGhost(input) {
  const src = input && typeof input === 'object' ? input : {};
  const num = function (value, fallback) {
    return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  };
  const width = Math.max(0, Math.min(num(src.width, 0), PRS_DND_CANVAS_W));
  const height = Math.max(0, Math.min(num(src.height, 0), PRS_DND_CANVAS_H));
  const left = Math.max(0, Math.min(num(src.left, 0), PRS_DND_CANVAS_W - width));
  const top = Math.max(0, Math.min(num(src.top, 0), PRS_DND_CANVAS_H - height));
  return {
    left: prsDndRound2(left),
    top: prsDndRound2(top),
    width: prsDndRound2(width),
    height: prsDndRound2(height),
  };
}

/* User-facing notice keys (extraDict in dnd/index.js; dndStepsDisabled is T4.1 DICT). */
const PRS_DND_NOTICE_KEYS = {
  'container-list': 'dndListContainer',
  nested: 'dndNestedDisabled',
  steps: 'dndStepsDisabled',
  'compact-html': 'dndCompactHtml',
  'cross-list': 'dndCrossListDisabled',
  kind: 'dndSlotKind',
  'non-multiple': 'dndSlotSingle',
  'required-last': 'dndRequiredLast',
  'no-layout': 'dndDropForbidden',
  'no-source-slot': 'dndDropForbidden',
  'no-slot': 'dndDropForbidden',
  'unknown-slot': 'dndDropForbidden',
  'nested-target': 'dndDropForbidden',
  'li-target': 'dndDropForbidden',
  'target-container': 'dndDropForbidden',
  'target-not-member': 'dndDropForbidden',
};

/**
 * Refusal result. `noticeKey` is the extraDict/DICT key shown on drop (or at
 * drag start for source-only refusals); `null` means "silent" (self/no-op/free/
 * stale target/missing element).
 */
function prsDndForbidden(reason, noticeKey) {
  let key = null;
  if (arguments.length >= 2) key = typeof noticeKey === 'string' ? noticeKey : null;
  else if (Object.prototype.hasOwnProperty.call(PRS_DND_NOTICE_KEYS, reason)) key = PRS_DND_NOTICE_KEYS[reason];
  return { ok: false, reason: reason, noticeKey: key, op: null, noop: false };
}

function prsDndLineStart(source, offset) {
  if (offset <= 0) return 0;
  return source.lastIndexOf('\n', offset - 1) + 1;
}

/**
 * Client-side approximation of core `blockOpConflict` (ADR-04 §1 / E017):
 * the element must be the first non-blank token on its line and no
 * non-whitespace token may follow it on the same line. `sourceRange.end` of an
 * unclosed element can include trailing trivia, so trailing whitespace is
 * trimmed before looking for the next token (core `elementEnd` does the same).
 *
 * @returns {{ok:boolean, reason?:string}}
 */
function prsDndCheckBlock(source, range) {
  if (typeof source !== 'string' || !range || typeof range.start !== 'number' || typeof range.end !== 'number') {
    return { ok: false, reason: 'invalid-range' };
  }
  const start = Math.max(0, Math.min(source.length, Math.floor(range.start)));
  let end = Math.max(start, Math.min(source.length, Math.floor(range.end)));
  const lineStart = prsDndLineStart(source, start);
  for (let i = lineStart; i < start; i += 1) {
    const ch = source[i];
    if (ch !== ' ' && ch !== '\t') return { ok: false, reason: 'not-first-on-line' };
  }
  while (end > start && /\s/.test(source[end - 1])) end -= 1;
  let next = end;
  while (next < source.length && /\s/.test(source[next])) next += 1;
  if (next >= source.length) return { ok: true };
  const endLine = prsDndLineStart(source, Math.max(start, end - 1));
  const nextLine = prsDndLineStart(source, next);
  if (nextLine === endLine) return { ok: false, reason: 'same-line-after' };
  return { ok: true };
}

/**
 * Picks the main axis of a set of member rectangles (DOM `getBoundingClientRect`
 * shape: left/top/right/bottom). Vertical lists/columns are the default; a row
 * of items whose centres spread horizontally more than vertically is 'x'.
 * Overlapping rects (multiple top-level elements in one two-col slot share the
 * slot rectangle) fall back to 'y'.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by dnd/drag.js (shared factory scope)
function prsDndChooseAxis(rects) {
  if (!Array.isArray(rects) || rects.length < 2) return 'y';
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (let i = 0; i < rects.length; i += 1) {
    const r = rects[i];
    if (!r || typeof r !== 'object') continue;
    if (![r.left, r.right, r.top, r.bottom].every(Number.isFinite)) continue;
    const cx = (r.left + r.right) / 2;
    const cy = (r.top + r.bottom) / 2;
    if (cx < minX) minX = cx;
    if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy;
    if (cy > maxY) maxY = cy;
    count += 1;
  }
  if (count < 2) return 'y';
  const spreadX = maxX - minX;
  const spreadY = maxY - minY;
  return spreadX > 1 && spreadX > spreadY ? 'x' : 'y';
}

/**
 * "before" when the pointer is closer to the start of the target box on the
 * main axis, "after" otherwise (ties go to after). `point` is `{x, y}` in
 * viewport/CSS px (clientX/clientY); `rect` is `getBoundingClientRect()`.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by dnd/drag.js (shared factory scope)
function prsDndPlacementAt(point, rect, axis) {
  if (!point || !rect) return 'after';
  const horizontal = axis === 'x';
  const pos = horizontal ? point.x : point.y;
  const lo = horizontal ? rect.left : rect.top;
  const hi = horizontal ? rect.right : rect.bottom;
  if (typeof pos !== 'number' || typeof lo !== 'number' || typeof hi !== 'number') return 'after';
  return pos < (lo + hi) / 2 ? 'before' : 'after';
}

function prsDndRangeInside(inner, outer) {
  if (!inner || !outer) return false;
  return inner.start >= outer.start && inner.end <= outer.end;
}

/**
 * Members of a slot in source order (mirror of core `slotElements`):
 *   - container model: all tagged elements are `ul`/`ol` → their `<li>` items
 *     (a `bullets` slot yields its list items, an empty list yields []);
 *   - flat model: the tagged top-level elements themselves (two-col `left/right`).
 */
function prsDndSlotElements(state, slotId) {
  const elements = state && Array.isArray(state.elements) ? state.elements : [];
  if (typeof slotId !== 'string' || slotId === '') return [];
  const tagged = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (el && typeof el === 'object' && el.slot === slotId) tagged.push(el);
  }
  if (tagged.length === 0) return [];
  let allLists = true;
  for (let i = 0; i < tagged.length; i += 1) {
    if (tagged[i].tag !== 'ul' && tagged[i].tag !== 'ol') allLists = false;
  }
  if (!allLists) return tagged;
  const items = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (!el || el.tag !== 'li' || !el.sourceRange) continue;
    for (let j = 0; j < tagged.length; j += 1) {
      if (tagged[j].sourceRange && prsDndRangeInside(el.sourceRange, tagged[j].sourceRange)) {
        items.push(el);
        break;
      }
    }
  }
  return items;
}

/**
 * Ordered `<li>` items of one list. `listId` (the list's data-id) is exact; a
 * source-range fallback finds the nearest enclosing tagged list when the list
 * has no data-id (identity itself is compared by the DOM list key in the
 * drag layer, not by this helper).
 */
function prsDndListItems(state, listId, moving) {
  const elements = state && Array.isArray(state.elements) ? state.elements : [];
  let listEl = null;
  if (typeof listId === 'string' && listId !== '') {
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i];
      if (el && el.id === listId && (el.tag === 'ul' || el.tag === 'ol') && el.sourceRange) {
        listEl = el;
        break;
      }
    }
  }
  if (listEl === null && moving && moving.sourceRange) {
    for (let i = 0; i < elements.length; i += 1) {
      const el = elements[i];
      if (!el || (el.tag !== 'ul' && el.tag !== 'ol') || !el.sourceRange) continue;
      if (!prsDndRangeInside(moving.sourceRange, el.sourceRange)) continue;
      if (listEl === null || el.sourceRange.end - el.sourceRange.start < listEl.sourceRange.end - listEl.sourceRange.start) listEl = el;
    }
  }
  if (listEl === null) return [];
  const out = [];
  for (let i = 0; i < elements.length; i += 1) {
    const el = elements[i];
    if (el && el.tag === 'li' && el.sourceRange && prsDndRangeInside(el.sourceRange, listEl.sourceRange)) out.push(el);
  }
  return out;
}

/**
 * Source-only checks shared by the drag layer (at the drag threshold — so the
 * user gets one notice instead of an indicator) and the drop resolver.
 *
 * @param {object} state `surface.getState()` snapshot.
 * @param {string} sourceId `data-id` of the pressed element.
 * @param {object} moving DOM-derived descriptor:
 *   `{topLevel, slot?, listKey?, listSlot?, listTag?, listId?, listTopLevel?}`.
 */
function prsDndValidateSource(state, sourceId, movingInfo) {
  const st = state && typeof state === 'object' ? state : {};
  const layout = typeof st.layout === 'string' ? st.layout : '';
  if (layout === 'free') return prsDndForbidden('free', null);
  const elements = Array.isArray(st.elements) ? st.elements : [];
  const id = typeof sourceId === 'string' ? sourceId : '';
  let moving = null;
  if (id !== '') {
    for (let i = 0; i < elements.length; i += 1) {
      if (elements[i] && elements[i].id === id) {
        moving = elements[i];
        break;
      }
    }
  }
  if (moving === null) return prsDndForbidden('missing-source', null);
  if (moving.tag === 'ul' || moving.tag === 'ol') return prsDndForbidden('container-list');
  if (moving.fragment !== undefined) return prsDndForbidden('steps');
  const info = st.layoutInfo && typeof st.layoutInfo === 'object' ? st.layoutInfo : null;
  if (layout === 'steps') return prsDndForbidden('steps');
  if (info !== null && (info.id === 'steps' || (info.constraints && info.constraints.fragmentPerStep === true))) return prsDndForbidden('steps');
  if (info === null || !Array.isArray(info.slots)) return prsDndForbidden('no-layout');
  const desc = movingInfo && typeof movingInfo === 'object' ? movingInfo : {};
  const isLi = moving.tag === 'li';
  let currentSlot = '';
  if (isLi) {
    const listSlot = typeof desc.listSlot === 'string' ? desc.listSlot : '';
    const listTopLevel = desc.listTopLevel === undefined ? listSlot !== '' : desc.listTopLevel === true;
    if (!listTopLevel) return prsDndForbidden('nested');
    currentSlot = listSlot;
  } else {
    const topLevel = desc.topLevel === undefined ? typeof moving.slot === 'string' && moving.slot !== '' : desc.topLevel === true;
    if (!topLevel) return prsDndForbidden('nested');
    currentSlot = typeof moving.slot === 'string' && moving.slot !== '' ? moving.slot : typeof desc.slot === 'string' ? desc.slot : '';
  }
  if (currentSlot === '') return prsDndForbidden('no-source-slot');
  if (typeof st.source === 'string' && st.source !== '' && moving.sourceRange) {
    const block = prsDndCheckBlock(st.source, moving.sourceRange);
    if (!block.ok) return prsDndForbidden('compact-html');
  }
  return { ok: true, moving: moving, isLi: isLi, currentSlot: currentSlot, noticeKey: null, op: null, noop: false };
}

function prsDndSlotDef(layoutInfo, slotId) {
  const slots = layoutInfo && Array.isArray(layoutInfo.slots) ? layoutInfo.slots : [];
  for (let i = 0; i < slots.length; i += 1) {
    if (slots[i] && slots[i].id === slotId) return slots[i];
  }
  return null;
}

/**
 * Resolves one drop candidate.
 *
 * Input: `{state, sourceId, targetId, placement: 'before'|'after', moving,
 * target?, members?, targetSlot?}`.
 *   - `targetId === null` with `targetSlot`: append into that slot without an
 *     anchor (empty/own slot; `moveElement {elementId, slot?}`).
 *   - `members`: optional ordered ids of the target list/slot in the DOM (used
 *     for no-op adjacency); when omitted the order is derived from `elements`.
 *
 * Returns either `{ok:true, noop, op, elementId, slot, currentSlot, crossSlot,
 * placement, anchorId, beforeId, afterId}` (`op` is null for a no-op) or
 * `{ok:false, reason, noticeKey, op:null}`. `self`/`descendant`/no-op/free are
 * silent (`noticeKey:null`); actionable refusals carry a notice key.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by dnd/drag.js (shared factory scope)
function prsDndResolveDrop(input) {
  const inp = input && typeof input === 'object' ? input : {};
  const state = inp.state && typeof inp.state === 'object' ? inp.state : {};
  const sourceId = typeof inp.sourceId === 'string' ? inp.sourceId : '';
  const movingInfo = inp.moving && typeof inp.moving === 'object' ? inp.moving : {};
  const targetInfo = inp.target && typeof inp.target === 'object' ? inp.target : {};
  const src = prsDndValidateSource(state, sourceId, movingInfo);
  if (!src.ok) return src;
  const moving = src.moving;
  const currentSlot = src.currentSlot;
  const info = state.layoutInfo;
  const elements = Array.isArray(state.elements) ? state.elements : [];
  const targetId = inp.targetId == null || inp.targetId === '' ? null : String(inp.targetId);
  const targetSlotInput = typeof inp.targetSlot === 'string' && inp.targetSlot !== '' ? inp.targetSlot : null;
  const placement = inp.placement === 'before' ? 'before' : 'after';
  const sourceDef = prsDndSlotDef(info, currentSlot);
  const sourceMembers = prsDndSlotElements(state, currentSlot);

  function sourceWouldEmpty() {
    for (let i = 0; i < sourceMembers.length; i += 1) {
      if (sourceMembers[i].id !== sourceId) return false;
    }
    return true;
  }

  /* ---- append without an anchor (empty slot / own slot tail) ----------- */
  if (targetId === null) {
    if (targetSlotInput === null) return prsDndForbidden('no-target', null);
    const targetSlot = targetSlotInput;
    const tSlot = prsDndSlotDef(info, targetSlot);
    if (tSlot === null) return prsDndForbidden('unknown-slot');
    const cross = targetSlot !== currentSlot;
    if (src.isLi && cross) return prsDndForbidden('cross-list');
    if (!src.isLi && (!Array.isArray(tSlot.kinds) || tSlot.kinds.indexOf(moving.kind) === -1)) return prsDndForbidden('kind');
    if (cross && tSlot.multiple !== true) return prsDndForbidden('non-multiple');
    if (cross && sourceDef && sourceDef.required === true && sourceWouldEmpty()) return prsDndForbidden('required-last');
    const targetMembers = src.isLi ? prsDndListItems(state, movingInfo.listId, moving) : prsDndSlotElements(state, targetSlot);
    const last = targetMembers.length > 0 ? targetMembers[targetMembers.length - 1] : null;
    const noop = last !== null && last.id === sourceId;
    const op = noop ? null : Object.assign({ op: 'moveElement', elementId: sourceId }, cross ? { slot: targetSlot } : {});
    return {
      ok: true,
      noop: noop,
      op: op,
      elementId: sourceId,
      slot: targetSlot,
      currentSlot: currentSlot,
      crossSlot: cross,
      placement: null,
      anchorId: null,
      beforeId: null,
      afterId: null,
      noticeKey: null,
    };
  }

  /* ---- anchor-based drop ----------------------------------------------- */
  let target = null;
  for (let i = 0; i < elements.length; i += 1) {
    if (elements[i] && elements[i].id === targetId) {
      target = elements[i];
      break;
    }
  }
  if (target === null) return prsDndForbidden('target-missing', null);
  if (targetId === sourceId) return prsDndForbidden('self', null);
  if (target.sourceRange && moving.sourceRange && prsDndRangeInside(target.sourceRange, moving.sourceRange)) {
    return prsDndForbidden('descendant', null);
  }
  if (targetInfo.descendantOfSource === true) return prsDndForbidden('descendant', null);

  const targetIsLi = target.tag === 'li';
  let targetSlot = '';
  if (targetIsLi) {
    targetSlot = typeof targetInfo.listSlot === 'string' ? targetInfo.listSlot : '';
    if (targetSlot === '') return prsDndForbidden('no-slot');
    const listTopLevel = targetInfo.listTopLevel === undefined ? true : targetInfo.listTopLevel === true;
    if (!listTopLevel) return prsDndForbidden('nested-target');
  } else {
    const topLevel = targetInfo.topLevel === undefined ? typeof target.slot === 'string' && target.slot !== '' : targetInfo.topLevel === true;
    if (!topLevel) return prsDndForbidden('nested-target');
    targetSlot = typeof target.slot === 'string' && target.slot !== '' ? target.slot : typeof targetInfo.slot === 'string' ? targetInfo.slot : '';
    if (targetSlot === '') return prsDndForbidden('no-slot');
  }
  const tSlot = prsDndSlotDef(info, targetSlot);
  if (tSlot === null) return prsDndForbidden('unknown-slot');
  const cross = targetSlot !== currentSlot;

  if (src.isLi) {
    if (!targetIsLi) return prsDndForbidden(cross ? 'cross-list' : 'li-target');
    const sameList =
      (movingInfo.listKey !== undefined && movingInfo.listKey !== null && targetInfo.listKey !== undefined && targetInfo.listKey !== null && movingInfo.listKey === targetInfo.listKey) ||
      (typeof movingInfo.listId === 'string' && movingInfo.listId !== '' && movingInfo.listId === targetInfo.listId);
    if (!sameList) return prsDndForbidden('cross-list');
    if (cross) return prsDndForbidden('cross-list');
  } else {
    if (!Array.isArray(tSlot.kinds) || tSlot.kinds.indexOf(moving.kind) === -1) return prsDndForbidden('kind');
    if (cross && tSlot.multiple !== true) return prsDndForbidden('non-multiple');
    if (targetIsLi) return prsDndForbidden('li-target');
    if (target.tag === 'ul' || target.tag === 'ol') return prsDndForbidden('target-container');
    const tagged = [];
    for (let i = 0; i < elements.length; i += 1) {
      if (elements[i] && elements[i].slot === targetSlot) tagged.push(elements[i]);
    }
    let allLists = tagged.length > 0;
    for (let i = 0; i < tagged.length; i += 1) {
      if (tagged[i].tag !== 'ul' && tagged[i].tag !== 'ol') allLists = false;
    }
    if (allLists && target.tag !== 'ul' && target.tag !== 'ol') return prsDndForbidden('target-not-member');
    let member = false;
    for (let i = 0; i < tagged.length; i += 1) {
      if (tagged[i].id === targetId) member = true;
    }
    if (!member) return prsDndForbidden('target-not-member');
  }

  if (cross && sourceDef && sourceDef.required === true && sourceWouldEmpty()) return prsDndForbidden('required-last');

  let members = [];
  if (Array.isArray(inp.members) && inp.members.length > 0) {
    members = inp.members.slice();
  } else if (src.isLi) {
    members = prsDndListItems(state, movingInfo.listId, moving).map(function (el) {
      return el.id;
    });
  } else {
    members = prsDndSlotElements(state, targetSlot).map(function (el) {
      return el.id;
    });
  }
  const mi = members.indexOf(sourceId);
  const ti = members.indexOf(targetId);
  if (mi !== -1 && ti !== -1) {
    if ((placement === 'before' && ti === mi + 1) || (placement === 'after' && ti === mi - 1)) {
      return {
        ok: true,
        noop: true,
        op: null,
        elementId: sourceId,
        slot: targetSlot,
        currentSlot: currentSlot,
        crossSlot: cross,
        placement: placement,
        anchorId: targetId,
        beforeId: placement === 'before' ? targetId : null,
        afterId: placement === 'after' ? targetId : null,
        reason: 'noop',
        noticeKey: null,
      };
    }
  }

  const op = { op: 'moveElement', elementId: sourceId };
  if (cross) op.slot = targetSlot;
  if (placement === 'before') op.beforeId = targetId;
  else op.afterId = targetId;
  return {
    ok: true,
    noop: false,
    op: op,
    elementId: sourceId,
    slot: targetSlot,
    currentSlot: currentSlot,
    crossSlot: cross,
    placement: placement,
    anchorId: targetId,
    beforeId: placement === 'before' ? targetId : null,
    afterId: placement === 'after' ? targetId : null,
    noticeKey: null,
  };
}
