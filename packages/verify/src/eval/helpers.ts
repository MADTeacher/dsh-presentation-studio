/**
 * T3.4 eval harness test helpers: temp dirs, child-process runners (no shell),
 * PNG size parsing and typed access to the plain-ESM modules in `eval/lib/*.mjs`.
 *
 * The harness itself is JavaScript (`eval/lib/*.mjs`) run by plain `node`
 * without a loader; tests load it dynamically and cast to the structural
 * interfaces declared here (kept in sync with the modules by these tests).
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Repository root (this file is `packages/verify/src/eval/helpers.ts`). */
export const REPO = resolve(import.meta.dirname, '../../../..');
export const EVAL_DIR = join(REPO, 'eval');
export const RUN_MJS = join(EVAL_DIR, 'run.mjs');
export const SCREENSHOTS_MJS = join(EVAL_DIR, 'screenshots.mjs');
export const CLI_BIN = join(REPO, 'packages/cli/src/bin.ts');
export const TASKS_MANIFEST = join(REPO, 'fixtures/eval/tasks.v1.json');
export const EVAL_TASKS_DIR = join(REPO, 'fixtures/eval');
export const SOURCE_MD = join(REPO, 'fixtures/eval/sources/amortized-analysis.md');
export const SEED_DECK = join(REPO, 'fixtures/eval/seeds/sorting-basics');
export const BINARY_SEARCH_DECK = join(REPO, 'fixtures/decks/real/binary-search');
export const BASIC_DECK = join(REPO, 'fixtures/decks/basic');
export const CYRILLIC_DECK = join(REPO, 'fixtures/decks/cyrillic');

// ── dynamic module loading ──────────────────────────────────────────────────

export async function loadEvalLib<T>(name: string): Promise<T> {
  return (await import(pathToFileURL(join(EVAL_DIR, 'lib', name)).href)) as T;
}

export async function loadScreenshotsModule(): Promise<ScreenshotsLib> {
  return (await import(pathToFileURL(SCREENSHOTS_MJS).href)) as ScreenshotsLib;
}

// ── types of the eval manifest / harness data ───────────────────────────────

export interface EvalTask {
  id: string;
  slug: string;
  scenario: 'topic' | 'ingest' | 'update';
  title: string;
  prompt: string;
  slides: { min: number; max: number };
  layouts: Record<string, number>;
  content: Record<string, number>;
  notesMin: number;
  maxFreeSlides: number;
  maxLintWarnings: number;
  export: string[];
  source?: { kind: string; path: string };
  ingest?: { minSections: number; outlineMinChars: number; minSectionTitlesInOutline: number; minLayoutIdsInOutline: number };
  seed?: string;
  update?: { preserveSlideIds: string[]; lockedElementId: string; addedLayouts: Record<string, number> };
}

export interface EvalManifest {
  version: number;
  name: string;
  tasks: EvalTask[];
  path: string;
  displayPath: string;
  raw: { version: number; name: string; tasks: EvalTask[] };
}

export interface TasksLib {
  LAYOUT_IDS: readonly string[];
  CONTENT_KINDS: readonly string[];
  SCENARIOS: readonly string[];
  loadManifest(options?: { manifestPath?: string | null; repoRoot?: string }): EvalManifest;
  validateManifest(data: unknown): string[];
  promptProblems(task: EvalTask): string[];
  extractLockedHtml(text: string, elementId: string): string | null;
  normalizeTask(task: EvalTask): EvalTask;
  isValidDateString(value: unknown): boolean;
  localDateString(now?: Date): string;
  defaultModelFor(profile: string): string;
}

export interface EvalCheck {
  id: string;
  ok: boolean;
  expected: string;
  actual: string;
  details?: Record<string, unknown>;
}

export interface EvalFailure {
  id: string;
  message: string;
}

export interface EvalMetrics {
  slides: number | null;
  lintErrors: number | null;
  lintWarnings: number | null;
  layouts: Record<string, number>;
  content: Record<string, number | null>;
  notes: number | null;
  freeSlides: number | null;
  pdfPages: number | null;
  htmlBytes: number | null;
  pdfBytes: number | null;
}

export interface EvalResult {
  id: string;
  pass: boolean;
  checks: EvalCheck[];
  metrics: EvalMetrics;
  failures: EvalFailure[];
}

export interface ManifestSlideLike {
  id: string;
  layout: string;
  notes?: boolean;
  fragments?: number;
  elements?: Array<{ kind: string }>;
}

export interface ManifestLike {
  id?: string;
  title?: string;
  slides: number;
  slides_detail: ManifestSlideLike[];
}

export interface ObservationLint {
  exit: number | null;
  parseOk: boolean;
  issues: Array<{ severity?: string }>;
  stdout?: string;
  stderr?: string;
}

export interface ObservationExport {
  exit: number | null;
  targets: string[];
  html: { exists: boolean; bytes: number; path: string | null };
  pdf: { exists: boolean; bytes: number; pages: number | null; path: string | null };
}

export interface ObservationIngest {
  buildIngestDirExists: boolean;
  sectionsFiles: Array<{ path: string; data: unknown; error: string | null }>;
  outlineFiles: Array<{ path: string; text: string }>;
}

export interface ObservationScreenshots {
  dir: string;
  shots: Array<{ slideId: string; path: string; exists: boolean; bytes: number }>;
}

export interface Observation {
  taskId?: string;
  runEntry: boolean;
  runDeck: string | null;
  deckDirExists: boolean;
  deckYamlExists: boolean;
  slidesDirExists: boolean;
  lint: ObservationLint;
  build: { exit: number | null };
  manifest: ManifestLike | null;
  sources: Array<{ file: string; text: string }>;
  staticHtml: Record<string, string>;
  export: ObservationExport;
  ingest: ObservationIngest;
  screenshots: ObservationScreenshots | null;
}

export interface CriteriaLib {
  evaluateTask(task: EvalTask, observation: Observation, baseline?: { lockedHtml: string } | string | null): EvalResult;
  contentMetrics(manifest: ManifestLike, staticHtml: Record<string, string>): Record<string, number> | null;
  layoutMetrics(manifest: ManifestLike): Record<string, number> | null;
}

export interface EvalBaseline {
  lockedElementId: string;
  lockedHtml: string;
  seedDir: string;
  sourceFile: string;
}

export interface ObserveLib {
  loadBaseline(task: EvalTask, options?: { repoRoot?: string }): EvalBaseline | null;
  countPdfPages(bytes: Uint8Array): number;
  observeIngest(deckPath: string): ObservationIngest;
  sanitizeLog(text: string, maxLength?: number): string;
  observeTask(
    task: EvalTask,
    options: { runDir: string; runEntry?: { deck?: string } | null; repoRoot?: string; screenshots?: boolean },
  ): Promise<{ observation: Observation; diagnostics: DiagnosticEntry[] }>;
}

export interface DiagnosticEntry {
  command: string;
  exit: number | null;
  timedOut?: boolean;
  stdout?: string;
  stderr?: string;
  note?: string;
  slideId?: string;
}

export interface ReportInput {
  date: string;
  profile: string;
  model: string;
  harnessName?: string;
  tasksPath?: string;
  runDir: string;
  tasks: EvalTask[];
  results: EvalResult[];
  diagnostics?: Record<string, DiagnosticEntry[]>;
}

export interface ReportJsonTask {
  id: string;
  pass: boolean;
  checks: EvalCheck[];
  metrics: EvalMetrics;
  failures: EvalFailure[];
  diagnostics?: DiagnosticEntry[];
}

export interface ReportJson {
  version: number;
  date: string;
  profile: string;
  model: string;
  harness: string;
  tasksPath?: string;
  runDir: string;
  tasks: ReportJsonTask[];
  summary: { total: number; passed: number; failed: number };
}

export interface ReportLib {
  formatBytes(bytes: number): string;
  buildReport(input: ReportInput): { markdown: string; json: ReportJson; jsonText: string };
  buildReportMarkdown(input: ReportInput): string;
  buildReportJson(input: ReportInput): ReportJson;
}

export interface ScreenshotsLib {
  DEFAULT_WIDTH: number;
  HELP_TEXT: string;
  ScreenshotArgError: new (message: string) => Error;
  parseScreenshotsArgs(argv: string[]): { help: boolean; deck?: string; out?: string; width?: number; slides?: string[] | null };
  main(argv: string[]): Promise<number>;
}

// ── process helpers ─────────────────────────────────────────────────────────

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string | undefined;
  timeoutMs?: number | undefined;
}

/** Runs `node <script> ...args` as a child process (no shell). */
export function runNode(script: string, args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [script, ...args],
      {
        cwd: options.cwd ?? REPO,
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeoutMs ?? 290_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: '1' },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          if ((error as { killed?: boolean }).killed === true) {
            rejectPromise(new Error(`процесс ${script} убит по таймауту\n${String(stderr)}`));
            return;
          }
          const code = typeof error.code === 'number' ? error.code : -1;
          resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        resolvePromise({ code: 0, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** Runs `node eval/run.mjs ...args`. */
export function runEval(args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
  return runNode(RUN_MJS, args, options);
}

/** Runs `node packages/cli/src/bin.ts ...args`. */
export function runCli(args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
  return runNode(CLI_BIN, args, options);
}

/** Runs `node eval/screenshots.mjs ...args`. */
export function runScreenshotsCli(args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
  return runNode(SCREENSHOTS_MJS, args, options);
}

// ── temp dirs / filesystem helpers ──────────────────────────────────────────

const tempRoots: string[] = [];

/** Creates a temp dir removed by `cleanupTempRoots()`. */
export function tempRoot(prefix = 'prs-eval-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

export function cleanupTempRoots(): void {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Recursively copies a fixture deck to a temp location (fixtures are never written to). */
export function copyFixture(src: string, dest: string): void {
  cpSync(src, dest, { recursive: true });
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function readJsonFile<T = unknown>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** Writes canonical JSON (2 spaces + trailing LF, UTF-8, no BOM). */
export function writeJsonFile(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/** PNG dimensions from the IHDR chunk (big-endian bytes 16–23). */
export function pngSize(buffer: Buffer): { width: number; height: number } {
  const signature = buffer.subarray(0, 8);
  if (signature.length < 8 || signature[0] !== 0x89 || signature[1] !== 0x50 || signature[2] !== 0x4e || signature[3] !== 0x47) {
    throw new Error('not a PNG');
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
