/**
 * T4.1 `test:edit-golden` — client-side VM/structural checks (no DOM, no
 * browser, no DSH process):
 *
 * - the built `dist/client.js` loads through `window.__ModuleLoader__` in a VM
 *   without calling CodeMirror/hooks, requires only react/react-dom and carries
 *   the T4.1 markers (lazy `__prsEditorRuntime`, tabs, workbench, canvas seam,
 *   four editing commands);
 * - `dist/editor.bundle.js` is evaluated WITHOUT a DOM: only pure helpers and
 *   the lazy `mountCodeEditor` export are available (`findElementAt`,
 *   `computeDocChange`, `collectLineDiagnostics` are exercised here);
 * - source-level contract: exactly the 9 allowed CodeMirror/@lezer packages are
 *   imported, `@codemirror/lint`/DSH client packages/CDN are absent, no literal
 *   colours, tabs/Undo/Redo markup, the `prsExtensions` seam and `data-readonly`
 *   markers exist, and `prs_slide_render` is gone from the client.
 *
 * The real CodeMirror mount lives in `editor-browser.test.ts` (Playwright).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureClientBuilt } from './build-once.helper';
import { FIXTURE_BASIC, REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const CLIENT_ROOT = join(PLUGIN_ROOT, 'src', 'client');
const PARTS = join(CLIENT_ROOT, 'parts');
const EDITOR_DIR = join(CLIENT_ROOT, 'editor');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');
const EDITOR_DIST_FILE = join(PLUGIN_ROOT, 'dist', 'editor.bundle.js');

let clientCode = '';
let editorCode = '';
let prelude = '';
let shadow = '';
let workbench = '';
let page = '';
let pane = '';
let editorIndex = '';
let editorMount = '';

interface EditorRuntime {
  mountCodeEditor: (host: unknown, options: unknown) => Promise<unknown>;
  findElementAt: (offset: number, elements: unknown[], editables: unknown[]) => string | null;
  computeDocChange: (oldDoc: string, newDoc: string) => { from: number; to: number; insert: string } | null;
  collectLineDiagnostics: (doc: unknown, items: unknown[]) => Array<{ line: number; severity: string; message: string; from: number }>;
}

function loadEditorRuntime(): EditorRuntime {
  const sandbox: Record<string, unknown> = { console: { log() {}, warn() {}, error() {} } };
  runInNewContext(editorCode, sandbox);
  const runtime = sandbox['__prsEditorRuntime'] as EditorRuntime | undefined;
  if (runtime === undefined) throw new Error('editor.bundle.js did not define __prsEditorRuntime');
  return runtime;
}

/** A CodeMirror-Text-like fake for `collectLineDiagnostics` (only length/lines/lineAt/line are used). */
function fakeDoc(text: string): {
  length: number;
  lines: number;
  lineAt: (pos: number) => { number: number; from: number };
  line: (n: number) => { number: number; from: number };
} {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  const info = (number: number): { number: number; from: number } => ({ number, from: starts[number - 1] ?? 0 });
  return {
    length: text.length,
    lines: starts.length,
    lineAt(pos: number) {
      let n = 1;
      for (let i = 0; i < starts.length; i += 1) if ((starts[i] ?? 0) <= pos) n = i + 1;
      return info(n);
    },
    line(n: number) {
      return info(Math.max(1, Math.min(starts.length, n)));
    },
  };
}

/** Applies a single `computeDocChange` result back to the old text (for round-trip assertions). */
function applyChange(oldDoc: string, change: { from: number; to: number; insert: string }): string {
  return oldDoc.slice(0, change.from) + change.insert + oldDoc.slice(change.to);
}

beforeAll(async () => {
  // Self-contained: build the artifacts even when this layer runs inside test:unit
  // before `build:plugin` (the build is deterministic and fast).
  // T5.3 B: shared helper — one build per run, waiters reuse the published artifacts.
  await ensureClientBuilt();
  clientCode = readFileSync(DIST_FILE, 'utf8');
  editorCode = readFileSync(EDITOR_DIST_FILE, 'utf8');
  prelude = readFileSync(join(PARTS, '00-prelude.js'), 'utf8');
  shadow = readFileSync(join(PARTS, '30-shadow-canvas.js'), 'utf8');
  workbench = readFileSync(join(PARTS, '35-workbench.js'), 'utf8');
  page = readFileSync(join(PARTS, '40-page.js'), 'utf8');
  pane = readFileSync(join(PARTS, '45-editor-pane.js'), 'utf8');
  editorIndex = readFileSync(join(EDITOR_DIR, 'index.js'), 'utf8');
  editorMount = readFileSync(join(EDITOR_DIR, 'mount.js'), 'utf8');
});

/* -------------------------------------------------------------------------- */
/* Built client.js in a VM (factory load without hooks / DOM)                  */
/* -------------------------------------------------------------------------- */

interface LoaderCapture {
  id?: unknown;
  factory?: (require: (name: string) => unknown) => unknown;
}

function loadClientInVm(): { code: string; plugin: { inject: string[]; apply: (ctx: unknown) => void }; required: string[] } {
  const code = clientCode;
  let captured: LoaderCapture | null = null;
  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(cap: LoaderCapture): void {
          captured = cap;
        },
      },
    },
  };
  runInNewContext(code, sandbox);
  if (captured === null) throw new Error('dist/client.js did not call window.__ModuleLoader__.load');
  const loaded: LoaderCapture = captured;
  if (typeof loaded.factory !== 'function') throw new Error('no factory captured');
  const hookNotAvailable = (hook: string): never => {
    throw new Error(`React.${hook} must not be called while loading/applying the client (editor is lazy)`);
  };
  const fakeReact = {
    createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: () => hookNotAvailable('useState'),
    useEffect: () => hookNotAvailable('useEffect'),
    useRef: () => hookNotAvailable('useRef'),
    useMemo: () => hookNotAvailable('useMemo'),
    useCallback: () => hookNotAvailable('useCallback'),
  };
  const fakeReactDom = { createPortal: (node: unknown, target: unknown) => ({ node, target }) };
  const required: string[] = [];
  const plugin = loaded.factory((name: string) => {
    required.push(name);
    if (name === 'react') return fakeReact;
    if (name === 'react-dom') return fakeReactDom;
    throw new Error(`unexpected require('${name}')`);
  }) as { inject: string[]; apply: (ctx: unknown) => void };
  return { code, plugin, required };
}

function makeFakeClientCtx(): { ctx: Record<string, unknown>; labels: string[]; slotNames: string[] } {
  const labels: string[] = [];
  const slotNames: string[] = [];
  const locale = {
    getLocale: () => ({ active: 'ru', locales: [], revision: 0 }),
    register: () => () => undefined,
    bind: () => (key: string) => key,
  };
  const slots = {
    inject: (_owner: string, callback: () => unknown) => {
      const dispose = callback();
      return () => {
        if (typeof dispose === 'function') dispose();
      };
    },
    register: (opts: Record<string, unknown>) => {
      slotNames.push(String(opts['name']));
      return () => undefined;
    },
  };
  const ctx: Record<string, unknown> = {
    locale,
    slots,
    remote: { commands: { execute: () => Promise.reject(new Error('must not be called on apply')) } },
    layout: { selectPanel: () => undefined },
    get: (name: string) => (name === 'locale' ? locale : name === 'slots' ? slots : undefined),
    effect: (callback: () => unknown, label?: string) => {
      labels.push(label ?? '');
      return callback();
    },
  };
  return { ctx, labels, slotNames };
}

describe('client bundle in a DOM-less VM (T4.1 markers, lazy runtime)', () => {
  it('factory loads without calling hooks/mountCodeEditor; requires only react/react-dom; T4.1 markers are in dist/client.js', () => {
    const { code, plugin, required } = loadClientInVm();
    expect(required.sort()).toEqual(['react', 'react-dom']);
    expect([...plugin.inject].sort()).toEqual(['remote', 'remote:commands', 'slots', 'uiSession', 'uiSession:sessionStatus'].sort());
    const host = makeFakeClientCtx();
    expect(() => plugin.apply(host.ctx)).not.toThrow();
    expect(host.slotNames).toEqual(['conversation.view']);
    expect(host.labels).toEqual(['presentation-studio: locale', 'presentation-studio: conversation.view']);
    // __prsEditorRuntime is embedded before the parts; the editor is not mounted at load.
    expect(code.indexOf('var __prsEditorRuntime')).toBeGreaterThan(-1);
    // T4.6: the minified prelude merges top-level consts (`const PANEL_ID=…,prsExtensions={…}`).
    const preludeAt = code.indexOf('prsExtensions={');
    expect(preludeAt).toBeGreaterThan(-1);
    expect(code.indexOf('var __prsEditorRuntime')).toBeLessThan(preludeAt);
    for (const token of [
      '__prsEditorRuntime',
      'mountCodeEditor',
      'prsExtensions.canvasFeatures',
      'prsExtensions.historyHook',
      'prsExtensions.extraDict',
      'PRS_CANVAS_FEATURE_IDS',
      'prs_slide_source_get',
      'prs_slide_source_put',
      'prs_slide_preview',
      'prs_slide_patch',
      'prs-slide-editor',
      'prs-editor-pane',
      'prs-tab',
      'prs-tabs',
      'prs-conflict-banner',
      'prs-canvas-overlay',
      'prs-cm-root',
    ]) {
      expect(code, `dist/client.js contains ${token}`).toContain(token);
    }
    expect(code).not.toContain('prs_slide_render');
  });

  it('editor.bundle.js evaluates without DOM: pure helpers work; CodeMirror is not initialised before the first mount()', () => {
    const runtime = loadEditorRuntime();
    expect(typeof runtime.mountCodeEditor).toBe('function');
    expect(typeof runtime.findElementAt).toBe('function');
    expect(typeof runtime.computeDocChange).toBe('function');
    expect(typeof runtime.collectLineDiagnostics).toBe('function');

    const source = ['---', 'id: demo', 'layout: bullets', 'title: Demo', '---', '<h2 data-slot="title" data-id="title">Demo</h2>', '<ul data-slot="bullets" data-id="bullets">', '  <li data-id="b1">One</li>', '  <li data-id="b2">Two</li>', '</ul>', ''].join('\n');
    const span = (needle: string, text: string = needle): { start: number; end: number } => {
      const start = source.indexOf(needle);
      if (start < 0) throw new Error(`fixture text not found: ${needle}`);
      return { start, end: start + text.length };
    };
    const title = span('<h2 data-slot="title" data-id="title">Demo</h2>');
    const bullets = span('<ul data-slot="bullets" data-id="bullets">', '<ul data-slot="bullets" data-id="bullets">\n  <li data-id="b1">One</li>\n  <li data-id="b2">Two</li>\n</ul>');
    const b1 = span('<li data-id="b1">One</li>');
    const b2 = span('<li data-id="b2">Two</li>');
    const elements = [
      { id: 'title', sourceRange: title },
      { id: 'bullets', sourceRange: bullets },
      { id: 'b1', sourceRange: b1 },
      { id: 'b2', sourceRange: b2 },
    ];
    const editables = [
      { tag: 'h2', id: 'title', sourceRange: title },
      { tag: 'li', id: 'b1', sourceRange: b1 },
      { tag: 'li', id: 'b2', sourceRange: b2 },
    ];
    // Deepest element wins: inside the li text → b1 (not the parent list).
    expect(runtime.findElementAt(source.indexOf('One'), elements, editables)).toBe('b1');
    expect(runtime.findElementAt(source.indexOf('Two') + 1, elements, editables)).toBe('b2');
    // Start of an element (the very first char of the start tag).
    expect(runtime.findElementAt(title.start, elements, editables)).toBe('title');
    expect(runtime.findElementAt(bullets.start, elements, editables)).toBe('bullets');
    // Front matter → null.
    expect(runtime.findElementAt(0, elements, editables)).toBeNull();
    expect(runtime.findElementAt(source.indexOf('title: Demo'), elements, editables)).toBeNull();
    // Between elements (after h2, before ul) → null; end of the LAST element is accepted.
    expect(runtime.findElementAt(title.end, elements, editables)).toBeNull();
    expect(runtime.findElementAt(bullets.end, elements, editables)).toBe('bullets');
    // Editables without an id fall back to the deepest addressable ancestor; an editable with an id wins.
    const tableRange = { start: 100, end: 260 };
    const tdNoId = { tag: 'td', sourceRange: { start: 140, end: 160 } };
    expect(runtime.findElementAt(150, [{ id: 't', sourceRange: tableRange }], [tdNoId])).toBe('t');
    const tdWithId = { tag: 'td', id: 'cell-1', sourceRange: { start: 140, end: 160 } };
    expect(runtime.findElementAt(150, [{ id: 't', sourceRange: tableRange }], [tdWithId])).toBe('cell-1');
    // No elements / negative offset → null.
    expect(runtime.findElementAt(0, [], [])).toBeNull();
    expect(runtime.findElementAt(-1, elements, editables)).toBeNull();
  });

  it('computeDocChange: minimal single diff, round-trips, never splits surrogate pairs', () => {
    const runtime = loadEditorRuntime();
    expect(runtime.computeDocChange('same', 'same')).toBeNull();
    const cases: Array<[string, string]> = [
      ['abc', 'abcd'],
      ['abcd', 'abc'],
      ['<h2>Hello</h2>', '<h2>Hello world</h2>'],
      ['a\nb\nc', 'a\nB\nc'],
      ['prefix-middle-suffix', 'prefix-changed-suffix'],
      ['a😀b', 'a😁b'],
      ['a😀b', 'a😀😁b'],
      ['a😀b', 'a😀'],
      ['😀', '😀😀'],
      ['x😀', 'y😀'],
      ['aa😀', 'a😀'],
      ['', 'new'],
      ['old', ''],
    ];
    for (const [oldDoc, newDoc] of cases) {
      const change = runtime.computeDocChange(oldDoc, newDoc);
      expect(change, `${oldDoc} → ${newDoc}`).not.toBeNull();
      expect(applyChange(oldDoc, change!), `${oldDoc} → ${newDoc} round-trip`).toBe(newDoc);
      // The diff never cuts through a surrogate pair: boundaries are not between a high and a low surrogate.
      const from = change!.from;
      const to = change!.to;
      const high = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
      const low = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;
      if (from > 0 && from < oldDoc.length) expect(high(oldDoc.charCodeAt(from - 1)) && low(oldDoc.charCodeAt(from)), `${oldDoc}: from=${from} splits a surrogate pair`).toBe(false);
      if (to > 0 && to < oldDoc.length) expect(high(oldDoc.charCodeAt(to - 1)) && low(oldDoc.charCodeAt(to)), `${oldDoc}: to=${to} splits a surrogate pair`).toBe(false);
    }
    // Exact emoji replacement: one whole-code-point diff, not two broken halves.
    expect(runtime.computeDocChange('a😀b', 'a😁b')).toEqual({ from: 1, to: 3, insert: '😁' });
  });

  it('collectLineDiagnostics: line or range → lines, error wins on one line, messages merge, lines clamp, invalid items skipped', () => {
    const runtime = loadEditorRuntime();
    const text = '<h2>Title</h2>\n<p>Body</p>\n<p>Tail</p>\n';
    const doc = fakeDoc(text);
    const items = [
      { line: 2, severity: 'warn', message: 'warn on line 2' },
      { line: 2, severity: 'error', message: 'error on line 2' },
      { start: text.indexOf('Tail'), end: text.indexOf('Tail') + 4, severity: 'warn', message: 'range → line 3' },
      { line: 99, severity: 'warn', message: 'clamped to last line' },
      { start: text.length, severity: 'error', message: 'end → last line' },
      { severity: 'error', message: 'no position: skipped' },
      null,
      { line: 0, severity: 'warn', message: 'line 0 clamps to 1' },
    ];
    const result = runtime.collectLineDiagnostics(doc, items);
    expect(result.map((entry) => [entry.line, entry.severity])).toEqual([
      [1, 'warn'],
      [2, 'error'],
      [3, 'warn'],
      [4, 'error'],
    ]);
    expect(result[0]!.message).toBe('line 0 clamps to 1');
    expect(result[1]!.message).toBe('warn on line 2\nerror on line 2');
    expect(result[1]!.from).toBe(doc.line(2).from);
    expect(result[2]!.message).toBe('range → line 3');
    expect(result[3]!.message).toContain('clamped to last line');
    expect(result[3]!.message).toContain('end → last line');
    expect(runtime.collectLineDiagnostics(doc, [])).toEqual([]);
    expect(runtime.collectLineDiagnostics(doc, [{ line: 1, severity: 'error', message: 'first' }])[0]).toMatchObject({ line: 1, from: 0, severity: 'error' });
  });
});

/* -------------------------------------------------------------------------- */
/* Source contract: 9 packages, no lint/DSH, no literal colors, tabs/undo/redo */
/* -------------------------------------------------------------------------- */

describe('editor source contract (T4.1 §4, B2)', () => {
  const editorFiles = ['index.js', 'pure.js', 'mount.js', 'theme.js', 'diagnostics.js'] as const;

  it('imports exactly the 9 ADR-07 CodeMirror/@lezer packages; no @codemirror/lint, no DSH client packages, no CDN', () => {
    const all = editorFiles.map((name) => readFileSync(join(EDITOR_DIR, name), 'utf8')).join('\n');
    const imports = new Set(Array.from(all.matchAll(/from\s+'((?:@codemirror|@lezer)\/[^']+)'/g), (match) => match[1]));
    expect([...imports].sort()).toEqual(
      [
        '@codemirror/commands',
        '@codemirror/lang-css',
        '@codemirror/lang-html',
        '@codemirror/lang-javascript',
        '@codemirror/language',
        '@codemirror/search',
        '@codemirror/state',
        '@codemirror/view',
        '@lezer/highlight',
      ].sort(),
    );
    expect(imports.size).toBe(9);
    expect(all).not.toContain('@codemirror/lint');
    expect(all).not.toContain('@deepseek-ai/');
    expect(all).not.toContain('codemirror.net');
    // index.js statically imports NO CodeMirror: the mount module is loaded dynamically inside mountCodeEditor.
    expect(editorIndex).not.toMatch(/^\s*import\s/m);
    expect(editorIndex).toContain("from './pure.js'");
    expect(editorIndex).toContain("await import('./mount.js')");
    expect(editorMount).toContain("from '@codemirror/lang-html'");
    expect(editorMount).toContain("from '@codemirror/lang-css'");
    expect(editorMount).toContain("from '@codemirror/lang-javascript'");
    // All 9 module names appear in the built runtime; no require() calls inside the editor IIFE.
    for (const pkg of ['@codemirror/state', '@codemirror/view', '@codemirror/language', '@codemirror/commands', '@codemirror/search', '@codemirror/lang-html', '@codemirror/lang-css', '@codemirror/lang-javascript', '@lezer/highlight']) {
      expect(editorMount + all, `editor sources reference ${pkg}`).toContain(pkg);
    }
    expect(editorCode).not.toMatch(/require\(\s*['"]/);
    expect(editorCode).not.toContain('@deepseek-ai/');
    expect(editorCode).not.toContain('@codemirror/lint');
  });

  it('theme/highlight use only DSH alias tokens; no literal colours, no font-family literals beyond the system monospace stack', () => {
    const all = editorFiles.map((name) => readFileSync(join(EDITOR_DIR, name), 'utf8')).join('\n');
    const allowed = new Set([
      '--dsw-alias-bg-base',
      '--dsw-alias-bg-layer-1',
      '--dsw-alias-bg-layer-2',
      '--dsw-alias-bg-overlay',
      '--dsw-alias-border-l1',
      '--dsw-alias-border-l2',
      '--dsw-alias-brand-primary',
      '--dsw-alias-label-primary',
      '--dsw-alias-label-secondary',
      '--dsw-alias-state-error-primary',
      '--dsw-alias-state-idle-primary',
      '--dsw-alias-state-success-primary',
      '--dsw-alias-state-warn-primary',
    ]);
    const tokens = Array.from(all.matchAll(/--dsw-[a-z0-9-]+/g), (match) => match[0]);
    expect(tokens.length).toBeGreaterThan(10);
    for (const token of tokens) expect(allowed.has(token), `unexpected token ${token}`).toBe(true);
    expect(all).not.toContain('--dsw-alias-label-on-color');
    expect(Array.from(all.matchAll(/#[0-9a-fA-F]{3,8}\b/g))).toEqual([]);
    expect(Array.from(all.matchAll(/\brgba?\(/g))).toEqual([]);
    expect(Array.from(all.matchAll(/\bhsla?\(/g))).toEqual([]);
    const theme = readFileSync(join(EDITOR_DIR, 'theme.js'), 'utf8');
    expect(theme).toContain('EditorView.theme');
    expect(theme).toContain('HighlightStyle.define');
    expect(theme).toContain('syntaxHighlighting');
    expect(theme).toContain('dark: false');
    for (const tag of ['tags.tagName', 'tags.attributeName', 'tags.string', 'tags.comment', 'tags.number', 'tags.bool', 'tags.operator', 'tags.link', 'tags.url', 'tags.invalid', 'tags.heading', 'tags.emphasis', 'tags.strong']) {
      expect(theme, `highlight uses ${tag}`).toContain(tag);
    }
    // The forbidden-token list is not weakened by the escaped third-party literals: none remain in the built bundle.
    for (const forbidden of ['@deepseek-ai/', 'http://', 'https://', 'document.body', 'eval(', 'new Function', 'iframe', '@deepseek-ai/dsh-client-ui-primitives']) {
      expect(editorCode, `editor.bundle.js must not contain ${forbidden}`).not.toContain(forbidden);
      expect(clientCode, `dist/client.js must not contain ${forbidden}`).not.toContain(forbidden);
    }
  });

  it('controller contract: getDoc/setDoc/revealRange/setReadOnly/setDiagnostics/focus/destroy + internal setElements/getSelection; annotations, Compartment, diagnostics without @codemirror/lint', () => {
    for (const token of [
      'function getDoc()',
      'function setDoc(source, setOptions)',
      'function revealRange(start, end)',
      'function setReadOnly(busy)',
      'function setDiagnostics(items)',
      'function setElements(elements, editables)',
      'function getSelection()',
      'function focus()',
      'function destroy()',
      'getDoc: getDoc',
      'setDoc: setDoc',
      'revealRange: revealRange',
      'setReadOnly: setReadOnly',
      'setDiagnostics: setDiagnostics',
      'focus: focus',
      'destroy: destroy',
      'new Compartment()',
      'readOnlyCompartment.reconfigure',
      'EditorState.readOnly.of',
      'EditorView.editable.of',
      'Transaction.addToHistory.of(true)',
      "isolateHistory.of('full')",
      'Transaction.addToHistory.of(false)',
      'EditorView.scrollIntoView',
      "y: 'center'",
      "key: 'Mod-s'",
      'preventDefault: true',
    ]) {
      expect(editorMount, `mount.js contains ${token}`).toContain(token);
    }
    const diagnostics = readFileSync(join(EDITOR_DIR, 'diagnostics.js'), 'utf8');
    expect(diagnostics).toContain('StateField.define');
    expect(diagnostics).toContain('StateEffect.define');
    expect(diagnostics).toContain('Decoration.line');
    expect(diagnostics).toContain('prs-cm-line-error');
    expect(diagnostics).toContain('prs-cm-line-warn');
    expect(diagnostics).toContain('attributes');
  });

  it('page/pane markup source: tabs «Слайды»/«Код», Undo/Redo buttons, workbench-owned commands, data-readonly/busy markers, prsExtensions seam', () => {
    // Tabs: tablist/tab/tabpanel, aria-selected, one inspector width in both tabs (T4.7a B1), lazy codeMounted.
    for (const token of [
      "role: 'tablist'",
      "role: 'tab'",
      "'aria-selected'",
      "role: 'tabpanel'",
      "'prs-tab'",
      'prs-tab-active',
      "className: 'prs-inspector' + (tab === 'code' ? ' prs-inspector-code' : '')",
      'flex: 0 0 340px; min-width: 340px; max-width: 340px;',
      'const [tab, setTab] = React.useState(\'slides\')',
      'const [codeMounted, setCodeMounted] = React.useState(false)',
      "hidden: tab !== 'code'",
      "t('tabSlides')",
      "t('tabCode')",
    ]) {
      expect(page, `page contains ${token}`).toContain(token);
    }
    // T4.7a B1: `.prs-inspector-code` must NOT change the width — switching tabs
    // must never rescale the canvas (the old clamp(340px, 34vw, 520px) is gone).
    expect(page).not.toMatch(/\.prs-inspector-code\s*\{[^}]*flex\s*:/);
    expect(page).not.toContain('clamp(340px, 34vw, 520px)');
    // Undo/Redo buttons are always drawn, disabled without historyHook; labels/titles from DICT.
    for (const token of [
      "t('undo')",
      "t('redo')",
      "t('undoTitle')",
      "t('redoTitle')",
      'historyCanUndo',
      'historyCanRedo',
      'historyPending',
      'disabled: historyBusy || !historyCanUndo',
      'disabled: historyBusy || !historyCanRedo',
      '(prsExtensions.historyHook || useDefaultCanvasHistory)({',
      'workbench: wb.workbench',
    ]) {
      expect(page, `page contains ${token}`).toContain(token);
    }
    // The page never calls the live-editing commands directly; the workbench does.
    for (const name of ['prs_slide_source_get', 'prs_slide_preview', 'prs_slide_patch', 'prs_slide_source_put']) {
      expect(workbench, `workbench calls ${name}`).toContain(name);
      expect(page, `page must not call ${name}`).not.toContain(name);
      expect(pane, `pane must not call ${name}`).not.toContain(name);
    }
    expect(page).not.toContain('prs_slide_render');
    expect(pane).not.toContain('prsExecuteCommand');
    expect(workbench).toContain('prsExecuteCommand');
    // busy/readOnly markers.
    expect(pane).toContain("'data-readonly': readOnly ? 'true' : undefined");
    expect(pane).toContain("'data-editor-status': status");
    expect(pane).toContain("t('editorReadOnly')");
    // T5.2: read-only follows `locked` (agent busy OR a version operation: gitBusy / own history command).
    expect(page).toContain('readOnly: locked === true');
    expect(page).toContain("id: 'prs-tab-history'");
    expect(page).toContain("t('tabHistory')");
    expect(shadow).toContain("'data-readonly': readOnly ? 'true' : undefined");
    // pane mounts CodeMirror only through the runtime global, with the editor options.
    for (const token of ['__prsEditorRuntime', 'runtime.mountCodeEditor(host', 'onChange:', 'onCursorElement:', 'onSave:', 'label:', 'readOnly:', 'elements:', 'editables:']) {
      expect(pane, `pane contains ${token}`).toContain(token);
    }
    // prsExtensions seam + translator extraDict.
    expect(prelude).toContain('canvasFeatures: []');
    expect(prelude).toContain('history: null');
    expect(prelude).toContain('historyHook: null');
    expect(prelude).toContain('extraDict: { ru: {}, en: {} }');
    expect(prelude).toContain("const PRS_CANVAS_FEATURE_IDS = ['canvas-text', 'dnd', 'free-box'];");
    expect(prelude).toContain('function useDefaultCanvasHistory()');
    expect(prelude).toContain('prsExtensions.extraDict');
    // surface contract in the canvas.
    for (const token of ['getScale', 'getState', 'applyOps', 'saveSource', 'focusSource', 'notify', 'setEditing', 'isEditing', 'claimClick', 'holdPreview', 'overlayEl', 'slideEl', 'shadowRoot']) {
      expect(shadow, `surface has ${token}`).toContain(token);
    }
    for (const cls of ['prs-editing', 'prs-drop-before', 'prs-drop-after', 'prs-drag-ghost', 'prs-free-handle', 'prs-free-guide-v', 'prs-free-guide-h', 'prs-free-bar', 'prs-free-hint']) {
      expect(shadow, `overlay CSS ${cls}`).toContain(cls);
    }
    expect(existsSync(join(CLIENT_ROOT, 'README.md'))).toBe(true);
    expect(existsSync(join(FIXTURE_BASIC, 'slides', '03-bullets.html'))).toBe(true);
  });
});
