/* global React, h, __prsEditorRuntime */
/*
 * CodeEditorPane (T4.1) — React wrapper around `__prsEditorRuntime.mountCodeEditor`
 * (CodeMirror 6, lazily initialized on the first mount = first opening of the
 * «Код» tab).
 *
 * The pane is keyed by slide (`key: '<deckId>:<slideId>'`) so switching slides
 * remounts the editor with a fresh history; switching to another tab only hides
 * it (the page keeps it mounted while the slide stays the same) — CodeMirror is
 * never recreated for a hidden tab.
 *
 * Responsibilities: lazy mount / destroy of the controller; readOnly (busy);
 * diagnostics (save/compile errors + lint issues) as line decorations and an
 * error list (max 5 rows, «ещё N», click → cursor to line); save status; echo
 * of the canonical source with the right history mode; pending reveal from the
 * canvas; cursor → `onCursorElement`.
 *
 * No literal colors here: all classes are styled in PRS_PAGE_CSS (40-page.js)
 * with the DSH alias tokens.
 */

/** Offset of a 1-based line/column pair (column is 1-based, as in core errors). */
function prsEditorOffsetAt(source, line, column) {
  const text = typeof source === 'string' ? source : '';
  const target = Math.max(1, Math.floor(Number(line) || 1));
  let current = 1;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (current === target) break;
    if (text.charCodeAt(i) === 10) {
      current += 1;
      start = i + 1;
    }
  }
  if (current < target) return text.length;
  const col = Math.max(1, Math.floor(Number(column) || 1));
  return Math.min(text.length, start + col - 1);
}

/**
 * Diagnostics for `setDiagnostics`: positioned save/compile errors take
 * priority; otherwise lint issues with an addressable `elementId` become line
 * decorations (range → line). Items without a position are skipped.
 */
function prsEditorDiagnostics(error, lint, elements, editables) {
  const out = [];
  if (error) {
    const list = error.details && Array.isArray(error.details.errors) ? error.details.errors : null;
    if (list && list.length > 0) {
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i];
        if (!item || typeof item !== 'object') continue;
        const line = typeof item.line === 'number' && Number.isFinite(item.line) ? item.line : null;
        const start = typeof item.start === 'number' && Number.isFinite(item.start) ? item.start : null;
        if (line === null && start === null) continue;
        const severity = item.severity === 'warn' ? 'warn' : 'error';
        out.push({
          line: line === null ? undefined : line,
          start: start === null ? undefined : start,
          end: typeof item.end === 'number' && Number.isFinite(item.end) ? item.end : undefined,
          severity: severity,
          message: (item.code ? String(item.code) + ': ' : '') + String(item.message || ''),
        });
      }
    } else if (typeof error.line === 'number' && Number.isFinite(error.line)) {
      out.push({ line: error.line, severity: 'error', message: prsErrorText(error) });
    }
    if (out.length > 0) return out;
  }
  const issues = lint && Array.isArray(lint.issues) ? lint.issues : [];
  if (issues.length === 0) return out;
  const byId = Object.create(null);
  const els = Array.isArray(elements) ? elements : [];
  for (let i = 0; i < els.length; i += 1) {
    const el = els[i];
    if (el && typeof el.id === 'string' && el.id && el.sourceRange) byId[el.id] = el.sourceRange;
  }
  const eds = Array.isArray(editables) ? editables : [];
  for (let i = 0; i < eds.length; i += 1) {
    const el = eds[i];
    if (el && typeof el.id === 'string' && el.id && el.sourceRange && !byId[el.id]) byId[el.id] = el.sourceRange;
  }
  for (let i = 0; i < issues.length; i += 1) {
    const issue = issues[i];
    if (!issue || typeof issue !== 'object') continue;
    const range = issue.elementId ? byId[issue.elementId] : null;
    if (!range) continue;
    out.push({
      start: range.start,
      end: range.end,
      severity: issue.severity === 'error' ? 'error' : 'warn',
      message: (issue.rule ? String(issue.rule) + ': ' : '') + String(issue.message || ''),
    });
  }
  return out;
}

/** Error rows for the visible list: positioned validation/compile errors or the core error itself. */
function prsEditorErrorRows(error) {
  if (!error) return [];
  const list = error.details && Array.isArray(error.details.errors) ? error.details.errors : null;
  if (list && list.length > 0) {
    const rows = [];
    for (let i = 0; i < list.length; i += 1) {
      const item = list[i];
      if (!item || typeof item !== 'object') continue;
      rows.push({
        code: item.code ? String(item.code) : error.code ? String(error.code) : 'E019',
        message: String(item.message || ''),
        line: typeof item.line === 'number' ? item.line : null,
        column: typeof item.column === 'number' ? item.column : null,
      });
    }
    if (rows.length > 0) return rows;
  }
  return [
    {
      code: error.code ? String(error.code) : 'E410',
      message: String(error.message || ''),
      line: typeof error.line === 'number' ? error.line : null,
      column: typeof error.column === 'number' ? error.column : null,
    },
  ];
}

const PRS_EDITOR_ERROR_LIMIT = 5;

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- rendered by 40-page.js in the shared factory scope
function CodeEditorPane(props) {
  const p = props || {};
  const t = typeof p.t === 'function' ? p.t : function (key) { return key; };
  const source = typeof p.source === 'string' ? p.source : '';
  const readOnly = p.readOnly === true;
  /* T5.2: the page may explain WHY the editor is read-only (agent busy vs a version operation). */
  const readOnlyKey = typeof p.readOnlyKey === 'string' && p.readOnlyKey !== '' ? p.readOnlyKey : 'editorReadOnly';
  const pending = p.pending === true;
  const dirty = p.dirty === true;
  const status = typeof p.status === 'string' ? p.status : 'idle';
  const error = p.error || null;
  const lint = p.lint || null;
  const elements = Array.isArray(p.elements) ? p.elements : [];
  const editables = Array.isArray(p.editables) ? p.editables : [];
  const applySeq = typeof p.applySeq === 'number' ? p.applySeq : 0;
  const reveal = p.reveal || null;

  const hostRef = React.useRef(null);
  const controllerRef = React.useRef(null);
  const appliedSeqRef = React.useRef(applySeq);
  /*
   * T4.1b B1: 0 means "nothing has been revealed yet". The pane is mounted
   * lazily in the same render that sets the first pending reveal (the first
   * canvas click opens «Код» and sets reveal.seq = 1), so the mount `.then`
   * must apply `latest.reveal` regardless of its seq — a controller that just
   * appeared has never revealed anything. Initialising this ref from
   * `reveal.seq` made the first click a no-op (cursor stayed at offset 0);
   * only a second click or an already-open «Код» tab worked.
   */
  const lastRevealRef = React.useRef(0);
  const propsRef = React.useRef(p);
  propsRef.current = p;

  const [mounted, setMounted] = React.useState(false);
  const [mountError, setMountError] = React.useState(null);

  /* Lazy mount once per slide (the component is keyed by deckId:slideId). */
  React.useEffect(
    function () {
      let cancelled = false;
      const host = hostRef.current;
      if (!host) return undefined;
      const runtime = typeof __prsEditorRuntime !== 'undefined' ? __prsEditorRuntime : null;
      if (!runtime || typeof runtime.mountCodeEditor !== 'function') {
        setMountError('no-runtime');
        return undefined;
      }
      const first = propsRef.current;
      let promise;
      try {
        promise = Promise.resolve(
          runtime.mountCodeEditor(host, {
            doc: typeof first.source === 'string' ? first.source : '',
            readOnly: first.readOnly === true,
            label: prsText(first.t, 'editorAria', 'Slide source'),
            elements: Array.isArray(first.elements) ? first.elements : [],
            editables: Array.isArray(first.editables) ? first.editables : [],
            onChange: function (doc) {
              const latest = propsRef.current;
              if (latest && typeof latest.onChange === 'function') latest.onChange(doc);
            },
            onSave: function () {
              const latest = propsRef.current;
              if (latest && typeof latest.onSave === 'function') return latest.onSave();
              return undefined;
            },
            onCursorElement: function (id) {
              const latest = propsRef.current;
              if (latest && typeof latest.onCursorElement === 'function') latest.onCursorElement(id);
            },
          }),
        );
      } catch (mountFailure) {
        setMountError(prsErrorMessage(mountFailure) || t('editorMountFailed'));
        return undefined;
      }
      promise
        .then(function (controller) {
          if (cancelled || !controller) {
            if (controller && typeof controller.destroy === 'function') {
              try {
                controller.destroy();
              } catch {
                /* already gone */
              }
            }
            return;
          }
          controllerRef.current = controller;
          const latest = propsRef.current;
          try {
            if (typeof controller.setElements === 'function') {
              controller.setElements(Array.isArray(latest.elements) ? latest.elements : [], Array.isArray(latest.editables) ? latest.editables : []);
            }
            controller.setReadOnly(latest.readOnly === true);
            controller.setDiagnostics(prsEditorDiagnostics(latest.error, latest.lint, latest.elements, latest.editables));
            if (typeof latest.source === 'string' && controller.getDoc() !== latest.source) {
              controller.setDoc(latest.source, { addToHistory: false });
            }
            appliedSeqRef.current = typeof latest.applySeq === 'number' ? latest.applySeq : 0;
            /*
             * T4.1b B1: the `[reveal]` effect already ran while the controller
             * was still null (mountCodeEditor is async), so the freshly mounted
             * controller applies the latest pending reveal here, like
             * setElements/setReadOnly/setDiagnostics above. Later reveals go
             * through the `[reveal]` effect below.
             */
            if (latest.reveal) {
              lastRevealRef.current = latest.reveal.seq;
              controller.revealRange(latest.reveal.start, latest.reveal.end);
            }
          } catch {
            /* controller calls after mount are best-effort */
          }
          setMounted(true);
        })
        .catch(function (mountFailure) {
          if (!cancelled) setMountError(prsErrorMessage(mountFailure) || t('editorMountFailed'));
        });
      return function () {
        cancelled = true;
        const controller = controllerRef.current;
        controllerRef.current = null;
        if (controller && typeof controller.destroy === 'function') {
          try {
            controller.destroy();
          } catch {
            /* already gone */
          }
        }
      };
    },
    [],
  );

  /* busy → readOnly (EditorState.readOnly + EditorView.editable via a Compartment). */
  React.useEffect(
    function () {
      const controller = controllerRef.current;
      if (!controller) return;
      try {
        controller.setReadOnly(readOnly);
      } catch {
        /* best-effort */
      }
    },
    [readOnly],
  );

  /* Elements/editables of the current preview: cursor → focusedId mapping. */
  React.useEffect(
    function () {
      const controller = controllerRef.current;
      if (!controller) return;
      try {
        controller.setElements(elements, editables);
      } catch {
        /* best-effort */
      }
    },
    [elements, editables],
  );

  /* Canonical source pushed by the workbench: echo (addToHistory:false) or an
   * external/canvas edit entering the editor history (addToHistory:true). */
  React.useEffect(
    function () {
      const controller = controllerRef.current;
      if (!controller) return;
      if (applySeq === appliedSeqRef.current) return;
      appliedSeqRef.current = applySeq;
      const latest = propsRef.current;
      try {
        if (typeof latest.source === 'string' && controller.getDoc() !== latest.source) {
          controller.setDoc(latest.source, { addToHistory: latest.applyHistory === true });
        }
      } catch {
        /* best-effort */
      }
    },
    [applySeq],
  );

  /* Diagnostics: positioned save/compile errors or lint issues per element. */
  React.useEffect(
    function () {
      const controller = controllerRef.current;
      if (!controller) return;
      try {
        controller.setDiagnostics(prsEditorDiagnostics(error, lint, elements, editables));
      } catch {
        /* best-effort */
      }
    },
    [error, lint, elements, editables],
  );

  /* Pending reveal from a canvas click / focusSource(elementId). */
  React.useEffect(
    function () {
      const controller = controllerRef.current;
      if (!controller || !reveal) return;
      if (reveal.seq === lastRevealRef.current) return;
      lastRevealRef.current = reveal.seq;
      try {
        controller.revealRange(reveal.start, reveal.end);
      } catch {
        /* best-effort */
      }
    },
    [reveal],
  );

  function revealErrorRow(row) {
    const controller = controllerRef.current;
    if (!controller) return;
    try {
      if (row && typeof row.line === 'number') {
        const from = prsEditorOffsetAt(source, row.line, row.column);
        controller.revealRange(from, from);
      } else {
        controller.focus();
      }
    } catch {
      /* best-effort */
    }
  }

  const errorRows = prsEditorErrorRows(error);
  const shownRows = errorRows.slice(0, PRS_EDITOR_ERROR_LIMIT);
  const moreRows = Math.max(0, errorRows.length - PRS_EDITOR_ERROR_LIMIT);

  let statusText;
  if (readOnly) statusText = readOnlyKey === 'editorReadOnly' ? t('editorReadOnly') : t(readOnlyKey);
  else if (pending || status === 'saving') statusText = t('editorSaving');
  else if (status === 'error') statusText = t('editorError');
  else if (status === 'conflict') statusText = t('editorUnsaved') + ' — ' + t('editorConflict');
  else if (dirty || status === 'unsaved') statusText = t('editorUnsaved');
  else if (status === 'loading') statusText = t('editorLoading');
  else if (status === 'saved' || mounted) statusText = t('editorSaved');
  else statusText = t('editorLoading');

  let mountText = null;
  if (mountError) mountText = mountError === 'no-runtime' ? t('editorNoRuntime') : t('editorMountError', mountError);

  return h(
    'section',
    {
      className: 'prs-slide-editor prs-editor-pane',
      'aria-label': t('editorPaneAria'),
      'data-readonly': readOnly ? 'true' : undefined,
      'data-editor-status': status,
    },
    h(
      'div',
      { className: 'prs-editor-status', role: 'status', 'aria-live': 'polite' },
      h('span', { className: 'prs-editor-status-text' }, statusText),
      mounted ? h('span', { className: 'prs-editor-status-hint' }, t('editorHint')) : null,
    ),
    !mounted && !mountError ? h('div', { className: 'prs-editor-loading', role: 'status', 'aria-live': 'polite' }, t('editorLoading')) : null,
    h('div', {
      className: 'prs-editor-host',
      ref: hostRef,
      'aria-busy': !mounted && !mountError ? 'true' : undefined,
      'aria-label': t('editorAria'),
    }),
    mountText ? h('div', { className: 'prs-editor-mount-error', role: 'alert' }, mountText) : null,
    shownRows.length > 0
      ? h(
          'div',
          { className: 'prs-editor-errors', role: 'alert' },
          shownRows.map(function (row, index) {
            const pos = typeof row.line === 'number' ? t('editorAt', row.line, typeof row.column === 'number' ? row.column : 1) : '';
            const label = (row.code ? row.code + ' · ' : '') + row.message + (pos ? ' — ' + pos : '');
            return h(
              'button',
              {
                key: 'prs-editor-error-' + index,
                type: 'button',
                className: 'prs-editor-error-row',
                title: label,
                onClick: function () {
                  revealErrorRow(row);
                },
              },
              row.code ? h('span', { className: 'prs-editor-error-code' }, row.code) : null,
              row.code ? ' ' : null,
              h('span', { className: 'prs-editor-error-msg' }, row.message),
              pos ? h('span', { className: 'prs-editor-error-pos' }, ' — ' + pos) : null,
            );
          }),
          moreRows > 0 ? h('div', { className: 'prs-editor-more' }, t('editorMore', moreRows)) : null,
        )
      : null,
  );
}
