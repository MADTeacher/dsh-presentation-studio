/* global React, setTimeout, clearTimeout, setInterval, clearInterval */
/*
 * useSlideWorkbench (T4.1) — the single data-flow controller for manual slide
 * editing. It is a plain fragment of the shared client factory scope (between
 * 30-shadow-canvas.js and 40-page.js) and is the ONLY place that calls the
 * four live-editing UI commands:
 *
 *   prs_slide_preview     — load a slide for the canvas + workbench
 *   prs_slide_source_get  — light read for external-change polling / broken slides
 *   prs_slide_patch       — structured ops (canvas features, undo/redo redo)
 *   prs_slide_source_put  — save the editor document (debounced, Ctrl+S flushes)
 *
 * State kept here: source, hash, elements, editables, boxes, layoutInfo, lint,
 * parseError, dirty/status/error/conflict, pending, preview hold counter.
 * The compiled `html` and `lint` are pushed to the page through callbacks
 * (`onSlideData`, `onSlideError`, `onLint`) so the page keeps owning the canvas
 * slide object and the `deck.issues` panel.
 *
 * Guarantees:
 *  - every mutation goes through ONE local queue (an in-flight save/mutation
 *    plus at most one waiting batch; consecutive ops batches merge, consecutive
 *    saves keep only the latest document); the host `baseHash` is always the
 *    hash of the last canonical source we know;
 *  - `E409`/an external change while dirty never overwrites the source: the
 *    conflict banner offers «Загрузить с диска» / «Оставить моё»;
 *  - external changes while clean reload `preview` and enter the editor history
 *    (`setDoc(..., {addToHistory:true})`); echoes of our own save do not
 *    (`addToHistory:false`); canvas ops enter it as external edits too;
 *  - saving is debounced ~300 ms; a failed save keeps the local document and
 *    the error (the next input/Ctrl+S retries); `busy` cancels the timer and
 *    makes the editor read-only;
 *  - external polling is gated by the host-published `hostState.slideDigest`
 *    (delivered by the 1.5 s HTTP state poll for the open deck/slide — the same
 *    canonical-source hash, but no command, no session-transcript entry and no
 *    revision bump). Equal digest → pure no-op. Only a differing digest is
 *    verified with one fresh `prs_slide_source_get` read before the editor
 *    adopts an external change or raises a conflict (a state response can be
 *    stale right after our own save; that echo is ignored). Checked every ~2 s
 *    while a slide is open and immediately when `hostState.revision` changes.
 *
 * The object returned as `workbench` satisfies the T4.3 history seam:
 * `{getState(), applyOps, saveSource, holdPreview, subscribe(fn), hash, source,
 * slideId, pending}`.
 */

const PRS_EDITOR_DEBOUNCE_MS = 300;
const PRS_EXTERNAL_POLL_MS = 2000;

function prsEmptyWorkbenchState(deckId, slideId) {
  return {
    deckId: deckId == null ? null : deckId,
    slideId: slideId == null ? null : slideId,
    loaded: false,
    loading: false,
    source: '',
    hash: '',
    elements: [],
    editables: [],
    boxes: {},
    layoutInfo: null,
    layout: '',
    lint: null,
    parseError: null,
    title: '',
    index: 0,
    width: SLIDE_W,
    height: SLIDE_H,
    dirty: false,
    editing: false,
    canvasDirty: false,
    status: 'idle',
    error: null,
    conflict: null,
    pending: false,
    applySeq: 0,
    applyHistory: false,
  };
}

/** Human text of a host error with the `line:column` suffix when the core error carries a position. */
function prsWorkbenchErrorText(error, t) {
  let text = prsErrorText(error) || (typeof t === 'function' ? t('editorError') : 'error');
  if (error && typeof error.line === 'number') {
    const col = typeof error.column === 'number' ? error.column : 1;
    const at = typeof t === 'function' ? t('editorAt', error.line, col) : error.line + ':' + col;
    text += ' — ' + at;
  }
  return text;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by 40-page.js in the shared factory scope
function useSlideWorkbench(input) {
  const args = input || {};
  const busy = args.busy === true;
  /* T5.2 D8: pause the external-change poll while a version operation holds the deck (gitBusy / own history command). */
  const pollPaused = args.pollPaused === true;
  const hostState = args.hostState || null;
  const sessionId = args.sessionId == null ? null : args.sessionId;

  /* Latest callbacks/context: the returned methods read these refs, never stale closures. */
  const ctxRef = React.useRef(args.ctx);
  ctxRef.current = args.ctx;
  const sessionRef = React.useRef(sessionId);
  sessionRef.current = sessionId;
  const busyRef = React.useRef(busy);
  busyRef.current = busy;
  const pollPausedRef = React.useRef(pollPaused);
  pollPausedRef.current = pollPaused;
  const hostStateRef = React.useRef(hostState);
  hostStateRef.current = hostState;
  const setNoticeRef = React.useRef(args.setNotice);
  setNoticeRef.current = args.setNotice;
  const tRef = React.useRef(args.t);
  tRef.current = args.t;
  const onSlideDataRef = React.useRef(args.onSlideData);
  onSlideDataRef.current = args.onSlideData;
  const onSlideErrorRef = React.useRef(args.onSlideError);
  onSlideErrorRef.current = args.onSlideError;
  const onLintRef = React.useRef(args.onLint);
  onLintRef.current = args.onLint;

  const stateRef = React.useRef(prsEmptyWorkbenchState(null, null));
  const [snapshot, setSnapshot] = React.useState(stateRef.current);
  const aliveRef = React.useRef(true);
  const genRef = React.useRef(0);
  const queueRef = React.useRef({ inFlight: false, waiting: [], token: 0 });
  const timerRef = React.useRef(null);
  const editorDocRef = React.useRef('');
  const dirtyRef = React.useRef(false);
  const canvasDirtyRef = React.useRef(false);
  const canvasEditingRef = React.useRef(false);
  const idleWaitersRef = React.useRef([]);
  const conflictRef = React.useRef(null);
  const errorRef = React.useRef(null);
  const holdCountRef = React.useRef(0);
  const pendingHtmlRef = React.useRef(null);
  const listenersRef = React.useRef([]);
  const pollInFlightRef = React.useRef(false);
  const lastRevisionRef = React.useRef(null);
  const prevBusyRef = React.useRef(busy);
  const apiRef = React.useRef({});

  /* ------------------------------------------------------------ helpers -- */

  /** Translator for local error paths (m3): t → DICT.ru → fallback literal. */
  function wbText(key, fallback) {
    return prsText(tRef.current, key, fallback);
  }

  function resolveIdleWaiters() {
    const list = idleWaitersRef.current;
    if (list.length === 0) return;
    idleWaitersRef.current = [];
    for (let i = 0; i < list.length; i += 1) {
      try {
        list[i]();
      } catch {
        /* a waiter must never break the queue */
      }
    }
  }

  /** An editor doc, a pending canvas-text edit or an unresolved conflict all mean "not saved". */
  function isDirtyNow() {
    return dirtyRef.current === true || canvasDirtyRef.current === true || conflictRef.current !== null;
  }

  function commit(patch) {
    const next = Object.assign({}, stateRef.current, patch);
    next.editing = canvasEditingRef.current === true;
    next.canvasDirty = canvasDirtyRef.current === true;
    next.dirty = isDirtyNow();
    stateRef.current = next;
    if (aliveRef.current) {
      try {
        setSnapshot(next);
      } catch {
        /* the hook may be unmounting */
      }
    }
    return next;
  }

  function getState() {
    return Object.assign({}, stateRef.current, {
      pending: queueRef.current.inFlight === true,
      editing: canvasEditingRef.current === true,
      canvasDirty: canvasDirtyRef.current === true,
      dirty: isDirtyNow(),
    });
  }

  function emit() {
    const list = listenersRef.current.slice();
    if (list.length === 0) return;
    const value = getState();
    for (let i = 0; i < list.length; i += 1) {
      try {
        list[i](value);
      } catch {
        /* listeners are best-effort */
      }
    }
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return function () {};
    listenersRef.current = listenersRef.current.concat([fn]);
    return function () {
      listenersRef.current = listenersRef.current.filter(function (item) {
        return item !== fn;
      });
    };
  }

  function historyReset(reason) {
    try {
      if (prsExtensions.history && typeof prsExtensions.history.reset === 'function') prsExtensions.history.reset(reason);
    } catch {
      /* a history listener must never break editing */
    }
  }

  /**
   * T7.4 m7: `nativeKind` ('undo' | 'redo') marks an edit the browser already
   * applied natively inside the canvas contenteditable — the store then moves
   * the entry between redo/undo instead of pushing a new undo step
   * (`history.recordNative`). Stores without the bridge fall back to `record`.
   */
  function historyRecord(entry, nativeKind) {
    try {
      const history = prsExtensions.history;
      if (!history) return;
      if ((nativeKind === 'undo' || nativeKind === 'redo') && typeof history.recordNative === 'function') {
        history.recordNative(entry, nativeKind);
        return;
      }
      if (typeof history.record === 'function') history.record(entry);
    } catch {
      /* a history listener must never break editing */
    }
  }

  function notice(kind, text) {
    if (typeof setNoticeRef.current !== 'function' || !text) return;
    try {
      setNoticeRef.current({ kind: kind === 'error' ? 'error' : 'info', text: text });
    } catch {
      /* notices are best-effort */
    }
  }

  function clearTimer() {
    if (timerRef.current !== null) {
      try {
        clearTimeout(timerRef.current);
      } catch {
        /* ignore */
      }
      timerRef.current = null;
    }
  }

  function resetQueue() {
    queueRef.current.waiting = [];
    queueRef.current.token += 1;
    queueRef.current.inFlight = false;
    resolveIdleWaiters();
  }

  /* ------------------------------------------------------- preview hold -- */

  function holdPreview() {
    holdCountRef.current += 1;
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      holdCountRef.current = Math.max(0, holdCountRef.current - 1);
      if (holdCountRef.current === 0 && pendingHtmlRef.current) {
        const data = pendingHtmlRef.current;
        pendingHtmlRef.current = null;
        if (typeof onSlideDataRef.current === 'function') {
          try {
            onSlideDataRef.current(data);
          } catch {
            /* the page callback must not break the workbench */
          }
        }
      }
    };
  }

  function pushHtml(env, state) {
    if (!env || typeof env.html !== 'string' || env.html === '') return;
    const data = {
      deckId: state.deckId,
      slideId: state.slideId,
      title: state.title,
      index: state.index,
      html: env.html,
      width: state.width,
      height: state.height,
    };
    if (holdCountRef.current > 0) {
      pendingHtmlRef.current = data;
      return;
    }
    if (typeof onSlideDataRef.current === 'function') {
      try {
        onSlideDataRef.current(data);
      } catch {
        /* the page callback must not break the workbench */
      }
    }
  }

  /* ------------------------------------------------ applying a response -- */

  /**
   * Applies a successful preview/save/patch payload to the workbench state.
   * `meta.from`: 'load' | 'save' | 'ops' | 'external' | 'reload'.
   * Only `save` with a matching `savedSource` clears dirty and echoes the
   * canonical source to the editor (`addToHistory:false`); `ops`/`external`
   * enter CodeMirror history (`addToHistory:true`).
   */
  function applyPayload(env, meta) {
    const prev = stateRef.current;
    const source = typeof env.source === 'string' ? env.source : prev.source;
    const next = Object.assign({}, prev, {
      deckId: typeof env.deckId === 'string' ? env.deckId : prev.deckId,
      slideId: typeof env.slideId === 'string' ? env.slideId : prev.slideId,
      loaded: true,
      loading: false,
      source: source,
      hash: typeof env.hash === 'string' ? env.hash : prev.hash,
      elements: Array.isArray(env.elements) ? env.elements : [],
      editables: Array.isArray(env.editables) ? env.editables : [],
      boxes: env.boxes && typeof env.boxes === 'object' ? env.boxes : {},
      layoutInfo: env.layoutInfo == null ? null : env.layoutInfo,
      // T4.1b M2: keep the slide's layout id in sync with the latest payload
      // (e.g. after editing `layout:` in the front matter); fall back to the
      // previous value when a response does not carry one.
      layout: typeof env.layout === 'string' ? env.layout : prev.layout,
      lint: env.lint && typeof env.lint === 'object' ? env.lint : null,
      parseError: env.parseError || null,
      title: typeof env.title === 'string' ? env.title : prev.title,
      index: typeof env.index === 'number' ? env.index : prev.index,
      width: typeof env.width === 'number' ? env.width : prev.width,
      height: typeof env.height === 'number' ? env.height : prev.height,
      error: null,
      conflict: null,
    });
    errorRef.current = null;
    conflictRef.current = null;
    /* T4.7a: a canvas-text DOM edit is a separate dirty source; a successful editor
     * save/patch must not report the slide as clean while the canvas edit is uncommitted. */
    const canvasDirtyNow = canvasDirtyRef.current === true;
    let emitApply = false;
    let applyHistory = false;
    if (meta.from === 'save') {
      if (meta.historyOp === true) {
        // T4.3 undo/redo via saveSource(snapshot, {historyOp:true}): the snapshot
        // is authoritative for the editor (replace the doc without adding a new
        // CodeMirror history step, drop dirty) — even if local text differed.
        if (source !== editorDocRef.current) emitApply = true;
        editorDocRef.current = source;
        dirtyRef.current = false;
        next.dirty = canvasDirtyNow;
        next.status = canvasDirtyNow ? 'unsaved' : 'saved';
      } else if (editorDocRef.current === meta.savedSource) {
        if (source !== editorDocRef.current) emitApply = true;
        editorDocRef.current = source;
        dirtyRef.current = false;
        next.dirty = canvasDirtyNow;
        next.status = canvasDirtyNow ? 'unsaved' : 'saved';
      } else {
        // A newer local document exists: keep it and keep the workbench dirty.
        dirtyRef.current = true;
        next.dirty = true;
        next.status = 'unsaved';
      }
    } else if (meta.from === 'ops' || meta.from === 'external' || meta.from === 'reload') {
      if (source !== editorDocRef.current) emitApply = true;
      editorDocRef.current = source;
      dirtyRef.current = false;
      next.dirty = canvasDirtyNow;
      next.status = canvasDirtyNow ? 'unsaved' : 'saved';
      applyHistory = meta.history === true;
    } else {
      // Initial load of a slide: the editor pane is keyed by slide, no history step.
      if (source !== editorDocRef.current) emitApply = true;
      editorDocRef.current = source;
      dirtyRef.current = false;
      next.dirty = canvasDirtyNow;
      next.status = canvasDirtyNow ? 'unsaved' : 'saved';
    }
    next.editing = canvasEditingRef.current === true;
    next.canvasDirty = canvasDirtyNow;
    if (emitApply) {
      next.applySeq = (typeof prev.applySeq === 'number' ? prev.applySeq : 0) + 1;
      next.applyHistory = applyHistory;
    }
    stateRef.current = next;
    if (aliveRef.current) {
      try {
        setSnapshot(next);
      } catch {
        /* unmounting */
      }
    }
    if (next.lint && typeof onLintRef.current === 'function') {
      try {
        onLintRef.current(next.slideId, next.lint);
      } catch {
        /* the page callback must not break the workbench */
      }
    }
    pushHtml(env, next);
    emit();
  }

  /** Maps a failed mutation to the state: E409 → conflict banner; everything else → error + notice. */
  function handleMutationError(error, mode) {
    const code = error && typeof error.code === 'string' ? error.code : '';
    if (code === 'E409') {
      conflictRef.current = {
        expected: error.details && typeof error.details.expected === 'string' ? error.details.expected : stateRef.current.hash,
        actual: error.details && typeof error.details.actual === 'string' ? error.details.actual : '',
      };
      errorRef.current = null;
      commit({ conflict: conflictRef.current, status: 'conflict', error: null, dirty: true });
      historyReset('conflict');
      emit();
      return;
    }
    notice('error', prsWorkbenchErrorText(error, tRef.current));
    if (mode === 'save') {
      errorRef.current = error;
      dirtyRef.current = true;
      commit({ error: error, status: 'error', dirty: true });
    }
    emit();
  }

  /* -------------------------------------------------- single operations -- */

  async function runSaveNow(source, opts, gen) {
    const o = opts || {};
    const sid = sessionRef.current;
    const cur = stateRef.current;
    if (!sid || !cur.deckId || !cur.slideId) {
      return { ok: false, error: { code: 'E410', message: wbText('wbNoSlide') } };
    }
    if (busyRef.current) {
      const busyError = { code: 'E403', message: wbText('busyActions') };
      handleMutationError(busyError, 'save');
      return { ok: false, error: busyError };
    }
    const text = typeof source === 'string' ? source : cur.source;
    const explicitBaseHash = typeof o.baseHash === 'string' && o.baseHash ? o.baseHash : null;
    /*
     * T4.7a M3: «Оставить моё» is an explicit overwrite of the external change:
     * `o.keepMine === true` + `baseHash = conflict.actual`. It must reach the
     * host even when the local text still equals our stale `cur.source` (the
     * whole point is to overwrite the disk version with it).
     */
    const keepMineOp = o.keepMine === true;
    if (!keepMineOp && text === cur.source) {
      /*
       * T4.1b M4: an explicit `baseHash` is a stale-snapshot guard (undo/redo)
       * and must be honoured even when the text equals the current source.
       * Short-circuiting on `ok:true` without checking it would let a stale
       * history snapshot pass silently. Mismatch → the same E409/conflict path
       * as a host-side E409 (the host is not called: nothing to write).
       */
      if (explicitBaseHash !== null && explicitBaseHash !== cur.hash) {
        const staleError = {
          code: 'E409',
          message: wbText('staleSource'),
          details: { expected: explicitBaseHash, actual: cur.hash },
        };
        handleMutationError(staleError, 'save');
        return { ok: false, error: staleError };
      }
      // Normalization/reconcile did not change the document: nothing to write.
      if (editorDocRef.current === text) {
        errorRef.current = null;
        conflictRef.current = null;
        dirtyRef.current = false;
        commit({ dirty: false, status: 'saved', error: null, conflict: null });
        emit();
      }
      return { ok: true, changed: false, source: cur.source, hash: cur.hash };
    }
    const baseHash = explicitBaseHash !== null ? explicitBaseHash : cur.hash;
    const env = await prsExecuteCommand(ctxRef.current, sid, 'prs_slide_source_put', {
      deckId: cur.deckId,
      slideId: cur.slideId,
      source: text,
      baseHash: baseHash,
    });
    if (gen !== genRef.current || !aliveRef.current) {
      return { ok: false, error: env && env.error ? env.error : { code: 'E410', message: wbText('requestStale') }, stale: true };
    }
    if (env && env.ok === true) {
      const hadError = errorRef.current !== null;
      applyPayload(env, { from: 'save', savedSource: text, historyOp: o.historyOp === true });
      if (o.historyOp !== true) historyReset('source-edited');
      if (hadError) {
        try {
          if (typeof setNoticeRef.current === 'function') setNoticeRef.current(null);
        } catch {
          /* notices are best-effort */
        }
      }
      return Object.assign({ ok: true }, env);
    }
    const error = env && env.error ? env.error : { code: 'E410', message: wbText('commandNoResult') };
    handleMutationError(error, 'save');
    return { ok: false, error: error };
  }

  async function runApplyOpsNow(ops, opts, gen) {
    const o = opts || {};
    const sid = sessionRef.current;
    const cur = stateRef.current;
    if (!sid || !cur.deckId || !cur.slideId) {
      return { ok: false, error: { code: 'E410', message: wbText('wbNoSlide') } };
    }
    if (busyRef.current) {
      const busyError = { code: 'E403', message: wbText('busyActions') };
      handleMutationError(busyError, 'ops');
      return { ok: false, error: busyError };
    }
    const baseHash = typeof o.baseHash === 'string' && o.baseHash ? o.baseHash : cur.hash;
    const env = await prsExecuteCommand(ctxRef.current, sid, 'prs_slide_patch', {
      deckId: cur.deckId,
      slideId: cur.slideId,
      ops: ops,
      baseHash: baseHash,
    });
    if (gen !== genRef.current || !aliveRef.current) {
      return { ok: false, error: env && env.error ? env.error : { code: 'E410', message: wbText('requestStale') }, stale: true };
    }
    if (env && env.ok === true) {
      const before = { source: cur.source, hash: cur.hash };
      applyPayload(env, { from: 'ops', history: true });
      if (o.undoable !== false && o.historyOp !== true) {
        // T7.4 m7: a flush caused by a native contenteditable undo/redo carries
        // `nativeHistory`; the store normalises it instead of adding an undo step.
        const nativeKind = o.nativeHistory === 'undo' || o.nativeHistory === 'redo' ? o.nativeHistory : null;
        historyRecord(
          {
            label: typeof o.label === 'string' && o.label ? o.label : 'edit',
            ops: Array.isArray(ops) ? ops.slice() : [],
            inverse: Array.isArray(env.inverse) ? env.inverse : [],
            patches: Array.isArray(env.patches) ? env.patches : [],
            sourceBefore: before.source,
            sourceAfter: typeof env.source === 'string' ? env.source : before.source,
            hashBefore: before.hash,
            hashAfter: typeof env.hash === 'string' ? env.hash : before.hash,
            at: Date.now(),
          },
          nativeKind,
        );
      }
      return Object.assign({ ok: true }, env);
    }
    const error = env && env.error ? env.error : { code: 'E410', message: wbText('commandNoResult') };
    handleMutationError(error, 'ops');
    return { ok: false, error: error };
  }

  /* --------------------------------------------------------- local queue -- */

  function mergeOpts(left, right) {
    const a = left || {};
    const b = right || {};
    return Object.assign({}, a, b, {
      undoable: a.undoable !== false && b.undoable !== false,
      historyOp: a.historyOp === true || b.historyOp === true,
      label: b.label || a.label,
      // T7.4 m7: a queued native-history flush keeps its kind when ops batches merge.
      nativeHistory: b.nativeHistory || a.nativeHistory,
    });
  }

  async function startTask(task) {
    const q = queueRef.current;
    const token = q.token;
    q.inFlight = true;
    commit({ pending: true });
    emit();
    let result;
    try {
      const gen = genRef.current;
      if (task.kind === 'ops') result = await runApplyOpsNow(task.ops, task.opts, gen);
      else result = await runSaveNow(task.source, task.opts, gen);
    } catch (error) {
      result = { ok: false, error: { code: 'E410', message: prsErrorMessage(error) } };
    }
    const resolvers = task.resolvers || [];
    for (let i = 0; i < resolvers.length; i += 1) {
      try {
        resolvers[i](result);
      } catch {
        /* a caller's promise callback must not break the queue */
      }
    }
    if (token !== queueRef.current.token) {
      // The slide/session changed while the task was in flight: its result was
      // ignored and the queue was already reset by the new load/reset.
      return;
    }
    q.inFlight = false;
    const next = q.waiting.shift();
    if (next) {
      void startTask(next);
      return;
    }
    commit({ pending: false });
    emit();
    resolveIdleWaiters();
  }

  function enqueue(task) {
    return new Promise(function (resolve) {
      const q = queueRef.current;
      if (!q.inFlight) {
        task.resolvers = [resolve];
        void startTask(task);
        return;
      }
      const waiting = q.waiting;
      const last = waiting.length > 0 ? waiting[waiting.length - 1] : null;
      if (last && last.kind === task.kind) {
        // One waiting batch: ops concatenate, saves keep only the latest document.
        if (task.kind === 'ops') {
          last.ops = last.ops.concat(task.ops);
          last.opts = mergeOpts(last.opts, task.opts);
        } else {
          last.source = task.source;
          last.opts = task.opts;
        }
        last.resolvers.push(resolve);
        return;
      }
      task.resolvers = [resolve];
      waiting.push(task);
    });
  }

  /* -------------------------------------------------------- public API -- */

  function saveSource(source, opts) {
    const o = Object.assign({}, opts || {});
    const text = typeof source === 'string' ? source : stateRef.current.source;
    return enqueue({ kind: 'save', source: text, opts: o, resolvers: [] });
  }

  async function applyOps(ops, opts) {
    const o = Object.assign({}, opts || {});
    // Flush unsaved editor text first so canvas ops never run on a stale base.
    if (dirtyRef.current && !queueRef.current.inFlight && !conflictRef.current) {
      clearTimer();
      const doc = editorDocRef.current;
      if (doc !== stateRef.current.source) {
        const saved = await saveSource(doc, {});
        if (!saved || saved.ok !== true) {
          return saved || { ok: false, error: { code: 'E410', message: wbText('editorSaveFailed') } };
        }
      }
    }
    return enqueue({ kind: 'ops', ops: Array.isArray(ops) ? ops.slice() : [], opts: o, resolvers: [] });
  }

  /** Resolves when the single local queue has no in-flight task and no waiting batch. */
  function waitForIdle() {
    const q = queueRef.current;
    if (!q.inFlight && q.waiting.length === 0) return Promise.resolve();
    return new Promise(function (resolve) {
      idleWaitersRef.current.push(resolve);
    });
  }

  /*
   * T4.7a M2 — flush the editor document AND wait for any in-flight save/ops to
   * settle. Returns `{ok:true, changed, source, hash}` only when the workbench
   * ends clean; an unresolved save error or E409 conflict returns
   * `{ok:false, error}` with `dirty` still true (the page then asks the user
   * before losing edits). A busy workbench fails with E403 (never saves).
   */
  async function flushSave() {
    clearTimer();
    const cur = stateRef.current;
    if (!sessionRef.current || !cur.deckId || !cur.slideId) {
      return { ok: false, error: { code: 'E410', message: wbText('wbNoSlide') } };
    }
    const doc = editorDocRef.current;
    let result = { ok: true, changed: false, source: cur.source, hash: cur.hash };
    if (dirtyRef.current || doc !== cur.source) {
      result = await saveSource(doc, { immediate: true });
    }
    await waitForIdle();
    const st = getState();
    if (st.conflict) {
      return { ok: false, error: { code: 'E409', message: wbText('staleSource') }, conflict: st.conflict, dirty: true };
    }
    if (st.dirty || (st.error && st.status === 'error')) {
      return { ok: false, error: st.error || { code: 'E410', message: wbText('editorSaveFailed') }, dirty: true };
    }
    if (result && result.ok === false) return result;
    return { ok: true, changed: result && result.changed === true, source: st.source, hash: st.hash };
  }

  function onEditorChange(doc) {
    const cur = stateRef.current;
    if (!cur.loaded) return;
    const text = typeof doc === 'string' ? doc : String(doc == null ? '' : doc);
    editorDocRef.current = text;
    dirtyRef.current = text !== cur.source;
    if (conflictRef.current) {
      // Conflict: never auto-save over the other source; show the banner again on save.
      clearTimer();
      commit({ dirty: true, status: 'conflict' });
      emit();
      return;
    }
    const dirtyNow = dirtyRef.current || canvasDirtyRef.current;
    if (!dirtyRef.current) {
      /*
       * The editor is back at the last saved source (for example the user
       * reverted a rejected edit): there is nothing to save, so no command is
       * sent — but a rejected-save error/notice must not stick. Clear it so the
       * banner, diagnostics and the slide status return to «Сохранено».
       */
      clearTimer();
      if (errorRef.current !== null || cur.error != null) {
        errorRef.current = null;
        commit({ dirty: dirtyNow, status: dirtyNow ? 'unsaved' : 'saved', error: null });
        try {
          if (typeof setNoticeRef.current === 'function') setNoticeRef.current(null);
        } catch {
          /* notices are best-effort */
        }
      } else {
        commit({ dirty: dirtyNow, status: dirtyNow ? 'unsaved' : 'saved' });
      }
      emit();
      return;
    }
    commit({ dirty: true, status: 'unsaved' });
    clearTimer();
    timerRef.current = setTimeout(function () {
      timerRef.current = null;
      if (!aliveRef.current || !dirtyRef.current || conflictRef.current) return;
      void saveSource(editorDocRef.current, {});
    }, PRS_EDITOR_DEBOUNCE_MS);
    emit();
  }

  async function loadPreview(deckIdArg, slideIdArg, opts) {
    const o = opts || {};
    const sid = sessionRef.current;
    if (!sid || !deckIdArg || !slideIdArg) {
      return { ok: false, error: { code: 'E410', message: wbText('wbNoSlide') } };
    }
    const gen = ++genRef.current;
    resetQueue();
    clearTimer();
    holdCountRef.current = 0;
    pendingHtmlRef.current = null;
    dirtyRef.current = false;
    canvasDirtyRef.current = false;
    canvasEditingRef.current = false;
    editorDocRef.current = '';
    conflictRef.current = null;
    errorRef.current = null;
    const fresh = prsEmptyWorkbenchState(deckIdArg, slideIdArg);
    fresh.loading = true;
    fresh.status = 'loading';
    // A same-slide reload (external change / conflict reload) keeps the editor
    // mounted: preserve the apply sequence so the new source is pushed as the
    // next diff (addToHistory:true for external edits) instead of colliding
    // with the sequence the editor already applied.
    const previous = stateRef.current;
    fresh.applySeq = previous.deckId === deckIdArg && previous.slideId === slideIdArg && typeof previous.applySeq === 'number' ? previous.applySeq : 0;
    fresh.applyHistory = false;
    stateRef.current = fresh;
    if (aliveRef.current) {
      try {
        setSnapshot(fresh);
      } catch {
        /* unmounting */
      }
    }
    historyReset(typeof o.reason === 'string' && o.reason ? o.reason : 'slide');
    emit();

    let env;
    try {
      env = await prsExecuteCommand(ctxRef.current, sid, 'prs_slide_preview', { deckId: deckIdArg, slideId: slideIdArg }, tRef.current);
    } catch (error) {
      env = { ok: false, error: { code: 'E410', message: prsErrorMessage(error) } };
    }
    if (gen !== genRef.current || !aliveRef.current) {
      return { ok: false, error: env && env.error ? env.error : { code: 'E410', message: wbText('requestStale') }, stale: true };
    }
    if (env && env.ok === true) {
      const external = o.reason === 'external' || o.reason === 'reload';
      applyPayload(env, external ? { from: 'external', history: true } : { from: 'load' });
      if (typeof onSlideErrorRef.current === 'function') {
        try {
          onSlideErrorRef.current(null);
        } catch {
          /* the page callback must not break the workbench */
        }
      }
      if (o.notifyOnSuccess === true) notice('info', tRef.current('sourceChangedReloaded'));
      return Object.assign({ ok: true }, env);
    }

    const error = env && env.error ? env.error : { code: 'E410', message: wbText('commandNoResult') };
    // Compile/validation error: still read the source so the «Код» tab opens it
    // for fixing (parse errors come back as `parseError`, not as an error).
    let sourceEnv = null;
    try {
      sourceEnv = await prsExecuteCommand(ctxRef.current, sid, 'prs_slide_source_get', { deckId: deckIdArg, slideId: slideIdArg }, tRef.current);
    } catch {
      sourceEnv = null;
    }
    if (gen !== genRef.current || !aliveRef.current) {
      return { ok: false, error: error, stale: true };
    }
    if (sourceEnv && sourceEnv.ok === true) {
      const prev = stateRef.current;
      const loaded = Object.assign({}, prev, {
        loaded: true,
        loading: false,
        source: typeof sourceEnv.source === 'string' ? sourceEnv.source : '',
        hash: typeof sourceEnv.hash === 'string' ? sourceEnv.hash : '',
        elements: Array.isArray(sourceEnv.elements) ? sourceEnv.elements : [],
        editables: Array.isArray(sourceEnv.editables) ? sourceEnv.editables : [],
        boxes: {},
        layoutInfo: sourceEnv.layoutInfo == null ? null : sourceEnv.layoutInfo,
        layout: typeof sourceEnv.layout === 'string' ? sourceEnv.layout : prev.layout,
        lint: null,
        parseError: sourceEnv.parseError || null,
        title: typeof sourceEnv.title === 'string' ? sourceEnv.title : '',
        index: typeof sourceEnv.index === 'number' ? sourceEnv.index : 0,
        dirty: false,
        editing: false,
        canvasDirty: false,
        status: 'error',
        error: error,
        conflict: null,
      });
      if (loaded.source !== prev.source || prev.applySeq === 0) {
        loaded.applySeq = (prev.applySeq || 0) + 1;
        loaded.applyHistory = false;
      }
      errorRef.current = error;
      dirtyRef.current = false;
      editorDocRef.current = loaded.source;
      stateRef.current = loaded;
      if (aliveRef.current) {
        try {
          setSnapshot(loaded);
        } catch {
          /* unmounting */
        }
      }
      emit();
    } else {
      const failed = Object.assign({}, stateRef.current, { loaded: false, loading: false, status: 'error', error: error, editing: false, canvasDirty: false, dirty: false });
      errorRef.current = error;
      stateRef.current = failed;
      if (aliveRef.current) {
        try {
          setSnapshot(failed);
        } catch {
          /* unmounting */
        }
      }
      emit();
    }
    if (typeof onSlideErrorRef.current === 'function') {
      try {
        onSlideErrorRef.current({
          slideId: slideIdArg,
          code: error && error.code ? String(error.code) : 'E410',
          message: (error && error.message) || (typeof tRef.current === 'function' ? tRef.current('error') : 'error'),
        });
      } catch {
        /* the page callback must not break the workbench */
      }
    }
    return { ok: false, error: error };
  }

  /**
   * External-change poll.
   *
   * Cheap gate: the HTTP state poll publishes `hostState.slideDigest` (the
   * canonical-source hash of the open deck/slide, requested by 40-page.js)
   * without executing a command. An unchanged digest — the normal case — is a
   * pure no-op: no session-transcript entry and no revision bump, so the old
   * "poll → command → revision → immediate poll" feedback loop is gone.
   *
   * Only a differing digest is verified with ONE fresh `prs_slide_source_get`:
   * the state response may have been computed from disk while our own save was
   * still landing (stale digest). If the fresh hash equals the loaded one it was
   * a stale digest/echo → no-op; a real external change is adopted (clean) or
   * raised as a conflict (dirty), never overwritten.
   */
  async function pollExternal() {
    const cur = stateRef.current;
    const sid = sessionRef.current;
    if (!sid || !cur.deckId || !cur.slideId || !cur.loaded) return;
    if (pollPausedRef.current) return;
    if (queueRef.current.inFlight || pollInFlightRef.current) return;
    const host = hostStateRef.current;
    const digest = host && host.slideDigest && typeof host.slideDigest === 'object' ? host.slideDigest : null;
    if (!digest || digest.deckId !== cur.deckId || digest.slideId !== cur.slideId) return;
    if (typeof digest.hash !== 'string' || digest.hash === '' || digest.hash === cur.hash) return;

    pollInFlightRef.current = true;
    try {
      const env = await prsExecuteCommand(ctxRef.current, sid, 'prs_slide_source_get', { deckId: cur.deckId, slideId: cur.slideId }, tRef.current);
      const latest = stateRef.current;
      if (!aliveRef.current || latest.deckId !== cur.deckId || latest.slideId !== cur.slideId) return;
      if (!env || env.ok !== true || typeof env.hash !== 'string') return;
      if (env.hash === latest.hash) return; // stale digest or our own just-finished save — not external
      if (dirtyRef.current || queueRef.current.inFlight || conflictRef.current) {
        // Never overwrite local edits: show the conflict banner, let the user choose.
        conflictRef.current = { expected: latest.hash, actual: env.hash };
        commit({ conflict: conflictRef.current, status: 'conflict' });
        historyReset('conflict');
        emit();
        return;
      }
      await loadPreview(cur.deckId, cur.slideId, { reason: 'external', notifyOnSuccess: true });
    } catch {
      /* polling is best-effort */
    } finally {
      pollInFlightRef.current = false;
    }
  }

  async function reloadFromDisk() {
    const cur = stateRef.current;
    conflictRef.current = null;
    if (!cur.deckId || !cur.slideId) return { ok: false, error: { code: 'E410', message: wbText('wbNoSlideShort') } };
    return loadPreview(cur.deckId, cur.slideId, { reason: 'external', notifyOnSuccess: true });
  }

  /*
   * T4.7a M3 — «Оставить моё» is an explicit overwrite of the external change:
   * `prs_slide_source_put {source: local, baseHash: conflict.actual}`. The
   * conflict banner stays (and dirty stays true) until the host accepts the
   * write; a failed overwrite (busy, another E409, validation) keeps it too.
   * The confirmation dialog belongs to the page (it owns the banner buttons).
   */
  function keepMine() {
    const conflict = conflictRef.current || stateRef.current.conflict || null;
    if (!conflict) return Promise.resolve({ ok: true, changed: false });
    const actual = typeof conflict.actual === 'string' && conflict.actual ? conflict.actual : '';
    if (!actual) {
      return Promise.resolve({ ok: false, error: { code: 'E409', message: wbText('staleSource') }, conflict: conflict });
    }
    const doc = editorDocRef.current;
    return saveSource(doc, { baseHash: actual, keepMine: true, immediate: true });
  }

  /* T4.7a M10/M2 — canvas-text DOM edit flags (surface.setCanvasDirty / onCanvasDirty). */
  function setCanvasDirty(value) {
    const next = value === true;
    if (canvasDirtyRef.current === next) return;
    canvasDirtyRef.current = next;
    const cur = stateRef.current;
    let status = cur.status;
    if (!conflictRef.current && !cur.error) {
      if (isDirtyNow()) status = 'unsaved';
      else if (cur.status === 'unsaved') status = 'saved';
    }
    commit({ canvasDirty: next, status: status });
    emit();
  }

  /* T4.7a M10 — canvas contenteditable mode; undo-hook reads getState().editing. */
  function setCanvasEditing(value) {
    const next = value === true;
    if (canvasEditingRef.current === next) return;
    canvasEditingRef.current = next;
    commit({ editing: next });
    emit();
  }

  function reset(reason) {
    genRef.current += 1;
    resetQueue();
    clearTimer();
    holdCountRef.current = 0;
    pendingHtmlRef.current = null;
    dirtyRef.current = false;
    canvasDirtyRef.current = false;
    canvasEditingRef.current = false;
    editorDocRef.current = '';
    conflictRef.current = null;
    errorRef.current = null;
    const fresh = prsEmptyWorkbenchState(null, null);
    stateRef.current = fresh;
    if (aliveRef.current) {
      try {
        setSnapshot(fresh);
      } catch {
        /* unmounting */
      }
    }
    historyReset(typeof reason === 'string' && reason ? reason : 'reset');
    emit();
  }

  apiRef.current = {
    pollExternal: pollExternal,
    loadPreview: loadPreview,
    saveSource: saveSource,
    applyOps: applyOps,
  };

  /* ------------------------------------------------------------ effects -- */

  React.useEffect(function () {
    aliveRef.current = true;
    return function () {
      aliveRef.current = false;
      clearTimer();
      queueRef.current.waiting = [];
      queueRef.current.token += 1;
      queueRef.current.inFlight = false;
      listenersRef.current = [];
    };
  }, []);

  /* Session switch: drop slide state, timers and queued tasks. */
  React.useEffect(
    function () {
      reset('session');
    },
    [sessionId],
  );

  /* busy: cancel the debounce (never save while the agent works); after busy →
   * false reload the preview when there are no local edits, otherwise retry the
   * pending save (an external change then surfaces as E409 / conflict). */
  React.useEffect(
    function () {
      const was = prevBusyRef.current;
      prevBusyRef.current = busy;
      if (busy) {
        clearTimer();
        return;
      }
      if (!was) return;
      const cur = stateRef.current;
      if (!cur.loaded) return;
      if (!dirtyRef.current && !conflictRef.current) {
        void apiRef.current.loadPreview(cur.deckId, cur.slideId, { reason: 'external' });
        return;
      }
      if (dirtyRef.current && !conflictRef.current) {
        timerRef.current = setTimeout(function () {
          timerRef.current = null;
          if (!aliveRef.current || !dirtyRef.current || conflictRef.current) return;
          void apiRef.current.saveSource(editorDocRef.current, {});
        }, PRS_EDITOR_DEBOUNCE_MS);
      }
    },
    [busy],
  );

  /* External poll every ~2 s while a session is open (the poll itself skips
   * when no slide is loaded or a mutation is in flight). */
  React.useEffect(
    function () {
      if (!sessionId) return undefined;
      const timer = setInterval(function () {
        void apiRef.current.pollExternal();
      }, PRS_EXTERNAL_POLL_MS);
      return function () {
        clearInterval(timer);
      };
    },
    [sessionId],
  );

  /* Immediate digest check when the host state revision changes. pollExternal
   * only reads `hostState.slideDigest`, so this cannot feed the revision back. */
  React.useEffect(
    function () {
      if (!hostState || typeof hostState.revision !== 'number') return;
      const revision = hostState.revision;
      if (lastRevisionRef.current === null) {
        lastRevisionRef.current = revision;
        return;
      }
      if (revision === lastRevisionRef.current) return;
      lastRevisionRef.current = revision;
      void apiRef.current.pollExternal();
    },
    [hostState],
  );

  /* -------------------------------------------------------------- return -- */

  const pendingNow = snapshot.pending === true || queueRef.current.inFlight === true;
  const workbench = {
    getState: getState,
    applyOps: applyOps,
    saveSource: saveSource,
    holdPreview: holdPreview,
    subscribe: subscribe,
    hash: snapshot.hash,
    source: snapshot.source,
    slideId: snapshot.slideId,
    pending: pendingNow,
    setCanvasDirty: setCanvasDirty,
    setCanvasEditing: setCanvasEditing,
  };

  return Object.assign({}, snapshot, {
    pending: pendingNow,
    workbench: workbench,
    getState: getState,
    subscribe: subscribe,
    loadPreview: loadPreview,
    applyOps: applyOps,
    saveSource: saveSource,
    holdPreview: holdPreview,
    flushSave: flushSave,
    onEditorChange: onEditorChange,
    reset: reset,
    pollExternal: pollExternal,
    reloadFromDisk: reloadFromDisk,
    keepMine: keepMine,
    setCanvasDirty: setCanvasDirty,
    setCanvasEditing: setCanvasEditing,
  });
}
