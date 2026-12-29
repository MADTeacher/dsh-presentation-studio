/* global window, document, setInterval, clearInterval, setTimeout */
/*
 * T4.4 — free-slide canvas feature (`free-box`).
 *
 * Registered in the T4.1 canvas-feature registry:
 *   prsExtensions.canvasFeatures.push({ id: 'free-box', install: prsInstallFreeBox })
 * and picked up by `scripts/build-client.mjs` automatically (`FEATURE_DIRS` →
 * `free-box/*.js`, sorted: geometry.js, index.js).
 *
 * What it does, and only in a `free` layout:
 *   - a selection frame + 8 resize handles around the single selected
 *     top-level addressable element (nested `data-id` nodes and multi-selection
 *     get no handles);
 *   - a hint (`t('freeHint')`) and, when the selected element is `locked`, a bar
 *     with the «Вернуть в поток» button (`t('freeUnlock')` → `setLocked false`);
 *   - pointer drag of a top-level element (threshold 4 CSS px) and pointer drag
 *     of any of the 8 handles; one `setBox` is sent per gesture on pointerup
 *     (never on pointermove); Escape / pointercancel cancel without a request;
 *   - canvas px 1920×1080 via `surface.getScale()`; the pure geometry (8 px
 *     grid, guides at 0 / 960 / 1920 and 0 / 540 / 1080 with an 8 px threshold,
 *     clamping into the canvas) lives in `geometry.js` and is VM-tested;
 *   - writes go only through `surface.applyOps` with `setBox` / `setLocked`
 *     (one batch per gesture); the workbench owns history, lint and the file.
 *
 * Activity: only when `layout === 'free'` (or `layoutInfo.id === 'free'`) and
 * `!busy && !readOnly && !pending && !editing`. Otherwise `install` attaches no
 * listeners and creates no nodes; while mounted, `editing`/`pending`/`busy` hide
 * the handles and bar (a 120 ms state sync picks up changes that do not
 * re-install the feature, e.g. `setEditing()` or a selection change). A
 * non-`free` slide therefore never has free-box DOM, and T4.3 DnD is untouched
 * here: in `free` the drag is this feature's gesture.
 *
 * Layout / colours: overlay nodes use the T4.1 classes (`prs-free-handle*`,
 * `prs-free-guide-*`, `prs-free-bar`, `prs-free-hint`, `prs-drag-ghost` as the
 * selection frame). Inline styles carry geometry only (no literal colours; the
 * unlock button uses `currentColor`/`inherit`). All nodes are created in the
 * feature's own `overlayEl` and removed on dispose; T4.1 clears the overlay as
 * well. No network or remote-command calls, no `history` calls (the workbench
 * records successful `applyOps` automatically).
 */

const PRS_FREE_BOX_FEATURE = 'free-box';
const PRS_FREE_DRAG_THRESHOLD = 4;
const PRS_FREE_SYNC_MS = 120;
const PRS_FREE_HANDLE_KEYS = {
  nw: 'freeHandleNw',
  n: 'freeHandleN',
  ne: 'freeHandleNe',
  e: 'freeHandleE',
  se: 'freeHandleSe',
  s: 'freeHandleS',
  sw: 'freeHandleSw',
  w: 'freeHandleW',
};

(function prsFreeAddTranslations() {
  const extra = prsExtensions && prsExtensions.extraDict ? prsExtensions.extraDict : null;
  if (!extra) return;
  if (!extra.ru) extra.ru = {};
  if (!extra.en) extra.en = {};
  const ru = {
    freeHint: 'Свободный слайд: перетаскивайте элемент; ручки — размер',
    freeUnlock: 'Вернуть в поток',
    freeUnlockLabel: 'Вернуть в поток',
    freeMoveLabel: 'Перемещение элемента',
    freeResizeLabel: 'Изменение размера',
    freeHandleNw: 'Изменить размер: левый верхний угол',
    freeHandleN: 'Изменить размер: верхняя сторона',
    freeHandleNe: 'Изменить размер: правый верхний угол',
    freeHandleE: 'Изменить размер: правая сторона',
    freeHandleSe: 'Изменить размер: правый нижний угол',
    freeHandleS: 'Изменить размер: нижняя сторона',
    freeHandleSw: 'Изменить размер: левый нижний угол',
    freeHandleW: 'Изменить размер: левая сторона',
    freeHandleKeys: 'Стрелки — 1 px (Shift — 8 px), Enter — применить, Esc — отменить',
    freeMoveKeys: 'Стрелки — 1 px (Shift — 8 px), Enter — применить, Esc — отменить',
    freeOutsideCanvas: 'Вне холста: {0}',
    freeOutsideCanvasTitle: 'Элемент частично вышел за холст — перетащите или измените размер, чтобы вернуть его',
  };
  const en = {
    freeHint: 'Free slide: drag an element; handles resize it',
    freeUnlock: 'Return to flow',
    freeUnlockLabel: 'Return to flow',
    freeMoveLabel: 'Move element',
    freeResizeLabel: 'Resize element',
    freeHandleNw: 'Resize: top-left corner',
    freeHandleN: 'Resize: top edge',
    freeHandleNe: 'Resize: top-right corner',
    freeHandleE: 'Resize: right edge',
    freeHandleSe: 'Resize: bottom-right corner',
    freeHandleS: 'Resize: bottom edge',
    freeHandleSw: 'Resize: bottom-left corner',
    freeHandleW: 'Resize: left edge',
    freeHandleKeys: 'Arrows — 1 px (Shift — 8 px), Enter — apply, Esc — cancel',
    freeMoveKeys: 'Arrows — 1 px (Shift — 8 px), Enter — apply, Esc — cancel',
    freeOutsideCanvas: 'Outside canvas: {0}',
    freeOutsideCanvasTitle: 'The element partly sticks out of the canvas — drag or resize it back',
  };
  for (const key in ru) extra.ru[key] = ru[key];
  for (const key in en) extra.en[key] = en[key];
})();

/*
 * T4.7b m6 — the free hint is shown until the first action on this canvas
 * (pointer gesture / unlock click / keyboard nudge). The flag lives on the
 * overlay element, which survives html re-installs on the same slide (T4.1
 * reuses the overlay) and is dropped with the slide; feature VM harnesses get a
 * fresh overlay per test, so tests stay independent.
 */
const PRS_FREE_HINT_SEEN = typeof WeakSet === 'function' ? new WeakSet() : null;

function prsFreeHintWasSeen(overlayEl) {
  if (!overlayEl) return false;
  try {
    if (PRS_FREE_HINT_SEEN !== null) return PRS_FREE_HINT_SEEN.has(overlayEl);
    return overlayEl.__prsFreeHintSeen === true;
  } catch {
    return false;
  }
}

function prsFreeMarkHintSeen(overlayEl) {
  if (!overlayEl) return;
  try {
    if (PRS_FREE_HINT_SEEN !== null) PRS_FREE_HINT_SEEN.add(overlayEl);
    else overlayEl.__prsFreeHintSeen = true;
  } catch {
    /* best-effort */
  }
}

/* -------------------------------------------------------------------------- */
/* Surface state helpers                                                       */
/* -------------------------------------------------------------------------- */

function prsFreeTranslator(surface, key, arg) {
  try {
    if (surface && typeof surface.t === 'function') {
      const value = arg === undefined ? surface.t(key) : surface.t(key, arg);
      if (typeof value === 'string' && value !== '') return value;
    }
  } catch {
    /* fall through to the key */
  }
  return key;
}

function prsFreeStateOf(surface) {
  try {
    const state = surface && typeof surface.getState === 'function' ? surface.getState() : null;
    return state && typeof state === 'object' ? state : {};
  } catch {
    return {};
  }
}

/** Layout is `free` when either the state layout or layoutInfo says so (T4.1b M2 keeps both current). */
function prsFreeIsFreeLayout(state) {
  if (!state || typeof state !== 'object') return false;
  const layout = typeof state.layout === 'string' ? state.layout : '';
  if (layout === 'free') return true;
  const info = state.layoutInfo && typeof state.layoutInfo === 'object' ? state.layoutInfo : null;
  return !!(info && info.id === 'free');
}

/** Active only in `free` and while no request/edit is in flight. */
function prsFreeIsActive(state) {
  if (!prsFreeIsFreeLayout(state)) return false;
  return state.busy !== true && state.readOnly !== true && state.pending !== true && state.editing !== true;
}

function prsFreeSelectedIds(state) {
  const raw = state && Array.isArray(state.selected) ? state.selected : [];
  const out = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (typeof raw[i] === 'string' && raw[i] !== '') out.push(raw[i]);
  }
  return out;
}

function prsFreeElementById(elements, id) {
  if (!Array.isArray(elements) || typeof id !== 'string' || id === '') return null;
  for (let i = 0; i < elements.length; i += 1) {
    const candidate = elements[i];
    if (candidate && typeof candidate === 'object' && candidate.id === id) return candidate;
  }
  return null;
}

/** Top-level `[data-id]` node inside `slideEl` (skips Mermaid's SVG internals). */
function prsFreeFindNode(slideEl, elementId) {
  if (!slideEl || typeof slideEl.querySelectorAll !== 'function' || typeof elementId !== 'string' || elementId === '') return null;
  let nodes;
  try {
    nodes = slideEl.querySelectorAll('[data-id]');
  } catch {
    return null;
  }
  if (!nodes) return null;
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (!node || typeof node.getAttribute !== 'function') continue;
    if (node.getAttribute('data-id') !== elementId) continue;
    try {
      if (typeof node.closest === 'function' && node.closest('svg') !== null) continue;
    } catch {
      /* closest is best-effort */
    }
    return node;
  }
  return null;
}

function prsFreeValidBox(box) {
  if (!box || typeof box !== 'object') return null;
  const values = [box.left, box.top, box.width, box.height];
  for (let i = 0; i < values.length; i += 1) {
    if (typeof values[i] !== 'number' || !Number.isFinite(values[i])) return null;
  }
  return {
    left: Math.round(box.left),
    top: Math.round(box.top),
    width: Math.max(0, Math.round(box.width)),
    height: Math.max(0, Math.round(box.height)),
  };
}

function prsFreeScaleOf(surface) {
  let scale = 0;
  try {
    const value = surface && typeof surface.getScale === 'function' ? surface.getScale() : 0;
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) scale = value;
  } catch {
    scale = 0;
  }
  return scale;
}

/**
 * The box used to start a gesture and to draw the selection frame: rounded
 * `state.boxes[id]` (measured by the host on the last single-slide compile),
 * falling back to the live DOM `(rect − slideRect) / scale` when measurements
 * are missing/zero. Never NaN; width/height may be 0 (a gesture is not started).
 */
function prsFreeBoxFor(surface, elementId, state, node) {
  const boxes = state && state.boxes && typeof state.boxes === 'object' ? state.boxes : null;
  const fromState = boxes ? prsFreeValidBox(boxes[elementId]) : null;
  if (fromState && fromState.width > 0 && fromState.height > 0) return fromState;

  const DOMNode = node || prsFreeFindNode(surface && surface.slideEl, elementId);
  const slideEl = surface && surface.slideEl;
  const scale = prsFreeScaleOf(surface);
  if (DOMNode && typeof DOMNode.getBoundingClientRect === 'function' && slideEl && typeof slideEl.getBoundingClientRect === 'function' && scale > 0) {
    try {
      const slideRect = slideEl.getBoundingClientRect();
      const rect = DOMNode.getBoundingClientRect();
      const measured = prsFreeValidBox({
        left: (rect.left - slideRect.left) / scale,
        top: (rect.top - slideRect.top) / scale,
        width: rect.width / scale,
        height: rect.height / scale,
      });
      if (measured && measured.width > 0 && measured.height > 0) return measured;
    } catch {
      /* measurement is best-effort */
    }
  }
  return fromState;
}

/**
 * Snapshot of what the overlay should show for the current state. Only ONE
 * selected top-level addressable element gets a frame/handles; no selection,
 * multi-selection, a nested element or an inactive state gets none. The hint is
 * shown for the whole active free slide; the bar only for a locked selection.
 */
/** T4.7b m7 — L013 for one element: the lint response wins (message included), `boxes` is the fallback. */
function prsFreeOutsideInfo(state, elementId, box) {
  const out = { outside: false, message: '' };
  const lint = state && state.lint && typeof state.lint === 'object' ? state.lint : null;
  const issues = lint && Array.isArray(lint.issues) ? lint.issues : [];
  for (let i = 0; i < issues.length; i += 1) {
    const issue = issues[i];
    if (!issue || typeof issue !== 'object' || issue.rule !== 'L013') continue;
    if (issue.elementId !== elementId) continue;
    out.outside = true;
    if (typeof issue.message === 'string') out.message = issue.message;
    break;
  }
  if (!out.outside && prsFreeBoxOutsideCanvas(box)) out.outside = true;
  return out;
}

/**
 * T4.7b m7 — every element that is (partly) outside the canvas: the L013
 * issues of the lint response plus `boxes` that stick out of 1920×1080. Returns
 * `[{id, message}]` in a deterministic order (issues first, then boxes).
 */
function prsFreeOutsideList(state) {
  const out = [];
  const seen = {};
  const lint = state && state.lint && typeof state.lint === 'object' ? state.lint : null;
  const issues = lint && Array.isArray(lint.issues) ? lint.issues : [];
  for (let i = 0; i < issues.length; i += 1) {
    const issue = issues[i];
    if (!issue || typeof issue !== 'object' || issue.rule !== 'L013') continue;
    const id = typeof issue.elementId === 'string' ? issue.elementId : '';
    if (id === '' || seen[id]) continue;
    seen[id] = true;
    out.push({ id: id, message: typeof issue.message === 'string' ? issue.message : '' });
  }
  const elements = state && Array.isArray(state.elements) ? state.elements : [];
  const boxes = state && state.boxes && typeof state.boxes === 'object' ? state.boxes : {};
  for (let i = 0; i < elements.length; i += 1) {
    const element = elements[i];
    if (!element || typeof element !== 'object' || typeof element.id !== 'string' || element.id === '') continue;
    if (seen[element.id]) continue;
    if (!prsFreeBoxOutsideCanvas(boxes[element.id])) continue;
    seen[element.id] = true;
    out.push({ id: element.id, message: '' });
  }
  return out;
}

function prsFreeView(surface) {
  const state = prsFreeStateOf(surface);
  const active = prsFreeIsActive(state);
  const view = { state: state, active: active, id: null, element: null, node: null, box: null, top: false, locked: false, outside: false, outsideMessage: '' };
  if (!active) return view;
  const selected = prsFreeSelectedIds(state);
  if (selected.length !== 1) return view;
  const id = selected[0];
  const elements = Array.isArray(state.elements) ? state.elements : [];
  const element = prsFreeElementById(elements, id);
  if (!element) return view;
  if (!prsFreeIsTopLevelElement(element, elements)) return view;
  const slideEl = surface && surface.slideEl ? surface.slideEl : null;
  const node = prsFreeFindNode(slideEl, id);
  // Live DOM check: top-level means a direct child of `.prs-slide`.
  if (node && slideEl && node.parentElement !== slideEl) return view;
  view.id = id;
  view.element = element;
  view.node = node;
  view.top = true;
  view.locked = element.locked === true;
  view.box = prsFreeBoxFor(surface, id, state, node);
  const outsideInfo = prsFreeOutsideInfo(state, id, view.box);
  view.outside = outsideInfo.outside;
  view.outsideMessage = outsideInfo.message;
  return view;
}

/* -------------------------------------------------------------------------- */
/* Pointer-target helpers                                                      */
/* -------------------------------------------------------------------------- */

/** An interactive descendant (`a[href]`, form controls, contenteditable) must not start a move. */
function prsFreeIsInteractiveTarget(slideEl, target) {
  let node = target && target.nodeType === 3 ? target.parentElement : target;
  let guard = 0;
  while (node && node !== slideEl && guard < 200) {
    guard += 1;
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
    if (tag === 'button' || tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (tag === 'a' && typeof node.getAttribute === 'function' && node.getAttribute('href') !== null) return true;
    if (typeof node.getAttribute === 'function') {
      const editable = node.getAttribute('contenteditable');
      if (editable === 'true' || editable === '') return true;
    }
    node = node.parentElement;
  }
  return false;
}

/**
 * The direct child of `.prs-slide` that contains `target`, if that child is a
 * top-level `[data-id]` element. A pointerdown on a nested `h3`/`p` inside a
 * top-level card resolves to the card; an element without a top-level
 * addressable ancestor resolves to null (nothing is dragged/resized).
 */
function prsFreeTopLevelNode(slideEl, target) {
  if (!slideEl || !target) return null;
  let node = target.nodeType === 3 ? target.parentElement : target;
  let guard = 0;
  while (node && node !== slideEl && node.parentElement && node.parentElement !== slideEl && guard < 500) {
    node = node.parentElement;
    guard += 1;
  }
  if (!node || node === slideEl || node.parentElement !== slideEl) return null;
  if (typeof node.getAttribute !== 'function') return null;
  const id = node.getAttribute('data-id');
  if (typeof id !== 'string' || id === '') return null;
  return node;
}

/** The resize direction of the handle under `target` (walking up to `overlayEl`), or null. */
function prsFreeHandleFromTarget(overlayEl, target) {
  let node = target && target.nodeType === 3 ? target.parentElement : target;
  let guard = 0;
  while (node && node !== overlayEl && guard < 20) {
    guard += 1;
    if (typeof node.getAttribute === 'function') {
      const dir = node.getAttribute('data-prs-free-handle');
      if (dir && PRS_FREE_HANDLES.indexOf(dir) !== -1) return dir;
    }
    node = node.parentElement;
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Overlay DOM                                                                 */
/* -------------------------------------------------------------------------- */

function prsFreeSetDisplay(node, visible) {
  if (!node || !node.style) return;
  try {
    node.style.display = visible ? '' : 'none';
  } catch {
    /* best-effort */
  }
}

/**
 * Paints the frame + 8 handles for a canvas-px box. `inset` (canvas px) clamps
 * the handle anchors into the visible canvas (`prsFreeHandlePoints`), so the
 * handles of an element that sticks out of the canvas stay operable (m7).
 */
function prsFreePaintBox(nodes, box, inset) {
  const frame = nodes.frame;
  if (frame && frame.style) {
    frame.style.left = box.left + 'px';
    frame.style.top = box.top + 'px';
    frame.style.width = box.width + 'px';
    frame.style.height = box.height + 'px';
  }
  prsFreeSetDisplay(frame, true);
  const points = prsFreeHandlePoints(box, inset);
  for (let i = 0; i < PRS_FREE_HANDLES.length; i += 1) {
    const dir = PRS_FREE_HANDLES[i];
    const handle = nodes.handles[dir];
    const point = points[dir];
    if (!handle || !handle.style || !point) continue;
    handle.style.left = point.left + 'px';
    handle.style.top = point.top + 'px';
    prsFreeSetDisplay(handle, true);
  }
}

function prsFreeHideBox(nodes) {
  prsFreeSetDisplay(nodes.frame, false);
  for (let i = 0; i < PRS_FREE_HANDLES.length; i += 1) {
    prsFreeSetDisplay(nodes.handles[PRS_FREE_HANDLES[i]], false);
  }
}

function prsFreeHideGuides(nodes) {
  prsFreeSetDisplay(nodes.guideV, false);
  prsFreeSetDisplay(nodes.guideH, false);
}

function prsFreePaintGuides(nodes, resolved, metrics) {
  const guide = resolved || {};
  const line = metrics ? metrics.line : 2;
  if (guide.guideX !== null && guide.guideX !== undefined && nodes.guideV && nodes.guideV.style) {
    // T4.7b M5: the guide line is `line` canvas px thick (≥ 2 screen px) and
    // centred on the snap coordinate; it never leaves the canvas.
    nodes.guideV.style.width = line + 'px';
    nodes.guideV.style.left = prsFreeClamp(Math.round(guide.guideX) - line / 2, 0, 1920 - line) + 'px';
    prsFreeSetDisplay(nodes.guideV, true);
  } else {
    prsFreeSetDisplay(nodes.guideV, false);
  }
  if (guide.guideY !== null && guide.guideY !== undefined && nodes.guideH && nodes.guideH.style) {
    nodes.guideH.style.height = line + 'px';
    nodes.guideH.style.top = prsFreeClamp(Math.round(guide.guideY) - line / 2, 0, 1080 - line) + 'px';
    prsFreeSetDisplay(nodes.guideH, true);
  } else {
    prsFreeSetDisplay(nodes.guideH, false);
  }
}

/**
 * T4.7b M5 — applies the screen-px metrics (`prsFreeOverlayMetrics`) to the
 * overlay nodes: handle hit area / visual dot / ring, frame and guide
 * thickness, bar and hint typography and offsets. Called after build and on
 * every sync, so a scale change that does not re-install the feature (only the
 * `scale` prop changed) still keeps everything readable in screen px.
 */
function prsFreeApplyMetrics(nodes, metrics) {
  const m = metrics;
  if (!nodes || !m) return;
  for (let i = 0; i < PRS_FREE_HANDLES.length; i += 1) {
    const handle = nodes.handles[PRS_FREE_HANDLES[i]];
    if (!handle || !handle.style) continue;
    handle.style.width = m.handleHit + 'px';
    handle.style.height = m.handleHit + 'px';
    handle.style.margin = -m.handleHit / 2 + 'px 0 0 ' + -m.handleHit / 2 + 'px';
    const dot = handle.children && handle.children[0] ? handle.children[0] : handle.firstChild;
    if (dot && dot.style) {
      dot.style.width = m.handleVisual + 'px';
      dot.style.height = m.handleVisual + 'px';
      dot.style.borderWidth = m.handleRing + 'px';
    }
  }
  if (nodes.frame && nodes.frame.style) {
    nodes.frame.style.borderWidth = m.line + 'px';
    nodes.frame.style.borderRadius = m.radius + 'px';
  }
  if (nodes.guideV && nodes.guideV.style) nodes.guideV.style.width = m.line + 'px';
  if (nodes.guideH && nodes.guideH.style) nodes.guideH.style.height = m.line + 'px';
  if (nodes.bar && nodes.bar.style) {
    nodes.bar.style.left = m.edge + 'px';
    nodes.bar.style.top = m.edge + 'px';
    nodes.bar.style.gap = m.gap + 'px';
    nodes.bar.style.padding = m.padY + 'px ' + m.padX + 'px';
    nodes.bar.style.borderRadius = m.radius + 'px';
    nodes.bar.style.fontSize = m.font + 'px';
    nodes.bar.style.lineHeight = '1.2';
  }
  if (nodes.unlock && nodes.unlock.style) {
    // T4.7b m6: the button is compact vertically so the whole bar fits the
    // 64-canvas-px top strip of free slides at the real page scales; its border
    // stays ≥ 1 screen px (rounded to whole CSS px).
    nodes.unlock.style.padding = '0px ' + m.padX + 'px';
    nodes.unlock.style.borderRadius = m.radius + 'px';
    nodes.unlock.style.borderWidth = Math.max(1, Math.ceil(m.inv)) + 'px';
  }
  if (nodes.hint && nodes.hint.style) {
    nodes.hint.style.top = m.edge + 'px';
    nodes.hint.style.right = m.edge + 'px';
    nodes.hint.style.padding = m.padY + 'px ' + m.padX + 'px';
    nodes.hint.style.borderRadius = m.radius + 'px';
    nodes.hint.style.fontSize = m.font + 'px';
    nodes.hint.style.lineHeight = '1.2';
  }
  if (nodes.frame && nodes.frame.classList) {
    try {
      nodes.frame.classList.toggle('prs-free-frame-outside', nodes.outside === true);
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Creates all overlay nodes (hidden initially) and their listeners. Returns
 * null when the document cannot create elements (feature then stays passive).
 */
function prsFreeBuildOverlay(ctx) {
  const surface = ctx.surface;
  const doc = ctx.doc;
  const overlay = ctx.overlayEl;
  if (!doc || typeof doc.createElement !== 'function' || !overlay || typeof overlay.appendChild !== 'function') return null;

  /*
   * T4.7b M11: decorative overlay nodes (guides, frame outline, hint) stay
   * aria-hidden; the interactive layer — the 8 handles, the move frame and the
   * «Вернуть в поток» button — is NOT inside aria-hidden and is reachable by
   * keyboard. The overlay root no longer carries aria-hidden either.
   */
  const make = function (tag, className, marker, decorative) {
    const node = doc.createElement(tag);
    if (!node) return null;
    if (className) node.className = className;
    if (typeof node.setAttribute === 'function') {
      if (marker) node.setAttribute('data-prs-free', marker);
      if (decorative === true) node.setAttribute('aria-hidden', 'true');
    }
    if (node.style) node.style.display = 'none';
    return node;
  };

  const nodes = { guideV: null, guideH: null, frame: null, handles: {}, bar: null, unlock: null, hint: null };

  nodes.guideV = make('div', 'prs-free-guide-v', 'guide-v', true);
  nodes.guideH = make('div', 'prs-free-guide-h', 'guide-h', true);

  nodes.frame = make('div', 'prs-free-frame prs-drag-ghost', 'frame', false);
  if (nodes.frame) {
    if (typeof nodes.frame.setAttribute === 'function') {
      // Keyboard nudge target: focusable, announced as the "move element" button.
      nodes.frame.setAttribute('role', 'button');
      nodes.frame.setAttribute('tabindex', '0');
      nodes.frame.setAttribute('aria-label', prsFreeTranslator(surface, 'freeMoveLabel'));
      nodes.frame.setAttribute('title', prsFreeTranslator(surface, 'freeMoveLabel') + ' — ' + prsFreeTranslator(surface, 'freeMoveKeys'));
    }
    if (nodes.frame.style) nodes.frame.style.boxSizing = 'border-box';
    ctx.listen(nodes.frame, 'keydown', ctx.onBoxKeyDown);
    ctx.listen(nodes.frame, 'blur', ctx.onBoxBlur);
  }

  for (let i = 0; i < PRS_FREE_HANDLES.length; i += 1) {
    const dir = PRS_FREE_HANDLES[i];
    const handle = make('div', 'prs-free-handle prs-free-handle-' + dir, 'handle', false);
    if (!handle) continue;
    const label = prsFreeTranslator(surface, PRS_FREE_HANDLE_KEYS[dir] || 'freeResizeLabel');
    if (typeof handle.setAttribute === 'function') {
      handle.setAttribute('data-prs-free-handle', dir);
      handle.setAttribute('role', 'button');
      handle.setAttribute('tabindex', '0');
      handle.setAttribute('aria-label', label);
      handle.setAttribute('title', label + ' — ' + prsFreeTranslator(surface, 'freeHandleKeys'));
    }
    if (handle.style) {
      // T4.7b M5: the handle element is the transparent HIT area (≥ 24 screen
      // px, sized from getScale() in prsFreeApplyMetrics); the visible dot
      // (≥ 14 screen px) is its child, centred on the anchor.
      handle.style.boxSizing = 'border-box';
    }
    const dot = doc.createElement('div');
    if (dot) {
      dot.className = 'prs-free-handle-dot';
      if (typeof dot.setAttribute === 'function') {
        dot.setAttribute('aria-hidden', 'true');
        dot.setAttribute('data-prs-free', 'dot');
      }
      if (typeof handle.appendChild === 'function') handle.appendChild(dot);
    }
    nodes.handles[dir] = handle;
    ctx.listen(handle, 'pointerdown', ctx.onHandlePointerDown);
    ctx.listen(handle, 'keydown', ctx.onBoxKeyDown);
    ctx.listen(handle, 'blur', ctx.onBoxBlur);
  }

  nodes.bar = make('div', 'prs-free-bar', 'bar', false);
  if (nodes.bar && nodes.bar.style) {
    nodes.bar.style.whiteSpace = 'nowrap';
  }
  const unlock = doc.createElement('button');
  if (unlock) {
    unlock.type = 'button';
    unlock.className = 'prs-free-unlock';
    unlock.textContent = prsFreeTranslator(surface, 'freeUnlock');
    if (typeof unlock.setAttribute === 'function') {
      unlock.setAttribute('data-prs-free', 'unlock');
      unlock.setAttribute('aria-label', prsFreeTranslator(surface, 'freeUnlock'));
    }
    if (unlock.style) {
      unlock.style.color = 'inherit';
      unlock.style.background = 'transparent';
      unlock.style.border = '1px solid currentColor';
      unlock.style.borderRadius = '4px';
      unlock.style.font = 'inherit';
      unlock.style.padding = '2px 8px';
      unlock.style.cursor = 'pointer';
    }
    ctx.listen(unlock, 'click', ctx.onUnlockClick);
    nodes.unlock = unlock;
    if (nodes.bar && typeof nodes.bar.appendChild === 'function') nodes.bar.appendChild(unlock);
  }

  nodes.hint = make('div', 'prs-free-hint', 'hint', true);
  if (nodes.hint) {
    nodes.hint.textContent = prsFreeTranslator(surface, 'freeHint');
    if (nodes.hint.style) {
      nodes.hint.style.whiteSpace = 'nowrap';
    }
  }

  const ordered = [
    nodes.guideV,
    nodes.guideH,
    nodes.frame,
    nodes.handles.nw,
    nodes.handles.n,
    nodes.handles.ne,
    nodes.handles.e,
    nodes.handles.se,
    nodes.handles.s,
    nodes.handles.sw,
    nodes.handles.w,
    nodes.bar,
    nodes.hint,
  ];
  for (let i = 0; i < ordered.length; i += 1) {
    const node = ordered[i];
    if (!node) continue;
    try {
      overlay.appendChild(node);
    } catch {
      /* a missing node is skipped; the rest still work */
    }
  }
  return nodes;
}

/* -------------------------------------------------------------------------- */
/* The feature                                                                 */
/* -------------------------------------------------------------------------- */

function prsInstallFreeBox(surface) {
  const s = surface && typeof surface === 'object' ? surface : null;
  if (!s) return function () {};
  // Inactive (non-free / busy / readOnly / pending / editing): no listeners, no overlay nodes.
  if (!prsFreeIsActive(prsFreeStateOf(s))) return function () {};

  const slideEl = s.slideEl;
  const overlayEl = s.overlayEl;
  if (!slideEl || !overlayEl || typeof slideEl.addEventListener !== 'function') return function () {};
  const doc =
    slideEl.ownerDocument ||
    (s.shadowRoot && s.shadowRoot.ownerDocument) ||
    (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') return function () {};
  let win = null;
  try {
    win = doc.defaultView || (typeof window !== 'undefined' ? window : null);
  } catch {
    win = null;
  }

  const ctx = {
    surface: s,
    slideEl: slideEl,
    overlayEl: overlayEl,
    doc: doc,
    win: win,
    disposed: false,
    syncing: false,
    timer: null,
    gesture: null,
    keyGesture: null,
    outsideNodes: {},
    outsideClassIds: {},
    committing: false,
    unlocking: false,
    listeners: [],
    nodes: null,
  };

  function listen(target, type, fn, options) {
    if (!target || typeof target.addEventListener !== 'function') return;
    try {
      target.addEventListener(type, fn, options);
      ctx.listeners.push({ target: target, type: type, fn: fn, options: options });
    } catch {
      /* a listener that cannot be attached is skipped */
    }
  }
  ctx.listen = listen;

  function later(fn, ms) {
    try {
      if (win && typeof win.setTimeout === 'function') return win.setTimeout(fn, ms);
      if (typeof setTimeout === 'function') return setTimeout(fn, ms);
    } catch {
      /* fall through to a synchronous call */
    }
    fn();
    return null;
  }

  function readScale() {
    const scale = prsFreeScaleOf(s);
    return scale > 0 ? scale : 1;
  }

  /** Current overlay metrics (screen px → canvas px via 1 / scale, T4.7b M5). */
  function currentMetrics() {
    return prsFreeOverlayMetrics(readScale());
  }

  function detachGesture(g) {
    if (!g) return;
    for (let i = g.listeners.length - 1; i >= 0; i -= 1) {
      const rec = g.listeners[i];
      try {
        rec.target.removeEventListener(rec.type, rec.fn, rec.options);
      } catch {
        /* keep detaching */
      }
    }
    g.listeners = [];
    if (g.pointerId !== null && typeof slideEl.releasePointerCapture === 'function') {
      try {
        slideEl.releasePointerCapture(g.pointerId);
      } catch {
        /* capture may already be gone */
      }
    }
    if (ctx.nodes) prsFreeHideGuides(ctx.nodes);
  }

  function restoreElement(g) {
    if (!g || !g.touched || !g.node) return;
    try {
      if (g.originalStyle === null || g.originalStyle === undefined) {
        if (typeof g.node.removeAttribute === 'function') g.node.removeAttribute('style');
      } else if (typeof g.node.setAttribute === 'function') {
        g.node.setAttribute('style', g.originalStyle);
      }
      g.touched = false;
    } catch {
      /* restoring the optimistic inline style is best-effort */
    }
  }

  function applyPreview(g) {
    const resolved = g.preview;
    if (!resolved) return;
    const box = resolved.box;
    const el = g.node;
    if (el && el.style) {
      try {
        if (g.elementLocked) {
          // Locked elements are position:absolute — move/resize them in place.
          el.style.left = box.left + 'px';
          el.style.top = box.top + 'px';
          el.style.width = box.width + 'px';
          el.style.height = box.height + 'px';
        } else {
          // In-flow elements: translate by the snapped delta, size only on resize.
          el.style.transform =
            'translate(' + (box.left - g.startBox.left) + 'px, ' + (box.top - g.startBox.top) + 'px)';
          if (g.kind === 'resize') {
            el.style.width = box.width + 'px';
            el.style.height = box.height + 'px';
          }
        }
        g.touched = true;
      } catch {
        /* optimistic preview is best-effort */
      }
    }
    if (ctx.nodes) {
      const m = currentMetrics();
      prsFreePaintBox(ctx.nodes, box, Math.ceil(m.handleHit / 2));
      prsFreePaintGuides(ctx.nodes, resolved, m);
    }
  }

  function cancelGesture(claim) {
    const g = ctx.gesture;
    if (!g) return;
    ctx.gesture = null;
    detachGesture(g);
    restoreElement(g);
    if (claim) {
      try {
        if (typeof s.claimClick === 'function') s.claimClick();
      } catch {
        /* claim is best-effort */
      }
    }
    if (!ctx.disposed && !ctx.syncing) sync();
  }

  function samePointer(g, event) {
    if (!g || !event) return false;
    if (g.pointerId !== null && typeof event.pointerId === 'number' && event.pointerId !== g.pointerId) return false;
    return true;
  }

  function onGestureMove(event) {
    const g = ctx.gesture;
    if (!g || ctx.disposed || !samePointer(g, event)) return;
    const state = prsFreeStateOf(s);
    if (state.editing === true || state.busy === true || state.readOnly === true) {
      cancelGesture(false);
      return;
    }
    const clientX = Number.isFinite(event.clientX) ? event.clientX : g.startClientX;
    const clientY = Number.isFinite(event.clientY) ? event.clientY : g.startClientY;
    if (clientX !== g.startClientX || clientY !== g.startClientY) g.moved = true;
    if (!g.started) {
      const dist = Math.hypot(clientX - g.startClientX, clientY - g.startClientY);
      if (!(dist >= PRS_FREE_DRAG_THRESHOLD)) return;
      g.started = true;
      // A drag selects the dragged top-level element (unless it is already the only selection).
      const selected = prsFreeSelectedIds(state);
      if (!(selected.length === 1 && selected[0] === g.elementId)) {
        try {
          if (typeof s.select === 'function') s.select(g.elementId, false);
        } catch {
          /* selection is best-effort */
        }
      }
      if (g.pointerId !== null && typeof slideEl.setPointerCapture === 'function') {
        try {
          slideEl.setPointerCapture(g.pointerId);
        } catch {
          /* window listeners remain the fallback */
        }
      }
      try {
        if (win && typeof win.getSelection === 'function') {
          const selection = win.getSelection();
          if (selection && typeof selection.removeAllRanges === 'function') selection.removeAllRanges();
        }
      } catch {
        /* clearing a text selection is best-effort */
      }
    }
    const scale = readScale();
    const dx = (clientX - g.startClientX) / scale;
    const dy = (clientY - g.startClientY) / scale;
    g.preview = prsFreeResolveBox({
      startBox: g.startBox,
      handle: g.handle,
      mode: g.kind,
      dx: dx,
      dy: dy,
    });
    applyPreview(g);
    if (typeof event.preventDefault === 'function') event.preventDefault();
  }

  async function commitBox(g, box) {
    ctx.committing = true;
    sync();
    let result = null;
    try {
      result = await s.applyOps(
        [{ op: 'setBox', elementId: g.elementId, box: { left: box.left, top: box.top, width: box.width, height: box.height } }],
        { label: prsFreeTranslator(s, g.kind === 'resize' ? 'freeResizeLabel' : 'freeMoveLabel') },
      );
    } catch (error) {
      result = { ok: false, error: error };
    }
    if (ctx.disposed) return;
    ctx.committing = false;
    if (!result || result.ok !== true) {
      // Notice is already shown by the workbench; put the element/overlay back to the last known boxes.
      restoreElement(g);
      sync();
      return;
    }
    // Success: the host pushes fresh html (the feature is re-installed on the new
    // content). If the feature is still mounted on the next tick (e.g. an equal
    // html that does not re-install), restore the old node and re-render from state.
    later(function () {
      if (ctx.disposed) return;
      restoreElement(g);
      sync();
    }, 0);
  }

  function finishUp(event) {
    const g = ctx.gesture;
    if (!g || ctx.disposed || !samePointer(g, event)) return;
    ctx.gesture = null;
    if (!g.started) {
      // A plain click: let T4.1 select the element as usual (no claim, no request).
      detachGesture(g);
      return;
    }
    const clientX = Number.isFinite(event.clientX) ? event.clientX : g.startClientX;
    const clientY = Number.isFinite(event.clientY) ? event.clientY : g.startClientY;
    const scale = readScale();
    const resolved = prsFreeResolveBox({
      startBox: g.startBox,
      handle: g.handle,
      mode: g.kind,
      dx: (clientX - g.startClientX) / scale,
      dy: (clientY - g.startClientY) / scale,
    });
    g.preview = resolved;
    detachGesture(g);
    try {
      if (typeof s.claimClick === 'function') s.claimClick();
    } catch {
      /* claim is best-effort */
    }
    const box = resolved.box;
    const start = g.startBox;
    // A pointerdown+pointerup on a handle without any movement is a click, not
    // a resize: never snap / send a `setBox` for it (the start right edge may be
    // off the 8 px grid, e.g. 500 + 200 = 700).
    const changed =
      g.moved === true &&
      (box.left !== start.left || box.top !== start.top || box.width !== start.width || box.height !== start.height);
    if (!changed) {
      restoreElement(g);
      sync();
      return;
    }
    if (ctx.nodes) {
      // Keep the preview visible while the request is in flight.
      prsFreePaintBox(ctx.nodes, box, Math.ceil(currentMetrics().handleHit / 2));
    }
    void commitBox(g, box);
  }

  function onGestureCancel(event) {
    const g = ctx.gesture;
    if (!g || !samePointer(g, event)) return;
    cancelGesture(false);
  }

  function onGestureKeyDown(event) {
    if (!event || event.key !== 'Escape') return;
    const g = ctx.gesture;
    if (!g) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    cancelGesture(g.started === true);
  }

  function onGestureBlur() {
    if (ctx.gesture) cancelGesture(false);
  }

  /* ---------------------------------------------------------------------- */
  /* T4.7b m6 — hint only until the first action; M11 — keyboard nudge/resize */
  /* ---------------------------------------------------------------------- */

  /** Marks the free hint as seen on this overlay and hides it immediately. */
  function hideHintNow() {
    prsFreeMarkHintSeen(overlayEl);
    if (ctx.nodes) prsFreeSetDisplay(ctx.nodes.hint, false);
  }

  function boxDiffers(a, b) {
    if (!a || !b) return true;
    return a.left !== b.left || a.top !== b.top || a.width !== b.width || a.height !== b.height;
  }

  function onBoxBlur() {
    if (ctx.keyGesture) void commitKeyboard();
  }

  /** Cancels the keyboard gesture without a request (Escape); restores the exact inline style. */
  function cancelKeyboard(claim) {
    const kg = ctx.keyGesture;
    if (!kg) return;
    ctx.keyGesture = null;
    restoreElement(kg);
    if (claim) {
      try {
        if (typeof s.claimClick === 'function') s.claimClick();
      } catch {
        /* claim is best-effort */
      }
    }
    if (!ctx.disposed && !ctx.syncing) sync();
  }

  /**
   * Commits the accumulated keyboard box as ONE `setBox` (Enter / blur). No-op
   * deltas restore the element and send nothing; Escape cancels without a request.
   */
  async function commitKeyboard() {
    const kg = ctx.keyGesture;
    if (!kg) return;
    if (!kg.moved || !kg.box || !boxDiffers(kg.startBox, kg.box)) {
      cancelKeyboard(false);
      return;
    }
    ctx.keyGesture = null;
    // A blur commit is followed by a click: claim it so T4.1 does not re-select.
    try {
      if (typeof s.claimClick === 'function') s.claimClick();
    } catch {
      /* claim is best-effort */
    }
    await commitBox(kg, kg.box);
  }

  /**
   * T4.7b M11 — arrow keys on a focused resize handle resize that edge/corner
   * by 1 canvas px (Shift: 8 px); arrows on the focused move frame nudge the
   * whole element the same way. Enter applies (one setBox), Escape cancels,
   * blur applies. The element is previewed optimistically like a pointer drag.
   */
  function onBoxKeyDown(event) {
    if (!event || ctx.disposed) return;
    const key = typeof event.key === 'string' ? event.key : '';
    if (key === 'Escape' || key === 'Esc') {
      if (!ctx.keyGesture) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      cancelKeyboard(true);
      return;
    }
    if (key === 'Enter') {
      if (!ctx.keyGesture) return;
      if (typeof event.preventDefault === 'function') event.preventDefault();
      if (typeof event.stopPropagation === 'function') event.stopPropagation();
      void commitKeyboard();
      return;
    }
    let dx = 0;
    let dy = 0;
    if (key === 'ArrowLeft') dx = -1;
    else if (key === 'ArrowRight') dx = 1;
    else if (key === 'ArrowUp') dy = -1;
    else if (key === 'ArrowDown') dy = 1;
    else return;
    const step = event.shiftKey === true ? PRS_FREE_KEY_STEP_SHIFT : PRS_FREE_KEY_STEP;
    dx *= step;
    dy *= step;
    if (ctx.committing || ctx.unlocking || ctx.gesture) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    hideHintNow();
    let kg = ctx.keyGesture;
    if (!kg) {
      const state0 = prsFreeStateOf(s);
      if (!prsFreeIsActive(state0)) return;
      const view = prsFreeView(s);
      if (!view.active || !view.top || !view.id || !view.box) return;
      const dir = prsFreeHandleFromTarget(overlayEl, event.target);
      const target = event.target || null;
      const isFrame = !dir && target && typeof target.getAttribute === 'function' && target.getAttribute('data-prs-free') === 'frame';
      const mode = dir ? 'resize' : isFrame ? 'move' : '';
      if (!mode) return;
      kg = {
        kind: mode,
        handle: dir || '',
        pointerId: null,
        startClientX: 0,
        startClientY: 0,
        startBox: { left: view.box.left, top: view.box.top, width: view.box.width, height: view.box.height },
        box: { left: view.box.left, top: view.box.top, width: view.box.width, height: view.box.height },
        elementId: view.id,
        node: view.node,
        elementLocked: view.locked === true,
        originalStyle: view.node && typeof view.node.getAttribute === 'function' ? view.node.getAttribute('style') : null,
        started: true,
        moved: false,
        touched: false,
        preview: null,
        listeners: [],
      };
      ctx.keyGesture = kg;
    }
    const nextBox = prsFreeKeyboardBox({ box: kg.box, mode: kg.kind, handle: kg.handle, dx: dx, dy: dy });
    if (!boxDiffers(kg.box, nextBox)) return;
    kg.box = nextBox;
    kg.moved = true;
    kg.preview = { box: nextBox, guides: { vertical: false, horizontal: false }, guideX: null, guideY: null };
    applyPreview(kg);
  }

  function attachGesture(g) {
    function add(target, type, fn) {
      if (!target || typeof target.addEventListener !== 'function') return;
      try {
        target.addEventListener(type, fn);
        g.listeners.push({ target: target, type: type, fn: fn, options: undefined });
      } catch {
        /* skip */
      }
    }
    add(slideEl, 'pointermove', onGestureMove);
    add(slideEl, 'pointerup', finishUp);
    add(slideEl, 'pointercancel', onGestureCancel);
    if (win) {
      add(win, 'pointermove', onGestureMove);
      add(win, 'pointerup', finishUp);
      add(win, 'pointercancel', onGestureCancel);
      add(win, 'keydown', onGestureKeyDown);
      add(win, 'blur', onGestureBlur);
    }
  }

  function onSlidePointerDown(event) {
    if (ctx.disposed || ctx.gesture || ctx.committing || ctx.unlocking) return;
    if (!event || event.button !== 0 || event.isPrimary === false) return;
    if (ctx.keyGesture) {
      void commitKeyboard();
      return;
    }
    const state = prsFreeStateOf(s);
    if (!prsFreeIsActive(state)) return;
    hideHintNow();
    const target = event.target;
    if (!target || prsFreeIsInteractiveTarget(slideEl, target)) return;
    const topNode = prsFreeTopLevelNode(slideEl, target);
    if (!topNode) return;
    const elementId = topNode.getAttribute('data-id');
    if (typeof elementId !== 'string' || elementId === '') return;
    const elements = Array.isArray(state.elements) ? state.elements : [];
    const element = prsFreeElementById(elements, elementId);
    if (!element || !prsFreeIsTopLevelElement(element, elements)) return;
    const startBox = prsFreeBoxFor(s, elementId, state, topNode);
    if (!startBox || startBox.width <= 0 || startBox.height <= 0) return;
    const g = {
      kind: 'move',
      handle: '',
      pointerId: typeof event.pointerId === 'number' ? event.pointerId : null,
      startClientX: Number.isFinite(event.clientX) ? event.clientX : 0,
      startClientY: Number.isFinite(event.clientY) ? event.clientY : 0,
      startBox: startBox,
      elementId: elementId,
      node: topNode,
      elementLocked: element.locked === true,
      originalStyle: typeof topNode.getAttribute === 'function' ? topNode.getAttribute('style') : null,
      started: false,
      moved: false,
      touched: false,
      preview: null,
      listeners: [],
    };
    ctx.gesture = g;
    attachGesture(g);
  }

  function onHandlePointerDown(event) {
    if (!event || event.button !== 0 || event.isPrimary === false) return;
    if (ctx.disposed || ctx.gesture || ctx.committing || ctx.unlocking) return;
    if (ctx.keyGesture) {
      void commitKeyboard();
      return;
    }
    const dir = prsFreeHandleFromTarget(overlayEl, event.target);
    if (!dir) return;
    const state = prsFreeStateOf(s);
    if (!prsFreeIsActive(state)) return;
    hideHintNow();
    const view = prsFreeView(s);
    if (!view.active || !view.top || !view.id || !view.box) return;
    if (typeof event.preventDefault === 'function') event.preventDefault();
    if (typeof event.stopPropagation === 'function') event.stopPropagation();
    const g = {
      kind: 'resize',
      handle: dir,
      pointerId: typeof event.pointerId === 'number' ? event.pointerId : null,
      startClientX: Number.isFinite(event.clientX) ? event.clientX : 0,
      startClientY: Number.isFinite(event.clientY) ? event.clientY : 0,
      startBox: { left: view.box.left, top: view.box.top, width: view.box.width, height: view.box.height },
      elementId: view.id,
      node: view.node,
      elementLocked: view.locked === true,
      originalStyle: view.node && typeof view.node.getAttribute === 'function' ? view.node.getAttribute('style') : null,
      started: true,
      moved: false,
      touched: false,
      preview: null,
      listeners: [],
    };
    ctx.gesture = g;
    attachGesture(g);
    if (g.pointerId !== null && typeof slideEl.setPointerCapture === 'function') {
      try {
        slideEl.setPointerCapture(g.pointerId);
      } catch {
        /* window listeners remain the fallback */
      }
    }
  }

  function onOverlayPointerDown(event) {
    // Keep overlay pointerdowns away from the slide/T4.1/T4.2 listeners; the
    // slide body has its own pointerdown handler and is not an ancestor here.
    if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
    if (ctx.disposed || !prsFreeIsActive(prsFreeStateOf(s))) return;
    hideHintNow();
  }

  function onOverlayClick(event) {
    // Clicks on the frame/handles/bar/button must not change the selection:
    // arm T4.1's one-shot claim so its click handler swallows this click and
    // resets the flag. The button's own handler runs first (target phase).
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    try {
      if (typeof s.claimClick === 'function') s.claimClick();
    } catch {
      /* claim is best-effort */
    }
  }

  async function unlockElement(elementId) {
    ctx.unlocking = true;
    sync();
    let result = null;
    try {
      result = await s.applyOps([{ op: 'setLocked', elementId: elementId, locked: false }], {
        label: prsFreeTranslator(s, 'freeUnlockLabel'),
      });
    } catch (error) {
      result = { ok: false, error: error };
    }
    if (ctx.disposed) return;
    ctx.unlocking = false;
    if (!result || result.ok !== true) {
      sync();
      return;
    }
    // Selection stays as is; the new html re-installs the feature (bar gone,
    // handles around the in-flow position). Refresh once more on the next tick
    // in case the html did not change identity.
    sync();
    later(function () {
      if (!ctx.disposed) sync();
    }, 0);
  }

  function onUnlockClick(event) {
    if (event && typeof event.preventDefault === 'function') event.preventDefault();
    hideHintNow();
    try {
      if (typeof s.claimClick === 'function') s.claimClick();
    } catch {
      /* claim is best-effort */
    }
    if (ctx.disposed || ctx.unlocking || ctx.committing || ctx.gesture) return;
    const view = prsFreeView(s);
    if (!view.active || !view.top || view.locked !== true || !view.id) return;
    void unlockElement(view.id);
  }

  /**
   * T4.7b m7 — L013 badges + element highlight. One badge per element that is
   * (partly) outside the canvas; the badge is clamped into the visible area
   * near the element, the element gets the `prs-free-outside` amber highlight.
   * Stale badges/classes are removed when the element is back inside.
   */
  function syncOutside(state, list, m) {
    const nodes = ctx.nodes;
    if (!nodes || !overlayEl) return;
    const want = {};
    for (let i = 0; i < list.length; i += 1) {
      if (list[i] && typeof list[i].id === 'string' && list[i].id !== '') want[list[i].id] = list[i];
    }
    const present = {};
    for (const id in want) {
      present[id] = true;
      let badge = ctx.outsideNodes[id];
      if (!badge) {
        badge = ctx.doc.createElement('div');
        if (!badge) continue;
        badge.className = 'prs-free-l013';
        if (typeof badge.setAttribute === 'function') {
          badge.setAttribute('data-prs-free', 'l013');
          badge.setAttribute('data-prs-free-l013', id);
          badge.setAttribute('aria-hidden', 'true');
        }
        try {
          overlayEl.appendChild(badge);
        } catch {
          continue;
        }
        ctx.outsideNodes[id] = badge;
      }
      const item = want[id];
      badge.textContent = prsFreeTranslator(s, 'freeOutsideCanvas', id);
      if (typeof badge.setAttribute === 'function') {
        badge.setAttribute('title', item.message || prsFreeTranslator(s, 'freeOutsideCanvasTitle'));
      }
      if (badge.style) {
        badge.style.fontSize = m.font + 'px';
        badge.style.lineHeight = '1.2';
        badge.style.padding = m.padY + 'px ' + m.padX + 'px';
        badge.style.borderRadius = m.radius + 'px';
        const box = prsFreeBoxFor(s, id, state, null);
        if (box) {
          // Clamp the badge anchor into the visible canvas; it is drawn above
          // the element's top edge (CSS transform: translate(-50%, -100%)).
          const cx = prsFreeClamp(Math.round(box.left + box.width / 2), 120, 1800);
          const cy = prsFreeClamp(Math.round(box.top - 10), 40, 1068);
          badge.style.left = cx + 'px';
          badge.style.top = cy + 'px';
        } else {
          badge.style.left = '960px';
          badge.style.top = '40px';
        }
      }
    }
    for (const id in ctx.outsideNodes) {
      if (present[id]) continue;
      const badge = ctx.outsideNodes[id];
      try {
        if (badge && badge.parentElement === overlayEl && typeof overlayEl.removeChild === 'function') overlayEl.removeChild(badge);
      } catch {
        /* the overlay may already be cleared by T4.1 */
      }
      delete ctx.outsideNodes[id];
    }
    // Amber highlight on the element nodes themselves (class is ours; T4.1's
    // selected/focused/highlighted classes are recomputed independently).
    for (const id in ctx.outsideClassIds) {
      if (present[id]) continue;
      const node = prsFreeFindNode(slideEl, id);
      if (node && node.classList && typeof node.classList.remove === 'function') {
        try {
          node.classList.remove('prs-free-outside');
        } catch {
          /* best-effort */
        }
      }
      delete ctx.outsideClassIds[id];
    }
    for (const id in present) {
      if (ctx.outsideClassIds[id]) continue;
      const node = prsFreeFindNode(slideEl, id);
      if (node && node.classList && typeof node.classList.add === 'function') {
        try {
          node.classList.add('prs-free-outside');
          ctx.outsideClassIds[id] = true;
        } catch {
          /* best-effort */
        }
      }
    }
  }

  function sync() {
    if (ctx.disposed || !ctx.nodes || ctx.syncing) return;
    ctx.syncing = true;
    try {
      const m = currentMetrics();
      const state = prsFreeStateOf(s);
      if (ctx.gesture && !prsFreeIsActive(state)) cancelGesture(false);
      if (ctx.keyGesture && !prsFreeIsActive(state)) {
        // Cannot call cancelKeyboard() here — it would re-enter sync().
        const kg = ctx.keyGesture;
        ctx.keyGesture = null;
        restoreElement(kg);
      }
      const view = prsFreeView(s);
      const active = view.active === true;
      // m6: the hint lives only until the first action and never shares the top
      // strip with the selected (bar) state — it is hidden as soon as a
      // top-level element is selected.
      const showHint = active && !view.top && !prsFreeHintWasSeen(overlayEl);
      prsFreeSetDisplay(ctx.nodes.hint, showHint);
      const g = ctx.gesture;
      const kg = ctx.keyGesture;
      let box = null;
      let guides = null;
      if (g && g.started && g.preview) {
        box = g.preview.box;
        guides = g.preview;
      } else if (kg && kg.moved && kg.box) {
        box = kg.box;
      } else if (active && view.top && view.box) {
        box = view.box;
      }
      const inset = Math.ceil(m.handleHit / 2);
      const showBox = !!box && box.width > 0 && box.height > 0 && active && !ctx.committing && !ctx.unlocking;
      ctx.nodes.outside = showBox === true && prsFreeBoxOutsideCanvas(box);
      if (showBox) {
        prsFreePaintBox(ctx.nodes, box, inset);
        if (guides) prsFreePaintGuides(ctx.nodes, guides, m);
        else prsFreeHideGuides(ctx.nodes);
      } else {
        prsFreeHideBox(ctx.nodes);
        prsFreeHideGuides(ctx.nodes);
      }
      if (ctx.nodes.frame && ctx.nodes.frame.classList && typeof ctx.nodes.frame.classList.toggle === 'function') {
        try {
          ctx.nodes.frame.classList.toggle('prs-free-frame-outside', ctx.nodes.outside === true);
        } catch {
          /* best-effort */
        }
      }
      prsFreeApplyMetrics(ctx.nodes, m);
      try {
        if (overlayEl && overlayEl.style && typeof overlayEl.style.setProperty === 'function') {
          overlayEl.style.setProperty('--prs-inv-scale', String(m.inv));
        }
      } catch {
        /* custom-property mirror is best-effort */
      }
      const showBar = active && view.top && view.locked === true && !ctx.committing && !ctx.unlocking;
      prsFreeSetDisplay(ctx.nodes.bar, showBar);
      prsFreeSetDisplay(ctx.nodes.unlock, showBar);
      if (ctx.nodes.unlock) {
        const disabled = ctx.unlocking === true || ctx.committing === true || state.pending === true;
        try {
          ctx.nodes.unlock.disabled = disabled;
        } catch {
          /* best-effort */
        }
        if (typeof ctx.nodes.unlock.setAttribute === 'function' && typeof ctx.nodes.unlock.removeAttribute === 'function') {
          try {
            if (disabled) ctx.nodes.unlock.setAttribute('disabled', 'disabled');
            else ctx.nodes.unlock.removeAttribute('disabled');
          } catch {
            /* best-effort */
          }
        }
      }
      syncOutside(state, active ? prsFreeOutsideList(state) : [], m);
    } finally {
      ctx.syncing = false;
    }
  }

  ctx.onHandlePointerDown = onHandlePointerDown;
  ctx.onUnlockClick = onUnlockClick;
  ctx.onBoxKeyDown = onBoxKeyDown;
  ctx.onBoxBlur = onBoxBlur;
  const nodes = prsFreeBuildOverlay(ctx);
  if (!nodes) return function () {};
  ctx.nodes = nodes;

  listen(slideEl, 'pointerdown', onSlidePointerDown);
  listen(slideEl, 'click', function () {
    later(function () {
      if (!ctx.disposed) sync();
    }, 0);
  });
  listen(overlayEl, 'pointerdown', onOverlayPointerDown);
  listen(overlayEl, 'click', onOverlayClick);

  function startTimer() {
    try {
      if (win && typeof win.setInterval === 'function') {
        ctx.timer = win.setInterval(function () {
          sync();
        }, PRS_FREE_SYNC_MS);
      } else if (typeof setInterval === 'function') {
        ctx.timer = setInterval(function () {
          sync();
        }, PRS_FREE_SYNC_MS);
      }
    } catch {
      ctx.timer = null;
    }
  }

  function stopTimer() {
    if (ctx.timer === null || ctx.timer === undefined) return;
    try {
      if (win && typeof win.clearInterval === 'function') win.clearInterval(ctx.timer);
      else if (typeof clearInterval === 'function') clearInterval(ctx.timer);
    } catch {
      /* best-effort */
    }
    ctx.timer = null;
  }

  startTimer();
  sync();

  return function dispose() {
    if (ctx.disposed) return;
    const g = ctx.gesture;
    const kg = ctx.keyGesture;
    ctx.keyGesture = null;
    ctx.disposed = true;
    stopTimer();
    if (g) {
      ctx.gesture = null;
      detachGesture(g);
      restoreElement(g);
    }
    if (kg) restoreElement(kg);
    for (let i = ctx.listeners.length - 1; i >= 0; i -= 1) {
      const rec = ctx.listeners[i];
      try {
        rec.target.removeEventListener(rec.type, rec.fn, rec.options);
      } catch {
        /* keep removing */
      }
    }
    ctx.listeners = [];
    const all = [
      nodes.guideV,
      nodes.guideH,
      nodes.frame,
      nodes.handles.nw,
      nodes.handles.n,
      nodes.handles.ne,
      nodes.handles.e,
      nodes.handles.se,
      nodes.handles.s,
      nodes.handles.sw,
      nodes.handles.w,
      nodes.bar,
      nodes.hint,
    ];
    for (let i = 0; i < all.length; i += 1) {
      const node = all[i];
      if (!node) continue;
      try {
        if (node.parentElement === overlayEl && typeof overlayEl.removeChild === 'function') overlayEl.removeChild(node);
      } catch {
        /* the overlay may already be cleared by T4.1 */
      }
    }
    for (const id in ctx.outsideNodes) {
      const badge = ctx.outsideNodes[id];
      try {
        if (badge && badge.parentElement === overlayEl && typeof overlayEl.removeChild === 'function') overlayEl.removeChild(badge);
      } catch {
        /* the overlay may already be cleared by T4.1 */
      }
    }
    ctx.outsideNodes = {};
    for (const id in ctx.outsideClassIds) {
      const node = prsFreeFindNode(slideEl, id);
      if (node && node.classList && typeof node.classList.remove === 'function') {
        try {
          node.classList.remove('prs-free-outside');
        } catch {
          /* best-effort */
        }
      }
    }
    ctx.outsideClassIds = {};
    ctx.nodes = null;
  };
}

prsExtensions.canvasFeatures.push({ id: PRS_FREE_BOX_FEATURE, install: prsInstallFreeBox });
