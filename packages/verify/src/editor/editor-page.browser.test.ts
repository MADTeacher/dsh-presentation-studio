/**
 * T4.7a — FULL-PAGE browser test on the REAL, unmodified `dist/client.js`
 * (Playwright Chromium + real host UI commands + real `PresentationsPage`).
 *
 * Unlike the feature stands (`canvas-text.dist-browser.test.ts`,
 * `dnd-browser.test.ts`, `free-box-browser.test.ts`) this mounts the whole
 * page: sidebar deck list, canvas (shadow DOM, all wave-2 features), inspector
 * tabs, CodeMirror pane, lint panel, conflict banner, hints and status.
 *
 * Covered here (the acceptance criteria of T4.7a):
 *  - B1: the FIRST click on `h2` selects and stays on «Слайды» (no «Код», no
 *    CodeMirror, no inspector/canvas resize); dblclick enters canvas-text
 *    editing; «Показать в коде» opens «Код» + reveals the range; switching
 *    tabs does NOT change the canvas frame / scale (inspector is 340 px in
 *    both tabs);
 *  - M12: prev/next in the slide head and in the Code panel; the code tab
 *    survives a slide switch;
 *  - M9/M10: contextual hints (default / steps / free) and the visible edit
 *    status («Правка в канве…» while editing, «Сохранено» only after commit);
 *  - M2: unsaved edits → flush + confirm before switching a slide; beforeunload
 *    is covered by the VM suite;
 *  - M3: E409 banner on a real external edit: confirm for «Оставить моё»
 *    (baseHash = actual overwrite) and for «Загрузить с диска»;
 *  - m4: compile/validation error state with the error list + gutter marker +
 *    inline message (real host E019);
 *  - m5: roving tabindex + arrow keys + aria-controls only for mounted panels;
 *    busy → readOnly (canvas + CodeMirror) via the real state poll.
 *
 * Chromium is required (`npm run setup:browser`); the test fails (never skips)
 * if it cannot start.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT, makeTempRoot, readText, tmpFiles } from './helpers';
import {
  PAGE_LONG_LINE,
  PAGE_SESSION,
  instrumentPageClient,
  openPageDeck,
  pageSlideFile,
  waitFor,
  writePageDeck,
  type PgDialog,
  type PgPage,
} from './editor-page.helpers';

vi.setConfig({ testTimeout: 150_000, hookTimeout: 180_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');

interface PwBrowser {
  newPage(options?: { viewport?: { width: number; height: number } }): Promise<PgPage>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}
const playwright = (await import('playwright')) as unknown as PwApi;

let browser: PwBrowser | undefined;
let clientCode = '';
let root = '';
let service: DeckService;
let bulletsFile = '';
let freeFile = '';

beforeAll(async () => {
  await ensureClientBuilt();
  clientCode = instrumentPageClient(readFileSync(DIST_FILE, 'utf8'));
  expect(clientCode.length).toBeGreaterThan(100_000);
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для editor-page.browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }
  root = makeTempRoot('prs-page-browser-');
  service = new DeckService({ decksRoot: root });
  writePageDeck(root);
  bulletsFile = pageSlideFile(root, '01-bullets.html');
  freeFile = pageSlideFile(root, '03-free.html');
  expect(readText(bulletsFile)).toContain(PAGE_LONG_LINE);
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

/* -------------------------------------------------------------------------- */
/* Page/DOM structural helpers                                                 */
/* -------------------------------------------------------------------------- */

interface DomRect {
  left: number;
  top: number;
  width: number;
  height: number;
}
interface DomClassList {
  contains(name: string): boolean;
  add?(name: string): void;
  remove?(name: string): void;
}
interface DomEl {
  tagName?: string;
  id?: string;
  className?: string;
  textContent?: string | null;
  innerText?: string | null;
  tabIndex?: number;
  classList: DomClassList;
  shadowRoot?: (DomShadowRoot & { activeElement?: DomEl | null }) | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getBoundingClientRect(): DomRect;
  querySelector(selector: string): DomEl | null;
  querySelectorAll(selector: string): ArrayLike<DomEl>;
  focus(): void;
  matches?(selector: string): boolean;
  scrollTop?: number;
  scrollHeight?: number;
  clientHeight?: number;
}
interface DomShadowRoot {
  querySelector(selector: string): DomEl | null;
  querySelectorAll(selector: string): ArrayLike<DomEl>;
  activeElement?: DomEl | null;
  getSelection?(): { toString(): string } | null;
}

interface PageMetrics {
  frameW: number;
  frameH: number;
  inspectorW: number;
  scale: string;
  slidesSelected: string | null;
  codeSelected: string | null;
  slidesControls: string | null;
  codeControls: string | null;
  slidesTabIndex: number | null;
  codeTabIndex: number | null;
  codePanelHidden: boolean | null;
  cmEditors: number;
  statusText: string;
  statusKind: string | null;
  hintText: string;
  hintLayout: string | null;
  titleText: string;
  posText: string;
  selectedText: string;
  activeElementId: string;
  hasCodePanel: boolean;
  hasSlidesPanel: boolean;
  busyVisible: boolean;
  canvasReadOnly: string | null;
}

async function metrics(page: PgPage): Promise<PageMetrics> {
  return page.evaluate(() => {
    const w = globalThis as unknown as { document: DomEl & { activeElement: DomEl | null } };
    const d = w.document;
    const frame = d.querySelector('.prs-canvas-frame');
    const inspector = d.querySelector('.prs-inspector');
    const scale = d.querySelector('.prs-scale');
    const slidesTab = d.querySelector('#prs-tab-slides');
    const codeTab = d.querySelector('#prs-tab-code');
    const codePanel = d.querySelector('#prs-panel-code');
    const status = d.querySelector('.prs-save-status');
    const hint = d.querySelector('.prs-canvas-hints');
    const busy = d.querySelector('.prs-busy-banner');
    const canvas = d.querySelector('.prs-canvas');
    const codePanelMounted = codePanel !== null;
    return {
      frameW: frame ? frame.getBoundingClientRect().width : 0,
      frameH: frame ? frame.getBoundingClientRect().height : 0,
      inspectorW: inspector ? inspector.getBoundingClientRect().width : 0,
      scale: scale ? String(scale.textContent || '') : '',
      slidesSelected: slidesTab ? slidesTab.getAttribute('aria-selected') : null,
      codeSelected: codeTab ? codeTab.getAttribute('aria-selected') : null,
      slidesControls: slidesTab ? slidesTab.getAttribute('aria-controls') : null,
      codeControls: codeTab ? codeTab.getAttribute('aria-controls') : null,
      slidesTabIndex: slidesTab && typeof slidesTab.tabIndex === 'number' ? slidesTab.tabIndex : null,
      codeTabIndex: codeTab && typeof codeTab.tabIndex === 'number' ? codeTab.tabIndex : null,
      codePanelHidden: d.querySelector('#prs-panel-code') ? d.querySelector('#prs-panel-code')!.hasAttribute('hidden') : null,
      cmEditors: d.querySelectorAll('.cm-editor').length,
      statusText: status ? String(status.textContent || '') : '',
      statusKind: status ? status.getAttribute('data-save-status') : null,
      hintText: hint ? String(hint.textContent || '') : '',
      hintLayout: hint ? hint.getAttribute('data-hint-layout') : null,
      titleText: d.querySelector('.prs-slide-title') ? String(d.querySelector('.prs-slide-title')!.textContent || '') : '',
      posText: d.querySelector('.prs-slide-pos') ? String(d.querySelector('.prs-slide-pos')!.textContent || '') : '',
      selectedText: d.querySelector('.prs-toolbar-selection') ? String(d.querySelector('.prs-toolbar-selection')!.textContent || '') : '',
      activeElementId: w.document.activeElement && typeof w.document.activeElement.id === 'string' ? w.document.activeElement.id : '',
      hasCodePanel: codePanelMounted,
      hasSlidesPanel: d.querySelector('#prs-panel-slides') !== null,
      busyVisible: busy !== null,
      canvasReadOnly: canvas ? canvas.getAttribute('data-readonly') : null,
    };
  });
}

interface CanvasElementInfo {
  x: number;
  y: number;
  left: number;
  top: number;
  width: number;
  height: number;
  classes: string;
  contentEditable: string | null;
  selected: boolean;
  focused: boolean;
  editing: boolean;
}

async function canvasElement(page: PgPage, id: string): Promise<CanvasElementInfo> {
  return page.evaluate((elementId) => {
    const w = globalThis as unknown as { document: DomEl };
    const host = w.document.querySelector('.prs-shadow-host');
    const root = host && host.shadowRoot ? host.shadowRoot : null;
    const el = root ? root.querySelector('[data-id="' + elementId + '"]') : null;
    if (!el) throw new Error('canvas element not found: ' + elementId);
    const r = el.getBoundingClientRect();
    return {
      x: r.left + r.width / 2,
      y: r.top + r.height / 2,
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      classes: String(el.className || ''),
      contentEditable: el.getAttribute('contenteditable'),
      selected: el.classList.contains('prs-selected'),
      focused: el.classList.contains('prs-focused'),
      editing: el.classList.contains('prs-editing'),
    };
  }, id);
}

interface ShadowEditingState {
  editing: boolean;
  activeId: string | null;
  activeTag: string | null;
  contentEditable: string | null;
  titleClasses: string;
  focused: boolean;
  selected: boolean;
}

async function shadowState(page: PgPage): Promise<ShadowEditingState> {
  return page.evaluate(() => {
    const w = globalThis as unknown as { document: DomEl };
    const host = w.document.querySelector('.prs-shadow-host');
    const root = host && host.shadowRoot ? host.shadowRoot : null;
    const ae = root && root.activeElement ? root.activeElement : null;
    const title = root ? root.querySelector('[data-id="title"]') : null;
    return {
      editing: !!(ae && ae.getAttribute && ae.getAttribute('contenteditable') === 'true'),
      activeId: ae ? ae.getAttribute('data-id') : null,
      activeTag: ae && ae.tagName ? ae.tagName.toLowerCase() : null,
      contentEditable: ae ? ae.getAttribute('contenteditable') : null,
      titleClasses: title ? String(title.className || '') : '',
      focused: !!(title && title.classList.contains('prs-focused')),
      selected: !!(title && title.classList.contains('prs-selected')),
    };
  });
}

/** Text of the editor line containing `needle`, plus selection-layer / inline diagnostic facts. */
async function editorState(page: PgPage): Promise<{
  editorText: string;
  selectedText: string;
  selectionBlocks: number;
  activeIsEditor: boolean;
  hasFocusRing: boolean;
}> {
  return page.evaluate(() => {
    const w = globalThis as unknown as { document: DomEl & { activeElement: DomEl | null }; getSelection?: () => { toString(): string } | null };
    const d = w.document;
    const cm = d.querySelector('.cm-editor');
    const active = d.activeElement;
    let selectedText = '';
    try {
      selectedText = w.getSelection ? String(w.getSelection()?.toString() || '') : '';
    } catch {
      selectedText = '';
    }
    const host = d.querySelector('.prs-editor-host');
    let ring = false;
    try {
      ring = !!(host && typeof host.matches === 'function' && host.matches(':focus-within'));
    } catch {
      ring = false;
    }
    return {
      editorText: cm ? String(cm.textContent || '') : '',
      selectedText,
      selectionBlocks: d.querySelectorAll('.cm-selectionLayer .cm-selectionBackground').length,
      activeIsEditor: !!(active && (active.classList.contains('cm-content') || active.tagName === 'TEXTAREA')),
      hasFocusRing: ring,
    };
  });
}

function collectErrors(page: PgPage): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

async function newStandPage(serviceNow: DeckService, options: { busy?: boolean } = {}): Promise<{ page: PgPage; errors: string[] }> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const errors = collectErrors(page);
  await openPageDeck(page, serviceNow, { clientCode, busy: options.busy === true });
  return { page, errors };
}

/* -------------------------------------------------------------------------- */
/* B1 — first click, dblclick, «Показать в коде», tab switch, nav, hints      */
/* -------------------------------------------------------------------------- */

describe('T4.7a full page on real dist/client.js — B1, M12, M9, M10, m5', () => {
  it('first click selects without «Код» and without resizing; dblclick edits in the canvas; «Показать в коде» reveals; tabs never resize the canvas', async () => {
    const { page, errors } = await newStandPage(service);
    try {
      const m0 = await metrics(page);
      expect(m0.titleText).toBe('Why algorithms matter');
      expect(m0.posText).toBe('1 / 3');
      expect(m0.slidesSelected).toBe('true');
      expect(m0.codeSelected).toBe('false');
      expect(m0.slidesTabIndex).toBe(0);
      expect(m0.codeTabIndex).toBe(-1);
      expect(m0.codeControls).toBeNull(); // the Code panel is not mounted before the first open
      expect(m0.hasCodePanel).toBe(false);
      expect(m0.cmEditors).toBe(0);
      expect(m0.statusText).toBe('Сохранено');
      expect(m0.hintText).toBe('Двойной клик — править текст · Перетаскивание — порядок · Ctrl+Z — отменить');
      expect(m0.hintLayout).toBe('default');
      expect(m0.inspectorW).toBeGreaterThanOrEqual(338);
      expect(m0.inspectorW).toBeLessThanOrEqual(342);
      expect(m0.frameW).toBeGreaterThan(100);

      // ---- B1: a single click only selects; it must NOT open «Код». ----
      const title = await canvasElement(page, 'title');
      await page.mouse.click(title.x, title.y);
      await page.waitForTimeout(600); // longer than any 250 ms auto-open delay would be
      const afterClick = await metrics(page);
      expect(afterClick.slidesSelected).toBe('true');
      expect(afterClick.codeSelected).toBe('false');
      expect(afterClick.hasCodePanel).toBe(false);
      expect(afterClick.cmEditors).toBe(0);
      expect(afterClick.selectedText).toContain('Выбрано: 1');
      expect(afterClick.selectedText).toContain('title');
      expect(afterClick.frameW).toBe(m0.frameW);
      expect(afterClick.frameH).toBe(m0.frameH);
      expect(afterClick.inspectorW).toBe(m0.inspectorW);
      expect(afterClick.scale).toBe(m0.scale);
      const selectedTitle = await canvasElement(page, 'title');
      expect(selectedTitle.selected).toBe(true);
      expect(selectedTitle.editing).toBe(false);
      // The explicit «Показать в коде» button is enabled for the selection.
      const showButton = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        const b = d.querySelector('.prs-show-code');
        return b ? { disabled: !!b.hasAttribute('disabled'), text: String(b.textContent || '') } : null;
      });
      expect(showButton).toEqual({ disabled: false, text: 'Показать в коде' });

      // ---- dblclick → canvas-text editing (contenteditable), still no «Код». ----
      await page.mouse.dblclick(title.x, title.y);
      await waitFor(page, 'canvas-text editing', async () => {
        const s = await shadowState(page);
        return s.editing === true && s.contentEditable === 'true' && s.activeId === 'title';
      });
      await waitFor(page, 'editing status', async () => (await metrics(page)).statusKind === 'editing');
      const editing = await metrics(page);
      expect(editing.statusText).toBe('Правка в канве…');
      expect(editing.slidesSelected).toBe('true');
      expect(editing.codeSelected).toBe('false');
      expect(editing.cmEditors).toBe(0);
      expect(editing.statusText).not.toBe('Сохранено');
      const sh = await shadowState(page);
      expect(sh.titleClasses).toContain('prs-editing');

      // Type in the canvas, then Escape: canvas-text flushes → status returns to «Сохранено».
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      await waitFor(page, 'editing status still shown after typing', async () => (await metrics(page)).statusKind === 'editing');
      expect((await metrics(page)).statusText).toBe('Правка в канве…');
      await page.keyboard.press('Escape');
      await waitFor(page, 'editing ends + saved', async () => {
        const s = await shadowState(page);
        const m = await metrics(page);
        return s.editing === false && m.statusKind === 'saved' && m.statusText === 'Сохранено';
      });
      expect(readText(bulletsFile)).toContain('Why algorithms matter!</h2>');
      // Restore the original title in the file (the host wrote the canonical commit).
      writeFileSync(bulletsFile, readText(bulletsFile).replace('Why algorithms matter!</h2>', 'Why algorithms matter</h2>'), 'utf8');

      // T5.3 C — the restore above is an external edit. The workbench's 2 s poll
      // detects it and runs `pollExternal → loadPreview`: while that reload is in
      // flight the workbench is `loading` with `elements: []`. Clicking «Показать
      // в коде» inside that window is lost (`prsElementRange` finds no range), so
      // the old fixed `waitForTimeout(150)` raced the poll. Wait for the concrete
      // reload result instead: `loadPreview(...notifyOnSuccess)` shows this notice
      // only AFTER the fresh preview (with its elements) has been applied.
      await waitFor(
        page,
        'external title restore reloaded',
        async () => {
          const notice = await page.evaluate(() => {
            const d = (globalThis as unknown as { document: DomEl }).document;
            const el = d.querySelector('.prs-notice-text');
            return el ? String(el.textContent || '') : '';
          });
          const m = await metrics(page);
          return notice.includes('Слайд изменён вне редактора — обновлено.') && m.statusKind === 'saved' && m.codeSelected === 'false';
        },
        15_000,
      );

      // ---- «Показать в коде» → «Код» + revealRange + focusedId. ----
      // The canvas-text edit leaves the title selected (the dblclick's second click
      // selects it, and the external reload does not clear the bridge selection).
      // Do NOT click unconditionally: a click on an already-selected element toggles
      // it OFF (the old fixed `waitForTimeout(150)` + click happened to race the poll
      // and relied on the `sourceTarget` fallback). Ensure the selection state instead
      // of toggling it, then wait for the enabled «Показать в коде» button.
      const selectedNow = (await metrics(page)).selectedText;
      if (!selectedNow.includes('Выбрано: 1') || !selectedNow.includes('title')) {
        const titleNow = await canvasElement(page, 'title');
        await page.mouse.click(titleNow.x, titleNow.y);
      }
      // Deterministic replacement for the settling wait: the selection is applied
      // AND the explicit «Показать в коде» button is enabled for it (the workbench
      // is loaded and `prsElementRange` has the range) before the click happens.
      await waitFor(page, 'title selected + show-code enabled', async () => {
        const m = await metrics(page);
        const showDisabled = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          const b = d.querySelector('.prs-show-code');
          return b ? b.hasAttribute('disabled') : true;
        });
        return m.selectedText.includes('Выбрано: 1') && m.selectedText.includes('title') && showDisabled === false;
      });
      await page.click('.prs-show-code');
      await waitFor(page, 'code tab + CodeMirror', async () => {
        const m = await metrics(page);
        return m.codeSelected === 'true' && m.cmEditors === 1 && m.hasCodePanel === true;
      });
      await page.waitForTimeout(250);
      const afterCode = await metrics(page);
      // B1(a): the inspector and the canvas do not change size when the tab changes.
      expect(afterCode.frameW).toBe(m0.frameW);
      expect(afterCode.frameH).toBe(m0.frameH);
      expect(afterCode.scale).toBe(m0.scale);
      expect(afterCode.inspectorW).toBe(m0.inspectorW);
      expect(afterCode.codePanelHidden).toBe(false);
      expect(afterCode.slidesControls).toBeNull(); // slides panel is unmounted while Code is active
      expect(afterCode.codeControls).toBe('prs-panel-code');
      expect(afterCode.codeTabIndex).toBe(0);
      expect(afterCode.slidesTabIndex).toBe(-1);
      // Reveal: the canvas element is focused (green outline class) and the editor has a selection.
      const revealed = await shadowState(page);
      expect(revealed.focused).toBe(true);
      const ed = await editorState(page);
      expect(ed.editorText).toContain('Why algorithms matter');
      expect(ed.selectionBlocks > 0 || ed.selectedText.includes('Why algorithms matter')).toBe(true);
      expect(ed.activeIsEditor).toBe(true);
      expect(ed.hasFocusRing).toBe(true); // m5: .prs-editor-host:focus-within ring

      // ---- Switch back to «Слайды»: canvas unchanged, CodeMirror NOT recreated. ----
      await page.click('#prs-tab-slides');
      await waitFor(page, 'slides tab active', async () => (await metrics(page)).slidesSelected === 'true');
      await page.waitForTimeout(150);
      const back = await metrics(page);
      expect(back.frameW).toBe(m0.frameW);
      expect(back.frameH).toBe(m0.frameH);
      expect(back.scale).toBe(m0.scale);
      expect(back.inspectorW).toBe(m0.inspectorW);
      expect(back.codePanelHidden).toBe(true); // hidden, but still mounted
      expect(back.cmEditors).toBe(1);
      expect(back.slidesControls).toBe('prs-panel-slides');
      expect(back.codeControls).toBe('prs-panel-code'); // panel is mounted (hidden) → valid aria-controls

      // ---- m5: roving tabindex + ArrowLeft/ArrowRight move DOM focus + activate the tab. ----
      await page.focus('#prs-tab-slides');
      await page.keyboard.press('ArrowRight');
      await waitFor(page, 'ArrowRight activates Code', async () => {
        const m = await metrics(page);
        return m.codeSelected === 'true' && m.activeElementId === 'prs-tab-code';
      });
      expect((await metrics(page)).codePanelHidden).toBe(false);
      await page.keyboard.press('ArrowLeft');
      await waitFor(page, 'ArrowLeft activates Slides', async () => {
        const m = await metrics(page);
        return m.slidesSelected === 'true' && m.activeElementId === 'prs-tab-slides';
      });

      // ---- M12: prev/next in the slide head and in the Code panel; the tab survives. ----
      await page.click('.prs-slide-next');
      await waitFor(page, 'steps slide + hint', async () => {
        const m = await metrics(page);
        return m.titleText === 'Merge sort step by step' && m.hintText === 'Шаги не переставляются';
      });
      let navMetrics = await metrics(page);
      expect(navMetrics.posText).toBe('2 / 3');
      expect(navMetrics.hintLayout).toBe('steps');
      expect(navMetrics.slidesSelected).toBe('true');
      expect(navMetrics.slidesControls).toBe('prs-panel-slides');

      await page.click('.prs-slide-next');
      await waitFor(page, 'free slide + hint', async () => {
        const m = await metrics(page);
        return m.titleText === 'Algorithm analysis toolkit' && m.hintLayout === 'free' && m.hintText.startsWith('Перетаскивайте');
      });
      navMetrics = await metrics(page);
      expect(navMetrics.posText).toBe('3 / 3');
      expect(navMetrics.hintText).toBe('Перетаскивайте элемент, ручки — размер · Ctrl+Z — отменить');
      expect(navMetrics.frameW).toBe(m0.frameW); // same canvas box on every slide
      const nextDisabled = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        const b = d.querySelector('.prs-slide-next');
        return !!b && b.hasAttribute('disabled');
      });
      expect(nextDisabled).toBe(true);

      // Open «Код» explicitly on the free slide, then use the Code-panel nav (prev → steps).
      await page.click('#prs-tab-code');
      await waitFor(page, 'code panel for free slide', async () => {
        const m = await metrics(page);
        return m.codeSelected === 'true' && m.cmEditors === 1 && m.codePanelHidden === false;
      });
      await page.waitForTimeout(200);
      expect(readText(freeFile)).toContain('Algorithm analysis toolkit');
      const codeNav = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        const nav = d.querySelector('.prs-code-nav');
        return nav ? String(nav.textContent || '') : '';
      });
      expect(codeNav).toContain('3 / 3');
      expect(codeNav).toContain('‹ Пред.');
      expect(codeNav).toContain('След. ›');
      await page.click('.prs-code-prev');
      await waitFor(page, 'steps via code nav, Code tab preserved', async () => {
        const m = await metrics(page);
        return m.titleText === 'Merge sort step by step' && m.codeSelected === 'true' && m.cmEditors === 1 && m.frameW > 100;
      });
      navMetrics = await metrics(page);
      expect(navMetrics.codePanelHidden).toBe(false);
      expect(navMetrics.frameW).toBe(m0.frameW);
      expect(navMetrics.inspectorW).toBe(m0.inspectorW);
      const edSteps = await editorState(page);
      expect(edSteps.editorText).toContain('Merge sort step by step');

      // The slide-head prev button also keeps the Code tab active.
      await page.click('.prs-slide-prev');
      await waitFor(page, 'bullets via slide-head prev, Code tab preserved', async () => {
        const m = await metrics(page);
        return m.titleText === 'Why algorithms matter' && m.codeSelected === 'true' && m.cmEditors === 1;
      });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* m4 — validation error state on the real host (E019)                         */
/* -------------------------------------------------------------------------- */

describe('T4.7a full page — m4 error state: error list, gutter marker, inline message, file intact', () => {
  it('an invalid edit in CodeMirror → E019: error rows + line/gutter decorations + inline diagnostic; the file is not written', async () => {
    const { page, errors } = await newStandPage(service);
    try {
      await page.click('#prs-tab-code');
      await waitFor(page, 'CodeMirror mounted', async () => (await metrics(page)).cmEditors === 1);
      await page.waitForTimeout(300);
      const before = readText(bulletsFile);
      await page.click('.cm-content');
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('<foo>broken</foo>');
      await waitFor(page, 'E019 error list', async () => {
        const n = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          return d.querySelectorAll('.prs-editor-error-row').length;
        });
        return n > 0;
      }, 15_000);
      await page.waitForTimeout(200);
      const state = await page.evaluate(() => {
        const w = globalThis as unknown as { document: DomEl };
        const d = w.document;
        const rows = Array.from(d.querySelectorAll('.prs-editor-error-row')).map((row) => ({
          code: row.querySelector('.prs-editor-error-code') ? String(row.querySelector('.prs-editor-error-code')!.textContent || '') : '',
          text: String(row.textContent || ''),
          pos: row.querySelector('.prs-editor-error-pos') ? String(row.querySelector('.prs-editor-error-pos')!.textContent || '') : '',
        }));
        const gutter = d.querySelector('.cm-gutterElement.prs-cm-gutter-error');
        const inline = d.querySelector('.prs-cm-inline-diag-error');
        const status = d.querySelector('.prs-save-status');
        let gutterStyle: { fontWeight: string; boxShadow: string; color: string } | null = null;
        try {
          const gs = (globalThis as unknown as { getComputedStyle(el: unknown): { fontWeight: string; boxShadow: string; color: string } }).getComputedStyle(gutter);
          gutterStyle = { fontWeight: gs.fontWeight, boxShadow: gs.boxShadow, color: gs.color };
        } catch {
          gutterStyle = null;
        }
        return {
          rows,
          lineErrors: d.querySelectorAll('.cm-line.prs-cm-line-error').length,
          gutterErrors: d.querySelectorAll('.cm-gutterElement.prs-cm-gutter-error').length,
          inlineErrors: d.querySelectorAll('.prs-cm-inline-diag-error').length,
          inlineText: inline ? String(inline.textContent || '') : '',
          statusText: status ? String(status.textContent || '') : '',
          statusKind: status ? status.getAttribute('data-save-status') : null,
          gutterStyle,
        };
      });
      expect(state.rows.length).toBeGreaterThanOrEqual(1);
      expect(state.rows[0]!.code).toMatch(/^E\d+$/);
      expect(state.rows[0]!.text).toMatch(/foo|тег/i);
      expect(state.rows[0]!.pos).toContain('строка');
      expect(state.lineErrors).toBeGreaterThanOrEqual(1);
      expect(state.gutterErrors).toBeGreaterThanOrEqual(1);
      expect(state.inlineErrors).toBeGreaterThanOrEqual(1);
      expect(state.inlineText.length).toBeGreaterThan(0);
      expect(state.statusText).toBe('Не сохранено');
      expect(state.statusKind).toBe('unsaved');
      // T4.7a m4 visual: the gutter cell is emphasized (bold + coloured bar).
      if (state.gutterStyle) {
        expect(state.gutterStyle.fontWeight).toBe('700');
        expect(state.gutterStyle.boxShadow).not.toBe('none');
      }
      // The invalid E019 save never touched the file.
      expect(readText(bulletsFile)).toBe(before);
      expect(readText(bulletsFile)).not.toContain('<foo>');

      // Clicking an error row puts the cursor into the editor (the list stays usable).
      await page.click('.prs-editor-error-row');
      await page.waitForTimeout(250);
      const ed = await editorState(page);
      expect(ed.activeIsEditor).toBe(true);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M3 — E409 on the real host: keepMine overwrite + reload confirm             */
/* -------------------------------------------------------------------------- */

describe('T4.7a full page — M3 E409 with the real host: confirm + explicit keep-mine overwrite + reload confirm', () => {
  it('external disk edit while typing → conflict banner; keep-mine confirm overwrites with baseHash=actual; reload confirm reloads the disk version', async () => {
    const { page, errors } = await newStandPage(service);
    const dialogs: string[] = [];
    let acceptDialogs = false;
    page.on('dialog', (dialog: PgDialog) => {
      dialogs.push(dialog.message());
      if (acceptDialogs) void dialog.accept();
      else void dialog.dismiss();
    });
    try {
      await page.click('#prs-tab-code');
      await waitFor(page, 'CodeMirror mounted', async () => (await metrics(page)).cmEditors === 1);
      await page.waitForTimeout(300);

      // 1) A valid local edit is typed FIRST (the editor becomes dirty), THEN the
      //    external write lands on disk. T5.3 C: with the old order (external write
      //    → click/type) the 2 s poll could reload the slide before the first
      //    keystroke: `loadPreview` resets the state (`loaded:false`) and
      //    `onEditorChange` ignores typing while not loaded, so the local edit was
      //    dropped and the save succeeded against the fresh hash — no E409 at all.
      //    Dirty-first is the real user race: while dirty, `pollExternal` never
      //    reloads (it raises the conflict banner), and the debounced source_put
      //    (300 ms) still carries the old baseHash → host E409 STALE_SOURCE.
      await page.click('.cm-content');
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('<!-- local edit -->');
      writeFileSync(bulletsFile, readText(bulletsFile) + '\n<!-- external edit -->\n', 'utf8');
      await waitFor(page, 'E409 conflict banner', async () => {
        const m = await metrics(page);
        const banner = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          return d.querySelectorAll('.prs-conflict-banner').length;
        });
        return banner === 1 && m.statusText === 'Не сохранено' && m.statusKind === 'unsaved';
      }, 15_000);
      const conflictText = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        const b = d.querySelector('.prs-conflict-banner');
        return b ? String(b.textContent || '') : '';
      });
      expect(conflictText).toContain('Слайд изменён вне редактора');
      expect(conflictText).toContain('Загрузить с диска');
      expect(conflictText).toContain('Оставить моё');
      // Nothing was overwritten yet: disk still has the external edit, not the local one.
      expect(readText(bulletsFile)).toContain('external edit');
      expect(readText(bulletsFile)).not.toContain('local edit');

      // 2) «Оставить моё» → native confirm; dismiss → nothing sent, banner stays.
      acceptDialogs = false;
      await page.click('.prs-keep-mine');
      await waitFor(page, 'keep-mine confirm dialog', async () => dialogs.length >= 1);
      await page.waitForTimeout(250);
      expect(dialogs[0]).toBe('Перезаписать внешнюю правку?');
      const stillThere = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        return d.querySelectorAll('.prs-conflict-banner').length;
      });
      expect(stillThere).toBe(1);
      expect(readText(bulletsFile)).toContain('external edit');
      expect(readText(bulletsFile)).not.toContain('local edit');

      // 3) Accept → source_put {source: local, baseHash: actual} overwrites the external edit.
      acceptDialogs = true;
      await page.click('.prs-keep-mine');
      await waitFor(page, 'keep-mine overwrite applied', async () => {
        const m = await metrics(page);
        const banner = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          return d.querySelectorAll('.prs-conflict-banner').length;
        });
        return banner === 0 && m.statusText === 'Сохранено' && m.statusKind === 'saved';
      }, 15_000);
      await page.waitForTimeout(120);
      expect(dialogs.filter((message) => message === 'Перезаписать внешнюю правку?').length).toBe(2);
      expect(readText(bulletsFile)).toContain('local edit');
      expect(readText(bulletsFile)).not.toContain('external edit');

      // 4) Second local edit FIRST, then the second external change → conflict
      //    again (same deterministic dirty-first order as step 1: the poll cannot
      //    silently reload while the editor is dirty, and the debounced save
      //    carries the stale baseHash → E409). «Загрузить с диска» asks first.
      await page.click('.cm-content');
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('<!-- local edit 2 -->');
      writeFileSync(bulletsFile, readText(bulletsFile) + '\n<!-- external edit 2 -->\n', 'utf8');
      await waitFor(page, 'second E409 conflict banner', async () => {
        const d = await page.evaluate(() => {
          const doc = (globalThis as unknown as { document: DomEl }).document;
          return doc.querySelectorAll('.prs-conflict-banner').length;
        });
        return d === 1;
      }, 15_000);
      const dialogsBefore = dialogs.length;
      acceptDialogs = false;
      await page.click('.prs-reload-disk');
      await waitFor(page, 'reload confirm dialog', async () => dialogs.length > dialogsBefore);
      await page.waitForTimeout(250);
      expect(dialogs[dialogsBefore]).toBe('Загрузить версию с диска? Локальные правки будут потеряны.');
      expect(readText(bulletsFile)).toContain('external edit 2');
      const bannerAfterCancelReload = await page.evaluate(() => {
        const doc = (globalThis as unknown as { document: DomEl }).document;
        return doc.querySelectorAll('.prs-conflict-banner').length;
      });
      expect(bannerAfterCancelReload).toBe(1);

      // 5) Confirm reload → the disk version replaces the local one; the banner is resolved.
      acceptDialogs = true;
      await page.click('.prs-reload-disk');
      await waitFor(page, 'reload resolved the conflict', async () => {
        const m = await metrics(page);
        const banner = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          return d.querySelectorAll('.prs-conflict-banner').length;
        });
        return banner === 0 && m.statusText === 'Сохранено' && m.statusKind === 'saved' && m.cmEditors === 1;
      }, 15_000);
      await waitFor(page, 'editor shows the disk source', async () => {
        const ed = await editorState(page);
        return ed.editorText.includes('external edit 2') && !ed.editorText.includes('local edit 2');
      }, 10_000);
      expect(readText(bulletsFile)).toContain('external edit 2');
      expect(readText(bulletsFile)).not.toContain('local edit 2');
      expect(errors).toEqual([]);
    } finally {
      // Remove the external test comments so later tests start from the clean slide.
      try {
        let text = readText(bulletsFile);
        text = text.replace(/\n<!-- (external edit 2|external edit|local edit 2|local edit) -->\n?/g, '\n');
        writeFileSync(bulletsFile, text, 'utf8');
      } catch {
        /* best-effort cleanup */
      }
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M2 — failed save → confirm before switching slide (real host E019)          */
/* -------------------------------------------------------------------------- */

describe('T4.7a full page — M2 unsaved edits: failed flush → confirm before the next slide', () => {
  it('invalid local edit → E019 → next slide asks «Правки не сохранены…»: dismiss keeps the slide, accept moves on and keeps the Code tab', async () => {
    const { page, errors } = await newStandPage(service);
    const dialogs: string[] = [];
    let acceptDialogs = false;
    page.on('dialog', (dialog: PgDialog) => {
      dialogs.push(dialog.message());
      if (acceptDialogs) void dialog.accept();
      else void dialog.dismiss();
    });
    try {
      await page.click('#prs-tab-code');
      await waitFor(page, 'CodeMirror mounted', async () => (await metrics(page)).cmEditors === 1);
      await page.waitForTimeout(300);
      const before = readText(bulletsFile);
      await page.click('.cm-content');
      await page.keyboard.press('Control+End');
      await page.keyboard.press('Enter');
      await page.keyboard.type('<foo>broken</foo>');
      await waitFor(page, 'E019 error rows + unsaved status', async () => {
        const state = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          return { rows: d.querySelectorAll('.prs-editor-error-row').length };
        });
        const m = await metrics(page);
        return state.rows > 0 && m.statusKind === 'unsaved';
      }, 15_000);

      // Dismiss the confirmation → stay on the slide with the error state intact.
      acceptDialogs = false;
      await page.click('.prs-slide-next');
      await waitFor(page, 'unsaved-changes confirm dialog', async () => dialogs.length >= 1);
      await page.waitForTimeout(400);
      expect(dialogs[0]).toBe('Правки не сохранены и будут потеряны. Продолжить?');
      let m = await metrics(page);
      expect(m.titleText).toBe('Why algorithms matter');
      expect(m.codeSelected).toBe('true');
      expect(m.cmEditors).toBe(1);
      const notice = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        return d.querySelector('.prs-notice-text') ? String(d.querySelector('.prs-notice-text')!.textContent || '') : '';
      });
      expect(notice).toContain('Правки не сохранены — переход отменён.');
      // The failed save never wrote the invalid source.
      expect(readText(bulletsFile)).toBe(before);

      // Accept → the local edits are discarded, the next slide opens in the same «Код» tab.
      acceptDialogs = true;
      await page.click('.prs-slide-next');
      await waitFor(page, 'next slide after confirm', async () => {
        const now = await metrics(page);
        return now.titleText === 'Merge sort step by step' && now.codeSelected === 'true' && now.cmEditors === 1 && now.frameW > 100;
      }, 15_000);
      await waitFor(page, 'editor shows the next slide source', async () => {
        const ed = await editorState(page);
        return ed.editorText.includes('Merge sort step by step');
      }, 10_000);
      m = await metrics(page);
      expect(m.statusText).toBe('Сохранено');
      expect(m.posText).toBe('2 / 3');
      expect(dialogs.filter((message) => message === 'Правки не сохранены и будут потеряны. Продолжить?').length).toBe(2);
      const rowsAfter = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        return d.querySelectorAll('.prs-editor-error-row').length;
      });
      expect(rowsAfter).toBe(0);
      expect(readText(bulletsFile)).toBe(before);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* busy → readOnly (state poll)                                                */
/* -------------------------------------------------------------------------- */

describe('T4.7a full page — busy/readOnly: canvas + CodeMirror are read-only, tabs stay usable', () => {
  it('busy state from the real state poll dims the canvas and makes the editor read-only; leaving busy restores editing', async () => {
    const { page, errors } = await newStandPage(service, { busy: true });
    try {
      await waitFor(page, 'busy banner', async () => {
        const m = await metrics(page);
        return m.busyVisible === true && m.canvasReadOnly === 'true';
      });
      const busyText = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        const b = d.querySelector('.prs-busy-banner');
        return b ? String(b.textContent || '') : '';
      });
      expect(busyText).toContain('Агент работает — канва только для чтения.');
      // A click on the read-only canvas does not select anything.
      const title = await canvasElement(page, 'title');
      await page.mouse.click(title.x, title.y);
      await page.waitForTimeout(350);
      const m1 = await metrics(page);
      expect(m1.selectedText).toContain('Элементы не выбраны');
      expect((await shadowState(page)).selected).toBe(false);

      // «Код» stays available and mounts read-only.
      await page.click('#prs-tab-code');
      await waitFor(page, 'CodeMirror mounted in busy', async () => (await metrics(page)).cmEditors === 1);
      await page.waitForTimeout(250);
      const pane = await page.evaluate(() => {
        const d = (globalThis as unknown as { document: DomEl }).document;
        const p = d.querySelector('.prs-editor-pane');
        const content = d.querySelector('.cm-content');
        const status = d.querySelector('.prs-editor-status-text');
        return {
          paneReadOnly: p ? p.getAttribute('data-readonly') : null,
          contentEditable: content ? content.getAttribute('contenteditable') : null,
          status: status ? String(status.textContent || '') : '',
        };
      });
      expect(pane.paneReadOnly).toBe('true');
      expect(pane.status).toBe('Агент работает — редактор только для чтения.');
      expect(pane.contentEditable).not.toBe('true');

      // Typing into the read-only editor does not change the document (no error rows, no dirty status).
      await page.click('.cm-content');
      await page.keyboard.type('ZZZ');
      await page.waitForTimeout(500);
      const m2 = await metrics(page);
      expect(m2.statusText).not.toBe('Не сохранено');
      expect(m2.statusKind).toBe('saved');

      // busy → false via the state poll: banner disappears, canvas and editor become editable again.
      await page.evaluate((sid) => {
        const w = globalThis as unknown as { __prsPageStand: { setBusy(sessionId: string, busy: boolean): void } };
        w.__prsPageStand.setBusy(String(sid), false);
      }, PAGE_SESSION);
      await waitFor(page, 'busy ends', async () => {
        const m = await metrics(page);
        const p = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          const paneEl = d.querySelector('.prs-editor-pane');
          return paneEl ? paneEl.getAttribute('data-readonly') : null;
        });
        return m.busyVisible === false && m.canvasReadOnly === null && p === null;
      }, 12_000);
      await waitFor(page, 'editor editable again', async () => {
        const ce = await page.evaluate(() => {
          const d = (globalThis as unknown as { document: DomEl }).document;
          const content = d.querySelector('.cm-content');
          return content ? content.getAttribute('contenteditable') : null;
        });
        return ce === 'true';
      }, 8_000);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* DSH 0.4 shell regression: the page must not cover sidebar navigation        */
/* -------------------------------------------------------------------------- */

interface ShellStyleEl {
  id: string;
  textContent: string | null;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | null;
  append(...nodes: ShellStyleEl[]): void;
  addEventListener(type: string, listener: () => void): void;
  getBoundingClientRect(): DomRect;
  contains(other: ShellStyleEl | null): boolean;
}

interface ShellDocument {
  readonly body: ShellStyleEl;
  createElement(tagName: string): ShellStyleEl;
  querySelector(selector: string): ShellStyleEl | null;
  elementFromPoint(x: number, y: number): ShellStyleEl | null;
}

describe('DSH shell layout — the page stays inside the main panel', () => {
  it('does not cover the sidebar; the sidebar button stays hit-testable and clickable', async () => {
    const { page, errors } = await newStandPage(service);
    try {
      const geometry = await page.evaluate(() => {
        const w = globalThis as unknown as {
          document: ShellDocument;
          __prsShellSidebarClicks: number;
        };
        const d = w.document;
        const app = d.querySelector('#app');
        const root = d.querySelector('.prs-root');
        if (!app || !root) throw new Error('page root or #app is missing');

        /*
         * Reproduce the DSH 0.4 AppFrame geometry: a positioned frame, a sidebar
         * column, and a non-positioned flex-column main panel. `.prs-root`
         * previously used `position: absolute; inset: 0`, so it anchored to the
         * frame instead of the main panel and covered the sidebar.
         */
        const shell = d.createElement('div');
        shell.id = 'dsh-shell';
        shell.setAttribute(
          'style',
          'position:relative;display:grid;grid-template-columns:280px minmax(0,1fr);width:1280px;height:800px;overflow:hidden',
        );
        const sidebar = d.createElement('aside');
        sidebar.id = 'dsh-sidebar';
        sidebar.setAttribute(
          'style',
          'grid-column:1;grid-row:1;min-width:0;overflow:hidden;background:#202020',
        );
        const button = d.createElement('button');
        button.id = 'dsh-sidebar-return';
        button.textContent = 'Sessions';
        button.setAttribute('style', 'display:block;width:200px;height:40px;margin:40px');
        w.__prsShellSidebarClicks = 0;
        button.addEventListener('click', () => {
          w.__prsShellSidebarClicks += 1;
        });
        sidebar.append(button);

        const mainPanel = d.createElement('div');
        mainPanel.id = 'dsh-main-panel';
        mainPanel.setAttribute(
          'style',
          'grid-column:2;grid-row:1;min-width:0;display:flex;flex-direction:column;overflow:hidden',
        );
        // The real frame's main panel is not a containing block for absolute descendants.
        app.setAttribute(
          'style',
          'position:static;inset:auto;display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;overflow:hidden',
        );
        mainPanel.append(app);
        shell.append(sidebar, mainPanel);
        d.body.append(shell);

        const rect = (el: ShellStyleEl): DomRect => el.getBoundingClientRect();
        const rootRect = rect(root);
        const mainRect = rect(mainPanel);
        const buttonRect = rect(button);
        const hit = d.elementFromPoint(
          buttonRect.left + buttonRect.width / 2,
          buttonRect.top + buttonRect.height / 2,
        );
        return {
          rootLeft: rootRect.left,
          rootTop: rootRect.top,
          rootRight: rootRect.left + rootRect.width,
          rootWidth: rootRect.width,
          rootHeight: rootRect.height,
          mainLeft: mainRect.left,
          mainTop: mainRect.top,
          mainRight: mainRect.left + mainRect.width,
          mainWidth: mainRect.width,
          mainHeight: mainRect.height,
          hitInsideSidebar: hit !== null && sidebar.contains(hit),
        };
      });

      expect(geometry.rootLeft).toBeGreaterThanOrEqual(geometry.mainLeft - 1);
      expect(geometry.rootTop).toBeCloseTo(geometry.mainTop, 0);
      expect(geometry.rootRight).toBeLessThanOrEqual(geometry.mainRight + 1);
      expect(geometry.rootWidth).toBeCloseTo(geometry.mainWidth, 0);
      expect(geometry.rootHeight).toBeCloseTo(geometry.mainHeight, 0);
      expect(geometry.hitInsideSidebar).toBe(true);

      await page.click('#dsh-sidebar-return');
      const clicks = await page.evaluate(() => {
        const w = globalThis as unknown as { __prsShellSidebarClicks: number };
        return w.__prsShellSidebarClicks;
      });
      expect(clicks).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
