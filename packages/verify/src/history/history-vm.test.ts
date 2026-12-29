/**
 * T5.2 — VM tests of `HistoryPanel` (`src/client/parts/42-history.js`), criterion 8.
 *
 * The real fragment runs in a tiny React-hook runtime + virtual element tree
 * (same shape as `editor-page.test.ts`): no DOM, no browser, no host. Every host
 * call goes through the fake `runCommand(name, args)` prop; `flushSave`,
 * `onDeckReloaded`, `onLockChange`, `setNotice`, `onRefreshHost` are recorded.
 * Covers: commit list (source badges, covers, date, sha, HEAD), commit → show →
 * diff rows with classes, inline restore confirmation (cancel/confirm/flushSave/
 * restore/no-op/errors), HEAD disabled, variant form (validation, E414, success),
 * switch pending (disabled buttons, duplicate click guard), compare (result,
 * missing slide, errors), E411 degradation, E412/E413 notices, a11y attributes,
 * locked reasons and the en/ru translations.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 30_000 });

const PARTS = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts');
const PRELUDE = readFileSync(join(PARTS, '00-prelude.js'), 'utf8');
const TRANSPORT = readFileSync(join(PARTS, '20-transport.js'), 'utf8');
const HISTORY = readFileSync(join(PARTS, '42-history.js'), 'utf8');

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

function createHookRuntime(): {
  React: Record<string, unknown>;
  setComponent(fn: () => void): void;
  render(): void;
  unmount(): void;
} {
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

function flattenChildren(input: unknown[]): unknown[] {
  const out: unknown[] = [];
  const walk = (item: unknown): void => {
    if (Array.isArray(item)) {
      for (const child of item) walk(child);
    } else if (item !== null && item !== undefined && item !== false && item !== true) {
      out.push(item);
    }
  };
  for (const item of input) walk(item);
  return out;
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
/* Fixtures (fake host data)                                                   */
/* -------------------------------------------------------------------------- */

const shaOf = (ch: string): string => ch.repeat(40);
const SHA = {
  agent: shaOf('a'),
  manual: shaOf('b'),
  export: shaOf('c'),
  deck: shaOf('d'),
  restored: shaOf('e'),
  alt: shaOf('f'),
};
const short = (sha: string): string => sha.slice(0, 7);
const DECK_ID = 'vm-deck';
const thumb = (sha: string, nn = '01'): string => `/presentation-studio/history/${DECK_ID}/thumb/${nn}.png?ref=${sha}`;

interface FakeCommit {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  author: string;
  date: string;
  parents: string[];
  source: string;
  thumbUrl: string;
  service?: boolean;
  kind?: string;
}

function commit(sha: string, subject: string, source: string, parents: string[], date = '2026-12-27T07:22:22+03:00'): FakeCommit {
  return {
    sha,
    shortSha: short(sha),
    subject,
    body: '',
    author: 'Presentation Studio',
    date,
    parents,
    source,
    thumbUrl: `${thumb(sha)}&v=${short(sha)}`,
    service: false,
    kind: 'source',
  };
}

const AGENT = commit(SHA.agent, 'agent: add scaling comparison', 'agent', [SHA.manual]);
const MANUAL = commit(SHA.manual, 'manual: 01-bullets', 'manual', [SHA.export], '2026-12-27T06:10:05+03:00');
const EXPORT = commit(SHA.export, 'export: html,pdf', 'export', [SHA.deck], '2026-12-27T05:00:00+03:00');
const ROOT = commit(SHA.deck, 'deck: created', 'deck', [], '2026-12-27T04:00:00+03:00');
const SERVICE = commit(shaOf('1'), 'manual: thumbnails', 'manual', [SHA.agent], '2026-12-27T07:25:00+03:00');
SERVICE.service = true;
SERVICE.kind = 'thumbnails';
const SERVICE_DETAIL = { ...SERVICE, changed: [], changedSlides: [], changedSlidesTruncated: false, changedSlidesTotal: 0 };

const DIFF_AGENT = [
  'diff --git a/slides/01-bullets.html b/slides/01-bullets.html',
  'index 1111111..2222222 100644',
  '--- a/slides/01-bullets.html',
  '+++ b/slides/01-bullets.html',
  '@@ -13,5 +13,5 @@ notes: |',
  '   <li data-id="b2">same line</li>',
  '-  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling</li>',
  '+  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling, while $O(n^2)$ grows much faster</li>',
  ' </ul>',
  '',
].join('\n');
const DIFF_DELETED = [
  'diff --git a/slides/02-steps.html b/slides/02-steps.html',
  'deleted file mode 100644',
  'index 3333333..0000000',
  '--- a/slides/02-steps.html',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-<h2 data-id="title">Merge sort step by step</h2>',
  '-<div data-id="step-1">Split</div>',
  '',
].join('\n');
const DIFF_MANUAL = [
  'diff --git a/slides/01-bullets.html b/slides/01-bullets.html',
  'index 4444444..5555555 100644',
  '--- a/slides/01-bullets.html',
  '+++ b/slides/01-bullets.html',
  '@@ -1,2 +1,2 @@',
  '-old manual line',
  '+new manual line',
  ' same',
  '',
].join('\n');

const SLIDE_M = {
  slideId: 'why-algorithms',
  file: 'slides/01-bullets.html',
  status: 'M',
  title: 'Why algorithms matter',
  thumbBeforeUrl: thumb(SHA.manual),
  thumbAfterUrl: thumb(SHA.agent),
};
const SLIDE_D = {
  slideId: 'merge-sort-steps',
  file: 'slides/02-steps.html',
  status: 'D',
  title: 'Merge sort step by step',
  thumbBeforeUrl: thumb(SHA.manual, '02'),
  thumbAfterUrl: null,
};
const SLIDE_MANUAL = {
  slideId: 'why-algorithms',
  file: 'slides/01-bullets.html',
  status: 'M',
  title: 'Why algorithms matter',
  thumbBeforeUrl: thumb(SHA.export),
  thumbAfterUrl: thumb(SHA.manual),
};

function detailFor(sha: string): Record<string, unknown> & { changedSlides: Record<string, unknown>[] } {
  if (sha === SHA.agent) {
    return {
      ...AGENT,
      changed: [
        { path: 'slides/01-bullets.html', status: 'M', area: 'slide' },
        { path: 'slides/02-steps.html', status: 'D', area: 'slide' },
        { path: 'deck.yaml', status: 'M', area: 'deck' },
      ],
      changedSlides: [SLIDE_M, SLIDE_D],
    };
  }
  if (sha === SHA.manual) {
    return {
      ...MANUAL,
      changed: [{ path: 'slides/01-bullets.html', status: 'M', area: 'slide' }],
      changedSlides: [SLIDE_MANUAL],
    };
  }
  if (sha === SHA.export) return { ...EXPORT, changed: [], changedSlides: [], changedSlidesTruncated: false, changedSlidesTotal: 0 };
  if (sha === SERVICE.sha) return SERVICE_DETAIL;
  return { ...ROOT, changed: [], changedSlides: [], changedSlidesTruncated: false, changedSlidesTotal: 0 };
}

function slideViewFor(sha: string, slideId: string): Record<string, unknown> | null {
  if (sha === SHA.agent && slideId === 'why-algorithms') {
    return { file: 'slides/01-bullets.html', slideId, status: 'M', diff: DIFF_AGENT, truncated: false };
  }
  if (sha === SHA.agent && slideId === 'merge-sort-steps') {
    return { file: 'slides/02-steps.html', slideId, status: 'D', diff: DIFF_DELETED, truncated: true };
  }
  if (sha === SHA.manual && slideId === 'why-algorithms') {
    return { file: 'slides/01-bullets.html', slideId, status: 'M', diff: DIFF_MANUAL, truncated: false };
  }
  return null;
}

const DECK_VIEW = {
  id: DECK_ID,
  title: 'VM deck',
  theme: 'default',
  builtAt: '2026-12-27T07:22:22.000Z',
  slides: [
    { id: 'why-algorithms', index: 0, file: 'slides/01-bullets.html', layout: 'bullets', title: 'Why algorithms matter', fragments: 0, hasNotes: true, lint: { errors: 0, warnings: 0 }, thumbUrl: null },
    { id: 'merge-sort-steps', index: 1, file: 'slides/02-steps.html', layout: 'steps', title: 'Merge sort step by step', fragments: 0, hasNotes: true, lint: { errors: 0, warnings: 0 }, thumbUrl: null },
  ],
  lint: { errors: 0, warnings: 0 },
  issues: [],
};

const BRANCHES = [
  { name: 'main', isVariant: false, current: true, sha: SHA.agent, shortSha: short(SHA.agent), subject: 'agent: add scaling comparison', date: '2026-12-27T07:22:22+03:00', source: 'agent' },
  { name: 'variant/alt', isVariant: true, current: false, sha: SHA.alt, shortSha: short(SHA.alt), subject: 'manual: 01-bullets', date: '2026-12-27T07:20:00+03:00', source: 'manual' },
];

const RESTORE_COMMIT = commit(SHA.restored, `restore: ${short(SHA.manual)} manual: 01-bullets`, 'restore', [SHA.agent], '2026-12-27T07:30:00+03:00');
const ALT_BRANCHES = [{ ...BRANCHES[0]!, current: false }, { ...BRANCHES[1]!, current: true }];
const ALT_VIEW = { ...DECK_VIEW, builtAt: '2026-12-27T07:40:00.000Z' };
const RESTORE_SCOPE_FAKE = { restored: ['slides/', 'deck.yaml', 'theme/', 'assets/'], untouched: ['export/'] };
const RESTORE_TARGET_FAKE = { sha: SHA.manual, shortSha: short(SHA.manual), subject: 'manual: 01-bullets' };
const COMPARE_SLIDES_FAKE = [
  { slideId: 'why-algorithms', title: 'Why algorithms matter', inA: true, inB: true },
  { slideId: 'merge-sort-steps', title: 'Merge sort step by step', inA: true, inB: true },
];

function compareResultFor(slideId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    a: { ref: 'main', branch: 'main', sha: SHA.agent, shortSha: short(SHA.agent), slideId, file: 'slides/01-bullets.html', title: 'Why algorithms matter', available: true, thumbUrl: thumb(SHA.agent) },
    b: { ref: 'variant/alt', branch: 'variant/alt', sha: SHA.alt, shortSha: short(SHA.alt), slideId, file: 'slides/01-bullets.html', title: 'Why algorithms matter (alt)', available: true, thumbUrl: thumb(SHA.alt) },
    diff: DIFF_AGENT,
    truncated: false,
    slides: COMPARE_SLIDES_FAKE,
    ...extra,
  };
}

/* -------------------------------------------------------------------------- */
/* Sandbox + harness                                                           */
/* -------------------------------------------------------------------------- */

type Handler = (name: string, args: Record<string, unknown>) => unknown | Promise<unknown>;

interface HarnessOptions {
  handler?: Handler;
  props?: Partial<Record<string, unknown>>;
  flush?: () => unknown | Promise<unknown>;
  t?: (key: string, ...args: unknown[]) => string;
}

interface HistoryVm {
  HistoryPanel: (props: Record<string, unknown>) => VNode;
  DICT: { ru: Record<string, string>; en: Record<string, string> };
  prsCreateTranslator: (locale: unknown) => (key: string, ...args: unknown[]) => string;
}

function loadHistoryVm(): HistoryVm {
  const sandbox: Record<string, unknown> = { console: { log() {}, warn() {}, error() {} } };
  const source =
    PRELUDE +
    '\n' +
    TRANSPORT +
    '\n' +
    HISTORY +
    '\nglobalThis.__prsHistoryVm = { HistoryPanel: HistoryPanel, DICT: DICT, prsCreateTranslator: prsCreateTranslator, PRS_HISTORY_CSS: PRS_HISTORY_CSS };\n';
  runInNewContext(source, sandbox, { filename: 'history-vm.js' });
  return sandbox['__prsHistoryVm'] as HistoryVm;
}

const vm = loadHistoryVm();
const tRu = vm.prsCreateTranslator({ getLocale: () => ({ active: 'ru' }), bind: () => null });
const tEn = vm.prsCreateTranslator({ getLocale: () => ({ active: 'en' }), bind: () => null });
const focusCalls: string[] = [];

function h(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): VNode {
  const p: Record<string, unknown> = props ? { ...props } : {};
  const ref = p['ref'];
  if (ref && typeof ref === 'object') {
    // Focus key: id, else the LAST class token (so `prs-restore-cancel`/`prs-history-return-btn` are distinguishable).
    const classes = typeof p['className'] === 'string' ? p['className'].split(/\s+/).filter(Boolean) : [];
    const key = typeof p['id'] === 'string' ? p['id'] : classes.length > 0 ? classes[classes.length - 1]! : 'ref';
    (ref as { current: unknown }).current = {
      focus: () => {
        focusCalls.push(String(key));
      },
    };
  }
  return { type, props: p, children: flattenChildren(children) };
}

interface Notice {
  kind?: string;
  text?: string;
  href?: string | null;
}

async function flushAll(): Promise<void> {
  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < 12; i += 1) await Promise.resolve();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

interface Harness {
  props: Record<string, unknown>;
  calls: Array<{ name: string; args: Record<string, unknown> }>;
  events: string[];
  notices: Notice[];
  reloaded: unknown[];
  lockChanges: boolean[];
  lockActions: Array<string | null>;
  focusNotices: number;
  refreshHost: number;
  state: {
    commits: FakeCommit[];
    current: string;
    head: string;
    branches: typeof BRANCHES;
  };
  vdom(): VNode;
  flush(): Promise<void>;
  rerender(patch: Record<string, unknown>): Promise<void>;
  setHandler(next: Handler): void;
  callsFor(name: string): Array<Record<string, unknown>>;
  byId(id: string): VNode | null;
  findByClass(name: string): VNode[];
  find(predicate: (vnode: VNode) => boolean): VNode[];
  text(): string;
  click(node: VNode | null | undefined): Promise<void>;
  type(node: VNode | null | undefined, value: string): Promise<void>;
  unmount(): void;
}

function makeHarness(options: HarnessOptions = {}): Harness {
  const runtime = createHookRuntime();
  const sandbox: Record<string, unknown> = {
    React: runtime.React,
    h,
    console: { log() {}, warn() {}, error() {} },
  };
  // The fragment was compiled in its own VM context; give THIS instance the same globals
  // (prelude helpers + transport's prsAbsoluteUrl + React/h of this harness).
  runInNewContext(`${PRELUDE}\n${TRANSPORT}\n${HISTORY}\nglobalThis.__HistoryPanel = HistoryPanel;`, sandbox, { filename: 'history-panel-instance.js' });
  const Panel = sandbox['__HistoryPanel'] as (props: Record<string, unknown>) => VNode;

  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const events: string[] = [];
  const notices: Notice[] = [];
  const reloaded: unknown[] = [];
  const lockChanges: boolean[] = [];
  const lockActions: Array<string | null> = [];
  let focusNotices = 0;
  let refreshHost = 0;
  const state = {
    commits: [AGENT, MANUAL, EXPORT, ROOT],
    current: 'main',
    head: SHA.agent,
    branches: BRANCHES,
  };
  let customHandler: Handler | undefined = options.handler;

  function defaultHandler(name: string, args: Record<string, unknown>): unknown {
    switch (name) {
      case 'prs_history_list':
        return { ok: true, deckId: DECK_ID, currentBranch: state.current, head: state.head, commits: state.commits, hasMore: false, detached: false };
      case 'prs_variant_list':
        return { ok: true, current: state.current, base: 'main', branches: state.branches, detached: false };
      case 'prs_history_show': {
        const sha = String(args['commit'] ?? '');
        const slideId = typeof args['slideId'] === 'string' ? args['slideId'] : undefined;
        const detail = detailFor(sha);
        if (slideId === undefined) return { ok: true, commit: detail, slide: null };
        return { ok: true, commit: detail, slide: slideViewFor(sha, slideId) };
      }
      case 'prs_history_restore':
        return { ok: true, commit: RESTORE_COMMIT, created: true, deck: DECK_VIEW, target: RESTORE_TARGET_FAKE, scope: RESTORE_SCOPE_FAKE, savedCurrent: false, savedCommit: null, detached: false };
      case 'prs_variant_switch':
        return { ok: true, current: 'variant/alt', deck: ALT_VIEW };
      case 'prs_variant_create':
        return { ok: true, branch: `variant/${String(args['name'] ?? 'x')}`, created: true, switched: true, current: `variant/${String(args['name'] ?? 'x')}`, deck: DECK_VIEW };
      case 'prs_variant_compare':
        return compareResultFor(String(args['slideId']));
      default:
        return { ok: false, error: { code: 'E410', message: 'unexpected ' + name } };
    }
  }

  const props: Record<string, unknown> = {
    deck: DECK_VIEW,
    t: options.t ?? tRu,
    busy: false,
    locked: false,
    hostGitBusy: false,
    hostState: { revision: 1, busy: {}, highlights: {}, git: { available: true, error: null, lastCommit: null, externalChange: null }, gitBusy: null },
    currentSlideId: 'why-algorithms',
    runCommand: async (name: string, args: Record<string, unknown>) => {
      const copy = JSON.parse(JSON.stringify(args ?? {})) as Record<string, unknown>;
      calls.push({ name, args: copy });
      events.push('command:' + name);
      const handler = customHandler ?? defaultHandler;
      return await handler(name, copy);
    },
    setNotice: (notice: Notice) => {
      notices.push(notice);
      events.push('notice');
    },
    flushSave: async () => {
      events.push('flushSave');
      if (options.flush) return await options.flush();
      return { ok: true };
    },
    onDeckReloaded: async (deck: unknown) => {
      events.push('onDeckReloaded');
      reloaded.push(deck);
    },
    onLockChange: (pending: unknown, action?: unknown) => {
      events.push('lock:' + String(pending === true));
      lockChanges.push(pending === true);
      lockActions.push(typeof action === 'string' && action !== '' ? action : null);
    },
    focusNotice: () => {
      focusNotices += 1;
      events.push('focusNotice');
    },
    onRefreshHost: () => {
      events.push('refreshHost');
      refreshHost += 1;
    },
    ...(options.props ?? {}),
  };

  let tree: VNode | null = null;
  let disposed = false;
  runtime.setComponent(function () {
    tree = Panel(props);
  });
  function render(): void {
    tree = null;
    runtime.render();
  }
  // Render on the next microtask: a custom `handler` option may reference the harness variable,
  // which is assigned only after makeHarness returns (the first command runs from the mount effect).
  Promise.resolve().then(function () {
    if (!disposed) render();
  });

  function walk(node: unknown, visit: (vnode: VNode) => void): void {
    vwalk(node, visit);
  }
  function find(predicate: (vnode: VNode) => boolean): VNode[] {
    const out: VNode[] = [];
    walk(tree, (vnode) => {
      if (predicate(vnode)) out.push(vnode);
    });
    return out;
  }
  const harness: Harness = {
    props,
    calls,
    events,
    notices,
    reloaded,
    lockChanges,
    lockActions,
    get focusNotices() {
      return focusNotices;
    },
    get refreshHost() {
      return refreshHost;
    },
    state,
    vdom: () => {
      if (tree === null) throw new Error('HistoryPanel did not render');
      return tree;
    },
    flush: flushAll,
    async rerender(patch: Record<string, unknown>): Promise<void> {
      Object.assign(props, patch);
      render();
      await flushAll();
    },
    setHandler(next: Handler): void {
      customHandler = next;
    },
    callsFor(name: string): Array<Record<string, unknown>> {
      return calls.filter((call) => call.name === name).map((call) => call.args);
    },
    byId(id: string): VNode | null {
      return find((vnode) => vnode.props['id'] === id)[0] ?? null;
    },
    findByClass(name: string): VNode[] {
      return find((vnode) => hasClass(vnode, name));
    },
    find,
    text(): string {
      return vtext(tree);
    },
    async click(node: VNode | null | undefined): Promise<void> {
      if (!node) throw new Error('click: node not found');
      const onClick = node.props['onClick'];
      if (typeof onClick !== 'function') throw new Error('click: node has no onClick: ' + String(node.props['className']));
      await (onClick as (event: Record<string, unknown>) => unknown)({ preventDefault() {}, stopPropagation() {} });
      await flushAll();
    },
    async type(node: VNode | null | undefined, value: string): Promise<void> {
      if (!node) throw new Error('type: node not found');
      const onChange = node.props['onChange'];
      if (typeof onChange !== 'function') throw new Error('type: node has no onChange');
      await (onChange as (event: Record<string, unknown>) => unknown)({ target: { value } });
      await flushAll();
    },
    unmount(): void {
      disposed = true;
      runtime.unmount();
    },
  };
  return harness;
}

/** A promise the test can resolve/reject explicitly (for pending-state assertions). */
function deferred<T>(): { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function commitBySha(h: Harness, sha: string): VNode {
  const node = h.findByClass('prs-commit').find((vnode) => vnode.props['data-sha'] === sha);
  if (!node) throw new Error(`commit ${sha} not rendered`);
  return node;
}

/** First descendant of `node` matching `predicate` (the node itself excluded). */
function findIn(node: VNode, predicate: (vnode: VNode) => boolean): VNode | undefined {
  const out: VNode[] = [];
  vwalk(node, (vnode) => {
    if (vnode !== node && predicate(vnode)) out.push(vnode);
  });
  return out[0];
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

describe('HistoryPanel — commit list, variant list and the first load', () => {
  it('mounts: loads history list + variant list, renders source badges, covers, dates, short shas, HEAD and the current branch', async () => {
    focusCalls.length = 0;
    const h1 = makeHarness();
    await h1.flush();
    expect(h1.calls.map((call) => call.name)).toEqual(['prs_history_list', 'prs_variant_list']);
    expect(h1.calls[0]?.args).toEqual({ deckId: DECK_ID });
    expect(h1.calls[1]?.args).toEqual({ deckId: DECK_ID });

    // Header: title, current branch chip (aria-current), refresh button.
    expect(vtext(h1.findByClass('prs-panel-title')[0])).toBe('История');
    const chip = h1.findByClass('prs-history-branch-chip')[0];
    expect(chip && vtext(chip)).toBe('main');
    expect(chip?.props['aria-current']).toBe('true');
    const refresh = h1.findByClass('prs-history-refresh')[0];
    expect(refresh && vtext(refresh)).toBe('Обновить');
    expect(refresh?.props['type']).toBe('button');

    // Four commits in host order; the first one is HEAD.
    const commits = h1.findByClass('prs-commit');
    expect(commits).toHaveLength(4);
    expect(commits.map((node) => node.props['data-sha'])).toEqual([SHA.agent, SHA.manual, SHA.export, SHA.deck]);
    expect(commits.map((node) => node.props['data-source'])).toEqual(['agent', 'manual', 'export', 'deck']);
    expect(commits.map((node) => vtext(node))).toEqual([
      'Агентadd scaling comparison' + short(SHA.agent) + '27.12.2026 07:22' + 'HEAD',
      'Вручную01-bullets' + short(SHA.manual) + '27.12.2026 06:10',
      'Экспортhtml,pdf' + short(SHA.export) + '27.12.2026 05:00',
      'ДекаСоздание деки' + short(SHA.deck) + '27.12.2026 04:00',
    ]);
    // Source badge labels and HEAD badge.
    expect(h1.findByClass('prs-source-badge').map((node) => vtext(node))).toEqual(['Агент', 'Вручную', 'Экспорт', 'Дека']);
    expect(h1.findByClass('prs-head-badge')).toHaveLength(1);
    expect(vtext(h1.findByClass('prs-head-badge')[0])).toBe('HEAD');
    // Covers: prsAbsoluteUrl without a document returns the host URL; all four <img> are lazy; no placeholder yet.
    const covers = h1.find((vnode) => vnode.type === 'img');
    expect(covers.map((img) => img.props['src'])).toEqual([AGENT.thumbUrl, MANUAL.thumbUrl, EXPORT.thumbUrl, ROOT.thumbUrl]);
    expect(covers.every((img) => img.props['loading'] === 'lazy' && img.props['alt'] === '')).toBe(true);
    expect(h1.findByClass('prs-commit-thumb-missing')).toHaveLength(0);
    // The cover of a broken image falls back to the placeholder («Нет миниатюры», no <img>).
    (covers[2]?.props['onError'] as () => void)();
    await h1.flush();
    expect(h1.find((vnode) => vnode.type === 'img')).toHaveLength(3);
    expect(h1.findByClass('prs-commit-thumb-missing').map((node) => vtext(node))).toEqual(['Нет миниатюры']);
    // Commit ARIA labels / list semantics.
    expect(commits[0]?.props['aria-label']).toBe('Коммит ' + short(SHA.agent) + ': agent: add scaling comparison');
    expect(h1.findByClass('prs-history-commits')[0]?.props).toMatchObject({ role: 'list', 'aria-label': 'Коммиты текущей ветки' });
    expect(h1.findByClass('prs-history-commits')[0]?.children.every((child) => isVNode(child) && child.props['role'] === 'listitem')).toBe(true);
    // T5.4 MIN-2: prefix-less subject in the list, the RAW subject in title/aria-label, HEAD in the meta line.
    expect(commits[0]?.props['title']).toBe('agent: add scaling comparison');
    expect(vtext(findIn(commits[0]!, (v) => hasClass(v, 'prs-commit-meta'))!)).toContain('HEAD');
    expect(vtext(findIn(commits[0]!, (v) => hasClass(v, 'prs-commit-line'))!)).not.toContain('HEAD');
    // T5.4 MIN-1: the section below is «Коммиты» (one «История» heading per panel).
    expect(h1.findByClass('prs-history-subtitle').map((node) => vtext(node))).toEqual(['Варианты', 'Коммиты']);

    // Variants: base «main» (основная + текущая) and variant/alt (вариант, with a switch button).
    const variants = h1.findByClass('prs-variant');
    expect(variants).toHaveLength(2);
    expect(variants[0]?.props['data-branch']).toBe('main');
    expect(variants[0]?.props['aria-current']).toBe('true');
    expect(vtext(variants[0])).toContain('main');
    expect(vtext(variants[0])).toContain('основная');
    expect(vtext(variants[0])).toContain('текущая');
    expect(vtext(variants[0])).not.toContain('Переключиться');
    expect(variants[0]?.props['aria-current']).toBe('true');
    expect(variants[1]?.props['data-branch']).toBe('variant/alt');
    expect(variants[1]?.props['aria-current']).toBeUndefined();
    expect(vtext(variants[1])).toContain('вариант');
    expect(vtext(variants[1])).toContain(short(SHA.alt));
    const switchButton = h1.findByClass('prs-variant-switch')[0];
    expect(switchButton?.props['data-switch-branch']).toBe('variant/alt');
    expect(vtext(switchButton)).toBe('Переключиться');
    expect(switchButton?.props['disabled']).toBe(false);
    expect(switchButton?.props['title']).toBe('Переключиться на ветку variant/alt');
    // The hint before a commit is selected.
    expect(h1.text()).toContain('Выберите коммит, чтобы увидеть изменения.');
    // No detail before a selection.
    expect(h1.findByClass('prs-history-detail')).toHaveLength(0);
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);
    h1.unmount();
  });

  it('all buttons carry an explicit type="button"; lists/forms/statuses/errors use ARIA roles and labels', async () => {
    const h1 = makeHarness();
    await h1.flush();
    const buttons = h1.find((vnode) => vnode.type === 'button');
    expect(buttons.length).toBeGreaterThan(5);
    for (const button of buttons) expect(button.props['type'], String(button.props['className'])).toBe('button');
    // Roles/labels: variant and commit lists, forms, diff region.
    expect(h1.findByClass('prs-history-variants-list')[0]?.props).toMatchObject({ role: 'list', 'aria-label': 'Ветки деки' });
    expect(h1.findByClass('prs-history-variants')[0]?.props['aria-label']).toBe('Ветки деки');
    await h1.click(commitBySha(h1, SHA.agent));
    expect(h1.findByClass('prs-diff-body')[0]?.props).toMatchObject({ role: 'region', 'aria-label': 'diff слайда', tabIndex: 0 });
    expect(h1.findByClass('prs-diff')[0]?.props).toMatchObject({ role: 'group', 'aria-label': 'diff слайда' });
    // Inline create form: group + input labels + description.
    await h1.click(h1.findByClass('prs-variant-new')[0]);
    expect(h1.findByClass('prs-variant-form')[0]?.props).toMatchObject({ role: 'group', 'aria-label': 'Создать вариант' });
    const input = h1.byId('prs-variant-name-input');
    expect(input?.props).toMatchObject({ type: 'text', 'aria-label': 'Имя варианта', 'aria-describedby': 'prs-variant-name-hint', 'aria-invalid': 'false' });
    expect(vtext(h1.byId('prs-variant-name-hint'))).toContain('variant/<имя>');
    h1.unmount();
  });
});

describe('HistoryPanel — select a commit, changed slides, diff rows', () => {
  it('selecting a commit calls show twice (detail, then the first changed slide) and renders before/after thumbnails + diff rows with classes', async () => {
    const h1 = makeHarness();
    await h1.flush();
    h1.events.length = 0;
    await h1.click(commitBySha(h1, SHA.agent));
    const showCalls = h1.callsFor('prs_history_show');
    expect(showCalls).toEqual([{ deckId: DECK_ID, commit: SHA.agent }, { deckId: DECK_ID, commit: SHA.agent, slideId: 'why-algorithms' }]);
    // Selected commit: active class + aria-current.
    const selected = commitBySha(h1, SHA.agent);
    expect(selected.props['aria-current']).toBe('true');
    expect(selected.props['className']).toContain('prs-commit-active');
    expect(commitBySha(h1, SHA.manual).props['aria-current']).toBeUndefined();

    // Detail header.
    const detail = h1.findByClass('prs-history-detail')[0];
    expect(detail?.props['aria-label']).toBe('Детали коммита');
    expect(h1.text()).toContain('agent: add scaling comparison');
    expect(h1.text()).toContain('Presentation Studio');
    expect(h1.text()).toContain('Изменено файлов: 3');
    // Changed slides: M and D, status badges A/M/D, before/after thumbnails.
    const slides = h1.findByClass('prs-changed-slide');
    expect(slides.map((node) => node.props['data-slide-id'])).toEqual(['why-algorithms', 'merge-sort-steps']);
    expect(slides.map((node) => node.props['data-status'])).toEqual(['M', 'D']);
    expect(slides[0]?.props['aria-current']).toBe('true');
    expect(vtext(slides[0])).toContain('M');
    expect(vtext(slides[0])).toContain('why-algorithms');
    expect(vtext(slides[0])).toContain('Why algorithms matter');
    expect(vtext(slides[1])).toContain('D');
    // Thumbnails: M → before + after; D → before only (no after image, the absent one is not rendered).
    const before = h1.findByClass('prs-changed-thumb').filter((node) => node.props['data-thumb'] === 'before');
    const after = h1.findByClass('prs-changed-thumb').filter((node) => node.props['data-thumb'] === 'after');
    expect(before).toHaveLength(2);
    expect(after).toHaveLength(1);
    const beforeImgs = before.map((node) => findIn(node, (child) => child.type === 'img')?.props['src'] ?? null);
    expect(beforeImgs).toEqual([SLIDE_M.thumbBeforeUrl, SLIDE_D.thumbBeforeUrl]);
    const afterImgs = after.map((node) => findIn(node, (child) => child.type === 'img')?.props['src'] ?? null);
    expect(afterImgs).toEqual([SLIDE_M.thumbAfterUrl]);
    expect(vtext(before[0])).toContain('до');
    expect(vtext(after[0])).toContain('после');
    // Other changed files: count + list (deck.yaml is not a changed slide).
    expect(h1.findByClass('prs-history-files')[0]?.props['aria-label']).toBe('Прочие файлы');
    expect(h1.findByClass('prs-history-file').map((node) => vtext(node))).toEqual(['Mdeck.yaml']);

    // Diff of the auto-selected slide: exact rows/classes (hunk, ctx, del, add, meta).
    const rows = h1.findByClass('prs-diff-row');
    expect(rows.map((row) => [row.props['data-kind'], vtext(row)])).toEqual([
      ['meta', 'diff --git a/slides/01-bullets.html b/slides/01-bullets.html'],
      ['meta', 'index 1111111..2222222 100644'],
      ['meta', '--- a/slides/01-bullets.html'],
      ['meta', '+++ b/slides/01-bullets.html'],
      ['hunk', '@@ -13,5 +13,5 @@ notes: |'],
      ['ctx', '   <li data-id="b2">same line</li>'],
      ['del', '-  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling</li>'],
      ['add', '+  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling, while $O(n^2)$ grows much faster</li>'],
      ['ctx', ' </ul>'],
    ]);
    expect(rows[0]?.props['className']).toBe('prs-diff-row prs-diff-meta');
    expect(rows[5]?.props['className']).toBe('prs-diff-row prs-diff-ctx');
    expect(rows[6]?.props['className']).toBe('prs-diff-row prs-diff-del');
    expect(rows[7]?.props['className']).toBe('prs-diff-row prs-diff-add');
    expect(rows[4]?.props['className']).toBe('prs-diff-row prs-diff-hunk');
    expect(h1.findByClass('prs-diff-truncated')).toHaveLength(0);

    // Choose the deleted slide: one more show with slideId; D diff and the truncated badge.
    await h1.click(slides[1]);
    expect(h1.callsFor('prs_history_show')).toEqual([
      { deckId: DECK_ID, commit: SHA.agent },
      { deckId: DECK_ID, commit: SHA.agent, slideId: 'why-algorithms' },
      { deckId: DECK_ID, commit: SHA.agent, slideId: 'merge-sort-steps' },
    ]);
    const slidesAfter = h1.findByClass('prs-changed-slide');
    expect(slidesAfter[1]?.props['aria-current']).toBe('true');
    expect(slidesAfter[0]?.props['aria-current']).toBeUndefined();
    expect(h1.findByClass('prs-diff-add')).toHaveLength(0);
    expect(h1.findByClass('prs-diff-del').map((node) => vtext(node))).toEqual(['-<h2 data-id="title">Merge sort step by step</h2>', '-<div data-id="step-1">Split</div>']);
    const truncated = h1.findByClass('prs-diff-truncated')[0];
    expect(truncated && vtext(truncated)).toBe('diff обрезан');
    expect(truncated?.props['role']).toBe('status');
    expect(h1.findByClass('prs-changed-thumb').filter((node) => node.props['data-thumb'] === 'after')).toHaveLength(1); // still only the M slide has an after thumb
    h1.unmount();
  });

  it('a commit without changed slides (export) shows the empty message and no diff; E413 in show → inline error + list reload', async () => {
    const h1 = makeHarness();
    await h1.flush();
    await h1.click(commitBySha(h1, SHA.export));
    expect(h1.callsFor('prs_history_show')).toEqual([{ deckId: DECK_ID, commit: SHA.export }]);
    expect(h1.text()).toContain('Слайды не изменялись.');
    expect(h1.text()).toContain('Изменено файлов: 0');
    expect(h1.findByClass('prs-diff')).toHaveLength(0);

    // A commit that vanished on the host → E413 → inline error + a fresh list load.
    const callsBefore = h1.calls.length;
    await h1.click(commitBySha(h1, SHA.manual));
    expect(h1.callsFor('prs_history_show').some((args) => args['commit'] === SHA.manual)).toBe(true);
    // Now make the next show fail with E413:
    h1.setHandler((name, args) => {
      if (name === 'prs_history_show') return { ok: false, error: { code: 'E413', message: 'коммит «' + String(args['commit']) + '» не найден' } };
      return defaultHandlerFor(h1, name, args);
    });
    await h1.click(commitBySha(h1, SHA.export));
    expect(h1.findByClass('prs-inline-error').map((node) => vtext(node)).join(' ')).toContain('E413');
    expect(h1.findByClass('prs-inline-error')[0]?.props['role']).toBe('alert');
    // list reloaded after E413 (history_list + variant_list again).
    expect(h1.calls.slice(callsBefore).filter((call) => call.name === 'prs_history_list').length).toBeGreaterThanOrEqual(1);
    h1.unmount();
  });

  it('a truncated diff shows «diff обрезан»; an empty diff shows the no-diff message', async () => {
    const h1 = makeHarness();
    await h1.flush();
    await h1.click(commitBySha(h1, SHA.agent));
    // The second slide of the agent commit has truncated:true in the fixture.
    await h1.click(h1.findByClass('prs-changed-slide')[1]);
    expect(vtext(h1.findByClass('prs-diff-truncated')[0])).toBe('diff обрезан');
    // A commit with an empty diff string → the no-diff message instead of rows.
    h1.setHandler((name, args) => {
      if (name === 'prs_history_show' && typeof args['slideId'] === 'string') {
        return { ok: true, commit: detailFor(SHA.manual), slide: { file: 'slides/01-bullets.html', slideId: 'why-algorithms', status: 'M', diff: '', truncated: false } };
      }
      return defaultHandlerFor(h1, name, args);
    });
    await h1.click(commitBySha(h1, SHA.manual));
    expect(h1.findByClass('prs-diff-row')).toHaveLength(0);
    expect(vtext(h1.findByClass('prs-diff')[0])).toContain('diff недоступен.');
    h1.unmount();
  });
});

describe('HistoryPanel — restore: inline confirmation, flushSave, lock and notices', () => {
  async function selectOlderCommit(h1: Harness): Promise<void> {
    await h1.flush();
    await h1.click(commitBySha(h1, SHA.manual));
  }

  it('HEAD is disabled with «Это текущая версия»; an older commit opens the INLINE confirm (no window.confirm), cancel closes it without a restore call', async () => {
    focusCalls.length = 0;
    const h1 = makeHarness();
    await h1.flush();
    await h1.click(commitBySha(h1, SHA.agent)); // HEAD
    const headButton = h1.findByClass('prs-history-return-btn')[0];
    expect(headButton?.props['disabled']).toBe(true);
    expect(headButton?.props['title']).toBe('Это текущая версия');
    expect(vtext(headButton)).toBe('Вернуть к этому коммиту');
    expect(vtext(h1.findByClass('prs-history-current-note')[0])).toBe('Это текущая версия');
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);

    await h1.click(commitBySha(h1, SHA.manual)); // older
    const button = h1.findByClass('prs-history-return-btn')[0];
    expect(button?.props['disabled']).toBe(false);
    // T5.4 M2: the CTA title carries the full scope + target subject/shortSha.
    expect(button?.props['title']).toBe(
      'Вернуть slides/, deck.yaml, theme/, assets/ из коммита ' + short(SHA.manual) + ' «manual: 01-bullets» новым коммитом; export/ не трогается',
    );
    expect(vtext(h1.findByClass('prs-history-scope-hint')[0])).toContain('export/ не трогается');
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);
    await h1.click(button);
    // Inline confirmation block, not a native dialog.
    const confirm = h1.findByClass('prs-history-confirm')[0];
    // T5.4 M2: role=alertdialog (no focus trap), target summary + scope inside the block, focus on «Отмена».
    expect(confirm?.props).toMatchObject({ role: 'alertdialog', 'aria-label': 'Подтверждение возврата', 'aria-modal': 'false' });
    expect(vtext(h1.findByClass('prs-history-confirm-target')[0])).toContain('manual: 01-bullets');
    expect(vtext(h1.findByClass('prs-history-confirm-target')[0])).toContain(short(SHA.manual));
    expect(vtext(h1.findByClass('prs-history-confirm-text')[0])).toBe(
      'Вернуть слайды к ' + short(SHA.manual) + ' «manual: 01-bullets»? Текущее состояние останется в истории; несохранённые правки, если есть, будут зафиксированы отдельным коммитом.',
    );
    expect(vtext(h1.findByClass('prs-history-confirm-scope')[0])).toBe('Восстанавливается: slides/, deck.yaml, theme/, assets/. Не трогается: export/.');
    expect(focusCalls).toContain('prs-restore-cancel');
    // T5.4 M2: the main CTA is disabled while the confirmation is open.
    const ctaWhileOpen = h1.findByClass('prs-history-return-btn')[0];
    expect(ctaWhileOpen?.props['disabled']).toBe(true);
    expect(ctaWhileOpen?.props['title']).toBe('Подтвердите или отмените возврат ниже');
    expect(h1.findByClass('prs-restore-confirm').map((node) => vtext(node))).toEqual(['Вернуть']);
    expect(h1.findByClass('prs-restore-cancel').map((node) => vtext(node))).toEqual(['Отмена']);
    expect(h1.callsFor('prs_history_restore')).toHaveLength(0);
    expect(h1.events).not.toContain('flushSave');

    // Cancel: closes the inline confirmation, nothing is sent, the detail stays.
    await h1.click(h1.findByClass('prs-restore-cancel')[0]);
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);
    // T5.4 M2: cancel returns focus to the restore CTA.
    expect(focusCalls).toContain('prs-history-return-btn');
    expect(h1.callsFor('prs_history_restore')).toHaveLength(0);
    expect(h1.findByClass('prs-history-detail')).toHaveLength(1);
    expect(h1.lockChanges).toEqual([]);
    h1.unmount();
  });

  it('confirm: flushSave BEFORE the command, lock true → restore → onDeckReloaded → notice → lock false; the list reloads and the detail is cleared', async () => {
    const h1 = makeHarness();
    await selectOlderCommit(h1);
    // The host has a new restore: commit on top after the restore.
    h1.state.commits = [RESTORE_COMMIT, AGENT, MANUAL, EXPORT, ROOT];
    h1.state.head = SHA.restored;
    h1.events.length = 0;
    await h1.click(h1.findByClass('prs-history-return-btn')[0]);
    await h1.click(h1.findByClass('prs-restore-confirm')[0]);

    // Order: flushSave → lock(true) → command → onDeckReloaded → notice → lock(false) → list reload.
    const seq = h1.events.filter((event) => event === 'flushSave' || event === 'lock:true' || event === 'lock:false' || event === 'command:prs_history_restore' || event === 'onDeckReloaded' || event === 'notice' || event === 'command:prs_history_list' || event === 'command:prs_variant_list');
    expect(seq).toEqual([
      'flushSave',
      'lock:true',
      'command:prs_history_restore',
      'onDeckReloaded',
      'notice',
      'command:prs_history_list',
      'command:prs_variant_list',
      'lock:false',
    ]);
    expect(h1.callsFor('prs_history_restore')).toEqual([{ deckId: DECK_ID, commit: SHA.manual }]);
    expect(h1.lockChanges).toEqual([true, false]);
    expect(h1.lockActions).toEqual(['restore', null]);
    expect(h1.reloaded).toEqual([DECK_VIEW]);
    expect(h1.notices).toHaveLength(1);
    expect(h1.notices[0]).toEqual({
      kind: 'info',
      text:
        'Слайды возвращены к ' +
        short(SHA.manual) +
        ' «manual: 01-bullets»; восстановлены slides/, deck.yaml, theme/, assets/, export/ не затронут. Создан коммит ' +
        short(SHA.restored) +
        '.',
    });
    // T5.4 M2: focus moves to the notice after a successful restore.
    expect(h1.focusNotices).toBe(1);
    // List reloaded: the new restore: commit is first, nothing stays selected, no inline confirm.
    expect(h1.callsFor('prs_history_list').length).toBeGreaterThanOrEqual(2);
    expect(h1.callsFor('prs_variant_list').length).toBeGreaterThanOrEqual(2);
    const commits = h1.findByClass('prs-commit');
    expect(commits[0]?.props['data-sha']).toBe(SHA.restored);
    expect(commits[0]?.props['data-source']).toBe('restore');
    expect(vtext(commits[0])).toContain('Возврат');
    expect(h1.findByClass('prs-history-detail')).toHaveLength(0);
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);
    expect(h1.findByClass('prs-commit-active')).toHaveLength(0);
    // The button is usable again (lock false) and the refresh button is not disabled.
    expect(h1.findByClass('prs-history-refresh')[0]?.props['disabled']).toBe(false);
    h1.unmount();
  });

  it('restore no-op (created:false) → restoredNoopNotice (info), still reloads the list', async () => {
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_restore') {
          return { ok: true, commit: { ...AGENT }, created: false, deck: DECK_VIEW };
        }
        return defaultHandlerFor(h1, name, args);
      },
    });
    await selectOlderCommit(h1);
    await h1.click(h1.findByClass('prs-history-return-btn')[0]);
    await h1.click(h1.findByClass('prs-restore-confirm')[0]);
    expect(h1.notices[0]).toEqual({
      kind: 'info',
      text: 'Слайды уже соответствуют коммиту ' + short(SHA.manual) + ' «manual: 01-bullets»; export/ не затронут.',
    });
    expect(h1.lockChanges).toEqual([true, false]);
    h1.unmount();
  });

  it('flushSave failure aborts the restore: no restore command, error notice + inline error, the confirm closes, the editor is never locked', async () => {
    const h1 = makeHarness({ flush: () => ({ ok: false, error: { code: 'E409', message: 'исходник изменён вне этого редактора' } }) });
    await selectOlderCommit(h1);
    h1.events.length = 0;
    await h1.click(h1.findByClass('prs-history-return-btn')[0]);
    await h1.click(h1.findByClass('prs-restore-confirm')[0]);
    expect(h1.events).toContain('flushSave');
    expect(h1.callsFor('prs_history_restore')).toHaveLength(0);
    expect(h1.events).not.toContain('lock:true');
    expect(h1.lockChanges).toEqual([]);
    expect(h1.notices[0]).toMatchObject({ kind: 'error' });
    expect(String(h1.notices[0]?.text)).toContain('Не удалось вернуть слайды');
    expect(String(h1.notices[0]?.text)).toContain('E409');
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);
    expect(h1.findByClass('prs-inline-error').map((node) => vtext(node)).join(' ')).toContain('E409');
    expect(h1.findByClass('prs-history-detail')).toHaveLength(1);
    h1.unmount();
  });

  it('restore E412/E413 → error notice (E411 also switches to the degradation block); the lock is released and the detail stays', async () => {
    for (const code of ['E412', 'E413']) {
      const h1 = makeHarness({
        handler: (name, args) => {
          if (name === 'prs_history_restore') return { ok: false, error: { code, message: `${code}: git failure` } };
          return defaultHandlerFor(h1, name, args);
        },
      });
      await selectOlderCommit(h1);
      await h1.click(h1.findByClass('prs-history-return-btn')[0]);
      await h1.click(h1.findByClass('prs-restore-confirm')[0]);
      expect(h1.lockChanges, code).toEqual([true, false]);
      expect(h1.reloaded, code).toEqual([]);
      expect(h1.notices[0], code).toMatchObject({ kind: 'error' });
      expect(String(h1.notices[0]?.text), code).toContain('Не удалось вернуть слайды');
      expect(String(h1.notices[0]?.text), code).toContain(code);
      expect(h1.findByClass('prs-history-detail'), code).toHaveLength(1);
      expect(h1.findByClass('prs-history-confirm'), code).toHaveLength(0);
      expect(h1.findByClass('prs-history-degraded'), code).toHaveLength(0);
      h1.unmount();
    }
    // E411: notice + the whole tab becomes the degradation block.
    const h2 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_restore') return { ok: false, error: { code: 'E411', message: 'E411: git не найден' } };
        return defaultHandlerFor(h2, name, args);
      },
    });
    await selectOlderCommit(h2);
    await h2.click(h2.findByClass('prs-history-return-btn')[0]);
    await h2.click(h2.findByClass('prs-restore-confirm')[0]);
    expect(h2.lockChanges).toEqual([true, false]);
    expect(h2.notices[0]).toMatchObject({ kind: 'error' });
    expect(h2.findByClass('prs-history-degraded')).toHaveLength(1);
    expect(vtext(h2.findByClass('prs-history-degraded')[0])).toContain('Git недоступен — история и варианты отключены');
    h2.unmount();
  });
});

describe('HistoryPanel — variants: switch / create / compare', () => {
  it('switch: while the command is pending the buttons are disabled and a second click sends no second request; success → onDeckReloaded + notice + refresh', async () => {
    const gate = deferred<unknown>();
    let switchCalls = 0;
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_variant_switch') {
          switchCalls += 1;
          return gate.promise;
        }
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    await h1.click(h1.findByClass('prs-variant-switch')[0]);
    // Pending: switchingBranch = 'variant/alt' → disabled + pending label for this branch,
    // all other action buttons disabled as well.
    expect(switchCalls).toBe(1);
    expect(h1.callsFor('prs_variant_switch')).toEqual([{ deckId: DECK_ID, branch: 'variant/alt' }]);
    const pendingSwitch = h1.findByClass('prs-variant-switch')[0];
    expect(pendingSwitch?.props['disabled']).toBe(true);
    expect(pendingSwitch?.props['aria-busy']).toBe('true');
    expect(vtext(pendingSwitch)).toBe('Переключаем…');
    expect(h1.findByClass('prs-variant-new')[0]?.props['disabled']).toBe(true);
    expect(h1.findByClass('prs-compare-open')[0]?.props['disabled']).toBe(true);
    expect(h1.findByClass('prs-commit').every((node) => node.props['disabled'] === true)).toBe(true);
    expect(h1.lockChanges).toEqual([true]);
    expect(h1.lockActions).toEqual(['switch']);
    // Duplicate clicks while pending must not send another request.
    await h1.click(pendingSwitch);
    await h1.click(h1.findByClass('prs-variant-new')[0]);
    expect(switchCalls).toBe(1);
    expect(h1.callsFor('prs_variant_switch')).toHaveLength(1);

    // Resolve: the fake host is now on variant/alt, the new view is returned.
    h1.state.current = 'variant/alt';
    h1.state.branches = ALT_BRANCHES;
    gate.resolve({ ok: true, current: 'variant/alt', deck: ALT_VIEW });
    await h1.flush();
    expect(h1.reloaded).toEqual([ALT_VIEW]);
    expect(h1.lockChanges).toEqual([true, false]);
    expect(h1.notices[0]).toEqual({ kind: 'info', text: 'Открыта ветка variant/alt.' });
    // List reloaded: variant/alt is current, main offers a switch button, variant/alt does not.
    expect(h1.callsFor('prs_variant_list').length).toBeGreaterThanOrEqual(2);
    const variants = h1.findByClass('prs-variant');
    expect(variants[1]?.props['aria-current']).toBe('true');
    expect(variants[1]?.props['data-branch']).toBe('variant/alt');
    expect(h1.findByClass('prs-variant-switch').map((node) => node.props['data-switch-branch'])).toEqual(['main']);
    expect(h1.findByClass('prs-variant-switch')[0]?.props['disabled']).toBe(false);
    h1.unmount();
  });

  it('switch error E413 → error notice, list reload, lock released; flushSave failure aborts before the switch call', async () => {
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_variant_switch') return { ok: false, error: { code: 'E413', message: 'ветка «variant/alt» не найдена' } };
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    const listsBefore = h1.callsFor('prs_history_list').length;
    await h1.click(h1.findByClass('prs-variant-switch')[0]);
    expect(h1.lockChanges).toEqual([true, false]);
    expect(h1.notices[0]).toMatchObject({ kind: 'error' });
    expect(String(h1.notices[0]?.text)).toContain('Не удалось переключиться');
    expect(String(h1.notices[0]?.text)).toContain('E413');
    expect(h1.reloaded).toEqual([]);
    expect(h1.callsFor('prs_history_list').length).toBeGreaterThan(listsBefore);
    expect(h1.findByClass('prs-variant-switch')[0]?.props['disabled']).toBe(false);
    h1.unmount();

    const h2 = makeHarness({ flush: () => ({ ok: false, error: { code: 'E409', message: 'stale' } }) });
    await h2.flush();
    await h2.click(h2.findByClass('prs-variant-switch')[0]);
    expect(h2.callsFor('prs_variant_switch')).toHaveLength(0);
    expect(h2.lockChanges).toEqual([]);
    expect(h2.notices[0]).toMatchObject({ kind: 'error' });
    expect(String(h2.notices[0]?.text)).toContain('E409');
    h2.unmount();
  });

  it('create: inline form focuses the name input; invalid name is rejected locally; E414 is shown inline; success → onDeckReloaded, notice, refresh; switch:false notice; cancel', async () => {
    focusCalls.length = 0;
    const h1 = makeHarness();
    await h1.flush();
    await h1.click(h1.findByClass('prs-variant-new')[0]);
    expect(h1.findByClass('prs-variant-form')).toHaveLength(1);
    expect(focusCalls).toContain('prs-variant-name-input');
    const input = h1.byId('prs-variant-name-input');
    expect(vtext(h1.findByClass('prs-variant-branch')[0])).toBe('Ветка: variant/…');

    // Invalid name: inline error, no command, no lock, no flush.
    await h1.type(input, 'Bad Name');
    await h1.click(h1.findByClass('prs-variant-create')[0]);
    expect(h1.callsFor('prs_variant_create')).toHaveLength(0);
    const inline = h1.findByClass('prs-inline-error')[0];
    expect(inline?.props['role']).toBe('alert');
    expect(vtext(inline)).toBe('Недопустимое имя: строчные латинские буквы и цифры, слова через дефис, 1–32 символа.');
    expect(h1.byId('prs-variant-name-input')?.props['aria-invalid']).toBe('true');
    expect(h1.findByClass('prs-variant-form')).toHaveLength(1);

    // Valid name, E414 from the host → inline error with the name, form stays open.
    await h1.type(h1.byId('prs-variant-name-input'), 'alt');
    expect(vtext(h1.findByClass('prs-variant-branch')[0])).toBe('Ветка: variant/alt');
    expect(h1.findByClass('prs-inline-error')).toHaveLength(0);
    h1.setHandler((name, args) => {
      if (name === 'prs_variant_create') return { ok: false, error: { code: 'E414', message: 'ветка «variant/alt» уже существует' } };
      return defaultHandlerFor(h1, name, args);
    });
    await h1.click(h1.findByClass('prs-variant-create')[0]);
    expect(h1.callsFor('prs_variant_create')).toEqual([{ deckId: DECK_ID, name: 'alt' }]);
    expect(h1.lockChanges).toEqual([true, false]);
    expect(h1.findByClass('prs-variant-form')).toHaveLength(1);
    expect(vtext(h1.findByClass('prs-inline-error')[0])).toBe('Вариант «alt» уже существует.');
    expect(h1.notices).toHaveLength(0); // E414 is an inline form error, not a page notice
    expect(h1.reloaded).toEqual([]);

    // Success: fresh name, host creates + switches; the form closes and the deck reloads.
    h1.setHandler((name, args) => {
      if (name === 'prs_variant_create') {
        return { ok: true, branch: 'variant/fresh', created: true, switched: true, current: 'variant/fresh', deck: ALT_VIEW };
      }
      return defaultHandlerFor(h1, name, args);
    });
    await h1.type(h1.byId('prs-variant-name-input'), 'fresh');
    h1.events.length = 0;
    await h1.click(h1.findByClass('prs-variant-create')[0]);
    expect(h1.callsFor('prs_variant_create')).toEqual([{ deckId: DECK_ID, name: 'alt' }, { deckId: DECK_ID, name: 'fresh' }]);
    expect(h1.events.indexOf('flushSave')).toBeLessThan(h1.events.indexOf('lock:true'));
    expect(h1.events.indexOf('lock:true')).toBeLessThan(h1.events.indexOf('command:prs_variant_create'));
    expect(h1.events.indexOf('onDeckReloaded')).toBeGreaterThan(h1.events.indexOf('command:prs_variant_create'));
    expect(h1.events.indexOf('lock:false')).toBeGreaterThan(h1.events.indexOf('onDeckReloaded'));
    expect(h1.lockChanges).toEqual([true, false, true, false]);
    expect(h1.reloaded).toEqual([ALT_VIEW]);
    expect(h1.notices).toEqual([{ kind: 'info', text: 'Создан вариант variant/fresh.' }]);
    expect(h1.findByClass('prs-variant-form')).toHaveLength(0);
    expect(h1.callsFor('prs_history_list').length).toBeGreaterThanOrEqual(2);
    h1.unmount();

    // switch:false → no deck reload, notice «без переключения».
    const h2 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_variant_create') return { ok: true, branch: 'variant/noswitch', created: true, switched: false, current: 'main', deck: null };
        return defaultHandlerFor(h2, name, args);
      },
    });
    await h2.flush();
    await h2.click(h2.findByClass('prs-variant-new')[0]);
    await h2.type(h2.byId('prs-variant-name-input'), 'noswitch');
    await h2.click(h2.findByClass('prs-variant-create')[0]);
    expect(h2.reloaded).toEqual([]);
    expect(h2.notices).toEqual([{ kind: 'info', text: 'Создан вариант variant/noswitch (без переключения).' }]);
    // Cancel closes the form without a command.
    await h2.click(h2.findByClass('prs-variant-new')[0]);
    await h2.type(h2.byId('prs-variant-name-input'), 'nope');
    await h2.click(h2.findByClass('prs-variant-cancel')[0]);
    expect(h2.findByClass('prs-variant-form')).toHaveLength(0);
    expect(h2.callsFor('prs_variant_create')).toHaveLength(1);
    h2.unmount();
  });

  it('create: a generic error (E412) shows inline + notice and releases the lock', async () => {
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_variant_create') return { ok: false, error: { code: 'E412', message: 'git checkout failed' } };
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    await h1.click(h1.findByClass('prs-variant-new')[0]);
    await h1.type(h1.byId('prs-variant-name-input'), 'alt');
    await h1.click(h1.findByClass('prs-variant-create')[0]);
    expect(h1.lockChanges).toEqual([true, false]);
    expect(h1.findByClass('prs-variant-form')).toHaveLength(1);
    expect(vtext(h1.findByClass('prs-inline-error')[0])).toContain('E412');
    expect(h1.notices[0]).toMatchObject({ kind: 'error' });
    expect(String(h1.notices[0]?.text)).toContain('Не удалось создать вариант');
    expect(h1.findByClass('prs-variant-create')[0]?.props['disabled']).toBe(false);
    h1.unmount();
  });

  it('compare: auto-runs with defaults, select is A∪B, base/current labels, zoom overlay (Esc/outside/Tab/focus return), diff, missing side, E402, cancel', async () => {
    focusCalls.length = 0;
    const h1 = makeHarness();
    await h1.flush();
    await h1.click(h1.findByClass('prs-compare-open')[0]);
    // T5.4 M1: the first compare runs on open with A=base, B=current, slide=currentSlideId.
    expect(h1.callsFor('prs_variant_compare')).toEqual([{ deckId: DECK_ID, a: 'main', b: 'variant/alt', slideId: 'why-algorithms' }]);
    const form = h1.findByClass('prs-compare-form')[0];
    expect(form?.props).toMatchObject({ role: 'group', 'aria-label': 'Сравнение веток' });
    expect(h1.byId('prs-compare-a')?.props['value']).toBe('main');
    expect(h1.byId('prs-compare-b')?.props['value']).toBe('variant/alt');
    expect(h1.byId('prs-compare-slide')?.props['value']).toBe('why-algorithms');
    // The slide field is a <select> populated from `slides` = A∪B (with inA/inB marks), not a free-text input.
    const slideSelect = h1.byId('prs-compare-slide');
    expect(slideSelect?.type).toBe('select');
    expect(vtext(slideSelect)).toContain('why-algorithms — Why algorithms matter [A+B]');
    expect(vtext(slideSelect)).toContain('merge-sort-steps — Merge sort step by step [A+B]');
    // Result grid: A/B, base/current labels, real thumbnails.
    const grid = h1.findByClass('prs-compare-grid')[0];
    expect(grid?.props).toMatchObject({ role: 'group', 'aria-label': 'Сравнение веток' });
    const sides = h1.findByClass('prs-compare-side');
    expect(sides).toHaveLength(2);
    expect(sides[0]?.props['data-compare-side']).toBe('a');
    expect(sides[1]?.props['data-compare-side']).toBe('b');
    expect(vtext(sides[0])).toContain('A');
    expect(vtext(sides[0])).toContain('main');
    expect(vtext(sides[0])).toContain('основная');
    // In the fake state `main` is the current branch → side A carries both base + current labels.
    expect(vtext(sides[0])).toContain('текущая');
    expect(vtext(sides[0])).toContain('Why algorithms matter');
    expect(vtext(sides[1])).toContain('B');
    expect(vtext(sides[1])).toContain('variant/alt');
    expect(vtext(sides[1])).not.toContain('основная');
    expect(vtext(sides[1])).toContain('Why algorithms matter (alt)');
    const imgs = h1.findByClass('prs-compare-img');
    expect(imgs.map((img) => img.props['src'])).toEqual([thumb(SHA.agent), thumb(SHA.alt)]);
    expect(imgs.map((img) => img.props['alt'])).toEqual(['A · main: миниатюра слайда', 'B · variant/alt: миниатюра слайда']);
    expect(imgs.every((img) => img.props['draggable'] === false)).toBe(true);
    expect(h1.findByClass('prs-compare-zoom')).toHaveLength(2);
    // T5.4 M1: the A→B text diff of the slide under the grid (del/add rows, aria-label, no truncation badge).
    const compareDiff = h1.findByClass('prs-compare-diff')[0];
    expect(compareDiff?.props).toMatchObject({ role: 'group', 'aria-label': 'diff слайда между A и B' });
    const diffRows = h1.findByClass('prs-diff-row').map((row) => [row.props['data-kind'], vtext(row)]);
    expect(diffRows.some((row) => row[0] === 'del' && String(row[1]).includes('Notation such as'))).toBe(true);
    expect(diffRows.some((row) => row[0] === 'add' && String(row[1]).includes('grows much faster'))).toBe(true);
    expect(h1.findByClass('prs-diff-truncated')).toHaveLength(0);

    // --- T5.4 M1 zoom overlay: open → dialog with the full image + focus on close; Tab trapped; Esc closes; focus returns.
    const returned: string[] = [];
    const openBtn = h1.findByClass('prs-compare-zoom')[0];
    expect(openBtn?.props['aria-label']).toBe('A · main: полноразмерный просмотр');
    (openBtn?.props['onClick'] as (event: Record<string, unknown>) => void)({ currentTarget: { focus: () => returned.push('trigger') } });
    await h1.flush();
    const overlay = h1.findByClass('prs-history-overlay')[0];
    expect(overlay?.props['data-zoom-overlay']).toBe('true');
    const dialog = h1.findByClass('prs-history-overlay-card')[0];
    expect(dialog?.props).toMatchObject({ role: 'dialog', 'aria-modal': 'true', 'aria-label': 'A · main: полноразмерный просмотр' });
    expect(h1.findByClass('prs-history-overlay-img')[0]?.props['src']).toBe(thumb(SHA.agent));
    expect(focusCalls).toContain('prs-history-overlay-close');
    let tabPrevented = false;
    (overlay?.props['onKeyDown'] as (event: Record<string, unknown>) => void)({ key: 'Tab', preventDefault: () => { tabPrevented = true; } });
    expect(tabPrevented, 'Tab is trapped inside the zoom dialog').toBe(true);
    (overlay?.props['onKeyDown'] as (event: Record<string, unknown>) => void)({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
    await h1.flush();
    expect(h1.findByClass('prs-history-overlay')).toHaveLength(0);
    expect(returned).toEqual(['trigger']); // focus went back to the thumbnail trigger

    // Click on the backdrop (target === currentTarget) closes the overlay too.
    await h1.click(h1.findByClass('prs-compare-zoom')[0]);
    expect(h1.findByClass('prs-history-overlay')).toHaveLength(1);
    const overlay2 = h1.findByClass('prs-history-overlay')[0];
    const backdrop = {};
    (overlay2?.props['onClick'] as (event: Record<string, unknown>) => void)({ target: backdrop, currentTarget: backdrop });
    await h1.flush();
    expect(h1.findByClass('prs-history-overlay')).toHaveLength(0);

    // Broken compare image → «Нет миниатюры» placeholder instead of the img (the zoom button disappears).
    (h1.findByClass('prs-compare-img')[0]?.props['onError'] as () => void)();
    await h1.flush();
    expect(h1.findByClass('prs-compare-img')).toHaveLength(1);
    expect(vtext(h1.findByClass('prs-compare-side')[0])).toContain('Нет миниатюры');

    // Side B missing the slide → available:false + reason → «Слайд отсутствует в этом варианте», only side A has an image.
    h1.setHandler((name, args) => {
      if (name === 'prs_variant_compare') {
        return {
          ok: true,
          a: { ref: 'main', branch: 'main', sha: SHA.agent, shortSha: short(SHA.agent), slideId: 'extra-slide', file: 'slides/04-extra.html', title: 'Extra slide', available: true, thumbUrl: thumb(SHA.agent, '04') },
          b: { ref: 'variant/alt', branch: 'variant/alt', sha: SHA.alt, shortSha: short(SHA.alt), slideId: 'extra-slide', file: null, title: null, available: false, reason: 'slide-missing', thumbUrl: null },
          diff: '',
          truncated: false,
          slides: [
            { slideId: 'why-algorithms', title: 'Why algorithms matter', inA: true, inB: true },
            { slideId: 'extra-slide', title: 'Extra slide', inA: true, inB: false },
          ],
        };
      }
      return defaultHandlerFor(h1, name, args);
    });
    await h1.type(h1.byId('prs-compare-slide'), 'extra-slide');
    await h1.click(h1.findByClass('prs-compare-submit')[0]);
    const sides2 = h1.findByClass('prs-compare-side');
    expect(vtext(sides2[1])).toContain('Слайд отсутствует в этом варианте');
    expect(findIn(sides2[1]!, (child) => child.type === 'img')).toBeUndefined();
    expect(findIn(sides2[0]!, (child) => child.type === 'img')?.props['src']).toBe(thumb(SHA.agent, '04'));
    // Empty diff → the no-diff message (not an empty box); the select now carries the returned A∪B options.
    expect(vtext(h1.findByClass('prs-compare-diff')[0])).toContain('Слайд не отличается между ветками A и B.');
    expect(vtext(h1.byId('prs-compare-slide'))).toContain('extra-slide — Extra slide [A]');

    // E402 (slide in neither branch) → inline compare error with the host message; the A∪B options from
    // details.slides are kept for the select and the grid/diff disappear.
    h1.setHandler((name, args) => {
      if (name === 'prs_variant_compare') {
        return {
          ok: false,
          error: {
            code: 'E402',
            message: 'слайд «ghost» не найден ни в одной ветке',
            details: { slideId: 'ghost', branches: ['main', 'variant/alt'], slides: [{ slideId: 'why-algorithms', title: 'Why algorithms matter', inA: true, inB: true }] },
          },
        };
      }
      return defaultHandlerFor(h1, name, args);
    });
    await h1.type(h1.byId('prs-compare-slide'), 'ghost');
    await h1.click(h1.findByClass('prs-compare-submit')[0]);
    expect(vtext(h1.findByClass('prs-inline-error')[0])).toContain('Не удалось сравнить');
    expect(vtext(h1.findByClass('prs-inline-error')[0])).toContain('E402');
    expect(h1.findByClass('prs-compare-grid')).toHaveLength(0);
    expect(h1.findByClass('prs-compare-diff')).toHaveLength(0);
    expect(vtext(h1.byId('prs-compare-slide'))).toContain('why-algorithms — Why algorithms matter [A+B]');
    // Cancel closes the form and clears the result/error/options.
    await h1.click(h1.findByClass('prs-compare-cancel')[0]);
    expect(h1.findByClass('prs-compare-form')).toHaveLength(0);
    expect(h1.findByClass('prs-inline-error')).toHaveLength(0);
    expect(h1.findByClass('prs-compare-grid')).toHaveLength(0);
    h1.unmount();
  });
});

describe('HistoryPanel — degradation, gitBusy and the locked state', () => {
  it('E411 from the list → degradation block with the install-git hint + retry; a successful retry replaces it with the list and refreshes the host state', async () => {
    let fail = true;
    const h1 = makeHarness({
      handler: (name, args) => {
        if (fail && name === 'prs_history_list') return { ok: false, error: { code: 'E411', message: 'E411: git не найден или не запускается' } };
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    expect(h1.calls.map((call) => call.name)).toEqual(['prs_history_list']); // no variant list after a failed list
    const block = h1.findByClass('prs-history-degraded')[0];
    expect(block?.props['role']).toBe('alert');
    const text = vtext(block);
    expect(text).toContain('Git недоступен — история и варианты отключены');
    expect(text).toContain('Установите Git и перезапустите DSH');
    expect(text).toContain('E411');
    expect(h1.findByClass('prs-commit')).toHaveLength(0);
    expect(h1.findByClass('prs-variant')).toHaveLength(0);
    expect(h1.findByClass('prs-history-commits')).toHaveLength(0);
    // T5.4 MIN-8: exactly one retry affordance (no second «Обновить» in the header while degraded).
    expect(h1.findByClass('prs-history-retry')).toHaveLength(1);
    expect(h1.findByClass('prs-history-refresh')).toHaveLength(0);
    // Retry: fail=false → the list and variants appear; the host state is refreshed.
    fail = false;
    const refreshBefore = h1.refreshHost;
    await h1.click(h1.findByClass('prs-history-retry')[0]);
    expect(h1.findByClass('prs-history-degraded')).toHaveLength(0);
    expect(h1.findByClass('prs-commit')).toHaveLength(4);
    expect(h1.findByClass('prs-variant')).toHaveLength(2);
    expect(h1.refreshHost).toBe(refreshBefore + 1);
    h1.unmount();
  });

  it('E412 from the list → degradation block with the git error; hostState.git.available=false shows it without calling any command', async () => {
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_list') return { ok: false, error: { code: 'E412', message: 'E412: репозиторий деки повреждён' } };
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    const block = h1.findByClass('prs-history-degraded')[0];
    expect(block?.props['role']).toBe('alert');
    expect(vtext(block)).toContain('История и варианты недоступны');
    expect(vtext(block)).toContain('E412');
    expect(h1.findByClass('prs-history-retry')[0]).toBeTruthy();
    expect(h1.findByClass('prs-history-retry')).toHaveLength(1);
    expect(h1.findByClass('prs-history-refresh')).toHaveLength(0);
    h1.unmount();

    const h2 = makeHarness({
      props: {
        hostState: { revision: 3, busy: {}, highlights: {}, git: { available: false, error: 'E411: git не найден', lastCommit: null, externalChange: null }, gitBusy: null },
      },
    });
    await h2.flush();
    expect(h2.calls).toEqual([]); // no read-only command while git is known to be unavailable
    const block2 = h2.findByClass('prs-history-degraded')[0];
    expect(vtext(block2)).toContain('Git недоступен — история и варианты отключены');
    expect(vtext(block2)).toContain('Установите Git и перезапустите DSH');
    expect(h2.findByClass('prs-commit')).toHaveLength(0);
    h2.unmount();
  });

  it('hostGitBusy: NO history command is called while a version operation holds the deck; when it clears the list is loaded', async () => {
    const h1 = makeHarness({ props: { hostGitBusy: true, locked: true } });
    await h1.flush();
    expect(h1.calls).toEqual([]);
    expect(h1.text()).toContain('Загрузка истории…');
    expect(h1.findByClass('prs-history-refresh')[0]?.props['disabled']).toBe(true);
    // The lock clears → watch effect loads list + variants.
    await h1.rerender({ hostGitBusy: false, locked: false });
    expect(h1.calls.map((call) => call.name)).toEqual(['prs_history_list', 'prs_variant_list']);
    expect(h1.findByClass('prs-commit')).toHaveLength(4);
    // gitBusy appears again (polled): no new read-only command is issued.
    const after = h1.calls.length;
    await h1.rerender({ hostGitBusy: true, locked: true });
    expect(h1.calls.length).toBe(after);
    h1.unmount();
  });

  it('locked=true: every action button is disabled with the version-lock title, clicks send no command and selection is inert', async () => {
    const h1 = makeHarness({ props: { locked: true } });
    await h1.flush(); // the initial read-only load is allowed while only the agent is busy
    expect(h1.calls.map((call) => call.name)).toEqual(['prs_history_list', 'prs_variant_list']);
    const title = 'Выполняется операция с версиями — изменения недоступны';
    const refresh = h1.findByClass('prs-history-refresh')[0];
    expect(refresh?.props['disabled']).toBe(true);
    expect(refresh?.props['title']).toBe(title);
    const switchButton = h1.findByClass('prs-variant-switch')[0];
    expect(switchButton?.props['disabled']).toBe(true);
    expect(switchButton?.props['title']).toBe(title);
    expect(h1.findByClass('prs-variant-new')[0]).toMatchObject({ props: { disabled: true, title } });
    expect(h1.findByClass('prs-compare-open')[0]?.props['disabled']).toBe(true);
    expect(h1.findByClass('prs-commit').every((node) => node.props['disabled'] === true)).toBe(true);
    // Clicks are inert.
    const before = h1.calls.length;
    await h1.click(switchButton);
    await h1.click(h1.findByClass('prs-variant-new')[0]);
    await h1.click(h1.findByClass('prs-compare-open')[0]);
    await h1.click(h1.findByClass('prs-commit')[1]);
    await h1.click(h1.findByClass('prs-history-refresh')[0]);
    expect(h1.calls.length).toBe(before);
    expect(h1.findByClass('prs-variant-form')).toHaveLength(0);
    expect(h1.findByClass('prs-compare-form')).toHaveLength(0);
    expect(h1.findByClass('prs-history-detail')).toHaveLength(0);
    h1.unmount();

    // When only the agent is busy (locked, not gitBusy) the title is the agent-busy one.
    const h2 = makeHarness({ props: { locked: true, busy: true } });
    await h2.flush();
    expect(h2.findByClass('prs-history-refresh')[0]?.props['title']).toBe('Агент работает — изменения недоступны');
    expect(h2.findByClass('prs-variant-new')[0]?.props['title']).toBe('Агент работает — изменения недоступны');
    h2.unmount();
  });

  it('a locked panel with a selected commit keeps the return button disabled with the lock reason', async () => {
    const h1 = makeHarness();
    await h1.flush();
    await h1.click(commitBySha(h1, SHA.manual));
    await h1.rerender({ locked: true });
    const button = h1.findByClass('prs-history-return-btn')[0];
    expect(button?.props['disabled']).toBe(true);
    expect(button?.props['title']).toBe('Выполняется операция с версиями — изменения недоступны');
    await h1.click(button);
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);
    expect(h1.callsFor('prs_history_restore')).toHaveLength(0);
    h1.unmount();
  });
});

describe('T5.4 — service commits, pagination, forms, detached HEAD, transparency, focus', () => {
  function manyCommits(count: number): FakeCommit[] {
    const out: FakeCommit[] = [];
    for (let i = 0; i < count; i += 1) {
      out.push(commit(i.toString(16).padStart(40, '0'), `manual: note ${i + 1}`, 'manual', []));
    }
    return out;
  }

  it('M3: service commits (kind:thumbnails) are collapsed under «Показать служебные (N)», subdued, with a service note + disabled return', async () => {
    const list = [SERVICE, AGENT, MANUAL, EXPORT, ROOT];
    const h3 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_list') return { ok: true, deckId: DECK_ID, currentBranch: 'main', head: SHA.agent, commits: list, hasMore: false, detached: false };
        return defaultHandlerFor(h3, name, args);
      },
    });
    await h3.flush();
    // Default: collapsed. Only the 4 source commits are in the main list; the service one is not rendered.
    expect(h3.findByClass('prs-commit')).toHaveLength(4);
    expect(h3.findByClass('prs-commit-service')).toHaveLength(0);
    expect(h3.findByClass('prs-commit').some((node) => node.props['data-sha'] === SERVICE.sha)).toBe(false);
    const toggle = h3.findByClass('prs-history-service-toggle')[0];
    expect(vtext(toggle)).toBe('Показать служебные (1)');
    expect(toggle?.props).toMatchObject({ 'aria-expanded': 'false', 'data-service-count': 1 });
    // The root stays the anchor: «Создание деки» in the list, raw subject in the title.
    const rootRow = h3.findByClass('prs-commit').find((node) => node.props['data-sha'] === SHA.deck)!;
    expect(vtext(rootRow)).toContain('Создание деки');
    expect(vtext(rootRow)).not.toContain('deck: created');
    expect(rootRow.props['title']).toBe('deck: created');
    // Expand: the service commit appears in the subdued group with the «Служебный» badge.
    await h3.click(toggle);
    expect(h3.findByClass('prs-commit')).toHaveLength(5);
    expect(h3.findByClass('prs-commit-service')).toHaveLength(1);
    const serviceRow = h3.findByClass('prs-commit-service')[0];
    expect(serviceRow?.props).toMatchObject({ 'data-sha': SERVICE.sha, 'data-kind': 'thumbnails', 'data-service': 'true' });
    expect(vtext(serviceRow)).toContain('Служебный');
    expect(vtext(serviceRow)).toContain('thumbnails');
    expect(vtext(h3.findByClass('prs-history-service-toggle')[0])).toBe('Скрыть служебные (1)');
    // Select the service commit: note «только миниатюры…», the return button is disabled with a reason.
    await h3.click(serviceRow);
    await h3.flush();
    expect(vtext(h3.findByClass('prs-service-note')[0])).toBe('Только миниатюры, содержимое не менялось.');
    const returnBtn = h3.findByClass('prs-history-return-btn')[0];
    expect(returnBtn?.props['disabled']).toBe(true);
    expect(returnBtn?.props['title']).toBe('Только миниатюры — содержимое не менялось, возвращать нечего');
    await h3.click(returnBtn);
    expect(h3.findByClass('prs-history-confirm')).toHaveLength(0);
    expect(h3.callsFor('prs_history_restore')).toHaveLength(0);
    // Collapse again hides the row.
    await h3.click(h3.findByClass('prs-history-service-toggle')[0]);
    expect(h3.findByClass('prs-commit-service')).toHaveLength(0);
    h3.unmount();
  });

  it('M4: «Показать ещё» requests limit 100 → 200 and shows «Показаны последние N из ≥M» / «Доступны последние 200»', async () => {
    const all60 = manyCommits(60);
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_list') {
          const lim = typeof args['limit'] === 'number' ? args['limit'] : 50;
          const commits = all60.slice(0, Math.min(lim, all60.length));
          return { ok: true, deckId: DECK_ID, currentBranch: 'main', head: all60[0]!.sha, commits, hasMore: all60.length > commits.length, detached: false };
        }
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    expect(h1.callsFor('prs_history_list')).toEqual([{ deckId: DECK_ID }]);
    expect(h1.findByClass('prs-commit')).toHaveLength(50);
    expect(vtext(h1.findByClass('prs-history-pagination')[0])).toBe('Показаны последние 50 из ≥51');
    const more = h1.findByClass('prs-history-more')[0];
    expect(more && vtext(more)).toBe('Показать ещё');
    await h1.click(more);
    expect(h1.callsFor('prs_history_list')).toEqual([{ deckId: DECK_ID }, { deckId: DECK_ID, limit: 100 }]);
    expect(h1.findByClass('prs-commit')).toHaveLength(60);
    expect(vtext(h1.findByClass('prs-history-pagination')[0])).toBe('Показаны последние 60 из 60');
    expect(h1.findByClass('prs-history-more')).toHaveLength(0);
    h1.unmount();

    // 200 cap: 50 → 100 → 200; at 200 with hasMore the button disappears and the indicator says «Доступны последние 200».
    const all250 = manyCommits(250);
    const h2 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_list') {
          const lim = typeof args['limit'] === 'number' ? args['limit'] : 50;
          const commits = all250.slice(0, Math.min(lim, all250.length));
          return { ok: true, deckId: DECK_ID, currentBranch: 'main', head: all250[0]!.sha, commits, hasMore: all250.length > commits.length, detached: false };
        }
        return defaultHandlerFor(h2, name, args);
      },
    });
    await h2.flush();
    expect(h2.findByClass('prs-commit')).toHaveLength(50);
    await h2.click(h2.findByClass('prs-history-more')[0]);
    expect(h2.callsFor('prs_history_list')).toEqual([{ deckId: DECK_ID }, { deckId: DECK_ID, limit: 100 }]);
    expect(h2.findByClass('prs-commit')).toHaveLength(100);
    expect(vtext(h2.findByClass('prs-history-pagination')[0])).toBe('Показаны последние 100 из ≥101');
    await h2.click(h2.findByClass('prs-history-more')[0]);
    expect(h2.callsFor('prs_history_list')).toEqual([{ deckId: DECK_ID }, { deckId: DECK_ID, limit: 100 }, { deckId: DECK_ID, limit: 200 }]);
    expect(h2.findByClass('prs-commit')).toHaveLength(200);
    expect(vtext(h2.findByClass('prs-history-pagination')[0])).toBe('Доступны последние 200 коммитов');
    expect(h2.findByClass('prs-history-more')).toHaveLength(0);
    h2.unmount();
  });

  it('MIN-6: the create and compare forms are mutually exclusive and clear the other result/error', async () => {
    const h1 = makeHarness();
    await h1.flush();
    await h1.click(h1.findByClass('prs-compare-open')[0]);
    await h1.flush();
    expect(h1.findByClass('prs-compare-form')).toHaveLength(1);
    expect(h1.findByClass('prs-compare-grid')).toHaveLength(1);
    // Opening «Создать вариант» closes the compare form and clears its result + diff.
    await h1.click(h1.findByClass('prs-variant-new')[0]);
    expect(h1.findByClass('prs-variant-form')).toHaveLength(1);
    expect(h1.findByClass('prs-compare-form')).toHaveLength(0);
    expect(h1.findByClass('prs-compare-grid')).toHaveLength(0);
    expect(h1.findByClass('prs-compare-diff')).toHaveLength(0);
    // ...and opening «Сравнить» closes the create form again.
    await h1.click(h1.findByClass('prs-compare-open')[0]);
    await h1.flush();
    expect(h1.findByClass('prs-variant-form')).toHaveLength(0);
    expect(h1.findByClass('prs-compare-form')).toHaveLength(1);
    expect(h1.findByClass('prs-compare-grid')).toHaveLength(1);
    // Cancel closes the compare form and its result.
    await h1.click(h1.findByClass('prs-compare-cancel')[0]);
    expect(h1.findByClass('prs-compare-form')).toHaveLength(0);
    expect(h1.findByClass('prs-compare-grid')).toHaveLength(0);
    h1.unmount();
  });

  it('MIN-9: detached HEAD → «не на ветке» chip + hint, create/restore disabled with reasons, switch stays allowed', async () => {
    const DETACHED_BRANCHES = [{ ...BRANCHES[0]!, current: false }, { ...BRANCHES[1]!, current: false }];
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_list') return { ok: true, deckId: DECK_ID, currentBranch: null, head: SHA.agent, commits: [AGENT, MANUAL, EXPORT, ROOT], hasMore: false, detached: true };
        if (name === 'prs_variant_list') return { ok: true, current: null, base: 'main', branches: DETACHED_BRANCHES, detached: true };
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    const chip = h1.findByClass('prs-history-branch-chip')[0];
    expect(chip?.props['data-detached']).toBe('true');
    expect(vtext(chip)).toBe('не на ветке');
    expect(vtext(chip)).not.toContain('main');
    expect(vtext(h1.findByClass('prs-history-detached-note')[0])).toContain('detached HEAD');
    // Create variant is disabled with the detached reason (no form opens).
    const createBtn = h1.findByClass('prs-variant-new')[0];
    expect(createBtn?.props['disabled']).toBe(true);
    expect(createBtn?.props['title']).toBe('Нельзя создать вариант: репозиторий не на ветке — сначала переключитесь на ветку');
    await h1.click(createBtn);
    expect(h1.findByClass('prs-variant-form')).toHaveLength(0);
    // Switch is allowed from detached (both branches offer it); switching emits the branch notice + lock action.
    const switches = h1.findByClass('prs-variant-switch');
    expect(switches.map((node) => node.props['data-switch-branch'])).toEqual(['main', 'variant/alt']);
    expect(switches.every((node) => node.props['disabled'] === false)).toBe(true);
    await h1.click(switches[0]);
    expect(h1.callsFor('prs_variant_switch')).toEqual([{ deckId: DECK_ID, branch: 'main' }]);
    expect(h1.lockActions).toEqual(['switch', null]);
    expect(h1.notices[0]).toEqual({ kind: 'info', text: 'Открыта ветка main.' });
    // Restore is disabled on an older commit with the detached reason; no confirm opens.
    await h1.click(commitBySha(h1, SHA.manual));
    const returnBtn = h1.findByClass('prs-history-return-btn')[0];
    expect(returnBtn?.props['disabled']).toBe(true);
    expect(returnBtn?.props['title']).toBe('Нельзя вернуть: репозиторий не на ветке — сначала переключитесь на ветку');
    await h1.click(returnBtn);
    expect(h1.findByClass('prs-history-confirm')).toHaveLength(0);
    expect(h1.callsFor('prs_history_restore')).toHaveLength(0);
    h1.unmount();
  });

  it('M2: savedCurrent:true shows the saved manual: commit in the success notice; transparency badge on a capped changed-slides list', async () => {
    const SAVED = commit(shaOf('9'), 'manual: 01-bullets', 'manual', [SHA.agent], '2026-12-27T07:28:00+03:00');
    const h1 = makeHarness({
      handler: (name, args) => {
        if (name === 'prs_history_restore') {
          return {
            ok: true,
            commit: RESTORE_COMMIT,
            created: true,
            deck: DECK_VIEW,
            target: RESTORE_TARGET_FAKE,
            scope: RESTORE_SCOPE_FAKE,
            savedCurrent: true,
            savedCommit: SAVED,
            detached: false,
          };
        }
        if (name === 'prs_history_show' && String(args['commit']) === SHA.manual) {
          return {
            ok: true,
            commit: {
              ...(detailFor(SHA.manual) as Record<string, unknown>),
              changedSlides: [SLIDE_M],
              changedSlidesTruncated: true,
              changedSlidesTotal: 260,
            },
            slide: null,
          };
        }
        return defaultHandlerFor(h1, name, args);
      },
    });
    await h1.flush();
    // Restore with pending edits saved first: the notice names the saved commit and the target subject.
    await h1.click(commitBySha(h1, SHA.manual));
    await h1.click(h1.findByClass('prs-history-return-btn')[0]);
    await h1.click(h1.findByClass('prs-restore-confirm')[0]);
    expect(h1.notices[0]).toEqual({
      kind: 'info',
      text:
        'Слайды возвращены к ' +
        short(SHA.manual) +
        ' «manual: 01-bullets»; текущие правки сохранены коммитом ' +
        short(SAVED.sha) +
        '; export/ не затронут. Создан коммит ' +
        short(SHA.restored) +
        '.',
    });
    expect(h1.focusNotices).toBe(1);
    // Transparency: 1 of 260 changed slides is rendered → the badge says so.
    await h1.click(commitBySha(h1, SHA.manual));
    await h1.flush();
    expect(vtext(h1.findByClass('prs-slides-truncated')[0])).toBe('Показаны первые 1 из 260');
    expect(h1.findByClass('prs-changed-slide')).toHaveLength(1);
    h1.unmount();
  });
});

describe('HistoryPanel — i18n (en/ru) and date locale', () => {
  it('en renders English labels without any Cyrillic; ru renders Russian; the date uses the locale format', async () => {
    const h1 = makeHarness({ t: tEn });
    await h1.flush();
    const enText = h1.text();
    expect(enText).toContain('History');
    expect(enText).toContain('Refresh');
    expect(enText).toContain('Variants');
    expect(enText).toContain('Create variant');
    expect(enText).toContain('Compare');
    expect(enText).toContain('Agent');
    expect(enText).toContain('Manual');
    expect(enText).toContain('Export');
    expect(enText).toContain('Deck');
    expect(enText).toContain('HEAD');
    expect(enText).toContain('base');
    expect(enText).toContain('current');
    expect(enText).toContain('Switch');
    expect(enText).toContain('Select a commit to see the changes.');
    expect(enText).toContain('2026-12-27 07:22');
    expect(/[А-Яа-яЁё]/.test(enText), 'no Cyrillic in the en render: ' + enText.slice(0, 600)).toBe(false);
    // en create form + compare form labels.
    await h1.click(h1.findByClass('prs-variant-new')[0]);
    expect(h1.text()).toContain('Variant name');
    expect(h1.text()).toContain('Branch: variant/…');
    expect(/[А-Яа-яЁё]/.test(h1.text())).toBe(false);
    await h1.click(h1.findByClass('prs-variant-cancel')[0]);
    await h1.click(h1.findByClass('prs-compare-open')[0]);
    expect(h1.findByClass('prs-compare-form')[0]?.props['aria-label']).toBe('Compare branches');
    expect(h1.text()).toContain('Slide');
    expect(/[А-Яа-яЁё]/.test(h1.text())).toBe(false);
    h1.unmount();

    const h2 = makeHarness({ t: tRu });
    await h2.flush();
    expect(h2.text()).toContain('История');
    expect(h2.text()).toContain('27.12.2026 07:22');
    await h2.click(commitBySha(h2, SHA.manual));
    expect(h2.text()).toContain('Вернуть к этому коммиту');
    await h2.click(h2.findByClass('prs-history-return-btn')[0]);
    expect(h2.text()).toContain(
      'Вернуть слайды к ' + short(SHA.manual) + ' «manual: 01-bullets»? Текущее состояние останется в истории; несохранённые правки, если есть, будут зафиксированы отдельным коммитом.',
    );
    expect(h2.text()).toContain('Восстанавливается: slides/, deck.yaml, theme/, assets/. Не трогается: export/.');
    expect(h2.text()).toContain('Вернуть');
    expect(h2.text()).toContain('Отмена');
    h2.unmount();
  });
});

/** Default handler usable from a custom override (the harness builder closes over the same state). */
function defaultHandlerFor(h1: Harness, name: string, args: Record<string, unknown>): unknown {
  switch (name) {
    case 'prs_history_list':
      return { ok: true, deckId: DECK_ID, currentBranch: h1.state.current, head: h1.state.head, commits: h1.state.commits, hasMore: false, detached: false };
    case 'prs_variant_list':
      return { ok: true, current: h1.state.current, base: 'main', branches: h1.state.branches, detached: false };
    case 'prs_history_show': {
      const sha = String(args['commit'] ?? '');
      const slideId = typeof args['slideId'] === 'string' ? args['slideId'] : undefined;
      const detail = detailFor(sha);
      if (slideId === undefined) return { ok: true, commit: detail, slide: null };
      return { ok: true, commit: detail, slide: slideViewFor(sha, slideId) };
    }
    case 'prs_history_restore':
      return { ok: true, commit: RESTORE_COMMIT, created: true, deck: DECK_VIEW, target: RESTORE_TARGET_FAKE, scope: RESTORE_SCOPE_FAKE, savedCurrent: false, savedCommit: null, detached: false };
    case 'prs_variant_switch':
      return { ok: true, current: 'variant/alt', deck: ALT_VIEW };
    case 'prs_variant_create':
      return { ok: true, branch: `variant/${String(args['name'] ?? 'x')}`, created: true, switched: true, current: `variant/${String(args['name'] ?? 'x')}`, deck: DECK_VIEW };
    case 'prs_variant_compare':
      return compareResultFor(String(args['slideId']));
    default:
      return { ok: false, error: { code: 'E410', message: 'unexpected ' + name } };
  }
}
