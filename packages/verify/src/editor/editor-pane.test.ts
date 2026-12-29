/**
 * T4.1b B1 regression — `CodeEditorPane` (`45-editor-pane.js`) lazy first mount
 * with a pending reveal.
 *
 * The real page mounts the pane for the first time in the same render that
 * `openSourceForElement()` sets `reveal = {seq: 1, start, end}`: the canvas click
 * opens the «Код» tab and asks for the element's `sourceRange` to be revealed.
 * `mountCodeEditor()` is asynchronous, so the `[reveal]` effect runs while the
 * controller is still `null`. The controller's `.then` must therefore apply the
 * latest pending reveal on the very first mount (not treat `reveal.seq` as
 * already handled), otherwise the first click only sets the cursor to offset 0.
 *
 * VM harness: a tiny React-hook runtime (useState/useRef/useEffect/useCallback/
 * useMemo) plus a fake `__prsEditorRuntime` (no DOM, no CodeMirror, no React).
 * Covered:
 *  - lazy first mount + pending reveal seq 1 → `revealRange(start, end)` exactly once;
 *  - a second reveal (seq 2) → a new range; a re-render with the same seq → no repeat;
 *  - a pane mounted without a reveal → `revealRange` is not called until one arrives;
 *  - a reveal that arrives while the mount promise is still pending is applied
 *    when the controller resolves.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const PARTS = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts');
const PRELUDE = readFileSync(join(PARTS, '00-prelude.js'), 'utf8');
const PANE = readFileSync(join(PARTS, '45-editor-pane.js'), 'utf8');
const PANE_CODE = `${PRELUDE}\n${PANE}\nglobalThis.__prsTest = { CodeEditorPane: CodeEditorPane };\n`;

const SOURCE = ['---', 'id: s1', 'layout: free', 'title: T', '---', '<p data-id="p-1">Hello</p>', ''].join('\n');

/* -------------------------------------------------------------------------- */
/* Minimal React-hook runtime                                                  */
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
/* Fake editor runtime / controller                                            */
/* -------------------------------------------------------------------------- */

interface RevealCall {
  start: number;
  end: number;
}

interface FakeController {
  getDoc(): string;
  setDoc(doc: string, opts?: { addToHistory?: boolean; resetHistory?: boolean }): void;
  revealRange(start: number, end: number): void;
  setReadOnly(readOnly: boolean): void;
  setDiagnostics(items: unknown[]): void;
  setElements(elements: unknown[], editables: unknown[]): void;
  focus(): void;
  destroy(): void;
}

interface Harness {
  setProps(next: Record<string, unknown>): void;
  flush(): Promise<void>;
  revealed: RevealCall[];
  reveals(): RevealCall[];
  mountCount(): number;
  resolveMount(): void;
  unmount(): void;
  readonly controller: FakeController;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise<void>(function (resolve) {
    setImmediate(resolve);
  });
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

function makeHarness(options: { deferredMount?: boolean; reveal?: { seq: number; start: number; end: number } | null } = {}): Harness {
  const runtime = createHookRuntime();
  const revealed: RevealCall[] = [];
  let doc = SOURCE;
  let mountedCount = 0;
  let pendingResolve: (() => void) | null = null;

  const controller: FakeController = {
    getDoc: () => doc,
    setDoc: (next) => {
      doc = next;
    },
    revealRange: (start, end) => {
      revealed.push({ start, end });
    },
    setReadOnly: () => undefined,
    setDiagnostics: () => undefined,
    setElements: () => undefined,
    focus: () => undefined,
    destroy: () => undefined,
  };

  const fakeRuntime = {
    mountCodeEditor: (host: unknown, mountOptions: unknown): Promise<FakeController> => {
      void host;
      mountedCount += 1;
      const initial = mountOptions && typeof mountOptions === 'object' ? (mountOptions as { doc?: unknown }).doc : undefined;
      if (typeof initial === 'string') doc = initial;
      if (options.deferredMount === true) {
        return new Promise<FakeController>(function (resolve) {
          pendingResolve = () => resolve(controller);
        });
      }
      return Promise.resolve(controller);
    },
  };

  const sandbox: Record<string, unknown> = {
    React: runtime.React,
    // Minimal createElement: records the element and fills `ref.current` (the pane
    // reads `hostRef.current` in its lazy-mount effect).
    h: (type: unknown, props: unknown, ...children: unknown[]) => {
      const elementProps = (props || {}) as Record<string, unknown>;
      const ref = elementProps['ref'];
      if (ref && typeof ref === 'object') (ref as { current: unknown }).current = { nodeType: 1, tag: type };
      return { type, props: elementProps, children };
    },
    __prsEditorRuntime: fakeRuntime,
    console: { log() {}, warn() {}, error() {} },
  };
  runInNewContext(PANE_CODE, sandbox);
  const vm = sandbox['__prsTest'] as { CodeEditorPane: (props: Record<string, unknown>) => unknown };

  let props: Record<string, unknown> = {
    source: SOURCE,
    readOnly: false,
    pending: false,
    dirty: false,
    status: 'saved',
    error: null,
    lint: null,
    elements: [],
    editables: [],
    applySeq: 1,
    applyHistory: false,
    reveal: options.reveal === undefined ? null : options.reveal,
    t: (key: string) => key,
    onChange: () => undefined,
    onSave: () => undefined,
    onCursorElement: () => undefined,
  };

  runtime.setComponent(function () {
    vm.CodeEditorPane(props);
  });
  runtime.render();

  return {
    setProps(next: Record<string, unknown>): void {
      props = { ...props, ...next };
      runtime.render();
    },
    flush,
    revealed,
    reveals: () => revealed.slice(),
    mountCount: () => mountedCount,
    resolveMount(): void {
      if (pendingResolve !== null) {
        const resolve = pendingResolve;
        pendingResolve = null;
        resolve();
      }
    },
    unmount(): void {
      runtime.unmount();
    },
    controller,
  };
}

/* -------------------------------------------------------------------------- */
/* B1 regression                                                               */
/* -------------------------------------------------------------------------- */

describe('CodeEditorPane reveal on lazy first mount (T4.1b B1)', () => {
  it('first lazy mount with pending reveal seq 1 → revealRange is called exactly once with the range; a second reveal gets the new range', async () => {
    // This is what the page does on the first canvas click: the pane is mounted
    // for the first time already carrying reveal.seq = 1.
    const h = makeHarness({ reveal: { seq: 1, start: 68, end: 98 } });
    try {
      await h.flush();
      await h.flush();
      expect(h.mountCount()).toBe(1);
      expect(h.reveals()).toEqual([{ start: 68, end: 98 }]);

      // A second click (the pane is already mounted) → a new reveal range.
      h.setProps({ reveal: { seq: 2, start: 20, end: 44 } });
      await h.flush();
      expect(h.reveals()).toEqual([
        { start: 68, end: 98 },
        { start: 20, end: 44 },
      ]);

      // A plain re-render with a new object but the same seq must not reveal again.
      h.setProps({ reveal: { seq: 2, start: 20, end: 44 } });
      await h.flush();
      expect(h.reveals()).toHaveLength(2);
    } finally {
      h.unmount();
    }
  });

  it('a pane mounted without a reveal does not call revealRange; a later reveal (seq 1) is applied by the [reveal] effect', async () => {
    const h = makeHarness({ reveal: null });
    try {
      await h.flush();
      await h.flush();
      expect(h.mountCount()).toBe(1);
      expect(h.reveals()).toEqual([]);

      h.setProps({ reveal: { seq: 1, start: 10, end: 30 } });
      await h.flush();
      expect(h.reveals()).toEqual([{ start: 10, end: 30 }]);
    } finally {
      h.unmount();
    }
  });

  it('a reveal requested while mountCodeEditor() is still pending is applied when the controller resolves', async () => {
    const h = makeHarness({ deferredMount: true, reveal: null });
    try {
      h.setProps({ reveal: { seq: 1, start: 70, end: 90 } });
      await h.flush();
      expect(h.reveals()).toEqual([]); // controller is not there yet
      h.resolveMount();
      await h.flush();
      await h.flush();
      expect(h.reveals()).toEqual([{ start: 70, end: 90 }]);
    } finally {
      h.unmount();
    }
  });
});
