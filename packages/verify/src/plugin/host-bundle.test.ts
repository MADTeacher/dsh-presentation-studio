/**
 * T7.1 layer `host-bundle` — the Presentation Studio DSH plugin is a
 * self-contained, installable tarball:
 *
 *  1. build: `scripts/build-host.mjs` bundles `@madteacher/dsh-presentation-studio` + `@prs/core` +
 *     `@prs/runtime` into `dist/host/index.js`, copies the 20 runtime assets
 *     byte-for-byte next to it, is deterministic/idempotent, safe under two
 *     parallel builders (shared `.build-host.lock` + atomic publish), and keeps
 *     exactly the 12 runtime npm dependencies external (7 imported + 5 asset-only);
 *  2. package metadata: `locale/{en,ru}.json` (short 2–3-sentence `meta.description`
 *     ≤ 400 chars since T7.4, localized `meta.detail`; the long story lives in DETAIL),
 *     36×36 original `icon.svg`, short illustrated `DETAIL*.md`
 *     with 3 real live screenshots, MIT `LICENSE`, complete
 *     `THIRD-PARTY-NOTICES.md`, README with install/Chromium/modes/rollback;
 *  3. release tarball: `pnpm pack` → exactly the files allowed by `files`, no dev
 *     artifacts, packaged `package.json` = 0.1.0 + 12 exact dependencies and no
 *     `@prs/*` / `workspace:` in `dependencies`;
 *  4. isolated consumer: `pnpm add <tgz> --ignore-scripts --offline` in a temp
 *     directory with the profile-like hoisted linker → `@madteacher/dsh-presentation-studio` is a
 *     REAL directory, no workspace sources next to it → a child `node` imports
 *     `@madteacher/dsh-presentation-studio` through the packaged branch (`dist/host/index.js`),
 *     `apply(fakeCtx, {decksRoot, allowErrors:false, versioning:false})` registers
 *     18 tools / 17 UI commands + `prs_selection_set` / 1 prompt section, and
 *     `lint_run`, `export_run {targets:['html']}`, `slide_render` work on a temp
 *     copy of `fixtures/decks/basic` (generator `@prs/core 0.1.0`, export
 *     self-check `checks.ok`, PNG 768×432, Chromium launched from the consumer's
 *     `playwright`). The same smoke runs under DSH's Electron-node when
 *     `DSH_NODE_EXECUTABLE` is available;
 *  5. negatives: a directory with only `index.js` (+ optionally `src/`) and no
 *     `dist/host`, no `../core/src`, no `../runtime/src` fails with a clear
 *     `dist/host/index.js` error; the checkout entry still works in dev mode.
 *
 * Everything is written under `os.tmpdir()`; the temp root is removed in
 * `afterAll`. Fixtures and docs are read-only; the consumer child only sees the
 * installed tarball and the temp deck copy.
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { checkExport } from '@prs/core';

import { REPO_ROOT, fixtureDeck } from './helpers';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 300_000 });

/* -------------------------------------------------------------------------- */
/* Paths and constants                                                         */
/* -------------------------------------------------------------------------- */

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const CORE_ROOT = join(REPO_ROOT, 'packages', 'core');
const RUNTIME_ROOT = join(REPO_ROOT, 'packages', 'runtime');
const DIST_DIR = join(PLUGIN_ROOT, 'dist');
const HOST_DIR = join(DIST_DIR, 'host');
const HOST_BUNDLE = join(HOST_DIR, 'index.js');
const CLIENT_BUNDLE = join(DIST_DIR, 'client.js');
const HOST_LOCK = join(DIST_DIR, '.build-host.lock');
const ENTRY_FILE = join(PLUGIN_ROOT, 'index.js');
const PACKAGE_FILE = join(PLUGIN_ROOT, 'package.json');
const SETUP_BROWSER_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'setup-browser.mjs');
const NOTICES_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'third-party-notices.mjs');
const FIXTURE_BASIC = fixtureDeck('basic');

/** The T7.1 dependency contract: 12 direct runtime packages with exact pins and licenses. */
const RUNTIME_DEPENDENCIES: Readonly<Record<string, { readonly version: string; readonly license: string }>> = {
  '@fontsource-variable/inter': { version: '6.0.0', license: 'OFL-1.1' },
  '@fontsource/jetbrains-mono': { version: '6.0.0', license: 'OFL-1.1' },
  '@mozilla/readability': { version: '0.6.0', license: 'Apache-2.0' },
  katex: { version: '0.19.2', license: 'MIT' },
  mermaid: { version: '13.0.0', license: 'MIT' },
  parse5: { version: '8.1.1', license: 'MIT' },
  playwright: { version: '1.66.1', license: 'Apache-2.0' },
  'reveal.js': { version: '6.0.2', license: 'MIT' },
  shiki: { version: '4.8.2', license: 'MIT' },
  unpdf: { version: '3.1.0', license: 'MIT' },
  'word-extractor': { version: '1.0.4', license: 'MIT' },
  yaml: { version: '2.9.1', license: 'ISC' },
};

/** Packages the bundled host imports by name (7). */
const EXPECTED_IMPORTED = ['katex', 'parse5', 'playwright', 'shiki', 'unpdf', 'word-extractor', 'yaml'];

/** Packages the bundled host resolves lazily via string literals (`require.resolve`/`resolvePackageDir`) (5). */
const EXPECTED_ASSET_ONLY = [
  '@fontsource-variable/inter',
  '@fontsource/jetbrains-mono',
  '@mozilla/readability',
  'mermaid',
  'reveal.js',
];

/** Packages esbuild embeds into `dist/client.js` (the editor IIFE) — verified with the esbuild metafile. */
const CLIENT_BUNDLED_PACKAGES = [
  '@codemirror/autocomplete',
  '@codemirror/commands',
  '@codemirror/lang-css',
  '@codemirror/lang-html',
  '@codemirror/lang-javascript',
  '@codemirror/language',
  '@codemirror/search',
  '@codemirror/state',
  '@codemirror/streamparser',
  '@codemirror/view',
  '@lezer/common',
  '@lezer/css',
  '@lezer/highlight',
  '@lezer/html',
  '@lezer/javascript',
  '@lezer/lr',
  '@marijn/find-cluster-break',
  'crelt',
  'style-mod',
  'w3c-keyname',
];

/** 18 agent tools registered by `apply`. */
const EXPECTED_TOOLS = [
  'deck_create',
  'deck_list',
  'deck_manifest',
  'deck_reorder',
  'export_run',
  'guide_read',
  'highlight_set',
  'ingest_prepare',
  'ingest_read',
  'lint_run',
  'outline_write',
  'selection_get',
  'slide_create',
  'slide_delete',
  'slide_patch',
  'slide_read',
  'slide_render',
  'theme_set',
];

/** 17 UI commands + the selection bridge command `prs_selection_set` = 18 command registrations. */
const EXPECTED_COMMANDS = [
  'prs_deck_build',
  'prs_deck_open',
  'prs_decks_list',
  'prs_export_run',
  'prs_history_list',
  'prs_history_restore',
  'prs_history_show',
  'prs_lint_run',
  'prs_selection_set',
  'prs_slide_patch',
  'prs_slide_preview',
  'prs_slide_render',
  'prs_slide_source_get',
  'prs_slide_source_put',
  'prs_variant_compare',
  'prs_variant_create',
  'prs_variant_list',
  'prs_variant_switch',
];

const SUMMARY_RE = /^@madteacher\/dsh-presentation-studio: host\/index\.js (\d+) байт, deps: (\d+), assets: (\d+), sha256: ([0-9a-f]{16})$/;
const EXPECTED_HOST_FILES = (): string[] => {
  const theme = readdirSync(join(CORE_ROOT, 'src', 'theme'))
    .filter((name) => name.endsWith('.css'))
    .sort()
    .map((name) => 'theme/' + name);
  const layouts = readdirSync(join(CORE_ROOT, 'src', 'layouts'))
    .filter((name) => name.endsWith('.yaml'))
    .sort();
  return ['index.js', ...theme, ...layouts, 'runtime.css', 'runtime.template.js'].sort();
};

/* -------------------------------------------------------------------------- */
/* Small helpers                                                               */
/* -------------------------------------------------------------------------- */

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runNode(args: readonly string[], cwd: string = REPO_ROOT, timeout = 60_000): RunResult {
  const result = spawnSync(process.execPath, [...args], { cwd, encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runHostBuild(): RunResult {
  return runNode([join(PLUGIN_ROOT, 'scripts', 'build-host.mjs')]);
}

function runHostBuildAsync(): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [join(PLUGIN_ROOT, 'scripts', 'build-host.mjs')],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        let status: number | null = 0;
        if (error) {
          const code = (error as { code?: unknown }).code;
          status = typeof code === 'number' ? code : 1;
        }
        resolvePromise({ status, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

/**
 * pnpm invocation without `{shell:true, args}` (DEP0190): npm_execpath when
 * pnpm started us, else a pnpm.exe found on PATH (direct or inside
 * `node_modules/pnpm`), else cmd.exe with quoted args. Mirrors
 * `scripts/pack-plugin.mjs`.
 */
function pnpmInvocation(args: string[]): { command: string; args: string[]; verbatim?: boolean } {
  const execPath = process.env.npm_execpath;
  if (typeof execPath === 'string' && /pnpm/i.test(basename(execPath)) && existsSync(execPath)) {
    if (/\.(?:c?js|mjs)$/i.test(execPath)) return { command: process.execPath, args: [execPath, ...args] };
    return { command: execPath, args };
  }
  const dirs = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir !== '');
  for (const dir of dirs) {
    const candidates = process.platform === 'win32' ? [join(dir, 'pnpm.exe'), join(dir, 'node_modules', 'pnpm', 'pnpm.exe')] : [join(dir, 'pnpm')];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return { command: candidate, args };
    }
  }
  if (process.platform === 'win32') {
    const quote = (value: string): string => (/[\s"&|<>^]/.test(value) ? '"' + value.replace(/"/g, '\\"') + '"' : value);
    const line = ['pnpm', ...args.map(quote)].join(' ');
    return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'], verbatim: true };
  }
  return { command: 'pnpm', args };
}

function runPnpm(args: string[], cwd: string, timeout: number): RunResult {
  const invocation = pnpmInvocation(args);
  const result = spawnSync(invocation.command, invocation.args, {
    cwd,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    ...(invocation.verbatim === true ? { windowsVerbatimArguments: true } : {}),
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/**
 * `name@version → installed package directories` from `pnpm -r licenses list
 * --json` — the same command and `paths` the third-party-notices generator
 * uses to look for shipped license files. Works for any pnpm virtual-store
 * naming (scoped packages, peer-suffixed directories).
 */
function readInstalledPackageDirs(): Map<string, string[]> {
  const result = runPnpm(['-r', 'licenses', 'list', '--json'], REPO_ROOT, 180_000);
  expect(result.status, result.stderr || result.stdout).toBe(0);
  const raw = result.stdout;
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  expect(start, 'pnpm -r licenses list --json printed JSON').toBeGreaterThanOrEqual(0);
  const groups = JSON.parse(raw.slice(start, end + 1)) as Record<string, { name: string; versions?: string[]; paths?: string[] }[]>;
  const map = new Map<string, string[]>();
  for (const entries of Object.values(groups)) {
    for (const entry of entries) {
      for (const version of entry.versions ?? []) {
        const id = `${entry.name}@${version}`;
        const dirs = map.get(id) ?? [];
        for (const dir of entry.paths ?? []) if (!dirs.includes(dir)) dirs.push(dir);
        map.set(id, dirs);
      }
    }
  }
  return map;
}

function sha256(buffer: Buffer | string): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/** Every file under `dir` (recursive), as sorted POSIX paths relative to `dir`. */
function listTree(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    let entries: { name: string; isDirectory(): boolean }[] = [];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(relative(dir, full).replace(/\\/g, '/'));
    }
  };
  walk(dir);
  return out.sort();
}

/** Sorted relative file list of a source directory (for tarball composition checks). */
function walkSource(dir: string): string[] {
  return listTree(dir);
}

/** Content hash of a directory tree: names + bytes (detects any write to a fixture/temp deck). */
function hashTree(dir: string): string {
  const hash = createHash('sha256');
  for (const rel of listTree(dir)) {
    hash.update(rel);
    hash.update('\0');
    hash.update(readFileSync(join(dir, ...rel.split('/'))));
    hash.update('\0');
  }
  return hash.digest('hex');
}

function parseSummary(stdout: string): { bytes: number; deps: number; assets: number; sha256: string } | null {
  for (const line of stdout.split(/\r?\n/)) {
    const match = SUMMARY_RE.exec(line.trim());
    if (match !== null) {
      return { bytes: Number(match[1]), deps: Number(match[2]), assets: Number(match[3]), sha256: match[4] ?? '' };
    }
  }
  return null;
}

/** Bare import specifiers of a built ESM bundle (static/dynamic/re-export); `node:` builtins excluded. */
function importSpecifiers(text: string): string[] {
  const found = new Set<string>();
  const add = (specifier: string | undefined): void => {
    if (typeof specifier === 'string' && specifier !== '' && !specifier.startsWith('node:')) found.add(specifier);
  };
  for (const match of text.matchAll(/^[ \t]*import\s+(?:[^'";]*?\s+from\s+)?["']([^"']+)["']/gm)) add(match[1]);
  for (const match of text.matchAll(/^[ \t]*export\s+[^'";]*?\s+from\s+["']([^"']+)["']/gm)) add(match[1]);
  for (const match of text.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) add(match[1]);
  return [...found].sort();
}

/* -------------------------------------------------------------------------- */
/* Minimal tar reader (gunzip + ustar/PAX), no external dependency             */
/* -------------------------------------------------------------------------- */

interface TarEntry {
  readonly path: string;
  readonly data: Buffer;
}

function cString(buffer: Buffer): string {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end === -1 ? buffer.length : end).toString('utf8');
}

function parsePax(text: string): Record<string, string> {
  const records: Record<string, string> = {};
  let index = 0;
  while (index < text.length) {
    const space = text.indexOf(' ', index);
    if (space === -1) break;
    const length = Number.parseInt(text.slice(index, space), 10);
    if (!Number.isFinite(length) || length <= 0 || space + length > text.length + 2) break;
    const record = text.slice(space + 1, index + length - 1);
    const equals = record.indexOf('=');
    if (equals !== -1) records[record.slice(0, equals)] = record.slice(equals + 1);
    index += length;
  }
  return records;
}

/** Regular files of a `.tgz`, in archive order. */
function readTarball(tgzPath: string): TarEntry[] {
  const tar = gunzipSync(readFileSync(tgzPath));
  const entries: TarEntry[] = [];
  let offset = 0;
  let pendingPath: string | undefined;
  let pendingLongName: string | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = cString(header.subarray(0, 100));
    const prefix = cString(header.subarray(345, 500));
    let name = prefix === '' ? rawName : prefix + '/' + rawName;
    const sizeText = cString(header.subarray(124, 136)).trim();
    const size = sizeText === '' ? 0 : Number.parseInt(sizeText, 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('malformed tar size for ' + name);
    const type = String.fromCharCode(header[156] ?? 0);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      const pax = parsePax(data.toString('utf8'));
      if (typeof pax.path === 'string') pendingPath = pax.path;
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (pendingPath !== undefined) {
      name = pendingPath;
      pendingPath = undefined;
    }
    if (pendingLongName !== undefined) {
      name = pendingLongName;
      pendingLongName = undefined;
    }
    if (type === '0' || type === '\0') entries.push({ path: name.replace(/^\.\//, ''), data: Buffer.from(data) });
  }
  return entries;
}

/* -------------------------------------------------------------------------- */
/* smoke-child types                                                           */
/* -------------------------------------------------------------------------- */

interface SmokeReport {
  node?: string;
  electron?: string | null;
  cwd: string;
  exports: string[];
  packageName: string;
  inject: string[];
  resolved: { entry: string; icon: string; client: string; localeEn: string; localeRu: string };
  registered: {
    tools: string[];
    commands: string[];
    sections: { name: string; order: number; textLength: number }[];
    listeners: string[];
    effects: number;
  };
  manifest: { ok: boolean; id?: string; title?: string; generator?: string; slides?: string[]; error?: unknown };
  lint: { ok: boolean; issues?: unknown[]; summary?: { errors: number; warnings: number }; error?: { code?: string; message?: string } };
  export: { ok: boolean; paths?: string[]; pages?: number; error?: { code?: string; message?: string } };
  render: {
    ok: boolean;
    pngPath?: string;
    pngBytes?: number;
    pngSignature?: boolean;
    width?: number | null;
    height?: number | null;
    error?: { code?: string; message?: string };
  };
  files: {
    deckJson: { path: string; generator?: string; slides?: number | null; hasChecks?: boolean }[];
    html: string[];
    png: string[];
  };
  dispose: { disposers: number; errors: string[] };
  toolCount: number;
  commandCount: number;
  agentMessages: number;
  ok: boolean;
  errors: string[];
}

function parseSmoke(result: RunResult, label: string): SmokeReport {
  const line = result.stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.startsWith('PRS_SMOKE_REPORT '))
    .at(-1);
  if (line === undefined) {
    throw new Error(`${label}: no PRS_SMOKE_REPORT line. status=${String(result.status)} stderr=${result.stderr} stdout=${result.stdout}`);
  }
  return JSON.parse(line.slice('PRS_SMOKE_REPORT '.length)) as SmokeReport;
}

/* -------------------------------------------------------------------------- */
/* T7.2b late-webServer report (isolated packaged consumer, real node:http)    */
/* -------------------------------------------------------------------------- */

interface LateRoutesShape {
  readonly kind: string;
  readonly path: string;
  readonly auth: string;
}

interface LateHttpReport {
  readonly status: number;
  readonly contentType: string | null;
  readonly cacheControl: string | null;
  readonly nosniff: string | null;
  readonly keys: string[];
  readonly json: Record<string, unknown> | null;
}

interface LateRoutesReport {
  readonly node?: string;
  readonly electron?: string | null;
  readonly cwd: string;
  readonly ok: boolean;
  readonly errors: string[];
  readonly late: {
    readonly injectDeps: string[][];
    readonly mainRouteEffects: string[];
  };
  readonly afterLate: {
    readonly routes: LateRoutesShape[];
    readonly registerCalls: string[];
    readonly forkEffectLabels: string[];
    readonly strayMainRouteEffects: string[];
  };
  readonly http: LateHttpReport;
  readonly afterReplace: {
    readonly oldRemaining: number;
    readonly oldUnregistered: string[];
    readonly newRoutes: LateRoutesShape[];
    readonly newRegisterCalls: string[];
    readonly newForkEffectLabels: string[];
  };
  readonly httpAfterReplace: LateHttpReport;
  readonly afterUnload: {
    readonly secondRemaining: number;
    readonly secondUnregistered: string[];
    readonly firstRemaining: number;
    readonly activeForks: number;
  };
  readonly httpAfterUnload: LateHttpReport;
}

function parseLateReport(result: RunResult, label: string): LateRoutesReport {
  const line = result.stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.startsWith('PRS_LATE_ROUTES_REPORT '))
    .at(-1);
  if (line === undefined) {
    throw new Error(`${label}: no PRS_LATE_ROUTES_REPORT line. status=${String(result.status)} stderr=${result.stderr} stdout=${result.stdout}`);
  }
  return JSON.parse(line.slice('PRS_LATE_ROUTES_REPORT '.length)) as LateRoutesReport;
}

/**
 * The isolated consumer script: imports `@madteacher/dsh-presentation-studio` from the consumer's
 * `node_modules` (packaged branch → `dist/host/index.js`), builds a light fake
 * Cordis context, applies the plugin and exercises the real tools on the temp
 * deck copy. It references NO repository path: only the installed tarball and
 * `process.argv[2]` (the temp decks root).
 */
const SMOKE_RUNNER = String.raw`
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const decksRoot = process.argv[2];
const deckId = 'basic';
const errors = [];
const check = (condition, message) => { if (!condition) errors.push(message); };

const mod = await import('@madteacher/dsh-presentation-studio');
const report = {
  node: process.versions.node,
  electron: process.versions.electron ?? null,
  cwd: process.cwd(),
  exports: Object.keys(mod).sort(),
  packageName: mod.PACKAGE_NAME,
  inject: mod.inject,
};
report.resolved = {
  entry: fileURLToPath(import.meta.resolve('@madteacher/dsh-presentation-studio')),
  icon: fileURLToPath(import.meta.resolve('@madteacher/dsh-presentation-studio/icon')),
  client: fileURLToPath(import.meta.resolve('@madteacher/dsh-presentation-studio/client')),
  localeEn: fileURLToPath(import.meta.resolve('@madteacher/dsh-presentation-studio/locale/en.json')),
  localeRu: fileURLToPath(import.meta.resolve('@madteacher/dsh-presentation-studio/locale/ru.json')),
};

const tools = new Map();
const commands = new Map();
const sections = [];
const listeners = new Map();
const disposers = [];
const effectLabels = [];
const ctx = {
  effect(callback, label) {
    effectLabels.push(label ?? '');
    const disposer = callback();
    if (typeof disposer === 'function') disposers.push(disposer);
    return disposer;
  },
  get(name) { return name === 'webServer' ? null : undefined; },
  on(event, listener) {
    const list = listeners.get(event) ?? [];
    list.push(listener);
    listeners.set(event, list);
    return () => { const current = listeners.get(event) ?? []; const index = current.indexOf(listener); if (index !== -1) current.splice(index, 1); };
  },
  commands: { register(definition) { commands.set(definition.name, definition); return () => { commands.delete(definition.name); }; } },
  tools: { register(tool) { tools.set(tool.name, tool); return () => { tools.delete(tool.name); }; } },
  systemPrompt: { section(section) { sections.push(section); return () => { const index = sections.indexOf(section); if (index !== -1) sections.splice(index, 1); }; } },
};

mod.apply(ctx, { decksRoot, allowErrors: false, versioning: false });
report.registered = {
  tools: [...tools.keys()].sort(),
  commands: [...commands.keys()].sort(),
  sections: sections.map((section) => ({ name: section.name, order: section.order, textLength: typeof section.text === 'string' ? section.text.length : 0 })),
  listeners: [...listeners.keys()].sort(),
  effects: effectLabels.length,
};
report.toolCount = tools.size;
report.commandCount = commands.size;

const agent = { id: 'smoke-agent', status: 'idle', messages: [], inject(message) { this.messages.push(message); }, followup() {}, steer() {} };
const runContext = { agent, signal: new AbortController().signal };
const call = async (name, args) => {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error('tool not registered: ' + name);
  return await tool.execute(args, runContext);
};

const manifestEnv = await call('deck_manifest', { deckId });
const manifest = manifestEnv.ok ? manifestEnv.manifest : null;
report.manifest = manifest === null ? { ok: false, error: manifestEnv.error ?? null } : {
  ok: true,
  id: manifest.id,
  title: manifest.title,
  generator: manifest.generator,
  slides: manifest.slides_detail.map((slide) => slide.id),
};
const slideId = manifest !== null && manifest.slides_detail.length > 0 ? manifest.slides_detail[0].id : null;

report.lint = await call('lint_run', { deckId });
report.export = await call('export_run', { deckId, targets: ['html'] });

const renderEnv = slideId === null ? { ok: false, error: { code: 'NO_SLIDE', message: 'manifest has no slides' } } : await call('slide_render', { deckId, slideId, width: 768 });
if (renderEnv.ok && typeof renderEnv.pngPath === 'string' && existsSync(renderEnv.pngPath)) {
  const png = readFileSync(renderEnv.pngPath);
  const signature = png.length >= 24 && png[0] === 0x89 && png[1] === 0x50 && png[2] === 0x4e && png[3] === 0x47 && png[4] === 0x0d && png[5] === 0x0a && png[6] === 0x1a && png[7] === 0x0a;
  report.render = { ok: true, pngPath: renderEnv.pngPath, pngBytes: png.length, pngSignature: signature, width: signature ? png.readUInt32BE(16) : null, height: signature ? png.readUInt32BE(20) : null };
} else {
  report.render = renderEnv;
}

const walk = (dir, out = []) => {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
};
const posix = (value) => value.split('\\').join('/');
const deckFiles = walk(join(decksRoot, deckId));
report.files = {
  deckJson: deckFiles.filter((file) => basename(file) === 'deck.json').map((file) => {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return { path: posix(relative(decksRoot, file)), generator: parsed.generator, slides: Array.isArray(parsed.slides_detail) ? parsed.slides_detail.length : null, hasChecks: 'checks' in parsed };
  }),
  html: deckFiles.filter((file) => file.endsWith('.html') && posix(relative(decksRoot, file)).startsWith(deckId + '/export/')).map((file) => posix(relative(decksRoot, file))),
  png: deckFiles.filter((file) => file.endsWith('.png')).map((file) => posix(relative(decksRoot, file))),
};
report.agentMessages = agent.messages.length;

const disposeErrors = [];
for (const dispose of disposers.splice(0).reverse()) {
  try { await dispose(); } catch (error) { disposeErrors.push(String(error)); }
}
report.dispose = { disposers: effectLabels.length, errors: disposeErrors };
report.ok = errors.length === 0;
report.errors = errors;
console.log('PRS_SMOKE_REPORT ' + JSON.stringify(report));
`;

/**
 * T7.2b — the packaged branch with a LATE `webServer` (the real DSH 0.3.0-rc.4
 * timing): `apply(ctx)` runs while the optional `webServer` service does not
 * exist yet; the host plugin must subscribe through Cordis `ctx.inject` and
 * register its six HTTP routes when the service appears (and re-register on
 * replacement, remove them on unload). The fake `webServer.register` records
 * the definitions; a REAL `node:http` server dispatches with DSH's exact
 * match semantics (exact table first, then longest prefix; prefix matches
 * `pathname === p || pathname.startsWith(p + '/')`) and answers
 * `GET /presentation-studio/state` from the real state handler.
 *
 * The isolated consumer script imports only the installed `@madteacher/dsh-presentation-studio`
 * (no repository path) and builds its own Cordis-shaped host: `get('webServer')`
 * is `undefined` at apply, `inject(deps, cb)` records a child fork, `provide()`
 * runs it (disposing previous fork effects first), parent unload disposes all
 * effects in reverse order. It prints one `PRS_LATE_ROUTES_REPORT <json>` line.
 */
const LATE_ROUTES_RUNNER = String.raw`
import { createServer, get as httpGet } from 'node:http';

const decksRoot = process.argv[2];
const STATE_PATH = '/presentation-studio/state';
const errors = [];
const check = (condition, message) => { if (!condition) errors.push(message); };

const mod = await import('@madteacher/dsh-presentation-studio');

let webServer = null;
const mainEffects = [];
const subscriptions = [];

const makeFakeWebServer = (name) => {
  const routes = [];
  const registerCalls = [];
  const unregisterCalls = [];
  return {
    name,
    routes,
    registerCalls,
    unregisterCalls,
    register(definition) {
      registerCalls.push(definition.path);
      if (routes.some((route) => route.kind === definition.kind && route.path === definition.path)) {
        throw new Error('duplicate ' + definition.kind + ' route ' + definition.path);
      }
      routes.push(definition);
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        unregisterCalls.push(definition.path);
        const index = routes.indexOf(definition);
        if (index !== -1) routes.splice(index, 1);
      };
    },
  };
};

const unloadFork = (fork) => {
  fork.active = false;
  for (const effect of fork.effects.splice(0).reverse()) effect.dispose();
};

const forkContext = (fork) => ({
  get(name) { return name === 'webServer' ? (webServer ?? undefined) : undefined; },
  effect(callback, label) {
    const disposer = callback();
    fork.effects.push({ label: label ?? '', dispose: typeof disposer === 'function' ? disposer : () => undefined });
    return disposer;
  },
});

const tools = new Map();
const commands = new Map();
const sections = [];
const listeners = new Map();
const ctx = {
  effect(callback, label) {
    const disposer = callback();
    const record = { label: label ?? '', dispose: typeof disposer === 'function' ? disposer : () => undefined };
    mainEffects.push(record);
    return record.dispose;
  },
  get(name) { return name === 'webServer' ? (webServer ?? undefined) : undefined; },
  inject(deps, callback) {
    const fork = { deps: [...deps], callback, effects: [], active: false };
    subscriptions.push(fork);
    // Cordis: ctx.inject() starts a child fiber whose disposer is a parent-fiber effect.
    mainEffects.push({ label: 'ctx.plugin()', dispose: () => unloadFork(fork) });
    return fork;
  },
  on(event, listener) {
    const list = listeners.get(event) ?? [];
    list.push(listener);
    listeners.set(event, list);
    return () => { const current = listeners.get(event) ?? []; const index = current.indexOf(listener); if (index !== -1) current.splice(index, 1); };
  },
  commands: { register(definition) { commands.set(definition.name, definition); return () => { commands.delete(definition.name); }; } },
  tools: { register(tool) { tools.set(tool.name, tool); return () => { tools.delete(tool.name); }; } },
  systemPrompt: { section(section) { sections.push(section); return () => { const index = sections.indexOf(section); if (index !== -1) sections.splice(index, 1); }; } },
};

const provideWebServer = (next) => {
  webServer = next;
  for (const fork of subscriptions) {
    unloadFork(fork);
    if (next !== null && fork.deps.every((dep) => dep === 'webServer')) {
      fork.active = true;
      fork.callback(forkContext(fork));
    }
  }
};

const matchRoute = (routes, pathname) => {
  const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname);
  if (exact !== undefined) return exact;
  let best;
  for (const route of routes) {
    if (route.kind !== 'prefix') continue;
    if (pathname !== route.path && !pathname.startsWith(route.path + '/')) continue;
    if (best === undefined || route.path.length > best.path.length) best = route;
  }
  return best;
};

const startServer = (fake) => new Promise((resolve, reject) => {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const route = matchRoute(fake.routes, pathname);
    if (route === undefined) {
      res.statusCode = 404;
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end('Not found');
      return;
    }
    try {
      const result = route.handler(req, res);
      if (result !== undefined && typeof result.then === 'function') {
        result.catch(() => { if (!res.headersSent) { res.statusCode = 500; res.end('route error'); } else if (!res.writableEnded) { res.end(); } });
      }
    } catch {
      if (!res.headersSent) { res.statusCode = 500; res.end('route error'); } else if (!res.writableEnded) { res.end(); }
    }
  });
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const requestState = (server) => new Promise((resolve, reject) => {
  const port = server.address().port;
  const req = httpGet({ host: '127.0.0.1', port, path: STATE_PATH, agent: false, headers: { accept: 'application/json' } }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => resolve({
      status: res.statusCode,
      contentType: res.headers['content-type'] ?? null,
      cacheControl: res.headers['cache-control'] ?? null,
      nosniff: res.headers['x-content-type-options'] ?? null,
      keys: [],
      json: null,
      text: Buffer.concat(chunks).toString('utf8'),
    }));
  });
  req.on('error', reject);
});

const closeServer = (server) => new Promise((resolve) => { server.close(() => resolve()); });

const getState = async (fake) => {
  const server = await startServer(fake);
  try {
    const response = await requestState(server);
    let json = null;
    try { json = JSON.parse(response.text); } catch { json = null; }
    return {
      status: response.status,
      contentType: response.contentType,
      cacheControl: response.cacheControl,
      nosniff: response.nosniff,
      keys: json !== null && typeof json === 'object' ? Object.keys(json).sort() : [],
      json,
    };
  } finally {
    await closeServer(server);
  }
};

const routeShape = (fake) => fake.routes.map((route) => ({ kind: route.kind, path: route.path, auth: route.auth }));
const forkLabels = () => subscriptions.flatMap((fork) => fork.effects.map((effect) => effect.label));
const mainRouteLabels = () => mainEffects.map((effect) => effect.label).filter((label) => label.startsWith('prs: route '));

mod.apply(ctx, { decksRoot, allowErrors: false, versioning: false });

const report = {
  node: process.versions.node,
  electron: process.versions.electron ?? null,
  cwd: process.cwd(),
  errors,
  ok: false,
  late: {
    injectDeps: subscriptions.map((fork) => fork.deps),
    mainRouteEffects: mainRouteLabels(),
  },
};

// 1. apply with no webServer: subscription only, zero routes.
const first = makeFakeWebServer('first');
provideWebServer(first);
report.afterLate = {
  routes: routeShape(first),
  registerCalls: first.registerCalls.slice(),
  forkEffectLabels: forkLabels(),
  strayMainRouteEffects: mainRouteLabels(),
};
check(report.afterLate.routes.length === 7, 'expected 7 routes on the late webServer, got ' + report.afterLate.routes.length);
report.http = await getState(first);
check(report.http.status === 200, 'GET ' + STATE_PATH + ' expected 200, got ' + report.http.status);
check(report.http.cacheControl === 'no-store', 'state cache-control expected no-store, got ' + report.http.cacheControl);
check(report.http.json !== null && typeof report.http.json.revision === 'number', 'state body is not a HostStateSnapshot JSON');

// 2. service replacement: old registrations disposed, fork re-runs on the new webServer.
const second = makeFakeWebServer('second');
provideWebServer(second);
report.afterReplace = {
  oldRemaining: first.routes.length,
  oldUnregistered: first.unregisterCalls.slice(),
  newRoutes: routeShape(second),
  newRegisterCalls: second.registerCalls.slice(),
  newForkEffectLabels: forkLabels(),
};
check(report.afterReplace.oldRemaining === 0, 'old webServer still has routes after replacement');
check(report.afterReplace.newRoutes.length === 7, 'replacement webServer expected 7 routes, got ' + report.afterReplace.newRoutes.length);
report.httpAfterReplace = await getState(second);
check(report.httpAfterReplace.status === 200, 'GET state after replacement expected 200, got ' + report.httpAfterReplace.status);

// 3. plugin unload: parent effects in reverse order (the child fork is a parent effect).
for (const effect of mainEffects.splice(0).reverse()) await Promise.resolve(effect.dispose());
report.afterUnload = {
  secondRemaining: second.routes.length,
  secondUnregistered: second.unregisterCalls.slice(),
  firstRemaining: first.routes.length,
  activeForks: subscriptions.filter((fork) => fork.active).length,
};
check(report.afterUnload.secondRemaining === 0, 'routes survive plugin unload');
check(report.afterUnload.activeForks === 0, 'fork still active after plugin unload');
report.httpAfterUnload = await getState(second);
check(report.httpAfterUnload.status === 404, 'GET state after unload expected 404, got ' + report.httpAfterUnload.status);

report.ok = errors.length === 0;
console.log('PRS_LATE_ROUTES_REPORT ' + JSON.stringify(report));
`;

/* -------------------------------------------------------------------------- */
/* Shared state populated in beforeAll                                         */
/* -------------------------------------------------------------------------- */

interface PackageManifest {
  name?: string;
  version?: string;
  private?: boolean;
  license?: string;
  type?: string;
  exports?: Record<string, string>;
  files?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  dsh?: { manifestVersion?: number; bundle?: { patch?: string }; client?: { platform?: string; inject?: string[]; external?: unknown } };
}

let tempRoot = '';
let fixtureHashBefore = '';
let fixtureHashAfter = '';

let clientBuild: RunResult = { status: null, stdout: '', stderr: '' };
let hostBuild: RunResult = { status: null, stdout: '', stderr: '' };
let hostSummary: { bytes: number; deps: number; assets: number; sha256: string } | null = null;
let hostBundle: Buffer = Buffer.alloc(0);
let hostFilesFirst = new Map<string, string>();
let hostMtimeFirst = 0;
let clientShaBeforeHostRebuild = '';

let packResult: RunResult = { status: null, stdout: '', stderr: '' };
let tgzPath = '';
let tarballEntries: TarEntry[] = [];
let packagedManifest: PackageManifest | null = null;

let consumerDir = '';
let installedDir = '';
let addResult: RunResult = { status: null, stdout: '', stderr: '' };

let smokeRun: RunResult = { status: null, stdout: '', stderr: '' };
let smokeReport: SmokeReport | null = null;
let electronRun: RunResult | undefined;
let electronReport: SmokeReport | null = null;
let electronExe: string | undefined;
let lateRun: RunResult = { status: null, stdout: '', stderr: '' };
let lateReport: LateRoutesReport | null = null;
let electronLateRun: RunResult | undefined;
let electronLateReport: LateRoutesReport | null = null;

function hashHostDir(): Map<string, string> {
  const map = new Map<string, string>();
  for (const rel of listTree(HOST_DIR)) map.set(rel, sha256(readFileSync(join(HOST_DIR, ...rel.split('/')))));
  return map;
}

beforeAll(() => {
  // Canonical long path: Windows %TEMP% may be an 8.3 short path
  // while the packaged service reports paths resolved with realpath.
  tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-host-bundle-')));
  fixtureHashBefore = hashTree(FIXTURE_BASIC);

  // Builds first: the host bundle + client bundle are inputs of the tarball.
  clientBuild = runNode([join(PLUGIN_ROOT, 'scripts', 'build-client.mjs')]);
  hostBuild = runHostBuild();
  hostSummary = parseSummary(hostBuild.stdout);
  hostBundle = existsSync(HOST_BUNDLE) ? readFileSync(HOST_BUNDLE) : Buffer.alloc(0);
  hostFilesFirst = hashHostDir();
  hostMtimeFirst = existsSync(HOST_BUNDLE) ? statSync(HOST_BUNDLE).mtimeMs : 0;
  clientShaBeforeHostRebuild = existsSync(CLIENT_BUNDLE) ? sha256(readFileSync(CLIENT_BUNDLE)) : '';

  // Release tarball into a temp pack destination (never touches build/pack).
  const packDir = join(tempRoot, 'pack');
  mkdirSync(packDir, { recursive: true });
  packResult = runPnpm(['pack', '--pack-destination', packDir], PLUGIN_ROOT, 180_000);
  tgzPath = join(packDir, 'madteacher-dsh-presentation-studio-0.1.0.tgz');
  if (existsSync(tgzPath)) {
    tarballEntries = readTarball(tgzPath);
    const manifestEntry = tarballEntries.find((entry) => entry.path === 'package/package.json');
    if (manifestEntry !== undefined) packagedManifest = JSON.parse(manifestEntry.data.toString('utf8')) as PackageManifest;
  }

  // Isolated consumer with the profile's hoisted linker config.
  consumerDir = join(tempRoot, 'consumer');
  mkdirSync(consumerDir, { recursive: true });
  writeFileSync(
    join(consumerDir, 'package.json'),
    JSON.stringify({ name: 'prs-plugin-host-bundle-consumer', private: true, type: 'module', version: '0.0.0' }, null, 2) + '\n',
    'utf8',
  );
  writeFileSync(join(consumerDir, 'pnpm-workspace.yaml'), "packages:\n  - '.'\nnodeLinker: hoisted\nautoInstallPeers: false\n", 'utf8');
  installedDir = join(consumerDir, 'node_modules', '@madteacher', 'dsh-presentation-studio');

  const decksRoot = join(tempRoot, 'decks');
  mkdirSync(decksRoot, { recursive: true });
  cpSync(FIXTURE_BASIC, join(decksRoot, 'basic'), { recursive: true });

  if (existsSync(tgzPath)) {
    addResult = runPnpm(['add', tgzPath, '--ignore-scripts', '--offline'], consumerDir, 240_000);
    if (addResult.status !== 0 && /ERR_PNPM_NO_OFFLINE_META|ERR_PNPM_META_FETCH_FAIL/.test(`${addResult.stdout}\n${addResult.stderr}`)) {
      addResult = runPnpm(['add', tgzPath, '--ignore-scripts'], consumerDir, 240_000);
    }
  }

  // Isolated smoke: child node, cwd = consumer, only the installed tarball + temp deck copy.
  if (existsSync(installedDir)) {
    const runnerPath = join(consumerDir, 'prs-smoke.mjs');
    writeFileSync(runnerPath, SMOKE_RUNNER, 'utf8');
    smokeRun = runNode([runnerPath, decksRoot], consumerDir, 240_000);
    try {
      smokeReport = parseSmoke(smokeRun, 'node smoke');
    } catch {
      smokeReport = null;
    }

    // Optional DSH Electron-node sub-section (same child script; T7.1 allows the
    // section to be absent when the DSH Electron executable is not available).
    const candidate = process.env.DSH_NODE_EXECUTABLE;
    if (typeof candidate === 'string' && candidate !== '' && existsSync(candidate)) {
      electronExe = candidate;
      const run = spawnSync(electronExe, [runnerPath, decksRoot], {
        cwd: consumerDir,
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: 240_000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      });
      electronRun = { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
      try {
        electronReport = parseSmoke(electronRun, 'electron smoke');
      } catch {
        electronReport = null;
      }
    }

    // T7.2b: packaged apply with a LATE webServer (the real DSH timing). The
    // installed tarball must subscribe to the optional service via Cordis
    // `ctx.inject` and register the six routes when it appears; a real
    // node:http server then answers GET /presentation-studio/state 200.
    const lateRunnerPath = join(consumerDir, 'prs-late-routes.mjs');
    writeFileSync(lateRunnerPath, LATE_ROUTES_RUNNER, 'utf8');
    lateRun = runNode([lateRunnerPath, decksRoot], consumerDir, 120_000);
    try {
      lateReport = parseLateReport(lateRun, 'node late-routes');
    } catch {
      lateReport = null;
    }
    if (electronExe !== undefined) {
      const run = spawnSync(electronExe, [lateRunnerPath, decksRoot], {
        cwd: consumerDir,
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        timeout: 120_000,
        windowsHide: true,
        maxBuffer: 32 * 1024 * 1024,
      });
      electronLateRun = { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
      try {
        electronLateReport = parseLateReport(electronLateRun, 'electron late-routes');
      } catch {
        electronLateReport = null;
      }
    }
  }

  fixtureHashAfter = hashTree(FIXTURE_BASIC);
});

afterAll(() => {
  if (tempRoot !== '') {
    rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/* -------------------------------------------------------------------------- */
/* 1. Host build: artifacts, assets, gates, determinism, parallelism            */
/* -------------------------------------------------------------------------- */

describe('host bundle build (T7.1)', () => {
  it('builds dist/host/index.js with the stable summary line; both entries pass node --check; dist/host has exactly the expected 21 files', () => {
    expect(clientBuild.status, clientBuild.stderr || clientBuild.stdout).toBe(0);
    expect(hostBuild.status, hostBuild.stderr || hostBuild.stdout).toBe(0);
    expect(hostBuild.stderr).toBe('');
    expect(hostBundle.length).toBeGreaterThan(0);
    expect(hostSummary, hostBuild.stdout).not.toBeNull();
    expect(hostSummary?.bytes).toBe(hostBundle.length);
    expect(hostSummary?.deps).toBe(12);
    expect(hostSummary?.assets).toBe(20);
    expect(hostSummary?.sha256).toBe(sha256(hostBundle).slice(0, 16));

    for (const file of [ENTRY_FILE, HOST_BUNDLE]) {
      const check = runNode(['--check', file]);
      expect(check.stderr, `node --check ${file}`).toBe('');
      expect(check.status, `node --check ${file}`).toBe(0);
    }

    const listed = listTree(HOST_DIR);
    const expected = EXPECTED_HOST_FILES();
    expect(expected).toHaveLength(21);
    expect(expected.filter((name) => name.startsWith('theme/'))).toHaveLength(3);
    expect(expected.filter((name) => name.endsWith('.yaml'))).toHaveLength(15);
    expect(listed).toEqual(expected);
    expect(listed.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(existsSync(HOST_LOCK)).toBe(false);
    expect(existsSync(CLIENT_BUNDLE)).toBe(true);

    const text = hostBundle.toString('utf8');
    expect(text.startsWith('/* @madteacher/dsh-presentation-studio host bundle. Generated by scripts/build-host.mjs; do not edit by hand. */')).toBe(true);
    expect(text).not.toContain('workspace:');
  });

  it('copies the theme CSS (3), layout YAML (15) and runtime bridge files (2) byte-for-byte from core/runtime sources', () => {
    const pairs: [string, string][] = [];
    for (const name of readdirSync(join(CORE_ROOT, 'src', 'theme')).filter((item) => item.endsWith('.css'))) {
      pairs.push([join(HOST_DIR, 'theme', name), join(CORE_ROOT, 'src', 'theme', name)]);
    }
    for (const name of readdirSync(join(CORE_ROOT, 'src', 'layouts')).filter((item) => item.endsWith('.yaml'))) {
      pairs.push([join(HOST_DIR, name), join(CORE_ROOT, 'src', 'layouts', name)]);
    }
    for (const name of ['runtime.template.js', 'runtime.css']) {
      pairs.push([join(HOST_DIR, name), join(RUNTIME_ROOT, 'src', name)]);
    }
    expect(pairs).toHaveLength(20);
    for (const [copy, source] of pairs) {
      expect(existsSync(copy), copy).toBe(true);
      expect(existsSync(source), source).toBe(true);
      const copied = readFileSync(copy);
      const original = readFileSync(source);
      expect(copied.length, copy).toBeGreaterThan(0);
      expect(copied.equals(original), `${relative(REPO_ROOT, copy)} is byte-identical to ${relative(REPO_ROOT, source)}`).toBe(true);
    }
  });

  it('imports exactly the 7 external runtime packages; the other 5 dependencies are asset-only string literals; no @prs/*, @deepseek-ai/*, relative or workspace imports', () => {
    const manifest = JSON.parse(readFileSync(PACKAGE_FILE, 'utf8')) as PackageManifest;
    const deps = Object.keys(manifest.dependencies ?? {}).sort();
    expect(deps).toEqual(Object.keys(RUNTIME_DEPENDENCIES).sort());

    const text = hostBundle.toString('utf8');
    const imported = importSpecifiers(text);
    expect(imported).toEqual([...EXPECTED_IMPORTED].sort());
    for (const specifier of imported) {
      expect(deps, `import ${specifier} is a declared dependency`).toContain(specifier);
      expect(specifier.startsWith('.'), `${specifier} is not relative`).toBe(false);
      expect(specifier.startsWith('/'), `${specifier} is not absolute`).toBe(false);
      expect(specifier.startsWith('@prs/'), `${specifier} is not a workspace package`).toBe(false);
      expect(specifier.startsWith('@deepseek-ai/'), `${specifier} is not a DSH package`).toBe(false);
      expect(specifier.includes('workspace:'), `${specifier} has no workspace:`).toBe(false);
    }
    // No bare static/dynamic import outside the 7.
    expect(imported.every((specifier) => deps.includes(specifier))).toBe(true);

    const assetOnly = deps.filter((name) => !imported.includes(name));
    expect(assetOnly).toEqual([...EXPECTED_ASSET_ONLY].sort());
    for (const name of assetOnly) {
      expect(text, `asset-only ${name} is referenced by a string literal`).toContain(name);
    }
    // `@prs/core` legitimately appears as a string (CORE_PACKAGE/generator), never as an import specifier.
    expect(text).toContain('@prs/core');
    expect(imported).not.toContain('@prs/core');
    expect(imported).not.toContain('@prs/runtime');
    // Node builtins are the only remaining module specifiers (runtime-provided, not npm dependencies).
    expect(text).toMatch(/from "node:fs"/);
  });

  it('contains no dev-entry machinery and no absolute checkout paths; the only `?v=` is the thumbnail URL query of the host service', () => {
    const text = hostBundle.toString('utf8');
    for (const token of ['registerHooks', 'coreSrcRoot', 'state.version', 'src/index.ts?v=', 'searchParams.set("v"', "searchParams.set('v'"]) {
      expect(text, `no dev-entry token ${token}`).not.toContain(token);
    }
    const cacheBusters = text.match(/\.ts\?v=|\?v='\s*\+/g) ?? [];
    expect(cacheBusters).toEqual([]);

    // T7.1 criterion: no `?v=` cache-busting. The host service legitimately builds
    // thumbnail URLs `/presentation-studio/thumbs/<deck>/<NN.png>?v=<builtAt>`;
    // that is the ONLY `?v=` allowed in the artifact (pinned by context + count 1).
    const occurrences = [...text.matchAll(/\?v=/g)].map((match) => match.index ?? -1);
    expect(occurrences).toHaveLength(1);
    const at = occurrences[0] ?? 0;
    const around = text.slice(Math.max(0, at - 140), at + 80);
    expect(around).toContain('/presentation-studio/thumbs/');
    expect(around).toContain('?v=${encodeURIComponent(builtAt)}');

    // No absolute checkout paths anywhere.
    for (const root of [REPO_ROOT, REPO_ROOT.replace(/\\/g, '/'), PLUGIN_ROOT, PLUGIN_ROOT.replace(/\\/g, '/')]) {
      expect(text, `artifact must not contain ${root}`).not.toContain(root);
    }
    expect(text).not.toContain('file:///C:');
    expect(text).not.toMatch(/(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]/);
    expect(text).not.toMatch(/[A-Za-z]:[\\/]Users[\\/]/);
    expect(text).not.toContain('presentation-wt');
  });

  it('is deterministic and idempotent: a repeated build keeps every sha256, the bundle mtime and the summary; no *.tmp/lock remains; client.js is untouched', () => {
    expect(hostBuild.status, hostBuild.stderr || hostBuild.stdout).toBe(0);
    expect(hostSummary).not.toBeNull();
    expect(hostFilesFirst.size).toBe(21);

    const clientShaBefore = sha256(readFileSync(CLIENT_BUNDLE));
    const firstSha = sha256(hostBundle);
    const sleep = Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80);
    void sleep;

    const second = runHostBuild();
    expect(second.status, second.stderr || second.stdout).toBe(0);
    expect(second.stderr).toBe('');
    expect(second.stdout.trim()).toBe(hostBuild.stdout.trim());
    expect(parseSummary(second.stdout)).toEqual(hostSummary);

    expect(sha256(readFileSync(HOST_BUNDLE))).toBe(firstSha);
    const after = hashHostDir();
    expect([...after.keys()]).toEqual([...hostFilesFirst.keys()]);
    for (const [rel, digest] of hostFilesFirst) expect(after.get(rel), `${rel} sha256`).toBe(digest);
    expect(statSync(HOST_BUNDLE).mtimeMs, 'unchanged bundle mtime must not change').toBe(hostMtimeFirst);
    expect(listTree(HOST_DIR).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(existsSync(HOST_LOCK)).toBe(false);
    expect(sha256(readFileSync(CLIENT_BUNDLE))).toBe(clientShaBefore);
    expect(clientShaBefore).toBe(clientShaBeforeHostRebuild);
  });

  it('two parallel builders (Promise.all of two execFile) both exit 0, keep the same sha256/mtime and leave no *.tmp/lock', async () => {
    const before = hashHostDir();
    const firstSha = sha256(hostBundle);
    const mtime = statSync(HOST_BUNDLE).mtimeMs;

    const [left, right] = await Promise.all([runHostBuildAsync(), runHostBuildAsync()]);
    for (const [label, result] of [
      ['left', left],
      ['right', right],
    ] as const) {
      expect(result.status, `${label}: ${result.stderr || result.stdout}`).toBe(0);
      expect(result.stderr, `${label}: stderr`).toBe('');
      expect(parseSummary(result.stdout), `${label}: summary`).toEqual(hostSummary);
    }
    expect(parseSummary(left.stdout)).toEqual(parseSummary(right.stdout));
    expect(sha256(readFileSync(HOST_BUNDLE))).toBe(firstSha);
    const after = hashHostDir();
    expect([...after.keys()]).toEqual([...before.keys()]);
    for (const [rel, digest] of before) expect(after.get(rel), `${rel} sha256`).toBe(digest);
    expect(statSync(HOST_BUNDLE).mtimeMs, 'bundle mtime must not change').toBe(mtime);
    expect(listTree(HOST_DIR).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(existsSync(HOST_LOCK)).toBe(false);
  });

  it('index.js keeps the dev-mode markers and the packaged branch marker (dist/host/index.js); the checkout entry still loads in dev mode', () => {
    const entry = readFileSync(ENTRY_FILE, 'utf8');
    for (const token of [
      'registerHooks',
      '@prs/core',
      '@prs/runtime',
      './src/index.ts',
      "createRequire(join(state.coreSrcRoot, 'engine', 'index.ts'))('playwright')",
      '/* T3.6b-warmup:start */',
      '/* T3.6b-warmup:end */',
      '/* T3.6b-packaged-warmup:start */',
      '/* T3.6b-packaged-warmup:end */',
      "createRequire(import.meta.url)('playwright')",
      'isTrustedParent(parent)',
      'isPluginParent(parent)',
      "import('./dist/host/index.js')",
      'dist/host/index.js',
      'pnpm run build:plugin',
      'tarball',
      'export const PACKAGE_NAME',
      'export const inject',
      'export const Config',
      'export const apply',
    ]) {
      expect(entry, `index.js contains ${token}`).toContain(token);
    }

    // Dev mode from the checkout (core/runtime sources exist): the real entry loads.
    const script = "const m = await import(process.argv[1]); console.log('DEV_REPORT ' + JSON.stringify({ keys: Object.keys(m).sort(), name: m.PACKAGE_NAME, inject: m.inject }));";
    const devRun = runNode(['--input-type=module', '-e', script, pathToFileURL(ENTRY_FILE).href], REPO_ROOT, 60_000);
    expect(devRun.status, devRun.stderr).toBe(0);
    const line = devRun.stdout.split(/\r?\n/).find((item) => item.startsWith('DEV_REPORT '));
    expect(line).toBeDefined();
    const devReport = JSON.parse((line ?? '').slice('DEV_REPORT '.length)) as { keys: string[]; name: string; inject: string[] };
    expect(devReport.keys).toEqual(['Config', 'PACKAGE_NAME', 'apply', 'inject']);
    expect(devReport.name).toBe('@madteacher/dsh-presentation-studio');
    expect(devReport.inject).toEqual(['tools', 'agents', 'systemPrompt', 'commands']);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Package metadata, icon, DETAIL, licenses, README, setup-browser          */
/* -------------------------------------------------------------------------- */

describe('package metadata and documents (T7.1)', () => {
  it('locale/en.json and locale/ru.json contain only meta.{title,description,detail}: short localized card descriptions and existing DETAIL documents', () => {
    const en = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'locale', 'en.json'), 'utf8')) as { meta?: { title?: string; description?: string; detail?: string } };
    const ru = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'locale', 'ru.json'), 'utf8')) as { meta?: { title?: string; description?: string; detail?: string } };
    for (const [label, parsed] of [
      ['en', en],
      ['ru', ru],
    ] as const) {
      expect(Object.keys(parsed), `${label}: locale files contain only meta`).toEqual(['meta']);
      expect(Object.keys(parsed.meta ?? {}).sort(), `${label}: meta keys`).toEqual(['description', 'detail', 'title']);
      expect(parsed.meta?.title, `${label}: title`).toBe('Presentation Studio');
    }
    const enMeta = en.meta;
    const ruMeta = ru.meta;
    /*
     * T7.4: the plugin card description is a short abstract (2–3 sentences,
     * ≤ 400 characters): what it is, where to find it, what it needs. The long
     * story (decksRoot, tools, limitations, what changes when disabled) stays
     * in the DETAIL page (docs/DETAIL*.md) — it is not repeated on the card.
     */
    const MAX_DESCRIPTION_CHARS = 400;
    for (const [label, text] of [
      ['en', enMeta?.description ?? ''],
      ['ru', ruMeta?.description ?? ''],
    ] as const) {
      expect(text.length, `${label}: description is not empty`).toBeGreaterThan(160);
      expect(text.length, `${label}: description ≤ ${MAX_DESCRIPTION_CHARS} chars`).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
      const sentences = text.split(/(?<=[.!?])\s+/).filter((part) => part.trim() !== '');
      expect(sentences.length, `${label}: 2–3 sentences`).toBeGreaterThanOrEqual(2);
      expect(sentences.length, `${label}: 2–3 sentences`).toBeLessThanOrEqual(3);
      expect(sentences.every((sentence) => /[.!?]$/.test(sentence.trim())), `${label}: every sentence ends with . ! or ?`).toBe(true);
      expect(text, `${label}: one plain paragraph (no line breaks)`).not.toMatch(/[\r\n]/);
      expect(text, `${label}: no markdown headings or bullets`).not.toMatch(/(^|\s)(#{1,6}\s|[-*]\s)/);
    }
    expect(enMeta?.description).not.toBe(ruMeta?.description);
    expect(enMeta?.description ?? '').not.toMatch(/[А-Яа-яЁё]/);
    expect(ruMeta?.description ?? '').toMatch(/[А-Яа-яЁё]/);
    for (const placeholder of ['TODO', 'TBD', 'lorem ipsum', 'шаблон', '<title>', '{{']) {
      expect(enMeta?.description ?? '', `en description has no placeholder ${placeholder}`).not.toContain(placeholder);
      expect(ruMeta?.description ?? '', `ru description has no placeholder ${placeholder}`).not.toContain(placeholder);
    }

    // What / where / what it needs: name, the sidebar page, the agent tools, Chromium and git.
    for (const token of ['Presentation Studio', 'Presentations', 'DSH sidebar', '18 agent tools', 'Chromium', 'setup-browser', 'git']) {
      expect(enMeta?.description ?? '', `en description mentions ${token}`).toContain(token);
    }
    for (const token of ['Presentation Studio', 'Презентации', 'сайдбаре DSH', '18 инструментов', 'Chromium', 'setup-browser', 'git']) {
      expect(ruMeta?.description ?? '', `ru description mentions ${token}`).toContain(token);
    }
    // The card stays short: the requirements/limitations manual lives in DETAIL, not here.
    for (const detailed of ['decksRoot', 'allowErrors', 'setup-browser.mjs', 'CodeMirror', 'Limitations', 'Ограничения', 'turned off', 'выключении']) {
      expect(enMeta?.description ?? '', `en description leaves ${detailed} to DETAIL`).not.toContain(detailed);
      expect(ruMeta?.description ?? '', `ru description leaves ${detailed} to DETAIL`).not.toContain(detailed);
    }

    expect(enMeta?.detail).toBe('docs/DETAIL.md');
    expect(ruMeta?.detail).toBe('docs/DETAIL.ru.md');
    for (const detail of [enMeta?.detail, ruMeta?.detail]) {
      expect(detail).toBeDefined();
      expect(detail?.startsWith('/')).toBe(false);
      expect(detail?.includes('..')).toBe(false);
      expect(detail).toMatch(/\.md$/);
      const file = join(PLUGIN_ROOT, ...(detail ?? '').split('/'));
      expect(existsSync(file), `${detail} exists`).toBe(true);
      const size = statSync(file).size;
      expect(size).toBeGreaterThan(100);
      expect(size).toBeLessThan(1024 * 1024);
    }
  });

  it('docs/DETAIL*.md are short illustrated documents: intro + 3 real 1440×900 screenshots beside them, ≤ 400 KiB total, localized alt text', () => {
    const imageDir = join(PLUGIN_ROOT, 'docs', 'img');
    const images = readdirSync(imageDir).sort();
    expect(images).toEqual(['canvas-editing.png', 'history.png', 'page-deck.png']);
    let totalImageBytes = 0;
    for (const name of images) {
      const bytes = readFileSync(join(imageDir, name));
      totalImageBytes += bytes.length;
      // PNG signature + IHDR dimensions.
      expect(bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), `${name} PNG signature`).toBe(true);
      expect(bytes.toString('latin1', 12, 16)).toBe('IHDR');
      expect(bytes.readUInt32BE(16), `${name} width`).toBe(1440);
      expect(bytes.readUInt32BE(20), `${name} height`).toBe(900);
      expect(bytes.length).toBeLessThan(5 * 1024 * 1024);
    }
    expect(totalImageBytes).toBeLessThanOrEqual(400 * 1024);

    for (const [file, label] of [
      ['DETAIL.md', 'en'],
      ['DETAIL.ru.md', 'ru'],
    ] as const) {
      const text = readFileSync(join(PLUGIN_ROOT, 'docs', file), 'utf8');
      expect(text.length).toBeGreaterThan(200);
      expect(text.length).toBeLessThan(1024 * 1024);
      expect(text.split(/\r?\n/)[0]).toBe(label === 'en' ? '# Presentation Studio in DSH' : '# Presentation Studio в DSH');
      const refs = [...text.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)].map((match) => ({ alt: match[1] ?? '', target: match[2] ?? '' }));
      expect(refs, `${file}: 2–3 screenshots`).toHaveLength(3);
      const targets = refs.map((ref) => ref.target);
      expect(targets).toEqual(['img/page-deck.png', 'img/canvas-editing.png', 'img/history.png']);
      for (const ref of refs) {
        expect(ref.alt.length, `${file}: alt for ${ref.target}`).toBeGreaterThan(10);
        expect(ref.target.startsWith('img/'), `${file}: relative image path`).toBe(true);
        expect(ref.target.includes('..'), `${file}: stays inside docs`).toBe(false);
        expect(existsSync(join(PLUGIN_ROOT, 'docs', ...ref.target.split('/'))), `${file}: ${ref.target} exists`).toBe(true);
      }
      if (label === 'en') {
        expect(refs.map((ref) => ref.alt).join(' ')).not.toMatch(/[А-Яа-яЁё]/);
      } else {
        expect(refs.map((ref) => ref.alt).join(' ')).toMatch(/[А-Яа-яЁё]/);
      }
      // No external or parent-relative image/resource links.
      expect(text).not.toMatch(/!\[[^\]]*\]\((?:https?:|\.\.\/|\/)/);
      // Short intro before the first screenshot (1–2 sentences, not a long manual).
      const intro = text.split('![', 1)[0] ?? '';
      expect(intro.replace(/^#.*$/gm, '').trim().length).toBeGreaterThan(80);
      expect(intro.replace(/^#.*$/gm, '').trim().length).toBeLessThan(900);
    }
  });

  it('icon.svg is an original 36×36 vector icon (screen + rising chart), no text/style/script/image/foreignObject, no background tile, ≤ 256 KiB', () => {
    const iconPath = join(PLUGIN_ROOT, 'icon.svg');
    const bytes = readFileSync(iconPath);
    expect(bytes.length).toBeGreaterThan(150);
    expect(bytes.length).toBeLessThanOrEqual(256 * 1024);
    const svg = bytes.toString('utf8');
    expect(svg).toMatch(/^<svg\b[^>]*\bwidth="36"[^>]*\bheight="36"[^>]*\bviewBox="0 0 36 36"/);
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toMatch(/<\/svg>\s*$/);
    for (const forbidden of [/<text\b/i, /<style\b/i, /<script\b/i, /<image\b/i, /<foreignObject\b/i, /\son[a-z]+\s*=/i, /javascript:/i, /<use\b/i, /data:/i, /\bhref\s*=/i]) {
      expect(svg, `icon.svg must not match ${String(forbidden)}`).not.toMatch(forbidden);
    }
    // The xmlns namespace is the only http occurrence.
    expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', '')).not.toMatch(/https?:\/\//i);
    // No full-canvas background/tile: the screen rect is inset and stroke-only.
    const rect = /<rect\b([^>]*)\/?>/.exec(svg);
    expect(rect, 'icon has the presentation-screen rect').not.toBeNull();
    const attrs = rect?.[1] ?? '';
    const attr = (name: string): number => Number(new RegExp(`\\b${name}="([\\d.]+)"`).exec(attrs)?.[1] ?? Number.NaN);
    expect(attr('x')).toBeGreaterThan(1);
    expect(attr('y')).toBeGreaterThan(1);
    expect(attr('x') + attr('width')).toBeLessThan(35);
    expect(attr('y') + attr('height')).toBeLessThan(35);
    expect(attrs).toContain('fill="none"');
    expect(attrs).toContain('stroke="#2f6fed"');
    // Dominant subject: rounded presentation screen in the restrained blue + a rising chart stroke + a neutral stand.
    expect(svg).toContain('#2f6fed');
    expect(svg).toMatch(/<path\b[^>]*\bd="M9\.4 19\.4l4\.4-4 4\.2 1\.5 6\.2-6"/);
    expect(svg).toMatch(/stroke="#64748b"/);
    expect(svg).not.toContain('<linearGradient');
    expect(svg).not.toContain('filter=');
    // The export `./icon` resolves to this very file (manifest-level check lives in plugin-build.test.ts).
    const manifest = JSON.parse(readFileSync(PACKAGE_FILE, 'utf8')) as PackageManifest;
    expect(manifest.exports?.['./icon']).toBe('./icon.svg');
  });

  it('LICENSE is MIT; THIRD-PARTY-NOTICES covers the 12 runtime deps, the 102-package prod closure and full MIT texts of all 20 client-bundled packages; the generator is in sync', () => {
    const license = readFileSync(join(PLUGIN_ROOT, 'LICENSE'), 'utf8');
    expect(license).toContain('MIT License');
    expect(license).toContain('Copyright (c) 2026 Presentation Studio contributors');
    expect(license).toContain('Permission is hereby granted, free of charge');
    expect(license).toContain('THE SOFTWARE IS PROVIDED "AS IS"');

    const notices = readFileSync(join(PLUGIN_ROOT, 'THIRD-PARTY-NOTICES.md'), 'utf8');
    expect(notices.length).toBeLessThan(1024 * 1024);
    const section1 = notices.split('## 1. Direct runtime dependencies')[1]?.split('## 2. ')[0] ?? '';
    const section2 = notices.split('## 2. Transitive production dependency closure')[1]?.split('## 3. ')[0] ?? '';
    const section3 = notices.split('## 3. Packages embedded into `dist/client.js`')[1]?.split('## 4. ')[0] ?? '';

    // (a) direct runtime table: 12 rows with name, exact version, SPDX license and a role.
    const directRows = section1.split(/\r?\n/).filter((line) => /^\| [^|]+ \| \d+\.\d+\.\d+ \| [A-Za-z0-9.-]+ \| .+ \|$/.test(line));
    expect(directRows).toHaveLength(12);
    for (const [name, entry] of Object.entries(RUNTIME_DEPENDENCIES)) {
      const row = directRows.find((line) => line.startsWith(`| ${name} | `));
      expect(row, `direct table row for ${name}`).toBeDefined();
      expect(row, `${name} version`).toContain(`| ${entry.version} |`);
      expect(row, `${name} license`).toContain(`| ${entry.license} |`);
    }

    // (b) transitive production closure: 102 packages (12 direct + 90 transitive), licenses from pnpm.
    const closureRows = section2.split(/\r?\n/).filter((line) => /^\| [^|]+ \| \d+\.\d+\.\d+ \| [A-Za-z0-9.-]+ \|$/.test(line));
    expect(closureRows).toHaveLength(102);
    for (const name of ['playwright-core', '@shikijs/core', '@mermaid-js/core', 'yauzl', 'xmlchars', 'word-extractor', 'reveal.js', '@mozilla/readability']) {
      expect(section2, `prod closure mentions ${name}`).toContain(`| ${name} |`);
    }
    expect(section2).not.toContain('UNKNOWN');

    // (c) every package bundled into dist/client.js: heading + full MIT text with its copyright line.
    const headings = [...section3.matchAll(/^### 3\.\d+\. (\S+)@(\d+\.\d+\.\d+) — MIT$/gm)].map((match) => match[1] ?? '');
    expect(headings.sort()).toEqual([...CLIENT_BUNDLED_PACKAGES].sort());
    const clientBlocks = section3.split(/^### 3\.\d+\. /m).slice(1);
    expect(clientBlocks).toHaveLength(CLIENT_BUNDLED_PACKAGES.length);
    for (const block of clientBlocks) {
      expect(block).toContain('Permission is hereby granted, free of charge');
      expect(block).toContain('THE SOFTWARE IS PROVIDED "AS IS"');
      expect(block).toMatch(/Copyright \(C\) \d{4}/);
      expect(block).toMatch(/```text\n[\s\S]*\n```/);
    }
    for (const name of ['@codemirror/autocomplete', '@codemirror/streamparser', '@marijn/find-cluster-break', '@lezer/common', '@lezer/css', '@lezer/html', '@lezer/javascript', '@lezer/lr', 'crelt', 'style-mod', 'w3c-keyname']) {
      expect(headings, `client-bundled ${name} listed`).toContain(name);
    }

    // (d) host bundle note + fonts.
    expect(notices).toContain('contains **only the project\'s own code**');
    expect(notices).toContain('OFL-1.1');
    expect(notices).toContain('KaTeX');

    // The generator is deterministic and the committed file is current (offline).
    const check = runNode([NOTICES_SCRIPT, '--check']);
    expect(check.status, check.stderr || check.stdout).toBe(0);
    expect(check.stdout).toContain('in sync');
  });

  it('every package of the 102-package production closure is covered by an installed license file or by an embedded full license text; saxes@5.0.1 (ISC) ships none and its complete text is embedded', async () => {
    const notices = readFileSync(join(PLUGIN_ROOT, 'THIRD-PARTY-NOTICES.md'), 'utf8');
    const section2 = notices.split('## 2. Transitive production dependency closure')[1]?.split('## 3. ')[0] ?? '';
    const rows = section2.split(/\r?\n/).filter((line) => /^\| [^|]+ \| \d+\.\d+\.\d+ \| [A-Za-z0-9.-]+ \|$/.test(line));
    expect(rows).toHaveLength(102);
    const notes21 = section2.split('### 2.1. Closure packages that ship no license file')[1] ?? '';
    expect(notes21, 'section 2.1 with the embedded license texts').not.toBe('');

    // The explicit embedded-text deposit the generator uses (scripts/embedded-licenses.mjs).
    const embeddedModule = (await import(pathToFileURL(join(PLUGIN_ROOT, 'scripts', 'embedded-licenses.mjs')).href)) as {
      EMBEDDED_LICENSE_TEXTS: Record<string, { license: string; author: string; copyright: string; source: string; note: string; text: string }>;
    };
    const embedded = embeddedModule.EMBEDDED_LICENSE_TEXTS;
    expect(Object.keys(embedded)).toEqual(['saxes@5.0.1']);

    const installedDirs = readInstalledPackageDirs();
    const withoutLicenseFile: string[] = [];
    for (const row of rows) {
      const [, name = '', version = '', license = ''] = row.split('|').map((cell) => cell.trim());
      const id = `${name}@${version}`;
      const dirs = (installedDirs.get(id) ?? []).filter((dir) => existsSync(dir));
      expect(dirs.length, `installed package directory for closure package ${id}`).toBeGreaterThan(0);
      const licenseFiles = dirs.flatMap((dir) =>
        readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && /^(?:licen[cs]e|copying|copyright)(?:[._-].*)?$/i.test(entry.name))
          .map((entry) => entry.name),
      );
      if (licenseFiles.length > 0) {
        expect(embedded[id], `${id} ships a license file and must not rely on an embedded text`).toBeUndefined();
        continue;
      }
      withoutLicenseFile.push(id);
      const entry = embedded[id];
      expect(entry, `embedded license text for closure package ${id} (no license file in ${dirs.join(', ')})`).toBeDefined();
      expect(entry?.license, `${id} embedded license identifier matches pnpm`).toBe(license);
      expect(entry?.text.length ?? 0, `${id} embedded text is the complete license, not a stub`).toBeGreaterThan(1000);
      expect(entry?.author ?? '', `${id} author attribution`).not.toBe('');
      expect(entry?.source ?? '', `${id} upstream source`).toMatch(/^https:\/\//);
      // The complete text is reproduced verbatim in §2.1 of the notices — not promised in a missing LICENSE file.
      const index = withoutLicenseFile.indexOf(id) + 1;
      expect(notes21).toContain(`#### 2.1.${index}. ${id} — ${license}`);
      expect(notes21, `${id} complete embedded text in THIRD-PARTY-NOTICES.md §2.1`).toContain('```text\n' + (entry?.text ?? '') + '\n```');
    }

    // Current closure (102 packages, 12 direct + 90 transitive): exactly one package ships no license file —
    // saxes@5.0.1, a transitive dependency of word-extractor@1.0.4.
    expect(withoutLicenseFile).toEqual(['saxes@5.0.1']);
    // Precise wording: the old blanket claim "full text is in each package's LICENSE" was false for saxes.
    expect(section2).not.toContain('the full license text of each package is shipped in its own `LICENSE` file');
    expect(section2).toContain('101 of the 102 packages ship a license file');
    expect(section2).toContain('ships no license file; its complete license text is reproduced verbatim in section 2.1');
    expect(notices).toContain('**1 closure package ships no license file** (`saxes@5.0.1`)');

    // saxes@5.0.1: ISC, author/copyright Louis-Dominique Dubeau, full ISC text + inherited sax ISC + Mathias Bynens MIT.
    const saxes = embedded['saxes@5.0.1'];
    expect(saxes?.license).toBe('ISC');
    expect(saxes?.author).toContain('Louis-Dominique Dubeau');
    expect(saxes?.copyright).toContain('Louis-Dominique Dubeau');
    expect(saxes?.source).toBe('https://github.com/lddubeau/saxes/blob/v5.0.1/LICENSE');
    const saxesBlock = notes21.split('#### 2.1.1. ')[1] ?? '';
    expect(saxesBlock).toContain('Author / copyright: Louis-Dominique Dubeau');
    expect(saxesBlock).toContain('Copyright (c) Contributors');
    expect(saxesBlock).toContain('Copyright (c) Isaac Z. Schlueter and Contributors');
    expect(saxesBlock).toContain('Permission to use, copy, modify, and/or distribute this software');
    expect(saxesBlock).toContain('THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES');
    expect(saxesBlock).toContain('Copyright Mathias Bynens');
    expect(saxesBlock).toContain('Permission is hereby granted, free of charge');
  });

  it('README documents install (tarball / Add plugin / install_bundle), Chromium setup, dev vs packaged modes, build/pack, licenses and update/rollback', () => {
    const readme = readFileSync(join(PLUGIN_ROOT, 'README.md'), 'utf8');
    for (const token of [
      'Add plugin',
      'install_bundle',
      'madteacher-dsh-presentation-studio-0.1.0.tgz',
      'build/pack',
      'setup-browser.mjs',
      'ELECTRON_RUN_AS_NODE',
      'chromium-1260',
      'Установка',
      'Chromium',
      'dev / link',
      'packaged',
      'dist/host/index.js',
      '?v=',
      'build:host',
      'build:plugin',
      'pack:plugin',
      'THIRD-PARTY-NOTICES.md',
      '"license": "MIT"',
      'Обновление, откат и апгрейд DSH',
      'Ограничения',
      'T3.6b',
      'T5.1',
      'Версионирование деки',
    ]) {
      expect(readme, `README mentions ${token}`).toContain(token);
    }
    expect(readme).not.toContain('T7.1 должен собрать/упаковать');
  });

  it('setup-browser.mjs is an idempotent no-op when the pinned Chromium is already installed and prints executablePath + exists: true', () => {
    const result = runNode([SETUP_BROWSER_SCRIPT], REPO_ROOT, 120_000);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Chromium: ');
    expect(result.stdout).toContain('exists: true');
    expect(result.stdout).toContain('no-op');
    expect(result.stdout.toLowerCase()).toContain('chromium');
    // The root and package scripts point at the same canonical setup script.
    const rootPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as PackageManifest;
    expect(rootPkg.scripts?.['setup:browser']).toBe('node packages/plugin-dsh/scripts/setup-browser.mjs');
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Tarball via pnpm pack                                                    */
/* -------------------------------------------------------------------------- */

describe('release tarball (pnpm pack)', () => {
  it('packs exactly the files allowed by package.json.files: bundle + 20 host assets + client + metadata/docs/scripts/src; no editor.bundle/stamps/lock/tmp/node_modules', () => {
    expect(packResult.status, packResult.stderr || packResult.stdout).toBe(0);
    expect(existsSync(tgzPath), `tarball ${tgzPath}`).toBe(true);
    expect(tarballEntries.length).toBeGreaterThan(50);

    const expected = new Set<string>([
      'package.json',
      'index.js',
      'index.d.ts',
      'cordis.patch.yml',
      'icon.svg',
      'README.md',
      'LICENSE',
      'THIRD-PARTY-NOTICES.md',
      'dist/client.js',
    ]);
    for (const dir of ['src', 'scripts', 'docs']) {
      for (const rel of walkSource(join(PLUGIN_ROOT, dir))) expected.add(dir + '/' + rel);
    }
    for (const name of readdirSync(join(PLUGIN_ROOT, 'locale')).filter((item) => item.endsWith('.json'))) expected.add('locale/' + name);
    for (const rel of walkSource(HOST_DIR)) expected.add('dist/host/' + rel);

    const actualPaths = tarballEntries.map((entry) => entry.path);
    for (const path of actualPaths) expect(path.startsWith('package/'), `tar entry ${path} lives under package/`).toBe(true);
    const actual = new Set(actualPaths.map((path) => path.replace(/^package\//, '')));
    // Exact composition: nothing missing, nothing extra.
    expect([...actual].sort()).toEqual([...expected].sort());
    // One entry per expected file; the exact number follows the source tree
    // (96 on T7.1: 41 package/dist/docs/locale/scripts files + 55 `src/**` files).
    expect(tarballEntries).toHaveLength(expected.size);
    expect(expected.size).toBeGreaterThanOrEqual(95);
    expect([...actual].filter((path) => path.startsWith('dist/host/'))).toHaveLength(21);
    expect([...actual].filter((path) => path.startsWith('docs/img/'))).toEqual(['docs/img/canvas-editing.png', 'docs/img/history.png', 'docs/img/page-deck.png']);
    expect([...actual].filter((path) => path.startsWith('locale/'))).toEqual(['locale/en.json', 'locale/ru.json']);
    expect(actual.has('src/host/index.ts')).toBe(true);
    expect(actual.has('src/host/tools/skill.generated.ts')).toBe(true);
    expect(actual.has('src/client/editor/index.js')).toBe(true);
    expect(actual.has('scripts/build-host.mjs')).toBe(true);
    expect(actual.has('scripts/build-client.mjs')).toBe(true);
    expect(actual.has('scripts/setup-browser.mjs')).toBe(true);
    expect(actual.has('scripts/third-party-notices.mjs')).toBe(true);

    for (const forbidden of [
      'dist/editor.bundle.js',
      'dist/.build-client.stamp.json',
      'dist/.build-client.lock',
      'dist/.build-host.lock',
      'generated/prompt.md',
      'generated/guides.json',
      'node_modules',
    ]) {
      expect([...actual].some((path) => path === forbidden || path.startsWith(forbidden + '/')), `tarball must not contain ${forbidden}`).toBe(false);
    }
    expect(actualPaths.filter((path) => path.endsWith('.tmp'))).toEqual([]);
    expect(actualPaths.filter((path) => path.endsWith('.tsbuild') || path.includes('.tsbuild/'))).toEqual([]);

    // The tarball carries the very artifacts that were just built (not stale copies).
    const byPath = new Map(tarballEntries.map((entry) => [entry.path, entry.data]));
    expect(byPath.get('package/dist/client.js')?.equals(readFileSync(CLIENT_BUNDLE))).toBe(true);
    expect(byPath.get('package/dist/host/index.js')?.equals(readFileSync(HOST_BUNDLE))).toBe(true);
    for (const rel of walkSource(HOST_DIR)) {
      expect(byPath.get(`package/dist/host/${rel}`)?.equals(readFileSync(join(HOST_DIR, ...rel.split('/')))), `tarball dist/host/${rel}`).toBe(true);
    }
    for (const rel of ['docs/img/page-deck.png', 'docs/img/canvas-editing.png', 'docs/img/history.png']) {
      expect(byPath.get('package/' + rel)?.equals(readFileSync(join(PLUGIN_ROOT, ...rel.split('/')))), rel).toBe(true);
    }
    expect(tgzPath.endsWith('madteacher-dsh-presentation-studio-0.1.0.tgz')).toBe(true);
    expect(statSync(tgzPath).size).toBeGreaterThan(500 * 1024);
  });

  it('packaged package.json: version 0.1.0, private/MIT, 12 exact runtime dependencies without @prs/* or workspace:, devDependencies only with workspace versions rewritten by pnpm pack', () => {
    expect(packagedManifest, 'package/package.json is in the tarball').not.toBeNull();
    const pkg = packagedManifest;
    if (pkg === null) return;
    expect(pkg.name).toBe('@madteacher/dsh-presentation-studio');
    expect(pkg.version).toBe('0.1.0');
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe('MIT');
    expect(pkg.type).toBe('module');
    expect(pkg.dsh?.manifestVersion).toBe(1);
    expect(pkg.engines?.dsh).toBe('^0.4.0-rc.1');

    const expectedDeps: Record<string, string> = {};
    for (const [name, entry] of Object.entries(RUNTIME_DEPENDENCIES)) expectedDeps[name] = entry.version;
    expect(pkg.dependencies).toEqual(expectedDeps);
    expect(Object.keys(pkg.dependencies ?? {})).toHaveLength(12);
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      expect(name.startsWith('@prs/'), `packaged dependencies.${name}`).toBe(false);
      expect(name.startsWith('@deepseek-ai/'), `packaged dependencies.${name}`).toBe(false);
      expect(String(pkg.dependencies?.[name]).includes('workspace:'), `packaged dependencies.${name}`).toBe(false);
    }

    // Source manifest: `@prs/core`/`@prs/runtime` are workspace:* devDependencies.
    const source = JSON.parse(readFileSync(PACKAGE_FILE, 'utf8')) as PackageManifest;
    expect(source.devDependencies?.['@prs/core']).toBe('workspace:*');
    expect(source.devDependencies?.['@prs/runtime']).toBe('workspace:*');
    // pnpm 12.31.0 rewrites `workspace:*` to the actual workspace version in EVERY
    // packaged dependency section, devDependencies included (empirically verified:
    // the tarball manifest carries 0.1.0). Those entries are never installed for a
    // dependency (`pnpm add <tgz>` installs only `dependencies`), so the key
    // contract is intact: no `@prs/*` / `workspace:` in `dependencies`.
    expect(pkg.devDependencies?.['@prs/core']).toBe('0.1.0');
    expect(pkg.devDependencies?.['@prs/runtime']).toBe('0.1.0');
    const raw = JSON.stringify(pkg);
    expect(raw).not.toContain('workspace:');
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('@prs/core');
    expect(Object.keys(pkg.dependencies ?? {})).not.toContain('@prs/runtime');

    // Build-only / client-bundled packages stay devDependencies in the tarball.
    for (const name of ['esbuild', '@codemirror/view', '@codemirror/state', '@lezer/highlight']) {
      expect(pkg.devDependencies?.[name], `${name} is a devDependency`).toBeDefined();
    }
    for (const name of ['react', 'react-dom', '@codemirror/lint']) {
      expect(pkg.dependencies?.[name], `${name} is not a dependency`).toBeUndefined();
      expect(pkg.devDependencies?.[name], `${name} is not a devDependency`).toBeUndefined();
    }
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) {
      expect(pkg.scripts?.[hook], `packaged manifest has no ${hook} hook`).toBeUndefined();
    }

    expect(pkg.exports?.['.']).toBe('./index.js');
    expect(pkg.exports?.['./client']).toBe('./dist/client.js');
    expect(pkg.exports?.['./icon']).toBe('./icon.svg');
    expect(pkg.exports?.['./locale/*.json']).toBe('./locale/*.json');
    for (const entry of ['index.js', 'index.d.ts', 'cordis.patch.yml', 'dist/client.js', 'dist/host', 'locale/*.json', 'docs', 'icon.svg', 'scripts', 'src', 'README.md', 'LICENSE', 'THIRD-PARTY-NOTICES.md']) {
      expect(pkg.files, `packaged files contains ${entry}`).toContain(entry);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Isolated consumer: install, packaged import, apply + tools + Chromium     */
/* -------------------------------------------------------------------------- */

describe('isolated consumer without checkout (tarball + pnpm add, hoisted linker like the profile)', () => {
  it('installs into a temp consumer (offline when metadata is cached, online fallback on a clean runner): node_modules/@madteacher/dsh-presentation-studio is a REAL directory with no workspace sources next to it; all 12 runtime dependencies are installed', () => {
    expect(addResult.status, `pnpm add failed:\n${addResult.stderr}\n${addResult.stdout}`).toBe(0);
    expect(existsSync(installedDir), 'installed package directory').toBe(true);
    const stat = lstatSync(installedDir);
    expect(stat.isSymbolicLink(), '@madteacher/dsh-presentation-studio must not be a symlink/junction').toBe(false);
    expect(stat.isDirectory(), '@madteacher/dsh-presentation-studio is a real directory').toBe(true);
    expect(realpathSync(installedDir).toLowerCase()).toBe(installedDir.toLowerCase());

    // Installed files: packaged branch present, workspace sources absent.
    for (const rel of ['index.js', 'index.d.ts', 'package.json', 'cordis.patch.yml', 'icon.svg', 'dist/client.js', 'dist/host/index.js', 'dist/host/theme/base.css', 'dist/host/runtime.template.js', 'locale/en.json', 'locale/ru.json', 'docs/DETAIL.md', 'THIRD-PARTY-NOTICES.md', 'LICENSE', 'README.md', 'scripts/setup-browser.mjs']) {
      expect(existsSync(join(installedDir, ...rel.split('/'))), `installed ${rel}`).toBe(true);
    }
    expect(existsSync(join(installedDir, 'src', 'index.ts'))).toBe(true);
    // No checkout siblings: `node_modules/@prs/core`, `@prs/runtime`, or any `core/src` next to the package.
    expect(existsSync(join(installedDir, '..', 'core'))).toBe(false);
    expect(existsSync(join(installedDir, '..', 'runtime'))).toBe(false);
    expect(existsSync(join(installedDir, '..', 'core', 'src', 'index.ts'))).toBe(false);
    expect(existsSync(join(installedDir, '..', '..', 'packages', 'core'))).toBe(false);
    expect(existsSync(join(consumerDir, 'packages'))).toBe(false);
    expect(existsSync(join(installedDir, 'dist', 'editor.bundle.js'))).toBe(false);
    expect(existsSync(join(installedDir, 'generated'))).toBe(false);

    const installedManifest = JSON.parse(readFileSync(join(installedDir, 'package.json'), 'utf8')) as PackageManifest;
    expect(installedManifest.version).toBe('0.1.0');
    expect(installedManifest.dependencies).toEqual(packagedManifest?.dependencies);

    // All 12 runtime dependencies resolved from the consumer's hoisted node_modules.
    for (const name of Object.keys(RUNTIME_DEPENDENCIES)) {
      expect(existsSync(join(consumerDir, 'node_modules', ...name.split('/'), 'package.json')), `consumer node_modules/${name}`).toBe(true);
    }
    expect(existsSync(join(consumerDir, 'node_modules', 'playwright', 'package.json'))).toBe(true);

    // The consumer's manifest records the tarball install and the profile-like linker config.
    const consumerManifest = JSON.parse(readFileSync(join(consumerDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    const spec = consumerManifest.dependencies?.['@madteacher/dsh-presentation-studio'] ?? '';
    expect(spec, 'consumer dependency spec').toMatch(/madteacher-dsh-presentation-studio-0\.1\.0\.tgz/);
    expect(readFileSync(join(consumerDir, 'pnpm-workspace.yaml'), 'utf8')).toContain('nodeLinker: hoisted');
    expect(readFileSync(join(consumerDir, 'pnpm-workspace.yaml'), 'utf8')).toContain('autoInstallPeers: false');
  });

  it('isolated packaged smoke (child node, cwd = consumer): packaged branch import, exports, apply → 18 tools/18 commands/1 section, lint_run, export_run HTML (generator 0.1.0, checks.ok), slide_render PNG 768×432', () => {
    expect(smokeRun.status, `node smoke failed (exit ${String(smokeRun.status)}):\n${smokeRun.stderr}\n${smokeRun.stdout}`).toBe(0);
    expect(smokeReport, `smoke report (stderr: ${smokeRun.stderr})`).not.toBeNull();
    const report = smokeReport;
    if (report === null) return;

    // Packaged mode evidence: the child ran from the temp consumer, resolved the
    // installed package, and there are no core/runtime sources next to it.
    expect(report.cwd.toLowerCase()).toBe(consumerDir.toLowerCase());
    expect(report.electron ?? null).toBeNull();
    expect(report.ok, `smoke errors: ${report.errors.join('; ')}`).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.exports).toEqual(['Config', 'PACKAGE_NAME', 'apply', 'inject']);
    expect(report.packageName).toBe('@madteacher/dsh-presentation-studio');
    expect(report.inject).toEqual(['tools', 'agents', 'systemPrompt', 'commands']);

    // Package exports resolve inside the installed tarball (icon, locales, client, main).
    const installedPrefix = (installedDir + '\\').toLowerCase();
    for (const [key, value] of Object.entries(report.resolved)) {
      expect(value.toLowerCase().startsWith(installedPrefix), `resolved ${key}: ${value}`).toBe(true);
      expect(existsSync(value), `resolved ${key} exists: ${value}`).toBe(true);
    }
    expect(report.resolved.entry.toLowerCase()).toBe(join(installedDir, 'index.js').toLowerCase());
    expect(report.resolved.icon.toLowerCase()).toBe(join(installedDir, 'icon.svg').toLowerCase());
    expect(report.resolved.client.toLowerCase()).toBe(join(installedDir, 'dist', 'client.js').toLowerCase());

    // apply(fakeCtx, {decksRoot, allowErrors:false, versioning:false}): registrations.
    expect(report.registered.tools).toEqual(EXPECTED_TOOLS);
    expect(report.registered.commands).toEqual(EXPECTED_COMMANDS);
    expect(report.toolCount).toBe(18);
    expect(report.commandCount).toBe(18);
    expect(report.registered.commands.filter((name) => name.startsWith('prs_') && name !== 'prs_selection_set')).toHaveLength(17);
    expect(report.registered.commands).toContain('prs_selection_set');
    expect(report.registered.sections).toHaveLength(1);
    expect(report.registered.sections[0]).toMatchObject({ name: 'presentation-studio', order: 9500 });
    expect(report.registered.sections[0]?.textLength ?? 0).toBeGreaterThan(100);
    // versioning:false → the versioning listeners (agent/inbox/claimed,
    // agent/turn-stopping) are not registered; the selection bridge still
    // registers its two busy listeners (agent/disposed, api-session/status).
    expect(report.registered.listeners).not.toContain('agent/inbox/claimed');
    expect(report.registered.listeners).not.toContain('agent/turn-stopping');
    expect(report.registered.listeners).toContain('agent/disposed');
    expect(report.registered.listeners).toContain('api-session/status');
    expect(report.agentMessages).toBe(0);
    expect(report.dispose.errors).toEqual([]);
    expect(report.dispose.disposers).toBe(report.registered.effects);

    // deck_manifest on the temp copy of fixtures/decks/basic.
    const manifest = report.manifest;
    expect(manifest.ok).toBe(true);
    expect(manifest.id).toBe('algorithms-intro');
    expect(manifest.title).toBe('Introduction to Algorithms');
    expect(manifest.generator).toBe('@prs/core 0.1.0');
    expect(manifest.slides).toHaveLength(15);
    expect(manifest.slides?.[0]).toBe('title');

    // lint_run → ok, no issues.
    expect(report.lint.ok, `lint_run: ${JSON.stringify(report.lint.error ?? report.lint)}`).toBe(true);
    expect(report.lint.issues).toEqual([]);
    expect(report.lint.summary).toEqual({ errors: 0, warnings: 0 });

    // export_run {deckId:'basic', targets:['html']} → ok:true, export/<slug>/<slug>.html, pages 15.
    const decksRoot = join(tempRoot, 'decks');
    const exported = report.export;
    expect(exported.ok, `export_run: ${JSON.stringify(exported.error ?? exported)}`).toBe(true);
    expect(exported.pages).toBe(15);
    expect(exported.paths).toHaveLength(1);
    const htmlPath = exported.paths?.[0] ?? '';
    expect(htmlPath.startsWith(join(decksRoot, 'basic', 'export') + '\\')).toBe(true);
    const slug = basename(htmlPath, '.html');
    expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(dirname(htmlPath)).toBe(join(decksRoot, 'basic', 'export', slug));
    expect(basename(htmlPath)).toBe(`${slug}.html`);
    expect(existsSync(htmlPath)).toBe(true);
    expect(statSync(htmlPath).size).toBeGreaterThan(10_000);
    const html = readFileSync(htmlPath, 'utf8');
    expect(html).toContain('reveal');
    expect(html).not.toMatch(/<script[^>]+src=["']https?:/i);
    expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);
    // export self-check `checks.ok === true` (the same checkExport that exportRun runs internally; E301 on failure).
    const checks = checkExport(dirname(htmlPath));
    expect(checks.ok, `checkExport violations: ${JSON.stringify(checks.violations)}`).toBe(true);
    expect(checks.violations).toEqual([]);
    expect(checks.checked.length).toBeGreaterThan(0);

    // deck.json (deck root and/or export) carries generator === "@prs/core 0.1.0".
    expect(report.files.deckJson.length).toBeGreaterThan(0);
    for (const entry of report.files.deckJson) {
      expect(entry.generator, `deck.json ${entry.path}`).toBe('@prs/core 0.1.0');
    }
    expect(report.files.deckJson.some((entry) => entry.path === 'basic/deck.json' || entry.path.startsWith(`basic/export/${slug}/`))).toBe(true);
    expect(report.files.html).toContain(`basic/export/${slug}/${slug}.html`);

    // slide_render {deckId:'basic', slideId:'title', width:768} → PNG 768×432.
    const render = report.render;
    expect(render.ok, `slide_render: ${JSON.stringify(render.error ?? render)}`).toBe(true);
    expect(render.pngSignature).toBe(true);
    expect(render.width).toBe(768);
    expect(render.height).toBe(432);
    expect(render.pngBytes ?? 0).toBeGreaterThan(5_000);
    const pngPath = render.pngPath ?? '';
    expect(pngPath.startsWith(join(decksRoot, 'basic', 'build', 'render') + '\\')).toBe(true);
    expect(existsSync(pngPath)).toBe(true);
    const png = readFileSync(pngPath);
    expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
    expect(png.readUInt32BE(16)).toBe(768);
    expect(png.readUInt32BE(20)).toBe(432);
    expect(report.files.png).toContain(`basic/build/render/title-768.png`);

    // Fixture read-only: the original fixtures/decks/basic tree is byte-identical before/after the smoke.
    expect(fixtureHashAfter).toBe(fixtureHashBefore);
  });

  it('T7.2b late webServer (packaged apply): ctx.inject subscribes → six routes on the late server → real node:http GET /presentation-studio/state is 200 (was 404); service replacement and unload dispose them', () => {
    expect(lateRun.status, `late-routes run failed (exit ${String(lateRun.status)}):\n${lateRun.stderr}\n${lateRun.stdout}`).toBe(0);
    expect(lateReport, `late-routes report (stderr: ${lateRun.stderr})`).not.toBeNull();
    const report = lateReport;
    if (report === null) return;

    // Same isolated packaged consumer (installed tarball, no checkout), plain Node runtime.
    expect(report.cwd.toLowerCase()).toBe(consumerDir.toLowerCase());
    expect(report.electron ?? null).toBeNull();
    expect(report.errors, `late-routes errors: ${report.errors.join('; ')}`).toEqual([]);
    expect(report.ok).toBe(true);

    const expectedPaths = [
      '/presentation-studio/state',
      '/presentation-studio/ui',
      '/presentation-studio/fonts',
      '/presentation-studio/decks',
      '/presentation-studio/thumbs',
      '/presentation-studio/export',
      '/presentation-studio/history',
    ];
    const expectedRoutes = [
      { kind: 'exact', path: expectedPaths[0], auth: 'required' },
      { kind: 'exact', path: expectedPaths[1], auth: 'required' },
      { kind: 'prefix', path: expectedPaths[2], auth: 'required' },
      { kind: 'prefix', path: expectedPaths[3], auth: 'required' },
      { kind: 'prefix', path: expectedPaths[4], auth: 'required' },
      { kind: 'prefix', path: expectedPaths[5], auth: 'required' },
      { kind: 'prefix', path: expectedPaths[6], auth: 'required' },
    ];
    const expectedLabels = expectedPaths.map((path) => 'prs: route ' + path);
    // Full sorted shape of HostStateSnapshot (T5.2 added git/gitBusy).
    const stateKeys = ['busy', 'currentDeckId', 'currentSlideId', 'git', 'gitBusy', 'highlights', 'lastOperation', 'revision', 'selection'];

    // apply ran while webServer was undefined: one inject(['webServer']) subscription,
    // zero routes and zero `prs: route ...` effects on the plugin ctx at that moment.
    expect(report.late.injectDeps).toEqual([['webServer']]);
    expect(report.late.mainRouteEffects).toEqual([]);

    // When the service arrives later, the fork callback registers all six routes.
    expect(report.afterLate.routes).toEqual(expectedRoutes);
    expect(report.afterLate.registerCalls).toEqual(expectedPaths);
    expect(report.afterLate.forkEffectLabels).toEqual(expectedLabels);
    expect(report.afterLate.strayMainRouteEffects).toEqual([]);

    // Real node:http server dispatching with DSH match(): GET /presentation-studio/state → 200 JSON.
    expect(report.http.status, `state response keys: ${report.http.keys.join(',')}`).toBe(200);
    expect(report.http.contentType).toBe('application/json; charset=utf-8');
    expect(report.http.cacheControl).toBe('no-store');
    expect(report.http.nosniff).toBe('nosniff');
    expect(report.http.json, 'state body is JSON').not.toBeNull();
    expect(report.http.keys).toEqual(stateKeys);
    expect(typeof report.http.json?.['revision']).toBe('number');
    expect(report.http.json).not.toHaveProperty('decksRoot');

    // webServer replaced: the fork effects are disposed (old routes gone), the callback
    // re-runs against the new service and registers the same six routes there.
    expect(report.afterReplace.oldRemaining).toBe(0);
    expect(report.afterReplace.oldUnregistered).toEqual([...expectedPaths].reverse());
    expect(report.afterReplace.newRoutes).toEqual(expectedRoutes);
    expect(report.afterReplace.newRegisterCalls).toEqual(expectedPaths);
    expect(report.afterReplace.newForkEffectLabels).toEqual(expectedLabels);
    expect(report.httpAfterReplace.status).toBe(200);
    expect(report.httpAfterReplace.keys).toEqual(stateKeys);

    // Plugin unload: the child fork is disposed with the parent → routes removed, state 404 again.
    expect(report.afterUnload.secondRemaining).toBe(0);
    expect(report.afterUnload.secondUnregistered).toEqual([...expectedPaths].reverse());
    expect(report.afterUnload.firstRemaining).toBe(0);
    expect(report.afterUnload.activeForks).toBe(0);
    expect(report.httpAfterUnload.status).toBe(404);
  });

  it('the same packaged smoke also passes under DSH Electron-node when DSH_NODE_EXECUTABLE is available (T7.1 optional sub-section; absent → not run)', () => {
    if (electronExe === undefined) {
      // Optional environment-dependent sub-section: T7.1 allows it to be absent
      // when the DSH Electron executable is not installed. On the verify machine
      // DSH_NODE_EXECUTABLE is set, so this branch is not taken there.
      expect(electronRun).toBeUndefined();
      return;
    }
    expect(electronRun?.status, `electron smoke failed (exit ${String(electronRun?.status)}):\n${electronRun?.stderr ?? ''}\n${electronRun?.stdout ?? ''}`).toBe(0);
    expect(electronReport, `electron smoke report (stderr: ${electronRun?.stderr ?? ''})`).not.toBeNull();
    const report = electronReport;
    if (report === null) return;
    // Same isolated consumer; the runtime is Electron-node (DSH 0.3.0-rc.4 ships Electron 44.11.5 / Node 24.22.3).
    expect(report.cwd.toLowerCase()).toBe(consumerDir.toLowerCase());
    expect(typeof report.electron).toBe('string');
    expect(report.ok, `electron smoke errors: ${report.errors.join('; ')}`).toBe(true);
    expect(report.exports).toEqual(['Config', 'PACKAGE_NAME', 'apply', 'inject']);
    expect(report.registered.tools).toEqual(EXPECTED_TOOLS);
    expect(report.registered.commands).toEqual(EXPECTED_COMMANDS);
    expect(report.registered.sections).toHaveLength(1);
    expect(report.manifest.ok).toBe(true);
    expect(report.manifest.generator).toBe('@prs/core 0.1.0');
    expect(report.lint.ok).toBe(true);
    expect(report.export.ok, `electron export: ${JSON.stringify(report.export.error ?? report.export)}`).toBe(true);
    expect(report.export.pages).toBe(15);
    expect(report.render.ok, `electron render: ${JSON.stringify(report.render.error ?? report.render)}`).toBe(true);
    expect(report.render.pngSignature).toBe(true);
    expect(report.render.width).toBe(768);
    expect(report.render.height).toBe(432);
    expect(report.dispose.errors).toEqual([]);

    // T7.2b: the same packaged late-webServer registration + real node:http state
    // smoke under Electron-node (the actual DSH runtime): inject subscription →
    // six routes → GET /presentation-studio/state 200; replacement/unload dispose them.
    expect(electronLateRun?.status, `electron late-routes failed (exit ${String(electronLateRun?.status)}):\n${electronLateRun?.stderr ?? ''}\n${electronLateRun?.stdout ?? ''}`).toBe(0);
    expect(electronLateReport, `electron late-routes report (stderr: ${electronLateRun?.stderr ?? ''})`).not.toBeNull();
    const late = electronLateReport;
    if (late !== null) {
      expect(late.ok, `electron late-routes errors: ${late.errors.join('; ')}`).toBe(true);
      expect(late.errors).toEqual([]);
      expect(typeof late.electron).toBe('string');
      expect(late.cwd.toLowerCase()).toBe(consumerDir.toLowerCase());
      expect(late.late.injectDeps).toEqual([['webServer']]);
      expect(late.afterLate.routes).toHaveLength(7);
      expect(late.http.status).toBe(200);
      expect(late.http.cacheControl).toBe('no-store');
      expect(late.afterReplace.oldRemaining).toBe(0);
      expect(late.afterReplace.newRoutes).toHaveLength(7);
      expect(late.httpAfterReplace.status).toBe(200);
      expect(late.afterUnload.secondRemaining).toBe(0);
      expect(late.httpAfterUnload.status).toBe(404);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Negative packaged mode: missing bundle and missing workspace sources      */
/* -------------------------------------------------------------------------- */

describe('entry mode negatives (T7.1)', () => {
  function writeBrokenEntry(dir: string, withSrc: boolean): string {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: '@madteacher/dsh-presentation-studio', version: '0.1.0', private: true, type: 'module', exports: { '.': './index.js' } }, null, 2) + '\n',
      'utf8',
    );
    writeFileSync(join(dir, 'index.js'), readFileSync(ENTRY_FILE));
    if (withSrc) cpSync(join(PLUGIN_ROOT, 'src'), join(dir, 'src'), { recursive: true });
    return join(dir, 'index.js');
  }

  function runImport(entryFile: string, cwd: string): RunResult {
    const script = 'await import(process.argv[1]);';
    return runNode(['--input-type=module', '-e', script, pathToFileURL(entryFile).href], cwd, 60_000);
  }

  it('a directory with only index.js + package.json (no dist/host, no ../core/src, no ../runtime/src) fails with a clear dist/host/index.js error', () => {
    const dir = join(tempRoot, 'broken-only');
    const entry = writeBrokenEntry(dir, false);
    expect(existsSync(join(dir, 'dist', 'host', 'index.js'))).toBe(false);
    expect(existsSync(join(dir, '..', 'core', 'src', 'index.ts'))).toBe(false);
    expect(existsSync(join(dir, '..', 'runtime', 'src', 'index.ts'))).toBe(false);

    const result = runImport(entry, dir);
    expect(result.status, `import must fail; stdout=${result.stdout}`).not.toBe(0);
    expect(result.stderr).toContain('dist/host/index.js');
    expect(result.stderr).toContain('не собран');
    expect(result.stderr).toContain('pnpm run build:plugin');
    expect(result.stderr).toContain('tarball');
    expect(result.stderr).toContain('@madteacher/dsh-presentation-studio');
    // The error is ours, not a bare module-not-found from importing ./dist/host/index.js.
    expect(result.stderr).not.toContain('Cannot find module');
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
  });

  it('a tarball-like directory with src/ present but no dist/host and no linked core/runtime sources still takes the packaged branch and fails with the same clear error', () => {
    const dir = join(tempRoot, 'broken-with-src');
    const entry = writeBrokenEntry(dir, true);
    expect(existsSync(join(dir, 'src', 'index.ts'))).toBe(true);
    expect(existsSync(join(dir, 'dist', 'host', 'index.js'))).toBe(false);

    const result = runImport(entry, dir);
    expect(result.status, `import must fail; stdout=${result.stdout}`).not.toBe(0);
    expect(result.stderr).toContain('dist/host/index.js');
    expect(result.stderr).toContain('не собран');
    expect(result.stderr).toContain('pnpm run build:plugin');
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
  });
});
