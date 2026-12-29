/**
 * T4.4 — structural + VM behaviour tests of the `free-box` canvas feature.
 *
 * The real plain-JS fragments (`src/client/free-box/geometry.js` + `index.js`)
 * are concatenated and evaluated in `node:vm` with a tiny fake DOM, a fake
 * `surface` that follows the T4.1 README contract and a fake window/timer pair.
 * No browser, no host, no CodeMirror.
 *
 * Covered (T4.4 acceptance criterion 5 + gestures §5–§7):
 *   - registration: `prsExtensions.canvasFeatures` gets `{ id: 'free-box', install }`,
 *     `extraDict` gets the ru/en keys, the feature uses `overlayEl`, `getScale`,
 *     `boxes`, `claimClick`, `select`, `applyOps` with `setBox`/`setLocked`, `t`;
 *     no `fetch`/`prsExecuteCommand`/history calls/literal colours/forbidden tokens;
 *   - inactivity: non-free layout and busy/readOnly/pending/editing at install →
 *     no listeners, no nodes, no timer; non-free never shows anything;
 *   - selection: exactly one top-level addressable element → frame + 8 handles;
 *     multi-selection, nested `data-id`, orphaned nested elements and unknown
 *     ids → no handles; DOM-measured fallback when `boxes[id]` is missing;
 *     the bar + «Вернуть в поток» only for a locked single selection;
 *   - move: 4 CSS px threshold (no request and no selection change before it),
 *     optimistic transform for in-flow elements / inline left+top for locked
 *     ones, guides, one `setBox` per gesture on pointerup (never on move),
 *     `claimClick`, history label, E409-style failure restores the element;
 *     Escape and pointercancel cancel without a request;
 *   - resize: pointerdown on a handle does not start a move, one `setBox` with
 *     the resolved box, fixed opposite corner, inline preview, cancel restores;
 *   - unlock: one `setLocked {locked:false}`, button disabled while the request
 *     is in flight, error restores the bar;
 *   - editing/pending/busy hide handles + bar and block/cancel gestures; after
 *     editing ends the handles come back from the current selection;
 *   - dispose removes listeners/nodes/timer (and is idempotent).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from './helpers';

const FREE_BOX_DIR = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'free-box');
const GEOMETRY_SOURCE = readFileSync(join(FREE_BOX_DIR, 'geometry.js'), 'utf8');
const INDEX_SOURCE = readFileSync(join(FREE_BOX_DIR, 'index.js'), 'utf8');

interface FeatureExports {
  prsInstallFreeBox: (surface: unknown) => () => void;
  PRS_FREE_BOX_FEATURE: string;
}

interface ExtraDict {
  ru: Record<string, string>;
  en: Record<string, string>;
}

interface Extensions {
  canvasFeatures: Array<{ id: string; install: (surface: unknown) => () => void }>;
  extraDict: ExtraDict;
}

function loadFeature(): { extensions: Extensions; exports: FeatureExports } {
  const extensions: Extensions = { canvasFeatures: [], extraDict: { ru: {}, en: {} } };
  const sandbox: Record<string, unknown> = { prsExtensions: extensions };
  const exportLine =
    'globalThis.__prsFreeBoxTest = { prsInstallFreeBox: prsInstallFreeBox, PRS_FREE_BOX_FEATURE: PRS_FREE_BOX_FEATURE };';
  runInNewContext(`${GEOMETRY_SOURCE}\n${INDEX_SOURCE}\n${exportLine}\n`, sandbox);
  return { extensions, exports: sandbox['__prsFreeBoxTest'] as FeatureExports };
}

const loaded = loadFeature();

/* -------------------------------------------------------------------------- */
/* Fake DOM / window                                                           */
/* -------------------------------------------------------------------------- */

interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface FakeEvent {
  type: string;
  target: FakeElement | null;
  button: number;
  isPrimary: boolean;
  pointerId: number;
  clientX: number;
  clientY: number;
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  prevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

type FakeListener = (event: FakeEvent) => void;

interface ListenerRecord {
  type: string;
  fn: FakeListener;
  options: unknown;
}

class FakeElement {
  readonly tagName: string;
  readonly nodeType = 1;
  readonly ownerDocument: FakeDocument;
  parentElement: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, string> = {};
  textContent = '';
  className = '';
  type = '';
  disabled = false;
  bounds: Rect | null = null;
  capturedPointerId: number | null = null;
  listeners: ListenerRecord[] = [];

  constructor(doc: FakeDocument, tag: string) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
  }

  getAttribute(name: string): string | null {
    const value = this.attributes.get(name);
    return value === undefined ? null : value;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value));
    if (name === 'style') this.applyStyle(String(value));
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'style') this.clearStyle();
  }

  /** Minimal DOMTokenList over `className` (slide nodes get `prs-free-outside`, T4.7b m7). */
  get classList(): { add(name: string): void; remove(name: string): void; toggle(name: string, force?: boolean): boolean; contains(name: string): boolean } {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- the returned DOMTokenList facade closes over the fake element
    const self = this;
    const tokens = (): string[] => self.className.split(/\s+/).filter((item) => item !== '');
    return {
      add(name: string): void {
        const list = tokens();
        if (list.indexOf(name) === -1) list.push(name);
        self.className = list.join(' ');
      },
      remove(name: string): void {
        self.className = tokens().filter((item) => item !== name).join(' ');
      },
      toggle(name: string, force?: boolean): boolean {
        const on = force === undefined ? tokens().indexOf(name) === -1 : force === true;
        if (on) this.add(name);
        else this.remove(name);
        return on;
      },
      contains(name: string): boolean {
        return tokens().indexOf(name) !== -1;
      },
    };
  }

  private clearStyle(): void {
    for (const key of Object.keys(this.style)) delete this.style[key];
  }

  private applyStyle(text: string): void {
    this.clearStyle();
    for (const part of text.split(';')) {
      const colon = part.indexOf(':');
      if (colon <= 0) continue;
      const prop = part.slice(0, colon).trim();
      const value = part.slice(colon + 1).trim();
      if (prop !== '' && value !== '') this.style[prop] = value;
    }
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement !== null) child.parentElement.removeChild(child);
    this.children.push(child);
    child.parentElement = this;
    return child;
  }

  removeChild(child: FakeElement): FakeElement {
    const index = this.children.indexOf(child);
    if (index === -1) throw new Error('FakeElement.removeChild: not a child');
    this.children.splice(index, 1);
    child.parentElement = null;
    return child;
  }

  addEventListener(type: string, fn: FakeListener, options?: unknown): void {
    this.listeners.push({ type: type, fn: fn, options: options });
  }

  removeEventListener(type: string, fn: FakeListener, options?: unknown): void {
    this.listeners = this.listeners.filter((rec) => !(rec.type === type && rec.fn === fn && rec.options === options));
  }

  listenerCount(type?: string): number {
    return type === undefined ? this.listeners.length : this.listeners.filter((rec) => rec.type === type).length;
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector !== '[data-id]') return [];
    const out: FakeElement[] = [];
    const walk = (node: FakeElement): void => {
      for (const child of node.children) {
        if (child.getAttribute('data-id') !== null) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  getBoundingClientRect(): Rect {
    return this.bounds === null ? { left: 0, top: 0, width: 0, height: 0 } : { ...this.bounds };
  }

  setPointerCapture(pointerId: number): void {
    this.capturedPointerId = pointerId;
  }

  releasePointerCapture(pointerId: number): void {
    if (this.capturedPointerId === pointerId) this.capturedPointerId = null;
  }
}

class FakeWindow {
  listeners: ListenerRecord[] = [];
  readonly intervals = new Map<number, () => void>();
  readonly timeouts = new Map<number, () => void>();
  selectionCleared = 0;
  private nextId = 1;

  addEventListener(type: string, fn: FakeListener, options?: unknown): void {
    this.listeners.push({ type: type, fn: fn, options: options });
  }

  removeEventListener(type: string, fn: FakeListener, options?: unknown): void {
    this.listeners = this.listeners.filter((rec) => !(rec.type === type && rec.fn === fn && rec.options === options));
  }

  listenerCount(type?: string): number {
    return type === undefined ? this.listeners.length : this.listeners.filter((rec) => rec.type === type).length;
  }

  setInterval(fn: () => void): number {
    const id = this.nextId++;
    this.intervals.set(id, fn);
    return id;
  }

  clearInterval(id: number): void {
    this.intervals.delete(id);
  }

  setTimeout(fn: () => void): number {
    const id = this.nextId++;
    this.timeouts.set(id, fn);
    return id;
  }

  clearTimeout(id: number): void {
    this.timeouts.delete(id);
  }

  tickIntervals(): void {
    for (const fn of [...this.intervals.values()]) fn();
  }

  flushTimeouts(): void {
    const pending = [...this.timeouts.values()];
    this.timeouts.clear();
    for (const fn of pending) fn();
  }

  getSelection(): { removeAllRanges(): void } {
    return {
      removeAllRanges: (): void => {
        this.selectionCleared += 1;
      },
    };
  }
}

class FakeDocument {
  readonly defaultView: FakeWindow;
  constructor(win: FakeWindow) {
    this.defaultView = win;
  }
  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
}

/* -------------------------------------------------------------------------- */
/* Harness: fake slide DOM (15-free-like card/badge structure) + fake surface   */
/* -------------------------------------------------------------------------- */

/** Default canvas scale for the pre-existing tests; T4.6 misc parametrizes 0.25 / 2 via `makeHarness({ scale })`. */
const DEFAULT_SCALE = 0.5;

interface HarnessBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface HarnessElement {
  id: string;
  kind: string;
  tag: string;
  locked: boolean;
  sourceRange: { start: number; end: number };
}

interface HarnessState {
  layout: string;
  layoutInfo: { id: string } | null;
  busy: boolean;
  readOnly: boolean;
  pending: boolean;
  editing: boolean;
  selected: string[];
  elements: HarnessElement[];
  boxes: Record<string, HarnessBox>;
  source: string;
  hash: string;
  lint?: { issues: Array<{ rule: string; elementId?: string; message?: string }> } | null;
}

interface ApplyCall {
  ops: unknown[];
  opts: unknown;
}

interface Harness {
  state: HarnessState;
  scale: number;
  win: FakeWindow;
  doc: FakeDocument;
  slideEl: FakeElement;
  overlayEl: FakeElement;
  el: Record<string, FakeElement>;
  calls: {
    applyOps: ApplyCall[];
    claimClick: number;
    select: Array<{ id: string | null; additive: boolean }>;
  };
  applyHandler: ((ops: unknown[], opts: unknown) => unknown) | null;
  install(): () => void;
  tick(): void;
  flushTimeouts(): void;
  flush(): Promise<void>;
    dispatch(
      target: FakeElement,
      type: string,
      init?: Partial<Pick<FakeEvent, 'button' | 'isPrimary' | 'pointerId' | 'clientX' | 'clientY' | 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>>,
    ): FakeEvent;
  pointerDown(target: FakeElement, clientX: number, clientY: number): FakeEvent;
  pointerMove(clientX: number, clientY: number): FakeEvent;
  pointerUp(clientX: number, clientY: number): FakeEvent;
  pointerCancel(clientX: number, clientY: number): FakeEvent;
  click(target: FakeElement): FakeEvent;
  key(key: string): void;
  handle(dir: string): FakeElement;
  bar(): FakeElement;
  unlock(): FakeElement;
  hint(): FakeElement;
  frame(): FakeElement;
  guideV(): FakeElement;
  guideH(): FakeElement;
  visible(node: FakeElement): boolean;
  deferredApply(): { resolve(value: unknown): void };
  t(key: string): string;
}

interface HarnessOptions {
  scale?: number;
  layout?: string;
  layoutInfo?: { id: string } | null;
  busy?: boolean;
  readOnly?: boolean;
  pending?: boolean;
  editing?: boolean;
  selected?: string[];
  boxes?: Record<string, HarnessBox>;
  lint?: HarnessState['lint'];
}

const DEFAULT_BOXES: Record<string, HarnessBox> = {
  title: { left: 96, top: 64, width: 600, height: 80 },
  link: { left: 110, top: 70, width: 100, height: 20 },
  card: { left: 100, top: 200, width: 500, height: 300 },
  h3: { left: 120, top: 220, width: 200, height: 40 },
  paragraph: { left: 120, top: 280, width: 300, height: 40 },
  badge: { left: 500, top: 500, width: 200, height: 60 },
  orphan: { left: 130, top: 900, width: 100, height: 30 },
};

function makeHarness(options: HarnessOptions = {}): Harness {
  const scale = typeof options.scale === 'number' && options.scale > 0 ? options.scale : DEFAULT_SCALE;
  const slideRect: Rect = { left: 100, top: 50, width: 1920 * scale, height: 1080 * scale };
  /** Canvas box → viewport rect at this harness's scale (getScale() returns the same value). */
  function viewportRect(box: HarnessBox): Rect {
    return {
      left: slideRect.left + box.left * scale,
      top: slideRect.top + box.top * scale,
      width: box.width * scale,
      height: box.height * scale,
    };
  }
  const win = new FakeWindow();
  const doc = new FakeDocument(win);
  const slideEl = doc.createElement('div');
  slideEl.className = 'prs-slide';
  slideEl.bounds = { ...slideRect };
  const overlayEl = doc.createElement('div');
  overlayEl.className = 'prs-canvas-overlay';

  const add = (parent: FakeElement, tag: string, attrs: Record<string, string>, box: HarnessBox | null): FakeElement => {
    const el = doc.createElement(tag);
    for (const [name, value] of Object.entries(attrs)) el.setAttribute(name, value);
    if (box !== null) el.bounds = viewportRect(box);
    parent.appendChild(el);
    return el;
  };

  const title = add(slideEl, 'h2', { 'data-id': 'title' }, DEFAULT_BOXES['title'] ?? null);
  const link = add(title, 'a', { 'data-id': 'link', href: '#target' }, DEFAULT_BOXES['link'] ?? null);
  link.textContent = 'link';
  add(title, 'span', { contenteditable: 'true' }, null);
  const card = add(slideEl, 'div', { 'data-id': 'card', class: 'panel' }, DEFAULT_BOXES['card'] ?? null);
  const h3 = add(card, 'h3', { 'data-id': 'h3' }, DEFAULT_BOXES['h3'] ?? null);
  h3.textContent = 'Notation';
  const paragraph = add(card, 'p', { 'data-id': 'paragraph' }, DEFAULT_BOXES['paragraph'] ?? null);
  paragraph.textContent = 'Body copy';
  const badge = add(
    slideEl,
    'div',
    { 'data-id': 'badge', 'data-locked': 'true', style: 'left: 500px; top: 500px; width: 200px; height: 60px' },
    DEFAULT_BOXES['badge'] ?? null,
  );
  badge.textContent = 'Invariant first';
  const flow = add(slideEl, 'p', { 'data-id': 'flow' }, { left: 130, top: 150, width: 410, height: 70 });
  flow.textContent = 'In-flow element (no boxes entry)';
  const plain = add(slideEl, 'div', {}, null);
  const orphan = add(plain, 'span', { 'data-id': 'orphan' }, DEFAULT_BOXES['orphan'] ?? null);

  const elements: HarnessElement[] = [
    { id: 'title', kind: 'heading', tag: 'h2', locked: false, sourceRange: { start: 0, end: 100 } },
    { id: 'link', kind: 'text', tag: 'a', locked: false, sourceRange: { start: 10, end: 30 } },
    { id: 'card', kind: 'text', tag: 'div', locked: false, sourceRange: { start: 110, end: 400 } },
    { id: 'h3', kind: 'heading', tag: 'h3', locked: false, sourceRange: { start: 120, end: 160 } },
    { id: 'paragraph', kind: 'text', tag: 'p', locked: false, sourceRange: { start: 170, end: 260 } },
    { id: 'badge', kind: 'text', tag: 'div', locked: true, sourceRange: { start: 410, end: 480 } },
    { id: 'flow', kind: 'text', tag: 'p', locked: false, sourceRange: { start: 490, end: 560 } },
    { id: 'orphan', kind: 'text', tag: 'span', locked: false, sourceRange: { start: 580, end: 620 } },
  ];

  const state: HarnessState = {
    layout: options.layout ?? 'free',
    layoutInfo: options.layoutInfo === undefined ? { id: options.layout ?? 'free' } : options.layoutInfo,
    busy: options.busy ?? false,
    readOnly: options.readOnly ?? false,
    pending: options.pending ?? false,
    editing: options.editing ?? false,
    selected: Array.isArray(options.selected) ? options.selected.slice() : [],
    elements: elements,
    boxes: options.boxes ? { ...options.boxes } : { ...DEFAULT_BOXES },
    source: '<p data-id="title">…</p>',
    hash: 'hash-1',
    lint: options.lint ?? null,
  };

  const calls: Harness['calls'] = { applyOps: [], claimClick: 0, select: [] };

  function defaultApply(ops: unknown[]): unknown {
    for (const raw of ops) {
      if (!raw || typeof raw !== 'object') continue;
      const op = raw as { op?: string; elementId?: string; box?: HarnessBox; locked?: boolean };
      if (op.op === 'setBox' && typeof op.elementId === 'string' && op.box) {
        state.boxes[op.elementId] = { left: op.box.left, top: op.box.top, width: op.box.width, height: op.box.height };
        const el = elements.find((item) => item.id === op.elementId);
        if (el) el.locked = true;
      }
      if (op.op === 'setLocked' && typeof op.elementId === 'string' && op.locked === false) {
        const el = elements.find((item) => item.id === op.elementId);
        if (el) el.locked = false;
      }
    }
    return { ok: true, changed: true };
  }

  const harness: Harness = {
    state: state,
    scale: scale,
    win: win,
    doc: doc,
    slideEl: slideEl,
    overlayEl: overlayEl,
    el: { title, link, card, h3, paragraph, badge, flow, plain, orphan },
    calls: calls,
    applyHandler: null,
    install(): () => void {
      // Feature installed by the registry entry (as ShadowSlide does).
      const feature = loaded.extensions.canvasFeatures[0];
      if (!feature) throw new Error('free-box feature is not registered');
      return feature.install(makeSurface());
    },
    tick(): void {
      win.tickIntervals();
    },
    flushTimeouts(): void {
      win.flushTimeouts();
    },
    async flush(): Promise<void> {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    },
    dispatch(target: FakeElement, type: string, init: Partial<Pick<FakeEvent, 'button' | 'isPrimary' | 'pointerId' | 'clientX' | 'clientY' | 'key' | 'shiftKey' | 'altKey' | 'ctrlKey' | 'metaKey'>> = {}): FakeEvent {
      const event: FakeEvent = {
        type: type,
        target: target,
        button: init.button ?? 0,
        isPrimary: init.isPrimary ?? true,
        pointerId: init.pointerId ?? 1,
        clientX: init.clientX ?? 0,
        clientY: init.clientY ?? 0,
        key: init.key ?? '',
        shiftKey: init.shiftKey ?? false,
        altKey: init.altKey ?? false,
        ctrlKey: init.ctrlKey ?? false,
        metaKey: init.metaKey ?? false,
        prevented: false,
        stopped: false,
        preventDefault(): void {
          event.prevented = true;
        },
        stopPropagation(): void {
          event.stopped = true;
        },
      };
      const path: FakeElement[] = [];
      let node: FakeElement | null = target;
      while (node !== null) {
        path.push(node);
        node = node.parentElement;
      }
      for (const item of path) {
        for (const rec of [...item.listeners]) {
          if (rec.type === type) rec.fn(event);
        }
        if (event.stopped) break;
      }
      if (!event.stopped) {
        for (const rec of [...win.listeners]) {
          if (rec.type === type) rec.fn(event);
        }
      }
      return event;
    },
    pointerDown(target: FakeElement, clientX: number, clientY: number): FakeEvent {
      return harness.dispatch(target, 'pointerdown', { clientX: clientX, clientY: clientY });
    },
    pointerMove(clientX: number, clientY: number): FakeEvent {
      return harness.dispatch(slideEl, 'pointermove', { clientX: clientX, clientY: clientY });
    },
    pointerUp(clientX: number, clientY: number): FakeEvent {
      return harness.dispatch(slideEl, 'pointerup', { clientX: clientX, clientY: clientY });
    },
    pointerCancel(clientX: number, clientY: number): FakeEvent {
      return harness.dispatch(slideEl, 'pointercancel', { clientX: clientX, clientY: clientY });
    },
    click(target: FakeElement): FakeEvent {
      return harness.dispatch(target, 'click');
    },
    key(key: string): void {
      const event: FakeEvent = {
        type: 'keydown',
        target: null,
        button: 0,
        isPrimary: true,
        pointerId: 0,
        clientX: 0,
        clientY: 0,
        key: key,
        shiftKey: false,
        altKey: false,
        ctrlKey: false,
        metaKey: false,
        prevented: false,
        stopped: false,
        preventDefault(): void {
          event.prevented = true;
        },
        stopPropagation(): void {
          event.stopped = true;
        },
      };
      for (const rec of [...win.listeners]) {
        if (rec.type === 'keydown') rec.fn(event);
      }
    },
    handle(dir: string): FakeElement {
      const found = overlayEl.children.find((node) => node.getAttribute('data-prs-free-handle') === dir);
      if (!found) throw new Error(`handle ${dir} is not in the overlay`);
      return found;
    },
    bar(): FakeElement {
      const found = overlayEl.children.find((node) => node.getAttribute('data-prs-free') === 'bar');
      if (!found) throw new Error('bar is not in the overlay');
      return found;
    },
    unlock(): FakeElement {
      const found = overlayEl.children
        .flatMap((node) => node.children)
        .find((node) => node.getAttribute('data-prs-free') === 'unlock');
      if (!found) throw new Error('unlock button is not in the overlay');
      return found;
    },
    hint(): FakeElement {
      const found = overlayEl.children.find((node) => node.getAttribute('data-prs-free') === 'hint');
      if (!found) throw new Error('hint is not in the overlay');
      return found;
    },
    frame(): FakeElement {
      const found = overlayEl.children.find((node) => node.getAttribute('data-prs-free') === 'frame');
      if (!found) throw new Error('frame is not in the overlay');
      return found;
    },
    guideV(): FakeElement {
      const found = overlayEl.children.find((node) => node.getAttribute('data-prs-free') === 'guide-v');
      if (!found) throw new Error('vertical guide is not in the overlay');
      return found;
    },
    guideH(): FakeElement {
      const found = overlayEl.children.find((node) => node.getAttribute('data-prs-free') === 'guide-h');
      if (!found) throw new Error('horizontal guide is not in the overlay');
      return found;
    },
    visible(node: FakeElement): boolean {
      return node.style['display'] !== 'none';
    },
    deferredApply(): { resolve(value: unknown): void } {
      let resolveFn: (value: unknown) => void = () => {};
      harness.applyHandler = () =>
        new Promise((resolve) => {
          resolveFn = resolve;
        });
      return {
        resolve(value: unknown): void {
          resolveFn(value);
        },
      };
    },
    t(key: string): string {
      return loaded.extensions.extraDict.ru[key] ?? key;
    },
  };

  function makeSurface(): Record<string, unknown> {
    return {
      shadowRoot: { ownerDocument: doc },
      slideEl: slideEl,
      overlayEl: overlayEl,
      getScale(): number {
        return scale;
      },
      getState(): Record<string, unknown> {
        return {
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
          lint: state.lint ?? null,
        };
      },
      applyOps(ops: unknown[], opts?: unknown): Promise<unknown> {
        calls.applyOps.push({ ops, opts });
        // Mirror the workbench: `pending` is true for the whole request (surface.getState()).
        state.pending = true;
        win.tickIntervals();
        const handler = harness.applyHandler;
        const promise = Promise.resolve(handler ? handler(ops, opts) : defaultApply(ops));
        return promise.finally(() => {
          state.pending = false;
          win.tickIntervals();
        });
      },
      claimClick(): void {
        calls.claimClick += 1;
      },
      select(id: string | null, additive?: boolean): void {
        calls.select.push({ id: id, additive: additive === true });
        if (id === null) state.selected = [];
        else if (additive === true) state.selected = state.selected.includes(id) ? state.selected.filter((item) => item !== id) : state.selected.concat([id]);
        else state.selected = [id];
      },
      t(key: string, arg?: unknown): string {
        const template = loaded.extensions.extraDict.ru[key] ?? key;
        return arg === undefined ? template : template.replace('{0}', String(arg));
      },
      notify(): void {
        /* notices belong to the workbench/page; the feature never calls this */
      },
    };
  }

  return harness;
}

/* -------------------------------------------------------------------------- */
/* Registration + static structure                                             */
/* -------------------------------------------------------------------------- */

describe('free-box feature: registration and static contract (T4.4)', () => {
  it('registers { id: "free-box", install } in prsExtensions.canvasFeatures and adds ru/en extraDict keys', () => {
    expect(loaded.extensions.canvasFeatures).toHaveLength(1);
    const feature = loaded.extensions.canvasFeatures[0];
    expect(feature?.id).toBe('free-box');
    expect(feature?.install).toBe(loaded.exports.prsInstallFreeBox);
    expect(loaded.exports.PRS_FREE_BOX_FEATURE).toBe('free-box');

    const ru = loaded.extensions.extraDict.ru;
    const en = loaded.extensions.extraDict.en;
    expect(ru['freeHint']).toBe('Свободный слайд: перетаскивайте элемент; ручки — размер');
    expect(ru['freeUnlock']).toBe('Вернуть в поток');
    expect(ru['freeMoveLabel']).toBe('Перемещение элемента');
    expect(ru['freeResizeLabel']).toBe('Изменение размера');
    expect(en['freeHint']).toContain('Free slide');
    expect(en['freeUnlock']).toBe('Return to flow');
    for (const key of ['freeHandleNw', 'freeHandleN', 'freeHandleNe', 'freeHandleE', 'freeHandleSe', 'freeHandleS', 'freeHandleSw', 'freeHandleW']) {
      expect(typeof ru[key], `ru ${key}`).toBe('string');
      expect(typeof en[key], `en ${key}`).toBe('string');
    }
  });

  it('uses only the T4.1 seam: overlayEl/getScale/boxes/claimClick/select/applyOps setBox/setLocked/t; no network, no history calls, no literal colours', () => {
    for (const token of [
      'prsExtensions.canvasFeatures.push',
      "id: PRS_FREE_BOX_FEATURE",
      'overlayEl',
      'getScale',
      'boxes',
      'claimClick',
      'applyOps',
      "'setBox'",
      "'setLocked'",
      'claimClick',
      'surface.t',
      'pointerdown',
      'pointermove',
      'pointerup',
      'pointercancel',
      'keydown',
      'Escape',
      'prs-free-handle',
      'prs-free-guide-v',
      'prs-free-guide-h',
      'prs-free-bar',
      'prs-free-hint',
      'setPointerCapture',
      'releasePointerCapture',
      'removeEventListener',
      'clearInterval',
      'prsFreeResolveBox',
    ]) {
      expect(INDEX_SOURCE, `index.js contains ${token}`).toContain(token);
    }
    for (const banned of [
      'fetch(',
      'XMLHttpRequest',
      'prsExecuteCommand',
      'prs_slide_patch',
      'prs_slide_preview',
      'history.record',
      'history.reset',
      'eval(',
      'new Function',
      'document.body',
      'iframe',
      'http://',
      'https://',
      '@deepseek-ai/',
    ]) {
      expect(INDEX_SOURCE, `index.js must not contain ${banned}`).not.toContain(banned);
    }
    // No literal colours in the feature sources (T4.1 owns the overlay palette).
    for (const source of [GEOMETRY_SOURCE, INDEX_SOURCE]) {
      expect(Array.from(source.matchAll(/#[0-9a-fA-F]{3,8}\b/g), (m) => m[0])).toEqual([]);
      expect(Array.from(source.matchAll(/\brgba?\(/g), (m) => m[0])).toEqual([]);
      expect(Array.from(source.matchAll(/\bhsla?\(/g), (m) => m[0])).toEqual([]);
    }
    // The colours that exist are T4.1 classes / currentColor / inherit only.
    expect(INDEX_SOURCE).toContain('currentColor');
    expect(INDEX_SOURCE).not.toContain('--dsw-alias-label-on-color');
  });
});

/* -------------------------------------------------------------------------- */
/* Inactive installs                                                           */
/* -------------------------------------------------------------------------- */

describe('free-box: install is passive outside an active free slide', () => {
  it('non-free layout → no listeners, no overlay nodes, no timer; dispose is a no-op', () => {
    const h = makeHarness({ layout: 'bullets', layoutInfo: { id: 'bullets' } });
    const dispose = h.install();
    expect(h.overlayEl.children).toHaveLength(0);
    expect(h.slideEl.listenerCount()).toBe(0);
    expect(h.overlayEl.listenerCount()).toBe(0);
    expect(h.win.listenerCount()).toBe(0);
    expect(h.win.intervals.size).toBe(0);
    expect(h.state.selected).toEqual([]);
    dispose();
    dispose();
    expect(h.overlayEl.children).toHaveLength(0);

    // A pointerdown/drag in a non-free slide does nothing (T4.3 owns non-free DnD).
    h.state.selected = ['title'];
    h.pointerDown(h.el['title'] as FakeElement, 10, 10);
    h.pointerMove(60, 60);
    h.pointerUp(60, 60);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.select).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
  });

  it('layoutInfo.id === "free" is accepted even when the layout string is empty', () => {
    const h = makeHarness({ layout: '', layoutInfo: { id: 'free' } });
    h.install();
    expect(h.overlayEl.children.length).toBeGreaterThan(0);
    expect(h.visible(h.hint())).toBe(true);
  });

  it('at install: busy / readOnly / pending / editing → no listeners, no nodes, no timer', () => {
    for (const flags of [{ busy: true }, { readOnly: true }, { pending: true }, { editing: true }]) {
      const h = makeHarness({ ...flags, selected: ['badge'] });
      const dispose = h.install();
      expect(h.overlayEl.children, JSON.stringify(flags)).toHaveLength(0);
      expect(h.slideEl.listenerCount(), JSON.stringify(flags)).toBe(0);
      expect(h.overlayEl.listenerCount(), JSON.stringify(flags)).toBe(0);
      expect(h.win.listenerCount(), JSON.stringify(flags)).toBe(0);
      expect(h.win.intervals.size, JSON.stringify(flags)).toBe(0);
      h.pointerDown(h.el['badge'] as FakeElement, 10, 10);
      h.pointerMove(40, 40);
      h.pointerUp(40, 40);
      expect(h.calls.applyOps).toHaveLength(0);
      dispose();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Handles, frame, hint, bar                                                   */
/* -------------------------------------------------------------------------- */

describe('free-box: selection frame, 8 handles and the bar', () => {
  it('builds 8 labelled handles, guides, frame, hint and bar; nothing selected → only the hint is visible', () => {
    const h = makeHarness();
    h.install();
    const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
    expect(h.overlayEl.children.map((node) => node.getAttribute('data-prs-free'))).toEqual([
      'guide-v',
      'guide-h',
      'frame',
      'handle',
      'handle',
      'handle',
      'handle',
      'handle',
      'handle',
      'handle',
      'handle',
      'bar',
      'hint',
    ]);
    for (const dir of handles) {
      const handle = h.handle(dir);
      expect(handle.className).toBe(`prs-free-handle prs-free-handle-${dir}`);
      expect(handle.getAttribute('role')).toBe('button');
      expect(handle.getAttribute('tabindex')).toBe('0');
      expect(handle.getAttribute('aria-hidden')).toBeNull();
      expect(handle.getAttribute('aria-label')).toBeTruthy();
      expect(handle.getAttribute('title')).toBeTruthy();
      // T4.7b M5: at scale 0.5 the transparent HIT area is 24 screen px (48 canvas px),
      // the visible dot 14 screen px (28 canvas px) with a 2-screen-px ring (4 canvas px).
      expect(handle.style['width']).toBe('48px');
      expect(handle.style['height']).toBe('48px');
      expect(handle.style['margin']).toBe('-24px 0 0 -24px');
      const dot = handle.children[0];
      expect(dot?.className).toBe('prs-free-handle-dot');
      expect(dot?.style['width']).toBe('28px');
      expect(dot?.style['height']).toBe('28px');
      expect(dot?.style['borderWidth']).toBe('4px');
      expect(dot?.getAttribute('aria-hidden')).toBe('true');
      expect(h.visible(handle)).toBe(false);
    }
    expect(h.handle('nw').getAttribute('aria-label')).toBe('Изменить размер: левый верхний угол');
    expect(h.handle('se').getAttribute('aria-label')).toBe('Изменить размер: правый нижний угол');

    expect(h.visible(h.hint())).toBe(true);
    expect(h.hint().textContent).toBe('Свободный слайд: перетаскивайте элемент; ручки — размер');
    expect(h.visible(h.frame())).toBe(false);
    expect(h.visible(h.bar())).toBe(false);
    expect(h.visible(h.guideV())).toBe(false);
    expect(h.visible(h.guideH())).toBe(false);

    // T4.7b M11: the interactive layer is not aria-hidden; decorative nodes are.
    expect(h.frame().getAttribute('aria-hidden')).toBeNull();
    expect(h.frame().getAttribute('role')).toBe('button');
    expect(h.frame().getAttribute('tabindex')).toBe('0');
    expect(h.frame().getAttribute('aria-label')).toBe('Перемещение элемента');
    expect(h.hint().getAttribute('aria-hidden')).toBe('true');
    expect(h.guideV().getAttribute('aria-hidden')).toBe('true');
    expect(h.guideH().getAttribute('aria-hidden')).toBe('true');
    expect(h.bar().getAttribute('aria-hidden')).toBeNull();
    // M6: screen-px typography on the bar/hint: 12/0.5 = 24 canvas px.
    expect(h.bar().style['fontSize']).toBe('24px');
    expect(h.hint().style['fontSize']).toBe('24px');

    const unlock = h.unlock();
    expect(unlock.tagName).toBe('BUTTON');
    expect(unlock.type).toBe('button');
    expect(unlock.textContent).toBe('Вернуть в поток');
    expect(unlock.getAttribute('data-prs-free')).toBe('unlock');
    expect(unlock.getAttribute('aria-hidden')).toBeNull();
    expect(unlock.parentElement?.getAttribute('aria-hidden')).toBeNull();
    expect(unlock.disabled).toBe(false);
    expect(h.win.intervals.size).toBe(1);
  });

  it('one selected top-level element → frame and handles at state.boxes, rounded, all 8 anchors correct; bar only when locked', () => {
    const h = makeHarness({ selected: ['title'] });
    h.install();
    h.tick();
    expect(h.visible(h.frame())).toBe(true);
    expect(h.frame().style['left']).toBe('96px');
    expect(h.frame().style['top']).toBe('64px');
    expect(h.frame().style['width']).toBe('600px');
    expect(h.frame().style['height']).toBe('80px');
    expect(h.frame().className).toBe('prs-free-frame prs-drag-ghost');
    for (const dir of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) expect(h.visible(h.handle(dir))).toBe(true);
    expect([h.handle('nw').style['left'], h.handle('nw').style['top']]).toEqual(['96px', '64px']);
    expect([h.handle('n').style['left'], h.handle('n').style['top']]).toEqual(['396px', '64px']);
    expect([h.handle('ne').style['left'], h.handle('ne').style['top']]).toEqual(['696px', '64px']);
    expect([h.handle('e').style['left'], h.handle('e').style['top']]).toEqual(['696px', '104px']);
    expect([h.handle('se').style['left'], h.handle('se').style['top']]).toEqual(['696px', '144px']);
    expect([h.handle('s').style['left'], h.handle('s').style['top']]).toEqual(['396px', '144px']);
    expect([h.handle('sw').style['left'], h.handle('sw').style['top']]).toEqual(['96px', '144px']);
    expect([h.handle('w').style['left'], h.handle('w').style['top']]).toEqual(['96px', '104px']);
    expect(h.visible(h.bar())).toBe(false);

    // Locked single selection: same frame/handles + the unlock bar.
    h.state.selected = ['badge'];
    h.tick();
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['500px', '500px', '200px', '60px']);
    expect(h.visible(h.bar())).toBe(true);
    expect(h.unlock().disabled).toBe(false);

    // Unlocked card selected: bar hidden again.
    h.state.selected = ['card'];
    h.tick();
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['100px', '200px', '500px', '300px']);
    expect(h.visible(h.bar())).toBe(false);
  });

  it('a click on a slide element triggers a fast selection refresh (after T4.1 updates selected)', () => {
    const h = makeHarness({ selected: [] });
    h.install();
    h.tick();
    expect(h.visible(h.frame())).toBe(false);
    // T4.1's click handler is not simulated here; emulate its result and the follow-up click event.
    h.state.selected = ['flow'];
    h.click(h.el['flow'] as FakeElement);
    expect(h.visible(h.frame())).toBe(false); // still waiting for the 0 ms follow-up
    h.flushTimeouts();
    expect(h.visible(h.frame())).toBe(true);
    // flow has no boxes entry → DOM fallback: (rect − slideRect) / scale.
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['130px', '150px', '410px', '70px']);
    expect([h.handle('se').style['left'], h.handle('se').style['top']]).toEqual(['540px', '220px']);
  });

  it('no handles for multi-selection, nested data-id, unknown ids or the orphan inside a non-addressable wrapper; hint stays', () => {
    const cases: Array<{ selected: string[]; why: string }> = [
      { selected: ['title', 'badge'], why: 'multi-selection' },
      { selected: ['h3'], why: 'nested data-id inside card' },
      { selected: ['paragraph'], why: 'nested data-id inside card' },
      { selected: ['ghost'], why: 'unknown id' },
      { selected: ['orphan'], why: 'data-id inside a top-level wrapper without data-id' },
    ];
    for (const item of cases) {
      const h = makeHarness({ selected: item.selected });
      h.install();
      h.tick();
      expect(h.visible(h.frame()), item.why).toBe(false);
      expect(h.visible(h.handle('se')), item.why).toBe(false);
      expect(h.visible(h.bar()), item.why).toBe(false);
      expect(h.visible(h.hint()), item.why).toBe(true);
      expect(h.visible(h.guideV()), item.why).toBe(false);
      // Selected nested/orphan elements are not draggable either (their top-level ancestor is moved instead — see below).
      h.pointerDown(item.selected[0] === 'h3' ? (h.el['h3'] as FakeElement) : (h.el['orphan'] as FakeElement), 10, 10);
      h.pointerMove(60, 60);
      h.pointerUp(60, 60);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Move gesture                                                                */
/* -------------------------------------------------------------------------- */

describe('free-box: move gesture (threshold, one setBox on pointerup, claimClick, preview, cancel)', () => {
  it('ignores movement below 4 CSS px; then selects the element and previews a snapped box; one setBox on pointerup; no request per move', async () => {
    const h = makeHarness();
    h.install();
    const title = h.el['title'] as FakeElement;
    h.pointerDown(title, 200, 100);
    // 1 px and 3 px (3-4-5): still a click, no selection, no claim, no style/overlay change.
    h.pointerMove(201, 100);
    h.pointerMove(203, 100);
    expect(h.calls.select).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.visible(h.frame())).toBe(false);
    expect(title.style['transform']).toBeUndefined();

    // +20 viewport px = +40 canvas px (scale 0.5); threshold crossed → select + transform preview.
    h.pointerMove(220, 100);
    expect(h.calls.select).toEqual([{ id: 'title', additive: false }]);
    expect(h.state.selected).toEqual(['title']);
    // start {96,64,600,80} + dx 40 → raw left 136 → grid 136; top 64 → 64.
    expect(title.style['transform']).toBe('translate(40px, 0px)');
    expect(title.style['left']).toBeUndefined(); // in-flow: transform, not left
    expect(title.style['width']).toBeUndefined();
    expect(title.style['height']).toBeUndefined();
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['136px', '64px', '600px', '80px']);
    expect(h.visible(h.handle('nw'))).toBe(true);
    expect(h.calls.applyOps).toHaveLength(0); // never per pointermove

    // +30 viewport px = +60 canvas px → raw 156 → grid 160 (156/8 = 19.5 → 20).
    h.pointerMove(230, 100);
    expect(title.style['transform']).toBe('translate(64px, 0px)');
    expect(h.frame().style['left']).toBe('160px');
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.win.selectionCleared).toBeGreaterThanOrEqual(1);

    // pointerup at the same position → exactly one setBox batch, one label, claimClick.
    h.pointerUp(230, 100);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'title', box: { left: 160, top: 64, width: 600, height: 80 } }]);
    expect(h.calls.applyOps[0]?.opts).toEqual({ label: 'Перемещение элемента' });
    expect(h.calls.claimClick).toBe(1);

    await h.flush();
    expect(h.state.boxes['title']).toEqual({ left: 160, top: 64, width: 600, height: 80 });
    // success: the old node is restored on the next tick (the host html would re-install the feature instead)
    expect(title.style['transform']).toBe('translate(64px, 0px)');
    h.flushTimeouts();
    expect(title.getAttribute('style')).toBeNull();
    expect(title.style['transform']).toBeUndefined();
    // after pointerup the gesture listeners are gone: another move is not a drag.
    h.pointerMove(260, 130);
    expect(title.style['transform']).toBeUndefined();
    expect(h.calls.applyOps).toHaveLength(1);
    // the state-driven overlay now sits on the new box.
    expect(h.frame().style['left']).toBe('160px');
  });

  it('draws guides during move and hides them on pointerup', async () => {
    // title: {96,64,600,80}. Centre target for left = 960 − 300 = 660; raw left 656 → guide 660.
    const h = makeHarness({ selected: ['title'] });
    h.install();
    h.tick();
    h.pointerDown(h.el['title'] as FakeElement, 100, 100);
    // viewport +280 px = +560 canvas px → raw left 656 → |656−660| = 4 → centre guide 660.
    h.pointerMove(380, 100);
    expect(h.frame().style['left']).toBe('660px');
    expect(h.visible(h.guideV())).toBe(true);
    // T4.7b M5: the guide is ≥ 2 SCREEN px thick — at scale 0.5 that is 4 canvas px,
    // centred on x = 960 → left = 958px, width = 4px.
    expect(h.guideV().style['width']).toBe('4px');
    expect(h.guideV().style['left']).toBe('958px');
    expect(h.visible(h.guideH())).toBe(false);
    h.pointerUp(380, 100);
    expect(h.visible(h.guideV())).toBe(false);
    expect(h.visible(h.guideH())).toBe(false);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'title', box: { left: 660, top: 64, width: 600, height: 80 } }]);
    await h.flush();
    h.flushTimeouts();
  });

  it('locked move edits inline left/top/width/height optimistically; a failed setBox (E409) restores the exact style and sends nothing else', async () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    const originalStyle = badge.getAttribute('style');
    h.install();
    h.tick();
    h.applyHandler = () => ({ ok: false, error: { code: 'E409', message: 'исходник изменён вне этого редактора; перечитайте слайд' } });

    h.pointerDown(badge, 100, 100);
    h.pointerMove(120, 120); // +20 viewport → +40 canvas
    // badge {500,500,200,60}: raw left 540 → grid 544; raw top 540 → grid 544.
    expect(badge.style['left']).toBe('544px');
    expect(badge.style['top']).toBe('544px');
    expect(badge.style['width']).toBe('200px');
    expect(badge.style['height']).toBe('60px');
    expect(badge.style['transform']).toBeUndefined();
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['544px', '544px', '200px', '60px']);
    expect(h.calls.applyOps).toHaveLength(0);

    h.pointerUp(120, 120);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'badge', box: { left: 544, top: 544, width: 200, height: 60 } }]);
    expect(h.calls.claimClick).toBe(1);
    await h.flush();
    // failure: the old inline style is back and the overlay/handles are back on the old box.
    expect(badge.getAttribute('style')).toBe(originalStyle);
    expect(badge.style['left']).toBe('500px');
    expect(badge.style['top']).toBe('500px');
    expect(h.state.boxes['badge']).toEqual({ left: 500, top: 500, width: 200, height: 60 });
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['500px', '500px', '200px', '60px']);
    expect(h.visible(h.frame())).toBe(true);
    expect(h.visible(h.bar())).toBe(true);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.visible(h.guideV())).toBe(false);
    expect(h.visible(h.guideH())).toBe(false);
  });

  it('Escape cancels a started drag: no request, exact style restored, claim armed, overlay back on state boxes', async () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    const originalStyle = badge.getAttribute('style');
    h.install();
    h.tick();
    h.pointerDown(badge, 100, 100);
    h.pointerMove(120, 120);
    expect(badge.style['left']).toBe('544px');
    h.key('Escape');
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(1);
    expect(badge.getAttribute('style')).toBe(originalStyle);
    expect(badge.style['left']).toBe('500px');
    expect([h.frame().style['left'], h.frame().style['top']]).toEqual(['500px', '500px']);
    expect(h.visible(h.frame())).toBe(true);
    expect(h.visible(h.guideV())).toBe(false);
    // a later pointerup/move is not a gesture anymore
    h.pointerUp(120, 120);
    h.pointerMove(200, 200);
    await h.flush();
    expect(h.calls.applyOps).toHaveLength(0);
    expect(badge.getAttribute('style')).toBe(originalStyle);
  });

  it('pointercancel cancels an in-flow drag without a request or claim and restores the node', async () => {
    const h = makeHarness({ selected: ['title'] });
    const title = h.el['title'] as FakeElement;
    h.install();
    h.tick();
    h.pointerDown(title, 200, 100);
    h.pointerMove(220, 100);
    expect(title.style['transform']).toBe('translate(40px, 0px)');
    h.pointerCancel(220, 100);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
    expect(title.getAttribute('style')).toBeNull();
    expect(title.style['transform']).toBeUndefined();
    expect(h.frame().style['left']).toBe('96px');
    await h.flush();
    expect(h.calls.applyOps).toHaveLength(0);
  });

  it('a drag that ends on the start box claims the click but sends no setBox', async () => {
    const h = makeHarness({ selected: ['title'] });
    const title = h.el['title'] as FakeElement;
    h.install();
    h.tick();
    h.pointerDown(title, 200, 100);
    h.pointerMove(220, 100); // +40 canvas → 136 grid
    h.pointerMove(200, 100); // back to the start → {96,64,600,80}
    h.pointerUp(200, 100);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(1);
    expect(title.getAttribute('style')).toBeNull();
    expect(h.visible(h.frame())).toBe(true);
    await h.flush();
  });

  it('a plain click (pointerdown/up without movement) does not claim, select or request — T4.1 handles it', () => {
    const h = makeHarness();
    h.install();
    h.pointerDown(h.el['title'] as FakeElement, 100, 100);
    h.pointerUp(100, 100);
    expect(h.calls.claimClick).toBe(0);
    expect(h.calls.select).toHaveLength(0);
    expect(h.calls.applyOps).toHaveLength(0);
  });

  it('a drag on a nested data-id child moves the top-level card and selects it', async () => {
    const h = makeHarness({ selected: ['h3'] });
    h.install();
    h.tick();
    expect(h.visible(h.frame())).toBe(false); // nested selection has no handles
    h.pointerDown(h.el['h3'] as FakeElement, 100, 100);
    h.pointerMove(120, 100); // +40 canvas px; card {100,200,500,300} → raw left 140 → grid 144.
    expect(h.calls.select).toEqual([{ id: 'card', additive: false }]);
    expect(h.state.selected).toEqual(['card']);
    expect((h.el['card'] as FakeElement).style['transform']).toBe('translate(44px, 0px)');
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['144px', '200px', '500px', '300px']);
    h.pointerUp(120, 100);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'card', box: { left: 144, top: 200, width: 500, height: 300 } }]);
    await h.flush();
    h.flushTimeouts();
  });

  it('ignores pointerdown on a[href], contenteditable targets, the orphan nested data-id and non-primary/right buttons', () => {
    const h = makeHarness({ selected: ['title'] });
    h.install();
    h.tick();
    // a[href] inside the title: no gesture.
    h.pointerDown(h.el['link'] as FakeElement, 10, 10);
    h.pointerMove(60, 60);
    h.pointerUp(60, 60);
    // contenteditable span inside the title: no gesture.
    const editable = (h.el['title'] as FakeElement).children.find((node) => node.getAttribute('contenteditable') === 'true');
    expect(editable).toBeDefined();
    if (editable) {
      h.pointerDown(editable, 10, 10);
      h.pointerMove(60, 60);
      h.pointerUp(60, 60);
    }
    // orphan inside a wrapper without data-id: no top-level addressable element → no gesture.
    h.pointerDown(h.el['orphan'] as FakeElement, 10, 10);
    h.pointerMove(60, 60);
    h.pointerUp(60, 60);
    // right button / non-primary pointer: no gesture.
    h.dispatch(h.el['title'] as FakeElement, 'pointerdown', { button: 2, clientX: 10, clientY: 10 });
    h.pointerMove(60, 60);
    h.dispatch(h.el['title'] as FakeElement, 'pointerdown', { isPrimary: false, clientX: 10, clientY: 10 });
    h.pointerMove(60, 60);
    expect(h.calls.select).toHaveLength(0);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
    expect((h.el['title'] as FakeElement).getAttribute('style')).toBeNull();
  });

  it('does not start a move from an element with a zero box', () => {
    const h = makeHarness({ selected: ['title'], boxes: { ...DEFAULT_BOXES, title: { left: 96, top: 64, width: 0, height: 0 } } });
    // title has no DOM bounds either in this case? It does — the DOM fallback would measure it.
    // Remove the fallback by clearing bounds to make the zero box authoritative.
    (h.el['title'] as FakeElement).bounds = { left: 0, top: 0, width: 0, height: 0 };
    h.install();
    h.tick();
    expect(h.visible(h.frame())).toBe(false);
    h.pointerDown(h.el['title'] as FakeElement, 10, 10);
    h.pointerMove(60, 60);
    h.pointerUp(60, 60);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Resize gestures                                                             */
/* -------------------------------------------------------------------------- */

describe('free-box: resize via handles (no move, one setBox, fixed opposite corner, cancel)', () => {
  it('se handle on a locked element: inline preview, one setBox with fixed opposite corner, claimClick, no select', async () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    h.install();
    h.tick();
    const se = h.handle('se');
    // pointerdown on a handle must not reach the slide move handler.
    const down = h.pointerDown(se, 0, 0);
    expect(down.stopped).toBe(true);
    expect(down.prevented).toBe(true);
    // +20/+20 viewport = +40/+40 canvas: right 700+40=740 → grid 744 (width 244); bottom 560+40=600 → grid 600 (height 100).
    h.pointerMove(20, 20);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(badge.style['left']).toBe('500px');
    expect(badge.style['top']).toBe('500px');
    expect(badge.style['width']).toBe('244px');
    expect(badge.style['height']).toBe('100px');
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['500px', '500px', '244px', '100px']);
    expect([h.handle('se').style['left'], h.handle('se').style['top']]).toEqual(['744px', '600px']);
    expect(h.visible(h.guideV())).toBe(false);
    expect(h.visible(h.guideH())).toBe(false);
    h.pointerUp(20, 20);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'badge', box: { left: 500, top: 500, width: 244, height: 100 } }]);
    expect(h.calls.applyOps[0]?.opts).toEqual({ label: 'Изменение размера' });
    expect(h.calls.select).toHaveLength(0);
    expect(h.calls.claimClick).toBe(1);
    await h.flush();
    expect(h.state.boxes['badge']).toEqual({ left: 500, top: 500, width: 244, height: 100 });
    h.flushTimeouts();
    expect(badge.getAttribute('style')).toBe('left: 500px; top: 500px; width: 200px; height: 60px');
  });

  it('e handle on an in-flow element: previews transform+width/height, snaps the moving right edge, keeps top/height', async () => {
    const h = makeHarness({ selected: ['title'] });
    const title = h.el['title'] as FakeElement;
    h.install();
    h.tick();
    h.pointerDown(h.handle('e'), 0, 0);
    h.pointerMove(20, 30); // dx +40 canvas, dy +60 ignored for an e-handle
    // title {96,64,600,80}: right 696+40=736 → grid 736 (multiple of 8) → width 640; left/top/height preserved.
    expect(title.style['transform']).toBe('translate(0px, 0px)');
    expect(title.style['width']).toBe('640px');
    expect(title.style['height']).toBe('80px');
    expect(title.style['left']).toBeUndefined();
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['96px', '64px', '640px', '80px']);
    h.pointerUp(20, 30);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'title', box: { left: 96, top: 64, width: 640, height: 80 } }]);
    expect(h.calls.claimClick).toBe(1);
    await h.flush();
    h.flushTimeouts();
    expect(title.getAttribute('style')).toBeNull();
  });

  it('nw handle moves left/top (grid) and keeps the fixed right/bottom corner', async () => {
    const h = makeHarness({ selected: ['title'] });
    const title = h.el['title'] as FakeElement;
    h.install();
    h.tick();
    // start {96,64,600,80}: fixed right 696, fixed bottom 144.
    h.pointerDown(h.handle('nw'), 0, 0);
    // +20/+20 viewport = +40/+40 canvas → left 136 → grid 136; top 104 → grid 104; width 560; height 40.
    h.pointerMove(20, 20);
    expect(title.style['transform']).toBe('translate(40px, 40px)');
    expect(title.style['width']).toBe('560px');
    expect(title.style['height']).toBe('40px');
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['136px', '104px', '560px', '40px']);
    h.pointerUp(20, 20);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'title', box: { left: 136, top: 104, width: 560, height: 40 } }]);
    await h.flush();
    h.flushTimeouts();
  });

  it('pointercancel cancels a resize: no request, no claim, exact inline style restored', async () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    const originalStyle = badge.getAttribute('style');
    h.install();
    h.tick();
    h.pointerDown(h.handle('se'), 0, 0);
    h.pointerMove(20, 20);
    expect(badge.style['width']).toBe('244px');
    h.pointerCancel(20, 20);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
    expect(badge.getAttribute('style')).toBe(originalStyle);
    expect(badge.style['width']).toBe('200px');
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['500px', '500px', '200px', '60px']);
    await h.flush();
    expect(h.calls.applyOps).toHaveLength(0);
  });

  it('Escape cancels a resize (claim armed, nothing sent); a handle click without movement claims and sends nothing', async () => {
    const h = makeHarness({ selected: ['badge'] });
    h.install();
    h.tick();
    h.pointerDown(h.handle('se'), 0, 0);
    h.pointerMove(20, 20);
    h.key('Escape');
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(1);
    expect(h.state.boxes['badge']).toEqual({ left: 500, top: 500, width: 200, height: 60 });
    expect((h.el['badge'] as FakeElement).style['width']).toBe('200px');
    await h.flush();

    // pointerdown+pointerup on a handle with no movement → no setBox; the click is claimed.
    h.pointerDown(h.handle('e'), 0, 0);
    h.pointerUp(0, 0);
    h.click(h.handle('e'));
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBeGreaterThanOrEqual(2);
    expect((h.el['badge'] as FakeElement).getAttribute('style')).toBe('left: 500px; top: 500px; width: 200px; height: 60px');
  });
});

/* -------------------------------------------------------------------------- */
/* Unlock («Вернуть в поток»)                                                  */
/* -------------------------------------------------------------------------- */

describe('free-box: «Вернуть в поток» → one setLocked false through applyOps', () => {
  it('shows the bar for a locked selection; clicking the button sends setLocked false, disables it while pending, claims the click', async () => {
    const h = makeHarness({ selected: ['badge'] });
    h.install();
    h.tick();
    expect(h.visible(h.bar())).toBe(true);
    expect(h.unlock().disabled).toBe(false);

    const deferred = h.deferredApply();
    const clickEvent = h.click(h.unlock());
    expect(clickEvent.prevented).toBe(true);
    expect(h.calls.claimClick).toBeGreaterThanOrEqual(1);
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setLocked', elementId: 'badge', locked: false }]);
    expect(h.calls.applyOps[0]?.opts).toEqual({ label: 'Вернуть в поток' });
    // in flight: pending → overlay hidden; the local flag also disables the button.
    expect(h.unlock().disabled).toBe(true);
    expect(h.visible(h.bar())).toBe(false);
    expect(h.visible(h.frame())).toBe(false);
    // no new gesture can start while the unlock is in flight.
    h.pointerDown((h.el['title'] as FakeElement), 10, 10);
    h.pointerMove(60, 60);
    h.pointerUp(60, 60);
    expect(h.calls.applyOps).toHaveLength(1);

    // The host marks the element unlocked and the workbench pushes the new state.
    const badge = h.state.elements.find((item) => item.id === 'badge');
    if (badge) badge.locked = false;
    deferred.resolve({ ok: true, changed: true });
    await h.flush();
    expect(h.visible(h.bar())).toBe(false);
    expect(h.unlock().disabled).toBe(false);
    // selection is preserved: handles around the (in-flow) box remain.
    expect(h.state.selected).toEqual(['badge']);
    expect(h.visible(h.frame())).toBe(true);
    // T4.7b m6: the hint is hidden once a top-level element is selected (the top
    // strip is reserved for the selected state; the hint is only "until the first action").
    expect(h.visible(h.hint())).toBe(false);
    h.flushTimeouts();
    expect(h.calls.applyOps).toHaveLength(1);
  });

  it('error: the bar comes back enabled, nothing else is sent, state stays locked; the click is still claimed', async () => {
    const h = makeHarness({ selected: ['badge'] });
    h.install();
    h.tick();
    h.applyHandler = () => ({ ok: false, error: { code: 'E403', message: 'агент работает' } });
    h.click(h.unlock());
    expect(h.calls.applyOps).toHaveLength(1);
    await h.flush();
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.visible(h.bar())).toBe(true);
    expect(h.unlock().disabled).toBe(false);
    expect(h.state.elements.find((item) => item.id === 'badge')?.locked).toBe(true);
    expect(h.visible(h.frame())).toBe(true);
    expect(h.calls.claimClick).toBeGreaterThanOrEqual(1);
  });

  it('clicking the bar background or a handle claims the click without selecting/clearing or sending setBox', () => {
    const h = makeHarness({ selected: ['badge'] });
    h.install();
    h.tick();
    const claimsBefore = h.calls.claimClick;
    h.click(h.bar());
    expect(h.calls.claimClick).toBe(claimsBefore + 1);
    expect(h.calls.applyOps).toHaveLength(0);
    h.click(h.handle('nw'));
    expect(h.calls.claimClick).toBe(claimsBefore + 2);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.state.selected).toEqual(['badge']);
    expect(h.calls.select).toHaveLength(0);
  });
});

/* -------------------------------------------------------------------------- */
/* editing / pending / busy / readOnly                                         */
/* -------------------------------------------------------------------------- */

describe('free-box: hidden and blocked while editing/pending/busy/readOnly; returns after editing', () => {
  it('editing hides handles/bar (hint too) and blocks gestures; leaving editing restores handles from the current selection', () => {
    const h = makeHarness({ selected: ['title'] });
    h.install();
    h.tick();
    expect(h.visible(h.frame())).toBe(true);
    // T4.7b m6: a selected top-level element hides the hint (top strip is reserved).
    expect(h.visible(h.hint())).toBe(false);

    h.state.editing = true;
    h.tick();
    expect(h.visible(h.frame())).toBe(false);
    expect(h.visible(h.handle('se'))).toBe(false);
    expect(h.visible(h.hint())).toBe(false);
    expect(h.visible(h.bar())).toBe(false);

    h.pointerDown(h.el['title'] as FakeElement, 10, 10);
    h.pointerMove(60, 60);
    h.pointerUp(60, 60);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.select).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);

    // A handle pointerdown during editing is ignored as well.
    h.pointerDown(h.handle('se'), 0, 0);
    h.pointerMove(20, 20);
    h.pointerUp(20, 20);
    expect(h.calls.applyOps).toHaveLength(0);

    h.state.editing = false;
    h.tick();
    expect(h.visible(h.frame())).toBe(true);
    expect(h.visible(h.handle('se'))).toBe(true);
    expect(h.visible(h.hint())).toBe(false);
    expect([h.frame().style['left'], h.frame().style['top']]).toEqual(['96px', '64px']);
  });

  it('entering editing during a drag cancels it (style restored, no request, no claim)', async () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    h.install();
    h.tick();
    h.pointerDown(badge, 100, 100);
    h.pointerMove(120, 120);
    expect(badge.style['left']).toBe('544px');
    h.state.editing = true;
    h.tick(); // poll sees editing → cancels the gesture
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
    expect(badge.style['left']).toBe('500px');
    expect(h.visible(h.frame())).toBe(false);
    h.pointerUp(120, 120);
    await h.flush();
    expect(h.calls.applyOps).toHaveLength(0);
  });

  it('pending hides the overlay and blocks gestures; busy/readOnly do the same; after pending clears the handles come back', () => {
    const h = makeHarness({ selected: ['title'] });
    h.install();
    h.tick();
    expect(h.visible(h.frame())).toBe(true);

    h.state.pending = true;
    h.tick();
    expect(h.visible(h.frame())).toBe(false);
    expect(h.visible(h.handle('nw'))).toBe(false);
    expect(h.visible(h.hint())).toBe(false);
    h.pointerDown(h.el['title'] as FakeElement, 10, 10);
    h.pointerMove(60, 60);
    h.pointerUp(60, 60);
    expect(h.calls.applyOps).toHaveLength(0);

    h.state.pending = false;
    h.tick();
    expect(h.visible(h.frame())).toBe(true);

    for (const flag of ['busy', 'readOnly'] as const) {
      h.state[flag] = true;
      h.tick();
      expect(h.visible(h.frame()), flag).toBe(false);
      expect(h.visible(h.bar()), flag).toBe(false);
      h.pointerDown(h.el['title'] as FakeElement, 10, 10);
      h.pointerMove(60, 60);
      h.pointerUp(60, 60);
      expect(h.calls.applyOps, flag).toHaveLength(0);
      h.state[flag] = false;
      h.tick();
      expect(h.visible(h.frame()), flag).toBe(true);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Dispose                                                                     */
/* -------------------------------------------------------------------------- */

describe('free-box: dispose cleans up listeners, nodes, timer and in-flight gestures', () => {
  it('removes its overlay nodes, slide/overlay/window listeners and the poll timer; idempotent', () => {
    const h = makeHarness({ selected: ['badge'] });
    const dispose = h.install();
    h.tick();
    expect(h.overlayEl.children).toHaveLength(13);
    expect(h.slideEl.listenerCount('pointerdown')).toBe(1);
    expect(h.slideEl.listenerCount('click')).toBe(1);
    expect(h.overlayEl.listenerCount('pointerdown')).toBe(1);
    expect(h.overlayEl.listenerCount('click')).toBe(1);
    expect(h.win.intervals.size).toBe(1);
    const handleListeners = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'].reduce((sum, dir) => sum + h.handle(dir).listenerCount('pointerdown'), 0);
    expect(handleListeners).toBe(8);
    expect(h.unlock().listenerCount('click')).toBe(1);

    dispose();
    expect(h.overlayEl.children).toHaveLength(0);
    expect(h.slideEl.listenerCount()).toBe(0);
    expect(h.overlayEl.listenerCount()).toBe(0);
    expect(h.win.listenerCount()).toBe(0);
    expect(h.win.intervals.size).toBe(0);
    expect(h.win.timeouts.size).toBe(0);
    // no stale overlay writes after dispose
    h.state.selected = ['title'];
    h.tick();
    h.click(h.el['title'] as FakeElement);
    h.flushTimeouts();
    expect(h.overlayEl.children).toHaveLength(0);
    expect(h.calls.applyOps).toHaveLength(0);
    // second dispose is a no-op
    dispose();
    expect(h.overlayEl.children).toHaveLength(0);
  });

  it('dispose during a drag restores the optimistic style and removes the gesture listeners', () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    const originalStyle = badge.getAttribute('style');
    const dispose = h.install();
    h.tick();
    h.pointerDown(badge, 100, 100);
    h.pointerMove(120, 120);
    expect(badge.style['left']).toBe('544px');
    expect(h.win.listenerCount('pointermove')).toBeGreaterThan(0);
    dispose();
    expect(badge.getAttribute('style')).toBe(originalStyle);
    expect(badge.style['left']).toBe('500px');
    expect(h.win.listenerCount()).toBe(0);
    expect(h.slideEl.listenerCount()).toBe(0);
    expect(h.slideEl.capturedPointerId).toBeNull();
    h.pointerMove(200, 200);
    h.pointerUp(200, 200);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(badge.getAttribute('style')).toBe(originalStyle);
  });

  it('a commit that resolves after dispose does not touch the removed overlay or the old node', async () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    const dispose = h.install();
    h.tick();
    const deferred = h.deferredApply();
    h.pointerDown(badge, 100, 100);
    h.pointerMove(120, 120);
    h.pointerUp(120, 120);
    expect(h.calls.applyOps).toHaveLength(1);
    dispose();
    expect(h.overlayEl.children).toHaveLength(0);
    deferred.resolve({ ok: true, changed: true });
    await h.flush();
    h.flushTimeouts();
    expect(h.overlayEl.children).toHaveLength(0);
    expect(h.calls.applyOps).toHaveLength(1);
  });
});

/* -------------------------------------------------------------------------- */
/* T4.6 misc — scale parametrization (0.25 and 2)                              */
/* -------------------------------------------------------------------------- */

describe('free-box: viewport ↔ canvas math is independent of the canvas scale (0.25 and 2)', () => {
  it('pointer deltas are divided by getScale() and DOM-fallback boxes use the same scale: one setBox on pointerup, overlay in canvas px', async () => {
    for (const scale of [0.25, 2]) {
      const h = makeHarness({ scale });
      expect(h.scale, `harness scale ${scale}`).toBe(scale);
      h.install();
      const title = h.el['title'] as FakeElement;
      h.pointerDown(title, 200, 100);
      // +40 canvas px expressed in viewport px for this scale → threshold crossed, snapped translation 40.
      h.pointerMove(200 + 40 * scale, 100);
      expect(title.style['transform'], `scale ${scale}: +40 canvas px`).toBe('translate(40px, 0px)');
      expect(h.frame().style['left'], `scale ${scale}: frame left`).toBe('136px');
      expect(h.calls.applyOps, `scale ${scale}: no per-move op`).toHaveLength(0);
      // +64 canvas px → raw left 160 → grid 160.
      h.pointerMove(200 + 64 * scale, 100);
      expect(title.style['transform'], `scale ${scale}: +64 canvas px`).toBe('translate(64px, 0px)');
      expect(h.frame().style['left'], `scale ${scale}: snapped frame left`).toBe('160px');
      h.pointerUp(200 + 64 * scale, 100);
      expect(h.calls.applyOps, `scale ${scale}: one setBox`).toHaveLength(1);
      expect(h.calls.applyOps[0]?.ops, `scale ${scale}: setBox in canvas px`).toEqual([{ op: 'setBox', elementId: 'title', box: { left: 160, top: 64, width: 600, height: 80 } }]);
      expect(h.calls.claimClick, `scale ${scale}: claimClick`).toBe(1);
      await h.flush();
      h.flushTimeouts();

      // `flow` has no boxes entry → DOM fallback: (viewport rect − slide rect) / scale → the same canvas box at any scale.
      const h2 = makeHarness({ scale, selected: [] });
      h2.install();
      h2.state.selected = ['flow'];
      h2.click(h2.el['flow'] as FakeElement);
      h2.flushTimeouts();
      expect([h2.frame().style['left'], h2.frame().style['top'], h2.frame().style['width'], h2.frame().style['height']], `scale ${scale}: DOM-fallback frame`).toEqual(['130px', '150px', '410px', '70px']);
      expect([h2.handle('se').style['left'], h2.handle('se').style['top']], `scale ${scale}: handle in canvas px`).toEqual(['540px', '220px']);
      h2.flushTimeouts();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b M5 — 1/scale compensation of every free-box overlay size              */
/* -------------------------------------------------------------------------- */

describe('T4.7b M5: overlay sizes are 1/scale-compensated (0.25 / 0.5 / 1 / 2) and ≥ screen-px minimums', () => {
  it('handles hit area ≥ 24, visual dot ≥ 14, frame/guides ≥ 2, bar/hint font ≥ 12 SCREEN px at every scale', () => {
    for (const scale of [0.25, 0.5, 1, 2]) {
      const h = makeHarness({ scale, selected: ['badge'] });
      h.install();
      h.tick();
      const hit = 24 / scale;
      const visual = 14 / scale;
      const line = Math.ceil(2 / scale);
      const font = 12 / scale;
      const nw = h.handle('nw');
      expect(parseFloat(nw.style['width'] ?? ''), `scale ${scale}: hit width`).toBeCloseTo(hit, 2);
      expect(parseFloat(nw.style['height'] ?? ''), `scale ${scale}: hit height`).toBeCloseTo(hit, 2);
      expect(parseFloat(nw.style['margin'] ?? ''), `scale ${scale}: hit margin`).toBeCloseTo(-hit / 2, 2);
      const dot = nw.children[0];
      expect(dot, `scale ${scale}: dot child`).toBeDefined();
      expect(parseFloat(dot?.style['width'] ?? ''), `scale ${scale}: dot width`).toBeCloseTo(visual, 2);
      expect(parseFloat(dot?.style['height'] ?? ''), `scale ${scale}: dot height`).toBeCloseTo(visual, 2);
      expect(parseFloat(dot?.style['borderWidth'] ?? ''), `scale ${scale}: dot ring`).toBeCloseTo(line, 2);
      expect(parseFloat(h.frame().style['borderWidth'] ?? ''), `scale ${scale}: frame border`).toBeCloseTo(line, 2);
      expect(parseFloat(h.bar().style['fontSize'] ?? ''), `scale ${scale}: bar font`).toBeCloseTo(font, 2);
      expect(parseFloat(h.hint().style['fontSize'] ?? ''), `scale ${scale}: hint font`).toBeCloseTo(font, 2);
      // screen px = canvas px × scale ≥ the M5 minimum
      expect(parseFloat(nw.style['width'] ?? '') * scale, `scale ${scale}: hit screen px`).toBeGreaterThanOrEqual(24 - 1e-6);
      expect(parseFloat(dot?.style['width'] ?? '') * scale, `scale ${scale}: dot screen px`).toBeGreaterThanOrEqual(14 - 1e-6);
      expect(parseFloat(h.frame().style['borderWidth'] ?? '') * scale, `scale ${scale}: frame screen px`).toBeGreaterThanOrEqual(2 - 1e-6);
      expect(parseFloat(h.bar().style['fontSize'] ?? '') * scale, `scale ${scale}: bar font screen px`).toBeGreaterThanOrEqual(12 - 1e-6);
      expect(parseFloat(h.hint().style['fontSize'] ?? '') * scale, `scale ${scale}: hint font screen px`).toBeGreaterThanOrEqual(12 - 1e-6);

      // guides: badge {500,500,200,60}, vertical centre target top = 540 − 30 = 510.
      // Move +40 canvas px in x (drag starts even at 0.25) and +10 px in y → guide at y = 540.
      h.pointerDown(h.el['badge'] as FakeElement, 100, 100);
      h.pointerMove(100 + 40 * scale, 100 + 10 * scale);
      expect(h.visible(h.guideH()), `scale ${scale}: guideH visible`).toBe(true);
      expect(parseFloat(h.guideH().style['height'] ?? '') * scale, `scale ${scale}: guide screen px`).toBeGreaterThanOrEqual(2 - 1e-6);
      expect(parseFloat(h.guideH().style['height'] ?? ''), `scale ${scale}: guide canvas px`).toBeCloseTo(line, 2);
      expect(parseFloat(h.guideH().style['top'] ?? ''), `scale ${scale}: guide centred on 540`).toBeCloseTo(540 - line / 2, 2);
      h.pointerUp(100 + 40 * scale, 100 + 10 * scale);
      expect(h.calls.applyOps, `scale ${scale}: one setBox`).toHaveLength(1);
    }
  });

  it('M6: overlay CSS declares the contrast pairs and double contours (white on blue bar, dark amber hint on white, white halo)', () => {
    const shadowSource = readFileSync(join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts', '30-shadow-canvas.js'), 'utf8');
    const start = shadowSource.indexOf('const PRS_OVERLAY_CSS');
    const end = shadowSource.indexOf('].join', start);
    const css = shadowSource.slice(start, end);
    const relativeLuminance = (hex: string): number => {
      const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
      const linear = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
      return 0.2126 * linear[0]! + 0.7152 * linear[1]! + 0.0722 * linear[2]!;
    };
    const contrast = (a: string, b: string): number => {
      const la = relativeLuminance(a);
      const lb = relativeLuminance(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    // M6 palette (only literal colours of the overlay; ui-structure pins the exact set)
    expect(contrast('#ffffff', '#2563eb')).toBeGreaterThanOrEqual(4.5); // bar text on blue
    expect(contrast('#b45309', '#ffffff')).toBeGreaterThanOrEqual(4.5); // hint / L013 on light
    const barRule = /\.prs-free-bar\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(barRule).toContain('background: #2563eb');
    expect(barRule).toContain('color: #ffffff');
    const hintRule = /\.prs-free-hint\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(hintRule).toContain('background: #ffffff');
    expect(hintRule).toContain('color: #b45309');
    // selection/focus/highlight: outline + white box-shadow halo (double contour on blue accents)
    for (const cls of ['prs-selected', 'prs-focused', 'prs-highlighted']) {
      const rule = new RegExp(`\\[data-id\\]\\.${cls}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
      expect(rule, `${cls} rule`).toContain('outline:');
      expect(rule, `${cls} halo`).toContain('box-shadow:');
      expect(rule, `${cls} halo colour`).toContain('#ffffff');
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b M11 — keyboard nudge/resize on handles + move frame                   */
/* -------------------------------------------------------------------------- */

describe('T4.7b M11: keyboard accessibility of the free-box overlay', () => {
  it('focused move frame: arrows nudge 1 canvas px (Shift = 8), preview optimistically, Enter sends ONE setBox', async () => {
    const h = makeHarness({ selected: ['title'] });
    h.install();
    h.tick();
    const title = h.el['title'] as FakeElement;
    const frame = h.frame();
    expect(frame.getAttribute('tabindex')).toBe('0');
    expect(frame.getAttribute('role')).toBe('button');
    expect(frame.getAttribute('aria-label')).toBe('Перемещение элемента');
    const first = h.dispatch(frame, 'keydown', { key: 'ArrowRight' });
    expect(first.prevented).toBe(true);
    h.dispatch(frame, 'keydown', { key: 'ArrowRight' });
    h.dispatch(frame, 'keydown', { key: 'ArrowDown', shiftKey: true });
    // title {96,64,600,80} → left 96+2=98, top 64+8=72; no grid snap, no request per key.
    expect(title.style['transform']).toBe('translate(2px, 8px)');
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['98px', '72px', '600px', '80px']);
    expect(h.calls.applyOps).toHaveLength(0);
    expect(h.calls.claimClick).toBe(0);
    h.dispatch(frame, 'keydown', { key: 'Enter' });
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'title', box: { left: 98, top: 72, width: 600, height: 80 } }]);
    expect(h.calls.applyOps[0]?.opts).toEqual({ label: 'Перемещение элемента' });
    await h.flush();
    h.flushTimeouts();
    expect(h.state.boxes['title']).toEqual({ left: 98, top: 72, width: 600, height: 80 });
  });

  it('focused resize handle: arrows resize by 1 px (Shift = 8) from the handle, fixed opposite side; Escape cancels without a request', async () => {
    const h = makeHarness({ selected: ['badge'] });
    const badge = h.el['badge'] as FakeElement;
    const originalStyle = badge.getAttribute('style');
    h.install();
    h.tick();
    const se = h.handle('se');
    expect(se.getAttribute('role')).toBe('button');
    expect(se.getAttribute('tabindex')).toBe('0');
    expect(se.getAttribute('aria-hidden')).toBeNull();
    expect((se.getAttribute('title') ?? '').includes('Стрелки — 1 px (Shift — 8 px)')).toBe(true);
    // badge {500,500,200,60}; se handle: right 700+1=701 → width 201; bottom 560+8=568 → height 68.
    h.dispatch(se, 'keydown', { key: 'ArrowRight' });
    expect(badge.style['width']).toBe('201px');
    expect(badge.style['height']).toBe('60px');
    expect(badge.style['left']).toBe('500px');
    h.dispatch(se, 'keydown', { key: 'ArrowDown', shiftKey: true });
    expect(badge.style['width']).toBe('201px');
    expect(badge.style['height']).toBe('68px');
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['500px', '500px', '201px', '68px']);
    expect(h.calls.applyOps).toHaveLength(0);

    // Escape cancels the keyboard preview: exact inline style restored, nothing sent.
    h.dispatch(se, 'keydown', { key: 'Escape' });
    expect(h.calls.applyOps).toHaveLength(0);
    expect(badge.getAttribute('style')).toBe(originalStyle);
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['500px', '500px', '200px', '60px']);

    // Enter after another key commits ONE setBox with the accumulated box.
    h.dispatch(se, 'keydown', { key: 'ArrowRight' });
    h.dispatch(se, 'keydown', { key: 'Enter' });
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'badge', box: { left: 500, top: 500, width: 201, height: 60 } }]);
    expect(h.calls.applyOps[0]?.opts).toEqual({ label: 'Изменение размера' });
    await h.flush();
    h.flushTimeouts();
  });

  it('a handle click after a committed keyboard resize is claimed; blur commits a pending keyboard box', async () => {
    const h = makeHarness({ selected: ['title'] });
    const title = h.el['title'] as FakeElement;
    h.install();
    h.tick();
    h.dispatch(h.handle('e'), 'keydown', { key: 'ArrowRight', shiftKey: true });
    expect(title.style['width']).toBe('608px');
    // focus leaving the handle commits the pending box (one setBox) and arms the click claim.
    h.dispatch(h.handle('e'), 'blur');
    expect(h.calls.applyOps).toHaveLength(1);
    expect(h.calls.applyOps[0]?.ops).toEqual([{ op: 'setBox', elementId: 'title', box: { left: 96, top: 64, width: 608, height: 80 } }]);
    expect(h.calls.claimClick).toBeGreaterThanOrEqual(1);
    await h.flush();
    h.flushTimeouts();
    // arrows without a gesture on a hidden handle do nothing; Enter/Escape without a gesture are ignored.
    const h2 = makeHarness({ selected: ['badge'] });
    h2.install();
    h2.tick();
    h2.dispatch(h2.handle('se'), 'keydown', { key: 'Escape' });
    h2.dispatch(h2.handle('se'), 'keydown', { key: 'Enter' });
    expect(h2.calls.applyOps).toHaveLength(0);
    expect(h2.calls.claimClick).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b m6 — hint until the first action, hidden while selected (top strip)   */
/* -------------------------------------------------------------------------- */

describe('T4.7b m6: free hint/bar do not cover content', () => {
  it('hint: visible while idle; hidden by the first pointer action and stays hidden after an html re-install on the same overlay', () => {
    const h = makeHarness({ selected: [] });
    const dispose = h.install();
    expect(h.visible(h.hint())).toBe(true);
    // First action: pointerdown on the slide hides the hint immediately.
    h.pointerDown(h.el['title'] as FakeElement, 200, 100);
    expect(h.visible(h.hint())).toBe(false);
    h.pointerUp(200, 100);
    // Plain click path (no drag): the follow-up refresh keeps the hint hidden.
    h.state.selected = ['flow'];
    h.click(h.el['title'] as FakeElement);
    h.flushTimeouts();
    expect(h.visible(h.hint())).toBe(false);
    h.state.selected = [];
    h.tick();
    expect(h.visible(h.hint())).toBe(false);
    // Re-install (host html change) reuses the same overlay: the hint stays dismissed.
    dispose();
    h.install();
    h.tick();
    expect(h.visible(h.hint())).toBe(false);
  });

  it('hint: hidden while a top-level element is selected (the top strip is reserved for the bar); a nested selection keeps it', () => {
    const locked = makeHarness({ selected: ['badge'] });
    locked.install();
    locked.tick();
    expect(locked.visible(locked.bar())).toBe(true);
    expect(locked.visible(locked.hint())).toBe(false);
    // Bar height (font 12 px × 1.2 + ≤ 1.25 px border + 2 × 1 px bar padding + 1.5 px top)
    // fits in the 64-canvas-px top strip of 15-free at the real page scales:
    // at 0.35 → ≤ 19.9 screen px < 22.4.
    const barFont = parseFloat(locked.bar().style['fontSize'] ?? '');
    expect(barFont * 0.5).toBeCloseTo(12, 1); // harness scale 0.5 → 12 screen px
    const barHeightScreen = 12 * 1.2 + 2 * 1.25 + 2 * 1; // typography + border + bar vertical padding, screen px
    expect(barHeightScreen + 1.5).toBeLessThan(64 * 0.35); // top offset 1.5 px + bar < 64 canvas px strip
    expect(locked.unlock().style['padding']).toBe('0px 16px');

    const nested = makeHarness({ selected: ['h3'] });
    nested.install();
    nested.tick();
    expect(nested.visible(nested.hint())).toBe(true);
    expect(nested.visible(nested.bar())).toBe(false);

    // An unlock click is an action too: the hint does not come back afterwards.
    const h = makeHarness({ selected: ['badge'] });
    h.install();
    h.tick();
    h.click(h.unlock());
    expect(h.visible(h.hint())).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b m7 — L013: badge/highlight for elements outside the canvas            */
/* -------------------------------------------------------------------------- */

describe('T4.7b m7: L013 badge + highlight + handles clamped into the visible canvas', () => {
  it('out-of-canvas box (right=2032): badge clamped into the canvas, element highlighted, handles clamped; back inside clears everything', () => {
    const boxes = { ...DEFAULT_BOXES, badge: { left: 1800, top: 492, width: 232, height: 52 } };
    const h = makeHarness({ selected: ['badge'], boxes });
    const dispose = h.install();
    h.tick();
    // The frame still marks the real box; the canvas clips the part outside.
    expect([h.frame().style['left'], h.frame().style['top'], h.frame().style['width'], h.frame().style['height']]).toEqual(['1800px', '492px', '232px', '52px']);
    const badgeNode = h.overlayEl.children.find((node) => node.getAttribute('data-prs-free') === 'l013');
    expect(badgeNode, 'L013 badge node').toBeDefined();
    expect(badgeNode?.textContent).toBe('Вне холста: badge');
    expect(badgeNode?.getAttribute('aria-hidden')).toBe('true');
    expect(badgeNode?.getAttribute('data-prs-free-l013')).toBe('badge');
    expect(badgeNode?.className).toBe('prs-free-l013');
    // The badge anchor is clamped into the visible canvas (never off-canvas).
    expect(parseFloat(badgeNode?.style['left'] ?? '')).toBeGreaterThanOrEqual(120);
    expect(parseFloat(badgeNode?.style['left'] ?? '')).toBeLessThanOrEqual(1800);
    expect(parseFloat(badgeNode?.style['top'] ?? '')).toBeGreaterThanOrEqual(40);
    expect(parseFloat(badgeNode?.style['top'] ?? '')).toBeLessThanOrEqual(1068);
    expect(parseFloat(badgeNode?.style['fontSize'] ?? '') * 0.5).toBeCloseTo(12, 1);
    // Amber highlight class on the element itself.
    expect((h.el['badge'] as FakeElement).classList.contains('prs-free-outside')).toBe(true);
    // Handles clamped into the visible canvas: at scale 0.5 hit=48 → inset=24;
    // se anchor (2032, 544) → x 1920−24 = 1896; e anchor (2032, 518) → (1896, 518).
    expect([h.handle('se').style['left'], h.handle('se').style['top']]).toEqual(['1896px', '544px']);
    expect([h.handle('e').style['left'], h.handle('e').style['top']]).toEqual(['1896px', '518px']);
    expect([h.handle('nw').style['left'], h.handle('nw').style['top']]).toEqual(['1800px', '492px']);

    // Host response brings the element back inside: badge, class and clamp are gone.
    h.state.boxes['badge'] = { left: 508, top: 492, width: 232, height: 52 };
    h.tick();
    expect(h.overlayEl.children.some((node) => node.getAttribute('data-prs-free') === 'l013')).toBe(false);
    expect((h.el['badge'] as FakeElement).classList.contains('prs-free-outside')).toBe(false);
    expect([h.handle('se').style['left'], h.handle('se').style['top']]).toEqual(['740px', '544px']);

    // Dispose removes the badge/highlight as well.
    h.state.boxes['badge'] = { left: 1800, top: 492, width: 232, height: 52 };
    h.tick();
    expect(h.overlayEl.children.some((node) => node.getAttribute('data-prs-free') === 'l013')).toBe(true);
    dispose();
    expect(h.overlayEl.children.some((node) => node.getAttribute('data-prs-free') === 'l013')).toBe(false);
    expect((h.el['badge'] as FakeElement).classList.contains('prs-free-outside')).toBe(false);
  });

  it('the L013 issue of the real lint response wins (message as title) even when the rounded box looks inside', () => {
    const lint = { issues: [{ rule: 'L013', elementId: 'badge', message: 'Элемент «badge» выходит за холст: right=2032 > 1920' }] };
    const h = makeHarness({ selected: ['badge'], lint });
    h.install();
    h.tick();
    const badgeNode = h.overlayEl.children.find((node) => node.getAttribute('data-prs-free') === 'l013');
    expect(badgeNode).toBeDefined();
    expect(badgeNode?.textContent).toBe('Вне холста: badge');
    expect(badgeNode?.getAttribute('title')).toBe('Элемент «badge» выходит за холст: right=2032 > 1920');
    expect((h.el['badge'] as FakeElement).classList.contains('prs-free-outside')).toBe(true);
    // Other elements are not marked.
    expect((h.el['title'] as FakeElement).classList.contains('prs-free-outside')).toBe(false);
    // Lint clears → the badge and the highlight disappear.
    h.state.lint = { issues: [] };
    h.tick();
    expect(h.overlayEl.children.some((node) => node.getAttribute('data-prs-free') === 'l013')).toBe(false);
    expect((h.el['badge'] as FakeElement).classList.contains('prs-free-outside')).toBe(false);
  });
});
