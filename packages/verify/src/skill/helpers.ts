/**
 * Shared helpers of the T3.1 skill tests (`packages/verify/src/skill/**`).
 *
 * All tests are read-only for the repository except for builds into fresh
 * temp directories (`node skill/scripts/build.mjs --out <tmp>`). The helper
 * keeps the expected SPEC values (topic order, layout ids, report shape) as
 * explicit literals so the tests do not merely re-import the implementation.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Absolute repository root (`packages/verify/src/skill/helpers.ts` → `../../../..`). */
export const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));

export const BUILD_SCRIPT = join(REPO_ROOT, 'skill', 'scripts', 'build.mjs');
export const BUDGET_SCRIPT = join(REPO_ROOT, 'skill', 'scripts', 'budget.mjs');

/** The nine guide topics in SPEC §14 order (literal, independent of the implementation). */
export const GUIDE_TOPICS_SPEC = [
  'process',
  'layouts',
  'conventions',
  'style',
  'code-math-diagrams',
  'ingest',
  'export',
  'troubleshooting',
  'free-and-locked',
] as const;

/** The 15 layout ids in SPEC §5 / catalog order (literal). */
export const LAYOUT_IDS_SPEC = [
  'title',
  'section',
  'bullets',
  'two-col',
  'code-walk',
  'code-full',
  'image-focus',
  'image-side',
  'table',
  'comparison',
  'steps',
  'diagram',
  'quote',
  'summary',
  'free',
] as const;

/** Prompt section budget (T3.1 contract): `ceil(chars/4)+4 <= 2000` ⇒ `chars <= 7984`. */
export const PROMPT_TOKENS_LIMIT = 2000;
export const PROMPT_CHARS_LIMIT = 7984;
export const GUIDE_CHARS_LIMIT = 7800;
export const GUIDE_MIN_CHARS = 150;

export interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Runs a Node script with the current Node binary; stdout/stderr are captured (UTF-8). */
export function runNode(script: string, args: readonly string[], cwd: string = REPO_ROOT): RunResult {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', windowsHide: true });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

export interface MetricBlock {
  readonly chars: number;
  readonly bytes: number;
  readonly tokens: number;
  readonly sha256: string;
}

export interface PromptMetricBlock extends MetricBlock {
  readonly words: number;
  readonly lines: number;
}

export interface BudgetReport {
  readonly version: number;
  readonly limits: {
    readonly promptTokens: number;
    readonly promptChars: number;
    readonly guideChars: number;
    readonly charsPerToken: number;
    readonly blockOverhead: number;
  };
  readonly prompt: PromptMetricBlock;
  readonly guides: Readonly<Record<string, MetricBlock>>;
  readonly skillMd: MetricBlock;
  readonly examples: { readonly count: number; readonly totalChars: number };
  readonly total: { readonly chars: number; readonly bytes: number; readonly tokens: number };
}

export interface GuidesJson {
  readonly guides: Readonly<Record<string, string>>;
  readonly prompt: string;
}

export interface GeneratedSkillModule {
  readonly GUIDE_TOPICS: readonly string[];
  readonly GUIDES: Readonly<Record<string, string>>;
  readonly PROMPT_TEXT: string;
}

export function readJsonFile<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Every regular file under `root`, as sorted POSIX paths relative to `root`. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(relative(root, full).split(sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

/** SHA-256 of every file under `root` keyed by relative POSIX path. */
export function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of listFiles(root)) {
    out[rel] = createHash('sha256').update(readFileSync(join(root, ...rel.split('/')))).digest('hex');
  }
  return out;
}

/** Creates a fresh temp directory with the given prefix. */
export function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Removes a temp directory (best-effort; `''` is ignored). */
export function removeDir(dir: string): void {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
}

/** Generated artifact paths relative to the repo root / `--out` root. */
export const ARTIFACTS = {
  generatedTs: 'packages/plugin-dsh/src/host/tools/skill.generated.ts',
  promptMd: 'packages/plugin-dsh/generated/prompt.md',
  guidesJson: 'packages/plugin-dsh/generated/guides.json',
  budgetJson: 'skill/generated/budget.json',
  coreMd: 'skill/SKILL.core.md',
  skillMd: 'skill/generated/dsh/presentation-studio/SKILL.md',
  dshGuidesDir: 'skill/generated/dsh/presentation-studio/guides',
  examplesDir: 'skill/examples',
  layoutsEn: 'skill/layouts.en.json',
} as const;
