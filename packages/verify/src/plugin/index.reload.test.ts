/**
 * T3.6 / T3.6b — reload of the host plugin without restarting DSH, and the live
 * DSH failure that the first `?v=` cache-busting entry (T3.6) hit.
 *
 * `packages/plugin-dsh/index.js` registers process-global resolve hooks and
 * imports the TypeScript graph (`./src/**`, `@prs/core`, `@prs/runtime`). Node's
 * ESM cache is keyed by URL, so a recomposition that re-evaluates the entry
 * would otherwise receive the FIRST graph. The entry appends `?v=<hash of the
 * sources>` to every module URL under the plugin/core/runtime roots and, since
 * T3.6b, warms the CJS `playwright` entry before that import (see section 3).
 *
 * Sections (fresh child processes — hooks and module caches are process-global):
 *
 * 1. `reload` subprocess (Node) — a temp fixture package whose
 *    `plugin-dsh/index.js` is a byte-for-byte copy of the workspace entry, with
 *    minimal TS modules in `plugin-dsh/src`, `core/src` and `runtime/src` plus a
 *    foreign `node_modules` dependency of core. It imports the entry, calls
 *    `apply` on a fake host context, unloads the first instance the way Cordis
 *    unloads a fiber, changes marker files under all three roots and imports the
 *    SAME entry URL again: new module, new code, coherent `?v=`, foreign
 *    dependency untouched, old instance disposed exactly once.
 *
 * 2. `dispose` subprocess (Node) — the real host plugin `apply(ctx, {decksRoot})`
 *    on the real fixture deck; a tool call (`slide_render`) creates the owned
 *    Chromium engine, then Cordis unloading runs the `ctx.effect` disposers in
 *    reverse order (`prs: close` → `service.close()`), removing the engine temp
 *    directory and every registration.
 *
 * 3. `dsh-eviction` subprocesses (Electron 44 / Node 24.22.3 — DSH's runtime) —
 *    the live failure mechanism. DSH HMR evicts a linked plugin's profile-scope
 *    dependency closure (`@prs/core`, `@prs/runtime`, `playwright`,
 *    `playwright-core`, …) from Node's ESM `loadCache` and `require.cache` when a
 *    bundle is disabled/removed, but leaves Node's private CJS
 *    `relativeResolveCache` behind. A later recomposition (`?v=` new URLs) asks
 *    the ESM CJS translator to evaluate `playwright-core/index.js` again; its
 *    pre-parsed `./lib/coreBundle` re-export is pre-inserted into
 *    `require.cache` un-loaded, the stale fast path of `Module._load` returns it
 *    as a "circular" partial export, and the graph import fails with
 *    `TypeError: Cannot read properties of undefined (reading 'playwright')`
 *    (plus the `inprocess` circular-dependency warning). The T3.6b entry warms
 *    `playwright` through plain CJS first, so the graph import succeeds.
 *    The negative control strips the marked warm-up block from a copy of the
 *    real entry and asserts the exact failure on Node 24; the positive child
 *    keeps the real entry and expects the new generation to load. Skipped when
 *    the DSH Electron executable is not installed on this machine.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const PLUGIN_ENTRY = join(PLUGIN_ROOT, 'index.js');
const CORE_ROOT = join(REPO_ROOT, 'packages', 'core');
const RUNTIME_ROOT = join(REPO_ROOT, 'packages', 'runtime');

/* -------------------------------------------------------------------------- */
/* Reports                                                                     */
/* -------------------------------------------------------------------------- */

interface InstanceRecord {
  marker: string;
  coreValue: string;
  runtimeValue: string;
  external: string;
  urls: {
    plugin: string;
    marker: string;
    core: string;
    coreValue: string;
    runtime: string;
    external: string;
  };
  closed: number;
}

interface GenerationRecord {
  marker: string;
  coreValue: string;
  runtimeValue: string;
  external: string;
  urls: InstanceRecord['urls'];
  labels: string[];
  closedBefore: number;
}

interface ReloadReport {
  warmupReevaluated: boolean;
  cachedSame: boolean;
  newModuleAfterChange: boolean;
  newApply: boolean;
  cachedAfterChange: boolean;
  first: GenerationRecord;
  firstDisposed: { closed: number; closedMarkers: string[]; events: string[] };
  second: GenerationRecord;
  secondDisposed: { closed: number; closedMarkers: string[]; events: string[] };
  oldStillHoldsOld: { marker: string; closed: number };
}

interface DisposeReport {
  ok: boolean;
  renderedCode: string | null;
  engineDirsCreated: number;
  engineDirsRemaining: number;
  closeLabels: number;
  toolLabels: number;
  totalEffects: number;
  toolsAfter: number;
  commandsAfter: number;
  sectionsAfter: number;
  listenersAfter: number;
}

interface EvictionGone {
  ok: boolean;
  message?: string;
  stack?: string[];
  newApply?: boolean;
  apply?: string;
  versions?: (string | null)[];
  urls?: string[];
}

interface EvictionReport {
  node: string;
  electron: string | null;
  mode: 'prefix' | 'fixed';
  fatal?: string;
  gen1?: { exports: string[]; apply: string; version: string | null; modules: number };
  evicted?: { esm: number; cjs: number };
  cjsPlaywrightLeft?: number;
  gen2?: EvictionGone;
}

interface ChildResult<T> {
  status: number | null;
  stdout: string;
  stderr: string;
  report: T;
}

let fixtureDir = '';
let fixtureChild: ChildResult<ReloadReport>;
let realChild: ChildResult<DisposeReport>;

function parseReport<T>(result: { status: number | null; stdout: string; stderr: string }, what: string): ChildResult<T> {
  const line = result.stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.startsWith('{'))
    .at(-1);
  if (line === undefined) {
    throw new Error(`${what}: child produced no JSON report. status=${String(result.status)} stderr=${result.stderr} stdout=${result.stdout}`);
  }
  return { ...result, report: JSON.parse(line) as T };
}

/* -------------------------------------------------------------------------- */
/* 1. Fixture package: reload of the real index.js                             */
/* -------------------------------------------------------------------------- */

const MARKER_V1 = "export const marker: string = 'plugin-v1';\nexport const markerUrl: string = import.meta.url;\n";
const MARKER_V2 = "export const marker: string = 'plugin-v2';\nexport const markerUrl: string = import.meta.url;\n";
const CORE_VALUE_V1 = "export const coreValue: string = 'core-v1';\nexport const coreValueUrl: string = import.meta.url;\n";
const CORE_VALUE_V2 = "export const coreValue: string = 'core-v2';\nexport const coreValueUrl: string = import.meta.url;\n";
const RUNTIME_V1 = "export const runtimeValue: string = 'runtime-v1';\nexport const runtimeUrl: string = import.meta.url;\n";
const RUNTIME_V2 = "export const runtimeValue: string = 'runtime-v2';\nexport const runtimeUrl: string = import.meta.url;\n";
const OUTER_JS = "export const outerVersion = 'outer-v1';\nexport const outerUrl = import.meta.url;\n";

const FIXTURE_PLUGIN_SRC = [
  "import { coreValue, coreUrl, coreValueUrl, coreExternal, coreExternalUrl } from '@prs/core';",
  "import { runtimeValue, runtimeUrl } from '@prs/runtime';",
  "import { marker, markerUrl } from './marker.js';",
  '',
  "export const PACKAGE_NAME = '@madteacher/dsh-presentation-studio';",
  'export const inject: string[] = [];',
  '',
  'interface FixtureInstance {',
  '  marker: string;',
  '  coreValue: string;',
  '  runtimeValue: string;',
  '  external: string;',
  '  urls: { plugin: string; marker: string; core: string; coreValue: string; runtime: string; external: string };',
  '  closed: number;',
  '}',
  '',
  'interface FixtureStore {',
  '  instances: FixtureInstance[];',
  '  closed: string[];',
  '  events: string[];',
  '}',
  '',
  'interface FixtureCtx {',
  '  effect(callback: () => unknown, label?: string): unknown;',
  '}',
  '',
  'export function apply(ctx: FixtureCtx, rawConfig: unknown = {}): void {',
  '  const store = (globalThis as unknown as { __prsReload: FixtureStore }).__prsReload;',
  '  const instance: FixtureInstance = {',
  '    marker,',
  '    coreValue,',
  '    runtimeValue,',
  '    external: coreExternal,',
  '    urls: {',
  '      plugin: import.meta.url,',
  '      marker: markerUrl,',
  '      core: coreUrl,',
  '      coreValue: coreValueUrl,',
  '      runtime: runtimeUrl,',
  '      external: coreExternalUrl,',
  '    },',
  '    closed: 0,',
  '  };',
  '  store.instances.push(instance);',
  "  store.events.push('applied:' + marker);",
  '  void rawConfig;',
  '  ctx.effect(',
  '    () => () => {',
  '      instance.closed += 1;',
  '      store.closed.push(marker);',
  "      store.events.push('disposed:' + marker);",
  '      return Promise.resolve();',
  '    },',
  "    'fixture: close',",
  '  );',
  '}',
  '',
].join('\n');

const FIXTURE_CORE_SRC = [
  "import { outerVersion, outerUrl } from 'outer';",
  "import { coreValue as value, coreValueUrl as valueUrl } from './value.js';",
  '',
  'export const coreValue: string = value;',
  'export const coreUrl: string = import.meta.url;',
  'export const coreValueUrl: string = valueUrl;',
  'export const coreExternal: string = outerVersion;',
  'export const coreExternalUrl: string = outerUrl;',
  '',
].join('\n');

const RELOAD_RUNNER = [
  "import { writeFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  "import { pathToFileURL } from 'node:url';",
  '',
  'const temp = process.argv[2];',
  "const entryUrl = pathToFileURL(join(temp, 'plugin-dsh', 'index.js')).href;",
  'const store = { instances: [], closed: [], events: [] };',
  'globalThis.__prsReload = store;',
  '',
  'function fakeCtx() {',
  '  const labels = [];',
  '  const disposers = [];',
  '  return {',
  '    labels,',
  '    disposers,',
  '    effect(execute, label) {',
  '      labels.push(label);',
  '      const cleanup = execute();',
  '      let called = false;',
  '      const dispose = () => {',
  '        if (called) return undefined;',
  '        called = true;',
  '        return typeof cleanup === "function" ? cleanup() : cleanup;',
  '      };',
  '      disposers.push(dispose);',
  '      return dispose;',
  '    },',
  '  };',
  '}',
  '',
  'async function unload(ctx) {',
  '  for (const dispose of ctx.disposers.splice(0).reverse()) await Promise.resolve(dispose());',
  '}',
  '',
  'function snapshot(instance, ctx) {',
  '  return {',
  '    marker: instance.marker,',
  '    coreValue: instance.coreValue,',
  '    runtimeValue: instance.runtimeValue,',
  '    external: instance.external,',
  '    urls: instance.urls,',
  '    labels: ctx.labels,',
  '    closedBefore: instance.closed,',
  '  };',
  '}',
  '',
  'const m1 = await import(entryUrl);',
  'const ctx1 = fakeCtx();',
  'm1.apply(ctx1, { decksRoot: temp });',
  'const first = snapshot(store.instances[0], ctx1);',
  '// The first import happened before the hook existed (no query); the next import resolves',
  '// through the hook to index.js?v=<H1> once, after which an unchanged tree stays cached.',
  'const warm = await import(entryUrl);',
  'const warmupReevaluated = warm !== m1 && warm.apply === m1.apply;',
  'const cachedSame = (await import(entryUrl)) === warm;',
  '// DSH/Cordis unloads the old fiber: ctx.effect disposers run (and are awaited).',
  'await unload(ctx1);',
  'const firstDisposed = { closed: store.instances[0].closed, closedMarkers: [...store.closed], events: [...store.events] };',
  '',
  '// Change one TS module in each trusted root (plugin, core, runtime).',
  "writeFileSync(join(temp, 'plugin-dsh', 'src', 'marker.ts'), process.argv[3]);",
  "writeFileSync(join(temp, 'core', 'src', 'value.ts'), process.argv[4]);",
  "writeFileSync(join(temp, 'runtime', 'src', 'index.ts'), process.argv[5]);",
  '',
  '// The SAME entry URL: the resolve hook recomputes ?v= from the changed files.',
  'const m2 = await import(entryUrl);',
  'const ctx2 = fakeCtx();',
  'm2.apply(ctx2, { decksRoot: temp });',
  'const second = snapshot(store.instances[1], ctx2);',
  'const cachedAfterChange = (await import(entryUrl)) === m2;',
  'const oldStillHoldsOld = { marker: store.instances[0].marker, closed: store.instances[0].closed };',
  'await unload(ctx2);',
  'const secondDisposed = { closed: store.instances[1].closed, closedMarkers: [...store.closed], events: [...store.events] };',
  '',
  'console.log(JSON.stringify({',
  '  warmupReevaluated,',
  '  cachedSame,',
  '  newModuleAfterChange: m2 !== warm && m2 !== m1,',
  '  newApply: m2.apply !== warm.apply,',
  '  cachedAfterChange,',
  '  first,',
  '  firstDisposed,',
  '  second,',
  '  secondDisposed,',
  '  oldStillHoldsOld,',
  '}));',
  '',
].join('\n');

function writeFixture(root: string): void {
  const plugin = join(root, 'plugin-dsh');
  const core = join(root, 'core');
  const runtime = join(root, 'runtime');
  mkdirSync(join(plugin, 'src'), { recursive: true });
  mkdirSync(join(core, 'src'), { recursive: true });
  mkdirSync(join(runtime, 'src'), { recursive: true });
  mkdirSync(join(core, 'node_modules', 'outer'), { recursive: true });

  // Byte-for-byte copy of the REAL entry under test.
  writeFileSync(join(plugin, 'index.js'), readFileSync(PLUGIN_ENTRY));
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: '@madteacher/dsh-presentation-studio', version: '0.0.0', type: 'module', exports: { '.': './index.js' } }) + '\n');
  writeFileSync(join(plugin, 'src', 'index.ts'), FIXTURE_PLUGIN_SRC);
  writeFileSync(join(plugin, 'src', 'marker.ts'), MARKER_V1);

  writeFileSync(join(core, 'package.json'), JSON.stringify({ name: '@prs/core', version: '0.0.0', type: 'module' }) + '\n');
  writeFileSync(join(core, 'src', 'index.ts'), FIXTURE_CORE_SRC);
  writeFileSync(join(core, 'src', 'value.ts'), CORE_VALUE_V1);
  // A foreign dependency below core/node_modules: resolved, loaded, NEVER cache-busted.
  writeFileSync(join(core, 'node_modules', 'outer', 'package.json'), JSON.stringify({ name: 'outer', version: '1.0.0', type: 'module', exports: './index.mjs' }) + '\n');
  writeFileSync(join(core, 'node_modules', 'outer', 'index.mjs'), OUTER_JS);

  writeFileSync(join(runtime, 'package.json'), JSON.stringify({ name: '@prs/runtime', version: '0.0.0', type: 'module' }) + '\n');
  writeFileSync(join(runtime, 'src', 'index.ts'), RUNTIME_V1);

  writeFileSync(join(root, 'runner.mjs'), RELOAD_RUNNER);
}

function runReloadChild(): ChildResult<ReloadReport> {
  const result = spawnSync(
    process.execPath,
    [join(fixtureDir, 'runner.mjs'), fixtureDir, MARKER_V2, CORE_VALUE_V2, RUNTIME_V2],
    { cwd: REPO_ROOT, encoding: 'utf8', timeout: 50_000 },
  );
  return parseReport<ReloadReport>({ status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }, 'reload child');
}

/** `?v=` of a module URL (or `null` when the URL carries none). */
function versionOf(url: string): string | null {
  return new URL(url).searchParams.get('v');
}

/* -------------------------------------------------------------------------- */
/* 2. Real plugin: Cordis-style disposal closes the owned engine               */
/* -------------------------------------------------------------------------- */

const DISPOSE_RUNNER = [
  "import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';",
  "import { tmpdir } from 'node:os';",
  "import { join } from 'node:path';",
  "import { pathToFileURL } from 'node:url';",
  '',
  'const repo = process.argv[2];',
  "const pluginUrl = pathToFileURL(join(repo, 'packages', 'plugin-dsh', 'index.js')).href;",
  "const work = mkdtempSync(join(tmpdir(), 'prs-t36-dispose-'));",
  "const decksRoot = join(work, 'decks');",
  'mkdirSync(decksRoot);',
  "cpSync(join(repo, 'fixtures', 'decks', 'basic'), join(decksRoot, 'basic'), { recursive: true });",
  '',
  "const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('prs-engine-')));",
  '',
  'const mod = await import(pluginUrl);',
  'const tools = new Map();',
  'const commands = new Map();',
  'const sections = [];',
  'const listeners = new Map();',
  'const effects = [];',
  'const labels = [];',
  'const ctx = {',
  '  effect(execute, label) {',
  '    labels.push(label);',
  '    const cleanup = execute();',
  '    let called = false;',
  '    const dispose = () => {',
  '      if (called) return undefined;',
  '      called = true;',
  '      return typeof cleanup === "function" ? cleanup() : cleanup;',
  '    };',
  '    effects.push({ label, dispose });',
  '    return dispose;',
  '  },',
  '  get() { return undefined; },',
  '  on(event, listener) {',
  '    const list = listeners.get(event) ?? [];',
  '    list.push(listener);',
  '    listeners.set(event, list);',
  '    return () => {',
  '      const current = listeners.get(event) ?? [];',
  '      const index = current.indexOf(listener);',
  '      if (index !== -1) current.splice(index, 1);',
  '    };',
  '  },',
  '  tools: {',
  '    register(tool) {',
  '      tools.set(tool.name, tool);',
  '      return () => { tools.delete(tool.name); };',
  '    },',
  '  },',
  '  systemPrompt: {',
  '    section(section) {',
  '      sections.push(section);',
  '      return () => {',
  '        const index = sections.indexOf(section);',
  '        if (index !== -1) sections.splice(index, 1);',
  '      };',
  '    },',
  '  },',
  '  commands: {',
  '    register(definition) {',
  '      commands.set(definition.name, definition);',
  '      return () => { commands.delete(definition.name); };',
  '    },',
  '  },',
  '};',
  '',
  'mod.apply(ctx, { decksRoot });',
  'const engineDirsBeforeTool = readdirSync(tmpdir()).filter((name) => name.startsWith("prs-engine-"));',
  'const tool = tools.get("slide_render");',
  'const rendered = await tool.execute({ deckId: "basic", slideId: "operations-table", width: 320 });',
  'const created = readdirSync(tmpdir()).filter((name) => name.startsWith("prs-engine-") && !before.has(name));',
  '',
  '// Cordis unload: run every ctx.effect disposer (reverse order, awaited, like Fiber._unload).',
  'for (const effect of effects.slice().reverse()) await Promise.resolve(effect.dispose());',
  'const remaining = created.filter((name) => existsSync(join(tmpdir(), name)));',
  '',
  'const report = {',
  '  ok: Boolean(rendered && rendered.ok === true),',
  '  renderedCode: rendered && rendered.ok === true ? null : (rendered && rendered.error ? rendered.error.code : null),',
  '  engineDirsCreated: created.length,',
  '  engineDirsBeforeTool: engineDirsBeforeTool.length,',
  '  engineDirsRemaining: remaining.length,',
  '  closeLabels: labels.filter((label) => label === "prs: close").length,',
  '  toolLabels: labels.filter((label) => label.startsWith("prs: tool ")).length,',
  '  totalEffects: effects.length,',
  '  toolsAfter: tools.size,',
  '  commandsAfter: commands.size,',
  '  sectionsAfter: sections.length,',
  '  listenersAfter: [...listeners.values()].reduce((sum, list) => sum + list.length, 0),',
  '};',
  'console.log(JSON.stringify(report));',
  "await rmSync(work, { recursive: true, force: true });",
  '',
].join('\n');

function runDisposeChild(): ChildResult<DisposeReport> {
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-t36-dispose-runner-')));
  /*
   * T4.1b M7: give the child its own private TMP/TEMP/TMPDIR. `os.tmpdir()` in
   * the child then resolves to `privateTmp`, so its before/after listing of
   * `prs-engine-*` directories can only see engines created by THIS process —
   * never an engine of a parallel test worker (counting the global `%TEMP%`
   * made this test flaky under `--file-parallelism`).
   */
  const privateTmp = join(work, 'tmp');
  mkdirSync(privateTmp, { recursive: true });
  try {
    const runner = join(work, 'runner.mjs');
    writeFileSync(runner, DISPOSE_RUNNER);
    const result = spawnSync(process.execPath, [runner, REPO_ROOT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 130_000,
      env: { ...process.env, TMP: privateTmp, TEMP: privateTmp, TMPDIR: privateTmp },
    });
    return parseReport<DisposeReport>({ status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }, 'dispose child');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/* -------------------------------------------------------------------------- */
/* 3. DSH eviction repro: Electron 44 / Node 24.22.3 (DSH's runtime)           */
/* -------------------------------------------------------------------------- */

/**
 * Electron executable that runs DSH's Node worker. DSH launches the web host as
 * `DeepSeek Harness.exe --expose-internals …` with `ELECTRON_RUN_AS_NODE=1`.
 */
function findDshElectron(): string | undefined {
  const candidates = [
    process.env.PRS_DSH_ELECTRON,
    process.env.DSH_DESKTOP_NODE_EXECUTABLE,
    join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'),
  ];
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate !== '' && existsSync(candidate)) return candidate;
  }
  return undefined;
}

const DSH_ELECTRON = findDshElectron();

/** Node/Electron versions of the DSH executable, or `undefined` when it is not Electron-node. */
function dshElectronVersions(executable: string): { node: string; electron: string | null } | undefined {
  const probe = spawnSync(executable, ['-p', 'JSON.stringify([process.versions.node, process.versions.electron ?? null])'], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 20_000,
  });
  const line = (probe.stdout ?? '').trim();
  if (probe.status !== 0 || line === '') return undefined;
  try {
    const [node, electron] = JSON.parse(line) as [string, string | null];
    return { node, electron };
  } catch {
    return undefined;
  }
}

const DSH_RUNTIME = DSH_ELECTRON === undefined ? undefined : dshElectronVersions(DSH_ELECTRON);

/**
 * A temp workspace with the real plugin sources, the real `@prs/core` /
 * `@prs/runtime` sources and `node_modules` entries junctioned to the real
 * packages (so `playwright` resolves exactly as in the repository) — small
 * enough to copy per child and safe to edit (marker file, negative-control
 * entry) without touching tracked files.
 */
function writeEvictionWorkspace(root: string): void {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const link = (target: string, at: string): void => {
    symlinkSync(realpathSync(target), at, linkType);
  };

  // runtime first: core's `@prs/runtime` link points at the copied runtime.
  const runtime = join(root, 'runtime');
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, 'package.json'), readFileSync(join(RUNTIME_ROOT, 'package.json')));
  cpSync(join(RUNTIME_ROOT, 'src'), join(runtime, 'src'), { recursive: true });
  if (existsSync(join(RUNTIME_ROOT, 'node_modules'))) link(join(RUNTIME_ROOT, 'node_modules'), join(runtime, 'node_modules'));

  // plugin-dsh: the real entry + sources + manifest.
  const plugin = join(root, 'plugin-dsh');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, 'index.js'), readFileSync(PLUGIN_ENTRY));
  writeFileSync(join(plugin, 'package.json'), readFileSync(join(PLUGIN_ROOT, 'package.json')));
  cpSync(join(PLUGIN_ROOT, 'src'), join(plugin, 'src'), { recursive: true });

  // core: real sources; every dependency is a junction to the real package,
  // except `@prs/runtime`, which points at the copied runtime above.
  const core = join(root, 'core');
  mkdirSync(core, { recursive: true });
  writeFileSync(join(core, 'package.json'), readFileSync(join(CORE_ROOT, 'package.json')));
  cpSync(join(CORE_ROOT, 'src'), join(core, 'src'), { recursive: true });
  mkdirSync(join(core, 'node_modules'), { recursive: true });
  for (const name of readdirSync(join(CORE_ROOT, 'node_modules'))) {
    if (name === '.bin') continue;
    if (name === '@prs') {
      mkdirSync(join(core, 'node_modules', '@prs'), { recursive: true });
      for (const child of readdirSync(join(CORE_ROOT, 'node_modules', '@prs'))) {
        if (child === 'runtime') link(runtime, join(core, 'node_modules', '@prs', 'runtime'));
        else link(join(CORE_ROOT, 'node_modules', '@prs', child), join(core, 'node_modules', '@prs', child));
      }
    } else {
      link(join(CORE_ROOT, 'node_modules', name), join(core, 'node_modules', name));
    }
  }
}

/**
 * Child script. Loads generation 1 of the real entry, evicts the profile-scope
 * dependency closure exactly like DSH `Hmr.evictDropped` does after a linked
 * bundle is disabled (ESM `loadCache` + `require.cache`; the plugin root itself
 * stays because it is a linked root), appends to a plugin TS file so the next
 * version differs, swaps the entry for the negative control when asked and
 * imports the entry again through Node's internal loader (`--expose-internals`).
 */
const EVICTION_RUNNER = [
  "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';",
  "import { createRequire } from 'node:module';",
  "import { join } from 'node:path';",
  "import { fileURLToPath, pathToFileURL } from 'node:url';",
  '',
  'const work = process.argv[2];',
  'const mode = process.argv[3];',
  'const require = createRequire(import.meta.url);',
  "const internal = require('internal/modules/esm/loader').getOrInitializeCascadedLoader();",
  "const cjsCache = require('module')._cache;",
  "const entryUrl = pathToFileURL(join(work, 'plugin-dsh', 'index.js')).href;",
  "const parentBase = pathToFileURL(work + '/').href;",
  "const normalise = (value) => value.replace(/\\\\/g, '/');",
  "const prefixes = [normalise(join(work, 'core')) + '/', normalise(join(work, 'runtime')) + '/'];",
  'const isEvicted = (file) => {',
  '  const normalised = normalise(file);',
  '  if (prefixes.some((prefix) => normalised.startsWith(prefix))) return true;',
  '  // playwright + playwright-core resolve to the real pnpm store through the junctions.',
  '  if (/\\/node_modules\\/\\.pnpm\\/playwright(@|-core@)[^/]*\\//.test(normalised)) return true;',
  '  if (/\\/node_modules\\/(playwright|playwright-core)\\//.test(normalised)) return true;',
  '  return false;',
  '};',
  'function evict() {',
  '  const urls = new Set();',
  '  for (const key of [...internal.loadCache.keys()]) {',
  '    let file;',
  '    try { file = fileURLToPath(key); } catch { continue; }',
  '    if (isEvicted(file)) urls.add(key);',
  '  }',
  '  for (const file of Object.keys(cjsCache)) if (isEvicted(file)) urls.add(pathToFileURL(file).href);',
  '  let esm = 0;',
  '  let cjs = 0;',
  '  for (const url of urls) {',
  '    if (internal.loadCache.has(url)) { Map.prototype.delete.call(internal.loadCache, url); esm += 1; }',
  "    if (url.startsWith('file:')) {",
  '      const file = fileURLToPath(url);',
  '      if (cjsCache[file] !== undefined) { delete cjsCache[file]; cjs += 1; }',
  '    }',
  '  }',
  '  return { esm, cjs };',
  '}',
  "const pluginKeys = () => [...internal.loadCache.keys()].filter((url) => url.includes('/plugin-dsh/'));",
  'const pluginVersions = () => [...new Set(pluginKeys()',
  "  .filter((url) => url.includes('/plugin-dsh/src/index.ts') && url.includes('?'))",
  '  .map((url) => new URL(url).searchParams.get("v")))];',
  'const report = { node: process.versions.node, electron: process.versions.electron ?? null, mode };',
  'try {',
  '  const m1 = await internal.import(entryUrl, parentBase, {});',
  '  report.gen1 = {',
  '    exports: Object.keys(m1).sort(),',
  '    apply: typeof m1.apply,',
  '    version: pluginVersions()[0] ?? null,',
  '    modules: pluginKeys().length,',
  '  };',
  '  report.evicted = evict();',
  "  report.cjsPlaywrightLeft = Object.keys(cjsCache).filter((file) => /playwright/.test(file)).length;",
  "  appendFileSync(join(work, 'plugin-dsh', 'src', 'host', 'paths.ts'), '\\n// generation 2\\n');",
  "  if (mode === 'prefix') {",
  "    const entry = join(work, 'plugin-dsh', 'index.js');",
  "    const source = readFileSync(entry, 'utf8');",
  "    const stripped = source.replace(/\\/\\* T3\\.6b-warmup:start \\*\\/[\\s\\S]*?\\/\\* T3\\.6b-warmup:end \\*\\//, '// warm-up removed: pre-fix behaviour');",
  "    if (stripped === source) throw new Error('T3.6b warm-up markers were not found in plugin-dsh/index.js');",
  '    writeFileSync(entry, stripped);',
  '  }',
  '  try {',
  '    const m2 = await internal.import(entryUrl, parentBase, {});',
  '    report.gen2 = {',
  '      ok: true,',
  '      newApply: m2.apply !== m1.apply,',
  '      apply: typeof m2.apply,',
  '      versions: pluginVersions(),',
  '      urls: pluginKeys(),',
  '    };',
  '  } catch (error) {',
  '    report.gen2 = { ok: false, message: error?.message ?? String(error), stack: String(error?.stack ?? "").split("\\n").slice(0, 8) };',
  '  }',
  '} catch (error) {',
  '  report.fatal = String(error?.stack ?? error);',
  '}',
  'console.log("REPORT " + JSON.stringify(report));',
  '',
].join('\n');

interface EvictionRun {
  child: ChildResult<EvictionReport>;
  workDir: string;
}

function runEvictionChild(mode: 'prefix' | 'fixed'): EvictionRun {
  if (DSH_ELECTRON === undefined) throw new Error('DSH Electron executable is not available');
  const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), `prs-t36b-${mode}-`)));
  try {
    writeEvictionWorkspace(workDir);
    const runner = join(workDir, 'runner.mjs');
    writeFileSync(runner, EVICTION_RUNNER);
    const result = spawnSync(DSH_ELECTRON, ['--expose-internals', runner, workDir, mode], {
      cwd: REPO_ROOT,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 90_000,
    });
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    const line = stdout
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.startsWith('REPORT '));
    if (line === undefined) {
      throw new Error(`eviction child (${mode}) produced no REPORT. status=${String(result.status)} stderr=${stderr} stdout=${stdout}`);
    }
    return {
      child: { status: result.status, stdout, stderr, report: JSON.parse(line.slice('REPORT '.length)) as EvictionReport },
      workDir,
    };
  } catch (error) {
    rmSync(workDir, { recursive: true, force: true });
    throw error;
  }
}

let prefixRun: EvictionRun | undefined;
let fixedRun: EvictionRun | undefined;

/* -------------------------------------------------------------------------- */
/* Setup                                                                       */
/* -------------------------------------------------------------------------- */

beforeAll(() => {
  fixtureDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-t36-reload-')));
  writeFixture(fixtureDir);
  fixtureChild = runReloadChild();
  realChild = runDisposeChild();
  if (DSH_RUNTIME !== undefined) {
    prefixRun = runEvictionChild('prefix');
    fixedRun = runEvictionChild('fixed');
  }
});

afterAll(() => {
  if (fixtureDir !== '') rmSync(fixtureDir, { recursive: true, force: true });
  if (prefixRun !== undefined) rmSync(prefixRun.workDir, { recursive: true, force: true });
  if (fixedRun !== undefined) rmSync(fixedRun.workDir, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/* Assertions                                                                  */
/* -------------------------------------------------------------------------- */

describe('host plugin reload: cache-busting ESM graph (T3.6)', () => {
  it('fixture entry is the real index.js; the fixture child exits cleanly', () => {
    expect(readFileSync(join(fixtureDir, 'plugin-dsh', 'index.js'), 'utf8')).toBe(readFileSync(PLUGIN_ENTRY, 'utf8'));
    expect(fixtureChild.status, fixtureChild.stderr).toBe(0);
    expect(fixtureChild.report.first.marker).toBe('plugin-v1');
  });

  it('a re-import after a TS change evaluates the new graph across plugin, core and runtime', () => {
    const report = fixtureChild.report;
    expect(report.first.marker).toBe('plugin-v1');
    expect(report.first.coreValue).toBe('core-v1');
    expect(report.first.runtimeValue).toBe('runtime-v1');
    expect(report.newModuleAfterChange).toBe(true);
    expect(report.newApply).toBe(true);
    expect(report.second.marker).toBe('plugin-v2');
    expect(report.second.coreValue).toBe('core-v2');
    expect(report.second.runtimeValue).toBe('runtime-v2');
    expect(report.oldStillHoldsOld.marker).toBe('plugin-v1');
    expect(report.warmupReevaluated).toBe(true);
    expect(report.cachedSame).toBe(true);
    expect(report.cachedAfterChange).toBe(true);
  });

  it('every module of one generation carries the same non-empty ?v=; the next generation has a new one', () => {
    const firstUrls = fixtureChild.report.first.urls;
    const secondUrls = fixtureChild.report.second.urls;
    const firstVersions = [firstUrls.plugin, firstUrls.marker, firstUrls.core, firstUrls.coreValue, firstUrls.runtime].map(versionOf);
    const secondVersions = [secondUrls.plugin, secondUrls.marker, secondUrls.core, secondUrls.coreValue, secondUrls.runtime].map(versionOf);
    for (const value of [...firstVersions, ...secondVersions]) {
      expect(value, 'module URL must carry ?v=').toMatch(/^[0-9a-f]{16}$/);
    }
    expect(new Set(firstVersions).size).toBe(1);
    expect(new Set(secondVersions).size).toBe(1);
    expect(firstVersions[0]).not.toBe(secondVersions[0]);
    expect(firstUrls.marker).toContain('/plugin-dsh/src/marker.ts?');
    expect(firstUrls.coreValue).toContain('/core/src/value.ts?');
    expect(firstUrls.runtime).toContain('/runtime/src/index.ts?');
  });

  it('a node_modules dependency under a trusted root is left untouched (no ?v=, not graph code)', () => {
    const first = fixtureChild.report.first;
    const second = fixtureChild.report.second;
    expect(first.external).toBe('outer-v1');
    expect(second.external).toBe('outer-v1');
    const external = new URL(first.urls.external);
    expect(external.pathname).toContain('/node_modules/outer/index.mjs');
    expect(external.searchParams.has('v')).toBe(false);
  });

  it('Cordis-style teardown disposes the old instance exactly once before the replacement runs', () => {
    const report = fixtureChild.report;
    expect(report.first.labels).toEqual(['fixture: close']);
    expect(report.second.labels).toEqual(['fixture: close']);
    expect(report.first.closedBefore).toBe(0);
    expect(report.firstDisposed.closed).toBe(1);
    expect(report.firstDisposed.closedMarkers).toEqual(['plugin-v1']);
    expect(report.firstDisposed.events).toEqual(['applied:plugin-v1', 'disposed:plugin-v1']);
    expect(report.second.closedBefore).toBe(0);
    expect(report.secondDisposed.closed).toBe(1);
    expect(report.secondDisposed.closedMarkers).toEqual(['plugin-v1', 'plugin-v2']);
    expect(report.secondDisposed.events).toEqual([
      'applied:plugin-v1',
      'disposed:plugin-v1',
      'applied:plugin-v2',
      'disposed:plugin-v2',
    ]);
    expect(report.oldStillHoldsOld.closed).toBe(1);
  });
});

describe('host plugin disposal: ctx.effect cleanup closes the owned engine (T3.6)', () => {
  it('the real plugin applies on a fake Cordis ctx and registers owned effects', () => {
    expect(realChild.status, realChild.stderr).toBe(0);
    const report = realChild.report;
    expect(report.ok, `slide_render failed: ${String(report.renderedCode)}`).toBe(true);
    expect(report.closeLabels).toBe(1);
    expect(report.toolLabels).toBe(18);
    expect(report.totalEffects).toBeGreaterThanOrEqual(28);
  });

  it('slide_render creates the Chromium engine temp dir; disposing prs: close removes it (service.close → engine.close)', () => {
    const report = realChild.report;
    expect(report.engineDirsCreated).toBeGreaterThanOrEqual(1);
    expect(report.engineDirsRemaining).toBe(0);
  });

  it('disposal removes every registration the plugin made (tools, commands, prompt section, listeners)', () => {
    const report = realChild.report;
    expect(report.toolsAfter).toBe(0);
    expect(report.commandsAfter).toBe(0);
    expect(report.sectionsAfter).toBe(0);
    expect(report.listenersAfter).toBe(0);
  });
});

const describeDshEviction = DSH_RUNTIME === undefined ? describe.skip : describe;

describeDshEviction('DSH HMR eviction + recomposition in Electron-node (T3.6b root cause)', () => {
  it('runs on DSH\'s Electron-node runtime (Electron 44 / Node 24.22.3)', () => {
    expect(DSH_RUNTIME?.electron, 'DSH executable must be Electron, not plain node').toBeTruthy();
    expect(DSH_RUNTIME?.node).toMatch(/^24\./);
    expect(prefixRun?.child.report.electron).toBeTruthy();
    expect(prefixRun?.child.report.node).toBe(DSH_RUNTIME?.node);
  });

  it('the entry carries a marked CJS playwright warm-up block that the negative control strips', () => {
    const entry = readFileSync(PLUGIN_ENTRY, 'utf8');
    expect(entry).toContain('/* T3.6b-warmup:start */');
    expect(entry).toContain('/* T3.6b-warmup:end */');
    expect(entry).toContain("createRequire(join(state.coreSrcRoot, 'engine', 'index.ts'))('playwright')");
    // The negative child only reaches gen2 if stripping the block changed the source.
    expect(prefixRun?.child.report.fatal).toBeUndefined();
    expect(prefixRun?.child.report.mode).toBe('prefix');
  });

  it('the eviction really removed playwright from both caches while the plugin generation stayed cached', () => {
    for (const run of [prefixRun, fixedRun]) {
      if (run === undefined) throw new Error('eviction run was not executed');
      const report = run.child.report;
      expect(report.fatal, report.fatal).toBeUndefined();
      expect(report.gen1?.apply).toBe('function');
      expect(report.gen1?.version).toMatch(/^[0-9a-f]{16}$/);
      expect(report.evicted?.esm).toBeGreaterThan(0);
      expect(report.evicted?.cjs).toBeGreaterThan(0);
      expect(report.cjsPlaywrightLeft).toBe(0);
    }
  });

  it('WITHOUT the warm-up (pre-fix T3.6 entry) re-evaluating the evicted graph fails with the live DSH error', () => {
    const run = prefixRun;
    if (run === undefined) throw new Error('prefix eviction run was not executed');
    const { report, stderr, status } = run.child;
    expect(status, report.fatal).toBe(0);
    // Node 24.22.3 (Electron 44) keeps the stale CJS relativeResolveCache; a
    // future Node that fixes that bug would load the graph even without warm-up.
    if (!report.node.startsWith('24.')) {
      expect(report.gen2?.ok).toBe(true);
      return;
    }
    expect(report.gen2?.ok).toBe(false);
    expect(report.gen2?.message).toBe("Cannot read properties of undefined (reading 'playwright')");
    expect(report.gen2?.stack?.join('\n')).toContain('playwright-core');
    expect(report.gen2?.stack?.join('\n')).toContain('Module._load');
    expect(stderr).toContain("Accessing non-existent property 'inprocess' of module exports inside circular dependency");
  });

  it('WITH the warm-up the same eviction + recomposition loads the new generation (new apply, new ?v=)', () => {
    const run = fixedRun;
    if (run === undefined) throw new Error('fixed eviction run was not executed');
    const { report, stderr, status } = run.child;
    expect(status, `${report.fatal ?? ''}\n${stderr}`).toBe(0);
    expect(report.fatal).toBeUndefined();
    expect(report.gen2?.ok, report.gen2?.message).toBe(true);
    expect(report.gen2?.newApply).toBe(true);
    expect(report.gen2?.apply).toBe('function');
    // Same files, changed marker → a new content hash for the whole graph; the
    // previous generation's module URLs remain cached under the old hash.
    const versions = report.gen2?.versions ?? [];
    expect(versions.length).toBe(2);
    expect(versions.every((value) => /^[0-9a-f]{16}$/.test(value ?? ''))).toBe(true);
    expect(versions).toContain(report.gen1?.version ?? '');
    expect(report.gen2?.urls?.some((url) => url.includes('/plugin-dsh/src/host/paths.ts?v=') && !url.endsWith(report.gen1?.version ?? ''))).toBe(true);
  });
});
