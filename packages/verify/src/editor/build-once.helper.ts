/**
 * T5.3 B — «one client build per verify run» for every browser / structure suite.
 *
 * Before T5.3 every suite called `scripts/build-client.mjs` in its own `beforeAll`.
 * A `test:edit-golden` (or `test:history`) run starts 5–8 files in parallel, so
 * 5–8 builders compiled and published `dist/client.js` at the same time. On
 * Windows the tmp+rename publish could hit `EPERM` when the destination was
 * being replaced / read concurrently. `build-client.mjs` is now idempotent
 * (identical bytes → no write at all, T5.3 A); this helper additionally makes
 * the whole run build at most ONCE:
 *
 *  1. **In-process cache** — a module-level promise: every `ensureClientBuilt()`
 *     call in the same worker awaits the same build and gets the same stdout.
 *  2. **Cross-process lock** — `dist/.build-client.lock` is created with
 *     `open(..., 'wx')` (`O_CREAT | O_EXCL`): exactly one test process runs the
 *     builder. The others poll for the lock to disappear, then read
 *     `dist/.build-client.stamp.json` (written by the winner BEFORE the lock is
 *     released) and continue without building. The stamp carries the build
 *     summary stdout, so tests that parse the summary still see it when their
 *     process did not run the builder.
 *
 * Deadline / stale handling (no `proper-lockfile`, no dependencies):
 *  - a lock whose owner PID is gone, or whose mtime is older than
 *    `LOCK_STALE_MS` (60 s), is considered stale and removed by a waiter;
 *  - a waiter gives up after `LOCK_WAIT_TIMEOUT_MS` (20 s) with an error that
 *    names the lock file and its owner instead of hanging the suite;
 *  - the builder runs with `BUILD_TIMEOUT_MS` (120 s); its lock is released in
 *    `finally`, and a failed build leaves no stamp, so the next waiter tries
 *    (and reports the same real error) instead of silently using stale output.
 *
 * A run is identified by the moment `ensureClientBuilt()` was first called in
 * the process: a stamp is only reused when it was finished at/after that
 * moment. A later `vitest run` / `build:plugin` invocation therefore rebuilds
 * (idempotently — no write when the content is unchanged), so source edits are
 * never hidden by a stamp left over from a previous run.
 *
 * Only `plugin-build.test.ts` keeps calling the build script directly: it is
 * the test of the builder itself (parallel builds, retries, gates) and must not
 * be serialized behind this helper.
 */
import { execFile } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const DIST_DIR = join(PLUGIN_ROOT, 'dist');
const BUILD_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'build-client.mjs');
const CLIENT_DIST = join(DIST_DIR, 'client.js');
const EDITOR_DIST = join(DIST_DIR, 'editor.bundle.js');
const LOCK_FILE = join(DIST_DIR, '.build-client.lock');
const STAMP_FILE = join(DIST_DIR, '.build-client.stamp.json');
/** Build inputs used for the "artifacts are already current" check (late workers / repeated runs). */
const CLIENT_SOURCES_DIR = join(PLUGIN_ROOT, 'src', 'client');
const BUILD_INPUT_FILES = [BUILD_SCRIPT, join(PLUGIN_ROOT, 'package.json'), join(REPO_ROOT, 'pnpm-lock.yaml')];

/** How long a waiter polls the lock before failing with a diagnostic. */
const LOCK_WAIT_TIMEOUT_MS = 20_000;
/** Poll interval while another process builds. */
const LOCK_POLL_MS = 50;
/** A lock older than this (or owned by a dead PID) is considered abandoned. */
const LOCK_STALE_MS = 60_000;
/** Hard limit for the builder child process itself. */
const BUILD_TIMEOUT_MS = 120_000;

interface BuildStamp {
  readonly startedAt?: number;
  readonly finishedAt: number;
  readonly stdout: string;
  readonly pid?: number;
}

let inProcessBuild: Promise<string> | null = null;

/**
 * Builds `dist/client.js` + `dist/editor.bundle.js` at most once per test run.
 * Resolves with the builder's stdout (the summary line), also for waiting
 * processes that did not run the builder themselves. Never skips a real error:
 * a failed build rejects with the builder's stderr and is not cached.
 */
export function ensureClientBuilt(): Promise<string> {
  if (inProcessBuild === null) {
    inProcessBuild = buildOnce().catch((error: unknown) => {
      // A failed build must not poison later suites in the same worker.
      inProcessBuild = null;
      throw error;
    });
  }
  return inProcessBuild;
}

async function buildOnce(): Promise<string> {
  mkdirSync(DIST_DIR, { recursive: true });
  const waitStartedAt = Date.now();
  const deadline = waitStartedAt + LOCK_WAIT_TIMEOUT_MS;

  // Fast path: another process finished after we started waiting, or the
  // published artifacts are already newer than every build input.
  const early = usableStamp(waitStartedAt);
  if (early !== null) return early;

  for (;;) {
    if (tryAcquireLock()) break;
    const lock = readLock();
    if (lock !== null && isLockStale(lock)) {
      // Abandoned lock (dead owner / too old): one waiter removes it; if the
      // removal loses a race, the next poll re-evaluates (or sees the new lock).
      if (removeLockIfUnchanged(lock.raw)) {
        await sleep(10);
        continue;
      }
    }
    if (Date.now() >= deadline) {
      throw new Error(
        'ensureClientBuilt: timed out after ' +
          LOCK_WAIT_TIMEOUT_MS +
          ' ms waiting for the client build lock ' +
          LOCK_FILE +
          (lock === null ? ' (lock disappeared while polling)' : ' held by ' + lock.raw),
      );
    }
    if (lock !== null && isLockStale(lock)) {
      await sleep(LOCK_POLL_MS);
      continue;
    }
    await sleep(LOCK_POLL_MS);
    const stamp = usableStamp(waitStartedAt);
    if (stamp !== null) return stamp;
  }

  // We own the lock from here on.
  try {
    // A peer may have completed between our last stamp check and acquiring the lock.
    const stamp = usableStamp(waitStartedAt);
    if (stamp !== null) return stamp;
    const buildStartedAt = Date.now();
    const stdout = await runBuild();
    writeStamp({ startedAt: buildStartedAt, finishedAt: Date.now(), stdout, pid: process.pid });
    return stdout;
  } finally {
    releaseOwnLock();
  }
}

/** Runs the real builder asynchronously (does not block the event loop / other tests). */
async function runBuild(): Promise<string> {
  try {
    const result = await execFileAsync(process.execPath, [BUILD_SCRIPT], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: BUILD_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    });
    return typeof result.stdout === 'string' ? result.stdout : String(result.stdout);
  } catch (error) {
    const failure = error as { message?: unknown; stderr?: unknown; stdout?: unknown; code?: unknown; killed?: boolean };
    const stderr = typeof failure.stderr === 'string' ? failure.stderr.trim() : '';
    const stdout = typeof failure.stdout === 'string' ? failure.stdout.trim() : '';
    const detail = [stderr, stdout].filter((part) => part !== '').join('\n');
    throw new Error(
      'ensureClientBuilt: client build failed (node ' +
        BUILD_SCRIPT +
        ')' +
        (failure.killed === true ? ': timed out after ' + BUILD_TIMEOUT_MS + ' ms' : '') +
        (detail === '' ? ': ' + (failure.message === undefined ? String(error) : String(failure.message)) : ':\n' + detail),
      { cause: error },
    );
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function artifactsExist(): boolean {
  return existsSync(CLIENT_DIST) && existsSync(EDITOR_DIST);
}

/**
 * A stamp is usable when (a) its build finished at/after this process started
 * waiting (a concurrent builder just completed), or (b) the build started after
 * the newest build input was modified — then the published artifacts already
 * reflect the current sources, so a late worker of the same run (or a repeated
 * run without source edits) does not need to build again. Any source edit after
 * the build started invalidates the stamp and triggers a fresh build.
 */
function usableStamp(since: number): string | null {
  const stamp = readStamp();
  if (stamp === null || !artifactsExist()) return null;
  if (stamp.finishedAt >= since) return stamp.stdout;
  if (stamp.startedAt !== undefined && stamp.startedAt >= latestInputMtime()) return stamp.stdout;
  return null;
}

function readStamp(): BuildStamp | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(STAMP_FILE, 'utf8'));
    if (parsed === null || typeof parsed !== 'object') return null;
    const value = parsed as { startedAt?: unknown; finishedAt?: unknown; stdout?: unknown; pid?: unknown };
    if (typeof value.finishedAt !== 'number' || typeof value.stdout !== 'string') return null;
    return {
      ...(typeof value.startedAt === 'number' ? { startedAt: value.startedAt } : {}),
      finishedAt: value.finishedAt,
      stdout: value.stdout,
      ...(typeof value.pid === 'number' ? { pid: value.pid } : {}),
    };
  } catch {
    return null;
  }
}

/** Newest mtime among the builder's inputs (client sources, build script, manifest, lockfile). */
function latestInputMtime(): number {
  let latest = 0;
  const visit = (dir: string): void => {
    let entries: { name: string; isDirectory(): boolean }[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      try {
        const mtime = statSync(full).mtimeMs;
        if (mtime > latest) latest = mtime;
      } catch {
        /* a source disappearing mid-scan is not a reason to skip the build */
        latest = Number.POSITIVE_INFINITY;
        return;
      }
    }
  };
  visit(CLIENT_SOURCES_DIR);
  for (const input of BUILD_INPUT_FILES) {
    try {
      const mtime = statSync(input).mtimeMs;
      if (mtime > latest) latest = mtime;
    } catch {
      /* optional input (e.g. no lockfile) */
    }
  }
  return latest;
}

function writeStamp(stamp: BuildStamp): void {
  // The winner writes the stamp before releasing the lock; waiters only read it
  // after the lock is gone. A partial read is treated as "no stamp" and retried.
  writeFileSync(STAMP_FILE, JSON.stringify(stamp), 'utf8');
}

interface LockRead {
  readonly raw: string;
}

function readLock(): LockRead | null {
  try {
    return { raw: readFileSync(LOCK_FILE, 'utf8') };
  } catch {
    return null;
  }
}

/** O_CREAT | O_EXCL: exactly one process wins. */
function tryAcquireLock(): boolean {
  let fd: number;
  try {
    fd = openSync(LOCK_FILE, 'wx');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  }
  try {
    try {
      writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now(), host: hostname() }), 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    try {
      unlinkSync(LOCK_FILE);
    } catch {
      /* best-effort cleanup of our half-created lock */
    }
    throw error;
  }
  return true;
}

function isLockStale(lock: LockRead): boolean {
  let pid: number | null = null;
  let startedAt: number | null = null;
  try {
    const parsed = JSON.parse(lock.raw) as { pid?: unknown; startedAt?: unknown };
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) pid = parsed.pid;
    if (typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)) startedAt = parsed.startedAt;
  } catch {
    // The owner created the file with O_EXCL and is writing its body right now:
    // an unparseable/empty lock is only stale once it is old.
  }
  if (pid !== null && !isProcessAlive(pid)) return true;
  let age: number;
  try {
    age = Date.now() - statSync(LOCK_FILE).mtimeMs;
  } catch {
    return false;
  }
  if (age > LOCK_STALE_MS) return true;
  return startedAt !== null && Date.now() - startedAt > LOCK_STALE_MS;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = the process exists but belongs to someone else; ESRCH = gone.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Removes an abandoned lock only if nobody replaced it in the meantime; `true` when removed. */
function removeLockIfUnchanged(raw: string): boolean {
  try {
    if (readFileSync(LOCK_FILE, 'utf8') !== raw) return false;
    unlinkSync(LOCK_FILE);
    return true;
  } catch {
    /* another waiter removed it first */
    return false;
  }
}

/** Removes the lock only when it is still ours. */
function releaseOwnLock(): void {
  try {
    const parsed = JSON.parse(readFileSync(LOCK_FILE, 'utf8')) as { pid?: unknown };
    if (parsed.pid === process.pid) unlinkSync(LOCK_FILE);
  } catch {
    /* already gone or replaced after a stale takeover */
  }
}
