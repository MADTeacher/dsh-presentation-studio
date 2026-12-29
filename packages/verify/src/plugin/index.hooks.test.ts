/**
 * T2.6 M3 — resolve-hook isolation of the plain-ESM plugin entry `index.js`.
 *
 * `registerHooks` is process-global in Node. Before T2.6 the hook rewrote any
 * relative `.js` import from ANY `file:` parent outside `node_modules`
 * (`./helper.js` → `./helper.ts`), so an unrelated plugin in the same DSH
 * process silently switched to a `.ts` sibling. The gate-2 probe reproduced
 * exactly that.
 *
 * These tests run the real `packages/plugin-dsh/index.js` in a FRESH child
 * Node process (hooks are process-global; a child gives an isolated module
 * graph) with a foreign plugin in a temp directory outside the workspace:
 * - before the plugin is imported the foreign module loads `helper.js`;
 * - after `index.js` registers its hooks the foreign module still loads
 *   `helper.js` (never `helper.ts`);
 * - `@prs/core` is NOT aliased for the foreign module (plain resolution fails
 *   with ERR_MODULE_NOT_FOUND);
 * - the plugin itself still loads: `src/index.ts` → host sources (relative
 *   `.js` → `.ts` rewrite under the plugin root) and `@prs/core`/`@prs/runtime`
 *   aliases work, so `Config`/`registerRoutes` and host exports are available.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const PLUGIN_ENTRY = join(PLUGIN_ROOT, 'index.js');
const HOST_ENTRY = join(PLUGIN_ROOT, 'src', 'host', 'index.ts');

interface ChildReport {
  before: string;
  beforeExtensionless: string;
  after: string;
  pluginExports: string[];
  aliasBlocked: string;
  hostExports: number;
  configKeys: string[] | null;
  hostConfigValid: boolean;
  rewrittenRelative: string;
}

let tempDir = '';
let foreignDir = '';
let childRun: { status: number | null; stdout: string; stderr: string; report: ChildReport };

beforeAll(() => {
  tempDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-t26-hooks-')));
  foreignDir = join(tempDir, 'foreign-plugin');
  mkdirSync(foreignDir, { recursive: true });
  // The exact shape from the review probe: a real `.js` and a decoy `.ts`.
  writeFileSync(join(foreignDir, 'helper.js'), 'export const picked = "helper.js (real JS)";\n');
  writeFileSync(join(foreignDir, 'helper.ts'), 'export const picked: string = "helper.ts (unrelated TS file)";\n');
  writeFileSync(join(foreignDir, 'entry.mjs'), 'import { picked } from "./helper.js";\nexport { picked };\n');
  writeFileSync(join(foreignDir, 'alias-probe.mjs'), 'import "@prs/core";\nexport const aliased = true;\n');
  // A second foreign module with an extensionless relative import must also stay untouched.
  writeFileSync(join(foreignDir, 'helper-extensionless.ts'), 'export const picked: string = "helper-extensionless.ts";\n');
  writeFileSync(join(foreignDir, 'extensionless.mjs'), 'import { picked } from "./helper-extensionless.js";\nexport { picked };\n');

  const runner = [
    "import { pathToFileURL } from 'node:url';",
    `const pluginUrl = pathToFileURL(${JSON.stringify(PLUGIN_ENTRY)}).href;`,
    `const hostUrl = pathToFileURL(${JSON.stringify(HOST_ENTRY)}).href;`,
    `const entryUrl = pathToFileURL(${JSON.stringify(join(foreignDir, 'entry.mjs'))}).href;`,
    `const aliasUrl = pathToFileURL(${JSON.stringify(join(foreignDir, 'alias-probe.mjs'))}).href;`,
    `const extUrl = pathToFileURL(${JSON.stringify(join(foreignDir, 'extensionless.mjs'))}).href;`,
    'const before = (await import(entryUrl)).picked;',
    'let beforeExtensionless = "resolved";',
    'try { await import(extUrl); } catch (error) { beforeExtensionless = "error:" + (error && error.code ? error.code : String(error)); }',
    'const mod = await import(pluginUrl);',
    'const after = (await import(entryUrl + "?fresh")).picked;',
    'let aliasBlocked = "resolved";',
    'try { await import(aliasUrl); } catch (error) { aliasBlocked = error && error.code ? error.code : String(error); }',
    'const host = await import(hostUrl);',
    'const validated = host.Config["~standard"].validate({});',
    'let rewrittenRelative = "n/a";',
    'try { rewrittenRelative = (await import(extUrl + "?fresh")).picked; } catch (error) { rewrittenRelative = "error:" + (error && error.code ? error.code : String(error)); }',
    'console.log(JSON.stringify({ before, beforeExtensionless, after, pluginExports: Object.keys(mod).sort(), aliasBlocked, hostExports: Object.keys(host).length, configKeys: validated && validated.value ? Object.keys(validated.value).sort() : null, hostConfigValid: !!(validated && validated.value), rewrittenRelative }));',
    '',
  ].join('\n');
  writeFileSync(join(tempDir, 'runner.mjs'), runner);
  // One child process: hooks are process-global and the report is deterministic.
  childRun = runChild();
});

afterAll(() => {
  if (tempDir !== '') rmSync(tempDir, { recursive: true, force: true });
});

function runChild(): { status: number | null; stdout: string; stderr: string; report: ChildReport } {
  const result = spawnSync(process.execPath, [join(tempDir, 'runner.mjs')], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 50_000,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  const line = stdout
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter((item) => item.startsWith('{'))
    .at(-1);
  if (line === undefined) throw new Error(`child produced no JSON report. status=${String(result.status)} stderr=${stderr} stdout=${stdout}`);
  return { status: result.status, stdout, stderr, report: JSON.parse(line) as ChildReport };
}

describe('index.js resolve-hook isolation (T2.6 M3)', () => {
  it('a foreign module outside the package keeps importing helper.js after the plugin hooks are registered', () => {
    const { status, stderr, report } = childRun;
    expect(status, stderr).toBe(0);
    // Before the plugin: plain Node resolution.
    expect(report.before).toBe('helper.js (real JS)');
    // After index.js registered its hooks: still the real JavaScript sibling, never helper.ts.
    expect(report.after).toBe('helper.js (real JS)');
    expect(report.after).not.toContain('helper.ts');
    // Extensionless/other foreign files are not rewritten either: helper-extensionless.js does not exist.
    expect(report.beforeExtensionless).toBe('error:ERR_MODULE_NOT_FOUND');
    expect(report.rewrittenRelative).toContain('error:');
    expect(report.rewrittenRelative).not.toContain('helper-extensionless.ts');
  });

  it('aliases (@prs/core, @prs/runtime) are not applied to foreign parents', () => {
    const { report } = childRun;
    expect(report.aliasBlocked).toBe('ERR_MODULE_NOT_FOUND');
  });

  it('the plugin itself still resolves its own .js→.ts imports and workspace aliases through the scoped hooks', () => {
    const { report, stdout } = childRun;
    expect(report.pluginExports).toEqual(['Config', 'PACKAGE_NAME', 'apply', 'inject']);
    expect(report.hostExports).toBeGreaterThan(30);
    expect(report.hostConfigValid).toBe(true);
    expect(report.configKeys).toEqual(['allowErrors', 'decksRoot', 'maxGuideChars', 'maxSelectionElements', 'versioning']);
    // Sanity: the report came from the real child process, not a stub.
    expect(stdout).toContain('"hostConfigValid":true');
  });

  it('the plugin sources really use .js specifiers for .ts files (so the scoped rewrite is exercised)', () => {
    // The host barrel imports './config.js' etc.; a successful host import above
    // proves the plugin-root rewrite. Keep this static guard so the test cannot
    // silently stop exercising the rewrite if specifiers are ever changed.
    const hostSource = readFileSync(HOST_ENTRY, 'utf8');
    expect(hostSource).toContain("from './config.js'");
    expect(hostSource).toContain("from './service.js'");
    // Foreign code stays untouched: the hook only checks parentURL against the
    // plugin + its linked workspace roots, not a blanket `file:` check.
    const entry = readFileSync(PLUGIN_ENTRY, 'utf8');
    expect(entry).toContain('isTrustedParent(parent)');
    expect(entry).toContain('isPluginParent(parent)');
    expect(entry).toContain('registerHooks');
  });
});
