#!/usr/bin/env node
// License gate for `npm run licenses` / `npm run verify` (SPEC §17, §18; ADR-07).
// Reads every installed package (prod + dev + optional, root + all workspace packages) from
// `pnpm -r licenses list --json`,
// compares each license expression with packages/verify/license-allowlist.json and exits 1
// with a `package → license` table when something is outside the allowlist.
//
// The pure functions (`canonicalLicense`, `licenseParts`, `isAllowed`, `toAllowSet`,
// `collectPackages`, `evaluatePackages`, `collectDependencyDeclarations`,
// `collectDependencyNames`, `findUncovered`)
// are exported for packages/verify/src/licenses.test.ts;
// types live in licenses.d.mts. The CLI part runs only when executed directly.
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '../../..');
const allowlistPath = resolve(scriptDir, '../license-allowlist.json');
const allowlistHint = 'packages/verify/license-allowlist.json';

// `-r` is mandatory: without it pnpm 12 lists only the root project (its devDependencies)
// and silently skips packages/*, i.e. the whole prod graph of @prs/core and @prs/runtime
// (T1.0 report: 129 instead of 219 packages, hiding a PSF-2.0 violation at the time).
export const PNPM_LICENSES_COMMAND = 'pnpm -r licenses list --json';

// Variants found in the wild are normalized to SPDX identifiers; unknown identifiers are
// compared as-is, so extending the allowlist never requires touching this script.
const LICENSE_ALIASES = new Map([
  ['mit', 'MIT'],
  ['expat', 'MIT'],
  ['apache-2.0', 'Apache-2.0'],
  ['apache-2', 'Apache-2.0'],
  ['apache 2.0', 'Apache-2.0'],
  ['apache 2', 'Apache-2.0'],
  ['apache license 2.0', 'Apache-2.0'],
  ['apache license version 2.0', 'Apache-2.0'],
  ['apache license, version 2.0', 'Apache-2.0'],
  ['bsd-2-clause', 'BSD-2-Clause'],
  ['bsd-2', 'BSD-2-Clause'],
  ['bsd 2-clause', 'BSD-2-Clause'],
  ['bsd 2 clause', 'BSD-2-Clause'],
  ['bsd-3-clause', 'BSD-3-Clause'],
  ['bsd-3', 'BSD-3-Clause'],
  ['bsd 3-clause', 'BSD-3-Clause'],
  ['bsd 3 clause', 'BSD-3-Clause'],
  ['isc', 'ISC'],
  ['ofl-1.1', 'OFL-1.1'],
  ['ofl 1.1', 'OFL-1.1'],
  ['sil open font license 1.1', 'OFL-1.1'],
  ['sil ofl 1.1', 'OFL-1.1'],
  ['cc0-1.0', 'CC0-1.0'],
  ['cc0', 'CC0-1.0'],
  ['cc0 1.0', 'CC0-1.0'],
  ['cc0 1.0 universal', 'CC0-1.0'],
  ['cc0-1.0 universal', 'CC0-1.0'],
]);

export function canonicalLicense(identifier) {
  const clean = identifier.trim().replace(/\s+/g, ' ');
  return LICENSE_ALIASES.get(clean.toLowerCase()) ?? clean;
}

/** Builds the lookup set (canonical identifiers, lower-case) used by `isAllowed`. */
export function toAllowSet(identifiers) {
  return new Set(identifiers.map((entry) => canonicalLicense(entry).toLowerCase()));
}

// SPDX expression semantics (ADR-07, «Решение»):
//   `A OR B`  → allowed when at least one alternative is allowlisted. Dual licensing is the
//               *right to choose* one of the listed licenses, so `MPL-2.0 OR Apache-2.0`
//               (dompurify, a transitive dependency of Mermaid) passes as Apache-2.0.
//               This intentionally relaxes the earlier "every part must be allowlisted" rule,
//               which rejected dompurify although Mermaid itself is MIT (ADR-07 table).
//   `A AND B` → every alternative must be allowlisted (both licenses apply).
//   `WITH`    → strict: the exception identifier itself must be allowlisted, and no SPDX
//               exception is, so `MIT WITH Classpath-exception-2.0` is rejected. Exceptions
//               modify terms and must be reviewed through ADR-07, not waved through here.
//   Anything unparseable, empty, `UNLICENSED`, `UNKNOWN`, `LicenseRef-*` → rejected.
// SPDX recommends parentheses when mixing AND/OR; without them AND binds tighter than OR.

// Capturing group: `String.prototype.split` keeps captured separators, so operators and
// parentheses become tokens instead of being silently dropped.
const OPERATOR = /(\(|\)|\b(?:AND|OR|WITH)\b)/i;

function tokenize(expression) {
  return expression
    .split(OPERATOR)
    .map((token) => token.trim())
    .filter((token) => token.length > 0)
    .map((token) => (/^(AND|OR|WITH)$/i.test(token) ? token.toUpperCase() : token));
}

function parseExpression(expression) {
  const tokens = tokenize(expression);
  let index = 0;
  const peek = () => tokens[index];
  const next = () => {
    const token = tokens[index];
    index += 1;
    return token;
  };
  const expect = (token) => {
    if (next() !== token) {
      throw new Error(`expected "${token}"`);
    }
  };

  function parseOr() {
    let node = parseAnd();
    while (peek() === 'OR') {
      next();
      node = { type: 'or', left: node, right: parseAnd() };
    }
    return node;
  }

  function parseAnd() {
    let node = parseWith();
    while (peek() === 'AND') {
      next();
      node = { type: 'and', left: node, right: parseWith() };
    }
    return node;
  }

  function parseWith() {
    let node = parsePrimary();
    while (peek() === 'WITH') {
      next();
      const exception = next();
      if (exception === undefined || /^(AND|OR|WITH|\)|\()$/.test(exception)) {
        throw new Error('expected an exception identifier after WITH');
      }
      node = { type: 'with', license: node, exception };
    }
    return node;
  }

  function parsePrimary() {
    const token = next();
    if (token === '(') {
      const node = parseOr();
      expect(')');
      return node;
    }
    if (token === undefined || token === ')' || /^(AND|OR|WITH)$/.test(token)) {
      throw new Error(`unexpected token "${String(token)}"`);
    }
    return { type: 'license', id: token };
  }

  const node = parseOr();
  if (peek() !== undefined) {
    throw new Error(`unexpected trailing token "${peek()}"`);
  }
  return node;
}

function evaluateNode(node, allowed) {
  switch (node.type) {
    case 'license':
      return allowed.has(canonicalLicense(node.id).toLowerCase());
    case 'or':
      return evaluateNode(node.left, allowed) || evaluateNode(node.right, allowed);
    case 'and':
      return evaluateNode(node.left, allowed) && evaluateNode(node.right, allowed);
    case 'with':
      // Strict: the base license must be allowed AND the exception identifier itself must be
      // allowlisted (no SPDX exception is), so both `MIT WITH <exc>` and `GPL WITH MIT` fail.
      return evaluateNode(node.license, allowed) && allowed.has(canonicalLicense(node.exception).toLowerCase());
    default:
      return false;
  }
}

/** All leaf identifiers of an expression (licenses and WITH exceptions), canonical form. */
export function licenseParts(expression) {
  if (typeof expression !== 'string') {
    return [];
  }
  return tokenize(expression)
    .filter((token) => !/^(AND|OR|WITH|\(|\))$/.test(token))
    .map(canonicalLicense);
}

/**
 * @param {string} expression SPDX expression as printed by pnpm (may be parenthesized).
 * @param {ReadonlySet<string>} allowed result of `toAllowSet`.
 */
export function isAllowed(expression, allowed) {
  if (typeof expression !== 'string' || expression.trim() === '') {
    return false;
  }
  try {
    return evaluateNode(parseExpression(expression), allowed);
  } catch {
    return false;
  }
}

function readAllowlist() {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read ${allowlistHint}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed) || parsed.some((entry) => typeof entry !== 'string')) {
    throw new Error(`${allowlistHint} must be a JSON array of license identifiers`);
  }
  return toAllowSet(parsed);
}

function parseJson(raw) {
  const text = (raw.startsWith('\uFEFF') ? raw.slice(1) : raw).trim();
  try {
    return JSON.parse(text);
  } catch {
    // Some pnpm versions may print notices before the payload; locate the JSON value.
  }
  const start = text.search(/[{[]/);
  const end = Math.max(text.lastIndexOf('}'), text.lastIndexOf(']'));
  if (start === -1 || end <= start) {
    throw new Error('pnpm licenses list did not print JSON');
  }
  return JSON.parse(text.slice(start, end + 1));
}

function runPnpmLicenses() {
  let raw;
  try {
    // A single command string works through cmd.exe on Windows (where pnpm is a .cmd
    // shim) and through sh elsewhere; no user input is interpolated into it.
    raw = execSync(PNPM_LICENSES_COMMAND, {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    const details = [error.stderr, error.stdout].filter(Boolean).join('\n').trim();
    const reason = details || (error instanceof Error ? error.message : String(error));
    throw new Error(`${PNPM_LICENSES_COMMAND} failed:\n${reason}`);
  }
  return parseJson(raw);
}

/**
 * Dependency sections of a `package.json` that are checked by the gate. `peerDependencies`
 * are included: a peer the host does not provide is installed by pnpm and must be licensed.
 */
export const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

/** Root `package.json` followed by every `packages/<dir>/package.json` (sorted by directory name). */
export function readWorkspaceManifests(root = repoRoot) {
  const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const manifests = [{ dir: 'root', manifest: read(resolve(root, 'package.json')) }];
  const packagesDir = resolve(root, 'packages');
  for (const entry of readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const manifestPath = resolve(packagesDir, entry.name, 'package.json');
    if (entry.isDirectory() && existsSync(manifestPath)) {
      manifests.push({ dir: entry.name, manifest: read(manifestPath) });
    }
  }
  return manifests;
}

/** Workspace packages (from workspace manifests or `@prs/*` siblings) are resolved locally, never from the registry. */
const isWorkspaceSibling = (name, workspaceNames) => name.startsWith('@prs/') || workspaceNames.has(name);
/**
 * DSH host packages (`@deepseek-ai/*`) in `peerDependencies` are provided by the running DSH,
 * so they are not installed from the registry and must not be expected in the license report.
 * Mirrors `isDshPeer` in direct-deps.mjs (T1.1c review of T1.0b).
 */
const isDshPeer = (name, section) => section === 'peerDependencies' && name.startsWith('@deepseek-ai/');

/**
 * Dependencies declared in the checked sections of the given manifests: one entry per
 * (manifest, section, name), excluding workspace packages and `@deepseek-ai/*` peers.
 * @returns {{ name: string, version: string, dir: string, section: string }[]}
 */
export function collectDependencyDeclarations(manifests) {
  const declarations = [];
  const workspaceNames = new Set(
    manifests
      .map(({ manifest }) => (manifest !== null && typeof manifest === 'object' && typeof manifest.name === 'string' ? manifest.name : null))
      .filter((name) => name !== null),
  );
  for (const { dir, manifest } of manifests) {
    for (const section of DEPENDENCY_SECTIONS) {
      const deps = manifest[section];
      if (deps === null || deps === undefined || typeof deps !== 'object' || Array.isArray(deps)) {
        continue;
      }
      for (const [name, version] of Object.entries(deps)) {
        if (isWorkspaceSibling(name, workspaceNames) || isDshPeer(name, section)) continue;
        declarations.push({ name, version: String(version), dir, section });
      }
    }
  }
  return declarations;
}

/**
 * Names declared in the checked sections of the given manifests, excluding
 * workspace packages (not installed from the registry) and
 * `@deepseek-ai/*` peerDependencies (DSH host packages; same exemption as direct-deps.mjs).
 * @returns {string[]} sorted unique names.
 */
export function collectDependencyNames(manifests) {
  return [...new Set(collectDependencyDeclarations(manifests).map(({ name }) => name))].sort();
}

/** Exact semver pin (`1.2.3`, `1.2.3-rc.1`): pnpm reports the resolved version, so it must match. */
const EXACT_PIN_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Dependencies declared in the workspace but not covered by the collected
 * `pnpm -r licenses list --json` output. Non-empty means pnpm did not list every workspace
 * project (`-r` got lost) or reported a different resolved version than the declared pin.
 *
 * Exact pins are matched by `name@version`: pnpm prints the lockfile-resolved version, and
 * for a direct dependency pinned exactly it must equal the declared version. Peer dependencies
 * are matched by name only (their declared value is a range, the host provides the package);
 * declared ranges (`^`, `~`, …) are matched by name only too — pnpm may resolve them, or an
 * override such as `minimatch@9.0.5` against a parent's `^10`, to another version.
 * @returns {string[]} sorted `name@version` for uncovered exact pins, `name` for the rest.
 */
export function findUncovered(packages, manifests) {
  const exact = new Set(packages.map(({ name, version }) => `${name}@${version}`));
  const byName = new Set(packages.map(({ name }) => name));
  const uncovered = new Set();
  for (const { name, version, section } of collectDependencyDeclarations(manifests)) {
    if (section === 'peerDependencies' || !EXACT_PIN_RE.test(version)) {
      if (!byName.has(name)) uncovered.add(name);
    } else if (!exact.has(`${name}@${version}`)) {
      uncovered.add(`${name}@${version}`);
    }
  }
  return [...uncovered].sort();
}

// pnpm 12 output: { "<license>": [{ name, versions: ["1.2.3"], license, ... }], ... }
export function collectPackages(groups) {
  if (groups === null || typeof groups !== 'object' || Array.isArray(groups)) {
    throw new Error('unexpected pnpm licenses list --json format: expected an object keyed by license');
  }
  const packages = new Map();
  for (const [groupLicense, entries] of Object.entries(groups)) {
    if (!Array.isArray(entries)) {
      throw new Error(`unexpected pnpm licenses list --json format for license "${groupLicense}"`);
    }
    for (const entry of entries) {
      const name = typeof entry.name === 'string' ? entry.name : '(unknown package)';
      const versions = Array.isArray(entry.versions) && entry.versions.length > 0
        ? entry.versions.map(String)
        : ['(unknown version)'];
      const license = typeof entry.license === 'string' && entry.license.trim() !== ''
        ? entry.license
        : groupLicense;
      for (const version of versions) {
        packages.set(`${name}@${version}`, { name, version, license });
      }
    }
  }
  return [...packages.values()];
}

/** @returns {{ packages: object[], violations: object[] }} violations sorted by name, version. */
export function evaluatePackages(packages, allowed) {
  const violations = packages
    .filter(({ license }) => !isAllowed(license, allowed))
    .sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return { packages, violations };
}

function formatViolations(violations) {
  const rows = violations.map(({ name, version, license }) => ({
    package: `${name}@${version}`,
    license: String(license),
  }));
  const packageWidth = Math.max('package'.length, ...rows.map((row) => row.package.length));
  const licenseWidth = Math.max('license'.length, ...rows.map((row) => row.license.length));
  return [
    `Disallowed licenses (allowlist: ${allowlistHint}):`,
    '',
    `${'package'.padEnd(packageWidth)} → ${'license'.padEnd(licenseWidth)}`,
    `${'-'.repeat(packageWidth)}-+-${'-'.repeat(licenseWidth)}`,
    ...rows.map((row) => `${row.package.padEnd(packageWidth)} → ${row.license}`),
    '',
    `licenses: FAILED, ${violations.length} package(s) outside the allowlist`,
  ].join('\n');
}

export function main() {
  const allowed = readAllowlist();
  const packages = collectPackages(runPnpmLicenses());
  const uncovered = findUncovered(packages, readWorkspaceManifests());
  if (uncovered.length > 0) {
    throw new Error(
      [
        `${PNPM_LICENSES_COMMAND} does not cover workspace dependencies at their declared versions: ${uncovered.join(', ')}`,
        'the gate must list every workspace project (`-r`) at the declared pins, otherwise prod dependencies are unchecked',
      ].join('\n'),
    );
  }
  const { packages: checked, violations } = evaluatePackages(packages, allowed);
  if (checked.length === 0) {
    throw new Error('pnpm licenses list reported no packages; refusing to report success');
  }
  if (violations.length > 0) {
    console.log(formatViolations(violations));
    process.exitCode = 1;
    return;
  }
  console.log(`licenses: OK, ${checked.length} packages`);
}

function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') {
    return import.meta.main; // Node ≥ 24.2 / 22.18
  }
  // Fallback for older Node: compare the entry point with this file.
  const entry = process.argv[1];
  return typeof entry === 'string' && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isEntryPoint()) {
  try {
    main();
  } catch (error) {
    console.error(`licenses: ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
