/* global ResizeObserver, React, createPortal, h */
/*
 * Shadow DOM canvas for the host-rendered static slide (T2.3, rebuilt in T4.1
 * as the stage-4 canvas seam).
 *
 * The slide HTML/CSS comes from the host (compiler output with Shiki/KaTeX/
 * Mermaid already baked in). The client only inserts it:
 *   host div (1920x1080) -> attachShadow({mode:'open'}) -> React portal into
 *   the shadow root: one <style> per document style (in order), the overlay
 *   CSS, `.prs-canvas-stage-root` with `.prs-shadow-body` (the `.prs-slide`
 *   via dangerouslySetInnerHTML) and `.prs-canvas-overlay` (absolute, inset 0,
 *   pointer-events none; children enable pointer events themselves; coordinates
 *   are canvas px 1920×1080). Nothing is injected into the light DOM.
 *
 * T4.1 canvas seam (`prsExtensions.canvasFeatures`): after the shadow root and
 * the slide content are mounted, every `{id, install(surface)}` entry is called
 * in array order with the `surface` object (see README). Returned disposers are
 * called (reverse order) on html/slideId/readOnly/busy change and on unmount;
 * `overlayEl` is cleared before each install. A throwing `install` disables only
 * that feature (error goes to the page notice) — the canvas never breaks.
 * Future features (T4.2–T4.4) must not listen to `click` for selection: this
 * file owns selection/click; they use pointerdown/dblclick/keydown/etc.
 *
 * Click rules (T4.1): readOnly -> preventDefault + return; `isEditing()` ->
 * preventDefault + return; a claimed click (`claimClick()`) -> preventDefault +
 * reset + return; otherwise resolve `[data-id]` via `event.composedPath()`
 * (with a `closest` fallback), call `onPick(id, additive)` and, for a
 * non-additive id, `onFocusSource(id)` (the page opens the «Код» tab and
 * reveals the element's sourceRange). A click on empty space reports
 * `onPick(null, false)`.
 *
 * T7.4 m9: the state FRAMES in PRS_OVERLAY_CSS are DSH tokens, not literal hex:
 *   - selection  -> var(--dsw-alias-brand-primary)  (live light: near-black brand, 18.9:1 on white);
 *   - focus and active editing -> color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%,
 *     var(--dsw-alias-brand-primary))             (live light: deep green, 4.14:1 on white);
 *   - highlight  -> color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%,
 *     var(--dsw-alias-brand-primary))             (live light: dark amber, 3.92:1 on white).
 * The raw success/warn tokens are too light for a frame on a white slide (2.23:1 / 2.15:1),
 * hence the brand mix. The tokens inherit into the shadow root from the DSH page (the
 * `:host { all: initial }` reset does not touch custom properties). Literal colors remain
 * ONLY in PRS_OVERLAY_CSS for the non-state overlay drawing (accent blue drop lines /
 * drag ghost / handle ring / bar background, orange handle dot + guides, white halo and
 * hint plate, dark amber hint text + L013 badge). The rest of the UI uses DSH alias
 * tokens from 40-page.js / 45-editor-pane.js.
 */

/*
 * Overlay CSS lives inside the shadow root, after the slide's own styles. Order
 * matters: `prs-highlighted` is last and wins, and the T4.7b editing rules come
 * after the selection/focus rules so that during editing only the active
 * contenteditable is framed (M7).
 *
 * T4.7b M5 — everything is sized in SCREEN px: `--prs-inv-scale` (= 1 / canvas
 * scale) is set inline on the shadow host by ShadowSlide (and refreshed on
 * every ResizeObserver-driven scale change) and, for standalone feature
 * harnesses, by free-box/dnd on the overlay. `calc(Npx * var(--prs-inv-scale, 1))`
 * therefore stays N screen px at scale 0.25/0.5/1/2. Features additionally set
 * explicit inline canvas-px sizes from `getScale()` (handles, guides, bars,
 * ghosts, insertion lines); the CSS values here are the defaults/fallbacks and
 * cover the T4.1 selection/focus/editing frames (which are not feature nodes).
 *
 * T4.7b M6 — contrast: the bar is white text on blue (5.12:1), the hint is dark
 * amber on white (5.03:1); selection/focus/highlight frames are a
 * double contour (coloured outline + white box-shadow halo) so they stay
 * visible on blue accent elements too. T7.4 m9: the outline colours of the
 * state frames are DSH tokens (see above) and keep ≥ 3:1 on a white slide;
 * literal colours remain ONLY in this block for the non-state overlay drawing
 * (accent blue, orange, white, dark amber) — the exact hex values live only
 * inside the CSS strings below (ui-structure pins the four-hex set and the
 * token-based frame recipes; client-tokens pins the contrast on live tokens).
 */
const PRS_OVERLAY_CSS = [
  ':host { all: initial; display: block; }',
  '.prs-slide { width: 1920px; height: 1080px; }',
  '.prs-canvas-stage-root { position: relative; width: 1920px; height: 1080px; }',
  '.prs-shadow-body { width: 1920px; height: 1080px; }',
  '.prs-canvas-overlay { position: absolute; inset: 0; z-index: 5; pointer-events: none; }',
  '[data-id] { cursor: pointer; }',
  /* T7.4 m9: state frames come from DSH tokens, not literal hex: selection = brand;
     focus/editing = success mixed with brand; highlight = warn mixed with brand (≥ 3:1 on white). */
  '[data-id].prs-selected { outline: calc(4px * var(--prs-inv-scale, 1)) solid var(--dsw-alias-brand-primary); outline-offset: calc(6px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); box-shadow: 0 0 0 calc(3px * var(--prs-inv-scale, 1)) #ffffff; }',
  '.prs-slide .prs-selected:not([data-id]) { outline: calc(4px * var(--prs-inv-scale, 1)) solid var(--dsw-alias-brand-primary); outline-offset: calc(6px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); box-shadow: 0 0 0 calc(3px * var(--prs-inv-scale, 1)) #ffffff; }',
  '[data-id].prs-focused { outline: calc(4px * var(--prs-inv-scale, 1)) solid color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, var(--dsw-alias-brand-primary)); outline-offset: calc(8px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); box-shadow: 0 0 0 calc(3px * var(--prs-inv-scale, 1)) #ffffff; }',
  '[data-id].prs-highlighted { outline: calc(4px * var(--prs-inv-scale, 1)) dashed color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); outline-offset: calc(8px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); box-shadow: 0 0 0 calc(3px * var(--prs-inv-scale, 1)) #ffffff; }',
  '.prs-slide .prs-highlighted:not([data-id]) { outline: calc(4px * var(--prs-inv-scale, 1)) dashed color-mix(in srgb, var(--dsw-alias-state-warn-primary) 70%, var(--dsw-alias-brand-primary)); outline-offset: calc(8px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); box-shadow: 0 0 0 calc(3px * var(--prs-inv-scale, 1)) #ffffff; }',
  /* T4.7b M7: only the active contenteditable (`.prs-editing` on the element) is framed in editing mode — success-mix DASHED 3px @6px; `.prs-focused` stays success-mix SOLID 4px @8px. Every other [data-id] has no frame while editing. */
  '.prs-slide.prs-editing [data-id]:not(.prs-editing) { outline: none; box-shadow: none; }',
  '.prs-slide.prs-editing [data-id].prs-editing { outline: calc(3px * var(--prs-inv-scale, 1)) dashed color-mix(in srgb, var(--dsw-alias-state-success-primary) 70%, var(--dsw-alias-brand-primary)); outline-offset: calc(6px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); box-shadow: 0 0 0 calc(3px * var(--prs-inv-scale, 1)) #ffffff; }',
  /* Stage-4 overlay primitives: sizes are screen px via --prs-inv-scale; features also set inline canvas-px sizes from getScale(). */
  '.prs-drop-before { position: absolute; height: calc(3px * var(--prs-inv-scale, 1)); margin-top: calc(-1.5px * var(--prs-inv-scale, 1)); border-radius: calc(2px * var(--prs-inv-scale, 1)); background: #2563eb; box-shadow: 0 0 0 calc(1px * var(--prs-inv-scale, 1)) #ffffff; pointer-events: none; }',
  '.prs-drop-after { position: absolute; height: calc(3px * var(--prs-inv-scale, 1)); margin-top: calc(-1.5px * var(--prs-inv-scale, 1)); border-radius: calc(2px * var(--prs-inv-scale, 1)); background: #2563eb; box-shadow: 0 0 0 calc(1px * var(--prs-inv-scale, 1)) #ffffff; pointer-events: none; }',
  '.prs-drag-ghost { position: absolute; border: calc(2px * var(--prs-inv-scale, 1)) dashed #2563eb; border-radius: calc(4px * var(--prs-inv-scale, 1)); background: transparent; box-shadow: 0 0 0 calc(2px * var(--prs-inv-scale, 1)) #ffffff; box-sizing: border-box; pointer-events: none; }',
  /* T4.7b M5/M11: the handle element is the transparent HIT area (24 screen px, set inline); the visible 14-screen-px dot is its child; both are focusable buttons. */
  '.prs-free-handle { position: absolute; background: transparent; border: 0; padding: 0; box-sizing: border-box; pointer-events: auto; }',
  '.prs-free-handle-dot { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: calc(14px * var(--prs-inv-scale, 1)); height: calc(14px * var(--prs-inv-scale, 1)); border: calc(2px * var(--prs-inv-scale, 1)) solid #2563eb; border-radius: 50%; background: #e67e22; box-sizing: border-box; pointer-events: none; }',
  '.prs-free-handle:focus-visible { outline: none; }',
  '.prs-free-handle:focus-visible .prs-free-handle-dot { outline: calc(2px * var(--prs-inv-scale, 1)) solid #2563eb; outline-offset: calc(2px * var(--prs-inv-scale, 1)); box-shadow: 0 0 0 calc(3px * var(--prs-inv-scale, 1)) #ffffff; }',
  '.prs-free-handle-nw, .prs-free-handle-sw { cursor: nwse-resize; }',
  '.prs-free-handle-ne, .prs-free-handle-se { cursor: nesw-resize; }',
  '.prs-free-handle-n, .prs-free-handle-s { cursor: ns-resize; }',
  '.prs-free-handle-e, .prs-free-handle-w { cursor: ew-resize; }',
  '.prs-free-guide-v { position: absolute; top: 0; width: calc(2px * var(--prs-inv-scale, 1)); height: 1080px; background: #e67e22; pointer-events: none; }',
  '.prs-free-guide-h { position: absolute; left: 0; height: calc(2px * var(--prs-inv-scale, 1)); width: 1920px; background: #e67e22; pointer-events: none; }',
  '.prs-free-bar { position: absolute; display: flex; align-items: center; gap: calc(8px * var(--prs-inv-scale, 1)); padding: calc(4px * var(--prs-inv-scale, 1)) calc(10px * var(--prs-inv-scale, 1)); border-radius: calc(6px * var(--prs-inv-scale, 1)); background: #2563eb; color: #ffffff; font: 600 calc(12px * var(--prs-inv-scale, 1))/1.2 ui-monospace, monospace; white-space: nowrap; pointer-events: auto; }',
  '.prs-free-hint { position: absolute; padding: calc(4px * var(--prs-inv-scale, 1)) calc(10px * var(--prs-inv-scale, 1)); border: calc(1px * var(--prs-inv-scale, 1)) dashed #b45309; border-radius: calc(6px * var(--prs-inv-scale, 1)); background: #ffffff; color: #b45309; font: 500 calc(12px * var(--prs-inv-scale, 1))/1.2 ui-monospace, monospace; white-space: nowrap; pointer-events: none; }',
  '.prs-free-unlock { color: inherit; background: transparent; border: calc(1px * var(--prs-inv-scale, 1)) solid currentColor; border-radius: calc(4px * var(--prs-inv-scale, 1)); font: inherit; padding: calc(2px * var(--prs-inv-scale, 1)) calc(8px * var(--prs-inv-scale, 1)); cursor: pointer; }',
  '.prs-free-unlock:focus-visible { outline: calc(2px * var(--prs-inv-scale, 1)) solid #ffffff; outline-offset: calc(2px * var(--prs-inv-scale, 1)); }',
  /* T4.7b m7: L013 (element partly/fully outside the canvas) — amber highlight on the element + a badge clamped into the visible canvas. */
  '.prs-slide [data-id].prs-free-outside { outline: calc(3px * var(--prs-inv-scale, 1)) dashed #b45309; outline-offset: calc(6px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); }',
  '.prs-free-l013 { position: absolute; transform: translate(-50%, -100%); padding: calc(3px * var(--prs-inv-scale, 1)) calc(8px * var(--prs-inv-scale, 1)); border-radius: calc(4px * var(--prs-inv-scale, 1)); background: #b45309; color: #ffffff; font: 600 calc(12px * var(--prs-inv-scale, 1))/1.2 ui-monospace, monospace; white-space: nowrap; pointer-events: none; }',
].join('\n');

/*
 * Read-only overlay opacity (the stage is dimmed while the agent is working).
 * Applied ONCE, on the scaled stage; the shadow host inside it keeps opacity 1
 * so the effective dimming is 0.72, not 0.72 × 0.72 (T2.6 minor).
 */
const PRS_READONLY_OPACITY = 0.72;

/*
 * T4.7b M8 — in a `free` slide a click on a nested [data-id] (h3/p/li inside a
 * card) selects the top-level addressable ancestor that free-box draws handles
 * and the unlock bar around. Returns that direct child of `.prs-slide` when it
 * is a [data-id] element; null when there is none (e.g. an orphan inside a
 * wrapper without data-id — the click then keeps the nearest [data-id] and
 * free-box simply shows no handles).
 */
function prsCanvasFreeTopLevelNode(node, slideEl) {
  let cur = node;
  for (let guard = 0; cur && cur !== slideEl && guard < 500; guard += 1) {
    if (cur.parentElement === slideEl) {
      if (typeof cur.hasAttribute === 'function' && cur.hasAttribute('data-id')) {
        const id = cur.getAttribute('data-id');
        return typeof id === 'string' && id !== '' ? cur : null;
      }
      return null;
    }
    cur = cur.parentElement || null;
  }
  return null;
}

/*
 * Synthetic DOM-path id (`dom-<index>-…`) for an element without its own
 * `data-id`. The indices are element-child positions from `.prs-slide`; they
 * match the parsed tree shape used by `resolveDomPathId` in @prs/core (an
 * implied `<tbody>` is handled there). Returns null for too-deep paths.
 */
function prsCanvasDomPathId(node, slideEl) {
  if (!node || !slideEl || node === slideEl) return null;
  const parts = [];
  let cur = node;
  for (let guard = 0; cur && cur !== slideEl && guard < 200; guard += 1) {
    const parent = cur.parentElement;
    if (!parent) return null;
    let index = 0;
    let sib = cur.previousElementSibling;
    while (sib) {
      index += 1;
      sib = sib.previousElementSibling;
    }
    parts.unshift(String(index));
    cur = parent;
  }
  if (cur !== slideEl || parts.length === 0) return null;
  const id = 'dom-' + parts.join('-');
  return id.length <= 64 ? id : null;
}

/* Text-editable tags of canvas-text: clicks inside them keep the legacy data-id selection. */
var PRS_CANVAS_TEXT_EDITABLE_TAGS = {
  p: true,
  li: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  figcaption: true,
  blockquote: true,
};

/*
 * Non-editable canvas blocks (code, table, image, diagram, custom `div`/list
 * wrappers) select themselves instead of their nearest `data-id` ancestor:
 * in a `free` slide one outer `div[data-id="frame"]` often wraps the whole
 * slide, so selecting that ancestor would highlight nothing useful.
 */
var PRS_CANVAS_SELECTABLE_BLOCKS = {
  pre: true,
  table: true,
  img: true,
  figure: true,
  div: true,
  ul: true,
  ol: true,
  hr: true,
};

function prsCanvasNonEditableTarget(start, slideEl) {
  if (!start || !slideEl) return null;
  let node = start.nodeType === 1 ? start : start.parentElement ? start.parentElement : null;
  for (let guard = 0; node && node !== slideEl && guard < 300; guard += 1) {
    const tag = String(node.localName || node.tagName || '').toLowerCase();
    if (tag === 'td' || tag === 'th') {
      let anc = node.parentElement;
      while (anc && anc !== slideEl) {
        const ancTag = String(anc.localName || anc.tagName || '').toLowerCase();
        if (ancTag === 'table') return anc;
        anc = anc.parentElement;
      }
      return null;
    }
    if (PRS_CANVAS_TEXT_EDITABLE_TAGS[tag]) return null;
    if (PRS_CANVAS_SELECTABLE_BLOCKS[tag]) return node;
    node = node.parentElement;
  }
  return null;
}

/** Resolves a synthetic `dom-<index>-…` id to its element under `.prs-slide`, or null. */
function prsCanvasFindByDomPath(slideEl, id) {
  if (!slideEl || typeof id !== 'string') return null;
  if (!/^dom-(\d+(?:-\d+)*)$/.test(id)) return null;
  const parts = id.slice(4).split('-');
  let node = slideEl;
  for (let i = 0; i < parts.length; i += 1) {
    const index = Number(parts[i]);
    if (!Number.isInteger(index) || index < 0) return null;
    const children = node.children || [];
    if (index >= children.length) return null;
    node = children[index];
  }
  return node && node !== slideEl ? node : null;
}

/*
 * The shadow host: a 1920x1080 div that owns the shadow root. Kept separate
 * from ShadowCanvas so the portal target is created only after attachShadow
 * has run, and so a different slide html can remount a clean host (the page
 * keys ShadowCanvas by slide id).
 */
function ShadowSlide(props) {
  const parsed = props.parsed;
  const selected = Array.isArray(props.selected) ? props.selected : [];
  const highlighted = Array.isArray(props.highlighted) ? props.highlighted : [];
  const focusedId = props.focusedId == null || props.focusedId === '' ? null : String(props.focusedId);
  const readOnly = props.readOnly === true;
  const busy = props.busy === true || readOnly;
  const slideId = props.slideId == null ? null : props.slideId;

  const hostRef = React.useRef(null);
  const contentRef = React.useRef(null);
  const overlayRef = React.useRef(null);
  const slideElRef = React.useRef(null);
  const [shadowRoot, setShadowRoot] = React.useState(null);

  /* Latest props/state for the surface (features read them on call, never cached). */
  const propsRef = React.useRef(props);
  propsRef.current = props;
  const selectedRef = React.useRef(selected);
  selectedRef.current = selected;
  const busyRef = React.useRef(busy);
  busyRef.current = busy;
  const readOnlyRef = React.useRef(readOnly);
  readOnlyRef.current = readOnly;
  const editingRef = React.useRef(false);
  const claimClickRef = React.useRef(false);
  /* T4.7b M9: canvas-dirty flag + the flush handler registered by canvas-text. */
  const canvasDirtyRef = React.useRef(false);
  const editingFlusherRef = React.useRef(null);

  /*
   * T4.7b M9 contract with the page (T4.7a): the page passes optional props
   * onCanvasEditing(bool), onCanvasDirty(bool) and onCanvasState({editing, dirty}).
   * onCanvasEditing fires only when editing actually changes, onCanvasDirty
   * only when dirty changes, and onCanvasState accompanies each of those
   * transitions (plus a teardown that drops a set flag). Errors in a page
   * callback must never break the canvas.
   */
  function emitEditingChanged(next) {
    const p = propsRef.current || {};
    try {
      if (typeof p.onCanvasEditing === 'function') p.onCanvasEditing(next === true);
    } catch {
      /* a page callback must never break the canvas */
    }
    try {
      if (typeof p.onCanvasState === 'function') p.onCanvasState({ editing: next === true, dirty: canvasDirtyRef.current === true });
    } catch {
      /* a page callback must never break the canvas */
    }
  }

  function emitDirtyChanged(next) {
    const p = propsRef.current || {};
    try {
      if (typeof p.onCanvasDirty === 'function') p.onCanvasDirty(next === true);
    } catch {
      /* a page callback must never break the canvas */
    }
    try {
      if (typeof p.onCanvasState === 'function') p.onCanvasState({ editing: editingRef.current === true, dirty: next === true });
    } catch {
      /* a page callback must never break the canvas */
    }
  }

  /* attachShadow exactly once per host element; reuse an existing root defensively. */
  React.useEffect(function () {
    const host = hostRef.current;
    if (!host) return undefined;
    let root = host.shadowRoot || null;
    if (!root) {
      try {
        root = host.attachShadow({ mode: 'open' });
      } catch {
        root = null;
      }
    }
    setShadowRoot(root || null);
    return function () {
      setShadowRoot(null);
    };
  }, []);

  /*
   * Toggle overlay classes on every [data-id] node after each render of the
   * slide content or of the selection/highlight/focus state. All three
   * classes are recomputed from scratch; data-id, style and other classes are
   * left untouched. Unknown ids are ignored (no element to mark).
   */
  React.useEffect(
    function () {
      const root = shadowRoot;
      if (!root) return undefined;
      const slideEl = root.querySelector('.prs-slide');
      const selectedSet = new Set(selected);
      const highlightedSet = new Set(highlighted);
      const nodes = root.querySelectorAll('[data-id]');
      for (let i = 0; i < nodes.length; i += 1) {
        const node = nodes[i];
        if (!node || !node.classList) continue;
        const id = node.getAttribute('data-id');
        node.classList.toggle('prs-selected', selectedSet.has(id));
        node.classList.toggle('prs-focused', focusedId !== null && id === focusedId);
        node.classList.toggle('prs-highlighted', highlightedSet.has(id));
      }
      /*
       * Synthetic `dom-<index>-…` targets are nested non-editable elements
       * without `data-id`: resolve them against the live DOM and toggle the
       * state class on the real node, clearing stale marks from previous ones.
       */
      const markSynthetic = function (ids, className) {
        const stale = root.querySelectorAll('.' + className);
        for (let i = 0; i < stale.length; i += 1) {
          const node = stale[i];
          if (!node || !node.classList) continue;
          if (typeof node.hasAttribute === 'function' && node.hasAttribute('data-id')) continue;
          node.classList.remove(className);
        }
        if (!slideEl) return;
        for (let i = 0; i < ids.length; i += 1) {
          const id = ids[i];
          if (typeof id !== 'string' || id.indexOf('dom-') !== 0) continue;
          const node = prsCanvasFindByDomPath(slideEl, id);
          if (node && node.classList) node.classList.add(className);
        }
      };
      markSynthetic(selected, 'prs-selected');
      markSynthetic(highlighted, 'prs-highlighted');
      return undefined;
    },
    [shadowRoot, parsed, selected, highlighted, focusedId],
  );

  /*
   * The `surface` handed to every registered canvas feature (T4.1 §6). Fields
   * are read at call time from refs/latest props: features never cache state.
   */
  function createSurface(root, slideEl, overlayEl) {
    function currentWorkbench() {
      const p = propsRef.current || {};
      return p.workbench && typeof p.workbench === 'object' ? p.workbench : null;
    }
    const surface = {
      shadowRoot: root,
      slideEl: slideEl,
      overlayEl: overlayEl,
      getScale: function () {
        const p = propsRef.current || {};
        return typeof p.scale === 'number' && Number.isFinite(p.scale) ? p.scale : 0;
      },
      getState: function () {
        const p = propsRef.current || {};
        const wb = currentWorkbench();
        let wbState = {};
        if (wb && typeof wb.getState === 'function') {
          try {
            wbState = wb.getState() || {};
          } catch {
            wbState = {};
          }
        }
        return {
          deckId: p.deckId == null ? null : p.deckId,
          slideId: p.slideId == null ? null : p.slideId,
          layout: typeof p.layout === 'string' ? p.layout : '',
          layoutInfo: p.layoutInfo == null ? null : p.layoutInfo,
          source: typeof wbState.source === 'string' ? wbState.source : '',
          hash: typeof wbState.hash === 'string' ? wbState.hash : '',
          elements: Array.isArray(wbState.elements) ? wbState.elements : [],
          editables: Array.isArray(wbState.editables) ? wbState.editables : [],
          boxes: wbState.boxes && typeof wbState.boxes === 'object' ? wbState.boxes : {},
          selected: Array.isArray(selectedRef.current) ? selectedRef.current.slice() : [],
          busy: busyRef.current === true,
          readOnly: readOnlyRef.current === true,
          pending: wbState.pending === true,
          editing: editingRef.current === true,
          // T4.7b m7: L013 (and the rest of the lint response) is read by the
          // free-box overlay to mark elements outside the canvas.
          lint: wbState.lint && typeof wbState.lint === 'object' ? wbState.lint : null,
        };
      },
      applyOps: function (ops, opts) {
        const wb = currentWorkbench();
        if (wb && typeof wb.applyOps === 'function') return wb.applyOps(ops, opts);
        return Promise.resolve({ ok: false, error: { code: 'E410', message: 'workbench недоступен' } });
      },
      saveSource: function (source, opts) {
        const wb = currentWorkbench();
        if (wb && typeof wb.saveSource === 'function') return wb.saveSource(source, opts);
        return Promise.resolve({ ok: false, error: { code: 'E410', message: 'workbench недоступен' } });
      },
      select: function (id, additive) {
        const p = propsRef.current || {};
        if (typeof p.onPick === 'function') p.onPick(id == null ? null : id, additive === true);
      },
      focusSource: function (elementId) {
        const p = propsRef.current || {};
        if (typeof p.onFocusSource === 'function') p.onFocusSource(elementId);
      },
      notify: function (kind, text) {
        const p = propsRef.current || {};
        if (typeof p.notify === 'function') p.notify(kind === 'error' ? 'error' : 'info', text == null ? '' : String(text));
      },
      t: function (key) {
        const p = propsRef.current || {};
        const args = Array.prototype.slice.call(arguments, 1);
        if (typeof p.t === 'function') return p.t.apply(null, [key].concat(args));
        return key;
      },
      setEditing: function (value) {
        const next = value === true;
        const prev = editingRef.current === true;
        editingRef.current = next;
        const el = slideElRef.current || slideEl;
        if (el && el.classList) {
          try {
            el.classList.toggle('prs-editing', next);
          } catch {
            /* class toggling is best-effort */
          }
        }
        if (prev !== next) emitEditingChanged(next);
      },
      isEditing: function () {
        return editingRef.current === true;
      },
      /* T4.7b M9 — canvas-text publishes unsaved on-canvas text. */
      setCanvasDirty: function (value) {
        const next = value === true;
        const prev = canvasDirtyRef.current === true;
        canvasDirtyRef.current = next;
        if (prev !== next) emitDirtyChanged(next);
      },
      isDirty: function () {
        return canvasDirtyRef.current === true;
      },
      /*
       * canvas-text registers {commit + leave editing} here on install and
       * clears it with null on teardown. `flushEditing()` is the page's Ctrl+S
       * entry point: it starts the flush synchronously and resolves once the
       * commit finished ({ok:true}) or failed ({ok:false,error}); outside
       * editing it resolves {ok:true} at once.
       */
      registerEditingFlush: function (fn) {
        editingFlusherRef.current = typeof fn === 'function' ? fn : null;
      },
      flushEditing: function () {
        const flusher = editingFlusherRef.current;
        if (typeof flusher !== 'function') return Promise.resolve({ ok: true });
        let result;
        try {
          result = flusher();
        } catch (error) {
          return Promise.resolve({ ok: false, error: error });
        }
        return Promise.resolve(result).then(
          function (res) {
            return res && typeof res === 'object' ? res : { ok: true };
          },
          function (error) {
            return { ok: false, error: error };
          },
        );
      },
      claimClick: function () {
        claimClickRef.current = true;
      },
      holdPreview: function () {
        const wb = currentWorkbench();
        if (wb && typeof wb.holdPreview === 'function') {
          const release = wb.holdPreview();
          return typeof release === 'function' ? release : function () {};
        }
        return function () {};
      },
    };
    /*
     * T4.7b M9: announce the surface to the page (T4.7a) as a small stable api
     * object. The page calls api.flushEditing() on Ctrl+S and reads
     * api.isEditing()/api.isDirty(); the callbacks above carry the changes.
     */
    const p = propsRef.current || {};
    if (typeof p.onCanvasSurface === 'function') {
      try {
        p.onCanvasSurface({
          flushEditing: surface.flushEditing,
          isEditing: surface.isEditing,
          isDirty: surface.isDirty,
          setCanvasDirty: surface.setCanvasDirty,
        });
      } catch {
        /* a page callback must never break the canvas */
      }
    }
    return surface;
  }

  /*
   * T4.1 feature registry: install after the content is in the shadow root;
   * dispose on html/slideId/readOnly/busy change and on unmount. `overlayEl`
   * is cleared before install and after the disposers ran. A throwing install
   * disables only that feature and reports the error to the page notice.
   */
  React.useEffect(
    function () {
      const root = shadowRoot;
      const content = contentRef.current;
      const overlayEl = overlayRef.current;
      if (!root || !content || !overlayEl) return undefined;
      const slideEl = content.querySelector('.prs-slide') || root.querySelector('.prs-slide');
      if (!slideEl) return undefined;
      slideElRef.current = slideEl;
      /*
       * T4.1b M3: a fresh install (new html / slideId / readOnly / busy) never
       * starts with a claimed click left over from the previous content. A
       * stale claim would swallow the first click (no selection, no
       * focusSource) on the new slide / html.
       */
      claimClickRef.current = false;
      while (overlayEl.firstChild) overlayEl.removeChild(overlayEl.firstChild);
      const surface = createSurface(root, slideEl, overlayEl);
      const announcedSurface = typeof (propsRef.current || {}).onCanvasSurface === 'function';
      const disposers = [];
      const list = Array.isArray(prsExtensions.canvasFeatures) ? prsExtensions.canvasFeatures.slice() : [];
      for (let i = 0; i < list.length; i += 1) {
        const feature = list[i];
        if (!feature || typeof feature.install !== 'function') continue;
        try {
          const dispose = feature.install(surface);
          if (typeof dispose === 'function') disposers.push(dispose);
        } catch (error) {
          const message = 'Фича канвы «' + String(feature.id == null ? i : feature.id) + '» отключена: ' + prsErrorMessage(error);
          const p = propsRef.current || {};
          if (typeof p.notify === 'function') p.notify('error', message);
          try {
            if (typeof console !== 'undefined' && console && typeof console.error === 'function') console.error(message);
          } catch {
            /* console may be unavailable */
          }
        }
      }
      return function () {
        for (let i = disposers.length - 1; i >= 0; i -= 1) {
          try {
            disposers[i]();
          } catch {
            /* keep disposing the remaining features */
          }
        }
        try {
          while (overlayEl.firstChild) overlayEl.removeChild(overlayEl.firstChild);
        } catch {
          /* overlay may be gone */
        }
        try {
          if (slideEl && slideEl.classList) slideEl.classList.remove('prs-editing');
        } catch {
          /* class cleanup is best-effort */
        }
        const wasEditing = editingRef.current === true;
        const wasDirty = canvasDirtyRef.current === true;
        editingRef.current = false;
        canvasDirtyRef.current = false;
        editingFlusherRef.current = null;
        // T4.1b M3: drop any claim armed on the content being torn down.
        claimClickRef.current = false;
        slideElRef.current = null;
        // T4.7b M9: the page must not keep a stale surface or stale editing/dirty
        // flags after the feature effect was torn down (html/slide/busy change).
        if (announcedSurface) {
          try {
            if (typeof (propsRef.current || {}).onCanvasSurface === 'function') (propsRef.current || {}).onCanvasSurface(null);
          } catch {
            /* a page callback must never break the canvas */
          }
        }
        if (wasEditing || wasDirty) {
          const latest = propsRef.current || {};
          if (wasEditing) {
            try {
              if (typeof latest.onCanvasEditing === 'function') latest.onCanvasEditing(false);
            } catch {
              /* a page callback must never break the canvas */
            }
          }
          if (wasDirty) {
            try {
              if (typeof latest.onCanvasDirty === 'function') latest.onCanvasDirty(false);
            } catch {
              /* a page callback must never break the canvas */
            }
          }
          try {
            if (typeof latest.onCanvasState === 'function') latest.onCanvasState({ editing: false, dirty: false });
          } catch {
            /* a page callback must never break the canvas */
          }
        }
      };
      // `parsed` changes identity only when the slide html changes.
    },
    [shadowRoot, parsed, slideId, readOnly, busy],
  );

  /*
   * Click selection. `composedPath()` is required because the event is
   * retargeted at the shadow host; a `closest()` fallback covers environments
   * where the synthetic event has no composedPath. Only nodes inside the
   * current slide's shadow root count. Clicking a [data-id] prevents the
   * default (links must not navigate inside the editor canvas); clicking empty
   * space reports `null` to clear the selection. Read-only (busy) never calls
   * onPick and never navigates. T4.1: readOnly / editing / claimed click never
   * select; a non-additive id click also asks the page to open «Код» and reveal
   * the element's sourceRange.
   */
  const handleClick = React.useCallback(
    function (event) {
      const p = propsRef.current || {};
      const ro = p.readOnly === true;
      if (ro) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        return;
      }
      if (editingRef.current) {
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        return;
      }
      if (claimClickRef.current) {
        claimClickRef.current = false;
        if (event && typeof event.preventDefault === 'function') event.preventDefault();
        return;
      }
      const root = shadowRoot;
      let target = null;
      let path = [];
      /*
       * React's synthetic event may not expose composedPath directly; the
       * native event does and always returns the path inside the shadow root.
       */
      const native = event && event.nativeEvent ? event.nativeEvent : event;
      if (native && typeof native.composedPath === 'function') {
        try {
          path = native.composedPath() || [];
        } catch {
          path = [];
        }
      }
      if (path.length === 0 && event && typeof event.composedPath === 'function') {
        try {
          path = event.composedPath() || [];
        } catch {
          path = [];
        }
      }
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i];
        if (node && node.nodeType === 1 && typeof node.hasAttribute === 'function' && node.hasAttribute('data-id')) {
          const inside = !root || (typeof node.getRootNode === 'function' && node.getRootNode() === root) || (typeof root.contains === 'function' && root.contains(node));
          if (inside) {
            target = node;
            break;
          }
        }
      }
      const fallbackTarget = native && native.target ? native.target : event && event.target ? event.target : null;
      const contentEl = contentRef.current;
      const slideEl = contentEl && typeof contentEl.querySelector === 'function' ? contentEl.querySelector('.prs-slide') : null;
      let clickedEl = null;
      for (let i = 0; i < path.length; i += 1) {
        const node = path[i];
        if (node && node.nodeType === 1) {
          const inside = !root || (typeof node.getRootNode === 'function' && node.getRootNode() === root) || (typeof root.contains === 'function' && root.contains(node));
          if (inside && slideEl && (node === slideEl || (typeof slideEl.contains === 'function' && slideEl.contains(node)))) {
            clickedEl = node;
            break;
          }
        }
      }
      if (!clickedEl && fallbackTarget && fallbackTarget.nodeType === 1 && slideEl && (fallbackTarget === slideEl || (typeof slideEl.contains === 'function' && slideEl.contains(fallbackTarget)))) {
        clickedEl = fallbackTarget;
      }
      let pickId = null;
      let nonEditable = null;
      if (clickedEl && slideEl) {
        nonEditable = prsCanvasNonEditableTarget(clickedEl, slideEl);
        if (nonEditable) {
          const ownId = typeof nonEditable.getAttribute === 'function' ? nonEditable.getAttribute('data-id') : null;
          if (typeof ownId === 'string' && ownId !== '') pickId = ownId;
          else pickId = prsCanvasDomPathId(nonEditable, slideEl);
          if (!pickId) nonEditable = null;
        }
      }
      if (!target && fallbackTarget && typeof fallbackTarget.closest === 'function') {
        const candidate = fallbackTarget.closest('[data-id]');
        if (candidate && typeof candidate.hasAttribute === 'function' && candidate.hasAttribute('data-id')) {
          const inside = !root || (typeof candidate.getRootNode === 'function' && candidate.getRootNode() === root) || (typeof root.contains === 'function' && root.contains(candidate));
          if (inside) target = candidate;
        }
      }
      /*
       * T4.7b M8: in a `free` slide selection is top-level only — clicking the
       * h3/p/li inside a card selects the card (the element free-box draws
       * handles/bar around and reveals in «Код»). A nested target without a
       * top-level [data-id] ancestor keeps the old nearest-[data-id] behaviour.
       */
      if (target && !pickId) {
        const layout = typeof p.layout === 'string' ? p.layout : '';
        const info = p.layoutInfo && typeof p.layoutInfo === 'object' ? p.layoutInfo : null;
        const isFree = layout === 'free' || !!(info && info.id === 'free');
        if (isFree && slideEl) {
          const topNode = prsCanvasFreeTopLevelNode(target, slideEl);
          if (topNode) target = topNode;
        }
      }
      if (target || pickId) {
        if (typeof event.preventDefault === 'function') event.preventDefault();
        const id = pickId || target.getAttribute('data-id');
        const additive = !!(event.ctrlKey || event.metaKey || event.shiftKey);
        if (id && typeof p.onPick === 'function') p.onPick(id, additive);
        if (id && !additive && typeof p.onFocusSource === 'function') {
          try {
            p.onFocusSource(id);
          } catch {
            /* opening the code tab must never break selection */
          }
        }
        return;
      }
      if (typeof p.onPick === 'function') p.onPick(null, false);
    },
    [shadowRoot],
  );

  const portal = shadowRoot
    ? createPortal(
        h(
          React.Fragment,
          null,
          (parsed.styles || []).map(function (css, index) {
            return h('style', { key: 'prs-slide-style-' + index }, css);
          }),
          h('style', { key: 'prs-overlay-style' }, PRS_OVERLAY_CSS),
          h(
            'div',
            { key: 'prs-stage-root', className: 'prs-canvas-stage-root' },
            h('div', {
              key: 'prs-shadow-body',
              ref: contentRef,
              className: 'prs-shadow-body',
              dangerouslySetInnerHTML: { __html: parsed.body },
            }),
            h('div', {
              key: 'prs-canvas-overlay',
              ref: overlayRef,
              className: 'prs-canvas-overlay',
            }),
          ),
        ),
        shadowRoot,
      )
    : null;

  /*
   * T4.7b M5: `--prs-inv-scale` (= 1 / scale) is inherited from the host into
   * the whole shadow tree, so the overlay CSS can express every outline, halo,
   * handle and label in screen px at any ResizeObserver-driven scale.
   */
  const hostScale = typeof props.scale === 'number' && Number.isFinite(props.scale) && props.scale > 0 ? props.scale : 1;
  const hostStyle = {
    width: SLIDE_W + 'px',
    height: SLIDE_H + 'px',
    pointerEvents: readOnly ? 'none' : 'auto',
    cursor: readOnly ? 'default' : 'auto',
    '--prs-inv-scale': String(Math.round((1 / hostScale) * 1e6) / 1e6),
  };
  return h(
    'div',
    {
      ref: hostRef,
      className: 'prs-shadow-host',
      style: hostStyle,
      onClick: handleClick,
      'aria-disabled': readOnly ? 'true' : undefined,
    },
    portal,
  );
}

/*
 * ShadowCanvas props:
 *   html, selected, highlighted, focusedId, readOnly, onPick — T2.3/T2.4 API;
 *   T4.1 additions (all optional): busy, scale-independent workbench, deckId,
 *   slideId, layout, layoutInfo, onFocusSource(elementId), notify(kind, text), t.
 * Scales 1920x1080 into its box with 12px breathing room on every side.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- rendered by 40-page.js in the shared factory scope
function ShadowCanvas(props) {
  const p = props || {};
  const html = typeof p.html === 'string' ? p.html : '';
  const selected = Array.isArray(p.selected) ? p.selected : [];
  const highlighted = Array.isArray(p.highlighted) ? p.highlighted : [];
  const focusedId = p.focusedId == null || p.focusedId === '' ? null : String(p.focusedId);
  const readOnly = p.readOnly === true;
  const busy = p.busy === true || readOnly;
  const onPick = typeof p.onPick === 'function' ? p.onPick : null;

  const boxRef = React.useRef(null);
  const [box, setBox] = React.useState({ width: 0, height: 0 });

  React.useEffect(function () {
    const el = boxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(function (entries) {
      const entry = entries && entries[0];
      const rect = entry && entry.contentRect ? entry.contentRect : null;
      if (rect) setBox({ width: rect.width, height: rect.height });
    });
    observer.observe(el);
    return function () {
      observer.disconnect();
    };
  }, []);

  /*
   * Parse the host HTML once per html string. A parse failure is captured in
   * state (not thrown): the canvas then shows the error text instead of
   * crashing the page.
   */
  const parsed = React.useMemo(
    function () {
      try {
        const value = prsParseStaticHtml(html);
        return { ok: true, styles: value.styles, body: value.body, error: null };
      } catch (error) {
        return { ok: false, styles: [], body: '', error: prsErrorMessage(error) || 'invalid slide html' };
      }
    },
    [html],
  );

  const scale = box.width > 0 ? Math.max(0.05, Math.min((box.width - 24) / SLIDE_W, (box.height - 24) / SLIDE_H)) : 0;
  const outerStyle = {
    position: 'relative',
    flex: '1 1 auto',
    minHeight: 0,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
  };

  let children;
  if (!parsed.ok) {
    children = h(
      'div',
      { className: 'prs-canvas-error', role: 'alert' },
      h('strong', { className: 'prs-canvas-error-title' }, parsed.error || 'invalid slide html'),
    );
  } else if (scale > 0) {
    children = [
      h(
        'div',
        {
          className: 'prs-canvas-frame',
          key: 'frame',
          style: {
            width: SLIDE_W * scale + 'px',
            height: SLIDE_H * scale + 'px',
            position: 'relative',
            flex: '0 0 auto',
            overflow: 'hidden',
          },
        },
        h(
          'div',
          {
            className: 'prs-canvas-stage',
            key: 'stage',
            style: {
              width: SLIDE_W + 'px',
              height: SLIDE_H + 'px',
              position: 'absolute',
              left: 0,
              top: 0,
              transform: 'scale(' + scale + ')',
              transformOrigin: 'top left',
              pointerEvents: readOnly ? 'none' : 'auto',
              opacity: readOnly ? PRS_READONLY_OPACITY : 1,
              cursor: readOnly ? 'default' : 'auto',
            },
          },
          h(ShadowSlide, {
            parsed: parsed,
            selected: selected,
            highlighted: highlighted,
            focusedId: focusedId,
            readOnly: readOnly,
            busy: busy,
            scale: scale,
            onPick: onPick,
            workbench: p.workbench || null,
            deckId: p.deckId || null,
            slideId: p.slideId || null,
            layout: p.layout || '',
            layoutInfo: p.layoutInfo || null,
            onFocusSource: p.onFocusSource || null,
            notify: p.notify || null,
            t: p.t || null,
          }),
        ),
      ),
      h('div', { className: 'prs-scale', key: 'scale', 'aria-hidden': 'true' }, Math.round(scale * 100) + '%'),
    ];
  } else {
    children = null;
  }

  return h(
    'div',
    {
      ref: boxRef,
      className: 'prs-canvas',
      style: outerStyle,
      'aria-disabled': readOnly ? 'true' : undefined,
      'data-readonly': readOnly ? 'true' : undefined,
    },
    children,
  );
}
