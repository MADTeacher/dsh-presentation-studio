import { execSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  PNPM_LICENSES_COMMAND,
  canonicalLicense,
  collectDependencyDeclarations,
  collectDependencyNames,
  collectPackages,
  evaluatePackages,
  findUncovered,
  isAllowed,
  licenseParts,
  readWorkspaceManifests,
  toAllowSet,
} from '../scripts/licenses.mjs';

// The real allowlist (SPEC §18) — the test must follow it, not a copy of it.
const allowlist: string[] = JSON.parse(
  readFileSync(new URL('../license-allowlist.json', import.meta.url), 'utf8'),
);
const allowed = toAllowSet(allowlist);

const scriptPath = fileURLToPath(new URL('../scripts/licenses.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

// The real manifests: the gate must cover every dependency declared anywhere in the workspace.
const manifests = readWorkspaceManifests();
const declared = collectDependencyNames(manifests);
// The declared `name@version` pins: exact pins are matched against pnpm's resolved versions.
const declaredEntries = collectDependencyDeclarations(manifests);

describe('license gate: workspace coverage (-r is mandatory)', () => {
  // The only test that runs the real pnpm (≈2 s): it proves that `-r` really lists the prod
  // graph of @prs/core in this workspace, not only the root devDependencies.
  it(
    'real `pnpm -r licenses list --json` includes @prs/core dependencies parse5@8.1.1 and yaml@2.9.1',
    () => {
      const groups = JSON.parse(
        execSync(PNPM_LICENSES_COMMAND, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true })
          .replace(/^\uFEFF/, ''),
      );
      const keys = collectPackages(groups).map(({ name, version }) => `${name}@${version}`);
      expect(keys).toContain('parse5@8.1.1');
      expect(keys).toContain('yaml@2.9.1');
      expect(keys).toContain('reveal.js@6.0.2');
      expect(keys.length).toBeGreaterThan(collectDependencyNames(manifests.filter(({ dir }) => dir === 'root')).length);
    },
    60_000,
  );

  it('collectDependencyNames reads every section, skips workspace packages and @deepseek-ai/* peers only', () => {
    const names = collectDependencyNames([
      { dir: 'root', manifest: { devDependencies: { zeta: '1', '@types/node': '2' }, scripts: { dependencies: { decoy: '1' } } } },
      { dir: 'verify', manifest: { name: '@prs/verify', devDependencies: { '@prs/core': 'workspace:*', '@madteacher/dsh-presentation-studio': 'workspace:*', zeta: '1' } } },
      { dir: 'core', manifest: { dependencies: { alpha: '1' }, peerDependencies: { peer: '*', '@deepseek-ai/cordis': '*' }, optionalDependencies: { opt: '1' } } },
      { dir: 'plugin-dsh', manifest: {
        name: '@madteacher/dsh-presentation-studio',
        devDependencies: { '@deepseek-ai/cordis': '*' },
        peerDependencies: { '@deepseek-ai/cordis': '*', '@deepseek-ai/other': '*' },
      } },
    ]);
    // DSH peers are exempt only in peerDependencies; a devDependency is still a real install.
    expect(names).toEqual(['@deepseek-ai/cordis', '@types/node', 'alpha', 'opt', 'peer', 'zeta']);
  });

  it('collectDependencyDeclarations keeps name/version/dir/section; only @prs/* and DSH peers are dropped', () => {
    const entries = collectDependencyDeclarations([
      { dir: 'root', manifest: { dependencies: { a: '1.0.0' }, devDependencies: { '@deepseek-ai/cordis': '0.1.0' } } },
      { dir: 'core', manifest: {
        dependencies: { '@prs/core': 'workspace:*', b: '2.0.0' },
        peerDependencies: { '@deepseek-ai/cordis': '*', c: '>=1' },
      } },
    ]);
    expect(entries).toEqual([
      { name: 'a', version: '1.0.0', dir: 'root', section: 'dependencies' },
      { name: '@deepseek-ai/cordis', version: '0.1.0', dir: 'root', section: 'devDependencies' },
      { name: 'b', version: '2.0.0', dir: 'core', section: 'dependencies' },
      { name: 'c', version: '>=1', dir: 'core', section: 'peerDependencies' },
    ]);
  });

  it('the real workspace declares @prs/core and @prs/runtime prod dependencies (parse5, yaml, reveal.js)', () => {
    expect(declared).toEqual(expect.arrayContaining(['parse5', 'yaml', 'reveal.js', 'mermaid', 'katex', 'shiki', 'typescript', 'vitest']));
    expect(declared).not.toContain('@prs/core');
    // Every real direct dependency is an exact pin, so name+version matching is meaningful here.
    expect(declaredEntries.map(({ name, version }) => `${name}@${version}`)).toEqual(expect.arrayContaining(['parse5@8.1.1', 'yaml@2.9.1', 'reveal.js@6.0.2']));
  });

  it('findUncovered reports declared names missing from the pnpm output', () => {
    const pkgs = [{ name: 'a', version: '1.0.0', license: 'MIT' }];
    const ms = [{ dir: 'root', manifest: { dependencies: { a: '1.0.0', '@prs/x': 'workspace:*' } } }];
    expect(findUncovered(pkgs, ms)).toEqual([]);
    expect(findUncovered([], ms)).toEqual(['a@1.0.0']);
  });

  it('findUncovered: an exact pin with a different resolved version → uncovered (ERROR)', () => {
    const pkgs = [
      { name: 'a', version: '1.0.0', license: 'MIT' },
      { name: 'b', version: '2.0.0', license: 'MIT' },
      { name: 'c', version: '3.0.0', license: 'MIT' },
    ];
    const ms = [{ dir: 'root', manifest: { dependencies: { a: '1.0.1', b: '2.0.0' } } }];
    // a is installed, but at 1.0.0 while the manifest pins 1.0.1; b matches; c is unrelated.
    expect(findUncovered(pkgs, ms)).toEqual(['a@1.0.1']);
  });

  it('findUncovered: ranges and peers are matched by name only; @deepseek-ai/* peers are exempt', () => {
    const pkgs = [
      { name: 'override-minimatch', version: '9.0.5', license: 'ISC' },
      { name: 'peer-pkg', version: '5.0.0', license: 'MIT' },
    ];
    const ms = [
      { dir: 'root', manifest: { dependencies: { 'override-minimatch': '^10.0.0' } } },
      { dir: 'core', manifest: { peerDependencies: { 'peer-pkg': '>=4', '@deepseek-ai/cordis': '*' } } },
    ];
    // The override resolves to 9.0.5 although a manifest asks for ^10: name-only match, no ERROR.
    expect(findUncovered(pkgs, ms)).toEqual([]);
    // A peer that is not installed anywhere is still uncovered (name reported).
    expect(findUncovered([pkgs[0]!], ms)).toEqual(['peer-pkg']);
    // A missing range dependency is reported by name.
    expect(findUncovered([pkgs[1]!], ms)).toEqual(['override-minimatch']);
  });
});

describe('license gate: SPDX expressions (ADR-07)', () => {
  it('OR passes when at least one alternative is allowlisted (dual licensing = right to choose)', () => {
    // dompurify (Mermaid → dompurify) is the real-world case: passes as Apache-2.0.
    expect(isAllowed('MPL-2.0 OR Apache-2.0', allowed)).toBe(true);
    expect(isAllowed('GPL-2.0 OR MIT', allowed)).toBe(true);
    // Accepted on purpose (ADR-07): a disjunctive license never forces the non-allowlisted branch.
    expect(isAllowed('MIT OR BlueOak-1.0.0', allowed)).toBe(true);
    expect(isAllowed('(MIT OR Apache-2.0)', allowed)).toBe(true);
  });

  it('OR fails when every alternative is outside the allowlist', () => {
    expect(isAllowed('GPL-3.0 OR AGPL-3.0', allowed)).toBe(false);
    expect(isAllowed('BlueOak-1.0.0 OR Python-2.0', allowed)).toBe(false);
  });

  it('parenthesized groups combine with AND', () => {
    expect(isAllowed('(MIT OR Apache-2.0) AND BSD-3-Clause', allowed)).toBe(true);
    expect(isAllowed('(GPL-3.0 OR AGPL-3.0) AND MIT', allowed)).toBe(false);
  });

  it('operators, identifiers and whitespace are tolerant', () => {
    expect(isAllowed('mit or apache-2.0', allowed)).toBe(true); // operators and ids are case-insensitive
    expect(isAllowed('MIT\nOR\nGPL-3.0', allowed)).toBe(true); // newlines are whitespace
  });

  it('AND requires every alternative to be allowlisted', () => {
    expect(isAllowed('MIT AND BlueOak-1.0.0', allowed)).toBe(false);
    expect(isAllowed('MIT AND (BSD-3-Clause OR ISC)', allowed)).toBe(true);
    expect(isAllowed('MIT AND GPL-2.0 OR ISC', allowed)).toBe(true); // AND binds tighter: (MIT AND GPL-2.0) OR ISC
  });

  it('WITH is strict: an exception outside the allowlist is a rejection even for an allowed base', () => {
    expect(isAllowed('MIT WITH Classpath-exception-2.0', allowed)).toBe(false);
    expect(isAllowed('Apache-2.0 WITH LLVM-exception', allowed)).toBe(false);
    expect(isAllowed('(MIT WITH Classpath-exception-2.0) OR ISC', allowed)).toBe(true);
  });

  it('WITH checks the base license as well, whatever stands after WITH', () => {
    expect(isAllowed('GPL-3.0 WITH MIT', allowed)).toBe(false);
    expect(isAllowed('Classpath-exception-2.0 WITH MIT', allowed)).toBe(false);
  });

  it('special and unknown values are rejected', () => {
    expect(isAllowed('UNLICENSED', allowed)).toBe(false);
    expect(isAllowed('UNKNOWN', allowed)).toBe(false);
    expect(isAllowed('', allowed)).toBe(false);
    expect(isAllowed('   ', allowed)).toBe(false);
    expect(isAllowed('SEE LICENSE IN LICENSE.md', allowed)).toBe(false);
    expect(isAllowed('LicenseRef-proprietary', allowed)).toBe(false);
    expect(isAllowed('MIT+', allowed)).toBe(false); // "+" suffix is not an allowlisted identifier
    expect(isAllowed('MIT OR', allowed)).toBe(false); // malformed
    expect(isAllowed('(MIT', allowed)).toBe(false); // malformed
    expect(isAllowed(undefined as unknown as string, allowed)).toBe(false);
  });

  it('normalizes variants seen in the wild', () => {
    expect(canonicalLicense('BSD 2-Clause')).toBe('BSD-2-Clause');
    expect(canonicalLicense('Apache License, Version 2.0')).toBe('Apache-2.0');
    expect(canonicalLicense('CC0')).toBe('CC0-1.0');
    expect(isAllowed('BSD 2-Clause', allowed)).toBe(true);
    expect(isAllowed('(Apache License 2.0 OR MIT)', allowed)).toBe(true);
  });

  it('the allowlist itself contains only allowed identifiers', () => {
    expect(allowlist).toEqual(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'OFL-1.1', 'CC0-1.0']);
    for (const entry of allowlist) {
      expect(isAllowed(entry, allowed)).toBe(true);
    }
  });
});

describe('license gate: pnpm output → violations', () => {
  it('licenseParts lists every leaf identifier, canonical', () => {
    expect(licenseParts('MIT AND (BSD-3-Clause OR ISC)')).toEqual(['MIT', 'BSD-3-Clause', 'ISC']);
    expect(licenseParts('MIT WITH Classpath-exception-2.0')).toEqual(['MIT', 'Classpath-exception-2.0']);
    expect(licenseParts('')).toEqual([]);
  });

  it('collectPackages flattens pnpm 12 groups into name@version entries', () => {
    const groups = {
      'MIT': [{ name: 'a', versions: ['1.0.0', '1.1.0'], license: 'MIT' }],
      '(MPL-2.0 OR Apache-2.0)': [{ name: 'b', versions: ['2.0.0'] }],
    };
    const packages = collectPackages(groups).map(({ name, version, license }) => `${name}@${version} ${license}`);
    expect(packages).toEqual(['a@1.0.0 MIT', 'a@1.1.0 MIT', 'b@2.0.0 (MPL-2.0 OR Apache-2.0)']);
    expect(() => collectPackages([])).toThrow(/unexpected pnpm licenses list/);
    expect(() => collectPackages({ MIT: 'nope' })).toThrow(/unexpected pnpm licenses list/);
  });

  it('evaluatePackages keeps only disallowed packages, sorted', () => {
    const { packages, violations } = evaluatePackages(
      [
        { name: 'z', version: '1.0.0', license: 'MIT AND BlueOak-1.0.0' },
        { name: 'a', version: '1.0.0', license: 'MPL-2.0 OR Apache-2.0' },
        { name: 'a', version: '0.9.0', license: 'UNLICENSED' },
      ],
      allowed,
    );
    expect(packages).toHaveLength(3);
    expect(violations.map(({ name, version }) => `${name}@${version}`)).toEqual(['a@0.9.0', 'z@1.0.0']);
  });
});

// End-to-end on a synthetic `pnpm -r licenses list --json` output: the CLI must stay a gate
// (criterion 6 of T0.1b). A fake `pnpm` is put first on PATH for the child process only.
// The fake records its arguments so the test can assert that the CLI passes `-r`.
function runCliWithFakePnpm(json: string): { status: number; stdout: string; args: string } {
  const dir = mkdtempSync(join(tmpdir(), 'prs-licenses-'));
  try {
    const outPath = join(dir, 'out.json');
    const argsPath = join(dir, 'args.txt');
    writeFileSync(outPath, json, 'utf8');
    if (process.platform === 'win32') {
      writeFileSync(join(dir, 'pnpm.cmd'), `@echo off\r\necho %*> "${argsPath}"\r\ntype "${outPath}"\r\n`, 'utf8');
    } else {
      const shim = join(dir, 'pnpm');
      writeFileSync(shim, `#!/bin/sh\necho "$@" > "${argsPath}"\ncat "${outPath}"\n`, { encoding: 'utf8', mode: 0o755 });
      chmodSync(shim, 0o755);
    }
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !/^path$/i.test(key)),
    );
    env.PATH = `${dir}${delimiter}${process.env.PATH ?? ''}`;
    const result = spawnSync(process.execPath, [scriptPath], { encoding: 'utf8', env, windowsHide: true });
    const args = existsSync(argsPath) ? readFileSync(argsPath, 'utf8').trim() : '';
    return { status: result.status ?? -1, stdout: `${result.stdout ?? ''}${result.stderr ?? ''}`, args };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Every dependency declared in the real workspace, at its real version, as MIT: the minimal
// output that covers all workspace projects under name+version matching.
function fullCoverageGroups(extra: Record<string, { name: string; versions: string[]; license?: string }[]> = {}) {
  return { MIT: declaredEntries.map(({ name, version }) => ({ name, versions: [version] })), ...extra };
}

describe('license gate: CLI on synthetic pnpm output', () => {
  it('runs pnpm with -r and covers the workspace: MPL-2.0 OR Apache-2.0 → licenses: OK', () => {
    const result = runCliWithFakePnpm(JSON.stringify(fullCoverageGroups({
      '(MPL-2.0 OR Apache-2.0)': [{ name: 'dompurify', versions: ['3.5.2'] }],
    })));
    expect(result.args).toBe(PNPM_LICENSES_COMMAND.replace(/^pnpm\s+/, ''));
    expect(result.stdout).toContain(`licenses: OK, ${declared.length + 1} packages`);
    expect(result.status).toBe(0);
  });

  it('root devDependencies only (what pnpm prints without -r) → ERROR, not OK: prod deps of packages/* are uncovered', () => {
    const rootOnly = collectDependencyDeclarations(manifests.filter(({ dir }) => dir === 'root'));
    const result = runCliWithFakePnpm(JSON.stringify({
      MIT: rootOnly.map(({ name, version }) => ({ name, versions: [version] })),
    }));
    expect(result.stdout).toContain('licenses: ERROR');
    expect(result.stdout).toContain('does not cover workspace dependencies');
    expect(result.stdout).toContain('parse5@8.1.1');
    expect(result.status).toBe(1);
  });

  it('a workspace dependency with MIT AND BlueOak-1.0.0 → FAILED with the package table and exit code 1', () => {
    const result = runCliWithFakePnpm(JSON.stringify({
      'MIT': declaredEntries.filter(({ name }) => name !== 'parse5').map(({ name, version }) => ({ name, versions: [version] })),
      '(MIT AND BlueOak-1.0.0)': [{ name: 'parse5', versions: ['8.1.1'] }],
    }));
    expect(result.stdout).toContain('parse5@8.1.1');
    expect(result.stdout).toContain('licenses: FAILED, 1 package(s) outside the allowlist');
    expect(result.status).toBe(1);
  });

  it('a declared exact pin resolved at another version → ERROR (version mismatch is not covered)', () => {
    const shifted = declaredEntries.map(({ name, version }) => ({
      name,
      versions: [name === 'parse5' ? '8.1.2' : version],
    }));
    const result = runCliWithFakePnpm(JSON.stringify({ MIT: shifted }));
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('licenses: ERROR');
    expect(result.stdout).toContain('does not cover workspace dependencies');
    expect(result.stdout).toContain('parse5@8.1.1');
    expect(result.stdout).not.toContain('licenses: OK');
  });

  it('empty pnpm output is an error, not a green run', () => {
    const result = runCliWithFakePnpm('{}');
    expect(result.stdout).toContain('licenses: ERROR');
    expect(result.status).toBe(1);
  });
});
