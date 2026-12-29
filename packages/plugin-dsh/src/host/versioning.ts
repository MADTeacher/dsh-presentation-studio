/**
 * Versioning controller of the Presentation Studio host (T5.1; SPEC §16, D5–D13).
 *
 * One controller per `DeckService` (created in its constructor, available as
 * `service.versioning`). Until `enable()` — done by `registerVersioning(ctx,
 * service)` in the real plugin `apply` — timers, watchers and the `export:`
 * commit stay off, so tests/services that never register versioning behave
 * exactly as before T5.1. Explicit `flushManual`/`flushSession`/`commitSource`/
 * `commitExternal` work regardless of `enabled`.
 *
 * Events (DSH 0.4.0-rc.1, verified via `cordis_inspect` 2026-12-28):
 * - `agent/inbox/claimed` → task description of the first non-selection user
 *   message of the turn (selection messages from the bridge are skipped);
 * - `agent/turn-stopping` (serial) → early fire-and-forget end-of-turn flush;
 * - `api-session/status` → `true`: flush pending manual timers before the agent
 *   edits; `false`: fire-and-forget end-of-turn flush (idempotent with
 *   `turn-stopping`);
 * - `agent/disposed` → safety-net flush.
 * `agent:`, `manual:`, `external:` and `export:` commits are made by
 * `DeckService`; the controller only schedules/aggregates them.
 *
 * @module host/versioning
 */

import type { GitCommitResult } from './contracts.js';
import {
  AGENT_FALLBACK_DESCRIPTION,
  isSelectionMessage,
  normalizeAgentDescription,
  userMessageText,
} from './git.js';
import type { DeckService } from './service.js';
import { EXTERNAL_QUIET_MS, SlidesWatcher } from './watcher.js';

export { EXTERNAL_QUIET_MS };

/** Manual autocommit debounce: 60 s after the last successful manual edit (SPEC §16, D6). */
export const MANUAL_AUTOCOMMIT_MS = 60_000;

export interface VersioningOptions {
  gitExecutable?: string | undefined;
  manualDebounceMs?: number | undefined;
  externalQuietMs?: number | undefined;
}

export type VersioningEvent = 'agent/turn-stopping' | 'api-session/status' | 'agent/disposed' | 'agent/inbox/claimed';

/** Minimal host context used by `registerVersioning` (real Cordis `ctx` and fakes satisfy it). */
export interface VersioningHost {
  on(event: VersioningEvent, listener: (...args: unknown[]) => void): () => void;
  effect(callback: () => unknown, label?: string): unknown;
}

interface PendingSession {
  decks: Set<string>;
  description: string | null;
  descriptionTurn: number | undefined;
  descriptionSet: boolean;
}

const VERSIONING_EVENTS: readonly VersioningEvent[] = [
  'agent/turn-stopping',
  'api-session/status',
  'agent/disposed',
  'agent/inbox/claimed',
];

/** Controllers that already have their four host listeners (repeated `registerVersioning` must not duplicate them). */
const REGISTERED_CONTROLLERS = new WeakSet<VersioningController>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `agent.id` of a `{agent: {id}}` payload, or `undefined` for untrusted shapes. */
function agentIdOf(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const agent = payload['agent'];
  if (!isRecord(agent)) return undefined;
  const id = agent['id'];
  return typeof id === 'string' && id !== '' ? id : undefined;
}

function normalizeDelay(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function failedCommitResult(error: unknown): GitCommitResult {
  return {
    committed: false,
    sha: null,
    shortSha: null,
    subject: null,
    files: [],
    reason: 'failed',
    error: { code: 'E412', message: error instanceof Error ? error.message : String(error) },
  };
}

/**
 * Schedules and aggregates autocommits of one `DeckService`:
 * - manual edits → per-deck debounce timer (`manualDebounceMs`, default 60 s)
 *   → `commitSource(deckId, 'manual')`;
 * - agent mutations → accumulated per session/deck; description from the first
 *   non-selection user message of the turn; flushed on turn end (one commit per
 *   touched deck, idempotent, in-flight deduplicated);
 * - `api-session/status(true)` flushes pending manual timers before agent edits;
 * - the slides watcher of each opened deck → `commitExternal(deckId, exact files)`.
 */
export class VersioningController {
  private readonly service: DeckService;
  private readonly manualDebounceMs: number;
  private readonly externalQuietMs: number | undefined;
  private enabledFlag = false;
  private disposed = false;
  private readonly manualTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly watchers = new Map<string, SlidesWatcher>();
  private readonly knownDecks = new Map<string, string>();
  private readonly pendingSessions = new Map<string, PendingSession>();
  private readonly inflightSessions = new Map<string, Promise<GitCommitResult[]>>();
  private readonly inflightManual = new Map<string, Promise<GitCommitResult>>();

  constructor(service: DeckService, options: VersioningOptions = {}) {
    this.service = service;
    this.manualDebounceMs = normalizeDelay(options.manualDebounceMs, MANUAL_AUTOCOMMIT_MS);
    this.externalQuietMs =
      typeof options.externalQuietMs === 'number' && Number.isFinite(options.externalQuietMs) && options.externalQuietMs >= 0
        ? Math.floor(options.externalQuietMs)
        : undefined;
  }

  /** `true` after `enable()` (real `apply` via `registerVersioning`); timers/watchers/export commit require it. */
  get enabled(): boolean {
    return this.enabledFlag;
  }

  /**
   * Turns on the automation (idempotent): timers, watchers for already opened
   * decks, and the export commit. `flushManual`/`flushSession` are explicit and
   * work without `enable()`.
   */
  enable(): void {
    if (this.enabledFlag || this.disposed) return;
    this.enabledFlag = true;
    for (const [deckId, root] of this.knownDecks) this.startWatcher(deckId, root);
  }

  /**
   * Starts (or keeps) the slides watcher of a deck; called after a successful
   * `openDeck`/`buildDeck`. Remembered even before `enable()` so a later
   * `enable()` starts it. Idempotent; a watcher closed by an `error` is
   * re-attached on the next call.
   */
  watchDeck(deckId: string, root: string): void {
    if (this.disposed || typeof deckId !== 'string' || deckId === '' || typeof root !== 'string' || root === '') return;
    this.knownDecks.set(deckId, root);
    if (!this.enabledFlag) return;
    this.startWatcher(deckId, root);
  }

  /** Pauses external-change detection for a plugin write (called by `DeckService.runExclusive`). */
  beginOwnWork(deckId: string): void {
    this.watchers.get(deckId)?.beginOwnWork();
  }

  /** Resumes detection and re-snapshots the watcher baseline after the plugin write. */
  endOwnWork(deckId: string): void {
    this.watchers.get(deckId)?.endOwnWork();
  }

  /**
   * A successful manual UI edit (`prs_slide_patch` / `prs_slide_source_put`):
   * when enabled, (re)starts the per-deck 60 s debounce timer. Every new edit
   * resets it.
   */
  noteManualEdit(deckId: string): void {
    if (!this.enabledFlag || this.disposed) return;
    if (typeof deckId !== 'string' || deckId === '') return;
    this.cancelManual(deckId);
    const timer = setTimeout(() => {
      if (this.manualTimers.get(deckId) === timer) this.manualTimers.delete(deckId);
      this.background(this.flushManual(deckId));
    }, this.manualDebounceMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.manualTimers.set(deckId, timer);
  }

  /** Cancels a pending manual timer without committing (T5.2: before switch/restore; also `noteAgentMutation`). */
  cancelManual(deckId: string): void {
    const timer = this.manualTimers.get(deckId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.manualTimers.delete(deckId);
    }
  }

  /**
   * A successful mutation by an agent tool with a known session/deck (D5):
   * cancels the deck's pending manual timer (its edits go into the `agent:`
   * commit) and accumulates the deck for the session's end-of-turn flush.
   */
  noteAgentMutation(input: { sessionId: string; deckId: string; op: string }): void {
    if (!isRecord(input)) return;
    const sessionId = input.sessionId;
    const deckId = input.deckId;
    if (typeof sessionId !== 'string' || sessionId === '' || typeof deckId !== 'string' || deckId === '') return;
    // The agent's edit and the owner's still-pending edit belong to one agent commit
    // (rare race documented in D5); do not let the manual timer fire in between.
    this.cancelManual(deckId);
    this.pendingFor(sessionId).decks.add(deckId);
  }

  /**
   * Flushes one deck's manual commit immediately: cancels its timer, runs
   * `service.commitSource(deckId, 'manual')` and returns its result. Clean when
   * there is nothing to commit (`reason:'clean'`). Explicit call, works without
   * `enable()`. Concurrent calls for the same deck share one in-flight commit.
   */
  flushManual(deckId: string): Promise<GitCommitResult> {
    this.cancelManual(deckId);
    const existing = this.inflightManual.get(deckId);
    if (existing !== undefined) return existing;
    const run = (async (): Promise<GitCommitResult> => {
      try {
        return await this.service.commitSource(deckId, 'manual');
      } catch (error) {
        return failedCommitResult(error);
      }
    })();
    this.inflightManual.set(deckId, run);
    const clear = (): void => {
      if (this.inflightManual.get(deckId) === run) this.inflightManual.delete(deckId);
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * End-of-turn flush of one session (D5): synchronously takes the accumulated
   * `{deckId → touched}` set and description, clears them, then commits each
   * deck with `service.commitSource(deckId, 'agent', {description})`. A second
   * call while the first is in flight returns the same promise; a call with no
   * new mutations yields `[]`. Never rejects (git failures become result
   * entries). Explicit call, works without `enable()`.
   */
  flushSession(sessionId: string): Promise<GitCommitResult[]> {
    const id = typeof sessionId === 'string' ? sessionId : '';
    if (id === '') return Promise.resolve([]);
    const inflight = this.inflightSessions.get(id);
    if (inflight !== undefined) return inflight;
    const pending = this.pendingSessions.get(id);
    if (pending === undefined) return Promise.resolve([]);
    // Take and clear synchronously, before any await: a concurrent second flush sees nothing new.
    this.pendingSessions.delete(id);
    const deckIds = [...pending.decks];
    if (deckIds.length === 0) return Promise.resolve([]);
    const description = pending.description ?? AGENT_FALLBACK_DESCRIPTION;
    const run = (async (): Promise<GitCommitResult[]> => {
      const results: GitCommitResult[] = [];
      for (const deckId of deckIds) {
        try {
          results.push(await this.service.commitSource(deckId, 'agent', { description }));
        } catch (error) {
          results.push(failedCommitResult(error));
        }
      }
      return results;
    })();
    this.inflightSessions.set(id, run);
    const clear = (): void => {
      if (this.inflightSessions.get(id) === run) this.inflightSessions.delete(id);
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * `agent/inbox/claimed`: the first non-selection user message of a turn
   * becomes its task description (normalised, ≤ 72 chars with `…`, empty →
   * fallback `правки агента`); later messages of the same turn are ignored.
   * Selection messages (`source.kind === 'presentation-studio'`) are skipped.
   */
  onUserMessage(payload: unknown): void {
    if (!isRecord(payload)) return;
    const sessionId = agentIdOf(payload);
    if (sessionId === undefined) return;
    const message = payload['message'];
    if (isSelectionMessage(message)) return;
    const pending = this.pendingFor(sessionId);
    const turnRaw = payload['turn'];
    const turn = typeof turnRaw === 'number' ? turnRaw : undefined;
    if (pending.descriptionSet && pending.descriptionTurn === turn) return;
    pending.description = normalizeAgentDescription(userMessageText(message));
    pending.descriptionTurn = turn;
    pending.descriptionSet = true;
  }

  /** `agent/turn-stopping` (serial): early fire-and-forget end-of-turn flush; returns `undefined` immediately. */
  onTurnStopping(payload: unknown): void {
    const sessionId = agentIdOf(payload);
    if (sessionId !== undefined) this.background(this.flushSession(sessionId));
  }

  /**
   * `api-session/status`: `true` — fire-and-forget flush of every pending
   * manual timer (before the agent's edits, queued ahead of them); `false` —
   * fire-and-forget end-of-turn `flushSession`. Returns synchronously.
   */
  onSessionStatus(sessionId: unknown, running: unknown): void {
    if (typeof sessionId !== 'string' || sessionId === '') return;
    if (running === true) {
      for (const deckId of [...this.manualTimers.keys()]) this.background(this.flushManual(deckId));
      return;
    }
    if (running === false) this.background(this.flushSession(sessionId));
  }

  /** `agent/disposed`: safety-net fire-and-forget end-of-turn flush. */
  onAgentDisposed(payload: unknown): void {
    const sessionId = agentIdOf(payload);
    if (sessionId !== undefined) this.background(this.flushSession(sessionId));
  }

  /**
   * Stops timers and watchers and awaits in-flight flushes (manual and
   * session), but never flushes a pending manual timer itself. Idempotent,
   * never throws; called by `DeckService.close()`.
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    for (const timer of this.manualTimers.values()) clearTimeout(timer);
    this.manualTimers.clear();
    for (const watcher of this.watchers.values()) {
      try {
        watcher.stop();
      } catch {
        // A watcher must never prevent service shutdown.
      }
    }
    this.watchers.clear();
    this.knownDecks.clear();
    const inflight: Promise<unknown>[] = [...this.inflightSessions.values(), ...this.inflightManual.values()];
    if (inflight.length > 0) await Promise.allSettled(inflight);
    this.inflightSessions.clear();
    this.inflightManual.clear();
    this.pendingSessions.clear();
  }

  /* ------------------------------------------------------------ internals -- */

  private pendingFor(sessionId: string): PendingSession {
    let pending = this.pendingSessions.get(sessionId);
    if (pending === undefined) {
      pending = { decks: new Set<string>(), description: null, descriptionTurn: undefined, descriptionSet: false };
      this.pendingSessions.set(sessionId, pending);
    }
    return pending;
  }

  /** Fire-and-forget wrapper: never leaves an unhandled rejection. */
  private background(promise: Promise<unknown>): void {
    void promise.then(
      () => undefined,
      () => undefined,
    );
  }

  private startWatcher(deckId: string, root: string): void {
    let watcher = this.watchers.get(deckId);
    if (watcher !== undefined && watcher.root !== root) {
      watcher.stop();
      this.watchers.delete(deckId);
      watcher = undefined;
    }
    if (watcher === undefined) {
      watcher = new SlidesWatcher(deckId, root, {
        quietMs: this.externalQuietMs,
        onExternal: (files) => this.handleExternal(deckId, files),
      });
      this.watchers.set(deckId, watcher);
    }
    watcher.start();
  }

  private async handleExternal(deckId: string, files: string[]): Promise<void> {
    try {
      // DeckService updates state.git (externalChange/lastCommit/error) itself.
      await this.service.commitExternal(deckId, files);
    } catch {
      // The watcher callback must never throw; the client polling/E409 path still notices the edit.
    }
  }
}

/**
 * Registers the four versioning listeners on the host context through
 * `ctx.effect` (so Cordis unload removes them), enables the controller and
 * returns `service.versioning`. Repeated calls do not add duplicate listeners;
 * listener exceptions are swallowed so a versioning problem never breaks the host.
 */
export function registerVersioning(ctx: unknown, service: DeckService): VersioningController {
  const controller = service.versioning;
  controller.enable();
  if (REGISTERED_CONTROLLERS.has(controller)) return controller;
  REGISTERED_CONTROLLERS.add(controller);
  const host = ctx as VersioningHost;
  const listeners: Record<VersioningEvent, (...args: unknown[]) => void> = {
    'agent/turn-stopping': (payload: unknown) => controller.onTurnStopping(payload),
    'api-session/status': (sessionId: unknown, running: unknown) => controller.onSessionStatus(sessionId, running),
    'agent/disposed': (payload: unknown) => controller.onAgentDisposed(payload),
    'agent/inbox/claimed': (payload: unknown) => controller.onUserMessage(payload),
  };
  for (const event of VERSIONING_EVENTS) {
    const listener = listeners[event];
    host.effect(
      () =>
        host.on(event, (...args: unknown[]) => {
          try {
            listener(...args);
          } catch {
            // Versioning bookkeeping must never throw into the DSH event emitter.
          }
        }),
      `prs: versioning ${event}`,
    );
  }
  return controller;
}
