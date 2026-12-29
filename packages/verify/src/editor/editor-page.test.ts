/**
 * T4.7a — VM tests for the Presentations page (`40-page.js`) UX fixes from
 * `rev-ux4`: B1 (first click stays on «Слайды», canvas does not resize on tab
 * switch), M12 (prev/next + number in the slide head and Code panel; the tab
 * survives a slide switch), M2 (flush + confirm before navigation; beforeunload),
 * M3 (E409 banner: reload confirm, keep-mine overwrite via baseHash=actual),
 * M10 (visible edit status), M9 (layout hints + Code editor hint), m5 (roving
 * tabs, aria-controls only for mounted panels, canvas-scoped Undo/Redo labels).
 *
 * The harness is a tiny React-hook runtime (same shape as `workbench.test.ts`)
 * plus a virtual element tree: `h()` returns plain vnodes, so the real page
 * component runs its hooks/effects/state, while child components
 * (`ShadowCanvas`, `CodeEditorPane`) stay stubs whose props the test drives the
 * way the real canvas / canvas-text feature / CodeMirror would.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { REPO_ROOT, sha256Hex } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const PARTS = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts');
const PRELUDE = readFileSync(join(PARTS, '00-prelude.js'), 'utf8');
const WORKBENCH = readFileSync(join(PARTS, '35-workbench.js'), 'utf8');
const PAGE = readFileSync(join(PARTS, '40-page.js'), 'utf8');
/* T5.2: the third inspector tab part is in the same shared factory scope (page → HistoryPanel). */
const HISTORY = readFileSync(join(PARTS, '42-history.js'), 'utf8');
/* The real selection bridge is appended after the parts in the bundle (bridge/selection.js). */
const BRIDGE = readFileSync(join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'bridge', 'selection.js'), 'utf8');
const PAGE_SOURCE = `${PRELUDE}\n${WORKBENCH}\n${PAGE}\n${HISTORY}\n${BRIDGE}\nglobalThis.__prsTest = { prsMakePage: prsMakePage, prsCreateTranslator: prsCreateTranslator, DICT: DICT, prsExtensions: prsExtensions, PRS_PAGE_CSS: PRS_PAGE_CSS, PRS_HISTORY_CSS: PRS_HISTORY_CSS, HistoryPanel: HistoryPanel };\n`;

/* -------------------------------------------------------------------------- */
/* Minimal React-hook runtime (same contract as workbench.test.ts)             */
/* -------------------------------------------------------------------------- */

interface EffectSlot {
  kind: 'effect';
  deps?: unknown[] | undefined;
  effect: () => void | (() => void);
  cleanup?: void | (() => void);
  run: boolean;
}
interface ValueSlot {
  kind: 'state' | 'ref' | 'memo';
  value?: unknown;
  deps?: unknown[] | undefined;
}
type HookSlot = EffectSlot | ValueSlot;

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
  if (prev === undefined || next === undefined) return true;
  if (prev.length !== next.length) return true;
  for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true;
  return false;
}

interface HookRuntime {
  React: Record<string, unknown>;
  setComponent(fn: () => void): void;
  render(): void;
  unmount(): void;
}

function createHookRuntime(): HookRuntime {
  const slots: HookSlot[] = [];
  let cursor = 0;
  let component: (() => void) | null = null;
  let scheduled = false;
  let unmounted = false;

  function schedule(): void {
    if (scheduled || unmounted) return;
    scheduled = true;
    Promise.resolve().then(function () {
      scheduled = false;
      if (!unmounted) render();
    });
  }

  const React: Record<string, unknown> = {
    useState(initial: unknown): [unknown, (next: unknown) => void] {
      const index = cursor;
      cursor += 1;
      let slot = slots[index];
      if (slot === undefined || slot.kind !== 'state') {
        slot = { kind: 'state', value: typeof initial === 'function' ? (initial as () => unknown)() : initial };
        slots[index] = slot;
      }
      const stateSlot = slot;
      const setState = (next: unknown): void => {
        const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateSlot.value) : next;
        if (Object.is(value, stateSlot.value)) return;
        stateSlot.value = value;
        schedule();
      };
      return [stateSlot.value, setState];
    },
    useRef(initial: unknown): { current: unknown } {
      const index = cursor;
      cursor += 1;
      let slot = slots[index];
      if (slot === undefined || slot.kind !== 'ref') {
        slot = { kind: 'ref', value: { current: initial } };
        slots[index] = slot;
      }
      return slot.value as { current: unknown };
    },
    useCallback(fn: unknown): unknown {
      cursor += 1;
      return fn;
    },
    useMemo(fn: unknown, deps?: unknown[]): unknown {
      const index = cursor;
      cursor += 1;
      const existing = slots[index];
      if (existing !== undefined && existing.kind === 'memo' && !depsChanged(existing.deps, deps)) return existing.value;
      const value = (fn as () => unknown)();
      slots[index] = { kind: 'memo', value, deps: deps === undefined ? undefined : deps.slice() };
      return value;
    },
    useEffect(fn: unknown, deps?: unknown[]): void {
      const index = cursor;
      cursor += 1;
      const existing = slots[index];
      const changed = existing === undefined || depsChanged(existing.deps, deps);
      slots[index] = {
        kind: 'effect',
        deps: deps === undefined ? undefined : deps.slice(),
        effect: fn as () => void | (() => void),
        cleanup: existing !== undefined && existing.kind === 'effect' ? existing.cleanup : undefined,
        run: changed,
      };
    },
  };

  function render(): void {
    if (component === null) throw new Error('no component set');
    scheduled = false;
    cursor = 0;
    component();
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot === undefined || slot.kind !== 'effect' || !slot.run) continue;
      slot.run = false;
      if (typeof slot.cleanup === 'function') {
        try {
          slot.cleanup();
        } catch {
          /* keep rendering */
        }
      }
      const cleanup = slot.effect();
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  function unmount(): void {
    unmounted = true;
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot === undefined || slot.kind !== 'effect' || typeof slot.cleanup !== 'function') continue;
      try {
        slot.cleanup();
      } catch {
        /* best-effort */
      }
      slot.cleanup = undefined;
    }
  }

  return {
    React,
    setComponent(fn: () => void): void {
      component = fn;
    },
    render,
    unmount,
  };
}

/* -------------------------------------------------------------------------- */
/* Fake timers (debounce 300 ms, external poll 2000 ms)                       */
/* -------------------------------------------------------------------------- */

interface Timer {
  fn: () => void;
  at: number;
  interval?: number;
  id: number;
}

function createTimers(): {
  setTimeout: (fn: () => void, ms?: number) => number;
  clearTimeout: (id: number) => void;
  setInterval: (fn: () => void, ms?: number) => number;
  clearInterval: (id: number) => void;
  advance: (ms: number) => void;
  pending: () => number;
} {
  let current = 0;
  let nextId = 1;
  const timers = new Map<number, Timer>();
  const add = (fn: () => void, ms: number | undefined, interval: boolean): number => {
    const id = nextId;
    nextId += 1;
    timers.set(id, { fn, at: current + Math.max(0, Number(ms) || 0), ...(interval ? { interval: Math.max(1, Number(ms) || 1) } : {}), id });
    return id;
  };
  return {
    setTimeout: (fn, ms) => add(fn, ms, false),
    clearTimeout: (id) => {
      timers.delete(id);
    },
    setInterval: (fn, ms) => add(fn, ms, true),
    clearInterval: (id) => {
      timers.delete(id);
    },
    advance(ms: number): void {
      const target = current + ms;
      for (let guard = 0; guard < 1000; guard += 1) {
        let next: Timer | null = null;
        for (const timer of timers.values()) {
          if (timer.at <= target && (next === null || timer.at < next.at)) next = timer;
        }
        if (next === null) break;
        current = next.at;
        if (next.interval !== undefined) next.at = current + next.interval;
        else timers.delete(next.id);
        next.fn();
      }
      current = target;
    },
    pending: () => timers.size,
  };
}

/* -------------------------------------------------------------------------- */
/* Virtual element tree                                                        */
/* -------------------------------------------------------------------------- */

interface VNode {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
}

function isVNode(value: unknown): value is VNode {
  return !!value && typeof value === 'object' && 'type' in value && 'props' in value && 'children' in value;
}

function vtext(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(vtext).join('');
  if (!isVNode(node)) return '';
  if (node.type === 'style' || node.type === 'script') return '';
  return node.children.map(vtext).join('');
}

function vwalk(node: unknown, visit: (vnode: VNode) => void): void {
  if (Array.isArray(node)) {
    for (const item of node) vwalk(item, visit);
    return;
  }
  if (!isVNode(node)) return;
  visit(node);
  for (const child of node.children) vwalk(child, visit);
}

function hasClass(vnode: VNode, name: string): boolean {
  return typeof vnode.props.className === 'string' && vnode.props.className.split(/\s+/).includes(name);
}

/* -------------------------------------------------------------------------- */
/* Page VM harness                                                             */
/* -------------------------------------------------------------------------- */

type Handler = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;

interface FakeDomNode {
  nodeType: 1;
  tagName: string;
  className: string;
  id: string;
  focused: boolean;
  focus(): void;
}

interface WindowEvent {
  type: string;
  defaultPrevented: boolean;
  preventDefault(): void;
  returnValue?: unknown;
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  target?: unknown;
  composedPath?: () => unknown[];
}

type WindowListener = (event: WindowEvent) => void;

interface WindowHarness {
  api: {
    confirm(message: string): boolean;
    addEventListener(type: string, listener: WindowListener, options?: boolean | { capture?: boolean }): void;
    removeEventListener(type: string, listener: WindowListener, options?: boolean | { capture?: boolean }): void;
  };
  listeners: Map<string, { capture: WindowListener[]; bubble: WindowListener[] }>;
  dispatch(type: string, event: Partial<WindowEvent>): Promise<WindowEvent>;
}

interface PageHarness {
  vdom(): VNode;
  flush(): Promise<void>;
  render(): void;
  unmount(): void;
  timers: ReturnType<typeof createTimers>;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  confirmCalls: string[];
  confirmResult: boolean;
  window: WindowHarness;
  input: {
    hostState: { revision: number; busy: Record<string, boolean>; highlights: Record<string, unknown> };
    running: boolean;
    sessionId: string;
  };
  setHandler(handler: Handler): void;
  findByClass(name: string): VNode[];
  byId(id: string): VNode | null;
  find(predicate: (node: VNode) => boolean): VNode[];
  button(text: string): VNode | null;
  canvas(): VNode;
  editorPane(): VNode | null;
  click(node: VNode): Promise<void>;
  dispatchWindow(type: string, event?: Partial<WindowEvent>, inner?: (event: WindowEvent) => void): Promise<WindowEvent>;
  /** Emulates 30-shadow-canvas click (onPick + onFocusSource inside a native click event). */
  clickCanvasElement(id: string): Promise<void>;
  /** Emulates the dblclick event and the canvas editing flag callback (T4.7b prop). */
  dblclickCanvasElement(id: string, options?: { editing?: boolean; openSource?: string }): Promise<void>;
  selectDeck(): Promise<void>;
  flushTimers(ms: number): Promise<void>;
  errors(): Error[];
  prsExtensions: { canvasFeatures: Array<{ id: string; install: (surface: unknown) => unknown }> };
}

async function flushAll(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    await new Promise<void>(function (resolve) {
      setImmediate(resolve);
    });
  }
}

const DECK_ID = 'page-deck';
const SESSION = 's1';
const SLIDE_BULLETS = 'why-algorithms';
const SLIDE_STEPS = 'merge-sort-steps';
const SLIDE_FREE = 'analysis-toolkit';

const DECK_VIEW = {
  id: DECK_ID,
  title: 'Page Deck',
  slides: [
    { id: SLIDE_BULLETS, index: 0, title: 'Why algorithms matter', layout: 'bullets' },
    { id: SLIDE_STEPS, index: 1, title: 'Merge sort step by step', layout: 'steps' },
    { id: SLIDE_FREE, index: 2, title: 'Algorithm analysis toolkit', layout: 'free' },
  ],
  issues: [],
  lint: { errors: 0, warnings: 0 },
};

const ELEMENT_TITLE = { id: 'title', kind: 'text', tag: 'h2', locked: false, editable: true, sourceRange: { start: 120, end: 181 }, contentRange: { start: 130, end: 160 } };

function previewFor(slideId: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const layout = slideId === SLIDE_STEPS ? 'steps' : slideId === SLIDE_FREE ? 'free' : 'bullets';
  const title = slideId === SLIDE_STEPS ? 'Merge sort step by step' : slideId === SLIDE_FREE ? 'Algorithm analysis toolkit' : 'Why algorithms matter';
  const index = slideId === SLIDE_STEPS ? 1 : slideId === SLIDE_FREE ? 2 : 0;
  return {
    ok: true,
    deckId: DECK_ID,
    slideId,
    file: 'slides/0' + (index + 1) + '-slide.html',
    layout,
    title,
    index,
    source: '---\nid: ' + slideId + '\nlayout: ' + layout + '\ntitle: ' + title + '\n---\n<h2 data-id="title">' + title + '</h2>\n',
    hash: sha256Hex('source:' + slideId),
    elements: [ELEMENT_TITLE],
    editables: [],
    layoutInfo: null,
    html: '<div class="prs-slide"><h2 data-id="title">' + title + '</h2></div>',
    width: 1920,
    height: 1080,
    lint: { errors: 0, warnings: 0, issues: [] },
    boxes: { title: { left: 10, top: 20, width: 300, height: 60 } },
    ...over,
  };
}

function defaultHandler(calls: Array<{ name: string; args: Record<string, unknown> }>): Handler {
  return (name, args) => {
    void calls;
    switch (name) {
      case 'prs_decks_list':
        return { ok: true, decks: [{ id: DECK_ID, title: 'Page Deck', slides: 3, lint: null }], decksRoot: 'C:\\decks' };
      case 'prs_deck_open':
        return { ok: true, deck: DECK_VIEW };
      case 'prs_slide_preview':
        return previewFor(String(args['slideId']));
      /* T5.2: the third tab («История») calls these read-only host commands when it is mounted. */
      case 'prs_history_list':
        return { ok: true, deckId: DECK_ID, currentBranch: 'main', head: null, commits: [], hasMore: false };
      case 'prs_variant_list':
        return { ok: true, current: 'main', base: 'main', branches: [] };
      default:
        return { ok: false, error: { code: 'E410', message: 'unexpected ' + name } };
    }
  };
}

const SRC_BULLETS = String(previewFor(SLIDE_BULLETS)['source']);
const SRC_EDITED = SRC_BULLETS.replace('Why algorithms matter</h2>', 'Why algorithms matter!</h2>');
const HASH_EDITED = sha256Hex(SRC_EDITED);

function savedEnv(over: Record<string, unknown> = {}): Record<string, unknown> {
  return previewFor(SLIDE_BULLETS, {
    source: SRC_EDITED,
    hash: HASH_EDITED,
    html: '<div class="prs-slide"><h2 data-id="title">Why algorithms matter!</h2></div>',
    ...over,
  });
}

interface HostOptions {
  save?: (args: Record<string, unknown>) => Record<string, unknown>;
  preview?: (args: Record<string, unknown>) => Record<string, unknown>;
  deckOpen?: (args: Record<string, unknown>) => Record<string, unknown>;
  onCall?: (name: string, args: Record<string, unknown>) => void;
}

/** Scripted host for the T4.7a page tests; unhandled commands fail loudly (E410). */
function makeHost(options: HostOptions = {}): Handler {
  return (name, args) => {
    if (options.onCall) options.onCall(name, args);
    switch (name) {
      case 'prs_decks_list':
        return { ok: true, decks: [{ id: DECK_ID, title: 'Page Deck', slides: 3, lint: null }], decksRoot: 'C:\\decks' };
      case 'prs_deck_open':
        return options.deckOpen ? options.deckOpen(args) : { ok: true, deck: DECK_VIEW };
      case 'prs_deck_build':
        return { ok: true, deck: DECK_VIEW };
      case 'prs_slide_preview':
        return options.preview ? options.preview(args) : previewFor(String(args['slideId']));
      case 'prs_slide_source_put':
        return options.save ? options.save(args) : savedEnv();
      case 'prs_slide_source_get': {
        const p = previewFor(String(args['slideId']));
        return { ok: true, deckId: DECK_ID, slideId: args['slideId'], source: p['source'], hash: p['hash'] };
      }
      case 'prs_lint_run':
        return { ok: true, issues: [], summary: { errors: 0, warnings: 0 } };
      /* T5.2: the third tab («История») calls these read-only host commands when it is mounted. */
      case 'prs_history_list':
        return { ok: true, deckId: DECK_ID, currentBranch: 'main', head: null, commits: [], hasMore: false };
      case 'prs_variant_list':
        return { ok: true, current: 'main', base: 'main', branches: [] };
      default:
        return { ok: false, error: { code: 'E410', message: 'unexpected ' + name } };
    }
  };
}

function makeHarness(handler?: Handler, options: { confirmResult?: boolean } = {}): PageHarness {
  const timers = createTimers();
  const runtime = createHookRuntime();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const confirmCalls: string[] = [];
  const errors: Error[] = [];
  let handlerNow: Handler = handler || defaultHandler(calls);
  const input: PageHarness['input'] = {
    hostState: { revision: 1, busy: {}, highlights: {} },
    running: false,
    sessionId: SESSION,
  };
  let confirmResult = options.confirmResult !== false;

  const listeners = new Map<string, { capture: WindowListener[]; bubble: WindowListener[] }>();
  function bucket(type: string): { capture: WindowListener[]; bubble: WindowListener[] } {
    let entry = listeners.get(type);
    if (!entry) {
      entry = { capture: [], bubble: [] };
      listeners.set(type, entry);
    }
    return entry;
  }
  function captureOf(options: boolean | { capture?: boolean } | undefined): boolean {
    if (typeof options === 'boolean') return options;
    return !!(options && options.capture === true);
  }
  const windowApi = {
    confirm(message: string): boolean {
      confirmCalls.push(String(message));
      return confirmResult;
    },
    addEventListener(type: string, listener: WindowListener, opts?: boolean | { capture?: boolean }): void {
      const entry = bucket(type);
      const list = captureOf(opts) ? entry.capture : entry.bubble;
      if (!list.includes(listener)) list.push(listener);
    },
    removeEventListener(type: string, listener: WindowListener, opts?: boolean | { capture?: boolean }): void {
      const entry = bucket(type);
      const list = captureOf(opts) ? entry.capture : entry.bubble;
      const at = list.indexOf(listener);
      if (at >= 0) list.splice(at, 1);
    },
  };

  const prsExecuteCommand = (ctx: unknown, sessionId: unknown, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    void ctx;
    void sessionId;
    const copy = JSON.parse(JSON.stringify(args || {})) as Record<string, unknown>;
    calls.push({ name, args: copy });
    try {
      return Promise.resolve(handlerNow(name, copy));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const useHostState = (): { state: PageHarness['input']['hostState']; error: null; refresh: () => void } => ({ state: input.hostState, error: null, refresh: () => undefined });

  const sandbox: Record<string, unknown> = {
    React: runtime.React,
    h: (type: unknown, props: unknown, ...children: unknown[]): VNode => {
      const p = (props || {}) as Record<string, unknown>;
      const ref = p['ref'];
      if (ref && typeof ref === 'object' && 'current' in (ref as object) && typeof type === 'string') {
        const node: FakeDomNode = {
          nodeType: 1,
          tagName: type.toUpperCase(),
          className: typeof p['className'] === 'string' ? p['className'] : '',
          id: typeof p['id'] === 'string' ? p['id'] : '',
          focused: false,
          focus(): void {
            this.focused = true;
          },
        };
        (ref as { current: unknown }).current = node;
      }
      return { type, props: p, children: children.flat(Infinity) };
    },
    ShadowCanvas: function ShadowCanvas() {},
    CodeEditorPane: function CodeEditorPane() {},
    useHostState,
    prsExecuteCommand,
    prsAbsoluteUrl: (url: unknown): string => (typeof url === 'string' ? url : ''),
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    window: windowApi,
    console: { log() {}, warn() {}, error() {} },
  };
  runInNewContext(PAGE_SOURCE + '\n//# sourceURL=editor-page-vm.js', sandbox);
  const vm = sandbox['__prsTest'] as {
    prsMakePage: (ctx: unknown, t: (key: string, ...args: unknown[]) => string) => (props: Record<string, unknown>) => VNode;
    prsCreateTranslator: (locale: unknown) => (key: string, ...args: unknown[]) => string;
    DICT: { ru: Record<string, string>; en: Record<string, string> };
    prsExtensions: { canvasFeatures: Array<{ id: string; install: (surface: unknown) => unknown }> };
  };
  const t = vm.prsCreateTranslator({ getLocale: () => ({ active: 'ru' }), bind: () => null });
  const ctx = {};
  const Page = vm.prsMakePage(ctx, t);

  let vdom: VNode | null = null;
  const props: Record<string, unknown> = {
    useTheme: (selector: (state: unknown) => unknown) => selector({ active: { colorScheme: 'light' } }),
    useSessions: (selector: (state: unknown) => unknown) =>
      selector({ byId: { [input.sessionId]: { id: input.sessionId, retainedBy: { mainView: 1 } } }, ids: [input.sessionId] }),
    useSessionStatus: (selector: (state: unknown) => unknown) => selector(new Map([[input.sessionId, { running: input.running }]])),
    confirm: (message: string): boolean => windowApi.confirm(message),
  };

  runtime.setComponent(function () {
    vdom = Page(props);
  });
  runtime.render();

  function currentVdom(): VNode {
    if (vdom === null) throw new Error('page not rendered');
    return vdom;
  }

  function findAll(predicate: (node: VNode) => boolean): VNode[] {
    const out: VNode[] = [];
    vwalk(currentVdom(), (node) => {
      if (predicate(node)) out.push(node);
    });
    return out;
  }

  const harness: PageHarness = {
    vdom: currentVdom,
    flush: flushAll,
    render(): void {
      runtime.render();
    },
    unmount(): void {
      runtime.unmount();
    },
    timers,
    calls,
    confirmCalls,
    get confirmResult(): boolean {
      return confirmResult;
    },
    set confirmResult(value: boolean) {
      confirmResult = value;
    },
    window: {
      api: windowApi,
      listeners,
      async dispatch(type: string, event: Partial<WindowEvent> = {}): Promise<WindowEvent> {
        return harness.dispatchWindow(type, event);
      },
    },
    input,
    setHandler(next: Handler): void {
      handlerNow = next;
    },
    findByClass(name: string): VNode[] {
      return findAll((node) => hasClass(node, name));
    },
    byId(id: string): VNode | null {
      return findAll((node) => node.props['id'] === id)[0] || null;
    },
    find(predicate: (node: VNode) => boolean): VNode[] {
      return findAll(predicate);
    },
    button(text: string): VNode | null {
      return (
        findAll(
          (node) =>
            node.type === 'button' &&
            vtext(node)
              .replace(/\s+/g, ' ')
              .trim() === text,
        )[0] || null
      );
    },
    canvas(): VNode {
      const node = findAll((item) => item.props['onFocusSource'] !== undefined && item.props['workbench'] !== undefined)[0];
      if (!node) throw new Error('ShadowCanvas vnode not found');
      return node;
    },
    editorPane(): VNode | null {
      const node = findAll((item) => typeof item.type === 'function' && (item.type as { name?: string }).name === 'CodeEditorPane')[0];
      return node || null;
    },
    async click(node: VNode): Promise<void> {
      const onClick = node.props['onClick'];
      if (typeof onClick !== 'function') throw new Error('clickable node has no onClick');
      try {
        (onClick as (event?: unknown) => unknown)({ preventDefault() {}, stopPropagation() {}, target: {} });
      } catch (error) {
        errors.push(error instanceof Error ? error : new Error(String(error)));
      }
      await flushAll();
    },
    async dispatchWindow(type: string, event: Partial<WindowEvent> = {}, inner?: (ev: WindowEvent) => void): Promise<WindowEvent> {
      const ev: WindowEvent = {
        type,
        defaultPrevented: false,
        preventDefault(): void {
          this.defaultPrevented = true;
        },
        ...event,
      };
      const entry = listeners.get(type);
      if (entry) for (const listener of entry.capture.slice()) listener(ev);
      if (inner) inner(ev);
      if (entry) for (const listener of entry.bubble.slice()) listener(ev);
      await flushAll();
      return ev;
    },
    async clickCanvasElement(id: string): Promise<void> {
      const propsNow = harness.canvas().props;
      const onPick = propsNow['onPick'];
      const onFocusSource = propsNow['onFocusSource'];
      await harness.dispatchWindow('click', { target: { classList: { contains: () => false } } }, () => {
        if (typeof onPick === 'function') (onPick as (id: string, additive: boolean) => void)(id, false);
        if (typeof onFocusSource === 'function') (onFocusSource as (id: string) => void)(id);
      });
    },
    async dblclickCanvasElement(id: string, options: { editing?: boolean; openSource?: string } = {}): Promise<void> {
      await harness.clickCanvasElement(id);
      await harness.clickCanvasElement(id);
      const propsNow = harness.canvas().props;
      await harness.dispatchWindow('dblclick', { target: { classList: { contains: () => false } } }, () => {
        if (options.openSource && typeof propsNow['onFocusSource'] === 'function') (propsNow['onFocusSource'] as (id: string) => void)(options.openSource);
        if (options.editing !== false) {
          if (typeof propsNow['onCanvasEditing'] === 'function') (propsNow['onCanvasEditing'] as (value: boolean) => void)(true);
        }
      });
    },
    async selectDeck(): Promise<void> {
      const button = harness.findByClass('prs-deck')[0];
      if (!button) throw new Error('deck button not found');
      await harness.click(button);
    },
    async flushTimers(ms: number): Promise<void> {
      timers.advance(ms);
      await flushAll();
    },
    errors: () => errors.slice(),
    prsExtensions: vm.prsExtensions,
  };
  return harness;
}

/* -------------------------------------------------------------------------- */
/* B1 — first click stays on «Слайды»; canvas width does not depend on tab     */
/* -------------------------------------------------------------------------- */

describe('T4.7a B1 — first click is selection only, dblclick edits, «Показать в коде» reveals', () => {
  it('click on h2 keeps «Слайды», selects the element, does not open «Код» and does not change the inspector width', async () => {
    const h = makeHarness();
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      expect(h.canvas().props['selected']).toEqual([]);

      // 30-shadow-canvas click: onPick(id, false) then onFocusSource(id) in the same native click.
      await h.clickCanvasElement(ELEMENT_TITLE.id);

      // Selection works…
      expect(h.canvas().props['selected']).toEqual([ELEMENT_TITLE.id]);
      const selectedText = vtext(h.vdom());
      expect(selectedText).toContain('Выбрано: 1');
      // …but the page stays on «Слайды»: no «Код», no reveal, no code pane.
      const slidesTab = h.byId('prs-tab-slides');
      const codeTab = h.byId('prs-tab-code');
      expect(slidesTab && slidesTab.props['aria-selected']).toBe('true');
      expect(codeTab && codeTab.props['aria-selected']).toBe('false');
      expect(h.editorPane()).toBeNull();
      expect(h.byId('prs-panel-code')).toBeNull();
      const inspector = h.findByClass('prs-inspector')[0];
      expect(inspector?.props['className']).toBe('prs-inspector');
      // No delayed auto-open either: after the debounce/poll window the tab is still «Слайды».
      await h.flushTimers(1000);
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');
      expect(h.editorPane()).toBeNull();

      // The inspector has the SAME width in both tabs: the code-tab class must not
      // override the flex-basis / min / max of `.prs-inspector` (canvas must not resize).
      const css = PAGE;
      const base = /\.prs-inspector \{ ([^}]*)\}/.exec(css)?.[1] || '';
      expect(base).toContain('flex: 0 0 340px');
      const codeRule = /\.prs-inspector-code \{ ([^}]*)\}/.exec(css)?.[1] || '';
      expect(codeRule).not.toContain('flex');
      expect(codeRule).not.toContain('clamp(');
    } finally {
      h.unmount();
    }
  });

  it('dblclick enters canvas editing (no «Код»), status shows «Правка в канве…»; the editing prop feeds workbench.getState().editing', async () => {
    const h = makeHarness();
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();

      // A real dblclick = two clicks in the same element followed by `dblclick`.
      await h.dblclickCanvasElement(ELEMENT_TITLE.id, { editing: true });

      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');
      expect(h.editorPane()).toBeNull();
      // The editing flag reached the page and the workbench (undo hook reads it).
      expect(h.canvas().props['onCanvasEditing']).toBeTypeOf('function');
      const wbState = (h.canvas().props['workbench'] as { getState(): Record<string, unknown> }).getState();
      expect(wbState['editing']).toBe(true);
      // Status is «Правка в канве…», never «Сохранено», while the DOM edit is uncommitted.
      const status = h.findByClass('prs-save-status')[0];
      expect(status).toBeTruthy();
      expect(status?.props['data-save-status']).toBe('editing');
      expect(vtext(status)).toBe('Правка в канве…');
      expect(vtext(h.vdom())).not.toContain('Сохранено');
    } finally {
      h.unmount();
    }
  });

  it('explicit «Показать в коде» opens «Код» and requests revealRange for the selected element; feature focusSource during dblclick opens it too', async () => {
    const h = makeHarness();
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.clickCanvasElement(ELEMENT_TITLE.id);

      // Button appears in the slide head once there is a target.
      const show = h.findByClass('prs-show-code')[0];
      expect(show).toBeTruthy();
      expect(vtext(show)).toBe('Показать в коде');
      expect(show?.props['disabled']).toBe(false);

      await h.click(show as VNode);
      await h.flush();

      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      expect(h.byId('prs-panel-code')).toBeTruthy();
      const pane = h.editorPane();
      expect(pane).toBeTruthy();
      expect(pane?.props['reveal']).toMatchObject({ start: ELEMENT_TITLE.sourceRange.start, end: ELEMENT_TITLE.sourceRange.end });
      expect(h.canvas().props['focusedId']).toBe(ELEMENT_TITLE.id);

      // A feature-initiated surface.focusSource(id) (canvas-text fallback on a
      // non-editable element) arrives inside `dblclick` and DOES open «Код».
      await h.click(h.byId('prs-tab-slides') as VNode);
      await h.flush();
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');
      const before = (h.editorPane()?.props['reveal'] as { seq?: number } | undefined)?.seq ?? 0;
      await h.dispatchWindow('dblclick', {}, () => {
        const onFocusSource = h.canvas().props['onFocusSource'];
        if (typeof onFocusSource === 'function') (onFocusSource as (id: string) => void)(ELEMENT_TITLE.id);
      });
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      const after = (h.editorPane()?.props['reveal'] as { seq?: number } | undefined)?.seq ?? 0;
      expect(after).toBeGreaterThan(before);
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M12 — prev/next in the slide head and the Code panel                        */
/* -------------------------------------------------------------------------- */

describe('T4.7a M12 — prev/next in the slide head and the Code panel; the tab survives a slide switch', () => {
  it('nav buttons move through the deck, show the number/hints and keep the active tab (Slides and Code)', async () => {
    const h = makeHarness(makeHost());
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Why algorithms matter');
      expect(vtext(h.findByClass('prs-slide-pos')[0])).toBe('1 / 3');
      expect(h.findByClass('prs-slide-prev')[0]?.props['disabled']).toBe(true);
      expect(h.findByClass('prs-slide-next')[0]?.props['disabled']).toBe(false);

      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Merge sort step by step');
      expect(vtext(h.findByClass('prs-slide-pos')[0])).toBe('2 / 3');
      expect(vtext(h.findByClass('prs-canvas-hints')[0])).toBe('Шаги не переставляются');
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');
      expect(h.findByClass('prs-slide-prev')[0]?.props['disabled']).toBe(false);

      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Algorithm analysis toolkit');
      expect(vtext(h.findByClass('prs-slide-pos')[0])).toBe('3 / 3');
      expect(vtext(h.findByClass('prs-canvas-hints')[0])).toBe('Перетаскивайте элемент, ручки — размер · Ctrl+Z — отменить');
      expect(h.findByClass('prs-slide-next')[0]?.props['disabled']).toBe(true);

      await h.click(h.findByClass('prs-slide-prev')[0] as VNode);
      await h.flush();
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Merge sort step by step');

      // Explicit «Код», then the Code-panel nav: next → free, prev → steps; the tab stays «Код».
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      expect(h.findByClass('prs-code-nav')).toHaveLength(1);
      expect(h.editorPane()?.props['key']).toBe('page-deck:' + SLIDE_STEPS);

      await h.click(h.findByClass('prs-code-next')[0] as VNode);
      await h.flush();
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('false');
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Algorithm analysis toolkit');
      expect(h.editorPane()?.props['key']).toBe('page-deck:' + SLIDE_FREE);
      expect(h.editorPane()?.props['source']).toBe(String(previewFor(SLIDE_FREE)['source']));
      // The code-panel number sits inside the nav row (and the slide head still shows it).
      const codeNav = h.findByClass('prs-code-nav')[0];
      expect(vtext(codeNav)).toContain('3 / 3');

      await h.click(h.findByClass('prs-code-prev')[0] as VNode);
      await h.flush();
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Merge sort step by step');
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      expect(h.editorPane()?.props['key']).toBe('page-deck:' + SLIDE_STEPS);

      // The slide-head next button also keeps «Код» active and remounts the pane for the new slide.
      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      expect(h.editorPane()?.props['key']).toBe('page-deck:' + SLIDE_FREE);
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M9/M10 — hints + visible edit status                                        */
/* -------------------------------------------------------------------------- */

describe('T4.7a M9/M10 — contextual hints, Code editor hint shortcuts and the visible edit status', () => {
  it('hints by layout, status is a separate live node: unsaved → saving → saved, editing never shows «Сохранено»', async () => {
    let saveFail = false;
    let pendingResolve: ((value: Record<string, unknown>) => void) | null = null;
    const resolvePendingSave = (value: Record<string, unknown>): void => {
      if (typeof pendingResolve === 'function') pendingResolve(value);
    };
    const host = makeHost({
      save: () => {
        if (saveFail) {
          return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: [{ code: 'E212', message: 'bad slot', line: 6, column: 3 }] } } };
        }
        return new Promise<Record<string, unknown>>((resolve) => {
          pendingResolve = resolve;
        }) as unknown as Record<string, unknown>;
      },
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();

      // Default (bullets) hint; status and hint are separate nodes.
      expect(vtext(h.findByClass('prs-canvas-hints')[0])).toBe('Двойной клик — править текст · Перетаскивание — порядок · Ctrl+Z — отменить');
      let status = h.findByClass('prs-save-status')[0];
      expect(vtext(status)).toBe('Сохранено');
      expect(status?.props['data-save-status']).toBe('saved');
      expect(h.findByClass('prs-canvas-hints')[0]?.props['data-hint-layout']).toBe('default');
      const statusInsideHint = h.find((node) => hasClass(node, 'prs-canvas-hints') && vtext(node).includes('Сохранено'));
      expect(statusInsideHint).toHaveLength(0);

      // Code panel: editorHint mentions Enter/Shift+Enter/Esc/Ctrl+Z (and Ctrl+S).
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      const pane = h.editorPane();
      expect(pane).toBeTruthy();
      const editorHint = String((pane?.props['t'] as (key: string) => string)('editorHint'));
      for (const shortcut of ['Enter', 'Shift+Enter', 'Esc', 'Ctrl+Z', 'Ctrl+S']) {
        expect(editorHint).toContain(shortcut);
      }

      // Editor typing → dirty/unsaved (debounce not fired yet).
      (pane?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      await h.flush();
      status = h.findByClass('prs-save-status')[0];
      expect(vtext(status)).toBe('Не сохранено');
      expect(status?.props['data-save-status']).toBe('unsaved');

      // Debounce fires → save in flight → «Сохранение…».
      h.timers.advance(300);
      await h.flush();
      expect(pendingResolve).toBeTruthy();
      status = h.findByClass('prs-save-status')[0];
      expect(vtext(status)).toBe('Сохранение…');
      expect(status?.props['data-save-status']).toBe('saving');

      // Host confirms → «Сохранено».
      resolvePendingSave(savedEnv());
      await h.flush();
      await h.flush();
      status = h.findByClass('prs-save-status')[0];
      expect(vtext(status)).toBe('Сохранено');
      expect(status?.props['data-save-status']).toBe('saved');

      // Canvas editing: «Правка в канве…» (never «Сохранено» while the DOM edit is uncommitted).
      const onCanvasEditing = h.canvas().props['onCanvasEditing'] as ((value: boolean) => void) | undefined;
      if (onCanvasEditing) onCanvasEditing(true);
      await h.flush();
      status = h.findByClass('prs-save-status')[0];
      expect(vtext(status)).toBe('Правка в канве…');
      expect(status?.props['data-save-status']).toBe('editing');
      expect(vtext(h.findByClass('prs-canvas-hints')[0])).not.toContain('Сохранено');
      expect(vtext(h.find((node) => node.type === 'strong' && hasClass(node, 'prs-slide-title'))[0] ?? null)).toBe('Why algorithms matter');

      (h.canvas().props['onCanvasDirty'] as (v: boolean) => void)(true);
      await h.flush();
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Правка в канве…');
      // Exit editing before the commit: the DOM edit is still dirty → «Не сохранено».
      (h.canvas().props['onCanvasEditing'] as (v: boolean) => void)(false);
      await h.flush();
      status = h.findByClass('prs-save-status')[0];
      expect(vtext(status)).toBe('Не сохранено');
      expect(status?.props['data-save-status']).toBe('unsaved');
      // Commit finished → clean.
      (h.canvas().props['onCanvasDirty'] as (v: boolean) => void)(false);
      await h.flush();
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Сохранено');

      // Save error → «Не сохранено» with the error title; retry via onSave → «Сохранено».
      saveFail = true;
      (pane?.props['onChange'] as (doc: string) => void)(SRC_EDITED + '\n<foo>broken</foo>');
      h.timers.advance(300);
      await h.flush();
      status = h.findByClass('prs-save-status')[0];
      expect(vtext(status)).toBe('Не сохранено');
      expect(String(status?.props['title'] ?? '')).toContain('E019');
      const dirtyPane = h.editorPane();
      expect((dirtyPane?.props['error'] as { code?: string } | null)?.code).toBe('E019');
      expect(dirtyPane?.props['dirty']).toBe(true);

      saveFail = false;
      const retry = (dirtyPane?.props['onSave'] as () => Promise<unknown>)();
      await h.flush();
      expect(pendingResolve).toBeTruthy();
      resolvePendingSave(savedEnv());
      await retry;
      await h.flush();
      await h.flush();
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Сохранено');

      // Steps / free hints (slide 2 / slide 3).
      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      expect(vtext(h.findByClass('prs-canvas-hints')[0])).toBe('Шаги не переставляются');
      expect(h.findByClass('prs-canvas-hints')[0]?.props['data-hint-layout']).toBe('steps');
      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      expect(vtext(h.findByClass('prs-canvas-hints')[0])).toBe('Перетаскивайте элемент, ручки — размер · Ctrl+Z — отменить');
      expect(h.findByClass('prs-canvas-hints')[0]?.props['data-hint-layout']).toBe('free');
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M2 — flush + confirm before navigation; beforeunload                        */
/* -------------------------------------------------------------------------- */

describe('T4.7a M2 — unsaved edits: flush before navigation, confirm on error, beforeunload', () => {
  it('changing the slide with a dirty editor doc flushes via source_put BEFORE loading the next slide, no confirm on success', async () => {
    const order: string[] = [];
    const host = makeHost({
      onCall: (name, args) => {
        if (name === 'prs_slide_preview') order.push('preview:' + String(args['slideId']));
        if (name === 'prs_slide_source_put') order.push('save:' + String(args['slideId']));
      },
      save: (args) => {
        expect(args).toMatchObject({ deckId: DECK_ID, slideId: SLIDE_BULLETS, source: SRC_EDITED, baseHash: String(previewFor(SLIDE_BULLETS)['hash']) });
        return savedEnv();
      },
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      await h.flush();
      expect(order).toEqual(['preview:' + SLIDE_BULLETS]);

      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      await h.flush();
      expect(order).toEqual(['preview:' + SLIDE_BULLETS, 'save:' + SLIDE_BULLETS, 'preview:' + SLIDE_STEPS]);
      expect(h.confirmCalls).toEqual([]);
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Merge sort step by step');
      // The Code tab survived the slide switch and the pane now shows the next slide.
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      expect(h.editorPane()?.props['key']).toBe('page-deck:' + SLIDE_STEPS);
    } finally {
      h.unmount();
    }
  });

  it('a failed flush (E019) asks «Правки не сохранены и будут потеряны?»: cancel keeps the slide, confirm moves on', async () => {
    const allowSave = false;
    const host = makeHost({
      save: () => {
        if (!allowSave) {
          return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: [{ code: 'E212', message: 'bad slot', line: 6 }] } } };
        }
        return savedEnv();
      },
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      await h.flush();
      const previewsBefore = h.calls.filter((call) => call.name === 'prs_slide_preview').length;
      const savesBefore = h.calls.filter((call) => call.name === 'prs_slide_source_put').length;

      h.confirmResult = false;
      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      await h.flush();
      expect(h.confirmCalls).toEqual(['Правки не сохранены и будут потеряны. Продолжить?']);
      expect(h.calls.filter((call) => call.name === 'prs_slide_preview').length).toBe(previewsBefore); // no switch
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put').length).toBe(savesBefore + 1); // flush was attempted
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Why algorithms matter');
      expect(vtext(h.vdom())).toContain('Правки не сохранены — переход отменён.');
      expect((h.canvas().props['workbench'] as { getState(): Record<string, unknown> }).getState()['dirty']).toBe(true);
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');

      // Confirming discards the local edit and moves to the next slide.
      h.confirmResult = true;
      await h.click(h.findByClass('prs-slide-next')[0] as VNode);
      await h.flush();
      await h.flush();
      expect(h.confirmCalls).toEqual([
        'Правки не сохранены и будут потеряны. Продолжить?',
        'Правки не сохранены и будут потеряны. Продолжить?',
      ]);
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Merge sort step by step');
      expect((h.canvas().props['workbench'] as { getState(): Record<string, unknown> }).getState()['dirty']).toBe(false);
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
    } finally {
      h.unmount();
    }
  });

  it('opening another deck with unsaved (unflushable) edits asks for confirmation: cancel keeps the deck, confirm opens it', async () => {
    const allowSave = false;
    let deckOpens = 0;
    const host = makeHost({
      onCall: (name) => {
        if (name === 'prs_deck_open') deckOpens += 1;
      },
      save: () => {
        if (!allowSave) return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён' } };
        return savedEnv();
      },
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      expect(deckOpens).toBe(1);
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      await h.flush();

      h.confirmResult = false;
      await h.click(h.findByClass('prs-deck')[0] as VNode);
      await h.flush();
      await h.flush();
      expect(deckOpens).toBe(1); // still the same deck
      expect(h.confirmCalls.at(-1)).toBe('Правки не сохранены и будут потеряны. Продолжить?');
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Why algorithms matter');

      h.confirmResult = true;
      await h.click(h.findByClass('prs-deck')[0] as VNode);
      await h.flush();
      await h.flush();
      expect(deckOpens).toBe(2);
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Why algorithms matter'); // first slide of the reopened deck
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true'); // a deck switch resets the tab
    } finally {
      h.unmount();
    }
  });

  it('session switch with unsaved edits is deferred: cancel keeps the old session + banner, «Переключиться без сохранения» switches', async () => {
    const allowSave = false;
    const host = makeHost({
      save: () => {
        if (!allowSave) return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён' } };
        return savedEnv();
      },
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      await h.flush();
      const listsBefore = h.calls.filter((call) => call.name === 'prs_decks_list').length;

      // DSH switches the active session under us.
      h.confirmResult = false;
      h.input.sessionId = 's2';
      h.render();
      await h.flush();
      await h.flush();
      expect(h.confirmCalls.at(-1)).toBe('Правки не сохранены и будут потеряны. Продолжить?');
      expect(vtext(h.findByClass('prs-session-banner')[0])).toContain('Правки не сохранены — переключение сессии отложено.');
      expect(vtext(h.findByClass('prs-session')[0])).toContain('s1'); // still the old session
      expect(h.calls.filter((call) => call.name === 'prs_decks_list').length).toBe(listsBefore); // not switched yet
      expect(vtext(h.findByClass('prs-slide-title')[0])).toBe('Why algorithms matter');

      // Explicit «Переключиться без сохранения».
      await h.click(h.findByClass('prs-switch-session')[0] as VNode);
      await h.flush();
      await h.flush();
      expect(vtext(h.findByClass('prs-session')[0])).toContain('s2');
      expect(h.findByClass('prs-session-banner')).toHaveLength(0);
      expect(h.calls.filter((call) => call.name === 'prs_decks_list').length).toBe(listsBefore + 1); // loadDecks for s2
      expect(vtext(h.vdom())).not.toContain('Why algorithms matter');
    } finally {
      h.unmount();
    }
  });

  it('beforeunload is registered only while edits are unsaved and cancels the unload (preventDefault + returnValue)', async () => {
    const host = makeHost({ save: () => savedEnv() });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      expect((h.window.listeners.get('beforeunload')?.bubble.length ?? 0)).toBe(0);

      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      await h.flush();
      expect((h.window.listeners.get('beforeunload')?.bubble.length ?? 0)).toBe(1);
      const ev = await h.dispatchWindow('beforeunload', {});
      expect(ev.defaultPrevented).toBe(true);
      expect(ev.returnValue).toBe('');

      // Canvas editing alone also counts as unsaved (a DOM edit might be uncommitted).
      h.timers.advance(300); // save succeeds → clean
      await h.flush();
      expect((h.window.listeners.get('beforeunload')?.bubble.length ?? 0)).toBe(0);
      (h.canvas().props['onCanvasEditing'] as (v: boolean) => void)(true);
      await h.flush();
      expect((h.window.listeners.get('beforeunload')?.bubble.length ?? 0)).toBe(1);
      (h.canvas().props['onCanvasEditing'] as (v: boolean) => void)(false);
      await h.flush();
      expect((h.window.listeners.get('beforeunload')?.bubble.length ?? 0)).toBe(0);
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* M3 — E409 banner: reload confirm, keep-mine overwrite with baseHash=actual  */
/* -------------------------------------------------------------------------- */

describe('T4.7a M3 — E409 conflict banner: confirm for reload, explicit keep-mine overwrite', () => {
  const H_ACTUAL = '9'.repeat(64);

  it('«Оставить моё» asks «Перезаписать внешнюю правку?», then sends source_put with baseHash=actual; banner stays on cancel/failure and disappears on success', async () => {
    const host = makeHost({
      save: (args) => {
        if (args['baseHash'] === H_ACTUAL) return savedEnv();
        return { ok: false, error: { code: 'E409', message: 'исходник изменён вне этого редактора; перечитайте слайд', details: { expected: sha256Hex(SRC_BULLETS), actual: H_ACTUAL } } };
      },
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      h.timers.advance(300);
      await h.flush();
      await h.flush();
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(1);
      expect(vtext(h.findByClass('prs-conflict-banner')[0])).toContain('Слайд изменён вне редактора');
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Не сохранено');
      const wbNow = h.canvas().props['workbench'] as { getState(): Record<string, unknown> };
      expect(wbNow.getState()['conflict']).toEqual({ expected: sha256Hex(SRC_BULLETS), actual: H_ACTUAL });
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(1);

      // Cancel the overwrite confirmation → nothing sent, banner stays.
      h.confirmResult = false;
      await h.click(h.findByClass('prs-keep-mine')[0] as VNode);
      await h.flush();
      expect(h.confirmCalls.at(-1)).toBe('Перезаписать внешнюю правку?');
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(1);
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(1);

      // Confirm → explicit overwrite with baseHash = actual; success resolves the banner.
      h.confirmResult = true;
      await h.click(h.findByClass('prs-keep-mine')[0] as VNode);
      await h.flush();
      await h.flush();
      const puts = h.calls.filter((call) => call.name === 'prs_slide_source_put');
      expect(puts).toHaveLength(2);
      expect(puts[1]!.args).toEqual({ deckId: DECK_ID, slideId: SLIDE_BULLETS, source: SRC_EDITED, baseHash: H_ACTUAL });
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(0);
      expect(wbNow.getState()['conflict']).toBeNull();
      expect(wbNow.getState()).toMatchObject({ source: SRC_EDITED, hash: HASH_EDITED, dirty: false, status: 'saved' });
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Сохранено');
    } finally {
      h.unmount();
    }
  });

  it('a failed keep-mine (another E409) keeps the banner and the «Не сохранено» status', async () => {
    let actual = '9'.repeat(64);
    const host = makeHost({
      save: () => ({ ok: false, error: { code: 'E409', message: 'stale', details: { expected: sha256Hex(SRC_BULLETS), actual } } }),
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      h.timers.advance(300);
      await h.flush();
      await h.flush();
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(1);

      // Someone else writes again before our overwrite lands → E409 with a new actual hash.
      actual = '8'.repeat(64);
      h.confirmResult = true;
      await h.click(h.findByClass('prs-keep-mine')[0] as VNode);
      await h.flush();
      await h.flush();
      const wbNow = h.canvas().props['workbench'] as { getState(): Record<string, unknown> };
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(1);
      expect(wbNow.getState()['conflict']).toEqual({ expected: sha256Hex(SRC_BULLETS), actual });
      expect(wbNow.getState()['dirty']).toBe(true);
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Не сохранено');
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(2);
    } finally {
      h.unmount();
    }
  });

  it('«Загрузить с диска» asks for confirmation (local edits will be lost), cancel keeps the conflict, confirm reloads and resolves it', async () => {
    const externalSource = SRC_BULLETS.replace('Why algorithms matter</h2>', 'Why algorithms matter (disk)</h2>');
    const externalHash = sha256Hex(externalSource);
    let externalPreview: Record<string, unknown> | null = null;
    const host = makeHost({
      preview: (args) => (externalPreview && args['slideId'] === SLIDE_BULLETS ? externalPreview : previewFor(String(args['slideId']))),
      save: () => ({ ok: false, error: { code: 'E409', message: 'stale', details: { expected: sha256Hex(SRC_BULLETS), actual: '9'.repeat(64) } } }),
    });
    const h = makeHarness(host);
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.click(h.byId('prs-tab-code') as VNode);
      await h.flush();
      (h.editorPane()?.props['onChange'] as (doc: string) => void)(SRC_EDITED);
      h.timers.advance(300);
      await h.flush();
      await h.flush();
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(1);
      const previewsBefore = h.calls.filter((call) => call.name === 'prs_slide_preview').length;

      // Cancel reload → no preview call, banner stays.
      h.confirmResult = false;
      await h.click(h.findByClass('prs-reload-disk')[0] as VNode);
      await h.flush();
      expect(h.confirmCalls.at(-1)).toBe('Загрузить версию с диска? Локальные правки будут потеряны.');
      expect(h.calls.filter((call) => call.name === 'prs_slide_preview').length).toBe(previewsBefore);
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(1);

      // Confirm reload → preview returns the disk version; the banner is resolved.
      externalPreview = previewFor(SLIDE_BULLETS, { source: externalSource, hash: externalHash, html: '<div class="prs-slide">disk</div>' });
      h.confirmResult = true;
      await h.click(h.findByClass('prs-reload-disk')[0] as VNode);
      await h.flush();
      await h.flush();
      expect(h.calls.filter((call) => call.name === 'prs_slide_preview').length).toBe(previewsBefore + 1);
      expect(h.findByClass('prs-conflict-banner')).toHaveLength(0);
      const wbNow = h.canvas().props['workbench'] as { getState(): Record<string, unknown> };
      expect(wbNow.getState()).toMatchObject({ source: externalSource, hash: externalHash, conflict: null, dirty: false, status: 'saved' });
      expect(h.editorPane()?.props['source']).toBe(externalSource);
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Сохранено');
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* m5 — roving tabs, aria-controls, Undo/Redo canvas scope, focus-within       */
/* -------------------------------------------------------------------------- */

describe('T4.7a m5 — roving tabindex + arrows, aria-controls only when mounted, canvas-scoped Undo/Redo, focus-visible', () => {
  it('tabs: roving tabindex, ArrowLeft/Right/Home/End activate + focus, aria-controls only for mounted panels', async () => {
    const h = makeHarness(makeHost());
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      let slides = h.byId('prs-tab-slides') as VNode;
      let code = h.byId('prs-tab-code') as VNode;
      expect(slides.props['tabIndex']).toBe(0);
      expect(code.props['tabIndex']).toBe(-1);
      // T5.2: the third tab exists from the start, is not in the Tab order and its panel is not mounted.
      let history = h.byId('prs-tab-history') as VNode;
      expect(history, 'the History tab exists').toBeTruthy();
      expect(history.props['tabIndex']).toBe(-1);
      expect(history.props['aria-selected']).toBe('false');
      expect(history.props['aria-controls']).toBeUndefined();
      expect(h.byId('prs-panel-history')).toBeNull();
      expect(vtext(history)).toBe('История');
      expect(slides.props['aria-controls']).toBe('prs-panel-slides');
      expect(code.props['aria-controls']).toBeUndefined(); // the Code panel is not mounted yet
      expect(h.byId('prs-panel-slides')).toBeTruthy();
      expect(h.byId('prs-panel-code')).toBeNull();

      // ArrowRight on the active «Слайды» tab → activates «Код», moves DOM focus to it.
      let prevented = false;
      (slides.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'ArrowRight', preventDefault: () => { prevented = true; } });
      await h.flush();
      expect(prevented).toBe(true);
      slides = h.byId('prs-tab-slides') as VNode;
      code = h.byId('prs-tab-code') as VNode;
      expect(code.props['aria-selected']).toBe('true');
      expect(code.props['tabIndex']).toBe(0);
      expect(slides.props['tabIndex']).toBe(-1);
      expect(code.props['aria-controls']).toBe('prs-panel-code');
      expect((code.props['ref'] as { current: { focused: boolean } }).current.focused).toBe(true);
      // Slides panel is unmounted while Code is active → no dangling aria-controls.
      expect(slides.props['aria-controls']).toBeUndefined();
      expect(h.byId('prs-panel-slides')).toBeNull();

      // Back to «Слайды»: the Code panel stays mounted (hidden) → its aria-controls remains valid.
      (code.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'ArrowLeft', preventDefault: () => undefined });
      await h.flush();
      slides = h.byId('prs-tab-slides') as VNode;
      code = h.byId('prs-tab-code') as VNode;
      expect(slides.props['aria-selected']).toBe('true');
      expect(slides.props['aria-controls']).toBe('prs-panel-slides');
      expect(code.props['aria-controls']).toBe('prs-panel-code');
      expect((slides.props['ref'] as { current: { focused: boolean } }).current.focused).toBe(true);
      expect(h.byId('prs-panel-code')?.props['hidden']).toBe(true);
      expect(h.byId('prs-panel-slides')).toBeTruthy();

      // T5.2: End → the third tab «История»; Home → «Слайды» (roving focus follows the activated tab).
      (slides.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'End', preventDefault: () => undefined });
      await h.flush();
      history = h.byId('prs-tab-history') as VNode;
      expect(history.props['aria-selected']).toBe('true');
      expect(history.props['tabIndex']).toBe(0);
      expect(history.props['aria-controls']).toBe('prs-panel-history');
      expect((history.props['ref'] as { current: { focused: boolean } }).current.focused).toBe(true);
      expect(h.byId('prs-panel-history')).toBeTruthy();
      expect(h.byId('prs-panel-history')?.props['role']).toBe('tabpanel');
      // The Code panel stays mounted (hidden) while History is active: CodeMirror is NOT unmounted.
      expect(h.byId('prs-panel-code')).toBeTruthy();
      expect(h.byId('prs-panel-code')?.props['hidden']).toBe(true);
      expect(h.byId('prs-panel-slides')).toBeNull();
      expect(h.byId('prs-tab-code')?.props['aria-controls']).toBe('prs-panel-code');
      expect(h.byId('prs-tab-slides')?.props['aria-controls']).toBeUndefined();
      expect(h.editorPane()).toBeTruthy(); // the editor pane is still there (hidden), not recreated
      // ArrowLeft from History → Code (wrap-around order slides → code → history → slides).
      (history.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'ArrowLeft', preventDefault: () => undefined });
      await h.flush();
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      expect(h.byId('prs-panel-history')).toBeNull();
      // Home → Slides; ArrowLeft on Slides wraps to History; ArrowRight on History wraps to Slides.
      (h.byId('prs-tab-code')?.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'Home', preventDefault: () => undefined });
      await h.flush();
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');
      (h.byId('prs-tab-slides')?.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'ArrowLeft', preventDefault: () => undefined });
      await h.flush();
      expect(h.byId('prs-tab-history')?.props['aria-selected']).toBe('true');
      (h.byId('prs-tab-history')?.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'ArrowRight', preventDefault: () => undefined });
      await h.flush();
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');
      // End → History again, then «Слайды» via the click handler (three tabs, two mounted panels max).
      (h.byId('prs-tab-slides')?.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'End', preventDefault: () => undefined });
      await h.flush();
      expect(h.byId('prs-tab-history')?.props['aria-selected']).toBe('true');
      await h.click(h.byId('prs-tab-slides') as VNode);
      await h.flush();
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');
      expect(h.byId('prs-tab-history')?.props['aria-selected']).toBe('false');

      // Unrelated keys do nothing.
      const before = h.byId('prs-tab-slides')?.props['aria-selected'];
      (h.byId('prs-tab-slides')?.props['onKeyDown'] as (e: Record<string, unknown>) => void)({ key: 'a', preventDefault: () => undefined });
      await h.flush();
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe(before);
    } finally {
      h.unmount();
    }
  });

  it('Undo/Redo carry the canvas scope in title + aria-label + visible caption; the editor host has a focus-within ring', async () => {
    const h = makeHarness(makeHost());
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      const undo = h.button('Отменить');
      const redo = h.button('Повторить');
      expect(undo).toBeTruthy();
      expect(redo).toBeTruthy();
      expect(String(undo?.props['title'] ?? '')).toBe('Отменить последнее действие канвы');
      expect(String(undo?.props['aria-label'] ?? '')).toContain('канвы');
      expect(String(redo?.props['title'] ?? '')).toBe('Повторить отменённое действие канвы');
      expect(String(redo?.props['aria-label'] ?? '')).toContain('канвы');
      expect(h.findByClass('prs-toolbar-caption')).toHaveLength(1);
      expect(vtext(h.findByClass('prs-toolbar-caption')[0])).toBe('Канва:');
      // The buttons keep the plain labels (test/UX contract) and are disabled without a history hook.
      expect(vtext(undo)).toBe('Отменить');
      expect(undo?.props['disabled']).toBe(true);

      // m5 focus-visible on the editor host (:focus-within) is in the page CSS.
      expect(PAGE).toContain('.prs-editor-host:focus-within { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }');
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Page ↔ canvas bridge: editing/dirty flags, Ctrl+S in canvas, Enter → Code   */
/* -------------------------------------------------------------------------- */

describe('T4.7a page ↔ canvas bridge (T4.7b contract): editing/dirty, Ctrl+S flushEditing, Enter opens «Код»', () => {
  it('the page registers its observer feature first; surface.setEditing/setCanvasDirty drive M10 status + workbench flags; Ctrl+S calls flushEditing', async () => {
    const h = makeHarness(makeHost());
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      expect(h.prsExtensions.canvasFeatures[0]?.id).toBe('page-canvas-bridge');
      const feature = h.prsExtensions.canvasFeatures.find((item) => item.id === 'page-canvas-bridge');
      expect(feature).toBeTruthy();

      let editing = false;
      let dirty = false;
      let setEditingCalls = 0;
      let setDirtyCalls = 0;
      let flushCalls = 0;
      const surface = {
        isEditing: () => editing,
        setEditing: (value: boolean) => {
          editing = value === true;
          setEditingCalls += 1;
        },
        isDirty: () => dirty,
        setCanvasDirty: (value: boolean) => {
          dirty = value === true;
          setDirtyCalls += 1;
        },
        flushEditing: async () => {
          flushCalls += 1;
        },
      };
      const dispose = feature!.install(surface) as () => void;
      await h.flush();

      // dblclick → contenteditable: canvas-text calls surface.setEditing(true).
      surface.setEditing(true);
      await h.flush();
      expect(setEditingCalls).toBe(1);
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Правка в канве…');
      expect((h.canvas().props['workbench'] as { getState(): Record<string, unknown> }).getState()['editing']).toBe(true);

      // Typing → surface.setCanvasDirty(true) → «Не сохранено», workbench dirty.
      surface.setCanvasDirty(true);
      await h.flush();
      expect(setDirtyCalls).toBe(1);
      surface.setEditing(false);
      await h.flush();
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Не сохранено');
      expect((h.canvas().props['workbench'] as { getState(): Record<string, unknown> }).getState()['dirty']).toBe(true);
      surface.setCanvasDirty(false);
      await h.flush();
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Сохранено');

      // Ctrl+S inside the canvas → preventDefault + surface.flushEditing() (page owns the shortcut).
      const ev = await h.dispatchWindow('keydown', {
        key: 's',
        ctrlKey: true,
        target: { classList: { contains: (name: string) => name === 'prs-shadow-host' } },
      });
      await h.flush();
      expect(ev.defaultPrevented).toBe(true);
      expect(flushCalls).toBe(1);

      // Ctrl+S outside the canvas is NOT hijacked (CodeMirror handles its own Mod-s).
      const outside = await h.dispatchWindow('keydown', { key: 's', ctrlKey: true, target: { classList: { contains: () => false } } });
      await h.flush();
      expect(outside.defaultPrevented).toBe(false);
      expect(flushCalls).toBe(1);

      dispose();
      await h.flush();
      expect(vtext(h.findByClass('prs-save-status')[0])).toBe('Сохранено');
    } finally {
      h.unmount();
    }
  });

  it('Enter on the selected canvas element opens «Код» + reveal; Enter inside editing/CodeMirror is ignored', async () => {
    const h = makeHarness(makeHost());
    try {
      await h.flush();
      await h.selectDeck();
      await h.flush();
      await h.clickCanvasElement(ELEMENT_TITLE.id);
      expect(h.byId('prs-tab-slides')?.props['aria-selected']).toBe('true');

      // Enter while the canvas has focus and the selection is non-empty → explicit «Показать в коде».
      const ev = await h.dispatchWindow('keydown', { key: 'Enter', target: { tagName: 'BODY' } });
      await h.flush();
      expect(ev.defaultPrevented).toBe(true);
      expect(h.byId('prs-tab-code')?.props['aria-selected']).toBe('true');
      const pane = h.editorPane();
      expect(pane?.props['reveal']).toMatchObject({ start: ELEMENT_TITLE.sourceRange.start, end: ELEMENT_TITLE.sourceRange.end });
      expect(h.canvas().props['focusedId']).toBe(ELEMENT_TITLE.id);

      // Enter inside the CodeMirror contenteditable is left alone.
      await h.click(h.byId('prs-tab-slides') as VNode);
      await h.flush();
      const before = (pane?.props['reveal'] as { seq?: number } | undefined)?.seq ?? 0;
      const inEditor = await h.dispatchWindow('keydown', { key: 'Enter', target: { tagName: 'DIV', isContentEditable: true } });
      await h.flush();
      expect(inEditor.defaultPrevented).toBe(false);
      expect((h.editorPane()?.props['reveal'] as { seq?: number } | undefined)?.seq ?? 0).toBe(before);
    } finally {
      h.unmount();
    }
  });
});
