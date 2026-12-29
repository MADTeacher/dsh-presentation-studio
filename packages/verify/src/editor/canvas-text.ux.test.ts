/**
 * T4.7b M9 / M11 — canvas-text side of the page contract and accessibility:
 *   - `surface.setCanvasDirty(bool)` is published on input (true) and cleared
 *     when the text is committed / editing ends (false);
 *   - `surface.registerEditingFlush(fn)` is called on install and cleared on
 *     dispose; the page's `surface.flushEditing()` (Ctrl+S) commits the current
 *     contenteditable as ONE `replaceRange`, leaves editing and resolves
 *     `{ok:true}` — a host error resolves `{ok:false}` and keeps editing;
 *   - the `aria-live` status region (in the overlay, not aria-hidden) announces
 *     the canvas editing mode on entry and on exit.
 *
 * VM: REAL feature fragments + REAL sanitizer over the HTML-parser/DOM/Selection
 * shim (`canvas-text.vm-real.helpers.ts`), fake surface exposing the new seam.
 */
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { buildRealSanitizerVmScript } from './canvas-text.vm-real.helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

interface VmNode {
  nodeType: number;
  localName?: string;
  textContent: string;
  className?: string;
  children?: VmNode[];
  getAttribute?(name: string): string | null;
  querySelector(selector: string): VmNode | null;
}
interface VmEditable {
  tag: string;
  id?: string;
  sourceRange: { start: number; end: number };
  contentRange: { start: number; end: number };
  domPath?: Array<{ tag: string; index: number }>;
}
interface VmState {
  source: string;
  hash: string;
  editables: VmEditable[];
  editing: boolean;
  pending: boolean;
}
interface VmSurface {
  overlayEl: VmNode & { children: VmNode[] };
  setCanvasDirty(value: boolean): void;
  isDirty(): boolean;
  flushEditing(): Promise<{ ok: boolean; error?: unknown }>;
}
interface VmHarness {
  doc: { activeElement: VmNode | null };
  slideEl: VmNode;
  state: VmState;
  calls: string[];
  notices: Array<{ kind: string; text: string }>;
  applyOpsCalls: Array<{ ops: Array<Record<string, unknown>>; opts: Record<string, unknown> }>;
  dirtyFlags: boolean[];
  flusherLog: string[];
  surface: VmSurface;
  target: VmNode | null;
  fire(type: string, event?: Record<string, unknown>): { defaultPrevented?: boolean };
  advance(ms: number): void;
  setText(el: VmNode, text: string): void;
  settle(): Promise<void>;
  dispose(): void;
}
interface VmConfig {
  source: string;
  hash?: string;
  editables: VmEditable[];
  elements?: Array<Record<string, unknown>>;
  domHtml: string;
  target: { tag: string; id?: string; index?: number };
  applyHost?: (ops: Array<Record<string, unknown>>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
}
interface VmApi {
  create(config: VmConfig): VmHarness;
}

function loadVm(): VmApi {
  const sandbox: Record<string, unknown> = {
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setImmediate,
    console: { log() {}, warn() {}, error() {} },
  };
  runInNewContext(buildRealSanitizerVmScript(), sandbox);
  return sandbox['__prsVm'] as unknown as VmApi;
}
const vm = loadVm();

const SOURCE = ['---', 'id: ux-slide', 'layout: free', 'title: T', '---', '<p data-id="p-1">Hello</p>', ''].join('\n');
const OPEN = '<p data-id="p-1">';
const START = SOURCE.indexOf(OPEN);
const CONTENT_START = START + OPEN.length;
const CONTENT_END = CONTENT_START + 'Hello'.length;

function open(config: Partial<VmConfig> = {}): VmHarness {
  return vm.create({
    source: SOURCE,
    editables: [
      {
        tag: 'p',
        id: 'p-1',
        domPath: [{ tag: 'p', index: 0 }],
        sourceRange: { start: START, end: CONTENT_END + '</p>'.length },
        contentRange: { start: CONTENT_START, end: CONTENT_END },
      },
    ],
    domHtml: '<div class="prs-slide"><p data-id="p-1">Hello</p></div>',
    target: { tag: 'p', id: 'p-1' },
    ...config,
  });
}

function liveRegion(h: VmHarness): VmNode | undefined {
  return h.surface.overlayEl.children.find((node) => node.getAttribute?.('data-prs-ct') === 'live');
}

describe('T4.7b M9: surface.setCanvasDirty / registerEditingFlush / flushEditing', () => {
  it('registers the editing flusher on install; dirty stays false through dblclick and becomes true on input', () => {
    const h = open();
    try {
      // install → registerEditingFlush(fn); no dirty publish yet.
      expect(h.flusherLog).toEqual(['fn']);
      expect(h.dirtyFlags).toEqual([]);
      const target = h.target;
      if (!target) throw new Error('target p not found');
      const dbl = h.fire('dblclick', { target });
      expect(dbl.defaultPrevented).toBe(true);
      expect(h.state.editing).toBe(true);
      // Entry publishes the clean state (false) — the flag is editing && dirty.
      expect(h.dirtyFlags.at(-1)).toBe(false);
      // Typing publishes true immediately (no debounce wait needed for the page).
      h.setText(target, 'Hello!');
      h.fire('input', { target });
      expect(h.dirtyFlags.at(-1)).toBe(true);
      expect(h.calls).toContain('setCanvasDirty:true');
      // Nothing was committed yet: no applyOps on input.
      expect(h.applyOpsCalls).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it('surface.flushEditing() (Ctrl+S) commits the current DOM as ONE replaceRange, leaves editing, resolves {ok:true} and clears dirty', async () => {
    const h = open();
    try {
      const target = h.target;
      if (!target) throw new Error('target p not found');
      h.fire('dblclick', { target });
      h.setText(target, 'Hello!');
      h.fire('input', { target });
      expect(h.dirtyFlags.at(-1)).toBe(true);
      expect(h.state.editing).toBe(true);

      const res = await h.surface.flushEditing();
      expect(res.ok).toBe(true);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.applyOpsCalls[0]!.ops).toEqual([{ op: 'replaceRange', start: CONTENT_START, end: CONTENT_END, text: 'Hello!' }]);
      expect(h.applyOpsCalls[0]!.opts).toEqual({ label: 't:textEditLabel' });
      expect(h.state.source).toContain('<p data-id="p-1">Hello!</p>');
      expect(h.state.editing).toBe(false);
      expect(h.dirtyFlags.at(-1)).toBe(false);
      // The live region reports the end of the editing mode.
      expect(liveRegion(h)?.textContent).toBe('t:textEditLiveEnd');
    } finally {
      h.dispose();
    }
  });

  it('flushEditing() outside editing resolves {ok:true} immediately and sends nothing', async () => {
    const h = open();
    try {
      const res = await h.surface.flushEditing();
      expect(res.ok).toBe(true);
      expect(h.applyOpsCalls).toHaveLength(0);
      expect(h.state.editing).toBe(false);
    } finally {
      h.dispose();
    }
  });

  it('a host error during flushEditing resolves {ok:false}, keeps editing and the typed text, dirty stays true', async () => {
    const h = open({
      applyHost: async () => ({ ok: false, error: { code: 'E019', message: 'invalid markup' } }),
    });
    try {
      const target = h.target;
      if (!target) throw new Error('target p not found');
      h.fire('dblclick', { target });
      h.setText(target, 'Hello!');
      h.fire('input', { target });
      const res = await h.surface.flushEditing();
      expect(res.ok).toBe(false);
      await h.settle();
      expect(h.state.editing).toBe(true);
      expect(target.textContent).toBe('Hello!');
      expect(h.dirtyFlags.at(-1)).toBe(true);
      expect(h.notices.some((n) => n.kind === 'error')).toBe(true);
    } finally {
      h.dispose();
    }
  });

  it('clear on exit: a blur commit publishes dirty=false; dispose unregisters the flusher', async () => {
    const h = open();
    const target = h.target;
    if (!target) throw new Error('target p not found');
    h.fire('dblclick', { target });
    h.setText(target, 'Hello!');
    h.fire('input', { target });
    expect(h.dirtyFlags.at(-1)).toBe(true);
    h.doc.activeElement = null;
    h.fire('focusout', { target, relatedTarget: null });
    h.advance(0);
    await h.settle();
    expect(h.state.editing).toBe(false);
    expect(h.dirtyFlags.at(-1)).toBe(false);
    h.dispose();
    expect(h.flusherLog.at(-1)).toBe('null');
  });
});

describe('T4.7b M11: aria-live status for the canvas editing mode', () => {
  it('creates a polite status region in the overlay at install and announces entering/leaving editing', async () => {
    const h = open();
    try {
      const region = liveRegion(h);
      expect(region, 'live region exists after install').toBeDefined();
      expect(region?.getAttribute?.('role')).toBe('status');
      expect(region?.getAttribute?.('aria-live')).toBe('polite');
      expect(region?.getAttribute?.('aria-atomic')).toBe('true');
      expect(region?.getAttribute?.('aria-hidden')).toBeNull();
      expect(region?.textContent).toBe('');
      const target = h.target;
      if (!target) throw new Error('target p not found');
      h.fire('dblclick', { target });
      expect(liveRegion(h)?.textContent).toBe('t:textEditLive');
      h.fire('keydown', { key: 'Escape', target });
      await h.settle();
      // Escape without changes exits editing and announces the end.
      expect(h.state.editing).toBe(false);
      expect(liveRegion(h)?.textContent).toBe('t:textEditLiveEnd');
    } finally {
      h.dispose();
    }
  });

  it('removes the live region on dispose', () => {
    const h = open();
    expect(liveRegion(h)).toBeDefined();
    h.dispose();
    expect(liveRegion(h)).toBeUndefined();
  });
});
