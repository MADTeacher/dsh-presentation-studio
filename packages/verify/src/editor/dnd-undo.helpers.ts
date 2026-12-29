/**
 * Shared harness for the T4.3 `dnd-*.test.ts` / `undo-*.test.ts` files.
 *
 * - reads the plain-JS client fragments from `packages/plugin-dsh/src/client`
 *   and evaluates them in a VM the same way the bundle concatenates them
 *   (prelude → fragments in sorted order → test-only export line). Production
 *   code has no test hooks; the export is appended to the evaluated text only.
 * - the DnD target resolver/precheck (targets.js) is DOM-free and loaded
 *   together with the registration fragments to prove `canvasFeatures` gets
 *   `{id:'dnd', install}`; the pointer gesture itself is covered by the
 *   Playwright stand in dnd-browser.test.ts.
 * - the undo store / hook / keyboard helpers are DOM-free except for the
 *   `window.addEventListener('keydown', …)` effect, which uses `FakeWindow`.
 * - the hook runtime below is the same tiny useState/useRef/useEffect/
 *   useCallback/useMemo implementation used by the T4.1 layer tests.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';

import { REPO_ROOT } from './helpers';

export const CLIENT_SRC = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client');
export const DND_DIR = join(CLIENT_SRC, 'dnd');
export const UNDO_DIR = join(CLIENT_SRC, 'undo');
export const DND_FIXTURES_DIR = join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'fixtures', 'dnd');

export function readDndFixture(name: string): string {
  return readFileSync(join(DND_FIXTURES_DIR, name), 'utf8');
}

export function readPreludeSource(): string {
  return readFileSync(join(CLIENT_SRC, 'parts', '00-prelude.js'), 'utf8');
}

export function readDndSource(name: 'drag.js' | 'index.js' | 'targets.js'): string {
  return readFileSync(join(DND_DIR, name), 'utf8');
}

export function readUndoSource(name: '00-store.js' | '10-hook.js' | 'index.js'): string {
  return readFileSync(join(UNDO_DIR, name), 'utf8');
}

/* -------------------------------------------------------------------------- */
/* DnD VM (pure targets/precheck + feature registration)                      */
/* -------------------------------------------------------------------------- */

export type DndAxis = 'x' | 'y';
export type DndPlacement = 'before' | 'after';

export interface DndRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface DndOp {
  op: 'moveElement';
  elementId: string;
  slot?: string;
  beforeId?: string;
  afterId?: string;
}

export interface DndForbidden {
  ok: false;
  reason: string;
  noticeKey: string | null;
  op: null;
  noop: false;
}

export interface DndAllowed {
  ok: true;
  noop: boolean;
  op: DndOp | null;
  elementId: string;
  slot: string;
  currentSlot: string;
  crossSlot: boolean;
  placement: DndPlacement | null;
  anchorId: string | null;
  beforeId: string | null;
  afterId: string | null;
  reason?: 'noop' | undefined;
  noticeKey: string | null;
}

export type DndResolution = DndAllowed | DndForbidden;

export interface DndState {
  layout: string;
  layoutInfo: { id: string; slots: Array<{ id: string; required: boolean; multiple: boolean; kinds: string[] }>; constraints?: Record<string, unknown> } | null;
  elements: Array<{ id: string; kind?: string; tag?: string; slot?: string; fragment?: number | string; sourceRange: { start: number; end: number } }>;
  source: string;
}

export interface DndVm {
  prsExtensions: {
    canvasFeatures: Array<{ id: string; install: (surface: unknown) => () => void }>;
    extraDict: { ru: Record<string, string>; en: Record<string, string> };
  };
  PRS_DND_FEATURE: string;
  PRS_DND_THRESHOLD_PX: number;
  prsInstallDnd: (surface: unknown) => () => void;
  prsDndCheckBlock: (source: string, range: { start: number; end: number }) => { ok: boolean; reason?: string };
  prsDndChooseAxis: (rects: DndRect[]) => DndAxis;
  prsDndPlacementAt: (point: { x: number; y: number }, rect: DndRect, axis?: DndAxis) => DndPlacement;
  prsDndSlotElements: (state: unknown, slotId: string) => Array<{ id: string; [key: string]: unknown }>;
  prsDndValidateSource: (state: unknown, sourceId: string, moving?: Record<string, unknown>) => { ok: boolean; reason?: string; noticeKey?: string | null; [key: string]: unknown };
  prsDndResolveDrop: (input: Record<string, unknown>) => DndResolution;
  prsDndOverlayMetrics: (scale: number) => { scale: number; inv: number; line: number; ghostBorder: number; font: number; radius: number };
  prsDndClampGhost: (input: { left?: number; top?: number; width?: number; height?: number }) => { left: number; top: number; width: number; height: number };
}

export function loadDndVm(): DndVm {
  const code = [
    readPreludeSource(),
    readDndSource('drag.js'),
    readDndSource('index.js'),
    readDndSource('targets.js'),
    'globalThis.__prsDndVm = { prsExtensions: prsExtensions, PRS_DND_FEATURE: PRS_DND_FEATURE, PRS_DND_THRESHOLD_PX: PRS_DND_THRESHOLD_PX, prsInstallDnd: prsInstallDnd, prsDndCheckBlock: prsDndCheckBlock, prsDndChooseAxis: prsDndChooseAxis, prsDndPlacementAt: prsDndPlacementAt, prsDndSlotElements: prsDndSlotElements, prsDndValidateSource: prsDndValidateSource, prsDndResolveDrop: prsDndResolveDrop, prsDndOverlayMetrics: prsDndOverlayMetrics, prsDndClampGhost: prsDndClampGhost };',
  ].join('\n');
  const sandbox: Record<string, unknown> = { console: { log() {}, warn() {}, error() {} } };
  runInNewContext(code, sandbox);
  return sandbox['__prsDndVm'] as DndVm;
}

/* -------------------------------------------------------------------------- */
/* Undo VM (store, hook, keyboard helpers) + fake window / hook runtime        */
/* -------------------------------------------------------------------------- */

export type UndoIntent = 'undo' | 'redo' | null;
export type UndoPhase = 'undo' | 'redo';

export interface HistoryEntry {
  label: string;
  ops: unknown[];
  inverse: unknown[];
  patches: unknown[];
  sourceBefore: string;
  sourceAfter: string;
  hashBefore: string;
  hashAfter: string;
  at: number;
  [key: string]: unknown;
}

export interface StoreState {
  canUndo: boolean;
  canRedo: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  depth: number;
  redoDepth: number;
  limit: number;
  revision: number;
  lastResetReason: string | null;
}

export interface HistoryStore {
  id: string;
  limit: number;
  record(entry: HistoryEntry): boolean;
  /**
   * T7.4 m7: records an edit the browser already applied natively inside the canvas
   * contenteditable (`kind`: 'undo' | 'redo'). Native undo pops the undone edit(s)
   * from undo and normalises the transition into a redo entry; native redo pops the
   * matching redo entry back onto undo.
   */
  recordNative(entry: HistoryEntry, kind: 'undo' | 'redo'): boolean;
  reset(reason?: string): StoreState;
  subscribe(fn: (state: StoreState) => void): () => void;
  getState(): StoreState;
  peekUndo(): HistoryEntry | null;
  peekRedo(): HistoryEntry | null;
  commitUndo(updatedEntry?: HistoryEntry): HistoryEntry | null;
  commitRedo(updatedEntry?: HistoryEntry): HistoryEntry | null;
  snapshot(): { undo: HistoryEntry[]; redo: HistoryEntry[] };
}

export interface HistoryHookResult {
  canUndo: boolean;
  canRedo: boolean;
  undo: () => Promise<unknown>;
  redo: () => Promise<unknown>;
  pending: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
}

export interface UndoVm {
  prsExtensions: {
    history: HistoryStore | null;
    historyHook: ((input: Record<string, unknown>) => HistoryHookResult) | null;
    extraDict: { ru: Record<string, string>; en: Record<string, string> };
  };
  prsUndoStore: HistoryStore;
  prsUndoCreateStore: (limit?: number) => HistoryStore;
  prsUndoKeyboardIntent: (event: unknown) => UndoIntent;
  prsUndoHandleKeydown: (event: unknown, options: Record<string, unknown>) => 'undo' | 'redo' | null;
  prsUndoIsEditableTarget: (target: unknown) => boolean;
  prsUndoApplyResponse: (entry: HistoryEntry, res: unknown, phase: UndoPhase) => HistoryEntry;
  PRS_CANVAS_HISTORY: string;
  PRS_CANVAS_HISTORY_LIMIT: number;
  useCanvasHistory: (input: Record<string, unknown>) => HistoryHookResult;
}

export interface FakeWindow {
  addEventListener(type: string, listener: (event: unknown) => void, capture?: boolean): void;
  removeEventListener(type: string, listener: (event: unknown) => void, capture?: boolean): void;
  dispatch(type: string, event: unknown): void;
  count(type: string): number;
}

/** Minimal window event target; records listeners so cleanup can be asserted. */
export function createFakeWindow(): FakeWindow {
  const listeners = new Map<string, Array<{ listener: (event: unknown) => void; capture: boolean }>>();
  return {
    addEventListener(type: string, listener: (event: unknown) => void, capture = false): void {
      const list = listeners.get(type) ?? [];
      list.push({ listener, capture: capture === true });
      listeners.set(type, list);
    },
    removeEventListener(type: string, listener: (event: unknown) => void, capture = false): void {
      const list = listeners.get(type) ?? [];
      listeners.set(
        type,
        list.filter((item) => item.listener !== listener || item.capture !== (capture === true)),
      );
    },
    dispatch(type: string, event: unknown): void {
      const list = (listeners.get(type) ?? []).slice();
      for (const item of list) item.listener(event);
    },
    count(type: string): number {
      return (listeners.get(type) ?? []).length;
    },
  };
}

export function loadUndoVm(options: { window?: FakeWindow; React?: Record<string, unknown> } = {}): { vm: UndoVm; window: FakeWindow } {
  const fakeWindow = options.window ?? createFakeWindow();
  const code = [
    readPreludeSource(),
    readUndoSource('00-store.js'),
    readUndoSource('10-hook.js'),
    readUndoSource('index.js'),
    'globalThis.__prsUndoVm = { prsExtensions: prsExtensions, prsUndoStore: prsUndoStore, prsUndoCreateStore: prsUndoCreateStore, prsUndoKeyboardIntent: prsUndoKeyboardIntent, prsUndoHandleKeydown: prsUndoHandleKeydown, prsUndoIsEditableTarget: prsUndoIsEditableTarget, prsUndoApplyResponse: prsUndoApplyResponse, PRS_CANVAS_HISTORY: PRS_CANVAS_HISTORY, PRS_CANVAS_HISTORY_LIMIT: PRS_CANVAS_HISTORY_LIMIT, useCanvasHistory: useCanvasHistory };',
  ].join('\n');
  const sandbox: Record<string, unknown> = {
    console: { log() {}, warn() {}, error() {} },
    window: fakeWindow,
    React: options.React ?? null,
  };
  runInNewContext(code, sandbox);
  return { vm: sandbox['__prsUndoVm'] as UndoVm, window: fakeWindow };
}

/* -------------------------------------------------------------------------- */
/* Tiny hook runtime for the undo hook                                        */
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

export interface HookRuntime {
  React: Record<string, unknown>;
  setComponent(fn: () => void): void;
  render(): void;
  unmount(): void;
  effectCount(): number;
}

export function createHookRuntime(): HookRuntime {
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
      if (slot === undefined) continue;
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
    effectCount(): number {
      return slots.filter((slot) => slot.kind === 'effect').length;
    },
  };
}

/** Flushes microtasks and one macrotask (`setImmediate`, matching the T4.1 harness). */
export async function flushAsync(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
  await new Promise<void>(function (resolve) {
    setImmediate(resolve);
  });
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}
