/**
 * T4.7b — browser e2e on the REAL `dist/client.js` ShadowSlide + the real
 * `free-box`, `canvas-text` and `dnd` features (Playwright Chromium, scale 0.35,
 * real `15-free` preview from the real host on a temp deck copy).
 *
 * Unlike `free-box-browser.test.ts` (a hand-written shadow-DOM stand with a fake
 * selection), this stand mounts the REAL `ShadowSlide` component from the
 * bundle. `verify` has no React, so the page provides a tiny hooks runtime
 * (`useState/useRef/useEffect/useCallback/useMemo` + keyed positional DOM
 * reconciliation) — only the React library is replaced; the canvas component,
 * its click handler, the surface and every canvas feature are the built ones.
 * The workbench is a stub that records `applyOps`.
 *
 * Covered here (acceptance criteria of T4.7b):
 *   - M8: real click on the nested h3 inside the locked card → T4.1 selects the
 *     TOP-LEVEL card (`onPick('card-notation')`, `onFocusSource` card), the card
 *     gets `.prs-selected` and free-box draws the frame/handles/bar on the card;
 *     the h3 is not selected, the hint is hidden (m6);
 *   - M11: the overlay is not aria-hidden; Tab reaches the move frame, the 8
 *     resize handles (role=button, tabindex=0) and the «Вернуть в поток» button;
 *   - M7: real dblclick on `p-notation` enters canvas-text editing: only the
 *     active contenteditable gets the green DASHED frame; other [data-id]
 *     elements, including a `.prs-focused` one, have no frame; `.prs-focused`
 *     itself is a green SOLID frame (distinct style);
 *   - M9: `onCanvasEditing`/`onCanvasDirty`/`onCanvasSurface` are emitted; typing
 *     publishes dirty=true; `api.flushEditing()` (the Ctrl+S entry point the page
 *     calls) commits ONE replaceRange through `surface.applyOps`, exits editing
 *     and publishes editing=false / dirty=false;
 *   - M11: the canvas-text `aria-live` status region (in the overlay) announces
 *     entering/leaving editing.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT, copyBasicDeck, makeTempRoot, payloadOf, runUi, tmpFiles } from './helpers';
import { dshLightThemeCss } from '../../scripts/dsh-light-theme.mjs';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const CLIENT_DIST = join(PLUGIN_ROOT, 'dist', 'client.js');
const FREE_SLIDE = 'analysis-toolkit';
const SCALE = 0.35;

/* -------------------------------------------------------------------------- */
/* Minimal Playwright surface (verify has no DOM lib)                          */
/* -------------------------------------------------------------------------- */

interface Point {
  x: number;
  y: number;
}
interface PwMouse {
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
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
  evaluate<R>(fn: string): Promise<R>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  mouse: PwMouse;
  keyboard: PwKeyboard;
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
const playwright = (await import('playwright')) as unknown as PwApi;

interface ShadowE2eApi {
  setFocused(id: string | null): void;
  shadowRoot(): ShadowRoot | null;
  surfaceApi: { flushEditing(): Promise<{ ok: boolean; error?: unknown }>; isEditing(): boolean; isDirty(): boolean } | null;
  props: { selected: string[]; focusedId: string | null; parsed: unknown; scale: number };
  runtime: { rerender(props: unknown): void };
  data: { source: string };
}
declare global {
  interface Window {
    __e2e: ShadowE2eApi;
  }
}

interface OutlineInfo {
  style: string;
  width: number;
  color?: string;
  offset?: number;
}
interface ViewState {
  picked: Array<[string | null, boolean]>;
  focusCalls: string[];
  selected: string[];
  frameVisible: boolean;
  frame: { left: string; top: string; width: string; height: string } | null;
  handlesVisible: number;
  handlesFocusable: boolean;
  barVisible: boolean;
  hintVisible: boolean;
  unlockVisible: boolean;
  overlayAriaHidden: string | null;
  hostInv: string | null;
  cardSelected: boolean;
  h3Selected: boolean;
  cardFocused: boolean;
  titleFocused: boolean;
  titleOutline: OutlineInfo | null;
  cardOutline: { style: string; color: string } | null;
  editingClass: boolean;
  editingEvents: boolean[];
  dirtyEvents: boolean[];
  stateEvents: Array<{ editing: boolean; dirty: boolean }>;
  surfaceEvents: Array<string | null>;
  apiIsEditing: boolean | null;
  apiIsDirty: boolean | null;
  applyOps: Array<{ ops: Array<Record<string, unknown>>; opts: Record<string, unknown> | null }>;
  notices: unknown[][];
}
interface EditingState {
  slideEditing: boolean;
  debug?: { slide: string; active: string | null; card: string | null; title: string | null };
  activeEditing: boolean;
  contentEditable: string | null;
  activeText: string | null;
  activeOutline: OutlineInfo | null;
  cardOutline: { style: string; width: number; color?: string } | null;
  titleOutline: OutlineInfo | null;
  live: { role: string | null; ariaLive: string | null; ariaAtomic: string | null; ariaHidden: string | null; text: string } | null;
  editingEvents: boolean[];
  dirtyEvents: boolean[];
  stateEvents: Array<{ editing: boolean; dirty: boolean }>;
  surfaceEvents: Array<string | null>;
  apiIsEditing: boolean | null;
  apiIsDirty: boolean | null;
  applyOps: Array<{ ops: Array<Record<string, unknown>>; opts: Record<string, unknown> | null }>;
  notices: unknown[][];
  selected: string[];
}

/*
 * T7.4 m9: the stand carries the REAL DSH light-theme tokens (`./dsh-light-theme.mjs`):
 * the selection/editing/highlight frames of the Shadow DOM overlay are drawn from
 * `--dsw-alias-brand-primary` / `--dsw-alias-state-success-primary` /
 * `--dsw-alias-state-warn-primary`, so without the tokens the computed outline
 * colours would not resolve. The stand no longer relies on hardcoded hex frames.
 */
const PAGE_HTML =
  '<!doctype html><html><head><meta charset="utf-8"><style>:root { ' +
  dshLightThemeCss() +
  ' } html,body{margin:0;padding:0;background:#f3f4f6;} ' +
  '#stage{position:absolute;left:20px;top:20px;width:' +
  Math.round(1920 * SCALE) +
  'px;height:' +
  Math.round(1080 * SCALE) +
  'px;overflow:hidden;background:white;}</style></head><body><div id="stage"></div></body></html>';

/* -------------------------------------------------------------------------- */
/* Tiny React replacement + renderer for the REAL ShadowSlide                  */
/* -------------------------------------------------------------------------- */

const RUNTIME_JS = `(() => {
  const slots = [];
  let cursor = 0;
  let rootComponent = null;
  let currentProps = null;
  let wrapper = null;
  let queued = false;
  let rendering = false;

  function depsChanged(prev, next) {
    if (prev === undefined || next === undefined) return true;
    if (prev.length !== next.length) return true;
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true;
    return false;
  }

  const React = {
    Fragment: '__fragment__',
    createElement(type, props) {
      const children = [];
      for (let i = 2; i < arguments.length; i += 1) {
        const c = arguments[i];
        if (Array.isArray(c)) {
          for (const x of c) if (x !== null && x !== undefined && x !== false && x !== true) children.push(x);
        } else if (c !== null && c !== undefined && c !== false && c !== true) children.push(c);
      }
      return { type: type, props: props || {}, children: children };
    },
    useState(initial) {
      const i = cursor;
      cursor += 1;
      let slot = slots[i];
      if (slot === undefined || slot.kind !== 'state') {
        slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
        slots[i] = slot;
      }
      const own = slot;
      return [own.value, function (next) {
        const value = typeof next === 'function' ? next(own.value) : next;
        if (Object.is(value, own.value)) return;
        own.value = value;
        schedule();
      }];
    },
    useRef(initial) {
      const i = cursor;
      cursor += 1;
      let slot = slots[i];
      if (slot === undefined || slot.kind !== 'ref') {
        slot = { kind: 'ref', value: { current: initial } };
        slots[i] = slot;
      }
      return slot.value;
    },
    useEffect(fn, deps) {
      const i = cursor;
      cursor += 1;
      let slot = slots[i];
      const changed = slot === undefined || slot.kind !== 'effect' || depsChanged(slot.deps, deps);
      slots[i] = {
        kind: 'effect',
        deps: deps === undefined ? undefined : deps.slice(),
        fn: fn,
        changed: changed,
        cleanup: slot !== undefined && slot.kind === 'effect' ? slot.cleanup : undefined,
      };
    },
    useCallback(fn, deps) {
      const i = cursor;
      cursor += 1;
      let slot = slots[i];
      if (slot === undefined || slot.kind !== 'memo' || depsChanged(slot.deps, deps)) {
        slot = { kind: 'memo', deps: deps === undefined ? undefined : deps.slice(), value: fn };
        slots[i] = slot;
      }
      return slot.value;
    },
    useMemo(fn, deps) {
      const i = cursor;
      cursor += 1;
      let slot = slots[i];
      if (slot === undefined || slot.kind !== 'memo' || depsChanged(slot.deps, deps)) {
        slot = { kind: 'memo', deps: deps === undefined ? undefined : deps.slice(), value: fn() };
        slots[i] = slot;
      }
      return slot.value;
    },
  };

  function createPortal(node, target) {
    return { __portal: true, node: node, target: target };
  }

  function schedule() {
    if (queued) return;
    queued = true;
    Promise.resolve().then(() => {
      queued = false;
      renderNow();
    });
  }

  function setStyle(el, style) {
    if (!style) return;
    for (const key in style) {
      const value = style[key];
      if (value === undefined || value === null) continue;
      if (key.indexOf('--') === 0) el.style.setProperty(key, String(value));
      else el.style[key] = value;
    }
  }

  function setProp(el, key, value, oldValue) {
    if (key === 'key' || key === 'ref' || key === 'children') return;
    if (key === 'className') { el.setAttribute('class', value == null ? '' : String(value)); return; }
    if (key === 'style') { setStyle(el, value); return; }
    if (key === 'dangerouslySetInnerHTML') {
      const html = value && typeof value.__html === 'string' ? value.__html : '';
      if (el.__prsHtml !== html) {
        el.innerHTML = html;
        el.__prsHtml = html;
      }
      return;
    }
    if (key.length > 2 && key.slice(0, 2) === 'on' && typeof value === 'function') {
      el.__prsHandlers = el.__prsHandlers || {};
      el.__prsHandlers[key] = value;
      if (!el.__prsListener) {
        el.__prsListener = true;
        el.addEventListener(key.slice(2).toLowerCase(), function (event) {
          const handler = el.__prsHandlers && el.__prsHandlers[key];
          if (typeof handler === 'function') handler(event);
        });
      }
      return;
    }
    if (value === undefined || value === null || value === false) {
      if (oldValue !== undefined) el.removeAttribute(key);
      return;
    }
    if (value === true) { el.setAttribute(key, ''); return; }
    el.setAttribute(key, String(value));
  }

  function renderChildren(children, parent, prune) {
    let index = 0;
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (Array.isArray(child)) {
        index = renderChildren(child, parent, false, index);
      } else {
        renderNode(child, parent, index, prune ? true : false);
        index += 1;
      }
    }
    if (prune) {
      while (parent.childNodes.length > index) parent.removeChild(parent.lastChild);
    }
    return index;
  }

  function renderNode(vnode, parent, index, prune) {
    if (vnode === null || vnode === undefined || vnode === false) return;
    if (typeof vnode === 'string' || typeof vnode === 'number') {
      const text = String(vnode);
      let existing = parent.childNodes[index] || null;
      if (existing && existing.nodeType === 3) {
        if (existing.nodeValue !== text) existing.nodeValue = text;
      } else {
        existing = document.createTextNode(text);
        const before = parent.childNodes[index] || null;
        parent.insertBefore(existing, before);
      }
      return;
    }
    if (vnode.__portal) {
      const target = vnode.target;
      if (target && target.nodeType === 11) target.__prsReconcile = true;
      renderNode(vnode.node, target, index, true);
      return;
    }
    if (typeof vnode.type === 'function') {
      renderNode(vnode.type(vnode.props), parent, index, prune);
      return;
    }
    if (vnode.type === '__fragment__') {
      renderChildren(vnode.children, parent, prune);
      return;
    }
    if (typeof vnode.type !== 'string') return;
    let dom = parent.childNodes[index] || null;
    if (!dom || dom.nodeType !== 1 || dom.tagName.toLowerCase() !== vnode.type.toLowerCase()) {
      const created = document.createElement(vnode.type);
      const before = parent.childNodes[index] || null;
      parent.insertBefore(created, before);
      dom = created;
      dom.__prsProps = {};
    }
    const oldProps = dom.__prsProps || {};
    const props = vnode.props || {};
    for (const key in props) setProp(dom, key, props[key], oldProps[key]);
    for (const key in oldProps) {
      if (!(key in props) && key !== 'key' && key !== 'ref' && key !== 'children') {
        if (key === 'style') setStyle(dom, {});
      }
    }
    dom.__prsProps = props;
    if (typeof props.ref === 'function') props.ref(dom);
    else if (props.ref && typeof props.ref === 'object') props.ref.current = dom;
    if (props.className === 'prs-canvas-stage-root' || props.className === 'prs-shadow-body' || props.className === 'prs-canvas-overlay') {
      dom.__prsReconcile = props.className !== 'prs-canvas-overlay' && props.className !== 'prs-shadow-body';
    }
    if (props.dangerouslySetInnerHTML) return;
    const pruneChildren = dom.__prsReconcile === true;
    renderChildren(vnode.children || [], dom, pruneChildren);
  }

  function runEffects() {
    for (let i = 0; i < slots.length; i += 1) {
      const slot = slots[i];
      if (slot === undefined || slot.kind !== 'effect' || !slot.changed) continue;
      slot.changed = false;
      if (typeof slot.cleanup === 'function') {
        try { slot.cleanup(); } catch (e) { /* keep rendering */ }
      }
      slot.cleanup = undefined;
      const cleanup = slot.fn();
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  }

  function renderNow() {
    if (!rootComponent || rendering) return;
    rendering = true;
    try {
      cursor = 0;
      const vnode = React.createElement(rootComponent, currentProps);
      renderNode(vnode, wrapper, 0, true);
      runEffects();
    } finally {
      rendering = false;
    }
  }

  function mount(container, component, props) {
    rootComponent = component;
    currentProps = props;
    wrapper = document.createElement('div');
    wrapper.id = 'e2e-stage';
    wrapper.style.position = 'relative';
    wrapper.style.width = '1920px';
    wrapper.style.height = '1080px';
    wrapper.style.transform = 'scale(' + String(props.scale || 1) + ')';
    wrapper.style.transformOrigin = 'top left';
    wrapper.__prsReconcile = true;
    container.appendChild(wrapper);
    renderNow();
    return {
      rerender(nextProps) {
        if (nextProps) currentProps = nextProps;
        renderNow();
      },
      unmount() {
        try { renderNode(null, wrapper, 0, true); } catch (e) { /* ignore */ }
      },
    };
  }

  window.__mini = { mount: mount, React: React };
  window.__miniReact = {
    createElement: React.createElement,
    Fragment: React.Fragment,
    createPortal: createPortal,
    useState: React.useState,
    useRef: React.useRef,
    useEffect: React.useEffect,
    useCallback: React.useCallback,
    useMemo: React.useMemo,
  };
})();`;

/* -------------------------------------------------------------------------- */
/* Page-side stand: mount the real ShadowSlide with a stub workbench           */
/* -------------------------------------------------------------------------- */

const SETUP_JS = `(() => {
  const data = window.__standData;
  const T = window.__prsT47b;
  const mini = window.__mini;
  const parsed = T.prsParseStaticHtml(data.html);
  const ru = (T.prsExtensions && T.prsExtensions.extraDict && T.prsExtensions.extraDict.ru) || {};
  function t(key) {
    let value = ru[key] === undefined ? key : ru[key];
    for (let i = 1; i < arguments.length; i += 1) value = String(value).replace('{' + (i - 1) + '}', String(arguments[i]));
    return value;
  }
  const e2e = {
    picked: [],
    focusCalls: [],
    notices: [],
    dirtyEvents: [],
    editingEvents: [],
    stateEvents: [],
    surfaceEvents: [],
    surfaceApi: null,
    applyOps: [],
    props: null,
    runtime: null,
  };
  const wb = {
    getState: function () {
      return {
        deckId: data.deckId,
        slideId: data.slideId,
        loaded: true,
        loading: false,
        source: data.source,
        hash: data.hash,
        elements: data.elements,
        editables: data.editables,
        boxes: data.boxes,
        layoutInfo: data.layoutInfo,
        lint: data.lint,
        parseError: null,
        dirty: false,
        status: 'idle',
        error: null,
        conflict: false,
        pending: false,
      };
    },
    applyOps: function (ops, opts) {
      e2e.applyOps.push({ ops: JSON.parse(JSON.stringify(ops)), opts: opts || null });
      return Promise.resolve({ ok: true, changed: true, source: data.source, hash: data.hash });
    },
    saveSource: function () { return Promise.resolve({ ok: true, changed: false }); },
    holdPreview: function () { return function () {}; },
    subscribe: function () { return function () {}; },
    hash: data.hash,
    source: data.source,
    slideId: data.slideId,
    pending: false,
  };
  const props = {
    parsed: parsed,
    selected: [],
    highlighted: [],
    focusedId: null,
    readOnly: false,
    busy: false,
    scale: data.scale,
    workbench: wb,
    deckId: data.deckId,
    slideId: data.slideId,
    layout: data.layout,
    layoutInfo: data.layoutInfo,
    onPick: function (id, additive) {
      e2e.picked.push([id, additive === true]);
      props.selected = id == null ? [] : [id];
      e2e.runtime.rerender(props);
    },
    onFocusSource: function (id) { e2e.focusCalls.push(id); },
    notify: function (kind, text) { e2e.notices.push([kind, text]); },
    t: t,
    onCanvasDirty: function (value) { e2e.dirtyEvents.push(value === true); },
    onCanvasEditing: function (value) { e2e.editingEvents.push(value === true); },
    onCanvasState: function (value) { e2e.stateEvents.push({ editing: value.editing === true, dirty: value.dirty === true }); },
    onCanvasSurface: function (api) { e2e.surfaceApi = api; e2e.surfaceEvents.push(api === null ? null : 'api'); },
  };
  e2e.props = props;
  const runtime = mini.mount(document.getElementById('stage'), T.ShadowSlide, props);
  e2e.runtime = runtime;
  e2e.shadowRoot = function () {
    const host = document.querySelector('#e2e-stage .prs-shadow-host');
    return host ? host.shadowRoot : null;
  };
  e2e.setFocused = function (id) {
    props.focusedId = id;
    runtime.rerender(props);
  };
  window.__e2e = e2e;
  return true;
})()`;

const READ_VIEW_JS = `(() => {
  const e2e = window.__e2e;
  const root = e2e.shadowRoot();
  if (!root) return null;
  const ov = root.querySelector('.prs-canvas-overlay');
  const q = function (sel) { return ov ? ov.querySelector(sel) : null; };
  const vis = function (n) { return !!n && n.style.display !== 'none'; };
  const frame = q('[data-prs-free="frame"]');
  const bar = q('[data-prs-free="bar"]');
  const hint = q('[data-prs-free="hint"]');
  const handles = Array.from(ov ? ov.querySelectorAll('[data-prs-free-handle]') : []);
  const card = root.querySelector('[data-id="card-notation"]');
  const h3 = root.querySelector('[data-id="h-notation"]');
  const host = root.host;
  const title = root.querySelector('[data-id="title"]');
  const titleStyle = title ? getComputedStyle(title) : null;
  return {
    picked: e2e.picked.slice(),
    focusCalls: e2e.focusCalls.slice(),
    selected: e2e.props.selected.slice(),
    frameVisible: vis(frame),
    frame: frame ? { left: frame.style.left, top: frame.style.top, width: frame.style.width, height: frame.style.height } : null,
    handlesVisible: handles.filter(vis).length,
    handlesFocusable: handles.length === 8 && handles.every(function (h) { return h.getAttribute('tabindex') === '0' && h.getAttribute('role') === 'button' && h.getAttribute('aria-hidden') === null; }),
    barVisible: vis(bar),
    hintVisible: vis(hint),
    unlockVisible: vis(q('[data-prs-free="unlock"]')),
    overlayAriaHidden: ov ? ov.getAttribute('aria-hidden') : 'missing',
    hostInv: host ? host.style.getPropertyValue('--prs-inv-scale') : null,
    cardSelected: card ? card.classList.contains('prs-selected') : false,
    h3Selected: h3 ? h3.classList.contains('prs-selected') : false,
    cardFocused: card ? card.classList.contains('prs-focused') : false,
    titleFocused: title ? title.classList.contains('prs-focused') : false,
    titleOutline: titleStyle ? { style: titleStyle.outlineStyle, width: parseFloat(titleStyle.outlineWidth), color: titleStyle.outlineColor } : null,
    cardOutline: card ? (function () { var cs = getComputedStyle(card); return { style: cs.outlineStyle, color: cs.outlineColor }; })() : null,
    editingClass: root.querySelector('.prs-slide').classList.contains('prs-editing'),
    editingEvents: e2e.editingEvents.slice(),
    dirtyEvents: e2e.dirtyEvents.slice(),
    stateEvents: e2e.stateEvents.slice(),
    surfaceEvents: e2e.surfaceEvents.slice(),
    apiIsEditing: e2e.surfaceApi ? e2e.surfaceApi.isEditing() : null,
    apiIsDirty: e2e.surfaceApi ? e2e.surfaceApi.isDirty() : null,
    applyOps: e2e.applyOps.slice(),
    notices: e2e.notices.slice(),
  };
})()`;

const READ_EDITING_JS = `(() => {
  const e2e = window.__e2e;
  const root = e2e.shadowRoot();
  const slide = root.querySelector('.prs-slide');
  const active = root.querySelector('[data-id="p-notation"]');
  const card = root.querySelector('[data-id="card-notation"]');
  const title = root.querySelector('[data-id="title"]');
  const cs = active ? getComputedStyle(active) : null;
  const cardCs = card ? getComputedStyle(card) : null;
  const titleCs = title ? getComputedStyle(title) : null;
  const live = root.querySelector('.prs-canvas-overlay [data-prs-ct="live"]');
  return {
    slideEditing: slide.classList.contains('prs-editing'),
    debug: {
      slide: slide.className,
      active: active ? active.className : null,
      card: card ? card.className : null,
      title: title ? title.className : null,
    },
    activeEditing: active ? active.classList.contains('prs-editing') : false,
    contentEditable: active ? active.getAttribute('contenteditable') : null,
    activeText: active ? active.textContent : null,
    activeOutline: cs ? { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth), offset: parseFloat(cs.outlineOffset), color: cs.outlineColor } : null,
    cardOutline: cardCs ? { style: cardCs.outlineStyle, width: parseFloat(cardCs.outlineWidth), color: cardCs.outlineColor } : null,
    titleOutline: titleCs ? { style: titleCs.outlineStyle, width: parseFloat(titleCs.outlineWidth), color: titleCs.outlineColor } : null,
    live: live ? { role: live.getAttribute('role'), ariaLive: live.getAttribute('aria-live'), ariaAtomic: live.getAttribute('aria-atomic'), ariaHidden: live.getAttribute('aria-hidden'), text: live.textContent } : null,
    editingEvents: e2e.editingEvents.slice(),
    dirtyEvents: e2e.dirtyEvents.slice(),
    stateEvents: e2e.stateEvents.slice(),
    surfaceEvents: e2e.surfaceEvents.slice(),
    apiIsEditing: e2e.surfaceApi ? e2e.surfaceApi.isEditing() : null,
    apiIsDirty: e2e.surfaceApi ? e2e.surfaceApi.isDirty() : null,
    applyOps: e2e.applyOps.slice(),
    notices: e2e.notices.slice(),
    selected: e2e.props.selected.slice(),
  };
})()`;

/* -------------------------------------------------------------------------- */
/* Suite setup                                                                 */
/* -------------------------------------------------------------------------- */

let browser: PwBrowser | undefined;
let instrumentedClient = '';
let root = '';
let service: DeckService;

interface StandData {
  html: string;
  layout: string;
  layoutInfo: unknown;
  elements: unknown[];
  editables: unknown[];
  boxes: Record<string, unknown>;
  source: string;
  hash: string;
  lint: unknown;
  scale: number;
  deckId: string;
  slideId: string;
}

async function openStand(deckId: string): Promise<{ page: PwPage; errors: string[]; preview: Record<string, unknown> }> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  copyBasicDeck(root, deckId);
  const preview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId, slideId: FREE_SLIDE }));
  const data: StandData = {
    html: String(preview['html']),
    layout: String(preview['layout']),
    layoutInfo: preview['layoutInfo'],
    elements: preview['elements'] as unknown[],
    editables: preview['editables'] as unknown[],
    boxes: preview['boxes'] as Record<string, unknown>,
    source: String(preview['source']),
    hash: String(preview['hash']),
    lint: preview['lint'],
    scale: SCALE,
    deckId: deckId,
    slideId: FREE_SLIDE,
  };
  expect(data.layout).toBe('free');
  expect(data.hash).toMatch(/^[0-9a-f]{64}$/);

  const page = await browser.newPage({ viewport: { width: 1000, height: 630 } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  await page.setContent(PAGE_HTML);
  await page.addScriptTag({ content: RUNTIME_JS });
  await page.addScriptTag({
    content: "window.__ModuleLoader__ = { load: function (def) { window.__prsFactory = def.factory; } };",
  });
  await page.addScriptTag({ content: instrumentedClient });
  await page.evaluate(() => {
    const w = globalThis as unknown as { __prsFactory: (req: (name: string) => unknown) => unknown; __miniReact: Record<string, unknown> };
    const req = (name: string) => {
      if (name === 'react') return w.__miniReact;
      if (name === 'react-dom') return { createPortal: w.__miniReact['createPortal'] };
      throw new Error('unexpected require: ' + name);
    };
    w.__prsFactory(req);
    return true;
  });
  await page.evaluate((value: unknown) => {
    (globalThis as unknown as { __standData: unknown }).__standData = value;
  }, data);
  await page.evaluate(SETUP_JS);
  // two microtask renders (shadowRoot state) + effects + the first free-box sync timer
  await page.waitForTimeout(260);
  return { page, errors, preview };
}

async function elementCenter(page: PwPage, selector: string): Promise<Point> {
  return page.evaluate<Point>(
    `(() => {
      const root = window.__e2e.shadowRoot();
      const node = root.querySelector(${JSON.stringify(selector)});
      if (!node) throw new Error('element not found: ' + ${JSON.stringify(selector)});
      const r = node.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`,
  );
}

async function shadowActive(page: PwPage): Promise<{ tag: string; handle: string | null; free: string | null; role: string | null; text: string } | null> {
  return page.evaluate(() => {
    const root = window.__e2e.shadowRoot();
    const active = root ? root.activeElement : null;
    if (!active) return null;
    return {
      tag: active.tagName,
      handle: active.getAttribute('data-prs-free-handle'),
      free: active.getAttribute('data-prs-free'),
      role: active.getAttribute('role'),
      text: String(active.textContent || '').trim().slice(0, 40),
    };
  });
}

beforeAll(async () => {
  await ensureClientBuilt();
  const clientSource = readFileSync(CLIENT_DIST, 'utf8');
  expect(clientSource.length).toBeGreaterThan(100_000);
  // only the factory footer is instrumented: expose the REAL ShadowSlide + seam
  const footer = '      return prsPlugin;';
  const at = clientSource.lastIndexOf(footer);
  if (at === -1) throw new Error('dist/client.js: factory footer not found');
  const exportLine =
    '      globalThis.__prsT47b = { ShadowSlide: ShadowSlide, prsExtensions: prsExtensions, prsParseStaticHtml: prsParseStaticHtml };\n';
  instrumentedClient = clientSource.slice(0, at) + exportLine + clientSource.slice(at);
  root = makeTempRoot('prs-canvas-ux-browser-');
  service = new DeckService({ decksRoot: root });
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для canvas-ux-browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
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

describe('T4.7b browser e2e on the real ShadowSlide + free-box (real dist/client.js, scale 0.35)', () => {
  it('M8/m6/M11: click on the nested h3 selects the top-level card (frame/handles/bar on the card); overlay is not aria-hidden; Tab reaches frame, handles and «Вернуть в поток»', async () => {
    const { page, errors } = await openStand('ux-free-click');
    try {
      const initial = await page.evaluate<ViewState>(READ_VIEW_JS);
      expect(initial).not.toBeNull();
      expect(initial.frameVisible).toBe(false);
      expect(initial.hintVisible).toBe(true);
      expect(initial.handlesVisible).toBe(0);
      expect(initial.overlayAriaHidden).toBeNull();
      expect(initial.hostInv).toBe('2.857143');

      // --- M8: real mouse click on the nested h3 inside the locked card -------
      const h3Center = await elementCenter(page, '[data-id="h-notation"]');
      await page.mouse.click(h3Center.x, h3Center.y);
      await page.waitForTimeout(280);
      const view = await page.evaluate<ViewState>(READ_VIEW_JS);
      // the T4.1 click handler picked the TOP-LEVEL card and reveals it in code
      expect(view.picked.at(-1)).toEqual(['card-notation', false]);
      expect(view.focusCalls.at(-1)).toBe('card-notation');
      expect(view.selected).toEqual(['card-notation']);
      expect(view.cardSelected).toBe(true);
      expect(view['h3Selected']).toBe(false);
      // T7.4 m9: the selection frame comes from the DSH brand token (live #0f1115), not a hardcoded blue.
      expect(view.cardOutline?.style).toBe('solid');
      expect(view.cardOutline?.color).toBe('rgb(15, 17, 21)');
      // free-box draws the frame + 8 handles + the unlock bar around the CARD
      expect(view.frameVisible).toBe(true);
      expect(view.frame).toEqual({ left: '96px', top: '176px', width: '520px', height: '350px' });
      expect(view.handlesVisible).toBe(8);
      expect(view.handlesFocusable).toBe(true);
      expect(view.barVisible).toBe(true);
      expect(view.unlockVisible).toBe(true);
      // m6: the hint is hidden while a top-level element is selected
      expect(view.hintVisible).toBe(false);
      // M5: --prs-inv-scale is the inherited custom property on the real shadow host
      expect(view.hostInv).toBe('2.857143');

      // --- M11: Tab reaches the interactive overlay layer ---------------------
      const trail: Array<{ tag: string; handle: string | null; free: string | null; role: string | null; text: string } | null> = [];
      for (let i = 0; i < 10; i += 1) {
        await page.keyboard.press('Tab');
        await page.waitForTimeout(25);
        trail.push(await shadowActive(page));
      }
      // 1: the move frame (role=button), 2..9: the 8 resize handles in DOM order, 10: the unlock button.
      expect(trail[0]).toMatchObject({ tag: 'DIV', free: 'frame', role: 'button' });
      expect(trail.slice(1, 9).map((item) => item?.handle)).toEqual(['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']);
      expect(trail.slice(1, 9).every((item) => item?.role === 'button' && item?.tag === 'DIV')).toBe(true);
      expect(trail[9]).toMatchObject({ tag: 'BUTTON', free: 'unlock', text: 'Вернуть в поток' });
      // the focused unlock button is not inside an aria-hidden ancestor (bar, overlay, stage root...)
      const unlockHiddenAncestors = await page.evaluate(() => {
        const root = window.__e2e.shadowRoot();
        if (!root) return ['no-shadow-root'];
        const btn = root.querySelector('[data-prs-free="unlock"]');
        const out: string[] = [];
        let node: Node | null = btn;
        while (node && node !== root) {
          if (node.nodeType === 1 && (node as Element).getAttribute && (node as Element).getAttribute('aria-hidden') === 'true') out.push((node as Element).className || String((node as Element).tagName));
          node = node.parentNode;
        }
        return out;
      });
      expect(unlockHiddenAncestors).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe('T4.7b browser e2e on the real ShadowSlide + canvas-text (real dist/client.js, scale 0.35)', () => {
  it('M7/M9/M11: dblclick enters editing; only the active contenteditable has the green dashed frame (focused = green solid); typing publishes dirty; api.flushEditing() commits ONE replaceRange and exits; aria-live announces both transitions', async () => {
    const { page, errors } = await openStand('ux-editing');
    try {
      // --- M7 control: .prs-focused is a SOLID green frame, distinct from editing
      await page.evaluate(() => window.__e2e.setFocused('title'));
      await page.waitForTimeout(120);
      const focused = await page.evaluate<ViewState>(READ_VIEW_JS);
      expect(focused.titleFocused).toBe(true);
      expect(focused.titleOutline?.style).toBe('solid');
      expect(Number(focused.titleOutline?.width) * SCALE).toBeGreaterThanOrEqual(4 - 0.25);
      // T7.4 m9: the focus frame is the success token mixed with brand for ≥ 3:1 on white
      // (live tokens: #22c55e 70% + #0f1115 30% → [28.3, 143, 72.1], 4.14:1 on #ffffff).
      // Chromium serialises a computed color-mix(in srgb, …) as `color(srgb …)`.
      expect(String(focused.titleOutline?.color)).toBe('color(srgb 0.11098 0.560784 0.282745)');
      await page.evaluate(() => window.__e2e.setFocused(null));
      await page.waitForTimeout(80);

      // --- enter canvas-text editing with a REAL double click on p-notation ---
      const pCenter = await elementCenter(page, '[data-id="p-notation"]');
      await page.mouse.dblclick(pCenter.x, pCenter.y);
      await page.waitForTimeout(320);
      const editing = await page.evaluate<EditingState>(READ_EDITING_JS);
      expect(editing.slideEditing).toBe(true);
      expect(editing.activeEditing).toBe(true);
      expect(editing.contentEditable).toBe('true');
      // T4.7b M7: the active contenteditable is framed green DASHED; every other [data-id] has NO frame.
      expect(editing.activeOutline?.style).toBe('dashed');
      expect(Number(editing.activeOutline?.width) * SCALE).toBeGreaterThanOrEqual(2.8);
      expect(Number(editing.activeOutline?.width) * SCALE).toBeLessThanOrEqual(3.4);
      // T7.4 m9: the active editing frame is the same success-token mix (≥ 3:1 on white);
      // the computed value is the same `color(srgb …)` serialisation as the focus frame.
      expect(editing.activeOutline?.color).toBe('color(srgb 0.11098 0.560784 0.282745)');
      // (outline-style: none — the computed width of a 'none' outline is the UA default 3px and paints nothing)
      expect(editing.cardOutline?.style).toBe('none');
      expect(editing.titleOutline?.style).toBe('none');
      // M9/M10: onCanvasEditing(true) fires at dblclick — before any input; the canvas is clean at entry.
      expect(editing.editingEvents).toEqual([true]);
      expect(editing.apiIsEditing).toBe(true);
      expect(editing.apiIsDirty).toBe(false);
      // no dirty transition happened at entry (clean start): the dirty callback is change-driven
      expect(editing.dirtyEvents).toEqual([]);
      expect(editing.applyOps).toHaveLength(0);
      // M11: the aria-live region is in the overlay (not aria-hidden) and announces the editing mode.
      expect(editing.live).toEqual({
        role: 'status',
        ariaLive: 'polite',
        ariaAtomic: 'true',
        ariaHidden: null,
        text: 'Режим правки текста в канве включён',
      });

      // --- M9: typing publishes dirty=true immediately (before the debounce commit) ---
      await page.keyboard.type('!');
      await page.waitForTimeout(120);
      const typed = await page.evaluate<EditingState>(READ_EDITING_JS);
      expect(String(typed.activeText)).toMatch(/!$/);
      expect(typed.dirtyEvents).toEqual([true]);
      expect(typed.apiIsDirty).toBe(true);
      expect(typed.stateEvents.at(-1)).toEqual({ editing: true, dirty: true });
      expect(typed.applyOps).toHaveLength(0);

      // --- M9: the page's Ctrl+S entry point: api.flushEditing() → ONE replaceRange + exit ---
      const flushResult = await page.evaluate(() => window.__e2e.surfaceApi!.flushEditing());
      expect(flushResult).toEqual({ ok: true });
      await page.waitForTimeout(220);
      const done = await page.evaluate<EditingState>(READ_EDITING_JS);
      expect(done.applyOps).toHaveLength(1);
      const op = done.applyOps[0]!.ops[0] as { op?: string; text?: string };
      expect(op.op).toBe('replaceRange');
      // p-notation source inner: "Big-O bounds the growth rate of $T(n)$ as $n$ grows."
      expect(op.text).toBe('Big-O bounds the growth rate of $T(n)$ as $n$ grows.!');
      expect(done.applyOps[0]!.opts).toEqual({ label: 'Правка текста в канве' });
      // editing ended; the DOM is clean; dirty/editing published as false
      expect(done.slideEditing).toBe(false);
      expect(done.activeEditing).toBe(false);
      expect(done.contentEditable).toBeNull();
      expect(done.editingEvents).toEqual([true, false]);
      expect(done.dirtyEvents).toEqual([true, false]);
      expect(done.apiIsEditing).toBe(false);
      expect(done.apiIsDirty).toBe(false);
      expect(done.live?.text).toBe('Правка текста в канве завершена');
      expect(done.notices.filter((n: unknown[]) => n[0] === 'error')).toEqual([]);
      // the selected card's T4.1 frame comes back after editing (solid selection,
      // NOT the green editing frame); no stale .prs-editing on any element.
      expect(done.cardOutline?.style).toBe('solid');
      expect(done.cardOutline?.color).toBe('rgb(15, 17, 21)');
      expect(done.activeEditing).toBe(false);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
