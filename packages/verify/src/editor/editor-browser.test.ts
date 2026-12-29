/**
 * T4.1 `test:edit-golden` — real CodeMirror 6 in Chromium (Playwright).
 *
 * Loads the standalone `dist/editor.bundle.js` into a blank page (no React, no
 * DSH module loader) and mounts `__prsEditorRuntime.mountCodeEditor()`:
 * mounting, typing → onChange, Ctrl+Z undo, Ctrl+S → onSave, readOnly blocks
 * input, external setDoc diff keeps the cursor and enters history, echo/reset
 * history, revealRange selection + cursor-element callbacks, setElements,
 * line diagnostics (error/warn classes, title, range → line) and destroy()
 * leaving the host and its other children intact.
 *
 * If Chromium is missing the suite FAILS with a hint to run `npm run setup:browser`
 * (never skipped).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const EDITOR_DIST_FILE = join(PLUGIN_ROOT, 'dist', 'editor.bundle.js');

/* Minimal structural views of Playwright/DOM (verify has no DOM lib). */
interface PwKeyboard {
  press(key: string): Promise<void>;
  type(text: string): Promise<void>;
}
interface Elem {
  className: string;
  innerHTML: string;
  textContent: string | null;
  getAttribute(name: string): string | null;
  classList: { contains(name: string): boolean };
  querySelector(selector: string): Elem | null;
  querySelectorAll(selector: string): ArrayLike<Elem>;
}
interface WinDoc {
  getElementById(id: string): Elem | null;
  querySelector(selector: string): Elem | null;
  querySelectorAll(selector: string): ArrayLike<Elem>;
  createElement(tag: string): Elem;
}
interface WinSelection {
  toString(): string;
}
interface EditorSelection {
  from: number;
  to: number;
  anchor: number;
  head: number;
}
interface EditorController {
  getDoc(): string;
  setDoc(source: string, options?: { addToHistory?: boolean; resetHistory?: boolean }): void;
  revealRange(start: number, end: number): void;
  setReadOnly(busy: boolean): void;
  setDiagnostics(items: Array<Record<string, unknown>>): void;
  setElements(elements: unknown[], editables: unknown[]): void;
  getSelection(): EditorSelection;
  focus(): void;
  destroy(): void;
}
interface EditorLog {
  changes: string[];
  cursors: Array<string | null>;
  saves: number;
}
interface Win {
  __prsEditorRuntime: { mountCodeEditor(host: Elem, options: Record<string, unknown>): Promise<EditorController> };
  __ctrl: EditorController;
  __log: EditorLog;
  document: WinDoc;
  getSelection(): WinSelection | null;
}
interface PwPage {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  keyboard: PwKeyboard;
  waitForTimeout(ms: number): Promise<void>;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  on(event: 'console', listener: (message: { type(): string; text(): string }) => void): void;
  close(): Promise<void>;
}
interface PwBrowser {
  newPage(): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}

const playwright = (await import('playwright')) as unknown as PwApi;

let browser: PwBrowser | undefined;
let editorCode = '';

const PAGE_HTML = '<!doctype html><html><body><div id="ed" style="width:760px;height:420px"></div><div id="outside">outside</div></body></html>';

interface Opened {
  page: PwPage;
  errors: string[];
}

async function openPage(): Promise<Opened> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  const page = await browser.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.setContent(PAGE_HTML);
  await page.addScriptTag({ content: editorCode });
  return { page, errors };
}

interface MountOptions {
  doc: string;
  elements?: Array<{ id: string; sourceRange: { start: number; end: number } }>;
  editables?: Array<{ tag: string; id?: string; sourceRange: { start: number; end: number } }>;
}

async function mountInPage(page: PwPage, options: MountOptions): Promise<void> {
  await page.evaluate(async (opts) => {
    const w = globalThis as unknown as Win;
    const host = w.document.getElementById('ed');
    if (!host) throw new Error('host element #ed not found');
    w.__log = { changes: [], cursors: [], saves: 0 };
    w.__ctrl = await w.__prsEditorRuntime.mountCodeEditor(host, {
      doc: opts.doc,
      label: 'test slide editor',
      elements: opts.elements || [],
      editables: opts.editables || [],
      onChange: (doc: string) => {
        w.__log.changes.push(doc);
      },
      onCursorElement: (id: string | null) => {
        w.__log.cursors.push(id);
      },
      onSave: () => {
        w.__log.saves += 1;
      },
    });
  }, options);
}

async function readState(page: PwPage): Promise<{ doc: string; selection: EditorSelection; log: EditorLog; hasEditor: boolean; readonlyAttr: string | null }> {
  return page.evaluate(() => {
    const w = globalThis as unknown as Win;
    const content = w.document.querySelector('.cm-content');
    return {
      doc: w.__ctrl.getDoc(),
      selection: w.__ctrl.getSelection(),
      log: { changes: w.__log.changes.slice(), cursors: w.__log.cursors.slice(), saves: w.__log.saves },
      hasEditor: w.document.querySelector('.cm-editor') !== null,
      readonlyAttr: content ? content.getAttribute('contenteditable') : null,
    };
  });
}

const DOC = [
  '---',
  'id: demo',
  'layout: bullets',
  'title: Demo',
  '---',
  '<h2 data-slot="title" data-id="title">Hello</h2>',
  '<p data-id="body">World</p>',
  '',
].join('\n');

function demoElements(doc: string): {
  elements: Array<{ id: string; sourceRange: { start: number; end: number } }>;
  editables: Array<{ tag: string; id?: string; sourceRange: { start: number; end: number } }>;
  titleStart: number;
  titleEnd: number;
  pStart: number;
  pEnd: number;
  world: number;
} {
  const titleStart = doc.indexOf('<h2');
  const titleEnd = doc.indexOf('</h2>') + '</h2>'.length;
  const pStart = doc.indexOf('<p ');
  const pEnd = doc.indexOf('</p>') + '</p>'.length;
  return {
    elements: [
      { id: 'title', sourceRange: { start: titleStart, end: titleEnd } },
      { id: 'body', sourceRange: { start: pStart, end: pEnd } },
    ],
    editables: [
      { tag: 'h2', id: 'title', sourceRange: { start: titleStart, end: titleEnd } },
      { tag: 'p', id: 'body', sourceRange: { start: pStart, end: pEnd } },
    ],
    titleStart,
    titleEnd,
    pStart,
    pEnd,
    world: doc.indexOf('World'),
  };
}

beforeAll(async () => {
  await ensureClientBuilt();
  editorCode = readFileSync(EDITOR_DIST_FILE, 'utf8');
  expect(editorCode.length).toBeGreaterThan(1000);
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    // Never skip: a missing browser is a failed gate with an actionable hint.
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для editor-browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
});

describe('CodeMirror 6 from dist/editor.bundle.js in Chromium (T4.1)', () => {
  it('mounts .cm-editor into the host; typing fires onChange; Ctrl+Z undoes; Ctrl+S fires onSave without inserting text', async () => {
    const { page, errors } = await openPage();
    try {
      await mountInPage(page, { doc: DOC, ...demoElements(DOC) });
      const mounted = await readState(page);
      expect(mounted.hasEditor).toBe(true);
      expect(mounted.doc).toBe(DOC);
      expect(await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        return w.document.querySelectorAll('.cm-line').length;
      })).toBeGreaterThanOrEqual(8);

      // Put the cursor at the end and type a character.
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.revealRange(w.__ctrl.getDoc().length, w.__ctrl.getDoc().length);
      });
      await page.keyboard.type('Z');
      await page.waitForTimeout(120);
      const typed = await readState(page);
      expect(typed.doc).toBe(DOC + 'Z');
      expect(typed.log.changes.length).toBeGreaterThanOrEqual(1);
      expect(typed.log.changes.at(-1)).toBe(DOC + 'Z');

      // Ctrl+Z undoes the user edit (CodeMirror history) — onChange reports the undone document.
      const changesBeforeUndo = typed.log.changes.length;
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(120);
      const undone = await readState(page);
      expect(undone.doc).toBe(DOC);
      expect(undone.log.changes.length).toBeGreaterThan(changesBeforeUndo);
      expect(undone.log.changes.at(-1)).toBe(DOC);

      // Ctrl+S calls onSave and is prevented (no 's' inserted into the document).
      await page.keyboard.press('Control+s');
      await page.waitForTimeout(80);
      const saved = await readState(page);
      expect(saved.log.saves).toBe(1);
      expect(saved.doc).toBe(DOC);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('setReadOnly(true) blocks input (contenteditable=false + readOnly) and setReadOnly(false) restores it', async () => {
    const { page, errors } = await openPage();
    try {
      await mountInPage(page, { doc: DOC, ...demoElements(DOC) });
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setReadOnly(true);
        w.__ctrl.revealRange(w.__ctrl.getDoc().length, w.__ctrl.getDoc().length);
      });
      await page.waitForTimeout(60);
      const readOnly = await readState(page);
      expect(readOnly.readonlyAttr).toBe('false');
      await page.keyboard.type('SHOULD_NOT_INSERT');
      await page.waitForTimeout(100);
      const afterReadOnlyTyping = await readState(page);
      expect(afterReadOnlyTyping.doc).toBe(DOC);
      expect(afterReadOnlyTyping.log.changes).toEqual([]);

      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setReadOnly(false);
        w.__ctrl.revealRange(w.__ctrl.getDoc().length, w.__ctrl.getDoc().length);
      });
      await page.waitForTimeout(60);
      const editable = await readState(page);
      expect(editable.readonlyAttr).toBe('true');
      await page.keyboard.type('ok');
      await page.waitForTimeout(100);
      const afterTyping = await readState(page);
      expect(afterTyping.doc).toBe(DOC + 'ok');
      expect(afterTyping.log.changes.length).toBeGreaterThan(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('external setDoc diff keeps the cursor, does not call onChange, enters history (Ctrl+Z) with addToHistory; echo/reset history behave', async () => {
    const { page, errors } = await openPage();
    try {
      await mountInPage(page, { doc: 'abcdef', elements: [], editables: [] });
      // Cursor after 'abc'.
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.revealRange(3, 3);
      });
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setDoc('abcXYZdef', { addToHistory: true });
      });
      await page.waitForTimeout(80);
      const external = await readState(page);
      expect(external.doc).toBe('abcXYZdef');
      expect(external.log.changes).toEqual([]); // programmatic diff → no onChange (no echo loop)
      // The cursor was mapped through the change, not reset to 0.
      expect(external.selection.from).toBeGreaterThanOrEqual(3);
      expect(external.selection.from).toBeLessThanOrEqual(6);

      // The external diff is one history step: Ctrl+Z restores the previous document.
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(100);
      const undone = await readState(page);
      expect(undone.doc).toBe('abcdef');
      expect(undone.log.changes.at(-1)).toBe('abcdef');

      // addToHistory:false (echo of our own save) adds no history entry.
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setDoc('echoed', { addToHistory: false });
      });
      await page.waitForTimeout(60);
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(100);
      expect((await readState(page)).doc).toBe('echoed');

      // resetHistory: a new EditorState with an empty history — Ctrl+Z does nothing.
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setDoc('fresh-start', { resetHistory: true });
      });
      await page.waitForTimeout(60);
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.revealRange(w.__ctrl.getDoc().length, w.__ctrl.getDoc().length);
      });
      await page.keyboard.type('!');
      await page.waitForTimeout(100);
      expect((await readState(page)).doc).toBe('fresh-start!');
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(100);
      // First undo after reset removes the typed '!' and stops there (no pre-reset history).
      expect((await readState(page)).doc).toBe('fresh-start');
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(100);
      expect((await readState(page)).doc).toBe('fresh-start');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('revealRange sets selection + focus; cursor inside an element → onCursorElement(id), front matter → null; setElements refreshes the mapping', async () => {
    const { page, errors } = await openPage();
    try {
      const demo = demoElements(DOC);
      await mountInPage(page, { doc: DOC, elements: [], editables: [] });
      // No elements yet: reveal into the title text — nothing addressable, no cursor callback (initial null is not emitted).
      await page.evaluate((offset) => {
        const w = globalThis as unknown as Win;
        w.__ctrl.revealRange(offset, offset);
      }, demo.titleStart + 30);
      await page.waitForTimeout(60);
      const beforeElements = await readState(page);
      expect(beforeElements.selection.from).toBe(demo.titleStart + 30);
      expect(beforeElements.log.cursors).toEqual([]);

      // setElements makes the cursor → focusedId mapping work for the current selection.
      await page.evaluate((data) => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setElements(data.elements, data.editables);
      }, { elements: demo.elements, editables: demo.editables });
      await page.waitForTimeout(60);
      expect((await readState(page)).log.cursors.at(-1)).toBe('title');

      // Reveal the whole <h2>: selection anchored at its start/end and the cursor element is the title.
      await page.evaluate((data) => {
        const w = globalThis as unknown as Win;
        w.__ctrl.revealRange(data.start, data.end);
      }, { start: demo.titleStart, end: demo.titleEnd });
      await page.waitForTimeout(60);
      const titleSel = await readState(page);
      expect(titleSel.selection).toMatchObject({ from: demo.titleStart, to: demo.titleEnd });
      expect(titleSel.log.cursors.at(-1)).toBe('title');
      // T4.1b M5: the DOM selection is real — the editor has focus, the
      // drawSelection layer rendered one background marker for the non-empty
      // range, and the browser selection text is exactly the revealed <h2>.
      const domTitle = await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        const selection = w.getSelection();
        return {
          focused: w.document.querySelector('.cm-editor')?.classList.contains('cm-focused') ?? false,
          backgrounds: w.document.querySelectorAll('.cm-selectionBackground').length,
          selectionText: selection ? selection.toString() : null,
        };
      });
      expect(domTitle.focused).toBe(true);
      expect(domTitle.backgrounds).toBe(1);
      expect(domTitle.selectionText).toBe(DOC.slice(demo.titleStart, demo.titleEnd));

      // Cursor in the front matter → null (no element contains it).
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.revealRange(5, 5);
      });
      await page.waitForTimeout(60);
      const front = await readState(page);
      expect(front.selection).toMatchObject({ from: 5, to: 5 });
      expect(front.log.cursors.at(-1)).toBeNull();

      // Cursor in the <p> text → body.
      await page.evaluate((offset) => {
        const w = globalThis as unknown as Win;
        w.__ctrl.revealRange(offset, offset);
      }, demo.world + 2);
      await page.waitForTimeout(60);
      const body = await readState(page);
      expect(body.log.cursors.at(-1)).toBe('body');
      // T4.1b M5: assert the real DOM values instead of the old meaningless
      // `typeof domSelected === 'boolean'`. This reveal is a collapsed cursor:
      // the editor is focused, drawSelection renders NO selection background
      // for an empty range, and the browser selection text is empty.
      // (A non-empty selection was checked above: 1 background + the exact text.)
      const domCollapsed = await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        const selection = w.getSelection();
        return {
          focused: w.document.querySelector('.cm-editor')?.classList.contains('cm-focused') ?? false,
          backgrounds: w.document.querySelectorAll('.cm-selectionBackground').length,
          selectionText: selection ? selection.toString() : null,
        };
      });
      expect(domCollapsed.focused).toBe(true);
      expect(domCollapsed.backgrounds).toBe(0);
      expect(domCollapsed.selectionText).toBe('');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('setDiagnostics draws error/warn line classes with title, supports ranges and clears; out-of-range lines are clamped', async () => {
    const { page, errors } = await openPage();
    try {
      const demo = demoElements(DOC);
      await mountInPage(page, { doc: DOC, ...demo });
      await page.evaluate((data) => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setDiagnostics([
          { line: 6, severity: 'error', message: 'bad title' },
          { line: 7, severity: 'warn', message: 'warn body' },
          { start: data.world, end: data.world + 5, severity: 'warn', message: 'range warn' },
        ]);
      }, { world: demo.world });
      await page.waitForTimeout(80);
      const state = await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        const errors = w.document.querySelectorAll('.cm-line.prs-cm-line-error');
        const warns = w.document.querySelectorAll('.cm-line.prs-cm-line-warn');
        const texts = (nodes: ArrayLike<Elem>): string[] => {
          const out: string[] = [];
          for (let i = 0; i < nodes.length; i += 1) {
            const node = nodes[i];
            if (node) out.push(String(node.textContent || ''));
          }
          return out;
        };
        const first = errors[0];
        const second = warns[0];
        return {
          errorCount: errors.length,
          warnCount: warns.length,
          errorLines: texts(errors),
          warnLines: texts(warns),
          errorTitle: first ? first.getAttribute('title') : null,
          warnTitle: second ? second.getAttribute('title') : null,
        };
      });
      expect(state.errorCount).toBe(1);
      expect(state.warnCount).toBe(1);
      expect(state.errorLines[0]).toContain('<h2');
      expect(state.warnLines[0]).toContain('<p');
      expect(state.errorTitle).toBe('bad title');
      expect(state.warnTitle).toContain('warn body');
      expect(state.warnTitle).toContain('range warn');

      // Clearing removes all line decorations.
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setDiagnostics([]);
      });
      await page.waitForTimeout(60);
      const cleared = await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        return {
          errors: w.document.querySelectorAll('.prs-cm-line-error').length,
          warns: w.document.querySelectorAll('.prs-cm-line-warn').length,
        };
      });
      expect(cleared).toEqual({ errors: 0, warns: 0 });

      // A line beyond the document is clamped to the last line (never throws).
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        w.__ctrl.setDiagnostics([{ line: 999, severity: 'error', message: 'clamped' }]);
      });
      await page.waitForTimeout(60);
      const clamped = await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        const list = w.document.querySelectorAll('.cm-line.prs-cm-line-error');
        const node = list[list.length - 1];
        return { count: list.length, title: node ? node.getAttribute('title') : null };
      });
      expect(clamped.count).toBe(1);
      expect(clamped.title).toBe('clamped');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('destroy() removes the editor and only our root; the host and its other children stay; a repeated destroy is safe', async () => {
    const { page, errors } = await openPage();
    try {
      // A pre-existing child of the host must survive mount + destroy untouched.
      await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        const host = w.document.getElementById('ed');
        if (host) host.innerHTML = '<span id="keep">keep</span>';
      });
      await mountInPage(page, { doc: DOC, ...demoElements(DOC) });
      expect((await readState(page)).hasEditor).toBe(true);
      const afterDestroy = await page.evaluate(() => {
        const w = globalThis as unknown as Win;
        const host = w.document.getElementById('ed');
        w.__ctrl.destroy();
        let secondThrow: string | null = null;
        try {
          w.__ctrl.destroy();
        } catch (error) {
          secondThrow = error instanceof Error ? error.message : String(error);
        }
        return {
          hostExists: host !== null,
          editor: w.document.querySelector('.cm-editor') !== null,
          root: w.document.querySelector('.prs-cm-root') !== null,
          outside: w.document.getElementById('outside') ? w.document.getElementById('outside')?.textContent : null,
          hostHtml: host ? host.innerHTML : null,
          secondThrow,
        };
      });
      expect(afterDestroy.hostExists).toBe(true);
      expect(afterDestroy.editor).toBe(false);
      expect(afterDestroy.root).toBe(false);
      expect(afterDestroy.outside).toBe('outside');
      expect(afterDestroy.hostHtml).toContain('id="keep"');
      expect(afterDestroy.hostHtml).toContain('keep');
      expect(afterDestroy.hostHtml).not.toContain('cm-editor');
      expect(afterDestroy.secondThrow).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
