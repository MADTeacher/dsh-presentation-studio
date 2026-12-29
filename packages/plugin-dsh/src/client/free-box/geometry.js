/* eslint-disable @typescript-eslint/no-unused-vars -- T4.4 pure geometry, shared factory scope and VM-tested (src/client/free-box/index.js is a separate file) */
/*
 * T4.4 — pure geometry for free-slide move/resize (`src/client/free-box/`).
 *
 * No DOM, no timers, no state: only canvas px (1920×1080), integers.
 * Loaded both in the shared client factory scope (before `index.js` in the same
 * `free-box/` fragment) and directly in the VM tests (`free-box-geometry.test.ts`).
 *
 * Contract (`prsFreeResolveBox`):
 *   input  {startBox, mode: 'move'|'resize', handle?: 'nw'|'n'|'ne'|'e'|'se'|'s'|'sw'|'w', dx, dy}
 *   output {box: {left, top, width, height}, guides: {vertical, horizontal}, guideX, guideY}
 *
 * All values are integer canvas px. `guideX`/`guideY` are the canvas coordinate
 * of the line to draw (0 / 960 / 1920 and 0 / 540 / 1080) or `null`; they are
 * extra to the required `guides` flags and let the UI place the guide precisely
 * (a flag alone cannot distinguish the left edge from the centre).
 *
 * Deterministic order for the axis that moves (ADR-04 §2, T4.4 §4):
 *   1. raw = start + delta (start is rounded to integer px first);
 *   2. grid: round(raw / 8) * 8;
 *   3. guides: if |raw − target| ≤ 8 (inclusive) → exact target (edge targets
 *      first: 0 / canvas size, then the centre 960 / 540). A grid value never
 *      wins over a guide that is in range;
 *   4. clamp into the canvas (clamping to an edge/corner target also sets the
 *      guide flag — the edge is aligned);
 *   5. the guide flag is set iff the final value equals one of the targets.
 * The threshold is measured from the RAW position, not from the grid value, so
 * the ±8 px window is not widened by grid rounding (8 px → guide, 9 px → grid).
 *
 * Move: width/height are rounded and clamped to the canvas; `left ∈ [0, 1920−w]`
 * and `top ∈ [0, 1080−h]` (identical targets for the left/right/centre).
 *
 * Resize: only the moving side(s) of the handle change; the opposite side stays
 * fixed (clamped into the canvas first). The moving edge snaps to the 8 px grid
 * (or to an edge / centre guide); the minimum size is 16 px on the axis being
 * resized (`PRS_FREE_MIN_SIZE`); when the fixed side is so close to the canvas
 * edge that 16 px cannot fit, the available size wins (never outside the
 * canvas). The axis that is not resized is preserved (clamped into the canvas).
 * Handles: `w`-family moves the left edge (targets: 0, centre), `e`-family the
 * right edge (targets: 1920, centre), `n`-family the top edge (targets: 0,
 * centre), `s`-family the bottom edge (targets: 1080, centre). A centre guide
 * is only a target when it is reachable with the fixed side and the min size.
 */

const PRS_FREE_CANVAS_WIDTH = 1920;
const PRS_FREE_CANVAS_HEIGHT = 1080;
const PRS_FREE_GRID = 8;
const PRS_FREE_GUIDE_THRESHOLD = 8;
const PRS_FREE_MIN_SIZE = 16;
const PRS_FREE_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/*
 * T4.7b M5 — overlay sizes are defined in SCREEN px and converted to canvas px
 * through 1 / scale (`prsFreeOverlayMetrics`). The overlay lives inside
 * `transform: scale()`; at the real page scale (≈0.35–0.43) raw canvas-px
 * handles would be ~7–9 screen px and hints ~7 screen px. Minimums:
 *   handle visual ≥ 14 screen px, handle hit area ≥ 24 screen px,
 *   guides/frames/lines ≥ 2 screen px, bar/hint font ≥ 12 screen px.
 * What is not a size minimum (grid, snap, min element size) stays in canvas px.
 */
const PRS_FREE_HANDLE_VISUAL_PX = 14;
const PRS_FREE_HANDLE_HIT_PX = 24;
const PRS_FREE_LINE_PX = 2;
const PRS_FREE_FONT_PX = 12;
const PRS_FREE_CHROME_PAD_Y_PX = 1;
const PRS_FREE_CHROME_PAD_X_PX = 8;
const PRS_FREE_CHROME_GAP_PX = 6;
const PRS_FREE_CHROME_RADIUS_PX = 6;
const PRS_FREE_CHROME_EDGE_PX = 1.5;
const PRS_FREE_RING_PX = 2;
const PRS_FREE_INV_SCALE_MIN = 0.05;
const PRS_FREE_INV_SCALE_MAX = 20;

/* Keyboard nudge/resize steps in canvas px (1 px, Shift = 8 px — T4.7b M11). */
const PRS_FREE_KEY_STEP = 1;
const PRS_FREE_KEY_STEP_SHIFT = 8;

/* Sub-pixel tolerance for "is the measured box outside the 1920×1080 canvas". */
const PRS_FREE_OUTSIDE_EPSILON = 0.5;

function prsFreeRound2(value) {
  return Math.round(value * 100) / 100;
}

/**
 * Canvas-px metrics of the free-box overlay for a canvas scale. Every returned
 * size is `screenPx / scale`, so `metric * scale` is the guaranteed screen size
 * at 0.25 / 0.5 / 1 / 2 and at any ResizeObserver scale in between. Invalid or
 * non-positive scales are treated as 1 (canvas px = screen px).
 */
function prsFreeOverlayMetrics(scale) {
  const raw = typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : 1;
  const s = prsFreeClamp(raw, PRS_FREE_INV_SCALE_MIN, PRS_FREE_INV_SCALE_MAX);
  const inv = 1 / s;
  return {
    scale: s,
    inv: inv,
    handleHit: prsFreeRound2(PRS_FREE_HANDLE_HIT_PX * inv),
    handleVisual: prsFreeRound2(PRS_FREE_HANDLE_VISUAL_PX * inv),
    // Borders are laid out in whole CSS px by Chromium — round line thickness
    // UP to the next canvas px so `border * scale` never drops below the
    // screen-px minimum (e.g. 2 / 0.35 = 5.71 → 6 canvas px = 2.1 screen px).
    handleRing: Math.ceil(PRS_FREE_RING_PX * inv),
    line: Math.ceil(PRS_FREE_LINE_PX * inv),
    font: prsFreeRound2(PRS_FREE_FONT_PX * inv),
    padY: prsFreeRound2(PRS_FREE_CHROME_PAD_Y_PX * inv),
    padX: prsFreeRound2(PRS_FREE_CHROME_PAD_X_PX * inv),
    gap: prsFreeRound2(PRS_FREE_CHROME_GAP_PX * inv),
    radius: prsFreeRound2(PRS_FREE_CHROME_RADIUS_PX * inv),
    edge: prsFreeRound2(PRS_FREE_CHROME_EDGE_PX * inv),
  };
}

/**
 * Keyboard nudge/resize (T4.7b M11): one arrow press moves the element or the
 * handle's edge(s) by exactly `dx`/`dy` canvas px (1 px, Shift = 8 px) — no
 * grid snap and no guides, unlike the pointer gesture. Clamped into the canvas;
 * resize keeps the opposite side fixed and honours the 16 px minimum size.
 *
 * @param {{box?: object, mode?: 'move'|'resize', handle?: string, dx?: number, dy?: number}} input
 * @returns {{left:number, top:number, width:number, height:number}}
 */
function prsFreeKeyboardBox(input) {
  const src = input && typeof input === 'object' ? input : {};
  const start = prsFreeStartBox(src.box);
  const dx = prsFreeToInt(src.dx);
  const dy = prsFreeToInt(src.dy);

  if (src.mode !== 'resize') {
    const width = prsFreeClamp(start.width, 0, PRS_FREE_CANVAS_WIDTH);
    const height = prsFreeClamp(start.height, 0, PRS_FREE_CANVAS_HEIGHT);
    return {
      left: prsFreeClamp(start.left + dx, 0, Math.max(0, PRS_FREE_CANVAS_WIDTH - width)),
      top: prsFreeClamp(start.top + dy, 0, Math.max(0, PRS_FREE_CANVAS_HEIGHT - height)),
      width: width,
      height: height,
    };
  }

  const handle = typeof src.handle === 'string' ? src.handle : '';
  const west = handle === 'w' || handle === 'nw' || handle === 'sw';
  const east = handle === 'e' || handle === 'ne' || handle === 'se';
  const north = handle === 'n' || handle === 'nw' || handle === 'ne';
  const south = handle === 's' || handle === 'sw' || handle === 'se';

  function axis(startPos, startSize, delta, canvas, moveStart, moveEnd) {
    const min = PRS_FREE_MIN_SIZE;
    if (moveStart) {
      const fixedEnd = prsFreeClamp(startPos + startSize, 0, canvas);
      const fit = Math.min(min, fixedEnd);
      const pos = prsFreeClamp(startPos + delta, 0, fixedEnd - fit);
      return { pos: pos, size: fixedEnd - pos };
    }
    if (moveEnd) {
      const fixedStart = prsFreeClamp(startPos, 0, canvas);
      const fit = Math.min(min, canvas - fixedStart);
      const edge = prsFreeClamp(startPos + startSize + delta, fixedStart + fit, canvas);
      return { pos: fixedStart, size: edge - fixedStart };
    }
    const size = prsFreeClamp(startSize, 0, canvas);
    return { pos: prsFreeClamp(startPos, 0, Math.max(0, canvas - size)), size: size };
  }

  const x = axis(start.left, start.width, west || east ? dx : 0, PRS_FREE_CANVAS_WIDTH, west, east);
  const y = axis(start.top, start.height, north || south ? dy : 0, PRS_FREE_CANVAS_HEIGHT, north, south);
  return { left: x.pos, top: y.pos, width: x.size, height: y.size };
}

/**
 * True when a measured box sticks out of the 1920×1080 canvas (L013): left/top
 * below 0 or right/bottom past the canvas edge (sub-pixel tolerance 0.5 px).
 */
function prsFreeBoxOutsideCanvas(box) {
  if (!box || typeof box !== 'object') return false;
  const left = Number(box.left);
  const top = Number(box.top);
  const width = Number(box.width);
  const height = Number(box.height);
  if (![left, top, width, height].every(Number.isFinite)) return false;
  const right = left + width;
  const bottom = top + height;
  return (
    left < -PRS_FREE_OUTSIDE_EPSILON ||
    top < -PRS_FREE_OUTSIDE_EPSILON ||
    right > PRS_FREE_CANVAS_WIDTH + PRS_FREE_OUTSIDE_EPSILON ||
    bottom > PRS_FREE_CANVAS_HEIGHT + PRS_FREE_OUTSIDE_EPSILON
  );
}

/** Finite number → rounded integer; anything else → 0 (never NaN in a patch). */
function prsFreeToInt(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function prsFreeClamp(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** Rounded start box (width/height are non-negative; not clamped to the canvas here). */
function prsFreeStartBox(box) {
  const src = box && typeof box === 'object' ? box : {};
  return {
    left: prsFreeToInt(src.left),
    top: prsFreeToInt(src.top),
    width: Math.max(0, prsFreeToInt(src.width)),
    height: Math.max(0, prsFreeToInt(src.height)),
  };
}

/** Result object shared by move and resize; `guideX`/`guideY` are `null` when there is no guide. */
function prsFreeResult(box, guideX, guideY) {
  return {
    box: { left: box.left, top: box.top, width: box.width, height: box.height },
    guides: { vertical: guideX !== null, horizontal: guideY !== null },
    guideX: guideX,
    guideY: guideY,
  };
}

/** Grid snap of one raw coordinate (ties round up, standard `Math.round`). */
function prsFreeGrid(raw) {
  return Math.round(raw / PRS_FREE_GRID) * PRS_FREE_GRID;
}

/**
 * Move along one axis: position `raw` of a `size`-long box on a `canvas`-long axis.
 * Returns `{value, guide}` where `guide` is the canvas line coordinate or null.
 */
function prsFreeMoveAxis(raw, size, canvas) {
  const max = Math.max(0, canvas - size);
  const targets = [
    { value: 0, guide: 0 },
    { value: max, guide: canvas },
    { value: Math.round(canvas / 2 - size / 2), guide: canvas / 2 },
  ];
  let value = prsFreeGrid(raw);
  let guide = null;
  for (let i = 0; i < targets.length; i += 1) {
    if (Math.abs(raw - targets[i].value) <= PRS_FREE_GUIDE_THRESHOLD) {
      value = targets[i].value;
      guide = targets[i].guide;
      break;
    }
  }
  const clamped = prsFreeClamp(value, 0, max);
  if (clamped !== value) {
    value = clamped;
    guide = null;
    for (let i = 0; i < targets.length; i += 1) {
      if (targets[i].value === value) {
        guide = targets[i].guide;
        break;
      }
    }
  }
  return { value: value, guide: guide };
}

/**
 * Resize along one axis. `moveStart` = the low edge moves (left/top handle),
 * otherwise the high edge moves (right/bottom handle). `pos` in the result is
 * the resulting left/top coordinate, `size` the resulting width/height, `edge`
 * the moving edge coordinate, `guide` the canvas line coordinate or null.
 */
function prsFreeResizeAxis(startPos, startSize, delta, canvas, moveStart) {
  const minSize = PRS_FREE_MIN_SIZE;
  const rawEdge = moveStart ? startPos + delta : startPos + startSize + delta;
  let edge;
  let pos;
  let size;
  let targets;
  let minEdge;
  let maxEdge;

  if (moveStart) {
    // Fixed right (or bottom) edge, clamped into the canvas; the moving low edge
    // may travel in [0, fixedEnd − minSize].
    const fixedEnd = prsFreeClamp(startPos + startSize, 0, canvas);
    const fit = Math.min(minSize, fixedEnd);
    minEdge = 0;
    maxEdge = fixedEnd - fit;
    targets = [
      { value: 0, guide: 0 },
      { value: canvas - fixedEnd, guide: canvas / 2 },
    ];
    targets = targets.filter(function (t) {
      return t.value >= minEdge && t.value <= maxEdge;
    });
    edge = prsFreeClamp(prsFreeGrid(rawEdge), minEdge, maxEdge);
    let guide = null;
    for (let i = 0; i < targets.length; i += 1) {
      if (Math.abs(rawEdge - targets[i].value) <= PRS_FREE_GUIDE_THRESHOLD) {
        edge = targets[i].value;
        guide = targets[i].guide;
        break;
      }
    }
    // A guide target is always inside [minEdge, maxEdge] (filtered above), so
    // clamping cannot move it away; still clamp defensively.
    edge = prsFreeClamp(edge, minEdge, maxEdge);
    if (guide === null) {
      for (let i = 0; i < targets.length; i += 1) {
        if (targets[i].value === edge) {
          guide = targets[i].guide;
          break;
        }
      }
    }
    pos = edge;
    size = fixedEnd - edge;
    return { pos: pos, size: size, edge: edge, guide: guide };
  }

  // Fixed left (or top) edge, clamped into the canvas; the moving high edge may
  // travel in [fixedStart + minSize, canvas].
  const fixedStart = prsFreeClamp(startPos, 0, canvas);
  const fit = Math.min(minSize, canvas - fixedStart);
  minEdge = fixedStart + fit;
  maxEdge = canvas;
  targets = [
    { value: canvas, guide: canvas },
    { value: canvas - fixedStart, guide: canvas / 2 },
  ];
  targets = targets.filter(function (t) {
    return t.value >= minEdge && t.value <= maxEdge;
  });
  edge = prsFreeClamp(prsFreeGrid(rawEdge), minEdge, maxEdge);
  let guide = null;
  for (let i = 0; i < targets.length; i += 1) {
    if (Math.abs(rawEdge - targets[i].value) <= PRS_FREE_GUIDE_THRESHOLD) {
      edge = targets[i].value;
      guide = targets[i].guide;
      break;
    }
  }
  edge = prsFreeClamp(edge, minEdge, maxEdge);
  if (guide === null) {
    for (let i = 0; i < targets.length; i += 1) {
      if (targets[i].value === edge) {
        guide = targets[i].guide;
        break;
      }
    }
  }
  pos = fixedStart;
  size = edge - fixedStart;
  return { pos: pos, size: size, edge: edge, guide: guide };
}

/** The axis that is not resized: integers, clamped into the canvas (width/height capped at canvas size). */
function prsFreePreserveAxis(startPos, startSize, canvas) {
  const size = prsFreeClamp(startSize, 0, canvas);
  const pos = prsFreeClamp(startPos, 0, Math.max(0, canvas - size));
  return { pos: pos, size: size, edge: pos + size, guide: null };
}

/**
 * Resolve a move/resize gesture into a clamped, snapped integer box + guides.
 * @param {{startBox?: object, mode?: string, handle?: string, dx?: number, dy?: number}} input
 */
function prsFreeResolveBox(input) {
  const src = input && typeof input === 'object' ? input : {};
  const start = prsFreeStartBox(src.startBox);
  const mode = src.mode === 'resize' ? 'resize' : 'move';
  const dx = Number.isFinite(src.dx) ? src.dx : 0;
  const dy = Number.isFinite(src.dy) ? src.dy : 0;

  if (mode === 'move') {
    const width = prsFreeClamp(start.width, 0, PRS_FREE_CANVAS_WIDTH);
    const height = prsFreeClamp(start.height, 0, PRS_FREE_CANVAS_HEIGHT);
    const x = prsFreeMoveAxis(start.left + dx, width, PRS_FREE_CANVAS_WIDTH);
    const y = prsFreeMoveAxis(start.top + dy, height, PRS_FREE_CANVAS_HEIGHT);
    return prsFreeResult(
      { left: x.value, top: y.value, width: width, height: height },
      x.guide,
      y.guide,
    );
  }

  const handle = typeof src.handle === 'string' ? src.handle : '';
  const west = handle === 'w' || handle === 'nw' || handle === 'sw';
  const east = handle === 'e' || handle === 'ne' || handle === 'se';
  const north = handle === 'n' || handle === 'nw' || handle === 'ne';
  const south = handle === 's' || handle === 'sw' || handle === 'se';

  if (!west && !east && !north && !south) {
    // Unknown/missing handle: no movement, but still a valid clamped integer box.
    const x = prsFreePreserveAxis(start.left, start.width, PRS_FREE_CANVAS_WIDTH);
    const y = prsFreePreserveAxis(start.top, start.height, PRS_FREE_CANVAS_HEIGHT);
    return prsFreeResult({ left: x.pos, top: y.pos, width: x.size, height: y.size }, null, null);
  }

  const x = west
    ? prsFreeResizeAxis(start.left, start.width, dx, PRS_FREE_CANVAS_WIDTH, true)
    : east
      ? prsFreeResizeAxis(start.left, start.width, dx, PRS_FREE_CANVAS_WIDTH, false)
      : prsFreePreserveAxis(start.left, start.width, PRS_FREE_CANVAS_WIDTH);
  const y = north
    ? prsFreeResizeAxis(start.top, start.height, dy, PRS_FREE_CANVAS_HEIGHT, true)
    : south
      ? prsFreeResizeAxis(start.top, start.height, dy, PRS_FREE_CANVAS_HEIGHT, false)
      : prsFreePreserveAxis(start.top, start.height, PRS_FREE_CANVAS_HEIGHT);

  return prsFreeResult(
    { left: x.pos, top: y.pos, width: x.size, height: y.size },
    x.guide,
    y.guide,
  );
}

/**
 * Canvas-px anchor of each of the 8 resize handles for a box:
 * `{nw, n, ne, e, se, s, sw, w}` → `{left, top}` (the handle is centred on it).
 *
 * T4.7b m7: an optional `inset` (canvas px, e.g. half the handle hit area)
 * clamps every anchor into `[inset, 1920 − inset] × [inset, 1080 − inset]`, so
 * handles of an element that sticks out of the canvas stay inside the visible
 * area and remain operable. Without `inset` the anchors are exactly the box
 * edges/corners (pure contract, T4.4).
 */
function prsFreeHandlePoints(box, inset) {
  const b = prsFreeStartBox(box);
  const right = b.left + b.width;
  const bottom = b.top + b.height;
  const midX = b.left + b.width / 2;
  const midY = b.top + b.height / 2;
  const pad = typeof inset === 'number' && Number.isFinite(inset) && inset > 0 ? inset : 0;
  const x = function (value) {
    return pad > 0 ? prsFreeClamp(value, pad, PRS_FREE_CANVAS_WIDTH - pad) : value;
  };
  const y = function (value) {
    return pad > 0 ? prsFreeClamp(value, pad, PRS_FREE_CANVAS_HEIGHT - pad) : value;
  };
  return {
    nw: { left: x(b.left), top: y(b.top) },
    n: { left: x(midX), top: y(b.top) },
    ne: { left: x(right), top: y(b.top) },
    e: { left: x(right), top: y(midY) },
    se: { left: x(right), top: y(bottom) },
    s: { left: x(midX), top: y(bottom) },
    sw: { left: x(b.left), top: y(bottom) },
    w: { left: x(b.left), top: y(midY) },
  };
}

/**
 * True when the element is a top-level addressable node of the slide: no other
 * addressable element's source range strictly contains it. Nested `data-id`
 * elements (e.g. `h3`/`p` inside a locked card) are therefore not resizable;
 * the canvas feature additionally checks `node.parentElement === slideEl` in
 * the live DOM. Pure so the VM tests can pin the rule.
 */
function prsFreeIsTopLevelElement(element, elements) {
  if (!element || typeof element !== 'object' || typeof element.id !== 'string' || element.id === '') return false;
  const range = element.sourceRange;
  if (!range || typeof range.start !== 'number' || typeof range.end !== 'number') return false;
  const list = Array.isArray(elements) ? elements : [];
  for (let i = 0; i < list.length; i += 1) {
    const other = list[i];
    if (!other || other === element || typeof other !== 'object' || other.id === element.id) continue;
    const otherRange = other.sourceRange;
    if (!otherRange || typeof otherRange.start !== 'number' || typeof otherRange.end !== 'number') continue;
    if (
      otherRange.start <= range.start &&
      otherRange.end >= range.end &&
      (otherRange.start < range.start || otherRange.end > range.end)
    ) {
      return false;
    }
  }
  return true;
}
