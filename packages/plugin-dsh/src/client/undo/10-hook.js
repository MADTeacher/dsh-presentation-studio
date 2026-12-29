/* global window */
/*
 * T4.3 undo/redo — `useCanvasHistory` hook, keyboard routing and the pure
 * command helpers (testable in a DOM-less VM).
 *
 * Undo/redo restore exact snapshots through the workbench:
 *   undo: saveSource(entry.sourceBefore, {baseHash: entry.hashAfter, historyOp:true})
 *   redo: saveSource(entry.sourceAfter,  {baseHash: entry.hashBefore, historyOp:true})
 * `inverse` is kept in the entry and verified by golden tests
 * (`applyPatches(sourceAfter, inverse) === sourceBefore`), not replayed here:
 * snapshots survive host normalization and do not depend on patch coordinates.
 * Before each action the current workbench hash must equal the expected
 * hashAfter/hashBefore; a mismatch clears the history (`reset('stale')`) and
 * writes nothing. A host E409 clears it too (`reset('conflict')`). Other host
 * errors keep the entry and only show a notice. `historyOp:true` keeps the
 * workbench from recording/resetting history itself.
 *
 * Keyboard: window keydown (capture), outside `.cm-editor`/`.cm-content`/
 * contenteditable/input/textarea/select, not composing, not Alt, not already
 * defaultPrevented. Ctrl/Cmd+Z = undo, Ctrl/Cmd+Shift+Z = redo, Ctrl/Cmd+Y =
 * redo. While `busy` the hook does not interfere at all (no preventDefault).
 *
 * B3: the canvas lives in a shadow root, so a keydown inside a contenteditable
 * is retargeted to the shadow host at `event.target`; the window listener must
 * inspect `event.composedPath()` (inner node / any editable on the path) and
 * fall back to `event.target`. It also stands aside while the workbench reports
 * `getState().editing === true` (T4.2 canvas text editing).
 */

const PRS_UNDO_EDITOR_SELECTOR = '.cm-editor, .cm-content, .cm-line, [contenteditable="true"], input, textarea, select';

/** True when keyboard undo belongs to a text editor/field rather than to the canvas history. */
function prsUndoIsEditableTarget(target) {
  let node = target && typeof target === 'object' ? target : null;
  for (let depth = 0; node && depth < 12; depth += 1) {
    if (typeof node.closest === 'function') {
      try {
        if (node.closest(PRS_UNDO_EDITOR_SELECTOR)) return true;
      } catch {
        /* a synthetic target with a throwing closest() */
      }
    }
    if (node.classList && typeof node.classList.contains === 'function') {
      try {
        if (node.classList.contains('cm-editor') || node.classList.contains('cm-content') || node.classList.contains('cm-line')) return true;
      } catch {
        /* ignore */
      }
    }
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (typeof node.hasAttribute === 'function' && typeof node.getAttribute === 'function') {
      try {
        if (node.hasAttribute('contenteditable')) {
          const ce = node.getAttribute('contenteditable');
          if (ce === null || ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
        }
      } catch {
        /* ignore */
      }
    }
    if (node.isContentEditable === true) return true;
    if (typeof node.matches === 'function') {
      try {
        if (node.matches('.cm-editor, .cm-content, [contenteditable="true"]')) return true;
      } catch {
        /* ignore */
      }
    }
    const parent = node.parentElement || (node.parentNode && (node.parentNode.nodeType === 1 || typeof node.parentNode.getAttribute === 'function') ? node.parentNode : null);
    node = parent || null;
  }
  return false;
}

/**
 * True when the keydown belongs to a text editor/field: any node on
 * `event.composedPath()` is editable, or (when composedPath is absent/throws)
 * the retargeted `event.target` is. In a shadow root `event.target` is the
 * host, so the path is what reveals the inner contenteditable (B3).
 */
function prsUndoIsEditableEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (typeof event.composedPath === 'function') {
    try {
      const path = event.composedPath();
      if (Array.isArray(path)) {
        for (let i = 0; i < path.length; i += 1) {
          if (path[i] && prsUndoIsEditableTarget(path[i])) return true;
        }
      }
    } catch {
      /* fall back to event.target */
    }
  }
  return prsUndoIsEditableTarget(event.target);
}

/**
 * Maps a keydown event to `'undo' | 'redo' | null`.
 * Returns null for: defaultPrevented, Alt, composing, non-Ctrl/Meta, other
 * keys, and any event whose composed path / target is inside a code editor /
 * contenteditable / form field (the CodeMirror or browser history handles those).
 */
function prsUndoKeyboardIntent(event) {
  if (!event || typeof event !== 'object') return null;
  if (event.defaultPrevented === true || event.altKey === true || event.isComposing === true) return null;
  if (prsUndoIsEditableEvent(event)) return null;
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
  const ctrl = event.ctrlKey === true || event.metaKey === true;
  if (!ctrl) return null;
  if (key === 'z') return event.shiftKey === true ? 'redo' : 'undo';
  if (key === 'y') return 'redo';
  return null;
}

/**
 * Applies one keyboard event. Returns the intent (`'undo'|'redo'`) when the
 * hook acted, or null when it ignored the event.
 *   - while `busy` the browser keeps its default behaviour (no preventDefault,
 *     no undo/redo call);
 *   - while `opts.editing === true` (workbench reports `getState().editing`,
 *     T4.2 canvas text editing) the browser keeps its native contenteditable
 *     undo: no preventDefault, no canvas undo/redo call (B3);
 *   - otherwise preventDefault() is called before `undo()`/`redo()`.
 */
function prsUndoHandleKeydown(event, options) {
  const opts = options && typeof options === 'object' ? options : {};
  if (opts.editing === true) return null;
  const intent = prsUndoKeyboardIntent(event);
  if (intent === null) return null;
  if (opts.busy === true) return null;
  if (typeof event.preventDefault === 'function') {
    try {
      event.preventDefault();
    } catch {
      /* ignore */
    }
  }
  if (intent === 'undo') {
    if (typeof opts.undo === 'function') opts.undo();
  } else if (typeof opts.redo === 'function') {
    opts.redo();
  }
  return intent;
}

function prsUndoNoticeText(t, key) {
  if (typeof t === 'function') {
    try {
      const text = t(key);
      if (typeof text === 'string' && text !== '') return text;
    } catch {
      /* fall through to the key */
    }
  }
  return key;
}

function prsUndoErrorText(error) {
  if (typeof prsErrorText === 'function') {
    try {
      return prsErrorText(error);
    } catch {
      /* fall through */
    }
  }
  if (error == null) return '';
  if (typeof error === 'string') return error;
  const message = typeof error.message === 'string' ? error.message : '';
  const code = typeof error.code === 'string' ? error.code : '';
  if (message && code) return message + ' (' + code + ')';
  return message || code || '';
}

function prsUndoNotify(setNotice, kind, text) {
  if (typeof setNotice !== 'function' || typeof text !== 'string' || text === '') return;
  try {
    setNotice({ kind: kind === 'error' ? 'error' : 'info', text: text });
  } catch {
    /* notices are best-effort */
  }
}

/**
 * Builds the updated entry after a successful snapshot write. The host response
 * (`source`/`hash`, or explicit `sourceBefore`/`sourceAfter`/`hashBefore`/
 * `hashAfter` aliases) is canonical and overrides the stored snapshots — so a
 * normalized restored source never makes the next undo/redo hash check stale.
 * Never mutates the input entry.
 */
function prsUndoApplyResponse(entry, res, phase) {
  const next = Object.assign({}, entry);
  if (!res || typeof res !== 'object') return next;
  const source = typeof res.source === 'string' ? res.source : null;
  const hash = typeof res.hash === 'string' ? res.hash : null;
  if (phase === 'redo') {
    if (source !== null) next.sourceAfter = source;
    if (hash !== null) next.hashAfter = hash;
    if (typeof res.sourceAfter === 'string') next.sourceAfter = res.sourceAfter;
    if (typeof res.hashAfter === 'string') next.hashAfter = res.hashAfter;
    if (typeof res.sourceBefore === 'string') next.sourceBefore = res.sourceBefore;
    if (typeof res.hashBefore === 'string') next.hashBefore = res.hashBefore;
  } else {
    if (source !== null) next.sourceBefore = source;
    if (hash !== null) next.hashBefore = hash;
    if (typeof res.sourceBefore === 'string') next.sourceBefore = res.sourceBefore;
    if (typeof res.hashBefore === 'string') next.hashBefore = res.hashBefore;
    if (typeof res.sourceAfter === 'string') next.sourceAfter = res.sourceAfter;
    if (typeof res.hashAfter === 'string') next.hashAfter = res.hashAfter;
  }
  return next;
}

/**
 * React hook called unconditionally by the page (T4.1 seam):
 * `useCanvasHistory({workbench, busy, t, setNotice})` →
 * `{canUndo, canRedo, undo, redo, pending, undoLabel, redoLabel}`.
 * Safe with `workbench === null` (disabled buttons, keyboard no-op).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- assigned to prsExtensions.historyHook in undo/index.js (shared factory scope)
function useCanvasHistory(input) {
  const args = input && typeof input === 'object' ? input : {};
  const [version, setVersion] = React.useState(0);
  const [, setPending] = React.useState(false);
  const workbenchRef = React.useRef(args.workbench || null);
  workbenchRef.current = args.workbench || null;
  const busyRef = React.useRef(args.busy === true);
  busyRef.current = args.busy === true;
  const tRef = React.useRef(args.t);
  tRef.current = args.t;
  const setNoticeRef = React.useRef(args.setNotice);
  setNoticeRef.current = args.setNotice;
  const pendingRef = React.useRef(false);
  const aliveRef = React.useRef(true);
  const undoRef = React.useRef(null);
  const redoRef = React.useRef(null);
  const runHistoryRef = React.useRef(null);

  React.useEffect(function () {
    aliveRef.current = true;
    return function () {
      aliveRef.current = false;
    };
  }, []);

  React.useEffect(function () {
    return prsUndoStore.subscribe(function () {
      if (!aliveRef.current) return;
      try {
        setVersion(function (value) {
          return value + 1;
        });
      } catch {
        /* unmounting */
      }
    });
  }, []);

  function setPendingFlag(value) {
    pendingRef.current = value === true;
    if (!aliveRef.current) return;
    try {
      setPending(value === true);
    } catch {
      /* unmounting */
    }
  }

  function notify(kind, text) {
    if (!aliveRef.current) return;
    prsUndoNotify(setNoticeRef.current, kind, text);
  }

  async function runHistory(kind) {
    if (pendingRef.current === true) return { ok: false, reason: 'pending' };
    if (busyRef.current === true) return { ok: false, reason: 'busy' };
    const wb = workbenchRef.current;
    if (!wb || typeof wb.saveSource !== 'function' || typeof wb.getState !== 'function') return { ok: false, reason: 'unavailable' };
    let state = {};
    try {
      state = wb.getState() || {};
    } catch {
      state = {};
    }
    if (state.pending === true) return { ok: false, reason: 'pending' };
    const entry = kind === 'undo' ? prsUndoStore.peekUndo() : prsUndoStore.peekRedo();
    if (!entry) return { ok: false, reason: 'empty' };
    const expectedHash = kind === 'undo' ? entry.hashAfter : entry.hashBefore;
    const currentHash = typeof state.hash === 'string' ? state.hash : '';
    if (typeof expectedHash !== 'string' || expectedHash === '' || currentHash !== expectedHash) {
      prsUndoStore.reset('stale');
      notify('error', prsUndoNoticeText(tRef.current, 'historyStale'));
      return { ok: false, reason: 'stale' };
    }
    const source = kind === 'undo' ? entry.sourceBefore : entry.sourceAfter;
    if (typeof source !== 'string') {
      notify('error', prsUndoNoticeText(tRef.current, 'historyActionFailed'));
      return { ok: false, reason: 'invalid-entry' };
    }
    setPendingFlag(true);
    let res = null;
    try {
      res = await wb.saveSource(source, { baseHash: expectedHash, historyOp: true });
    } catch (error) {
      res = { ok: false, error: { code: 'E410', message: prsUndoErrorText(error) || 'undo/redo failed' } };
    }
    setPendingFlag(false);
    if (res && res.ok === true) {
      const updated = prsUndoApplyResponse(entry, res, kind);
      if (kind === 'undo') prsUndoStore.commitUndo(updated);
      else prsUndoStore.commitRedo(updated);
      return { ok: true, entry: updated };
    }
    const error = res && res.error && typeof res.error === 'object' ? res.error : { code: 'E410', message: kind === 'undo' ? 'undo failed' : 'redo failed' };
    const code = typeof error.code === 'string' ? error.code : '';
    if (code === 'E409') {
      prsUndoStore.reset('conflict');
      notify('error', prsUndoNoticeText(tRef.current, 'historyConflict'));
      return { ok: false, reason: 'conflict', error: error };
    }
    notify('error', prsUndoErrorText(error) || prsUndoNoticeText(tRef.current, 'historyActionFailed'));
    return { ok: false, reason: 'error', error: error };
  }

  runHistoryRef.current = runHistory;

  const undo = React.useCallback(function () {
    return runHistoryRef.current('undo');
  }, []);
  const redo = React.useCallback(function () {
    return runHistoryRef.current('redo');
  }, []);
  undoRef.current = undo;
  redoRef.current = redo;

  React.useEffect(function () {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
    function onKeyDown(event) {
      // B3: `workbench.getState().editing === true` while canvas text editing is active.
      let editing = false;
      const wbNow = workbenchRef.current;
      if (wbNow && typeof wbNow.getState === 'function') {
        try {
          const snap = wbNow.getState();
          editing = !!(snap && snap.editing === true);
        } catch {
          editing = false;
        }
      }
      prsUndoHandleKeydown(event, {
        busy: busyRef.current === true,
        editing: editing,
        undo: function () {
          if (typeof undoRef.current === 'function') void undoRef.current();
        },
        redo: function () {
          if (typeof redoRef.current === 'function') void redoRef.current();
        },
      });
    }
    window.addEventListener('keydown', onKeyDown, true);
    return function () {
      window.removeEventListener('keydown', onKeyDown, true);
    };
  }, []);

  let storeState = { depth: 0, redoDepth: 0, undoLabel: null, redoLabel: null };
  try {
    storeState = prsUndoStore.getState();
  } catch {
    /* keep disabled defaults */
  }
  const wb = args.workbench || null;
  let wbPending = false;
  if (wb && typeof wb.getState === 'function') {
    try {
      const snapshot = wb.getState();
      wbPending = !!(snapshot && snapshot.pending === true);
    } catch {
      wbPending = false;
    }
  }
  const isPending = pendingRef.current === true || wbPending;
  const busy = args.busy === true;
  const usable = wb !== null;
  return {
    canUndo: !busy && usable && !isPending && storeState.depth > 0,
    canRedo: !busy && usable && !isPending && storeState.redoDepth > 0,
    undo: undo,
    redo: redo,
    pending: isPending,
    undoLabel: storeState.undoLabel,
    redoLabel: storeState.redoLabel,
    version: version,
  };
}
