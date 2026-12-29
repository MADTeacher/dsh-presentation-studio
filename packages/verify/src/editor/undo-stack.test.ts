/**
 * T4.3 `test:edit-golden` — undo/redo store, hook, keyboard routing and the
 * snapshot mechanics (ADR-04 §3 as clarified for T4.3), in a DOM-less VM with a
 * fake workbench and a fake window.
 *
 * Store: record → undo stack, redo cleared, subscribers notified, entries are
 * not mutated, limit 50 (oldest drops), reset(reason) clears both, unsubscribe.
 * Hook (`useCanvasHistory`, real React-hook call order via the T1 harness):
 *   undo → saveSource(sourceBefore, {baseHash: hashAfter, historyOp:true})
 *   redo → saveSource(sourceAfter,  {baseHash: hashBefore, historyOp:true})
 *   success moves the entry between the stacks; canonical source/hash from the
 *   response update the moved entry; repeated undo finds an empty stack;
 *   hash mismatch → reset('stale') + notice, saveSource NOT called;
 *   E409 → reset('conflict') + notice; other host errors keep the entry and
 *   show a notice; busy/pending/workbench=null → disabled and no calls;
 *   local pending blocks a concurrent undo; a new record clears redo.
 * Keyboard: Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y outside editors preventDefault and
 * invoke undo/redo; `.cm-editor`, `.cm-content`, contenteditable, input,
 * textarea, select, composing, Alt and defaultPrevented are ignored; busy does
 * not interfere; the window listener is removed on unmount.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  createFakeWindow,
  createHookRuntime,
  flushAsync,
  loadUndoVm,
  readUndoSource,
  type FakeWindow,
  type HistoryEntry,
  type HistoryHookResult,
  type HookRuntime,
  type StoreState,
  type UndoVm,
} from './dnd-undo.helpers';

vi.setConfig({ testTimeout: 30_000 });

const S0 = 'source-before';
const S1 = 'source-after';
const S0C = 'source-before-canonical';
const S1C = 'source-after-canonical';
const H0 = 'hash-before';
const H1 = 'hash-after';
const H0C = 'hash-before-canonical';
const H1C = 'hash-after-canonical';

function entry(overrides: Partial<HistoryEntry> = {}): HistoryEntry {
  return {
    label: 'Перемещение перетаскиванием',
    ops: [{ op: 'moveElement', elementId: 'b2', beforeId: 'b1' }],
    inverse: [{ start: 0, end: 1, text: 'x' }],
    patches: [{ op: { op: 'moveElement' }, patches: [] }],
    sourceBefore: S0,
    sourceAfter: S1,
    hashBefore: H0,
    hashAfter: H1,
    at: 42,
    ...overrides,
  };
}

/* -------------------------------------------------------------------------- */
/* Keyboard event helpers                                                     */
/* -------------------------------------------------------------------------- */

interface FakeKeyEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  defaultPrevented: boolean;
  target: unknown;
  composedPath?: () => unknown[];
  prevented: boolean;
  preventDefault(): void;
}

function keyEvent(overrides: Partial<Omit<FakeKeyEvent, 'prevented' | 'preventDefault'>> = {}): FakeKeyEvent {
  const ev: FakeKeyEvent = {
    key: 'z',
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    defaultPrevented: false,
    target: { tagName: 'DIV', closest: () => null },
    prevented: false,
    preventDefault() {
      ev.prevented = true;
    },
    ...overrides,
  };
  return ev;
}

const editorTarget = (selector = '.cm-editor') => ({
  tagName: 'DIV',
  closest: (query: string) => (query.includes('.cm-editor') && selector === '.cm-editor' ? {} : query.includes('.cm-content') && selector === '.cm-content' ? {} : null),
});
const contentEditableTarget = {
  tagName: 'DIV',
  hasAttribute: (name: string) => name === 'contenteditable',
  getAttribute: (name: string) => (name === 'contenteditable' ? 'true' : null),
  closest: () => null,
};
const cmContentByClassTarget = {
  tagName: 'DIV',
  classList: { contains: (name: string) => name === 'cm-content' },
  closest: () => null,
};

/* -------------------------------------------------------------------------- */
/* Undo hook harness with a fake workbench                                     */
/* -------------------------------------------------------------------------- */

interface UndoHarness {
  vm: UndoVm;
  runtime: HookRuntime;
  window: FakeWindow;
  wbState: { hash: string; pending: boolean; source: string; editing: boolean };
  calls: Array<{ source: string; opts: Record<string, unknown> }>;
  notices: Array<{ kind?: string; text?: string }>;
  responses: Map<string, Record<string, unknown>>;
  responder: { current: null | ((source: string, opts: Record<string, unknown>) => unknown) };
  entry: HistoryEntry;
  result(): HistoryHookResult | null;
  setBusy(value: boolean): void;
  setWorkbench(value: Record<string, unknown> | null): void;
  setPending(value: boolean): void;
  setEditing(value: boolean): void;
  rerender(): void;
  unmount(): void;
}

function createUndoHarness(options: { workbench?: boolean; record?: boolean; hash?: string; source?: string; responses?: Record<string, Record<string, unknown>> } = {}): UndoHarness {
  const runtime = createHookRuntime();
  const window = createFakeWindow();
  const { vm } = loadUndoVm({ window, React: runtime.React });
  vm.prsUndoStore.reset('test');

  const wbState = { hash: options.hash ?? H1, pending: false, source: options.source ?? S1, editing: false };
  const calls: Array<{ source: string; opts: Record<string, unknown> }> = [];
  const notices: Array<{ kind?: string; text?: string }> = [];
  const responses = new Map<string, Record<string, unknown>>(
    Object.entries(options.responses ?? {
      [S0]: { ok: true, source: S0, hash: H0, changed: true },
      [S1]: { ok: true, source: S1, hash: H1, changed: true },
    }),
  );
  const responder: UndoHarness['responder'] = { current: null };
  const workbench: Record<string, unknown> = {
    getState: () => ({ hash: wbState.hash, pending: wbState.pending, source: wbState.source, editing: wbState.editing }),
    saveSource: (source: string, opts?: Record<string, unknown>) => {
      const callOpts = opts && typeof opts === 'object' ? opts : {};
      calls.push({ source, opts: callOpts });
      let raw: unknown;
      if (responder.current !== null) raw = responder.current(source, callOpts);
      else raw = responses.get(source) ?? { ok: false, error: { code: 'E410', message: `unexpected saveSource(${source})` } };
      return Promise.resolve(raw).then((res) => {
        if (res && typeof res === 'object' && (res as Record<string, unknown>)['ok'] === true) {
          const payload = res as Record<string, unknown>;
          if (typeof payload['source'] === 'string') wbState.source = payload['source'];
          if (typeof payload['hash'] === 'string') wbState.hash = payload['hash'];
        }
        return res;
      });
    },
    applyOps: () => Promise.resolve({ ok: true }),
  };

  let busy = false;
  let activeWorkbench: Record<string, unknown> | null = options.workbench === false ? null : workbench;
  let current: HistoryHookResult | null = null;
  const t = (key: string): string => vm.prsExtensions.extraDict.ru[key] ?? key;
  const setNotice = (notice: { kind?: string; text?: string }): void => {
    notices.push(notice);
  };
  runtime.setComponent(() => {
    current = vm.useCanvasHistory({ workbench: activeWorkbench, busy, t, setNotice });
  });
  runtime.render();

  if (options.record !== false) {
    vm.prsUndoStore.record(entry());
  }

  return {
    vm,
    runtime,
    window,
    wbState,
    calls,
    notices,
    responses,
    responder,
    entry: entry(),
    result(): HistoryHookResult | null {
      return current;
    },
    setBusy(value: boolean): void {
      busy = value;
      runtime.render();
    },
    setWorkbench(value: Record<string, unknown> | null): void {
      activeWorkbench = value;
      runtime.render();
    },
    setPending(value: boolean): void {
      wbState.pending = value;
      runtime.render();
    },
    setEditing(value: boolean): void {
      wbState.editing = value;
      runtime.render();
    },
    rerender(): void {
      runtime.render();
    },
    unmount(): void {
      runtime.unmount();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Store                                                                       */
/* -------------------------------------------------------------------------- */

describe('prsUndoStore — stacks, labels, subscribers, limit, reset', () => {
  it('record pushes undo, clears redo, stores the entry as-is (no mutation) and notifies with labels/depth', () => {
    const { vm } = loadUndoVm();
    const store = vm.prsUndoCreateStore();
    const seen: StoreState[] = [];
    const unsubscribe = store.subscribe((state) => seen.push(state));
    const e1 = entry({ label: 'A', sourceAfter: 'a1' });
    const e2 = entry({ label: 'B', sourceAfter: 'a2' });
    expect(store.record(e1)).toBe(true);
    expect(store.peekUndo()).toBe(e1);
    expect(store.getState()).toMatchObject({ canUndo: true, canRedo: false, undoLabel: 'A', redoLabel: null, depth: 1, redoDepth: 0, lastResetReason: null });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ canUndo: true, undoLabel: 'A', depth: 1 });
    store.record(e2);
    expect(store.getState()).toMatchObject({ canUndo: true, undoLabel: 'B', depth: 2 });
    expect(store.snapshot().undo).toEqual([e1, e2]);
    // commitUndo moves B to redo; record clears redo again.
    const moved = store.commitUndo();
    expect(moved).toBe(e2);
    expect(store.getState()).toMatchObject({ canUndo: true, canRedo: true, undoLabel: 'A', redoLabel: 'B', depth: 1, redoDepth: 1 });
    expect(store.peekRedo()).toBe(e2);
    store.record(entry({ label: 'C' }));
    expect(store.getState()).toMatchObject({ canUndo: true, canRedo: false, undoLabel: 'C', redoLabel: null, depth: 2, redoDepth: 0 });
    expect(store.peekRedo()).toBeNull();
    // record ignores non-objects; entries themselves are never modified.
    expect(store.record(null as unknown as HistoryEntry)).toBe(false);
    expect(e1).toEqual(entry({ label: 'A', sourceAfter: 'a1' }));
    unsubscribe();
  });

  it('moves entries between stacks with commitUndo/commitRedo, supports a replacement object and never mutates the original', () => {
    const { vm } = loadUndoVm();
    const store = vm.prsUndoCreateStore();
    const original = entry();
    const frozenCopy = JSON.parse(JSON.stringify(original)) as HistoryEntry;
    store.record(original);
    const replacement = { ...original, sourceBefore: S0C, hashBefore: H0C };
    const movedToRedo = store.commitUndo(replacement);
    expect(movedToRedo).toBe(replacement);
    expect(store.peekRedo()).toBe(replacement);
    expect(store.peekUndo()).toBeNull();
    expect(original).toEqual(frozenCopy);
    expect(store.commitUndo()).toBeNull();
    const redoReplacement = { ...replacement, sourceAfter: S1C, hashAfter: H1C };
    const movedToUndo = store.commitRedo(redoReplacement);
    expect(movedToUndo).toBe(redoReplacement);
    expect(store.peekUndo()).toBe(redoReplacement);
    expect(store.peekRedo()).toBeNull();
    expect(store.commitRedo()).toBeNull();
    expect(original).toEqual(frozenCopy);
  });

  it('limit 50: the 51st record drops the oldest undo entry; redo depth is bounded by the same limit; custom limit works', () => {
    expect(loadUndoVm().vm.PRS_CANVAS_HISTORY_LIMIT).toBe(50);
    const { vm } = loadUndoVm();
    const store = vm.prsUndoCreateStore();
    expect(store.limit).toBe(50);
    for (let i = 1; i <= 51; i += 1) store.record(entry({ label: `e${i}`, sourceAfter: `s${i}` }));
    const state = store.getState();
    expect(state.depth).toBe(50);
    expect(state.undoLabel).toBe('e51');
    const undo = store.snapshot().undo;
    expect(undo).toHaveLength(50);
    expect(undo[0]?.label).toBe('e2');
    expect(undo[49]?.label).toBe('e51');
    // Move 50 entries to redo → redo keeps 50; the 51st commit is impossible (undo empty).
    const small = vm.prsUndoCreateStore(3);
    expect(small.limit).toBe(3);
    for (let i = 1; i <= 5; i += 1) small.record(entry({ label: `s${i}` }));
    expect(small.snapshot().undo.map((item) => item.label)).toEqual(['s3', 's4', 's5']);
    small.commitUndo();
    small.commitUndo();
    small.commitUndo();
    expect(small.getState()).toMatchObject({ depth: 0, redoDepth: 3, canUndo: false, canRedo: true });
    expect(small.commitUndo()).toBeNull();
  });

  it('reset(reason) clears both stacks, notifies, records the reason; subscribe/unsubscribe; a throwing subscriber does not break others', () => {
    const { vm } = loadUndoVm();
    const store = vm.prsUndoCreateStore();
    store.record(entry({ label: 'A' }));
    store.record(entry({ label: 'B' }));
    store.commitUndo();
    expect(store.getState()).toMatchObject({ depth: 1, redoDepth: 1 });
    const states: StoreState[] = [];
    const unsubscribe = store.subscribe((state) => states.push(state));
    const bad = store.subscribe(() => {
      throw new Error('subscriber boom');
    });
    store.reset('external');
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ canUndo: false, canRedo: false, undoLabel: null, redoLabel: null, depth: 0, redoDepth: 0, lastResetReason: 'external' });
    expect(store.peekUndo()).toBeNull();
    expect(store.peekRedo()).toBeNull();
    expect(store.snapshot()).toEqual({ undo: [], redo: [] });
    bad();
    unsubscribe();
    store.record(entry({ label: 'C' }));
    expect(states).toHaveLength(1); // unsubscribed
    expect(store.getState().depth).toBe(1);
    // reset with no reason falls back to 'reset', and always notifies.
    store.reset();
    expect(store.getState().lastResetReason).toBe('reset');
    expect(store.getState().depth).toBe(0);
  });

  it('the singleton is prsExtensions.history; PRS_CANVAS_HISTORY is canvas-history; hook is wired; extraDict has the history notices', () => {
    const { vm } = loadUndoVm();
    expect(vm.PRS_CANVAS_HISTORY).toBe('canvas-history');
    expect(vm.prsUndoStore.id).toBe('canvas-history');
    expect(vm.prsExtensions.history).toBe(vm.prsUndoStore);
    expect(typeof vm.prsExtensions.history?.record).toBe('function');
    expect(typeof vm.prsExtensions.history?.reset).toBe('function');
    expect(vm.prsExtensions.historyHook).toBe(vm.useCanvasHistory);
    const ru = vm.prsExtensions.extraDict.ru;
    const en = vm.prsExtensions.extraDict.en;
    for (const key of ['historyStale', 'historyConflict', 'historyActionFailed']) {
      expect(typeof ru[key], `ru.${key}`).toBe('string');
      expect(ru[key]!.length).toBeGreaterThan(0);
      expect(typeof en[key], `en.${key}`).toBe('string');
      expect(en[key]!.length).toBeGreaterThan(0);
    }
    expect(ru['historyStale']).toContain('устарела');
    expect(ru['historyStale']).toContain('внешней правки');
  });

  it('hook source contract: saveSource snapshots + historyOp + baseHash, reset stale/conflict, window keydown with cleanup, no direct host commands/fetch/timers/colours', () => {
    const hook = readUndoSource('10-hook.js');
    const store = readUndoSource('00-store.js');
    const index = readUndoSource('index.js');
    for (const token of ["window.addEventListener('keydown'", "window.removeEventListener('keydown'", 'saveSource(source', 'baseHash: expectedHash', 'historyOp: true', "reset('stale')", "reset('conflict')", 'hashAfter', 'hashBefore', 'sourceBefore', 'sourceAfter', '.cm-editor', '[contenteditable="true"]', 'isComposing', 'defaultPrevented', 'preventDefault()']) {
      expect(hook, `hook contains ${token}`).toContain(token);
    }
    expect(hook).toContain('setNoticeRef');
    expect(index).toContain('prsExtensions.history = prsUndoStore');
    expect(index).toContain('prsExtensions.historyHook = useCanvasHistory');
    for (const [name, text] of [
      ['00-store.js', store],
      ['10-hook.js', hook],
      ['index.js', index],
    ] as const) {
      for (const banned of ['prsExecuteCommand', 'prs_slide_patch', 'prs_slide_source_put', 'fetch(', 'XMLHttpRequest', 'setTimeout', 'setInterval', 'eval(', 'new Function', 'document.body', 'http://', 'https://']) {
        expect(text, `${name} must not contain ${banned}`).not.toContain(banned);
      }
      expect(text, `${name}: literal hex colour`).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(text, `${name}: rgb/hsl colour`).not.toMatch(/\b(?:rgba?|hsla?)\(/);
    }
    // history.record is called by the workbench, never by the T4.3 undo hook itself.
    expect(hook).not.toContain('history.record');
    expect(store).not.toContain('prsExtensions.history =');
  });
});

/* -------------------------------------------------------------------------- */
/* Hook: undo/redo mechanics                                                   */
/* -------------------------------------------------------------------------- */

describe('useCanvasHistory — undo/redo through saveSource snapshots', () => {
  it('record → undo calls saveSource(sourceBefore, {baseHash:hashAfter, historyOp:true}); success moves to redo; second undo is empty; redo calls saveSource(sourceAfter, {baseHash:hashBefore, historyOp:true})', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      expect(h.result()?.canUndo).toBe(true);
      expect(h.result()?.canRedo).toBe(false);
      expect(h.result()?.pending).toBe(false);

      const undo1 = (await h.result()!.undo()) as { ok: boolean };
      expect(undo1.ok).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]?.source).toBe(S0);
      expect(h.calls[0]?.opts).toEqual({ baseHash: H1, historyOp: true });
      expect(h.wbState.hash).toBe(H0);
      expect(h.wbState.source).toBe(S0);
      expect(h.result()?.canUndo).toBe(false);
      expect(h.result()?.canRedo).toBe(true);
      expect(h.vm.prsUndoStore.peekUndo()).toBeNull();
      expect(h.vm.prsUndoStore.peekRedo()?.label).toBe('Перемещение перетаскиванием');
      expect(h.notices).toEqual([]);

      // A second undo finds an empty stack and writes nothing.
      const undo2 = (await h.result()!.undo()) as { ok: boolean; reason?: string };
      expect(undo2).toMatchObject({ ok: false, reason: 'empty' });
      expect(h.calls).toHaveLength(1);

      const redo1 = (await h.result()!.redo()) as { ok: boolean };
      expect(redo1.ok).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(2);
      expect(h.calls[1]?.source).toBe(S1);
      expect(h.calls[1]?.opts).toEqual({ baseHash: H0, historyOp: true });
      expect(h.wbState.hash).toBe(H1);
      expect(h.result()?.canUndo).toBe(true);
      expect(h.result()?.canRedo).toBe(false);
      expect(h.vm.prsUndoStore.peekUndo()?.label).toBe('Перемещение перетаскиванием');

      // Undo again after redo still has the same snapshot and hash.
      const undoAgain = (await h.result()!.undo()) as { ok: boolean };
      expect(undoAgain.ok).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(3);
      expect(h.calls[2]?.source).toBe(S0);
      expect(h.calls[2]?.opts).toEqual({ baseHash: H1, historyOp: true });
      expect(h.notices).toEqual([]);
    } finally {
      h.unmount();
    }
  });

  it('a new record clears redo (canRedo false) and records its own snapshot', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      await h.result()!.undo();
      await flushAsync();
      expect(h.result()?.canRedo).toBe(true);
      // A second canvas op arrives while the redo stack is non-empty.
      const second = entry({ label: 'Вторая операция', sourceBefore: S0, sourceAfter: S0C, hashBefore: H0, hashAfter: H0C });
      h.wbState.hash = H0C;
      h.wbState.source = S0C;
      h.vm.prsUndoStore.record(second);
      await flushAsync();
      expect(h.result()?.canRedo).toBe(false);
      expect(h.result()?.canUndo).toBe(true);
      expect(h.result()?.undoLabel).toBe('Вторая операция');
      const res = (await h.result()!.undo()) as { ok: boolean };
      expect(res.ok).toBe(true);
      await flushAsync();
      expect(h.calls[1]?.source).toBe(S0);
      expect(h.calls[1]?.opts).toEqual({ baseHash: H0C, historyOp: true });
    } finally {
      h.unmount();
    }
  });

  it('canonical response fields update the moved entry: redo uses the restored hash; original entry object is not mutated', async () => {
    const h = createUndoHarness({
      responses: {
        [S0]: { ok: true, source: S0C, hash: H0C, changed: true },
        [S1]: { ok: true, source: S1C, hash: H1C, changed: true },
      },
    });
    try {
      await flushAsync();
      const original = h.vm.prsUndoStore.peekUndo()!;
      const originalSnapshot = JSON.parse(JSON.stringify(original)) as HistoryEntry;
      expect((await h.result()!.undo()) as { ok: boolean }).toMatchObject({ ok: true });
      await flushAsync();
      expect(h.calls[0]).toEqual({ source: S0, opts: { baseHash: H1, historyOp: true } });
      const redoEntry = h.vm.prsUndoStore.peekRedo()!;
      expect(redoEntry).not.toBe(original);
      expect(redoEntry).toMatchObject({ sourceBefore: S0C, hashBefore: H0C, sourceAfter: S1, hashAfter: H1 });
      expect(original).toEqual(originalSnapshot); // never mutated
      // Redo checks the canonical hash of the restored state and then updates the after snapshot.
      expect((await h.result()!.redo()) as { ok: boolean }).toMatchObject({ ok: true });
      await flushAsync();
      expect(h.calls[1]).toEqual({ source: S1, opts: { baseHash: H0C, historyOp: true } });
      const undoEntry = h.vm.prsUndoStore.peekUndo()!;
      expect(undoEntry).toMatchObject({ sourceBefore: S0C, hashBefore: H0C, sourceAfter: S1C, hashAfter: H1C });
      expect(original).toEqual(originalSnapshot);
      expect(h.result()?.canRedo).toBe(false);
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Hook: stale hash / E409 / other errors                                      */
/* -------------------------------------------------------------------------- */

describe('useCanvasHistory — stale hash, E409 and other errors', () => {
  it('hash mismatch before undo → reset("stale"), notice «история устарела…», saveSource NOT called', async () => {
    const h = createUndoHarness({ hash: 'some-other-hash', source: 'other-source' });
    try {
      await flushAsync();
      expect(h.result()?.canUndo).toBe(true);
      const res = (await h.result()!.undo()) as { ok: boolean; reason?: string };
      expect(res).toMatchObject({ ok: false, reason: 'stale' });
      await flushAsync();
      expect(h.calls).toEqual([]);
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 0, redoDepth: 0, canUndo: false, canRedo: false, lastResetReason: 'stale' });
      expect(h.notices).toHaveLength(1);
      expect(h.notices[0]?.kind).toBe('error');
      expect(h.notices[0]?.text).toContain('устарела после внешней правки');
      expect(h.result()?.canUndo).toBe(false);
      expect(h.result()?.canRedo).toBe(false);
      // Nothing was written: the workbench hash/source are unchanged.
      expect(h.wbState.hash).toBe('some-other-hash');
      expect(h.wbState.source).toBe('other-source');
    } finally {
      h.unmount();
    }
  });

  it('hash mismatch before redo → reset("stale"), notice, saveSource NOT called', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      await h.result()!.undo();
      await flushAsync();
      expect(h.result()?.canRedo).toBe(true);
      h.wbState.hash = 'external-edit-hash';
      h.wbState.source = 'external-edit-source';
      const res = (await h.result()!.redo()) as { ok: boolean; reason?: string };
      expect(res).toMatchObject({ ok: false, reason: 'stale' });
      await flushAsync();
      expect(h.calls).toHaveLength(1); // only the earlier undo
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 0, redoDepth: 0, lastResetReason: 'stale' });
      expect(h.notices.at(-1)?.kind).toBe('error');
      expect(h.notices.at(-1)?.text).toContain('устарела');
      expect(h.result()?.canUndo).toBe(false);
      expect(h.result()?.canRedo).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('host E409 on undo → reset("conflict"), notice, entry cleared, nothing moved to redo', async () => {
    const h = createUndoHarness({
      responses: {
        [S0]: { ok: false, error: { code: 'E409', message: 'исходник изменён вне этого редактора', details: { expected: H1, actual: 'other' } } },
        [S1]: { ok: true, source: S1, hash: H1 },
      },
    });
    try {
      await flushAsync();
      const res = (await h.result()!.undo()) as { ok: boolean; reason?: string };
      expect(res).toMatchObject({ ok: false, reason: 'conflict' });
      await flushAsync();
      expect(h.calls).toHaveLength(1);
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 0, redoDepth: 0, canUndo: false, canRedo: false, lastResetReason: 'conflict' });
      expect(h.notices.at(-1)?.kind).toBe('error');
      expect(h.notices.at(-1)?.text).toContain('вне редактора');
      expect(h.result()?.canUndo).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('host E409 on redo → reset("conflict"), notice, redo stack cleared', async () => {
    const h = createUndoHarness({
      responses: {
        [S0]: { ok: true, source: S0, hash: H0 },
        [S1]: { ok: false, error: { code: 'E409', message: 'stale' } },
      },
    });
    try {
      await flushAsync();
      await h.result()!.undo();
      await flushAsync();
      const res = (await h.result()!.redo()) as { ok: boolean; reason?: string };
      expect(res).toMatchObject({ ok: false, reason: 'conflict' });
      await flushAsync();
      expect(h.calls).toHaveLength(2);
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 0, redoDepth: 0, lastResetReason: 'conflict' });
      expect(h.notices.at(-1)?.kind).toBe('error');
      expect(h.notices.at(-1)?.text).toContain('вне редактора');
    } finally {
      h.unmount();
    }
  });

  it('other host error → entry stays on the stack, notice carries the error text, retry succeeds', async () => {
    const h = createUndoHarness({
      responses: {
        [S0]: { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён' } },
        [S1]: { ok: true, source: S1, hash: H1 },
      },
    });
    try {
      await flushAsync();
      const before = h.vm.prsUndoStore.peekUndo();
      const res = (await h.result()!.undo()) as { ok: boolean; reason?: string };
      expect(res).toMatchObject({ ok: false, reason: 'error' });
      await flushAsync();
      expect(h.vm.prsUndoStore.peekUndo()).toBe(before);
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 1, redoDepth: 0, lastResetReason: null });
      expect(h.notices.at(-1)?.kind).toBe('error');
      expect(h.notices.at(-1)?.text).toContain('E019');
      expect(h.notices.at(-1)?.text).toContain('файл не изменён');
      expect(h.result()?.canUndo).toBe(true);
      // Retry after the host recovers.
      h.responses.set(S0, { ok: true, source: S0, hash: H0 });
      const retry = (await h.result()!.undo()) as { ok: boolean };
      expect(retry.ok).toBe(true);
      await flushAsync();
      expect(h.result()?.canUndo).toBe(false);
      expect(h.result()?.canRedo).toBe(true);
    } finally {
      h.unmount();
    }
  });

  it('a rejected saveSource promise is caught (E410 notice) and the entry stays', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      h.responder.current = () => Promise.reject(new Error('transport exploded'));
      const res = (await h.result()!.undo()) as { ok: boolean; reason?: string };
      expect(res).toMatchObject({ ok: false, reason: 'error' });
      await flushAsync();
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 1, redoDepth: 0 });
      expect(h.notices.at(-1)?.kind).toBe('error');
      expect(h.notices.at(-1)?.text).toContain('transport exploded');
      expect(h.result()?.canUndo).toBe(true);
    } finally {
      h.unmount();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Hook: busy / pending / workbench=null / subscription / cleanup              */
/* -------------------------------------------------------------------------- */

describe('useCanvasHistory — guards, pending, subscription and cleanup', () => {
  it('busy: canUndo/canRedo false and undo()/redo() do nothing (no saveSource)', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      expect(h.result()?.canUndo).toBe(true);
      h.setBusy(true);
      await flushAsync();
      expect(h.result()?.canUndo).toBe(false);
      expect(h.result()?.canRedo).toBe(false);
      const u = (await h.result()!.undo()) as { ok: boolean; reason?: string };
      expect(u).toMatchObject({ ok: false, reason: 'busy' });
      const r = (await h.result()!.redo()) as { ok: boolean; reason?: string };
      expect(r).toMatchObject({ ok: false, reason: 'busy' });
      expect(h.calls).toEqual([]);
      expect(h.notices).toEqual([]);
      h.setBusy(false);
      await flushAsync();
      expect(h.result()?.canUndo).toBe(true);
    } finally {
      h.unmount();
    }
  });

  it('workbench.pending: disabled + undo() no-op; workbench === null: disabled, no throw', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      h.setPending(true);
      await flushAsync();
      expect(h.result()?.pending).toBe(true);
      expect(h.result()?.canUndo).toBe(false);
      expect(h.result()?.canRedo).toBe(false);
      expect(await h.result()!.undo()).toMatchObject({ ok: false, reason: 'pending' });
      expect(h.calls).toEqual([]);
      h.setPending(false);
      await flushAsync();
      expect(h.result()?.pending).toBe(false);
      expect(h.result()?.canUndo).toBe(true);
    } finally {
      h.unmount();
    }
    const none = createUndoHarness({ workbench: false });
    try {
      await flushAsync();
      // Even with a non-empty store the hook must be disabled without a workbench.
      none.vm.prsUndoStore.record(entry());
      none.rerender();
      await flushAsync();
      expect(none.result()?.canUndo).toBe(false);
      expect(none.result()?.canRedo).toBe(false);
      const res = (await none.result()!.undo()) as { ok: boolean; reason?: string };
      expect(res).toMatchObject({ ok: false, reason: 'unavailable' });
      expect(none.calls).toEqual([]);
    } finally {
      none.unmount();
    }
  });

  it('local pending: a concurrent undo() while saveSource is in flight is ignored and only one write happens', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      let resolveWrite: ((value: Record<string, unknown>) => void) | null = null;
      const deferred = new Promise<Record<string, unknown>>((resolve) => {
        resolveWrite = resolve;
      });
      h.responder.current = () => deferred;
      const first = h.result()!.undo() as Promise<{ ok: boolean }>;
      // pendingRef is set synchronously before awaiting saveSource.
      const second = (await h.result()!.undo()) as { ok: boolean; reason?: string };
      expect(second).toMatchObject({ ok: false, reason: 'pending' });
      expect(h.calls).toHaveLength(1);
      (resolveWrite as unknown as (value: Record<string, unknown>) => void)({ ok: true, source: S0, hash: H0 });
      expect((await first).ok).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(1);
      expect(h.wbState.hash).toBe(H0);
      expect(h.result()?.canRedo).toBe(true);
      expect(h.result()?.pending).toBe(false);
    } finally {
      h.unmount();
    }
  });

  it('store notifications re-render the hook: record enables undo, reset disables it; unmount unsubscribes', async () => {
    const h = createUndoHarness({ record: false });
    const initialRenders = h.runtime.effectCount();
    try {
      await flushAsync();
      expect(h.result()?.canUndo).toBe(false);
      h.vm.prsUndoStore.record(entry({ label: 'A' }));
      await flushAsync();
      expect(h.result()?.canUndo).toBe(true);
      expect(h.result()?.undoLabel).toBe('A');
      h.vm.prsUndoStore.record(entry({ label: 'B' }));
      await flushAsync();
      expect(h.result()?.undoLabel).toBe('B');
      h.vm.prsUndoStore.reset('source-edited');
      await flushAsync();
      expect(h.result()?.canUndo).toBe(false);
      expect(h.result()?.canRedo).toBe(false);
      expect(initialRenders).toBeGreaterThan(0);
    } finally {
      h.unmount();
    }
    // After unmount, notifications must not throw or schedule anything.
    expect(() => h.vm.prsUndoStore.record(entry())).not.toThrow();
    await flushAsync();
  });
});

/* -------------------------------------------------------------------------- */
/* Keyboard: pure helpers + hook listener                                      */
/* -------------------------------------------------------------------------- */

describe('keyboard routing helpers', () => {
  it('prsUndoKeyboardIntent: Ctrl/Cmd+Z → undo, +Shift → redo, Ctrl/Cmd+Y → redo; modifiers/other keys ignored', () => {
    const { vm } = loadUndoVm();
    expect(vm.prsUndoKeyboardIntent(keyEvent())).toBe('undo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'Z' }))).toBe('undo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ metaKey: true, ctrlKey: false }))).toBe('undo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ shiftKey: true }))).toBe('redo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'Z', shiftKey: true }))).toBe('redo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'y', shiftKey: false }))).toBe('redo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'Y', metaKey: true, ctrlKey: false }))).toBe('redo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'z', ctrlKey: false }))).toBeNull();
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'z', altKey: true }))).toBeNull();
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'z', isComposing: true }))).toBeNull();
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'z', defaultPrevented: true }))).toBeNull();
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'a' }))).toBeNull();
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'y', ctrlKey: false, metaKey: false }))).toBeNull();
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'z', ctrlKey: false, metaKey: false, shiftKey: true }))).toBeNull();
    expect(vm.prsUndoKeyboardIntent(null)).toBeNull();
  });

  it('prsUndoIsEditableTarget: .cm-editor/.cm-content (closest or class), contenteditable, input/textarea/select, ancestors; plain canvas target is not editable', () => {
    const { vm } = loadUndoVm();
    expect(vm.prsUndoIsEditableTarget(editorTarget())).toBe(true);
    expect(vm.prsUndoIsEditableTarget(editorTarget('.cm-content'))).toBe(true);
    expect(vm.prsUndoIsEditableTarget(cmContentByClassTarget)).toBe(true);
    expect(vm.prsUndoIsEditableTarget(contentEditableTarget)).toBe(true);
    expect(vm.prsUndoIsEditableTarget({ tagName: 'INPUT', closest: () => null })).toBe(true);
    expect(vm.prsUndoIsEditableTarget({ tagName: 'TEXTAREA', closest: () => null })).toBe(true);
    expect(vm.prsUndoIsEditableTarget({ tagName: 'SELECT', closest: () => null })).toBe(true);
    // contenteditable="false" is not an editor.
    expect(
      vm.prsUndoIsEditableTarget({
        tagName: 'DIV',
        hasAttribute: (name: string) => name === 'contenteditable',
        getAttribute: () => 'false',
        closest: () => null,
      }),
    ).toBe(false);
    // Ancestor chain (no closest()): span inside an element with isContentEditable.
    const editableParent = { tagName: 'DIV', isContentEditable: true, closest: () => null };
    expect(vm.prsUndoIsEditableTarget({ tagName: 'SPAN', parentElement: editableParent, closest: () => null })).toBe(true);
    // Ancestor chain via classList: span inside .cm-editor.
    const cmParent = { tagName: 'DIV', classList: { contains: (name: string) => name === 'cm-editor' }, closest: () => null };
    expect(vm.prsUndoIsEditableTarget({ tagName: 'SPAN', parentElement: cmParent, closest: () => null })).toBe(true);
    expect(vm.prsUndoIsEditableTarget({ tagName: 'LI', closest: () => null })).toBe(false);
    expect(vm.prsUndoIsEditableTarget(null)).toBe(false);
    expect(vm.prsUndoIsEditableTarget({ tagName: 'DIV' })).toBe(false);
  });

  it('B3 composedPath: keydown inside shadow contenteditable (retargeted target = host) is ignored; plain path still acts; throwing/absent composedPath falls back to target', () => {
    const { vm } = loadUndoVm();
    const hostTarget = { tagName: 'DIV', closest: () => null };
    // Shadow DOM retargets event.target to the host, but composedPath() still
    // contains the inner contenteditable (and its ancestors inside the shadow root).
    const shadowEditable = keyEvent({
      target: hostTarget,
      composedPath: () => [contentEditableTarget, { tagName: 'P', closest: () => null }, hostTarget, { tagName: 'BODY' }],
    });
    expect(vm.prsUndoKeyboardIntent(shadowEditable)).toBeNull();
    // A CodeMirror editor anywhere on the path counts too.
    expect(vm.prsUndoKeyboardIntent(keyEvent({ target: hostTarget, composedPath: () => [{ tagName: 'SPAN', closest: () => null }, editorTarget(), hostTarget] }))).toBeNull();
    // Path without any editable node: behaves exactly as before (canvas undo).
    expect(vm.prsUndoKeyboardIntent(keyEvent({ target: hostTarget, composedPath: () => [{ tagName: 'LI', closest: () => null }, hostTarget, { tagName: 'BODY' }] }))).toBe('undo');
    // composedPath absent or throwing → fallback to the event target.
    expect(vm.prsUndoKeyboardIntent(keyEvent({ target: hostTarget }))).toBe('undo');
    expect(
      vm.prsUndoKeyboardIntent(
        keyEvent({
          target: hostTarget,
          composedPath: () => {
            throw new Error('composedPath unavailable');
          },
        }),
      ),
    ).toBe('undo');
    expect(vm.prsUndoKeyboardIntent(keyEvent({ target: contentEditableTarget, composedPath: () => [] }))).toBeNull();
    // A non-Ctrl key inside an editable stays null as well.
    expect(vm.prsUndoKeyboardIntent(keyEvent({ key: 'a', target: hostTarget, composedPath: () => [contentEditableTarget, hostTarget] }))).toBeNull();
  });

  it('prsUndoHandleKeydown: calls preventDefault + undo/redo outside editors; ignores busy without preventDefault; ignores editable targets', () => {
    const { vm } = loadUndoVm();
    const calls: string[] = [];
    const opts = { busy: false, undo: () => calls.push('undo'), redo: () => calls.push('redo') };
    const evUndo = keyEvent();
    expect(vm.prsUndoHandleKeydown(evUndo, opts)).toBe('undo');
    expect(evUndo.prevented).toBe(true);
    expect(calls).toEqual(['undo']);
    const evRedo = keyEvent({ shiftKey: true });
    expect(vm.prsUndoHandleKeydown(evRedo, opts)).toBe('redo');
    expect(evRedo.prevented).toBe(true);
    const evY = keyEvent({ key: 'y' });
    expect(vm.prsUndoHandleKeydown(evY, opts)).toBe('redo');
    expect(evY.prevented).toBe(true);
    expect(calls).toEqual(['undo', 'redo', 'redo']);

    const busyEvent = keyEvent();
    expect(vm.prsUndoHandleKeydown(busyEvent, { ...opts, busy: true })).toBeNull();
    expect(busyEvent.prevented).toBe(false);
    expect(calls).toEqual(['undo', 'redo', 'redo']);

    const editorEvent = keyEvent({ target: editorTarget() });
    expect(vm.prsUndoHandleKeydown(editorEvent, opts)).toBeNull();
    expect(editorEvent.prevented).toBe(false);
    const ceEvent = keyEvent({ target: contentEditableTarget });
    expect(vm.prsUndoHandleKeydown(ceEvent, opts)).toBeNull();
    expect(ceEvent.prevented).toBe(false);
    const inputEvent = keyEvent({ target: { tagName: 'INPUT', closest: () => null } });
    expect(vm.prsUndoHandleKeydown(inputEvent, opts)).toBeNull();
    expect(inputEvent.prevented).toBe(false);
    const preventedEvent = keyEvent({ defaultPrevented: true });
    expect(vm.prsUndoHandleKeydown(preventedEvent, opts)).toBeNull();
    expect(preventedEvent.prevented).toBe(false);
    const altEvent = keyEvent({ altKey: true });
    expect(vm.prsUndoHandleKeydown(altEvent, opts)).toBeNull();
    expect(altEvent.prevented).toBe(false);
    const composingEvent = keyEvent({ isComposing: true });
    expect(vm.prsUndoHandleKeydown(composingEvent, opts)).toBeNull();
    expect(composingEvent.prevented).toBe(false);
    // B3: retargeted shadow-root contenteditable (composedPath) → no preventDefault, no undo.
    const hostTarget = { tagName: 'DIV', closest: () => null };
    const shadowEditableEvent = keyEvent({ target: hostTarget, composedPath: () => [contentEditableTarget, hostTarget] });
    expect(vm.prsUndoHandleKeydown(shadowEditableEvent, opts)).toBeNull();
    expect(shadowEditableEvent.prevented).toBe(false);
    // B3: workbench reports editing=true → no preventDefault, no canvas undo.
    const editingEvent = keyEvent();
    expect(vm.prsUndoHandleKeydown(editingEvent, { ...opts, editing: true })).toBeNull();
    expect(editingEvent.prevented).toBe(false);
    expect(calls).toEqual(['undo', 'redo', 'redo']);
  });
});

describe('useCanvasHistory — window keydown listener', () => {
  it('Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y route to undo/redo, preventDefault, and call saveSource with snapshots', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      expect(h.window.count('keydown')).toBe(1);

      const undoEvent = keyEvent();
      h.window.dispatch('keydown', undoEvent);
      expect(undoEvent.prevented).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(1);
      expect(h.calls[0]).toEqual({ source: S0, opts: { baseHash: H1, historyOp: true } });
      expect(h.wbState.hash).toBe(H0);
      expect(h.result()?.canRedo).toBe(true);

      const redoEvent = keyEvent({ shiftKey: true });
      h.window.dispatch('keydown', redoEvent);
      expect(redoEvent.prevented).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(2);
      expect(h.calls[1]).toEqual({ source: S1, opts: { baseHash: H0, historyOp: true } });
      expect(h.wbState.hash).toBe(H1);

      // Ctrl+Z again (undo), then Ctrl+Y (redo).
      h.window.dispatch('keydown', keyEvent());
      await flushAsync();
      expect(h.calls).toHaveLength(3);
      expect(h.calls[2]).toEqual({ source: S0, opts: { baseHash: H1, historyOp: true } });
      const yEvent = keyEvent({ key: 'y' });
      h.window.dispatch('keydown', yEvent);
      expect(yEvent.prevented).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(4);
      expect(h.calls[3]).toEqual({ source: S1, opts: { baseHash: H0, historyOp: true } });
      expect(h.notices).toEqual([]);
    } finally {
      h.unmount();
    }
  });

  it('ignores events from .cm-editor/.cm-content/contenteditable/input (no preventDefault, no write)', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      const targets: Array<[string, unknown]> = [
        ['cm-editor', editorTarget()],
        ['cm-content', cmContentByClassTarget],
        ['contenteditable', contentEditableTarget],
        ['input', { tagName: 'INPUT', closest: () => null }],
        ['textarea', { tagName: 'TEXTAREA', closest: () => null }],
        ['select', { tagName: 'SELECT', closest: () => null }],
      ];
      for (const [name, target] of targets) {
        const ev = keyEvent({ target });
        h.window.dispatch('keydown', ev);
        expect(ev.prevented, name).toBe(false);
        await flushAsync();
        expect(h.calls, name).toEqual([]);
        expect(h.vm.prsUndoStore.getState().depth, name).toBe(1);
      }
      // A normal event still works afterwards.
      const ev = keyEvent();
      h.window.dispatch('keydown', ev);
      expect(ev.prevented).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(1);
    } finally {
      h.unmount();
    }
  });

  it('B3: ignores a retargeted shadow-root contenteditable via composedPath and a workbench reporting editing=true (no preventDefault, no write); outside editing undo works again', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      const hostTarget = { tagName: 'DIV', closest: () => null };
      const shadowEvent = keyEvent({
        target: hostTarget,
        composedPath: () => [contentEditableTarget, { tagName: 'P', closest: () => null }, hostTarget, { tagName: 'BODY' }],
      });
      h.window.dispatch('keydown', shadowEvent);
      expect(shadowEvent.prevented).toBe(false);
      await flushAsync();
      expect(h.calls).toEqual([]);
      expect(h.vm.prsUndoStore.getState().depth).toBe(1);

      // Workbench reports editing (T4.2 canvas text): even a plain target is left to the browser.
      h.setEditing(true);
      await flushAsync();
      const editingEvent = keyEvent();
      h.window.dispatch('keydown', editingEvent);
      expect(editingEvent.prevented).toBe(false);
      await flushAsync();
      expect(h.calls).toEqual([]);
      expect(h.vm.prsUndoStore.getState().depth).toBe(1);

      // Leaving editing restores canvas undo.
      h.setEditing(false);
      await flushAsync();
      const normal = keyEvent();
      h.window.dispatch('keydown', normal);
      expect(normal.prevented).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(1);
      expect(h.vm.prsUndoStore.getState().depth).toBe(0);
      expect(h.notices).toEqual([]);
    } finally {
      h.unmount();
    }
  });

  it('busy: keydown is left to the browser (no preventDefault, no undo call); Alt/composing/defaultPrevented are ignored too', async () => {
    const h = createUndoHarness();
    try {
      await flushAsync();
      h.setBusy(true);
      await flushAsync();
      const busyEvent = keyEvent();
      h.window.dispatch('keydown', busyEvent);
      expect(busyEvent.prevented).toBe(false);
      await flushAsync();
      expect(h.calls).toEqual([]);
      expect(h.vm.prsUndoStore.getState().depth).toBe(1);
      h.setBusy(false);
      await flushAsync();
      for (const ev of [keyEvent({ altKey: true }), keyEvent({ isComposing: true }), keyEvent({ defaultPrevented: true })]) {
        h.window.dispatch('keydown', ev);
        expect(ev.prevented).toBe(false);
      }
      await flushAsync();
      expect(h.calls).toEqual([]);
      const normal = keyEvent();
      h.window.dispatch('keydown', normal);
      expect(normal.prevented).toBe(true);
      await flushAsync();
      expect(h.calls).toHaveLength(1);
    } finally {
      h.unmount();
    }
  });

  it('unmount removes the window listener; dispatching afterwards does nothing', async () => {
    const h = createUndoHarness();
    await flushAsync();
    expect(h.window.count('keydown')).toBe(1);
    h.unmount();
    expect(h.window.count('keydown')).toBe(0);
    const ev = keyEvent();
    h.window.dispatch('keydown', ev);
    expect(ev.prevented).toBe(false);
    await flushAsync();
    expect(h.calls).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* T7.4 m7 — native contenteditable undo/redo bridge (store.recordNative)      */
/* -------------------------------------------------------------------------- */

describe('T7.4 m7 — native Ctrl+Z/Ctrl+Shift+Z inside the canvas contenteditable updates the toolbar stacks', () => {
  /*
   * While the owner edits text in the canvas, Ctrl+Z is the browser's native
   * undo (the hook stands aside when `editing === true`). The DOM reverts the
   * typed character and canvas-text flushes the difference as one replaceRange;
   * the workbench records that transition as S1/H1 → S0/H0. It is NOT a new
   * undo step: the native undo CONSUMED the top edit(s) of the undo stack, so the
   * bridge pops them and normalises the transition into a redo entry (before =
   * current S0/H0, after = typed S1/H1). «Повторить» becomes active and restores
   * S1; «Отменить» is disabled when nothing older is left.
   */
  const label = 'Правка текста в канве';

  it('recordNative("undo"): pops the undone edit from undo, pushes the normalised redo entry; original entry is not mutated', () => {
    const { vm } = loadUndoVm();
    const store = vm.prsUndoStore;
    store.reset('test');
    // A normal canvas edit: typed text S0/H0 → S1/H1 (one undo step on the toolbar).
    store.record(entry({ label: 'A', sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 }));
    // Native Ctrl+Z: the flush recorded the transition S1/H1 → S0/H0 (sourceBefore = typed state).
    const nativeUndo = entry({ label, sourceBefore: S1, hashBefore: H1, sourceAfter: S0, hashAfter: H0 });
    expect(store.recordNative(nativeUndo, 'undo')).toBe(true);
    // The native undo consumed the only edit: nothing is left to undo, and the
    // transition becomes the redo entry normalised to the hook's snapshot shape
    // (hashBefore = the current hash H0, after = the typed S1/H1).
    expect(store.getState()).toMatchObject({
      canUndo: false,
      canRedo: true,
      depth: 0,
      redoDepth: 1,
      undoLabel: null,
      redoLabel: label,
    });
    expect(store.snapshot().undo).toEqual([]);
    expect(store.peekRedo()).toMatchObject({ label, sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 });
    // The entry passed by the workbench is never mutated.
    expect(nativeUndo).toMatchObject({ sourceBefore: S1, hashBefore: H1, sourceAfter: S0, hashAfter: H0 });
    // Invalid input is ignored like record().
    expect(store.recordNative(null as never, 'undo')).toBe(false);
  });

  it('recordNative("undo") with an older edit below: pops only the undone suffix and keeps the earlier undo step', () => {
    const S2 = 'source-after-2';
    const H2 = 'hash-after-2';
    const { vm } = loadUndoVm();
    const store = vm.prsUndoStore;
    store.reset('test');
    store.record(entry({ label: 'A', sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 }));
    store.record(entry({ label: 'B', sourceBefore: S1, hashBefore: H1, sourceAfter: S2, hashAfter: H2 }));
    // Native undo S2/H2 → S1/H1: B is consumed, A stays available; the redo restores S2.
    expect(store.recordNative(entry({ label, sourceBefore: S2, hashBefore: H2, sourceAfter: S1, hashAfter: H1 }), 'undo')).toBe(true);
    expect(store.getState()).toMatchObject({ canUndo: true, canRedo: true, depth: 1, redoDepth: 1, undoLabel: 'A', redoLabel: label });
    expect(store.snapshot().undo.map((item) => item.label)).toEqual(['A']);
    expect(store.peekRedo()).toMatchObject({ sourceBefore: S1, hashBefore: H1, sourceAfter: S2, hashAfter: H2 });
  });

  it('recordNative("redo"): a native redo pops the redo entry back onto undo; with no redo entry it falls back to a normal record', () => {
    const { vm } = loadUndoVm();
    const store = vm.prsUndoStore;
    store.reset('test');
    store.record(entry({ label: 'A', sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 }));
    store.recordNative(entry({ label, sourceBefore: S1, hashBefore: H1, sourceAfter: S0, hashAfter: H0 }), 'undo');
    // Native Ctrl+Shift+Z / Ctrl+Y: DOM S0 → S1; the flush records S0/H0 → S1/H1.
    const nativeRedo = entry({ label, sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 });
    expect(store.recordNative(nativeRedo, 'redo')).toBe(true);
    expect(store.getState()).toMatchObject({ canUndo: true, canRedo: false, depth: 1, redoDepth: 0, undoLabel: label, redoLabel: null });
    expect(store.snapshot().undo.map((item) => item.label)).toEqual([label]);
    expect(store.peekUndo()).toMatchObject({ sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 });

    // Defensive: a native redo with an empty redo stack cannot be matched → plain record.
    const fresh = vm.prsUndoCreateStore(50);
    expect(fresh.recordNative(entry({ label: 'B', sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 }), 'redo')).toBe(true);
    expect(fresh.getState()).toMatchObject({ canUndo: true, canRedo: false, depth: 1, undoLabel: 'B' });
  });

  it('two native undos in a row stack the redo entries newest-first; toolbar redo walks S0 → S1 → S2 and undo goes back', async () => {
    const S2 = 'source-after-2';
    const H2 = 'hash-after-2';
    const h = createUndoHarness({
      record: false,
      hash: H2,
      source: S2,
      responses: {
        [S0]: { ok: true, source: S0, hash: H0, changed: true },
        [S1]: { ok: true, source: S1, hash: H1, changed: true },
        [S2]: { ok: true, source: S2, hash: H2, changed: true },
      },
    });
    try {
      // Two committed edits: S0→S1 (A) and S1→S2 (B).
      h.vm.prsUndoStore.record(entry({ label: 'A', sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 }));
      h.vm.prsUndoStore.record(entry({ label: 'B', sourceBefore: S1, hashBefore: H1, sourceAfter: S2, hashAfter: H2 }));
      await flushAsync();
      // Native undo #1: DOM S2→S1 (flush S2/H2 → S1/H1).
      h.wbState.source = S1;
      h.wbState.hash = H1;
      h.vm.prsUndoStore.recordNative(entry({ label, sourceBefore: S2, hashBefore: H2, sourceAfter: S1, hashAfter: H1 }), 'undo');
      await flushAsync();
      // Native undo #2: DOM S1→S0 (flush S1/H1 → S0/H0).
      h.wbState.source = S0;
      h.wbState.hash = H0;
      h.vm.prsUndoStore.recordNative(entry({ label, sourceBefore: S1, hashBefore: H1, sourceAfter: S0, hashAfter: H0 }), 'undo');
      await flushAsync();
      // Both native undos consumed their edits: nothing left to undo, two redo steps.
      expect(h.result()).toMatchObject({ canUndo: false, canRedo: true, undoLabel: null, redoLabel: label });
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 0, redoDepth: 2 });

      // Toolbar redo #1: S0/H0 → S1/H1 (baseHash = the current hash H0).
      const first = (await h.result()!.redo()) as { ok?: boolean };
      expect(first.ok).toBe(true);
      expect(h.calls.at(-1)).toEqual({ source: S1, opts: { baseHash: H0, historyOp: true } });
      expect(h.wbState).toMatchObject({ source: S1, hash: H1 });
      await flushAsync();
      expect(h.result()).toMatchObject({ canUndo: true, canRedo: true, undoLabel: label, redoLabel: label });
      // Toolbar redo #2: S1/H1 → S2/H2.
      const second = (await h.result()!.redo()) as { ok?: boolean };
      expect(second.ok).toBe(true);
      expect(h.calls.at(-1)).toEqual({ source: S2, opts: { baseHash: H1, historyOp: true } });
      expect(h.wbState).toMatchObject({ source: S2, hash: H2 });
      await flushAsync();
      expect(h.result()).toMatchObject({ canUndo: true, canRedo: false });
      // Undo now restores S1 from S2.
      const back = (await h.result()!.undo()) as { ok?: boolean };
      expect(back.ok).toBe(true);
      expect(h.calls.at(-1)).toEqual({ source: S1, opts: { baseHash: H2, historyOp: true } });
      expect(h.wbState).toMatchObject({ source: S1, hash: H1 });
    } finally {
      h.unmount();
    }
  });

  it('hook: after a native undo flush «Повторить» is active, redo() writes the typed snapshot with the current baseHash, and undo comes back', async () => {
    const h = createUndoHarness({ record: false });
    try {
      h.vm.prsUndoStore.record(entry({ label: 'A', sourceBefore: S0, hashBefore: H0, sourceAfter: S1, hashAfter: H1 }));
      await flushAsync();
      expect(h.result()).toMatchObject({ canUndo: true, canRedo: false });
      // Native Ctrl+Z already reverted the DOM and the host state is S0/H0.
      h.wbState.source = S0;
      h.wbState.hash = H0;
      h.vm.prsUndoStore.recordNative(entry({ label, sourceBefore: S1, hashBefore: H1, sourceAfter: S0, hashAfter: H0 }), 'undo');
      await flushAsync();
      // The native undo consumed the only edit: «Отменить» disabled, «Повторить» active.
      expect(h.result()).toMatchObject({ canUndo: false, canRedo: true, redoLabel: label });
      expect(h.vm.prsUndoStore.getState()).toMatchObject({ depth: 0, redoDepth: 1 });
      // Toolbar «Повторить» → the typed snapshot S1 with baseHash = current H0.
      const res = (await h.result()!.redo()) as { ok?: boolean };
      expect(res.ok).toBe(true);
      expect(h.calls).toEqual([{ source: S1, opts: { baseHash: H0, historyOp: true } }]);
      expect(h.wbState).toMatchObject({ source: S1, hash: H1 });
      await flushAsync();
      expect(h.result()).toMatchObject({ canUndo: true, canRedo: false });
      // And «Отменить» returns to S0 with baseHash = H1.
      const undoRes = (await h.result()!.undo()) as { ok?: boolean };
      expect(undoRes.ok).toBe(true);
      expect(h.calls.at(-1)).toEqual({ source: S0, opts: { baseHash: H1, historyOp: true } });
      expect(h.wbState).toMatchObject({ source: S0, hash: H0 });
    } finally {
      h.unmount();
    }
  });
});
