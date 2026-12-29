/* global window, React, h */
/*
 * "Presentations" page for the DSH `conversation.view` slot (id `presentations`):
 * a tab in the conversation header next to Chat and Trajectory. The native
 * conversation shell keeps its composer at the bottom of the panel.
 *
 * Layout: header, selection/action toolbar, notices, then three independently
 * scrolling columns — decks (left), canvas + slide header (center), inspector
 * with the slide grid and the lint panel (right).
 *
 * Data flow: every host operation goes through `prsExecuteCommand` from
 * 20-transport.js; submitting a selection belongs to the T2.4 bridge. The page
 * is read-only while the agent is busy (`busy = useSessionStatus.running ||
 * hostState.busy[sessionId]`); lint, opening and rendering stay available.
 *
 * T4.1: the inspector has two tabs — «Слайды» (thumbnail grid) and «Код»
 * (CodeEditorPane + the lint panel below it). The page owns the canvas slide
 * object and the toolbar; `useSlideWorkbench` (35-workbench.js) owns the
 * editable source/hash/elements/lint state, all four live-editing commands,
 * the save debounce/queue, external polling and conflicts. T4.7a (rev-ux4):
 * a single canvas click only selects (it never opens «Код» — B1); «Код» opens
 * on an explicit action («Показать в коде», Enter on the selection) or a
 * feature's `surface.focusSource(id)` (dblclick fallback on non-editable
 * elements). The inspector has the same width in both tabs, so switching tabs
 * never rescales the canvas. The page owns navigation guards (flush + confirm
 * before losing edits — M2), the E409 keep-mine overwrite (`baseHash=actual` —
 * M3), the visible status (M10), layout hints (M9), roving tabs and the
 * canvas ↔ page surface bridge (`flushEditing`, editing/dirty flags).
 *
 * T2.4 seam: the selection bridge is called unconditionally at the top of the
 * component (fixed hook position, before any render branch):
 *
 *   const bridge = (prsExtensions.bridge ?? useDefaultSelectionBridge)({
 *     ctx, sessionId, deckId, slideId, busy, hostState, setNotice, t,
 *   });
 *
 * It returns { selected, highlighted, onPick, sendSelection, sending }.
 * Highlights arrive through `hostState.highlights[deckId]` inside the bridge
 * (T2.4), not here.
 *
 * Wave-2 seam: `(prsExtensions.historyHook || useDefaultCanvasHistory)({workbench,
 * busy, t, setNotice})` is called unconditionally once per render; Undo/Redo
 * buttons are always drawn (disabled without a real hook).
 */

/* Selector for the current session: the one retained by the main (conversation)
 * view, fallback to the most recent row. `main` slot gets no Session object. */
function prsSelectSession(state) {
  if (!state || typeof state !== 'object') return null;
  const byId = state.byId && typeof state.byId === 'object' ? state.byId : null;
  if (byId) {
    const keys = Object.keys(byId);
    for (let i = 0; i < keys.length; i += 1) {
      const record = byId[keys[i]];
      if (!record || typeof record !== 'object') continue;
      const retained = record.retainedBy && typeof record.retainedBy === 'object' ? record.retainedBy.mainView : 0;
      if ((retained || 0) > 0) return record.id ? String(record.id) : keys[i];
    }
  }
  const ids = Array.isArray(state.ids) ? state.ids : [];
  return ids.length > 0 ? ids[ids.length - 1] : null;
}

/*
 * Resume place per session. `conversation.view` renders only the active tab,
 * so switching to Chat unmounts the page. Remember which deck/slide was open
 * (in this client plugin instance) and restore it when the tab mounts again.
 */
const prsResumePlaces = Object.create(null);

function prsPlaceOf(sessionId) {
  if (!sessionId) return null;
  const place = prsResumePlaces[sessionId];
  return place && typeof place === 'object' ? place : null;
}

function prsRememberPlace(sessionId, deckId, slideId) {
  if (!sessionId || !deckId) return;
  prsResumePlaces[sessionId] = {
    deckId: typeof deckId === 'string' ? deckId : '',
    slideId: typeof slideId === 'string' && slideId ? slideId : '',
  };
}

/* `useSessionStatus` selector: accepts Map-like `.get(id)` or a plain object. */
function prsSelectRunning(statusState, sessionId) {
  if (!sessionId || !statusState) return undefined;
  let row = null;
  if (typeof statusState.get === 'function') row = statusState.get(sessionId);
  else if (typeof statusState === 'object') row = statusState[sessionId];
  if (!row) return undefined;
  return row.running === true;
}

/* Recompute per-slide lint counters from `DeckView.issues` (after lint_run). */
function prsCountIssues(issues) {
  const bySlide = Object.create(null);
  let errors = 0;
  let warnings = 0;
  const list = Array.isArray(issues) ? issues : [];
  for (let i = 0; i < list.length; i += 1) {
    const issue = list[i];
    if (!issue) continue;
    const slideId = typeof issue.slideId === 'string' ? issue.slideId : '';
    const isError = issue.severity === 'error';
    const entry = bySlide[slideId] || (bySlide[slideId] = { errors: 0, warnings: 0 });
    if (isError) {
      entry.errors += 1;
      errors += 1;
    } else {
      entry.warnings += 1;
      warnings += 1;
    }
  }
  return { bySlide: bySlide, summary: { errors: errors, warnings: warnings } };
}

/* Stable identity for a lint row (deck.issues index included for duplicates). */
function prsIssueKey(issue, index) {
  return (
    String(issue && issue.slideId != null ? issue.slideId : '') +
    '|' +
    String(issue && issue.rule != null ? issue.rule : '') +
    '|' +
    String(issue && issue.elementId != null ? issue.elementId : '') +
    '|' +
    String(index)
  );
}

const PRS_MAX_CHIPS = 6;
const EMPTY_ISSUES = [];
const EMPTY_SLIDES = [];

/*
 * Light-DOM styles for the page chrome. ALL selectors are scoped under
 * `.prs-` classes; colors come only from DSH alias tokens; no literal colors
 * and no font families here (the host font is inherited; Shadow DOM overlay
 * colors live in 30-shadow-canvas.js).
 */
const PRS_PAGE_CSS = `
.prs-root { position: relative; flex: 1 1 auto; width: 100%; height: 100%; display: flex; flex-direction: column; min-height: 0; min-width: 0; overflow: hidden; box-sizing: border-box; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: inherit; font-size: 13px; line-height: 1.4; }
.prs-root *, .prs-root *::before, .prs-root *::after { box-sizing: border-box; }
.prs-header { flex: 0 0 auto; display: flex; align-items: center; gap: 10px; height: 48px; min-width: 0; padding: 0 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.prs-title { font-size: 14px; font-weight: 600; white-space: nowrap; }
.prs-current-deck { display: inline-flex; align-items: baseline; gap: 6px; min-width: 0; overflow: hidden; white-space: nowrap; }
.prs-current-title { font-weight: 500; overflow: hidden; text-overflow: ellipsis; }
.prs-current-id { font-size: 11px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; }
.prs-muted { color: var(--dsw-alias-label-secondary); }
.prs-spacer { flex: 1 1 auto; }
.prs-session { font-size: 11px; color: var(--dsw-alias-label-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.prs-status-dot { flex: 0 0 auto; width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-success-primary); }
.prs-status-busy { background: var(--dsw-alias-state-warn-primary); }
.prs-banner { flex: 0 0 auto; padding: 8px 14px; font-size: 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.prs-toolbar { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 8px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.prs-toolbar-group { display: flex; align-items: center; gap: 8px; min-width: 0; }
.prs-toolbar-selection { flex: 1 1 320px; gap: 10px; }
.prs-toolbar-actions { flex: 0 0 auto; flex-wrap: wrap; justify-content: flex-end; }
.prs-selection-info { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.prs-selection-line { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; min-width: 0; }
.prs-selection-count { font-weight: 500; white-space: nowrap; }
.prs-chips { display: inline-flex; flex-wrap: wrap; gap: 4px; min-width: 0; }
.prs-chip { display: inline-block; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 6px; font-size: 11px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.prs-chip-more { flex: 0 0 auto; }
.prs-hint { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-toolbar-caption { font-size: 11px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.prs-btn { font: inherit; font-size: 12px; line-height: 1.3; padding: 6px 10px; white-space: nowrap; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); cursor: pointer; }
.prs-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-overlay); }
.prs-btn:disabled { opacity: 0.55; cursor: default; }
.prs-btn-primary { border-color: var(--dsw-alias-brand-primary); font-weight: 600; }
.prs-btn-danger { border-color: var(--dsw-alias-state-error-primary); color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); }
.prs-btn-danger:hover:not(:disabled) { background: var(--dsw-alias-bg-overlay); }
.prs-btn-small { padding: 3px 8px; font-size: 11px; }
.prs-btn:focus-visible, .prs-deck:focus-visible, .prs-thumb:focus-visible, .prs-lint-row:focus-visible, .prs-link:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.prs-link { font-size: 12px; color: var(--dsw-alias-brand-primary); text-decoration: underline; }
.prs-notices { flex: 0 0 auto; display: flex; flex-direction: column; }
.prs-notice { display: flex; align-items: center; gap: 8px; padding: 6px 14px; font-size: 12px; border-bottom: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.prs-notice-info { border-left: 3px solid var(--dsw-alias-state-success-primary); }
.prs-notice-warn { border-left: 3px solid var(--dsw-alias-state-warn-primary); color: var(--dsw-alias-label-secondary); }
.prs-notice-error { border-left: 3px solid var(--dsw-alias-state-error-primary); }
.prs-notice-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.prs-columns { flex: 1 1 auto; display: flex; min-height: 0; min-width: 0; }
.prs-decks { flex: 0 0 264px; min-width: 220px; max-width: 280px; display: flex; flex-direction: column; gap: 8px; padding: 10px; overflow: auto; border-right: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.prs-panel-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; min-width: 0; }
.prs-panel-title { margin: 0; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--dsw-alias-label-secondary); }
.prs-panel-meta { margin-left: auto; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-deck-list { display: flex; flex-direction: column; gap: 6px; }
.prs-deck { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; width: 100%; padding: 8px 10px; font: inherit; text-align: left; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid transparent; border-radius: 8px; cursor: pointer; }
.prs-deck:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.prs-deck-active { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l2); }
.prs-deck:disabled { opacity: 0.65; cursor: default; }
.prs-deck-title { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.prs-deck-id { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-deck-stats { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-deck-lint { font-size: 11px; }
.prs-lint-bad { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); }
.prs-lint-warn { color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-lint-ok { color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-lint-none { color: var(--dsw-alias-label-secondary); }
.prs-deck-branch, .prs-deck-opening { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-decks-root { margin-top: auto; font-size: 11px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.prs-empty { padding: 8px 2px; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.prs-error-block { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; padding: 8px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); }
.prs-error-text { font-size: 12px; overflow-wrap: anywhere; color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); }
.prs-center { flex: 1 1 auto; min-width: 0; min-height: 0; display: flex; flex-direction: column; background: var(--dsw-alias-bg-base); }
.prs-slide-head { flex: 0 0 auto; display: flex; flex-direction: column; gap: 3px; min-width: 0; min-height: 34px; padding: 6px 14px; border-bottom: 1px solid var(--dsw-alias-border-l1); }
.prs-slide-head-row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; min-width: 0; min-height: 28px; }
.prs-slide-pos { font-size: 11px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.prs-slide-title { min-width: 0; font-size: 13px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.prs-slide-layout { font-size: 11px; color: var(--dsw-alias-label-secondary); white-space: nowrap; padding: 1px 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; }
.prs-slide-head-empty { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-canvas-hints { font-size: 11px; line-height: 1.35; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.prs-save-status { flex: 0 0 auto; font-size: 11px; font-weight: 600; white-space: nowrap; padding: 1px 6px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-secondary); }
.prs-save-status-editing { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-save-status-saving { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-save-status-unsaved { border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); }
.prs-save-status-saved { color: var(--dsw-alias-label-secondary); }
.prs-busy-banner { flex: 0 0 auto; padding: 6px 14px; font-size: 12px; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); border-bottom: 1px solid var(--dsw-alias-state-warn-primary); }
.prs-canvas-wrap { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.prs-canvas { position: relative; flex: 1 1 auto; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; }
.prs-canvas-frame { flex: 0 0 auto; overflow: hidden; border-radius: 2px; background: var(--dsw-alias-bg-layer-1); box-shadow: 0 0 0 1px var(--dsw-alias-border-l1); }
.prs-scale { position: absolute; right: 10px; bottom: 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); pointer-events: none; }
.prs-canvas-msg { flex: 1 1 auto; display: flex; align-items: center; justify-content: center; padding: 24px; font-size: 13px; text-align: center; color: var(--dsw-alias-label-secondary); }
.prs-canvas-error { align-self: center; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; max-width: 560px; margin: 24px; padding: 16px 20px; text-align: center; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); }
.prs-canvas-error-title { font-size: 13px; color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); overflow-wrap: anywhere; }
.prs-canvas-error-msg { font-size: 12px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
/* T4.7a B1: one inspector width in BOTH tabs — a tab switch must never rescale the canvas. */
.prs-inspector { flex: 0 0 340px; min-width: 340px; max-width: 340px; display: flex; flex-direction: column; gap: 14px; padding: 10px; overflow: auto; border-left: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-1); }
.prs-panel { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.prs-thumbs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.prs-thumb-cell { min-width: 0; }
.prs-thumb { display: flex; flex-direction: column; gap: 4px; width: 100%; padding: 4px; font: inherit; text-align: left; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid transparent; border-radius: 6px; cursor: pointer; }
.prs-thumb:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.prs-thumb-active { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
.prs-thumb:disabled { opacity: 0.65; cursor: default; }
.prs-thumb-frame { display: flex; align-items: center; justify-content: center; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); border-radius: 4px; background: var(--dsw-alias-bg-layer-2); }
.prs-thumb-frame img { display: block; width: 100%; height: 100%; object-fit: cover; }
.prs-thumb-missing { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; width: 100%; height: 100%; color: var(--dsw-alias-label-secondary); }
.prs-thumb-missing-num { font-size: 18px; font-weight: 600; }
.prs-thumb-missing-text { font-size: 11px; }
.prs-thumb-meta { display: flex; align-items: center; gap: 4px; min-width: 0; }
.prs-thumb-num { flex: 0 0 auto; font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary); }
.prs-thumb-title { flex: 1 1 auto; min-width: 0; font-size: 11px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.prs-issue-dot { flex: 0 0 auto; width: 6px; height: 6px; border-radius: 50%; }
.prs-dot-ok { background: var(--dsw-alias-state-success-primary); }
.prs-dot-warn { background: var(--dsw-alias-state-warn-primary); }
.prs-dot-error { background: var(--dsw-alias-state-error-primary); }
.prs-lint-counts { display: inline-flex; flex-wrap: wrap; gap: 6px; font-size: 11px; }
.prs-count-error { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); }
.prs-count-warn { color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-count-ok { color: var(--dsw-alias-label-secondary); }
.prs-lint-panel .prs-btn { margin-left: auto; }
.prs-lint-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.prs-lint-row { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; width: 100%; padding: 6px 8px; font: inherit; font-size: 11px; text-align: left; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid transparent; border-radius: 6px; cursor: pointer; }
.prs-lint-row:hover { background: var(--dsw-alias-bg-layer-2); }
.prs-lint-row-active { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-brand-primary); }
.prs-sev { flex: 0 0 auto; padding: 0 6px; font-size: 11px; font-weight: 600; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; }
.prs-sev-error { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 70%, var(--dsw-alias-brand-primary)); }
.prs-sev-warn { color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); }
.prs-lint-rule { font-weight: 600; }
.prs-lint-el, .prs-lint-deck { color: var(--dsw-alias-label-secondary); }
.prs-lint-deck { font-style: italic; }
.prs-lint-msg { flex: 1 1 100%; min-width: 0; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); }
/* T4.1: inspector tabs, the code editor pane, error list, conflict banner. */
.prs-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--dsw-alias-border-l2); padding-bottom: 4px; flex: 0 0 auto; position: sticky; top: -10px; z-index: 6; background: var(--dsw-alias-bg-layer-1); padding-top: 10px; margin-top: -10px; }
.prs-tab { font: inherit; font-size: 12px; padding: 5px 10px; border-radius: 6px 6px 0 0; border: 1px solid transparent; border-bottom: none; background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.prs-tab:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.prs-tab-active { color: var(--dsw-alias-label-primary); font-weight: 600; border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.prs-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.prs-panel[hidden] { display: none; }
/* The prs-inspector-code class only marks the code tab for tests/styles; it deliberately does NOT change the width. */
.prs-code-panel { gap: 8px; flex: 1 1 auto; min-height: 0; }
.prs-code-nav { display: flex; align-items: center; gap: 8px; min-width: 0; }
.prs-code-nav .prs-slide-pos { flex: 1 1 auto; text-align: center; }
.prs-slide-editor { display: flex; flex-direction: column; gap: 8px; min-width: 0; flex: 1 1 auto; min-height: 0; }
.prs-editor-status { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-editor-status-text { font-weight: 600; color: var(--dsw-alias-label-primary); white-space: nowrap; }
.prs-editor-status-hint { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.prs-editor-host { flex: 1 1 auto; min-height: 260px; height: auto; max-height: none; overflow: hidden; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-base); }
.prs-editor-host:focus-within { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.prs-cm-root { height: 100%; min-height: 0; }
.prs-editor-loading { padding: 6px 2px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.prs-editor-mount-error { padding: 8px; font-size: 12px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); overflow-wrap: anywhere; }
.prs-editor-errors { display: flex; flex-direction: column; gap: 4px; }
.prs-editor-error-row { font: inherit; font-size: 11px; line-height: 1.4; text-align: left; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-state-error-primary); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); cursor: pointer; overflow-wrap: anywhere; }
.prs-editor-error-row:hover { background: var(--dsw-alias-bg-overlay); }
.prs-editor-error-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.prs-editor-error-code { font-weight: 600; color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); }
.prs-editor-error-pos { color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.prs-editor-more { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-conflict-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; border-left: 3px solid var(--dsw-alias-state-warn-primary); }
.prs-session-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; border-left: 3px solid var(--dsw-alias-state-warn-primary); }
.prs-conflict-text { flex: 1 1 260px; min-width: 0; overflow-wrap: anywhere; }
.prs-conflict-actions { display: flex; flex-wrap: wrap; gap: 6px; }
/*
 * Inside the conversation view (conversation.view renders under
 * [data-conversation-content]): own the viewport like Trajectory does — reach
 * under the resident composer and keep its measured height free for content.
 * Without a conversation ancestor (SSR / test stand) the base .prs-root
 * stays a plain full-height flex item.
 */
[data-conversation-content] .prs-root { flex: 1 1 0; height: auto; min-height: 0; width: 100%; margin-block: 1px calc(-1 * var(--dsh-composer-height, 152px)); padding-bottom: calc(var(--dsh-composer-height, 152px) + 6px); isolation: isolate; z-index: 1; }
@media (max-width: 1000px) {
  .prs-decks { flex-basis: 200px; min-width: 170px; }
  .prs-inspector { flex: 0 0 280px; min-width: 280px; max-width: 280px; }
  .prs-session { display: none; }
}
`;

/* Default selector hook used only when a standard prop is absent (tests/SSR). */
function prsNoopSelector() {
  return undefined;
}

/*
 * T4.7a — the page ↔ canvas bridge (contract with T4.7b).
 *
 * From the canvas the page needs: `flushEditing()` (Ctrl+S inside a
 * contenteditable and before leaving a slide), `isEditing()`/`setEditing`
 * (M10 status + `workbench.getState().editing` for the undo hook) and
 * `isDirty()`/`setCanvasDirty` (unsaved DOM edit — M2/M10). `surface` is
 * created inside `30-shadow-canvas.js` (T4.7b's file), so the page registers a
 * tiny observer feature FIRST in `prsExtensions.canvasFeatures`: it keeps the
 * current surface, wraps `setEditing`/`setCanvasDirty` to notify the page and
 * exposes the surface to the page for `flushEditing()`. Everything is
 * optional (`typeof ... === 'function'`): with a canvas that does not have
 * these methods yet the page simply has no canvas editing/dirty flags and
 * Ctrl+S falls back to flushing the editor document.
 */
const PRS_PAGE_CANVAS = {
  surface: null,
  editing: false,
  dirty: false,
  onEditing: null,
  onDirty: null,
};

function prsPageCanvasState(editing, dirty) {
  if (typeof editing === 'boolean' && editing !== PRS_PAGE_CANVAS.editing) {
    PRS_PAGE_CANVAS.editing = editing;
    if (typeof PRS_PAGE_CANVAS.onEditing === 'function') {
      try {
        PRS_PAGE_CANVAS.onEditing(editing);
      } catch {
        /* a page listener must never break canvas editing */
      }
    }
  }
  if (typeof dirty === 'boolean' && dirty !== PRS_PAGE_CANVAS.dirty) {
    PRS_PAGE_CANVAS.dirty = dirty;
    if (typeof PRS_PAGE_CANVAS.onDirty === 'function') {
      try {
        PRS_PAGE_CANVAS.onDirty(dirty);
      } catch {
        /* a page listener must never break canvas editing */
      }
    }
  }
}

(function prsRegisterPageCanvasBridge() {
  if (typeof prsExtensions !== 'object' || !prsExtensions || !Array.isArray(prsExtensions.canvasFeatures)) return;
  prsExtensions.canvasFeatures.push({
    id: 'page-canvas-bridge',
    install: function (surface) {
      if (!surface || typeof surface !== 'object') return function () {};
      PRS_PAGE_CANVAS.surface = surface;
      const initialEditing = typeof surface.isEditing === 'function' ? surface.isEditing() === true : false;
      const initialDirty = typeof surface.isDirty === 'function' ? surface.isDirty() === true : false;
      PRS_PAGE_CANVAS.editing = initialEditing;
      PRS_PAGE_CANVAS.dirty = initialDirty;
      if (typeof PRS_PAGE_CANVAS.onEditing === 'function') {
        try {
          PRS_PAGE_CANVAS.onEditing(initialEditing);
        } catch {
          /* best-effort */
        }
      }
      if (typeof PRS_PAGE_CANVAS.onDirty === 'function') {
        try {
          PRS_PAGE_CANVAS.onDirty(initialDirty);
        } catch {
          /* best-effort */
        }
      }
      const origSetEditing = typeof surface.setEditing === 'function' ? surface.setEditing : null;
      if (origSetEditing) {
        surface.setEditing = function (value) {
          const result = origSetEditing.apply(surface, arguments);
          const now = typeof surface.isEditing === 'function' ? surface.isEditing() === true : value === true;
          prsPageCanvasState(now, undefined);
          return result;
        };
      }
      const origSetDirty = typeof surface.setCanvasDirty === 'function' ? surface.setCanvasDirty : null;
      if (origSetDirty) {
        surface.setCanvasDirty = function (value) {
          const result = origSetDirty.apply(surface, arguments);
          const now = typeof surface.isDirty === 'function' ? surface.isDirty() === true : value === true;
          prsPageCanvasState(undefined, now);
          return result;
        };
      }
      return function () {
        if (origSetEditing) surface.setEditing = origSetEditing;
        if (origSetDirty) surface.setCanvasDirty = origSetDirty;
        if (PRS_PAGE_CANVAS.surface === surface) {
          PRS_PAGE_CANVAS.surface = null;
          prsPageCanvasState(false, false);
        }
      };
    },
  });
})();

/** `sourceRange` of an addressable element/editable from a workbench state snapshot. */
function prsElementRange(state, elementId) {
  if (!state || !elementId) return null;
  const lists = [state.elements, state.editables];
  for (let l = 0; l < lists.length; l += 1) {
    const list = Array.isArray(lists[l]) ? lists[l] : [];
    for (let i = 0; i < list.length; i += 1) {
      const el = list[i];
      if (el && el.id === elementId && el.sourceRange) return el.sourceRange;
    }
  }
  return null;
}

/** `true` when the event originated inside the canvas shadow host (or is retargeted to it). */
function prsEventInCanvas(event) {
  if (!event) return false;
  try {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    for (let i = 0; i < path.length; i += 1) {
      const node = path[i];
      if (node && node.classList && typeof node.classList.contains === 'function' && node.classList.contains('prs-shadow-host')) return true;
    }
  } catch {
    /* composedPath may throw on synthetic events */
  }
  const target = event.target;
  return !!(target && target.classList && typeof target.classList.contains === 'function' && target.classList.contains('prs-shadow-host'));
}

/*
 * Build the page component bound to the client plugin context and translator.
 * `t(key, ...args)` is the locale-bound translator created in 90-plugin.js.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by 90-plugin.js in the shared factory scope
function prsMakePage(ctx, t) {
  return function PresentationsPage(props) {
    const p = props || {};
    const useTheme = typeof p.useTheme === 'function' ? p.useTheme : prsNoopSelector;
    const useSessions = typeof p.useSessions === 'function' ? p.useSessions : prsNoopSelector;
    const useSessionStatus = typeof p.useSessionStatus === 'function' ? p.useSessionStatus : prsNoopSelector;

    const colorScheme = useTheme(function (state) {
      return state && state.active ? state.active.colorScheme : undefined;
    });
    /*
     * T4.7a M2: the session id the page works with is deferred behind the
     * unsaved-edits guard. The DSH selector may switch the active session at
     * any time; before dropping dirty editor/canvas state the page flushes,
     * asks for confirmation and (when the user stays) keeps showing the old
     * session with a pending-switch banner.
     */
    /* `conversation.view` entries receive the session they are rendered for;
     * outside it (tests / SSR) fall back to the main-view selection selector. */
    const storeSessionId = useSessions(prsSelectSession);
    const selectedSessionId = typeof p.sessionId === 'string' && p.sessionId ? p.sessionId : storeSessionId;
    const [sessionId, setSessionId] = React.useState(selectedSessionId);
    const running = useSessionStatus(function (statusState) {
      return prsSelectRunning(statusState, sessionId);
    });

    const [decks, setDecks] = React.useState([]);
    const [decksRoot, setDecksRoot] = React.useState('');
    const [decksLoading, setDecksLoading] = React.useState(false);
    const [decksError, setDecksError] = React.useState(null);
    const [deck, setDeck] = React.useState(null);
    const [openingId, setOpeningId] = React.useState(null);
    const [slide, setSlide] = React.useState(null);
    const [selectedSlideId, setSelectedSlideId] = React.useState(null);
    const [slideLoading, setSlideLoading] = React.useState(false);
    const [slideError, setSlideError] = React.useState(null);
    const [pending, setPending] = React.useState(null);
    const [linting, setLinting] = React.useState(false);
    const [notice, setNotice] = React.useState(null);
    /* T5.4 M5: external-change notices have their own slot: they never overwrite the page notice (errors/save status). */
    const [externalNotice, setExternalNotice] = React.useState(null);
    const [noticeFocusSeq, setNoticeFocusSeq] = React.useState(0);
    const [focusedId, setFocusedId] = React.useState(null);
    const [focusedIssueKey, setFocusedIssueKey] = React.useState(null);
    const [brokenThumbs, setBrokenThumbs] = React.useState({});
    /* T4.1: inspector tab («Слайды» / «Код»), lazy code-pane mount flag, pending reveal request from the canvas. */
    const [tab, setTab] = React.useState('slides');
    const [codeMounted, setCodeMounted] = React.useState(false);
    const [reveal, setReveal] = React.useState(null);
    /* T4.7a: canvas editing/dirty flags (surface bridge / T4.7b props), explicit "show in code" target, deferred session switch, navigation-in-flight marker. */
    const [canvasEditing, setCanvasEditing] = React.useState(false);
    const [canvasDirty, setCanvasDirty] = React.useState(false);
    const [sourceTarget, setSourceTarget] = React.useState(null);
    const [pendingSession, setPendingSession] = React.useState(null);
    const [leaving, setLeaving] = React.useState(false);
    /* T5.2: a history/variant command is awaiting its response (local lock before/alongside hostState.gitBusy). */
    const [historyOpPending, setHistoryOpPending] = React.useState(false);
    /* T5.4 MIN-3: which operation holds the local lock (restore/switch/create) for the immediate banner + dot label. */
    const [historyPendingAction, setHistoryPendingAction] = React.useState(null);
    /* T5.5 m11: deck id whose HEAD is detached (reported by the History panel) — the deck card says «не на ветке». */
    const [historyDetachedDeck, setHistoryDetachedDeck] = React.useState(null);

    const aliveRef = React.useRef(true);
    const sessionRef = React.useRef(sessionId);
    const deckRef = React.useRef(null);
    const pendingRef = React.useRef(null);
    const lintingRef = React.useRef(false);
    const decksSeqRef = React.useRef(0);
    const openSeqRef = React.useRef(0);
    const slideSeqRef = React.useRef(0);
    const revealSeqRef = React.useRef(0);
    const tabRef = React.useRef('slides');
    const wbRef = React.useRef(null);
    const canvasApiRef = React.useRef(null);
    const selectedRef = React.useRef([]);
    const sourceTargetRef = React.useRef(null);
    const inputEventRef = React.useRef('');
    const clickSeqRef = React.useRef(0);
    const lastPickRef = React.useRef({ token: -1, id: null, additive: false, at: 0 });
    const pendingSessionRef = React.useRef(null);
    const leavingRef = React.useRef(false);
    const restoreTriedRef = React.useRef(null);
    const currentSlideRef = React.useRef(null);
    const openCodeRef = React.useRef(null);
    const tabFocusRef = React.useRef(false);
    const slidesTabRef = React.useRef(null);
    const codeTabRef = React.useRef(null);
    const historyTabRef = React.useRef(null);
    const lockedRef = React.useRef(false);
    const historyLockedRef = React.useRef(false);
    const noticeRef = React.useRef(null);
    /*
     * T5.2 focus stability: target of an explicit «Показать в коде» reveal. A freshly
     * mounted editor may report `onCursorElement(null)` (cursor at offset 0) before its
     * pending revealRange lands; that transient null must not clear the reveal target.
     * Cleared by the first non-empty cursor element, a slide load or a deck reload.
     */
    const revealTargetRef = React.useRef(null);
    const externalSeenRef = React.useRef({});
    sessionRef.current = sessionId;
    deckRef.current = deck;
    tabRef.current = tab;
    pendingSessionRef.current = pendingSession;

    /* The state poll also carries the open deck/slide ids, so the host returns
     * that slide's canonical-source digest (`slideDigest`). The workbench uses
     * it for external-change detection — no command per poll, no transcript
     * entries and no revision feedback loop. */
    const host = useHostState(true, deck ? deck.id : null, slide ? slide.id : null);
    const hostState = host.state;
    const stateError = host.error;
    const busy = running === true || (sessionId ? !!(hostState && hostState.busy && hostState.busy[sessionId] === true) : false);
    /*
     * T5.2 D8: `locked` = the agent is busy OR a version operation of the open
     * deck is in progress (local `historyOpPending` for an immediate lock while
     * our own command is awaited, or the polled `hostState.gitBusy` of this
     * deck). Everything that `busy` made read-only/disabled uses `locked`; the
     * agent banner stays on `busy` and the git lock has its own banner.
     */
    const gitBusy = hostState && hostState.gitBusy && deck && hostState.gitBusy.deckId === deck.id && typeof hostState.gitBusy.action === 'string' ? hostState.gitBusy : null;
    const historyLocked = historyOpPending === true || gitBusy !== null;
    const locked = busy === true || historyLocked;
    lockedRef.current = locked;
    historyLockedRef.current = historyLocked;

    /*
     * T2.4 seam: always called, once per render, before any branch. The T2.4
     * bridge hook calls React hooks internally, so this position must never
     * become conditional. Default bridge returns empty selection and no-op
     * handlers. `selected` / `highlighted` are arrays of element ids;
     * `highlighted` only covers the current slide (T2.4 compares
     * hostState.highlights[deckId].slideId with slideId).
     */
    const bridge = (prsExtensions.bridge || useDefaultSelectionBridge)({
      ctx: ctx,
      sessionId: sessionId,
      deckId: deck ? deck.id : null,
      slideId: slide ? slide.id : null,
      busy: busy === true,
      hostState: hostState,
      setNotice: setNotice,
      t: t,
    });
    const bridgeValue = bridge || {};
    const selected = Array.isArray(bridgeValue.selected) ? bridgeValue.selected : [];
    const highlighted = Array.isArray(bridgeValue.highlighted) ? bridgeValue.highlighted : [];
    const onPick = typeof bridgeValue.onPick === 'function' ? bridgeValue.onPick : function () {};
    const sendSelection = typeof bridgeValue.sendSelection === 'function' ? bridgeValue.sendSelection : async function () {};
    const sending = bridgeValue.sending === true;
    selectedRef.current = selected;
    sourceTargetRef.current = sourceTarget;

    const currentSlideId = slide ? slide.id : selectedSlideId;
    currentSlideRef.current = currentSlideId;
    /* T5.2 D9: latest external change reported by the host for the notice effect (dedupe key: deckId@at). */
    const externalChange = hostState && hostState.git && hostState.git.externalChange ? hostState.git.externalChange : null;
    const externalKey = externalChange && typeof externalChange.at === 'number' ? String(externalChange.deckId || '') + '@' + String(externalChange.at) : '';

    /*
     * T4.1 callbacks between the workbench and the page: the canvas slide data
     * (`slide` state), the compile-error card, and the current slide's lint rows
     * in `deck.issues`/counters (`deck.issues` rows of this slide are replaced,
     * other slides stay untouched).
     */
    const onSlideData = React.useCallback(function (data) {
      if (!data || typeof data.html !== 'string' || data.html === '') return;
      setSlideError(null);
      setSlide({
        id: typeof data.slideId === 'string' && data.slideId ? data.slideId : '',
        deckId: typeof data.deckId === 'string' ? data.deckId : '',
        title: typeof data.title === 'string' ? data.title : '',
        index: typeof data.index === 'number' ? data.index : 0,
        html: data.html,
        width: typeof data.width === 'number' ? data.width : SLIDE_W,
        height: typeof data.height === 'number' ? data.height : SLIDE_H,
      });
    }, []);

    const onSlideError = React.useCallback(function (err) {
      if (!err) return;
      setSlide(null);
      setSlideError({ slideId: err.slideId || '', code: err.code || 'E410', message: err.message || '' });
    }, []);

    const onSlideLint = React.useCallback(function (slideId, lint) {
      if (!slideId || !lint || typeof lint !== 'object') return;
      const current = deckRef.current;
      if (!current) return;
      const list = Array.isArray(lint.issues) ? lint.issues : [];
      const others = (Array.isArray(current.issues) ? current.issues : []).filter(function (issue) {
        return issue && issue.slideId !== slideId;
      });
      const nextIssues = others.concat(list);
      const nextSummary = prsCountIssues(nextIssues).summary;
      const nextSlides = (Array.isArray(current.slides) ? current.slides : []).map(function (item) {
        if (!item || item.id !== slideId) return item;
        return Object.assign({}, item, {
          lint: { errors: Number(lint.errors) || 0, warnings: Number(lint.warnings) || 0 },
        });
      });
      const nextDeck = Object.assign({}, current, { issues: nextIssues, lint: nextSummary, slides: nextSlides });
      deckRef.current = nextDeck;
      setDeck(nextDeck);
      setDecks(function (prev) {
        if (!Array.isArray(prev)) return prev;
        return prev.map(function (item) {
          if (item && item.id === nextDeck.id) return Object.assign({}, item, { lint: nextSummary });
          return item;
        });
      });
    }, []);

    const handleCursorElement = React.useCallback(function (id) {
      const next = id == null || id === '' ? null : String(id);
      if (next === null) {
        if (revealTargetRef.current !== null) return; // the explicit reveal target stays focused until the editor reports an element
        setFocusedId(null);
        setFocusedIssueKey(null);
        return;
      }
      revealTargetRef.current = null;
      setFocusedId(next);
      setFocusedIssueKey(null);
    }, []);

    /*
     * T4.1 workbench: the single controller of the editable source (preview,
     * save debounce, ops, external polling, conflicts). Always called, once per
     * render, in a fixed hook position.
     */
    const wb = useSlideWorkbench({
      ctx: ctx,
      sessionId: sessionId,
      deckId: deck ? deck.id : null,
      slideId: currentSlideId,
      busy: locked === true,
      pollPaused: historyLocked === true,
      hostState: hostState,
      setNotice: setNotice,
      t: t,
      onSlideData: onSlideData,
      onSlideError: onSlideError,
      onLint: onSlideLint,
    });
    wbRef.current = wb;

    /*
     * Wave-2 history seam (T4.1 §6): always called, once per render, before any
     * branch. Without `prsExtensions.historyHook` this is the no-op default, so
     * the Undo/Redo buttons are disabled.
     */
    const history = (prsExtensions.historyHook || useDefaultCanvasHistory)({
      workbench: wb.workbench,
      busy: locked === true,
      t: t,
      setNotice: setNotice,
    });
    const historyValue = history || {};
    const historyCanUndo = historyValue.canUndo === true;
    const historyCanRedo = historyValue.canRedo === true;
    const historyPending = historyValue.pending === true;
    openCodeRef.current = openCodeForElement;

    const rebuilding = pending === 'rebuild';
    const exporting = pending === 'export';
    const opening = pending === 'open';
    const deckLoading = openingId !== null;
    const deckSlides = deck && Array.isArray(deck.slides) ? deck.slides : EMPTY_SLIDES;
    const issues = deck && Array.isArray(deck.issues) ? deck.issues : EMPTY_ISSUES;
    const counts = React.useMemo(function () {
      return prsCountIssues(issues);
    }, [issues]);
    const visibleIssues = React.useMemo(
      function () {
        const list = [];
        for (let i = 0; i < issues.length; i += 1) {
          const issue = issues[i];
          if (!issue) continue;
          const id = issue.slideId;
          if (id === currentSlideId || id === 'theme/tokens.css' || id === '') {
            list.push({ issue: issue, key: prsIssueKey(issue, i) });
          }
        }
        return list;
      },
      [issues, currentSlideId],
    );
    const activeSlideView = deckSlides.find(function (item) {
      return !!item && item.id === currentSlideId;
    });
    let slideIndex = 0;
    let slideTitleText = '';
    let slideLayout = '';
    if (slide) {
      slideIndex = typeof slide.index === 'number' ? slide.index : 0;
      slideTitleText = slide.title || (activeSlideView && activeSlideView.title) || slide.id;
      slideLayout = wb.layout || (activeSlideView && activeSlideView.layout) || '';
    } else if (activeSlideView) {
      slideIndex = typeof activeSlideView.index === 'number' ? activeSlideView.index : 0;
      slideTitleText = activeSlideView.title || activeSlideView.id;
      slideLayout = activeSlideView.layout || '';
    }

    /* T4.7a M12: prev/next derived from the deck order (independent of `slide.index`). */
    const navIndex = deckSlides.findIndex(function (item) {
      return !!item && item.id === currentSlideId;
    });
    const canPrev = navIndex > 0;
    const canNext = navIndex >= 0 && navIndex < deckSlides.length - 1;
    const navDisabled = leaving === true || deckLoading || rebuilding || slideLoading;
    /* T4.7a M9: contextual hint line (separate node from the save status). */
    const hintLayout = slideLayout === 'free' ? 'free' : slideLayout === 'steps' ? 'steps' : 'default';
    let canvasHintText = '';
    if (slide) {
      if (hintLayout === 'free') canvasHintText = t('hintFreeMove') + ' · ' + t('hintUndoShortcut');
      else if (hintLayout === 'steps') canvasHintText = t('hintSteps');
      else canvasHintText = t('hintCanvasText') + ' · ' + t('hintDnd') + ' · ' + t('hintUndoShortcut');
    }
    /* T5.5 m6: while the canvas text is being edited the hint switches to the edit shortcuts:
     * Esc finishes editing and SAVES the typed text (flush + exit), Ctrl+Z is the native undo of
     * the typed text, Enter is a new line (splits an `li`). There is no «cancel without saving». */
    const canvasEditingNow = canvasEditing === true || !!(wb && wb.editing === true);
    if (slide && canvasEditingNow) canvasHintText = t('hintEditingCanvas');
    /* T4.7a M10: visible edit status (never «Сохранено» while a DOM edit is uncommitted). */
    let editStatus = null;
    if (wb && wb.loaded === true && slide) {
      if (canvasEditing === true || wb.editing === true) {
        editStatus = { kind: 'editing', text: t('canvasEditing') };
      } else if (wb.pending === true) {
        editStatus = { kind: 'saving', text: t('editorSaving') };
      } else if (wb.conflict != null || wb.error != null || wb.dirty === true || canvasDirty === true) {
        editStatus = {
          kind: 'unsaved',
          text: t('editorUnsaved'),
          title: wb.error ? prsErrorText(wb.error) : wb.conflict != null ? t('editorConflict') : t('editorUnsaved'),
        };
      } else {
        editStatus = { kind: 'saved', text: t('editorSaved') };
      }
    }
    /* T4.7a B1: explicit target of «Показать в коде» (selection first, last clicked element as fallback). */
    let codeTargetId = null;
    if (wb && wb.loaded === true) {
      const wbNow = typeof wb.getState === 'function' ? wb.getState() : wb;
      const candidates = [];
      for (let i = 0; i < selected.length; i += 1) candidates.push(selected[i]);
      if (sourceTarget && candidates.indexOf(sourceTarget) === -1) candidates.push(sourceTarget);
      for (let i = 0; i < candidates.length; i += 1) {
        if (prsElementRange(wbNow, candidates[i])) {
          codeTargetId = candidates[i];
          break;
        }
      }
    }

    /* ------------------------------------------------------------ data ---- */

    /* T4.1: open the «Код» tab; once opened the pane stays mounted while the slide is unchanged. */
    function openCodeTab() {
      setTab('code');
      setCodeMounted(true);
    }

    /**
     * Explicit «show in code»: open «Код» and reveal the element's sourceRange
     * (the editor cursor then sets `focusedId`). Used by the «Показать в коде»
     * button, by Enter on the selected element and by feature-initiated
     * `surface.focusSource(id)` (canvas-text's fallback for non-editable
     * elements on dblclick).
     */
    function openCodeForElement(elementId) {
      if (!elementId) return false;
      const state = wb && typeof wb.getState === 'function' ? wb.getState() : wb;
      const range = prsElementRange(state, elementId);
      if (!range) return false;
      revealTargetRef.current = elementId;
      setSourceTarget(elementId);
      setTab('code');
      setCodeMounted(true);
      setFocusedId(elementId);
      setFocusedIssueKey(null);
      revealSeqRef.current += 1;
      setReveal({ seq: revealSeqRef.current, start: range.start, end: range.end });
      return true;
    }

    /**
     * T4.7a B1 — `onFocusSource` from 30-shadow-canvas. That handler is called
     * for EVERY non-additive click (the same path as `onPick`) AND by features
     * via `surface.focusSource(id)`. A single click must only select: opening
     * «Код» here (or resizing the inspector) is what broke the first dblclick
     * and hid the slide grid. The page tracks the current native event type in
     * a window capture listener: while it is `click`, `onFocusSource` only
     * remembers the target for «Показать в коде»; inside `dblclick`/`keydown`
     * (a feature's explicit fallback) it opens «Код» + reveal.
     */
    function openSourceForElement(elementId) {
      if (!elementId) return;
      setSourceTarget(elementId);
      if (inputEventRef.current === 'click') return;
      openCodeForElement(elementId);
    }

    /**
     * T4.7a B1 — dedupe `onPick` for ONE native click.
     *
     * React attaches its event listeners to the portal container (the canvas
     * shadow root) AND to the root container. A click inside the shadow portal
     * is therefore dispatched twice for the SAME native event (host onClick runs
     * twice: once from the shadow-root listener, once from the root listener —
     * the retargeted event still reaches the root). `useSelectionBridge.onPick`
     * toggles a sole selected element off, so two invocations of one click would
     * select + immediately deselect and the first dblclick would still miss.
     * `clickSeqRef` is bumped once per native `click` in the window capture
     * listener; an identical pick from the same native click (same token, same
     * id/additive, within the same tick ~100 ms) is ignored. A real second click
     * gets a new token (dblclick keeps its toggle semantics), and feature-driven
     * `surface.select` calls after a gesture happen later with a different intent.
     */
    function handleCanvasPick(id, additive) {
      const isAdditive = additive === true;
      const now = Date.now();
      const token = clickSeqRef.current;
      const last = lastPickRef.current;
      if (last.token === token && last.id === id && last.additive === isAdditive && now - last.at < 100) return;
      lastPickRef.current = { token: token, id: id, additive: isAdditive, at: now };
      if (typeof onPick === 'function') onPick(id, isAdditive);
    }

    /** T4.7a M12 — prev/next slide (the current tab is preserved by `loadSlide`). */
    async function navigateSlide(delta) {
      const currentDeck = deckRef.current;
      if (!currentDeck || !Array.isArray(currentDeck.slides)) return;
      if (pendingRef.current !== null || leavingRef.current || historyLockedRef.current) return;
      const currentId = currentSlideRef.current;
      let at = -1;
      for (let i = 0; i < currentDeck.slides.length; i += 1) {
        if (currentDeck.slides[i] && currentDeck.slides[i].id === currentId) {
          at = i;
          break;
        }
      }
      if (at < 0) return;
      const target = currentDeck.slides[at + delta];
      if (!target || !target.id) return;
      await loadSlide(currentDeck.id, target.id);
    }

    /* Wave-2 undo/redo buttons: call the hook returned by `historyHook`; absent hook = disabled buttons. */
    function runHistory(kind) {
      const hook = historyValue;
      const fn = kind === 'redo' ? hook.redo : hook.undo;
      if (typeof fn !== 'function') return;
      try {
        const result = fn();
        if (result && typeof result.catch === 'function') {
          result.catch(function (error) {
            setNotice({ kind: 'error', text: prsErrorMessage(error) || t('error') });
          });
        }
      } catch (error) {
        setNotice({ kind: 'error', text: prsErrorMessage(error) || t('error') });
      }
    }

    async function loadDecks() {
      const sid = sessionRef.current;
      if (!sid) return null;
      const seq = ++decksSeqRef.current;
      setDecksLoading(true);
      setDecksError(null);
      const env = await prsExecuteCommand(ctx, sid, 'prs_decks_list', {}, t);
      if (!aliveRef.current || seq !== decksSeqRef.current || sessionRef.current !== sid) return null;
      setDecksLoading(false);
      if (env && env.ok === true) {
        const list = Array.isArray(env.decks) ? env.decks : [];
        setDecks(list);
        setDecksRoot(typeof env.decksRoot === 'string' ? env.decksRoot : '');
        return list;
      } else {
        setDecksError(prsErrorText(env && env.error) || t('error'));
      }
      return null;
    }

    async function refreshDecks() {
      if (!sessionRef.current) return;
      await loadDecks();
    }

    function beginAction(action) {
      pendingRef.current = action;
      setPending(action);
      setNotice(null);
    }

    function endAction() {
      pendingRef.current = null;
      setPending(null);
    }

    /* ---------------------------------------- T4.7a canvas ↔ page state -- */

    /** Canvas editing flag: React state for M10 + workbench.getState().editing (undo hook). */
    function applyCanvasEditing(value) {
      const next = value === true;
      setCanvasEditing(next);
      const wbNow = wbRef.current;
      if (wbNow && typeof wbNow.setCanvasEditing === 'function') wbNow.setCanvasEditing(next);
    }

    /** Canvas DOM dirty flag (input happened, commit not finished yet). */
    function applyCanvasDirty(value) {
      const next = value === true;
      setCanvasDirty(next);
      const wbNow = wbRef.current;
      if (wbNow && typeof wbNow.setCanvasDirty === 'function') wbNow.setCanvasDirty(next);
    }

    /** T4.7b `onCanvasSurface(api|null)` prop: flushEditing/isEditing/isDirty wrapper. */
    function handleCanvasSurface(api) {
      canvasApiRef.current = api || null;
      if (api && typeof api === 'object') {
        if (typeof api.isEditing === 'function') applyCanvasEditing(api.isEditing() === true);
        if (typeof api.isDirty === 'function') applyCanvasDirty(api.isDirty() === true);
      } else {
        applyCanvasEditing(false);
        applyCanvasDirty(false);
      }
    }

    /**
     * T4.7a M9 — Ctrl+S inside the canvas contenteditable flushes the canvas-text
     * commit through the optional `surface.flushEditing()` (T4.7b). Without it
     * (older canvas) the editor document is still flushed below.
     */
    async function flushCanvasEditing() {
      const api = canvasApiRef.current || PRS_PAGE_CANVAS.surface;
      if (!api || typeof api.flushEditing !== 'function') return { ok: true, supported: false };
      try {
        const result = await api.flushEditing();
        return result && typeof result === 'object' ? result : { ok: true };
      } catch (error) {
        return { ok: false, error: { code: 'E410', message: prsErrorMessage(error) || t('editorError') } };
      }
    }

    function askConfirm(text) {
      if (typeof p.confirm === 'function') {
        try {
          return p.confirm(text) === true;
        } catch {
          return false;
        }
      }
      try {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') return window.confirm(text) === true;
      } catch {
        /* no dialog available → safe default: do not lose edits */
      }
      return false;
    }

    /**
     * T4.7a M2 — before leaving a slide/deck/session: flush a canvas edit, then
     * `wb.flushSave()` (awaits the in-flight save/queue). If the workbench is
     * still dirty (E019/E225/error or an unresolved E409) the user is asked
     * «Правки не сохранены и будут потеряны»; declining keeps the current
     * slide with a notice. Returns `true` when navigation may proceed.
     */
    async function ensureSafeToLeave() {
      if (leavingRef.current) return false;
      leavingRef.current = true;
      setLeaving(true);
      try {
        await flushCanvasEditing();
        try {
          await wb.flushSave();
        } catch {
          /* the workbench state below is authoritative */
        }
        const stateNow = wb && typeof wb.getState === 'function' ? wb.getState() : null;
        const st = stateNow || wb || {};
        const stillDirty = st.dirty === true || st.conflict != null || st.editing === true || st.canvasDirty === true;
        if (!stillDirty) return true;
        if (askConfirm(t('unsavedConfirm'))) return true;
        setNotice({ kind: 'error', text: t('unsavedKept') });
        return false;
      } finally {
        leavingRef.current = false;
        setLeaving(false);
      }
    }

    async function openDeck(deckId, opts) {
      const sid = sessionRef.current;
      if (!sid || !deckId || pendingRef.current !== null || historyLockedRef.current) return;
      if (!(await ensureSafeToLeave())) return;
      if (!aliveRef.current || sessionRef.current !== sid) return;
      const seq = ++openSeqRef.current;
      slideSeqRef.current += 1;
      setOpeningId(deckId);
      setNotice(null);
      setSlideLoading(false);
      setSlideError(null);
      const env = await prsExecuteCommand(ctx, sid, 'prs_deck_open', { deckId: deckId }, t);
      if (!aliveRef.current || seq !== openSeqRef.current || sessionRef.current !== sid) return;
      setOpeningId(null);
      if (!env || env.ok !== true || !env.deck || typeof env.deck !== 'object') {
        setNotice({ kind: 'error', text: prsErrorText(env && env.error) || t('error') });
        return;
      }
      const nextDeck = env.deck;
      deckRef.current = nextDeck;
      setDeck(nextDeck);
      setDecks(function (prev) {
        if (!Array.isArray(prev)) return prev;
        let found = false;
        const mapped = prev.map(function (item) {
          if (item && item.id === nextDeck.id) {
            found = true;
            return Object.assign({}, item, {
              title: nextDeck.title,
              slides: Array.isArray(nextDeck.slides) ? nextDeck.slides.length : item.slides,
              lint: nextDeck.lint || null,
            });
          }
          return item;
        });
        return found ? mapped : prev;
      });
      setSlide(null);
      setSelectedSlideId(null);
      setSlideError(null);
      setFocusedId(null);
      revealTargetRef.current = null;
      setFocusedIssueKey(null);
      setBrokenThumbs({});
      // T4.1: switching the deck always returns to the «Слайды» tab; the code
      // pane is reset (a hidden pane is never remounted for the new deck).
      setTab('slides');
      setCodeMounted(false);
      setReveal(null);
      setSourceTarget(null);
      applyCanvasEditing(false);
      applyCanvasDirty(false);
      if (wb && typeof wb.reset === 'function') wb.reset('deck');
      const first = Array.isArray(nextDeck.slides) && nextDeck.slides.length > 0 ? nextDeck.slides[0] : null;
      const wantedId = opts && typeof opts.restoreSlideId === 'string' && opts.restoreSlideId ? opts.restoreSlideId : '';
      const wanted = wantedId && Array.isArray(nextDeck.slides)
        ? nextDeck.slides.find(function (item) { return !!item && item.id === wantedId; }) || null
        : null;
      const target = wanted || first;
      if (target && target.id) {
        prsRememberPlace(sid, nextDeck.id, target.id);
        await loadSlide(nextDeck.id, target.id, { skipGuard: true });
      } else {
        prsRememberPlace(sid, nextDeck.id, '');
        setSlideLoading(false);
      }
    }

    async function loadSlide(deckId, slideId, opts) {
      const sid = sessionRef.current;
      if (!sid || !deckId || !slideId) return;
      const currentDeck = deckRef.current;
      if (!currentDeck || currentDeck.id !== deckId) return;
      if (!Array.isArray(currentDeck.slides) || !currentDeck.slides.some(function (item) {
        return !!item && item.id === slideId;
      })) {
        return;
      }
      prsRememberPlace(sid, deckId, slideId);
      if (!(opts && opts.skipGuard)) {
        if (!(await ensureSafeToLeave())) return;
        if (!aliveRef.current || sessionRef.current !== sid) return;
        const stillDeck = deckRef.current;
        if (!stillDeck || stillDeck.id !== deckId) return;
      }
      const seq = ++slideSeqRef.current;
      const focusId = opts && typeof opts.focusId === 'string' && opts.focusId ? opts.focusId : null;
      setSelectedSlideId(slideId);
      setSlide(null);
      setSlideLoading(true);
      setSlideError(null);
      setFocusedId(focusId);
      revealTargetRef.current = null;
      setReveal(null);
      setSourceTarget(null);
      applyCanvasEditing(false);
      applyCanvasDirty(false);
      // A hidden (previously opened) code pane is not remounted for a slide
      // that is opened in the «Слайды» tab; the next «Код» opening mounts it fresh.
      if (tabRef.current !== 'code' && codeMounted) setCodeMounted(false);
      const result = await wb.loadPreview(deckId, slideId);
      if (!aliveRef.current || seq !== slideSeqRef.current || sessionRef.current !== sid) return;
      const nowDeck = deckRef.current;
      if (!nowDeck || nowDeck.id !== deckId) return;
      setSlideLoading(false);
      if (result && result.ok === true) {
        setFocusedId(focusId);
      } else {
        // The workbench already reported the error card via `onSlideError`.
        setFocusedId(null);
        revealTargetRef.current = null;
      }
    }

    async function rebuildDeck() {
      const sid = sessionRef.current;
      const currentDeck = deckRef.current;
      if (!sid || !currentDeck || pendingRef.current !== null || busy === true) return;
      if (!(await ensureSafeToLeave())) return;
      if (!aliveRef.current || sessionRef.current !== sid || deckRef.current !== currentDeck) return;
      beginAction('rebuild');
      const env = await prsExecuteCommand(ctx, sid, 'prs_deck_build', { deckId: currentDeck.id }, t);
      if (!aliveRef.current || sessionRef.current !== sid) return;
      endAction();
      if (!env || env.ok !== true || !env.deck || typeof env.deck !== 'object') {
        setNotice({ kind: 'error', text: prsErrorText(env && env.error) || t('error') });
        return;
      }
      const nextDeck = env.deck;
      deckRef.current = nextDeck;
      setDeck(nextDeck);
      setDecks(function (prev) {
        if (!Array.isArray(prev)) return prev;
        return prev.map(function (item) {
          if (item && item.id === nextDeck.id) {
            return Object.assign({}, item, {
              title: nextDeck.title,
              slides: Array.isArray(nextDeck.slides) ? nextDeck.slides.length : item.slides,
              lint: nextDeck.lint || null,
            });
          }
          return item;
        });
      });
      const lint = nextDeck.lint && typeof nextDeck.lint === 'object' ? nextDeck.lint : { errors: 0, warnings: 0 };
      setNotice({
        kind: 'info',
        text: t('built', Number(lint.errors) || 0, Number(lint.warnings) || 0),
      });
      setFocusedIssueKey(null);
      setBrokenThumbs({});
      const slides = Array.isArray(nextDeck.slides) ? nextDeck.slides : [];
      let keepId = currentSlideId;
      if (!keepId || !slides.some(function (item) {
        return !!item && item.id === keepId;
      })) {
        keepId = slides.length > 0 && slides[0] ? slides[0].id : null;
      }
      if (keepId) {
        await loadSlide(nextDeck.id, keepId, { skipGuard: true });
      } else {
        setSlide(null);
        setSelectedSlideId(null);
        setSlideLoading(false);
        setSlideError(null);
        setFocusedId(null);
      }
    }

    /* ------------------------------------------- T5.2 history tab bridge -- */

    /** `runCommand(name, args)` for the History panel: the ONLY path to the host (prsExecuteCommand). */
    function historyRunCommand(name, args) {
      return prsExecuteCommand(ctx, sessionRef.current, name, args, t);
    }

    /**
     * Save the workbench (and a canvas text edit) before restore/switch/create.
     * Only a workbench that actually has unsaved edits/pending saves is flushed
     * (`flushSave` on an empty workbench without a loaded slide returns E410, so
     * a clean workbench is a no-op here); a failed flush aborts the command.
     */
    async function historyFlushSave() {
      const wbNow = wbRef.current || wb;
      if (!wbNow) return { ok: true };
      const stateNow = typeof wbNow.getState === 'function' ? wbNow.getState() : wbNow;
      const needsFlush = !!(stateNow && (stateNow.dirty === true || stateNow.pending === true || stateNow.conflict != null || stateNow.editing === true || stateNow.canvasDirty === true));
      if (!needsFlush) return { ok: true };
      const flushed = await flushCanvasEditing();
      if (flushed && flushed.ok === false) {
        return { ok: false, error: flushed.error || { code: 'E410', message: t('editorSaveFailed') } };
      }
      if (typeof wbNow.flushSave !== 'function') return { ok: true };
      try {
        const result = await wbNow.flushSave();
        if (result && result.ok === false) return { ok: false, error: result.error || { code: 'E410', message: t('editorSaveFailed') } };
        return { ok: true };
      } catch (error) {
        return { ok: false, error: { code: 'E410', message: prsErrorMessage(error) || t('editorSaveFailed') } };
      }
    }

    /**
     * `onLockChange(pending, action)` from the History panel: blocks editing immediately,
     * records which operation (`restore`/`switch`/`create`) holds the lock for the banner
     * and the header dot (T5.4 MIN-3); on unlock re-polls the host state.
     */
    function applyHistoryLock(pending, action) {
      const next = pending === true;
      setHistoryOpPending(next);
      setHistoryPendingAction(next && typeof action === 'string' && action !== '' ? action : null);
      if (!next) {
        try {
          host.refresh();
        } catch {
          /* state refresh is best-effort */
        }
      }
    }

    /** T5.5 m11: `onDetachedChange(deckId, detached)` from the History panel → the deck card reflects it. */
    function applyHistoryDetached(deckId, detached) {
      setHistoryDetachedDeck(detached === true && typeof deckId === 'string' && deckId !== '' ? deckId : null);
    }

    /** T5.4 M2: after a successful restore the History panel asks to move focus to the notice. */
    function focusNotice() {
      setNoticeFocusSeq(function (prev) {
        return prev + 1;
      });
    }

    /**
     * T5.2 D10 `onDeckReloaded(deck)`: after a restore/switch/create the deck
     * view changed on disk. Reuse the page's normal reload path: take the new
     * view, drop the old slide/selection/reveal, reset the workbench, pick the
     * same slide when it still exists (otherwise the first slide), load its
     * preview and let the workbench/editor re-sync (no stale document).
     */
    async function handleDeckReloaded(nextDeck) {
      if (!nextDeck || typeof nextDeck !== 'object' || typeof nextDeck.id !== 'string') return;
      const sid = sessionRef.current;
      const currentDeck = deckRef.current;
      if (!sid || !currentDeck || currentDeck.id !== nextDeck.id) return;
      deckRef.current = nextDeck;
      setDeck(nextDeck);
      setDecks(function (prev) {
        if (!Array.isArray(prev)) return prev;
        let found = false;
        const mapped = prev.map(function (item) {
          if (item && item.id === nextDeck.id) {
            found = true;
            return Object.assign({}, item, {
              title: nextDeck.title,
              slides: Array.isArray(nextDeck.slides) ? nextDeck.slides.length : item.slides,
              lint: nextDeck.lint || null,
            });
          }
          return item;
        });
        return found ? mapped : prev;
      });
      setSlide(null);
      setSelectedSlideId(null);
      setSlideError(null);
      setFocusedId(null);
      revealTargetRef.current = null;
      setFocusedIssueKey(null);
      setBrokenThumbs({});
      setReveal(null);
      setSourceTarget(null);
      applyCanvasEditing(false);
      applyCanvasDirty(false);
      const wbNow = wbRef.current || wb;
      if (wbNow && typeof wbNow.reset === 'function') wbNow.reset('deck');
      const slides = Array.isArray(nextDeck.slides) ? nextDeck.slides : [];
      const keepId = currentSlideRef.current;
      let targetId = null;
      if (keepId && slides.some(function (item) {
        return !!item && item.id === keepId;
      })) {
        targetId = keepId;
      } else if (slides.length > 0 && slides[0] && typeof slides[0].id === 'string') {
        targetId = slides[0].id;
      }
      if (targetId && nextDeck.id) {
        await loadSlide(nextDeck.id, targetId, { skipGuard: true });
      } else {
        setSlideLoading(false);
      }
      try {
        host.refresh();
      } catch {
        /* state refresh is best-effort */
      }
      /* The sidebar deck card shows the current branch: re-read the deck list after a switch/create. */
      void loadDecks();
    }

    async function exportDeck() {
      const sid = sessionRef.current;
      const currentDeck = deckRef.current;
      if (!sid || !currentDeck || pendingRef.current !== null || busy === true) return;
      beginAction('export');
      const env = await prsExecuteCommand(ctx, sid, 'prs_export_run', {
        deckId: currentDeck.id,
        targets: ['html', 'pdf'],
      }, t);
      if (!aliveRef.current || sessionRef.current !== sid) return;
      endAction();
      if (!env || env.ok !== true) {
        const error = env && env.error ? env.error : null;
        const text = prsErrorText(error) || t('error');
        setNotice({
          kind: 'error',
          text: error && error.code === 'E300' ? text + ' ' + t('exportE300Hint') : text,
        });
        return;
      }
      setNotice({
        kind: 'info',
        text: t('exported', typeof env.pages === 'number' ? env.pages : 0, typeof env.dir === 'string' ? env.dir : ''),
        href: typeof env.htmlUrl === 'string' && env.htmlUrl ? env.htmlUrl : null,
      });
    }

    async function openInBrowser() {
      const sid = sessionRef.current;
      const currentDeck = deckRef.current;
      if (!sid || !currentDeck || pendingRef.current !== null || busy === true) return;
      /*
       * Popup blockers only allow window.open() in the synchronous click task.
       * Open a blank tab NOW, sever `tab.opener` immediately, and navigate that
       * handle to the export URL after the command resolves. A handle cannot be
       * obtained with the `noopener` feature, so this one pre-open is the only
       * call without it; if the tab is blocked, the notice below still offers
       * the export URL as a plain link (and the fallback open uses noopener).
       */
      let tab = null;
      try {
        if (typeof window !== 'undefined' && typeof window.open === 'function') tab = window.open('about:blank', '_blank');
        if (tab) {
          try {
            tab.opener = null;
          } catch {
            tab = null;
          }
        }
      } catch {
        tab = null;
      }
      beginAction('open');
      const env = await prsExecuteCommand(ctx, sid, 'prs_export_run', {
        deckId: currentDeck.id,
        targets: ['html'],
      }, t);
      if (!aliveRef.current || sessionRef.current !== sid) {
        if (tab) {
          try {
            tab.close();
          } catch {
            /* The tab may already be gone. */
          }
        }
        return;
      }
      endAction();
      if (!env || env.ok !== true) {
        if (tab) {
          try {
            tab.close();
          } catch {
            /* The tab may already be gone. */
          }
        }
        const error = env && env.error ? env.error : null;
        const text = prsErrorText(error) || t('error');
        setNotice({
          kind: 'error',
          text: error && error.code === 'E300' ? text + ' ' + t('exportE300Hint') : text,
        });
        return;
      }
      if (typeof env.htmlUrl !== 'string' || !env.htmlUrl) {
        if (tab) {
          try {
            tab.close();
          } catch {
            /* The tab may already be gone. */
          }
        }
        setNotice({ kind: 'error', text: t('openNoUrl') });
        return;
      }
      setNotice({
        kind: 'info',
        text: t('exported', typeof env.pages === 'number' ? env.pages : 0, typeof env.dir === 'string' ? env.dir : ''),
        href: env.htmlUrl,
      });
      const target = prsAbsoluteUrl(env.htmlUrl);
      try {
        if (tab && tab.location) {
          if (typeof tab.location.replace === 'function') tab.location.replace(target);
          else tab.location.href = target;
        } else {
          window.open(target, '_blank', 'noopener,noreferrer');
        }
      } catch (error) {
        setNotice({ kind: 'error', text: t('openFailed') + ' ' + prsErrorMessage(error) });
      }
    }

    async function runLint() {
      const sid = sessionRef.current;
      const currentDeck = deckRef.current;
      if (!sid || !currentDeck || lintingRef.current || openingId !== null || pendingRef.current === 'rebuild') return;
      lintingRef.current = true;
      setLinting(true);
      setNotice(null);
      const env = await prsExecuteCommand(ctx, sid, 'prs_lint_run', { deckId: currentDeck.id }, t);
      if (!aliveRef.current || sessionRef.current !== sid) return;
      lintingRef.current = false;
      setLinting(false);
      if (!env || env.ok !== true || !Array.isArray(env.issues)) {
        setNotice({ kind: 'error', text: prsErrorText(env && env.error) || t('error') });
        return;
      }
      const latest = deckRef.current;
      if (!latest || latest.id !== currentDeck.id) return;
      const nextIssues = env.issues;
      const summary =
        env.summary && typeof env.summary === 'object'
          ? { errors: Number(env.summary.errors) || 0, warnings: Number(env.summary.warnings) || 0 }
          : prsCountIssues(nextIssues).summary;
      const nextDeck = Object.assign({}, latest, { issues: nextIssues, lint: summary });
      deckRef.current = nextDeck;
      setDeck(nextDeck);
      setDecks(function (prev) {
        if (!Array.isArray(prev)) return prev;
        return prev.map(function (item) {
          if (item && item.id === nextDeck.id) {
            return Object.assign({}, item, {
              lint: summary,
              slides: Array.isArray(nextDeck.slides) ? nextDeck.slides.length : item.slides,
            });
          }
          return item;
        });
      });
      setFocusedIssueKey(null);
    }

    async function handleSend() {
      if (locked === true || sending || !sessionId || selected.length === 0) return;
      try {
        await sendSelection();
      } catch (error) {
        setNotice({ kind: 'error', text: t('selectionFailed', prsErrorMessage(error)) });
      }
    }

    function onIssueClick(issue, key) {
      if (!issue) return;
      setFocusedIssueKey(key);
      const elementId = typeof issue.elementId === 'string' && issue.elementId ? issue.elementId : null;
      if (!elementId) {
        setFocusedId(null);
        return;
      }
      setFocusedId(elementId);
      const targetSlideId = typeof issue.slideId === 'string' ? issue.slideId : '';
      if (!targetSlideId || targetSlideId === 'theme/tokens.css' || targetSlideId === currentSlideId) return;
      const nowDeck = deckRef.current;
      if (!nowDeck || !Array.isArray(nowDeck.slides)) return;
      const exists = nowDeck.slides.some(function (item) {
        return !!item && item.id === targetSlideId;
      });
      if (exists) loadSlide(nowDeck.id, targetSlideId, { focusId: elementId });
    }

    /* T4.7a M3 — «Загрузить с диска»: destructive → confirm, then reload preview. */
    function handleReloadFromDisk() {
      if (!wb || wb.pending === true) return;
      if (!askConfirm(t('reloadFromDiskConfirm'))) return;
      Promise.resolve(wb.reloadFromDisk())
        .then(function (result) {
          if (result && result.ok === false) {
            setNotice({ kind: 'error', text: t('editorReloadFailed', prsErrorText(result.error) || t('error')) });
          }
        })
        .catch(function (error) {
          setNotice({ kind: 'error', text: prsErrorMessage(error) || t('error') });
        });
    }

    /* T4.7a M3 — «Оставить моё»: confirm, then workbench overwrites with baseHash = actual. */
    async function handleKeepMine() {
      if (!wb || wb.pending === true) return;
      if (!askConfirm(t('overwriteExternalConfirm'))) return;
      let result = null;
      try {
        result = await wb.keepMine();
      } catch (error) {
        result = { ok: false, error: { code: 'E410', message: prsErrorMessage(error) || t('error') } };
      }
      if (!result || result.ok !== true) {
        setNotice({ kind: 'error', text: t('keepMineFailed', prsErrorText(result && result.error) || t('error')) });
      }
    }

    /* ----------------------------------------------------------- effects -- */

    React.useEffect(function () {
      aliveRef.current = true;
      return function () {
        aliveRef.current = false;
      };
    }, []);

    /* Session switch: invalidate in-flight work and reset all page state. */
    React.useEffect(
      function () {
        decksSeqRef.current += 1;
        openSeqRef.current += 1;
        slideSeqRef.current += 1;
        pendingRef.current = null;
        lintingRef.current = false;
        deckRef.current = null;
        setDecks([]);
        setDecksRoot('');
        setDecksLoading(false);
        setDecksError(null);
        setDeck(null);
        setOpeningId(null);
        setSlide(null);
        setSelectedSlideId(null);
        setSlideLoading(false);
        setSlideError(null);
        setPending(null);
        setLinting(false);
        setNotice(null);
        setExternalNotice(null);
        setNoticeFocusSeq(0);
        setFocusedId(null);
        setFocusedIssueKey(null);
        setBrokenThumbs({});
        setTab('slides');
        setCodeMounted(false);
        setReveal(null);
        setCanvasEditing(false);
        setCanvasDirty(false);
        setSourceTarget(null);
        setPendingSession(null);
        setHistoryOpPending(false);
        setHistoryPendingAction(null);
        restoreTriedRef.current = null;
        PRS_PAGE_CANVAS.editing = false;
        PRS_PAGE_CANVAS.dirty = false;
        if (wb && typeof wb.reset === 'function') wb.reset('session');
        if (sessionId) {
          const mountSession = sessionId;
          void loadDecks().then(function (list) {
            if (!list || !aliveRef.current || sessionRef.current !== mountSession || deckRef.current) return;
            if (restoreTriedRef.current === mountSession) return;
            const place = prsPlaceOf(mountSession);
            if (!place || !place.deckId) return;
            const exists = list.some(function (item) { return !!item && item.id === place.deckId; });
            if (!exists) {
              delete prsResumePlaces[mountSession];
              return;
            }
            restoreTriedRef.current = mountSession;
            void openDeck(place.deckId, { restoreSlideId: place.slideId });
          });
        }
      },
      [sessionId],
    );

    /*
     * Switching conversation views unmounts the page. Flush a pending editor
     * save (debounce) and an active canvas edit instead of dropping them: the
     * host commands still complete after unmount even though the local state
     * is gone. Errors are ignored — there is no surface left to report them on.
     */
    React.useEffect(function () {
      return function () {
        try {
          const wbNow = wbRef.current;
          if (!wbNow) return;
          const st = typeof wbNow.getState === 'function' ? wbNow.getState() : null;
          const dirtyNow = !!st && (st.dirty === true || st.editing === true || st.canvasDirty === true || st.conflict != null);
          if (!dirtyNow) return;
          const surfaceNow = PRS_PAGE_CANVAS.surface;
          void (async function () {
            try {
              if (surfaceNow && typeof surfaceNow.flushEditing === 'function') await surfaceNow.flushEditing();
            } catch {
              /* best-effort flush on unmount */
            }
            try {
              if (typeof wbNow.flushSave === 'function') await wbNow.flushSave();
            } catch {
              /* best-effort flush on unmount */
            }
          })();
        } catch {
          /* best-effort flush on unmount */
        }
      };
    }, []);

    /*
     * T5.2 D9 — external edits: a NEW `hostState.git.externalChange` (dedupe by
     * deckId@at) for the open deck becomes a notice: files + `external: <short>`
     * when the watcher committed them, or a warn notice when git is unavailable
     * and the changes were not committed. Events of other decks are marked seen
     * silently. The History panel refreshes itself on the same event while it is
     * mounted (the active tab); the workbench reload path stays the existing one.
     */
    React.useEffect(
      function () {
        if (externalKey === '') return;
        const seen = externalSeenRef.current;
        if (seen[externalKey] === true) return;
        seen[externalKey] = true;
        const extNow = hostState && hostState.git && hostState.git.externalChange ? hostState.git.externalChange : null;
        const currentDeck = deckRef.current;
        if (!extNow || !currentDeck || extNow.deckId !== currentDeck.id) return;
        const files = Array.isArray(extNow.files) ? extNow.files : [];
        const label = prsHistoryFilesSummary(files, t);
        const commitShort = typeof extNow.commitShort === 'string' && extNow.commitShort !== '' ? extNow.commitShort : '';
        // T5.4 M5: the external-change notice goes to its OWN slot — it must never overwrite an
        // active error / save notice (both stay visible next to each other).
        if (typeof extNow.commit === 'string' && extNow.commit !== '' && commitShort !== '') {
          setExternalNotice({ kind: 'info', text: t('externalNotice', label, commitShort) });
        } else {
          setExternalNotice({ kind: 'warn', text: t('externalNoticeNoGit', label) });
        }
      },
      [externalKey],
    );

    /* T5.4 M2: focus the page notice when the History panel reports a successful restore (after it rendered). */
    React.useEffect(
      function () {
        if (noticeFocusSeq <= 0) return;
        const el = noticeRef.current;
        if (el && typeof el.focus === 'function') {
          try {
            el.focus();
          } catch {
            /* focus is an enhancement only */
          }
        }
      },
      [noticeFocusSeq, notice],
    );

    /* T4.7a — bridge callbacks + native event-type tracker for B1. */
    React.useEffect(function () {
      PRS_PAGE_CANVAS.onEditing = applyCanvasEditing;
      PRS_PAGE_CANVAS.onDirty = applyCanvasDirty;
      const live = PRS_PAGE_CANVAS.surface;
      if (live) {
        if (typeof live.isEditing === 'function') applyCanvasEditing(live.isEditing() === true);
        if (typeof live.isDirty === 'function') applyCanvasDirty(live.isDirty() === true);
      }
      let removeEvents = null;
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        const inputTypes = ['click', 'dblclick', 'keydown'];
        const onCapture = function (event) {
          inputEventRef.current = event && typeof event.type === 'string' ? event.type : '';
          if (event && event.type === 'click') clickSeqRef.current += 1;
        };
        const onBubble = function (event) {
          if (event && inputEventRef.current === event.type) inputEventRef.current = '';
        };
        for (let i = 0; i < inputTypes.length; i += 1) {
          window.addEventListener(inputTypes[i], onCapture, true);
          window.addEventListener(inputTypes[i], onBubble, false);
        }
        removeEvents = function () {
          for (let i = 0; i < inputTypes.length; i += 1) {
            try {
              window.removeEventListener(inputTypes[i], onCapture, true);
              window.removeEventListener(inputTypes[i], onBubble, false);
            } catch {
              /* best-effort cleanup */
            }
          }
        };
      }
      return function () {
        if (removeEvents) removeEvents();
        if (PRS_PAGE_CANVAS.onEditing === applyCanvasEditing) PRS_PAGE_CANVAS.onEditing = null;
        if (PRS_PAGE_CANVAS.onDirty === applyCanvasDirty) PRS_PAGE_CANVAS.onDirty = null;
      };
    }, []);

    /*
     * T4.7a M9/m5 — window keydown:
     *  - Ctrl/Cmd+S inside the canvas (contenteditable) flushes the canvas-text
     *    commit (`surface.flushEditing?.()`) and the editor document; Ctrl+S in
     *    CodeMirror is left to CodeMirror's own keymap;
     *  - Enter on the selected canvas element is the keyboard «Показать в коде».
     */
    React.useEffect(function () {
      if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
      function onKeyDown(event) {
        if (!event) return;
        const key = typeof event.key === 'string' ? event.key.toLowerCase() : '';
        const mod = event.ctrlKey === true || event.metaKey === true;
        if (mod && !event.altKey && !event.shiftKey && key === 's') {
          if (!prsEventInCanvas(event)) return;
          if (typeof event.preventDefault === 'function') event.preventDefault();
          void (async function () {
            const flushed = await flushCanvasEditing();
            if (flushed && flushed.ok === false) {
              setNotice({ kind: 'error', text: prsErrorText(flushed.error) || t('editorError') });
              return;
            }
            const wbNow = wbRef.current;
            if (wbNow && typeof wbNow.flushSave === 'function') {
              try {
                const saved = await wbNow.flushSave();
                if (saved && saved.ok === false) setNotice({ kind: 'error', text: prsErrorText(saved.error) || t('editorError') });
              } catch (error) {
                setNotice({ kind: 'error', text: prsErrorMessage(error) || t('error') });
              }
            }
          })();
          return;
        }
        if (key === 'enter' && !mod && !event.altKey && !event.shiftKey) {
          if (event.defaultPrevented) return;
          const wbNow = wbRef.current;
          const st = wbNow && typeof wbNow.getState === 'function' ? wbNow.getState() : null;
          if (st && (st.editing === true || st.pending === true)) return;
          const target = event.target;
          const inCanvas = prsEventInCanvas(event);
          const tag = target && typeof target.tagName === 'string' ? target.tagName.toLowerCase() : '';
          const isBody = !target || tag === 'body' || tag === 'html';
          if (!inCanvas && !isBody) return;
          const ids = Array.isArray(selectedRef.current) ? selectedRef.current : [];
          const id = ids.length > 0 ? ids[0] : sourceTargetRef.current;
          if (!id || !st || !prsElementRange(st, id)) return;
          if (typeof event.preventDefault === 'function') event.preventDefault();
          if (typeof openCodeRef.current === 'function') openCodeRef.current(id);
        }
      }
      window.addEventListener('keydown', onKeyDown, true);
      return function () {
        try {
          window.removeEventListener('keydown', onKeyDown, true);
        } catch {
          /* best-effort cleanup */
        }
      };
    }, []);

    /* T4.7a M2 — warn before closing the page while edits are unsaved. */
    const unsavedEdits = wb.dirty === true || wb.conflict != null || canvasDirty === true || canvasEditing === true;
    React.useEffect(
      function () {
        if (!unsavedEdits) return undefined;
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined;
        function onBeforeUnload(event) {
          if (event && typeof event.preventDefault === 'function') event.preventDefault();
          if (event) event.returnValue = '';
          return '';
        }
        window.addEventListener('beforeunload', onBeforeUnload);
        return function () {
          try {
            window.removeEventListener('beforeunload', onBeforeUnload);
          } catch {
            /* best-effort cleanup */
          }
        };
      },
      [unsavedEdits],
    );

    /*
     * T4.7a M2 — session switch guard. The DSH selector may point to another
     * session at any moment; flush + confirm first. When the user declines, the
     * page keeps the old session and shows a pending-switch banner; the switch
     * resumes automatically once the edits are saved (or immediately with
     * «Переключиться без сохранения»).
     */
    React.useEffect(
      function () {
        if (selectedSessionId === sessionId) {
          if (pendingSessionRef.current !== null) setPendingSession(null);
          return undefined;
        }
        if (pendingSessionRef.current !== null && pendingSessionRef.current === selectedSessionId) return undefined;
        let cancelled = false;
        void (async function () {
          const ok = await ensureSafeToLeave();
          if (cancelled) return;
          if (ok) {
            setPendingSession(null);
            setSessionId(selectedSessionId);
          } else {
            setPendingSession(selectedSessionId);
          }
        })();
        return function () {
          cancelled = true;
        };
      },
      [selectedSessionId, sessionId],
    );

    React.useEffect(
      function () {
        if (pendingSession === null || pendingSession !== selectedSessionId) return;
        if (wb.dirty === true || wb.conflict != null || wb.editing === true || wb.pending === true || canvasDirty === true || canvasEditing === true) return;
        setPendingSession(null);
        setSessionId(pendingSession);
      },
      [pendingSession, selectedSessionId, wb.dirty, wb.conflict, wb.editing, wb.pending, canvasDirty, canvasEditing],
    );

    /* T4.7a m5 — move DOM focus to the tab activated by ArrowLeft/ArrowRight/Home/End. */
    React.useEffect(
      function () {
        if (!tabFocusRef.current) return;
        tabFocusRef.current = false;
        const el = tab === 'code' ? codeTabRef.current : tab === 'history' ? historyTabRef.current : slidesTabRef.current;
        if (el && typeof el.focus === 'function') {
          try {
            el.focus();
          } catch {
            /* best-effort focus */
          }
        }
      },
      [tab],
    );

    /* ------------------------------------------------------------- views -- */

    function renderDeckItem(item) {
      if (!item || typeof item.id !== 'string') return null;
      const isActive = !!(deck && deck.id === item.id);
      const isOpening = openingId === item.id;
      const lint = item.lint && typeof item.lint === 'object' ? item.lint : null;
      const lintText = lint ? t('lintBadge', Number(lint.errors) || 0, Number(lint.warnings) || 0) : '—';
      const lintClass = lint
        ? Number(lint.errors) > 0
          ? ' prs-lint-bad'
          : Number(lint.warnings) > 0
            ? ' prs-lint-warn'
            : ' prs-lint-ok'
        : ' prs-lint-none';
      const slideCount = typeof item.slides === 'number' ? item.slides : 0;
      const title = item.title || item.id;
      const detachedHere = isActive && historyDetachedDeck === item.id;
      return h(
        'button',
        {
          key: item.id,
          type: 'button',
          className: 'prs-deck' + (isActive ? ' prs-deck-active' : ''),
          'aria-current': isActive ? 'true' : undefined,
          'aria-pressed': isActive,
          'aria-busy': isOpening ? 'true' : undefined,
          disabled: deckLoading || pending !== null || historyLocked === true,
          title: title + ' (' + item.id + ')',
          onClick: function () {
            openDeck(item.id);
          },
        },
        h('span', { className: 'prs-deck-title' }, title),
        h('span', { className: 'prs-deck-id' }, item.id),
        h('span', { className: 'prs-deck-stats' }, t('slidesCount', slideCount)),
        h('span', { className: 'prs-deck-lint' + lintClass }, lintText),
        detachedHere
          ? h('span', { className: 'prs-deck-branch prs-deck-detached', 'data-deck-detached': 'true' }, t('historyDetached'))
          : item.branch
            ? h('span', { className: 'prs-deck-branch' }, t('branch', String(item.branch)))
            : null,
        isOpening ? h('span', { className: 'prs-deck-opening' }, t('openingDeck')) : null,
      );
    }

    function renderDecksPanel() {
      const children = [
        h(
          'div',
          { className: 'prs-panel-head', key: 'head' },
          h('h2', { className: 'prs-panel-title' }, t('decks')),
          deckLoading ? h('span', { className: 'prs-panel-meta', role: 'status', 'aria-live': 'polite' }, t('loadingDeck')) : null,
        ),
      ];
      if (!sessionId) {
        children.push(h('div', { className: 'prs-empty', key: 'nosession' }, t('noSessionList')));
      } else {
        if (decksError) {
          children.push(
            h(
              'div',
              { className: 'prs-error-block', role: 'alert', key: 'error' },
              h('div', { className: 'prs-error-text' }, decksError),
              h(
                'button',
                { type: 'button', className: 'prs-btn', onClick: refreshDecks, disabled: decksLoading },
                t('retry'),
              ),
            ),
          );
        }
        if (decksLoading && decks.length === 0) {
          children.push(h('div', { className: 'prs-empty', role: 'status', 'aria-live': 'polite', key: 'loading' }, t('loading')));
        } else if (!decksError && decks.length === 0) {
          children.push(h('div', { className: 'prs-empty', key: 'empty' }, t('noDecks')));
        }
        if (decks.length > 0) {
          children.push(
            h(
              'div',
              { className: 'prs-deck-list', role: 'list', key: 'list' },
              decks.map(function (item, index) {
                return h('div', { role: 'listitem', key: item && item.id ? item.id : 'deck-' + index }, renderDeckItem(item));
              }),
            ),
          );
        }
        if (decksRoot) {
          children.push(
            h('div', { className: 'prs-decks-root', title: decksRoot, key: 'root' }, t('decksRootShort', decksRoot)),
          );
        }
      }
      return h('aside', { className: 'prs-decks', 'aria-label': t('deckListAria') }, children);
    }

    function renderThumb(item) {
      if (!item || typeof item.id !== 'string') return null;
      const active = currentSlideId === item.id;
      const broken = !!brokenThumbs[item.id];
      const perSlide = counts.bySlide[item.id] || null;
      const num = (typeof item.index === 'number' ? item.index : 0) + 1;
      const titleText = item.title || item.id;
      let dotClass = 'prs-dot-ok';
      let dotTitle = t('lintCounts', 0, 0);
      if (perSlide) {
        dotClass = perSlide.errors > 0 ? 'prs-dot-error' : perSlide.warnings > 0 ? 'prs-dot-warn' : 'prs-dot-ok';
        dotTitle = t('lintCounts', perSlide.errors, perSlide.warnings);
      }
      const hasThumb = typeof item.thumbUrl === 'string' && item.thumbUrl !== '' && !broken;
      return h(
        'button',
        {
          key: item.id,
          type: 'button',
          className: 'prs-thumb' + (active ? ' prs-thumb-active' : ''),
          'aria-current': active ? 'true' : undefined,
          'aria-pressed': active,
          'aria-label': t('slideAria', num, titleText) + ', ' + dotTitle,
          title: num + '. ' + titleText,
          disabled: deckLoading || rebuilding,
          onClick: function () {
            if (deckLoading || rebuilding) return;
            setFocusedIssueKey(null);
            loadSlide(deck.id, item.id);
          },
        },
        h(
          'span',
          { className: 'prs-thumb-frame' },
          hasThumb
            ? h('img', {
                src: item.thumbUrl,
                alt: '',
                loading: 'lazy',
                draggable: false,
                onError: function () {
                  setBrokenThumbs(function (prev) {
                    return Object.assign({}, prev, { [item.id]: true });
                  });
                },
              })
            : h(
                'span',
                { className: 'prs-thumb-missing' },
                h('span', { className: 'prs-thumb-missing-num' }, String(num)),
                h('span', { className: 'prs-thumb-missing-text' }, t('noThumb')),
              ),
        ),
        h(
          'span',
          { className: 'prs-thumb-meta' },
          h('span', { className: 'prs-thumb-num' }, String(num)),
          h('span', { className: 'prs-thumb-title' }, titleText),
          h('span', { className: 'prs-issue-dot ' + dotClass, title: dotTitle, 'aria-hidden': 'true' }),
        ),
      );
    }

    function renderSlideGrid() {
      if (!deck) return h('div', { className: 'prs-empty' }, t('chooseDeck'));
      if (deckSlides.length === 0) return h('div', { className: 'prs-empty' }, t('noSlides'));
      return h(
        'div',
        { className: 'prs-thumbs', role: 'list', 'aria-label': t('slideGridAria') },
        deckSlides.map(function (item, index) {
          return h('div', { role: 'listitem', key: item && item.id ? item.id : 'slide-' + index, className: 'prs-thumb-cell' }, renderThumb(item));
        }),
      );
    }

    function renderLintPanel() {
      const lint = deck && deck.lint && typeof deck.lint === 'object' ? deck.lint : null;
      const errorCount = lint ? Number(lint.errors) || 0 : 0;
      const warningCount = lint ? Number(lint.warnings) || 0 : 0;
      let body;
      if (!deck) {
        body = h('div', { className: 'prs-empty' }, t('chooseDeck'));
      } else if (visibleIssues.length === 0) {
        body = h('div', { className: 'prs-empty' }, t('lintEmpty'));
      } else {
        body = h(
          'ul',
          { className: 'prs-lint-list', 'aria-label': t('lintListAria') },
          visibleIssues.map(function (entry) {
            const issue = entry.issue;
            const sev = issue.severity === 'error' ? 'error' : 'warn';
            const isDeckLevel = issue.slideId === 'theme/tokens.css' || issue.slideId === '';
            const isActive = focusedIssueKey === entry.key;
            const parts = [
              h('span', { className: 'prs-sev prs-sev-' + sev, key: 'sev' }, t(sev === 'error' ? 'sevError' : 'sevWarn')),
              h('span', { className: 'prs-lint-rule', key: 'rule' }, String(issue.rule || '?')),
            ];
            if (issue.elementId) parts.push(h('span', { className: 'prs-lint-el', key: 'el' }, String(issue.elementId)));
            if (isDeckLevel) parts.push(h('span', { className: 'prs-lint-deck', key: 'deck' }, t('deckLevel')));
            parts.push(h('span', { className: 'prs-lint-msg', key: 'msg' }, String(issue.message || '')));
            return h(
              'li',
              { key: entry.key },
              h(
                'button',
                {
                  type: 'button',
                  className: 'prs-lint-row' + (isActive ? ' prs-lint-row-active' : ''),
                  'aria-pressed': isActive ? 'true' : 'false',
                  title: String(issue.message || ''),
                  onClick: function () {
                    onIssueClick(issue, entry.key);
                  },
                },
                parts,
              ),
            );
          }),
        );
      }
      return h(
        'section',
        { className: 'prs-panel prs-lint-panel', 'aria-label': t('lint') },
        h(
          'div',
          { className: 'prs-panel-head' },
          h('h2', { className: 'prs-panel-title' }, t('lint')),
          deck
            ? h(
                'span',
                { className: 'prs-lint-counts' },
                h('span', { className: 'prs-count ' + (errorCount > 0 ? 'prs-count-error' : 'prs-count-ok') }, t('errorsShort', errorCount)),
                h('span', { className: 'prs-count ' + (warningCount > 0 ? 'prs-count-warn' : 'prs-count-ok') }, t('warningsShort', warningCount)),
              )
            : null,
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn prs-btn-small',
              disabled: linting || !deck || !sessionId || deckLoading || rebuilding,
              'aria-busy': linting ? 'true' : undefined,
              title: deck ? t('lintCheckTitle') : t('chooseDeck'),
              onClick: runLint,
            },
            linting ? t('linting') : t('lintCheck'),
          ),
        ),
        body,
      );
    }

    /*
     * T4.7a — slide head: prev/next + slide number (M12), visible edit status
     * (M10), explicit «Показать в коде» (B1) and the contextual hint line (M9).
     * Status and hint are separate nodes (m5).
     */
    function renderSlideHead() {
      const showHead = !!(deck && deckSlides.length > 0);
      if (!showHead) {
        return h(
          'div',
          { className: 'prs-slide-head' },
          h('div', { className: 'prs-slide-head-row' }, h('span', { className: 'prs-slide-head-empty' }, t('preview'))),
        );
      }
      return h(
        'div',
        { className: 'prs-slide-head', 'data-layout': hintLayout },
        h(
          'div',
          { className: 'prs-slide-head-row', key: 'row' },
          h(
            'button',
            {
              type: 'button',
              key: 'prev',
              className: 'prs-btn prs-btn-small prs-slide-nav prs-slide-prev',
              disabled: navDisabled || !canPrev,
              title: t('prevSlide'),
              'aria-label': t('prevSlide'),
              onClick: function () {
                void navigateSlide(-1);
              },
            },
            t('prevSlide'),
          ),
          h('span', { className: 'prs-slide-pos', key: 'pos' }, t('slidePos', slideIndex + 1, deckSlides.length)),
          h('strong', { className: 'prs-slide-title', key: 'title', title: slideTitleText }, slideTitleText || '—'),
          slideLayout ? h('span', { className: 'prs-slide-layout', key: 'layout' }, slideLayout) : null,
          h('span', { className: 'prs-spacer', key: 'spacer' }),
          editStatus
            ? h(
                'span',
                {
                  key: 'status',
                  className: 'prs-save-status prs-save-status-' + editStatus.kind,
                  'data-save-status': editStatus.kind,
                  role: 'status',
                  'aria-live': 'polite',
                  'aria-label': t('saveStatusAria'),
                  title: editStatus.title || editStatus.text,
                },
                editStatus.text,
              )
            : null,
          // T5.5 m10: on the «Код» tab the code is already open — the «Показать в коде» affordance is hidden.
          tab === 'code'
            ? null
            : h(
                'button',
                {
                  type: 'button',
                  key: 'show-code',
                  className: 'prs-btn prs-btn-small prs-show-code',
                  disabled: !codeTargetId,
                  title: t('showInCodeTitle'),
                  'aria-label': t('showInCodeTitle'),
                  onClick: function () {
                    if (codeTargetId) openCodeForElement(codeTargetId);
                  },
                },
                t('showInCode'),
              ),
          h(
            'button',
            {
              type: 'button',
              key: 'next',
              className: 'prs-btn prs-btn-small prs-slide-nav prs-slide-next',
              disabled: navDisabled || !canNext,
              title: t('nextSlide'),
              'aria-label': t('nextSlide'),
              onClick: function () {
                void navigateSlide(1);
              },
            },
            t('nextSlide'),
          ),
        ),
        h(
          'div',
          { className: 'prs-canvas-hints', key: 'hints', 'data-hint-layout': hintLayout, 'data-hint-mode': canvasEditingNow ? 'editing' : 'idle', role: 'note' },
          canvasHintText,
        ),
      );
    }

    function renderCanvas() {
      let body;
      if (!sessionId) {
        body = h('div', { className: 'prs-canvas-msg', key: 'nosession' }, t('chooseDeck'));
      } else if (!deck) {
        body = deckLoading
          ? h('div', { className: 'prs-canvas-msg', role: 'status', 'aria-live': 'polite', key: 'loading-deck' }, t('loadingDeck'))
          : h('div', { className: 'prs-canvas-msg', key: 'choose' }, t('chooseDeck'));
      } else if (deckSlides.length === 0) {
        body = h('div', { className: 'prs-canvas-msg', key: 'noslides' }, t('noSlides'));
      } else if (slideError) {
        body = h(
          'div',
          { className: 'prs-canvas-error', role: 'alert', key: 'error' },
          h('strong', { className: 'prs-canvas-error-title' }, t('slideLoadError')),
          h('span', { className: 'prs-canvas-error-msg' }, prsErrorText(slideError)),
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn',
              onClick: function () {
                loadSlide(deck.id, slideError.slideId || currentSlideId);
              },
            },
            t('retry'),
          ),
        );
      } else if (slide) {
        body = h(ShadowCanvas, {
          key: 'canvas-' + slide.id,
          html: slide.html,
          selected: selected,
          highlighted: highlighted,
          focusedId: focusedId,
          readOnly: locked === true,
          busy: locked === true,
          onPick: handleCanvasPick,
          workbench: wb.workbench,
          deckId: deck ? deck.id : slide.deckId || null,
          slideId: slide.id,
          layout: wb.layout || slideLayout || '',
          layoutInfo: wb.layoutInfo || null,
          onFocusSource: openSourceForElement,
          onCanvasEditing: applyCanvasEditing,
          onCanvasDirty: applyCanvasDirty,
          onCanvasSurface: handleCanvasSurface,
          notify: function (kind, text) {
            setNotice({ kind: kind === 'error' ? 'error' : 'info', text: text });
          },
          t: t,
        });
      } else if (slideLoading || selectedSlideId) {
        body = h('div', { className: 'prs-canvas-msg', role: 'status', 'aria-live': 'polite', key: 'loading-slide' }, t('loadingSlide'));
      } else {
        body = h('div', { className: 'prs-canvas-msg', key: 'choose-slide' }, t('chooseDeck'));
      }
      return h(
        'section',
        { className: 'prs-center', 'aria-label': t('canvasAria'), 'aria-busy': deckLoading || slideLoading ? 'true' : 'false' },
        renderSlideHead(),
        busy === true ? h('div', { className: 'prs-busy-banner', role: 'status', 'aria-live': 'polite' }, t('busyCanvas')) : null,
        h('div', { className: 'prs-canvas-wrap' }, body),
      );
    }

    function renderHeader() {
      return h(
        'header',
        { className: 'prs-header' },
        h('strong', { className: 'prs-title' }, t('title')),
        deck
          ? h(
              'span',
              { className: 'prs-current-deck', title: deck.id + ' — ' + (deck.title || deck.id) },
              h('span', { className: 'prs-current-title' }, deck.title || deck.id),
              h('span', { className: 'prs-current-id' }, deck.id),
            )
          : h('span', { className: 'prs-current-deck prs-muted' }, t('noDeckShort')),
        h('span', { className: 'prs-spacer' }),
        h('span', { className: 'prs-session', title: sessionId || t('noSessionShort') }, sessionId ? t('sessionShort', prsShortId(sessionId)) : t('noSessionShort')),
        // T5.4 MIN-3: the dot follows `locked` (agent busy OR a history/variants operation, incl. the
        // local pending lock): amber with the version-operation label.
        h('span', {
          className: locked === true ? 'prs-status-dot prs-status-busy' : 'prs-status-dot',
          role: 'img',
          'aria-label': busy === true ? t('statusBusy') : locked === true ? t('gitBusyTitle') : t('statusReady'),
          title: busy === true ? t('statusBusy') : locked === true ? t('gitBusyTitle') : t('statusReady'),
          'data-locked': locked === true ? 'true' : undefined,
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn',
            disabled: decksLoading || !sessionId,
            'aria-busy': decksLoading ? 'true' : undefined,
            title: t('refreshTitle'),
            onClick: refreshDecks,
          },
          t('refresh'),
        ),
      );
    }

    function renderToolbar() {
      const sendDisabled = locked === true || sending || !sessionId || selected.length === 0;
      const actionsDisabled = locked === true || !deck || !sessionId || pending !== null;
      /* T4.1 wave-2 seam: Undo/Redo are always drawn; disabled without a historyHook or while locked/pending. */
      const historyBusy = locked === true || historyPending || pending !== null;
      /* T5.2 D8: the agent-busy text stays for `busy`; a version-operation lock has its own reason. */
      const lockTitle = busy === true ? t('busyActions') : locked === true ? t('gitBusyActions') : '';
      const chips = [];
      for (let i = 0; i < selected.length && i < PRS_MAX_CHIPS; i += 1) {
        chips.push(h('span', { className: 'prs-chip', key: 'chip-' + i, title: String(selected[i]) }, String(selected[i])));
      }
      if (selected.length > PRS_MAX_CHIPS) {
        chips.push(
          h(
            'span',
            { className: 'prs-chip prs-chip-more', key: 'chip-more', title: selected.slice(PRS_MAX_CHIPS).join(', ') },
            '+' + (selected.length - PRS_MAX_CHIPS),
          ),
        );
      }
      return h(
        'div',
        { className: 'prs-toolbar', role: 'toolbar', 'aria-label': t('toolbarLabel') },
        h(
          'div',
          { className: 'prs-toolbar-group prs-toolbar-selection' },
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn prs-btn-primary',
              disabled: sendDisabled,
              'aria-busy': sending ? 'true' : undefined,
              title: locked === true ? lockTitle : t('toAgentHint'),
              onClick: handleSend,
            },
            sending ? t('sending') : t('send'),
          ),
          h(
            'div',
            { className: 'prs-selection-info' },
            h(
              'div',
              { className: 'prs-selection-line' },
              h('span', { className: 'prs-selection-count' }, selected.length > 0 ? t('selected', String(selected.length)) : t('selectedNone')),
              chips.length > 0 ? h('span', { className: 'prs-chips', title: selected.join(', ') }, chips) : null,
            ),
            h('div', { className: 'prs-hint' }, t('toAgentHint')),
          ),
        ),
        h(
          'div',
          { className: 'prs-toolbar-group prs-toolbar-actions' },
          h('span', { className: 'prs-toolbar-caption', key: 'undo-scope', title: t('undoTitle') }, t('undoScope')),
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn',
              key: 'undo',
              disabled: historyBusy || !historyCanUndo,
              'aria-busy': historyPending ? 'true' : undefined,
              'aria-label': t('undoAria'),
              title: lockTitle !== '' ? lockTitle + ' · ' + t('undoTitle') : t('undoTitle'),
              onClick: function () {
                runHistory('undo');
              },
            },
            t('undo'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn',
              key: 'redo',
              disabled: historyBusy || !historyCanRedo,
              'aria-busy': historyPending ? 'true' : undefined,
              'aria-label': t('redoAria'),
              title: lockTitle !== '' ? lockTitle + ' · ' + t('redoTitle') : t('redoTitle'),
              onClick: function () {
                runHistory('redo');
              },
            },
            t('redo'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn',
              disabled: actionsDisabled,
              'aria-busy': rebuilding ? 'true' : undefined,
              title: locked === true ? lockTitle : t('rebuildTitle'),
              onClick: rebuildDeck,
            },
            rebuilding ? t('rebuilding') : t('rebuild'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn',
              disabled: actionsDisabled,
              'aria-busy': exporting ? 'true' : undefined,
              title: locked === true ? lockTitle : t('exportTitle'),
              onClick: exportDeck,
            },
            exporting ? t('exporting') : t('exportHtmlPdf'),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn',
              disabled: actionsDisabled,
              'aria-busy': opening ? 'true' : undefined,
              title: locked === true ? lockTitle : t('openTitle'),
              onClick: openInBrowser,
            },
            opening ? t('opening') : t('openInBrowser'),
          ),
        ),
      );
    }

    function renderNotices() {
      const items = [];
      /*
       * T4.7a M3 conflict banner (external change while dirty, or E409 on save):
       * the banner stays until the conflict is actually resolved. «Загрузить с
       * диска» is the destructive secondary action: a confirmation is required
       * (local text will be lost), then the preview reloads. «Оставить моё» is
       * an explicit overwrite — after «Перезаписать внешнюю правку?» the
       * workbench sends source_put with baseHash = conflict.actual; on failure
       * the banner stays and the status remains «Не сохранено».
       */
      const conflictBusy = wb && wb.pending === true;
      if (wb && wb.conflict) {
        items.push(
          h(
            'div',
            { className: 'prs-banner prs-conflict-banner', role: 'alert', key: 'conflict' },
            h('span', { className: 'prs-conflict-text', key: 'text' }, t('sourceChangedConflict')),
            h(
              'span',
              { className: 'prs-conflict-actions', key: 'actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'prs-btn prs-btn-small prs-btn-danger prs-reload-disk',
                  key: 'reload',
                  disabled: conflictBusy,
                  title: t('editorReloadTitle'),
                  onClick: function () {
                    handleReloadFromDisk();
                  },
                },
                t('editorReload'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'prs-btn prs-btn-small prs-btn-primary prs-keep-mine',
                  key: 'keep',
                  disabled: conflictBusy,
                  title: t('editorKeepMineTitle'),
                  onClick: function () {
                    void handleKeepMine();
                  },
                },
                t('editorKeepMine'),
              ),
            ),
          ),
        );
      }
      if (pendingSession !== null && pendingSession !== sessionId) {
        items.push(
          h(
            'div',
            { className: 'prs-banner prs-session-banner', role: 'alert', key: 'session-pending' },
            h('span', { className: 'prs-conflict-text', key: 'text' }, t('unsavedSessionPending')),
            h(
              'span',
              { className: 'prs-conflict-actions', key: 'actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'prs-btn prs-btn-small prs-btn-danger prs-switch-session',
                  key: 'switch',
                  title: t('switchWithoutSaving'),
                  onClick: function () {
                    const target = pendingSession;
                    setPendingSession(null);
                    if (target !== null) setSessionId(target);
                  },
                },
                t('switchWithoutSaving'),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'prs-btn prs-btn-small prs-stay-session',
                  key: 'stay',
                  title: t('stayInSession'),
                  onClick: function () {
                    setPendingSession(null);
                  },
                },
                t('stayInSession'),
              ),
            ),
          ),
        );
      }
      if (notice) {
        const isError = notice.kind === 'error';
        const isWarn = notice.kind === 'warn';
        const noticeChildren = [h('span', { className: 'prs-notice-text', key: 'text' }, notice.text)];
        if (notice.href) {
          noticeChildren.push(
            h(
              'a',
              { className: 'prs-link', key: 'link', href: notice.href, target: '_blank', rel: 'noopener noreferrer', title: t('openExport') },
              t('openExport'),
            ),
          );
        }
        noticeChildren.push(
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn prs-btn-small',
              key: 'dismiss',
              title: t('dismiss'),
              onClick: function () {
                setNotice(null);
              },
            },
            t('dismiss'),
          ),
        );
        items.push(
          h(
            'div',
            {
              className: isError ? 'prs-notice prs-notice-error' : isWarn ? 'prs-notice prs-notice-warn' : 'prs-notice prs-notice-info',
              role: isError ? 'alert' : 'status',
              'aria-live': 'polite',
              key: 'notice',
              ref: noticeRef,
              tabIndex: -1,
              'data-notice': 'notice',
            },
            noticeChildren,
          ),
        );
      }
      /* T5.4 M5: the external-change notice is a separate row: an error/status notice above stays visible. */
      if (externalNotice) {
        const extWarn = externalNotice.kind === 'warn';
        items.push(
          h(
            'div',
            {
              className: extWarn ? 'prs-notice prs-notice-warn prs-external-notice' : 'prs-notice prs-notice-info prs-external-notice',
              role: 'status',
              'aria-live': 'polite',
              'data-notice': 'external',
              key: 'external-notice',
            },
            h('span', { className: 'prs-notice-text', key: 'text' }, externalNotice.text),
            h(
              'button',
              {
                type: 'button',
                className: 'prs-btn prs-btn-small',
                key: 'dismiss',
                title: t('dismiss'),
                onClick: function () {
                  setExternalNotice(null);
                },
              },
              t('dismiss'),
            ),
          ),
        );
      }
      if (stateError) {
        items.push(
          h(
            'div',
            { className: 'prs-notice prs-notice-warn', role: 'status', 'aria-live': 'polite', key: 'state' },
            t('stateWarning', stateError),
          ),
        );
      }
      if (items.length === 0) return null;
      return h('div', { className: 'prs-notices' }, items);
    }

    /* T4.7a m5: activate a tab from the keyboard (roving tabindex). */
    function activateTab(next) {
      if (next === 'code') openCodeTab();
      else if (next === 'history') setTab('history');
      else setTab('slides');
    }

    function onTabKeyDown(event) {
      if (!event || typeof event.key !== 'string') return;
      const key = event.key;
      if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const order = ['slides', 'code', 'history'];
      const activeTab = tab === 'code' ? 'code' : tab === 'history' ? 'history' : 'slides';
      const at = order.indexOf(activeTab);
      let next = activeTab;
      if (key === 'ArrowLeft') next = order[(at + order.length - 1) % order.length];
      else if (key === 'ArrowRight') next = order[(at + 1) % order.length];
      else if (key === 'Home') next = 'slides';
      else if (key === 'End') next = 'history';
      tabFocusRef.current = true;
      activateTab(next);
    }

    /*
     * T4.1: inspector tabs «Слайды» / «Код» (role=tablist/tab/tabpanel,
     * aria-selected). T4.7a m5: roving tabindex (only the active tab is in the
     * Tab order, ArrowLeft/ArrowRight/Home/End move + activate) and
     * `aria-controls` only when the referenced panel is actually mounted.
     */
    function renderInspectorTabs() {
      const activeTab = tab === 'code' ? 'code' : tab === 'history' ? 'history' : 'slides';
      const slidesPanelMounted = activeTab === 'slides';
      const codePanelMounted = codeMounted && !!(slide ? slide.id : selectedSlideId);
      const historyPanelMounted = activeTab === 'history';
      return h(
        'div',
        { className: 'prs-tabs', role: 'tablist', 'aria-label': t('tablistAria') },
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            id: 'prs-tab-slides',
            key: 'tab-slides',
            ref: slidesTabRef,
            'aria-selected': activeTab === 'slides' ? 'true' : 'false',
            'aria-controls': slidesPanelMounted ? 'prs-panel-slides' : undefined,
            tabIndex: activeTab === 'slides' ? 0 : -1,
            className: 'prs-tab' + (activeTab === 'slides' ? ' prs-tab-active' : ''),
            onClick: function () {
              setTab('slides');
            },
            onKeyDown: onTabKeyDown,
          },
          t('tabSlides'),
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            id: 'prs-tab-code',
            key: 'tab-code',
            ref: codeTabRef,
            'aria-selected': activeTab === 'code' ? 'true' : 'false',
            'aria-controls': codePanelMounted ? 'prs-panel-code' : undefined,
            tabIndex: activeTab === 'code' ? 0 : -1,
            className: 'prs-tab' + (activeTab === 'code' ? ' prs-tab-active' : ''),
            onClick: openCodeTab,
            onKeyDown: onTabKeyDown,
          },
          t('tabCode'),
        ),
        h(
          'button',
          {
            type: 'button',
            role: 'tab',
            id: 'prs-tab-history',
            key: 'tab-history',
            ref: historyTabRef,
            'aria-selected': activeTab === 'history' ? 'true' : 'false',
            'aria-controls': historyPanelMounted ? 'prs-panel-history' : undefined,
            tabIndex: activeTab === 'history' ? 0 : -1,
            className: 'prs-tab' + (activeTab === 'history' ? ' prs-tab-active' : ''),
            onClick: function () {
              setTab('history');
            },
            onKeyDown: onTabKeyDown,
          },
          t('tabHistory'),
        ),
      );
    }

    function renderSlidesPanel() {
      return h(
        'div',
        {
          role: 'tabpanel',
          id: 'prs-panel-slides',
          'aria-labelledby': 'prs-tab-slides',
          className: 'prs-panel',
          key: 'panel-slides',
        },
        h(
          'div',
          { className: 'prs-panel-head' },
          h('h2', { className: 'prs-panel-title' }, t('slides')),
          deck ? h('span', { className: 'prs-panel-meta' }, String(deckSlides.length)) : null,
        ),
        renderSlideGrid(),
      );
    }

    /*
     * «Код» panel: the editor pane is mounted only after the tab was opened the
     * first time and only when the workbench has the current slide loaded. Once
     * mounted it stays mounted (hidden) while the slide is unchanged, so
     * switching tabs never recreates CodeMirror.
     */
    function renderCodePanel() {
      const activeId = slide ? slide.id : selectedSlideId;
      if (!codeMounted || !activeId) return null;
      // The pane is keyed by slide; it stays mounted across a same-slide
      // reload (external change) so the new source arrives as a CodeMirror diff.
      const ready = wb.slideId === activeId;
      let inner;
      if (ready) {
        inner = h(CodeEditorPane, {
          key: (deck ? deck.id : '') + ':' + activeId,
          source: wb.source,
          elements: wb.elements,
          editables: wb.editables,
          readOnly: locked === true,
          readOnlyKey: busy === true ? 'editorReadOnly' : 'gitBusyEditorReadOnly',
          pending: wb.pending === true,
          dirty: wb.dirty === true,
          status: wb.status,
          error: wb.error,
          lint: wb.lint,
          applySeq: wb.applySeq,
          applyHistory: wb.applyHistory,
          reveal: reveal,
          t: t,
          onChange: wb.onEditorChange,
          onSave: wb.flushSave,
          onCursorElement: handleCursorElement,
        });
      } else {
        inner = h('div', { className: 'prs-empty', role: 'status', 'aria-live': 'polite', key: 'editor-loading' }, t('editorLoading'));
      }
      /* T4.7a M12: prev/next + slide number are also available inside the Code panel. */
      const navRow = h(
        'div',
        { className: 'prs-code-nav', key: 'code-nav', role: 'group', 'aria-label': t('slideNavAria') },
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-code-prev',
            disabled: navDisabled || !canPrev,
            title: t('prevSlide'),
            'aria-label': t('prevSlide'),
            onClick: function () {
              void navigateSlide(-1);
            },
          },
          t('prevSlide'),
        ),
        h('span', { className: 'prs-slide-pos', key: 'pos' }, t('slidePos', slideIndex + 1, deckSlides.length)),
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-code-next',
            disabled: navDisabled || !canNext,
            title: t('nextSlide'),
            'aria-label': t('nextSlide'),
            onClick: function () {
              void navigateSlide(1);
            },
          },
          t('nextSlide'),
        ),
      );
      return h(
        'div',
        {
          role: 'tabpanel',
          id: 'prs-panel-code',
          'aria-labelledby': 'prs-tab-code',
          className: 'prs-panel prs-code-panel',
          hidden: tab !== 'code',
          key: 'panel-code',
        },
        navRow,
        inner,
      );
    }

    /*
     * T5.2: the third inspector tab «История». The panel is mounted only while
     * the tab is active (its own state is reset on every activation; the
     * CodeMirror pane and the canvas selection are NOT touched by a tab switch).
     * All host work goes through the `runCommand`/`flushSave`/`onLockChange`/
     * `onDeckReloaded` callbacks; the panel never talks to ctx.remote itself.
     */
    function renderHistoryPanel() {
      if (tab !== 'history') return null;
      return h(
        'div',
        { role: 'tabpanel', id: 'prs-panel-history', 'aria-labelledby': 'prs-tab-history', className: 'prs-panel prs-history', key: 'panel-history' },
        deck
          ? h(HistoryPanel, {
              key: 'history-panel-' + deck.id,
              deck: deck,
              t: t,
              busy: busy === true,
              locked: locked === true,
              hostGitBusy: gitBusy !== null,
              hostState: hostState,
              currentSlideId: currentSlideId,
              runCommand: historyRunCommand,
              setNotice: setNotice,
              flushSave: historyFlushSave,
              onDeckReloaded: handleDeckReloaded,
              onLockChange: applyHistoryLock,
              onDetachedChange: applyHistoryDetached,
              onRefreshHost: host.refresh,
              focusNotice: focusNotice,
            })
          : h('div', { className: 'prs-empty' }, t('chooseDeck')),
      );
    }

    return h(
      'div',
      { className: 'prs-root', 'data-color-scheme': colorScheme || undefined },
      h('style', null, PRS_PAGE_CSS + (typeof PRS_HISTORY_CSS === 'string' ? PRS_HISTORY_CSS : '')),
      renderHeader(),
      !sessionId ? h('div', { className: 'prs-banner', role: 'alert' }, t('noSession')) : null,
      renderToolbar(),
      renderNotices(),
      /*
       * T5.4 MIN-3: the version-operation banner follows BOTH the polled `gitBusy` and the
       * local `historyOpPending` lock (so it appears immediately on a click) and lives above
       * the whole work area (decks + canvas + inspector), not only over the canvas.
       */
      historyLocked === true
        ? h(
            'div',
            {
              className: 'prs-busy-banner prs-git-busy-banner',
              role: 'status',
              'aria-live': 'polite',
              'data-git-busy': gitBusy !== null ? gitBusy.action : historyPendingAction || 'restore',
              key: 'git-busy-banner',
            },
            t('gitBusyBanner', t(prsHistoryBusyLabelKey(gitBusy !== null ? gitBusy.action : historyPendingAction || 'restore'))),
          )
        : null,
      h(
        'div',
        { className: 'prs-columns' },
        renderDecksPanel(),
        renderCanvas(),
        h(
          'aside',
          { className: 'prs-inspector' + (tab === 'code' ? ' prs-inspector-code' : ''), 'aria-label': t('inspector') },
          renderInspectorTabs(),
          tab === 'slides' ? renderSlidesPanel() : null,
          renderCodePanel(),
          renderHistoryPanel(),
          // T5.5 m10: the Code tab is the editor pane (with its own status + diagnostics); the separate
          // lint panel only lives on the Slides tab, so CodeMirror gets the whole inspector height.
          tab === 'slides' ? renderLintPanel() : null,
        ),
      ),
    );
  };
}
