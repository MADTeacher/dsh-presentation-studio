/**
 * T4.4 — browser gesture test on the real built client (`dist/client.js`) with
 * the real compiled `15-free` slide (fixtures/decks/basic), real pointer events
 * in Chromium (Playwright) and the real host `prs_slide_patch`.
 *
 * The stand (honest description):
 *   - `dist/client.js` is built by `build-client.mjs` and loaded into the page
 *     through the DSH lazy-CJS entry (`window.__ModuleLoader__.load`). The test
 *     only instruments the factory footer to export `prsInstallFreeBox`,
 *     `PRS_OVERLAY_CSS` and `prsExtensions` (the factory otherwise returns only
 *     the plugin object) — the executed free-box code, geometry, overlay CSS
 *     and translations are the real built ones (`features: 2`, 0 build edits).
 *   - The canvas DOM emulates the T4.1 ShadowSlide structure: shadow root with
 *     the slide `<style>`s + `PRS_OVERLAY_CSS`, `.prs-canvas-stage-root`,
 *     `.prs-shadow-body` (the real `.prs-slide` parsed out of the
 *     `prs_slide_preview` html), `.prs-canvas-overlay`, scaled by 0.5 inside a
 *     1280×720 page. The `surface` object follows the T4.1 README contract:
 *     `getState` returns the real preview `elements/boxes/layout/layoutInfo`,
 *     `applyOps` calls the Node-side `runUiCommand('prs_slide_patch', …)` on a
 *     temp deck copy (one real `prs_slide_patch` per call), then emulates the
 *     T4.1 html lifecycle (updates the DOM inline style/locked attrs, disposes
 *     the old feature, clears the overlay, installs the new one).
 *     React/T4.1's click-to-select is not rendered here; selection is set via
 *     `surface.select(id)` (the T4.1 selection state) — selection/click itself
 *     is covered by T4.1 tests and the free-box VM tests.
 *   - Mouse input is real Playwright `page.mouse` (pointer events with
 *     pointer capture in Chromium): pointer-drag on `badge` and on the `se`
 *     handle, and a real click on «Вернуть в поток».
 *
 * Asserts the T4.4 acceptance contract: a drag sends exactly ONE
 * `prs_slide_patch` with the expected `setBox` on pointerup (none on move),
 * the file changes only in the expected bytes; the resize handle sends the
 * fixed-opposite-corner box; unlock sends `setLocked {locked:false}`.
 * If Chromium is missing the suite FAILS with a hint to run `npm run setup:browser`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT, copyBasicDeck, makeTempRoot, payloadOf, readText, runUi, sha256Hex, tmpFiles } from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const CLIENT_DIST = join(PLUGIN_ROOT, 'dist', 'client.js');
const FREE_SLIDE = 'analysis-toolkit';
const FREE_ORIGINAL = readText(join(REPO_ROOT, 'fixtures', 'decks', 'basic', 'slides', '15-free.html'));
const BADGE_ORIGINAL =
  '<div data-id="badge" class="badge" data-locked="true" style="left: 508px; top: 492px; width: 232px; height: 52px">Invariant first</div>';
const BADGE_MOVED =
  '<div data-id="badge" class="badge" data-locked="true" style="left: 552px; top: 536px; width: 232px; height: 52px">Invariant first</div>';
const BADGE_UNLOCKED = '<div data-id="badge" class="badge">Invariant first</div>';
const CARD_ORIGINAL_OPEN =
  '<div data-id="card-notation" class="panel" data-locked="true" style="left: 96px; top: 176px; width: 520px; height: 350px">';
const CARD_RESIZED_OPEN =
  '<div data-id="card-notation" class="panel" data-locked="true" style="left: 96px; top: 176px; width: 560px; height: 392px">';
/* T4.7b scale-0.35 gesture: +8 viewport px = +22.857 canvas px per axis → right 640, bottom 552. */
const CARD_RESIZED_035_OPEN =
  '<div data-id="card-notation" class="panel" data-locked="true" style="left: 96px; top: 176px; width: 544px; height: 376px">';

/* -------------------------------------------------------------------------- */
/* Minimal Playwright surface (verify has no DOM lib)                          */
/* -------------------------------------------------------------------------- */

interface PwMouse {
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
  click(x: number, y: number): Promise<void>;
}
interface PwPage {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<R>(fn: string): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  exposeFunction(name: string, fn: (raw: string) => Promise<unknown>): Promise<void>;
  mouse: PwMouse;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  waitForTimeout(ms: number): Promise<void>;
  close(): Promise<void>;
}
interface PwBrowser {
  newPage(options?: { viewport?: { width: number; height: number } }): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}
interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}
interface Point {
  x: number;
  y: number;
}
interface StandSnapshot {
  pending: boolean;
  hash: string;
  selected: string[];
  source: string;
  applyOpsCount: number;
  claimClick: number;
  selectCount: number;
  frameVisible: boolean;
  hintVisible: boolean;
  barVisible: boolean;
  unlockVisible: boolean;
  unlockDisabled: boolean;
  unlockText: string | null;
  guideVVisible: boolean;
  guideHVisible: boolean;
  guideVLeft: string;
  guideHTop: string;
  frame: { left: string; top: string; width: string; height: string };
  handles: Record<
    string,
    {
      visible: boolean;
      left: string;
      top: string;
      ariaLabel: string | null;
      className: string;
      role: string | null;
      tabIndex: string | null;
      ariaHidden: string | null;
      width: string;
      height: string;
      dotWidth: string;
      dotHeight: string;
      dotBorder: string;
    }
  >;
  boxes: Record<string, { left: string; top: string; width: string; height: string; dataLocked: string | null }>;
  stateBoxes: Record<string, Rect>;
  stateElements: Array<{ id: string; locked: boolean }>;
}
interface PatchCall {
  ops: unknown[];
  baseHash: string;
}

const playwright = (await import('playwright')) as unknown as PwApi;

const STAND_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;} ' +
  '#stage{position:absolute;left:0;top:0;width:1920px;height:1080px;transform:scale(0.5);transform-origin:top left;} ' +
  '#shadow-host{width:1920px;height:1080px;}</style></head><body><div id="stage"><div id="shadow-host"></div></div></body></html>';

/**
 * Page-side stand setup. Reads `globalThis.__standData` (set by the test),
 * parses the real `prs_slide_preview` html exactly like `prsParseStaticHtml`
 * (styles + `.prs-slide` outerHTML), builds the T4.1 shadow structure and
 * installs the real exported `prsInstallFreeBox` with a surface object.
 */
const STAND_SETUP_JS = `(() => {
  const data = globalThis.__standData;
  const w = globalThis;
  const exported = w.__prsFreeBoxExport;
  const host = w.document.getElementById('shadow-host');
  const root = host.attachShadow({ mode: 'open' });
  const parsed = new w.DOMParser().parseFromString(data.html, 'text/html');
  const styles = [];
  const styleNodes = parsed.querySelectorAll('style');
  for (let i = 0; i < styleNodes.length; i += 1) styles.push(styleNodes[i].textContent || '');
  const slideHtml = parsed.querySelector('.prs-slide').outerHTML;
  for (const css of styles) {
    const style = w.document.createElement('style');
    style.textContent = css;
    root.appendChild(style);
  }
  const overlayStyle = w.document.createElement('style');
  overlayStyle.textContent = exported.overlayCss;
  root.appendChild(overlayStyle);
  const stageRoot = w.document.createElement('div');
  stageRoot.className = 'prs-canvas-stage-root';
  const bodyEl = w.document.createElement('div');
  bodyEl.className = 'prs-shadow-body';
  bodyEl.innerHTML = slideHtml;
  const overlay = w.document.createElement('div');
  overlay.className = 'prs-canvas-overlay';
  stageRoot.appendChild(bodyEl);
  stageRoot.appendChild(overlay);
  root.appendChild(stageRoot);
  const slideEl = bodyEl.querySelector('.prs-slide');
  const state = {
    layout: data.layout,
    layoutInfo: data.layoutInfo,
    busy: false,
    readOnly: false,
    pending: false,
    editing: false,
    selected: [],
    elements: data.elements,
    boxes: data.boxes,
    source: data.source,
    hash: data.hash,
  };
  const calls = { applyOps: [], claimClick: 0, select: [] };
  const ru = (exported.extensions && exported.extensions.extraDict && exported.extensions.extraDict.ru) || {};
  let dispose = null;
  const SURFACE = 'free-box-browser-stand';
  function nodeFor(id) {
    return slideEl.querySelector('[data-id="' + id + '"]');
  }
  /* Emulates what the new host html would look like for the box/locked part
     (T4.1 re-renders the slide from the new html after a successful applyOps). */
  function emulateNewHtml(boxes, elements) {
    for (const el of elements) {
      const node = nodeFor(el.id);
      if (!node) continue;
      if (el.locked === true && boxes[el.id]) {
        node.setAttribute('data-locked', 'true');
        node.style.left = boxes[el.id].left + 'px';
        node.style.top = boxes[el.id].top + 'px';
        node.style.width = boxes[el.id].width + 'px';
        node.style.height = boxes[el.id].height + 'px';
      } else if (el.locked !== true) {
        node.removeAttribute('data-locked');
        node.style.left = '';
        node.style.top = '';
        node.style.width = '';
        node.style.height = '';
      }
    }
  }
  function install() {
    if (dispose) {
      dispose();
      dispose = null;
    }
    while (overlay.firstChild) overlay.removeChild(overlay.firstChild);
    dispose = exported.install(surface);
    return typeof dispose === 'function';
  }
  const surface = {
    shadowRoot: root,
    slideEl: slideEl,
    overlayEl: overlay,
    getScale: () => (typeof data.scale === 'number' && data.scale > 0 ? data.scale : 0.5),
    getState: () => ({
      layout: state.layout,
      layoutInfo: state.layoutInfo,
      busy: state.busy,
      readOnly: state.readOnly,
      pending: state.pending,
      editing: state.editing,
      selected: state.selected.slice(),
      elements: state.elements,
      boxes: state.boxes,
      source: state.source,
      hash: state.hash,
      __stand: SURFACE,
    }),
    applyOps: async (ops, opts) => {
      calls.applyOps.push({ ops: ops, opts: opts || null });
      state.pending = true;
      const env = await w.__prsPatch(JSON.stringify({ ops: ops, baseHash: state.hash }));
      state.pending = false;
      if (env && env.ok === true) {
        state.hash = env.hash;
        state.boxes = env.boxes;
        state.elements = env.elements;
        state.source = env.source;
        state.layout = env.layout;
        state.layoutInfo = env.layoutInfo;
        emulateNewHtml(state.boxes, state.elements);
        /* T4.1 html lifecycle: new html → old feature disposed, overlay cleared,
           feature installed again on the new content. */
        install();
      }
      return env;
    },
    claimClick: () => {
      calls.claimClick += 1;
    },
    select: (id, additive) => {
      calls.select.push([id, additive === true]);
      if (id === null || id === undefined) state.selected = [];
      else if (additive === true) state.selected = state.selected.includes(id) ? state.selected.filter((x) => x !== id) : state.selected.concat([id]);
      else state.selected = [id];
    },
    t: (key, arg) => {
      let value = ru[key] === undefined ? key : ru[key];
      if (arg !== undefined) value = String(value).replace('{0}', String(arg));
      return value;
    },
    notify: () => {},
  };
  w.__stand = {
    state: state,
    calls: calls,
    surface: surface,
    slide: slideEl,
    overlay: overlay,
    shadowRoot: root,
    install: install,
    dispose: () => {
      if (dispose) {
        dispose();
        dispose = null;
      }
    },
  };
  install();
  return true;
})()`;

const READ_STAND_JS = `(() => {
  const st = globalThis.__stand;
  const ov = st.overlay;
  const q = (sel) => ov.querySelector(sel);
  const vis = (n) => !!n && n.style.display !== 'none';
  const frame = q('[data-prs-free="frame"]');
  const bar = q('[data-prs-free="bar"]');
  const hint = q('[data-prs-free="hint"]');
  const unlock = q('[data-prs-free="unlock"]');
  const gv = q('[data-prs-free="guide-v"]');
  const gh = q('[data-prs-free="guide-h"]');
  const handles = {};
  for (const dir of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
    const h = q('[data-prs-free-handle="' + dir + '"]');
    handles[dir] = {
      visible: vis(h),
      left: h ? h.style.left : '',
      top: h ? h.style.top : '',
      ariaLabel: h ? h.getAttribute('aria-label') : null,
      className: h ? h.className : '',
      role: h ? h.getAttribute('role') : null,
      tabIndex: h ? h.getAttribute('tabindex') : null,
      ariaHidden: h ? h.getAttribute('aria-hidden') : null,
      width: h ? h.style.width : '',
      height: h ? h.style.height : '',
      dotWidth: h && h.children[0] ? h.children[0].style.width : '',
      dotHeight: h && h.children[0] ? h.children[0].style.height : '',
      dotBorder: h && h.children[0] ? h.children[0].style.borderWidth : '',
    };
  }
  const boxes = {};
  for (const id of ['badge', 'card-notation', 'title']) {
    const n = st.slide.querySelector('[data-id="' + id + '"]');
    boxes[id] = {
      left: n ? n.style.left : '',
      top: n ? n.style.top : '',
      width: n ? n.style.width : '',
      height: n ? n.style.height : '',
      dataLocked: n ? n.getAttribute('data-locked') : null,
    };
  }
  return {
    pending: st.state.pending === true,
    hash: st.state.hash,
    selected: st.state.selected.slice(),
    source: st.state.source,
    applyOpsCount: st.calls.applyOps.length,
    claimClick: st.calls.claimClick,
    selectCount: st.calls.select.length,
    frameVisible: vis(frame),
    hintVisible: vis(hint),
    barVisible: vis(bar),
    unlockVisible: vis(unlock),
    unlockDisabled: !!unlock && unlock.disabled === true,
    unlockText: unlock ? unlock.textContent : null,
    guideVVisible: vis(gv),
    guideHVisible: vis(gh),
    guideVLeft: gv ? gv.style.left : '',
    guideHTop: gh ? gh.style.top : '',
    frame: {
      left: frame ? frame.style.left : '',
      top: frame ? frame.style.top : '',
      width: frame ? frame.style.width : '',
      height: frame ? frame.style.height : '',
    },
    handles: handles,
    boxes: boxes,
    stateBoxes: st.state.boxes,
    stateElements: st.state.elements.map((e) => ({ id: e.id, locked: e.locked === true })),
  };
})()`;

/* -------------------------------------------------------------------------- */
/* Suite setup                                                                 */
/* -------------------------------------------------------------------------- */

let browser: PwBrowser | undefined;
let clientSource = '';
let instrumentedClient = '';
let root = '';
let service: DeckService;

interface StandData {
  html: string;
  layout: string;
  layoutInfo: unknown;
  elements: unknown[];
  boxes: Record<string, Rect>;
  source: string;
  hash: string;
  /** Canvas scale of the stand (default 0.5; T4.7b uses 0.35 for the M5 gesture). */
  scale?: number;
}

interface OpenedStand {
  page: PwPage;
  patchCalls: PatchCall[];
  errors: string[];
}

/** Builds the stand page for a fresh temp deck copy and returns the preview payload. */
async function openStand(deckId: string, options: { scale?: number } = {}): Promise<{ stand: OpenedStand; preview: Record<string, unknown> }> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  const scale = typeof options.scale === 'number' && options.scale > 0 ? options.scale : 0.5;
  copyBasicDeck(root, deckId);
  const preview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId, slideId: FREE_SLIDE }));
  const data: StandData = {
    html: String(preview['html']),
    layout: String(preview['layout']),
    layoutInfo: preview['layoutInfo'],
    elements: preview['elements'] as unknown[],
    boxes: preview['boxes'] as Record<string, Rect>,
    source: String(preview['source']),
    hash: String(preview['hash']),
    scale: scale,
  };
  expect(data.layout).toBe('free');
  expect(data.hash).toMatch(/^[0-9a-f]{64}$/);
  expect(readText(join(root, deckId, 'slides', '15-free.html'))).toBe(FREE_ORIGINAL);

  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  const patchCalls: PatchCall[] = [];
  await page.exposeFunction('__prsPatch', async (raw: string) => {
    const args = JSON.parse(raw) as { ops: unknown[]; baseHash: string };
    patchCalls.push({ ops: args.ops, baseHash: args.baseHash });
    return await runUi(service, 'prs_slide_patch', { deckId, slideId: FREE_SLIDE, ops: args.ops, baseHash: args.baseHash });
  });
  await page.setContent(STAND_HTML);
  await page.evaluate((value: number) => {
    const stage = document.getElementById('stage');
    if (stage) stage.style.transform = 'scale(' + value + ')';
  }, scale);
  await page.addScriptTag({
    content: "window.__ModuleLoader__ = { load: function (def) { window.__prsFactory = def.factory; } };",
  });
  await page.addScriptTag({ content: instrumentedClient });
  const factoryOk = await page.evaluate<string>(
    `(() => {
      const fakeReact = { createElement: function () { return null; }, Fragment: 'fragment' };
      const fakeReactDom = { createPortal: function (node) { return node; } };
      const req = function (name) {
        if (name === 'react') return fakeReact;
        if (name === 'react-dom') return fakeReactDom;
        throw new Error('unexpected require: ' + name);
      };
      window.__prsPlugin = window.__prsFactory(req);
      const e = window.__prsFreeBoxExport;
      return e && typeof e.install === 'function' && typeof e.overlayCss === 'string' && e.overlayCss.indexOf('.prs-free-handle') !== -1 ? 'ok' : 'missing';
    })()`,
  );
  expect(factoryOk).toBe('ok');

  await page.evaluate((value: unknown) => {
    (globalThis as unknown as { __standData: unknown }).__standData = value;
  }, data);
  const setupOk = await page.evaluate<boolean>(STAND_SETUP_JS);
  expect(setupOk).toBe(true);

  return { stand: { page, patchCalls, errors }, preview };
}

async function readStand(page: PwPage): Promise<StandSnapshot> {
  return page.evaluate<StandSnapshot>(READ_STAND_JS);
}

async function waitForStand(page: PwPage, check: (snapshot: StandSnapshot) => boolean, timeoutMs = 8000): Promise<StandSnapshot> {
  const started = Date.now();
  let last: StandSnapshot | null = null;
  while (Date.now() - started < timeoutMs) {
    last = await readStand(page);
    if (check(last)) return last;
    await page.waitForTimeout(25);
  }
  throw new Error(`stand condition was not met in ${timeoutMs} ms; last snapshot: ${JSON.stringify(last)}`);
}

async function waitUntil(check: () => boolean, timeoutMs = 15000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });
  }
  throw new Error(`condition was not met in ${timeoutMs} ms`);
}

async function elementCenter(page: PwPage, selector: string): Promise<Point> {
  const point = await page.evaluate<Point>(
    `(() => {
      const root = globalThis.__stand.shadowRoot;
      const node = root.querySelector(${JSON.stringify(selector)});
      if (!node) throw new Error('element not found: ' + ${JSON.stringify(selector)});
      const r = node.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
  return point;
}

/** Viewport `getBoundingClientRect()` of an element inside the stand's shadow root. */
async function elementRect(page: PwPage, selector: string): Promise<Rect> {
  return page.evaluate<Rect>(
    `(() => {
      const root = globalThis.__stand.shadowRoot;
      const node = root.querySelector(${JSON.stringify(selector)});
      if (!node) throw new Error('element not found: ' + ${JSON.stringify(selector)});
      const r = node.getBoundingClientRect();
      return { left: r.left, top: r.top, width: r.width, height: r.height };
    })()`,
  );
}

/** Selects an element through the surface (T4.1 selection state) and waits for the handles. */
async function selectElement(page: PwPage, id: string): Promise<StandSnapshot> {
  await page.evaluate(`globalThis.__stand.surface.select(${JSON.stringify(id)})`);
  return waitForStand(page, (snapshot) => snapshot.frameVisible && snapshot.handles['se']?.visible === true);
}

beforeAll(async () => {
  await ensureClientBuilt();
  clientSource = readFileSync(CLIENT_DIST, 'utf8');
  expect(clientSource.length).toBeGreaterThan(100_000);
  // T4.4 is picked up by the T4.1 build without script edits (`features: 2`: geometry + index).
  expect(clientSource).toContain('function prsInstallFreeBox');
  expect(clientSource).toContain('function prsFreeResolveBox');
  // T4.6: the non-editor client body is minified — registration is the compact form.
  expect(clientSource).toContain('prsExtensions.canvasFeatures.push({id:PRS_FREE_BOX_FEATURE,install:prsInstallFreeBox})');

  // Instrumentation only: expose the feature factory / overlay CSS / extension
  // registry that live in the factory closure (the factory still returns prsPlugin).
  const footer = '      return prsPlugin;';
  const at = clientSource.lastIndexOf(footer);
  if (at === -1) throw new Error('dist/client.js: factory footer "return prsPlugin;" not found — the test instrumentation needs updating');
  const exportLine =
    '      globalThis.__prsFreeBoxExport = { install: prsInstallFreeBox, overlayCss: PRS_OVERLAY_CSS, extensions: prsExtensions };\n';
  instrumentedClient = clientSource.slice(0, at) + exportLine + clientSource.slice(at);

  root = makeTempRoot('prs-free-box-browser-');
  service = new DeckService({ decksRoot: root });
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для free-box-browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe('free-box browser gestures on the real dist/client.js + compiled 15-free (Playwright)', () => {
  it('pointer-drag on badge: handles/bar appear, preview follows, ONE prs_slide_patch with the expected snapped setBox on pointerup, nothing on move; file and state updated', async () => {
    const deckId = 'browser-drag';
    const { stand, preview } = await openStand(deckId);
    const { page, patchCalls, errors } = stand;
    try {
      const initial = await readStand(page);
      expect(initial.hintVisible).toBe(true);
      expect(initial.frameVisible).toBe(false);
      expect(initial.barVisible).toBe(false);
      expect(initial.handles['se']?.visible).toBe(false);
      expect(initial.hintVisible && initial.frameVisible).toBe(false);

      // Select the locked top-level badge (T4.1 selection state; no click handler in this stand).
      const selected = await selectElement(page, 'badge');
      expect(selected.selected).toEqual(['badge']);
      expect(selected.frameVisible).toBe(true);
      expect(selected.barVisible).toBe(true);
      expect(selected.unlockVisible).toBe(true);
      expect(selected.unlockText).toBe('Вернуть в поток');
      expect(selected.unlockDisabled).toBe(false);
      // T4.7b m6: a selected top-level element hides the hint (the top strip is reserved for the bar).
      expect(selected.hintVisible).toBe(false);
      expect(selected.frame).toEqual({ left: '508px', top: '492px', width: '232px', height: '52px' });
      for (const dir of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) expect(selected.handles[dir]?.visible, dir).toBe(true);
      // T4.7b M5: the hit area is 24 SCREEN px (48 canvas px at 0.5), the visible dot 14 screen px (28 canvas px).
      expect(selected.handles['nw']).toMatchObject({ left: '508px', top: '492px', width: '48px', height: '48px', role: 'button', tabIndex: '0' });
      expect(selected.handles['nw']?.ariaHidden).toBeNull();
      expect(selected.handles['nw']?.className).toBe('prs-free-handle prs-free-handle-nw');
      expect(selected.handles['nw']?.ariaLabel).toBe('Изменить размер: левый верхний угол');
      expect(selected.handles['nw']?.dotWidth).toBe('28px');
      expect(selected.handles['nw']?.dotHeight).toBe('28px');
      expect(selected.handles['nw']?.dotBorder).toBe('4px');
      expect(selected.handles['se']).toMatchObject({ left: '740px', top: '544px' });
      expect(selected.guideVVisible).toBe(false);
      expect(selected.guideHVisible).toBe(false);

      const badgeCenter = await elementCenter(page, '[data-id="badge"]');
      // At 0.5 scale: canvas (508..740, 492..544) → viewport (254..370, 246..272).
      expect(Math.round(badgeCenter.x)).toBe(312);
      expect(Math.round(badgeCenter.y)).toBe(259);

      await page.mouse.move(badgeCenter.x, badgeCenter.y);
      await page.mouse.down();
      // +8 viewport px (below the end position) → +16 canvas px each axis: move starts, still no request.
      await page.mouse.move(badgeCenter.x + 8, badgeCenter.y + 8, { steps: 2 });
      const started = await readStand(page);
      expect(started.applyOpsCount).toBe(0);
      expect(patchCalls).toHaveLength(0);
      expect(started.boxes['badge']?.left).not.toBe('508px'); // optimistic inline style moved

      // End at +20/+20 viewport px = +40/+40 canvas px.
      // left 508+40=548 → grid 552; top 492+40=532 → grid 536 (neither near a guide).
      await page.mouse.move(badgeCenter.x + 20, badgeCenter.y + 20, { steps: 4 });
      const during = await readStand(page);
      expect(during.applyOpsCount).toBe(0);
      expect(patchCalls).toHaveLength(0);
      expect(during.boxes['badge']).toMatchObject({ left: '552px', top: '536px', width: '232px', height: '52px', dataLocked: 'true' });
      expect(during.frame).toEqual({ left: '552px', top: '536px', width: '232px', height: '52px' });
      expect(during.handles['se']).toMatchObject({ left: '784px', top: '588px', visible: true });
      expect(during.guideVVisible).toBe(false);
      expect(during.guideHVisible).toBe(false);
      expect(patchCalls).toHaveLength(0);

      await page.mouse.up();
      await waitUntil(() => patchCalls.length === 1);
      const expected = FREE_ORIGINAL.replace(BADGE_ORIGINAL, BADGE_MOVED);
      expect(expected).not.toBe(FREE_ORIGINAL);
      const expectedHash = sha256Hex(expected);
      const done = await waitForStand(
        page,
        (snapshot) =>
          snapshot.applyOpsCount === 1 &&
          snapshot.frameVisible === true &&
          snapshot.handles['se']?.visible === true &&
          snapshot.boxes['badge']?.left === '552px' &&
          snapshot.hash === expectedHash,
        );
      expect(done.applyOpsCount).toBe(1);
      expect(done.claimClick).toBeGreaterThanOrEqual(1);
      expect(done.selected).toEqual(['badge']);
      expect(done.frame).toEqual({ left: '552px', top: '536px', width: '232px', height: '52px' });
      expect(done.handles['nw']).toMatchObject({ left: '552px', top: '536px' });
      expect(done.handles['se']).toMatchObject({ left: '784px', top: '588px' });
      expect(done.boxes['badge']).toEqual({ left: '552px', top: '536px', width: '232px', height: '52px', dataLocked: 'true' });
      expect(done.guideVVisible).toBe(false);
      expect(done.guideHVisible).toBe(false);
      expect(done.barVisible).toBe(true);
      expect(done.stateBoxes['badge']).toEqual({ left: 552, top: 536, width: 232, height: 52 });
      expect(done.pending).toBe(false);
      expect(errors).toEqual([]);

      // exactly ONE prs_slide_patch: the expected setBox, baseHash = the initial canonical hash.
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]).toEqual({
        ops: [{ op: 'setBox', elementId: 'badge', box: { left: 552, top: 536, width: 232, height: 52 } }],
        baseHash: String(preview['hash']),
      });

      // the file: only the badge line changed; exact ADR-04 format; all other bytes intact.
      const actual = readText(join(root, deckId, 'slides', '15-free.html'));
      expect(actual).toBe(expected);
      expect(actual).toContain('data-id="badge" class="badge" data-locked="true" style="left: 552px; top: 536px; width: 232px; height: 52px"');
      expect(actual.split('\n').filter((line) => line !== BADGE_MOVED)).toEqual(FREE_ORIGINAL.split('\n').filter((line) => line !== BADGE_ORIGINAL));
      expect(done.hash).toBe(expectedHash);
      expect(done.source).toBe(expected);

      // no second request after the gesture.
      await page.waitForTimeout(350);
      expect(patchCalls).toHaveLength(1);
      expect((await readStand(page)).applyOpsCount).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('pointer-drag on the SE handle: no move, fixed left/top corner, preview + ONE prs_slide_patch with the resized setBox; file updated', async () => {
    const deckId = 'browser-resize';
    const { stand, preview } = await openStand(deckId);
    const { page, patchCalls, errors } = stand;
    try {
      const selected = await selectElement(page, 'card-notation');
      expect(selected.selected).toEqual(['card-notation']);
      expect(selected.frame).toEqual({ left: '96px', top: '176px', width: '520px', height: '350px' });
      // se anchor = (left+width, top+height) = (616, 526) canvas → (308, 263) viewport.
      expect(selected.handles['se']).toMatchObject({ left: '616px', top: '526px', visible: true });
      const seCenter = await elementCenter(page, '[data-prs-free-handle="se"]');
      expect(Math.round(seCenter.x)).toBe(308);
      expect(Math.round(seCenter.y)).toBe(263);

      await page.mouse.move(seCenter.x, seCenter.y);
      await page.mouse.down();
      // +20/+20 viewport px = +40/+40 canvas px on the moving right/bottom edges:
      // right 616+40=656 → grid 656 (width 560); bottom 526+40=566 → grid 568 (height 392).
      await page.mouse.move(seCenter.x + 20, seCenter.y + 20, { steps: 4 });
      const during = await readStand(page);
      expect(during.applyOpsCount).toBe(0);
      expect(patchCalls).toHaveLength(0);
      expect(during.boxes['card-notation']).toMatchObject({ left: '96px', top: '176px', width: '560px', height: '392px', dataLocked: 'true' });
      expect(during.frame).toEqual({ left: '96px', top: '176px', width: '560px', height: '392px' });
      expect(during.handles['se']).toMatchObject({ left: '656px', top: '568px', visible: true });
      expect(during.handles['nw']).toMatchObject({ left: '96px', top: '176px' });
      expect(during.selectCount).toBe(selected.selectCount); // resize never re-selects / starts a move
      expect(during.guideVVisible).toBe(false);
      expect(during.guideHVisible).toBe(false);

      await page.mouse.up();
      await waitUntil(() => patchCalls.length === 1);
      const expected = FREE_ORIGINAL.replace(CARD_ORIGINAL_OPEN, CARD_RESIZED_OPEN);
      expect(expected).not.toBe(FREE_ORIGINAL);
      const done = await waitForStand(
        page,
        (snapshot) =>
          snapshot.applyOpsCount === 1 &&
          snapshot.frameVisible === true &&
          snapshot.boxes['card-notation']?.width === '560px' &&
          snapshot.hash === sha256Hex(expected),
      );
      expect(done.claimClick).toBeGreaterThanOrEqual(1);
      expect(done.selected).toEqual(['card-notation']);
      expect(done.selectCount).toBe(selected.selectCount);
      expect(done.handles['se']).toMatchObject({ left: '656px', top: '568px', visible: true });
      expect(done.handles['nw']).toMatchObject({ left: '96px', top: '176px', visible: true });
      expect(done.barVisible).toBe(true);
      expect(done.boxes['card-notation']).toEqual({ left: '96px', top: '176px', width: '560px', height: '392px', dataLocked: 'true' });
      expect(done.stateBoxes['card-notation']).toEqual({ left: 96, top: 176, width: 560, height: 392 });
      expect(errors).toEqual([]);

      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]).toEqual({
        ops: [{ op: 'setBox', elementId: 'card-notation', box: { left: 96, top: 176, width: 560, height: 392 } }],
        baseHash: String(preview['hash']),
      });
      const actual = readText(join(root, deckId, 'slides', '15-free.html'));
      expect(actual).toBe(expected);
      // the opposite corner (left/top) is fixed: only the width/height numbers changed.
      expect(actual).toContain('data-id="card-notation" class="panel" data-locked="true" style="left: 96px; top: 176px; width: 560px; height: 392px"');
      expect(actual.split('\n').filter((line) => !line.includes('data-id="card-notation"'))).toEqual(
        FREE_ORIGINAL.split('\n').filter((line) => !line.includes('data-id="card-notation"')),
      );

      await page.waitForTimeout(350);
      expect(patchCalls).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('real click on «Вернуть в поток»: ONE prs_slide_patch with setLocked false; data-locked + box style removed from the file; bar disappears, selection/handles stay', async () => {
    const deckId = 'browser-unlock';
    const { stand, preview } = await openStand(deckId);
    const { page, patchCalls, errors } = stand;
    try {
      const selected = await selectElement(page, 'badge');
      expect(selected.barVisible).toBe(true);
      expect(selected.unlockVisible).toBe(true);
      expect(selected.unlockText).toBe('Вернуть в поток');
      const buttonCenter = await elementCenter(page, '[data-prs-free="unlock"]');

      await page.mouse.click(buttonCenter.x, buttonCenter.y);
      await waitUntil(() => patchCalls.length === 1);
      const expected = FREE_ORIGINAL.replace(BADGE_ORIGINAL, BADGE_UNLOCKED);
      expect(expected).not.toBe(FREE_ORIGINAL);
      const done = await waitForStand(
        page,
        (snapshot) =>
          snapshot.applyOpsCount === 1 &&
          snapshot.barVisible === false &&
          snapshot.frameVisible === true &&
          snapshot.boxes['badge']?.dataLocked === null &&
          snapshot.hash === sha256Hex(expected),
      );
      expect(done.claimClick).toBeGreaterThanOrEqual(1);
      expect(done.selected).toEqual(['badge']); // selection is preserved
      expect(done.barVisible).toBe(false);
      expect(done.unlockVisible).toBe(false);
      expect(done.frameVisible).toBe(true);
      expect(done.handles['se']?.visible).toBe(true);
      // the in-flow box replaces the old absolute one; handles sit on it.
      const flowBox = done.stateBoxes['badge'];
      expect(flowBox).toBeDefined();
      if (flowBox) {
        // the client rounds measured boxes for the overlay / setBox (e.g. 49.59375 → 50).
        const rounded = {
          left: Math.round(flowBox.left),
          top: Math.round(flowBox.top),
          width: Math.round(flowBox.width),
          height: Math.round(flowBox.height),
        };
        expect(done.frame).toEqual({ left: rounded.left + 'px', top: rounded.top + 'px', width: rounded.width + 'px', height: rounded.height + 'px' });
        expect(flowBox.left).toBeGreaterThanOrEqual(0);
        expect(flowBox.top).toBeGreaterThanOrEqual(0);
        expect(flowBox.left + flowBox.width).toBeLessThanOrEqual(1920);
        expect(flowBox.top + flowBox.height).toBeLessThanOrEqual(1080);
        // T4.7b M4: the unlocked badge is a content-sized pill at its designed spot
        // (inline-block + width:auto + flow-safe margins), NOT a full-width strip.
        expect(flowBox.width).toBeGreaterThanOrEqual(150);
        expect(flowBox.width).toBeLessThan(320);
        expect(flowBox.height).toBeGreaterThanOrEqual(40);
        expect(flowBox.height).toBeLessThan(70);
        expect(Math.round(flowBox.left)).toBe(508);
        expect(Math.round(flowBox.top)).toBe(492);
      }
      // T4.7b M4 golden: after «Вернуть в поток» the host preview has no lint issues
      // (no L003 overlap, no L013 off-canvas, no L001/L002 overflow).
      const afterUnlock = payloadOf(await runUi(service, 'prs_slide_preview', { deckId, slideId: FREE_SLIDE }));
      const afterLint = afterUnlock['lint'] as { errors: number; warnings: number; issues: unknown[] };
      expect(afterLint.issues).toEqual([]);
      expect(afterLint.errors).toBe(0);
      // ...and the DOM badge does not overlap the heading: the title ends well above the badge.
      const titleRect = await elementRect(page, '[data-id="title"]');
      const badgeRect = await elementRect(page, '[data-id="badge"]');
      expect(titleRect.top + titleRect.height).toBeLessThanOrEqual(badgeRect.top);
      expect(badgeRect.left).toBeCloseTo(508 * 0.5, 0);
      // full-width would be 960 viewport px at 0.5; the pill is ~99 screen px wide.
      expect(badgeRect.width).toBeLessThan(160);
      expect(badgeRect.width).toBeGreaterThan(80);
      expect(done.stateElements.find((el) => el.id === 'badge')?.locked).toBe(false);
      expect(errors).toEqual([]);

      // exactly ONE prs_slide_patch: setLocked {elementId:'badge', locked:false} on the initial hash.
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]).toEqual({
        ops: [{ op: 'setLocked', elementId: 'badge', locked: false }],
        baseHash: String(preview['hash']),
      });
      const actual = readText(join(root, deckId, 'slides', '15-free.html'));
      expect(actual).toBe(expected);
      expect(actual).not.toContain('style=""');
      expect(actual.split('\n').filter((line) => line !== BADGE_UNLOCKED)).toEqual(
        FREE_ORIGINAL.split('\n').filter((line) => line !== BADGE_ORIGINAL),
      );
      expect(actual.split('\n').find((line) => line.startsWith('<div data-id="badge"'))).toBe(BADGE_UNLOCKED);

      await page.waitForTimeout(350);
      expect(patchCalls).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('T4.7b M5/m6/m8: at scale 0.35 the visual handle is ≥ 14 screen px, its hit area ≥ 24 screen px (pressing the padding, outside the dot, still resizes), frames/bar/hint are ≥ 2 / ≥ 12 screen px and the bar does not cover the heading', async () => {
    const deckId = 'browser-scale-035';
    const { stand, preview } = await openStand(deckId, { scale: 0.35 });
    const { page, patchCalls, errors } = stand;
    try {
      const initial = await readStand(page);
      expect(initial.hintVisible).toBe(true);
      expect(initial.frameVisible).toBe(false);

      const selected = await selectElement(page, 'card-notation');
      expect(selected.frame).toEqual({ left: '96px', top: '176px', width: '520px', height: '350px' });
      expect(selected.hintVisible).toBe(false);
      expect(selected.barVisible).toBe(true);
      expect(selected.handles['se']).toMatchObject({ left: '616px', top: '526px', visible: true });

      // Screen-px facts measured in the real browser at scale 0.35.
      const measurements = await page.evaluate<{
        scale: number;
        handle: { w: number; h: number };
        dot: { w: number; h: number };
        frameBorder: number;
        barFont: number;
        hintFont: number;
        barBottom: number;
        titleTop: number;
        barVisible: boolean;
      }>(`(() => {
        const root = globalThis.__stand.shadowRoot;
        const q = (sel) => root.querySelector(sel);
        const handle = q('[data-prs-free-handle="se"]');
        const dot = handle.children[0];
        const frame = q('[data-prs-free="frame"]');
        const bar = q('[data-prs-free="bar"]');
        const hint = q('[data-prs-free="hint"]');
        const title = q('[data-id="title"]');
        const hr = handle.getBoundingClientRect();
        const dr = dot.getBoundingClientRect();
        return {
          scale: globalThis.__stand.surface.getScale(),
          handle: { w: hr.width, h: hr.height },
          dot: { w: dr.width, h: dr.height },
          frameBorder: parseFloat(getComputedStyle(frame).borderTopWidth),
          barFont: parseFloat(getComputedStyle(bar).fontSize),
          hintFont: parseFloat(getComputedStyle(hint).fontSize),
          barBottom: bar.getBoundingClientRect().bottom,
          titleTop: title.getBoundingClientRect().top,
          barVisible: bar.style.display !== 'none',
        };
      })()`);
      expect(measurements.scale).toBeCloseTo(0.35, 5);
      // T4.7b M5: 14 screen px visual dot, 24 screen px hit area, 2 screen px frame, 12 screen px font.
      expect(measurements.dot.w).toBeGreaterThanOrEqual(13.9);
      expect(measurements.dot.h).toBeGreaterThanOrEqual(13.9);
      expect(measurements.handle.w).toBeGreaterThanOrEqual(23.9);
      expect(measurements.handle.h).toBeGreaterThanOrEqual(23.9);
      expect(measurements.handle.w).toBeGreaterThan(measurements.dot.w);
      expect(measurements.frameBorder * 0.35).toBeGreaterThanOrEqual(2 - 0.02);
      expect(measurements.barFont * 0.35).toBeGreaterThanOrEqual(12 - 0.02);
      expect(measurements.hintFont * 0.35).toBeGreaterThanOrEqual(12 - 0.02);
      // T4.7b m6: the selected bar fits the 64-canvas-px top strip — it ends above the heading.
      expect(measurements.barVisible).toBe(true);
      expect(measurements.barBottom).toBeLessThan(measurements.titleTop);

      // The pointer is pressed 10 SCREEN px right of the handle centre: outside the 14-px
      // dot (radius 7), inside the 24-px hit area (radius 12). The hit target is the handle.
      const se = await elementCenter(page, '[data-prs-free-handle="se"]');
      const hitTarget = await page.evaluate(
        `(() => {
          const root = globalThis.__stand.shadowRoot;
          const handle = root.querySelector('[data-prs-free-handle="se"]');
          const r = handle.getBoundingClientRect();
          const el = root.elementFromPoint(r.left + r.width / 2 + 10, r.top + r.height / 2);
          return el ? { handle: el.getAttribute('data-prs-free-handle'), tag: el.tagName } : null;
        })()`,
      );
      expect(hitTarget).toMatchObject({ handle: 'se' });

      await page.mouse.move(se.x + 10, se.y);
      await page.mouse.down();
      // +8 viewport px on both axes = +22.857 canvas px at 0.35:
      // right 616+22.857=638.857 → grid 640 → width 544; bottom 526+22.857=548.857 → grid 552 → height 376.
      await page.mouse.move(se.x + 10 + 8, se.y + 8, { steps: 4 });
      const during = await readStand(page);
      expect(during.applyOpsCount).toBe(0);
      expect(patchCalls).toHaveLength(0);
      expect(during.boxes['card-notation']).toMatchObject({ left: '96px', top: '176px', width: '544px', height: '376px' });
      expect(during.frame).toEqual({ left: '96px', top: '176px', width: '544px', height: '376px' });
      expect(during.handles['se']).toMatchObject({ left: '640px', top: '552px', visible: true });
      expect(during.handles['nw']).toMatchObject({ left: '96px', top: '176px', visible: true });
      expect(during.selectCount).toBe(selected.selectCount);

      await page.mouse.up();
      await waitUntil(() => patchCalls.length === 1);
      const expected = FREE_ORIGINAL.replace(CARD_ORIGINAL_OPEN, CARD_RESIZED_035_OPEN);
      const done = await waitForStand(
        page,
        (snapshot) =>
          snapshot.applyOpsCount === 1 &&
          snapshot.boxes['card-notation']?.width === '544px' &&
          snapshot.handles['se']?.visible === true,
      );
      expect(patchCalls).toHaveLength(1);
      expect(patchCalls[0]).toEqual({
        ops: [{ op: 'setBox', elementId: 'card-notation', box: { left: 96, top: 176, width: 544, height: 376 } }],
        baseHash: String(preview['hash']),
      });
      await waitUntil(() => readText(join(root, deckId, 'slides', '15-free.html')) === expected, 8000);
      expect(readText(join(root, deckId, 'slides', '15-free.html'))).toBe(expected);
      expect(done.claimClick).toBeGreaterThanOrEqual(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
