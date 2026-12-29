/**
 * T4.1b M3 regression — `claimClick()` must not survive the feature-effect
 * cleanup. A canvas feature calls `surface.claimClick()` after a drag / before
 * leaving editing; if the claim stays armed across an html change or a slide
 * change, the first click on the new content is silently swallowed (no
 * selection, no `focusSource`).
 *
 * VM harness: a tiny React-hook runtime (useState/useRef/useEffect/useCallback)
 * + fake Shadow DOM (host/attachShadow/shadowRoot/slideEl/overlayEl) + a fake
 * canvas feature pushed into `prsExtensions.canvasFeatures`. No browser, no
 * CodeMirror, no real DSH loader.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const PARTS = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts');
const PRELUDE = readFileSync(join(PARTS, '00-prelude.js'), 'utf8');
const SHADOW = readFileSync(join(PARTS, '30-shadow-canvas.js'), 'utf8');
const CANVAS_CODE = `${PRELUDE}\n${SHADOW}\nglobalThis.__prsTest = { ShadowSlide: ShadowSlide, prsExtensions: prsExtensions };\n`;

/* -------------------------------------------------------------------------- */
/* Minimal React-hook runtime (useState/useRef/useEffect/useCallback)          */
/* -------------------------------------------------------------------------- */

interface EffectSlot {
  kind: 'effect';
  deps?: unknown[] | undefined;
  effect: () => void | (() => void);
  cleanup?: void | (() => void);
  run: boolean;
}
interface ValueSlot {
  kind: 'state' | 'ref';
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
      return [
        stateSlot.value,
        (next: unknown): void => {
          const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateSlot.value) : next;
          if (Object.is(value, stateSlot.value)) return;
          stateSlot.value = value;
          schedule();
        },
      ];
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
    for (const slot of slots) {
      if (slot.kind === 'effect' && typeof slot.cleanup === 'function') {
        try {
          slot.cleanup();
        } catch {
          /* best-effort */
        }
        slot.cleanup = undefined;
      }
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
/* Fake Shadow DOM + surface probe                                             */
/* -------------------------------------------------------------------------- */

interface FakeClassList {
  toggle(name: string, force?: boolean): boolean;
  remove(name: string): void;
  contains(name: string): boolean;
}
function createClassList(): FakeClassList {
  const names = new Set<string>();
  return {
    toggle(name, force) {
      const on = force === undefined ? !names.has(name) : force === true;
      if (on) names.add(name);
      else names.delete(name);
      return on;
    },
    remove(name) {
      names.delete(name);
    },
    contains(name) {
      return names.has(name);
    },
  };
}

interface SurfaceLike {
  shadowRoot: unknown;
  slideEl: unknown;
  overlayEl: unknown;
  claimClick(): void;
  isEditing(): boolean;
  setEditing(value: boolean): void;
  setCanvasDirty(value: boolean): void;
  isDirty(): boolean;
  registerEditingFlush(fn: (() => unknown) | null): void;
  flushEditing(): Promise<{ ok: boolean; error?: unknown }>;
  getState(): { slideId: string | null; editing: boolean };
}

interface FakeRoot {
  querySelector(selector: string): unknown;
  querySelectorAll(selector: string): unknown[];
  contains(node: unknown): boolean;
}

interface FakeEvent {
  prevented: boolean;
  preventDefault(): void;
  nativeEvent: { composedPath(): unknown[] };
}

interface Harness {
  setProps(next: Record<string, unknown>): void;
  flush(): Promise<void>;
  click(path?: unknown[]): FakeEvent;
  surface(): SurfaceLike;
  tree(): { props: Record<string, unknown> } | null;
  installs(): number;
  disposed(): number;
  onPick: ReturnType<typeof vi.fn>;
  onFocusSource: ReturnType<typeof vi.fn>;
  slideEl: unknown;
  unmount(): void;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise<void>(function (resolve) {
    setImmediate(resolve);
  });
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function makeHarness(extraProps: Record<string, unknown> = {}): Harness {
  const runtime = createHookRuntime();
  const onPick = vi.fn();
  const onFocusSource = vi.fn();
  const surfaces: SurfaceLike[] = [];
  let disposeCount = 0;

  /* Fake shadow DOM: only what ShadowSlide's effects/click handler touch. */
  const slideEl = { classList: createClassList(), nodeType: 1 };
  const fakeRoot: FakeRoot = {
    querySelector(selector) {
      return selector === '.prs-slide' ? slideEl : null;
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return true;
    },
  };
  const contentEl = {
    querySelector(selector: string) {
      return selector === '.prs-slide' ? slideEl : null;
    },
  };
  let overlayChild: unknown = null;
  const overlayEl = {
    get firstChild(): unknown {
      return overlayChild;
    },
    removeChild() {
      overlayChild = null;
    },
  };
  const hostEl: { shadowRoot: FakeRoot | null; attachShadow(options?: unknown): FakeRoot } = {
    shadowRoot: null,
    attachShadow() {
      hostEl.shadowRoot = fakeRoot;
      return fakeRoot;
    },
  };
  const genericNode = () => ({ classList: createClassList(), nodeType: 1 });
  const elementFor = (className: unknown): unknown => {
    if (className === 'prs-shadow-host') return hostEl;
    if (className === 'prs-shadow-body') return contentEl;
    if (className === 'prs-canvas-overlay') return overlayEl;
    return genericNode();
  };

  const sandbox: Record<string, unknown> = {
    React: runtime.React,
    h: (type: unknown, props: unknown, ...children: unknown[]) => {
      const elementProps = (props || {}) as Record<string, unknown>;
      const ref = elementProps['ref'];
      if (ref && typeof ref === 'object') (ref as { current: unknown }).current = elementFor(elementProps['className']);
      return { type, props: elementProps, children };
    },
    createPortal: (node: unknown, target: unknown) => ({ node, target }),
    console: { log() {}, warn() {}, error() {} },
  };
  runInNewContext(CANVAS_CODE, sandbox);
  const vm = sandbox['__prsTest'] as {
    ShadowSlide: (props: Record<string, unknown>) => { props: Record<string, unknown> };
    prsExtensions: { canvasFeatures: Array<{ id: string; install(surface: SurfaceLike): () => void }> };
  };
  vm.prsExtensions.canvasFeatures.push({
    id: 'probe',
    install(surface: SurfaceLike): () => void {
      surfaces.push(surface);
      return () => {
        disposeCount += 1;
      };
    },
  });

  let props: Record<string, unknown> = {
    parsed: { ok: true, styles: [], body: '<p data-id="a">A</p>', error: null },
    selected: [],
    highlighted: [],
    focusedId: null,
    readOnly: false,
    busy: false,
    slideId: 's1',
    deckId: 'd1',
    layout: '',
    layoutInfo: null,
    workbench: null,
    scale: 1,
    onPick,
    onFocusSource,
    notify: () => undefined,
    t: (key: string) => key,
    ...extraProps,
  };

  let tree: { props: Record<string, unknown> } | null = null;
  runtime.setComponent(function () {
    tree = vm.ShadowSlide(props);
  });
  runtime.render();

  return {
    setProps(next: Record<string, unknown>): void {
      props = { ...props, ...next };
      runtime.render();
    },
    flush,
    click(path: unknown[] = []): FakeEvent {
      const event: FakeEvent = {
        prevented: false,
        preventDefault() {
          event.prevented = true;
        },
        nativeEvent: { composedPath: () => path },
      };
      const onClick = tree === null ? undefined : tree.props['onClick'];
      if (typeof onClick !== 'function') throw new Error('ShadowSlide did not render an onClick handler');
      (onClick as (ev: FakeEvent) => void)(event);
      return event;
    },
    tree(): { props: Record<string, unknown> } | null {
      return tree;
    },
    surface(): SurfaceLike {
      const current = surfaces[surfaces.length - 1];
      if (current === undefined) throw new Error('canvas feature was not installed');
      return current;
    },
    installs: () => surfaces.length,
    disposed: () => disposeCount,
    onPick,
    onFocusSource,
    slideEl,
    unmount(): void {
      runtime.unmount();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe('ShadowSlide claimClick is reset by the feature-effect cleanup (T4.1b M3)', () => {
  it('claimClick set on the old html does not swallow the first click after the html changes (same slide)', async () => {
    const h = makeHarness();
    try {
      await h.flush();
      expect(h.installs()).toBe(1);
      expect(h.surface().getState().slideId).toBe('s1');

      // A feature (e.g. a drag) claims the next click on the old content...
      h.surface().claimClick();
      // ...then the html changes (live preview): cleanup + re-install happen.
      h.setProps({ parsed: { ok: true, styles: [], body: '<p data-id="b">B</p>', error: null } });
      await h.flush();
      expect(h.installs()).toBe(2);
      expect(h.disposed()).toBe(1);

      // The first click on the NEW html must select again (not be swallowed by the old claim).
      const first = h.click();
      expect(first.prevented).toBe(false);
      expect(h.onPick).toHaveBeenCalledTimes(1);
      expect(h.onPick).toHaveBeenLastCalledWith(null, false);

      // The new surface's claim still works and is consumed by exactly one click.
      h.surface().claimClick();
      const swallowed = h.click();
      expect(swallowed.prevented).toBe(true);
      expect(h.onPick).toHaveBeenCalledTimes(1);
      const next = h.click();
      expect(next.prevented).toBe(false);
      expect(h.onPick).toHaveBeenCalledTimes(2);
    } finally {
      h.unmount();
    }
  });

  it('claimClick set on the old slide does not swallow the first click after the slideId changes', async () => {
    const h = makeHarness();
    try {
      await h.flush();
      expect(h.installs()).toBe(1);
      h.surface().claimClick();

      // Slide change: new slideId + new html → the feature effect cleans up and re-installs.
      h.setProps({
        slideId: 's2',
        parsed: { ok: true, styles: [], body: '<p data-id="s2-a">A</p>', error: null },
      });
      await h.flush();
      expect(h.installs()).toBe(2);
      expect(h.disposed()).toBe(1);
      expect(h.surface().getState().slideId).toBe('s2');

      const first = h.click();
      expect(first.prevented).toBe(false);
      expect(h.onPick).toHaveBeenCalledTimes(1);
      expect(h.onPick).toHaveBeenLastCalledWith(null, false);
    } finally {
      h.unmount();
    }
  });

  it('a claim within the same slide/html still swallows exactly the next click (claim semantics unchanged)', async () => {
    const h = makeHarness();
    try {
      await h.flush();
      h.surface().claimClick();
      const claimed = h.click();
      expect(claimed.prevented).toBe(true);
      expect(h.onPick).not.toHaveBeenCalled();
      const plain = h.click();
      expect(plain.prevented).toBe(false);
      expect(h.onPick).toHaveBeenCalledTimes(1);
      expect(h.onPick).toHaveBeenLastCalledWith(null, false);
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T4.7b — M8 (free top-level click), M9 (page contract), overlay a11y/scale   */
/* -------------------------------------------------------------------------- */

/** Minimal `[data-id]` node: whatever ShadowSlide's click handler and the free top-level walker read. */
function dataNode(id: string | null, parent: unknown): Record<string, unknown> {
  return {
    nodeType: 1,
    parentElement: parent,
    getAttribute(name: string) {
      return name === 'data-id' ? id : null;
    },
    hasAttribute(name: string) {
      return name === 'data-id' ? id !== null : false;
    },
  };
}

/** Finds a rendered `h()` element by className inside the portal tree returned by the hook runtime. */
function findRendered(node: unknown, className: string): { props: Record<string, unknown> } | null {
  if (!node || typeof node !== 'object') return null;
  const rec = node as { props?: Record<string, unknown>; children?: unknown[]; node?: unknown; target?: unknown };
  if (rec.props && rec.props['className'] === className) return rec as { props: Record<string, unknown> };
  const next: unknown[] = [];
  if (Array.isArray(rec.children)) next.push(...rec.children);
  if (rec.node !== undefined) next.push(rec.node);
  if (rec.target !== undefined) next.push(rec.target);
  for (const child of next) {
    const found = findRendered(child, className);
    if (found) return found;
  }
  return null;
}

describe('T4.7b M8: a click on a nested [data-id] selects the top-level ancestor in a free slide', () => {
  it('free: click on h3 inside card → onPick("card") + onFocusSource("card") (handles/bar appear on the card)', async () => {
    const h = makeHarness({ layout: 'free', layoutInfo: { id: 'free' } });
    try {
      await h.flush();
      const slide = h.slideEl;
      const card = dataNode('card', slide);
      const h3 = dataNode('h3', card);
      const event = h.click([h3, card, slide]);
      expect(event.prevented).toBe(true);
      expect(h.onPick).toHaveBeenCalledTimes(1);
      expect(h.onPick).toHaveBeenLastCalledWith('card', false);
      expect(h.onFocusSource).toHaveBeenCalledTimes(1);
      expect(h.onFocusSource).toHaveBeenLastCalledWith('card');
    } finally {
      h.unmount();
    }
  });

  it('free: a click on the card itself or via the closest() fallback is still the top-level card', async () => {
    const h = makeHarness({ layout: '', layoutInfo: { id: 'free' } }); // layoutInfo.id === 'free' counts as free
    try {
      await h.flush();
      const slide = h.slideEl;
      const card = dataNode('card', slide);
      const h3 = dataNode('h3', card);
      // composedPath empty → closest() fallback on the event target (h3 with closest('[data-id]')).
      const closable = { ...h3, closest: () => card };
      h.click([]);
      // (the plain click above has no target at all → onPick(null); the closest fallback is exercised next)
      expect(h.onPick).toHaveBeenLastCalledWith(null, false);
      const event = {
        prevented: false,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        preventDefault() {
          event.prevented = true;
        },
        target: closable,
        composedPath: () => [],
      };
      const onClick = (h.tree() as { props: Record<string, unknown> } | null)?.props['onClick'];
      if (typeof onClick !== 'function') throw new Error('ShadowSlide did not render an onClick handler');
      (onClick as (ev: unknown) => void)(event);
      expect(event.prevented).toBe(true);
      expect(h.onPick).toHaveBeenLastCalledWith('card', false);
      expect(h.onFocusSource).toHaveBeenLastCalledWith('card');
    } finally {
      h.unmount();
    }
  });

  it('non-free layout: the innermost [data-id] is still selected (top-level resolution is free-only)', async () => {
    const h = makeHarness({ layout: 'bullets', layoutInfo: { id: 'bullets' } });
    try {
      await h.flush();
      const slide = h.slideEl;
      const card = dataNode('card', slide);
      const h3 = dataNode('h3', card);
      h.click([h3, card, slide]);
      expect(h.onPick).toHaveBeenLastCalledWith('h3', false);
      expect(h.onFocusSource).toHaveBeenLastCalledWith('h3');
    } finally {
      h.unmount();
    }
  });

  it('free: a nested [data-id] inside a wrapper WITHOUT a top-level data-id ancestor falls back to the nearest [data-id]', async () => {
    const h = makeHarness({ layout: 'free' });
    try {
      await h.flush();
      const slide = h.slideEl;
      const wrapper = dataNode(null, slide);
      const orphan = dataNode('orphan', wrapper);
      h.click([orphan, wrapper, slide]);
      expect(h.onPick).toHaveBeenLastCalledWith('orphan', false);
      expect(h.onFocusSource).toHaveBeenLastCalledWith('orphan');
    } finally {
      h.unmount();
    }
  });
});

describe('T4.7b M9: ShadowSlide surface — setCanvasDirty / registerEditingFlush / flushEditing / page callbacks', () => {
  it('publishes editing/dirty/surface to the page, runs the registered flusher on flushEditing, resets on html change', async () => {
    const dirty: boolean[] = [];
    const editing: boolean[] = [];
    const states: Array<{ editing: boolean; dirty: boolean }> = [];
    const surfaces: Array<Record<string, unknown> | null> = [];
    const h = makeHarness({
      onCanvasDirty: (value: boolean) => dirty.push(value),
      onCanvasEditing: (value: boolean) => editing.push(value),
      onCanvasState: (value: { editing: boolean; dirty: boolean }) => states.push(value),
      onCanvasSurface: (value: Record<string, unknown> | null) => surfaces.push(value),
    });
    try {
      await h.flush();
      const s = h.surface();
      const api = surfaces.find((item) => item !== null) as
        | {
            flushEditing(): Promise<{ ok: boolean }>;
            isEditing(): boolean;
            isDirty(): boolean;
            setCanvasDirty(value: boolean): void;
          }
        | undefined;
      expect(api, 'onCanvasSurface(api) was called').toBeDefined();
      expect(typeof api?.flushEditing).toBe('function');
      expect(api?.isEditing()).toBe(false);
      expect(api?.isDirty()).toBe(false);
      expect(dirty).toEqual([]);
      expect(editing).toEqual([]);

      // typing: setCanvasDirty(true) → page callbacks + isDirty()
      s.setCanvasDirty(true);
      expect(dirty).toEqual([true]);
      expect(api?.isDirty()).toBe(true);
      expect(states.at(-1)).toEqual({ editing: false, dirty: true });
      // editing start/end are published at once (before any input — M10 status)
      s.setEditing(true);
      expect(editing).toEqual([true]);
      expect(states.at(-1)).toEqual({ editing: true, dirty: true });

      // the feature registers its commit+exit flusher; the page's flushEditing runs it
      let flushed = 0;
      s.registerEditingFlush(async () => {
        flushed += 1;
        s.setEditing(false);
        s.setCanvasDirty(false);
        return { ok: true };
      });
      const res = await s.flushEditing();
      expect(flushed).toBe(1);
      expect(res).toEqual({ ok: true });
      expect(editing).toEqual([true, false]);
      expect(dirty).toEqual([true, false]);
      expect(states.at(-1)).toEqual({ editing: false, dirty: false });
      expect(api?.isEditing()).toBe(false);
      expect(api?.isDirty()).toBe(false);

      // no flusher (outside editing / torn down) → resolves {ok:true} immediately
      s.registerEditingFlush(null);
      await expect(s.flushEditing()).resolves.toEqual({ ok: true });

      // html change tears the feature effect down: api announced as null, flags reset,
      // and a stale editing/dirty state is published as false.
      s.setEditing(true);
      s.setCanvasDirty(true);
      editing.length = 0;
      dirty.length = 0;
      surfaces.length = 0;
      h.setProps({ parsed: { ok: true, styles: [], body: '<p data-id="b">B</p>', error: null } });
      await h.flush();
      expect(surfaces).toContain(null);
      expect(editing.at(-1)).toBe(false);
      expect(dirty.at(-1)).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('a throwing page callback or flusher never breaks the canvas: flushEditing resolves {ok:false}', async () => {
    const h = makeHarness({
      onCanvasDirty: () => {
        throw new Error('page bug');
      },
    });
    try {
      await h.flush();
      const s = h.surface();
      expect(() => s.setCanvasDirty(true)).not.toThrow();
      s.registerEditingFlush(() => {
        throw new Error('flush bug');
      });
      const res = await s.flushEditing();
      expect(res.ok).toBe(false);
      expect(res.error).toBeInstanceOf(Error);
    } finally {
      h.unmount();
    }
  });
});

describe('T4.7b M5/M11: overlay is not aria-hidden and the host carries --prs-inv-scale = 1/scale', () => {
  it('the overlay portal has no aria-hidden; the host inline style mirrors 1/scale (ResizeObserver scale prop)', async () => {
    const h = makeHarness({ scale: 0.35 });
    try {
      await h.flush();
      const tree = h.tree();
      expect(tree?.props['style']).toMatchObject({ '--prs-inv-scale': '2.857143' });
      const overlay = findRendered(tree, 'prs-canvas-overlay');
      expect(overlay, 'overlay element rendered').not.toBeNull();
      expect(overlay?.props['aria-hidden']).toBeUndefined();
      // the host itself stays aria-disabled only in readOnly (not set here)
      expect(tree?.props['aria-disabled']).toBeUndefined();
      // scale 1 → 1
      h.setProps({ scale: 1 });
      await h.flush();
      expect(h.tree()?.props['style']).toMatchObject({ '--prs-inv-scale': '1' });
    } finally {
      h.unmount();
    }
  });
});
