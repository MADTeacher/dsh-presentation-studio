// Types for scripts/licenses.mjs (consumed by src/licenses.test.ts and TypeScript).
// Keep in sync with the JSDoc in licenses.mjs.

/** One installed `name@version` with the license expression pnpm reported for it. */
export interface LicensePackage {
  name: string;
  version: string;
  license: string;
}

export interface Evaluation {
  packages: readonly LicensePackage[];
  /** Packages whose license is not allowed, sorted by name, then version. */
  violations: readonly LicensePackage[];
}

/** Canonical SPDX identifier for a license id or a variant seen in the wild. */
export declare function canonicalLicense(identifier: string): string;

/** Lookup set (canonical, lower-case) for `isAllowed`. */
export declare function toAllowSet(identifiers: readonly string[]): Set<string>;

/** Leaf identifiers of an expression (licenses and WITH exceptions), canonical. Tokens only — not validated; use `isAllowed` for validation. */
export declare function licenseParts(expression: string): string[];

/**
 * SPDX semantics per ADR-07: `OR` passes when at least one alternative is allowlisted,
 * `AND` requires all, `WITH` is strict (the exception must be allowlisted), anything else fails.
 */
export declare function isAllowed(expression: string, allowed: ReadonlySet<string>): boolean;

/** Flattens `pnpm licenses list --json` into one entry per `name@version`. Throws on unexpected format. */
export declare function collectPackages(groups: unknown): LicensePackage[];

export declare function evaluatePackages(
  packages: readonly LicensePackage[],
  allowed: ReadonlySet<string>,
): Evaluation;

/** The pnpm command the gate runs; `-r` (all workspace projects) is mandatory. */
export declare const PNPM_LICENSES_COMMAND: 'pnpm -r licenses list --json';

/** `package.json` sections whose dependencies the gate expects in the pnpm output. */
export declare const DEPENDENCY_SECTIONS: readonly string[];

export interface WorkspaceManifest {
  /** `root` or the directory name under `packages/`. */
  dir: string;
  manifest: unknown;
}

/** One dependency declaration of a workspace manifest (workspace packages and DSH peers already excluded). */
export interface DependencyDeclaration {
  name: string;
  version: string;
  /** `root` or the directory name under `packages/`. */
  dir: string;
  section: string;
}

/**
 * Declared dependencies (`dependencies`, `devDependencies`, `optionalDependencies`,
 * `peerDependencies`) of every manifest, excluding workspace packages and
 * `@deepseek-ai/*` peerDependencies (DSH host packages).
 */
export declare function collectDependencyDeclarations(
  manifests: readonly WorkspaceManifest[],
): DependencyDeclaration[];

/** Root `package.json` + every `packages/<dir>/package.json`, sorted by directory name. */
export declare function readWorkspaceManifests(root?: string): WorkspaceManifest[];

/**
 * Declared dependency names (all sections) minus workspace packages and `@deepseek-ai/*`
 * peerDependencies, sorted and unique.
 */
export declare function collectDependencyNames(manifests: readonly WorkspaceManifest[]): string[];

/**
 * Declared dependencies missing from the pnpm output. Exact pins are matched by
 * `name@version` (a version mismatch is uncovered); peers and ranges are matched by name.
 * Non-empty means the gate lost `-r` or pnpm resolved a different version than declared.
 */
export declare function findUncovered(
  packages: readonly LicensePackage[],
  manifests: readonly WorkspaceManifest[],
): string[];

/**
 * CLI entry: runs pnpm, prints `licenses: OK, N packages` or the violation table; sets `process.exitCode`.
 * Executed only when the module is the entry point (`import.meta.main`, Node ≥ 24.2 / 22.18; fallback by `argv[1]`).
 */
export declare function main(): void;
