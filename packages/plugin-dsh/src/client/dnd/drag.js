/* global window, document */
/*
 * T4.3 DnD — pointer gesture, ghost/indicator overlay and the single
 * `moveElement` drop (ADR-04 §1, SPEC §15).
 *
 * Rules of the gesture:
 *   - `pointerdown` (primary button, non-free, not busy/readOnly/pending/
 *     editing, not on a link/button/input/contenteditable) only remembers the
 *     `[data-id]` element under the pointer; a press without movement stays a
 *     plain click for T4.1;
 *   - the drag starts after PRS_DND_THRESHOLD_PX px. Only then is the text
 *     `preventDefault`-ed and the next click claimed (`surface.claimClick()`);
 *     a source-only refusal (list container, nested element, steps/fragment,
 *     compact HTML) shows one notice and never creates a ghost/indicator;
 *   - `pointermove` hit-tests through the shadow root, resolves the target with
 *     the pure precheck in targets.js and shows a thin line inside the target's
 *     overlay box (canvas px = viewport px / getScale()); `pointermove` never
 *     sends a patch;
 *   - `pointerup` sends exactly one `{op:'moveElement', …}` via
 *     `surface.applyOps([op], {label})`; the workbench writes history and the
 *     host stays the source of truth (E016/E017/E019/E409 come back as normal
 *     errors and are shown by the workbench notice — the visual is removed and
 *     nothing in the DOM is changed by this feature);
 *   - Escape / pointercancel / window blur cancel the drag silently. The source
 *     DOM element is never moved: the ghost is an overlay box that follows the
 *     pointer and the source element is only dimmed until cleanup.
 *
 * Listeners live on `window` (capture) plus cleanup in the disposer; the
 * overlay (`surface.overlayEl`) is owned by T4.1 and only our nodes are added
 * and removed. Cursor hints are in our own `<style data-prs-dnd="style">` node
 * inside the overlay with no literal colours.
 */

const PRS_DND_STYLE_TEXT = [
  '.prs-slide .prs-dnd-candidate { cursor: grab; }',
  '.prs-slide.prs-dnd-dragging, .prs-slide.prs-dnd-dragging * { cursor: grabbing !important; -webkit-user-select: none; user-select: none; }',
  /* T4.7b m1: hovering a forbidden target shows not-allowed instead of grabbing. */
  '.prs-slide.prs-dnd-dragging.prs-dnd-forbidden, .prs-slide.prs-dnd-dragging.prs-dnd-forbidden * { cursor: not-allowed !important; }',
].join('\n');

function prsDndTagOf(node) {
  if (!node || typeof node !== 'object') return '';
  return typeof node.tagName === 'string' ? node.tagName.toLowerCase() : '';
}

function prsDndAttr(node, name) {
  if (!node || typeof node.getAttribute !== 'function') return '';
  try {
    const value = node.getAttribute(name);
    return value == null ? '' : String(value);
  } catch {
    return '';
  }
}

function prsDndIsElement(node) {
  return !!node && typeof node === 'object' && (node.nodeType === 1 || typeof node.getAttribute === 'function');
}

function prsDndInsideSlide(node, slideEl) {
  if (!node || !slideEl) return false;
  if (node === slideEl) return true;
  try {
    return typeof slideEl.contains === 'function' && slideEl.contains(node);
  } catch {
    return false;
  }
}

/** `composedPath()` of a pointer event (with a parent-chain fallback), as a plain array. */
function prsDndEventPath(event) {
  if (!event || typeof event !== 'object') return [];
  let raw = null;
  if (typeof event.composedPath === 'function') {
    try {
      raw = event.composedPath();
    } catch {
      raw = null;
    }
  }
  if (raw && typeof raw.length === 'number' && raw.length > 0) {
    const out = [];
    for (let i = 0; i < raw.length; i += 1) out.push(raw[i]);
    return out;
  }
  const out = [];
  let node = event.target || null;
  for (let guard = 0; node && guard < 64; guard += 1) {
    out.push(node);
    node = node.parentNode || node.host || null;
  }
  return out;
}

/** True when the pointer went down on an interactive/editing target (we must not start a drag there). */
function prsDndIsBlockedTarget(path, slideEl) {
  for (let i = 0; i < path.length; i += 1) {
    const node = path[i];
    if (!prsDndIsElement(node)) continue;
    if (node === slideEl) break;
    const tag = prsDndTagOf(node);
    if (tag === 'button' || tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (tag === 'a' && typeof node.hasAttribute === 'function') {
      try {
        if (node.hasAttribute('href')) return true;
      } catch {
        /* keep checking */
      }
    }
    if (typeof node.hasAttribute === 'function' && typeof node.getAttribute === 'function') {
      try {
        if (node.hasAttribute('contenteditable')) {
          const ce = prsDndAttr(node, 'contenteditable');
          if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
        }
      } catch {
        /* keep checking */
      }
    }
    if (node.isContentEditable === true) return true;
    if (node.classList && typeof node.classList.contains === 'function') {
      if (node.classList.contains('cm-editor') || node.classList.contains('cm-content')) return true;
    }
  }
  return false;
}

/** Nearest `[data-id]` ancestor-or-self inside the slide (nested containers included). */
function prsDndFirstDataId(path, slideEl) {
  for (let i = 0; i < path.length; i += 1) {
    const node = path[i];
    if (!prsDndIsElement(node) || !prsDndInsideSlide(node, slideEl)) continue;
    if (typeof node.hasAttribute === 'function' && node.hasAttribute('data-id')) {
      const id = prsDndAttr(node, 'data-id');
      if (id) return node;
    }
  }
  return null;
}

function prsDndNearestList(node, slideEl) {
  let cur = node && node.parentElement ? node.parentElement : null;
  for (let guard = 0; cur && guard < 32; guard += 1) {
    if (cur === slideEl) break;
    const tag = prsDndTagOf(cur);
    if (prsDndIsElement(cur) && (tag === 'ul' || tag === 'ol')) return cur;
    cur = cur.parentElement || null;
  }
  return null;
}

/**
 * Hit-test target: the nearest ancestor-or-self `[data-id]` that is a valid
 * anchor — a direct child of `.prs-slide` or an `<li>` of a top-level
 * `ul`/`ol`. Nested `[data-id]` nodes are skipped in favour of their top-level
 * container; the dragged element itself is returned so the resolver can say
 * "self/descendant" and hide the indicator.
 */
function prsDndFindTargetNode(node, slideEl) {
  let cur = node;
  for (let guard = 0; cur && cur !== slideEl && guard < 64; guard += 1) {
    if (prsDndIsElement(cur) && typeof cur.hasAttribute === 'function' && cur.hasAttribute('data-id')) {
      const parent = cur.parentElement || null;
      if (parent === slideEl) return cur;
      const tag = prsDndTagOf(cur);
      if (tag === 'li' && parent && (prsDndTagOf(parent) === 'ul' || prsDndTagOf(parent) === 'ol') && (parent.parentElement || null) === slideEl) return cur;
    }
    cur = cur.parentElement || null;
  }
  return null;
}

function prsDndFindNodeById(slideEl, id) {
  if (!slideEl || typeof slideEl.querySelectorAll !== 'function' || !id) return null;
  let nodes = [];
  try {
    nodes = slideEl.querySelectorAll('[data-id]');
  } catch {
    nodes = [];
  }
  for (let i = 0; i < nodes.length; i += 1) {
    if (prsDndAttr(nodes[i], 'data-id') === id) return nodes[i];
  }
  return null;
}

function prsDndScaleOf(surface) {
  try {
    const scale = typeof surface.getScale === 'function' ? surface.getScale() : 0;
    return typeof scale === 'number' && Number.isFinite(scale) && scale > 0 ? scale : 1;
  } catch {
    return 1;
  }
}

/**
 * T4.7b m2 — the CONTENT box of an element in viewport px: the union of the
 * client rects of its text/inline content (`Range.getClientRects`), clipped to
 * the element's own border box. A full-width block (h2, li, a group container)
 * therefore yields the box of what is actually drawn instead of the whole slot
 * width; elements without measurable content (images, empty wrappers) fall back
 * to their own rect. Never throws; returns null only when the element cannot
 * be measured at all.
 */
function prsDndContentBox(el) {
  let rect = null;
  try {
    rect = el.getBoundingClientRect();
  } catch {
    return null;
  }
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) return null;
  let left = rect.left;
  let top = rect.top;
  let right = rect.right;
  let bottom = rect.bottom;
  try {
    const doc = el.ownerDocument;
    if (doc && typeof doc.createRange === 'function') {
      const range = doc.createRange();
      range.selectNodeContents(el);
      const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null;
      if (rects && rects.length > 0) {
        let l = Infinity;
        let t = Infinity;
        let r = -Infinity;
        let b = -Infinity;
        let count = 0;
        for (let i = 0; i < rects.length; i += 1) {
          const q = rects[i];
          if (!q || !(q.width > 0) || !(q.height > 0)) continue;
          if (![q.left, q.top, q.right, q.bottom].every(Number.isFinite)) continue;
          l = Math.min(l, q.left);
          t = Math.min(t, q.top);
          r = Math.max(r, q.right);
          b = Math.max(b, q.bottom);
          count += 1;
        }
        if (count > 0 && r > l && b > t) {
          left = Math.max(rect.left, l);
          top = Math.max(rect.top, t);
          right = Math.min(rect.right, r);
          bottom = Math.min(rect.bottom, b);
        }
      }
    }
  } catch {
    /* content measurement is best-effort: fall back to the element rect */
  }
  if (!(right > left) || !(bottom > top)) {
    left = rect.left;
    top = rect.top;
    right = rect.right;
    bottom = rect.bottom;
  }
  return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
}

/** Viewport rect → canvas-px box using the slide rect and getScale(). */
function prsDndToCanvasBox(rect, slideRect, scale) {
  if (!rect || !slideRect || !(scale > 0)) return null;
  return {
    left: (rect.left - slideRect.left) / scale,
    top: (rect.top - slideRect.top) / scale,
    width: rect.width / scale,
    height: rect.height / scale,
  };
}

/**
 * Installs the pointer DnD feature on a canvas `surface` and returns its
 * disposer (removes listeners, aborts an active drag, removes our overlay nodes
 * and classes, restores a dimmed source element).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- registered as the canvas feature install in dnd/index.js (shared factory scope)
function prsInstallDnd(surface) {
  if (!surface || !surface.shadowRoot || !surface.slideEl || !surface.overlayEl) return function () {};
  if (typeof window === 'undefined') return function () {};
  const shadowRoot = surface.shadowRoot;
  const slideEl = surface.slideEl;
  const overlayEl = surface.overlayEl;
  let disposed = false;
  let candidate = null;
  let drag = null;
  let styleEl = null;
  let listCounter = 0;
  const listKeys = typeof WeakMap === 'function' ? new WeakMap() : null;

  function readState() {
    try {
      const state = typeof surface.getState === 'function' ? surface.getState() : null;
      return state && typeof state === 'object' ? state : {};
    } catch {
      return {};
    }
  }

  function listKeyFor(listEl) {
    if (!listEl) return null;
    if (listKeys !== null) {
      let key = listKeys.get(listEl);
      if (key === undefined) {
        listCounter += 1;
        key = 'list-' + listCounter;
        listKeys.set(listEl, key);
      }
      return key;
    }
    return null;
  }

  function describe(el) {
    const tag = prsDndTagOf(el);
    if (tag === 'li') {
      const list = prsDndNearestList(el, slideEl);
      return {
        tag: 'li',
        topLevel: false,
        slot: '',
        listKey: listKeyFor(list),
        listTag: list ? prsDndTagOf(list) : '',
        listSlot: list ? prsDndAttr(list, 'data-slot') : '',
        listId: list ? prsDndAttr(list, 'data-id') : '',
        listTopLevel: !!list && (list.parentElement || null) === slideEl,
      };
    }
    return {
      tag: tag,
      topLevel: (el.parentElement || null) === slideEl,
      slot: prsDndAttr(el, 'data-slot'),
      listKey: null,
      listTag: '',
      listSlot: '',
      listId: '',
      listTopLevel: false,
    };
  }

  function hasFragment(el) {
    if (!el || typeof el.hasAttribute !== 'function') return false;
    try {
      return el.hasAttribute('data-fragment');
    } catch {
      return false;
    }
  }

  function markCandidates() {
    const st = readState();
    if (st.layout === 'free' || st.layout === 'steps') return;
    const info = st.layoutInfo && typeof st.layoutInfo === 'object' ? st.layoutInfo : null;
    if (info && (info.id === 'steps' || (info.constraints && info.constraints.fragmentPerStep === true))) return;
    const direct = slideEl.children || [];
    for (let i = 0; i < direct.length; i += 1) {
      const child = direct[i];
      if (!prsDndIsElement(child)) continue;
      const tag = prsDndTagOf(child);
      if (tag === 'ul' || tag === 'ol') {
        const items = child.children || [];
        for (let j = 0; j < items.length; j += 1) {
          const li = items[j];
          if (!prsDndIsElement(li) || prsDndTagOf(li) !== 'li' || !prsDndAttr(li, 'data-id') || hasFragment(li)) continue;
          if (li.classList) {
            try {
              li.classList.add('prs-dnd-candidate');
            } catch {
              /* cursor hint is best-effort */
            }
          }
        }
        continue;
      }
      if (!prsDndAttr(child, 'data-id') || hasFragment(child)) continue;
      if (child.classList) {
        try {
          child.classList.add('prs-dnd-candidate');
        } catch {
          /* cursor hint is best-effort */
        }
      }
    }
  }

  function unmarkCandidates() {
    try {
      const nodes = typeof slideEl.querySelectorAll === 'function' ? slideEl.querySelectorAll('[data-id]') : [];
      for (let i = 0; i < nodes.length; i += 1) {
        if (nodes[i] && nodes[i].classList) nodes[i].classList.remove('prs-dnd-candidate');
      }
    } catch {
      /* best-effort cleanup */
    }
  }

  function hideIndicator() {
    if (!drag || !drag.indicatorEl || !drag.indicatorEl.style) return;
    drag.indicatorEl.style.display = 'none';
  }

  function cleanupDrag() {
    if (!drag) return;
    const d = drag;
    drag = null;
    try {
      if (d.ghostEl && d.ghostEl.parentNode) d.ghostEl.parentNode.removeChild(d.ghostEl);
    } catch {
      /* overlay may have been cleared by T4.1 */
    }
    try {
      if (d.indicatorEl && d.indicatorEl.parentNode) d.indicatorEl.parentNode.removeChild(d.indicatorEl);
    } catch {
      /* overlay may have been cleared by T4.1 */
    }
    try {
      if (d.sourceEl && d.sourceEl.style) d.sourceEl.style.opacity = d.prevOpacity;
    } catch {
      /* the element may be gone after a re-render */
    }
    try {
      if (slideEl.classList) slideEl.classList.remove('prs-dnd-dragging');
    } catch {
      /* best-effort */
    }
    try {
      if (slideEl.classList) slideEl.classList.remove('prs-dnd-forbidden');
    } catch {
      /* best-effort */
    }
    try {
      if (typeof slideEl.releasePointerCapture === 'function' && d.pointerId !== undefined) slideEl.releasePointerCapture(d.pointerId);
    } catch {
      /* capture may already be released */
    }
  }

  function cancelDrag() {
    candidate = null;
    cleanupDrag();
  }

  /** DOM member elements used for the main-axis decision: list items or flat slot siblings. */
  function memberElements(targetEl) {
    const out = [];
    if (prsDndTagOf(targetEl) === 'li') {
      const list = prsDndNearestList(targetEl, slideEl);
      const items = list && list.children ? list.children : [];
      for (let i = 0; i < items.length; i += 1) {
        if (prsDndIsElement(items[i]) && prsDndTagOf(items[i]) === 'li' && prsDndAttr(items[i], 'data-id')) out.push(items[i]);
      }
      return out;
    }
    const slot = prsDndAttr(targetEl, 'data-slot');
    const direct = slideEl.children || [];
    for (let i = 0; i < direct.length; i += 1) {
      const child = direct[i];
      if (prsDndIsElement(child) && prsDndAttr(child, 'data-id') && prsDndAttr(child, 'data-slot') === slot) out.push(child);
    }
    return out;
  }

  /** Hit-test + placement + pure precheck for one pointer position. */
  function computeDrop(event) {
    if (!drag) return null;
    const st = readState();
    if (st.layout === 'free' || st.busy === true || st.readOnly === true || st.editing === true) return null;
    const x = typeof event.clientX === 'number' ? event.clientX : 0;
    const y = typeof event.clientY === 'number' ? event.clientY : 0;
    let hit = null;
    if (shadowRoot && typeof shadowRoot.elementFromPoint === 'function') {
      try {
        hit = shadowRoot.elementFromPoint(x, y);
      } catch {
        hit = null;
      }
    }
    if (!hit) return null;
    const targetEl = prsDndFindTargetNode(hit, slideEl);
    if (!targetEl) return null;
    const targetId = prsDndAttr(targetEl, 'data-id');
    if (!targetId) return null;
    const memberEls = memberElements(targetEl);
    const memberRects = [];
    const members = [];
    for (let i = 0; i < memberEls.length; i += 1) {
      try {
        memberRects.push(memberEls[i].getBoundingClientRect());
      } catch {
        /* skip unmeasurable nodes */
      }
      members.push(prsDndAttr(memberEls[i], 'data-id'));
    }
    let rect;
    try {
      rect = targetEl.getBoundingClientRect();
    } catch {
      return null;
    }
    // T4.7b m2: placement + insertion line follow the target's CONTENT box, not
    // the full block/slot width.
    const contentRect = prsDndContentBox(targetEl) || rect;
    const axis = prsDndChooseAxis(memberRects);
    const placement = prsDndPlacementAt({ x: x, y: y }, contentRect, axis);
    const res = prsDndResolveDrop({
      state: st,
      sourceId: drag.sourceId,
      targetId: targetId,
      placement: placement,
      moving: describe(drag.sourceEl),
      target: describe(targetEl),
      members: members,
    });
    return { res: res, targetEl: targetEl, rect: rect, contentRect: contentRect, placement: placement, axis: axis };
  }

  function showIndicator(out, slideRect, scale, metrics) {
    if (!drag || !drag.indicatorEl || !out || !out.res || out.res.ok !== true || out.res.noop === true) return;
    const ind = drag.indicatorEl;
    const before = out.placement === 'before';
    ind.className = before ? 'prs-drop-before' : 'prs-drop-after';
    ind.style.display = 'block';
    // T4.7b m2: the insertion line spans the target's CONTENT box; the line is
    // ≥ 2 screen px thick (M5) and expressed in canvas px.
    const m = metrics || prsDndOverlayMetrics(scale);
    const line = m.line;
    const rect = out.contentRect || out.rect;
    const canvas = prsDndToCanvasBox(rect, slideRect, scale);
    if (!canvas) return;
    if (out.axis === 'x') {
      const x = before ? canvas.left : canvas.left + canvas.width;
      ind.style.left = x - line / 2 + 'px';
      ind.style.top = canvas.top + 'px';
      ind.style.width = line + 'px';
      ind.style.height = Math.max(line, canvas.height) + 'px';
      ind.style.marginTop = '0px';
    } else {
      const y = before ? canvas.top : canvas.top + canvas.height;
      ind.style.left = canvas.left + 'px';
      ind.style.top = y - line / 2 + 'px';
      ind.style.width = Math.max(line, canvas.width) + 'px';
      ind.style.height = line + 'px';
      ind.style.marginTop = '0px';
    }
  }

  /** T4.7b m1: not-allowed cursor while hovering a forbidden drop target. */
  function setForbidden(value) {
    try {
      if (slideEl && slideEl.classList) {
        if (value) slideEl.classList.add('prs-dnd-forbidden');
        else slideEl.classList.remove('prs-dnd-forbidden');
      }
    } catch {
      /* cursor hint is best-effort */
    }
  }

  function updateDrag(event) {
    if (!drag) return;
    const scale = prsDndScaleOf(surface);
    const metrics = prsDndOverlayMetrics(scale);
    let slideRect;
    try {
      slideRect = slideEl.getBoundingClientRect();
    } catch {
      return;
    }
    const x = typeof event.clientX === 'number' ? event.clientX : 0;
    const y = typeof event.clientY === 'number' ? event.clientY : 0;
    if (drag.ghostEl && drag.ghostEl.style) {
      // T4.7b m2: ghost = content box of the dragged element, clamped into the
      // 1920×1080 canvas (it never leaves the visible area).
      const ghostBox = prsDndClampGhost({
        left: (x - slideRect.left) / scale - drag.grabDx,
        top: (y - slideRect.top) / scale - drag.grabDy,
        width: drag.width,
        height: drag.height,
      });
      drag.ghostEl.style.left = ghostBox.left + 'px';
      drag.ghostEl.style.top = ghostBox.top + 'px';
      drag.ghostEl.style.width = ghostBox.width + 'px';
      drag.ghostEl.style.height = ghostBox.height + 'px';
      drag.ghostEl.style.borderWidth = metrics.ghostBorder + 'px';
      drag.ghostEl.style.borderRadius = metrics.radius + 'px';
    }
    let out = null;
    try {
      out = computeDrop(event);
    } catch {
      out = null;
    }
    if (!out || !out.res || out.res.ok !== true || out.res.noop === true) {
      // Forbidden target → not-allowed; self/descendant/no target → normal grabbing.
      setForbidden(!!(out && out.res && out.res.ok !== true && out.res.reason !== 'self' && out.res.reason !== 'descendant'));
      hideIndicator();
      return;
    }
    setForbidden(false);
    showIndicator(out, slideRect, scale, metrics);
  }

  function beginDrag(event) {
    const cand = candidate;
    candidate = null;
    if (!cand || !event) return;
    const st = readState();
    if (st.layout === 'free' || st.busy === true || st.readOnly === true || st.pending === true || st.editing === true) return;
    let srcEl = null;
    try {
      srcEl = prsDndFindNodeById(slideEl, cand.id);
    } catch {
      srcEl = null;
    }
    if (!srcEl) return;
    const validation = prsDndValidateSource(st, cand.id, describe(srcEl));
    if (!validation.ok) {
      if (validation.reason === 'free' || validation.reason === 'missing-source') return;
      try {
        surface.claimClick();
      } catch {
        /* claim is best-effort */
      }
      if (validation.noticeKey) {
        try {
          surface.notify('info', surface.t(validation.noticeKey));
        } catch {
          /* a notice must never break the gesture */
        }
      }
      return;
    }
    try {
      surface.claimClick();
    } catch {
      /* claim is best-effort */
    }
    if (typeof event.preventDefault === 'function' && event.cancelable !== false) {
      try {
        event.preventDefault();
      } catch {
        /* non-cancelable event */
      }
    }
    const scale = prsDndScaleOf(surface);
    const metrics = prsDndOverlayMetrics(scale);
    const srcRect = srcEl.getBoundingClientRect();
    const slideRect = slideEl.getBoundingClientRect();
    const x = typeof event.clientX === 'number' ? event.clientX : 0;
    const y = typeof event.clientY === 'number' ? event.clientY : 0;
    // T4.7b m2: ghost = CONTENT box (text/inline rects clipped to the element),
    // in canvas px; the grab offset stays inside that box so the pointer keeps
    // holding the ghost even when pressed in the block's empty side area.
    const content = prsDndContentBox(srcEl) || { left: srcRect.left, top: srcRect.top, width: srcRect.width, height: srcRect.height };
    const ghostW = Math.max(0, Math.min(content.width / scale, 1920));
    const ghostH = Math.max(0, Math.min(content.height / scale, 1080));
    let ghost = null;
    let indicator = null;
    try {
      ghost = document.createElement('div');
      ghost.className = 'prs-drag-ghost';
      if (typeof ghost.setAttribute === 'function') {
        ghost.setAttribute('aria-hidden', 'true');
        ghost.setAttribute('data-prs-dnd', 'ghost');
      }
      if (ghost.style) {
        ghost.style.boxSizing = 'border-box';
        ghost.style.borderWidth = metrics.ghostBorder + 'px';
        ghost.style.borderRadius = metrics.radius + 'px';
      }
      overlayEl.appendChild(ghost);
    } catch {
      ghost = null;
    }
    try {
      indicator = document.createElement('div');
      indicator.className = 'prs-drop-before';
      if (typeof indicator.setAttribute === 'function') indicator.setAttribute('aria-hidden', 'true');
      indicator.style.display = 'none';
      overlayEl.appendChild(indicator);
    } catch {
      indicator = null;
    }
    drag = {
      sourceId: cand.id,
      pointerId: cand.pointerId !== undefined ? cand.pointerId : event.pointerId,
      sourceEl: srcEl,
      ghostEl: ghost,
      indicatorEl: indicator,
      prevOpacity: srcEl.style && typeof srcEl.style.opacity === 'string' ? srcEl.style.opacity : '',
      grabDx: Math.max(0, Math.min((x - content.left) / scale, ghostW)),
      grabDy: Math.max(0, Math.min((y - content.top) / scale, ghostH)),
      width: ghostW,
      height: ghostH,
      scale: scale,
    };
    if (ghost && ghost.style) {
      const ghostBox = prsDndClampGhost({
        left: (x - slideRect.left) / scale - drag.grabDx,
        top: (y - slideRect.top) / scale - drag.grabDy,
        width: drag.width,
        height: drag.height,
      });
      ghost.style.left = ghostBox.left + 'px';
      ghost.style.top = ghostBox.top + 'px';
      ghost.style.width = ghostBox.width + 'px';
      ghost.style.height = ghostBox.height + 'px';
    }
    try {
      if (srcEl.style) srcEl.style.opacity = '0.5';
    } catch {
      /* dimming is best-effort */
    }
    try {
      if (slideEl.classList) slideEl.classList.add('prs-dnd-dragging');
    } catch {
      /* cursor hint is best-effort */
    }
    if (drag.pointerId !== undefined && typeof slideEl.setPointerCapture === 'function') {
      try {
        slideEl.setPointerCapture(drag.pointerId);
      } catch {
        /* window listeners still receive the pointer events */
      }
    }
    try {
      if (typeof window.getSelection === 'function') {
        const sel = window.getSelection();
        if (sel && typeof sel.removeAllRanges === 'function') sel.removeAllRanges();
      }
    } catch {
      /* selection clearing is best-effort */
    }
  }

  async function submitDrop(op) {
    let result = null;
    try {
      result = await surface.applyOps([op], { label: surface.t('dndMoveLabel') });
    } catch (error) {
      try {
        surface.notify('error', prsErrorMessage(error) || surface.t('dndMoveFailed'));
      } catch {
        /* ignore */
      }
      return;
    }
    /*
     * Host errors (E016/E017/E019/E409/E403/...) are shown by the workbench
     * (surface.applyOps contract: "ошибки уже показаны notice'ом") and leave
     * source/DOM untouched. Only report failures that come from a bare surface
     * without a workbench notice — an error envelope without `notified` is
     * still a failure we surface, harmlessly re-setting the same page notice.
     */
    if (result && result.ok === false) {
      const error = result.error && typeof result.error === 'object' ? result.error : null;
      if (error && error.code === 'E410') {
        try {
          surface.notify('error', prsErrorMessage(error) || surface.t('dndMoveFailed'));
        } catch {
          /* ignore */
        }
      }
    }
  }

  function onPointerDown(event) {
    if (disposed || drag || !event) return;
    candidate = null;
    if (event.button !== 0 || event.isPrimary === false) return;
    const st = readState();
    if (st.layout === 'free' || st.busy === true || st.readOnly === true || st.pending === true || st.editing === true) return;
    const path = prsDndEventPath(event);
    if (path.length === 0 || prsDndIsBlockedTarget(path, slideEl)) return;
    const node = prsDndFirstDataId(path, slideEl);
    if (!node) return;
    const id = prsDndAttr(node, 'data-id');
    if (!id) return;
    candidate = {
      id: id,
      pointerId: event.pointerId,
      startX: typeof event.clientX === 'number' ? event.clientX : 0,
      startY: typeof event.clientY === 'number' ? event.clientY : 0,
      node: node,
    };
  }

  function onPointerMove(event) {
    if (disposed || !event) return;
    if (drag) {
      if (event.pointerId !== undefined && drag.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
      if (event.cancelable !== false && typeof event.preventDefault === 'function') {
        try {
          event.preventDefault();
        } catch {
          /* ignore */
        }
      }
      updateDrag(event);
      return;
    }
    if (!candidate) return;
    if (event.pointerId !== undefined && candidate.pointerId !== undefined && event.pointerId !== candidate.pointerId) return;
    const x = typeof event.clientX === 'number' ? event.clientX : 0;
    const y = typeof event.clientY === 'number' ? event.clientY : 0;
    const dx = x - candidate.startX;
    const dy = y - candidate.startY;
    if (Math.sqrt(dx * dx + dy * dy) < PRS_DND_THRESHOLD_PX) return;
    beginDrag(event);
    if (!drag) return;
    if (event.cancelable !== false && typeof event.preventDefault === 'function') {
      try {
        event.preventDefault();
      } catch {
        /* ignore */
      }
    }
    updateDrag(event);
  }

  function onPointerUp(event) {
    if (disposed || !event) return;
    if (!drag) {
      if (candidate && (event.pointerId === undefined || candidate.pointerId === undefined || event.pointerId === candidate.pointerId)) candidate = null;
      return;
    }
    if (event.pointerId !== undefined && drag.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    let out = null;
    try {
      out = computeDrop(event);
    } catch {
      out = null;
    }
    cleanupDrag();
    if (!out || !out.res) return;
    const res = out.res;
    if (res.ok === true && res.noop !== true && res.op) {
      void submitDrop(res.op);
      return;
    }
    if (res.ok !== true && res.noticeKey) {
      try {
        surface.notify('info', surface.t(res.noticeKey));
      } catch {
        /* ignore */
      }
    }
  }

  function onPointerCancel(event) {
    if (disposed) return;
    if (drag && event && event.pointerId !== undefined && drag.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    cancelDrag();
  }

  function onKeyDown(event) {
    if (disposed || !event) return;
    const key = typeof event.key === 'string' ? event.key : '';
    if (key !== 'Escape' && key !== 'Esc') return;
    if (!drag && !candidate) return;
    candidate = null;
    if (drag) {
      if (event.cancelable !== false && typeof event.preventDefault === 'function') {
        try {
          event.preventDefault();
        } catch {
          /* ignore */
        }
      }
      if (typeof event.stopPropagation === 'function') {
        try {
          event.stopPropagation();
        } catch {
          /* ignore */
        }
      }
      cleanupDrag();
    }
  }

  function onWindowBlur() {
    if (disposed) return;
    cancelDrag();
  }

  try {
    styleEl = document.createElement('style');
    styleEl.setAttribute('data-prs-dnd', 'style');
    styleEl.textContent = PRS_DND_STYLE_TEXT;
    overlayEl.appendChild(styleEl);
  } catch {
    styleEl = null;
  }
  /*
   * T4.7b M5: mirror 1/scale on the overlay so the overlay CSS defaults
   * (`calc(Npx * var(--prs-inv-scale, 1))`) stay screen-px in harnesses without
   * the real ShadowSlide host; the real canvas also inherits it from the host.
   */
  try {
    if (overlayEl && overlayEl.style && typeof overlayEl.style.setProperty === 'function') {
      overlayEl.style.setProperty('--prs-inv-scale', String(1 / prsDndScaleOf(surface)));
    }
  } catch {
    /* custom-property mirror is best-effort */
  }
  markCandidates();

  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerCancel, true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('blur', onWindowBlur);

  return function dispose() {
    if (disposed) return;
    disposed = true;
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('pointerup', onPointerUp, true);
    window.removeEventListener('pointercancel', onPointerCancel, true);
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('blur', onWindowBlur);
    cancelDrag();
    try {
      if (styleEl && styleEl.parentNode) styleEl.parentNode.removeChild(styleEl);
    } catch {
      /* overlay may already be cleared */
    }
    styleEl = null;
    try {
      if (slideEl.classList) slideEl.classList.remove('prs-dnd-dragging');
    } catch {
      /* best-effort */
    }
    try {
      if (slideEl.classList) slideEl.classList.remove('prs-dnd-forbidden');
    } catch {
      /* best-effort */
    }
    unmarkCandidates();
  };
}
