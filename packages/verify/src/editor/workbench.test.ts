/**
 * T4.1 `test:edit-golden` — VM test of `useSlideWorkbench` (`35-workbench.js`)
 * with a tiny hook runtime and a scripted host transport.
 *
 * Exercises the client data flow without a browser/DSH:
 *  - loadPreview → prs_slide_preview → onSlideData/onLint/onSlideError + state;
 *  - editor typing → 300 ms debounce → prs_slide_source_put with baseHash; echo
 *    clears dirty, history.reset('source-edited');
 *  - save errors (E019) keep the error/dirty state, notice, no state/html change;
 *    retry succeeds and clears the error/notice;
 *  - E409 → conflict banner state, keepMine, external reload adds history;
 *  - applyOps → prs_slide_patch + history.record entry, applyHistory, holdPreview;
 *    historyOp skips recording/reset; saveSource historyOp does not reset;
 *  - external poll (source_get): equal hash no-op, changed+clean reload,
 *    changed+dirty conflict, hostState.revision triggers an immediate digest check;
 *  - single in-flight queue: ops/save serialize, saves keep the latest doc and
 *    the next baseHash is the hash returned by the previous response;
 *  - busy cancels the debounce and blocks saving with E403; after busy→false
 *    the pending document is retried and a clean slide is reloaded.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { REPO_ROOT, sha256Hex } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const PARTS = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts');

/* -------------------------------------------------------------------------- */
/* Minimal hook runtime (useState/useRef/useCallback/useMemo/useEffect)        */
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

function createHookRuntime(): { React: Record<string, unknown>; setComponent: (fn: () => void) => void; render: () => void; unmount: () => void } {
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
    cursor = 0;
    component();
    for (const slot of slots) {
      if (slot.kind !== 'effect' || !slot.run) continue;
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
/* Fake timers (debounce 300 ms, poll 2000 ms)                                */
/* -------------------------------------------------------------------------- */

interface Timer {
  fn: () => void;
  at: number;
  interval?: number;
  id: number;
}

function createTimers(): { setTimeout: (fn: () => void, ms?: number) => number; clearTimeout: (id: number) => void; setInterval: (fn: () => void, ms?: number) => number; clearInterval: (id: number) => void; advance: (ms: number) => void; now: () => number; pending: () => number } {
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
        if (next.interval !== undefined) {
          next.at = current + next.interval;
        } else {
          timers.delete(next.id);
        }
        next.fn();
      }
      current = target;
    },
    now: () => current,
    pending: () => timers.size,
  };
}

/* -------------------------------------------------------------------------- */
/* Workbench VM harness                                                        */
/* -------------------------------------------------------------------------- */

interface Snapshot {
  deckId: string | null;
  slideId: string | null;
  loaded: boolean;
  loading: boolean;
  source: string;
  hash: string;
  elements: Array<Record<string, unknown>>;
  editables: Array<Record<string, unknown>>;
  boxes: Record<string, unknown>;
  layoutInfo: unknown;
  layout: string;
  lint: { errors: number; warnings: number; issues: unknown[] } | null;
  dirty: boolean;
  editing: boolean;
  canvasDirty: boolean;
  status: string;
  error: { code?: string; message?: string; details?: Record<string, unknown> } | null;
  conflict: { expected?: string; actual?: string } | null;
  pending: boolean;
  applySeq: number;
  applyHistory: boolean;
}

interface CallResult {
  ok: boolean;
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
  [key: string]: unknown;
}

interface WorkbenchApi {
  getState(): Snapshot;
  loadPreview(deckId: string, slideId: string, opts?: Record<string, unknown>): Promise<CallResult>;
  applyOps(ops: unknown[], opts?: Record<string, unknown>): Promise<CallResult>;
  saveSource(source: string, opts?: Record<string, unknown>): Promise<CallResult>;
  flushSave(): Promise<CallResult>;
  onEditorChange(doc: string): void;
  holdPreview(): () => void;
  reset(reason?: string): void;
  pollExternal(): Promise<void>;
  reloadFromDisk(): Promise<CallResult>;
  keepMine(): Promise<CallResult>;
  setCanvasDirty(value: boolean): void;
  setCanvasEditing(value: boolean): void;
  subscribe(fn: (snapshot: Snapshot) => void): () => void;
  pending: boolean;
  hash: string;
  source: string;
  slideId: string | null;
  layout: string;
}

interface HistoryRecord {
  label: string;
  ops: unknown[];
  inverse: unknown[];
  patches: unknown[];
  sourceBefore: string;
  sourceAfter: string;
  hashBefore: string;
  hashAfter: string;
  at: number;
}
interface HistoryStub {
  records: HistoryRecord[];
  nativeRecords: Array<{ entry: HistoryRecord; kind: string }>;
  resets: string[];
  record(entry: HistoryRecord): void;
  recordNative(entry: HistoryRecord, kind: string): void;
  reset(reason: string): void;
}

type Handler = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;

interface Harness {
  api: WorkbenchApi;
  runtime: ReturnType<typeof createHookRuntime>;
  timers: ReturnType<typeof createTimers>;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  notices: unknown[];
  slideData: Array<Record<string, unknown>>;
  slideErrors: unknown[];
  lints: Array<{ slideId: string; lint: unknown }>;
  history: HistoryStub;
  setHandler(handler: Handler): void;
  input: {
    ctx: Record<string, unknown>;
    sessionId: string;
    deckId: string;
    slideId: string;
    busy: boolean;
    hostState: unknown;
    setNotice: (notice: unknown) => void;
    t: (key: string, ...args: unknown[]) => string;
    onSlideData: (data: unknown) => void;
    onSlideError: (error: unknown) => void;
    onLint: (slideId: string, lint: unknown) => void;
  };
  render(): void;
}

const PRELUDE = readFileSync(join(PARTS, '00-prelude.js'), 'utf8');
const WORKBENCH = readFileSync(join(PARTS, '35-workbench.js'), 'utf8');
const WORKBENCH_CODE = `${PRELUDE}\n${WORKBENCH}\nglobalThis.__prsTest = { useSlideWorkbench: useSlideWorkbench, prsExtensions: prsExtensions };\n`;

function flush(): Promise<void> {
  return new Promise(function (resolve) {
    setImmediate(resolve);
  });
}

function makeHarness(handler: Handler): Harness {
  const timers = createTimers();
  const runtime = createHookRuntime();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const notices: unknown[] = [];
  const slideData: Array<Record<string, unknown>> = [];
  const slideErrors: unknown[] = [];
  const lints: Array<{ slideId: string; lint: unknown }> = [];
  const history: HistoryStub = {
    records: [],
    nativeRecords: [],
    resets: [],
    record(entry: HistoryRecord): void {
      history.records.push(entry);
    },
    recordNative(entry: HistoryRecord, kind: string): void {
      history.nativeRecords.push({ entry, kind });
    },
    reset(reason: string): void {
      history.resets.push(reason);
    },
  };
  let currentHandler: Handler = handler;
  const prsExecuteCommand = (ctx: unknown, sessionId: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    void ctx;
    void sessionId;
    calls.push({ name, args: JSON.parse(JSON.stringify(args)) as Record<string, unknown> });
    try {
      return Promise.resolve(currentHandler(name, args));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  const sandbox: Record<string, unknown> = {
    React: runtime.React,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval,
    prsExecuteCommand,
    console: { log() {}, warn() {}, error() {} },
  };
  runInNewContext(WORKBENCH_CODE, sandbox);
  const vm = sandbox['__prsTest'] as { useSlideWorkbench: (input: unknown) => WorkbenchApi; prsExtensions: { history: unknown; canvasFeatures: unknown[]; historyHook: unknown; extraDict: { ru: Record<string, string>; en: Record<string, string> } } };
  vm.prsExtensions.history = history;
  const input: Harness['input'] = {
    ctx: {},
    sessionId: 's1',
    deckId: 'd1',
    slideId: 's1',
    busy: false,
    hostState: null,
    setNotice: (notice: unknown) => {
      notices.push(notice);
    },
    t: (key: string, ...args: unknown[]) => (args.length > 0 ? `${key}:${args.join(',')}` : key),
    onSlideData: (data: unknown) => {
      slideData.push(data as Record<string, unknown>);
    },
    onSlideError: (error: unknown) => {
      slideErrors.push(error);
    },
    onLint: (slideId: string, lint: unknown) => {
      lints.push({ slideId, lint });
    },
  };
  let api: WorkbenchApi | null = null;
  runtime.setComponent(function () {
    api = vm.useSlideWorkbench(input);
  });
  runtime.render();
  return {
    get api(): WorkbenchApi {
      if (api === null) throw new Error('workbench not rendered');
      return api;
    },
    runtime,
    timers,
    calls,
    notices,
    slideData,
    slideErrors,
    lints,
    history,
    setHandler(next: Handler): void {
      currentHandler = next;
    },
    input,
    render(): void {
      runtime.render();
    },
  };
}

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                    */
/* -------------------------------------------------------------------------- */

const SRC = ['---', 'id: s1', 'layout: free', 'title: T', '---', '<p data-id="p-1">Hello</p>', ''].join('\n');
const SRC2 = SRC.replace('Hello', 'Hello (edited)');
const H1 = sha256Hex(SRC);
const H2 = sha256Hex(SRC2);
const H9 = '9'.repeat(64);
const LINT_OK = { errors: 0, warnings: 0, issues: [] };
const ELEMENTS = [{ id: 'p-1', kind: 'text', tag: 'p', locked: false, editable: true, sourceRange: { start: 63, end: 93 }, contentRange: { start: 76, end: 81 } }];

function previewEnv(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    deckId: 'd1',
    slideId: 's1',
    file: 'slides/01-x.html',
    layout: 'free',
    title: 'T',
    index: 0,
    source: SRC,
    hash: H1,
    elements: ELEMENTS,
    editables: [],
    layoutInfo: null,
    html: '<div class="prs-slide">v1</div>',
    width: 1920,
    height: 1080,
    lint: LINT_OK,
    boxes: { 'p-1': { left: 10, top: 20, width: 100, height: 40 } },
    ...over,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe('useSlideWorkbench (VM, scripted host)', () => {
  it('loadPreview applies preview + slide data/lint; typing debounces 300 ms then source_put; echo clears dirty and resets source-edited history', async () => {
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_source_put') return previewEnv({ source: SRC2, hash: H2, html: '<div class="prs-slide">v2</div>' });
      throw new Error(`unexpected ${name}`);
    });
    try {
      const res = await h.api.loadPreview('d1', 's1');
      await flush();
      expect(res.ok).toBe(true);
      expect(h.calls.map((call) => call.name)).toEqual(['prs_slide_preview']);
      expect(h.slideData.at(-1)).toMatchObject({ slideId: 's1', html: '<div class="prs-slide">v1</div>', width: 1920, height: 1080 });
      expect(h.slideErrors).toEqual([null]);
      expect(h.lints.at(-1)).toEqual({ slideId: 's1', lint: LINT_OK });
      expect(h.history.resets).toContain('slide');
      let state = h.api.getState();
      expect(state).toMatchObject({ loaded: true, source: SRC, hash: H1, dirty: false, status: 'saved', pending: false, conflict: null, error: null });
      expect(state.elements).toEqual(ELEMENTS);
      expect(state.boxes['p-1']).toEqual({ left: 10, top: 20, width: 100, height: 40 });
      expect(h.api.hash).toBe(H1);
      expect(h.api.slideId).toBe('s1');

      // A subscriber is notified on state changes.
      const seen: Snapshot[] = [];
      const unsubscribe = h.api.subscribe((snapshot) => seen.push(snapshot));
      h.api.onEditorChange(SRC2);
      await flush();
      state = h.api.getState();
      expect(state).toMatchObject({ dirty: true, status: 'unsaved' });
      expect(h.calls.length).toBe(1); // debounce: nothing sent yet
      expect(seen.length).toBeGreaterThan(0);

      h.timers.advance(299);
      await flush();
      expect(h.calls.length).toBe(1);
      h.timers.advance(2);
      await flush();
      expect(h.calls.map((call) => call.name)).toEqual(['prs_slide_preview', 'prs_slide_source_put']);
      expect(h.calls[1]!.args).toMatchObject({ deckId: 'd1', slideId: 's1', source: SRC2, baseHash: H1 });
      state = h.api.getState();
      expect(state).toMatchObject({ source: SRC2, hash: H2, dirty: false, status: 'saved', pending: false });
      // The echo equals the saved document: no extra setDoc is requested (applySeq stays at the load step).
      expect(state.applySeq).toBe(1);
      expect(state.applyHistory).toBe(false); // echo of our own save: no history entry in the editor
      expect(h.slideData.at(-1)).toMatchObject({ html: '<div class="prs-slide">v2</div>' });
      expect(h.history.resets.at(-1)).toBe('source-edited');
      expect(h.lints.at(-1)).toEqual({ slideId: 's1', lint: LINT_OK });
      unsubscribe();
      expect(h.timers.pending()).toBe(1); // only the 2 s external poll interval remains
    } finally {
      h.runtime.unmount();
    }
  });

  it('save error E019 keeps the local dirty state + error and shows a notice; retry succeeds and clears the error/notice', async () => {
    let failSave = true;
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_source_put') {
        if (failSave) return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: [{ code: 'E212', message: 'bad slot', line: 6, column: 3 }] } } };
        return previewEnv({ source: SRC2, hash: H2, html: '<div class="prs-slide">v2</div>' });
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      h.api.onEditorChange(SRC2);
      h.timers.advance(300);
      await flush();
      let state = h.api.getState();
      expect(state).toMatchObject({ source: SRC, hash: H1, dirty: true, status: 'error', pending: false });
      expect(state.error?.code).toBe('E019');
      expect(state.error?.details?.['errors']).toEqual([{ code: 'E212', message: 'bad slot', line: 6, column: 3 }]);
      // The canvas slide/html and lint were NOT replaced by the failed save.
      expect(h.slideData).toHaveLength(1);
      expect(h.slideData[0]!['html']).toBe('<div class="prs-slide">v1</div>');
      expect(h.notices.at(-1)).toMatchObject({ kind: 'error' });
      expect(String((h.notices.at(-1) as { text?: unknown }).text)).toContain('E019');
      // Next input retries after the debounce.
      failSave = false;
      h.api.onEditorChange(SRC2);
      h.timers.advance(300);
      await flush();
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(2);
      state = h.api.getState();
      expect(state).toMatchObject({ source: SRC2, hash: H2, dirty: false, status: 'saved', error: null });
      expect(h.notices.at(-1)).toBeNull(); // the prior error notice is cleared on success
      expect(h.slideData.at(-1)).toMatchObject({ html: '<div class="prs-slide">v2</div>' });
    } finally {
      h.runtime.unmount();
    }
  });

  it('reverting the editor text to the last saved source after a rejected save clears the error, notice and status without another save', async () => {
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_source_put') {
        return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: [{ code: 'E212', message: 'bad slot', line: 6, column: 3 }] } } };
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      h.api.onEditorChange(SRC2);
      h.timers.advance(300);
      await flush();
      let state = h.api.getState();
      expect(state).toMatchObject({ source: SRC, hash: H1, dirty: true, status: 'error' });
      expect(state.error?.code).toBe('E019');
      expect(h.notices.at(-1)).toMatchObject({ kind: 'error' });
      const putsBefore = h.calls.filter((call) => call.name === 'prs_slide_source_put').length;

      // Revert the rejected text back to the saved source: nothing to save, so
      // no command is sent, but the sticky error/notice must be cleared.
      h.api.onEditorChange(SRC);
      await flush();
      h.timers.advance(500);
      await flush();
      state = h.api.getState();
      expect(state).toMatchObject({ source: SRC, hash: H1, dirty: false, status: 'saved', error: null });
      expect(h.notices.at(-1)).toBeNull();
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(putsBefore);
      expect(h.timers.pending()).toBe(1); // only the 2 s external poll interval remains
    } finally {
      h.runtime.unmount();
    }
  });

  it('T4.7a M3: E409 on save → conflict; keepMine overwrites with source_put baseHash=actual (banner stays on failure); reloadFromDisk reloads as external', async () => {
    const externalSource = SRC.replace('Hello', 'Hello from disk');
    const externalHash = sha256Hex(externalSource);
    let overwriteWorks = false;
    const diskHash = H9;
    let previewOverride: Record<string, unknown> = {};
    const h = makeHarness((name, args) => {
      if (name === 'prs_slide_preview') return previewEnv(previewOverride);
      if (name === 'prs_slide_source_get') return { ok: true, deckId: 'd1', slideId: 's1', source: externalSource, hash: externalHash };
      if (name === 'prs_slide_source_put') {
        if (args['baseHash'] === H9 && overwriteWorks) {
          return previewEnv({ source: SRC2, hash: H2, html: '<div class="prs-slide">v2</div>' });
        }
        return { ok: false, error: { code: 'E409', message: 'исходник изменён вне этого редактора; перечитайте слайд', details: { expected: H1, actual: diskHash } } };
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      const seqBefore = h.api.getState().applySeq;
      h.api.onEditorChange(SRC2);
      h.timers.advance(300);
      await flush();
      let state = h.api.getState();
      expect(state).toMatchObject({ status: 'conflict', dirty: true, error: null });
      expect(state.conflict).toEqual({ expected: H1, actual: H9 });
      expect(state.source).toBe(SRC); // never overwritten
      expect(h.history.resets.at(-1)).toBe('conflict');
      expect(h.timers.pending()).toBe(1); // no retry timer while conflicted

      // «Оставить моё» = explicit overwrite: source_put with baseHash = conflict.actual.
      // A failed overwrite keeps the conflict banner (and dirty) — it must not just hide it.
      const failed = await h.api.keepMine();
      await flush();
      expect(failed.ok).toBe(false);
      const firstPut = h.calls.filter((call) => call.name === 'prs_slide_source_put').at(-1);
      expect(firstPut?.args).toEqual({ deckId: 'd1', slideId: 's1', source: SRC2, baseHash: H9 });
      state = h.api.getState();
      expect(state.conflict).toEqual({ expected: H1, actual: H9 });
      expect(state).toMatchObject({ dirty: true, status: 'conflict', source: SRC });

      // The retry succeeds: the host accepts baseHash=actual and applies the local document.
      overwriteWorks = true;
      const overwritten = await h.api.keepMine();
      await flush();
      expect(overwritten.ok).toBe(true);
      const put = h.calls.filter((call) => call.name === 'prs_slide_source_put').at(-1);
      expect(put?.args).toEqual({ deckId: 'd1', slideId: 's1', source: SRC2, baseHash: H9 });
      state = h.api.getState();
      expect(state.conflict).toBeNull();
      expect(state).toMatchObject({ dirty: false, status: 'saved', source: SRC2, hash: H2, error: null });
      expect(h.history.resets.at(-1)).toBe('source-edited');

      // A later external change while dirty → conflict; «Загрузить с диска» reloads external source.
      h.api.onEditorChange(SRC2 + ' local');
      await flush();
      h.input.hostState = { revision: 1, slideDigest: { deckId: 'd1', slideId: 's1', hash: externalHash } };
      h.render();
      await h.api.pollExternal();
      await flush();
      state = h.api.getState();
      expect(state).toMatchObject({ status: 'conflict', dirty: true, source: SRC2 });
      expect(state.conflict).toEqual({ expected: H2, actual: externalHash });
      previewOverride = { source: externalSource, hash: externalHash, html: '<div class="prs-slide">disk</div>' };
      const reloaded = await h.api.reloadFromDisk();
      await flush();
      expect(reloaded.ok).toBe(true);
      state = h.api.getState();
      expect(state).toMatchObject({ source: externalSource, hash: externalHash, dirty: false, status: 'saved', conflict: null });
      expect(state.applySeq).toBeGreaterThan(seqBefore);
      expect(state.applyHistory).toBe(true); // external edit enters the editor history
      expect(h.history.resets.at(-1)).toBe('external');
      expect(h.notices.at(-1)).toMatchObject({ kind: 'info', text: 'sourceChangedReloaded' });
      expect(h.slideData.at(-1)).toMatchObject({ html: '<div class="prs-slide">disk</div>' });
      expect(h.slideErrors.at(-1)).toBeNull();
    } finally {
      h.runtime.unmount();
    }
  });

  it('applyOps → patch + history.record(entry) + editor history; holdPreview defers html; historyOp skips recording/reset', async () => {
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_patch') {
        return previewEnv({
          source: SRC2,
          hash: H2,
          html: '<div class="prs-slide">v2</div>',
          changed: true,
          inverse: [{ start: 76, end: 81, text: 'Hello' }],
          patches: [{ op: { op: 'replaceRange' }, patches: [{ start: 76, end: 86, text: 'Hello (edited)' }] }],
        });
      }
      if (name === 'prs_slide_source_put') return previewEnv({ source: SRC, hash: H1, html: '<div class="prs-slide">v1</div>', changed: true });
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      const seqBefore = h.api.getState().applySeq;
      const release = h.api.holdPreview();
      const res = await h.api.applyOps([{ op: 'replaceRange', start: 0, end: 0, text: '' }], { label: 'drag' });
      await flush();
      expect(res.ok).toBe(true);
      expect(h.calls.map((call) => call.name)).toEqual(['prs_slide_preview', 'prs_slide_patch']);
      expect(h.calls[1]!.args).toMatchObject({ deckId: 'd1', slideId: 's1', baseHash: H1 });
      let state = h.api.getState();
      expect(state).toMatchObject({ source: SRC2, hash: H2, dirty: false, status: 'saved' });
      expect(state.applySeq).toBe(seqBefore + 1);
      expect(state.applyHistory).toBe(true); // canvas ops enter CodeMirror history
      // holdPreview: html is deferred until release; source/elements/lint are already updated.
      expect(h.slideData).toHaveLength(1);
      expect(h.lints.at(-1)).toEqual({ slideId: 's1', lint: LINT_OK });
      expect(h.history.records).toHaveLength(1);
      const entry = h.history.records[0]!;
      expect(entry).toMatchObject({ label: 'drag', sourceBefore: SRC, sourceAfter: SRC2, hashBefore: H1, hashAfter: H2 });
      expect(entry.ops).toEqual([{ op: 'replaceRange', start: 0, end: 0, text: '' }]);
      expect(entry.inverse).toEqual([{ start: 76, end: 81, text: 'Hello' }]);
      expect(Array.isArray(entry.patches)).toBe(true);
      release();
      release(); // idempotent
      await flush();
      expect(h.slideData.at(-1)).toMatchObject({ html: '<div class="prs-slide">v2</div>' });

      // historyOp: no record, no reset; saveSource historyOp (T4.3 undo) is not 'source-edited'.
      const recordsBefore = h.history.records.length;
      const resetsBefore = h.history.resets.length;
      const undoRes = await h.api.saveSource(SRC, { historyOp: true, baseHash: H2 });
      await flush();
      expect(undoRes.ok).toBe(true);
      expect(h.history.records.length).toBe(recordsBefore);
      expect(h.history.resets.length).toBe(resetsBefore);
      state = h.api.getState();
      expect(state).toMatchObject({ source: SRC, hash: H1, dirty: false, status: 'saved' });
      expect(state.applyHistory).toBe(false); // undo restores text without adding a CM history step
      const undoResets = h.history.resets.length;
      const opRes = await h.api.applyOps([{ op: 'setLocked', elementId: 'p-1', locked: false }], { historyOp: true });
      await flush();
      expect(opRes.ok).toBe(true);
      expect(h.history.records.length).toBe(recordsBefore);
      expect(h.history.resets.length).toBe(undoResets);
    } finally {
      h.runtime.unmount();
    }
  });

  it('T7.4 m7: applyOps({nativeHistory:"undo"|"redo"}) routes the flushed native-history edit to history.recordNative — never a plain record or a reset', async () => {
    let patchCount = 0;
    const typedSource = SRC2; // 'Hello (edited)' — the typed text; SRC ('Hello') is the state before/after the native undo.
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_patch') {
        patchCount += 1;
        // 1st: ordinary typed commit SRC/H1 → SRC2/H2; 2nd: native undo flush SRC2/H2 → SRC/H1;
        // 3rd: native redo flush SRC/H1 → SRC2/H2; 4th: an ordinary edit (records a normal entry).
        if (patchCount === 2) return previewEnv({ source: SRC, hash: H1, html: '<div class="prs-slide">v1</div>', changed: true });
        return previewEnv({ source: typedSource, hash: H2, html: '<div class="prs-slide">v2</div>', changed: true });
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      expect(patchCount).toBe(0);
      // loadPreview itself resets history for the new session/slide; the native-history flushes must not.
      const resetsBefore = h.history.resets.length;

      // Ordinary typing committed from the canvas: one normal undo entry SRC/H1 → SRC2/H2.
      const typed = await h.api.applyOps([{ op: 'replaceRange', start: 0, end: 5, text: 'Hello (edited)' }], { label: 'Правка текста в канве' });
      await flush();
      expect(typed.ok).toBe(true);
      expect(patchCount).toBe(1);
      expect(h.history.records).toHaveLength(1);
      expect(h.history.records[0]).toMatchObject({ label: 'Правка текста в канве', sourceBefore: SRC, hashBefore: H1, sourceAfter: SRC2, hashAfter: H2 });
      expect(h.history.nativeRecords).toHaveLength(0);
      expect(h.api.getState()).toMatchObject({ source: SRC2, hash: H2, dirty: false, status: 'saved' });

      // Native undo inside the contenteditable: the workbench is asked to save the
      // reverted DOM (SRC/H1) as a patch with `nativeHistory:'undo'` (current SRC2/H2 → SRC/H1).
      const undoFlush = await h.api.applyOps([{ op: 'replaceRange', start: 0, end: 6, text: 'Hello' }], { label: 'Правка текста в канве', nativeHistory: 'undo' });
      await flush();
      expect(undoFlush.ok).toBe(true);
      expect(patchCount).toBe(2);
      expect(h.history.records).toHaveLength(1); // NOT a new undo step
      expect(h.history.resets.length).toBe(resetsBefore); // and no reset (canvas history survives)
      expect(h.history.nativeRecords).toHaveLength(1);
      expect(h.history.nativeRecords[0]).toMatchObject({
        kind: 'undo',
        entry: {
          label: 'Правка текста в канве',
          sourceBefore: SRC2,
          hashBefore: H2,
          sourceAfter: SRC,
          hashAfter: H1,
          ops: [{ op: 'replaceRange', start: 0, end: 6, text: 'Hello' }],
        },
      });
      expect(h.api.getState()).toMatchObject({ source: SRC, hash: H1, dirty: false, status: 'saved' });

      // Native redo: the flush carries `nativeHistory:'redo'`.
      const redoFlush = await h.api.applyOps([{ op: 'replaceRange', start: 0, end: 5, text: 'Hello!' }], { label: 'Правка текста в канве', nativeHistory: 'redo' });
      await flush();
      expect(redoFlush.ok).toBe(true);
      expect(patchCount).toBe(3);
      expect(h.history.nativeRecords).toHaveLength(2);
      expect(h.history.nativeRecords[1]).toMatchObject({
        kind: 'redo',
        entry: { label: 'Правка текста в канве', sourceBefore: SRC, hashBefore: H1, sourceAfter: SRC2, hashAfter: H2 },
      });
      expect(h.history.records).toHaveLength(1);
      expect(h.history.resets.length).toBe(resetsBefore);
      expect(h.api.getState()).toMatchObject({ source: SRC2, hash: H2, dirty: false, status: 'saved' });

      // A plain applyOps (no nativeHistory) still records a normal undo entry.
      const plain = await h.api.applyOps([{ op: 'replaceRange', start: 0, end: 6, text: 'Hello?' }], { label: 'drag' });
      await flush();
      expect(plain.ok).toBe(true);
      expect(patchCount).toBe(4);
      expect(h.history.records).toHaveLength(2);
      expect(h.history.records[1]).toMatchObject({ label: 'drag', sourceBefore: SRC2, hashBefore: H2, sourceAfter: SRC2, hashAfter: H2 });
      expect(h.history.nativeRecords).toHaveLength(2);
    } finally {
      h.runtime.unmount();
    }
  });

  it('external poll is gated by hostState.slideDigest (no command while equal), verifies a differing digest with one fresh read, ignores stale digests; clean change reloads, dirty change conflicts; revision and 2 s timer both check', async () => {
    let previewEnvOverride: Record<string, unknown> = {};
    let diskHash = H1;
    const h = makeHarness((name) => {
      if (name === 'prs_slide_source_get') return { ok: true, deckId: 'd1', slideId: 's1', source: SRC, hash: diskHash };
      if (name === 'prs_slide_preview') return previewEnv(previewEnvOverride);
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      const previewCalls = (): number => h.calls.filter((call) => call.name === 'prs_slide_preview').length;
      const basePreviews = previewCalls();
      const sourceGets = (): number => h.calls.filter((call) => call.name === 'prs_slide_source_get').length;

      // Equal digest → nothing happens. The poll reads the host-published digest
      // and executes no command at all (so nothing lands in the session
      // transcript and the host revision is not bumped by polling).
      h.input.hostState = { revision: 0, slideDigest: { deckId: 'd1', slideId: 's1', hash: H1 } };
      h.render();
      await h.api.pollExternal();
      await flush();
      expect(previewCalls()).toBe(basePreviews);
      expect(h.api.getState().status).toBe('saved');
      expect(sourceGets()).toBe(0);

      // A new host revision triggers the immediate digest check; the digest is
      // still the loaded one → no-op, still no source_get command.
      h.input.hostState = { revision: 1, slideDigest: { deckId: 'd1', slideId: 's1', hash: H1 } };
      h.render();
      await flush();
      expect(previewCalls()).toBe(basePreviews);
      expect(sourceGets()).toBe(0);

      // Clean + changed digest → external reload with addToHistory and the notice.
      const externalSource = SRC.replace('Hello', 'Hello external');
      const externalHash = sha256Hex(externalSource);
      diskHash = externalHash;
      previewEnvOverride = { source: externalSource, hash: externalHash, html: '<div class="prs-slide">external</div>' };
      h.input.hostState = { revision: 1, slideDigest: { deckId: 'd1', slideId: 's1', hash: externalHash } };
      h.render();
      await h.api.pollExternal();
      await flush();
      expect(previewCalls()).toBe(basePreviews + 1);
      let state = h.api.getState();
      expect(state).toMatchObject({ source: externalSource, hash: externalHash, dirty: false, status: 'saved' });
      expect(state.applyHistory).toBe(true);
      expect(h.history.resets.at(-1)).toBe('external');
      expect(h.notices.at(-1)).toMatchObject({ kind: 'info', text: 'sourceChangedReloaded' });
      expect(h.slideData.at(-1)).toMatchObject({ html: '<div class="prs-slide">external</div>' });
      // A differing digest is verified once with a fresh source read before reloading.
      expect(sourceGets()).toBe(1);

      // The 2 s timer checks the digest too: a clean changed digest (same
      // revision — no immediate effect) reloads via loadPreview, still with no command.
      const secondSource = externalSource.replace('external', 'external again');
      const secondHash = sha256Hex(secondSource);
      diskHash = secondHash;
      previewEnvOverride = { source: secondSource, hash: secondHash, html: '<div class="prs-slide">external again</div>' };
      h.input.hostState = { revision: 1, slideDigest: { deckId: 'd1', slideId: 's1', hash: secondHash } };
      h.render();
      expect(previewCalls()).toBe(basePreviews + 1); // revision unchanged: the effect does not fire
      h.timers.advance(2000);
      await flush();
      expect(previewCalls()).toBe(basePreviews + 2);
      state = h.api.getState();
      expect(state).toMatchObject({ source: secondSource, hash: secondHash, dirty: false, status: 'saved' });
      expect(h.history.resets.at(-1)).toBe('external');
      expect(sourceGets()).toBe(2);

      // Stale digest race: the state poll's digest may predate our own save.
      // The fresh read equals the loaded hash → ignored: no reload, no notice,
      // no history reset (the editor keeps its state).
      const resetsBeforeStale = h.history.resets.length;
      const noticesBeforeStale = h.notices.length;
      h.input.hostState = { revision: 2, slideDigest: { deckId: 'd1', slideId: 's1', hash: '6'.repeat(64) } };
      h.render();
      await flush();
      expect(previewCalls()).toBe(basePreviews + 2);
      expect(sourceGets()).toBe(3);
      expect(h.history.resets.length).toBe(resetsBeforeStale);
      expect(h.notices.length).toBe(noticesBeforeStale);
      expect(h.api.getState()).toMatchObject({ source: secondSource, hash: secondHash, dirty: false, status: 'saved' });

      // Dirty + a further external digest → conflict on the revision-triggered
      // immediate check, never an overwrite and never a preview reload.
      h.api.onEditorChange(secondSource + ' local');
      await flush();
      const conflictHash = '8'.repeat(64);
      diskHash = conflictHash;
      previewEnvOverride = { source: SRC, hash: conflictHash, html: '<div class="prs-slide">other</div>' };
      h.input.hostState = { revision: 3, slideDigest: { deckId: 'd1', slideId: 's1', hash: conflictHash } };
      h.render();
      await flush();
      state = h.api.getState();
      expect(state).toMatchObject({ status: 'conflict', dirty: true, source: secondSource });
      expect(state.conflict).toEqual({ expected: secondHash, actual: conflictHash });
      expect(previewCalls()).toBe(basePreviews + 2); // no reload while dirty
      expect(h.history.resets.at(-1)).toBe('conflict');
      expect(sourceGets()).toBe(4);

      // A digest for another deck/slide (stale poll response) is ignored.
      h.input.hostState = { revision: 4, slideDigest: { deckId: 'other', slideId: 's1', hash: '7'.repeat(64) } };
      h.render();
      h.timers.advance(2000);
      await flush();
      expect(previewCalls()).toBe(basePreviews + 2);
      expect(h.api.getState().status).toBe('conflict');
      expect(sourceGets()).toBe(4);
    } finally {
      h.runtime.unmount();
      h.timers.advance(5000);
      expect(h.timers.pending()).toBe(0);
    }
  });

  it('single in-flight queue: saves serialize, keep the latest document, and the next baseHash follows the previous response; busy cancels the debounce and blocks with E403, retry after busy→false', async () => {
    const saveDeferred: Array<ReturnType<typeof deferred<Record<string, unknown>>>> = [];
    const h = makeHarness((name, args) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_source_put') {
        const d = deferred<Record<string, unknown>>();
        saveDeferred.push(d);
        void args;
        return d.promise as unknown as Record<string, unknown>;
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      // First save is in flight; a second and a third call coalesce into one waiting save with the latest source.
      // historyOp:true is how T4.3 undo/redo calls saveSource(snapshot, {historyOp:true});
      // the queue semantics are the same as for editor saves (the latest snapshot wins).
      const p1 = h.api.saveSource(SRC2, { historyOp: true });
      await flush();
      expect(saveDeferred).toHaveLength(1);
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(1);
      expect(h.calls.at(-1)!.args).toMatchObject({ source: SRC2, baseHash: H1 });
      const p2 = h.api.saveSource(SRC2 + '2', { historyOp: true });
      const p3 = h.api.saveSource(SRC2 + '3', { historyOp: true });
      await flush();
      expect(saveDeferred).toHaveLength(1); // still one request in flight
      const SRC3 = SRC2 + '3';
      const H3 = sha256Hex(SRC3);
      saveDeferred[0]!.resolve(previewEnv({ source: SRC2, hash: H2, html: '<div class="prs-slide">v2</div>' }));
      await flush();
      expect(saveDeferred).toHaveLength(2);
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(2);
      // The waiting save carries the latest document and the hash returned by the first response.
      expect(h.calls.at(-1)!.args).toMatchObject({ source: SRC3, baseHash: H2 });
      saveDeferred[1]!.resolve(previewEnv({ source: SRC3, hash: H3, html: '<div class="prs-slide">v3</div>' }));
      await flush();
      const results = await Promise.all([p1, p2, p3]);
      expect(results.every((result) => result.ok === true)).toBe(true);
      expect(h.api.getState()).toMatchObject({ source: SRC3, hash: H3, dirty: false, status: 'saved', pending: false });
      expect(h.timers.pending()).toBe(1);

      // busy: the debounce is cancelled, nothing is saved, flushSave returns the busy error and keeps the doc dirty.
      h.timers.advance(2000); // poll tick (source_get is not handled → returns undefined; ignored)
      await flush();
      h.input.busy = true;
      h.render();
      h.api.onEditorChange(SRC3 + '!');
      await flush();
      const savesBeforeBusy = saveDeferred.length;
      h.timers.advance(1000);
      await flush();
      expect(saveDeferred.length).toBe(savesBeforeBusy); // timer was cancelled by busy
      const busyResult = await h.api.flushSave();
      await flush();
      expect(busyResult.ok).toBe(false);
      expect(busyResult.error?.code).toBe('E403');
      expect(saveDeferred.length).toBe(savesBeforeBusy); // no network call while busy
      let state = h.api.getState();
      expect(state).toMatchObject({ dirty: true, status: 'error' });
      expect(state.error?.code).toBe('E403');
      expect(h.notices.at(-1)).toMatchObject({ kind: 'error' });

      // busy→false: the pending document is saved again by the workbench timer (baseHash H3).
      h.input.busy = false;
      h.render();
      h.timers.advance(300);
      await flush();
      expect(saveDeferred.length).toBe(savesBeforeBusy + 1);
      expect(h.calls.at(-1)!.args).toMatchObject({ source: SRC3 + '!', baseHash: H3 });
      const SRC4 = SRC3 + '!';
      saveDeferred[saveDeferred.length - 1]!.resolve(previewEnv({ source: SRC4, hash: sha256Hex(SRC4), html: '<div class="prs-slide">v4</div>' }));
      await flush();
      state = h.api.getState();
      expect(state).toMatchObject({ source: SRC4, dirty: false, status: 'saved', error: null });
    } finally {
      h.runtime.unmount();
    }
  });

  it('M2: applyPayload carries the response `layout` into state (getState/wb.layout); absent layout keeps the previous value; reset returns to the empty state', async () => {
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv({ layout: 'free' });
      if (name === 'prs_slide_source_put') return previewEnv({ layout: 'bullets', source: SRC2, hash: H2, html: '<div class="prs-slide">v2</div>' });
      if (name === 'prs_slide_patch') {
        // A payload without `layout` must not erase the known layout.
        const env = previewEnv({ source: SRC2, hash: H2, html: '<div class="prs-slide">v3</div>' });
        delete env['layout'];
        return env;
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      expect(h.api.getState().layout).toBe('');
      expect(h.api.layout).toBe('');
      await h.api.loadPreview('d1', 's1');
      await flush();
      expect(h.api.getState().layout).toBe('free');
      expect(h.api.layout).toBe('free');

      // Editing `layout:` in the front matter: source_put returns the new layout id.
      const saved = await h.api.saveSource(SRC2, {});
      await flush();
      expect(saved.ok).toBe(true);
      expect(h.api.getState()).toMatchObject({ source: SRC2, hash: H2, layout: 'bullets' });
      expect(h.api.layout).toBe('bullets');

      // A patch response without a layout field keeps the previous layout.
      const patched = await h.api.applyOps([{ op: 'setLocked', elementId: 'p-1', locked: false }], { historyOp: true });
      await flush();
      expect(patched.ok).toBe(true);
      expect(h.api.getState().layout).toBe('bullets');
      expect(h.api.layout).toBe('bullets');

      // prsEmptyWorkbenchState resets layout to '' (new slide/deck never inherits the old one).
      h.api.reset('slide');
      await flush();
      expect(h.api.getState().layout).toBe('');
      expect(h.api.layout).toBe('');
    } finally {
      h.runtime.unmount();
    }
  });

  it('M4: saveSource with unchanged text still checks an explicit baseHash — stale → E409 conflict (no ok:true), matching → ok:true changed:false without a host call', async () => {
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();

      // Undo/redo with a stale snapshot: text equals the current source, but the
      // explicit baseHash does not match the current hash → must NOT short-circuit.
      const stale = await h.api.saveSource(SRC, { baseHash: H9, historyOp: true });
      await flush();
      expect(stale.ok).toBe(false);
      expect(stale.error?.code).toBe('E409');
      expect(stale.error?.details).toEqual({ expected: H9, actual: H1 });
      // Rejected locally: the host never saw a no-op write with a stale baseHash.
      expect(h.calls.map((call) => call.name)).toEqual(['prs_slide_preview']);
      let state = h.api.getState();
      expect(state).toMatchObject({ status: 'conflict', source: SRC, hash: H1, dirty: true, error: null });
      expect(state.conflict).toEqual({ expected: H9, actual: H1 });
      expect(h.history.resets.at(-1)).toBe('conflict');

      // Reloading from disk resolves the stale-snapshot conflict; then a matching
      // explicit baseHash + unchanged text still short-circuits to ok:true /
      // changed:false and writes nothing.
      await h.api.reloadFromDisk();
      await flush();
      const same = await h.api.saveSource(SRC, { baseHash: H1 });
      await flush();
      expect(same.ok).toBe(true);
      expect(same.changed).toBe(false);
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toEqual([]);
      expect(h.calls.filter((call) => call.name === 'prs_slide_preview')).toHaveLength(2); // initial + reloadFromDisk
      state = h.api.getState();
      expect(state).toMatchObject({ status: 'saved', conflict: null, error: null, source: SRC, hash: H1 });

      // No explicit baseHash + unchanged text keeps the original fast path.
      const implicit = await h.api.saveSource(SRC, {});
      await flush();
      expect(implicit.ok).toBe(true);
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toEqual([]);
    } finally {
      h.runtime.unmount();
    }
  });

  it('T4.7a M2: flushSave awaits the in-flight save / queue and returns the final clean state; E019 keeps ok:false + dirty', async () => {
    const saves: Array<ReturnType<typeof deferred<Record<string, unknown>>>> = [];
    let failSave = false;
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_source_put') {
        if (failSave) return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: [{ code: 'E212', message: 'bad slot', line: 6, column: 3 }] } } };
        const d = deferred<Record<string, unknown>>();
        saves.push(d);
        return d.promise as unknown as Record<string, unknown>;
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();

      // 1) Editor doc dirty + save in flight: flushSave must not resolve until the host answers.
      h.api.onEditorChange(SRC2);
      const flushing = h.api.flushSave();
      await flush();
      expect(saves).toHaveLength(1);
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(1);
      expect(h.api.getState().pending).toBe(true);
      let settled = false;
      void flushing.then(() => {
        settled = true;
      });
      await flush();
      expect(settled).toBe(false);
      saves[0]!.resolve(previewEnv({ source: SRC2, hash: H2, html: '<div class="prs-slide">v2</div>' }));
      const flushed = await flushing;
      await flush();
      expect(flushed.ok).toBe(true);
      expect(h.api.getState()).toMatchObject({ source: SRC2, hash: H2, dirty: false, status: 'saved', pending: false });

      // 2) A save started directly (historyOp snapshot; no editor dirty flag): flushSave still waits for the queue.
      const direct = h.api.saveSource(SRC2 + '!', { historyOp: true });
      await flush();
      expect(saves).toHaveLength(2);
      const again = h.api.flushSave();
      await flush();
      saves[1]!.resolve(previewEnv({ source: SRC2 + '!', hash: sha256Hex(SRC2 + '!'), html: '<div class="prs-slide">v3</div>' }));
      const [directRes, againRes] = await Promise.all([direct, again]);
      await flush();
      expect(directRes.ok).toBe(true);
      expect(againRes.ok).toBe(true);
      expect(h.api.getState()).toMatchObject({ dirty: false, pending: false });

      // 3) E019: flushSave resolves ok:false with the save error; the document stays dirty.
      failSave = true;
      const SRC3 = SRC2 + '!?';
      h.api.onEditorChange(SRC3);
      const failed = await h.api.flushSave();
      await flush();
      expect(failed.ok).toBe(false);
      expect(failed.error?.code).toBe('E019');
      expect(h.api.getState()).toMatchObject({ dirty: true, status: 'error', error: { code: 'E019' }, pending: false });
      expect(h.api.getState().source).toBe(SRC2 + '!'); // file/source not changed by the failed save

      // 4) Retrying after the cause is fixed flushes the same document.
      failSave = false;
      const retry = h.api.flushSave();
      await flush();
      expect(saves).toHaveLength(3);
      const SRC4 = SRC3;
      saves[2]!.resolve(previewEnv({ source: SRC4, hash: sha256Hex(SRC4), html: '<div class="prs-slide">v4</div>' }));
      const retried = await retry;
      await flush();
      expect(retried.ok).toBe(true);
      expect(h.api.getState()).toMatchObject({ source: SRC4, dirty: false, status: 'saved', error: null });
    } finally {
      h.runtime.unmount();
    }
  });

  it('T4.7a M10: canvas editing/dirty flags feed getState().editing/dirty; «Сохранено» is not reported while a DOM edit is uncommitted', async () => {
    const h = makeHarness((name) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_source_put') return previewEnv({ source: SRC2, hash: H2, html: '<div class="prs-slide">v2</div>' });
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      expect(h.api.getState()).toMatchObject({ editing: false, canvasDirty: false, dirty: false, status: 'saved' });

      // dblclick → canvas-text calls surface.setEditing(true): workbench reports editing (undo hook reads it).
      h.api.setCanvasEditing(true);
      expect(h.api.getState()).toMatchObject({ editing: true, dirty: false, status: 'saved' });
      // First typed character → surface.setCanvasDirty(true): dirty/unsaved, not «Сохранено».
      h.api.setCanvasDirty(true);
      let state = h.api.getState();
      expect(state).toMatchObject({ editing: true, canvasDirty: true, dirty: true, status: 'unsaved' });
      // Leaving editing without a commit yet: still dirty/unsaved.
      h.api.setCanvasEditing(false);
      state = h.api.getState();
      expect(state).toMatchObject({ editing: false, canvasDirty: true, dirty: true, status: 'unsaved' });
      // flushSave cannot save a canvas DOM edit itself and must not report clean while it is uncommitted.
      const blocked = await h.api.flushSave();
      expect(blocked.ok).toBe(false);
      expect(h.api.getState().dirty).toBe(true);
      // Canvas-text commits (setCanvasDirty(false) after its patch): clean again.
      h.api.setCanvasDirty(false);
      state = h.api.getState();
      expect(state).toMatchObject({ editing: false, canvasDirty: false, dirty: false, status: 'saved' });
      expect((await h.api.flushSave()).ok).toBe(true);

      // An editor save response must not clear the canvas dirty flag while the canvas edit is uncommitted.
      h.api.setCanvasDirty(true);
      h.api.setCanvasEditing(true);
      h.api.onEditorChange(SRC2);
      h.timers.advance(300);
      await flush();
      state = h.api.getState();
      expect(state).toMatchObject({ source: SRC2, hash: H2, canvasDirty: true, editing: true, dirty: true, status: 'unsaved' });
      h.api.setCanvasDirty(false);
      h.api.setCanvasEditing(false);
      state = h.api.getState();
      expect(state).toMatchObject({ canvasDirty: false, editing: false, dirty: false, status: 'saved' });
    } finally {
      h.runtime.unmount();
    }
  });

  it('T4.7a M3: keepMine overwrites even when the local doc equals the stale source (explicit baseHash=actual), and a non-E409 failure keeps the conflict banner', async () => {
    let mode: 'e409' | 'e019' | 'ok' = 'e409';
    const h = makeHarness((name, args) => {
      if (name === 'prs_slide_preview') return previewEnv();
      if (name === 'prs_slide_source_get') return { ok: true, deckId: 'd1', slideId: 's1', source: SRC2, hash: H2 };
      if (name === 'prs_slide_source_put') {
        if (mode === 'ok') return previewEnv({ source: SRC, hash: H9, html: '<div class="prs-slide">mine</div>' });
        if (mode === 'e019') return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: [{ code: 'E212', message: 'bad slot', line: 6 }] } } };
        return { ok: false, error: { code: 'E409', message: 'stale', details: { expected: H1, actual: args['baseHash'] === H9 ? H9 : H9 } } };
      }
      throw new Error(`unexpected ${name}`);
    });
    try {
      await h.api.loadPreview('d1', 's1');
      await flush();
      // Stale explicit baseHash with UNCHANGED text (the M4 case): conflict {expected: H9, actual: H1}.
      const stale = await h.api.saveSource(SRC, { baseHash: H9, historyOp: true });
      await flush();
      expect(stale.error?.code).toBe('E409');
      let state = h.api.getState();
      expect(state.conflict).toEqual({ expected: H9, actual: H1 });
      expect(state).toMatchObject({ dirty: true, status: 'conflict' });
      expect(h.calls.filter((call) => call.name === 'prs_slide_source_put')).toHaveLength(0);

      // «Оставить моё» must actually send the stale local doc with baseHash=actual (H1).
      mode = 'ok';
      const overwritten = await h.api.keepMine();
      await flush();
      expect(overwritten.ok).toBe(true);
      const puts = h.calls.filter((call) => call.name === 'prs_slide_source_put');
      expect(puts).toHaveLength(1);
      expect(puts[0]!.args).toEqual({ deckId: 'd1', slideId: 's1', source: SRC, baseHash: H1 });
      state = h.api.getState();
      expect(state).toMatchObject({ conflict: null, dirty: false, status: 'saved', hash: H9, source: SRC });

      // A fresh conflict + a non-E409 failure keeps the banner (and dirty) — the conflict is not resolved.
      h.api.onEditorChange(SRC2);
      h.input.hostState = { revision: 1, slideDigest: { deckId: 'd1', slideId: 's1', hash: H2 } };
      h.render();
      await h.api.pollExternal();
      await flush();
      expect(h.api.getState().conflict).not.toBeNull();
      mode = 'e019';
      const failed = await h.api.keepMine();
      await flush();
      expect(failed.ok).toBe(false);
      expect(failed.error?.code).toBe('E019');
      state = h.api.getState();
      expect(state.conflict).not.toBeNull();
      expect(state).toMatchObject({ dirty: true, status: 'error', error: { code: 'E019' } });
    } finally {
      h.runtime.unmount();
    }
  });
});
