# Conventions

A slide is one UTF-8 LF file `slides/NN-<slug>.html`: YAML front matter plus an HTML fragment. Change it only via `slide_patch`; names, numbering and order belong to `slide_create`/`slide_delete`/`deck_reorder`.

## Front matter

Required keys: `id`, `layout`, `title`. Optional: `transition`, `notes`. Unknown keys are `E004`; invalid values `E221`.

```yaml
---
id: why-search
layout: bullets
title: Why search matters
transition: fade            # optional: none | fade | slide | convex | concave | zoom
notes: |
  Keep it short.
---
```

- `id`: the slide identity; never change it. `slide_delete`/`deck_reorder` rename files but keep ids; a duplicate is `E022`.
- `layout`: slot structure; change it only when needed, then re-check slots.
- `title`: a non-empty single line; the visible heading is a separate element in the `title` slot.
- `notes`: speaker notes (Markdown/plain), never on the slide or in the PDF.
- `transition`: inherited from `deck.yaml` when omitted.

Change front matter with `setFrontMatter {key, value}`: omit `value` to delete `transition`/`notes`; required keys and `id` stay.

## Allowed HTML subset

Permitted tags: `h1 h2 h3 h4 p ul ol li strong em code pre table thead tbody tr th td img figure figcaption blockquote a span div br hr sup sub kbd mark`.
Permitted attributes: `data-id data-slot data-fragment data-locked class style src alt href width height lang`, plus any other `data-*` attribute.

Always forbidden: `script`, `iframe`, `object`, inline event handlers (`onclick`, ...), raw `<svg>`, raw `<math>`, `h5`/`h6`. A `<style>` element is allowed only as one top-level element on a `free` slide. An unknown tag or attribute is an `L012` error and rejects the patch.

Canvas text edits keep only inline `strong`, `em`, `code`, `a`, `br`, `sup`, `sub`, `kbd`, `mark`; other tags unwrap and attributes drop.

## `data-id`

- Format `^[a-z0-9][a-z0-9-]{0,63}$`, unique within the slide. Missing required ids get `<kind>-<n>`; existing ids are never renamed.
- Required on every top-level body element (including a `<ul>`/`<ol>` container) and on every `<li>` of a top-level list. Nested elements may carry one too and become addressable.
- The owner drags/edits by `data-id`: movable or editable elements need a stable id. Text in `p`, `li`, headings, `td`/`th`, `figcaption`, `blockquote` is editable without an id but not addressable as `elementId` — use `replaceRange` or the top-level element.
- Tables: keep `data-id` on the table; `td`/`th` may stay without ids; use `replaceRange`/`replaceElement` on the table, never a cell `elementId`. No `colspan`/`rowspan`; equal cells per row.
- Canvas Enter in an `li` adds a fresh `li-N` id; an emptied `li` is removed. Those ids are stable — never rename, reuse or delete them; `li` move only within their list.
- Keep each top-level element and `li` on its own line: compact one-line HTML is not draggable and block ops reject it (`E017`); split it with `replaceElement` first.
- Address elements only by `data-id`: `elementId`, `afterId`, `beforeId` in `slide_patch`, and `elementIds` in `highlight_set`. Never address by position, selector or text.
- Keep ids on rewrite so selections and history stay valid. Never rename or remove them.
- **Scaffold list ids are short and fixed:** `bullets` `b1`–`b3`, `code-walk` notes `n1`–`n2`, `steps` `step-1`–`step-3`, `summary` `s1`–`s3`. `replaceElement` on a guessed next id (`b4`, `b5`, `n3`, `step-4`, `s4`) fails the patch (`E012`); add items with `insertElement` + existing `afterId`.

## Slots

- Each layout declares slots (`Slots:` in `guide_read('layouts')`): required/optional, kinds, `multiple`/`max`.
- `data-slot="<slot>"` assigns a top-level element to a slot: in `two-col` `left`/`right` are `multiple`; in `steps`, every step is a top-level element with `data-slot="steps"`.
- `steps` and `free` are the only layouts where `data-fragment` belongs (`L014` elsewhere); in `steps`, omitted fragments are auto-assigned in source order. Steps follow fragment order: neither the canvas nor the agent reorders `steps` or renumbers `data-fragment`.
- An empty required slot is `L006`; wrong kind/slot or an extra element is `L012`; list/table limits `L016`/`L017`; wrong `data-locked` or inline box outside `free` is `L012` (`E215`).
- `data-locked="true"` with an inline box is valid only in `free`; the canvas writes it on drag/resize, "Return to flow" removes it. Never add/change it; never call `setBox`.
- Accuracy: call traces must match the code (frames + base case, see `code-math-diagrams`); `code-full` from `ingest` = real code, pseudo-code only if marked `Pseudo-code:`; raw `$1…$` → `L018` (`$$…$$` or a space).

## Images and links

- `img src` must be a real file under the deck's `assets/`, as `../assets/<file>`. Outside `../assets/` is `L012` (`E216`); a missing file is `E601`; a not-loaded image can be `L008` error in lint.
- Do not use remote URLs for images, fonts or CSS: exports must work offline. Content links (`<a href="https://...">`) are allowed; `javascript:`, `data:` and `mailto:` are forbidden (`L012`/`E211`; a bad scheme in content is `E604`).
- Keep the natural aspect ratio or rely on `contain`; stretching by more than 2% is `L008`.

## Precise edits with `slide_patch`

`slide_patch({deckId, slideId, ops})` applies all ops atomically, re-reads, validates and lints the slide, returning `{source, lint}`; a validation failure writes nothing (`E019` with `details.errors`).

1. `slide_read({deckId, slideId, withSource: true})` — the exact current source. The owner may edit between turns (text, order, `free` boxes, code): re-read a changed slide; their text, order, boxes and new `li-N` ids are intentional — never revert them.
2. Build the smallest `ops` list:
   - `replaceElement {elementId, html}` — new markup; keep its tag, `data-id` and `data-slot`.
   - `replaceRange {start, end, text}` — exact offsets in the full file (UTF-16 code units, front matter included) for a tiny edit; no `\r` ranges or text (LF sources).
   - `setFrontMatter {key, value}` — change `title`/`transition`/`notes`; omit `value` to delete an optional key.
   - `removeElement`, `insertElement {slot, html, afterId?}`, `setSlot`, `moveElement {elementId, slot?, beforeId? | afterId?}` — structural edits; anchors belong to the target slot. `moveElement` only on non-locked elements for order (source order is the z-order); never reorder `steps`.
   - `setLocked {elementId, locked}` — `free` only. Use `setLocked {elementId, locked: false}` only on the user's explicit request to unlock or "return to flow", after warning that position/size are lost; then edit and never re-lock. Never `setLocked true` yourself; `setBox` belongs to the canvas — never call it.
3. Prefer one `replaceElement` per changed block to a full rewrite. Never serialize or retype the whole HTML; keep other bytes untouched. `replaceRange` offsets go stale after any edit: use it only for one small change on the fresh source.
4. Read `lint` in the response and fix what remains.

Typical errors:

- `E012` — id (`elementId`, `afterId`, `beforeId`) not found; re-read the slide. `E016` — slot not declared, empty without context, or anchor in another slot.
- `E014` — bad op arguments; `E015` — invalid range or `\r`.
- `E017` — `moveElement` on a nested element or a `<li>` outside its list, or a block op on compact HTML; split it with `replaceElement` first.
- `E019` — validation failed, rolled back; read `details.errors`, fix and retry.

After manual edits, `E012`/`E013`/`E016`/`E017`/`E019` mean stale ids, anchors or offsets: re-read and adjust; never repeat blindly. Never fix a `data-locked` element yourself — ask the owner. A patch's `lint` is for that slide; run `lint_run` before export.
