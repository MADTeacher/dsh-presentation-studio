/* global setTimeout, clearTimeout, Promise */
/*
 * Canvas text feature (T4.2) — `prsExtensions.canvasFeatures` entry
 * `{ id: 'canvas-text', install: prsInstallCanvasText }`.
 *
 * Direct text editing on the static canvas:
 *   - double-click an element from `editables` (not a link/button, not while
 *     busy/readOnly/pending) → the element becomes contenteditable; its content
 *     is rebuilt from the slide SOURCE inner HTML through the sanitizer (never
 *     from the compiled KaTeX/Shiki DOM), so formulas stay editable as `$…$`;
 *   - the original opening/closing tag bytes and all attributes are preserved:
 *     a commit is ONE `replaceRange` over the element's `contentRange`;
 *   - input is debounced (~400 ms), blur/outside click/Escape flush immediately;
 *     the DOM is held with `surface.holdPreview()` while editing, so host
 *     responses do not replace the contenteditable node mid-typing;
 *   - Enter in `li` splits at the caret into a new `<li data-id="li-N">` in a
 *     single `replaceRange`; Enter/Backspace/Delete on an empty `li` removes it
 *     (`removeElement`, with an exact `replaceRange` fallback for compact HTML);
 *     Shift+Enter (and Enter in p, h1–h4, td, th, figcaption, blockquote) inserts `<br>`;
 *   - paste/drop are sanitized (never raw insertion); files are rejected with a
 *     notice; IME compositions are not interrupted (commit on input/
 *     compositionend/debounce);
 *   - host errors: E019/E0xx/E6xx keep the editing session and the typed text,
 *     show the first error with its position (the file is unchanged); E403 and
 *     E409 leave editing without writing (busy message / workbench conflict
 *     banner); while `pending` no second `applyOps` is sent — the latest DOM is
 *     flushed after the response.
 *
 * State lives per `install()`: T4.1 re-installs features whenever html/slideId/
 * readOnly/busy change and calls our disposer on teardown.
 */

const PRS_CT_DEBOUNCE_MS = 400;
const PRS_CT_PENDING_RETRY_MS = 60;
const PRS_CT_PENDING_RETRIES = 250;
/*
 * Invisible sentinel placed right after a manually inserted `<br>`: Chromium
 * treats a bare trailing `<br>` as a placeholder and puts the caret (and typed
 * text) BEFORE it; a zero-width no-break character after the br gives the new
 * line height and keeps typing after the break. The sanitizer strips U+FEFF on
 * every read/commit, so the sentinel never reaches the slide source.
 */
const PRS_CT_CARET_SENTINEL = '\uFEFF';

function prsCtDelay(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

/** Selection inside the canvas shadow root (Chromium's ShadowRoot.getSelection, with a window fallback). */
function prsCtGetSelection(surface) {
  var root = surface ? surface.shadowRoot : null;
  if (root && typeof root.getSelection === 'function') {
    try {
      var shadowSelection = root.getSelection();
      if (shadowSelection) return shadowSelection;
    } catch {
      /* fall through to the window selection */
    }
  }
  try {
    var doc = root && root.ownerDocument ? root.ownerDocument : typeof document !== 'undefined' ? document : null;
    var win = doc && doc.defaultView ? doc.defaultView : typeof window !== 'undefined' ? window : null;
    if (win && typeof win.getSelection === 'function') return win.getSelection();
  } catch {
    /* no selection API */
  }
  return null;
}

function prsCtRangeInside(range, el) {
  if (!range || !el) return false;
  try {
    var a = range.startContainer;
    var b = range.endContainer;
    if (!a || !b) return false;
    return (a === el || el.contains(a)) && (b === el || el.contains(b));
  } catch {
    return false;
  }
}

function prsCtSetCaret(el, surface, toStart) {
  var sel = prsCtGetSelection(surface);
  if (!sel || !el || !el.ownerDocument) return;
  try {
    var range = el.ownerDocument.createRange();
    range.selectNodeContents(el);
    range.collapse(toStart === true);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {
    /* caret placement is best-effort */
  }
}

/**
 * Collapsed DOM range inside `el`: from the current selection when it is
 * inside the editable element, otherwise at the end of its content. With
 * `removeSelection` a non-collapsed selection is deleted first (Enter/paste
 * replace the selected text, like native contenteditable).
 */
function prsCtSelectionRange(el, surface, removeSelection) {
  var doc = el.ownerDocument;
  var sel = prsCtGetSelection(surface);
  if (sel && sel.rangeCount > 0) {
    try {
      var current = sel.getRangeAt(0);
      if (prsCtRangeInside(current, el)) {
        if (!current.collapsed) {
          if (removeSelection === true) current.deleteContents();
          current.collapse(removeSelection !== true);
        }
        return current;
      }
    } catch {
      /* fall back to the end */
    }
  }
  var fallback = doc.createRange();
  fallback.selectNodeContents(el);
  fallback.collapse(false);
  return fallback;
}

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsInstallCanvasText(surface) {
  if (!surface || !surface.slideEl) return function () {};
  var slideEl = surface.slideEl;
  var state = {
    disposed: false,
    editing: false,
    activeEl: null,
    editTag: '',
    attrs: null,
    originalEl: null,
    originalNodes: null,
    // Sanitized inner HTML last written/loaded (what the DOM should currently
    // serialize to; used to skip no-op commits and to restore the DOM).
    lastSavedInner: '',
    // RAW source slice of the edited contentRange (what the file currently
    // contains). The sanitizer normalizes on entry (`<b>`→`<strong>`, entities,
    // stripped attributes, comments…), so the conflict check must compare the
    // file against THIS raw baseline, never against the normalized inner (B1).
    sourceBaseline: '',
    savedAny: false,
    holdRelease: null,
    timer: null,
    flushPromise: null,
    structuralPromise: null,
    exitPromise: null,
    exitFromPointer: false,
    exitAfterComposition: null,
    composing: false,
    escapeFailed: false,
    dirty: false,
    // Enter/Shift+Enter pressed while a split/removal is still in flight; it
    // is replayed once that structural op settles (rapid "Enter, Enter" on the
    // last item splits and then removes the empty new li).
    pendingEnter: null,
    // T7.4 m7: set when the browser performs its NATIVE undo/redo inside the
    // contenteditable (`beforeinput`/`input` with historyUndo/historyRedo). The
    // next successful flush passes it to `surface.applyOps(..., {nativeHistory})`
    // so the workbench/store move the entry between redo and undo instead of
    // recording a new undo step. Any ordinary input or key press clears it.
    nativeHistory: null,
  };
  var listeners = [];

  /*
   * T4.7b M9 — Ctrl+S from the page: the page calls surface.flushEditing(),
   * which runs this registered handler — the same requestExit path as
   * blur/Escape (commit the current DOM as one replaceRange, then leave
   * editing). Outside editing requestExit resolves {ok:true} immediately.
   */
  if (typeof surface.registerEditingFlush === 'function') {
    try {
      surface.registerEditingFlush(function () {
        return requestExit('save');
      });
    } catch {
      /* the surface seam is optional (VM tests) */
    }
  }

  /* ------------------------------------------------------------ helpers -- */

  function tr(key) {
    var args = Array.prototype.slice.call(arguments, 1);
    try {
      if (typeof surface.t === 'function') return surface.t.apply(null, [key].concat(args));
    } catch {
      /* translation must never break editing */
    }
    return key;
  }

  function notify(kind, text) {
    try {
      if (typeof surface.notify === 'function' && text) surface.notify(kind === 'error' ? 'error' : 'info', text);
    } catch {
      /* notices are best-effort */
    }
  }

  function snapshot() {
    try {
      return surface.getState() || {};
    } catch {
      return {};
    }
  }

  function isInside(node, el) {
    if (!node || !el) return false;
    try {
      return node === el || (typeof el.contains === 'function' && el.contains(node));
    } catch {
      return false;
    }
  }

  function listen(type, handler, capture) {
    try {
      slideEl.addEventListener(type, handler, capture === true);
      listeners.push({ type: type, handler: handler, capture: capture === true });
    } catch {
      /* a missing event API is tolerated (tests provide a fake element) */
    }
  }

  function rememberAttrs(el) {
    return {
      contentEditable: el.getAttribute('contenteditable'),
      spellcheck: el.getAttribute('spellcheck'),
      ariaLabel: el.getAttribute('aria-label'),
    };
  }

  function applyEditingAttrs(el) {
    el.setAttribute('contenteditable', 'true');
    el.setAttribute('spellcheck', 'false');
    el.setAttribute('aria-label', tr('textEditAria'));
    if (el.classList && typeof el.classList.add === 'function') el.classList.add('prs-editing');
  }

  function clearEditingAttrs(el, attrs) {
    if (!el) return;
    try {
      if (attrs) {
        if (attrs.contentEditable === null) el.removeAttribute('contenteditable');
        else el.setAttribute('contenteditable', attrs.contentEditable);
        if (attrs.spellcheck === null) el.removeAttribute('spellcheck');
        else el.setAttribute('spellcheck', attrs.spellcheck);
        if (attrs.ariaLabel === null) el.removeAttribute('aria-label');
        else el.setAttribute('aria-label', attrs.ariaLabel);
      } else {
        el.removeAttribute('contenteditable');
        el.removeAttribute('spellcheck');
        el.removeAttribute('aria-label');
      }
      if (el.classList && typeof el.classList.remove === 'function') el.classList.remove('prs-editing');
    } catch {
      /* attribute cleanup is best-effort */
    }
  }

  function replaceChildren(el, nodes) {
    try {
      if (typeof el.replaceChildren === 'function') {
        el.replaceChildren(nodes);
        return;
      }
      while (el.firstChild) el.removeChild(el.firstChild);
      if (nodes) el.appendChild(nodes);
    } catch {
      /* the DOM may be gone during teardown */
    }
  }

  function restoreOriginalNodes(el, nodes) {
    if (!el || !Array.isArray(nodes)) return;
    try {
      if (typeof el.replaceChildren === 'function') {
        el.replaceChildren.apply(el, nodes);
        return;
      }
      while (el.firstChild) el.removeChild(el.firstChild);
      for (var i = 0; i < nodes.length; i += 1) el.appendChild(nodes[i]);
    } catch {
      /* restoring the compiled DOM is best-effort */
    }
  }

  function setSanitizedInner(el, html, preserveLists) {
    var res = prsCtSanitize(html, { preserveLists: preserveLists === true, document: el.ownerDocument });
    replaceChildren(el, res.fragment);
    return res;
  }

  function clearTimer() {
    if (state.timer !== null) {
      try {
        clearTimeout(state.timer);
      } catch {
        /* ignore */
      }
      state.timer = null;
    }
  }

  function scheduleTimer(ms) {
    clearTimer();
    state.timer = setTimeout(function () {
      state.timer = null;
      if (!state.editing || state.disposed || state.composing) return;
      void runFlush();
    }, ms);
  }

  function markDirty() {
    if (!state.editing || state.disposed) return;
    state.dirty = true;
    state.escapeFailed = false;
    publishDirty();
    scheduleTimer(PRS_CT_DEBOUNCE_MS);
  }

  /*
   * T4.7b M9 — publishes "unsaved canvas text" to the page: true while there is
   * typed-but-not-committed text in the active contenteditable, false once it
   * is saved or the editing session ended. surface.isDirty() mirrors the flag.
   */
  function publishDirty() {
    var flag = state.editing === true && state.dirty === true;
    try {
      if (typeof surface.setCanvasDirty === 'function') surface.setCanvasDirty(flag);
    } catch {
      /* the page must never break editing */
    }
  }

  /*
   * T4.7b M11 — aria-live status for the canvas editing mode. The visually
   * hidden live region lives in the overlay (not inside aria-hidden) and is
   * created on install so the first announcement is reliable.
   */
  var liveEl = null;

  function ensureLive() {
    if (liveEl) return liveEl;
    try {
      var host = surface.overlayEl;
      var liveDoc = (host && host.ownerDocument) || slideEl.ownerDocument || (typeof document !== 'undefined' ? document : null);
      if (!host || !liveDoc || typeof liveDoc.createElement !== 'function' || typeof host.appendChild !== 'function') return null;
      liveEl = liveDoc.createElement('div');
      liveEl.className = 'prs-ct-live';
      if (typeof liveEl.setAttribute === 'function') {
        liveEl.setAttribute('data-prs-ct', 'live');
        liveEl.setAttribute('role', 'status');
        liveEl.setAttribute('aria-live', 'polite');
        liveEl.setAttribute('aria-atomic', 'true');
      }
      if (liveEl.style) {
        liveEl.style.position = 'absolute';
        liveEl.style.width = '1px';
        liveEl.style.height = '1px';
        liveEl.style.margin = '-1px';
        liveEl.style.padding = '0';
        liveEl.style.border = '0';
        liveEl.style.overflow = 'hidden';
        liveEl.style.clip = 'rect(0 0 0 0)';
        liveEl.style.whiteSpace = 'nowrap';
        liveEl.style.pointerEvents = 'none';
      }
      host.appendChild(liveEl);
    } catch {
      liveEl = null;
    }
    return liveEl;
  }

  function announce(text) {
    var node = ensureLive();
    if (!node) return;
    try {
      node.textContent = text == null ? '' : String(text);
    } catch {
      /* the live region is best-effort */
    }
  }

  function isFocusInsideActive() {
    var el = state.activeEl;
    if (!el) return false;
    var root = surface.shadowRoot;
    try {
      if (root && root.activeElement && isInside(root.activeElement, el)) return true;
    } catch {
      /* ignore */
    }
    try {
      var doc = el.ownerDocument;
      if (doc && doc.activeElement && isInside(doc.activeElement, el)) return true;
    } catch {
      /* ignore */
    }
    return false;
  }

  function focusEditing(el, toStart) {
    try {
      el.focus({ preventScroll: true });
    } catch {
      try {
        el.focus();
      } catch {
        /* focus is best-effort */
      }
    }
    prsCtSetCaret(el, surface, toStart === true);
  }

  function resolveActive(st) {
    var el = state.activeEl;
    if (!el) return null;
    var described = prsCanvasTextDescribeEditable(el, slideEl);
    if (!described || !described.element || !described.descriptor) return null;
    var rec = prsCanvasTextResolveEditable(st.editables || [], described.descriptor);
    if (!rec || !rec.sourceRange || !rec.contentRange) return null;
    return { record: rec, descriptor: described.descriptor, tag: described.tag };
  }

  /** Waits until no structural op is in flight (a queued Enter may start the next one). */
  async function waitStructural() {
    while (state.structuralPromise) {
      try {
        await state.structuralPromise;
      } catch {
        /* the structural handler reports its own errors */
      }
    }
  }

  function readDesiredInner() {
    if (!state.activeEl) return null;
    var res = prsCtSanitize(state.activeEl, { preserveLists: state.editTag === 'li', document: state.activeEl.ownerDocument });
    return res.html;
  }

  function isActiveEmpty() {
    var el = state.activeEl;
    if (!el) return true;
    try {
      if (typeof el.querySelector === 'function' && el.querySelector('br, img')) return false;
    } catch {
      /* ignore */
    }
    var text = el.textContent == null ? '' : String(el.textContent);
    return text.replace(/\u00a0/g, ' ').trim() === '';
  }

  /* ------------------------------------------------------ enter / exit -- */

  function enterEditing(el, described, st) {
    if (state.editing || state.disposed) return false;
    if (described.tag === 'li' && !prsCtIsTopLevelListItem(el, slideEl)) {
      notify('info', tr('textEditUnavailable'));
      return false;
    }
    if ((described.tag === 'td' || described.tag === 'th') && !(described.descriptor && described.descriptor.tableId)) {
      notify('info', tr('textEditUnavailable'));
      return false;
    }
    var rec = prsCanvasTextResolveEditable(st.editables || [], described.descriptor);
    if (!rec || !rec.contentRange || !rec.sourceRange) {
      notify('info', tr('textEditUnavailable'));
      return false;
    }
    var source = typeof st.source === 'string' ? st.source : '';
    // Unclosed elements (omitted end tag) have contentRange through trailing
    // trivia; keep that separator outside the edited text.
    var range = prsCtEffectiveContentRange(source, rec);
    if (!(range.start >= 0 && range.end >= range.start && range.end <= source.length)) {
      notify('info', tr('textEditUnavailable'));
      return false;
    }
    var res;
    try {
      res = prsCtSanitize(source.slice(range.start, range.end), { preserveLists: described.tag === 'li', document: el.ownerDocument });
    } catch {
      notify('error', tr('textEditFailed'));
      return false;
    }
    if (res.stripped === true) notify('info', tr('textSanitized', res.dropped));

    state.originalEl = el;
    state.originalNodes = Array.prototype.slice.call(el.childNodes || []);
    state.attrs = rememberAttrs(el);
    state.editing = true;
    state.activeEl = el;
    state.editTag = described.tag;
    state.lastSavedInner = res.html;
    state.sourceBaseline = source.slice(range.start, range.end);
    state.savedAny = false;
    state.dirty = false;
    state.composing = false;
    state.escapeFailed = false;
    state.nativeHistory = null;
    state.exitFromPointer = false;
    state.holdRelease = typeof surface.holdPreview === 'function' ? surface.holdPreview() : null;
    try {
      if (typeof surface.setEditing === 'function') surface.setEditing(true);
    } catch {
      /* keep editing even if the surface hook is unavailable */
    }
    replaceChildren(el, res.fragment);
    applyEditingAttrs(el);
    focusEditing(el, false);
    publishDirty();
    announce(tr('textEditLive'));
    return true;
  }

  function restoreToSavedDom() {
    if (!state.savedAny && state.originalEl && state.originalNodes) {
      restoreOriginalNodes(state.originalEl, state.originalNodes);
      return;
    }
    var el = state.activeEl;
    if (el) {
      try {
        setSanitizedInner(el, state.lastSavedInner, state.editTag === 'li');
      } catch {
        /* ignore */
      }
    }
  }

  /** Leaves editing: removes contenteditable/aria/class, setEditing(false), claimClick (for pointer exits), release(). */
  function doExit() {
    if (!state.editing) return;
    clearTimer();
    var el = state.activeEl;
    var attrs = state.attrs;
    var originalEl = state.originalEl;
    var originalNodes = state.originalNodes;
    var savedAny = state.savedAny;
    var release = state.holdRelease;
    var fromPointer = state.exitFromPointer;
    state.editing = false;
    state.holdRelease = null;
    state.activeEl = null;
    state.editTag = '';
    state.attrs = null;
    state.originalEl = null;
    state.originalNodes = null;
    state.sourceBaseline = '';
    state.dirty = false;
    publishDirty();
    state.escapeFailed = false;
    state.pendingEnter = null;
    state.exitFromPointer = false;
    state.exitAfterComposition = null;
    state.nativeHistory = null;
    clearEditingAttrs(el, attrs);
    if (!savedAny && originalEl && originalNodes) restoreOriginalNodes(originalEl, originalNodes);
    // Arm the click claim before leaving the editing state so the click that
    // caused the blur (it arrives while/after the host roundtrip finishes) is
    // swallowed by the T4.1 click handler instead of selecting/opening code.
    if (fromPointer) {
      try {
        if (typeof surface.claimClick === 'function') surface.claimClick();
      } catch {
        /* ignore */
      }
    }
    try {
      if (typeof surface.setEditing === 'function') surface.setEditing(false);
    } catch {
      /* ignore */
    }
    announce(tr('textEditLiveEnd'));
    if (typeof release === 'function') {
      try {
        release();
      } catch {
        /* release is idempotent; ignore */
      }
    }
  }

  /**
   * Roll back the DOM to the last saved state and leave editing. Used for
   * busy/readOnly, E403, E409, stale source, invalid mapping and Escape-rollback.
   * A successful earlier commit in this session has a deferred host html, so
   * `release()` re-renders the canvas; with no commit the original compiled DOM
   * nodes are restored.
   */
  async function rollbackAndExit(kind, error) {
    if (!state.editing || state.disposed) return { ok: false, error: error || null };
    clearTimer();
    state.escapeFailed = false;
    state.pendingEnter = null;
    restoreToSavedDom();
    if (kind === 'busy') notify('error', tr('textEditBusy'));
    doExit();
    return { ok: false, error: error || null };
  }

  /* ---------------------------------------------------------- flush loop -- */

  async function runFlush() {
    if (state.flushPromise) return state.flushPromise;
    if (!state.editing || state.disposed) return { ok: true };
    clearTimer();
    state.flushPromise = (async function () {
      await waitStructural();
      var guard = 0;
      while (state.editing && !state.disposed) {
        if (state.composing) return { ok: true, deferred: true };
        var st = snapshot();
        if (st.busy === true || st.readOnly === true) {
          await rollbackAndExit('busy');
          return { ok: false, error: { code: 'E403', message: tr('textEditBusy') } };
        }
        var desired;
        try {
          desired = readDesiredInner();
        } catch {
          notify('error', tr('textEditFailed'));
          return { ok: false, error: { code: 'E410', message: tr('textEditFailed') } };
        }
        if (desired === null || desired === state.lastSavedInner) {
          state.dirty = false;
          return { ok: true };
        }
        if (st.pending === true) {
          // Someone else's mutation/save is in flight: wait for it and re-read
          // the fresh map instead of sending a second applyOps in parallel.
          guard += 1;
          if (guard > PRS_CT_PENDING_RETRIES) {
            notify('error', tr('textEditFailed'));
            return { ok: false, error: { code: 'E410', message: tr('textEditFailed') } };
          }
          await prsCtDelay(PRS_CT_PENDING_RETRY_MS);
          continue;
        }
        var resolved = resolveActive(st);
        if (!resolved) {
          notify('info', tr('textEditUnavailable'));
          await rollbackAndExit('invalid');
          return { ok: false, error: { code: 'E410', message: tr('textEditUnavailable') } };
        }
        var range = prsCtEffectiveContentRange(st.source, resolved.record);
        if (st.source.slice(range.start, range.end) !== state.sourceBaseline) {
          // Source changed under the editing DOM (external edit/canonicalization):
          // never overwrite it blindly. Compare the RAW slice with the raw
          // baseline captured on entry (the sanitizer normalizes the inner HTML).
          notify('error', tr('textEditConflict'));
          await rollbackAndExit('stale');
          return { ok: false, error: { code: 'E409', message: tr('textEditConflict') } };
        }
        var result;
        // T7.4 m7: a flush that commits a native contenteditable undo/redo tells
        // the workbench which one it was; the store then syncs the toolbar stacks.
        var nativeKind = state.nativeHistory === 'undo' || state.nativeHistory === 'redo' ? state.nativeHistory : null;
        var applyOpts = { label: tr('textEditLabel') };
        if (nativeKind !== null) applyOpts.nativeHistory = nativeKind;
        try {
          result = await surface.applyOps([{ op: 'replaceRange', start: range.start, end: range.end, text: desired }], applyOpts);
        } catch (err) {
          result = { ok: false, error: { code: 'E410', message: String(err && err.message ? err.message : err) } };
        }
        if (state.disposed) return { ok: false, error: { code: 'E410', message: tr('textEditFailed') } };
        guard = 0;
        if (result && result.ok === true) {
          state.savedAny = true;
          state.lastSavedInner = desired;
          state.sourceBaseline = desired;
          state.escapeFailed = false;
          // Consume the intent only if no newer native-history input arrived while
          // the op was in flight; a newer typing input clears it in onInput anyway.
          if (state.nativeHistory === nativeKind) state.nativeHistory = null;
          // Loop: text typed while the op was in flight (or the next debounce)
          // is sent as the next batch once this response is applied.
          continue;
        }
        var error = result && result.error ? result.error : { code: 'E410', message: tr('textEditFailed') };
        var code = typeof error.code === 'string' ? error.code : '';
        if (code === 'E403') {
          await rollbackAndExit('busy', error);
          return { ok: false, error: error };
        }
        if (code === 'E409') {
          // The workbench already raised its conflict banner; leave the slide
          // alone and roll the canvas DOM back to the saved state.
          await rollbackAndExit('conflict', error);
          return { ok: false, error: error };
        }
        // E019 / E0xx / E6xx / E014…: keep editing with the typed text; the host
        // file is unchanged, the user can fix the text in place.
        notify('error', prsCtErrorNotice(error, tr));
        return { ok: false, error: error };
      }
      return { ok: true };
    })().finally(function () {
      state.flushPromise = null;
      publishDirty();
    });
    return state.flushPromise;
  }

  async function requestExit(reason) {
    if (!state.editing || state.disposed) return { ok: true };
    if (state.exitPromise) {
      if (reason === 'escape' && state.escapeFailed === true) {
        return state.exitPromise.then(function (res) {
          if (state.editing && state.escapeFailed === true && !state.disposed) {
            state.escapeFailed = false;
            return rollbackAndExit('escape-rollback');
          }
          return res;
        });
      }
      return state.exitPromise;
    }
    state.exitFromPointer = reason === 'blur' || reason === 'pointer' || reason === 'switch';
    state.exitPromise = (async function () {
      // Second Escape after a failed commit: drop the typed text and leave.
      if (reason === 'escape' && state.escapeFailed === true && state.editing) {
        state.escapeFailed = false;
        return rollbackAndExit('escape-rollback');
      }
      await waitStructural();
      clearTimer();
      if (!state.editing || state.disposed) return { ok: true };
      if (state.composing) {
        // Do not read half-composed DOM: finish on compositionend.
        state.exitAfterComposition = reason;
        return { ok: false, deferred: true };
      }
      var res = await runFlush();
      if (!res || res.ok !== true) {
        if (state.editing && !state.disposed && reason === 'escape') state.escapeFailed = true;
        return res || { ok: false };
      }
      if (!state.editing || state.disposed) return { ok: true };
      // Anything typed while the flush was in flight is flushed before leaving.
      if (state.dirty) {
        var again = await runFlush();
        if (!again || again.ok !== true) {
          if (state.editing && !state.disposed && reason === 'escape') state.escapeFailed = true;
          return again || { ok: false };
        }
      }
      if (!state.editing || state.disposed) return { ok: true };
      doExit();
      return { ok: true };
    })().finally(function () {
      state.exitPromise = null;
      if (state.exitAfterComposition && state.editing && !state.composing && !state.disposed) {
        var pendingReason = state.exitAfterComposition;
        state.exitAfterComposition = null;
        void requestExit(pendingReason);
      }
    });
    return state.exitPromise;
  }

  /* --------------------------------------------------- structural: split -- */

  async function splitActiveListItem() {
    if (state.structuralPromise) return state.structuralPromise;
    state.structuralPromise = (async function () {
      if (state.flushPromise) {
        try {
          await state.flushPromise;
        } catch {
          /* ignore */
        }
      }
      if (!state.editing || state.disposed) return;
      var el = state.activeEl;
      if (!el || state.editTag !== 'li') return;
      clearTimer();
      var st = snapshot();
      if (st.busy === true || st.readOnly === true) {
        await rollbackAndExit('busy');
        return;
      }
      var tries = 0;
      while (st.pending === true) {
        tries += 1;
        if (tries > PRS_CT_PENDING_RETRIES) {
          notify('error', tr('textEditFailed'));
          return;
        }
        await prsCtDelay(PRS_CT_PENDING_RETRY_MS);
        if (!state.editing || state.disposed) return;
        st = snapshot();
        if (st.busy === true || st.readOnly === true) {
          await rollbackAndExit('busy');
          return;
        }
      }
      var resolved = resolveActive(st);
      if (!resolved) {
        notify('info', tr('textEditUnavailable'));
        return;
      }
      var range = prsCtEffectiveContentRange(st.source, resolved.record);
      if (st.source.slice(range.start, range.end) !== state.sourceBaseline) {
        notify('error', tr('textEditConflict'));
        await rollbackAndExit('stale');
        return;
      }
      var doc = el.ownerDocument;
      var caret;
      try {
        caret = prsCtSelectionRange(el, surface, true);
      } catch {
        notify('error', tr('textEditFailed'));
        return;
      }
      if (!prsCtRangeInside(caret, el)) {
        caret = doc.createRange();
        caret.selectNodeContents(el);
        caret.collapse(false);
      }
      var leftFrag;
      var rightFrag;
      try {
        var leftRange = doc.createRange();
        leftRange.setStart(el, 0);
        leftRange.setEnd(caret.startContainer, caret.startOffset);
        leftFrag = leftRange.cloneContents();
        var rightRange = doc.createRange();
        rightRange.setStart(caret.startContainer, caret.startOffset);
        rightRange.setEnd(el, el.childNodes.length);
        rightFrag = rightRange.cloneContents();
      } catch {
        notify('error', tr('textEditFailed'));
        return;
      }
      var leftRes;
      var rightRes;
      try {
        leftRes = prsCtSanitize(leftFrag, { preserveLists: true, document: doc });
        rightRes = prsCtSanitize(rightFrag, { preserveLists: true, document: doc });
      } catch {
        notify('error', tr('textEditFailed'));
        return;
      }
      var extraIds = [];
      if (Array.isArray(st.elements)) {
        for (var i = 0; i < st.elements.length; i += 1) if (st.elements[i] && typeof st.elements[i].id === 'string') extraIds.push(st.elements[i].id);
      }
      if (Array.isArray(st.editables)) {
        for (var j = 0; j < st.editables.length; j += 1) if (st.editables[j] && typeof st.editables[j].id === 'string') extraIds.push(st.editables[j].id);
      }
      var newId = prsCtNextListItemId(typeof st.source === 'string' ? st.source : '', extraIds);
      var built;
      try {
        var splitRecord = {
          tag: resolved.record.tag,
          id: resolved.record.id,
          sourceRange: resolved.record.sourceRange,
          contentRange: range,
        };
        built = prsCtBuildListSplitOp(typeof st.source === 'string' ? st.source : '', splitRecord, leftRes.html, rightRes.html, newId);
      } catch {
        notify('error', tr('textEditFailed'));
        return;
      }
      var prevSaved = state.lastSavedInner;
      var prevBaseline = state.sourceBaseline;
      var prevAttrs = state.attrs;
      var newLi = doc.createElement('li');
      newLi.setAttribute('data-id', newId);
      // Optimistic DOM: left content stays in the original li, right content
      // moves into the new sibling; the caret goes to the start of the new li.
      replaceChildren(el, leftRes.fragment);
      replaceChildren(newLi, rightRes.fragment);
      if (!el.parentNode) {
        notify('error', tr('textEditFailed'));
        return;
      }
      el.parentNode.insertBefore(newLi, el.nextSibling);
      clearEditingAttrs(el, prevAttrs);
      state.attrs = rememberAttrs(newLi);
      applyEditingAttrs(newLi);
      state.activeEl = newLi;
      state.editTag = 'li';
      state.lastSavedInner = rightRes.html;
      state.sourceBaseline = rightRes.html;
      state.dirty = false;
      state.escapeFailed = false;
      focusEditing(newLi, true);

      var result;
      try {
        result = await surface.applyOps([built.op], { label: tr('listItemNew') });
      } catch (err) {
        result = { ok: false, error: { code: 'E410', message: String(err && err.message ? err.message : err) } };
      }
      if (state.disposed) return;
      if (result && result.ok === true) {
        state.savedAny = true;
        state.lastSavedInner = rightRes.html;
        state.sourceBaseline = rightRes.html;
        state.escapeFailed = false;
        if (state.dirty) scheduleTimer(PRS_CT_DEBOUNCE_MS);
        return;
      }
      var error = result && result.error ? result.error : { code: 'E410', message: tr('textEditFailed') };
      var code = typeof error.code === 'string' ? error.code : '';
      // Roll the optimistic DOM back to the last saved state.
      try {
        if (newLi.parentNode) newLi.parentNode.removeChild(newLi);
      } catch {
        /* ignore */
      }
      clearEditingAttrs(newLi, null);
      if (!state.savedAny && state.originalEl === el && state.originalNodes) restoreOriginalNodes(el, state.originalNodes);
      else {
        try {
          setSanitizedInner(el, prevSaved, true);
        } catch {
          /* ignore */
        }
      }
      state.activeEl = el;
      state.editTag = 'li';
      state.lastSavedInner = prevSaved;
      state.sourceBaseline = prevBaseline;
      state.dirty = false;
      state.escapeFailed = false;
      state.attrs = prevAttrs;
      applyEditingAttrs(el);
      focusEditing(el, false);
      if (code === 'E403') {
        await rollbackAndExit('busy', error);
        return;
      }
      if (code === 'E409') {
        await rollbackAndExit('conflict', error);
        return;
      }
      notify('error', prsCtErrorNotice(error, tr));
      state.pendingEnter = null;
    })().finally(function () {
      state.structuralPromise = null;
      publishDirty();
      if (state.pendingEnter !== null && state.editing && !state.disposed) {
        var pendingEnter = state.pendingEnter;
        state.pendingEnter = null;
        performEnter(pendingEnter);
      }
      if (state.editing && !state.disposed && state.dirty && state.timer === null && state.flushPromise === null) scheduleTimer(PRS_CT_DEBOUNCE_MS);
    });
    return state.structuralPromise;
  }

  /* ------------------------------------------------- structural: remove -- */

  function activateExistingElement(targetEl, st, atStart) {
    if (!targetEl || !targetEl.parentNode) return false;
    var described = prsCanvasTextDescribeEditable(targetEl, slideEl);
    if (!described || !described.element || !described.descriptor) return false;
    if (described.tag === 'li' && !prsCtIsTopLevelListItem(targetEl, slideEl)) return false;
    if ((described.tag === 'td' || described.tag === 'th') && !(described.descriptor && described.descriptor.tableId)) return false;
    var rec = prsCanvasTextResolveEditable(st.editables || [], described.descriptor);
    if (!rec || !rec.contentRange || !rec.sourceRange) return false;
    var source = typeof st.source === 'string' ? st.source : '';
    var range = prsCtEffectiveContentRange(source, rec);
    if (!(range.start >= 0 && range.end >= range.start && range.end <= source.length)) return false;
    var res;
    try {
      res = prsCtSanitize(source.slice(range.start, range.end), { preserveLists: described.tag === 'li', document: targetEl.ownerDocument });
    } catch {
      return false;
    }
    state.activeEl = targetEl;
    state.editTag = described.tag;
    state.attrs = rememberAttrs(targetEl);
    state.lastSavedInner = res.html;
    state.sourceBaseline = source.slice(range.start, range.end);
    state.dirty = false;
    state.escapeFailed = false;
    state.originalEl = null;
    state.originalNodes = null;
    replaceChildren(targetEl, res.fragment);
    applyEditingAttrs(targetEl);
    focusEditing(targetEl, atStart === true);
    return true;
  }

  async function removeActiveListItem() {
    if (state.structuralPromise) return state.structuralPromise;
    state.structuralPromise = (async function () {
      if (state.flushPromise) {
        try {
          await state.flushPromise;
        } catch {
          /* ignore */
        }
      }
      if (!state.editing || state.disposed) return;
      var el = state.activeEl;
      if (!el || state.editTag !== 'li') return;
      clearTimer();
      var st = snapshot();
      if (st.busy === true || st.readOnly === true) {
        await rollbackAndExit('busy');
        return;
      }
      var tries = 0;
      while (st.pending === true) {
        tries += 1;
        if (tries > PRS_CT_PENDING_RETRIES) {
          notify('error', tr('textEditFailed'));
          return;
        }
        await prsCtDelay(PRS_CT_PENDING_RETRY_MS);
        if (!state.editing || state.disposed) return;
        st = snapshot();
        if (st.busy === true || st.readOnly === true) {
          await rollbackAndExit('busy');
          return;
        }
      }
      var resolved = resolveActive(st);
      if (!resolved) {
        notify('info', tr('textEditUnavailable'));
        return;
      }
      var range = prsCtEffectiveContentRange(st.source, resolved.record);
      if (st.source.slice(range.start, range.end) !== state.sourceBaseline) {
        notify('error', tr('textEditConflict'));
        await rollbackAndExit('stale');
        return;
      }
      var nextLi = null;
      var prevLi = null;
      var sib = el.nextElementSibling;
      while (sib) {
        if (prsCtTagOf(sib) === 'li') {
          nextLi = sib;
          break;
        }
        sib = sib.nextElementSibling;
      }
      sib = el.previousElementSibling;
      while (sib) {
        if (prsCtTagOf(sib) === 'li') {
          prevLi = sib;
          break;
        }
        sib = sib.previousElementSibling;
      }
      var parent = el.parentNode;
      var nextSibling = el.nextSibling;
      if (!parent) return;
      var prevAttrs = state.attrs;
      var prevSaved = state.lastSavedInner;
      var prevBaseline = state.sourceBaseline;
      // Optimistic DOM: remove the empty li now; the neighbour gets focus after success.
      try {
        parent.removeChild(el);
      } catch {
        return;
      }
      state.dirty = false;
      state.escapeFailed = false;
      var label = tr('listItemDelete');
      var source = typeof st.source === 'string' ? st.source : '';
      var ownLine = prsCtListItemOwnLine(source, resolved.record);
      var result = null;
      if (resolved.record.id && ownLine) {
        // Block op (one history entry); compact HTML raises E017 → exact range fallback.
        try {
          result = await surface.applyOps([{ op: 'removeElement', elementId: resolved.record.id }], { label: label });
        } catch (err) {
          result = { ok: false, error: { code: 'E410', message: String(err && err.message ? err.message : err) } };
        }
        if (result && result.ok !== true && result.error && result.error.code === 'E017') {
          try {
            result = await surface.applyOps([prsCtBuildListItemRemoveOp(source, resolved.record).op], { label: label });
          } catch (err) {
            result = { ok: false, error: { code: 'E410', message: String(err && err.message ? err.message : err) } };
          }
        }
      } else {
        // No data-id or compact one-line list: remove the exact block range.
        try {
          result = await surface.applyOps([prsCtBuildListItemRemoveOp(source, resolved.record).op], { label: label });
        } catch (err) {
          result = { ok: false, error: { code: 'E410', message: String(err && err.message ? err.message : err) } };
        }
      }
      if (state.disposed) return;
      if (result && result.ok === true) {
        state.savedAny = true;
        state.lastSavedInner = '';
        state.sourceBaseline = '';
        state.dirty = false;
        state.escapeFailed = false;
        var target = nextLi || prevLi;
        var activated = false;
        if (target) {
          activated = activateExistingElement(target, snapshot(), nextLi !== null);
        }
        if (!activated) doExit();
        return;
      }
      var error = result && result.error ? result.error : { code: 'E410', message: tr('textEditFailed') };
      var code = typeof error.code === 'string' ? error.code : '';
      // Rollback: put the li back exactly where it was and keep editing it.
      try {
        parent.insertBefore(el, nextSibling);
      } catch {
        /* ignore */
      }
      state.activeEl = el;
      state.editTag = 'li';
      state.lastSavedInner = prevSaved;
      state.sourceBaseline = prevBaseline;
      state.dirty = false;
      state.escapeFailed = false;
      state.attrs = prevAttrs;
      applyEditingAttrs(el);
      focusEditing(el, false);
      if (code === 'E403') {
        await rollbackAndExit('busy', error);
        return;
      }
      if (code === 'E409') {
        await rollbackAndExit('conflict', error);
        return;
      }
      notify('error', prsCtErrorNotice(error, tr));
      state.pendingEnter = null;
    })().finally(function () {
      state.structuralPromise = null;
      publishDirty();
      if (state.pendingEnter !== null && state.editing && !state.disposed) {
        var pendingEnterRemove = state.pendingEnter;
        state.pendingEnter = null;
        performEnter(pendingEnterRemove);
      }
      if (state.editing && !state.disposed && state.dirty && state.timer === null && state.flushPromise === null) scheduleTimer(PRS_CT_DEBOUNCE_MS);
    });
    return state.structuralPromise;
  }

  /* ------------------------------------------------------ inline editing -- */

  function insertLineBreak() {
    var el = state.activeEl;
    if (!el) return;
    try {
      var range = prsCtSelectionRange(el, surface, true);
      var doc = el.ownerDocument;
      var br = doc.createElement('br');
      var sentinel = doc.createTextNode(PRS_CT_CARET_SENTINEL);
      var frag = doc.createDocumentFragment();
      frag.appendChild(br);
      frag.appendChild(sentinel);
      range.insertNode(frag);
      range.setStartAfter(sentinel);
      range.collapse(true);
      var sel = prsCtGetSelection(surface);
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
      markDirty();
    } catch {
      notify('error', tr('textEditFailed'));
    }
  }

  function performEnter(shift) {
    if (!state.editing || state.disposed || state.composing) return;
    if (state.structuralPromise) {
      state.pendingEnter = shift === true;
      return;
    }
    if (state.editTag === 'li') {
      if (shift === true) {
        insertLineBreak();
        return;
      }
      if (isActiveEmpty()) {
        void removeActiveListItem();
        return;
      }
      void splitActiveListItem();
      return;
    }
    insertLineBreak();
  }

  function insertAtRange(fragment, wantedRange) {
    var el = state.activeEl;
    if (!el || !fragment) return;
    var sel = prsCtGetSelection(surface);
    var range = wantedRange && prsCtRangeInside(wantedRange, el) ? wantedRange : null;
    if (!range) range = prsCtSelectionRange(el, surface, true);
    else if (!range.collapsed) {
      try {
        range.deleteContents();
      } catch {
        /* ignore */
      }
    }
    var last = fragment.lastChild || null;
    try {
      range.insertNode(fragment);
    } catch {
      return;
    }
    if (last) {
      try {
        range.setStartAfter(last);
      } catch {
        range.collapse(true);
      }
    } else {
      range.collapse(true);
    }
    try {
      range.collapse(true);
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {
      /* caret restore is best-effort */
    }
  }

  function insertFromClipboard(html, text, wantedRange) {
    var htmlRes = null;
    if (html) {
      try {
        htmlRes = prsCtSanitize(html, { preserveLists: false });
      } catch {
        htmlRes = null;
      }
    }
    var res = null;
    if (htmlRes && htmlRes.html !== '') res = htmlRes;
    else if (text) {
      res = prsCtSanitizeText(text);
      if (htmlRes && htmlRes.stripped === true) {
        res.stripped = true;
        res.dropped = htmlRes.dropped;
      }
    } else {
      res = htmlRes;
    }
    if (!res) return;
    if (res.stripped === true) notify('info', tr('textSanitized', res.dropped));
    if (!res.fragment || !res.fragment.firstChild) {
      markDirty();
      return;
    }
    insertAtRange(res.fragment, wantedRange);
    markDirty();
  }

  /* ---------------------------------------------------------- event hooks -- */

  function startFromTarget(target) {
    var st = snapshot();
    if (st.busy === true || st.readOnly === true || st.pending === true) return;
    if (prsCtIsInteractiveTarget(target, slideEl)) return;
    var described = prsCanvasTextDescribeEditable(target, slideEl);
    if (!described || !described.element) {
      // Double-click on a non-editable element (image/code/table/…): tell the
      // user instead of silently doing nothing; empty canvas space stays quiet.
      var cur = target && target.nodeType === 1 ? target : target && target.parentElement ? target.parentElement : null;
      while (cur && cur !== slideEl) {
        if (cur.nodeType === 1 && cur.getAttribute && cur.getAttribute('data-id')) {
          notify('info', tr('textEditUnavailable'));
          // Fall back to the source editor: focusSource(id) opens «Код» on the element's sourceRange.
          focusSourceFor(cur);
          break;
        }
        cur = cur.parentElement;
      }
      return;
    }
    if (!described.descriptor) {
      notify('info', tr('textEditUnavailable'));
      focusSourceFor(described.element);
      return;
    }
    if (!enterEditing(described.element, described, st)) focusSourceFor(described.element);
  }

  /** On "cannot edit on the canvas": open the element's source in the code editor when it is addressable. */
  function focusSourceFor(el) {
    try {
      if (!el || typeof el.getAttribute !== 'function') return;
      var id = el.getAttribute('data-id');
      if (id && typeof surface.focusSource === 'function') surface.focusSource(id);
    } catch {
      /* opening the code tab must never break the canvas */
    }
  }

  function onDblClick(event) {
    if (state.disposed || !event) return;
    if (state.editing) {
      // Double-click inside the active editable selects a word natively.
      if (state.activeEl && isInside(event.target, state.activeEl)) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      // Another element was double-clicked: finish the previous edit first
      // (commit if valid; on failure stay in the old editing session).
      void requestExit('switch');
      return;
    }
    var st = snapshot();
    if (st.busy === true || st.readOnly === true) return;
    if (st.pending === true) return;
    if (prsCtIsInteractiveTarget(event.target, slideEl)) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    startFromTarget(event.target);
  }

  function onPointerDown(event) {
    if (state.disposed || !state.editing || !event) return;
    if (typeof event.button === 'number' && event.button !== 0) return;
    if (state.activeEl && isInside(event.target, state.activeEl)) return;
    // A press outside the edited element ends the session after the pending
    // text is committed; the click that follows must not select/open code.
    void requestExit('pointer');
  }

  function onKeyDown(event) {
    if (state.disposed || !state.editing || !event) return;
    if (event.isComposing === true || state.composing || event.keyCode === 229) return;
    // T7.4 m7: a key press starts a new action; a pending native-history intent
    // only belongs to the native undo/redo the browser is about to perform
    // (its beforeinput/input events set it again right after this keydown).
    state.nativeHistory = null;
    var key = event.key;
    if (!key) {
      if (event.keyCode === 13) key = 'Enter';
      else if (event.keyCode === 27) key = 'Escape';
      else if (event.keyCode === 8) key = 'Backspace';
      else if (event.keyCode === 46) key = 'Delete';
    }
    if (key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      void requestExit('escape');
      return;
    }
    var mod = !!(event.ctrlKey || event.altKey || event.metaKey);
    if (key === 'Enter') {
      if (mod) {
        if (event.shiftKey === true) {
          if (typeof event.preventDefault === 'function') event.preventDefault();
          insertLineBreak();
        }
        return;
      }
      if (typeof event.preventDefault === 'function') event.preventDefault();
      performEnter(event.shiftKey === true);
      return;
    }
    if ((key === 'Backspace' || key === 'Delete') && state.editTag === 'li' && !state.structuralPromise && !state.flushPromise) {
      if (isActiveEmpty()) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        void removeActiveListItem();
      }
    }
  }

  function onInput(event) {
    if (state.disposed || !state.editing) return;
    if (state.composing || (event && event.isComposing === true)) return;
    // T7.4 m7: remember a native undo/redo so the debounced flush can mark its
    // commit (`nativeHistory: 'undo' | 'redo'`). Ordinary typing is a new edit.
    var inputType = event && typeof event.inputType === 'string' ? event.inputType : '';
    if (inputType === 'historyUndo') state.nativeHistory = 'undo';
    else if (inputType === 'historyRedo') state.nativeHistory = 'redo';
    else if (inputType !== '') state.nativeHistory = null;
    markDirty();
  }

  function onCompositionStart() {
    if (state.disposed || !state.editing) return;
    state.composing = true;
    clearTimer();
  }

  function onCompositionEnd() {
    if (state.disposed || !state.editing) return;
    state.composing = false;
    markDirty();
    if (state.exitAfterComposition) {
      var reason = state.exitAfterComposition;
      state.exitAfterComposition = null;
      void requestExit(reason);
    }
  }

  function onBeforeInput(event) {
    if (state.disposed || !state.editing || !event) return;
    if (state.composing || event.isComposing === true) return;
    var type = typeof event.inputType === 'string' ? event.inputType : '';
    if (type === 'insertFromPaste' || type === 'insertFromDrop') {
      // Raw insertion is never allowed: the paste/drop listeners insert the
      // sanitized fragment themselves; this is the safety net when no paste
      // event fired (e.g. a browser path that only emits beforeinput).
      if (typeof event.preventDefault === 'function') event.preventDefault();
      return;
    }
    if (type === 'historyUndo' || type === 'historyRedo') {
      // T7.4 m7: native local undo/redo — let the browser do it and commit after
      // input; remember which one it was for the flush (`onInput` confirms it).
      state.nativeHistory = type === 'historyUndo' ? 'undo' : 'redo';
      return;
    }
    if (type === 'insertParagraph' || type === 'insertLineBreak') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (state.structuralPromise) {
        state.pendingEnter = type === 'insertLineBreak';
        return;
      }
      if (type === 'insertLineBreak') insertLineBreak();
      else performEnter(false);
    }
  }

  function onPaste(event) {
    if (!state.editing || state.disposed) return;
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (state.composing || state.structuralPromise) return;
    var cd = event ? event.clipboardData || (event.nativeEvent && event.nativeEvent.clipboardData) : null;
    var html = '';
    var text = '';
    try {
      if (cd && typeof cd.getData === 'function') {
        html = cd.getData('text/html') || '';
        text = cd.getData('text/plain') || '';
      }
    } catch {
      html = '';
      text = '';
    }
    if (!html && !text) return;
    insertFromClipboard(html, text, null);
  }

  function onDrop(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    if (!state.editing || state.disposed || !state.activeEl) return;
    if (state.composing || state.structuralPromise) return;
    var dt = event ? event.dataTransfer || (event.nativeEvent && event.nativeEvent.dataTransfer) : null;
    var files = dt && dt.files && typeof dt.files.length === 'number' ? dt.files.length : 0;
    if (files > 0) {
      notify('info', tr('textPasteDropped'));
      return;
    }
    var html = '';
    var text = '';
    try {
      if (dt && typeof dt.getData === 'function') {
        html = dt.getData('text/html') || '';
        text = dt.getData('text/plain') || '';
      }
    } catch {
      html = '';
      text = '';
    }
    if (!html && !text) return;
    var wanted = null;
    if (typeof event.clientX === 'number' && typeof event.clientY === 'number') {
      try {
        var doc = state.activeEl.ownerDocument;
        if (typeof doc.caretRangeFromPoint === 'function') {
          var caret = doc.caretRangeFromPoint(event.clientX, event.clientY);
          if (caret && prsCtRangeInside(caret, state.activeEl)) wanted = caret;
        }
      } catch {
        wanted = null;
      }
    }
    insertFromClipboard(html, text, wanted);
  }

  function onFocusOut(event) {
    if (state.disposed || !state.editing || !state.activeEl || !event) return;
    var target = event.target;
    if (target && target !== state.activeEl && !isInside(target, state.activeEl)) return;
    var related = event.relatedTarget || null;
    if (related && isInside(related, state.activeEl)) return;
    /*
     * Defer one tick: our own focus moves (split → new li, removal → neighbour)
     * change state.activeEl synchronously before the focusout is delivered, so
     * `isFocusInsideActive()` is the only reliable test. A real blur (click
     * outside the canvas, focus moves to another control, body) leaves no
     * focus inside the active element and ends the session.
     */
    setTimeout(function () {
      if (state.disposed || !state.editing) return;
      if (isFocusInsideActive()) return;
      void requestExit('blur');
    }, 0);
  }

  /* ---------------------------------------------------------------- wire -- */

  listen('dblclick', onDblClick, false);
  listen('pointerdown', onPointerDown, true);
  listen('keydown', onKeyDown, true);
  listen('input', onInput, false);
  listen('beforeinput', onBeforeInput, false);
  listen('paste', onPaste, false);
  listen('drop', onDrop, false);
  listen('compositionstart', onCompositionStart, false);
  listen('compositionupdate', function () {}, false);
  listen('compositionend', onCompositionEnd, false);
  listen('focusout', onFocusOut, false);
  ensureLive();

  /**
   * Disposer: T4.1 calls it on html/slideId/readOnly/busy change and unmount.
   * If an edit session is still active (e.g. busy arrived mid-typing), cancel
   * the timer, roll the DOM back to the saved state, leave editing, release the
   * preview hold and (for busy/readOnly) show the busy message.
   */
  function dispose() {
    if (state.disposed) return;
    state.disposed = true;
    clearTimer();
    var wasEditing = state.editing;
    if (wasEditing) {
      var st = snapshot();
      var wasBusy = st.busy === true || st.readOnly === true;
      restoreToSavedDom();
      clearEditingAttrs(state.activeEl, state.attrs);
      state.editing = false;
      state.activeEl = null;
      state.editTag = '';
      state.attrs = null;
      state.originalEl = null;
      state.originalNodes = null;
      state.sourceBaseline = '';
      state.dirty = false;
      state.escapeFailed = false;
      state.exitAfterComposition = null;
      state.pendingEnter = null;
      try {
        if (typeof surface.setEditing === 'function') surface.setEditing(false);
      } catch {
        /* ignore */
      }
      if (wasBusy) notify('error', tr('textEditBusy'));
      var release = state.holdRelease;
      state.holdRelease = null;
      if (typeof release === 'function') {
        try {
          release();
        } catch {
          /* ignore */
        }
      }
    }
    publishDirty();
    if (typeof surface.registerEditingFlush === 'function') {
      try {
        surface.registerEditingFlush(null);
      } catch {
        /* ignore */
      }
    }
    if (liveEl) {
      try {
        if (liveEl.parentNode) liveEl.parentNode.removeChild(liveEl);
      } catch {
        /* ignore */
      }
      liveEl = null;
    }
    for (var i = 0; i < listeners.length; i += 1) {
      var item = listeners[i];
      try {
        slideEl.removeEventListener(item.type, item.handler, item.capture);
      } catch {
        /* keep removing the rest */
      }
    }
    listeners = [];
  }

  return dispose;
}
