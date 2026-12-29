/**
 * Browser stand for T4.2 canvas-text tests (Playwright, no DSH, no React):
 * concatenates the REAL `src/client/canvas-text/**` fragments (sanitizer,
 * DOM→editables mapping, list ops, feature, registration) with a tiny runtime
 * that mirrors the T4.1 seam contract:
 *
 *   - a real shadow root with the host-compiled slide HTML (from
 *     `prs_slide_preview`), including its styles;
 *   - a `surface` object with `getState/applyOps/holdPreview/setEditing/
 *     claimClick/notify/t/focusSource/select`; `applyOps` calls the REAL host
 *     (`prs_slide_patch` via `window.__prsHostCall`, exposed with
 *     `page.exposeFunction`) and updates source/hash/elements/editables/boxes;
 *   - `holdPreview` semantics: while the hold counter > 0 the host html is
 *     remembered and the DOM is NOT replaced; `release()` applies the latest
 *     html by rebuilding the shadow slide (and re-installing the feature, like
 *     T4.1's html-change effect);
 *   - `setEditing` toggles `state.editing`; notices are recorded.
 *
 * It is a test stand, not the DSH page: there is no lint panel, bridge or
 * CodeMirror, but every DOM event goes through the real feature listeners and
 * every write goes through the real host validation/compile/write path.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { REPO_ROOT } from './helpers';

const CT_DIR = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'canvas-text');

const STAND_RUNTIME = String.raw`
(function () {
  var hostEl = null;
  var shadowRoot = null;
  var overlayEl = null;
  var bodyHost = null;
  var slideEl = null;
  var disposeFeature = null;
  var holdCount = 0;
  var pendingHtml = null;
  var state = {
    deckId: null,
    slideId: null,
    layout: '',
    layoutInfo: null,
    source: '',
    hash: '',
    elements: [],
    editables: [],
    boxes: {},
    selected: [],
    busy: false,
    readOnly: false,
    pending: false,
    editing: false,
    html: '',
  };
  var calls = { applyOps: [], hold: 0, release: 0, setEditing: [], claimClick: 0, focusSource: 0, select: 0 };
  var notices = [];

  function installCanvasText(surface) {
    var captured = typeof window !== 'undefined' && typeof window.__prsInstallCanvasTextCaptured === 'function' ? window.__prsInstallCanvasTextCaptured : null;
    if (captured) return captured(surface);
    return prsInstallCanvasText(surface);
  }

  function tr(key) {
    var args = Array.prototype.slice.call(arguments, 1);
    var dict = typeof window !== 'undefined' && window.__prsTranslations ? window.__prsTranslations : null;
    var extra = typeof prsExtensions !== 'undefined' && prsExtensions.extraDict && prsExtensions.extraDict.ru ? prsExtensions.extraDict.ru : {};
    var tpl = dict && Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : Object.prototype.hasOwnProperty.call(extra, key) ? extra[key] : key;
    for (var i = 0; i < args.length; i += 1) tpl = tpl.split('{' + i + '}').join(String(args[i]));
    return tpl;
  }

  function parseHtml(html) {
    var doc = new DOMParser().parseFromString(html, 'text/html');
    var styles = [];
    var nodes = doc.querySelectorAll('style');
    for (var i = 0; i < nodes.length; i += 1) styles.push(nodes[i].textContent || '');
    var slide = doc.querySelector('.prs-slide');
    return { styles: styles, slideHtml: slide ? slide.outerHTML : '<div class="prs-slide"></div>' };
  }

  var OVERLAY_CSS = [
    '.prs-slide { width: 1920px; height: 1080px; }',
    '[data-id] { cursor: pointer; }',
    '.prs-slide.prs-editing [data-id] { outline: 4px solid #16a34a; outline-offset: 6px; border-radius: 4px; }',
    '.prs-slide [contenteditable="true"] { cursor: text; }',
    '.prs-canvas-overlay { position: absolute; inset: 0; pointer-events: none; }',
  ].join('\n');

  function makeSurface() {
    return {
      shadowRoot: shadowRoot,
      slideEl: slideEl,
      overlayEl: overlayEl,
      getScale: function () { return 1; },
      getState: function () {
        return Object.assign({}, state, { elements: state.elements, editables: state.editables });
      },
      applyOps: applyOps,
      saveSource: function () { return Promise.resolve({ ok: false, error: { code: 'E410', message: 'not used in the canvas-text stand' } }); },
      select: function () { calls.select += 1; },
      focusSource: function () { calls.focusSource += 1; },
      notify: function (kind, text) { notices.push({ kind: kind === 'error' ? 'error' : 'info', text: String(text == null ? '' : text) }); },
      t: tr,
      setEditing: function (value) {
        state.editing = value === true;
        calls.setEditing.push(value === true);
        if (slideEl && slideEl.classList && typeof slideEl.classList.toggle === 'function') {
          try { slideEl.classList.toggle('prs-editing', value === true); } catch (e) { /* class toggle is best-effort */ }
        }
      },
      isEditing: function () { return state.editing; },
      claimClick: function () { calls.claimClick += 1; },
      holdPreview: function () {
        holdCount += 1;
        calls.hold += 1;
        var released = false;
        return function release() {
          if (released) return;
          released = true;
          holdCount = Math.max(0, holdCount - 1);
          calls.release += 1;
          if (holdCount === 0 && pendingHtml) {
            var html = pendingHtml;
            pendingHtml = null;
            renderHtml(html);
          }
        };
      },
    };
  }

  function renderHtml(html) {
    state.html = html;
    if (disposeFeature) {
      try { disposeFeature(); } catch (e) { /* keep re-rendering */ }
      disposeFeature = null;
    }
    state.editing = false;
    var parsed = parseHtml(html);
    while (shadowRoot.firstChild) shadowRoot.removeChild(shadowRoot.firstChild);
    for (var i = 0; i < parsed.styles.length; i += 1) {
      var st = document.createElement('style');
      st.textContent = parsed.styles[i];
      shadowRoot.appendChild(st);
    }
    var ovStyle = document.createElement('style');
    ovStyle.textContent = OVERLAY_CSS;
    shadowRoot.appendChild(ovStyle);
    var stage = document.createElement('div');
    stage.className = 'prs-canvas-stage-root';
    bodyHost = document.createElement('div');
    bodyHost.className = 'prs-shadow-body';
    // Trusted compiler output from the real host (same as T4.1's dangerouslySetInnerHTML); tests never paste here.
    bodyHost.innerHTML = parsed.slideHtml;
    overlayEl = document.createElement('div');
    overlayEl.className = 'prs-canvas-overlay';
    stage.appendChild(bodyHost);
    stage.appendChild(overlayEl);
    shadowRoot.appendChild(stage);
    slideEl = bodyHost.querySelector('.prs-slide');
    disposeFeature = installCanvasText(makeSurface());
  }

  async function applyOps(ops, opts) {
    calls.applyOps.push({ ops: JSON.parse(JSON.stringify(ops)), opts: opts || {} });
    state.pending = true;
    var env;
    try {
      env = await window.__prsHostCall('prs_slide_patch', { deckId: state.deckId, slideId: state.slideId, ops: ops, baseHash: state.hash });
    } catch (error) {
      state.pending = false;
      return { ok: false, error: { code: 'E410', message: String(error && error.message ? error.message : error) } };
    }
    state.pending = false;
    if (env && env.ok === true) {
      state.source = env.source;
      state.hash = env.hash;
      state.elements = env.elements || [];
      state.editables = env.editables || [];
      state.boxes = env.boxes || {};
      state.layoutInfo = env.layoutInfo || null;
      state.layout = env.layout || state.layout;
      if (typeof env.html === 'string' && env.html !== '') {
        if (holdCount > 0) pendingHtml = env.html;
        else renderHtml(env.html);
      }
    }
    return env;
  }

  function reinstall() {
    if (disposeFeature) {
      var old = disposeFeature;
      disposeFeature = null;
      try { old(); } catch (e) { /* dispose is best-effort */ }
    }
    disposeFeature = installCanvasText(makeSurface());
  }

  window.__prsStand = {
    open: async function (config) {
      hostEl = document.getElementById(config.hostId || 'canvas-host');
      shadowRoot = hostEl.shadowRoot || hostEl.attachShadow({ mode: 'open' });
      state.deckId = config.deckId;
      state.slideId = config.slideId;
      var env = await window.__prsHostCall('prs_slide_preview', { deckId: state.deckId, slideId: state.slideId });
      if (!env || env.ok !== true) throw new Error('preview failed: ' + JSON.stringify(env && env.error ? env.error : env));
      state.source = env.source;
      state.hash = env.hash;
      state.elements = env.elements || [];
      state.editables = env.editables || [];
      state.boxes = env.boxes || {};
      state.layoutInfo = env.layoutInfo || null;
      state.layout = env.layout || '';
      renderHtml(env.html);
      return { ok: true, source: state.source, hash: state.hash, elementCount: state.elements.length, editableCount: state.editables.length };
    },
    reinstall: reinstall,
    snapshot: function () {
      return {
        state: { deckId: state.deckId, slideId: state.slideId, source: state.source, hash: state.hash, elements: state.elements, editables: state.editables, busy: state.busy, readOnly: state.readOnly, pending: state.pending, editing: state.editing, holdCount: holdCount },
        calls: calls,
        notices: notices,
      };
    },
    nodes: function () { return { hostEl: hostEl, shadowRoot: shadowRoot, slideEl: slideEl }; },
    active: function () {
      var el = shadowRoot ? shadowRoot.activeElement : null;
      if (!el) return null;
      return {
        tag: String(el.localName || '').toLowerCase(),
        id: el.getAttribute('data-id'),
        contentEditable: el.getAttribute('contenteditable'),
        spellcheck: el.getAttribute('spellcheck'),
        ariaLabel: el.getAttribute('aria-label'),
        editingClass: el.classList.contains('prs-editing'),
        text: el.textContent,
        html: el.innerHTML,
      };
    },
    resetCalls: function () {
      calls.applyOps = [];
      calls.hold = 0;
      calls.release = 0;
      calls.setEditing = [];
      calls.claimClick = 0;
      calls.focusSource = 0;
      calls.select = 0;
      notices.length = 0;
    },
    setFlags: function (flags) {
      if (flags && typeof flags.busy === 'boolean') state.busy = flags.busy;
      if (flags && typeof flags.readOnly === 'boolean') state.readOnly = flags.readOnly;
    },
    notice: function () { return notices.length > 0 ? notices[notices.length - 1] : null; },
    sanitize: function (html) { return prsCtSanitize(html, { preserveLists: false }); },
  };
})();
`;

/** Full script source for `page.addScriptTag` — real feature fragments + the stand runtime. */
export function buildCanvasTextStandScript(): string {
  const fragments = readdirSync(CT_DIR)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => readFileSync(join(CT_DIR, name), 'utf8'));
  const preamble = [
    'const prsExtensions = { bridge: null, canvasFeatures: [], history: null, historyHook: null, extraDict: { ru: {}, en: {} } };',
  ].join('\n');
  return [preamble, ...fragments, STAND_RUNTIME].join('\n\n');
}

/** The stand runtime alone (for the real-dist screenshot stand, where the feature comes from dist/client.js). */
export function canvasTextStandRuntime(): string {
  return STAND_RUNTIME;
}

/** The real sanitizer only (feature runtime not needed): loads fragments, exposes helpers on window.__prsCt. */
export function buildSanitizerProbeScript(): string {
  const files = ['sanitize.js', 'list-ops.js', 'dom-map.js'];
  const source = files.map((name) => readFileSync(join(CT_DIR, name), 'utf8')).join('\n\n');
  return source + '\n\nwindow.__prsCt = { prsCtSanitize: prsCtSanitize, prsCtSanitizeText: prsCtSanitizeText, prsCtIsSafeHref: prsCtIsSafeHref, prsCtNextListItemId: prsCtNextListItemId, prsCtBuildListSplitOp: prsCtBuildListSplitOp, prsCtBuildListItemRemoveOp: prsCtBuildListItemRemoveOp, prsCtEffectiveContentRange: prsCtEffectiveContentRange, prsCanvasTextResolveEditable: prsCanvasTextResolveEditable, prsCanvasTextDescribeEditable: prsCanvasTextDescribeEditable, prsCtIsTopLevelListItem: prsCtIsTopLevelListItem, prsCtIsInteractiveTarget: prsCtIsInteractiveTarget };\n';
}
