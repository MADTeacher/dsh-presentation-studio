/**
 * Slides watcher of the Presentation Studio host (T5.1; SPEC §15, D12).
 *
 * Watches only the direct children of `<deck>/slides` with `fs.watch(...,
 * {persistent:false})` (non-recursive). Events are coalesced by a quiet period
 * and turned into an added/modified/deleted diff of a sha256 baseline; a
 * non-empty diff calls `onExternal(files)` with deck-relative POSIX paths
 * (`slides/NN-x.html`). Dot-files and `*.tmp` are ignored.
 *
 * Own plugin work is excluded by a per-deck own-work counter: while it is
 * positive, events and pending timers are dropped, and `endOwnWork` re-snapshots
 * the baseline after the write (so atomic `writeSlide` renames and
 * `reconcileIds` writes never look external). A watcher error closes only the
 * watcher (never throws); the next `start()` re-attaches.
 *
 * @module host/watcher
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, watch } from 'node:fs';
import type { Dirent, FSWatcher } from 'node:fs';
import { join } from 'node:path';

/** Quiet period after the last `fs.watch` event before the snapshot is compared (D12). */
export const EXTERNAL_QUIET_MS = 400;

export interface SlidesWatcherOptions {
  /** Debounce/quiet window in ms (default `EXTERNAL_QUIET_MS`). */
  quietMs?: number | undefined;
  /** Called with sorted deck-relative POSIX paths (`slides/…`) when the snapshot changed. */
  onExternal: (files: string[]) => void | Promise<void>;
}

function normalizeQuiet(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * Watches `slides/` of one deck. `start()`/`stop()` are idempotent and safe on
 * a missing `slides/` directory; `beginOwnWork`/`endOwnWork` pause detection
 * during plugin writes and resync the baseline afterwards.
 */
export class SlidesWatcher {
  readonly deckId: string;
  readonly root: string;
  private readonly quietMs: number;
  private readonly onExternal: (files: string[]) => void | Promise<void>;
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ownWork = 0;
  private baseline = new Map<string, string>();

  constructor(deckId: string, root: string, options: SlidesWatcherOptions) {
    this.deckId = deckId;
    this.root = root;
    this.quietMs = normalizeQuiet(options.quietMs, EXTERNAL_QUIET_MS);
    this.onExternal = options.onExternal;
  }

  /** Snapshot of the watched `slides/` directory: `slides/<name>` → sha256 hex (POSIX paths). */
  snapshot(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [path, hash] of this.takeSnapshot()) out[path] = hash;
    return out;
  }

  /**
   * Snapshots the baseline and starts `fs.watch` on `slides/` (idempotent). A
   * missing directory or a failing `fs.watch` leaves the watcher absent without
   * throwing; a later `start()` retries.
   */
  start(): void {
    if (this.watcher !== undefined) return;
    this.baseline = this.takeSnapshot();
    this.attach();
  }

  /** Stops `fs.watch` and cancels a pending quiet timer (idempotent). */
  stop(): void {
    this.cancelTimer();
    this.closeWatcher();
  }

  /** Pauses detection for a plugin write; drops events and a pending timer. */
  beginOwnWork(): void {
    this.ownWork += 1;
    this.cancelTimer();
  }

  /** Resumes detection; at zero re-snapshots the baseline after the plugin write. */
  endOwnWork(): void {
    if (this.ownWork > 0) this.ownWork -= 1;
    if (this.ownWork === 0) {
      this.cancelTimer();
      this.baseline = this.takeSnapshot();
    }
  }

  /** Forces `baseline := current snapshot` (e.g. after a build that wrote reconciled slides). */
  resync(): void {
    this.baseline = this.takeSnapshot();
  }

  /* ------------------------------------------------------------ internals -- */

  private attach(): void {
    const dir = join(this.root, 'slides');
    if (!existsSync(dir)) return;
    try {
      const watcher = watch(dir, { persistent: false }, () => {
        this.schedule();
      });
      watcher.on('error', () => {
        // A watcher error (network/OneDrive folder, directory removed) only closes
        // this watcher; the plugin keeps working and the next start() re-attaches.
        this.closeWatcher();
      });
      this.watcher = watcher;
    } catch {
      this.watcher = undefined;
    }
  }

  private closeWatcher(): void {
    const watcher = this.watcher;
    this.watcher = undefined;
    if (watcher === undefined) return;
    try {
      watcher.close();
    } catch {
      // Closing a watcher that already errored must never throw into the host.
    }
  }

  private cancelTimer(): void {
    const timer = this.timer;
    this.timer = undefined;
    if (timer !== undefined) clearTimeout(timer);
  }

  private schedule(): void {
    if (this.ownWork > 0) {
      this.cancelTimer();
      return;
    }
    this.cancelTimer();
    const timer = setTimeout(() => {
      if (this.timer === timer) this.timer = undefined;
      this.detect();
    }, this.quietMs);
    // Do not keep a Node process alive because of a pending quiet timer.
    if (typeof timer.unref === 'function') timer.unref();
    this.timer = timer;
  }

  private takeSnapshot(): Map<string, string> {
    const out = new Map<string, string>();
    const dir = join(this.root, 'slides');
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const name = entry.name;
      if (name === '' || name.startsWith('.') || name.toLowerCase().endsWith('.tmp')) continue;
      try {
        const data = readFileSync(join(dir, name));
        out.set(`slides/${name}`, createHash('sha256').update(data).digest('hex'));
      } catch {
        // The file may disappear between readdir and read; the next event/snapshot catches it.
      }
    }
    return out;
  }

  private detect(): void {
    if (this.ownWork > 0) return;
    const next = this.takeSnapshot();
    const changed: string[] = [];
    const paths = new Set<string>([...this.baseline.keys(), ...next.keys()]);
    for (const path of [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const before = this.baseline.get(path);
      const after = next.get(path);
      if (before === undefined || after === undefined || before !== after) changed.push(path);
    }
    if (changed.length === 0) return;
    this.baseline = next;
    try {
      const result = this.onExternal(changed);
      if (result !== undefined && typeof (result as Promise<void>).then === 'function') {
        void (result as Promise<void>).catch(() => undefined);
      }
    } catch {
      // The watcher must never throw into the event loop; the next external event is still noticed.
    }
  }
}
