/**
 * T4.3 `test:edit-golden` — Playwright (real Chromium) on the REAL built
 * `dist/client.js` stand.
 *
 * `fixtures/dnd/browser-stand.js` loads the built lazy-CJS bundle with a
 * test-only exposure line appended inside its factory (no production code is
 * replaced), renders the same shadow-DOM structure as ShadowSlide, runs the
 * real `useSlideWorkbench` + real `useCanvasHistory` hooks through the T1 hook
 * runtime, and installs the real `dnd` feature from `prsExtensions.
 * canvasFeatures` on a surface wired to the real workbench. Host envelopes
 * come from the real host commands on temp deck copies (precomputed in Node).
 *
 * Pointer sequences (page.mouse → real pointerdown/move/up in Chromium):
 *  1. bullets (`hash-tables-lru/02-bullets`): drag b2 to the upper half of b1
 *     → ghost + `prs-drop-before` line observed during the drag, one
 *     `prs_slide_patch` with `{op:'moveElement', elementId:'b2', beforeId:'b1'}`,
 *     source/hash/history record updated, overlay cleaned, selection claim made;
 *  2. two-col (own multi-element fixture): drag l2 onto the upper half of the
 *     right group container → one patch `{elementId:'l2', slot:'right',
 *     beforeId:'right'}`; the indicator sits at the container top;
 *  3. steps (`data-fragment`): drag step-2 → one notice `dndStepsDisabled`,
 *     no ghost, no patch, store empty, DOM order unchanged;
 *  4. compact one-line list: drag c2 → notice `dndCompactHtml`, no patch;
 *  5. free slide: dragging is NOT intercepted (no claim, no notice, no patch);
 *  6. two lists in one slot: drag a1 over b1 → notice `dndCrossListDisabled`,
 *     no indicator, no patch (the client is the v1 guard);
 *  7. undo/redo via real keyboard events after a real DnD drop: Ctrl+Z →
 *     `prs_slide_source_put(sourceBefore, {baseHash: hashAfter})`, Ctrl+Shift+Z
 *     → `source_put(sourceAfter, {baseHash: restoredHash})`, Ctrl+Z / Ctrl+Y
 *     again; historyHook canUndo/canRedo and the workbench source/hash follow;
 *  8. dispose removes the window listeners, overlay style and candidate
 *     classes; a following drag sends nothing.
 *
 * If Chromium is missing the suite FAILS with `npm run setup:browser` (never skipped).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from './build-once.helper';
import { makeTempRoot, payloadOf, readText, REPO_ROOT, runUi, tmpFiles, writeMiniDeck } from './helpers';
import { readDndFixture } from './dnd-undo.helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');
const STAND_FILE = join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'fixtures', 'dnd', 'browser-stand.js');
const BULLETS_REAL = join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru', 'slides', '02-bullets.html');

/* -------------------------------------------------------------------------- */
/* Minimal structural views of Playwright/DOM (verify has no DOM lib)          */
/* -------------------------------------------------------------------------- */

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}
interface PwMouse {
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
}
interface PwKeyboard {
  press(key: string): Promise<void>;
}
interface PwPage {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  mouse: PwMouse;
  keyboard: PwKeyboard;
  waitForTimeout(ms: number): Promise<void>;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  on(event: 'console', listener: (message: { type(): string; text(): string }) => void): void;
  close(): Promise<void>;
}
interface PwBrowser {
  newPage(options?: { viewport?: { width: number; height: number } }): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}

const playwright = (await import('playwright')) as unknown as PwApi;

interface StandEl {
  className: string;
  style: { display: string; opacity: string };
  classList: { contains(name: string): boolean };
  ownerDocument: Document;
  getBoundingClientRect(): Rect;
  querySelector(selector: string): StandEl | null;
  querySelectorAll(selector: string): ArrayLike<StandEl>;
}
interface StandCommand {
  name: string;
  args: Record<string, unknown>;
}
interface StandNotice {
  kind?: string | undefined;
  text?: string | undefined;
}
interface StandWin {
  __stand: {
    exposed: {
      prsExtensions: {
        history: {
          getState(): Record<string, unknown>;
          peekUndo(): Record<string, unknown> | null;
          peekRedo(): Record<string, unknown> | null;
        };
      };
    };
    stage: { shadowRoot: { querySelector(selector: string): StandEl | null }; overlayEl: StandEl; slideEl: StandEl };
    log: { commands: StandCommand[]; notices: StandNotice[]; claims: number };
    getWb(): { getState(): Record<string, unknown> };
    getHist(): Record<string, unknown>;
    dispose(): void;
    runtime: { unmount(): void };
  };
  __prsTest: { boot(config: { preview: Record<string, unknown>; plan: Record<string, unknown>; scale?: number }): Promise<Record<string, unknown>> };
}

const PAGE_HTML =
  '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#f3f4f6">' +
  '<div id="frame" style="position:relative;width:960px;height:540px;margin:20px;overflow:hidden;background:white"></div>' +
  '</body></html>';

interface PageState {
  commands: StandCommand[];
  notices: StandNotice[];
  claims: number;
  wb: { source: string; hash: string; pending: boolean };
  hist: { canUndo: boolean; canRedo: boolean; pending: boolean; undoLabel: string | null; redoLabel: string | null };
  store: {
    depth: number;
    redoDepth: number;
    canUndo: boolean;
    canRedo: boolean;
    undoLabel: string | null;
    redoLabel: string | null;
    peekUndo: Record<string, unknown> | null;
    peekRedo: Record<string, unknown> | null;
  };
  dom: {
    ghosts: number;
    indicators: Array<{ className: string; display: string; rect: Rect }>;
    dragging: boolean;
    opacity: Record<string, string>;
    candidates: number;
    overlayStyles: number;
  };
}

async function readPageState(page: PwPage, ids: string[] = []): Promise<PageState> {
  return page.evaluate((watch) => {
    const w = globalThis as unknown as StandWin;
    const st = w.__stand;
    const wbState = st.getWb().getState();
    const hist = st.getHist() as Record<string, unknown>;
    const histStore = st.exposed.prsExtensions.history;
    const storeState = histStore.getState();
    const overlay = st.stage.overlayEl;
    const overlayStyle = overlay.querySelectorAll('[data-prs-dnd]');
    const indicators: Array<{ className: string; display: string; rect: Rect }> = [];
    const indicatorEls = overlay.querySelectorAll('.prs-drop-before, .prs-drop-after');
    for (let i = 0; i < indicatorEls.length; i += 1) {
      const el = indicatorEls[i];
      if (!el) continue;
      indicators.push({ className: el.className, display: el.style.display, rect: el.getBoundingClientRect() });
    }
    const opacity: Record<string, string> = {};
    for (const id of watch) {
      const el = st.stage.slideEl.querySelector('[data-id="' + id + '"]');
      opacity[id] = el ? el.style.opacity : '';
    }
    const ghosts = overlay.querySelectorAll('.prs-drag-ghost');
    const candidates = st.stage.slideEl.querySelectorAll('.prs-dnd-candidate');
    return {
      commands: st.log.commands.map((c) => ({ name: c.name, args: c.args })),
      notices: st.log.notices.map((n) => ({ kind: n.kind, text: n.text })),
      claims: st.log.claims,
      wb: {
        source: typeof wbState['source'] === 'string' ? wbState['source'] : '',
        hash: typeof wbState['hash'] === 'string' ? wbState['hash'] : '',
        pending: wbState['pending'] === true,
      },
      hist: {
        canUndo: hist['canUndo'] === true,
        canRedo: hist['canRedo'] === true,
        pending: hist['pending'] === true,
        undoLabel: typeof hist['undoLabel'] === 'string' ? hist['undoLabel'] : null,
        redoLabel: typeof hist['redoLabel'] === 'string' ? hist['redoLabel'] : null,
      },
      store: {
        depth: typeof storeState['depth'] === 'number' ? storeState['depth'] : -1,
        redoDepth: typeof storeState['redoDepth'] === 'number' ? storeState['redoDepth'] : -1,
        canUndo: storeState['canUndo'] === true,
        canRedo: storeState['canRedo'] === true,
        undoLabel: typeof storeState['undoLabel'] === 'string' ? storeState['undoLabel'] : null,
        redoLabel: typeof storeState['redoLabel'] === 'string' ? storeState['redoLabel'] : null,
        peekUndo: histStore.peekUndo(),
        peekRedo: histStore.peekRedo(),
      },
      dom: {
        ghosts: ghosts.length,
        indicators,
        dragging: st.stage.slideEl.classList.contains('prs-dnd-dragging'),
        opacity,
        candidates: candidates.length,
        overlayStyles: overlayStyle.length,
      },
    };
  }, ids);
}

async function getRects(page: PwPage, ids: string[]): Promise<Record<string, Rect>> {
  return page.evaluate((watch) => {
    const w = globalThis as unknown as StandWin;
    const out: Record<string, Rect> = {};
    for (const id of watch) {
      const el = w.__stand.stage.shadowRoot.querySelector('[data-id="' + id + '"]');
      if (!el) throw new Error('no element for ' + id);
      const r = el.getBoundingClientRect();
      out[id] = { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
    }
    return out;
  }, ids);
}

/**
 * T4.7b m2 — mirrors the client's `prsDndContentBox`: the union of the
 * element's `Range.getClientRects()` clipped to its own rect (viewport px).
 * Used to assert that the ghost and the insertion line follow the CONTENT box,
 * not the full block/slot width.
 */
async function contentBox(page: PwPage, id: string): Promise<Rect> {
  return page.evaluate((targetId) => {
    const w = globalThis as unknown as StandWin;
    const el = w.__stand.stage.shadowRoot.querySelector('[data-id="' + targetId + '"]');
    if (!el) throw new Error('no element for ' + targetId);
    const rect = el.getBoundingClientRect();
    let left = rect.left;
    let top = rect.top;
    let right = rect.right;
    let bottom = rect.bottom;
    const range = el.ownerDocument.createRange();
    range.selectNodeContents(el as unknown as Node);
    const rects = range.getClientRects();
    let l = Infinity;
    let t = Infinity;
    let r = -Infinity;
    let b = -Infinity;
    let count = 0;
    for (let i = 0; i < rects.length; i += 1) {
      const q = rects[i]!;
      if (!(q.width > 0) || !(q.height > 0)) continue;
      l = Math.min(l, q.left);
      t = Math.min(t, q.top);
      r = Math.max(r, q.right);
      b = Math.max(b, q.bottom);
      count += 1;
    }
    if (count > 0 && r > l && b > t) {
      left = Math.max(rect.left, l);
      top = Math.max(rect.top, t);
      right = Math.min(rect.right, r);
      bottom = Math.min(rect.bottom, b);
    }
    return { left: left, top: top, width: right - left, height: bottom - top, right: right, bottom: bottom };
  }, id);
}

async function slideRectOf(page: PwPage): Promise<Rect> {
  return page.evaluate(() => {
    const w = globalThis as unknown as StandWin;
    const r = w.__stand.stage.slideEl.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  });
}

async function ghostRectOf(page: PwPage): Promise<Rect | null> {
  return page.evaluate(() => {
    const w = globalThis as unknown as StandWin;
    const el = w.__stand.stage.overlayEl.querySelectorAll('.prs-drag-ghost')[0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom };
  });
}

interface Opened {
  page: PwPage;
  errors: string[];
}

async function waitFor(page: PwPage, label: string, predicate: () => Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const started = Date.now();
  let last: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last === true) return;
    } catch (error) {
      last = error;
    }
    await page.waitForTimeout(35);
  }
  throw new Error(`waitFor timed out: ${label} (last=${JSON.stringify(last)})`);
}

function closeTo(actual: number, expected: number, tolerance: number, label: string): void {
  expect(Math.abs(actual - expected), `${label}: ${actual} vs ${expected} (±${tolerance})`).toBeLessThanOrEqual(tolerance);
}

/* -------------------------------------------------------------------------- */
/* Host-generated envelopes + browser setup                                   */
/* -------------------------------------------------------------------------- */

let browser: PwBrowser | undefined;
let clientCode = '';
let standScript = '';

let root = '';
let service: DeckService;

let bulletsPreview: Record<string, unknown>;
let bulletsPatch: Record<string, unknown>;
let bulletsUndo: Record<string, unknown>;
let bulletsRedo: Record<string, unknown>;
let twoColPreview: Record<string, unknown>;
let twoColPatch: Record<string, unknown>;
let stepsPreview: Record<string, unknown>;
let compactPreview: Record<string, unknown>;
let freePreview: Record<string, unknown>;
let twoListsPreview: Record<string, unknown>;

const BULLETS_OP = { op: 'moveElement', elementId: 'b2', beforeId: 'b1' };
const TWO_COL_OP = { op: 'moveElement', elementId: 'l2', slot: 'right', beforeId: 'right' };

beforeAll(async () => {
  await ensureClientBuilt();
  clientCode = readFileSync(DIST_FILE, 'utf8');
  standScript = readFileSync(STAND_FILE, 'utf8');
  expect(clientCode.length).toBeGreaterThan(100_000);
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для dnd-browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }

  root = makeTempRoot('prs-dnd-browser-');
  service = new DeckService({ decksRoot: root });

  /* bullets — real 02-bullets source; preview → patch → undo snapshot → redo snapshot. */
  const bulletsSource = readFileSync(BULLETS_REAL, 'utf8');
  writeMiniDeck(root, 'browser-bullets', [{ file: '02-bullets.html', source: bulletsSource }]);
  bulletsPreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'browser-bullets', slideId: 'bullets' }));
  bulletsPatch = payloadOf(await runUi(service, 'prs_slide_patch', { deckId: 'browser-bullets', slideId: 'bullets', ops: [BULLETS_OP], baseHash: bulletsPreview['hash'] }));
  bulletsUndo = payloadOf(
    await runUi(service, 'prs_slide_source_put', { deckId: 'browser-bullets', slideId: 'bullets', source: bulletsPreview['source'], baseHash: bulletsPatch['hash'] }),
  );
  bulletsRedo = payloadOf(
    await runUi(service, 'prs_slide_source_put', { deckId: 'browser-bullets', slideId: 'bullets', source: bulletsPatch['source'], baseHash: bulletsUndo['hash'] }),
  );
  expect(bulletsPatch['changed']).toBe(true);
  expect(bulletsUndo['source']).toBe(bulletsPreview['source']);
  expect(bulletsRedo['source']).toBe(bulletsPatch['source']);

  /* two-col — own multi-element fixture; preview → patch for l2 before the right container. */
  const twoColSource = readDndFixture('two-col-multi.html');
  writeMiniDeck(root, 'browser-two-col', [{ file: '02-two-col.html', source: twoColSource }]);
  twoColPreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'browser-two-col', slideId: 'two-col-dnd' }));
  twoColPatch = payloadOf(await runUi(service, 'prs_slide_patch', { deckId: 'browser-two-col', slideId: 'two-col-dnd', ops: [TWO_COL_OP], baseHash: twoColPreview['hash'] }));
  expect(twoColPatch['changed']).toBe(true);
  expect(String(twoColPatch['source'])).toContain('<p data-slot="right" data-id="l2"');

  /* steps / compact / free / two lists — preview only (no patch may be sent). */
  writeMiniDeck(root, 'browser-steps', [{ file: '02-steps.html', source: readDndFixture('steps.html') }]);
  stepsPreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'browser-steps', slideId: 'dnd-steps' }));
  writeMiniDeck(root, 'browser-compact', [{ file: '02-compact.html', source: readDndFixture('bullets-compact.html') }]);
  compactPreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'browser-compact', slideId: 'bullets-compact' }));
  writeMiniDeck(root, 'browser-free', [{ file: '02-free.html', source: readDndFixture('free.html') }]);
  freePreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'browser-free', slideId: 'free-dnd' }));
  writeMiniDeck(root, 'browser-two-lists', [{ file: '02-two-lists.html', source: readDndFixture('two-col-two-lists.html') }]);
  twoListsPreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'browser-two-lists', slideId: 'two-col-two-lists' }));
}, 120_000);

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

/** Test-only exposure inside the factory; everything else is the unmodified built client.js. */
function instrumentClient(code: string): string {
  const needle = '      return prsPlugin;';
  const hits = code.split(needle).length - 1;
  if (hits !== 1) throw new Error(`dnd-browser: cannot instrument client (return prsPlugin occurrences: ${hits})`);
  const exposure =
    '      window.__prsStandExposed = { prsExtensions: prsExtensions, useSlideWorkbench: useSlideWorkbench, prsParseStaticHtml: prsParseStaticHtml, PRS_OVERLAY_CSS: PRS_OVERLAY_CSS, DICT: DICT };\n' + needle;
  return code.replace(needle, exposure);
}

async function openStand(config: { preview: Record<string, unknown>; plan: Record<string, unknown>; scale?: number }): Promise<Opened> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  const page = await browser.newPage({ viewport: { width: 1100, height: 640 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.setContent(PAGE_HTML);
  await page.addScriptTag({ content: standScript });
  await page.addScriptTag({ content: instrumentClient(clientCode) });
  await page.evaluate((cfg) => {
    const w = globalThis as unknown as StandWin;
    return w.__prsTest.boot(cfg);
  }, config);
  return { page, errors };
}

/* -------------------------------------------------------------------------- */
/* 1. bullets: reorder b2 before b1 via pointer sequence                      */
/* -------------------------------------------------------------------------- */

describe('DnD on the real dist/client.js stand — bullets reorder', () => {
  it('drag b2 to the upper half of b1: ghost + drop-before indicator → one prs_slide_patch with moveElement{b2,beforeId:b1}; overlay cleaned; history recorded', async () => {
    const { page, errors } = await openStand({
      preview: bulletsPreview,
      plan: { preview: bulletsPreview, sourceGet: bulletsPreview, patchResponse: bulletsPatch, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      // Install state: the real feature marked draggable candidates, no history yet.
      let state = await readPageState(page, ['b2']);
      expect(state.dom.candidates).toBeGreaterThanOrEqual(6);
      expect(state.dom.overlayStyles).toBe(1);
      expect(state.store.depth).toBe(0);
      expect(state.hist.canUndo).toBe(false);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);

      const rects = await getRects(page, ['b1', 'b2']);
      const b1 = rects['b1']!;
      const b2 = rects['b2']!;
      // T4.7b m2: the ghost and the insertion line follow the CONTENT boxes.
      const b1Content = await contentBox(page, 'b1');
      const b2Content = await contentBox(page, 'b2');
      const slide = await slideRectOf(page);
      expect(b1Content.width).toBeLessThan(b1.width - 50);
      expect(b2Content.width).toBeLessThan(b2.width - 50);
      const start: [number, number] = [b2.left + b2.width * 0.5, b2.top + b2.height * 0.5];
      const end: [number, number] = [b1.left + b1.width * 0.35, b1.top + b1.height * 0.25];

      await page.mouse.move(start[0], start[1]);
      await page.mouse.down();
      // Below the 4px threshold → still just a press (no ghost/claim).
      await page.mouse.move(start[0] + 2, start[1] + 2);
      await page.waitForTimeout(30);
      state = await readPageState(page, ['b2']);
      expect(state.dom.ghosts).toBe(0);
      expect(state.claims).toBe(0);

      // Past the threshold: drag starts, source is dimmed, ghost follows, click is claimed; self-hover hides the indicator.
      await page.mouse.move(start[0] + 10, start[1] + 10, { steps: 3 });
      await page.waitForTimeout(50);
      state = await readPageState(page, ['b2']);
      expect(state.dom.ghosts).toBe(1);
      expect(state.dom.dragging).toBe(true);
      expect(state.dom.opacity['b2']).toBe('0.5');
      expect(state.claims).toBeGreaterThanOrEqual(1);
      expect(state.dom.indicators).toHaveLength(1);
      expect(state.dom.indicators[0]!.display).toBe('none');
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']); // no patch during the gesture
      // T4.7b m2: the ghost is the content box of b2 (not the full <li> width) and
      // stays clamped inside the 1920×1080 canvas.
      const ghostStart = await ghostRectOf(page);
      expect(ghostStart).not.toBeNull();
      if (ghostStart) {
        closeTo(ghostStart.width, b2Content.width, 2, 'ghost width = b2 content width');
        closeTo(ghostStart.height, b2Content.height, 2, 'ghost height = b2 content height');
        expect(ghostStart.width).toBeLessThan(b2.width - 50);
        expect(ghostStart.left).toBeGreaterThanOrEqual(slide.left - 1);
        expect(ghostStart.top).toBeGreaterThanOrEqual(slide.top - 1);
        expect(ghostStart.left + ghostStart.width).toBeLessThanOrEqual(slide.left + slide.width + 1);
        expect(ghostStart.top + ghostStart.height).toBeLessThanOrEqual(slide.top + slide.height + 1);
      }

      // Hover over the upper half of b1: drop-before line at the top of b1's CONTENT box,
      // spanning the content box width (T4.7b m2), 3 screen px thick (M5).
      await page.mouse.move(end[0], end[1], { steps: 8 });
      await page.waitForTimeout(60);
      state = await readPageState(page, ['b2']);
      const ind = state.dom.indicators[0]!;
      expect(ind.className).toContain('prs-drop-before');
      expect(ind.display).toBe('block');
      closeTo(ind.rect.left, b1Content.left, 2, 'indicator left = b1 CONTENT box left');
      closeTo(ind.rect.top, b1Content.top - 1.5, 2, 'indicator top = content box top − 1.5 px (3 screen px line centred on the edge)');
      closeTo(ind.rect.width, b1Content.width, 3, 'indicator width = b1 CONTENT box width');
      expect(ind.rect.width).toBeLessThan(b1.width - 50); // never the full block/slot width
      expect(ind.rect.height).toBeGreaterThanOrEqual(2.4);
      expect(ind.rect.height).toBeLessThanOrEqual(3.6);
      // The ghost follows the pointer (the pointer stays inside the ghost box).
      // (The ghost is `.prs-drag-ghost` in the overlay; queried separately below.)
      const ghostDuring = await page.evaluate(() => {
        const w = globalThis as unknown as StandWin;
        const el = w.__stand.stage.overlayEl.querySelectorAll('.prs-drag-ghost')[0];
        if (!el) throw new Error('no ghost');
        const r = el.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
      });
      expect(ghostDuring.left).toBeLessThanOrEqual(end[0] + 2);
      expect(ghostDuring.right).toBeGreaterThanOrEqual(end[0] - 2);
      expect(ghostDuring.top).toBeLessThanOrEqual(end[1] + 2);
      expect(ghostDuring.bottom).toBeGreaterThanOrEqual(end[1] - 2);
      expect(ghostDuring.left).toBeGreaterThanOrEqual(slide.left - 1);
      expect(ghostDuring.top).toBeGreaterThanOrEqual(slide.top - 1);
      expect(ghostDuring.right).toBeLessThanOrEqual(slide.left + slide.width + 1);
      expect(ghostDuring.bottom).toBeLessThanOrEqual(slide.top + slide.height + 1);
      // Still exactly one command: no intermediate patches while dragging.
      expect((await readPageState(page)).commands.map((c) => c.name)).toEqual(['prs_slide_preview']);

      // Drop.
      await page.mouse.up();
      await waitFor(page, 'one patch and one history entry', async () => {
        const s = await readPageState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_patch').length === 1 && s.store.depth === 1 && s.wb.pending === false;
      });
      await page.waitForTimeout(40);
      state = await readPageState(page, ['b2']);

      // Exactly one prs_slide_patch with the expected moveElement; no source_put.
      const patchCalls = state.commands.filter((c) => c.name === 'prs_slide_patch');
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]!.args).toEqual({
        deckId: 'browser-bullets',
        slideId: 'bullets',
        ops: [{ op: 'moveElement', elementId: 'b2', beforeId: 'b1' }],
        baseHash: bulletsPreview['hash'],
      });
      expect(state.commands.filter((c) => c.name === 'prs_slide_source_put')).toHaveLength(0);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview', 'prs_slide_patch']);

      // Workbench source/hash came from the host patch response.
      expect(state.wb.source).toBe(bulletsPatch['source']);
      expect(state.wb.hash).toBe(bulletsPatch['hash']);
      expect(state.wb.pending).toBe(false);
      expect(state.notices).toEqual([]);

      // One history entry with the workbench snapshots/ops/inverse; no manual record, label from t('dndMoveLabel').
      expect(state.store).toMatchObject({
        depth: 1,
        redoDepth: 0,
        canUndo: true,
        canRedo: false,
        undoLabel: 'Перемещение перетаскиванием',
        redoLabel: null,
      });
      const entry = state.store.peekUndo!;
      expect(entry).toMatchObject({
        label: 'Перемещение перетаскиванием',
        ops: [{ op: 'moveElement', elementId: 'b2', beforeId: 'b1' }],
        sourceBefore: bulletsPreview['source'],
        sourceAfter: bulletsPatch['source'],
        hashBefore: bulletsPreview['hash'],
        hashAfter: bulletsPatch['hash'],
      });
      expect(Array.isArray(entry['inverse'])).toBe(true);
      expect(Array.isArray(entry['patches'])).toBe(true);
      expect(typeof entry['at']).toBe('number');
      expect(state.hist).toMatchObject({ canUndo: true, canRedo: false, pending: false, undoLabel: 'Перемещение перетаскиванием' });

      // Visual cleanup after the drop: overlay nodes removed, source opacity restored, no dragging class.
      expect(state.dom.ghosts).toBe(0);
      expect(state.dom.indicators).toHaveLength(0);
      expect(state.dom.dragging).toBe(false);
      expect(state.dom.opacity['b2']).toBe('');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 1b. T4.7b m2 — the drag ghost is clamped into the 1920×1080 canvas          */
/* -------------------------------------------------------------------------- */

describe('DnD on the real dist/client.js stand — T4.7b m2 ghost clamped into the canvas', () => {
  it('dragging past the right/bottom canvas edge keeps the whole ghost inside the slide; no indicator and no patch outside', async () => {
    const { page, errors } = await openStand({
      preview: bulletsPreview,
      plan: { preview: bulletsPreview, sourceGet: bulletsPreview, patchResponse: null, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      const rects = await getRects(page, ['b2']);
      const b2 = rects['b2']!;
      const slide = await slideRectOf(page);
      const b2Content = await contentBox(page, 'b2');
      const start: [number, number] = [b2.left + b2.width * 0.5, b2.top + b2.height * 0.5];
      await page.mouse.move(start[0], start[1]);
      await page.mouse.down();
      await page.mouse.move(start[0] + 10, start[1] + 10, { steps: 3 });
      await page.waitForTimeout(40);
      expect((await readPageState(page)).dom.ghosts).toBe(1);

      // Outside the slide on the right/bottom, still inside the viewport.
      const outX = slide.left + slide.width + 30;
      const outY = slide.top + slide.height + 30;
      await page.mouse.move(outX, outY, { steps: 8 });
      await page.waitForTimeout(60);
      const ghost = await ghostRectOf(page);
      expect(ghost).not.toBeNull();
      if (ghost) {
        closeTo(ghost.width, b2Content.width, 2, 'ghost width stays the content box of b2');
        closeTo(ghost.height, b2Content.height, 2, 'ghost height stays the content box of b2');
        // clamped: the right/bottom edges stop at the canvas edge (never outside).
        closeTo(ghost.left + ghost.width, slide.left + slide.width, 1.5, 'ghost right = canvas right');
        closeTo(ghost.top + ghost.height, slide.top + slide.height, 1.5, 'ghost bottom = canvas bottom');
        expect(ghost.left).toBeGreaterThanOrEqual(slide.left - 1);
        expect(ghost.top).toBeGreaterThanOrEqual(slide.top - 1);
      }
      const state = await readPageState(page);
      expect(state.dom.ghosts).toBe(1);
      expect(state.dom.indicators[0]?.display ?? 'none').toBe('none');
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);

      await page.mouse.up();
      await page.waitForTimeout(150);
      const after = await readPageState(page);
      expect(after.dom.ghosts).toBe(0);
      expect(after.dom.dragging).toBe(false);
      expect(after.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
      expect(after.notices).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. two-col: cross-slot drop onto the right group container                 */
/* -------------------------------------------------------------------------- */

describe('DnD on the real dist/client.js stand — two-col cross-slot', () => {
  it('drag l2 onto the upper half of the right group container → one moveElement{l2, slot:right, beforeId:right}; indicator at the container top', async () => {
    const { page, errors } = await openStand({
      preview: twoColPreview,
      plan: { preview: twoColPreview, sourceGet: twoColPreview, patchResponse: twoColPatch, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      const rects = await getRects(page, ['l2', 'right', 'l1', 'r1']);
      const l2 = rects['l2']!;
      const right = rects['right']!;
      const r1 = rects['r1']!;
      // T4.7b m2: placement + indicator follow the CONTENT box of the right group container.
      const rightContent = await contentBox(page, 'right');
      const start: [number, number] = [l2.left + 80, l2.top + 12];
      // Upper half of the right column's content: the hit test lands on the group
      // container `right` (r1 / its text resolve up to the top-level `right`).
      const end: [number, number] = [rightContent.left + rightContent.width * 0.35, rightContent.top + rightContent.height * 0.2];
      expect(end[1]).toBeLessThan(right.top + right.height * 0.5);
      expect(r1.width).toBeGreaterThan(0);

      await page.mouse.move(start[0], start[1]);
      await page.mouse.down();
      await page.mouse.move(start[0] + 10, start[1] + 10, { steps: 3 });
      await page.waitForTimeout(40);
      let state = await readPageState(page, ['l2']);
      expect(state.dom.ghosts).toBe(1);
      expect(state.dom.dragging).toBe(true);
      expect(state.dom.opacity['l2']).toBe('0.5');

      await page.mouse.move(end[0], end[1], { steps: 8 });
      await page.waitForTimeout(60);
      state = await readPageState(page, ['l2']);
      const ind = state.dom.indicators[0]!;
      expect(ind.className).toContain('prs-drop-before');
      expect(ind.display).toBe('block');
      closeTo(ind.rect.left, rightContent.left, 2, 'indicator left = right CONTENT box left');
      closeTo(ind.rect.top, rightContent.top - 1.5, 2, 'indicator top = right CONTENT box top − 1.5 px');
      closeTo(ind.rect.width, rightContent.width, 3, 'indicator width = right CONTENT box width');
      expect(ind.rect.height).toBeGreaterThanOrEqual(2.4);
      expect(ind.rect.height).toBeLessThanOrEqual(3.6);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);

      await page.mouse.up();
      await waitFor(page, 'one two-col patch and one history entry', async () => {
        const s = await readPageState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_patch').length === 1 && s.store.depth === 1 && s.wb.pending === false;
      });
      await page.waitForTimeout(40);
      state = await readPageState(page, ['l2']);
      const patchCalls = state.commands.filter((c) => c.name === 'prs_slide_patch');
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]!.args).toEqual({
        deckId: 'browser-two-col',
        slideId: 'two-col-dnd',
        ops: [{ op: 'moveElement', elementId: 'l2', slot: 'right', beforeId: 'right' }],
        baseHash: twoColPreview['hash'],
      });
      expect(state.wb.source).toBe(twoColPatch['source']);
      expect(state.wb.hash).toBe(twoColPatch['hash']);
      const source = state.wb.source;
      expect(source.indexOf('data-id="l2"')).toBeGreaterThan(source.indexOf('data-id="l1"'));
      expect(source.indexOf('data-id="l2"')).toBeLessThan(source.indexOf('data-id="right"'));
      expect(source).toContain('<p data-slot="right" data-id="l2"');
      const entry = state.store.peekUndo!;
      expect(entry).toMatchObject({ ops: [TWO_COL_OP], sourceBefore: twoColPreview['source'], sourceAfter: twoColPatch['source'], hashBefore: twoColPreview['hash'], hashAfter: twoColPatch['hash'] });
      expect(state.hist).toMatchObject({ canUndo: true, canRedo: false });
      expect(state.notices).toEqual([]);
      expect(state.dom.ghosts).toBe(0);
      expect(state.dom.indicators).toHaveLength(0);
      expect(state.dom.dragging).toBe(false);
      expect(state.dom.opacity['l2']).toBe('');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3–6. refusals: steps, compact HTML, free, cross-list                       */
/* -------------------------------------------------------------------------- */

describe('DnD on the real dist/client.js stand — refusals and free', () => {
  it('steps: dragging step-2 shows the dndStepsDisabled notice, no ghost, no patch, DOM order and source unchanged', async () => {
    const { page, errors } = await openStand({
      preview: stepsPreview,
      plan: { preview: stepsPreview, sourceGet: stepsPreview, patchResponse: null, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      let state = await readPageState(page);
      expect(state.dom.candidates).toBe(0); // steps are never marked as draggable
      expect(state.dom.overlayStyles).toBe(1);
      const rects = await getRects(page, ['step-1', 'step-2']);
      const s1 = rects['step-1']!;
      const s2 = rects['step-2']!;
      const start: [number, number] = [s2.left + s2.width * 0.5, s2.top + s2.height * 0.5];
      const end: [number, number] = [s1.left + s1.width * 0.4, s1.top + s1.height * 0.25];

      await page.mouse.move(start[0], start[1]);
      await page.mouse.down();
      await page.mouse.move(start[0] + 10, start[1] + 10, { steps: 3 });
      await page.waitForTimeout(60);
      state = await readPageState(page);
      expect(state.notices.some((n) => typeof n.text === 'string' && n.text.includes('шаги (steps)') && n.text.includes('data-fragment'))).toBe(true);
      expect(state.notices.every((n) => n.kind === 'info')).toBe(true);
      expect(state.dom.ghosts).toBe(0);
      expect(state.dom.dragging).toBe(false);
      expect(state.claims).toBeGreaterThanOrEqual(1); // the drag gesture claims the following click
      await page.mouse.move(end[0], end[1], { steps: 8 });
      await page.waitForTimeout(50);
      await page.mouse.up();
      await page.waitForTimeout(120);
      state = await readPageState(page);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
      expect(state.store.depth).toBe(0);
      expect(state.wb.source).toBe(stepsPreview['source']);
      expect(state.dom.ghosts).toBe(0);
      expect(state.dom.indicators).toHaveLength(0);
      // DOM was never mutated.
      const domOrder = await page.evaluate(() => {
        const w = globalThis as unknown as StandWin;
        return ['step-1', 'step-2', 'step-3'].map((id) => w.__stand.stage.shadowRoot.querySelector('[data-id="' + id + '"]') !== null);
      });
      expect(domOrder).toEqual([true, true, true]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('compact one-line list: drag c2 → dndCompactHtml notice, no ghost, no patch', async () => {
    const { page, errors } = await openStand({
      preview: compactPreview,
      plan: { preview: compactPreview, sourceGet: compactPreview, patchResponse: null, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      const rects = await getRects(page, ['c1', 'c2']);
      const c1 = rects['c1']!;
      const c2 = rects['c2']!;
      await page.mouse.move(c2.left + c2.width * 0.5, c2.top + c2.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(c2.left + c2.width * 0.5 + 10, c2.top + c2.height * 0.5 + 10, { steps: 3 });
      await page.waitForTimeout(60);
      let state = await readPageState(page);
      expect(state.notices.some((n) => typeof n.text === 'string' && n.text.includes('Компактный HTML'))).toBe(true);
      expect(state.dom.ghosts).toBe(0);
      await page.mouse.move(c1.left + c1.width * 0.3, c1.top + c1.height * 0.25, { steps: 6 });
      await page.waitForTimeout(40);
      await page.mouse.up();
      await page.waitForTimeout(120);
      state = await readPageState(page);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
      expect(state.store.depth).toBe(0);
      expect(state.wb.source).toBe(compactPreview['source']);
      expect(state.dom.ghosts).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('free slide: dragging is not intercepted at all (no claim, no notice, no ghost, no patch)', async () => {
    const { page, errors } = await openStand({
      preview: freePreview,
      plan: { preview: freePreview, sourceGet: freePreview, patchResponse: null, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      let state = await readPageState(page);
      expect(state.dom.candidates).toBe(0);
      const rects = await getRects(page, ['p1', 'p2']);
      const p1 = rects['p1']!;
      const p2 = rects['p2']!;
      await page.mouse.move(p1.left + p1.width * 0.5, p1.top + p1.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(p2.left + p2.width * 0.5, p2.top + p2.height * 0.5, { steps: 8 });
      await page.waitForTimeout(60);
      state = await readPageState(page, ['p1']);
      expect(state.dom.ghosts).toBe(0);
      expect(state.dom.dragging).toBe(false);
      expect(state.claims).toBe(0);
      expect(state.notices).toEqual([]);
      await page.mouse.up();
      await page.waitForTimeout(120);
      state = await readPageState(page);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
      expect(state.store.depth).toBe(0);
      expect(state.wb.source).toBe(freePreview['source']);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('two lists in one slot: drag a1 over b1 (other list) → no indicator, dndCrossListDisabled notice, no patch', async () => {
    const { page, errors } = await openStand({
      preview: twoListsPreview,
      plan: { preview: twoListsPreview, sourceGet: twoListsPreview, patchResponse: null, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      const rects = await getRects(page, ['a1', 'a2', 'b1', 'b2', 'list-a', 'list-b']);
      const a1 = rects['a1']!;
      const b1 = rects['b1']!;
      expect(rects['list-b']!.top).toBeGreaterThan(a1.top + a1.height); // lists are visually separated by margin-top
      const start: [number, number] = [a1.left + a1.width * 0.5, a1.top + a1.height * 0.5];
      const end: [number, number] = [b1.left + b1.width * 0.35, b1.top + b1.height * 0.25];

      await page.mouse.move(start[0], start[1]);
      await page.mouse.down();
      await page.mouse.move(start[0] + 10, start[1] + 10, { steps: 3 });
      await page.waitForTimeout(40);
      let state = await readPageState(page, ['a1']);
      expect(state.dom.ghosts).toBe(1);
      expect(state.dom.opacity['a1']).toBe('0.5');
      await page.mouse.move(end[0], end[1], { steps: 8 });
      await page.waitForTimeout(70);
      state = await readPageState(page, ['a1']);
      // Forbidden target: indicator hidden (the element exists but is not shown).
      expect(state.dom.indicators).toHaveLength(1);
      expect(state.dom.indicators[0]!.display).toBe('none');
      expect((await readPageState(page)).commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
      // T4.7b m1: hovering a forbidden target switches the cursor to not-allowed.
      const forbiddenCursor = await page.evaluate(() => {
        const w = globalThis as unknown as StandWin;
        const b1El = w.__stand.stage.shadowRoot.querySelector('[data-id="b1"]');
        return {
          marked: w.__stand.stage.slideEl.classList.contains('prs-dnd-forbidden'),
          cursor: b1El ? getComputedStyle(b1El as unknown as Element).cursor : '',
        };
      });
      expect(forbiddenCursor.marked).toBe(true);
      expect(forbiddenCursor.cursor).toBe('not-allowed');
      await page.mouse.up();
      await page.waitForTimeout(120);
      state = await readPageState(page, ['a1']);
      // the not-allowed state is cleared with the drag.
      const afterForbidden = await page.evaluate(() => {
        const w = globalThis as unknown as StandWin;
        return w.__stand.stage.slideEl.classList.contains('prs-dnd-forbidden');
      });
      expect(afterForbidden).toBe(false);
      expect(state.notices.some((n) => typeof n.text === 'string' && n.text.includes('только внутри своего списка'))).toBe(true);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
      expect(state.store.depth).toBe(0);
      expect(state.wb.source).toBe(twoListsPreview['source']);
      expect(state.dom.ghosts).toBe(0);
      expect(state.dom.dragging).toBe(false);
      expect(state.dom.opacity['a1']).toBe('');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('Escape, window blur and pointercancel cancel the active drag silently: overlay cleaned, no patch, history empty', async () => {
    const { page, errors } = await openStand({
      preview: bulletsPreview,
      plan: { preview: bulletsPreview, sourceGet: bulletsPreview, patchResponse: bulletsPatch, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      const rects = await getRects(page, ['b1', 'b2']);
      const b1 = rects['b1']!;
      const b2 = rects['b2']!;
      const start: [number, number] = [b2.left + b2.width * 0.5, b2.top + b2.height * 0.5];
      const end: [number, number] = [b1.left + b1.width * 0.35, b1.top + b1.height * 0.25];

      async function startDrag(): Promise<void> {
        await page.mouse.move(start[0], start[1]);
        await page.mouse.down();
        await page.mouse.move(start[0] + 10, start[1] + 10, { steps: 3 });
        await page.waitForTimeout(40);
        await page.mouse.move(end[0], end[1], { steps: 8 });
        await page.waitForTimeout(60);
      }
      async function expectCancelled(): Promise<void> {
        await page.waitForTimeout(60);
        let state = await readPageState(page, ['b2']);
        expect(state.dom.ghosts).toBe(0);
        expect(state.dom.indicators).toHaveLength(0);
        expect(state.dom.dragging).toBe(false);
        expect(state.dom.opacity['b2']).toBe('');
        await page.mouse.up();
        await page.waitForTimeout(120);
        state = await readPageState(page);
        expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
        expect(state.store.depth).toBe(0);
        expect(state.wb.source).toBe(bulletsPreview['source']);
        expect(state.notices).toEqual([]);
      }

      // Escape.
      await startDrag();
      let state = await readPageState(page, ['b2']);
      expect(state.dom.ghosts).toBe(1);
      expect(state.dom.indicators[0]!.display).toBe('block');
      await page.keyboard.press('Escape');
      await expectCancelled();

      // Window blur.
      await startDrag();
      state = await readPageState(page, ['b2']);
      expect(state.dom.ghosts).toBe(1);
      await page.evaluate(() => {
        (globalThis as unknown as { dispatchEvent(event: unknown): void; Event: new (type: string) => unknown }).dispatchEvent(
          new (globalThis as unknown as { Event: new (type: string) => unknown }).Event('blur'),
        );
      });
      await expectCancelled();

      // pointercancel (synthetic on window; the handler checks pointerId when present).
      await startDrag();
      state = await readPageState(page, ['b2']);
      expect(state.dom.ghosts).toBe(1);
      await page.evaluate(() => {
        (globalThis as unknown as { dispatchEvent(event: unknown): void; Event: new (type: string) => unknown }).dispatchEvent(
          new (globalThis as unknown as { Event: new (type: string) => unknown }).Event('pointercancel'),
        );
      });
      await expectCancelled();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 7. undo/redo via real keyboard events after a real DnD drop                */
/* -------------------------------------------------------------------------- */

describe('undo/redo on the real dist/client.js stand — keyboard after a DnD drop', () => {
  it('Ctrl+Z → source_put(sourceBefore, baseHash: hashAfter); Ctrl+Shift+Z → source_put(sourceAfter, baseHash: restored); Ctrl+Z / Ctrl+Y again; historyHook and workbench follow', async () => {
    const sourcePutResponses: Record<string, Record<string, unknown>> = {};
    sourcePutResponses[String(bulletsPreview['source'])] = bulletsUndo;
    sourcePutResponses[String(bulletsPatch['source'])] = bulletsRedo;
    const { page, errors } = await openStand({
      preview: bulletsPreview,
      plan: { preview: bulletsPreview, sourceGet: bulletsPreview, patchResponse: bulletsPatch, sourcePutResponses },
      scale: 0.5,
    });
    try {
      const rects = await getRects(page, ['b1', 'b2']);
      const b1 = rects['b1']!;
      const b2 = rects['b2']!;
      const start: [number, number] = [b2.left + b2.width * 0.5, b2.top + b2.height * 0.5];
      const end: [number, number] = [b1.left + b1.width * 0.35, b1.top + b1.height * 0.25];

      // Real DnD drop first: one patch + one record.
      await page.mouse.move(start[0], start[1]);
      await page.mouse.down();
      await page.mouse.move(start[0] + 10, start[1] + 10, { steps: 3 });
      await page.waitForTimeout(40);
      await page.mouse.move(end[0], end[1], { steps: 8 });
      await page.waitForTimeout(50);
      await page.mouse.up();
      await waitFor(page, 'DnD patch + history record', async () => {
        const s = await readPageState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_patch').length === 1 && s.store.depth === 1 && s.wb.pending === false;
      });
      let state = await readPageState(page);
      expect(state.wb.hash).toBe(bulletsPatch['hash']);
      expect(state.hist).toMatchObject({ canUndo: true, canRedo: false });
      const sourcePut0 = state.commands.filter((c) => c.name === 'prs_slide_source_put').length;
      expect(sourcePut0).toBe(0);

      // Ctrl+Z outside any editor → undo via saveSource snapshot.
      await page.keyboard.press('Control+z');
      await waitFor(page, 'undo source_put + redo stack', async () => {
        const s = await readPageState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_source_put').length === 1 && s.wb.hash === bulletsUndo['hash'] && s.store.redoDepth === 1 && s.store.depth === 0;
      });
      await page.waitForTimeout(40);
      state = await readPageState(page);
      let puts = state.commands.filter((c) => c.name === 'prs_slide_source_put');
      expect(puts).toHaveLength(1);
      expect(puts[0]!.args).toEqual({
        deckId: 'browser-bullets',
        slideId: 'bullets',
        source: bulletsPreview['source'],
        baseHash: bulletsPatch['hash'],
      });
      expect(state.wb.source).toBe(bulletsUndo['source']);
      expect(state.wb.hash).toBe(bulletsUndo['hash']);
      expect(state.hist).toMatchObject({ canUndo: false, canRedo: true, pending: false });
      expect(state.store.peekUndo).toBeNull();
      expect(state.store.peekRedo).toMatchObject({
        sourceBefore: bulletsUndo['source'],
        hashBefore: bulletsUndo['hash'],
        sourceAfter: bulletsPatch['source'],
        hashAfter: bulletsPatch['hash'],
      });
      expect(state.notices).toEqual([]);

      // Ctrl+Shift+Z → redo with the restored canonical hashBefore.
      await page.keyboard.press('Control+Shift+z');
      await waitFor(page, 'redo source_put', async () => {
        const s = await readPageState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_source_put').length === 2 && s.wb.hash === bulletsRedo['hash'] && s.store.depth === 1 && s.store.redoDepth === 0;
      });
      await page.waitForTimeout(40);
      state = await readPageState(page);
      puts = state.commands.filter((c) => c.name === 'prs_slide_source_put');
      expect(puts).toHaveLength(2);
      expect(puts[1]!.args).toEqual({
        deckId: 'browser-bullets',
        slideId: 'bullets',
        source: bulletsPatch['source'],
        baseHash: bulletsUndo['hash'],
      });
      expect(state.wb.source).toBe(bulletsRedo['source']);
      expect(state.wb.hash).toBe(bulletsRedo['hash']);
      expect(state.hist).toMatchObject({ canUndo: true, canRedo: false, pending: false });
      expect(state.store.peekUndo).toMatchObject({ sourceBefore: bulletsUndo['source'], hashBefore: bulletsUndo['hash'], hashAfter: bulletsRedo['hash'] });
      expect(state.notices).toEqual([]);

      // Ctrl+Z then Ctrl+Y again (real key events; redo via the Y binding).
      await page.keyboard.press('Control+z');
      await waitFor(page, 'second undo', async () => {
        const s = await readPageState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_source_put').length === 3 && s.store.redoDepth === 1 && s.wb.hash === bulletsUndo['hash'];
      });
      await page.keyboard.press('Control+y');
      await waitFor(page, 'redo via Ctrl+Y', async () => {
        const s = await readPageState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_source_put').length === 4 && s.store.depth === 1 && s.wb.hash === bulletsRedo['hash'];
      });
      await page.waitForTimeout(40);
      state = await readPageState(page);
      puts = state.commands.filter((c) => c.name === 'prs_slide_source_put');
      expect(puts).toHaveLength(4);
      expect(puts[2]!.args).toMatchObject({ source: bulletsPreview['source'], baseHash: bulletsPatch['hash'] });
      expect(puts[3]!.args).toMatchObject({ source: bulletsPatch['source'], baseHash: bulletsUndo['hash'] });
      expect(state.wb.source).toBe(bulletsRedo['source']);
      expect(state.hist).toMatchObject({ canUndo: true, canRedo: false });
      expect(state.notices).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 8. dispose cleanup                                                         */
/* -------------------------------------------------------------------------- */

describe('DnD dispose on the real dist/client.js stand', () => {
  it('removes the overlay style, cursor classes and window listeners; a drag after dispose sends nothing', async () => {
    const { page, errors } = await openStand({
      preview: bulletsPreview,
      plan: { preview: bulletsPreview, sourceGet: bulletsPreview, patchResponse: bulletsPatch, sourcePutResponses: {} },
      scale: 0.5,
    });
    try {
      let state = await readPageState(page);
      expect(state.dom.candidates).toBeGreaterThanOrEqual(6);
      expect(state.dom.overlayStyles).toBe(1);
      const disposed = await page.evaluate(() => {
        const w = globalThis as unknown as StandWin;
        w.__stand.dispose();
        return {
          candidates: w.__stand.stage.slideEl.querySelectorAll('.prs-dnd-candidate').length,
          overlayStyles: w.__stand.stage.overlayEl.querySelectorAll('[data-prs-dnd]').length,
          ghosts: w.__stand.stage.overlayEl.querySelectorAll('.prs-drag-ghost').length,
        };
      });
      expect(disposed).toEqual({ candidates: 0, overlayStyles: 0, ghosts: 0 });
      await page.waitForTimeout(30);

      // A complete drag after dispose must be ignored (listeners removed).
      const rects = await getRects(page, ['b1', 'b2']);
      const b1 = rects['b1']!;
      const b2 = rects['b2']!;
      await page.mouse.move(b2.left + b2.width * 0.5, b2.top + b2.height * 0.5);
      await page.mouse.down();
      await page.mouse.move(b1.left + b1.width * 0.35, b1.top + b1.height * 0.25, { steps: 8 });
      await page.waitForTimeout(60);
      state = await readPageState(page);
      expect(state.dom.ghosts).toBe(0);
      expect(state.dom.dragging).toBe(false);
      expect(state.claims).toBe(0);
      await page.mouse.up();
      await page.waitForTimeout(120);
      state = await readPageState(page);
      expect(state.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);
      expect(state.store.depth).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* Keep `readText` imported for source-level sanity: host previews echo the canonical file source. */
describe('browser test preconditions', () => {
  it('the precomputed host envelopes are canonical files on disk (temp copies only; fixtures untouched)', () => {
    expect(bulletsPreview['source']).toBe(readText(BULLETS_REAL));
    expect(bulletsUndo['source']).toBe(bulletsPreview['source']);
    expect(bulletsRedo['source']).toBe(bulletsPatch['source']);
    expect(twoColPreview['source']).toBe(readDndFixture('two-col-multi.html'));
  });
});
