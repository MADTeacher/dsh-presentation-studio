#!/usr/bin/env node
// Direct-dependency gate for `npm run licenses` / `npm run verify` (SPEC section 18; ADR-07).
// ADR-07 is the single source of truth for which third-party packages may be declared
// directly; this script mirrors its table (direct-deps.allowlist.json) against the facts:
// the `package.json` of the root and of every `packages/<dir>/package.json`.
//
// Rules (ADR-07 "Reshenie", "Pravilo dobavleniya"):
//   - a declaration passes when the mirror has a row with the same name AND the same exact
//     version AND the declaring package is listed in that row's `packages`;
//   - workspace packages declared by the workspace manifests (and `@prs/*` siblings),
//     resolved via `workspace:*`, are never checked;
//   - `@deepseek-ai/*` peerDependencies are exempt: DSH packages are provided by the host and
//     are deliberately not in ADR-07 (ADR-07 "Posledstviya");
//   - a mirror row that no `package.json` declares is a planned dependency: warning only;
//   - every mirror license must be in license-allowlist.json (SPEC section 18), else the mirror is wrong.
//
// `packages` values: `root` for the root manifest, otherwise the directory under `packages/`.
// ADR-07 rows "`verify` (dev)" map to ["root", "verify"]: the toolchain (vitest, ESLint,
// TypeScript) lives in the root devDependencies today and may move into `packages/verify`.
// Rows "vse (dev)" (= all packages) list every manifest.
//
// The pure functions are exported for packages/verify/src/direct-deps.test.ts; types live in
// direct-deps.d.mts. The CLI part runs only when executed directly.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEPENDENCY_SECTIONS, isAllowed, readWorkspaceManifests, toAllowSet } from './licenses.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../../..');
const mirrorPath = resolve(scriptDir, '../direct-deps.allowlist.json');
const licenseAllowlistPath = resolve(scriptDir, '../license-allowlist.json');
const mirrorHint = 'packages/verify/direct-deps.allowlist.json';

/** Sibling workspace packages: resolved from the repo, not from the registry. */
const isWorkspaceSibling = (name, workspaceNames) => name.startsWith('@prs/') || workspaceNames.has(name);
/** DSH host packages: provided by the running DSH, intentionally absent from ADR-07. */
const isDshPeer = (name, section) => section === 'peerDependencies' && name.startsWith('@deepseek-ai/');

export const DIRECT_DEPS_SECTIONS = DEPENDENCY_SECTIONS;

export function readMirror(path = mirrorPath) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read ${mirrorHint}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${mirrorHint} must be a non-empty JSON array`);
  }
  for (const row of parsed) {
    const ok = row !== null && typeof row === 'object'
      && typeof row.name === 'string' && row.name !== ''
      && typeof row.version === 'string' && row.version !== ''
      && typeof row.license === 'string' && row.license !== ''
      && Array.isArray(row.packages) && row.packages.length > 0
      && row.packages.every((dir) => typeof dir === 'string' && dir !== '');
    if (!ok) {
      throw new Error(`${mirrorHint}: every row needs non-empty string name/version/license and a non-empty packages array`);
    }
  }
  return parsed;
}

/**
 * Declarations to check: one entry per (manifest, section, name).
 * @returns {{ name: string, version: string, dir: string, section: string, exempt: boolean }[]}
 */
export function collectDeclarations(manifests) {
  const declarations = [];
  const workspaceNames = new Set(
    manifests
      .map(({ manifest }) => (manifest !== null && typeof manifest === 'object' && typeof manifest.name === 'string' ? manifest.name : null))
      .filter((name) => name !== null),
  );
  for (const { dir, manifest } of manifests) {
    for (const section of DIRECT_DEPS_SECTIONS) {
      const deps = manifest[section];
      if (deps === null || deps === undefined || typeof deps !== 'object') {
        continue;
      }
      for (const [name, version] of Object.entries(deps)) {
        declarations.push({
          name,
          version: String(version),
          dir,
          section,
          exempt: isWorkspaceSibling(name, workspaceNames) || isDshPeer(name, section),
        });
      }
    }
  }
  return declarations;
}

/**
 * @param {ReturnType<typeof collectDeclarations>} declarations
 * @param {ReturnType<typeof readMirror>} mirror
 * @param {ReadonlySet<string>} licenseAllowed result of `toAllowSet` (license-allowlist.json).
 */
export function evaluateDirectDeps(declarations, mirror, licenseAllowed) {
  const violations = [];
  const matched = new Set();
  const seen = new Set();
  const mirrorErrors = [];
  mirror.forEach((row, index) => {
    if (!isAllowed(row.license, licenseAllowed)) {
      mirrorErrors.push(`row ${index + 1} ${row.name}@${row.version}: license "${row.license}" is outside license-allowlist.json`);
    }
  });
  for (const declaration of declarations) {
    if (declaration.exempt) {
      continue;
    }
    const rows = mirror.map((row, index) => ({ row, index })).filter(({ row }) => row.name === declaration.name);
    if (rows.length === 0) {
      violations.push({ ...declaration, problem: 'not in ADR-07 (no row in the mirror)' });
      continue;
    }
    const hit = rows.find(({ row }) => row.version === declaration.version && row.packages.includes(declaration.dir));
    if (hit) {
      matched.add(hit.index);
      seen.add(declaration.name);
      continue;
    }
    seen.add(declaration.name);
    const versions = [...new Set(rows.map(({ row }) => row.version))];
    const dirs = [...new Set(rows.flatMap(({ row }) => row.packages))];
    const problem = versions.includes(declaration.version)
      ? `package "${declaration.dir}" is not listed for it in ADR-07 (allowed: ${dirs.join(', ')})`
      : `version ${declaration.version} does not match ADR-07 ${versions.join(' | ')}`;
    violations.push({ ...declaration, problem });
  }
  // Planned rows are reported by name only: the CLI prints one compact warning line (T1.1c).
  const planned = mirror
    .map((row, index) => ({ row, index }))
    .filter(({ index, row }) => !matched.has(index) && !seen.has(row.name))
    .map(({ row }) => row.name);
  return { matched: matched.size, mirrorSize: mirror.length, violations, planned, mirrorErrors };
}

function formatViolations(violations, mirrorErrors) {
  const rows = violations.map(({ dir, section, name, version, problem }) => ({
    where: `${dir}:${section}`,
    dependency: `${name}@${version}`,
    problem,
  }));
  const width = (key, min) => Math.max(min, ...rows.map((row) => row[key].length));
  const wWhere = width('where', 'package');
  const wDep = width('dependency', 'dependency');
  const wProblem = width('problem', 'problem');
  return [
    `Direct dependencies outside ${mirrorHint} (ADR-07):`,
    '',
    `${'package'.padEnd(wWhere)}  ${'dependency'.padEnd(wDep)}  ${'problem'.padEnd(wProblem)}`,
    `${'-'.repeat(wWhere)}--${'-'.repeat(wDep)}--${'-'.repeat(wProblem)}`,
    ...rows.map((row) => `${row.where.padEnd(wWhere)}  ${row.dependency.padEnd(wDep)}  ${row.problem.padEnd(wProblem)}`),
    ...mirrorErrors.map((message) => `mirror: ${message}`),
    '',
    `direct-deps: FAILED, ${violations.length} declaration(s) + ${mirrorErrors.length} mirror error(s)`,
  ].join('\n');
}

export function main() {
  const mirror = readMirror();
  const licenseAllowed = toAllowSet(JSON.parse(readFileSync(licenseAllowlistPath, 'utf8')));
  const declarations = collectDeclarations(readWorkspaceManifests(repoRoot));
  const result = evaluateDirectDeps(declarations, mirror, licenseAllowed);
  if (result.violations.length > 0 || result.mirrorErrors.length > 0) {
    console.log(formatViolations(result.violations, result.mirrorErrors));
    process.exitCode = 1;
    return;
  }
  if (result.planned.length > 0) {
    console.log(`direct-deps: warning: ${result.planned.length} planned row(s) not declared: ${result.planned.join(', ')}`);
  }
  console.log(`direct-deps: OK, ${result.matched} entries`);
}

function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') {
    return import.meta.main; // Node  24.2 / 22.18
  }
  const entry = process.argv[1];
  return typeof entry === 'string' && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isEntryPoint()) {
  try {
    main();
  } catch (error) {
    console.error(`direct-deps: ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
