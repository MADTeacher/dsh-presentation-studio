/**
 * T2.5 layer `plugin-build` — the Presentation Studio DSH plugin bundle is
 * actually buildable, deterministic and loadable without DSH.
 *
 * Covers T2.1/T2.3/T2.4 criteria:
 * - T2.1: package manifest (`exports`, `dsh.bundle.patch`, `dsh.client`, `files`,
 *   `engines.dsh`, dependencies, `build:client`) and the `cordis.patch.yml` row;
 * - T2.3: the zero-dependency deterministic client build (`scripts/build-client.mjs`
 *   → `dist/client.js`), lazy-CJS shape (`window.__ModuleLoader__.load`), only
 *   `react`/`react-dom` required, forbidden tokens absent, no ESM lines;
 * - T2.4: VM loading of the factory, `inject` list, `apply(fakeCtx)` registering
 *   the `conversation.view` entry (`id:'presentations'`, `order:20`, ru label),
 *   ru+en dictionaries, `ctx.effect` disposal, and no remote command calls on apply;
 * - T2.1: `index.js` is syntactically valid and exports `inject`/`Config`/`apply`.
 *
 * T4.1 additions: esbuild + 9 CodeMirror packages in devDependencies,
 * `dist/editor.bundle.js`, the summary line with parts/bridge/features/editor/
 * gzip, atomic publishing of both artifacts, determinism of both bundles,
 * forbidden tokens in the editor IIFE, lazy runtime markers.
 *
 * T4.1b M1 additions: the forbidden-token gate is an explicit allowlist (exact
 * raw contexts + counts, no global escaping); an extra `iframe`/`http://`
 * injected under `src/client/editor/**` fails the real build with the token and
 * its context; `fetch(` / `XMLHttpRequest` / `createElement("iframe")` are
 * gated (the only `fetch(` calls in the final bundle are the same-origin state
 * poll and UI-command POST in the transport, pinned by context and count).
 *
 * No Chromium, no DSH process, no model, no network. Fixtures are not touched.
 */
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const BUILD_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'build-client.mjs');
const HOST_BUILD_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'build-host.mjs');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');
const EDITOR_DIST_FILE = join(PLUGIN_ROOT, 'dist', 'editor.bundle.js');
const EDITOR_INDEX = join(PLUGIN_ROOT, 'src', 'client', 'editor', 'index.js');
const ENTRY_FILE = join(PLUGIN_ROOT, 'index.js');
const PACKAGE_FILE = join(PLUGIN_ROOT, 'package.json');
const PATCH_FILE = join(PLUGIN_ROOT, 'cordis.patch.yml');

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runNode(args: readonly string[]): RunResult {
  const result = spawnSync(process.execPath, [...args], { cwd: REPO_ROOT, encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function runBuild(): RunResult {
  return runNode([BUILD_SCRIPT]);
}

/**
 * T5.3 A — asynchronous builder launch (real `execFile`, no blocking) so several
 * builds can run at the same time via `Promise.all`. Rejects are mapped to a
 * `RunResult` like `runNode`: the tests assert on exit status + stderr.
 */
function runBuildAsync(): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BUILD_SCRIPT],
      { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout, stderr) => {
        let status: number | null = 0;
        if (error) {
          const code = (error as { code?: unknown }).code;
          status = typeof code === 'number' ? code : 1;
        }
        resolve({ status, stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });
}

function checkSyntax(file: string): RunResult {
  return runNode(['--check', file]);
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function readDist(): Buffer {
  return readFileSync(DIST_FILE);
}

/**
 * Build output line (T4.1):
 * `@madteacher/dsh-presentation-studio: client.js 808948 байт, parts: 9, bridge: 1, features: 13, editor: 517388 байт, editor gzip: 180164 байт, gzip: 255842 байт`.
 */
function parseBuildSummary(stdout: string): {
  bytes: number;
  parts: number;
  bridge: number;
  features: number;
  editor: number;
  editorGzip: number | null;
  gzip: number;
} | null {
  const match =
    /@madteacher\/dsh-presentation-studio: client\.js (\d+) байт, parts: (\d+), bridge: (\d+), features: (\d+), editor: (\d+) байт(?:, editor gzip: (\d+) байт)?, gzip: (\d+) байт/.exec(
      stdout,
    );
  if (match === null) return null;
  return {
    bytes: Number(match[1]),
    parts: Number(match[2]),
    bridge: Number(match[3]),
    features: Number(match[4]),
    editor: Number(match[5]),
    editorGzip: match[6] === undefined ? null : Number(match[6]),
    gzip: Number(match[7]),
  };
}

/** `true` when a glob (`*` wildcard) under the plugin root matches at least one file; plain paths are handled by the caller. */
function globMatchesFile(pattern: string): boolean {
  const star = pattern.indexOf('*');
  if (star === -1) return false;
  const base = join(PLUGIN_ROOT, pattern.slice(0, star));
  const suffix = pattern.slice(star + 1);
  if (!existsSync(base)) return false;
  const walk = (dir: string): boolean => {
    let entries: { name: string; isDirectory(): boolean }[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    return entries.some((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return suffix === '' || entry.name.endsWith(suffix);
    });
  };
  return walk(base);
}

/* -------------------------------------------------------------------------- */
/* Manifest / patch / entry                                                    */
/* -------------------------------------------------------------------------- */

interface PluginManifest {
  name: string;
  version: string;
  private?: boolean;
  license?: string;
  type: string;
  engines?: Record<string, string>;
  dsh?: {
    manifestVersion?: number;
    bundle?: { patch?: string };
    client?: { platform?: string; inject?: string[]; external?: unknown };
  };
  exports?: Record<string, string>;
  files?: string[];
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

function readManifest(): PluginManifest {
  return JSON.parse(readFileSync(PACKAGE_FILE, 'utf8')) as PluginManifest;
}

describe('plugin manifest and DSH bundle row (T2.1, T2.3, T7.1)', () => {
  it('package.json declares the DSH client/bundle, exports, files, 12 runtime dependencies and workspace-only devDependencies (T7.1)', () => {
    const pkg = readManifest();
    expect(pkg.name).toBe('@madteacher/dsh-presentation-studio');
    expect(pkg.version).toBe('0.1.0');
    expect(pkg.private).toBe(true);
    expect(pkg.license).toBe('MIT');
    expect(pkg.type).toBe('module');
    expect(pkg.engines?.dsh).toBe('^0.4.0-rc.1');
    expect(pkg.dsh?.manifestVersion).toBe(1);
    expect(pkg.dsh?.bundle?.patch).toBe('./cordis.patch.yml');
    expect(pkg.dsh?.client?.platform).toBe('web');
    expect(pkg.dsh?.client?.inject).toEqual([
      '@deepseek-ai/dsh-client-ui-slots',
      '@deepseek-ai/dsh-client-ui-sidebar',
      '@deepseek-ai/dsh-client-ui-layout',
      '@deepseek-ai/dsh-client-ui-commands',
      '@deepseek-ai/dsh-client-ui-conversation',
      '@deepseek-ai/dsh-client-ui-session',
      '@deepseek-ai/dsh-client-ui-session-status',
    ]);
    expect(pkg.dsh?.client?.inject).toHaveLength(7);
    expect(Object.prototype.hasOwnProperty.call(pkg.dsh?.client ?? {}, 'external')).toBe(false);

    // T7.1: the packaged tarball must install without any @prs/* dependency
    // (pnpm pack rewrites workspace:* to 0.0.0). The 12 npm runtime packages
    // are exact pins; @prs/core and @prs/runtime are build/test-only workspace
    // devDependencies (bundled into dist/host/index.js by build-host.mjs).
    const runtimeDependencies: Record<string, string> = {
      '@fontsource-variable/inter': '6.0.0',
      '@fontsource/jetbrains-mono': '6.0.0',
      '@mozilla/readability': '0.6.0',
      katex: '0.19.2',
      mermaid: '13.0.0',
      parse5: '8.1.1',
      playwright: '1.66.1',
      'reveal.js': '6.0.2',
      shiki: '4.8.2',
      unpdf: '3.1.0',
      'word-extractor': '1.0.4',
      yaml: '2.9.1',
    };
    expect(pkg.dependencies).toEqual(runtimeDependencies);
    expect(Object.keys(pkg.dependencies ?? {})).toHaveLength(12);
    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      expect(name.startsWith('@prs/'), `dependencies.${name} must not be a workspace package`).toBe(false);
      expect(name.startsWith('@deepseek-ai/'), `dependencies.${name} must not be a DSH package`).toBe(false);
      expect(String(version), `dependencies.${name} is an exact pin`).toMatch(/^\d+\.\d+\.\d+$/);
      expect(String(version).includes('workspace:'), `dependencies.${name} has no workspace:`).toBe(false);
    }
    const dependencySections: (readonly [string, Record<string, string> | undefined])[] = [
      ['dependencies', pkg.dependencies],
      ['devDependencies', pkg.devDependencies],
      ['peerDependencies', pkg.peerDependencies],
      ['optionalDependencies', pkg.optionalDependencies],
    ];
    // T4.1: esbuild and the 9 CodeMirror packages are devDependencies only
    // (bundled into dist/client.js; not needed by the host runtime). React,
    // ReactDOM and @codemirror/lint must never be declared.
    const forbiddenPackages = new Set(['react', 'react-dom', '@codemirror/lint']);
    for (const [section, deps] of dependencySections) {
      for (const name of Object.keys(deps ?? {})) {
        expect(name.startsWith('@deepseek-ai/'), `${section}.${name}`).toBe(false);
        expect(forbiddenPackages.has(name), `${section}.${name}`).toBe(false);
        if (name === 'esbuild') expect(section, 'esbuild is a devDependency').toBe('devDependencies');
        if (name.startsWith('@prs/')) expect(section, `${name} is a workspace devDependency only`).toBe('devDependencies');
      }
    }
    expect(pkg.devDependencies).toEqual({
      '@codemirror/commands': '6.11.2',
      '@codemirror/lang-css': '6.3.1',
      '@codemirror/lang-html': '6.4.12',
      '@codemirror/lang-javascript': '6.2.5',
      '@codemirror/language': '6.13.1',
      '@codemirror/search': '6.7.3',
      '@codemirror/state': '6.7.6',
      '@codemirror/view': '6.44.5',
      '@lezer/highlight': '1.2.5',
      '@prs/core': 'workspace:*',
      '@prs/runtime': 'workspace:*',
      esbuild: '0.28.2',
    });
    // 9 exact CodeMirror/@lezer packages + esbuild + 2 workspace sources; no @codemirror/lint, no React.
    expect(Object.keys(pkg.devDependencies ?? {}).filter((name) => name.startsWith('@codemirror/'))).toHaveLength(8);
    expect(Object.keys(pkg.devDependencies ?? {})).toHaveLength(12);
    expect(pkg.peerDependencies).toBeUndefined();
    expect(pkg.optionalDependencies).toBeUndefined();

    // Scripts: build/setup entry points; no install hooks (browser download is
    // an explicit setup:browser step, pnpm allowBuilds is not touched).
    expect(pkg.scripts).toEqual({
      typecheck: 'tsc --noEmit -p tsconfig.json',
      'build:client': 'node scripts/build-client.mjs',
      'build:host': 'node scripts/build-host.mjs',
      'setup:browser': 'node scripts/setup-browser.mjs',
    });
    for (const hook of ['preinstall', 'install', 'postinstall', 'prepare', 'prepack']) {
      expect(pkg.scripts?.[hook], `no ${hook} install hook`).toBeUndefined();
    }

    // `exports` targets: every path exists once the client is built.
    const expectedExports: Record<string, string> = {
      '.': './index.js',
      './client': './dist/client.js',
      './icon': './icon.svg',
      './locale/*.json': './locale/*.json',
      './host': './src/host/index.ts',
      './tools': './src/host/tools/index.ts',
      './bridge': './src/host/bridge/index.ts',
    };
    for (const [subpath, target] of Object.entries(expectedExports)) {
      expect(pkg.exports?.[subpath], `exports['${subpath}']`).toBe(target);
      if (target.includes('*')) {
        expect(globMatchesFile(target), `exports target ${target} matches at least one file`).toBe(true);
      } else {
        expect(existsSync(join(PLUGIN_ROOT, target)), `target ${target}`).toBe(true);
      }
    }
    expect(pkg.exports?.['./locale/*.json']).toBe('./locale/*.json');
    expect(pkg.dsh && 'icon' in pkg.dsh).toBe(false);

    for (const entry of [
      'index.js',
      'index.d.ts',
      'cordis.patch.yml',
      'dist/client.js',
      'dist/host',
      'locale/*.json',
      'docs',
      'icon.svg',
      'scripts',
      'src',
      'README.md',
      'LICENSE',
      'THIRD-PARTY-NOTICES.md',
    ]) {
      expect(pkg.files, `files contains ${entry}`).toContain(entry);
    }
    expect(pkg.files).toEqual([
      'index.js',
      'index.d.ts',
      'cordis.patch.yml',
      'dist/client.js',
      'dist/host',
      'locale/*.json',
      'docs',
      'icon.svg',
      'scripts',
      'src',
      'README.md',
      'LICENSE',
      'THIRD-PARTY-NOTICES.md',
    ]);
    // dist/editor.bundle.js is a debug/test artifact only: never shipped in `files`/exports.
    expect(pkg.files ?? []).not.toContain('dist/editor.bundle.js');
    expect(pkg.files ?? []).not.toContain('dist');
    expect(Object.values(pkg.exports ?? {})).not.toContain('./dist/editor.bundle.js');
    // T2.6 false-green fix: every `files` entry must be a real, non-empty path
    // (or a glob that matches at least one file), not just a string in the manifest.
    expect(Array.isArray(pkg.files)).toBe(true);
    expect(pkg.files?.length ?? 0).toBeGreaterThan(0);
    for (const entry of pkg.files ?? []) {
      expect(entry.startsWith('/'), `${entry} is relative`).toBe(false);
      expect(entry.includes('..'), `${entry} stays inside the package`).toBe(false);
      if (entry.includes('*')) {
        expect(globMatchesFile(entry), `files glob ${entry} matches at least one file`).toBe(true);
        continue;
      }
      const target = join(PLUGIN_ROOT, entry);
      expect(existsSync(target), `files entry ${entry} exists at ${target}`).toBe(true);
      const stats = statSync(target);
      if (stats.isDirectory()) {
        expect(readdirSync(target).length, `files dir ${entry} is non-empty`).toBeGreaterThan(0);
      } else {
        expect(stats.size, `files file ${entry} is non-empty`).toBeGreaterThan(0);
      }
    }
    // Phantom paths (`locale`, `icon.svg`, `docs`) were removed from `files`
    // until T7.1 packaging actually creates them — every entry above exists.
    expect(pkg.scripts?.['build:client']).toBe('node scripts/build-client.mjs');
  });

  it('cordis.patch.yml inserts the presentation-studio bundle row with decksRoot/allowErrors config', () => {
    const patch = readFileSync(PATCH_FILE, 'utf8');
    expect(patch).toMatch(/insert\s*:/);
    expect(patch).toMatch(/id:\s*presentation-studio\b/);
    expect(patch).toMatch(/name:\s*['"]?@madteacher\/dsh-presentation-studio['"]?/);
    expect(patch).toMatch(/config\s*:/);
    expect(patch).toMatch(/decksRoot\s*:/);
    expect(patch).toMatch(/allowErrors\s*:/);
  });

  it('index.js is valid ESM, registers the workspace resolve hooks and exports inject/Config/apply', () => {
    expect(existsSync(ENTRY_FILE)).toBe(true);
    const check = checkSyntax(ENTRY_FILE);
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);

    const entry = readFileSync(ENTRY_FILE, 'utf8');
    for (const token of ['registerHooks', '@prs/core', '@prs/runtime', './src/index.ts', 'export const inject', 'export const Config', 'export const apply']) {
      expect(entry, `index.js contains ${token}`).toContain(token);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* Real build: determinism, syntax, content                                    */
/* -------------------------------------------------------------------------- */

let firstBuild: RunResult;
let firstDist: Buffer;
let firstSha: string;
let firstEditorDist: Buffer;
let firstEditorSha: string;

beforeAll(() => {
  // T5.3 A/B: this layer is the builder's OWN test, so it drives
  // `scripts/build-client.mjs` directly (not through `ensureClientBuilt()`):
  // parallel builds, the rename retry budget and the gates are what is tested
  // here. Every other suite builds through `editor/build-once.helper.ts` (one
  // build per run), and the script itself is idempotent: identical bytes are
  // never rewritten. T2.6 atomic tmp+rename publishing is still in place.
  // T7.1: `files` now includes `dist/host`, so the host bundle must exist before
  // the manifest checks above iterate over every `files` entry. Building it here
  // is safe in parallel with host-bundle.test.ts: build-host.mjs serializes
  // concurrent builders with its lock and never rewrites identical bytes.
  const hostBuild = runNode([HOST_BUILD_SCRIPT]);
  if (hostBuild.status !== 0) {
    throw new Error(`build-host.mjs failed (exit ${String(hostBuild.status)}): ${hostBuild.stderr || hostBuild.stdout}`);
  }
  firstBuild = runBuild();
  firstDist = existsSync(DIST_FILE) ? readDist() : Buffer.alloc(0);
  firstSha = sha256(firstDist);
  firstEditorDist = existsSync(EDITOR_DIST_FILE) ? readFileSync(EDITOR_DIST_FILE) : Buffer.alloc(0);
  firstEditorSha = sha256(firstEditorDist);
});

describe('client build (T2.3, T4.1)', () => {
  it('builds dist/client.js + dist/editor.bundle.js with exit 0, reports parts/bridge/features/editor/gzip and is deterministic across two runs', () => {
    expect(firstBuild.status).toBe(0);
    expect(firstBuild.stderr).toBe('');
    expect(firstDist.length).toBeGreaterThan(0);
    expect(firstEditorDist.length).toBeGreaterThan(0);
    const summary = parseBuildSummary(firstBuild.stdout);
    expect(summary, firstBuild.stdout).not.toBeNull();
    expect(summary?.bytes).toBe(firstDist.length);
    // T5.2: 9 parts (00,10,20,30,35-workbench,40-page,42-history,45-editor-pane,90) + 1 bridge; features may grow.
    expect(summary?.parts).toBe(9);
    expect(summary?.bridge).toBe(1);
    expect(summary?.features ?? -1).toBeGreaterThanOrEqual(0);
    expect(summary?.editor).toBe(firstEditorDist.length);
    expect(summary?.editor).toBeGreaterThan(0);
    // Raw/gzip figures are real: gzip is the exact zlib size of the final bundle, and below the 300 KiB budget (ADR-03).
    expect(summary?.gzip).toBe(gzipSync(firstDist).length);
    expect(summary?.editorGzip).toBe(gzipSync(firstEditorDist).length);
    expect(summary?.gzip ?? Number.POSITIVE_INFINITY).toBeLessThan(300 * 1024);
    expect(firstBuild.stdout).toContain('@madteacher/dsh-presentation-studio');

    const secondBuild = runBuild();
    expect(secondBuild.status).toBe(0);
    expect(secondBuild.stderr).toBe('');
    const secondDist = readDist();
    const secondEditorDist = readFileSync(EDITOR_DIST_FILE);
    expect(sha256(secondDist)).toBe(firstSha);
    expect(secondDist.equals(firstDist)).toBe(true);
    expect(sha256(secondEditorDist)).toBe(firstEditorSha);
    expect(secondEditorDist.equals(firstEditorDist)).toBe(true);
    expect(parseBuildSummary(secondBuild.stdout)).toEqual(summary);
  });

  it('T5.3 A: two parallel builds (Promise.all of two execFile) both exit 0, leave no *.tmp, produce the same sha256; an unchanged rebuild does not change mtime', async () => {
    const clientBefore = readDist();
    const editorBefore = readFileSync(EDITOR_DIST_FILE);
    const expectedClient = sha256(clientBefore);
    const expectedEditor = sha256(editorBefore);
    const dir = dirname(DIST_FILE);

    // Two real builders at the same time against the warm dist (written in
    // beforeAll). T5.3 A: identical bytes → both take the idempotent no-write
    // path, so there is no tmp/rename to lose on Windows and no EPERM.
    const [left, right] = await Promise.all([runBuildAsync(), runBuildAsync()]);
    for (const [label, result] of [
      ['left', left],
      ['right', right],
    ] as const) {
      expect(result.status, `${label}: ${result.stdout}${result.stderr}`).toBe(0);
      expect(result.stderr, `${label}: stderr`).toBe('');
      const summary = parseBuildSummary(result.stdout);
      expect(summary, `${label}: summary line`).not.toBeNull();
      expect(summary?.bytes, `${label}: bytes`).toBe(clientBefore.length);
      expect(summary?.editor, `${label}: editor bytes`).toBe(editorBefore.length);
      expect(summary?.parts, `${label}: parts`).toBe(9);
    }
    expect(parseBuildSummary(left.stdout)).toEqual(parseBuildSummary(right.stdout));
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(sha256(readDist())).toBe(expectedClient);
    expect(sha256(readFileSync(EDITOR_DIST_FILE))).toBe(expectedEditor);
    expect(readDist().equals(clientBefore)).toBe(true);
    expect(readFileSync(EDITOR_DIST_FILE).equals(editorBefore)).toBe(true);

    // Idempotent repeat: the same content is a no-op — both artifacts keep their
    // mtime (no tmp file, no rename), bytes and summary are unchanged.
    const clientStat = statSync(DIST_FILE);
    const editorStat = statSync(EDITOR_DIST_FILE);
    await new Promise((resolve) => setTimeout(resolve, 60)); // make a rewrite visible even on a coarse filesystem clock
    const again = await runBuildAsync();
    expect(again.status, again.stdout + again.stderr).toBe(0);
    expect(again.stderr).toBe('');
    expect(statSync(DIST_FILE).mtimeMs, 'client.js mtime must not change on an unchanged build').toBe(clientStat.mtimeMs);
    expect(statSync(EDITOR_DIST_FILE).mtimeMs, 'editor.bundle.js mtime must not change on an unchanged build').toBe(editorStat.mtimeMs);
    expect(sha256(readDist())).toBe(expectedClient);
    expect(sha256(readFileSync(EDITOR_DIST_FILE))).toBe(expectedEditor);
    expect(parseBuildSummary(again.stdout)).toEqual(parseBuildSummary(left.stdout));
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('T5.3 A: stress — 12 concurrent builders: warm rounds write nothing (idempotent skip), a cold round survives concurrent tmp+rename via retries; all exit 0, no *.tmp, artifacts byte-identical', async () => {
    // Regression proof for the T5.3 EPERM. The real verify ran 7+ suites building
    // dist/client.js at once WHILE other suites read it. The Windows EPERM is a
    // rename-over-open-file conflict: on the pre-T5.3 script 12 concurrent builders
    // + a tight reader loop hit EPERM in 7 of 10 measured warm rounds (46 failed
    // builds); without readers, or with only two builders, it did not reproduce
    // (0/12 and 0/27 rounds). Hence the 12-way builders + readers stress here in
    // addition to the 2-way test above. With the fix every warm builder sees
    // identical bytes and writes nothing at all; the cold round exercises the real
    // concurrent tmp+rename retry path.
    const expectedClient = sha256(readDist());
    const expectedEditor = sha256(readFileSync(EDITOR_DIST_FILE));
    const dir = dirname(DIST_FILE);
    const assertArtifacts = (label: string): void => {
      expect(sha256(readDist()), `${label}: client sha256`).toBe(expectedClient);
      expect(sha256(readFileSync(EDITOR_DIST_FILE)), `${label}: editor sha256`).toBe(expectedEditor);
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp')), `${label}: no *.tmp`).toEqual([]);
    };

    for (let round = 1; round <= 3; round += 1) {
      // Readers mimic the browser suites that read dist/client.js while another
      // worker's beforeAll is building: a reader must always see a complete bundle
      // and must never make a concurrent builder fail.
      let readerActive = true;
      let reads = 0;
      const readErrors: string[] = [];
      const reader = (async () => {
        while (readerActive) {
          try {
            const client = readFileSync(DIST_FILE);
            const editor = readFileSync(EDITOR_DIST_FILE);
            if (client.length === 0 || editor.length === 0) readErrors.push('empty artifact read');
            else reads += 1;
          } catch (error) {
            readErrors.push(error instanceof Error ? error.message : String(error));
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
      })();
      const results = await Promise.all(Array.from({ length: 12 }, () => runBuildAsync()));
      readerActive = false;
      await reader;
      expect(reads, `warm round ${round}: readers ran`).toBeGreaterThan(0);
      expect(readErrors.slice(0, 5), `warm round ${round}: readers must see complete artifacts`).toEqual([]);
      for (const result of results) {
        expect(result.status, `warm round ${round}: ${result.stderr || result.stdout}`).toBe(0);
        expect(result.stderr, `warm round ${round}: stderr`).toBe('');
        expect(parseBuildSummary(result.stdout), `warm round ${round}: summary line`).not.toBeNull();
      }
      assertArtifacts(`warm round ${round}`);
    }

    // Cold: both artifacts are absent, so all 12 builders really publish at the
    // same time. The EPERM/EACCES/EBUSY rename retry budget must absorb the
    // contention, every builder must exit 0 and no temp file may remain.
    rmSync(DIST_FILE, { force: true });
    rmSync(EDITOR_DIST_FILE, { force: true });
    const cold = await Promise.all(Array.from({ length: 12 }, () => runBuildAsync()));
    for (const result of cold) {
      expect(result.status, `cold round: ${result.stderr || result.stdout}`).toBe(0);
      expect(result.stderr, 'cold round: stderr').toBe('');
      expect(parseBuildSummary(result.stdout), 'cold round: summary line').not.toBeNull();
    }
    assertArtifacts('cold round');
  });

  it('dist/client.js is valid lazy-CJS: requires only react/react-dom, no ESM lines, no forbidden tokens, T4.1 markers present', () => {
    const check = checkSyntax(DIST_FILE);
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);

    const code = firstDist.toString('utf8');
    const requires = new Set(Array.from(code.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g), (match) => match[1]));
    expect([...requires].sort()).toEqual(['react', 'react-dom']);
    expect(code).not.toMatch(/^\s*(?:import|export)\s/m);

    for (const token of [
      'window.__ModuleLoader__.load',
      "id: '@madteacher/dsh-presentation-studio'",
      'attachShadow',
      'createPortal',
      'prsExtensions.bridge',
      'prs_selection_set',
      'presentation-studio/state',
      // T4.1: embedded lazy editor runtime + canvas seam + tabs/editor markers.
      '__prsEditorRuntime',
      'prsExtensions.canvasFeatures',
      'prsExtensions.historyHook',
      'prsExtensions.extraDict',
      'PRS_CANVAS_FEATURE_IDS',
      'prs-slide-editor',
      'prs-tab',
      'prs_slide_source_get',
      'prs_slide_preview',
      'prs_slide_patch',
      'prs_slide_source_put',
      'prs-selected',
      'prs-highlighted',
      'prs-focused',
      'ResizeObserver',
      'useSlideWorkbench',
      'useDefaultCanvasHistory',
      'holdPreview',
      'claimClick',
      'setEditing',
      // T5.2: the third inspector tab «История», its commands, diff/compare/confirm markup and the git lock banner.
      'prs-tab-history',
      'prs_history_list',
      'prs_history_restore',
      'prs_variant_switch',
      'prs_variant_compare',
      'prs-history-confirm',
      'prs-compare-side',
      'prs-history-degraded',
      'prs-git-busy-banner',
    ]) {
      expect(code, `dist contains ${token}`).toContain(token);
    }
    // T4.1: the editor runtime is embedded before the parts and is a var in the factory scope.
    expect(code.indexOf('var __prsEditorRuntime')).toBeGreaterThan(-1);
    // T4.6: the minified non-editor body merges the prelude consts (`…,prsExtensions={…}`).
    const preludeAt = code.indexOf('prsExtensions={');
    expect(preludeAt).toBeGreaterThan(-1);
    expect(code.indexOf('var __prsEditorRuntime')).toBeLessThan(preludeAt);
    // Only react/react-dom are required — CodeMirror is bundled, not required at runtime.
    for (const forbidden of [
      '@deepseek-ai/',
      'http://',
      'https://',
      'document.body',
      'eval(',
      'new Function',
      'iframe',
      '@deepseek-ai/dsh-client-ui-primitives',
    ]) {
      expect(code, `dist must not contain ${forbidden}`).not.toContain(forbidden);
    }
    // No remote URLs / frames / code execution from the editor runtime either.
    expect(code).not.toContain('new Function');
  });

  it('dist/editor.bundle.js is a valid deterministic IIFE: global __prsEditorRuntime, no require, no forbidden tokens, pure helpers callable in a DOM-less VM', () => {
    const check = checkSyntax(EDITOR_DIST_FILE);
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
    const editor = firstEditorDist.toString('utf8');
    // esbuild emits `"use strict";var __prsEditorRuntime=(()=>{…})();` (minified).
    expect(editor).toMatch(/^(?:"use strict";)?var __prsEditorRuntime=/);
    expect(editor).toContain('mountCodeEditor');
    expect(editor).toContain('findElementAt');
    expect(editor).toContain('computeDocChange');
    expect(editor).not.toMatch(/require\(\s*['"]/);
    for (const forbidden of [
      '@deepseek-ai/',
      'http://',
      'https://',
      'document.body',
      'eval(',
      'new Function',
      'iframe',
      '@deepseek-ai/dsh-client-ui-primitives',
    ]) {
      expect(editor, `editor.bundle.js must not contain ${forbidden}`).not.toContain(forbidden);
    }
    // VM without DOM/React: the bundle's top level only defines pure helpers and
    // the lazy mount thunk — CodeMirror is NOT initialised before the first mount().
    const sandbox: Record<string, unknown> = { console: { log() {}, warn() {}, error() {} } };
    runInNewContext(editor, sandbox);
    const runtime = sandbox['__prsEditorRuntime'] as {
      mountCodeEditor?: unknown;
      findElementAt?: (offset: number, elements: unknown[], editables: unknown[]) => string | null;
      computeDocChange?: (oldDoc: string, newDoc: string) => { from: number; to: number; insert: string } | null;
    };
    expect(typeof runtime.mountCodeEditor).toBe('function');
    expect(runtime.findElementAt?.(65, [{ id: 'h1', sourceRange: { start: 20, end: 40 } }], [{ id: 'li1', sourceRange: { start: 60, end: 80 } }])).toBe('li1');
    expect(runtime.computeDocChange?.('a😀b', 'a😁b')).toEqual({ from: 1, to: 3, insert: '😁' });
  });

  it('dist/ is ignored by git and no build output is tracked', () => {
    const tracked = spawnSync('git', ['ls-files', '--', 'packages/plugin-dsh/dist'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(tracked.status).toBe(0);
    expect(tracked.stdout.trim()).toBe('');
    const ignored = spawnSync('git', ['check-ignore', '-q', 'packages/plugin-dsh/dist/client.js'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(ignored.status).toBe(0);
    const ignoredEditor = spawnSync('git', ['check-ignore', '-q', 'packages/plugin-dsh/dist/editor.bundle.js'], { cwd: REPO_ROOT, encoding: 'utf8' });
    expect(ignoredEditor.status).toBe(0);
  });

  it('build publishes dist/client.js and dist/editor.bundle.js atomically and idempotently (unique tmp + rename + retries), leaves no *.tmp, and the old plugin-helper lock stays gone', () => {
    const script = readFileSync(BUILD_SCRIPT, 'utf8');
    // T2.6/T4.1: full content → unique temp file in the same dir → rename over the artifact (both files via publishAtomic).
    expect(script).toContain('randomBytes(6).toString(\'hex\')');
    expect(script).toContain("const tmp = target + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';");
    expect(script).toContain("writeFileSync(tmp, text, 'utf8');");
    expect(script).toContain('renameSync(tmp, target);');
    expect(script).toContain('publishAtomic(dist, output);');
    expect(script).toContain('publishAtomic(editorDist, editorText);');
    expect(script).not.toContain("writeFileSync(dist, output");
    expect(script).not.toContain('writeFileSync(editorDist, editorText');
    expect(script).toContain("rmSync(tmp, { force: true })");
    // T4.1/T4.1b builder configuration: esbuild IIFE, single embedded bundle, feature dirs,
    // explicit forbidden-token allowlist + strict post-gate + network/frame-creation bans.
    for (const token of [
      "from 'esbuild'",
      "globalName: '__prsEditorRuntime'",
      "legalComments: 'none'",
      'minify: true',
      'sourcemap: false',
      'FEATURE_DIRS',
      'EDITOR_TOKEN_ALLOWLIST',
      'EDITOR_TOKEN_ESCAPES',
      'escapeEditorAllowlistedTokens',
      'CLIENT_TOKEN_ALLOWLIST',
      'CLIENT_TOKEN_ESCAPES',
      'escapeClientAllowlistedTokens',
      'EDITOR_BANNED_PATTERNS',
      'BANNED_PATTERNS_EVERYWHERE',
      'CLIENT_FETCH_ALLOWLIST',
      'assertClientFetchAllowlist',
      "assertNoForbiddenTokens(output, 'client bundle')",
      // T5.3 A: idempotent publish (identical bytes → no write) + Windows rename retry budget + clear error.
      'hasSameContent',
      'RENAME_ATTEMPTS',
      'RENAME_RETRY_CODES',
      "'cannot publish '",
    ]) {
      expect(script, `build script contains ${token}`).toContain(token);
    }
    // T4.1b M1: the old global replace is gone — escaping is allowlist-only.
    for (const gone of ['escapeForbiddenLiterals', ".split('iframe')", '.split(\'http://\')', '.split(\'document.body\')']) {
      expect(script, `build script no longer contains ${gone}`).not.toContain(gone);
    }
    for (const dir of ['bridge', 'canvas-text', 'dnd', 'free-box', 'undo']) expect(script, `FEATURE_DIRS contains ${dir}`).toContain(`'${dir}'`);
    // No stale staging files remain next to the artifact after the build.
    const leftovers = readdirSync(dirname(DIST_FILE)).filter((name) => name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
    // T5.3 B: the old plugin-layer directory lock was removed in T2.6 and stays
    // removed. Cross-process coordination for the test suites now lives in the
    // shared `editor/build-once.helper.ts` (in-process cache + O_EXCL lock file),
    // checked by the T5.3 B test below. This file keeps driving the builder directly.
    const helpersSource = readFileSync(join(REPO_ROOT, 'packages', 'verify', 'src', 'plugin', 'helpers.ts'), 'utf8');
    expect(helpersSource).not.toContain('withPluginBuildLock');
    expect(helpersSource).not.toContain('prs-plugin-build.lock');
    const uiSource = readFileSync(join(REPO_ROOT, 'packages', 'verify', 'src', 'plugin', 'ui-structure.test.ts'), 'utf8');
    expect(uiSource).not.toContain('withPluginBuildLock');
    // The dist file itself is still the deterministic current bundle.
    expect(readDist().length).toBeGreaterThan(0);
    expect(sha256(readDist())).toBe(firstSha);
    expect(readFileSync(EDITOR_DIST_FILE).equals(firstEditorDist)).toBe(true);
    expect(sha256(readFileSync(EDITOR_DIST_FILE))).toBe(firstEditorSha);
  });

  it('T5.3 B: every suite that builds dist/client.js goes through the shared ensureClientBuilt() helper (in-process cache + O_EXCL lock file), not a direct execFileSync', () => {
    const suites = [
      'packages/verify/src/plugin/ui-structure.test.ts',
      'packages/verify/src/editor/dnd-browser.test.ts',
      'packages/verify/src/editor/editor-client.test.ts',
      'packages/verify/src/editor/editor-browser.test.ts',
      'packages/verify/src/editor/canvas-ux-browser.test.ts',
      'packages/verify/src/editor/free-box-browser.test.ts',
      'packages/verify/src/editor/canvas-text.structure.test.ts',
      'packages/verify/src/editor/canvas-text.dist-browser.test.ts',
      'packages/verify/src/editor/editor-page.browser.test.ts',
      'packages/verify/src/history/history-page.browser.test.ts',
    ];
    for (const relativePath of suites) {
      const source = readFileSync(join(REPO_ROOT, relativePath), 'utf8');
      expect(source, `${relativePath}: imports/uses ensureClientBuilt`).toContain('ensureClientBuilt');
      expect(source, `${relativePath}: awaits the shared helper`).toContain('await ensureClientBuilt()');
      expect(source, `${relativePath}: no direct execFileSync of the builder`).not.toMatch(/execFileSync\(process\.execPath, \[BUILD_SCRIPT\]/);
      expect(source, `${relativePath}: no direct child_process spawn left`).not.toContain("from 'node:child_process'");
      expect(source, `${relativePath}: builder constant is not used for spawning`).not.toContain('execFileSync(process.execPath');
    }
    const helperSource = readFileSync(join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'build-once.helper.ts'), 'utf8');
    expect(helperSource, 'T5.3 B: helper export').toContain('export function ensureClientBuilt');
    expect(helperSource, 'T5.3 B: in-process cache').toContain('inProcessBuild');
    expect(helperSource, 'T5.3 B: O_EXCL lock file').toContain("openSync(LOCK_FILE, 'wx')");
    expect(helperSource, 'T5.3 B: lock wait timeout').toContain('LOCK_WAIT_TIMEOUT_MS');
    expect(helperSource, 'T5.3 B: lock staleness').toContain('LOCK_STALE_MS');
    expect(helperSource, 'T5.3 B: cross-process build stamp').toContain('STAMP_FILE');
    // No extra dependency was added for the lock (ADR-07 / T5.3 scope: no proper-lockfile).
    const verifyPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'verify', 'package.json'), 'utf8')) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    expect(Object.keys(verifyPkg.dependencies ?? {})).toEqual([]);
    expect(Object.keys(verifyPkg.devDependencies ?? {})).not.toContain('proper-lockfile');
  });
});

/* -------------------------------------------------------------------------- */
/* Forbidden-token allowlist + network/frame gate (T4.1b M1)                   */
/* -------------------------------------------------------------------------- */

/** Number of non-overlapping occurrences of `token` in `text`. */
function countOf(text: string, token: string): number {
  return text.split(token).length - 1;
}

/**
 * T4.6 M3 — builds the real builder against an ISOLATED temporary copy of the
 * plugin's client sources instead of mutating the workspace. `src/client/**`
 * in `packages/plugin-dsh` is never touched: parallel suites (ui-structure,
 * editor-client) never see a probe file or a modified `editor/index.js`, and a
 * killed test cannot leave the working tree dirty. The copy lives in the OS
 * temp dir; `node_modules/esbuild` is a junction to the installed package so
 * the copied `scripts/build-client.mjs` resolves its dependency exactly like
 * the real script. `inject(copyRoot)` may add/modify files inside the copy.
 * The copy is always removed in `finally`; `inject` throwing also cleans up.
 */
function runBuildWithProbeCopy(inject?: (copyRoot: string) => void): RunResult {
  const copyRoot = mkdtempSync(join(tmpdir(), 'prs-plugin-build-probe-'));
  try {
    mkdirSync(join(copyRoot, 'scripts'), { recursive: true });
    cpSync(BUILD_SCRIPT, join(copyRoot, 'scripts', 'build-client.mjs'));
    cpSync(join(PLUGIN_ROOT, 'src', 'client'), join(copyRoot, 'src', 'client'), { recursive: true });
    // The copied builder resolves esbuild + the CodeMirror packages through this
    // junction to the installed dependency tree (a junction needs no admin rights).
    symlinkSync(join(PLUGIN_ROOT, 'node_modules'), join(copyRoot, 'node_modules'), 'junction');
    if (inject) inject(copyRoot);
    return runNode([join(copyRoot, 'scripts', 'build-client.mjs')]);
  } finally {
    rmSync(copyRoot, { recursive: true, force: true });
  }
}

/**
 * T4.1b M1 probe, made race-free by M3: adds a reachable module under the
 * COPIED `src/client/editor/**` (imported by the copied entry), runs the real
 * build on the copy and never touches the workspace. The real artifacts must
 * stay byte-identical on failure (asserted by the callers).
 */
function runBuildWithInjectedEditorModule(probeSource: string): RunResult {
  return runBuildWithProbeCopy((copyRoot) => {
    const editorDir = join(copyRoot, 'src', 'client', 'editor');
    writeFileSync(join(editorDir, 'zz-t41b-forbidden-probe.js'), probeSource + '\n', 'utf8');
    const indexFile = join(editorDir, 'index.js');
    writeFileSync(indexFile, "import './zz-t41b-forbidden-probe.js';\n" + readFileSync(indexFile, 'utf8'), 'utf8');
  });
}

/** M3/M1: adds an extra fragment file to a copied client feature/bridge dir and runs the real build on the copy. */
function runBuildWithInjectedFragment(dirName: string, fileName: string, source: string): RunResult {
  return runBuildWithProbeCopy((copyRoot) => {
    writeFileSync(join(copyRoot, 'src', 'client', dirName, fileName), source + '\n', 'utf8');
  });
}

/** No probe/staging files may exist in the workspace: probes only ever live in the removed temp copy. */
function workspaceProbeFiles(): string[] {
  return [
    join(PLUGIN_ROOT, 'src', 'client', 'editor', 'zz-t41b-forbidden-probe.js'),
    join(PLUGIN_ROOT, 'src', 'client', 'bridge', 'zz-t41b-fetch-probe.js'),
    join(PLUGIN_ROOT, 'src', 'client', 'canvas-text', 'zz-t46-iframe-probe.js'),
  ].filter((file) => existsSync(file));
}

describe('forbidden-token allowlist and network gate (T4.1b M1)', () => {
  // Script-source spellings: the build script stores the contexts as JS string
  // literals (the single quote in `url('data:…` is escaped there), so these are
  // the exact raw-text fragments that `readFileSync(BUILD_SCRIPT)` returns.
  const ALLOWLIST_CONTEXTS = [
    ".cm-highlightTab\":{backgroundImage:`url(\\'data:image/svg+xml,<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"200\" height=\"20\">",
        'i:T,iframe:{attrs:{src:null,srcdoc:null',
    '"h6","hr","html","i","iframe","img","input","ins"',
    'typeof document=="object"&&document.body){',
    '{let{style:n}=document.body,e=[],t=new Set',
  ];

  it('build script pins every allowed raw occurrence by exact context and count (1× http://, 2× iframe, 2× document.body)', () => {
    const script = readFileSync(BUILD_SCRIPT, 'utf8');
    // The allowlist data is real source data, not prose: every pinned raw context is in the script...
    for (const context of ALLOWLIST_CONTEXTS) {
      expect(script, `build allowlist contains context ${context}`).toContain(context);
    }
    // ...with explicit counts and package attribution.
    expect(script).toMatch(/token:\s*'http:\/\/',\s*\n\s*count:\s*1,/);
    expect(script).toMatch(/token:\s*'iframe',\s*\n\s*count:\s*2,/);
    expect(script).toMatch(/token:\s*'document\.body',\s*\n\s*count:\s*2,/);
    expect(script).toContain("source: '@codemirror/view'");
    expect(script).toContain("source: '@codemirror/lang-html + @codemirror/lang-css'");
    expect(script).toContain("source: '@codemirror/lang-css'");
    // The three equivalent escapes are declared.
    for (const pair of ["'http://': 'http:\\\\/\\\\/'", "iframe: 'i\\\\u0066rame'", "'document.body': 'document[\"body\"]'"]) {
      expect(script, `escape map entry ${pair}`).toContain(pair);
    }
  });

  it('allowlisted occurrences are escaped in place (raw tokens gone; equivalent escaped literals present in editor.bundle.js and client.js)', () => {
    const editorText = firstEditorDist.toString('utf8');
    const clientText = firstDist.toString('utf8');
    for (const forbidden of ['@deepseek-ai/', 'http://', 'https://', 'document.body', 'eval(', 'new Function', 'iframe', '@deepseek-ai/dsh-client-ui-primitives']) {
      expect(editorText, `editor.bundle.js must not contain ${forbidden}`).not.toContain(forbidden);
      expect(clientText, `dist/client.js must not contain ${forbidden}`).not.toContain(forbidden);
    }
    // Escaped allowlisted occurrences, with exact counts.
    expect(countOf(editorText, 'http:\\/\\/')).toBe(1);
    expect(countOf(editorText, 'i\\u0066rame')).toBe(2);
    expect(countOf(editorText, 'document["body"]')).toBe(2);
    // ...in their original third-party contexts (allowlist-only rewriting, no other rewrite happened).
    expect(editorText).toContain('.cm-highlightTab":{backgroundImage:`url(\'data:image/svg+xml,<svg xmlns="http:\\/\\/www.w3.org/2000/svg" width="200" height="20">');
    expect(editorText).toContain('i:T,i\\u0066rame:{attrs:{src:null,srcdoc:null');
    expect(editorText).toContain('"h6","hr","html","i","i\\u0066rame","img","input","ins"');
    expect(editorText).toContain('typeof document=="object"&&document["body"]){');
    expect(editorText).toContain('{let{style:n}=document["body"],e=[],t=new Set');
    // The final client bundle embeds the same escaped editor IIFE.
    expect(clientText).toContain('i:T,i\\u0066rame:{attrs:{src:null,srcdoc:null');
    expect(clientText).toContain('typeof document=="object"&&document["body"]){');
  });

  it('escaped literals are semantically identical at runtime: `i\\u0066rame` key === \'iframe\', same SVG namespace URI, document["body"] === document.body', () => {
    const editorText = firstEditorDist.toString('utf8');
    // 1. The HTML schema key: the exact literal text from the bundle evaluates to the key 'iframe'.
    const keyLiteral = 'i\\u0066rame';
    expect(editorText).toContain(keyLiteral + ':{attrs:{src:null,srcdoc:null');
    const keySandbox: Record<string, unknown> = {};
    runInNewContext('result = Object.keys({' + keyLiteral + ': 1})[0];', keySandbox);
    expect(keySandbox['result']).toBe('iframe');
    // In the CSS tag list the same literal is a plain string value.
    const listSandbox: Record<string, unknown> = {};
    runInNewContext('result = ["i\\u0066rame"][0];', listSandbox);
    expect(listSandbox['result']).toBe('iframe');
    // 2. The SVG namespace: the exact escaped literal from the bundle evaluates to the original URI.
    const tabAt = editorText.indexOf('.cm-highlightTab');
    expect(tabAt).toBeGreaterThan(-1);
    const xmlnsAt = editorText.indexOf('xmlns="', tabAt);
    expect(xmlnsAt).toBeGreaterThan(-1);
    const uriStart = xmlnsAt + 'xmlns="'.length;
    const uriEnd = editorText.indexOf('"', uriStart);
    const uriLiteral = editorText.slice(uriStart, uriEnd);
    expect(uriLiteral).toBe('http:\\/\\/www.w3.org/2000/svg');
    const uriSandbox: Record<string, unknown> = {};
    runInNewContext('result = "' + uriLiteral + '";', uriSandbox);
    expect(uriSandbox['result']).toBe('http://www.w3.org/2000/svg');
    // 3. `document["body"]` is the same property access as `document.body`.
    const bodySandbox: Record<string, unknown> = { document: { body: { style: { color: 'red' } } } };
    runInNewContext('result = document["body"] === document.body && document["body"].style.color;', bodySandbox);
    expect(bodySandbox['result']).toBe('red');
    expect(countOf(editorText, 'document["body"]')).toBe(2);
  });

  it('post-gate: no fetch(/XMLHttpRequest/iframe-creation in the editor IIFE; in the client bundle only the state-poll and UI-command fetch( calls remain', () => {
    const editorText = firstEditorDist.toString('utf8');
    const clientText = firstDist.toString('utf8');
    for (const pattern of ['fetch(', 'XMLHttpRequest', 'createElement("iframe")', "createElement('iframe')"]) {
      expect(editorText, `editor.bundle.js must not contain ${pattern}`).not.toContain(pattern);
    }
    for (const pattern of ['XMLHttpRequest', 'createElement("iframe")', "createElement('iframe')"]) {
      expect(clientText, `dist/client.js must not contain ${pattern}`).not.toContain(pattern);
    }
    // Exactly two fetch( calls in the final bundle: the same-origin state poll and
    // the UI-command POST (both in 20-transport.js). Their call sites are pinned
    // by context; esbuild's frequency-based local names are not part of the pin.
    expect(countOf(clientText, 'fetch(')).toBe(2);
    expect(countOf(clientText, 'await fetch(STATE_URL,')).toBe(1);
    expect(countOf(clientText, 'await fetch(UI_COMMAND_URL,')).toBe(1);
    expect(clientText).not.toContain('const response = await fetch(STATE_URL, options);');
    const script = readFileSync(BUILD_SCRIPT, 'utf8');
    for (const call of [
      "assertNoForbiddenTokens(editorText, 'editor bundle')",
      "assertNoForbiddenTokens(output, 'client bundle')",
      "assertNoBannedPatterns(raw, 'editor bundle (raw esbuild output)', EDITOR_BANNED_PATTERNS)",
      "assertNoBannedPatterns(editorText, 'editor bundle', EDITOR_BANNED_PATTERNS)",
      "assertNoBannedPatterns(output, 'client bundle', BANNED_PATTERNS_EVERYWHERE)",
      'assertClientFetchAllowlist(output)',
    ]) {
      expect(script, `post-gate call ${call}`).toContain(call);
    }
  });

  it('an extra `iframe`/`http://` in src/client/editor/** fails the real build with the token, counts and raw context; artifacts stay untouched', () => {
    const distBefore = readDist();
    const editorBefore = readFileSync(EDITOR_DIST_FILE);
    try {
      const result = runBuildWithInjectedEditorModule(
        ["globalThis.__t41bProbeIframe = 'iframe';", "globalThis.__t41bProbeUrl = 'http://example.invalid/x';"].join('\n'),
      );
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain('editor bundle forbidden-token allowlist failed');
      expect(result.stderr).toContain('"iframe"');
      expect(result.stderr).toContain('"http://"');
      // The injected raw context is listed; the counts show 3× iframe / 2× http://.
      expect(result.stderr).toContain('__t41bProbeIframe');
      expect(result.stderr).toContain('__t41bProbeUrl');
      expect(result.stderr).toContain('raw output has 3');
      expect(result.stderr).toContain('raw output has 2');
      // A failed allowlist scan never publishes: both artifacts are byte-identical.
      expect(readDist().equals(distBefore)).toBe(true);
      expect(readFileSync(EDITOR_DIST_FILE).equals(editorBefore)).toBe(true);
    } finally {
      // M3: the probe only ever existed in the removed temp copy — the workspace was never modified.
      expect(workspaceProbeFiles()).toEqual([]);
      expect(readFileSync(EDITOR_INDEX, 'utf8')).not.toContain('zz-t41b-forbidden-probe');
    }
    // The normal build works again and is deterministic (same bytes).
    const rebuilt = runBuild();
    expect(rebuilt.status, rebuilt.stderr).toBe(0);
    expect(readDist().equals(distBefore)).toBe(true);
    expect(readFileSync(EDITOR_DIST_FILE).equals(editorBefore)).toBe(true);
  });

  it('banned network/frame-creation primitives injected into src/client/editor/** fail the real build', () => {
    const result = runBuildWithInjectedEditorModule(
      [
        "globalThis.__t41bProbeFetch = 'fetch(';",
        "globalThis.__t41bProbeXhr = 'XMLHttpRequest';",
        'globalThis.__t41bProbeFrame = \'createElement("iframe")\';',
      ].join('\n'),
    );
    try {
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain('banned network/frame-creation patterns');
      expect(result.stderr).toContain('fetch(');
      expect(result.stderr).toContain('XMLHttpRequest');
      expect(result.stderr).toContain('createElement');
      expect(result.stderr).toContain('__t41bProbeFetch');
    } finally {
      expect(workspaceProbeFiles()).toEqual([]);
      expect(readFileSync(EDITOR_INDEX, 'utf8')).not.toContain('zz-t41b-forbidden-probe');
    }
  });

  it('an extra fetch( outside the allowlisted state/UI requests in the final client bundle fails the build (probe in a temp copy, M3)', () => {
    const distBefore = readDist();
    const result = runBuildWithInjectedFragment('bridge', 'zz-t41b-fetch-probe.js', "globalThis.__t41bFetchProbe = fetch('x');");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain('client bundle network gate failed');
    expect(result.stderr).toContain('fetch( outside the allowlist');
    expect(result.stderr).toContain('__t41bFetchProbe');
    expect(readDist().equals(distBefore)).toBe(true);
    expect(workspaceProbeFiles()).toEqual([]);
  });

  it('M1: client-bundle iframe allowlist pins the canvas-text sanitizer literal (count 1, exact context, source) and escapes it in place; runtime key stays iframe', () => {
    const script = readFileSync(BUILD_SCRIPT, 'utf8');
    for (const token of ['CLIENT_TOKEN_ALLOWLIST', 'CLIENT_TOKEN_ESCAPES', 'escapeClientAllowlistedTokens', 'escapeClientAllowlistedTokens(clientMinRaw)', 'minifyClientFragments', 'CLIENT_MINIFY_OPTIONS']) {
      expect(script, `build script contains ${token}`).toContain(token);
    }
    expect(script).toContain("source: 'src/client/canvas-text/sanitize.js (PRS_CT_DROP_TAGS: dangerous embedded-frame subtree)'");
    // T4.6: the token gate runs AFTER minify — the pinned context is the minified one.
    expect(script).toContain("context: 'iframe:!0,object:!0'");
    expect(script).toContain("iframe: 'i\\\\u0066rame'");
    // The sanitizer source lists the tag literally in PRS_CT_DROP_TAGS (no char-code obfuscation).
    const sanitize = readFileSync(join(PLUGIN_ROOT, 'src', 'client', 'canvas-text', 'sanitize.js'), 'utf8');
    expect(sanitize).toContain('iframe: true,');
    expect(sanitize).not.toContain('fromCharCode');
    const clientText = firstDist.toString('utf8');
    // No raw literal anywhere in the final bundle; the allowlisted occurrence exists only in escaped form.
    expect(countOf(clientText, 'iframe')).toBe(0);
    expect(countOf(clientText, 'i\\u0066rame')).toBe(3); // 2× editor allowlist + 1× client allowlist
    expect(clientText).toContain('script:!0,style:!0,i\\u0066rame:!0,object:!0');
    expect(clientText).not.toContain('iframe:!0');
    // `i\u0066rame` === 'iframe' as a property key (same runtime drop-list key).
    const keySandbox: Record<string, unknown> = {};
    runInNewContext('result = Object.keys({i\\u0066rame: true})[0];', keySandbox);
    expect(keySandbox['result']).toBe('iframe');
    // The final post-gate still scans the whole assembled bundle.
    expect(script).toContain("assertNoForbiddenTokens(output, 'client bundle')");
  });

  it('M1: an extra `iframe` injected into src/client/canvas-text/** fails the real build with the client-bundle allowlist error; artifacts stay untouched', () => {
    const distBefore = readDist();
    const editorBefore = readFileSync(EDITOR_DIST_FILE);
    const result = runBuildWithInjectedFragment('canvas-text', 'zz-t46-iframe-probe.js', "globalThis.__t46ProbeFrame = 'iframe';");
    expect(result.status, result.stdout + result.stderr).not.toBe(0);
    expect(result.stderr).toContain('client bundle forbidden-token allowlist failed');
    expect(result.stderr).toContain('"iframe"');
    expect(result.stderr).toContain('raw output has 2'); // 1 allowlisted sanitizer key + 1 injected
    expect(result.stderr).toContain('__t46ProbeFrame');
    // A failed allowlist scan never publishes and never dirties the workspace.
    expect(readDist().equals(distBefore)).toBe(true);
    expect(readFileSync(EDITOR_DIST_FILE).equals(editorBefore)).toBe(true);
    expect(workspaceProbeFiles()).toEqual([]);
    // The real build still succeeds afterwards and is byte-identical.
    const rebuilt = runBuild();
    expect(rebuilt.status, rebuilt.stderr).toBe(0);
    expect(readDist().equals(distBefore)).toBe(true);
    expect(readFileSync(EDITOR_DIST_FILE).equals(editorBefore)).toBe(true);
    expect(workspaceProbeFiles()).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* VM loading + slot registration (T2.3/T2.4)                                  */
/* -------------------------------------------------------------------------- */

interface LoaderCapture {
  id?: unknown;
  factory?: (require: (name: string) => unknown) => unknown;
}

interface ClientPlugin {
  inject: unknown;
  apply: (ctx: unknown) => void;
}

interface FakeReact {
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => { type: unknown; props: unknown; children: unknown[] };
  Fragment: symbol;
  useState: () => never;
  useEffect: () => never;
  useRef: () => never;
  useMemo: () => never;
  useCallback: () => never;
}

interface LocaleRegistration {
  ns: string;
  lang: string;
  dict: Record<string, unknown>;
  disposed: boolean;
}

interface SlotRegistration {
  opts: Record<string, unknown>;
  component: unknown;
}

interface FakeLocale {
  /** Real DSH `LocaleSnapshot` shape: `{active, locales, revision}` (T2.6 M4). */
  getLocale: () => { active: string; locales: { id: string; label: string }[]; revision: number };
  register: (ns: string, lang: string, dict: Record<string, unknown>) => () => void;
  bind: (ns: string) => (key: string) => string;
}

interface FakeSlots {
  inject: (owner: string, callback: () => unknown) => () => void;
  register: (opts: Record<string, unknown>, component: unknown) => () => void;
}

interface ClientFakeCtx {
  locale: FakeLocale;
  slots: FakeSlots;
  remote: { commands: { execute: ReturnType<typeof vi.fn> } };
  layout: { selectPanel: ReturnType<typeof vi.fn> };
  get: (name: string) => unknown;
  effect: (callback: () => unknown, label?: string) => unknown;
}

/**
 * Runs `dist/client.js` in a fresh VM context, captures the module registered
 * through `window.__ModuleLoader__.load` and returns the factory result.
 */
function loadClientInVm(): { code: string; captured: LoaderCapture; plugin: ClientPlugin; required: string[] } {
  // Built once in beforeAll into `firstDist`: VM tests never race with a
  // concurrent rebuild of the same (deterministic) artifact.
  const code = firstDist.toString('utf8');
  let captured: LoaderCapture | null = null;
  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(cap: LoaderCapture): void {
          captured = cap;
        },
      },
    },
  };
  runInNewContext(code, sandbox);
  if (captured === null) throw new Error('dist/client.js did not call window.__ModuleLoader__.load');
  const loaded: LoaderCapture = captured;
  if (typeof loaded.factory !== 'function') throw new Error('__ModuleLoader__.load captured no factory');

  // If the factory/apply ever called a hook, the test must fail: the real React
  // hooks are only valid inside a component render.
  const hookNotAvailable = (hook: string): never => {
    throw new Error(`React.${hook} must not be called while loading the plugin factory or applying it`);
  };
  const fakeReact: FakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    Fragment: Symbol('Fragment'),
    useState: () => hookNotAvailable('useState'),
    useEffect: () => hookNotAvailable('useEffect'),
    useRef: () => hookNotAvailable('useRef'),
    useMemo: () => hookNotAvailable('useMemo'),
    useCallback: () => hookNotAvailable('useCallback'),
  };
  const fakeReactDom = { createPortal: (node: unknown, target: unknown) => ({ node, target }) };
  const required: string[] = [];
  const fakeRequire = (name: string): unknown => {
    required.push(name);
    if (name === 'react') return fakeReact;
    if (name === 'react-dom') return fakeReactDom;
    throw new Error(`unexpected require('${name}') in the client bundle`);
  };
  const plugin = loaded.factory(fakeRequire) as ClientPlugin;
  return { code, captured: loaded, plugin, required };
}

function makeClientFakeCtx(active: 'ru' | 'en' = 'ru'): {
  fakeCtx: ClientFakeCtx;
  localeRegistrations: LocaleRegistration[];
  slotRegistrations: SlotRegistration[];
  injectedOwners: string[];
  injectedDisposed: string[];
  effectLabels: string[];
  disposers: (() => unknown)[];
} {
  const localeRegistrations: LocaleRegistration[] = [];
  const slotRegistrations: SlotRegistration[] = [];
  const injectedOwners: string[] = [];
  const injectedDisposed: string[] = [];
  const effectLabels: string[] = [];
  const disposers: (() => unknown)[] = [];

  const locale: FakeLocale = {
    getLocale: () => ({
      active,
      locales: [
        { id: 'en', label: 'English' },
        { id: 'ru', label: 'Русский' },
      ],
      revision: 0,
    }),
    register(ns, lang, dict) {
      const record: LocaleRegistration = { ns, lang, dict, disposed: false };
      localeRegistrations.push(record);
      return () => {
        record.disposed = true;
      };
    },
    bind(ns) {
      return (key) => {
        const record = localeRegistrations.find((item) => item.ns === ns && item.lang === active);
        const value = record?.dict[key];
        return typeof value === 'string' ? value : key;
      };
    },
  };
  const slots: FakeSlots = {
    inject(owner, callback) {
      injectedOwners.push(owner);
      const dispose = callback();
      return () => {
        injectedDisposed.push(owner);
        if (typeof dispose === 'function') dispose();
      };
    },
    register(opts, component) {
      const record: SlotRegistration = { opts, component };
      slotRegistrations.push(record);
      return () => {
        const index = slotRegistrations.indexOf(record);
        if (index !== -1) slotRegistrations.splice(index, 1);
      };
    },
  };
  const commands = { execute: vi.fn() };
  const selectPanel = vi.fn();
  const fakeCtx: ClientFakeCtx = {
    locale,
    slots,
    remote: { commands },
    layout: { selectPanel },
    get(name: string): unknown {
      if (name === 'locale') return locale;
      if (name === 'slots') return slots;
      return null;
    },
    effect(callback, label) {
      effectLabels.push(label ?? '');
      const disposer = callback();
      if (typeof disposer === 'function') disposers.push(disposer as () => unknown);
      return disposer;
    },
  };
  return { fakeCtx, localeRegistrations, slotRegistrations, injectedOwners, injectedDisposed, effectLabels, disposers };
}

describe('VM loading and slot registration (T2.3/T2.4)', () => {
  it('factory requires only react/react-dom, does not call hooks and exposes inject/apply', () => {
    const { captured, plugin, required } = loadClientInVm();
    expect(captured.id).toBe('@madteacher/dsh-presentation-studio');
    expect(required.sort()).toEqual(['react', 'react-dom']);
    expect(Array.isArray(plugin.inject)).toBe(true);
    expect([...(plugin.inject as unknown[])].sort()).toEqual(
      ['remote', 'remote:commands', 'slots', 'uiSession', 'uiSession:sessionStatus'].sort(),
    );
    expect(plugin.inject).toHaveLength(5);
    expect(typeof plugin.apply).toBe('function');
  });

  it('apply registers ru/en dictionaries and the conversation.view tab through ctx.effect, without remote calls', () => {
    const { plugin } = loadClientInVm();
    const host = makeClientFakeCtx();
    expect(() => plugin.apply(host.fakeCtx)).not.toThrow();

    // Dictionaries: ns presentation-studio, ru and en, with the required strings.
    expect(host.localeRegistrations.map((item) => [item.ns, item.lang])).toEqual([
      ['presentation-studio', 'ru'],
      ['presentation-studio', 'en'],
    ]);
    const ru = host.localeRegistrations[0]?.dict ?? {};
    const en = host.localeRegistrations[1]?.dict ?? {};
    expect(ru['panel']).toBe('Презентации');
    expect(en['panel']).toBe('Presentations');
    expect(Object.keys(ru).length).toBeGreaterThan(10);
    expect(Object.keys(en).length).toBeGreaterThan(10);

    // One slot: conversation.view, injected through ctx.slots.inject.
    expect(host.injectedOwners).toEqual(['conversation.view']);
    expect(host.slotRegistrations.map((item) => item.opts['name'])).toEqual(['conversation.view']);
    const view = host.slotRegistrations[0];
    if (view === undefined) throw new Error('the conversation.view registration must be present');

    expect(view.opts).toMatchObject({ name: 'conversation.view', id: 'presentations', order: 20 });
    expect(typeof view.opts['label']).toBe('function');
    expect((view.opts['label'] as () => unknown)()).toBe('Презентации');
    expect(typeof view.component).toBe('function');

    // Two effects with explicit labels; no remote command, no focus stealing.
    expect(host.effectLabels).toEqual(['presentation-studio: locale', 'presentation-studio: conversation.view']);
    expect(host.disposers).toHaveLength(2);
    expect(host.fakeCtx.remote.commands.execute).not.toHaveBeenCalled();
    expect(host.fakeCtx.layout.selectPanel).not.toHaveBeenCalled();

    // Disposers run cleanly and remove dictionaries and slot entries.
    for (const dispose of host.disposers.splice(0).reverse()) {
      expect(() => dispose()).not.toThrow();
    }
    expect(host.slotRegistrations).toHaveLength(0);
    expect(host.localeRegistrations.every((item) => item.disposed)).toBe(true);
    expect([...host.injectedDisposed].sort()).toEqual(['conversation.view']);
  });

  it('the client bundle stays idempotent after VM loading: a repeated build keeps the same bytes', () => {
    const before = sha256(readDist());
    const rebuild = runBuild();
    expect(rebuild.status).toBe(0);
    expect(rebuild.stderr).toBe('');
    expect(sha256(readDist())).toBe(before);
    expect(rebuild.stdout).toContain('@madteacher/dsh-presentation-studio');
    expect(existsSync(DIST_FILE)).toBe(true);
  });

  it('reads the real DSH LocaleSnapshot: {active:"en"} → English t() and label(); legacy {id} still works', () => {
    // Real DSH (`@deepseek-ai/dsh-client-locale`) `getLocale()` returns
    // `LocaleSnapshot {active, locales, revision}` — there is no `id` field.
    // T2.6 M4: the translator reads `active ?? id`; the old `{id}` fake hid the bug.
    const prelude = readFileSync(join(PLUGIN_ROOT, 'src', 'client', 'parts', '00-prelude.js'), 'utf8');
    const sandbox: Record<string, unknown> = { console };
    runInNewContext(prelude + '\nglobalThis.__prsPrelude = { DICT: DICT, prsCreateTranslator: prsCreateTranslator };', sandbox);
    const preludeApi = sandbox['__prsPrelude'] as {
      DICT: { ru: Record<string, string>; en: Record<string, string> };
      prsCreateTranslator: (locale: unknown) => (key: string, ...args: unknown[]) => string;
    };

    // ru and en dictionaries carry the same keys (no missing translation falls back to Russian on en).
    expect(Object.keys(preludeApi.DICT.en).sort()).toEqual(Object.keys(preludeApi.DICT.ru).sort());
    expect(preludeApi.DICT.en['sevError']).toBe('error');
    expect(preludeApi.DICT.en['sevWarn']).toBe('warning');
    expect(preludeApi.DICT.ru['sevError']).toBe('ошибка');
    expect(preludeApi.DICT.ru['sevWarn']).toBe('предупреждение');
    // The E300 hint no longer advertises the UI-unavailable `allowErrors`.
    expect(preludeApi.DICT.ru['exportE300Hint']).not.toContain('allowErrors');
    expect(preludeApi.DICT.en['exportE300Hint']).not.toContain('allowErrors');

    const makeLocale = (snapshot: unknown) => ({
      getLocale: () => snapshot,
      register: () => () => {},
      bind: () => (key: string) => key,
    });
    const enSnapshot = {
      active: 'en',
      locales: [
        { id: 'en', label: 'English' },
        { id: 'ru', label: 'Русский' },
      ],
      revision: 0,
    };
    const tEn = preludeApi.prsCreateTranslator(makeLocale(enSnapshot));
    expect(tEn('send')).toBe('To agent context');
    expect(tEn('openInBrowser')).toBe('Open in browser');
    expect(tEn('sevWarn')).toBe('warning');
    expect(tEn('panel')).toBe('Presentations');

    const ruSnapshot = { active: 'ru', locales: enSnapshot.locales, revision: 3 };
    const tRu = preludeApi.prsCreateTranslator(makeLocale(ruSnapshot));
    expect(tRu('send')).toBe('В контекст агента');
    expect(tRu('panel')).toBe('Презентации');

    // Backward compatibility with the old `{id}` shape and string snapshots.
    expect(preludeApi.prsCreateTranslator(makeLocale({ id: 'en' }))('send')).toBe('To agent context');
    expect(preludeApi.prsCreateTranslator(makeLocale('en'))('send')).toBe('To agent context');
    // Unknown locale falls back to Russian, never to raw keys.
    expect(preludeApi.prsCreateTranslator(makeLocale({ active: 'de', locales: [], revision: 0 }))('send')).toBe('В контекст агента');

    // `label()` of the sidebar entry is English with the real en snapshot.
    const { plugin } = loadClientInVm();
    const host = makeClientFakeCtx('en');
    expect(() => plugin.apply(host.fakeCtx)).not.toThrow();
    const sidebar = host.slotRegistrations[0];
    if (sidebar === undefined) throw new Error('sidebar registration missing');
    expect(typeof sidebar.opts['label']).toBe('function');
    expect((sidebar.opts['label'] as () => unknown)()).toBe('Presentations');
  });

  it('prod bundle keeps the required dist markers for the T2.4 bridge seam', () => {
    const code = firstDist.toString('utf8');
    for (const token of ['useSelectionBridge', 'highlighted', 'setNotice', 'selectionSent', 'selectionFailed']) {
      expect(code, `dist contains ${token}`).toContain(token);
    }
    expect(code).toMatch(/prsExtensions\.bridge\s*=\s*useSelectionBridge/);
  });
});

afterAll(() => {
  // Nothing to close: no browser, no service, no temp files; `dist/client.js` is
  // the build artifact the `plugin-build` layer is meant to produce.
});
