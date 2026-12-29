/* global React */
/*
 * T5.2 — inspector "History" tab of the Presentations page (third tab):
 * commits of the current branch with real cover thumbnails, changed slides /
 * files and a unified diff per slide, inline restore confirmation, variants as
 * branches (list / create / switch / compare two thumbnails) and the git
 * degradation block.
 *
 * Plain fragment of the shared factory scope (after 40-page.js): no import, no
 * ESM, no network and no direct remote access: every host call goes through the
 * `runCommand(name, args)` prop supplied by the page (a wrapper over
 * `prsExecuteCommand(ctx, sessionId, name, args, t)`). React and `h` come from
 * the wrapper; every visible string goes through the page translator (DICT ru/en).
 *
 * Pure helpers (tested by `test:history` VM/golden tests):
 *   prsHistorySourceOf, prsHistorySourceLabelKey, prsHistoryDiffRows,
 *   prsHistoryShortDate, prsHistoryFilesSummary, prsHistoryFileLabel,
 *   prsHistoryValidateVariantName, prsHistoryPickDefaultSlide,
 *   prsHistoryStatusKey, prsHistoryStatusLabelKey,
 *   prsHistorySubjectBody, prsHistoryCommitLabel, prsHistoryIsService,
 *   prsHistoryNextLimit (T5.4: MIN-2/M3/M4, diff classifier MIN-7).
 *
 * The component `HistoryPanel` receives:
 *   deck, t, busy, locked, hostState, currentSlideId, runCommand(name,args),
 *   setNotice(notice), flushSave() → {ok, error?}, onDeckReloaded(deck),
 *   onLockChange(pending), onRefreshHost().
 */

/* -------------------------------------------------------------------------- */
/* Pure helpers                                                                */
/* -------------------------------------------------------------------------- */

/** Commit source by the subject prefix: agent|manual|export|external|restore|deck → itself, otherwise other. */
function prsHistorySourceOf(subject) {
  const text = subject == null ? '' : String(subject);
  const match = /^([a-z]+):/.exec(text);
  if (!match) return 'other';
  const prefix = match[1];
  if (prefix === 'agent' || prefix === 'manual' || prefix === 'export' || prefix === 'external' || prefix === 'restore' || prefix === 'deck') {
    return prefix;
  }
  return 'other';
}

/** DICT key of the source badge label. */
function prsHistorySourceLabelKey(source) {
  if (source === 'agent') return 'historySourceAgent';
  if (source === 'manual') return 'historySourceManual';
  if (source === 'export') return 'historySourceExport';
  if (source === 'external') return 'historySourceExternal';
  if (source === 'restore') return 'historySourceRestore';
  if (source === 'deck') return 'historySourceDeck';
  return 'historySourceOther';
}

/** DICT key of the changed-slide status letter. */
function prsHistoryStatusKey(status) {
  if (status === 'A') return 'historyStatusA';
  if (status === 'D') return 'historyStatusD';
  return 'historyStatusM';
}

/** DICT key of the accessible changed-slide status label. */
function prsHistoryStatusLabelKey(status) {
  if (status === 'A') return 'historyStatusAdded';
  if (status === 'D') return 'historyStatusDeleted';
  return 'historyStatusModified';
}

/**
 * Unified-diff rows for the History panel.
 * Returns `[{kind:'add'|'del'|'ctx'|'hunk'|'meta', text}]` with the raw line
 * text WITHOUT the trailing newline:
 *  - `@@` → hunk;
 *  - `+` → add, `-` → del, EXCEPT the real unified-diff file headers
 *    (`--- a/…`, `+++ b/…`, `--- /dev/null`, `+++ /dev/null`) → meta;
 *    any other line starting with `-`/`+` (e.g. a removed `--custom-prop: …`
 *    line rendered as `---custom-prop: …`) is a normal del/add (T5.4 MIN-7);
 *  - `diff --git`, `index `, `new file`, `deleted file`, `similarity`,
 *    `rename `, `old mode`, `new mode`, `\ No newline` → meta;
 *  - everything else (including an empty line) → ctx.
 * An empty diff gives `[]`; one trailing newline is not a row.
 */
function prsHistoryDiffRows(diff) {
  const text = diff == null ? '' : String(diff).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (text === '') return [];
  const lines = text.replace(/\n$/, '').split('\n');
  const rows = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    let kind = 'ctx';
    const fileHeader =
      line.indexOf('--- a/') === 0 ||
      line.indexOf('+++ b/') === 0 ||
      line.indexOf('--- /dev/null') === 0 ||
      line.indexOf('+++ /dev/null') === 0;
    if (line.indexOf('@@') === 0) {
      kind = 'hunk';
    } else if (fileHeader) {
      kind = 'meta';
    } else if (
      line.indexOf('diff --git') === 0 ||
      line.indexOf('index ') === 0 ||
      line.indexOf('new file') === 0 ||
      line.indexOf('deleted file') === 0 ||
      line.indexOf('similarity') === 0 ||
      line.indexOf('rename ') === 0 ||
      line.indexOf('old mode') === 0 ||
      line.indexOf('new mode') === 0 ||
      line.indexOf('\\ No newline') === 0
    ) {
      kind = 'meta';
    } else if (line.indexOf('+') === 0) {
      kind = 'add';
    } else if (line.indexOf('-') === 0) {
      kind = 'del';
    }
    rows.push({ kind: kind, text: line });
  }
  return rows;
}

/**
 * Short, timezone-stable commit date from the ISO 8601 author date:
 * `ru` → `DD.MM.YYYY HH:MM`, `en` → `YYYY-MM-DD HH:MM` (digits of the author's
 * own timezone offset, so the output never depends on the machine timezone).
 * Anything that is not an ISO datetime is returned as is.
 */
function prsHistoryShortDate(iso, locale) {
  const text = iso == null ? '' : String(iso);
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(text);
  if (!match) return text;
  const lang = String(locale == null ? 'ru' : locale).slice(0, 2).toLowerCase();
  if (lang === 'en') return match[1] + '-' + match[2] + '-' + match[3] + ' ' + match[4] + ':' + match[5];
  return match[3] + '.' + match[2] + '.' + match[1] + ' ' + match[4] + ':' + match[5];
}

/** Human label of a changed path: `slides/03-bullets.html` → `03-bullets`; other paths stay as is. */
function prsHistoryFileLabel(path) {
  const text = path == null ? '' : String(path);
  const match = /^slides\/(\d{2,3}-[a-z0-9]+(?:-[a-z0-9]+)*)\.html$/.exec(text);
  return match ? match[1] : text;
}

/**
 * Summary of changed files for the external-change notice: slide labels
 * (`03-bullets`) / paths, unique, joined with `, `; more than four items →
 * first three + ` +N`; an empty list → the localized "deck files" text.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- called by 40-page.js (external-change notice) and the VM/golden tests
function prsHistoryFilesSummary(files, t) {
  const list = Array.isArray(files) ? files : [];
  const labels = [];
  for (let i = 0; i < list.length; i += 1) {
    const label = prsHistoryFileLabel(list[i]);
    if (label !== '' && labels.indexOf(label) === -1) labels.push(label);
  }
  if (labels.length === 0) return typeof t === 'function' ? t('historyUnknownFiles') : 'historyUnknownFiles';
  if (labels.length > 4) return labels.slice(0, 3).join(', ') + ' +' + (labels.length - 3);
  return labels.join(', ');
}

/** The host rule for `prs_variant_create.name`: lowercase slug `^[a-z0-9]+(?:-[a-z0-9]+)*$`, 1…32 chars. */
function prsHistoryValidateVariantName(name) {
  if (typeof name !== 'string') return false;
  if (name.length < 1 || name.length > 32) return false;
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

/** Default slide of a commit for the diff: first A/M slide with an id, otherwise the first D slide with an id. */
function prsHistoryPickDefaultSlide(changedSlides) {
  const list = Array.isArray(changedSlides) ? changedSlides : [];
  let fallback = null;
  for (let i = 0; i < list.length; i += 1) {
    const slide = list[i];
    if (!slide || typeof slide.slideId !== 'string' || slide.slideId === '') continue;
    if (slide.status === 'A' || slide.status === 'M') return slide.slideId;
    if (fallback === null) fallback = slide.slideId;
  }
  return fallback;
}

/**
 * T5.4 MIN-2: the subject without its source prefix (`agent: `, `manual: `, …),
 * so the list does not repeat what the source badge already says. Subjects
 * without a known prefix are returned verbatim. The RAW subject stays in the
 * button `title`/aria-label and in the commit detail.
 */
function prsHistorySubjectBody(subject) {
  const text = subject == null ? '' : String(subject);
  const match = /^([a-z]+):\s*(.*)$/.exec(text);
  if (!match) return text;
  const prefix = match[1];
  if (prefix === 'agent' || prefix === 'manual' || prefix === 'export' || prefix === 'external' || prefix === 'restore' || prefix === 'deck') {
    return match[2];
  }
  return text;
}

/**
 * T5.4 MIN-2/M3: display label of a commit in the list. `deck:` commits keep
 * their anchor role and get the localized «Создание деки» / «Инициализация
 * деки»; every other commit shows its prefix-less subject (the badge carries
 * the source).
 */
function prsHistoryCommitLabel(subject, t) {
  const text = subject == null ? '' : String(subject);
  if (prsHistorySourceOf(text) === 'deck') {
    const key = /^deck:\s*init\b/.test(text) ? 'historyDeckInit' : 'historyDeckCreated';
    return typeof t === 'function' ? t(key) : key;
  }
  return prsHistorySubjectBody(text);
}

/** T5.4 M3: a service commit is recognised by its ACTUAL paths (`kind:'thumbnails'`/`service:true`), never by the subject. */
function prsHistoryIsService(commit) {
  if (!commit || typeof commit !== 'object') return false;
  return commit.service === true || commit.kind === 'thumbnails';
}

/** T5.4 M4: next «Показать ещё» page size: 50 → 100 → 200 (never above 200). */
function prsHistoryNextLimit(limit) {
  const value = typeof limit === 'number' && isFinite(limit) ? limit : 50;
  if (value < 100) return 100;
  return 200;
}

/** DICT key of the gitBusy action label (banner of the page). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- called by 40-page.js (git-busy banner) and the VM tests
function prsHistoryBusyLabelKey(action) {
  if (action === 'restore') return 'gitBusyRestore';
  if (action === 'switch') return 'gitBusySwitch';
  return 'gitBusyCreate';
}

/* -------------------------------------------------------------------------- */
/* Styles (DSW alias tokens only; no literal colours)                          */
/* -------------------------------------------------------------------------- */

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- appended to PRS_PAGE_CSS by 40-page.js
const PRS_HISTORY_CSS = `
.prs-history { gap: 10px; }
.prs-history-head { align-items: center; gap: 6px; position: sticky; top: 30px; z-index: 3; background: var(--dsw-alias-bg-layer-1); padding: 6px 0; margin: -6px 0 -2px; }
.prs-history-branch-chip { display: inline-block; max-width: 150px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding: 1px 7px; font-size: 11px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.prs-history-refresh { margin-left: auto; }
.prs-history-section { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.prs-history-subtitle { margin: 0; font-size: 11px; font-weight: 600; letter-spacing: 0.04em; text-transform: uppercase; color: var(--dsw-alias-label-secondary); }
.prs-history-hint { font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.prs-history-variants-list, .prs-history-commits { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 4px; }
.prs-variant { display: flex; flex-direction: column; gap: 3px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-base); }
.prs-variant-current { border-color: var(--dsw-alias-brand-primary); }
.prs-variant-row { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; min-width: 0; }
.prs-variant-name { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.prs-variant-meta { font-size: 11px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.prs-variant-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.prs-badge { display: inline-block; padding: 0 6px; font-size: 11px; line-height: 1.5; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.prs-badge-base { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-badge-variant { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-badge-current { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.prs-variant-form, .prs-compare-form { display: flex; flex-direction: column; gap: 6px; padding: 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-base); }
.prs-input { font: inherit; font-size: 12px; width: 100%; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.prs-input::placeholder { font-size: 11px; color: var(--dsw-alias-label-secondary); opacity: 1; }
.prs-input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.prs-input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary); }
.prs-form-row { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.prs-form-label { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-form-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.prs-inline-error { font-size: 11px; color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); overflow-wrap: anywhere; }
.prs-variant-branch { font-family: ui-monospace, Consolas, monospace; font-size: 11px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.prs-commit { display: flex; align-items: flex-start; gap: 8px; width: 100%; padding: 6px; font: inherit; text-align: left; color: var(--dsw-alias-label-primary); background: transparent; border: 1px solid transparent; border-radius: 6px; cursor: pointer; }
.prs-commit:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.prs-commit-active { border-color: var(--dsw-alias-brand-primary); background: var(--dsw-alias-bg-layer-2); }
.prs-commit:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.prs-commit:disabled { opacity: 0.6; cursor: default; }
.prs-commit-thumb { position: relative; flex: 0 0 72px; width: 72px; aspect-ratio: 16 / 9; display: flex; align-items: center; justify-content: center; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); border-radius: 4px; background: var(--dsw-alias-bg-base); }
.prs-commit-thumb img { display: block; width: 100%; height: 100%; object-fit: cover; }
.prs-commit-thumb-missing { padding: 2px; font-size: 11px; line-height: 1.2; text-align: center; color: var(--dsw-alias-label-secondary); }
.prs-commit-body { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.prs-commit-line { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; min-width: 0; }
.prs-source-badge { flex: 0 0 auto; padding: 0 6px; font-size: 11px; font-weight: 600; line-height: 1.5; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); white-space: nowrap; }
.prs-source-agent { border-color: var(--dsw-alias-brand-primary); color: var(--dsw-alias-brand-primary); }
.prs-source-manual { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-source-export { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-source-external { border-color: color-mix(in srgb, var(--dsw-alias-state-idle-primary) 55%, var(--dsw-alias-brand-primary)); color: var(--dsw-alias-label-primary); }
.prs-source-restore { border-color: color-mix(in srgb, var(--dsw-alias-state-idle-primary) 55%, var(--dsw-alias-brand-primary)); color: var(--dsw-alias-label-primary); }
.prs-source-deck { border-color: var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); }
.prs-head-badge { flex: 0 0 auto; padding: 0 6px; font-size: 11px; font-weight: 700; line-height: 1.5; border-radius: 999px; background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); }
.prs-commit-subject { min-width: 0; font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.prs-commit-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-commit-sha { font-family: ui-monospace, Consolas, monospace; }
.prs-history-detail { padding-top: 2px; }
.prs-detail-head { position: sticky; top: 62px; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; padding: 10px 0 5px; background: var(--dsw-alias-bg-layer-1); border-bottom: 1px solid var(--dsw-alias-border-l2); box-shadow: 0 4px 10px -8px color-mix(in srgb, var(--dsw-alias-label-primary) 45%, transparent); }
.prs-detail-section-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
.prs-detail-subject { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.prs-detail-meta { display: flex; flex-wrap: wrap; gap: 2px 8px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-detail-body { font-size: 11px; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-secondary); padding: 4px 6px; border-left: 2px solid var(--dsw-alias-border-l2); }
.prs-changed-slides { display: flex; flex-direction: column; gap: 4px; }
.prs-changed-slide { display: flex; flex-direction: column; gap: 4px; width: 100%; padding: 6px; font: inherit; text-align: left; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; cursor: pointer; }
.prs-changed-slide:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); }
.prs-changed-slide-active { border-color: var(--dsw-alias-brand-primary); }
.prs-changed-slide:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.prs-changed-slide-static { cursor: default; }
.prs-changed-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.prs-changed-status { flex: 0 0 auto; width: 18px; height: 18px; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; font-weight: 700; border-radius: 4px; border: 1px solid var(--dsw-alias-border-l2); }
.prs-changed-status-A { color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-label-primary)); border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, var(--dsw-alias-brand-primary)); }
.prs-changed-status-M { color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); }
.prs-changed-status-D { color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary)); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 70%, var(--dsw-alias-brand-primary)); }
.prs-changed-main { flex: 1 1 auto; min-width: 0; display: flex; flex-direction: column; gap: 1px; }
.prs-changed-id { font-size: 11px; font-weight: 600; overflow-wrap: anywhere; }
.prs-changed-title { font-size: 11px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.prs-changed-thumbs { display: flex; flex-wrap: wrap; gap: 6px; }
.prs-changed-thumb { flex: 1 1 96px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.prs-changed-thumb-frame { position: relative; display: flex; align-items: center; justify-content: center; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); border-radius: 4px; background: var(--dsw-alias-bg-layer-2); }
.prs-changed-thumb-frame img { display: block; width: 100%; height: 100%; object-fit: cover; }
.prs-changed-thumb-caption { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-changed-thumb-missing { padding: 2px; font-size: 11px; line-height: 1.2; text-align: center; color: var(--dsw-alias-label-secondary); }
.prs-diff { display: flex; flex-direction: column; gap: 4px; min-width: 0; margin-top: 6px; }
.prs-diff-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; min-width: 0; }
.prs-diff-file { font-family: ui-monospace, Consolas, monospace; font-size: 11px; font-weight: 600; overflow-wrap: anywhere; }
.prs-diff-body { max-height: 360px; overflow: auto; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-base); }
.prs-diff-pre { margin: 0; padding: 4px 0; font-family: ui-monospace, Consolas, monospace; font-size: 11px; line-height: 1.45; }
.prs-diff-row { padding: 0 6px; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--dsw-alias-label-primary); }
.prs-diff-add { background: var(--dsw-alias-bg-base); border-left: 3px solid var(--dsw-alias-state-success-primary); color: var(--dsw-alias-label-primary); padding-left: 4px; }
.prs-diff-del { background: var(--dsw-alias-bg-base); border-left: 3px solid var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary); padding-left: 4px; }
.prs-diff-hunk { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-brand-primary); font-weight: 600; }
.prs-diff-meta { color: var(--dsw-alias-label-secondary); }
.prs-diff-ctx { color: var(--dsw-alias-label-primary); }
.prs-history-return { display: flex; flex-direction: column; gap: 6px; }
.prs-history-confirm { display: flex; flex-direction: column; gap: 6px; padding: 8px; border: 1px solid var(--dsw-alias-state-error-primary); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); }
.prs-history-confirm-text { font-size: 12px; overflow-wrap: anywhere; }
.prs-history-confirm-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.prs-history-files { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 1px; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-history-file { display: flex; gap: 4px; min-width: 0; overflow-wrap: anywhere; }
.prs-history-file-path { font-family: ui-monospace, Consolas, monospace; }
.prs-compare-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; }
.prs-compare-side { min-width: 0; display: flex; flex-direction: column; gap: 3px; padding: 5px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-base); }
.prs-compare-side-head { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; font-size: 11px; font-weight: 600; }
.prs-compare-side-meta { font-size: 11px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.prs-compare-frame { position: relative; display: flex; align-items: center; justify-content: center; width: 100%; aspect-ratio: 16 / 9; overflow: hidden; border: 1px solid var(--dsw-alias-border-l1); border-radius: 4px; background: var(--dsw-alias-bg-layer-2); }
.prs-compare-frame img { display: block; width: 100%; height: 100%; object-fit: cover; }
.prs-compare-missing { padding: 6px; font-size: 11px; line-height: 1.35; text-align: center; color: var(--dsw-alias-label-secondary); }
.prs-history-degraded { align-items: stretch; }
.prs-history-degraded-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.prs-history-loading { padding: 6px 2px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.prs-history-detached-chip { border-color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); color: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary)); }
.prs-history-detached-note { padding: 6px 8px; border: 1px solid var(--dsw-alias-state-warn-primary); border-radius: 6px; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.prs-history-scope-hint { font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.prs-history-pagination { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-history-more-row { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.prs-history-more-count { font-size: 11px; color: var(--dsw-alias-label-secondary); }
.prs-history-empty-hint { font-size: 12px; line-height: 1.45; color: var(--dsw-alias-label-secondary); }
.prs-history-return-reason { font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.prs-history-service-toggle { align-self: flex-start; }
.prs-history-service-block { display: flex; flex-direction: column; gap: 4px; margin-top: 2px; padding-top: 6px; border-top: 1px dashed var(--dsw-alias-border-l2); }
.prs-commit-service { color: var(--dsw-alias-label-secondary); }
.prs-commit-service .prs-commit-subject { font-weight: 500; color: var(--dsw-alias-label-secondary); }
.prs-service-badge { flex: 0 0 auto; padding: 0 6px; font-size: 11px; font-weight: 600; line-height: 1.5; border-radius: 999px; border: 1px solid var(--dsw-alias-label-secondary); color: var(--dsw-alias-label-primary); white-space: nowrap; }
.prs-service-note { padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-base); overflow-wrap: anywhere; }
.prs-history-confirm-target { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; }
.prs-history-confirm-subject { font-size: 12px; font-weight: 600; overflow-wrap: anywhere; }
.prs-history-confirm-scope { font-size: 11px; line-height: 1.4; color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.prs-history-confirm-actions .prs-btn { min-width: 64px; }
.prs-compare-zoom { display: block; width: 100%; padding: 0; margin: 0; font: inherit; text-align: inherit; color: inherit; background: transparent; border: 0; border-radius: 4px; cursor: zoom-in; }
.prs-compare-zoom:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.prs-compare-diff { margin-top: 2px; }
.prs-history-overlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; background: color-mix(in srgb, var(--dsw-alias-bg-overlay) 88%, transparent); backdrop-filter: blur(1px); }
.prs-history-overlay-card { display: flex; flex-direction: column; gap: 8px; width: min(92vw, 1200px); max-width: min(92vw, 1200px); max-height: 94vh; padding: 10px; border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2) 55%, var(--dsw-alias-label-secondary)); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); box-shadow: 0 24px 64px color-mix(in srgb, var(--dsw-alias-label-primary) 34%, transparent), 0 2px 8px color-mix(in srgb, var(--dsw-alias-label-primary) 18%, transparent); }
.prs-history-overlay-head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.prs-history-overlay-title { font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.prs-history-overlay-close { margin-left: auto; }
.prs-history-overlay-img { display: block; width: 100%; max-width: 100%; height: auto; max-height: calc(94vh - 86px); object-fit: contain; border: 1px solid var(--dsw-alias-border-l2); border-radius: 6px; background: var(--dsw-alias-bg-base); }
.prs-thumb-skeleton { position: absolute; inset: 0; z-index: 0; display: block; background: linear-gradient(100deg, var(--dsw-alias-bg-layer-2) 30%, color-mix(in srgb, var(--dsw-alias-label-secondary) 14%, var(--dsw-alias-bg-layer-2)) 50%, var(--dsw-alias-bg-layer-2) 70%); background-size: 220% 100%; animation: prs-thumb-skeleton 1.3s ease-in-out infinite; pointer-events: none; }
@keyframes prs-thumb-skeleton { 0% { background-position: 130% 0; } 100% { background-position: -30% 0; } }
.prs-thumb-waiting { opacity: 0; }
@media (prefers-reduced-motion: reduce) { .prs-thumb-skeleton { animation: none; } }
`;

/* -------------------------------------------------------------------------- */
/* HistoryPanel                                                                */
/* -------------------------------------------------------------------------- */

// eslint-disable-next-line @typescript-eslint/no-unused-vars -- rendered by 40-page.js in the shared factory scope
function HistoryPanel(props) {
  const p = props || {};
  const t = p.t;
  const deck = p.deck && typeof p.deck === 'object' ? p.deck : null;
  const deckId = deck && typeof deck.id === 'string' ? deck.id : '';
  const locked = p.locked === true;
  const busy = p.busy === true;
  /* The polled `hostState.gitBusy` of this deck (not our own local pending): D3 — the UI
   * does not call the read-only history commands while a version operation is running;
   * it waits for the lock to clear and then loads/reloads. */
  const hostGitBusy = p.hostGitBusy === true;
  const hostState = p.hostState || null;
  const gitState = hostState && hostState.git && typeof hostState.git === 'object' ? hostState.git : null;
  const ext = gitState && gitState.externalChange && typeof gitState.externalChange === 'object' ? gitState.externalChange : null;
  const lastCommit = gitState && gitState.lastCommit && typeof gitState.lastCommit === 'object' ? gitState.lastCommit : null;

  const [commits, setCommits] = React.useState([]);
  const [hasMore, setHasMore] = React.useState(false);
  const [currentBranch, setCurrentBranch] = React.useState(null);
  const [head, setHead] = React.useState(null);
  const [branches, setBranches] = React.useState([]);
  const [variantCurrent, setVariantCurrent] = React.useState(null);
  const [variantBase, setVariantBase] = React.useState(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState(null);
  const [degraded, setDegraded] = React.useState(null);
  const [selectedSha, setSelectedSha] = React.useState(null);
  const [detail, setDetail] = React.useState(null);
  const [selectedSlideId, setSelectedSlideId] = React.useState(null);
  const [slideDiff, setSlideDiff] = React.useState(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState(null);
  const [restoring, setRestoring] = React.useState(false);
  const [restoreBusy, setRestoreBusy] = React.useState(false);
  /* T5.4 MIN-6: ONE mutually exclusive form state: null | 'create' | 'compare'
   * (opening one closes the other and clears its result/error). */
  const [form, setForm] = React.useState(null);
  const creating = form === 'create';
  const compareOpen = form === 'compare';
  const [variantName, setVariantName] = React.useState('');
  const [variantError, setVariantError] = React.useState(null);
  const [createBusy, setCreateBusy] = React.useState(false);
  const [switchingBranch, setSwitchingBranch] = React.useState(null);
  const [compareA, setCompareA] = React.useState('');
  const [compareB, setCompareB] = React.useState('');
  const [compareSlide, setCompareSlide] = React.useState('');
  const [compareResult, setCompareResult] = React.useState(null);
  const [compareError, setCompareError] = React.useState(null);
  const [compareBusy, setCompareBusy] = React.useState(false);
  const [brokenThumbs, setBrokenThumbs] = React.useState({});
  /* T5.5 m4: thumbnails show a skeleton until their <img> has actually loaded (no empty frames). */
  const [loadedThumbs, setLoadedThumbs] = React.useState({});
  /* T5.4 M4: «Показать ещё» page size 50 → 100 → 200 (the host caps at 200). */
  const [limit, setLimit] = React.useState(50);
  /* T5.4 M3: service commits are collapsed by default under «Показать служебные (N)». */
  const [showService, setShowService] = React.useState(false);
  /* T5.4 MIN-9: detached HEAD (reported by list/variant_list as `detached:true`). */
  const [detached, setDetached] = React.useState(false);
  /* T5.4 M1: full-size (overlay) viewer of a compare side. */
  const [zoom, setZoom] = React.useState(null);

  const aliveRef = React.useRef(true);
  const opRef = React.useRef(null);
  const inFlightRef = React.useRef(null);
  const loadSeqRef = React.useRef(0);
  const detailSeqRef = React.useRef(0);
  const compareSeqRef = React.useRef(0);
  const watchRef = React.useRef(null);
  const variantInputRef = React.useRef(null);
  const detailSectionRef = React.useRef(null);
  const confirmRef = React.useRef(null);
  const pendingScrollRef = React.useRef(null);
  const selectedShaRef = React.useRef(null);
  const detailRef = React.useRef(null);
  const commitsRef = React.useRef([]);
  const branchesRef = React.useRef([]);
  const limitRef = React.useRef(50);
  const cancelRef = React.useRef(null);
  const returnBtnRef = React.useRef(null);
  const refocusReturnRef = React.useRef(false);
  const zoomTriggerRef = React.useRef(null);
  const zoomCloseRef = React.useRef(null);
  selectedShaRef.current = selectedSha;
  detailRef.current = detail;
  commitsRef.current = commits;
  branchesRef.current = branches;

  const extForDeck = ext && deckId && ext.deckId === deckId ? String(ext.at) : '';
  const lastForDeck = lastCommit && deckId && lastCommit.deckId === deckId ? String(lastCommit.sha) : '';
  const stateUnavailable = !!(gitState && gitState.available === false);
  const watchKey = lastForDeck + '|' + extForDeck + '|' + (hostGitBusy ? 'busy' : 'idle') + '|' + (stateUnavailable ? 'unavailable' : 'available');
  const degradedNow = degraded || (stateUnavailable ? { code: 'E411', message: typeof gitState.error === 'string' ? gitState.error : '' } : null);
  const actionsDisabled = locked || restoreBusy || createBusy || switchingBranch !== null || compareBusy;
  const awaitingGitBusy = hostGitBusy && commits.length === 0 && branches.length === 0;
  const detailSha = detail && typeof detail.sha === 'string' ? detail.sha : null;
  const detachedNow = detached === true;
  /* T5.5 m5: a deck with only its `deck: created` commit has no story to tell yet. */
  const onlyRootCreated =
    commits.length === 1 && !!commits[0] && typeof commits[0].subject === 'string' && commits[0].subject === 'deck: created';
  const sourceCommits = commits.filter(function (item) {
    return !prsHistoryIsService(item);
  });
  const serviceCommits = commits.filter(prsHistoryIsService);
  const compareChoices = branches.map(function (item) {
    return item && typeof item.name === 'string' ? item.name : '';
  }).filter(function (name) {
    return name !== '';
  });

  function setPending(value, action) {
    if (typeof p.onLockChange === 'function') {
      try {
        p.onLockChange(value === true, typeof action === 'string' && action !== '' ? action : null);
      } catch {
        /* a page lock callback must never break the panel */
      }
    }
  }

  function markBroken(url) {
    if (typeof url !== 'string' || url === '') return;
    setBrokenThumbs(function (prev) {
      if (prev[url] === true) return prev;
      return Object.assign({}, prev, { [url]: true });
    });
  }

  function markLoaded(url) {
    if (typeof url !== 'string' || url === '') return;
    setLoadedThumbs(function (prev) {
      if (prev[url] === true) return prev;
      return Object.assign({}, prev, { [url]: true });
    });
  }

  /* T5.5 m11: the deck card in the left column mirrors «не на ветке» while this deck is detached. */
  const onDetachedChangeRef = React.useRef(typeof p.onDetachedChange === 'function' ? p.onDetachedChange : null);
  onDetachedChangeRef.current = typeof p.onDetachedChange === 'function' ? p.onDetachedChange : null;
  React.useEffect(
    function () {
      if (typeof onDetachedChangeRef.current === 'function') {
        try {
          onDetachedChangeRef.current(deckId, detachedNow);
        } catch {
          /* a page listener must never break the history panel */
        }
      }
    },
    [deckId, detachedNow],
  );

  function resetDetail() {
    detailSeqRef.current += 1;
    pendingScrollRef.current = null;
    setDetail(null);
    setSelectedSha(null);
    setSelectedSlideId(null);
    setSlideDiff(null);
    setDetailError(null);
    setDetailLoading(false);
    setRestoring(false);
  }

  function failText(env) {
    const err = env && env.ok === false && env.error ? env.error : null;
    // T5.4 MIN-9: a detached-HEAD E412 is localized from details.reason (the host message is Russian only).
    if (err && err.details && typeof err.details === 'object' && err.details.reason === 'detached-head') return t('historyDetachedError');
    return prsErrorText(err) || t('error');
  }

  function failCode(env) {
    return env && env.ok === false && env.error && typeof env.error.code === 'string' ? env.error.code : '';
  }

  /* ------------------------------------------------------------ data ---- */

  function handleLoadFailure(env) {
    setLoading(false);
    const code = failCode(env);
    const text = failText(env);
    if (code === 'E411' || code === 'E412') {
      setDegraded({ code: code, message: text });
      setError(null);
      return;
    }
    setError(text);
  }

  async function loadAll(force) {
    if (!deckId) return;
    const existing = inFlightRef.current;
    if (existing) {
      if (!force) return existing;
      try {
        await existing;
      } catch {
        /* the stale load failed; a fresh one below */
      }
      if (inFlightRef.current) return inFlightRef.current;
    }
    const seq = ++loadSeqRef.current;
    const run = (async function () {
      setLoading(true);
      // T5.4 M4: 50 (default, no explicit limit) → 100 → 200.
      const lim = limitRef.current;
      const listArgs = lim > 50 ? { deckId: deckId, limit: lim } : { deckId: deckId };
      const listEnv = await p.runCommand('prs_history_list', listArgs);
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      if (!listEnv || listEnv.ok !== true) {
        handleLoadFailure(listEnv);
        return;
      }
      const varEnv = await p.runCommand('prs_variant_list', { deckId: deckId });
      if (!aliveRef.current || seq !== loadSeqRef.current) return;
      if (!varEnv || varEnv.ok !== true) {
        handleLoadFailure(varEnv);
        return;
      }
      setLoading(false);
      setDegraded(null);
      setError(null);
      const nextCommits = Array.isArray(listEnv.commits) ? listEnv.commits : [];
      setCommits(nextCommits);
      setHasMore(listEnv.hasMore === true);
      const nextBranch = typeof listEnv.currentBranch === 'string' && listEnv.currentBranch !== '' ? listEnv.currentBranch : null;
      const nextHead = typeof listEnv.head === 'string' && listEnv.head !== '' ? listEnv.head : null;
      const nextVarCurrent = typeof varEnv.current === 'string' && varEnv.current !== '' ? varEnv.current : null;
      setCurrentBranch(nextBranch);
      setHead(nextHead);
      setBranches(Array.isArray(varEnv.branches) ? varEnv.branches : []);
      setVariantCurrent(nextVarCurrent);
      setVariantBase(typeof varEnv.base === 'string' && varEnv.base !== '' ? varEnv.base : null);
      // T5.4 MIN-9: detached HEAD comes from the host (`detached`) with a safe fallback for old fakes.
      setDetached(listEnv.detached === true || varEnv.detached === true || (nextHead !== null && nextBranch === null && nextVarCurrent === null));
      const sel = selectedShaRef.current;
      if (sel !== null && !nextCommits.some(function (item) {
        return !!item && item.sha === sel;
      })) {
        resetDetail();
      }
    })();
    inFlightRef.current = run;
    try {
      await run;
    } catch (err) {
      if (aliveRef.current && seq === loadSeqRef.current) {
        setLoading(false);
        setError(prsErrorMessage(err) || t('error'));
      }
    } finally {
      if (inFlightRef.current === run) inFlightRef.current = null;
    }
  }

  async function reload() {
    if (locked || loading) return;
    setDegraded(null);
    setError(null);
    await loadAll(true);
    if (typeof p.onRefreshHost === 'function') {
      try {
        p.onRefreshHost();
      } catch {
        /* best-effort state refresh */
      }
    }
  }

  /** T5.4 M4: «Показать ещё» — request a larger page (50 → 100 → 200) and re-read the list. */
  async function showMore() {
    if (locked || loading) return;
    const current = limitRef.current;
    const next = prsHistoryNextLimit(current);
    if (next <= current) return;
    limitRef.current = next;
    setLimit(next);
    setDegraded(null);
    setError(null);
    await loadAll(true);
  }

  async function showCommit(sha, slideId) {
    if (!deckId || typeof sha !== 'string' || sha === '') return;
    const seq = ++detailSeqRef.current;
    setDetailLoading(true);
    setDetailError(null);
    const args = { deckId: deckId, commit: sha };
    const hasSlide = typeof slideId === 'string' && slideId !== '';
    if (hasSlide) {
      args.slideId = slideId;
      setSelectedSlideId(slideId);
      setRestoring(false);
    }
    const env = await p.runCommand('prs_history_show', args);
    if (!aliveRef.current || seq !== detailSeqRef.current) return;
    if (!env || env.ok !== true) {
      setDetailLoading(false);
      const code = failCode(env);
      const text = failText(env);
      if (code === 'E411' || code === 'E412') {
        setDegraded({ code: code, message: text });
        return;
      }
      setDetailError(text);
      if (code === 'E413') void loadAll(true);
      return;
    }
    const commit = env.commit && typeof env.commit === 'object' ? env.commit : null;
    if (!commit) {
      setDetailLoading(false);
      setDetailError(t('historyLoadError', t('commandNoResult')));
      return;
    }
    setDetail(commit);
    setSelectedSha(typeof commit.sha === 'string' && commit.sha !== '' ? commit.sha : sha);
    if (env.slide && typeof env.slide === 'object') {
      setSlideDiff(env.slide);
      setSelectedSlideId(typeof env.slide.slideId === 'string' && env.slide.slideId !== '' ? env.slide.slideId : hasSlide ? slideId : null);
      setDetailLoading(false);
      return;
    }
    if (!hasSlide) {
      // Selecting a commit auto-opens the first changed slide so its diff is visible right away.
      const next = prsHistoryPickDefaultSlide(commit.changedSlides);
      if (next) {
        await showCommit(sha, next);
        return;
      }
      setSlideDiff(null);
      setSelectedSlideId(null);
      setDetailLoading(false);
      return;
    }
    setSlideDiff(null);
    setDetailLoading(false);
  }

  function selectCommit(sha) {
    if (locked || opRef.current || typeof sha !== 'string' || sha === '') return;
    detailSeqRef.current += 1;
    pendingScrollRef.current = sha;
    setRestoring(false);
    setDetail(null);
    setDetailError(null);
    setSelectedSha(sha);
    setSelectedSlideId(null);
    setSlideDiff(null);
    setDetailLoading(true);
    void showCommit(sha, null);
  }

  function pickSlide(slideId) {
    if (locked || opRef.current || typeof slideId !== 'string' || slideId === '') return;
    const current = selectedShaRef.current;
    if (current === null || current === '') return;
    setRestoring(false);
    setSelectedSlideId(slideId);
    void showCommit(current, slideId);
  }

  async function callFlush() {
    if (typeof p.flushSave !== 'function') return { ok: true };
    try {
      const result = await p.flushSave();
      if (result && result.ok === false) {
        return { ok: false, error: result.error || { code: 'E410', message: t('editorSaveFailed') } };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: { code: 'E410', message: prsErrorMessage(err) || t('editorSaveFailed') } };
    }
  }

  /* --------------------------------------------------------- variants ---- */

  async function switchBranch(branch) {
    if (opRef.current || locked || typeof branch !== 'string' || branch === '') return;
    if (branch === variantCurrent) return;
    opRef.current = 'switch';
    setSwitchingBranch(branch);
    let lockedByMe = false;
    try {
      const flushed = await callFlush();
      if (!aliveRef.current) return;
      if (!flushed.ok) {
        const text = prsErrorText(flushed.error) || t('error');
        if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyVariantSwitchFailed', text) });
        return;
      }
      setPending(true, 'switch');
      lockedByMe = true;
      const env = await p.runCommand('prs_variant_switch', { deckId: deckId, branch: branch });
      if (!aliveRef.current) return;
      if (!env || env.ok !== true) {
        const code = failCode(env);
        const text = failText(env);
        if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyVariantSwitchFailed', text) });
        if (code === 'E411') setDegraded({ code: code, message: text });
        await loadAll(true);
        return;
      }
      if (env.deck && typeof env.deck === 'object' && typeof p.onDeckReloaded === 'function') {
        try {
          await p.onDeckReloaded(env.deck);
        } catch {
          /* the switch itself succeeded; a reload problem must not turn it into an error */
        }
      }
      if (!aliveRef.current) return;
      if (typeof p.setNotice === 'function') p.setNotice({ kind: 'info', text: t('historyVariantSwitchedNotice', branch) });
      resetDetail();
      await loadAll(true);
    } catch (err) {
      if (aliveRef.current && typeof p.setNotice === 'function') {
        p.setNotice({ kind: 'error', text: t('historyVariantSwitchFailed', prsErrorMessage(err) || t('error')) });
      }
    } finally {
      if (lockedByMe) setPending(false);
      opRef.current = null;
      if (aliveRef.current) setSwitchingBranch(null);
    }
  }

  function openCreateForm() {
    if (locked || opRef.current || detachedNow) return;
    // T5.4 MIN-6: mutually exclusive forms — opening «Создать вариант» closes «Сравнить» and clears its result.
    setForm('create');
    setVariantError(null);
    setCompareError(null);
    setCompareResult(null);
    setZoom(null);
  }

  function cancelCreateForm() {
    if (opRef.current || createBusy) return;
    setForm(null);
    setVariantError(null);
    setVariantName('');
  }

  async function submitCreate() {
    if (opRef.current || locked || createBusy || detachedNow) return;
    const name = String(variantName == null ? '' : variantName).trim();
    if (!prsHistoryValidateVariantName(name)) {
      setVariantError(t('historyVariantInvalid'));
      return;
    }
    opRef.current = 'create';
    setCreateBusy(true);
    setVariantError(null);
    let lockedByMe = false;
    try {
      const flushed = await callFlush();
      if (!aliveRef.current) return;
      if (!flushed.ok) {
        const text = prsErrorText(flushed.error) || t('error');
        setVariantError(text);
        if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyVariantCreateFailed', text) });
        return;
      }
      setPending(true, 'create');
      lockedByMe = true;
      const env = await p.runCommand('prs_variant_create', { deckId: deckId, name: name });
      if (!aliveRef.current) return;
      if (!env || env.ok !== true) {
        const code = failCode(env);
        const text = failText(env);
        if (code === 'E414') {
          setVariantError(t('historyVariantExists', name));
        } else {
          setVariantError(text);
          if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyVariantCreateFailed', text) });
          if (code === 'E411') setDegraded({ code: code, message: text });
        }
        return;
      }
      const branch = typeof env.branch === 'string' && env.branch !== '' ? env.branch : 'variant/' + name;
      setForm(null);
      setVariantName('');
      setVariantError(null);
      if (env.deck && typeof env.deck === 'object' && typeof p.onDeckReloaded === 'function') {
        try {
          await p.onDeckReloaded(env.deck);
        } catch {
          /* the variant exists; a reload problem must not turn it into a create error */
        }
      }
      if (!aliveRef.current) return;
      if (typeof p.setNotice === 'function') {
        p.setNotice({
          kind: 'info',
          text: env.switched === true ? t('historyVariantCreatedNotice', branch) : t('historyVariantCreatedNoSwitchNotice', branch),
        });
      }
      resetDetail();
      await loadAll(true);
    } catch (err) {
      if (aliveRef.current) {
        const text = prsErrorMessage(err) || t('error');
        setVariantError(text);
        if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyVariantCreateFailed', text) });
      }
    } finally {
      if (lockedByMe) setPending(false);
      opRef.current = null;
      if (aliveRef.current) setCreateBusy(false);
    }
  }

  /* ---------------------------------------------------------- restore ---- */

  function openRestoreConfirm() {
    if (locked || opRef.current || restoreBusy || !detail) return;
    if (head !== null && detail.sha === head) return;
    // T5.4: a service commit (thumbnails only) has nothing to restore; a detached HEAD is blocked too.
    if (detachedNow || prsHistoryIsService(detail)) return;
    setRestoring(true);
  }

  function cancelRestore() {
    if (restoreBusy || opRef.current) return;
    // The CTA is disabled while the confirm is open, so focus is restored AFTER the re-render (effect below).
    refocusReturnRef.current = true;
    setRestoring(false);
  }

  async function confirmRestore() {
    const currentDetail = detailRef.current;
    if (!currentDetail || opRef.current || locked) return;
    if (head !== null && currentDetail.sha === head) return;
    if (detachedNow || prsHistoryIsService(currentDetail)) return;
    opRef.current = 'restore';
    setRestoreBusy(true);
    setDetailError(null);
    let lockedByMe = false;
    try {
      const flushed = await callFlush();
      if (!aliveRef.current) return;
      if (!flushed.ok) {
        const text = prsErrorText(flushed.error) || t('error');
        setDetailError(text);
        setRestoring(false);
        if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyRestoreFailed', text) });
        return;
      }
      setPending(true, 'restore');
      lockedByMe = true;
      const env = await p.runCommand('prs_history_restore', { deckId: deckId, commit: currentDetail.sha });
      if (!aliveRef.current) return;
      if (!env || env.ok !== true) {
        const code = failCode(env);
        const text = failText(env);
        setRestoring(false);
        if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyRestoreFailed', text) });
        if (code === 'E411') setDegraded({ code: code, message: text });
        if (code === 'E413') void loadAll(true);
        return;
      }
      setRestoring(false);
      if (env.deck && typeof env.deck === 'object' && typeof p.onDeckReloaded === 'function') {
        try {
          await p.onDeckReloaded(env.deck);
        } catch {
          /* the restore commit exists; a reload problem must not turn it into a restore error */
        }
      }
      if (!aliveRef.current) return;
      const targetShort = typeof currentDetail.shortSha === 'string' && currentDetail.shortSha !== '' ? currentDetail.shortSha : String(currentDetail.sha || '').slice(0, 7);
      const envTarget = env.target && typeof env.target === 'object' ? env.target : null;
      const finalShort = envTarget && typeof envTarget.shortSha === 'string' && envTarget.shortSha !== '' ? envTarget.shortSha : targetShort;
      const finalSubject = envTarget && typeof envTarget.subject === 'string' ? envTarget.subject : typeof currentDetail.subject === 'string' ? currentDetail.subject : '';
      const newShort = env.commit && typeof env.commit.shortSha === 'string' ? env.commit.shortSha : '';
      const savedShort = env.savedCommit && typeof env.savedCommit === 'object' && typeof env.savedCommit.shortSha === 'string' ? env.savedCommit.shortSha : '';
      if (typeof p.setNotice === 'function') {
        if (env.created === false) p.setNotice({ kind: 'info', text: t('restoredNoopNotice', finalShort, finalSubject) });
        else if (env.savedCurrent === true && savedShort !== '') p.setNotice({ kind: 'info', text: t('restoredSavedNotice', finalShort, finalSubject, savedShort, newShort) });
        else p.setNotice({ kind: 'info', text: t('restoredNotice', finalShort, finalSubject, newShort) });
      }
      resetDetail();
      await loadAll(true);
      // T5.4 M2: after a successful restore the focus goes to the notice (the page owns the notice slot).
      if (typeof p.focusNotice === 'function') {
        try {
          p.focusNotice();
        } catch {
          /* focus is best-effort */
        }
      }
    } catch (err) {
      if (aliveRef.current) {
        setRestoring(false);
        if (typeof p.setNotice === 'function') p.setNotice({ kind: 'error', text: t('historyRestoreFailed', prsErrorMessage(err) || t('error')) });
      }
    } finally {
      if (lockedByMe) setPending(false);
      opRef.current = null;
      if (aliveRef.current) setRestoreBusy(false);
    }
  }

  /* ----------------------------------------------------------- compare ---- */

  function defaultCompareSide() {
    return variantBase || (compareChoices.length > 0 ? compareChoices[0] : '');
  }

  function defaultCompareOther(aDefault) {
    let bDefault = variantCurrent && variantCurrent !== aDefault ? variantCurrent : '';
    if (bDefault === '') {
      for (let i = 0; i < compareChoices.length; i += 1) {
        if (compareChoices[i] !== aDefault) {
          bDefault = compareChoices[i];
          break;
        }
      }
    }
    return bDefault !== '' ? bDefault : aDefault;
  }

  function defaultCompareSlide() {
    const fromPage = typeof p.currentSlideId === 'string' && p.currentSlideId !== '' ? p.currentSlideId : '';
    const fromDeck = deck && Array.isArray(deck.slides) && deck.slides.length > 0 && deck.slides[0] && typeof deck.slides[0].id === 'string' ? deck.slides[0].id : '';
    return fromPage || fromDeck;
  }

  /** Runs `prs_variant_compare` for explicit A/B/slide and stores a/b/diff/truncated/slides. */
  async function runCompare(a, b, slideId) {
    if (locked || compareBusy || opRef.current) return;
    const left = String(a == null ? '' : a);
    const right = String(b == null ? '' : b);
    const slide = String(slideId == null ? '' : slideId).trim();
    if (left === '' || right === '' || slide === '') {
      setCompareError(t('historyCompareNeedInput'));
      return;
    }
    opRef.current = 'compare';
    setCompareBusy(true);
    setCompareError(null);
    setZoom(null);
    const seq = ++compareSeqRef.current;
    try {
      const env = await p.runCommand('prs_variant_compare', { deckId: deckId, a: left, b: right, slideId: slide });
      if (!aliveRef.current || seq !== compareSeqRef.current) return;
      if (!env || env.ok !== true) {
        const code = failCode(env);
        const text = failText(env);
        // T5.4 M1: E402 carries the A∪B `slides` in details → keep them for the select.
        const details = env && env.ok === false && env.error && env.error.details && typeof env.error.details === 'object' ? env.error.details : null;
        if (details && Array.isArray(details.slides)) {
          setCompareResult({ a: null, b: null, diff: '', truncated: false, slides: details.slides });
        } else {
          setCompareResult(null);
        }
        setCompareError(t('historyCompareFailed', text));
        if (code === 'E411') setDegraded({ code: code, message: text });
        return;
      }
      setCompareResult({
        a: env.a,
        b: env.b,
        diff: typeof env.diff === 'string' ? env.diff : '',
        truncated: env.truncated === true,
        slides: Array.isArray(env.slides) ? env.slides : [],
      });
    } catch (err) {
      if (aliveRef.current) setCompareError(t('historyCompareFailed', prsErrorMessage(err) || t('error')));
    } finally {
      opRef.current = null;
      if (aliveRef.current) setCompareBusy(false);
    }
  }

  function openCompare() {
    if (locked || opRef.current) return;
    // T5.4 MIN-6: opening «Сравнить» closes «Создать вариант» and clears its error; the old result is reset.
    setForm('compare');
    setVariantError(null);
    setCompareError(null);
    setCompareResult(null);
    setZoom(null);
    const aDefault = compareA !== '' ? compareA : defaultCompareSide();
    const bDefault = compareB !== '' ? compareB : defaultCompareOther(aDefault);
    const slideDefault = compareSlide !== '' ? compareSlide : defaultCompareSlide();
    setCompareA(aDefault);
    setCompareB(bDefault);
    setCompareSlide(slideDefault);
    // T5.4 M1: run the first compare right away so A∪B populate the slide select and the
    // diff is visible without an extra click; «Сравнить» re-runs for changed inputs.
    if (aDefault !== '' && bDefault !== '' && slideDefault !== '') void runCompare(aDefault, bDefault, slideDefault);
  }

  function cancelCompare() {
    if (compareBusy || opRef.current) return;
    compareSeqRef.current += 1;
    setForm(null);
    setCompareError(null);
    setCompareResult(null);
    setZoom(null);
  }

  function submitCompare() {
    const a = String(compareA == null ? '' : compareA);
    const b = String(compareB == null ? '' : compareB);
    const slideId = String(compareSlide == null ? '' : compareSlide).trim();
    void runCompare(a, b, slideId);
  }

  /* T5.4 M1: full-size overlay of a compare side: Esc / click outside close, Tab is trapped on
   * the close button, focus returns to the thumbnail trigger when the overlay closes. */
  function openZoom(side, label, trigger) {
    if (!side || side.available !== true) return;
    /* T5.5 M1: the overlay shows the hi-res compare render when present (960–1280 px), else the 320 px cover. */
    const largeOk =
      typeof side.thumbLargeUrl === 'string' && side.thumbLargeUrl !== '' && brokenThumbs[side.thumbLargeUrl] !== true;
    const zoomUrl = largeOk ? side.thumbLargeUrl : typeof side.thumbUrl === 'string' ? side.thumbUrl : '';
    if (zoomUrl === '' || brokenThumbs[zoomUrl] === true) return;
    zoomTriggerRef.current = trigger || null;
    setZoom({
      side: side,
      label: typeof label === 'string' ? label : '',
      branch: typeof side.branch === 'string' ? side.branch : '',
      title: typeof side.title === 'string' ? side.title : '',
      url: zoomUrl,
    });
  }

  function closeZoom() {
    const trigger = zoomTriggerRef.current;
    setZoom(null);
    if (trigger && typeof trigger.focus === 'function') {
      try {
        trigger.focus();
      } catch {
        /* focus is best-effort */
      }
    }
  }

  function onOverlayKeyDown(event) {
    if (!event || typeof event.key !== 'string') return;
    if (event.key === 'Escape') {
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      closeZoom();
      return;
    }
    if (event.key === 'Tab') {
      // Focus trap: the close button is the only focusable control of the modal.
      if (typeof event.preventDefault === 'function') event.preventDefault();
      const closeEl = zoomCloseRef.current;
      if (closeEl && typeof closeEl.focus === 'function') {
        try {
          closeEl.focus();
        } catch {
          /* focus is best-effort */
        }
      }
    }
  }

  function onOverlayClick(event) {
    if (!event) return;
    if (event.target && event.currentTarget && event.target === event.currentTarget) closeZoom();
  }

  /* ----------------------------------------------------------- effects ---- */

  React.useEffect(function () {
    aliveRef.current = true;
    return function () {
      aliveRef.current = false;
    };
  }, []);

  /*
   * Load on mount and re-read the list/variants when the host reports a new
   * commit of this deck, a new external change of this deck (D9), or the end
   * of a gitBusy lock. While `hostGitBusy` is true the UI calls NO history
   * command (D3): the first run only records the key; the busy→idle transition
   * differs from it and triggers the load.
   */
  React.useEffect(
    function () {
      if (!deckId) return;
      const prev = watchRef.current;
      watchRef.current = watchKey;
      if (hostGitBusy || stateUnavailable) return;
      if (prev === null) {
        void loadAll(false);
        return;
      }
      if (prev === watchKey) return;
      void loadAll(true);
    },
    [watchKey, deckId, hostGitBusy, stateUnavailable],
  );

  /* Focus the variant name input when the inline form opens (best-effort). */
  React.useEffect(
    function () {
      if (!creating) return;
      const el = variantInputRef.current;
      if (el && typeof el.focus === 'function') {
        try {
          el.focus();
        } catch {
          /* focus is an enhancement only */
        }
      }
    },
    [creating],
  );

  /*
   * Selecting a commit reveals its detail (changed slides + diff) below the
   * lists: scroll the detail section to the top of the inspector once the
   * auto-selected slide's diff has arrived (the section grows when the diff is
   * rendered, so scrolling earlier would be clamped by the shorter content).
   * Picking another slide of the SAME commit does not scroll (pendingScrollRef
   * is cleared after the first reveal), so the diff body stays in place.
   */
  React.useEffect(
    function () {
      if (detailSha === null || pendingScrollRef.current !== detailSha) return;
      if (slideDiff === null && detailLoading === true) return; // wait for the auto-selected diff / the final no-slide state
      pendingScrollRef.current = null;
      const el = detailSectionRef.current;
      if (el && typeof el.scrollIntoView === 'function') {
        try {
          el.scrollIntoView({ block: 'start', behavior: 'auto' });
        } catch {
          /* scrolling is an enhancement only */
        }
      }
    },
    [detailSha, slideDiff, detailLoading],
  );

  /*
   * Opening the inline restore confirmation scrolls it into view (it sits below the
   * diff) and moves focus to «Отмена» (T5.4 M2: safe default, no focus trap; the
   * block is `role=alertdialog`).
   */
  React.useEffect(
    function () {
      if (!restoring) return;
      const el = confirmRef.current;
      if (el && typeof el.scrollIntoView === 'function') {
        try {
          el.scrollIntoView({ block: 'nearest', behavior: 'auto' });
        } catch {
          /* scrolling is an enhancement only */
        }
      }
      const cancelEl = cancelRef.current;
      if (cancelEl && typeof cancelEl.focus === 'function') {
        try {
          cancelEl.focus();
        } catch {
          /* focus is an enhancement only */
        }
      }
    },
    [restoring],
  );

  /* T5.4 M1: when the full-size overlay opens, move focus to its close button (inside the dialog). */
  React.useEffect(
    function () {
      if (zoom === null) return;
      const el = zoomCloseRef.current;
      if (el && typeof el.focus === 'function') {
        try {
          el.focus();
        } catch {
          /* focus is an enhancement only */
        }
      }
    },
    [zoom],
  );

  /* T5.4 M2: after the inline confirmation closes (cancel), return focus to the now-enabled restore CTA. */
  React.useEffect(
    function () {
      if (restoring) return;
      if (refocusReturnRef.current !== true) return;
      refocusReturnRef.current = false;
      const btn = returnBtnRef.current;
      if (btn && typeof btn.focus === 'function') {
        try {
          btn.focus();
        } catch {
          /* focus is best-effort */
        }
      }
    },
    [restoring],
  );

  /* ------------------------------------------------------------- views ---- */

  function sourceBadge(source, keySuffix) {
    const labelKey = prsHistorySourceLabelKey(source);
    return h(
      'span',
      { className: 'prs-source-badge prs-source-' + source, 'data-source': source, key: 'source-' + keySuffix },
      t(labelKey),
    );
  }

  function thumbImage(url, alt, keySuffix, extraClass) {
    if (typeof url !== 'string' || url === '') {
      return h('span', { className: 'prs-changed-thumb-missing', key: 'missing-' + keySuffix }, t('historyNoThumb'));
    }
    if (brokenThumbs[url] === true) {
      return h('span', { className: 'prs-changed-thumb-missing', key: 'broken-' + keySuffix }, t('historyNoThumb'));
    }
    return h('img', {
      key: 'img-' + keySuffix,
      className: extraClass || undefined,
      src: prsAbsoluteUrl(url),
      alt: alt || '',
      loading: 'lazy',
      draggable: false,
      onLoad: function () {
        markLoaded(url);
      },
      onError: function () {
        markBroken(url);
      },
    });
  }

  function renderHeader() {
    const branchLabel = currentBranch || variantCurrent || '';
    const disabled = locked || loading;
    /* T5.4 MIN-8: one retry — in a degraded/error state the header carries NO second «Обновить» button. */
    const showRefresh = !degradedNow && error === null;
    const chip = detachedNow
      ? h(
          'span',
          {
            className: 'prs-history-branch-chip prs-history-detached-chip',
            'data-detached': 'true',
            title: t('historyDetachedChip'),
          },
          t('historyDetached'),
        )
      : branchLabel !== ''
        ? h(
            'span',
            {
              className: 'prs-history-branch-chip',
              'data-branch': branchLabel,
              'aria-current': 'true',
              title: t('historyBranchChip', branchLabel),
            },
            branchLabel,
          )
        : null;
    return h(
      'div',
      { className: 'prs-panel-head prs-history-head', 'data-detached': detachedNow ? 'true' : undefined, key: 'head' },
      h('h2', { className: 'prs-panel-title' }, t('historyTitle')),
      chip,
      showRefresh
        ? h(
            'button',
            {
              type: 'button',
              className: 'prs-btn prs-btn-small prs-history-refresh',
              disabled: disabled,
              'aria-busy': loading ? 'true' : undefined,
              title: busy ? t('busyActions') : locked ? t('gitBusyActions') : t('historyRefreshTitle'),
              onClick: function () {
                void reload();
              },
            },
            t('historyRefresh'),
          )
        : null,
    );
  }

  function renderDegraded() {
    const code = degradedNow && degradedNow.code === 'E411' ? 'E411' : 'E412';
    const titleText = code === 'E411' ? t('historyGitUnavailable') : t('historyGitError', (degradedNow && degradedNow.message) || '');
    return h(
      'div',
      { className: 'prs-error-block prs-history-degraded', role: 'alert', key: 'degraded' },
      h('div', { className: 'prs-error-text' }, titleText),
      code === 'E411' ? h('div', { className: 'prs-history-hint' }, t('historyGitUnavailableHint')) : null,
      degradedNow && degradedNow.message && code === 'E411'
        ? h('div', { className: 'prs-history-hint' }, degradedNow.message)
        : null,
      h(
        'div',
        { className: 'prs-history-degraded-actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-history-retry',
            disabled: locked || loading,
            title: t('historyGitRetry'),
            onClick: function () {
              void reload();
            },
          },
          loading ? t('historyLoading') : t('historyGitRetry'),
        ),
      ),
    );
  }

  function renderErrorBlock() {
    return h(
      'div',
      { className: 'prs-error-block', role: 'alert', key: 'error' },
      h('div', { className: 'prs-error-text' }, t('historyLoadError', error)),
      h(
        'button',
        {
          type: 'button',
          className: 'prs-btn prs-btn-small prs-history-retry',
          disabled: locked || loading,
          title: t('historyGitRetry'),
          onClick: function () {
            void reload();
          },
        },
        t('historyGitRetry'),
      ),
    );
  }

  function renderCreateForm() {
    const preview = 'variant/' + (variantName === '' ? '…' : variantName);
    return h(
      'div',
      { className: 'prs-variant-form', role: 'group', 'aria-label': t('historyCreateVariant'), key: 'create-form' },
      h(
        'div',
        { className: 'prs-form-row' },
        h('label', { className: 'prs-form-label', htmlFor: 'prs-variant-name-input' }, t('historyVariantName')),
        h('input', {
          id: 'prs-variant-name-input',
          ref: variantInputRef,
          className: 'prs-input prs-variant-name',
          type: 'text',
          value: variantName,
          placeholder: t('historyVariantNamePlaceholder'),
          'aria-label': t('historyVariantName'),
          'aria-invalid': variantError !== null ? 'true' : 'false',
          'aria-describedby': 'prs-variant-name-hint',
          disabled: createBusy,
          autoComplete: 'off',
          spellCheck: false,
          onChange: function (event) {
            setVariantName(event && event.target ? String(event.target.value) : '');
            setVariantError(null);
          },
          onKeyDown: function (event) {
            if (!event || typeof event.key !== 'string') return;
            if (event.key === 'Enter') {
              if (typeof event.preventDefault === 'function') event.preventDefault();
              void submitCreate();
            } else if (event.key === 'Escape') {
              if (typeof event.preventDefault === 'function') event.preventDefault();
              cancelCreateForm();
            }
          },
        }),
      ),
      h('div', { className: 'prs-history-hint', id: 'prs-variant-name-hint', key: 'hint' }, t('historyVariantNameHint')),
      h('div', { className: 'prs-variant-branch', 'data-branch-preview': preview, key: 'preview' }, t('historyVariantBranch', variantName === '' ? '…' : variantName)),
      variantError !== null ? h('div', { className: 'prs-inline-error', role: 'alert', key: 'variant-error' }, variantError) : null,
      h(
        'div',
        { className: 'prs-form-actions', key: 'actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-btn-primary prs-variant-create',
            disabled: createBusy || locked,
            'aria-busy': createBusy ? 'true' : undefined,
            title: busy ? t('busyActions') : locked ? t('gitBusyActions') : t('historyVariantCreate'),
            onClick: function () {
              void submitCreate();
            },
          },
          createBusy ? t('historyVariantCreating') : t('historyVariantCreate'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-variant-cancel',
            disabled: createBusy,
            title: t('historyCancelTitle'),
            onClick: cancelCreateForm,
          },
          t('historyCancel'),
        ),
      ),
    );
  }

  function renderVariantItem(info) {
    if (!info || typeof info.name !== 'string') return null;
    const isCurrent = info.current === true || info.name === variantCurrent;
    const badges = [];
    if (info.name === variantBase) {
      badges.push(h('span', { className: 'prs-badge prs-badge-base', key: 'badge-base' }, t('historyBase')));
    }
    if (info.isVariant === true) {
      badges.push(h('span', { className: 'prs-badge prs-badge-variant', key: 'badge-variant' }, t('historyVariant')));
    }
    if (isCurrent) {
      badges.push(h('span', { className: 'prs-badge prs-badge-current', key: 'badge-current' }, t('historyCurrent')));
    }
    const switching = switchingBranch === info.name;
    const switchDisabled = actionsDisabled || isCurrent;
    let switchTitle;
    if (busy) switchTitle = t('busyActions');
    else if (locked) switchTitle = t('gitBusyActions');
    else switchTitle = t('historySwitchTitle', info.name);
    const metaParts = [];
    if (typeof info.shortSha === 'string' && info.shortSha !== '') metaParts.push(info.shortSha);
    if (typeof info.date === 'string' && info.date !== '') metaParts.push(prsHistoryShortDate(info.date, t('historyDateLocale')));
    // T5.5 m5: one subject vocabulary in the variant meta too — `deck: created` renders as «Создание деки», not raw.
    if (typeof info.subject === 'string' && info.subject !== '') metaParts.push(prsHistoryCommitLabel(info.subject, t));
    return h(
      'li',
      {
        key: 'variant-' + info.name,
        className: 'prs-variant' + (isCurrent ? ' prs-variant-current' : ''),
        'data-branch': info.name,
        'aria-current': isCurrent ? 'true' : undefined,
      },
      h(
        'div',
        { className: 'prs-variant-row' },
        h('span', { className: 'prs-variant-name' }, info.name),
        badges,
      ),
      metaParts.length > 0 ? h('div', { className: 'prs-variant-meta', title: metaParts.join(' · ') }, metaParts.join(' · ')) : null,
      isCurrent
        ? null
        : h(
            'div',
            { className: 'prs-variant-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prs-btn prs-btn-small prs-variant-switch',
                'data-switch-branch': info.name,
                disabled: switchDisabled,
                'aria-busy': switching ? 'true' : undefined,
                title: switchTitle,
                onClick: function () {
                  void switchBranch(info.name);
                },
              },
              switching ? t('historySwitching') : t('historySwitch'),
            ),
          ),
    );
  }

  function compareSideBlock(side, label, sideKey) {
    const info = side && typeof side === 'object' ? side : {};
    const available = info.available === true;
    const branchName = typeof info.branch === 'string' ? info.branch : typeof info.ref === 'string' ? info.ref : '';
    /* T5.5 M1: the compare grid + zoom prefer the hi-res render (`thumbLargeUrl`, 960–1280 px) when the
     * commit has it; the 320 px list cover stays the fallback (and is never used to size the dialog). */
    const largeOk =
      typeof info.thumbLargeUrl === 'string' && info.thumbLargeUrl !== '' && brokenThumbs[info.thumbLargeUrl] !== true;
    const imgUrl = largeOk ? info.thumbLargeUrl : typeof info.thumbUrl === 'string' ? info.thumbUrl : '';
    const canZoom = available && imgUrl !== '' && brokenThumbs[imgUrl] !== true;
    let frame;
    if (!available) {
      frame = h('div', { className: 'prs-compare-frame' }, h('span', { className: 'prs-compare-missing' }, t('historyCompareMissing')));
    } else if (canZoom) {
      // T5.4 M1: clicking the thumbnail opens the full-size overlay viewer (the button is the focus trigger).
      frame = h(
        'div',
        { className: 'prs-compare-frame' },
        h(
          'button',
          {
            type: 'button',
            className: 'prs-compare-zoom',
            'data-zoom-side': sideKey,
            title: t('historyZoomTitle'),
            'aria-label': t('historyZoomAria', label, branchName),
            onClick: function (event) {
              openZoom(info, label, event && event.currentTarget ? event.currentTarget : null);
            },
          },
          h('img', {
            className: 'prs-compare-img',
            src: prsAbsoluteUrl(imgUrl),
            alt: t('historyCompareSideAlt', label, branchName),
            draggable: false,
            'data-compare-side': sideKey,
            'data-hires': largeOk ? 'true' : undefined,
            onError: function () {
              markBroken(imgUrl);
            },
          }),
        ),
      );
    } else {
      frame = h('div', { className: 'prs-compare-frame' }, h('span', { className: 'prs-compare-missing' }, t('historyNoThumb')));
    }
    const metaParts = [];
    if (typeof info.shortSha === 'string' && info.shortSha !== '') metaParts.push(info.shortSha);
    if (typeof info.file === 'string' && info.file !== '') metaParts.push(info.file);
    // T5.4 M1: explicit base/current labels in the compare result (which side is the base branch, which is current).
    const sideBadges = [];
    if (branchName !== '' && branchName === variantBase) {
      sideBadges.push(h('span', { className: 'prs-badge prs-badge-base', key: 'side-base' }, t('historyBase')));
    }
    if (branchName !== '' && branchName === variantCurrent) {
      sideBadges.push(h('span', { className: 'prs-badge prs-badge-current', key: 'side-current' }, t('historyCurrent')));
    }
    return h(
      'div',
      { className: 'prs-compare-side', 'data-compare-side': sideKey, key: 'compare-side-' + sideKey },
      h(
        'div',
        { className: 'prs-compare-side-head' },
        h('span', { className: 'prs-badge' }, label),
        h('span', { className: 'prs-compare-branch', title: branchName }, branchName || '—'),
        sideBadges,
      ),
      h('div', { className: 'prs-compare-side-meta', title: metaParts.join(' · ') }, metaParts.join(' · ')),
      available && typeof info.title === 'string' && info.title !== '' ? h('div', { className: 'prs-compare-side-title prs-history-hint' }, info.title) : null,
      frame,
    );
  }

  function renderCompareForm() {
    const options = compareChoices.map(function (name) {
      return h('option', { key: 'opt-' + name, value: name }, name);
    });
    // T5.4 M1: the slide field is a <select> populated from `slides` = A∪B (returned by compare).
    // Until the first result (or on E402) the current/default slide stays as the only option.
    const slideChoices = [];
    const knownSlides = {};
    const rawSlides = compareResult && Array.isArray(compareResult.slides) ? compareResult.slides : [];
    for (let i = 0; i < rawSlides.length; i += 1) {
      const item = rawSlides[i];
      if (!item || typeof item.slideId !== 'string' || item.slideId === '' || knownSlides[item.slideId] === true) continue;
      knownSlides[item.slideId] = true;
      const marks = [];
      if (item.inA === true && item.inB === true) marks.push('A+B');
      else if (item.inA === true) marks.push('A');
      else if (item.inB === true) marks.push('B');
      const suffix = (typeof item.title === 'string' && item.title !== '' ? ' — ' + item.title : '') + (marks.length > 0 ? ' [' + marks.join('/') + ']' : '');
      slideChoices.push(h('option', { key: 'slide-opt-' + item.slideId, value: item.slideId }, item.slideId + suffix));
    }
    if (compareSlide !== '' && knownSlides[compareSlide] !== true) {
      slideChoices.unshift(h('option', { key: 'slide-opt-current', value: compareSlide }, compareSlide));
    }
    const submitDisabled = actionsDisabled || props.locked === true;
    return h(
      'div',
      { className: 'prs-compare-form', role: 'group', 'aria-label': t('historyCompareAria'), key: 'compare-form' },
      h(
        'div',
        { className: 'prs-form-row' },
        h('label', { className: 'prs-form-label', htmlFor: 'prs-compare-a' }, t('historyCompareA')),
        h(
          'select',
          {
            id: 'prs-compare-a',
            className: 'prs-input prs-compare-a',
            value: compareA,
            'aria-label': t('historyCompareA'),
            disabled: compareBusy || locked,
            onChange: function (event) {
              setCompareA(event && event.target ? String(event.target.value) : '');
              setCompareError(null);
            },
          },
          options,
        ),
      ),
      h(
        'div',
        { className: 'prs-form-row' },
        h('label', { className: 'prs-form-label', htmlFor: 'prs-compare-b' }, t('historyCompareB')),
        h(
          'select',
          {
            id: 'prs-compare-b',
            className: 'prs-input prs-compare-b',
            value: compareB,
            'aria-label': t('historyCompareB'),
            disabled: compareBusy || locked,
            onChange: function (event) {
              setCompareB(event && event.target ? String(event.target.value) : '');
              setCompareError(null);
            },
          },
          options,
        ),
      ),
      h(
        'div',
        { className: 'prs-form-row' },
        h('label', { className: 'prs-form-label', htmlFor: 'prs-compare-slide' }, t('historyCompareSlide')),
        h(
          'select',
          {
            id: 'prs-compare-slide',
            className: 'prs-input prs-compare-slide',
            value: compareSlide,
            'aria-label': t('historyCompareSlide'),
            disabled: compareBusy || locked,
            onChange: function (event) {
              setCompareSlide(event && event.target ? String(event.target.value) : '');
              setCompareError(null);
            },
          },
          slideChoices,
        ),
      ),
      compareError !== null ? h('div', { className: 'prs-inline-error', role: 'alert', key: 'compare-error' }, compareError) : null,
      h(
        'div',
        { className: 'prs-form-actions', key: 'compare-actions' },
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-btn-primary prs-compare-submit',
            disabled: submitDisabled || compareBusy,
            'aria-busy': compareBusy ? 'true' : undefined,
            title: busy ? t('busyActions') : locked ? t('gitBusyActions') : t('historyCompareTitle'),
            onClick: function () {
              void submitCompare();
            },
          },
          compareBusy ? t('historyComparing') : t('historyCompareAction'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-compare-cancel',
            disabled: compareBusy,
            title: t('historyCancelTitle'),
            onClick: cancelCompare,
          },
          t('historyCancel'),
        ),
      ),
    );
  }

  /**
   * T5.4 M1: text diff of the selected slide between A and B (A→B) under the two
   * thumbnails. Uses the same row classifier as the commit diff; empty → no-diff
   * message; `truncated:true` → «diff обрезан».
   */
  function renderCompareDiff() {
    if (!compareResult || compareResult.a === null || compareResult.b === null) return null;
    if (compareBusy) {
      return h('div', { className: 'prs-history-loading', role: 'status', 'aria-live': 'polite', key: 'compare-diff-loading' }, t('historyLoading'));
    }
    const diffText = typeof compareResult.diff === 'string' ? compareResult.diff : '';
    const rows = prsHistoryDiffRows(diffText);
    const files = [];
    const sides = [compareResult.a, compareResult.b];
    for (let i = 0; i < sides.length; i += 1) {
      const file = sides[i] && typeof sides[i].file === 'string' ? sides[i].file : '';
      if (file !== '' && files.indexOf(file) === -1) files.push(file);
    }
    return h(
      'div',
      { className: 'prs-diff prs-compare-diff', role: 'group', 'aria-label': t('historyCompareDiffAria'), 'data-compare-diff': 'true', key: 'compare-diff' },
      h(
        'div',
        { className: 'prs-diff-head', key: 'compare-diff-head' },
        h('span', { className: 'prs-diff-file', title: files.join(' ↔ ') }, files.length > 0 ? files.join(' ↔ ') : t('historyCompareDiffAria')),
        compareResult.truncated === true
          ? h('span', { className: 'prs-badge prs-diff-truncated', role: 'status', key: 'compare-truncated' }, t('historyDiffTruncated'))
          : null,
      ),
      h(
        'div',
        { className: 'prs-diff-body', role: 'region', 'aria-label': t('historyCompareDiffAria'), tabIndex: 0 },
        rows.length === 0
          ? h('div', { className: 'prs-empty' }, t('historyCompareNoDiff'))
          : h(
              'pre',
              { className: 'prs-diff-pre' },
              rows.map(function (row, index) {
                return h(
                  'div',
                  { key: 'compare-diff-row-' + index, className: 'prs-diff-row prs-diff-' + row.kind, 'data-kind': row.kind },
                  row.text === '' ? ' ' : row.text,
                );
              }),
            ),
      ),
    );
  }

  /**
   * T5.4 M1: full-size overlay viewer inside the page. `role=dialog` + `aria-modal`;
   * Esc and a click on the backdrop close it; Tab is trapped on the close button;
   * closing returns focus to the thumbnail trigger (see closeZoom).
   */
  function renderZoomOverlay() {
    if (zoom === null) return null;
    const z = zoom;
    const side = z.side && typeof z.side === 'object' ? z.side : {};
    const dialogLabel = t('historyZoomAria', z.label, z.branch);
    return h(
      'div',
      {
        className: 'prs-history-overlay',
        key: 'zoom-overlay',
        role: 'presentation',
        'data-zoom-overlay': 'true',
        onClick: onOverlayClick,
        onKeyDown: onOverlayKeyDown,
      },
      h(
        'div',
        {
          className: 'prs-history-overlay-card',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': dialogLabel,
          tabIndex: -1,
        },
        h(
          'div',
          { className: 'prs-history-overlay-head' },
          h('span', { className: 'prs-badge' }, z.label),
          h('span', { className: 'prs-compare-branch' }, z.branch || '—'),
          typeof z.title === 'string' && z.title !== '' ? h('span', { className: 'prs-history-overlay-title' }, z.title) : null,
          typeof side.shortSha === 'string' && side.shortSha !== '' ? h('span', { className: 'prs-commit-sha' }, side.shortSha) : null,
          h(
            'button',
            {
              type: 'button',
              className: 'prs-btn prs-btn-small prs-history-overlay-close',
              ref: zoomCloseRef,
              title: t('historyZoomClose'),
              'aria-label': t('historyZoomClose'),
              onClick: closeZoom,
            },
            t('historyZoomClose'),
          ),
        ),
        h('img', {
          className: 'prs-history-overlay-img',
          src: prsAbsoluteUrl(z.url),
          alt: dialogLabel,
          draggable: false,
        }),
      ),
    );
  }

  function renderVariants() {
    // T5.4 MIN-9: creating a variant is disabled in a detached HEAD (switch stays allowed).
    const createDisabled = actionsDisabled || creating || detachedNow;
    const createTitle = detachedNow
      ? t('historyDetachedCreateTitle')
      : busy
        ? t('busyActions')
        : locked
          ? t('gitBusyActions')
          : t('historyCreateVariant');
    let compareTitle;
    if (busy) compareTitle = t('busyActions');
    else if (locked) compareTitle = t('gitBusyActions');
    else compareTitle = t('historyCompareTitle');
    return h(
      'section',
      { className: 'prs-panel prs-history-section prs-history-variants', 'aria-label': t('historyVariantsAria'), key: 'variants' },
      h(
        'div',
        { className: 'prs-panel-head' },
        h('h3', { className: 'prs-history-subtitle' }, t('historyVariants')),
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-variant-new',
            disabled: createDisabled,
            'aria-disabled': detachedNow ? 'true' : undefined,
            title: createTitle,
            onClick: openCreateForm,
          },
          t('historyCreateVariant'),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-compare-open',
            disabled: actionsDisabled || compareOpen,
            title: compareTitle,
            onClick: openCompare,
          },
          t('historyCompare'),
        ),
      ),
      creating ? renderCreateForm() : null,
      compareOpen ? renderCompareForm() : null,
      compareResult !== null && compareResult.a !== null && compareResult.b !== null
        ? h(
            'div',
            { className: 'prs-compare-grid', role: 'group', 'aria-label': t('historyCompareAria'), key: 'compare-result' },
            compareSideBlock(compareResult.a, t('historyCompareA'), 'a'),
            compareSideBlock(compareResult.b, t('historyCompareB'), 'b'),
          )
        : null,
      renderCompareDiff(),
      branches.length === 0
        ? h('div', { className: 'prs-empty', key: 'no-variants' }, t('historyLoading'))
        : h(
            'ul',
            { className: 'prs-history-variants-list', role: 'list', 'aria-label': t('historyVariantsAria'), key: 'variant-list' },
            branches.map(function (info) {
              return renderVariantItem(info);
            }),
          ),
    );
  }

  function renderThumbFrame(url, caption, keySuffix) {
    /* T5.5 m4: skeleton until the thumbnail has loaded; no blank white frame. */
    const pending = typeof url === 'string' && url !== '' && brokenThumbs[url] !== true && loadedThumbs[url] !== true;
    return h(
      'div',
      { className: 'prs-changed-thumb', 'data-thumb': keySuffix, key: 'thumb-' + keySuffix },
      h(
        'div',
        { className: 'prs-changed-thumb-frame' },
        pending ? h('span', { className: 'prs-thumb-skeleton', 'aria-hidden': 'true', key: 'skeleton-' + keySuffix }) : null,
        thumbImage(url, caption, keySuffix, pending ? 'prs-thumb-waiting' : undefined),
      ),
      h('div', { className: 'prs-changed-thumb-caption' }, caption),
    );
  }

  function renderChangedSlide(slide, index, compact) {
    if (!slide || typeof slide.file !== 'string') return null;
    const selectable = typeof slide.slideId === 'string' && slide.slideId !== '' && !locked;
    const active = typeof slide.slideId === 'string' && slide.slideId !== '' && slide.slideId === selectedSlideId;
    const statusTone = slide.status === 'A' ? 'A' : slide.status === 'D' ? 'D' : 'M';
    const captionBefore = t('historyBefore');
    const captionAfter = t('historyAfter');
    const thumbs = [];
    // T5.5 m1: while the restore confirmation is open the before/after previews are hidden, so the
    // sticky target summary + confirm block fit on 1280×800 without cutting off the actions.
    if (compact !== true) {
      if (statusTone !== 'A') thumbs.push(renderThumbFrame(slide.thumbBeforeUrl, captionBefore, 'before'));
      if (statusTone !== 'D') thumbs.push(renderThumbFrame(slide.thumbAfterUrl, captionAfter, 'after'));
    }
    const children = [
      h(
        'div',
        { className: 'prs-changed-row', key: 'row' },
        h(
          'span',
          {
            className: 'prs-changed-status prs-changed-status-' + statusTone,
            title: t(prsHistoryStatusLabelKey(slide.status)),
            'aria-label': t(prsHistoryStatusLabelKey(slide.status)),
            key: 'status',
          },
          t(prsHistoryStatusKey(slide.status)),
        ),
        h(
          'span',
          { className: 'prs-changed-main', key: 'main' },
          h('span', { className: 'prs-changed-id' }, typeof slide.slideId === 'string' && slide.slideId !== '' ? slide.slideId : prsHistoryFileLabel(slide.file)),
          h('span', { className: 'prs-changed-title' }, typeof slide.title === 'string' && slide.title !== '' ? slide.title : '—'),
        ),
      ),
      thumbs.length > 0 ? h('div', { className: 'prs-changed-thumbs', key: 'thumbs' }, thumbs) : null,
    ];
    if (selectable) {
      return h(
        'button',
        {
          type: 'button',
          key: 'changed-' + slide.file + '-' + index,
          className: 'prs-changed-slide' + (active ? ' prs-changed-slide-active' : ''),
          'data-slide-id': slide.slideId,
          'data-status': statusTone,
          'aria-current': active ? 'true' : undefined,
          title: t('historyDiffAria') + ': ' + slide.file,
          onClick: function () {
            pickSlide(slide.slideId);
          },
        },
        children,
      );
    }
    return h(
      'div',
      {
        key: 'changed-' + slide.file + '-' + index,
        className: 'prs-changed-slide prs-changed-slide-static',
        'data-slide-id': typeof slide.slideId === 'string' ? slide.slideId : undefined,
        'data-status': statusTone,
        role: 'group',
        'aria-label': slide.file,
      },
      children,
    );
  }

  function renderDiff() {
    if (detailLoading) {
      return h('div', { className: 'prs-history-loading', role: 'status', 'aria-live': 'polite', key: 'diff-loading' }, t('historyLoading'));
    }
    if (detailError !== null) {
      return h('div', { className: 'prs-inline-error', role: 'alert', key: 'diff-error' }, detailError);
    }
    if (!slideDiff || typeof slideDiff !== 'object') {
      if (selectedSlideId !== null) return h('div', { className: 'prs-history-loading', role: 'status', key: 'diff-wait' }, t('historyLoading'));
      return null;
    }
    const rows = prsHistoryDiffRows(slideDiff.diff);
    return h(
      'div',
      { className: 'prs-diff', role: 'group', 'aria-label': t('historyDiffAria'), key: 'diff' },
      h(
        'div',
        { className: 'prs-diff-head', key: 'diff-head' },
        h('span', { className: 'prs-diff-file', title: slideDiff.file }, slideDiff.file),
        typeof slideDiff.status === 'string' && slideDiff.status !== ''
          ? h(
              'span',
              { className: 'prs-changed-status prs-changed-status-' + (slideDiff.status === 'A' ? 'A' : slideDiff.status === 'D' ? 'D' : 'M') },
              t(prsHistoryStatusKey(slideDiff.status)),
            )
          : null,
        slideDiff.truncated === true
          ? h('span', { className: 'prs-badge prs-diff-truncated', role: 'status', key: 'truncated' }, t('historyDiffTruncated'))
          : null,
      ),
      h(
        'div',
        { className: 'prs-diff-body', role: 'region', 'aria-label': t('historyDiffAria'), tabIndex: 0 },
        rows.length === 0
          ? h('div', { className: 'prs-empty' }, t('historyNoDiff'))
          : h(
              'pre',
              { className: 'prs-diff-pre' },
              rows.map(function (row, index) {
                return h(
                  'div',
                  {
                    key: 'diff-row-' + index,
                    className: 'prs-diff-row prs-diff-' + row.kind,
                    'data-kind': row.kind,
                  },
                  row.text === '' ? ' ' : row.text,
                );
              }),
            ),
      ),
    );
  }

  function renderDetail() {
    if (!detail) return null;
    const isHead = head !== null && detail.sha === head;
    const isService = prsHistoryIsService(detail);
    const shortSha = typeof detail.shortSha === 'string' && detail.shortSha !== '' ? detail.shortSha : String(detail.sha || '').slice(0, 7);
    const changed = Array.isArray(detail.changed) ? detail.changed : [];
    const changedSlides = Array.isArray(detail.changedSlides) ? detail.changedSlides : [];
    // T5.4 transparency: «показаны первые 200 из N» when the host capped the changed-slides list.
    const slidesTotal = typeof detail.changedSlidesTotal === 'number' && detail.changedSlidesTotal > changedSlides.length ? detail.changedSlidesTotal : changedSlides.length;
    const slidesTruncated = detail.changedSlidesTruncated === true;
    const slideFiles = {};
    for (let i = 0; i < changedSlides.length; i += 1) {
      if (changedSlides[i] && typeof changedSlides[i].file === 'string') slideFiles[changedSlides[i].file] = true;
    }
    const otherFiles = changed.filter(function (item) {
      return !!item && typeof item.path === 'string' && !(item.area === 'slide' && slideFiles[item.path] === true);
    });
    const shownOther = otherFiles.slice(0, 10);
    const otherMore = Math.max(0, otherFiles.length - shownOther.length);
    const isVariant = typeof detail.source === 'string' ? detail.source : prsHistorySourceOf(detail.subject);
    let returnTitle;
    let returnBlocked = false;
    if (isHead) {
      returnTitle = t('historyCurrentVersion');
      returnBlocked = true;
    } else if (isService) {
      // T5.4 M3: a thumbnails-only commit has no content to restore — the button is disabled with a reason.
      returnTitle = t('historyServiceNoRestoreTitle');
      returnBlocked = true;
    } else if (detachedNow) {
      // T5.4 MIN-9: restore is unavailable in a detached HEAD.
      returnTitle = t('historyDetachedRestoreTitle');
      returnBlocked = true;
    } else if (restoring) {
      // T5.4 M2: the main CTA is disabled while the inline confirmation is open.
      returnTitle = t('historyConfirmOpenTitle');
      returnBlocked = true;
    } else if (busy) returnTitle = t('busyActions');
    else if (locked) returnTitle = t('gitBusyActions');
    else returnTitle = t('historyReturnTitle', shortSha, detail.subject || '');
    const returnDisabled = returnBlocked || detailLoading || locked || restoreBusy || detail === null;
    return h(
      'section',
      { className: 'prs-panel prs-history-section prs-history-detail', 'aria-label': t('historyDetailAria'), key: 'detail', ref: detailSectionRef },
      h(
        'div',
        { className: 'prs-detail-head', key: 'detail-head' },
        sourceBadge(isVariant, 'detail'),
        h('strong', { className: 'prs-detail-subject' }, detail.subject || ''),
        // T5.5 m1: the sticky restore header always names the target commit (shortSha).
        h('span', { className: 'prs-commit-sha prs-detail-head-sha', title: detail.sha || '' }, shortSha),
      ),
      h(
        'div',
        { className: 'prs-detail-meta', key: 'detail-meta' },
        h('span', { className: 'prs-commit-sha' }, detail.shortSha || ''),
        detail.author ? h('span', null, detail.author) : null,
        detail.date ? h('span', { title: detail.date }, prsHistoryShortDate(detail.date, t('historyDateLocale'))) : null,
      ),
      detail.body ? h('div', { className: 'prs-detail-body', key: 'detail-body' }, detail.body) : null,
      isService
        ? h('div', { className: 'prs-service-note', role: 'note', key: 'service-note' }, t('historyServiceNote'))
        : null,
      h(
        'div',
        { className: 'prs-detail-section-head', key: 'changed-title-row' },
        h('h4', { className: 'prs-history-subtitle' }, t('historyChangedSlides')),
        slidesTruncated
          ? h('span', { className: 'prs-badge prs-slides-truncated', role: 'status', key: 'slides-truncated' }, t('historySlidesTruncated', changedSlides.length, slidesTotal))
          : null,
      ),
      changedSlides.length === 0
        ? h('div', { className: 'prs-empty', key: 'no-changed' }, t('historyNoChangedSlides'))
        : h(
            'div',
            { className: 'prs-changed-slides', role: 'list', 'aria-label': t('historyChangedSlides'), key: 'changed-slides' },
            changedSlides.map(function (slide, index) {
              return h('div', { role: 'listitem', key: 'changed-item-' + index }, renderChangedSlide(slide, index, restoring));
            }),
          ),
      renderDiff(),
      h(
        'div',
        { className: 'prs-history-files-block', key: 'files' },
        h('div', { className: 'prs-history-hint' }, t('historyChangedFiles', changed.length)),
        otherFiles.length > 0 ? h('h4', { className: 'prs-history-subtitle' }, t('historyOtherFiles')) : null,
        shownOther.length > 0
          ? h(
              'ul',
              { className: 'prs-history-files', 'aria-label': t('historyOtherFiles') },
              shownOther.map(function (item, index) {
                return h(
                  'li',
                  { className: 'prs-history-file', key: 'file-' + index },
                  h('span', { className: 'prs-changed-status prs-changed-status-' + (item.status === 'A' || item.status === 'D' ? item.status : 'M') }, String(item.status || 'M')),
                  h('span', { className: 'prs-history-file-path' }, item.path),
                );
              }),
              otherMore > 0 ? h('li', { className: 'prs-history-hint' }, t('historyMoreFiles', otherMore)) : null,
            )
          : null,
      ),
      h(
        'div',
        { className: 'prs-history-return', key: 'return' },
        isHead ? h('div', { className: 'prs-history-hint prs-history-current-note', key: 'head-note' }, t('historyCurrentVersion')) : null,
        // T5.5 m12: a disabled CTA states its reason as visible text (not only `title`) and drops the
        // generic scope line; the full restore scope stays next to an enabled CTA (T5.4 M2).
        returnBlocked
          ? h('div', { className: 'prs-history-return-reason', role: 'note', key: 'return-reason' }, returnTitle)
          : h('div', { className: 'prs-history-scope-hint', key: 'scope-hint' }, t('historyRestoreScopeHint')),
        h(
          'button',
          {
            type: 'button',
            className: 'prs-btn prs-btn-small prs-btn-danger prs-history-return-btn',
            ref: returnBtnRef,
            disabled: returnDisabled,
            'aria-busy': restoreBusy ? 'true' : undefined,
            'aria-disabled': returnBlocked || locked ? 'true' : undefined,
            title: returnTitle,
            onClick: openRestoreConfirm,
          },
          restoreBusy ? t('historyReturnPending') : t('historyReturn'),
        ),
        restoring
          ? h(
              'div',
              {
                className: 'prs-history-confirm',
                role: 'alertdialog',
                'aria-modal': 'false',
                'aria-label': t('historyConfirmAria'),
                'aria-labelledby': 'prs-restore-confirm-title',
                'aria-describedby': 'prs-restore-confirm-desc',
                key: 'confirm',
                ref: confirmRef,
              },
              // T5.4 M2: a duplicate target summary inside the confirmation (subject + shortSha) so the
              // target is visible at 1280 where the sticky detail head may have been scrolled past.
              h(
                'div',
                { className: 'prs-history-confirm-target', id: 'prs-restore-confirm-title', key: 'confirm-target' },
                sourceBadge(isVariant, 'confirm'),
                h('strong', { className: 'prs-history-confirm-subject' }, detail.subject || ''),
                h('span', { className: 'prs-commit-sha' }, shortSha),
              ),
              h('div', { className: 'prs-history-confirm-text', id: 'prs-restore-confirm-desc', key: 'confirm-text' }, t('historyConfirmText', shortSha, detail.subject || '')),
              h(
                'div',
                { className: 'prs-history-confirm-scope', key: 'confirm-scope' },
                t('historyRestoreScope', t('historyScopeRestored'), t('historyScopeUntouched')),
              ),
              h(
                'div',
                { className: 'prs-history-confirm-actions' },
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'prs-btn prs-btn-small prs-btn-danger prs-restore-confirm',
                    disabled: restoreBusy || locked,
                    'aria-busy': restoreBusy ? 'true' : undefined,
                    title: t('historyConfirmReturn'),
                    onClick: function () {
                      void confirmRestore();
                    },
                  },
                  restoreBusy ? t('historyReturnPending') : t('historyConfirmReturn'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    className: 'prs-btn prs-btn-small prs-restore-cancel',
                    ref: cancelRef,
                    disabled: restoreBusy,
                    title: t('historyConfirmCancel'),
                    onClick: cancelRestore,
                  },
                  t('historyConfirmCancel'),
                ),
              ),
            )
          : null,
      ),
    );
  }

  function renderCommitItem(commit, serviceRow) {
    if (!commit || typeof commit.sha !== 'string') return null;
    const selected = selectedSha === commit.sha;
    const source = typeof commit.source === 'string' ? commit.source : prsHistorySourceOf(commit.subject);
    const isHead = head !== null && commit.sha === head;
    const isServiceRow = serviceRow === true || prsHistoryIsService(commit);
    const rawSubject = typeof commit.subject === 'string' ? commit.subject : '';
    // T5.4 MIN-2: the list shows the prefix-less subject (the badge already carries the source)
    // and «Создание деки» for the root; the RAW subject stays in title/aria-label and the detail.
    const label = prsHistoryCommitLabel(rawSubject, t);
    const kind = typeof commit.kind === 'string' ? commit.kind : isServiceRow ? 'thumbnails' : 'source';
    const thumbBroken = brokenThumbs[commit.thumbUrl] === true;
    const hasThumb = typeof commit.thumbUrl === 'string' && commit.thumbUrl !== '' && !thumbBroken;
    const thumbLoaded = hasThumb && loadedThumbs[commit.thumbUrl] === true;
    const disabled = locked || restoreBusy || switchingBranch !== null || createBusy;
    return h(
      'li',
      { role: 'listitem', key: 'commit-' + commit.sha },
      h(
        'button',
        {
          type: 'button',
          className: 'prs-commit' + (selected ? ' prs-commit-active' : '') + (isServiceRow ? ' prs-commit-service' : ''),
          'data-sha': commit.sha,
          'data-source': source,
          'data-kind': kind,
          'data-service': isServiceRow ? 'true' : undefined,
          'aria-current': selected ? 'true' : undefined,
          'aria-label': t('historyCommitAria', commit.shortSha || '', rawSubject),
          title: disabled && (busy || locked) ? (busy ? t('busyActions') : t('gitBusyActions')) : rawSubject,
          disabled: disabled,
          onClick: function () {
            selectCommit(commit.sha);
          },
        },
        h(
          'span',
          { className: 'prs-commit-thumb' },
          hasThumb && !thumbLoaded ? h('span', { className: 'prs-thumb-skeleton', 'aria-hidden': 'true', key: 'thumb-skeleton' }) : null,
          hasThumb
            ? h('img', {
                key: 'thumb-img',
                className: thumbLoaded ? undefined : 'prs-thumb-waiting',
                src: prsAbsoluteUrl(commit.thumbUrl),
                alt: '',
                loading: 'lazy',
                draggable: false,
                onLoad: function () {
                  markLoaded(commit.thumbUrl);
                },
                onError: function () {
                  markBroken(commit.thumbUrl);
                },
              })
            : h('span', { className: 'prs-commit-thumb-missing' }, t('historyNoThumb')),
        ),
        h(
          'span',
          { className: 'prs-commit-body' },
          h(
            'span',
            { className: 'prs-commit-line' },
            sourceBadge(source, 'commit'),
            isServiceRow ? h('span', { className: 'prs-service-badge', title: t('historyServiceNote') }, t('historyServiceBadge')) : null,
            h('span', { className: 'prs-commit-subject', title: rawSubject }, label),
          ),
          h(
            'span',
            { className: 'prs-commit-meta' },
            h('span', { className: 'prs-commit-sha', title: commit.sha }, commit.shortSha || String(commit.sha).slice(0, 7)),
            commit.date ? h('span', { className: 'prs-commit-date', title: commit.date }, prsHistoryShortDate(commit.date, t('historyDateLocale'))) : null,
            // T5.4 MIN-2: HEAD lives in the meta line (not as a prefix next to the subject).
            isHead ? h('span', { className: 'prs-head-badge', title: t('historyHead') }, t('historyHead')) : null,
          ),
        ),
      ),
    );
  }

  function renderHistoryList() {
    if (commits.length === 0) {
      return h('div', { className: 'prs-empty', key: 'empty-commits' }, loading || awaitingGitBusy ? t('historyLoading') : t('historyEmpty'));
    }
    if (sourceCommits.length === 0) {
      return h('div', { className: 'prs-empty', key: 'empty-source-commits' }, t('historyNoSourceCommits'));
    }
    return h(
      'ul',
      { className: 'prs-history-commits', role: 'list', 'aria-label': t('historyListAria'), key: 'commit-list' },
      sourceCommits.map(function (commit) {
        return renderCommitItem(commit, false);
      }),
    );
  }

  /**
   * T5.4 M3: service commits (actual paths only `thumbnails/`) live in a separate,
   * subdued group collapsed by default under «Показать служебные (N)». They stay
   * selectable (detail explains «только миниатюры…», the return button is disabled).
   */
  function renderServiceCommits() {
    if (serviceCommits.length === 0) return null;
    const count = serviceCommits.length;
    return h(
      'div',
      { className: 'prs-history-service-block', key: 'service-block' },
      h(
        'button',
        {
          type: 'button',
          className: 'prs-btn prs-btn-small prs-history-service-toggle',
          'aria-expanded': showService ? 'true' : 'false',
          'aria-controls': 'prs-history-service-list',
          'data-service-count': count,
          title: showService ? t('historyHideService', count) : t('historyShowService', count),
          onClick: function () {
            setShowService(function (prev) {
              return prev !== true;
            });
          },
        },
        showService ? t('historyHideService', count) : t('historyShowService', count),
      ),
      showService
        ? h(
            'ul',
            {
              id: 'prs-history-service-list',
              className: 'prs-history-commits prs-history-service-commits',
              role: 'list',
              'aria-label': t('historyServiceAria'),
              key: 'service-list',
            },
            serviceCommits.map(function (commit) {
              return renderCommitItem(commit, true);
            }),
          )
        : null,
    );
  }

  const children = [renderHeader()];
  if (detachedNow && !degradedNow && error === null) {
    children.push(h('div', { className: 'prs-history-detached-note', role: 'status', key: 'detached-note' }, t('historyDetachedNote')));
  }
  if (degradedNow) {
    children.push(renderDegraded());
  } else if (error !== null) {
    children.push(renderErrorBlock());
  } else {
    children.push(renderVariants());
    const totalShown = commits.length;
    const limitNow = limit;
    let paginationText = '';
    // T5.5 m5: a lone `deck: created` commit has nothing to paginate — show the «how history fills up» hint instead.
    if (totalShown > 0 && !onlyRootCreated) {
      if (hasMore) {
        // T5.4 M4: «Показаны последние N из ≥M» / at the 200 cap «Доступны последние 200».
        paginationText = limitNow >= 200 ? t('historyLimitReached') : t('historyShownOfMore', totalShown, totalShown + 1);
      } else {
        paginationText = t('historyShownOf', totalShown, totalShown);
      }
    }
    children.push(
      h(
        'section',
        { className: 'prs-panel prs-history-section prs-history-commits-section', 'aria-label': t('historyListAria'), key: 'history' },
        h(
          'div',
          { className: 'prs-panel-head' },
          // T5.4 MIN-1: one «История» heading per panel — the list section below is «Коммиты».
          h('h3', { className: 'prs-history-subtitle' }, t('historyCommits')),
          paginationText !== ''
            ? h('span', { className: 'prs-panel-meta prs-history-pagination', key: 'pagination', role: 'status', 'aria-live': 'polite' }, paginationText)
            : null,
        ),
        loading && commits.length === 0 ? h('div', { className: 'prs-history-loading', role: 'status', 'aria-live': 'polite' }, t('historyLoading')) : null,
        renderHistoryList(),
        onlyRootCreated
          ? h('div', { className: 'prs-history-hint prs-history-empty-hint', role: 'note', key: 'empty-hint' }, t('historyEmptyHint'))
          : null,
        renderServiceCommits(),
        hasMore && limitNow < 200
          ? h(
              'div',
              { className: 'prs-history-more-row', key: 'show-more-row' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'prs-btn prs-btn-small prs-history-more',
                  disabled: loading || locked,
                  'aria-busy': loading ? 'true' : undefined,
                  title: busy ? t('busyActions') : locked ? t('gitBusyActions') : t('historyShowMoreTitle'),
                  onClick: function () {
                    void showMore();
                  },
                },
                loading ? t('historyShowMoreBusy') : t('historyShowMore'),
              ),
              // T5.5 m13: the «Показаны последние N из M» counter sits next to the «Показать ещё» button as well.
              paginationText !== '' ? h('span', { className: 'prs-history-more-count', key: 'more-count' }, paginationText) : null,
            )
          : null,
      ),
    );
    if (selectedSha !== null && detail === null && detailLoading) {
      children.push(h('div', { className: 'prs-history-loading', role: 'status', 'aria-live': 'polite', key: 'detail-loading' }, t('historyLoading')));
    } else if (selectedSha !== null && detail === null && detailError !== null) {
      children.push(h('div', { className: 'prs-inline-error', role: 'alert', key: 'detail-error' }, detailError));
    } else if (detail !== null) {
      children.push(renderDetail());
    } else if (selectedSha === null) {
      children.push(h('div', { className: 'prs-history-hint', key: 'select-hint' }, t('historySelectCommit')));
    }
  }
  // T5.4 M1: the full-size compare overlay is rendered last, above the whole panel (position: fixed).
  children.push(renderZoomOverlay());

  return h(
    'div',
    {
      className: 'prs-panel prs-history',
      key: 'history-content',
    },
    children,
  );
}
