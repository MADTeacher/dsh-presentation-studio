/**
 * T4.6 — M2 + B3: canvas-text smoke and canvas-undo routing on the REAL built
 * `dist/client.js` in Chromium.
 *
 * The T4.2 feature suites exercise the feature source fragments over a stand
 * that concatenates `src/client/canvas-text/**`; these tests instead load the
 * real bundled client (exactly like `dnd-browser.test.ts` / `free-box-browser`):
 * real `useSlideWorkbench`, real `useCanvasHistory` (undo/redo hook), real
 * `canvas-text` feature from `prsExtensions.canvasFeatures` in one shared
 * factory scope, and a real shadow root (`30-shadow-canvas`'s DOM structure).
 *
 *  M2 — dblclick on `p` / `td` → type → blur sends exactly ONE `prs_slide_patch`
 *       with the expected `replaceRange` (baseHash = preview hash), the
 *       workbench source/hash follow the real-host patch envelope, editing
 *       leaves cleanly, no error notices;
 *  B3 — Ctrl+Z while a contenteditable in the shadow root is active (history
 *       depth = 1 after a canvas-text commit): the retargeted event target is
 *       the shadow host, `composedPath()` contains the inner editable. The
 *       canvas-undo hook must NOT preventDefault or send `prs_slide_source_put`;
 *       history/file/workbench stay untouched and the browser keeps native
 *       contenteditable undo. After leaving editing, Ctrl+Z performs the
 *       regular snapshot undo through `prs_slide_source_put`.
 *
 * Host envelopes are precomputed in Node through the real host (`DeckService` +
 * `runUiCommand` on temp deck copies); the stand serves them through the fake
 * transport (no live DSH). If Chromium is missing, the suite fails with the
 * `npm run setup:browser` hint (never skipped).
 */
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT, copyBasicDeck, makeTempRoot, payloadOf, readText, runUi, tmpFiles } from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');
const STAND_FILE = join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'fixtures', 'dnd', 'browser-stand.js');

/* Minimal structural views of Playwright/DOM (verify has no DOM lib). */
interface PwMouse {
  click(x: number, y: number): Promise<void>;
  dblclick(x: number, y: number): Promise<void>;
}
interface PwKeyboard {
  press(key: string): Promise<void>;
  type(text: string): Promise<void>;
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

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}
interface StandEl {
  textContent: string;
  localName?: string;
  id?: string;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): Rect;
  querySelectorAll(selector: string): ArrayLike<StandEl>;
}
interface KeyLogEntry {
  key: string;
  ctrlKey: boolean;
  prevented: boolean;
  targetId: string;
  targetTag: string;
  editableOnPath: boolean;
}
interface StandKeyEvent {
  key: string;
  ctrlKey: boolean;
  defaultPrevented: boolean;
  target: { id?: string; tagName?: string } | null;
  composedPath(): unknown[];
}
interface StandState {
  commands: Array<{ name: string; args: Record<string, unknown> }>;
  notices: Array<{ kind?: string | undefined; text?: string | undefined }>;
  wb: { source: string; hash: string; pending: boolean };
  hist: { canUndo: boolean; canRedo: boolean };
  store: { depth: number; redoDepth: number };
  editing: boolean;
  active: { tag: string; id: string | null; contentEditable: string | null } | null;
  features: string[];
  keys: KeyLogEntry[];
}
interface StandWin {
  __keys?: KeyLogEntry[];
  addEventListener(type: string, listener: (event: StandKeyEvent) => void, capture?: boolean): void;
  __stand: {
    exposed: {
      prsExtensions: {
        canvasFeatures: Array<{ id: string }>;
        history: { getState(): { depth: number; redoDepth: number } };
      };
    };
    surface: { getState(): Record<string, unknown> };
    stage: { shadowRoot: { activeElement: StandEl | null; querySelectorAll(selector: string): ArrayLike<StandEl> }; slideEl: StandEl };
    log: { commands: Array<{ name: string; args: Record<string, unknown> }>; notices: Array<{ kind?: string; text?: string }> };
    getWb(): { getState(): Record<string, unknown> };
    getHist(): Record<string, unknown>;
    dispose(): void;
  };
  __prsTest: { boot(config: BootConfig): Promise<Record<string, unknown>> };
}
interface BootConfig {
  preview: Record<string, unknown>;
  plan: Record<string, unknown>;
  scale?: number;
  features?: string[];
}

const PAGE_HTML =
  '<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#f3f4f6">' +
  '<div id="frame" style="position:relative;width:960px;height:540px;margin:20px;overflow:hidden;background:white"></div>' +
  '</body></html>';

let browser: PwBrowser | undefined;
let clientCode = '';
let standScript = '';
let root = '';
let service: DeckService;

let pPreview: Record<string, unknown>;
let pPatch: Record<string, unknown>;
let pUndo: Record<string, unknown>;
let pOp: Record<string, unknown>;
let tdPreview: Record<string, unknown>;
let tdPatch: Record<string, unknown>;
let tdOp: Record<string, unknown>;

const P_DECK = 'dist-p';
const P_SLIDE = 'analysis-toolkit';
const TD_DECK = 'dist-td';
const TD_SLIDE = 'table';

interface EditableView {
  tag: string;
  id?: string;
  tableId?: string;
  rowIndex?: number;
  cellIndex?: number;
  sourceRange: { start: number; end: number };
  contentRange: { start: number; end: number };
}

beforeAll(async () => {
  await ensureClientBuilt();
  clientCode = readFileSync(DIST_FILE, 'utf8');
  standScript = readFileSync(STAND_FILE, 'utf8');
  expect(clientCode.length).toBeGreaterThan(100_000);
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для canvas-text.dist-browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }

  root = makeTempRoot('prs-canvas-dist-browser-');
  service = new DeckService({ decksRoot: root });

  /* p: basic free slide, edit the "Big-O … $T(n)$ …" paragraph. */
  copyBasicDeck(root, P_DECK);
  pPreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: P_DECK, slideId: P_SLIDE }));
  const pEditable = (pPreview['editables'] as EditableView[]).find((e) => e.id === 'p-notation');
  if (!pEditable) throw new Error('dist smoke: p-notation editable missing');
  const pSource = String(pPreview['source']);
  const pOldInner = pSource.slice(pEditable.contentRange.start, pEditable.contentRange.end);
  expect(pOldInner).toBe('Big-O bounds the growth rate of $T(n)$ as $n$ grows.');
  pOp = { op: 'replaceRange', start: pEditable.contentRange.start, end: pEditable.contentRange.end, text: pOldInner + '!' };
  pPatch = payloadOf(await runUi(service, 'prs_slide_patch', { deckId: P_DECK, slideId: P_SLIDE, ops: [pOp], baseHash: pPreview['hash'] }));
  pUndo = payloadOf(await runUi(service, 'prs_slide_source_put', { deckId: P_DECK, slideId: P_SLIDE, source: pPreview['source'], baseHash: pPatch['hash'] }));
  expect(pUndo['source']).toBe(pPreview['source']);
  expect(String(pPatch['source'])).toContain('as $n$ grows.!</p>');
  // source_put restored the temp file to the original; re-apply the patch so the
  // on-disk source matches `pPatch.source` when the B3 stand test checks "file untouched".
  const pPatchAgain = payloadOf(await runUi(service, 'prs_slide_patch', { deckId: P_DECK, slideId: P_SLIDE, ops: [pOp], baseHash: pPreview['hash'] }));
  expect(pPatchAgain['hash']).toBe(pPatch['hash']);
  expect(pPatchAgain['source']).toBe(pPatch['source']);

  /* td: real hash-tables-lru table slide, edit the "≈ 37 233" cell (row 5, cell 1). */
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru'), join(root, TD_DECK), { recursive: true });
  tdPreview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: TD_DECK, slideId: TD_SLIDE }));
  const tdEditable = (tdPreview['editables'] as EditableView[]).find((e) => e.tag === 'td' && e.tableId === 'table' && e.rowIndex === 5 && e.cellIndex === 1);
  if (!tdEditable) throw new Error('dist smoke: td (row 5, cell 1) editable missing');
  const tdSource = String(tdPreview['source']);
  const tdOldInner = tdSource.slice(tdEditable.contentRange.start, tdEditable.contentRange.end);
  expect(tdOldInner).toBe('≈ 37 233');
  tdOp = { op: 'replaceRange', start: tdEditable.contentRange.start, end: tdEditable.contentRange.end, text: tdOldInner + '!' };
  tdPatch = payloadOf(await runUi(service, 'prs_slide_patch', { deckId: TD_DECK, slideId: TD_SLIDE, ops: [tdOp], baseHash: tdPreview['hash'] }));
  expect(String(tdPatch['source'])).toContain('<td>≈ 37 233!</td>');
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

/** Test-only exposure inside the factory; everything else is the unmodified built client.js. */
function instrumentClient(code: string): string {
  const needle = '      return prsPlugin;';
  const hits = code.split(needle).length - 1;
  if (hits !== 1) throw new Error(`canvas-text dist browser: cannot instrument client (return prsPlugin occurrences: ${hits})`);
  const exposure =
    '      window.__prsStandExposed = { prsExtensions: prsExtensions, useSlideWorkbench: useSlideWorkbench, prsParseStaticHtml: prsParseStaticHtml, PRS_OVERLAY_CSS: PRS_OVERLAY_CSS, DICT: DICT };\n' + needle;
  return code.replace(needle, exposure);
}

async function openStand(config: BootConfig): Promise<{ page: PwPage; errors: string[] }> {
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

async function readState(page: PwPage): Promise<StandState> {
  return page.evaluate(() => {
    const w = globalThis as unknown as StandWin;
    const st = w.__stand;
    const wbState = st.getWb().getState();
    const hist = st.getHist() as Record<string, unknown>;
    const surfaceState = st.surface.getState();
    const storeState = st.exposed.prsExtensions.history.getState();
    const activeEl = st.stage.shadowRoot.activeElement;
    return {
      commands: st.log.commands.map((c) => ({ name: c.name, args: c.args })),
      notices: st.log.notices.map((n) => ({ kind: n.kind, text: n.text })),
      wb: {
        source: typeof wbState['source'] === 'string' ? wbState['source'] : '',
        hash: typeof wbState['hash'] === 'string' ? wbState['hash'] : '',
        pending: wbState['pending'] === true,
      },
      hist: { canUndo: hist['canUndo'] === true, canRedo: hist['canRedo'] === true },
      store: {
        depth: typeof storeState.depth === 'number' ? storeState.depth : -1,
        redoDepth: typeof storeState.redoDepth === 'number' ? storeState.redoDepth : -1,
      },
      editing: surfaceState['editing'] === true,
      active: activeEl
        ? {
            tag: String(activeEl.localName || '').toLowerCase(),
            id: activeEl.getAttribute('data-id'),
            contentEditable: activeEl.getAttribute('contenteditable'),
          }
        : null,
      features: st.exposed.prsExtensions.canvasFeatures.map((feature) => feature.id),
      keys: Array.isArray(w.__keys) ? w.__keys.slice() : [],
    };
  });
}

async function waitFor(page: PwPage, label: string, predicate: () => Promise<boolean>, timeoutMs = 12_000): Promise<void> {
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

async function rectOfText(page: PwPage, tag: string, text: string): Promise<Rect> {
  return page.evaluate((arg) => {
    const w = globalThis as unknown as StandWin;
    const list = Array.from(w.__stand.stage.shadowRoot.querySelectorAll(arg.tag));
    const el = list.find((item) => (item.textContent || '').includes(arg.text));
    if (!el) throw new Error('element not found: ' + arg.tag + ' / ' + arg.text);
    return el.getBoundingClientRect();
  }, { tag, text });
}

async function clickOutside(page: PwPage): Promise<void> {
  await page.mouse.click(5, 5);
}

async function installKeyLogger(page: PwPage): Promise<void> {
  await page.evaluate(() => {
    const w = globalThis as unknown as StandWin;
    w.__keys = [];
    w.addEventListener(
      'keydown',
      (event) => {
        const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
        const editableOnPath = path.some((node) => {
          const candidate = node as { getAttribute?: (name: string) => string | null } | null;
          return !!(candidate && typeof candidate.getAttribute === 'function' && candidate.getAttribute('contenteditable') === 'true');
        });
        const target = event.target as { id?: string; tagName?: string } | null;
        w.__keys = w.__keys || [];
        w.__keys.push({
          key: event.key,
          ctrlKey: event.ctrlKey === true,
          prevented: event.defaultPrevented === true,
          targetId: target && typeof target.id === 'string' ? target.id : '',
          targetTag: target && typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '',
          editableOnPath,
        });
      },
      false,
    );
  });
}

/* -------------------------------------------------------------------------- */
/* M2 — smoke on the real dist/client.js                                       */
/* -------------------------------------------------------------------------- */

describe('M2 canvas-text smoke on real dist/client.js', () => {
  it('registers canvas-text; dblclick p → type → blur sends exactly one prs_slide_patch(replaceRange) and the workbench follows the host envelope', async () => {
    const { page, errors } = await openStand({
      preview: pPreview,
      plan: { preview: pPreview, sourceGet: pPreview, patchResponse: pPatch, sourcePutResponses: {} },
      scale: 0.5,
      features: ['canvas-text'],
    });
    try {
      const initial = await readState(page);
      expect(initial.features).toContain('canvas-text');
      expect(initial.commands.map((c) => c.name)).toEqual(['prs_slide_preview']);

      const rect = await rectOfText(page, 'p', 'Big-O bounds');
      await page.mouse.dblclick(rect.left + rect.width / 2, rect.top + rect.height / 2);
      await waitFor(page, 'p editing', async () => {
        const s = await readState(page);
        return s.editing === true && s.active !== null && s.active.id === 'p-notation' && s.active.contentEditable === 'true';
      });
      await page.keyboard.type('!');
      await clickOutside(page);
      await waitFor(page, 'p patch + editing ends', async () => {
        const s = await readState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_patch').length === 1 && s.editing === false && s.wb.pending === false;
      });
      await page.waitForTimeout(60);
      const done = await readState(page);
      const patches = done.commands.filter((c) => c.name === 'prs_slide_patch');
      expect(patches).toHaveLength(1);
      expect(patches[0]!.args).toEqual({ deckId: P_DECK, slideId: P_SLIDE, ops: [pOp], baseHash: pPreview['hash'] });
      expect(done.commands.filter((c) => c.name === 'prs_slide_source_put')).toHaveLength(0);
      expect(done.wb.source).toBe(pPatch['source']);
      expect(done.wb.hash).toBe(pPatch['hash']);
      expect(done.store).toEqual({ depth: 1, redoDepth: 0 });
      expect(done.notices.filter((n) => n.kind === 'error')).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('dblclick td → type → blur sends exactly one prs_slide_patch(replaceRange) over the cell contentRange', async () => {
    const { page, errors } = await openStand({
      preview: tdPreview,
      plan: { preview: tdPreview, sourceGet: tdPreview, patchResponse: tdPatch, sourcePutResponses: {} },
      scale: 0.5,
      features: ['canvas-text'],
    });
    try {
      const rect = await rectOfText(page, 'td', '37 233');
      await page.mouse.dblclick(rect.left + rect.width / 2, rect.top + rect.height / 2);
      await waitFor(page, 'td editing', async () => {
        const s = await readState(page);
        return s.editing === true && s.active !== null && s.active.tag === 'td' && s.active.contentEditable === 'true';
      });
      await page.keyboard.type('!');
      await clickOutside(page);
      await waitFor(page, 'td patch + editing ends', async () => {
        const s = await readState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_patch').length === 1 && s.editing === false && s.wb.pending === false;
      });
      await page.waitForTimeout(60);
      const done = await readState(page);
      const patches = done.commands.filter((c) => c.name === 'prs_slide_patch');
      expect(patches).toHaveLength(1);
      expect(patches[0]!.args).toEqual({ deckId: TD_DECK, slideId: TD_SLIDE, ops: [tdOp], baseHash: tdPreview['hash'] });
      expect(done.wb.source).toBe(tdPatch['source']);
      expect(done.wb.hash).toBe(tdPatch['hash']);
      expect(done.store).toEqual({ depth: 1, redoDepth: 0 });
      expect(done.notices.filter((n) => n.kind === 'error')).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* B3 — Ctrl+Z in a contenteditable inside the real shadow root               */
/* -------------------------------------------------------------------------- */

describe('B3 Ctrl+Z in shadow-root contenteditable on real dist/client.js', () => {
  it('while editing (history depth=1): no preventDefault, no source_put, history/file untouched; after leaving editing Ctrl+Z undoes as before', async () => {
    const pFile = join(root, P_DECK, 'slides', '15-free.html');
    const sourcePutResponses: Record<string, Record<string, unknown>> = {};
    sourcePutResponses[String(pPreview['source'])] = pUndo;
    const { page, errors } = await openStand({
      preview: pPreview,
      plan: { preview: pPreview, sourceGet: pPreview, patchResponse: pPatch, sourcePutResponses },
      scale: 0.5,
      features: ['canvas-text'],
    });
    try {
      const rect = await rectOfText(page, 'p', 'Big-O bounds');
      // 1) A real canvas-text edit through the real dist client: type → blur → one patch; history depth becomes 1.
      await page.mouse.dblclick(rect.left + rect.width / 2, rect.top + rect.height / 2);
      await waitFor(page, 'first editing starts', async () => {
        const s = await readState(page);
        return s.editing === true && s.active !== null && s.active.id === 'p-notation' && s.active.contentEditable === 'true';
      });
      await page.keyboard.type('!');
      await clickOutside(page);
      await waitFor(page, 'canvas-text commit', async () => {
        const s = await readState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_patch').length === 1 && s.store.depth === 1 && s.wb.pending === false && s.wb.hash === pPatch['hash'] && s.editing === false;
      });
      expect(readText(pFile)).toBe(pPatch['source']);

      // 2) Re-enter editing on the already-committed paragraph (depth = 1, no typed-but-uncommitted text in the DOM).
      await page.mouse.dblclick(rect.left + rect.width / 2, rect.top + rect.height / 2);
      await waitFor(page, 'second editing starts at depth=1', async () => {
        const s = await readState(page);
        return s.editing === true && s.active !== null && s.active.id === 'p-notation' && s.active.contentEditable === 'true' && s.store.depth === 1;
      });
      let state = await readState(page);
      expect(state.wb.hash).toBe(pPatch['hash']);
      expect(state.wb.source).toBe(pPatch['source']);

      await installKeyLogger(page);
      await page.keyboard.press('Control+z');
      // Longer than the 400 ms canvas-text debounce: a canvas undo or a spurious local commit would show up.
      await page.waitForTimeout(700);
      state = await readState(page);
      // The event is retargeted to the shadow host; composedPath still exposes the inner contenteditable.
      const ctrlZ = state.keys.filter((k) => k.ctrlKey && k.key.toLowerCase() === 'z');
      expect(ctrlZ).toHaveLength(1);
      expect(ctrlZ[0]).toMatchObject({ prevented: false, targetId: 'shadow-host', editableOnPath: true });
      // No canvas undo happened: no source_put, history/source/hash/file unchanged, still editing.
      expect(state.commands.filter((c) => c.name === 'prs_slide_source_put')).toHaveLength(0);
      expect(state.commands.filter((c) => c.name === 'prs_slide_patch')).toHaveLength(1);
      expect(state.store).toEqual({ depth: 1, redoDepth: 0 });
      expect(state.wb.hash).toBe(pPatch['hash']);
      expect(state.wb.source).toBe(pPatch['source']);
      expect(state.editing).toBe(true);
      expect(state.active).toMatchObject({ id: 'p-notation', contentEditable: 'true' });
      expect(readText(pFile)).toBe(pPatch['source']);
      expect(errors).toEqual([]);

      // 3) Leave editing (Escape → flush is a no-op, exit), then Ctrl+Z outside editing → the usual snapshot undo.
      await page.keyboard.press('Escape');
      await waitFor(page, 'editing ends', async () => {
        const s = await readState(page);
        return s.editing === false && s.wb.pending === false;
      });
      await page.keyboard.press('Control+z');
      await waitFor(page, 'undo source_put after editing', async () => {
        const s = await readState(page);
        return s.commands.filter((c) => c.name === 'prs_slide_source_put').length === 1 && s.wb.hash === pUndo['hash'] && s.store.redoDepth === 1;
      });
      await page.waitForTimeout(80);
      state = await readState(page);
      const puts = state.commands.filter((c) => c.name === 'prs_slide_source_put');
      expect(puts).toHaveLength(1);
      expect(puts[0]!.args).toEqual({ deckId: P_DECK, slideId: P_SLIDE, source: pPreview['source'], baseHash: pPatch['hash'] });
      expect(state.wb.source).toBe(pUndo['source']);
      expect(state.wb.hash).toBe(pUndo['hash']);
      expect(state.store).toEqual({ depth: 0, redoDepth: 1 });
      expect(state.editing).toBe(false);
      const lastZ = state.keys.filter((k) => k.ctrlKey && k.key.toLowerCase() === 'z').at(-1);
      expect(lastZ).toMatchObject({ prevented: true });
      expect(lastZ!.editableOnPath).toBe(false);
      // The stand's fake transport records the source_put envelope (it does not
      // write files); the real host write is covered by the golden suites. The
      // command payload and workbench state above prove the snapshot undo ran.
      expect(readText(pFile)).toBe(pPatch['source']);
      expect(state.notices.filter((n) => n.kind === 'error')).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
