# Free slides and locked elements

## When `free` is justified

Use the `free` layout only when the catalog cannot express the composition you need — e.g. a custom-annotated diagram or a full-bleed image with an overlaid title. Otherwise a catalog layout is better: automatic geometry, slot validation and the full lint set.

A `free` slide has **no slots** (`Slots: none`), no automatic layout and only a reduced lint set: `L001`/`L002`/`L003` (overflow, overlap), `L013` (outside the canvas) plus compile-time `L011` (`<pre>` without `language-*`), `L012` (forbidden markup, bad CSS, unknown tokens), `L015` (theme file), `L018` (raw `$…$` in text). `L004`–`L010`, `L014`, `L016`, `L017` are **not** checked here: readable sizes, contrast, density and limits are on you.

Elements live on a fixed 1920×1080 canvas, placed by hand; keep `free` slides few.

## Structure of a `free` slide

- Body: top-level elements with stable `data-id` and **no `data-slot`**.
- At most one `<style>` element at the top of the body. Plain CSS: class/element/`#id` selectors, theme `var(--prs-...)`, `url()` only for `../assets/<file>`, `#<id>` or `data:` URIs. `@import`, any external URL, scripts and event handlers are errors (`L012`); an unknown `--prs-*` name is an `L012` warning.
- `theme/tokens.css` is not part of the slide; never edit it for one slide or redefine tokens in `<style>`. Images use `../assets/<file>`; raw `<svg>`, `<math>`, `<script>`, `<iframe>` are forbidden.

```html
<style>
  .accent { color: var(--prs-color-accent); }
</style>
<h2 data-id="title">Architecture at a glance</h2>
<img data-id="figure" src="../assets/arch.svg" alt="Architecture diagram" data-locked="true" style="left: 120px; top: 240px; width: 640px; height: 360px">
<p data-id="note" class="accent">Three layers: core, plugin, deck.</p>
```

Here `figure` is locked; `title` and `note` are in flow.

**Adding or changing content:** no slots; `insertElement`/`setSlot` do not apply. Use `replaceElement` on an existing non-locked top-level element (keep its `data-id`), or `replaceRange` at the end of the body. New flow elements: a `data-id`, no `data-locked`, no hand-written `style`/positioning, **one per line**; the owner drags them into place. Never position an element with CSS, `style`, `transform` or `setBox`.

## Locked elements: who writes what

A locked element is owner-placed on the canvas: `data-locked="true"` plus a box, like `figure` above.

- Coordinates are whole pixels on the 1920×1080 canvas in the order `left; top; width; height`; locked elements are `position: absolute` in the base theme. Other inline properties come before the four box values.
- One drag/resize sends one `setBox` (8 px snap; guides at canvas centre and edges). The core writes `data-locked="true"` and **exactly** `style="left: Xpx; top: Ypx; width: Wpx; height: Hpx"`; never hand-write that style, and `setBox` is a manual operation — **never call it**. New attributes are appended at the end of the tag, existing ones keep their order, `data-id` stays right after the tag name.
- **Z-order:** stacking order is source order — later in the file is on top.
- **"Return to flow"** on the canvas calls `setLocked {elementId, locked: false}`: it removes `data-locked` and the four box properties, keeps other inline properties and drops an empty `style`; the element flows again. `data-locked`/box are valid only in `free`; only the owner's canvas adds or removes them.

## Rules for the agent

- Treat every locked element as the owner's. Do not move, resize, remove, restyle or otherwise alter a locked element — not its position, size, style, class, content, text, `data-id` or `data-locked`. Do not "clean up" its inline styles or recreate it via `replaceElement`, `removeElement`, `insertElement` or a `replaceRange` that spans it.
- Read the slide fresh with `slide_read(withSource: true)` before patching; patch only non-locked elements around a locked one. If a change would touch a locked element, tell the user and ask first. Never call `setBox`; never fake geometry with CSS, `style` or `transform`.
- `moveElement` on a locked element is forbidden: in `free` source order is the z-order, so it changes stacking and geometry; keep the relative order of locked elements. `moveElement` on a non-locked element is allowed only when the user asks about order — it changes order, not geometry.
- `setLocked {elementId, locked: false}` only when the user explicitly asks to unlock the element or return it to the flow. Warn first that its inline position and size will be lost; then call it, make the edit and do not re-lock. Never unlock or re-lock on your own. `setLocked {elementId, locked: true}` gives no position: never call it — locking comes from the owner's drag/resize in the canvas.
- If the user asks to move or resize an element, explain that manual placement is done in the canvas — in `free` the owner drags and resizes; the agent has no `setBox`. If it is locked, ask whether to unlock it first.

## After the owner's manual edits

Between turns the owner can edit the slide in the GUI: text (`p`, `li`, `h1`–`h4`, `td/th`, `figcaption`, `blockquote`), order by dragging, `free` boxes, "Return to flow", the code editor and undo/redo. All of it lands in the same source; `steps`/`data-fragment` are not reordered in the canvas (v1).

- Treat their changes as intentional: text, order, boxes, new `li-N` ids, new elements. Do not restore an old order, text, box or `data-locked` state, rename or delete new ids, or "normalize" formatting.
- Re-read with `slide_read(withSource: true)` before the next patch; compute `replaceRange` offsets and anchors from that fresh source — stale ones cause most failures after manual edits.
- After manual edits, `E012`/`E013`/`E016`/`E017`/`E019` mean ids, anchors or markup no longer match: do not repeat the call blindly — re-read, fix, or tell the user (`E013` = box/lock ops on a non-`free` slide; `E017` = compact one-line HTML or nested/cross-list move).
- `E409` is the GUI's stale-source conflict: the canvas or editor tried to save over a source changed meanwhile; nothing is overwritten and a conflict banner offers "load from disk" / "keep mine". Re-read the slide and do not overwrite their edit.
- `L013` on a locked element: do not rewrite its style; ask the owner to drag it back inside or unlock it.
- Do not reorder `steps` with `moveElement`: `data-fragment` is not renumbered and the reveal order would break. The canvas does not reorder them either (v1); if asked, offer to change content or recreate steps — do not promise reordering.
- Canvas limits (v1): nested elements move with their top-level element, `li` only within their list, compact one-line HTML is not draggable.

## Scenarios

**(a) The owner moved `figure`; you add a note.** `figure` now has `data-locked="true"` and its box. Patch only `note`, leaving `figure` byte-for-byte:

```json
{"op": "replaceElement", "elementId": "note", "html": "<p data-id=\"note\" class=\"accent\">Three layers: core, plugin, deck.</p>"}
```

**(b) The owner reordered list items (`b2` before `b1`).** Do not restore the old order. Edit one item by replacing only that `li`, using order and ids from the fresh source.

**(c) The user asks "move the picture to the right".** Explain that placement is done by dragging in the canvas (in `free` the owner does it); the agent has no `setBox` and must not fake it with CSS or `transform`. If it is locked, ask whether to unlock it first.

**(d) The user asks "unlock it and change the caption".** Warn that position and size will be lost; call `setLocked {elementId: "figure", locked: false}`, edit the caption (`replaceRange` in `figcaption` or `replaceElement`), and do not re-lock. The element is back in flow and can be dragged into place again.
