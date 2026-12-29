import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isAllowed, readWorkspaceManifests, toAllowSet } from '../scripts/licenses.mjs';
import type { MirrorRow } from '../scripts/direct-deps.mjs';
import {
  collectDeclarations,
  evaluateDirectDeps,
  readMirror,
} from '../scripts/direct-deps.mjs';

// The real mirrors — the tests follow ADR-07 (via direct-deps.allowlist.json), not a copy.
const mirror = readMirror();
const licenseAllowed = toAllowSet(
  JSON.parse(readFileSync(new URL('../license-allowlist.json', import.meta.url), 'utf8')),
);
const manifests = readWorkspaceManifests();
const row = (name: string): MirrorRow => {
  const found = mirror.find((entry) => entry.name === name);
  if (!found) throw new Error(`no mirror row for ${name}`);
  return found;
};
const scriptDir = fileURLToPath(new URL('../scripts/', import.meta.url));
/** A manifest of a workspace package, typed for `collectDeclarations`. */
const pkg = (dir: string, manifest: object): { dir: string; manifest: unknown } => ({ dir, manifest });
/** The single violation of a synthetic case (asserted to be exactly one). */
function onlyViolation(result: ReturnType<typeof evaluateDirectDeps>) {
  expect(result.violations).toHaveLength(1);
  return result.violations[0]!;
}

describe('direct-deps gate: the current tree mirrors ADR-07', () => {
  it('passes with every declared dependency matched by a mirror row', () => {
    const result = evaluateDirectDeps(collectDeclarations(manifests), mirror, licenseAllowed);
    expect(result.violations).toEqual([]);
    expect(result.mirrorErrors).toEqual([]);
    expect(result.matched).toBe(result.mirrorSize - result.planned.length);
    expect(result.matched).toBeGreaterThan(0);
  });

  it('the mirror is the ADR-07 table after T7.1: 28 rows (T3.3 word-extractor/unpdf instead of mammoth/pdfjs-dist, @types/node present; esbuild + 9 CodeMirror packages declared by plugin-dsh; 12 runtime deps also declared by plugin-dsh)', () => {
    expect(mirror).toHaveLength(28);
    const names = mirror.map(({ name }) => name);
    expect(names).toContain('yaml');
    expect(names).not.toContain('js-yaml');
    expect(names).toContain('@types/node');
    expect(names).toContain('word-extractor');
    expect(names).toContain('unpdf');
    expect(names).not.toContain('mammoth');
    expect(names).not.toContain('pdfjs-dist');
    expect(names).toContain('esbuild');
    expect(mirror.find(({ name }) => name === 'esbuild')).toMatchObject({ version: '0.28.2', license: 'MIT', packages: ['plugin-dsh'] });
    for (const name of ['@codemirror/state', '@codemirror/view', '@codemirror/language', '@codemirror/commands', '@codemirror/search', '@codemirror/lang-html', '@codemirror/lang-css', '@codemirror/lang-javascript', '@lezer/highlight']) {
      expect(row(name), `${name} mirror row`).toMatchObject({ license: 'MIT', packages: ['plugin-dsh'] });
    }
    // T7.1: @madteacher/dsh-presentation-studio declares the 12 runtime packages in `dependencies`
    // (self-contained tarball), so ADR-07 lists plugin-dsh for them. Existing
    // rows keep their owners; only `playwright` gains verify's sibling plugin-dsh.
    const runtimeByPluginDsh: Readonly<Record<string, readonly string[]>> = {
      'reveal.js': ['runtime', 'plugin-dsh'],
      katex: ['core', 'plugin-dsh'],
      shiki: ['core', 'plugin-dsh'],
      parse5: ['core', 'plugin-dsh'],
      yaml: ['core', 'plugin-dsh'],
      mermaid: ['core', 'plugin-dsh'],
      'word-extractor': ['core', 'plugin-dsh'],
      unpdf: ['core', 'plugin-dsh'],
      '@mozilla/readability': ['core', 'plugin-dsh'],
      playwright: ['core', 'plugin-dsh', 'verify'],
      '@fontsource-variable/inter': ['core', 'plugin-dsh'],
      '@fontsource/jetbrains-mono': ['core', 'plugin-dsh'],
    };
    for (const [name, packages] of Object.entries(runtimeByPluginDsh)) {
      expect(row(name).packages, `${name} packages`).toEqual(packages);
    }
    // 12 runtime packages + 9 CodeMirror/@lezer dev packages + esbuild +
    // the 4 toolchain rows that list every package (typescript, @types/node, eslint, typescript-eslint).
    expect(mirror.filter((entry) => entry.packages.includes('plugin-dsh'))).toHaveLength(26);
    expect(new Set(names).size).toBe(names.length);
  });

  it('every mirror version equals the version pinned in package.json (criterion 2)', () => {
    const declared = new Map<string, string>();
    for (const { name, version, exempt } of collectDeclarations(manifests)) {
      if (exempt) continue;
      declared.set(name, version);
    }
    expect(declared.size).toBe(28);
    for (const [name, version] of declared) {
      expect(row(name).version, `${name}`).toBe(version);
    }
    expect(row('yaml')).toMatchObject({ version: '2.9.1', license: 'ISC', packages: ['core', 'plugin-dsh'] });
    expect(row('parse5')).toMatchObject({ version: '8.1.1', license: 'MIT', packages: ['core', 'plugin-dsh'] });
    expect(row('word-extractor')).toMatchObject({ version: '1.0.4', license: 'MIT', packages: ['core', 'plugin-dsh'] });
    expect(row('unpdf')).toMatchObject({ version: '3.1.0', license: 'MIT', packages: ['core', 'plugin-dsh'] });
    expect(row('@mozilla/readability')).toMatchObject({ version: '0.6.0', license: 'Apache-2.0', packages: ['core', 'plugin-dsh'] });
  });

  it('every mirror license is inside license-allowlist.json', () => {
    for (const entry of mirror) {
      expect(isAllowed(entry.license, licenseAllowed), `${entry.name}: ${entry.license}`).toBe(true);
    }
  });

  it('workspace packages are exempt: verify devDeps, core → @prs/runtime (export dependency) and plugin-dsh devDeps (T7.1: @prs/core + @prs/runtime)', () => {
    const declared = collectDeclarations(manifests);
    const workspaceNames = new Set(manifests.map(({ manifest }) => (manifest as { name?: string }).name).filter((name): name is string => typeof name === 'string'));
    const siblings = declared.filter(({ name }) => workspaceNames.has(name));
    expect(siblings.map(({ dir, name }) => `${dir}:${name}`).sort()).toEqual([
      'core:@prs/runtime',
      'plugin-dsh:@prs/core',
      'plugin-dsh:@prs/runtime',
      'verify:@madteacher/dsh-presentation-studio',
      'verify:@prs/cli',
      'verify:@prs/core',
      'verify:@prs/runtime',
    ]);
    expect(siblings.every(({ exempt }) => exempt)).toBe(true);
  });
});

describe('direct-deps gate: synthetic violations', () => {
  const core = (dependencies: Record<string, string>) => [pkg('core', { dependencies })];

  it('a dependency without a row in ADR-07 → FAILED', () => {
    const violation = onlyViolation(evaluateDirectDeps(collectDeclarations(core({ parse5: '8.1.1', 'tiny-helper': '1.0.0' })), mirror, licenseAllowed));
    expect(violation).toMatchObject({ name: 'tiny-helper', version: '1.0.0', dir: 'core', section: 'dependencies' });
    expect(violation.problem).toMatch(/not in ADR-07/);
  });

  it('a version that differs from ADR-07 → FAILED (even a newer patch)', () => {
    const violation = onlyViolation(evaluateDirectDeps(collectDeclarations(core({ parse5: '8.1.2' })), mirror, licenseAllowed));
    expect(violation.problem).toBe('version 8.1.2 does not match ADR-07 8.1.1');
  });

  it('a dependency declared in a package ADR-07 does not list for it → FAILED', () => {
    const violation = onlyViolation(evaluateDirectDeps(collectDeclarations([pkg('runtime', { dependencies: { parse5: '8.1.1' } })]), mirror, licenseAllowed));
    expect(violation.problem).toBe('package "runtime" is not listed for it in ADR-07 (allowed: core, plugin-dsh)');
  });

  it('a mirror row with a license outside the SPEC §18 allowlist → mirror error', () => {
    const bad: MirrorRow[] = [{ name: 'tiny-helper', version: '1.0.0', license: 'PSF-2.0', packages: ['core'] }];
    const { violations, mirrorErrors } = evaluateDirectDeps(collectDeclarations(core({ 'tiny-helper': '1.0.0' })), bad, licenseAllowed);
    expect(violations).toEqual([]);
    expect(mirrorErrors).toEqual(['row 1 tiny-helper@1.0.0: license "PSF-2.0" is outside license-allowlist.json']);
  });

  it('a planned ADR-07 row without any package.json → warning, not an error', () => {
    const result = evaluateDirectDeps(collectDeclarations(core({ parse5: '8.1.1' })), mirror, licenseAllowed);
    expect(result.violations).toEqual([]);
    expect(result.matched).toBe(1);
    expect(result.planned).toContain('word-extractor');
    expect(result.planned).toContain('unpdf');
    expect(result.planned).not.toContain('mammoth');
    expect(result.planned).not.toContain('pdfjs-dist');
    expect(result.planned).toContain('@codemirror/state');
    expect(result.planned).toHaveLength(mirror.length - 1);
    // `planned` carries bare names (scoped names keep their leading `@`), not `name@version (dir)`.
    for (const entry of result.planned) {
      expect(entry).not.toMatch(/@\d/);
      expect(entry).not.toContain(' (');
    }
  });

  it('a mirror row matched only by a wrong declaration is a violation, not "planned"', () => {
    const result = evaluateDirectDeps(collectDeclarations([pkg('runtime', { dependencies: { parse5: '8.1.1' } })]), mirror, licenseAllowed);
    expect(result.violations).toHaveLength(1);
    expect(result.planned).not.toContain('parse5');
  });

  it('@deepseek-ai/* peers are exempt (DSH packages are provided by the host); other scopes are not', () => {
    const manifests = [pkg('plugin-dsh', {
      peerDependencies: { '@deepseek-ai/cordis': '*' },
      devDependencies: { '@deepseek-ai/cordis': '*' },
    })];
    const declarations = collectDeclarations(manifests);
    expect(declarations.map(({ section, exempt }) => `${section}:${exempt}`)).toEqual(['devDependencies:false', 'peerDependencies:true']);
    const { violations } = evaluateDirectDeps(declarations, mirror, licenseAllowed);
    expect(violations.map(({ section }) => section)).toEqual(['devDependencies']);
  });

  it('readMirror rejects a malformed mirror', () => {
    expect(() => readMirror(fileURLToPath(new URL('../license-allowlist.json', import.meta.url)))).toThrow(/packages array/);
    expect(() => readMirror(join(scriptDir, 'no-such-file.json'))).toThrow(/cannot read/);
  });
});

// End-to-end: the CLI on a synthetic workspace tree, with the real mirror and license allowlist.
function runCliWithManifests(manifests: Record<string, object>): { status: number; stdout: string } {
  const dir = mkdtempSync(join(tmpdir(), 'prs-direct-deps-'));
  try {
    const packagesDir = join(dir, 'packages', 'verify', 'scripts');
    mkdirSync(packagesDir, { recursive: true });
    for (const file of ['licenses.mjs', 'licenses.d.mts', 'direct-deps.mjs', 'direct-deps.d.mts']) {
      writeFileSync(join(packagesDir, file), readFileSync(join(scriptDir, file)));
    }
    writeFileSync(join(dir, 'packages', 'verify', 'direct-deps.allowlist.json'), readFileSync(new URL('../direct-deps.allowlist.json', import.meta.url)));
    writeFileSync(join(dir, 'packages', 'verify', 'license-allowlist.json'), readFileSync(new URL('../license-allowlist.json', import.meta.url)));
    for (const [relative, manifest] of Object.entries(manifests)) {
      mkdirSync(join(dir, relative), { recursive: true });
      writeFileSync(join(dir, relative, 'package.json'), JSON.stringify(manifest));
    }
    const result = spawnSync(process.execPath, [join(packagesDir, 'direct-deps.mjs')], { encoding: 'utf8', windowsHide: true });
    return { status: result.status ?? -1, stdout: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('direct-deps gate: CLI on a synthetic workspace', () => {
  it('a tree inside ADR-07 → direct-deps: OK, with a warning for planned rows', () => {
    const result = runCliWithManifests({
      '.': { name: 'root', devDependencies: { typescript: '6.0.3', '@types/node': '26.6.12' } },
      'packages/core': { name: '@prs/core', dependencies: { parse5: '8.1.1', yaml: '2.9.1' } },
      'packages/verify': { name: '@prs/verify', devDependencies: { '@prs/core': 'workspace:*', vitest: '5.1.2' } },
    });
    expect(result.stdout).toContain('direct-deps: warning: 23 planned row(s) not declared: reveal.js, katex, shiki, mermaid, word-extractor, unpdf, @mozilla/readability, ');
    expect(result.stdout).toContain('direct-deps: OK, 5 entries');
    expect(result.status).toBe(0);
    // One compact warning line, no 23 per-row bullet lines of noise.
    expect(result.stdout.match(/^direct-deps: warning:/gm)).toHaveLength(1);
    expect(result.stdout).not.toMatch(/^\s+- /m);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(2);
  });

  it('no declarations at all → all mirror rows are planned, still one warning line and OK', () => {
    const result = runCliWithManifests({ '.': { name: 'root' } });
    const planned = mirror.map((entry) => entry.name).join(', ');
    expect(result.stdout).toContain(`direct-deps: warning: ${mirror.length} planned row(s) not declared: ${planned}\n`);
    expect(result.stdout).toContain('direct-deps: OK, 0 entries');
    expect(result.stdout.match(/^direct-deps: warning:/gm)).toHaveLength(1);
    expect(result.stdout.trim().split(/\r?\n/)).toHaveLength(2);
    expect(result.status).toBe(0);
  });

  it('a dependency outside ADR-07 → FAILED with the table and exit code 1', () => {
    const result = runCliWithManifests({
      '.': { name: 'root', devDependencies: { typescript: '6.0.3', jsdom: '26.0.0' } },
    });
    expect(result.stdout).toContain('root:devDependencies  jsdom@26.0.0');
    expect(result.stdout).toContain('not in ADR-07');
    expect(result.stdout).toContain('direct-deps: FAILED, 1 declaration(s)');
    expect(result.status).toBe(1);
  });

  it('a version drift → FAILED', () => {
    const result = runCliWithManifests({
      '.': { name: 'root', devDependencies: { vitest: '5.1.3' } },
    });
    expect(result.stdout).toContain('version 5.1.3 does not match ADR-07 5.1.2');
    expect(result.status).toBe(1);
  });
});
