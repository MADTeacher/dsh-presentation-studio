/*
 * CodeMirror 6 controller of the Presentation Studio code editor (T4.1).
 *
 * This module is imported DYNAMICALLY by `index.js` inside `mountCodeEditor()`
 * (esbuild inlines it into the same IIFE without `splitting`, but its top-level
 * CodeMirror initialisation runs only on the first `mount()`, i.e. when the
 * «Код» tab is opened for the first time).
 *
 * Controller contract (see src/client/README.md):
 *   getDoc(), setDoc(source, {addToHistory?, resetHistory?}),
 *   revealRange(start, end), setReadOnly(busy), setDiagnostics(items),
 *   setElements(elements, editables), getSelection(), focus(), destroy().
 */
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, isolateHistory } from '@codemirror/commands';
import { highlightSelectionMatches, search, searchKeymap } from '@codemirror/search';
import { indentOnInput } from '@codemirror/language';
import { html } from '@codemirror/lang-html';
import { cssLanguage } from '@codemirror/lang-css';
import { javascriptLanguage } from '@codemirror/lang-javascript';

import { prsDiagnosticsField, setDiagnosticsEffect } from './diagnostics.js';
import { computeDocChange, findElementAt } from './pure.js';
import { prsHighlight, prsTheme } from './theme.js';

function asNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asString(value) {
  return typeof value === 'string' ? value : value == null ? '' : String(value);
}

/**
 * Creates a mounted editor inside `hostEl` (after the lazy import resolved).
 * `hostEl` is only appended to with our own root element; `destroy()` removes
 * exactly that element and the view.
 */
export function createEditorController(hostEl, options) {
  if (!hostEl || typeof hostEl.appendChild !== 'function') {
    throw new Error('mountCodeEditor: host element is required');
  }
  const opts = options || {};
  const ctx = {
    elements: Array.isArray(opts.elements) ? opts.elements : [],
    editables: Array.isArray(opts.editables) ? opts.editables : [],
    onChange: typeof opts.onChange === 'function' ? opts.onChange : null,
    onCursorElement: typeof opts.onCursorElement === 'function' ? opts.onCursorElement : null,
    onSave: typeof opts.onSave === 'function' ? opts.onSave : null,
  };
  const label = typeof opts.label === 'string' && opts.label ? opts.label : 'Slide source';
  let readOnlyValue = opts.readOnly === true;
  let suppressChange = false;
  let lastDiagnostics = [];
  let lastCursorId;
  let destroyed = false;

  const root = document.createElement('div');
  root.className = 'prs-cm-root';
  root.setAttribute('data-prs-editor', 'true');
  hostEl.appendChild(root);

  const readOnlyCompartment = new Compartment();

  function readOnlyExtension(value) {
    return readOnlyCompartment.of([EditorState.readOnly.of(value === true), EditorView.editable.of(value !== true)]);
  }

  function saveBinding() {
    return {
      key: 'Mod-s',
      preventDefault: true,
      run() {
        if (ctx.onSave) {
          try {
            const result = ctx.onSave();
            if (result && typeof result.catch === 'function') result.catch(function () {});
          } catch {
            /* onSave must never break the editor */
          }
        }
        return true;
      },
    };
  }

  const updateListener = EditorView.updateListener.of(function (update) {
    if (update.docChanged && !suppressChange && ctx.onChange) {
      try {
        ctx.onChange(update.state.doc.toString());
      } catch {
        /* a page callback must never break the editor */
      }
    }
    if (update.docChanged || update.selectionSet) emitCursor(update.state);
  });

  function buildExtensions() {
    return [
      html({
        nestedLanguages: [
          { tag: 'style', parser: cssLanguage.parser },
          { tag: 'script', parser: javascriptLanguage.parser },
        ],
        nestedAttributes: [{ name: 'style', parser: cssLanguage.parser.configure({ top: 'Styles' }) }],
      }),
      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, saveBinding()]),
      search({ top: true }),
      highlightSelectionMatches(),
      indentOnInput(),
      EditorView.lineWrapping,
      lineNumbers(),
      highlightActiveLine(),
      highlightActiveLineGutter(),
      drawSelection(),
      EditorState.tabSize.of(2),
      readOnlyExtension(readOnlyValue),
      prsTheme,
      prsHighlight,
      prsDiagnosticsField,
      updateListener,
      EditorView.contentAttributes.of({ 'aria-label': label, 'aria-multiline': 'true', spellcheck: 'false' }),
    ];
  }

  function createState(doc) {
    return EditorState.create({ doc: doc, extensions: buildExtensions() });
  }

  function computeCursorId(state) {
    try {
      const main = state.selection && state.selection.main ? state.selection.main : null;
      if (!main) return null;
      return findElementAt(main.from, ctx.elements, ctx.editables);
    } catch {
      return null;
    }
  }

  /** Emits `onCursorElement(id|null)` when the cursor element changed; the very first `null` is not emitted to keep a lint focus. */
  function emitCursor(state) {
    const next = computeCursorId(state);
    if (lastCursorId === next) return;
    if (lastCursorId === undefined && next === null) {
      lastCursorId = null;
      return;
    }
    lastCursorId = next;
    if (ctx.onCursorElement) {
      try {
        ctx.onCursorElement(next);
      } catch {
        /* a page callback must never break the editor */
      }
    }
  }

  let view = new EditorView({ state: createState(asString(opts.doc)), parent: root });

  function getDoc() {
    return view.state.doc.toString();
  }

  function setDoc(source, setOptions) {
    if (destroyed) return;
    const next = asString(source);
    const o = setOptions || {};
    if (o.resetHistory === true) {
      suppressChange = true;
      try {
        view.setState(createState(next));
      } finally {
        suppressChange = false;
      }
      if (lastDiagnostics.length > 0) {
        view.dispatch({ effects: setDiagnosticsEffect.of(lastDiagnostics) });
      }
      lastCursorId = undefined;
      emitCursor(view.state);
      return;
    }
    const old = view.state.doc.toString();
    const change = computeDocChange(old, next);
    if (!change) return;
    const annotations = [];
    if (o.addToHistory === true) {
      annotations.push(Transaction.addToHistory.of(true), isolateHistory.of('full'));
    } else {
      annotations.push(Transaction.addToHistory.of(false));
    }
    suppressChange = true;
    try {
      view.dispatch({
        changes: { from: change.from, to: change.to, insert: change.insert },
        annotations: annotations,
      });
    } finally {
      suppressChange = false;
    }
  }

  function revealRange(start, end) {
    if (destroyed) return;
    const length = view.state.doc.length;
    const anchor = Math.max(0, Math.min(length, Math.floor(asNumber(start, 0))));
    const head = Math.max(anchor, Math.min(length, Math.floor(asNumber(end, anchor))));
    view.dispatch({
      selection: { anchor: anchor, head: head },
      effects: EditorView.scrollIntoView(anchor, { y: 'center' }),
    });
    view.focus();
  }

  function setReadOnly(busy) {
    if (destroyed) return;
    readOnlyValue = busy === true;
    view.dispatch({ effects: readOnlyCompartment.reconfigure([EditorState.readOnly.of(readOnlyValue), EditorView.editable.of(!readOnlyValue)]) });
  }

  function setDiagnostics(items) {
    if (destroyed) return;
    lastDiagnostics = Array.isArray(items) ? items.slice() : [];
    view.dispatch({ effects: setDiagnosticsEffect.of(lastDiagnostics) });
  }

  function setElements(elements, editables) {
    if (destroyed) return;
    ctx.elements = Array.isArray(elements) ? elements : [];
    ctx.editables = Array.isArray(editables) ? editables : [];
    emitCursor(view.state);
  }

  function getSelection() {
    const main = view.state.selection && view.state.selection.main ? view.state.selection.main : null;
    return main ? { from: main.from, to: main.to, anchor: main.anchor, head: main.head } : { from: 0, to: 0, anchor: 0, head: 0 };
  }

  function focus() {
    if (!destroyed) view.focus();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    try {
      view.destroy();
    } catch {
      /* the view may already be gone */
    }
    try {
      if (root.parentNode) root.parentNode.removeChild(root);
    } catch {
      /* host may already be detached */
    }
  }

  return {
    getDoc: getDoc,
    setDoc: setDoc,
    revealRange: revealRange,
    setReadOnly: setReadOnly,
    setDiagnostics: setDiagnostics,
    setElements: setElements,
    getSelection: getSelection,
    focus: focus,
    destroy: destroy,
  };
}
