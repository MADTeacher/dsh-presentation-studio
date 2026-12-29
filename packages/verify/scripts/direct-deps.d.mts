// Types for scripts/direct-deps.mjs (consumed by src/direct-deps.test.ts and TypeScript).
// Keep in sync with the JSDoc in direct-deps.mjs.

/** One row of the ADR-07 table, as mirrored in direct-deps.allowlist.json. */
export interface MirrorRow {
  name: string;
  /** Exact version, as pinned in `package.json`. */
  version: string;
  /** SPDX identifier; must be in license-allowlist.json. */
  license: string;
  /** `root` or a directory under `packages/` where the row may be declared. */
  packages: string[];
}

/** One `dependencies`/`devDependencies`/`optionalDependencies`/`peerDependencies` entry. */
export interface Declaration {
  name: string;
  version: string;
  /** `root` or the directory under `packages/`. */
  dir: string;
  section: string;
  /** Workspace packages (from workspace manifests or `@prs/*`) and `@deepseek-ai/*` peers — never checked. */
  exempt: boolean;
}

export interface Violation extends Declaration {
  /** Human-readable reason: not in ADR-07, version mismatch, or package not listed. */
  problem: string;
}

export interface DirectDepsEvaluation {
  /** Number of mirror rows matched by at least one declaration. */
  matched: number;
  mirrorSize: number;
  violations: readonly Violation[];
  /** Names of mirror rows declared nowhere — planned dependencies (ADR-07), warning only. */
  planned: readonly string[];
  /** Mirror rows whose license is outside license-allowlist.json. */
  mirrorErrors: readonly string[];
}

/** Sections of `package.json` the gate reads. */
export declare const DIRECT_DEPS_SECTIONS: readonly string[];

/** Parses and validates the mirror; throws when the file is unreadable or malformed. */
export declare function readMirror(path?: string): MirrorRow[];

/** Every declaration of the given manifests (workspace packages and DSH peers marked `exempt`). */
export declare function collectDeclarations(
  manifests: readonly { dir: string; manifest: unknown }[],
): Declaration[];

export declare function evaluateDirectDeps(
  declarations: readonly Declaration[],
  mirror: readonly MirrorRow[],
  licenseAllowed: ReadonlySet<string>,
): DirectDepsEvaluation;

/**
 * CLI entry: prints `direct-deps: OK, N entries` (plus one compact warning line naming the
 * planned rows) or the violation table; sets `process.exitCode` on failure.
 */
export declare function main(): void;
