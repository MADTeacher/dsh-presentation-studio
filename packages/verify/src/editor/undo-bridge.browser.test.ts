/**
 * T7.4 m7 — browser red→green for the native-undo bridge on the FULL page
 * (real, unmodified `dist/client.js`, real `PresentationsPage` + real workbench
 * + real host commands + real Chromium; same stand as `editor-page.browser.test.ts`).
 *
 * While canvas text editing is active, Ctrl+Z is the browser's native undo: the
 * undo hook stands aside (`getState().editing === true`), the contenteditable
 * reverts the typed character, canvas-text flushes the difference as one
 * replaceRange and the workbench records the transition S1/H1 → S0/H0. Before
 * T7.4 that entry landed on the undo stack as a NEW undo step, so «Повторить»
 * stayed disabled and the toolbar was out of sync with the native edit.
 *
 * Here: dblclick → type `!` (committed, history depth 1, «Повторить» disabled) →
 * native Ctrl+Z reverts the text → the store consumes the undone edit and turns
 * the flushed transition into a redo entry: history depth 0 / redoDepth 1,
 * «Отменить» disabled, «Повторить» enabled → clicking «Повторить» restores the
 * typed text and the file (depth 1 / redoDepth 0, «Отменить» enabled again).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT, makeTempRoot, readText, tmpFiles } from './helpers';
import {
  PAGE_DECK_ID,
  instrumentPageClient,
  openPageDeck,
  waitFor,
  writePageDeck,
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

beforeAll(async () => {
  await ensureClientBuilt();
  clientCode = instrumentPageClient(readFileSync(DIST_FILE, 'utf8'));
  expect(clientCode.length).toBeGreaterThan(100_000);
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для undo-bridge.browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }
  root = makeTempRoot('prs-undo-bridge-browser-');
  service = new DeckService({ decksRoot: root });
  writePageDeck(root);
  bulletsFile = join(root, PAGE_DECK_ID, 'slides', '01-bullets.html');
  expect(readText(bulletsFile)).toContain('Why algorithms matter');
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

interface UndoBridgeState {
  editing: boolean;
  titleText: string;
  undoDisabled: boolean | null;
  redoDisabled: boolean | null;
  undoAria: string;
  redoAria: string;
  history: {
    depth: number;
    redoDepth: number;
    undoLabel: string | null;
    redoLabel: string | null;
    canUndo: boolean;
    canRedo: boolean;
  } | null;
  notices: string;
}

/** Reads the canvas title, the real toolbar buttons and the real canvas-history store. */
async function bridgeState(page: PgPage): Promise<UndoBridgeState> {
  return page.evaluate(() => {
    interface El {
      textContent?: string | null;
      getAttribute(name: string): string | null;
      hasAttribute(name: string): boolean;
      shadowRoot?: { querySelector(selector: string): El | null; activeElement?: El | null } | null;
    }
    const w = globalThis as unknown as {
      document: {
        querySelector(selector: string): El | null;
        querySelectorAll(selector: string): ArrayLike<El>;
      };
      __prsPageExposed?: {
        prsExtensions?: {
          history?: { getState?: () => { depth: number; redoDepth: number; undoLabel: string | null; redoLabel: string | null; canUndo: boolean; canRedo: boolean } };
        };
      };
    };
    const d = w.document;
    const host = d.querySelector('.prs-shadow-host');
    const shadow = host && host.shadowRoot ? host.shadowRoot : null;
    const title = shadow ? shadow.querySelector('[data-id="title"]') : null;
    const active = shadow && shadow.activeElement ? shadow.activeElement : null;
    let undo: El | null = null;
    let redo: El | null = null;
    const buttons = d.querySelectorAll('.prs-toolbar-actions button');
    for (let i = 0; i < buttons.length; i += 1) {
      const button = buttons[i]!;
      const aria = button.getAttribute('aria-label') ?? '';
      if (aria.startsWith('Отменить действие канвы')) undo = button;
      if (aria.startsWith('Повторить действие канвы')) redo = button;
    }
    let history: UndoBridgeState['history'] = null;
    try {
      const store = w.__prsPageExposed && w.__prsPageExposed.prsExtensions ? w.__prsPageExposed.prsExtensions.history : undefined;
      const state = store && typeof store.getState === 'function' ? store.getState() : null;
      if (state) {
        history = {
          depth: state.depth,
          redoDepth: state.redoDepth,
          undoLabel: state.undoLabel,
          redoLabel: state.redoLabel,
          canUndo: state.canUndo,
          canRedo: state.canRedo,
        };
      }
    } catch {
      history = null;
    }
    const noticeEls = d.querySelectorAll('.prs-notice');
    const notices: string[] = [];
    for (let i = 0; i < noticeEls.length; i += 1) notices.push(String(noticeEls[i]!.textContent || ''));
    return {
      editing: !!(active && active.getAttribute('contenteditable') === 'true'),
      titleText: title ? String(title.textContent || '') : '',
      undoDisabled: undo ? undo.hasAttribute('disabled') : null,
      redoDisabled: redo ? redo.hasAttribute('disabled') : null,
      undoAria: undo ? undo.getAttribute('aria-label') ?? '' : '',
      redoAria: redo ? redo.getAttribute('aria-label') ?? '' : '',
      history,
      notices: notices.join(' | '),
    };
  });
}

/** Center of `[data-id="title"]` inside the shadow root (canvas coordinates in the page). */
async function titleCenter(page: PgPage): Promise<{ x: number; y: number }> {
  return page.evaluate(() => {
    interface El {
      getBoundingClientRect(): { left: number; top: number; width: number; height: number };
    }
    const w = globalThis as unknown as {
      document: { querySelector(selector: string): (El & { shadowRoot?: { querySelector(selector: string): El | null } | null }) | null };
    };
    const host = w.document.querySelector('.prs-shadow-host');
    const node = host && host.shadowRoot ? host.shadowRoot.querySelector('[data-id="title"]') : null;
    if (!node) throw new Error('canvas [data-id="title"] not found');
    const r = node.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
}

describe('T7.4 m7 — native Ctrl+Z in the canvas contenteditable keeps the toolbar undo/redo stack in sync', () => {
  it('type → native Ctrl+Z reverts the text and «Повторить» becomes active; toolbar redo restores the typed text and the file', async () => {
    if (browser === undefined) throw new Error('Chromium is not launched');
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    try {
      await openPageDeck(page, service, { clientCode });
      const title = await titleCenter(page);
      // dblclick on the title → canvas-text editing (contenteditable).
      await page.mouse.dblclick(title.x, title.y);
      await waitFor(page, 'canvas editing active on title', async () => {
        const s = await bridgeState(page);
        return s.editing === true && s.titleText === 'Why algorithms matter';
      });
      await page.keyboard.press('End');
      await page.keyboard.type('!');
      // The debounce (400 ms) flushes one replaceRange → workbench records ONE undo entry.
      // Before Ctrl+Z: «Отменить» enabled, «Повторить» disabled.
      await waitFor(
        page,
        'typed edit committed: undo enabled, redo disabled, depth 1',
        async () => {
          const s = await bridgeState(page);
          return (
            s.editing === true &&
            s.titleText === 'Why algorithms matter!' &&
            s.history?.depth === 1 &&
            s.history.redoDepth === 0 &&
            s.undoDisabled === false &&
            s.redoDisabled === true
          );
        },
        25_000,
      );
      expect(readText(bulletsFile)).toContain('Why algorithms matter!</h2>');
      const afterTyping = await bridgeState(page);
      expect(afterTyping.history).toMatchObject({ canUndo: true, canRedo: false, depth: 1, redoDepth: 0, undoLabel: 'Правка текста в канве', redoLabel: null });
      expect(afterTyping.notices).toBe('');

      // ---- native Ctrl+Z inside the contenteditable -------------------------
      // The browser reverts the typed '!' natively (editing stays active); canvas-text
      // flushes the difference and the bridge moves the undone edit to the redo stack
      // (the undo stack had only that edit → nothing left to undo).
      await page.keyboard.press('Control+z');
      try {
        await waitFor(
          page,
          'native undo flushed: «Повторить» enabled, «Отменить» disabled, depth 0 / redoDepth 1',
          async () => {
            const s = await bridgeState(page);
            return (
              s.editing === true &&
              s.titleText === 'Why algorithms matter' &&
              s.history?.depth === 0 &&
              s.history.redoDepth === 1 &&
              s.undoDisabled === true &&
              s.redoDisabled === false
            );
          },
          25_000,
        );
      } catch (error) {
        // Diagnostics for timing-sensitive failures under parallel browser suites.
        throw new Error(`${error instanceof Error ? error.message : String(error)} state=${JSON.stringify(await bridgeState(page))}`);
      }
      const afterUndo = await bridgeState(page);
      expect(afterUndo.history).toMatchObject({
        canUndo: false,
        canRedo: true,
        depth: 0,
        redoDepth: 1,
        undoLabel: null,
        redoLabel: 'Правка текста в канве',
      });
      expect(afterUndo.undoAria).toContain('Отменить действие канвы');
      expect(afterUndo.redoAria).toContain('Повторить действие канвы');
      // The file reflects the undone state (the flush wrote it), and no error notice appeared.
      expect(readText(bulletsFile)).toContain('Why algorithms matter</h2>');
      expect(readText(bulletsFile)).not.toContain('Why algorithms matter!</h2>');
      expect(afterUndo.notices).toBe('');
      expect(errors).toEqual([]);

      // ---- toolbar «Повторить»: restores the typed snapshot -------------------
      await page.click('.prs-toolbar-actions button[aria-label^="Повторить действие канвы"]');
      await waitFor(
        page,
        'toolbar redo restored the typed text: redo disabled, undo enabled, depth 1',
        async () => {
          const s = await bridgeState(page);
          return (
            s.titleText === 'Why algorithms matter!' &&
            s.history?.depth === 1 &&
            s.history.redoDepth === 0 &&
            s.undoDisabled === false &&
            s.redoDisabled === true
          );
        },
        25_000,
      );
      const afterRedo = await bridgeState(page);
      expect(afterRedo.history).toMatchObject({ canUndo: true, canRedo: false, depth: 1, redoDepth: 0, undoLabel: 'Правка текста в канве', redoLabel: null });
      expect(readText(bulletsFile)).toContain('Why algorithms matter!</h2>');
      expect(afterRedo.notices).toBe('');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
