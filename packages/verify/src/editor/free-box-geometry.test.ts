/**
 * T4.4 — VM tests of the pure free-box geometry (`src/client/free-box/geometry.js`).
 *
 * No DOM, no factory scope, no host: the file is read from disk and evaluated in
 * a fresh `node:vm` context (the same plain-JS fragment the client build
 * concatenates). Every value is an integer canvas px on the 1920×1080 canvas.
 *
 * Pins the deterministic snap order from T4.4 §4 / ADR-04 §2:
 *   raw → 8 px grid → guides (edge 0 / canvas, then centre 960 / 540; inclusive
 *   ±8 px measured from RAW) → clamp into the canvas.
 * `guides` flags are true iff the final value is exactly on an edge/centre
 * target; a clamp to an edge counts as aligned. Resize: the opposite side is
 * fixed, the moving side snaps to the grid/guide, min 16 px on the resized axis,
 * and the non-resized axis is preserved (clamped into the canvas).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from './helpers';

const GEOMETRY_FILE = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'free-box', 'geometry.js');
const GEOMETRY_SOURCE = readFileSync(GEOMETRY_FILE, 'utf8');

interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface Resolved {
  box: Box;
  guides: { vertical: boolean; horizontal: boolean };
  guideX: number | null;
  guideY: number | null;
}

interface GeometryApi {
  prsFreeResolveBox(input: {
    startBox?: Partial<Box> | undefined;
    mode?: string | undefined;
    handle?: string | undefined;
    dx?: number | undefined;
    dy?: number | undefined;
  }): Resolved;
  prsFreeHandlePoints(box: Partial<Box>, inset?: number): Record<string, { left: number; top: number }>;
  prsFreeOverlayMetrics(scale: number): {
    scale: number;
    inv: number;
    handleHit: number;
    handleVisual: number;
    handleRing: number;
    line: number;
    font: number;
    padY: number;
    padX: number;
    gap: number;
    radius: number;
    edge: number;
  };
  prsFreeKeyboardBox(input: { box?: Partial<Box>; mode?: string; handle?: string; dx?: number; dy?: number }): Box;
  prsFreeBoxOutsideCanvas(box: Partial<Box> | null | undefined): boolean;
  prsFreeIsTopLevelElement(element: unknown, elements: unknown): boolean;
  PRS_FREE_GRID: number;
  PRS_FREE_GUIDE_THRESHOLD: number;
  PRS_FREE_MIN_SIZE: number;
  PRS_FREE_HANDLES: string[];
  PRS_FREE_CANVAS_WIDTH: number;
  PRS_FREE_CANVAS_HEIGHT: number;
}

function loadGeometry(): GeometryApi {
  const sandbox: Record<string, unknown> = {};
  const exportLine =
    'globalThis.__prsFreeGeometry = { prsFreeResolveBox, prsFreeHandlePoints, prsFreeOverlayMetrics, prsFreeKeyboardBox, prsFreeBoxOutsideCanvas, prsFreeIsTopLevelElement, ' +
    'PRS_FREE_GRID, PRS_FREE_GUIDE_THRESHOLD, PRS_FREE_MIN_SIZE, PRS_FREE_HANDLES, PRS_FREE_CANVAS_WIDTH, PRS_FREE_CANVAS_HEIGHT };';
  runInNewContext(`${GEOMETRY_SOURCE}\n${exportLine}\n`, sandbox);
  return sandbox['__prsFreeGeometry'] as GeometryApi;
}

const geo = loadGeometry();
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
type Handle = (typeof HANDLES)[number];

function move(startBox: Partial<Box>, dx: number, dy: number): Resolved {
  return geo.prsFreeResolveBox({ startBox, mode: 'move', dx, dy });
}

function resize(startBox: Partial<Box>, handle: string, dx: number, dy: number): Resolved {
  return geo.prsFreeResolveBox({ startBox, mode: 'resize', handle, dx, dy });
}

/** Every returned box is four integer values; widths/heights are non-negative. */
function expectIntegerBox(resolved: Resolved): void {
  for (const key of ['left', 'top', 'width', 'height'] as const) {
    expect(Number.isInteger(resolved.box[key]), `${key}=${String(resolved.box[key])} must be an integer`).toBe(true);
  }
  expect(resolved.box.width).toBeGreaterThanOrEqual(0);
  expect(resolved.box.height).toBeGreaterThanOrEqual(0);
  expect(resolved.guides.vertical).toBe(resolved.guideX !== null);
  expect(resolved.guides.horizontal).toBe(resolved.guideY !== null);
}

describe('free-box geometry constants (T4.4)', () => {
  it('exposes the 8 handles, canvas 1920×1080, 8 px grid, 8 px guide threshold and the 16 px min size', () => {
    expect(geo.PRS_FREE_HANDLES).toEqual([...HANDLES]);
    expect(geo.PRS_FREE_CANVAS_WIDTH).toBe(1920);
    expect(geo.PRS_FREE_CANVAS_HEIGHT).toBe(1080);
    expect(geo.PRS_FREE_GRID).toBe(8);
    expect(geo.PRS_FREE_GUIDE_THRESHOLD).toBe(8);
    expect(geo.PRS_FREE_MIN_SIZE).toBe(16);
  });
});

describe('free-box move: 8 px grid + canvas guides + clamp', () => {
  it('snaps left/top to the 8 px grid, keeps rounded width/height and returns integers', () => {
    const resolved = move({ left: 100, top: 100, width: 200, height: 100 }, 21, 13);
    expect(resolved.box).toEqual({ left: 120, top: 112, width: 200, height: 100 });
    expect(resolved.guides).toEqual({ vertical: false, horizontal: false });
    expect(resolved.guideX).toBeNull();
    expect(resolved.guideY).toBeNull();
    expectIntegerBox(resolved);
  });

  it('rounds fractional start boxes and fractional deltas to integer canvas px', () => {
    const resolved = move({ left: 10.4, top: 20.6, width: 100.5, height: 50.4 }, 20, 20);
    // start → {10, 21, 101, 50}; raw left 30 → 32, raw top 41 → 40.
    expect(resolved.box).toEqual({ left: 32, top: 40, width: 101, height: 50 });
    expect(resolved.guides).toEqual({ vertical: false, horizontal: false });
    expectIntegerBox(resolved);
  });

  it('snaps to the centre guides 960/540 at exactly ±8 px (measured from RAW) and leaves the grid at 9 px', () => {
    // startBox is already centred: left 760 + 400/2 = 960; top 490 + 100/2 = 540.
    const centred = move({ left: 760, top: 490, width: 400, height: 100 }, 0, 0);
    expect(centred.box).toEqual({ left: 760, top: 490, width: 400, height: 100 });
    expect(centred.guides).toEqual({ vertical: true, horizontal: true });
    expect(centred.guideX).toBe(960);
    expect(centred.guideY).toBe(540);

    // +8: raw 768 / 482 → exact centre targets (760 / 490), not the grid values 768 / 480.
    const plus8 = move({ left: 760, top: 490, width: 400, height: 100 }, 8, -8);
    expect(plus8.box).toEqual({ left: 760, top: 490, width: 400, height: 100 });
    expect(plus8.guides).toEqual({ vertical: true, horizontal: true });
    expect(plus8.guideX).toBe(960);
    expect(plus8.guideY).toBe(540);

    // −8: the inclusive boundary works in the other direction too.
    const minus8 = move({ left: 760, top: 490, width: 400, height: 100 }, -8, 8);
    expect(minus8.box).toEqual({ left: 760, top: 490, width: 400, height: 100 });
    expect(minus8.guides).toEqual({ vertical: true, horizontal: true });

    // ±9 from the centre target: no guide, plain 8 px grid (769→768, 481→480).
    const plus9 = move({ left: 760, top: 490, width: 400, height: 100 }, 9, 9);
    expect(plus9.box).toEqual({ left: 768, top: 496, width: 400, height: 100 });
    expect(plus9.guides).toEqual({ vertical: false, horizontal: false });
    const minus9 = move({ left: 760, top: 490, width: 400, height: 100 }, -9, -9);
    expect(minus9.box).toEqual({ left: 752, top: 480, width: 400, height: 100 });
    expect(minus9.guides).toEqual({ vertical: false, horizontal: false });
    expectIntegerBox(plus9);
    expectIntegerBox(minus9);
  });

  it('snaps the left/top edge to 0 when it is within 8 px; 9 px falls back to the grid', () => {
    const at8 = move({ left: 60, top: 20, width: 200, height: 100 }, -52, -12);
    // raw left 8 → |8−0| = 8 → 0; raw top 8 → 0.
    expect(at8.box).toEqual({ left: 0, top: 0, width: 200, height: 100 });
    expect(at8.guides).toEqual({ vertical: true, horizontal: true });
    expect(at8.guideX).toBe(0);
    expect(at8.guideY).toBe(0);

    const at9 = move({ left: 60, top: 20, width: 200, height: 100 }, -51, -11);
    // raw left 9 / top 9: outside the ±8 window → grid 8 / 8, no guide.
    expect(at9.box).toEqual({ left: 8, top: 8, width: 200, height: 100 });
    expect(at9.guides).toEqual({ vertical: false, horizontal: false });
    expect(at9.guideX).toBeNull();
    expect(at9.guideY).toBeNull();
  });

  it('snaps the right/bottom edge to 1920/1080 when it is within 8 px; 9 px falls back to the grid', () => {
    // left target for the right edge = 1920 − 400 = 1520; raw left 1512 is 8 away.
    const right8 = move({ left: 1400, top: 880, width: 400, height: 100 }, 112, 100);
    expect(right8.box).toEqual({ left: 1520, top: 980, width: 400, height: 100 });
    expect(right8.guides).toEqual({ vertical: true, horizontal: true });
    expect(right8.guideX).toBe(1920);
    expect(right8.guideY).toBe(1080);

    // raw left 1511 is 9 away from 1520 → grid 1512 (right edge 1912, no guide);
    // raw top 971 is 9 away from 980 → grid 968.
    const right9 = move({ left: 1400, top: 880, width: 400, height: 100 }, 111, 91);
    expect(right9.box).toEqual({ left: 1512, top: 968, width: 400, height: 100 });
    expect(right9.guides).toEqual({ vertical: false, horizontal: false });
  });

  it('prefers the edge targets over the centre target when both are in range (edge priority)', () => {
    // width 1900: targets for left are 0 (edge), 20 (right edge), 10 (centre).
    // raw left 5 is within 8 of 0 and 10 → the left edge (0) wins.
    const edge = move({ left: 10, top: 96, width: 1900, height: 100 }, -5, 0);
    expect(edge.box).toEqual({ left: 0, top: 96, width: 1900, height: 100 });
    expect(edge.guides.vertical).toBe(true);
    expect(edge.guideX).toBe(0);

    // raw left 15: |15−20| = 5 (right edge), |15−10| = 5 (centre) → right edge (1920) wins over the centre.
    const rightEdge = move({ left: 20, top: 96, width: 1900, height: 100 }, -5, 0);
    expect(rightEdge.box).toEqual({ left: 20, top: 96, width: 1900, height: 100 });
    expect(rightEdge.guideX).toBe(1920);
  });

  it('clamps left/top into [0, canvas − size] and reports the edge guide on clamp', () => {
    const low = move({ left: 100, top: 100, width: 300, height: 200 }, -500, -500);
    expect(low.box).toEqual({ left: 0, top: 0, width: 300, height: 200 });
    expect(low.guides).toEqual({ vertical: true, horizontal: true });
    expect(low.guideX).toBe(0);
    expect(low.guideY).toBe(0);

    const high = move({ left: 1500, top: 800, width: 300, height: 200 }, 500, 500);
    expect(high.box).toEqual({ left: 1620, top: 880, width: 300, height: 200 });
    expect(high.guides).toEqual({ vertical: true, horizontal: true });
    expect(high.guideX).toBe(1920);
    expect(high.guideY).toBe(1080);
    expectIntegerBox(low);
    expectIntegerBox(high);
  });

  it('clamps near the right/bottom edge instead of snapping past the canvas', () => {
    // raw left 1629 is 9 px from the 1620 target → grid 1632 would overflow → clamp to 1620.
    const resolved = move({ left: 1600, top: 780, width: 300, height: 200 }, 29, 129);
    expect(resolved.box).toEqual({ left: 1620, top: 880, width: 300, height: 200 });
    expect(resolved.guides).toEqual({ vertical: true, horizontal: true });
    expect(resolved.guideX).toBe(1920);
    expect(resolved.guideY).toBe(1080);

    // raw left 1625 (5 px from 1620) → the right-edge guide wins directly.
    const guided = move({ left: 1600, top: 780, width: 300, height: 200 }, 25, 125);
    expect(guided.box).toEqual({ left: 1620, top: 880, width: 300, height: 200 });
    expect(guided.guides).toEqual({ vertical: true, horizontal: true });
  });

  it('clamps an element wider/taller than the canvas: size is capped at 1920×1080 first, then position is 0', () => {
    const huge = move({ left: 50, top: 50, width: 2200, height: 1300 }, 100, 100);
    expect(huge.box).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });
    expect(huge.guides).toEqual({ vertical: true, horizontal: true });
    expect(huge.guideX).toBe(0);
    expect(huge.guideY).toBe(0);
    expectIntegerBox(huge);

    const exact = move({ left: 50, top: 50, width: 1920, height: 1080 }, 100, 100);
    expect(exact.box).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });
  });

  it('keeps a zero-size box operable (move never invents a min size; width/height are only clamped)', () => {
    const resolved = move({ left: 100, top: 100, width: 0, height: 0 }, 13, 13);
    expect(resolved.box).toEqual({ left: 112, top: 112, width: 0, height: 0 });
    expectIntegerBox(resolved);
  });

  it('handles missing/invalid input without NaN: zero box, zero deltas', () => {
    const resolved = geo.prsFreeResolveBox({});
    expect(resolved.box).toEqual({ left: 0, top: 0, width: 0, height: 0 });
    expect(resolved.guides).toEqual({ vertical: true, horizontal: true });
    expect(resolved.guideX).toBe(0);
    expect(resolved.guideY).toBe(0);

    const nan = geo.prsFreeResolveBox({ startBox: { left: 10, top: 10, width: 100, height: 100 }, mode: 'move', dx: Number.NaN, dy: undefined });
    expect(nan.box).toEqual({ left: 8, top: 8, width: 100, height: 100 });
    expectIntegerBox(nan);
  });
});

describe('free-box resize: 8 handles, fixed opposite side, min 16, snap, guides, clamp', () => {
  it('e: fixes left/top, snaps the moving right edge to the grid, ignores dy', () => {
    // right = 100 + 400 + 10 = 510 → grid 512 → width 412.
    const resolved = resize({ left: 100, top: 100, width: 400, height: 200 }, 'e', 10, 999);
    expect(resolved.box).toEqual({ left: 100, top: 100, width: 412, height: 200 });
    expect(resolved.guides).toEqual({ vertical: false, horizontal: false });
    expectIntegerBox(resolved);

    // the changed side is the moving one: left stays 100, the right edge is on the 8 px grid.
    expect(resolved.box.left).toBe(100);
    expect((resolved.box.left + resolved.box.width) % 8).toBe(0);
  });

  it('se: fixes left/top, snaps both the right and the bottom edge; width/height follow', () => {
    const resolved = resize({ left: 100, top: 100, width: 400, height: 200 }, 'se', 10, 23);
    // right 510 → 512 (width 412); bottom 323 → 320 (height 220).
    expect(resolved.box).toEqual({ left: 100, top: 100, width: 412, height: 220 });
    expect(resolved.guides).toEqual({ vertical: false, horizontal: false });
    expectIntegerBox(resolved);
  });

  it('n: fixes bottom/top? — fixes the bottom edge and width/left, moves the top edge on the grid', () => {
    const resolved = resize({ left: 100, top: 100, width: 400, height: 200 }, 'n', 999, -55);
    // raw top 45 → grid 48; fixed bottom 300 → height 252; dx ignored.
    expect(resolved.box).toEqual({ left: 100, top: 48, width: 400, height: 252 });
    expect(resolved.box.top + resolved.box.height).toBe(300);
    expect(resolved.guides).toEqual({ vertical: false, horizontal: false });
  });

  it('w: fixes the right edge, moves the left edge on the grid', () => {
    const resolved = resize({ left: 700, top: 300, width: 400, height: 200 }, 'w', -50, 500);
    // raw left 650 → grid 648; fixed right 1100 → width 452; dy ignored.
    expect(resolved.box).toEqual({ left: 648, top: 300, width: 452, height: 200 });
    expect(resolved.box.left + resolved.box.width).toBe(1100);
    expect(resolved.box.top).toBe(300);
    expect(resolved.box.height).toBe(200);
    expect(resolved.guides).toEqual({ vertical: false, horizontal: false });
  });

  it('nw/sw/ne/ne fix the opposite corner (exact right/bottom or left/top)', () => {
    const start = { left: 700, top: 300, width: 400, height: 200 };
    // right 1100, bottom 500.
    const nw = resize(start, 'nw', -300, -100);
    expect(nw.box).toEqual({ left: 400, top: 200, width: 700, height: 300 });
    expect(nw.box.left + nw.box.width).toBe(1100);
    expect(nw.box.top + nw.box.height).toBe(500);

    const sw = resize(start, 'sw', 100, -100);
    // south moves the bottom edge (fixed top 300): bottom 400 → height 100.
    expect(sw.box).toEqual({ left: 800, top: 300, width: 300, height: 100 });
    expect(sw.box.left + sw.box.width).toBe(1100);
    expect(sw.box.top).toBe(300);
    expect(sw.box.top + sw.box.height).toBe(400);

    const ne = resize(start, 'ne', 100, -100);
    // right 1100+100=1200 → grid 1200 → width 500 (left stays 700); top 300−100=200 → height 300 (bottom 500).
    expect(ne.box.left).toBe(700);
    expect(ne.box.top + ne.box.height).toBe(500);
    expect(ne.box.width).toBe(500);
    expect(ne.box.height).toBe(300);
    expect(ne.box).toEqual({ left: 700, top: 200, width: 500, height: 300 });
    expectIntegerBox(ne);
  });

  it('enforces the 16×16 minimum on every side and never produces negative sizes', () => {
    const start = { left: 100, top: 100, width: 400, height: 200 };
    const e = resize(start, 'e', -1000, 0);
    expect(e.box).toEqual({ left: 100, top: 100, width: 16, height: 200 });

    const w = resize(start, 'w', 1000, 0);
    // fixed right = 100 + 400 = 500 → the left edge stops at 500 − 16 = 484.
    expect(w.box).toEqual({ left: 484, top: 100, width: 16, height: 200 });

    const n = resize(start, 'n', 0, 1000);
    expect(n.box).toEqual({ left: 100, top: 284, width: 400, height: 16 });

    const s = resize(start, 's', 0, -1000);
    expect(s.box).toEqual({ left: 100, top: 100, width: 400, height: 16 });

    const se = resize(start, 'se', -1000, -1000);
    expect(se.box).toEqual({ left: 100, top: 100, width: 16, height: 16 });

    for (const resolved of [e, w, n, s, se]) {
      expectIntegerBox(resolved);
      expect(resolved.box.width).toBeGreaterThanOrEqual(16);
      expect(resolved.box.height).toBeGreaterThanOrEqual(16);
    }
  });

  it('clamps the moving side into the canvas: e/se at 1920/1080, w/n at 0,0', () => {
    const atRight = resize({ left: 1800, top: 100, width: 100, height: 100 }, 'e', 1000, 0);
    expect(atRight.box).toEqual({ left: 1800, top: 100, width: 120, height: 100 });
    expect(atRight.guides).toEqual({ vertical: true, horizontal: false });
    expect(atRight.guideX).toBe(1920);

    const atCorner = resize({ left: 1800, top: 980, width: 100, height: 100 }, 'se', 1000, 1000);
    expect(atCorner.box).toEqual({ left: 1800, top: 980, width: 120, height: 100 });
    expect(atCorner.guides).toEqual({ vertical: true, horizontal: true });
    expect(atCorner.guideX).toBe(1920);
    expect(atCorner.guideY).toBe(1080);

    const atLeft = resize({ left: 40, top: 40, width: 100, height: 100 }, 'nw', -1000, -1000);
    expect(atLeft.box).toEqual({ left: 0, top: 0, width: 140, height: 140 });
    expect(atLeft.guides).toEqual({ vertical: true, horizontal: true });
    expect(atLeft.guideX).toBe(0);
    expect(atLeft.guideY).toBe(0);
    expectIntegerBox(atLeft);
  });

  it('at most 16 px can fit when the fixed side is near the canvas edge: the canvas wins, size stays in bounds', () => {
    // fixed left 1908 leaves 12 px to the right edge → width 12, not 16, and right = 1920.
    const resolved = resize({ left: 1908, top: 100, width: 10, height: 100 }, 'e', 100, 0);
    expect(resolved.box).toEqual({ left: 1908, top: 100, width: 12, height: 100 });
    expect(resolved.guides.vertical).toBe(true);
    expect(resolved.guideX).toBe(1920);

    // fixed right 10 leaves 10 px on the left.
    const leftSide = resize({ left: 0, top: 100, width: 10, height: 100 }, 'w', -100, 0);
    expect(leftSide.box).toEqual({ left: 0, top: 100, width: 10, height: 100 });
    expect(leftSide.guides.vertical).toBe(true);
    expect(leftSide.guideX).toBe(0);
  });

  it('e: snaps the moving right edge to the 1920 edge and to the centre (960) guide', () => {
    // Edge: raw right 1912 is 8 px from 1920 → right 1920, width 1820.
    const edge = resize({ left: 100, top: 100, width: 400, height: 200 }, 'e', 1412, 0);
    expect(edge.box).toEqual({ left: 100, top: 100, width: 1820, height: 200 });
    expect(edge.guides).toEqual({ vertical: true, horizontal: false });
    expect(edge.guideX).toBe(1920);

    // raw right 1911 is 9 px from the edge → grid 1912 → width 1812, no guide.
    const miss = resize({ left: 100, top: 100, width: 400, height: 200 }, 'e', 1411, 0);
    expect(miss.box).toEqual({ left: 100, top: 100, width: 1812, height: 200 });
    expect(miss.guides.vertical).toBe(false);

    // Centre: fixed left 100 → right target = 1920 − 100 = 1820 (centre 960).
    const centre = resize({ left: 100, top: 100, width: 400, height: 200 }, 'e', 1317, 0);
    // raw right 1817 → |1817−1820| = 3 → exact 1820, width 1720.
    expect(centre.box).toEqual({ left: 100, top: 100, width: 1720, height: 200 });
    expect(centre.guides).toEqual({ vertical: true, horizontal: false });
    expect(centre.guideX).toBe(960);
    expect(centre.box.left + centre.box.width / 2).toBe(960);

    // 9 px from the centre target: raw right 1811 → grid 1808 → width 1708, no guide.
    const centreMiss = resize({ left: 100, top: 100, width: 400, height: 200 }, 'e', 1311, 0);
    expect(centreMiss.box).toEqual({ left: 100, top: 100, width: 1708, height: 200 });
    expect(centreMiss.guides.vertical).toBe(false);
    expectIntegerBox(centre);
    expectIntegerBox(centreMiss);
  });

  it('w: snaps the moving left edge to 0 and to the centre guide (when the fixed right side is past 960)', () => {
    const start = { left: 700, top: 300, width: 400, height: 200 }; // fixed right 1100

    // raw left 8 → |8−0| = 8 → 0, width 1100.
    const edge = resize(start, 'w', -692, 0);
    expect(edge.box).toEqual({ left: 0, top: 300, width: 1100, height: 200 });
    expect(edge.guides).toEqual({ vertical: true, horizontal: false });
    expect(edge.guideX).toBe(0);

    // raw left 9 → grid 8, no guide.
    const miss = resize(start, 'w', -691, 0);
    expect(miss.box).toEqual({ left: 8, top: 300, width: 1092, height: 200 });
    expect(miss.guides.vertical).toBe(false);

    // Centre: target left = 1920 − 1100 = 820 → width 280, centre (820+1100)/2 = 960.
    const centre = resize(start, 'w', 115, 0);
    expect(centre.box).toEqual({ left: 820, top: 300, width: 280, height: 200 });
    expect(centre.guides).toEqual({ vertical: true, horizontal: false });
    expect(centre.guideX).toBe(960);
    expect(centre.box.left + centre.box.width / 2).toBe(960);

    // raw left 811 is 9 px from 820 → grid 808 → width 292, no guide.
    const centreMiss = resize(start, 'w', 111, 0);
    expect(centreMiss.box).toEqual({ left: 808, top: 300, width: 292, height: 200 });
    expect(centreMiss.guides.vertical).toBe(false);
    expectIntegerBox(centre);
    expectIntegerBox(centreMiss);
  });

  it('s/n: snap the moving bottom/top edge to the canvas edge and to the 540 centre guide', () => {
    // S edge: fixed top 700 → raw bottom 1072 is 8 px from 1080.
    const sEdge = resize({ left: 100, top: 700, width: 400, height: 200 }, 's', 0, 172);
    expect(sEdge.box).toEqual({ left: 100, top: 700, width: 400, height: 380 });
    expect(sEdge.guides).toEqual({ vertical: false, horizontal: true });
    expect(sEdge.guideY).toBe(1080);

    // raw bottom 1071 → 9 px → grid 1072 → height 372, no guide.
    const sMiss = resize({ left: 100, top: 700, width: 400, height: 200 }, 's', 0, 171);
    expect(sMiss.box).toEqual({ left: 100, top: 700, width: 400, height: 372 });
    expect(sMiss.guides.horizontal).toBe(false);

    // S centre: fixed top 100 → bottom target 1080 − 100 = 980 → height 880.
    const sCentre = resize({ left: 100, top: 100, width: 400, height: 200 }, 's', 0, 676);
    expect(sCentre.box).toEqual({ left: 100, top: 100, width: 400, height: 880 });
    expect(sCentre.guides).toEqual({ vertical: false, horizontal: true });
    expect(sCentre.guideY).toBe(540);
    expect(sCentre.box.top + sCentre.box.height / 2).toBe(540);

    // raw bottom 971 is 9 px from 980 → grid 968 → height 868, no guide.
    const sCentreMiss = resize({ left: 100, top: 100, width: 400, height: 200 }, 's', 0, 671);
    expect(sCentreMiss.box).toEqual({ left: 100, top: 100, width: 400, height: 868 });
    expect(sCentreMiss.guides.horizontal).toBe(false);

    // N edge: fixed bottom 520 → raw top 8 is 8 px from 0.
    const nEdge = resize({ left: 100, top: 320, width: 400, height: 200 }, 'n', 0, -312);
    expect(nEdge.box).toEqual({ left: 100, top: 0, width: 400, height: 520 });
    expect(nEdge.guides).toEqual({ vertical: false, horizontal: true });
    expect(nEdge.guideY).toBe(0);

    // raw top 9 → grid 8 → height 512, no guide.
    const nMiss = resize({ left: 100, top: 320, width: 400, height: 200 }, 'n', 0, -311);
    expect(nMiss.box).toEqual({ left: 100, top: 8, width: 400, height: 512 });
    expect(nMiss.guides.horizontal).toBe(false);

    // N centre: fixed bottom 800 (top 600 + 200) → top target = 1080 − 800 = 280 → height 520.
    const nCentre = resize({ left: 100, top: 600, width: 400, height: 200 }, 'n', 0, -325);
    expect(nCentre.box).toEqual({ left: 100, top: 280, width: 400, height: 520 });
    expect(nCentre.guides).toEqual({ vertical: false, horizontal: true });
    expect(nCentre.guideY).toBe(540);
    expect(nCentre.box.top + nCentre.box.height / 2).toBe(540);

    // raw top 270 is 10 px from 280 → grid 272 → height 528, no guide.
    const nCentreMiss = resize({ left: 100, top: 600, width: 400, height: 200 }, 'n', 0, -330);
    expect(nCentreMiss.box).toEqual({ left: 100, top: 272, width: 400, height: 528 });
    expect(nCentreMiss.guides.horizontal).toBe(false);
    expectIntegerBox(nCentre);
    expectIntegerBox(nCentreMiss);
  });

  it('an unreachable centre target never triggers a guide (e.g. w with a fixed right edge left of 960)', () => {
    // fixed right 500: the centre target would be left 1420 → impossible; clamped to 484 (min size).
    const resolved = resize({ left: 100, top: 100, width: 400, height: 200 }, 'w', 1320, 0);
    expect(resolved.box).toEqual({ left: 484, top: 100, width: 16, height: 200 });
    expect(resolved.guides.vertical).toBe(false);
    expect(resolved.guideX).toBeNull();
  });

  it('preserves the non-resized axis exactly, and clamps an out-of-canvas start axis into the canvas', () => {
    // e ignores dy; s ignores dx.
    const e = resize({ left: 100, top: 100, width: 400, height: 200 }, 'e', 10, 500);
    expect(e.box.top).toBe(100);
    expect(e.box.height).toBe(200);
    const s = resize({ left: 100, top: 100, width: 400, height: 200 }, 's', 500, 10);
    expect(s.box.left).toBe(100);
    expect(s.box.width).toBe(400);

    // start box outside the canvas: the untouched axis is clamped into the canvas;
    // the resized edge fits the remaining canvas width (20 px in this degenerate case).
    const clamped = resize({ left: 1900, top: -30, width: 100, height: 200 }, 'e', 0, 0);
    expect(clamped.box).toEqual({ left: 1900, top: 0, width: 20, height: 200 });
    expect(clamped.guides).toEqual({ vertical: true, horizontal: false });
    expect(clamped.guideX).toBe(1920);
    expect(clamped.guideY).toBeNull();
    expectIntegerBox(clamped);
  });

  it('an unknown/missing handle leaves the clamped start box unchanged (no movement, no guides)', () => {
    const start = { left: 100, top: 100, width: 400, height: 200 };
    for (const handle of ['', 'x', 'center', undefined]) {
      const resolved = geo.prsFreeResolveBox({ startBox: start, mode: 'resize', handle, dx: 100, dy: 100 });
      expect(resolved.box).toEqual(start);
      expect(resolved.guides).toEqual({ vertical: false, horizontal: false });
      expect(resolved.guideX).toBeNull();
      expect(resolved.guideY).toBeNull();
    }
  });

  it('all 8 handles keep the opposite side fixed, return integer boxes inside the canvas and width/height ≥ 16', () => {
    const start = { left: 333.4, top: 217.6, width: 401.2, height: 203.7 };
    // rounded start: left 333, top 218, width 401, height 204 → right 734, bottom 422.
    for (const handle of HANDLES) {
      for (const [dx, dy] of [
        [37.3, -29.8],
        [-37.3, 29.8],
        [500, 500],
        [-500, -500],
      ] as const) {
        const resolved = resize(start, handle, dx, dy);
        expectIntegerBox(resolved);
        const box = resolved.box;
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.top).toBeGreaterThanOrEqual(0);
        expect(box.left + box.width).toBeLessThanOrEqual(1920);
        expect(box.top + box.height).toBeLessThanOrEqual(1080);
        expect(box.width).toBeGreaterThanOrEqual(16);
        expect(box.height).toBeGreaterThanOrEqual(16);
        if ((handle as Handle) === 'w' || handle === 'nw' || handle === 'sw') {
          expect(box.left + box.width, `${handle} keeps the right side`).toBe(734);
        }
        if (handle === 'e' || handle === 'ne' || handle === 'se') {
          expect(box.left, `${handle} keeps the left side`).toBe(333);
        }
        if (handle === 'n' || handle === 'nw' || handle === 'ne') {
          expect(box.top + box.height, `${handle} keeps the bottom side`).toBe(422);
        }
        if (handle === 's' || handle === 'sw' || handle === 'se') {
          expect(box.top, `${handle} keeps the top side`).toBe(218);
        }
        if (handle === 'n' || handle === 's') {
          expect(box.left, `${handle} keeps the horizontal axis`).toBe(333);
          expect(box.width, `${handle} keeps the horizontal axis`).toBe(401);
        }
        if (handle === 'e' || handle === 'w') {
          expect(box.top, `${handle} keeps the vertical axis`).toBe(218);
          expect(box.height, `${handle} keeps the vertical axis`).toBe(204);
        }
      }
    }
  });
});

describe('free-box handle anchors and the top-level rule (pure helpers)', () => {
  it('places all 8 handles on the box corners and edge midpoints', () => {
    const points = geo.prsFreeHandlePoints({ left: 100, top: 200, width: 400, height: 200 });
    expect(points).toEqual({
      nw: { left: 100, top: 200 },
      n: { left: 300, top: 200 },
      ne: { left: 500, top: 200 },
      e: { left: 500, top: 300 },
      se: { left: 500, top: 400 },
      s: { left: 300, top: 400 },
      sw: { left: 100, top: 400 },
      w: { left: 100, top: 300 },
    });
    expect(Object.keys(points).sort()).toEqual([...HANDLES].sort());

    // Odd sizes: midpoints are half-pixel anchors (handles are centred on them).
    const odd = geo.prsFreeHandlePoints({ left: 101, top: 201, width: 401, height: 201 });
    expect(odd['n']).toEqual({ left: 301.5, top: 201 });
    expect(odd['e']).toEqual({ left: 502, top: 301.5 });
    expect(odd['se']).toEqual({ left: 502, top: 402 });
  });

  it('treats addressable elements as top-level unless another addressable element contains their source range', () => {
    const elements = [
      { id: 'title', sourceRange: { start: 0, end: 40 } },
      { id: 'card', sourceRange: { start: 50, end: 500 } },
      { id: 'h3', sourceRange: { start: 100, end: 180 } },
      { id: 'p', sourceRange: { start: 190, end: 300 } },
      { id: 'badge', sourceRange: { start: 520, end: 600 } },
    ];
    const byId = (id: string): unknown => elements.find((el) => el.id === id);
    expect(geo.prsFreeIsTopLevelElement(byId('title'), elements)).toBe(true);
    expect(geo.prsFreeIsTopLevelElement(byId('card'), elements)).toBe(true);
    expect(geo.prsFreeIsTopLevelElement(byId('h3'), elements)).toBe(false);
    expect(geo.prsFreeIsTopLevelElement(byId('p'), elements)).toBe(false);
    expect(geo.prsFreeIsTopLevelElement(byId('badge'), elements)).toBe(true);

    // Nested data-id under a non-addressable wrapper is still "not contained by another
    // addressable element" by range — the live DOM parentElement check rejects it in the feature.
    // Not in the list / no range / no id → never selectable.
    expect(geo.prsFreeIsTopLevelElement({ id: 'ghost', sourceRange: { start: 700, end: 720 } }, elements)).toBe(true);
    expect(geo.prsFreeIsTopLevelElement({ id: 'x' }, elements)).toBe(false);
    expect(geo.prsFreeIsTopLevelElement(null, elements)).toBe(false);
    expect(geo.prsFreeIsTopLevelElement({ id: '', sourceRange: { start: 0, end: 1 } }, elements)).toBe(false);
    expect(geo.prsFreeIsTopLevelElement(byId('card'), null)).toBe(true);
  });

  it('is independent of element order and ignores non-addressable neighbours in the list', () => {
    const outer = { id: 'outer', sourceRange: { start: 10, end: 100 } };
    const inner = { id: 'inner', sourceRange: { start: 20, end: 90 } };
    expect(geo.prsFreeIsTopLevelElement(outer, [inner, outer, null, { sourceRange: { start: 0, end: 9 } }])).toBe(true);
    expect(geo.prsFreeIsTopLevelElement(inner, [inner, outer])).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b M5 — screen-px overlay metrics at 0.25 / 0.5 / 1 / 2                  */
/* -------------------------------------------------------------------------- */

describe('T4.7b M5: overlay metrics are screen-px minimums at scale 0.25 / 0.5 / 1 / 2', () => {
  const SCALES = [0.25, 0.5, 1, 2] as const;

  it('handle hit area ≥ 24, visual dot ≥ 14, lines ≥ 2 and font ≥ 12 SCREEN px at every scale', () => {
    for (const scale of SCALES) {
      const m = geo.prsFreeOverlayMetrics(scale);
      expect(m.scale).toBe(scale);
      expect(m.inv).toBeCloseTo(1 / scale, 10);
      // canvas px = screen px / scale → screen px = canvas px * scale
      expect(m.handleHit * scale).toBeGreaterThanOrEqual(24 - 1e-9);
      expect(m.handleVisual * scale).toBeGreaterThanOrEqual(14 - 1e-9);
      expect(m.handleRing * scale).toBeGreaterThanOrEqual(2 - 1e-9);
      expect(m.line * scale).toBeGreaterThanOrEqual(2 - 1e-9);
      expect(m.font * scale).toBeGreaterThanOrEqual(12 - 1e-9);
      // exact 1/scale compensation in canvas px
      expect(m.handleHit).toBeCloseTo(24 / scale, 1);
      expect(m.handleVisual).toBeCloseTo(14 / scale, 1);
      // line/ring thickness is rounded UP to a whole canvas px (Chromium lays
      // borders out in whole CSS px) — still ≥ 2 screen px at every scale.
      expect(m.line).toBe(Math.ceil(2 / scale));
      expect(m.handleRing).toBe(Math.ceil(2 / scale));
      expect(m.font).toBeCloseTo(12 / scale, 1);
      // the visual dot always fits inside the hit area
      expect(m.handleVisual).toBeLessThanOrEqual(m.handleHit);
    }
    // Concrete numbers: at the real page scale 0.35 the hit area is ~68.57 canvas px
    // (24 screen px), the dot 40 canvas px (14 screen px), the guide 6 canvas px
    // (2.1 screen px — 5.71 rounded up to whole CSS px) and the font 34.29 canvas px
    // (12 screen px).
    const at035 = geo.prsFreeOverlayMetrics(0.35);
    expect(at035.handleHit).toBeCloseTo(68.57, 2);
    expect(at035.handleVisual).toBeCloseTo(40, 2);
    expect(at035.line).toBe(6);
    expect(at035.line * 0.35).toBeGreaterThanOrEqual(2);
    expect(at035.font).toBeCloseTo(34.29, 2);
    expect(at035.handleHit * 0.35).toBeCloseTo(24, 2);
    expect(at035.handleVisual * 0.35).toBeCloseTo(14, 2);
  });

  it('invalid / non-positive scales fall back to 1 without NaN', () => {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const m = geo.prsFreeOverlayMetrics(bad as number);
      expect(m.scale).toBe(1);
      expect(m.inv).toBe(1);
      expect(m.handleHit).toBe(24);
      expect(m.handleVisual).toBe(14);
      expect(m.line).toBe(2);
      expect(m.font).toBe(12);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b M11 — keyboard nudge/resize (1 px, Shift = 8 px; no snap)             */
/* -------------------------------------------------------------------------- */

describe('T4.7b M11: prsFreeKeyboardBox — exact 1 px / 8 px steps, clamp, min size', () => {
  const box: Box = { left: 100, top: 100, width: 200, height: 100 };

  it('move: exact dx/dy without grid snap (1 px and 8 px steps), clamped into the canvas', () => {
    expect(geo.prsFreeKeyboardBox({ box, mode: 'move', dx: 1, dy: 0 })).toEqual({ left: 101, top: 100, width: 200, height: 100 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'move', dx: 8, dy: -8 })).toEqual({ left: 108, top: 92, width: 200, height: 100 });
    // 1 px is not swallowed by the 8 px pointer grid
    expect(geo.prsFreeKeyboardBox({ box, mode: 'move', dx: 1, dy: 1 })).toEqual({ left: 101, top: 101, width: 200, height: 100 });
    // clamped to the canvas: left ∈ [0, 1920−w], top ∈ [0, 1080−h]
    expect(geo.prsFreeKeyboardBox({ box, mode: 'move', dx: -500, dy: -500 })).toEqual({ left: 0, top: 0, width: 200, height: 100 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'move', dx: 5000, dy: 5000 })).toEqual({ left: 1720, top: 980, width: 200, height: 100 });
  });

  it('resize: the focused handle edge moves by exactly dx/dy px, the opposite side stays fixed, min 16 px', () => {
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'e', dx: 1, dy: 0 })).toEqual({ left: 100, top: 100, width: 201, height: 100 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'e', dx: 8, dy: 8 })).toEqual({ left: 100, top: 100, width: 208, height: 100 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'w', dx: 1, dy: 0 })).toEqual({ left: 101, top: 100, width: 199, height: 100 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'n', dx: 0, dy: 1 })).toEqual({ left: 100, top: 101, width: 200, height: 99 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'se', dx: 8, dy: 8 })).toEqual({ left: 100, top: 100, width: 208, height: 108 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'nw', dx: 8, dy: 8 })).toEqual({ left: 108, top: 108, width: 192, height: 92 });
    // shrinking below the 16 px minimum stops at 16 and keeps the fixed side
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'e', dx: -500, dy: 0 })).toEqual({ left: 100, top: 100, width: 16, height: 100 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'w', dx: 500, dy: 0 })).toEqual({ left: 284, top: 100, width: 16, height: 100 });
    // growing outside the canvas stops at the edge (1920 / 1080), never out of canvas
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 'e', dx: 5000, dy: 0 })).toEqual({ left: 100, top: 100, width: 1820, height: 100 });
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: 's', dx: 0, dy: 5000 })).toEqual({ left: 100, top: 100, width: 200, height: 980 });
    // an unknown handle is a clamped no-op on the non-moved axes
    expect(geo.prsFreeKeyboardBox({ box, mode: 'resize', handle: '', dx: 5, dy: 5 })).toEqual(box);
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b m7 — L013 outside-canvas detection + handle clamp                     */
/* -------------------------------------------------------------------------- */

describe('T4.7b m7: outside-canvas detection and handle clamping', () => {
  it('prsFreeBoxOutsideCanvas: true only when left/top < 0 or right/bottom > canvas (0.5 px tolerance)', () => {
    expect(geo.prsFreeBoxOutsideCanvas({ left: 0, top: 0, width: 1920, height: 1080 })).toBe(false);
    expect(geo.prsFreeBoxOutsideCanvas({ left: 96, top: 64, width: 1728, height: 84 })).toBe(false);
    expect(geo.prsFreeBoxOutsideCanvas({ left: 1800, top: 492, width: 232, height: 52 })).toBe(true); // right=2032
    expect(geo.prsFreeBoxOutsideCanvas({ left: -40, top: 100, width: 200, height: 60 })).toBe(true);
    expect(geo.prsFreeBoxOutsideCanvas({ left: 100, top: 1030, width: 200, height: 60 })).toBe(true); // bottom=1090
    expect(geo.prsFreeBoxOutsideCanvas({ left: 0.25, top: -0.25, width: 100, height: 100 })).toBe(false); // sub-pixel noise
    expect(geo.prsFreeBoxOutsideCanvas({ left: 1920, top: 0, width: 100, height: 50 })).toBe(true);
    expect(geo.prsFreeBoxOutsideCanvas(null)).toBe(false);
    expect(geo.prsFreeBoxOutsideCanvas({ left: 1, top: 2, width: Number.NaN, height: 4 })).toBe(false);
  });

  it('prsFreeHandlePoints(box, inset) clamps every handle anchor into [inset, canvas − inset]; without inset the anchors are exact', () => {
    // Without inset: the pure T4.4 contract is unchanged even for out-of-canvas boxes.
    const raw = geo.prsFreeHandlePoints({ left: -40, top: 1030, width: 200, height: 100 });
    expect(raw['nw']).toEqual({ left: -40, top: 1030 });
    expect(raw['se']).toEqual({ left: 160, top: 1130 });

    // With inset = half the hit area (say 24 canvas px): every anchor stays visible.
    const clamped = geo.prsFreeHandlePoints({ left: -40, top: 1030, width: 200, height: 100 }, 24);
    for (const dir of HANDLES) {
      expect(clamped[dir]!.left, `${dir} x`).toBeGreaterThanOrEqual(24);
      expect(clamped[dir]!.left, `${dir} x`).toBeLessThanOrEqual(1920 - 24);
      expect(clamped[dir]!.top, `${dir} y`).toBeGreaterThanOrEqual(24);
      expect(clamped[dir]!.top, `${dir} y`).toBeLessThanOrEqual(1080 - 24);
    }
    // seams still collapse to the same visible edge (the whole box is off-canvas to the right)
    const farRight = geo.prsFreeHandlePoints({ left: 2000, top: 100, width: 200, height: 100 }, 24);
    expect(farRight['w']).toEqual({ left: 1896, top: 150 });
    expect(farRight['e']).toEqual({ left: 1896, top: 150 });
    // an in-canvas box is untouched by the clamp
    expect(geo.prsFreeHandlePoints({ left: 100, top: 200, width: 500, height: 300 }, 24)['se']).toEqual({ left: 600, top: 500 });
  });
});
