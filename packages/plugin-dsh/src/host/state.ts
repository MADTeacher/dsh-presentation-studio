/**
 * In-memory host state of Presentation Studio (T2.1): current deck/slide, the
 * last selection sent to an agent (T2.4), highlights (`highlight_set`), busy
 * sessions (`api-session/status`, T2.4), the last operation, git state (T5.1:
 * availability/error, last commit, last external change) and a monotonic
 * `revision`. The state is reset when the plugin unloads/restarts; the source of
 * truth for decks is the filesystem.
 *
 * `getState()` never bumps the revision; every actual change (cache/build, current
 * deck/slide, selection, highlight, busy, lastOperation) calls `bump()`.
 *
 * @module host/state
 */

import type {
  GitBusyAction,
  GitBusyState,
  GitExternalChange,
  GitLastCommit,
  GitStateSnapshot,
  Highlight,
  HostStateSnapshot,
  LastOperation,
  Selection,
} from './contracts.js';

function copySelection(selection: Selection): Selection {
  const copy: Selection = {
    sessionId: selection.sessionId,
    deckId: selection.deckId,
    slideId: selection.slideId,
    elementIds: [...selection.elementIds],
    at: selection.at,
  };
  if (Array.isArray(selection.targets) && selection.targets.length > 0) {
    copy.targets = selection.targets.map((target) => ({
      id: target.id,
      tag: target.tag,
      kind: target.kind,
      sourceRange: { start: target.sourceRange.start, end: target.sourceRange.end },
      ...(target.class !== undefined ? { class: target.class } : {}),
    }));
  }
  return copy;
}

function copyHighlight(highlight: Highlight): Highlight {
  return { slideId: highlight.slideId, elementIds: [...highlight.elementIds], at: highlight.at };
}

function copyGitLastCommit(commit: GitLastCommit | null): GitLastCommit | null {
  return commit === null ? null : { deckId: commit.deckId, sha: commit.sha, shortSha: commit.shortSha, subject: commit.subject, at: commit.at };
}

function copyGitExternalChange(change: GitExternalChange | null): GitExternalChange | null {
  return change === null
    ? null
    : { deckId: change.deckId, files: [...change.files], commit: change.commit, commitShort: change.commitShort, at: change.at };
}

function sameLastCommit(a: GitLastCommit | null, b: GitLastCommit | null): boolean {
  if (a === null || b === null) return a === b;
  return a.deckId === b.deckId && a.sha === b.sha && a.shortSha === b.shortSha && a.subject === b.subject && a.at === b.at;
}

function sameExternalChange(a: GitExternalChange | null, b: GitExternalChange | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.deckId === b.deckId &&
    a.commit === b.commit &&
    a.commitShort === b.commitShort &&
    a.at === b.at &&
    a.files.length === b.files.length &&
    a.files.every((file, index) => file === b.files[index])
  );
}

function emptyGitState(): GitStateSnapshot {
  return { available: null, error: null, lastCommit: null, externalChange: null };
}

export class HostState {
  private revisionCounter = 0;
  private currentDeck: string | null = null;
  private currentSlide: string | null = null;
  private selectionValue: Selection | null = null;
  private readonly highlightMap = new Map<string, Highlight>();
  private readonly busyMap = new Map<string, boolean>();
  private lastOperationValue: LastOperation | null = null;
  private gitValue: GitStateSnapshot = emptyGitState();
  private readonly gitBusyMap = new Map<string, GitBusyState>();

  /** Monotonic revision; increases on every state/cache change. */
  get revision(): number {
    return this.revisionCounter;
  }

  /** Marks a change and returns the new revision. */
  bump(): number {
    this.revisionCounter += 1;
    return this.revisionCounter;
  }

  get currentDeckId(): string | null {
    return this.currentDeck;
  }

  get currentSlideId(): string | null {
    return this.currentSlide;
  }

  /** Sets the current UI deck/slide; bumps the revision only when a value changed. */
  setCurrent(deckId: string | null, slideId: string | null): void {
    if (this.currentDeck === deckId && this.currentSlide === slideId) return;
    this.currentDeck = deckId;
    this.currentSlide = slideId;
    this.bump();
  }

  /** Stores the last selection sent to an agent; always bumps (a new selection is a change). */
  setSelection(selection: Selection): void {
    this.selectionValue = copySelection(selection);
    this.bump();
  }

  getSelection(): Selection | null {
    return this.selectionValue === null ? null : copySelection(this.selectionValue);
  }

  /** Sets or replaces the non-empty highlight of a deck. */
  putHighlight(deckId: string, highlight: Highlight): void {
    this.highlightMap.set(deckId, copyHighlight(highlight));
    this.bump();
  }

  /** Removes the highlight of a deck; `true` when a record existed (and the revision grew). */
  removeHighlight(deckId: string): boolean {
    if (!this.highlightMap.delete(deckId)) return false;
    this.bump();
    return true;
  }

  /** Sets a session's busy flag; `true` only when the value changed (and the revision grew). */
  setBusy(sessionId: string, running: boolean): boolean {
    const value = running === true;
    if (this.busyMap.has(sessionId) && this.busyMap.get(sessionId) === value) return false;
    this.busyMap.set(sessionId, value);
    this.bump();
    return true;
  }

  isBusy(sessionId: string): boolean {
    return this.busyMap.get(sessionId) === true;
  }

  /** Stores the last operation (`runUiCommand`, tools); always bumps. */
  setLastOperation(operation: LastOperation): void {
    this.lastOperationValue = { ...operation };
    this.bump();
  }

  /**
   * Patches the git state and bumps the revision only when `available`, `error`,
   * `lastCommit` or `externalChange` actually changed (D9). Values are copied.
   */
  setGit(patch: Partial<GitStateSnapshot>): boolean {
    const next: GitStateSnapshot = {
      available: patch.available !== undefined ? patch.available : this.gitValue.available,
      error: patch.error !== undefined ? patch.error : this.gitValue.error,
      lastCommit: patch.lastCommit !== undefined ? copyGitLastCommit(patch.lastCommit) : copyGitLastCommit(this.gitValue.lastCommit),
      externalChange:
        patch.externalChange !== undefined
          ? copyGitExternalChange(patch.externalChange)
          : copyGitExternalChange(this.gitValue.externalChange),
    };
    if (
      next.available === this.gitValue.available &&
      next.error === this.gitValue.error &&
      sameLastCommit(next.lastCommit, this.gitValue.lastCommit) &&
      sameExternalChange(next.externalChange, this.gitValue.externalChange)
    ) {
      return false;
    }
    this.gitValue = next;
    this.bump();
    return true;
  }

  /** Records the last successful commit of a deck; bumps only when the record changed. */
  setGitLastCommit(commit: GitLastCommit | null): boolean {
    return this.setGit({ lastCommit: commit });
  }

  /** Records the latest external change; bumps only when the record changed. */
  setGitExternalChange(change: GitExternalChange | null): boolean {
    return this.setGit({ externalChange: change });
  }

  /** Deep copy of the git state (never bumps). */
  getGit(): GitStateSnapshot {
    return {
      available: this.gitValue.available,
      error: this.gitValue.error,
      lastCommit: copyGitLastCommit(this.gitValue.lastCommit),
      externalChange: copyGitExternalChange(this.gitValue.externalChange),
    };
  }

  /**
   * T5.2: marks a mutating version operation (`restore`/`switch`/`create`) of
   * one deck as in progress (`action !== null`) or finished (`null`). The
   * revision grows on every actual change, so the client polling sees
   * `gitBusy` immediately; `null` for a deck that had no operation is a no-op.
   */
  setGitBusy(deckId: string, action: GitBusyAction | null): boolean {
    if (typeof deckId !== 'string' || deckId === '') return false;
    if (action === null) {
      if (!this.gitBusyMap.delete(deckId)) return false;
      this.bump();
      return true;
    }
    if (action !== 'restore' && action !== 'switch' && action !== 'create') return false;
    this.gitBusyMap.set(deckId, { deckId, action, at: Date.now() });
    this.bump();
    return true;
  }

  /** `true` when a version operation of `deckId` is in progress. */
  isGitBusy(deckId: string): boolean {
    return typeof deckId === 'string' && this.gitBusyMap.has(deckId);
  }

  /** Copy of the first active version operation (one at a time in practice), or `null`. */
  getGitBusy(): GitBusyState | null {
    for (const busy of this.gitBusyMap.values()) return { ...busy };
    return null;
  }

  /** Deep snapshot for `getState()` / `GET /presentation-studio/state`; never bumps. */
  snapshot(): HostStateSnapshot {
    const highlights: Record<string, Highlight> = {};
    for (const [deckId, highlight] of this.highlightMap) highlights[deckId] = copyHighlight(highlight);
    const busy: Record<string, boolean> = {};
    for (const [sessionId, running] of this.busyMap) busy[sessionId] = running;
    return {
      revision: this.revisionCounter,
      currentDeckId: this.currentDeck,
      currentSlideId: this.currentSlide,
      selection: this.selectionValue === null ? null : copySelection(this.selectionValue),
      highlights,
      busy,
      lastOperation: this.lastOperationValue === null ? null : { ...this.lastOperationValue },
      git: this.getGit(),
      gitBusy: this.getGitBusy(),
    };
  }
}
