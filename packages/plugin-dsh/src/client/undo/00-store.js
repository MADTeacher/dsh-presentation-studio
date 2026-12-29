/*
 * T4.3 undo/redo — DOM-free canvas history store (ADR-04 §3 as clarified for
 * T4.3: snapshots + hashes).
 *
 * The workbench records one entry per successful canvas op:
 *   {label, ops, inverse, patches, sourceBefore, sourceAfter,
 *    hashBefore, hashAfter, at}
 * The store keeps two stacks of those entries (no React, no workbench):
 *   - `record(entry)` pushes the entry on undo and clears redo;
 *   - T7.4 m7 `recordNative(entry, kind)` — bridge for a NATIVE history action
 *     the browser performed inside the canvas contenteditable while the hook
 *     stood aside (`editing === true`): see the function comment below;
 *   - `undo`/`redo` are executed by the hook (10-hook.js) via snapshots through
 *     `workbench.saveSource(..., {historyOp:true, baseHash})`; after a success
 *     the hook moves the entry between the stacks with `commitUndo`/`commitRedo`
 *     (optionally with canonical source/hash fields from the host response);
 *   - `reset(reason)` clears both stacks (slide/external/source-edited/conflict
 *     from the workbench, `stale`/`conflict` from the hook itself);
 *   - entries are never mutated by the store — a moved entry is a new object.
 *
 * The store is assigned to `prsExtensions.history` by `undo/index.js`; the
 * workbench calls `record`/`reset` (T4.1 seam) and the hook subscribes.
 */

const PRS_CANVAS_HISTORY = 'canvas-history';
const PRS_CANVAS_HISTORY_LIMIT = 50;

function prsUndoLabelOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return typeof entry.label === 'string' && entry.label !== '' ? entry.label : null;
}

function prsUndoCreateStore(limit) {
  const max = typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : PRS_CANVAS_HISTORY_LIMIT;
  let undoStack = [];
  let redoStack = [];
  let revision = 0;
  let lastResetReason = null;
  let subscribers = [];

  function getState() {
    return {
      canUndo: undoStack.length > 0,
      canRedo: redoStack.length > 0,
      undoLabel: undoStack.length > 0 ? prsUndoLabelOf(undoStack[undoStack.length - 1]) : null,
      redoLabel: redoStack.length > 0 ? prsUndoLabelOf(redoStack[redoStack.length - 1]) : null,
      depth: undoStack.length,
      redoDepth: redoStack.length,
      limit: max,
      revision: revision,
      lastResetReason: lastResetReason,
    };
  }

  function notify() {
    revision += 1;
    const list = subscribers.slice();
    for (let i = 0; i < list.length; i += 1) {
      try {
        list[i](getState());
      } catch {
        /* a subscriber must never break the mutation that triggered it */
      }
    }
  }

  /** Stores `entry` as-is (never mutated), pushes undo, clears redo, notifies. */
  function record(entry) {
    if (!entry || typeof entry !== 'object') return false;
    undoStack = undoStack.concat([entry]);
    if (undoStack.length > max) undoStack = undoStack.slice(undoStack.length - max);
    redoStack = [];
    lastResetReason = null;
    notify();
    return true;
  }

  /**
   * T7.4 m7 — native history bridge. While the owner edits text on the canvas
   * (`getState().editing === true`) Ctrl+Z / Ctrl+Shift+Z are the browser's
   * native contenteditable undo/redo and the hook stays aside. The DOM change is
   * then flushed as one `replaceRange` and the workbench records it as `entry`:
   *
   *   - `kind === 'undo'`: the native undo reverted S1/hash S1 → S0/hash S0, so
   *     `entry` is `{sourceBefore: S1, sourceAfter: S0}`. It is NOT a new undo
   *     step: the native undo CONSUMED the top edit(s) of the undo stack, so every
   *     entry above the state it returned to (`entry.hashAfter`, source fallback)
   *     is popped — the toolbar «Отменить» never points at an already-undone
   *     state. The transition is normalised to the redo-entry shape
   *     (before = the current S0, after = the typed S1) and pushed onto redo;
   *   - `kind === 'redo'`: the native redo re-applied S0 → S1 and `entry` is
   *     `{sourceBefore: S0, sourceAfter: S1}`. Pop the matching redo entry
   *     (same target hash/source) back onto undo, with the canonical snapshot
   *     fields from `entry`; without a matching redo entry fall back to `record`.
   *
   * Never mutates `entry`; notifies subscribers like `record`/`reset`.
   */
  function recordNative(entry, kind) {
    if (!entry || typeof entry !== 'object') return false;
    if (kind === 'undo') {
      // Pop the undone suffix of the undo stack: entries whose `hashAfter` is no
      // longer the current state (entry.hashAfter). The remaining top, if any,
      // ends exactly at the state the native undo returned to.
      const targetHash = typeof entry.hashAfter === 'string' ? entry.hashAfter : null;
      while (undoStack.length > 0) {
        const top = undoStack[undoStack.length - 1];
        const reached = targetHash !== null ? top.hashAfter === targetHash : top.sourceAfter === entry.sourceAfter;
        if (reached) break;
        undoStack = undoStack.slice(0, -1);
      }
      const redoEntry = Object.assign({}, entry, {
        sourceBefore: entry.sourceAfter,
        hashBefore: entry.hashAfter,
        sourceAfter: entry.sourceBefore,
        hashAfter: entry.hashBefore,
      });
      redoStack = redoStack.concat([redoEntry]);
      if (redoStack.length > max) redoStack = redoStack.slice(redoStack.length - max);
      lastResetReason = null;
      notify();
      return true;
    }
    if (kind === 'redo') {
      const top = redoStack.length > 0 ? redoStack[redoStack.length - 1] : null;
      if (top !== null) {
        const sameTarget =
          typeof top.hashAfter === 'string' && typeof entry.hashAfter === 'string'
            ? top.hashAfter === entry.hashAfter
            : top.sourceAfter === entry.sourceAfter;
        if (sameTarget) {
          redoStack = redoStack.slice(0, -1);
          const moved = Object.assign({}, top, {
            sourceBefore: entry.sourceBefore,
            hashBefore: entry.hashBefore,
            sourceAfter: entry.sourceAfter,
            hashAfter: entry.hashAfter,
          });
          undoStack = undoStack.concat([moved]);
          if (undoStack.length > max) undoStack = undoStack.slice(undoStack.length - max);
          lastResetReason = null;
          notify();
          return true;
        }
      }
      return record(entry);
    }
    return false;
  }

  /** Clears both stacks and notifies; `reason` is informational (`*` from workbench or `stale`/`conflict`). */
  function reset(reason) {
    undoStack = [];
    redoStack = [];
    lastResetReason = typeof reason === 'string' && reason !== '' ? reason : 'reset';
    notify();
    return getState();
  }

  /** Subscribes to store changes; returns an unsubscribe function. */
  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    subscribers = subscribers.concat([fn]);
    return function () {
      subscribers = subscribers.filter(function (item) {
        return item !== fn;
      });
    };
  }

  function peekUndo() {
    return undoStack.length > 0 ? undoStack[undoStack.length - 1] : null;
  }

  function peekRedo() {
    return redoStack.length > 0 ? redoStack[redoStack.length - 1] : null;
  }

  /**
   * Moves the top undo entry to redo. `updatedEntry` replaces the stored entry
   * (the hook passes a new object with canonical source/hash fields from the
   * host response); the original entry is never mutated.
   */
  function commitUndo(updatedEntry) {
    if (undoStack.length === 0) return null;
    const entry = undoStack[undoStack.length - 1];
    undoStack = undoStack.slice(0, -1);
    const moved = updatedEntry && typeof updatedEntry === 'object' ? updatedEntry : entry;
    redoStack = redoStack.concat([moved]);
    if (redoStack.length > max) redoStack = redoStack.slice(redoStack.length - max);
    notify();
    return moved;
  }

  /** Moves the top redo entry back to undo (optionally replacing it with a new object). */
  function commitRedo(updatedEntry) {
    if (redoStack.length === 0) return null;
    const entry = redoStack[redoStack.length - 1];
    redoStack = redoStack.slice(0, -1);
    const moved = updatedEntry && typeof updatedEntry === 'object' ? updatedEntry : entry;
    undoStack = undoStack.concat([moved]);
    if (undoStack.length > max) undoStack = undoStack.slice(undoStack.length - max);
    notify();
    return moved;
  }

  /** Copies of both stacks (tests / diagnostics); entries themselves are shared, never mutated. */
  function snapshot() {
    return { undo: undoStack.slice(), redo: redoStack.slice() };
  }

  return {
    id: PRS_CANVAS_HISTORY,
    limit: max,
    record: record,
    recordNative: recordNative,
    reset: reset,
    subscribe: subscribe,
    getState: getState,
    peekUndo: peekUndo,
    peekRedo: peekRedo,
    commitUndo: commitUndo,
    commitRedo: commitRedo,
    snapshot: snapshot,
  };
}

/* The singleton wired to `prsExtensions.history` (assigned in undo/index.js). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- assigned to prsExtensions.history in undo/index.js (shared factory scope)
const prsUndoStore = prsUndoCreateStore(PRS_CANVAS_HISTORY_LIMIT);
