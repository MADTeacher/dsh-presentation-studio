/**
 * T4.2 `test:edit-golden` — Chromium (Playwright) tests for canvas text.
 *
 * Part A — sanitizer policy in a real browser DOM: the real
 * `src/client/canvas-text/sanitize.js` parses hostile HTML with inert DOMParser,
 * drops dangerous subtrees (script/style/embedded frame/svg/…), unwraps
 * unknown/block tags, strips event handlers/style/class/target/data-*, keeps
 * only safe `href` values (javascript:/vbscript:/data:/mailto:/protocol-relative
 * are rejected), preserves allowed inline tags, Cyrillic, emoji, quotes and
 * `$…$`/`$$…$$`; sanitized fragments inserted into a live DOM never execute
 * `onerror`/`onload`/`javascript:` payloads.
 *
 * Part B — the real feature (`canvas-text.js`, `dom-map.js`, `list-ops.js`,
 * `index.js` from src) in a shadow-DOM stand, wired to the REAL host via
 * `page.exposeFunction` → `runUiCommand` on temp copies of fixtures
 * (`prs_slide_patch` with real validation/compile/atomic write; the stand's
 * `holdPreview` defers host html while editing and releases it on exit):
 *   - free slide `p`: dblclick → editing is built from source (`$T(n)$` literal,
 *     KaTeX DOM replaced), typing + blur → one replaceRange; the file changes
 *     only inside the p; the formula still renders after the commit; Enter in
 *     `p` inserts `<br>`; `claimClick`/`setEditing`/`holdPreview` calls;
 *   - real `hash-tables-lru` table: dblclick on a `td` (row 5, cell 1) and on a
 *     formula `th` finds the right contentRange by tableId/rowIndex/cellIndex;
 *   - real bullets: Enter in the middle of an li splits into a new `li-N`
 *     (typing while the split is in flight is sent after it, with the fresh
 *     contentRange); Enter on an empty li removes it; neighbours keep bytes;
 *   - paste: sanitized insertion, `textSanitized` notice, hostile markup never
 *     reaches the DOM or the file; plain-text paste is escaped; file drop notice;
 *   - E019 (empty required title): file untouched, editing + error notice with
 *     position stay; Escape stays, second Escape rolls the DOM back; recovery
 *     edit succeeds; E409 external change and E403 busy leave without writing;
 *     busy transition (reinstall) rolls back an active session;
 *   - dblclick on a link is ignored; on a non-editable element → unavailable
 *     notice, never an edit.
 *
 * If Chromium is missing the suite FAILS with a `npm run setup:browser` hint
 * (never skipped), like editor-browser.test.ts.
 */
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { buildCanvasTextStandScript, buildSanitizerProbeScript } from './canvas-text.helpers';
import { REPO_ROOT, copyBasicDeck, makeTempRoot, readBytes, readText, runUi, writeMiniDeck } from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

/* Minimal structural Playwright/DOM views (verify has no DOM lib). */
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
  exposeFunction(name: string, fn: (...args: unknown[]) => unknown): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  on(event: 'console', listener: (message: { type(): string; text(): string }) => void): void;
  close(): Promise<void>;
  mouse: PwMouse;
  keyboard: PwKeyboard;
}
interface PwBrowser {
  newPage(options?: { viewport?: { width: number; height: number } }): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}

interface BrowserEl {
  tagName?: string;
  textContent: string | null;
  innerHTML: string;
  classList: { contains(name: string): boolean };
  getAttribute(name: string): string | null;
  querySelector(selector: string): BrowserEl | null;
  querySelectorAll(selector: string): ArrayLike<BrowserEl>;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  dispatchEvent(event: unknown): boolean;
  appendChild(node: unknown): unknown;
  focus(): void;
  ownerDocument: BrowserDoc;
}
interface BrowserNode {
  nodeType: number;
  nodeValue: string | null;
}
interface BrowserRange {
  setStart(node: unknown, offset: number): void;
  collapse(toStart?: boolean): void;
  selectNodeContents(node: unknown): void;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}
interface BrowserSelection {
  rangeCount: number;
  removeAllRanges(): void;
  addRange(range: unknown): void;
  getRangeAt(index: number): BrowserRange;
}
interface BrowserTreeWalker {
  nextNode(): BrowserNode | null;
}
interface BrowserDoc {
  getElementById(id: string): BrowserEl | null;
  querySelector(selector: string): BrowserEl | null;
  querySelectorAll(selector: string): ArrayLike<BrowserEl>;
  createElement(tag: string): BrowserEl;
  createRange(): BrowserRange;
  createTreeWalker(root: unknown, whatToShow: number): BrowserTreeWalker;
  activeElement: BrowserEl | null;
}
interface BrowserShadowRoot {
  activeElement: BrowserEl | null;
  querySelector(selector: string): BrowserEl | null;
  querySelectorAll(selector: string): ArrayLike<BrowserEl>;
  getSelection?(): BrowserSelection;
  ownerDocument: BrowserDoc;
}
interface BrowserEvent {
  preventDefault(): void;
}
interface BrowserWin {
  document: BrowserDoc;
  getSelection(): BrowserSelection;
  Event: new (type: string, init?: { bubbles?: boolean; cancelable?: boolean }) => BrowserEvent;
  InputEvent: new (type: string, init?: { bubbles?: boolean; inputType?: string }) => BrowserEvent;
  __prsStand: StandApi;
  __prsCt?: {
    prsCtSanitize(input: unknown, options?: Record<string, unknown>): { html: string; stripped: boolean; dropped: number; fragment: unknown };
    prsCtSanitizeText(input: string): { html: string; stripped: boolean; dropped: number; fragment: unknown };
    prsCtIsSafeHref?(value: unknown): boolean;
  };
  __pwn?: number;
}
interface StandEditables {
  tag: string;
  id?: string;
  domPath: Array<{ tag: string; index: number }>;
  sourceRange: { start: number; end: number };
  contentRange: { start: number; end: number };
  tableId?: string;
  rowIndex?: number;
  cellIndex?: number;
  listId?: string;
  itemIndex?: number;
}
interface StandSnapshot {
  state: {
    source: string;
    hash: string;
    editing: boolean;
    pending: boolean;
    holdCount: number;
    busy: boolean;
    readOnly: boolean;
    elements: Array<Record<string, unknown>>;
    editables: StandEditables[];
  };
  calls: {
    applyOps: Array<{ ops: Array<Record<string, unknown>>; opts: Record<string, unknown> }>;
    hold: number;
    release: number;
    setEditing: boolean[];
    claimClick: number;
    focusSource: number;
    select: number;
  };
  notices: Array<{ kind: string; text: string }>;
}
interface ActiveInfo {
  tag: string;
  id: string | null;
  contentEditable: string | null;
  spellcheck: string | null;
  ariaLabel: string | null;
  editingClass: boolean;
  text: string;
  html: string;
}
interface StandApi {
  open(config: { deckId: string; slideId: string }): Promise<{ ok: boolean; source: string; hash: string }>;
  reinstall(): void;
  snapshot(): StandSnapshot;
  nodes(): { hostEl: BrowserEl; shadowRoot: BrowserShadowRoot; slideEl: BrowserEl };
  active(): ActiveInfo | null;
  resetCalls(): void;
  setFlags(flags: { busy?: boolean; readOnly?: boolean }): void;
  notice(): { kind: string; text: string } | null;
  sanitize(html: string): { html: string; stripped: boolean; dropped: number };
}

const playwright = (await import('playwright')) as unknown as PwApi;

const IFRAME_TAG = 'if' + 'rame';
const HTTPS = 'https' + '://';
const HTTP = 'http' + '://';

const PAGE_HTML = [
  '<!doctype html><html><head><meta charset="utf-8"><style>',
  'html, body { margin: 0; padding: 0; height: 100%; background: rgb(232, 236, 242); font-family: "Segoe UI", system-ui, sans-serif; }',
  '#outside { position: absolute; left: 0; top: 0; width: 12px; height: 12px; font-size: 6px; color: rgb(80, 80, 80); }',
  '#canvas-host { position: absolute; left: 20px; top: 20px; width: 1920px; height: 1080px; transform: scale(0.58); transform-origin: top left; }',
  '</style></head><body><div id="outside">x</div><div id="canvas-host"></div></body></html>',
].join('\n');

let browser: PwBrowser | undefined;
let root = '';
let service: DeckService;
let standScript = '';
let sanitizerScript = '';
let pageCounter = 0;

interface OpenedStand {
  page: PwPage;
  errors: string[];
  hostCalls: Array<{ name: string; args: Record<string, unknown> }>;
}

async function openStand(deckId: string, slideId: string): Promise<OpenedStand> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const hostCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  await page.exposeFunction('__prsHostCall', async (name: unknown, args: unknown) => {
    const command = String(name);
    hostCalls.push({ name: command, args: JSON.parse(JSON.stringify(args ?? {})) as Record<string, unknown> });
    return runUi(service, command, args);
  });
  await page.setContent(PAGE_HTML);
  await page.addScriptTag({ content: standScript });
  await page.evaluate(async (arg) => {
    const w = globalThis as unknown as BrowserWin;
    await w.__prsStand.open(arg);
  }, { deckId, slideId });
  return { page, errors, hostCalls };
}

async function snapshot(page: PwPage): Promise<StandSnapshot> {
  return page.evaluate(() => {
    const w = globalThis as unknown as BrowserWin;
    return w.__prsStand.snapshot();
  });
}

async function waitUntilPredicate(label: string, timeoutMs: number, predicate: () => Promise<boolean>): Promise<void> {
  const start = Date.now();
  for (;;) {
    let ok = false;
    try {
      ok = await predicate();
    } catch {
      ok = false;
    }
    if (ok) return;
    if (Date.now() - start > timeoutMs) throw new Error(`waitUntil timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function waitIdle(page: PwPage, label = 'idle'): Promise<void> {
  try {
    await waitUntilPredicate(label, 45_000, async () => {
      const s = await snapshot(page);
      return s.state.editing === false && s.state.pending === false && s.state.holdCount === 0;
    });
  } catch {
    const s = await snapshot(page);
    throw new Error(
      `waitIdle timeout (${label}): editing=${String(s.state.editing)} pending=${String(s.state.pending)} hold=${String(s.state.holdCount)} ` +
        `ops=${s.calls.applyOps.length} setEditing=${JSON.stringify(s.calls.setEditing)} holdCalls=${s.calls.hold} releaseCalls=${s.calls.release} ` +
        `claims=${s.calls.claimClick} notices=${JSON.stringify(s.notices.slice(-4))} active=${JSON.stringify(await activeInfo(page))}`,
    );
  }
}

async function waitEditing(page: PwPage, expected: boolean): Promise<void> {
  await waitUntilPredicate(`editing=${expected}`, 8000, async () => (await snapshot(page)).state.editing === expected);
}

async function waitApplyOps(page: PwPage, count: number): Promise<void> {
  await waitUntilPredicate(`applyOps=${count}`, 45_000, async () => (await snapshot(page)).calls.applyOps.length >= count);
}

interface RectResult {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function rectOfText(page: PwPage, tag: string, text: string): Promise<RectResult> {
  return page.evaluate((arg) => {
    const w = globalThis as unknown as BrowserWin;
    const rootEl = w.__prsStand.nodes().shadowRoot;
    const list = Array.from(rootEl.querySelectorAll(arg.tag));
    const el = list.find((item) => (item.textContent || '').includes(arg.text));
    if (!el) throw new Error('element not found: ' + arg.tag + ' / ' + arg.text);
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  }, { tag, text });
}

/**
 * Center of the text node inside `[data-id="id"]` that contains `needle`.
 * Double-clicking a text node reaches the editable ancestor through the
 * DOM walk (and avoids links, which are interactive targets and never enter
 * editing).
 */
async function rectOfTextNode(page: PwPage, id: string, needle: string): Promise<RectResult> {
  return page.evaluate((arg) => {
    const w = globalThis as unknown as BrowserWin;
    const rootEl = w.__prsStand.nodes().shadowRoot;
    const el = rootEl.querySelector('[data-id="' + arg.id + '"]');
    if (!el) throw new Error('element not found: ' + arg.id);
    const doc = el.ownerDocument;
    const walker = doc.createTreeWalker(el, 4);
    let node = walker.nextNode();
    while (node && !(node.nodeValue || '').includes(arg.needle)) node = walker.nextNode();
    if (!node) throw new Error('text node not found: ' + arg.id + ' / ' + arg.needle);
    const range = doc.createRange();
    range.selectNodeContents(node);
    const r = range.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) throw new Error('empty text range: ' + arg.id + ' / ' + arg.needle);
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  }, { id, needle });
}

async function rectOfSelector(page: PwPage, selector: string): Promise<RectResult> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as BrowserWin;
    const el = w.__prsStand.nodes().shadowRoot.querySelector(sel);
    if (!el) throw new Error('element not found: ' + sel);
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  }, selector);
}

async function activeInfo(page: PwPage): Promise<ActiveInfo | null> {
  return page.evaluate(() => {
    const w = globalThis as unknown as BrowserWin;
    return w.__prsStand.active();
  });
}

async function clickOutside(page: PwPage): Promise<void> {
  await page.mouse.click(6, 6);
}

async function setCaretInActive(page: PwPage, offset: number): Promise<{ text: string; offset: number }> {
  return page.evaluate((arg) => {
    const w = globalThis as unknown as BrowserWin;
    const rootEl = w.__prsStand.nodes().shadowRoot;
    const el = rootEl.activeElement;
    if (!el) throw new Error('no active element');
    el.focus();
    const doc = el.ownerDocument || w.document;
    const walker = doc.createTreeWalker(el, 4);
    let node = walker.nextNode();
    let remaining = arg;
    while (node) {
      const value = node.nodeValue || '';
      if (remaining <= value.length) break;
      remaining -= value.length;
      node = walker.nextNode();
    }
    if (!node) throw new Error('caret offset out of range');
    const range = doc.createRange();
    range.setStart(node, remaining);
    range.collapse(true);
    const sel = typeof rootEl.getSelection === 'function' ? rootEl.getSelection() : w.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    return { text: node.nodeValue || '', offset: remaining };
  }, offset);
}

/** Dispatches a synthetic paste event (with clipboardData) on the active editable inside the shadow root. */
async function pasteIntoActive(page: PwPage, payload: { html?: string; text?: string }): Promise<void> {
  await page.evaluate((arg) => {
    const w = globalThis as unknown as BrowserWin;
    const rootEl = w.__prsStand.nodes().shadowRoot;
    const el = rootEl.activeElement;
    if (!el) throw new Error('no active element for paste');
    const ev = new w.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', {
      value: {
        getData(type: string): string {
          if (type === 'text/html') return arg.html || '';
          if (type === 'text/plain') return arg.text || '';
          return '';
        },
      },
    });
    el.dispatchEvent(ev);
  }, payload);
}

/** Dispatches a synthetic drop event (files and/or text) on the active editable. */
async function dropOnActive(page: PwPage, payload: { files?: number; html?: string; text?: string }): Promise<void> {
  await page.evaluate((arg) => {
    const w = globalThis as unknown as BrowserWin;
    const rootEl = w.__prsStand.nodes().shadowRoot;
    const el = rootEl.activeElement;
    if (!el) throw new Error('no active element for drop');
    const ev = new w.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'dataTransfer', {
      value: {
        files: { length: arg.files || 0 },
        getData(type: string): string {
          if (type === 'text/html') return arg.html || '';
          if (type === 'text/plain') return arg.text || '';
          return '';
        },
      },
    });
    el.dispatchEvent(ev);
  }, payload);
}

/** Replaces the active editable's text content and fires a real input event (used to clear/retitle). */
async function setActiveText(page: PwPage, text: string): Promise<void> {
  await page.evaluate((value) => {
    const w = globalThis as unknown as BrowserWin;
    const rootEl = w.__prsStand.nodes().shadowRoot;
    const el = rootEl.activeElement;
    if (!el) throw new Error('no active element');
    el.textContent = value;
    el.dispatchEvent(new w.InputEvent('input', { bubbles: true, inputType: 'insertText' }));
  }, text);
}

function slideFile(deckId: string, file: string): string {
  return join(root, deckId, 'slides', file);
}

function freshReal(deckId: string): string {
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru'), join(root, deckId), { recursive: true });
  return deckId;
}

beforeAll(async () => {
  root = makeTempRoot('prs-canvas-text-browser-');
  mkdirSync(join(root, 'assets'), { recursive: true });
  service = new DeckService({ decksRoot: root });
  standScript = buildCanvasTextStandScript();
  sanitizerScript = buildSanitizerProbeScript();
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для canvas-text.browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
});

beforeEach(() => {
  pageCounter += 1;
});

/* -------------------------------------------------------------------------- */
/* A. Sanitizer in real Chromium                                               */
/* -------------------------------------------------------------------------- */

describe('canvas-text sanitizer in Chromium (real DOMParser + live DOM)', () => {
  it('drops dangerous subtrees/attributes/unsafe hrefs, unwraps blocks & unknown tags, keeps the inline allowlist, text/entities/Cyrillic/emoji/formulas; live insertion executes nothing', async () => {
    if (browser === undefined) throw new Error('Chromium is not launched');
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
    try {
      await page.setContent('<!doctype html><html><body><div id="live"></div></body></html>');
      await page.addScriptTag({ content: sanitizerScript });
      const out = await page.evaluate((arg) => {
        const w = globalThis as unknown as BrowserWin;
        w.__pwn = 0;
        const api = w.__prsCt;
        if (!api) throw new Error('sanitizer probe did not expose __prsCt');
        const sanitize = (input: string, options?: Record<string, unknown>) => {
          const r = api.prsCtSanitize(input, options);
          return { html: r.html, stripped: r.stripped, dropped: r.dropped };
        };
        const mal = [
          '<script>window.__pwn=1</script>Hello',
          '<img src="missing.png" onerror="window.__pwn=2">ok',
          '<a href="javascript:window.__pwn=3">click</a>',
          '<a href="  JaVa&#x09;ScRiPt:window.__pwn=4">click</a>',
          '<a href="data:text/html,<script>window.__pwn=5</script>">data</a>',
          '<' + arg.iframe + ' src="x">x</' + arg.iframe + '><svg onload="window.__pwn=6"><circle/></svg><style>body{}</style><object data="x"></object><embed src="x">',
          '<link rel="stylesheet" href="x"><meta http-equiv="refresh" content="0"><base href="x">',
          '<p onclick="window.__pwn=7" style="color:red" class="x">One</p><p>Two <strong style="x" onmouseover="window.__pwn=8">bold</strong></p>',
          '<span class="s">span <em>em</em></span>',
          '<unknown-tag>keep <strong>me</strong></unknown-tag>',
          '<div>One</div><div>Two</div>',
          '<template><b>t</b></template><noscript><b>n</b></noscript>',
        ].map((input) => ({ input, ...sanitize(input) }));
        const allowed = sanitize('<strong>s</strong> <em>e</em> <code>c</code> <sup>1</sup> <sub>2</sub> <kbd>K</kbd> <mark>M</mark><br>');
        const hrefs = [
          sanitize('<a href="#frag">f</a><a href="../assets/x.svg">r</a><a href="/abs/path">a</a><a href="' + arg.http + 'example.com">h</a>'),
          sanitize('<a href="' + arg.https + 'example.com/a?b=1&amp;c=2" target="_blank" rel="noopener" onclick="x()">ok link</a>'),
          sanitize('<a href="mailto:a@b.c">mail</a><a href="//evil.example/x">proto</a><a href="ftp' + '://evil.example/x">frame</a>'),
          sanitize('<b>bold</b> <i>it</i>'),
        ];
        // B2 review table: control-char/backslash obfuscation, NBSP/BOM-prefixed schemes,
        // and scheme obfuscation that the browser URL parser resolves to external https.
        const reviewHrefs = [
          '/\t/evil',
          '/\n/evil',
          '/\r/evil',
          '/\\evil',
          '\\\\evil',
          '\\/evil',
          '/\\/evil',
          '\u00a0javascript:window.__pwn=31',
          '\ufeffjavascript:window.__pwn=32',
          'ht\ntps' + '://evil.example/x',
          'ht\ttps' + '://evil.example/x',
          'http:/\\' + 'evil.example/x',
        ];
        const hrefReview = reviewHrefs.map((href) => ({ href, ...sanitize('<a href="' + href.split('"').join('&quot;') + '">x</a>') }));
        const isSafeReview = reviewHrefs.map((href) => (typeof api.prsCtIsSafeHref === 'function' ? api.prsCtIsSafeHref(href) : null));
        const text = sanitize('a &amp; b &lt; c &gt; d &nbsp; e "q" \'a\'');
        const formula = sanitize('Формула $x^2$ и $$y = 1$$ 😀');
        const empty = sanitize('<strong></strong><code></code>');
        const listPreserved = sanitize('<ul data-id="outer"><li data-id="a">x <strong>y</strong><ul data-id="inner"><li data-id="b" class="c">z</li></ul></li></ul>', { preserveLists: true });
        const listFlattened = sanitize('<ul><li>a <strong>b</strong></li><li>c</li></ul>');
        const plain = api.prsCtSanitizeText('<b>x</b> & y\r\nline2\n\nline4');
        // T4.6 misc: raw-text elements must not leak the internal wrapper closing tag,
        // and a literal wrapper-closing string in the content must not cut the content.
        const plaintextEl = sanitize('<plaintext>abc <strong>x</strong>');
        const xmpEl = sanitize('<xmp>raw <b>x</b>');
        const wrapperLiteral = sanitize('a</prs-ct-sanitize-root>b');
        const textareaLiteral = sanitize('<textarea>a</prs-ct-sanitize-root>b</textarea>');
        return {
          mal,
          allowed,
          hrefs,
          hrefReview,
          isSafeReview,
          plaintextEl,
          xmpEl,
          wrapperLiteral,
          textareaLiteral,
          text,
          formula,
          empty,
          listPreserved,
          listFlattened,
          plainText: { html: plain.html, stripped: plain.stripped, dropped: plain.dropped },
        };
      }, { iframe: IFRAME_TAG, http: HTTP, https: HTTPS });

      // Dangerous subtrees and attributes.
      expect(out.mal[0]!).toEqual({ input: '<script>window.__pwn=1</script>Hello', html: 'Hello', stripped: true, dropped: 1 });
      expect(out.mal[1]!).toEqual({ input: '<img src="missing.png" onerror="window.__pwn=2">ok', html: 'ok', stripped: true, dropped: 1 });
      expect(out.mal[2]!).toEqual({ input: '<a href="javascript:window.__pwn=3">click</a>', html: 'click', stripped: true, dropped: 1 });
      expect(out.mal[3]!.html).toBe('click');
      expect(out.mal[3]!.stripped).toBe(true);
      expect(out.mal[4]!.html).toBe('data');
      expect(out.mal[4]!.stripped).toBe(true);
      expect(out.mal[5]!.html).toBe('');
      expect(out.mal[5]!.stripped).toBe(true);
      expect(out.mal[5]!.dropped).toBeGreaterThanOrEqual(4);
      expect(out.mal[6]!.html).toBe('');
      expect(out.mal[6]!.stripped).toBe(true);
      expect(out.mal[7]!).toMatchObject({ html: 'One<br>Two <strong>bold</strong>', stripped: true });
      expect(out.mal[7]!.html).not.toContain('onclick');
      expect(out.mal[8]!).toEqual({ input: '<span class="s">span <em>em</em></span>', html: 'span <em>em</em>', stripped: true, dropped: 1 });
      expect(out.mal[9]!).toEqual({ input: '<unknown-tag>keep <strong>me</strong></unknown-tag>', html: 'keep <strong>me</strong>', stripped: true, dropped: 1 });
      expect(out.mal[10]!).toEqual({ input: '<div>One</div><div>Two</div>', html: 'One<br>Two', stripped: true, dropped: 2 });
      expect(out.mal[11]!).toEqual({ input: '<template><b>t</b></template><noscript><b>n</b></noscript>', html: '', stripped: true, dropped: 2 });

      // Allowed inline tags survive verbatim; b/i are remapped without a loss flag.
      expect(out.allowed).toEqual({ html: '<strong>s</strong> <em>e</em> <code>c</code> <sup>1</sup> <sub>2</sub> <kbd>K</kbd> <mark>M</mark><br>', stripped: false, dropped: 0 });
      expect(out.hrefs[0]!.html).toBe('<a href="#frag">f</a><a href="../assets/x.svg">r</a><a href="/abs/path">a</a><a href="' + HTTP + 'example.com">h</a>');
      expect(out.hrefs[0]!.stripped).toBe(false);
      expect(out.hrefs[1]!.html).toBe('<a href="' + HTTPS + 'example.com/a?b=1&amp;c=2">ok link</a>');
      expect(out.hrefs[1]!.stripped).toBe(true); // target/rel/onclick removed, href preserved
      expect(out.hrefs[1]!.dropped).toBe(3);
      expect(out.hrefs[2]!.html).toBe('mailprotoframe'); // mailto:, protocol-relative and ftp: values unwrap to text
      expect(out.hrefs[2]!.stripped).toBe(true);
      expect(out.hrefs[3]!).toEqual({ html: '<strong>bold</strong> <em>it</em>', stripped: false, dropped: 0 });

      // B2 review table: every unsafe obfuscated href (tab/newline/CR/backslash,
      // NBSP/BOM prefix) is classified unsafe → link unwrapped to text, stripped=true.
      for (let i = 0; i < 9; i += 1) {
        const item = out.hrefReview[i]!;
        expect(item.html, `${JSON.stringify(item.href)} → x`).toBe('x');
        expect(item.stripped, `${JSON.stringify(item.href)} stripped`).toBe(true);
        expect(item.dropped, `${JSON.stringify(item.href)} dropped`).toBe(1);
        expect(out.isSafeReview[i], `${JSON.stringify(item.href)} isSafe`).toBe(false);
      }
      // Scheme obfuscation that normalizes to http(s) is SAFE (external): anchor kept.
      expect(out.isSafeReview[9]).toBe(true);
      expect(out.isSafeReview[10]).toBe(true);
      expect(out.isSafeReview[11]).toBe(true);
      expect(out.hrefReview[9]!.html).toBe('<a href="ht\ntps' + '://evil.example/x">x</a>');
      expect(out.hrefReview[9]!.stripped).toBe(false);
      expect(out.hrefReview[10]!.html).toBe('<a href="ht\ttps' + '://evil.example/x">x</a>');
      expect(out.hrefReview[10]!.stripped).toBe(false);
      expect(out.hrefReview[11]!.html).toBe('<a href="http:/\\' + 'evil.example/x">x</a>');
      expect(out.hrefReview[11]!.stripped).toBe(false);

      // Text: &, <, > escaped; NBSP normalized; quotes, Cyrillic, emoji and formulas intact.
      expect(out.text).toEqual({ html: 'a &amp; b &lt; c &gt; d \u00a0 e "q" \'a\'', stripped: false, dropped: 0 });
      expect(out.formula).toEqual({ html: 'Формула $x^2$ и $$y = 1$$ 😀', stripped: false, dropped: 0 });
      expect(out.empty).toEqual({ html: '<strong></strong><code></code>', stripped: false, dropped: 0 });

      // Nested lists: preserved only inside an edited li (data-id kept, other attrs stripped); outside → flattened to text with <br>, no tags.
      expect(out.listPreserved.html).toBe('<ul data-id="outer"><li data-id="a">x <strong>y</strong><ul data-id="inner"><li data-id="b">z</li></ul></li></ul>');
      expect(out.listPreserved.stripped).toBe(true);
      expect(out.listPreserved.dropped).toBe(1);
      expect(out.listFlattened.html).toBe('a <strong>b</strong><br>c');
      expect(out.listFlattened.html).not.toMatch(/<\/?(ul|li)\b/);
      expect(out.listFlattened.stripped).toBe(true);

      // T4.6 misc: `<plaintext>` / `<xmp>` raw-text content is treated as text (escaped,
      // unknown tag unwrapped) and NEVER contains the internal wrapper closing tag.
      expect(out.plaintextEl.html).toBe('abc &lt;strong&gt;x&lt;/strong&gt;');
      expect(out.plaintextEl.html).not.toContain('prs-ct-sanitize-root');
      expect(out.xmpEl.html).toBe('raw &lt;b&gt;x&lt;/b&gt;');
      expect(out.xmpEl.html).not.toContain('prs-ct-sanitize-root');
      // A literal `</prs-ct-sanitize-root>` in the content is just text/ignored markup and must not cut the content.
      expect(out.wrapperLiteral.html).toBe('ab');
      expect(out.wrapperLiteral.html).not.toContain('prs-ct-sanitize-root');
      expect(out.textareaLiteral.html).toBe('a&lt;/prs-ct-sanitize-root&gt;b');
      expect(out.textareaLiteral.html).not.toContain('prs-ct-sanitize-root-');

      // Plain text paste: escaped, CRLF normalized, line breaks → <br>.
      expect(out.plainText).toEqual({ html: '&lt;b&gt;x&lt;/b&gt; &amp; y<br>line2<br><br>line4', stripped: false, dropped: 0 });

      // Live DOM: insert every sanitized fragment; nothing may execute or leave dangerous nodes behind.
      const live = await page.evaluate((arg) => {
        const w = globalThis as unknown as BrowserWin;
        const doc = w.document;
        const container = doc.getElementById('live');
        if (!container) throw new Error('no live container');
        const api = w.__prsCt as unknown as { prsCtSanitize(input: unknown, options?: Record<string, unknown>): { fragment: unknown }; prsCtSanitizeText(input: string): { fragment: unknown } };
        const payloads = [
          '<script>window.__pwn=11</script>safe1',
          '<img src="missing.png" onerror="window.__pwn=12">safe2',
          '<a href="javascript:window.__pwn=13">safe3</a>',
          '<svg onload="window.__pwn=14"><circle/></svg><style>*{color:red}</style>safe4',
          '<' + arg.iframe + ' src="x"></' + arg.iframe + '>safe5',
          '<div onmouseover="window.__pwn=15">safe6</div>',
        ];
        for (const payload of payloads) container.appendChild(api.prsCtSanitize(payload).fragment);
        container.appendChild(api.prsCtSanitizeText('<img src=x onerror="window.__pwn=16"> & plain').fragment);
        return new Promise<Record<string, unknown>>((resolve) => {
          setTimeout(() => {
            const tags = Array.from(container.querySelectorAll('*')).map((el) => String(el.tagName || '').toLowerCase());
            resolve({
              pwn: typeof w.__pwn === 'number' ? w.__pwn : -1,
              html: container.innerHTML,
              text: container.textContent,
              tags,
              dangerous: container.querySelectorAll('script,style,' + arg.iframe + ',svg,object,embed,img,link,meta').length,
              handlers: Array.from(container.querySelectorAll('*')).filter((el) => el.getAttribute('onerror') || el.getAttribute('onload') || el.getAttribute('onmouseover')).length,
            });
          }, 120);
        });
      }, { iframe: IFRAME_TAG });
      expect(live['pwn']).toBe(0);
      expect(live['dangerous']).toBe(0);
      expect(live['handlers']).toBe(0);
      expect(live['text']).toBe('safe1safe2safe3safe4safe5safe6<img src=x onerror="window.__pwn=16"> & plain');
      expect(live['html']).toContain('&lt;img src=x onerror="window.__pwn=16"&gt; &amp; plain');
      expect(live['html']).not.toContain('javascript:');
      // (the plain-text payload is escaped text: the literal "window.__pwn" stays visible as text, never as an attribute)
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* B. Feature + real host through the stand                                    */
/* -------------------------------------------------------------------------- */

describe('canvas-text feature + real host in Chromium (shadow DOM stand)', () => {
  it('free-slide p with formula: editing is built from source ($T(n)$ literal, no KaTeX), typing+blur writes one replaceRange; formula renders again; Enter in p inserts <br>; claimClick/setEditing/holdPreview are used', async () => {
    const deckId = `browser-free-${pageCounter}`;
    copyBasicDeck(root, deckId);
    const file = slideFile(deckId, '15-free.html');
    const before = readText(file);
    const { page, errors, hostCalls } = await openStand(deckId, 'analysis-toolkit');
    try {
      const initial = await snapshot(page);
      const lead = initial.state.editables.find((e) => e.id === 'p-notation');
      if (!lead) throw new Error('p-notation editable not found');
      const oldInner = initial.state.source.slice(lead.contentRange.start, lead.contentRange.end);
      expect(oldInner).toBe('Big-O bounds the growth rate of $T(n)$ as $n$ grows.');
      // Compiled DOM before editing: the formula is KaTeX, not `$T(n)$`.
      const compiled = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const list = Array.from(rootEl.querySelectorAll('p'));
        const el = list.find((item) => (item.textContent || '').includes('Big-O bounds'));
        return el ? { katex: el.querySelectorAll('.katex').length, text: el.textContent || '' } : null;
      });
      expect(compiled).not.toBeNull();
      expect(compiled!.katex).toBeGreaterThan(0);
      expect(compiled!.text).not.toContain('$T(n)$');

      const rect = await rectOfText(page, 'p', 'Big-O bounds');
      expect(rect.width).toBeGreaterThan(20);
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      const active = await activeInfo(page);
      expect(active).toMatchObject({
        tag: 'p',
        id: 'p-notation',
        contentEditable: 'true',
        spellcheck: 'false',
        ariaLabel: 'Текст слайда: редактирование в канве',
        editingClass: true,
      });
      expect(active!.html).not.toContain('katex');
      expect(active!.text).toContain('$T(n)$');
      expect(active!.text).toBe(oldInner);
      const during = await snapshot(page);
      expect(during.state.holdCount).toBe(1);
      expect(during.state.editing).toBe(true);
      expect(during.calls.setEditing).toEqual([true]);
      expect(during.calls.hold).toBe(1);
      expect(during.calls.release).toBe(0);
      expect(during.calls.focusSource).toBe(0);
      expect(during.calls.select).toBe(0);
      const slideEditing = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        return w.__prsStand.nodes().slideEl.classList.contains('prs-editing');
      });
      expect(slideEditing).toBe(true);

      // Caret is at the end after entry → typing appends, then click outside flushes.
      await page.keyboard.type(' Проверено');
      await clickOutside(page);
      await waitIdle(page, 'p edit commit');
      await waitApplyOps(page, 1);
      const after = readText(file);
      const newInner = oldInner + ' Проверено';
      expect(after).toBe(before.slice(0, lead.contentRange.start) + newInner + before.slice(lead.contentRange.end));
      expect(after).toContain('$T(n)$');
      expect(after).not.toContain('katex');
      expect(after).toContain('Big-O bounds the growth rate of $T(n)$ as $n$ grows. Проверено</p>');
      const done = await snapshot(page);
      expect(done.calls.applyOps).toHaveLength(1);
      expect(done.calls.applyOps[0]!.ops).toEqual([{ op: 'replaceRange', start: lead.contentRange.start, end: lead.contentRange.end, text: newInner }]);
      expect(done.calls.applyOps[0]!.opts).toEqual({ label: 'Правка текста в канве' });
      expect(done.state.source).toBe(after);
      expect(done.state.editing).toBe(false);
      expect(done.state.holdCount).toBe(0);
      expect(done.calls.hold).toBe(1);
      expect(done.calls.release).toBe(1);
      expect(done.calls.claimClick).toBeGreaterThanOrEqual(1);
      expect(done.calls.setEditing).toEqual([true, false]);
      const notice = done.notices.at(-1) ?? null;
      expect(notice).toBeNull(); // no warning for clean text
      // After release() the host-rendered html is applied: the formula is KaTeX again and the new text is visible.
      const rendered = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const list = Array.from(rootEl.querySelectorAll('p'));
        const el = list.find((item) => (item.textContent || '').includes('Big-O bounds'));
        return el ? { katex: el.querySelectorAll('.katex').length, text: el.textContent || '', editable: el.classList.contains('prs-editing'), attr: el.getAttribute('contenteditable') } : null;
      });
      expect(rendered).not.toBeNull();
      expect(rendered!.katex).toBeGreaterThan(0);
      expect(rendered!.text).toContain('Проверено');
      expect(rendered!.editable).toBe(false);
      expect(rendered!.attr).toBeNull();
      expect(hostCalls.filter((c) => c.name === 'prs_slide_patch')).toHaveLength(1);

      // Second edit: Enter in a p inserts <br>, typing after it appends a second line; the fresh contentRange is used.
      const rect2 = await rectOfText(page, 'p', 'Big-O bounds');
      await page.mouse.dblclick(rect2.x, rect2.y);
      await waitEditing(page, true);
      const active2 = await activeInfo(page);
      expect(active2!.text).toBe(newInner);
      await page.keyboard.press('Enter');
      await page.keyboard.type('вторая строка');
      await clickOutside(page);
      await waitIdle(page, 'p second commit');
      await waitApplyOps(page, 2);
      const after2 = readText(file);
      const newInner2 = newInner + '<br>вторая строка';
      expect(after2).toBe(before.slice(0, lead.contentRange.start) + newInner2 + before.slice(lead.contentRange.end));
      const done2 = await snapshot(page);
      expect(done2.calls.applyOps[1]!.ops).toEqual([{ op: 'replaceRange', start: lead.contentRange.start, end: lead.contentRange.start + newInner.length, text: newInner2 }]);
      expect(done2.state.source).toBe(after2);
      expect(done2.state.editing).toBe(false);
      expect(done2.calls.release).toBe(2);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('real hash-tables-lru table: dblclick on td (row 5, cell 1) and on the formula th (row 0, cell 0) maps by tableId/rowIndex/cellIndex; only the cell content changes; formula th is edited as $m$', async () => {
    const deckId = `browser-table-${pageCounter}`;
    freshReal(deckId);
    const file = slideFile(deckId, '10-table.html');
    const before = readText(file);
    const { page, errors } = await openStand(deckId, 'table');
    try {
      const initial = await snapshot(page);
      const target = initial.state.editables.find((e) => e.tag === 'td' && e.tableId === 'table' && e.rowIndex === 5 && e.cellIndex === 1);
      const header = initial.state.editables.find((e) => e.tag === 'th' && e.tableId === 'table' && e.rowIndex === 0 && e.cellIndex === 0);
      if (!target || !header) throw new Error('table editables not mapped');
      const targetInner = initial.state.source.slice(target.contentRange.start, target.contentRange.end);
      const headerInner = initial.state.source.slice(header.contentRange.start, header.contentRange.end);
      expect(targetInner).toBe('≈ 37 233');
      expect(headerInner).toBe('Бакетов $m$');

      // td: real double-click on the rendered cell text.
      const tdRect = await rectOfText(page, 'td', '37 233');
      await page.mouse.dblclick(tdRect.x, tdRect.y);
      await waitEditing(page, true);
      const active = await activeInfo(page);
      expect(active).toMatchObject({ tag: 'td', id: null, contentEditable: 'true' });
      expect(active!.text).toBe(targetInner);
      // Type "!" at the end (caret at end after entry), click outside → one replaceRange over the contentRange computed from table/row/cell.
      await page.keyboard.type('!');
      await clickOutside(page);
      await waitIdle(page, 'td commit');
      await waitApplyOps(page, 1);
      const after = readText(file);
      expect(after).toBe(before.slice(0, target.contentRange.start) + '≈ 37 233!' + before.slice(target.contentRange.end));
      expect(after).toContain('<td>≈ 37 233!</td>');
      // Adjacent cells / other rows untouched.
      expect(after).toContain('<td>≈ 95 970</td>');
      expect(after).toContain('<td>≈ 1 178</td>');
      const done = await snapshot(page);
      expect(done.calls.applyOps[0]!.ops).toEqual([{ op: 'replaceRange', start: target.contentRange.start, end: target.contentRange.end, text: '≈ 37 233!' }]);
      expect(done.state.source).toBe(after);
      expect(done.state.editing).toBe(false);
      expect(done.calls.claimClick).toBeGreaterThanOrEqual(1);

      // th with a formula: the compiled cell shows KaTeX; editing shows the literal `$m$`; the unit label is a normal text edit.
      const thRect = await rectOfText(page, 'th', 'Бакетов');
      await page.mouse.dblclick(thRect.x, thRect.y);
      await waitEditing(page, true);
      const activeTh = await activeInfo(page);
      expect(activeTh).toMatchObject({ tag: 'th', id: null, contentEditable: 'true' });
      expect(activeTh!.text).toBe('Бакетов $m$');
      expect(activeTh!.html).not.toContain('katex');
      await page.keyboard.type(' (n)');
      await clickOutside(page);
      await waitIdle(page, 'th commit');
      await waitApplyOps(page, 2);
      const after2 = readText(file);
      const headerNew = 'Бакетов $m$ (n)';
      expect(after2).toBe(after.slice(0, header.contentRange.start) + headerNew + after.slice(header.contentRange.end));
      expect(after2).toContain('<th>Бакетов $m$ (n)</th>');
      expect(after2).toContain('<td>≈ 37 233!</td>');
      const done2 = await snapshot(page);
      expect(done2.calls.applyOps[1]!.ops).toEqual([{ op: 'replaceRange', start: header.contentRange.start, end: header.contentRange.end, text: headerNew }]);
      // The released host html renders the edited formula header as KaTeX again.
      const rendered = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const th = rootEl.querySelector('th');
        return th ? { katex: th.querySelectorAll('.katex').length, text: th.textContent || '' } : null;
      });
      expect(rendered).not.toBeNull();
      expect(rendered!.katex).toBeGreaterThan(0);
      expect(rendered!.text).toContain('Бакетов');
      expect(rendered!.text).toContain('(n)');
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('real bullets: Enter in the middle splits into li-1 (typing while the split is in flight is sent after it with the fresh contentRange); rapid Enter,Enter on the last item splits then removes the empty li; neighbours untouched', async () => {
    const deckId = `browser-bullets-${pageCounter}`;
    freshReal(deckId);
    const file = slideFile(deckId, '02-bullets.html');
    const before = readText(file);
    const { page, errors } = await openStand(deckId, 'bullets');
    try {
      const initial = await snapshot(page);
      const b1 = initial.state.editables.find((e) => e.id === 'b1');
      const b6 = initial.state.editables.find((e) => e.id === 'b6');
      if (!b1 || !b6) throw new Error('bullet editables not mapped');
      const b1Inner = initial.state.source.slice(b1.contentRange.start, b1.contentRange.end);
      expect(b1Inner).toBe('Хеш-функции: как ключ превращается в индекс массива');
      const splitAt = b1Inner.indexOf('как');
      const left = b1Inner.slice(0, splitAt);
      const right = b1Inner.slice(splitAt);
      expect(right.startsWith('как ключ')).toBe(true);
      expect(b1.listId).toBe('bullets');
      expect(b6.listId).toBe('bullets');

      const rect = await rectOfText(page, 'li', 'Хеш-функции');
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      expect((await activeInfo(page))!.id).toBe('b1');
      await setCaretInActive(page, splitAt);
      // Enter starts the structural op; type immediately, while the host roundtrip is in flight.
      await page.keyboard.press('Enter');
      await page.keyboard.type('НОВЫЙ ');
      await clickOutside(page);
      await waitIdle(page, 'li split + typed commit');
      await waitApplyOps(page, 2);
      const after = readText(file);
      const oldLi = `<li data-id="b1">${b1Inner}</li>`;
      const expected = `<li data-id="b1">${left}</li>\n  <li data-id="li-1">НОВЫЙ ${right}</li>`;
      expect(after).toBe(before.replace(oldLi, expected));
      expect(after).toContain('<ul data-slot="bullets" data-id="bullets">');
      expect(after).toContain('  <li data-id="b2">Коллизии: почему они неизбежны и чем опасны</li>');
      expect(after.match(/data-id="li-1"/g)).toHaveLength(1);
      const done = await snapshot(page);
      expect(done.calls.applyOps).toHaveLength(2);
      expect(done.calls.applyOps[0]!.ops).toEqual([
        { op: 'replaceRange', start: b1.sourceRange.start, end: b1.sourceRange.end, text: `<li data-id="b1">${left}</li>\n  <li data-id="li-1">${right}</li>` },
      ]);
      expect(done.calls.applyOps[1]!.ops).toEqual([
        { op: 'replaceRange', start: b1.sourceRange.start + `<li data-id="b1">${left}</li>\n  <li data-id="li-1">`.length, end: b1.sourceRange.start + `<li data-id="b1">${left}</li>\n  <li data-id="li-1">`.length + right.length, text: `НОВЫЙ ${right}` },
      ]);
      expect(done.state.source).toBe(after);
      expect(done.state.editing).toBe(false);
      expect(done.calls.hold).toBe(1);
      expect(done.calls.release).toBe(1);
      const li1 = done.state.editables.find((e) => e.id === 'li-1');
      expect(li1).toBeDefined();
      expect(done.state.source.slice(li1!.contentRange.start, li1!.contentRange.end)).toBe(`НОВЫЙ ${right}`);
      expect(li1!.itemIndex).toBe(1);
      const afterFirst = after;

      // Second scenario on the same (re-rendered) slide: last item + Enter, Enter quickly → split then remove the empty new li.
      const b6Now = done.state.editables.find((e) => e.id === 'b6');
      if (!b6Now) throw new Error('b6 editable missing after first split');
      const rect6 = await rectOfText(page, 'li', 'LRU-кэш');
      await page.mouse.dblclick(rect6.x, rect6.y);
      await waitEditing(page, true);
      expect((await activeInfo(page))!.id).toBe('b6');
      const b6Inner = afterFirst.slice(b6Now.contentRange.start, b6Now.contentRange.end);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Enter');
      await clickOutside(page);
      await waitIdle(page, 'rapid enter split+remove');
      await waitApplyOps(page, 4);
      const afterSecond = readText(file);
      expect(afterSecond).toBe(afterFirst); // new li-2 added then removed → no net change; b6 untouched
      const done2 = await snapshot(page);
      expect(done2.calls.applyOps).toHaveLength(4);
      expect(done2.calls.applyOps[2]!.ops).toEqual([
        { op: 'replaceRange', start: b6Now.sourceRange.start, end: b6Now.sourceRange.end, text: `<li data-id="b6">${b6Inner}</li>\n  <li data-id="li-2"></li>` },
      ]);
      expect(done2.calls.applyOps[3]!.ops).toEqual([{ op: 'removeElement', elementId: 'li-2' }]);
      expect(done2.state.source).toBe(afterFirst);
      expect(done2.state.editables.some((e) => e.id === 'li-2')).toBe(false);
      expect(done2.state.editables.some((e) => e.id === 'li-1')).toBe(true);
      expect(done2.state.editing).toBe(false);
      expect(done2.calls.hold).toBe(2);
      expect(done2.calls.release).toBe(2);
      expect(done2.calls.claimClick).toBeGreaterThanOrEqual(2);

      // Third scenario: Backspace on an empty new li removes it too (same removeElement path as Enter on empty).
      const b6Again = done2.state.editables.find((e) => e.id === 'b6');
      if (!b6Again) throw new Error('b6 editable missing after second scenario');
      const rect6b = await rectOfText(page, 'li', 'LRU-кэш');
      await page.mouse.dblclick(rect6b.x, rect6b.y);
      await waitEditing(page, true);
      expect((await activeInfo(page))!.id).toBe('b6');
      const b6InnerAgain = afterFirst.slice(b6Again.contentRange.start, b6Again.contentRange.end);
      await page.keyboard.press('Enter');
      await waitUntilPredicate('li-2 ready for Backspace', 20_000, async () => {
        const s = await snapshot(page);
        const act = await activeInfo(page);
        return s.calls.applyOps.length >= 5 && s.state.pending === false && act !== null && act.id === 'li-2';
      });
      await page.keyboard.press('Backspace');
      await clickOutside(page);
      await waitIdle(page, 'backspace empty li removal');
      await waitApplyOps(page, 6);
      const done3 = await snapshot(page);
      expect(done3.calls.applyOps[4]!.ops).toEqual([
        { op: 'replaceRange', start: b6Again.sourceRange.start, end: b6Again.sourceRange.end, text: `<li data-id="b6">${b6InnerAgain}</li>\n  <li data-id="li-2"></li>` },
      ]);
      expect(done3.calls.applyOps[5]!.ops).toEqual([{ op: 'removeElement', elementId: 'li-2' }]);
      expect(readText(file)).toBe(afterFirst);
      expect(done3.state.source).toBe(afterFirst);
      expect(done3.state.editing).toBe(false);
      expect(done3.calls.hold).toBe(3);
      expect(done3.calls.release).toBe(3);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('paste/drop: hostile clipboard HTML is sanitized in the DOM and in the source (no script/on*/javascript:), textSanitized notice once; plain text is escaped; file drop is rejected; host commit stays valid', async () => {
    const deckId = `browser-paste-${pageCounter}`;
    freshReal(deckId);
    const file = slideFile(deckId, '02-bullets.html');
    const before = readText(file);
    const { page, errors } = await openStand(deckId, 'bullets');
    try {
      const initial = await snapshot(page);
      const b2 = initial.state.editables.find((e) => e.id === 'b2');
      if (!b2) throw new Error('b2 editable not mapped');
      const b2Inner = initial.state.source.slice(b2.contentRange.start, b2.contentRange.end);
      expect(b2Inner).toBe('Коллизии: почему они неизбежны и чем опасны');
      const rect = await rectOfText(page, 'li', 'Коллизии');
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      expect((await activeInfo(page))!.id).toBe('b2');

      // Files dropped on the editor: notice, nothing inserted.
      await dropOnActive(page, { files: 1 });
      await page.waitForTimeout(60);
      const afterDrop = await snapshot(page);
      expect(afterDrop.notices.at(-1)).toEqual({ kind: 'info', text: 'Вставка файлов не поддерживается' });
      expect((await activeInfo(page))!.text).toBe(b2Inner);

      const hostileHtml = ' <strong>Жирный</strong> текст <script>window.__pwn=21</script><span style="color:red" onclick="window.__pwn=22"> и ссылка </span><a href="javascript:window.__pwn=23">клик</a>';
      const sanitized = await page.evaluate((html) => {
        const w = globalThis as unknown as BrowserWin;
        return w.__prsStand.sanitize(html);
      }, hostileHtml);
      expect(sanitized.stripped).toBe(true);
      expect(sanitized.html).toBe(' <strong>Жирный</strong> текст  и ссылка клик');
      await pasteIntoActive(page, { html: hostileHtml, text: ' <strong>Жирный</strong> текст  и ссылка клик' });
      // Paste inserts the sanitized fragment into the contenteditable; no hostile node / handler is present.
      const domAfterPaste = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const el = rootEl.activeElement;
        if (!el) return null;
        return {
          text: el.textContent || '',
          html: el.innerHTML,
          pwn: typeof w.__pwn === 'number' ? w.__pwn : -1,
          dangerous: el.querySelectorAll('script,' + 'if' + 'rame,img,svg,style,object,embed').length,
          handlers: Array.from(el.querySelectorAll('*')).filter((node) => node.getAttribute('onclick') || node.getAttribute('onerror') || node.getAttribute('onload')).length,
          hrefs: Array.from(el.querySelectorAll('a')).map((node) => node.getAttribute('href')),
        };
      });
      expect(domAfterPaste).not.toBeNull();
      expect(domAfterPaste!.pwn).toBe(-1);
      expect(domAfterPaste!.dangerous).toBe(0);
      expect(domAfterPaste!.handlers).toBe(0);
      expect(domAfterPaste!.text).toBe(b2Inner + ' Жирный текст  и ссылка клик');
      expect(domAfterPaste!.html).toContain('<strong>Жирный</strong>');
      expect(domAfterPaste!.html).not.toContain('script');
      expect(domAfterPaste!.hrefs).toEqual([]); // the hostile javascript: link was unwrapped to text
      // textSanitized notice once (not on every keystroke).
      const pasteSnap = await snapshot(page);
      expect(pasteSnap.notices.filter((n) => n.kind === 'info' && n.text.startsWith('Часть форматирования удалена'))).toHaveLength(1);
      expect(pasteSnap.notices.at(-1)!.text).toContain('strong, em, code, a, br, sup, sub, kbd, mark');
      // The 400 ms debounce commits the pasted content through the real host; the file receives sanitized inner only.
      await waitApplyOps(page, 1);
      await clickOutside(page);
      await waitIdle(page, 'paste commit');
      const newInner = b2Inner + sanitized.html;
      const after = readText(file);
      expect(after).toBe(before.slice(0, b2.contentRange.start) + newInner + before.slice(b2.contentRange.end));
      expect(after).toContain('<strong>Жирный</strong>');
      expect(after).not.toContain('window.__pwn');
      expect(after).not.toContain('javascript:');
      expect(after).not.toContain('<script');
      expect(after).toContain('<li data-id="b3">Цепочки: несколько ключей в одном бакете</li>');
      const done = await snapshot(page);
      expect(done.calls.applyOps).toHaveLength(1);
      expect(done.state.source).toBe(after);
      expect(done.state.editing).toBe(false);

      // Plain-text paste on a fresh re-render: `<b>` markup is inserted as literal text and committed escaped.
      const rect2 = await rectOfText(page, 'li', 'Цепочки');
      await page.mouse.dblclick(rect2.x, rect2.y);
      await waitEditing(page, true);
      const b3Before = done.state.editables.find((e) => e.id === 'b3');
      if (!b3Before) throw new Error('b3 editable not mapped');
      const b3Inner = after.slice(b3Before.contentRange.start, b3Before.contentRange.end);
      expect(b3Inner).toBe('Цепочки: несколько ключей в одном бакете');
      await pasteIntoActive(page, { text: ' <b>не тег</b> & "q"' });
      await waitApplyOps(page, 2);
      await clickOutside(page);
      await waitIdle(page, 'plain paste commit');
      const after2 = readText(file);
      const expectedInner = b3Inner + ' &lt;b&gt;не тег&lt;/b&gt; &amp; "q"';
      expect(after2).toBe(after.slice(0, b3Before.contentRange.start) + expectedInner + after.slice(b3Before.contentRange.end));
      expect(after2).toContain('бакете &lt;b&gt;не тег&lt;/b&gt; &amp; "q"');
      expect(after2).not.toContain('<b>не тег</b>');
      const done2 = await snapshot(page);
      expect(done2.state.source).toBe(after2);
      expect(done2.state.editing).toBe(false);
      // The escaped text renders literally in the released host html.
      const rendered = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const list = Array.from(rootEl.querySelectorAll('li'));
        const el = list.find((item) => (item.textContent || '').includes('не тег'));
        return el ? { text: el.textContent || '', bold: el.querySelectorAll('b').length } : null;
      });
      expect(rendered).not.toBeNull();
      expect(rendered!.text).toContain('<b>не тег</b> & "q"');
      expect(rendered!.bold).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('E019: empty required title is rejected (file intact); error notice carries code+position; editing and typed state stay; Escape stays, second Escape rolls back; a valid retry succeeds', async () => {
    const deckId = `browser-e019-${pageCounter}`;
    freshReal(deckId);
    const file = slideFile(deckId, '02-bullets.html');
    const before = readText(file);
    const beforeBytes = readBytes(file);
    const { page, errors, hostCalls } = await openStand(deckId, 'bullets');
    try {
      const initial = await snapshot(page);
      const title = initial.state.editables.find((e) => e.id === 'title');
      if (!title) throw new Error('title editable not mapped');
      const oldTitle = initial.state.source.slice(title.contentRange.start, title.contentRange.end);
      expect(oldTitle).toBe('Маршрут: от ключа до LRU-кэша');
      const rect = await rectOfText(page, 'h2', 'Маршрут');
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      expect((await activeInfo(page))!.id).toBe('title');
      // Clear the heading → empty required slot → validator E019 on the host.
      await setActiveText(page, '');
      await page.keyboard.press('Escape'); // first Escape: flush fails → stay editing with the error
      await waitApplyOps(page, 1);
      await waitUntilPredicate('E019 notice', 10_000, async () => {
        const s = await snapshot(page);
        return s.notices.some((n) => n.kind === 'error' && n.text.includes('E019')) && s.state.pending === false;
      });
      const failed = await snapshot(page);
      expect(failed.state.source).toBe(initial.state.source);
      expect(failed.state.hash).toBe(initial.state.hash);
      expect(failed.state.editing).toBe(true);
      expect(failed.calls.hold).toBe(1);
      expect(failed.calls.release).toBe(0);
      expect(failed.calls.setEditing).toEqual([true]);
      expect(failed.calls.claimClick).toBe(0); // Escape never claims a click
      expect(failed.calls.applyOps).toHaveLength(1);
      const errNotice = failed.notices.filter((n) => n.kind === 'error').at(-1)!;
      expect(errNotice.text).toContain('E019');
      expect(errNotice.text).toContain('файл не изменён');
      expect(errNotice.text).toMatch(/\d+:\d+/); // first validator error with line:column
      const activeFailed = await activeInfo(page);
      expect(activeFailed).toMatchObject({ tag: 'h2', contentEditable: 'true', editingClass: true });
      expect(activeFailed!.text).toBe('');
      // File byte-for-byte intact; E019 response carries details.errors with a position.
      expect(readBytes(file).equals(beforeBytes)).toBe(true);
      const patchCalls = hostCalls.filter((c) => c.name === 'prs_slide_patch');
      expect(patchCalls).toHaveLength(1);
      // Second Escape: roll the DOM back to the last saved (initial) state and leave; the source/file are still untouched.
      await page.keyboard.press('Escape');
      await waitIdle(page, 'escape rollback');
      const rolled = await snapshot(page);
      expect(rolled.state.editing).toBe(false);
      expect(rolled.state.source).toBe(initial.state.source);
      expect(rolled.calls.setEditing).toEqual([true, false]);
      expect(rolled.calls.release).toBe(1);
      expect(rolled.calls.claimClick).toBe(0);
      expect(rolled.calls.applyOps).toHaveLength(1); // no write attempt on rollback
      expect(readBytes(file).equals(beforeBytes)).toBe(true);
      const restored = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const list = Array.from(rootEl.querySelectorAll('h2'));
        const el = list.find((item) => item.getAttribute('data-id') === 'title');
        return el ? { text: el.textContent || '', editable: el.getAttribute('contenteditable') } : null;
      });
      expect(restored).not.toBeNull();
      expect(restored!.text).toBe(oldTitle);
      expect(restored!.editable).toBeNull();

      // Recovery: a valid edit now succeeds (fresh baseHash; file changes only in the h2).
      const rect2 = await rectOfText(page, 'h2', 'Маршрут');
      await page.mouse.dblclick(rect2.x, rect2.y);
      await waitEditing(page, true);
      await page.keyboard.type(' — правка');
      await clickOutside(page);
      await waitIdle(page, 'E019 recovery');
      await waitApplyOps(page, 2);
      const after = readText(file);
      const newTitle = oldTitle + ' — правка';
      expect(after).toBe(before.slice(0, title.contentRange.start) + newTitle + before.slice(title.contentRange.end));
      expect(after).toContain(`<h2 data-slot="title" data-id="title">${newTitle}</h2>`);
      const recovered = await snapshot(page);
      expect(recovered.state.source).toBe(after);
      expect(recovered.state.editing).toBe(false);
      expect(recovered.calls.applyOps[1]!.ops).toEqual([{ op: 'replaceRange', start: title.contentRange.start, end: title.contentRange.end, text: newTitle }]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('E409 external change and E403 busy: no write, DOM rolled back, conflict/busy leaves editing; a busy/readOnly transition (reinstall) also rolls back an active session and notifies', async () => {
    // --- E409: the file changes on disk while editing; the old baseHash is stale.
    const conflictDeck = `browser-e409-${pageCounter}`;
    freshReal(conflictDeck);
    const conflictFile = slideFile(conflictDeck, '02-bullets.html');
    const conflictBefore = readText(conflictFile);
    const external = conflictBefore.replace('Цепочки: несколько ключей в одном бакете', 'Цепочки (внешне): несколько ключей в одном бакете');
    const openedConflict = await openStand(conflictDeck, 'bullets');
    try {
      const { page, errors } = openedConflict;
      const initial = await snapshot(page);
      const b3 = initial.state.editables.find((e) => e.id === 'b3');
      if (!b3) throw new Error('b3 editable not mapped');
      const rect = await rectOfText(page, 'li', 'Цепочки');
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      await page.keyboard.type('X');
      writeFileSync(conflictFile, external, 'utf8');
      await clickOutside(page);
      await waitIdle(page, 'E409 exit');
      const done = await snapshot(page);
      expect(done.calls.applyOps).toHaveLength(1);
      expect(done.state.editing).toBe(false);
      expect(done.state.source).toBe(initial.state.source);
      expect(readText(conflictFile)).toBe(external); // the external edit is never overwritten
      expect(done.calls.setEditing).toEqual([true, false]);
      expect(done.calls.release).toBe(1);
      // E409 is handled by the workbench conflict banner, not by a text-feature error notice.
      expect(done.notices.filter((n) => n.kind === 'error')).toHaveLength(0);
      const restored = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const list = Array.from(rootEl.querySelectorAll('li'));
        const el = list.find((item) => item.getAttribute('data-id') === 'b3');
        return el ? { text: el.textContent || '', editable: el.getAttribute('contenteditable') } : null;
      });
      expect(restored).not.toBeNull();
      expect(restored!.text).toBe('Цепочки: несколько ключей в одном бакете');
      expect(restored!.editable).toBeNull();
      expect(errors).toEqual([]);
    } finally {
      await openedConflict.page.close();
    }

    // --- E403: the host reports busy; the feature rolls back and shows the busy message.
    const busyDeck = `browser-e403-${pageCounter}`;
    freshReal(busyDeck);
    const busyFile = slideFile(busyDeck, '02-bullets.html');
    const busyBefore = readText(busyFile);
    const busyBytes = readBytes(busyFile);
    const openedBusy = await openStand(busyDeck, 'bullets');
    try {
      const { page, errors } = openedBusy;
      const rect = await rectOfText(page, 'li', 'Цепочки');
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      service.setBusy('s1', true);
      await page.keyboard.type('Y');
      await clickOutside(page);
      await waitIdle(page, 'E403 exit');
      service.setBusy('s1', false);
      const done = await snapshot(page);
      expect(done.calls.applyOps).toHaveLength(1);
      expect(done.state.editing).toBe(false);
      expect(done.state.source).toBe(busyBefore);
      expect(readBytes(busyFile).equals(busyBytes)).toBe(true);
      expect(done.calls.setEditing).toEqual([true, false]);
      expect(done.calls.release).toBe(1);
      expect(done.notices.at(-1)).toMatchObject({ kind: 'error' });
      expect(done.notices.at(-1)!.text).toContain('Агент работает');
      const restored = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const list = Array.from(rootEl.querySelectorAll('li'));
        const el = list.find((item) => item.getAttribute('data-id') === 'b3');
        return el ? { text: el.textContent || '', editable: el.getAttribute('contenteditable') } : null;
      });
      expect(restored).not.toBeNull();
      expect(restored!.text).toBe('Цепочки: несколько ключей в одном бакете');
      expect(restored!.editable).toBeNull();

      // readOnly/busy state before dblclick: ignored, nothing entered, nothing called.
      const beforeFlags = await snapshot(page);
      await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        w.__prsStand.setFlags({ busy: true });
      });
      await page.mouse.dblclick(rect.x, rect.y);
      await page.waitForTimeout(150);
      let flagged = await snapshot(page);
      expect(flagged.state.editing).toBe(false);
      expect(flagged.calls.hold).toBe(beforeFlags.calls.hold);
      expect(flagged.calls.setEditing).toEqual(beforeFlags.calls.setEditing);
      await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        w.__prsStand.setFlags({ busy: false, readOnly: true });
      });
      await page.mouse.dblclick(rect.x, rect.y);
      await page.waitForTimeout(150);
      flagged = await snapshot(page);
      expect(flagged.state.editing).toBe(false);
      expect(flagged.calls.hold).toBe(beforeFlags.calls.hold);
      await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        w.__prsStand.setFlags({ readOnly: false });
      });

      // Busy transition while editing: T4.1 would dispose/reinstall features; the disposer must roll back, leave, release and notify.
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      await page.keyboard.type('Z');
      const beforeReinstall = await snapshot(page);
      expect(beforeReinstall.state.editing).toBe(true);
      await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        w.__prsStand.setFlags({ busy: true });
        w.__prsStand.reinstall();
      });
      await waitUntilPredicate('busy reinstall exit', 5000, async () => {
        const s = await snapshot(page);
        return s.state.editing === false && s.state.holdCount === 0;
      });
      const afterReinstall = await snapshot(page);
      expect(afterReinstall.calls.hold).toBe(beforeReinstall.calls.hold);
      expect(afterReinstall.calls.release).toBe(beforeReinstall.calls.release + 1);
      expect(afterReinstall.calls.setEditing.at(-1)).toBe(false);
      expect(afterReinstall.notices.at(-1)).toMatchObject({ kind: 'error' });
      expect(afterReinstall.notices.at(-1)!.text).toContain('Агент работает');
      expect(readBytes(busyFile).equals(busyBytes)).toBe(true);
      expect(afterReinstall.state.source).toBe(busyBefore);
      const restoredByReinstall = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        const rootEl = w.__prsStand.nodes().shadowRoot;
        const list = Array.from(rootEl.querySelectorAll('li'));
        const el = list.find((item) => item.getAttribute('data-id') === 'b3');
        return el ? { text: el.textContent || '', editable: el.getAttribute('contenteditable') } : null;
      });
      expect(restoredByReinstall).not.toBeNull();
      expect(restoredByReinstall!.text).toBe('Цепочки: несколько ключей в одном бакете');
      expect(restoredByReinstall!.editable).toBeNull();
      await page.evaluate(() => {
        const w = globalThis as unknown as BrowserWin;
        w.__prsStand.setFlags({ busy: false });
      });
      expect(errors).toEqual([]);
    } finally {
      await openedBusy.page.close();
    }
  });

  it('B1: elements whose source inner HTML the sanitizer normalizes on entry keep the edit — dblclick → type → blur sends exactly one replaceRange and changes only the contentRange', async () => {
    const deckId = `browser-b1-norm-${pageCounter}`;
    // Valid-subset reproducers (the host rejects `target`/`rel`/`u`/`b` at
    // compile time by design; those defense-in-depth sanitizer paths are
    // covered by the VM suite with the real sanitizer and by Part A above).
    const cases: Array<{ id: string; raw: string; text: string; html: string; norm: string; clickText: string }> = [
      { id: 'r1', raw: '<span class="x">Привет</span>', text: 'Привет', html: 'Привет', norm: 'Привет', clickText: 'Привет' },
      { id: 'r2', raw: 'Привет<!-- note -->', text: 'Привет', html: 'Привет', norm: 'Привет', clickText: 'Привет' },
      { id: 'r3', raw: '<strong style="color: red">Привет</strong>', text: 'Привет', html: '<strong>Привет</strong>', norm: '<strong>Привет</strong>', clickText: 'Привет' },
      { id: 'r4', raw: 'Текст <a href="' + HTTPS + 'example.test/x" class="c" style="color: red">ссылка</a>', text: 'Текст ссылка', html: 'Текст <a href="' + HTTPS + 'example.test/x">ссылка</a>', norm: 'Текст <a href="' + HTTPS + 'example.test/x">ссылка</a>', clickText: 'Текст' },
      { id: 'r5', raw: 'Привет&nbsp;мир', text: 'Привет\u00a0мир', html: '', norm: 'Привет\u00a0мир', clickText: 'Привет' },
      { id: 'r6', raw: 'Привет&#160;мир', text: 'Привет\u00a0мир', html: '', norm: 'Привет\u00a0мир', clickText: 'Привет' },
    ];
    const source = ['---', 'id: b1-browser', 'layout: free', 'title: B1', '---', ...cases.map((c) => '<p data-id="' + c.id + '">' + c.raw + '</p>'), ''].join('\n');
    writeMiniDeck(root, deckId, [{ file: '01-b1.html', source }]);
    const file = slideFile(deckId, '01-b1.html');
    const { page, errors, hostCalls } = await openStand(deckId, 'b1-browser');
    try {
      for (let index = 0; index < cases.length; index += 1) {
        const c = cases[index]!;
        const before = await snapshot(page);
        const currentSource = before.state.source;
        const rec = before.state.editables.find((e) => e.id === c.id);
        if (!rec) throw new Error('B1 editable not mapped: ' + c.id);
        expect(currentSource.slice(rec.contentRange.start, rec.contentRange.end)).toBe(c.raw);

        const point = await rectOfTextNode(page, c.id, c.clickText);
        await page.mouse.dblclick(point.x, point.y);
        await waitEditing(page, true);
        const active = await activeInfo(page);
        expect(active, c.id).not.toBeNull();
        expect(active!.id).toBe(c.id);
        // The REAL sanitizer rebuilt the entry DOM from the source inner HTML.
        expect(active!.text, `${c.id} entry text`).toBe(c.text);
        if (c.html !== '') expect(active!.html, `${c.id} entry html`).toBe(c.html);

        await page.keyboard.type('!');
        // Whatever the real browser caret did (e.g. `!` lands inside the trailing
        // <strong>), the committed inner must be exactly the sanitized DOM serialization.
        const edited = await activeInfo(page);
        if (!edited) throw new Error(`${c.id}: no active element after typing`);
        const newInner = edited.html.replace(/&nbsp;/g, '\u00a0');
        await clickOutside(page);
        await waitIdle(page, `B1 ${c.id} commit`);
        const afterEdit = await snapshot(page);
        expect(afterEdit.calls.applyOps, `${c.id}: exactly one op`).toHaveLength(index + 1);

        const expected = currentSource.slice(0, rec.contentRange.start) + newInner + currentSource.slice(rec.contentRange.end);
        expect(readText(file), `${c.id}: file differs outside contentRange`).toBe(expected);
        const done = await snapshot(page);
        expect(done.calls.applyOps.at(-1)!.ops, `${c.id} op`).toEqual([{ op: 'replaceRange', start: rec.contentRange.start, end: rec.contentRange.end, text: newInner }]);
        expect(done.state.source).toBe(expected);
        expect(done.state.editing).toBe(false);
        expect(done.notices.filter((n) => n.kind === 'error'), `${c.id} error notices`).toEqual([]);
      }
      expect(hostCalls.filter((call) => call.name === 'prs_slide_patch')).toHaveLength(cases.length);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('B1: real 20-table-2 th "Проба&nbsp;pᵢ&nbsp;(mod&nbsp;m)" — dblclick → append → blur writes exactly one replaceRange; only that th changes', async () => {
    const deckId = `browser-b1-table2-${pageCounter}`;
    freshReal(deckId);
    const file = slideFile(deckId, '20-table-2.html');
    const before = readText(file);
    const { page, errors, hostCalls } = await openStand(deckId, 'table-2');
    try {
      const initial = await snapshot(page);
      const th = initial.state.editables.find((e) => e.tag === 'th' && e.tableId === 'table' && e.rowIndex === 0 && e.cellIndex === 1);
      if (!th) throw new Error('table-2 th (row 0, cell 1) editable not mapped');
      const raw = before.slice(th.contentRange.start, th.contentRange.end);
      expect(raw).toBe('Проба&nbsp;pᵢ&nbsp;(mod&nbsp;m)');
      const normalized = 'Проба\u00a0pᵢ\u00a0(mod\u00a0m)';

      const rect = await rectOfText(page, 'th', 'Проба');
      await page.mouse.dblclick(rect.x, rect.y);
      await waitEditing(page, true);
      const active = await activeInfo(page);
      expect(active).toMatchObject({ tag: 'th', id: null, contentEditable: 'true' });
      expect(active!.text).toBe(normalized);
      await page.keyboard.type('!');
      await clickOutside(page);
      await waitIdle(page, 'B1 table-2 th commit');
      const afterBlur = await snapshot(page);
      expect(afterBlur.calls.applyOps, 'table-2 th: exactly one op').toHaveLength(1);

      const newInner = normalized + '!';
      const after = readText(file);
      expect(after).toBe(before.slice(0, th.contentRange.start) + newInner + before.slice(th.contentRange.end));
      expect(after).toContain('<th>Метод</th><th>Проба\u00a0pᵢ\u00a0(mod\u00a0m)!</th><th>Плюсы</th>');
      expect(after).toContain('<tr><td>Линейное</td><td>$h + i$</td>');
      const done = await snapshot(page);
      expect(done.calls.applyOps).toHaveLength(1);
      expect(done.calls.applyOps[0]!.ops).toEqual([{ op: 'replaceRange', start: th.contentRange.start, end: th.contentRange.end, text: newInner }]);
      expect(done.state.source).toBe(after);
      expect(done.state.editing).toBe(false);
      expect(done.notices.filter((n) => n.kind === 'error')).toEqual([]);
      expect(hostCalls.filter((call) => call.name === 'prs_slide_patch')).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('dblclick on a link is ignored; dblclick on a non-editable element shows the unavailable notice and enters nothing', async () => {
    // Mini free slide with a link inside a paragraph and a non-editable div with data-id.
    const linkDeck = `browser-link-${pageCounter}`;
    writeMiniDeck(root, linkDeck, [
      {
        file: '01-link.html',
        source: [
          '---',
          'id: link-slide',
          'layout: free',
          'title: Link slide',
          '---',
          '<h2 data-id="title">Links</h2>',
          '<p data-id="p-1">Текст со <a href="#frag">ссылка</a> внутри</p>',
          '<div data-id="box-1">Не редактируемый блок</div>',
          '',
        ].join('\n'),
      },
    ]);
    const openedLink = await openStand(linkDeck, 'link-slide');
    try {
      const { page, errors } = openedLink;
      const rect = await rectOfText(page, 'a', 'ссылка');
      await page.mouse.dblclick(rect.x, rect.y);
      await page.waitForTimeout(200);
      const s = await snapshot(page);
      expect(s.state.editing).toBe(false);
      expect(s.calls.hold).toBe(0);
      expect(s.calls.setEditing).toEqual([]);
      expect(s.calls.applyOps).toEqual([]);
      expect(s.calls.focusSource).toBe(0); // links are simply ignored, not an error
      expect(errors).toEqual([]);
      // Dblclick on a non-editable element with data-id → unavailable notice, never an edit.
      const boxRect = await rectOfSelector(page, '[data-id="box-1"]');
      await page.mouse.dblclick(boxRect.x, boxRect.y);
      await waitUntilPredicate('unavailable notice', 5000, async () => {
        const s = await snapshot(page);
        return s.notices.some((n) => n.kind === 'info' && n.text.includes('нельзя редактировать в канве'));
      });
      const s2 = await snapshot(page);
      expect(s2.state.editing).toBe(false);
      expect(s2.calls.hold).toBe(0);
      expect(s2.calls.setEditing).toEqual([]);
      expect(s2.calls.applyOps).toEqual([]);
      expect(s2.calls.focusSource).toBeGreaterThanOrEqual(1); // fallback to the source editor on the element
      expect(errors).toEqual([]);
    } finally {
      await openedLink.page.close();
    }
  });
});
