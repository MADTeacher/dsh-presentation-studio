/**
 * T3.3 §1/§7 and acceptance criteria 1/10: the three ingest dependencies (and
 * only them), no mammoth/pdfjs-dist/@napi-rs/canvas anywhere, the ADR-07 mirror
 * and root scripts. Static files only — `pnpm licenses list` is the `licenses`
 * layer, not this unit test.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from './helpers';

const CORE_DIR = join(REPO_ROOT, 'packages', 'core');
const INGEST_SRC = join(CORE_DIR, 'src', 'ingest');

interface CoreManifest {
  dependencies: Record<string, string>;
  devDependencies?: Record<string, string>;
}

const coreManifest = JSON.parse(readFileSync(join(CORE_DIR, 'package.json'), 'utf8')) as CoreManifest;
const rootManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as {
  scripts: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const lock = readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml'), 'utf8');
const allowlist = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'verify', 'direct-deps.allowlist.json'), 'utf8')) as {
  name: string;
  version: string;
  license: string;
  packages: string[];
}[];
const licenseAllowlist = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'verify', 'license-allowlist.json'), 'utf8')) as string[];

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out.sort();
}

describe('dependencies: packages/core/package.json', () => {
  it('declares word-extractor@1.0.4, unpdf@3.1.0 and @mozilla/readability@0.6.0 with exact versions', () => {
    expect(coreManifest.dependencies).toMatchObject({
      'word-extractor': '1.0.4',
      unpdf: '3.1.0',
      '@mozilla/readability': '0.6.0',
    });
    // The three packages are runtime dependencies of core; no @deepseek-ai/*, no forbidden packages.
    for (const name of Object.keys(coreManifest.dependencies)) {
      expect(name.startsWith('@deepseek-ai/'), name).toBe(false);
    }
    for (const forbidden of ['mammoth', 'pdfjs-dist', '@napi-rs/canvas', 'jsdom', 'linkedom', 'undici']) {
      expect(coreManifest.dependencies[forbidden], forbidden).toBeUndefined();
    }
    // Root dependencies were not expanded (only scripts changed); devDependencies stay the toolchain.
    expect(Object.keys(rootManifest.dependencies ?? {})).toEqual([]);
    for (const forbidden of ['word-extractor', 'unpdf', '@mozilla/readability', 'mammoth', 'pdfjs-dist', '@napi-rs/canvas']) {
      expect(rootManifest.devDependencies?.[forbidden], forbidden).toBeUndefined();
    }
    // Existing runtime dependencies are untouched.
    expect(coreManifest.dependencies).toMatchObject({
      '@fontsource-variable/inter': '6.0.0',
      '@fontsource/jetbrains-mono': '6.0.0',
      '@prs/runtime': 'workspace:*',
      katex: '0.19.2',
      mermaid: '13.0.0',
      parse5: '8.1.1',
      playwright: '1.66.1',
      shiki: '4.8.2',
      yaml: '2.9.1',
    });
  });

  it('the lockfile resolves the three packages and no mammoth / pdfjs-dist / @napi-rs/canvas package entries', () => {
    for (const entry of ['unpdf@3.1.0', 'word-extractor@1.0.4', '@mozilla/readability@0.6.0']) {
      expect(lock, entry).toContain(entry);
    }
    // No resolved package/snapshot entries for the rejected packages. (`unpdf` still DECLARES
    // pdfjs-dist/@napi-rs/canvas as optional peerDependenciesMeta — they are not installed/resolved.)
    for (const rejected of ['mammoth', 'pdfjs-dist', '@napi-rs/canvas']) {
      expect(lock, rejected).not.toContain(`${rejected}@`);
      expect(lock, rejected).not.toMatch(new RegExp(`^\\s{2}'?${rejected.replace('/', '\\/')}@`, 'm'));
    }
    expect(lock).not.toContain('mammoth');
    // word-extractor's pure-JS tree comes from the lock.
    for (const dep of ['saxes@5.0.1', 'yauzl@2.10.0', 'fd-slicer@1.1.0', 'pend@1.2.0', 'buffer-crc32@0.2.13', 'xmlchars@2.2.0']) {
      expect(lock, dep).toContain(`${dep}:`);
    }
  });

  it('node_modules has the new packages and no rejected package (root, core, .pnpm store)', () => {
    for (const name of ['word-extractor', 'unpdf', '@mozilla/readability']) {
      expect(existsSync(join(CORE_DIR, 'node_modules', ...name.split('/'))), name).toBe(true);
    }
    for (const rejected of ['@napi-rs/canvas', 'pdfjs-dist', 'mammoth']) {
      expect(existsSync(join(CORE_DIR, 'node_modules', ...rejected.split('/'))), rejected).toBe(false);
      expect(existsSync(join(REPO_ROOT, 'node_modules', ...rejected.split('/'))), rejected).toBe(false);
      expect(existsSync(join(REPO_ROOT, 'node_modules', '.pnpm', 'node_modules', ...rejected.split('/'))), rejected).toBe(false);
    }
    const pnpmStore = join(REPO_ROOT, 'node_modules', '.pnpm');
    if (existsSync(pnpmStore)) {
      const names = readdirSync(pnpmStore);
      const bad = names.filter((name) => /^(mammoth|pdfjs-dist|@napi-rs\+canvas)@/.test(name));
      expect(bad).toEqual([]);
      expect(names.some((name) => name.startsWith('unpdf@3.1.0'))).toBe(true);
      expect(names.some((name) => name.startsWith('word-extractor@1.0.4'))).toBe(true);
      expect(names.some((name) => name.startsWith('@mozilla+readability@0.6.0'))).toBe(true);
    }
    // No native .node addon inside the ingest module tree or its new dependencies.
    const ingestFiles = listFiles(INGEST_SRC);
    expect(ingestFiles.filter((file) => file.endsWith('.node'))).toEqual([]);
  });
});

describe('ADR-07 mirror and license allowlist', () => {
  it('direct-deps.allowlist.json: 28 rows, 28 declared, planned 0 (T4.1: esbuild + 9 CodeMirror packages declared; T7.1: the 12 runtime packages are also declared by plugin-dsh); word-extractor/unpdf/readability inside, mammoth/pdfjs-dist removed', () => {
    expect(allowlist).toHaveLength(28);
    const names = allowlist.map((row) => row.name);
    expect(new Set(names).size).toBe(names.length);
    // T7.1: @madteacher/dsh-presentation-studio declares the 12 runtime packages in `dependencies`
    // for the self-contained tarball, so the mirror lists plugin-dsh next to core.
    expect(allowlist.find((row) => row.name === 'word-extractor')).toEqual({ name: 'word-extractor', version: '1.0.4', license: 'MIT', packages: ['core', 'plugin-dsh'] });
    expect(allowlist.find((row) => row.name === 'unpdf')).toEqual({ name: 'unpdf', version: '3.1.0', license: 'MIT', packages: ['core', 'plugin-dsh'] });
    expect(allowlist.find((row) => row.name === '@mozilla/readability')).toEqual({ name: '@mozilla/readability', version: '0.6.0', license: 'Apache-2.0', packages: ['core', 'plugin-dsh'] });
    // T4.1: esbuild (bundler) + the 9 CodeMirror/@lezer packages are direct devDependencies of plugin-dsh.
    expect(allowlist.find((row) => row.name === 'esbuild')).toEqual({ name: 'esbuild', version: '0.28.2', license: 'MIT', packages: ['plugin-dsh'] });
    for (const name of ['@codemirror/state', '@codemirror/view', '@codemirror/language', '@codemirror/commands', '@codemirror/search', '@codemirror/lang-html', '@codemirror/lang-css', '@codemirror/lang-javascript', '@lezer/highlight']) {
      expect(allowlist.find((row) => row.name === name), name).toMatchObject({ license: 'MIT', packages: ['plugin-dsh'] });
    }
    expect(names).not.toContain('mammoth');
    expect(names).not.toContain('pdfjs-dist');

    // Declared direct dependencies across the workspace (excluding workspace siblings): all 28 rows are declared.
    const manifests: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; peerDependencies?: Record<string, string> }[] = [
      rootManifest,
      ...readdirSync(join(REPO_ROOT, 'packages'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(REPO_ROOT, 'packages', entry.name, 'package.json')))
        .map((entry) => JSON.parse(readFileSync(join(REPO_ROOT, 'packages', entry.name, 'package.json'), 'utf8')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; peerDependencies?: Record<string, string> }),
    ];
    const declared = new Set<string>();
    for (const manifest of manifests) {
      for (const section of ['dependencies', 'devDependencies', 'peerDependencies'] as const) {
        for (const [name, version] of Object.entries(manifest[section] ?? {})) {
          if (name.startsWith('@prs/')) continue;
          if (section === 'peerDependencies' && name.startsWith('@deepseek-ai/')) continue;
          if (version.startsWith('workspace:')) continue;
          declared.add(name);
        }
      }
    }
    expect(declared.size).toBe(28);
    for (const name of declared) expect(names, name).toContain(name);
    const planned = names.filter((name) => !declared.has(name));
    expect(planned).toHaveLength(0);
    expect(planned).toEqual([]);
  });

  it('license-allowlist.json was not extended for mammoth/pdfjs-dist', () => {
    expect(licenseAllowlist).toEqual(['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'OFL-1.1', 'CC0-1.0']);
    for (const forbidden of ['PSF-2.0', 'Zlib', 'BlueOak-1.0.0', 'BSD', 'Python-2.0']) {
      expect(licenseAllowlist).not.toContain(forbidden);
    }
    for (const row of allowlist) expect(licenseAllowlist, `${row.name}@${row.version}`).toContain(row.license);
  });
});

describe('ingest module hygiene and root scripts', () => {
  it('packages/core/src/ingest has the expected modules and imports no DSH / forbidden / native packages', () => {
    const files = listFiles(INGEST_SRC);
    const relative = files.map((file) => file.slice(INGEST_SRC.length + 1).split('\\').join('/'));
    for (const expected of [
      'types.ts', 'limits.ts', 'normalize.ts', 'split.ts', 'url.ts', 'store.ts', 'prepare.ts', 'read.ts', 'outline.ts', 'index.ts',
      'word-extractor.d.ts', 'extract/common.ts', 'extract/md.ts', 'extract/text.ts', 'extract/docx.ts', 'extract/pdf.ts',
    ]) {
      expect(relative, expected).toContain(expected);
    }
    const forbiddenImport = /from\s+['"](@deepseek-ai\/|mammoth|pdfjs-dist|@napi-rs\/canvas|jsdom|linkedom|undici)/;
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      expect(source, `${file} imports a forbidden package`).not.toMatch(forbiddenImport);
      expect(source, `${file} reads process.env`).not.toMatch(/process\.env/);
      // Chromium/Playwright is allowed only in the URL/Readability module.
      if (!file.endsWith('url.ts')) expect(source, `${file} imports playwright`).not.toMatch(/from\s+['"]playwright['"]/);
    }
    // Core root and the ingest barrel do not pull DSH packages either.
    for (const file of [join(CORE_DIR, 'src', 'index.ts'), join(INGEST_SRC, 'index.ts')]) {
      expect(readFileSync(file, 'utf8'), file).not.toMatch(/@deepseek-ai\//);
    }
  });

  it('root package.json defines the skill/eval/ingest scripts and verify runs the skill-budget layer', () => {
    const scripts = rootManifest.scripts;
    expect(scripts['skill:build']).toBe('node skill/scripts/build.mjs');
    expect(scripts['skill:budget']).toBe('node skill/scripts/budget.mjs');
    expect(scripts['eval']).toBe('node eval/run.mjs');
    expect(scripts['test:skill']).toContain('packages/verify/src/skill');
    expect(scripts['test:core-ingest']).toContain('packages/verify/src/core-ingest');
    expect(scripts['test:eval']).toContain('packages/verify/src/eval');
    // The scripts exist.
    for (const file of ['skill/scripts/build.mjs', 'skill/scripts/budget.mjs', 'eval/run.mjs']) {
      expect(existsSync(join(REPO_ROOT, ...file.split('/'))), file).toBe(true);
    }
    const verify = scripts['verify'] ?? '';
    // T4.1: the editor layer is a separate verify step between patches and export; test:unit is unchanged.
    expect(scripts['test:edit-golden']).toBe('vitest run --project verify packages/verify/src/editor');
    expect(verify).toContain('npm run test:edit-golden');
    expect(verify.indexOf('npm run test:patches')).toBeGreaterThan(-1);
    expect(verify.indexOf('npm run test:edit-golden')).toBeGreaterThan(verify.indexOf('npm run test:patches'));
    expect(verify.indexOf('npm run test:export')).toBeGreaterThan(verify.indexOf('npm run test:edit-golden'));
    expect(verify).toContain('npm run skill:build -- --check');
    expect(verify).toContain('npm run skill:budget');
    // skill-budget is a layer between tool-contracts and licenses (DEVELOPMENT §5 order).
    const position = (needle: string): number => verify.indexOf(needle);
    expect(position('npm run test:tool-contracts')).toBeGreaterThan(-1);
    expect(position('npm run skill:build -- --check')).toBeGreaterThan(position('npm run test:tool-contracts'));
    expect(position('npm run skill:budget')).toBeGreaterThan(position('npm run skill:build -- --check'));
    expect(position('npm run licenses')).toBeGreaterThan(position('npm run skill:budget'));
    // test:unit still includes skill/, core-ingest/ and eval/ (only the documented dirs are excluded).
    const unit = scripts['test:unit'] ?? '';
    for (const excluded of ['src/core-patch/**', 'src/golden.test.ts', 'src/lint-fixtures.test.ts', 'src/export-fixtures.test.ts', 'src/plugin/**']) {
      expect(unit, excluded).toContain(`--exclude "${excluded}"`);
    }
    for (const included of ['skill', 'core-ingest', 'eval']) expect(unit, included).not.toContain(`src/${included}`);
    // Previously existing scripts are preserved.
    for (const name of ['typecheck', 'lint', 'test:unit', 'test:golden', 'test:lint-fixtures', 'test:patches', 'test:edit-golden', 'test:export', 'build:plugin', 'test:plugin-build', 'test:tool-contracts', 'test:plugin', 'test:e2e', 'licenses', 'verify', 'setup:browser']) {
      expect(scripts[name], name).toBeTypeOf('string');
    }
  });
});
