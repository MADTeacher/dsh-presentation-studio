# Process

This is the detailed workflow behind the prompt's short route. Read `layouts` before choosing layouts, `style` before composing content, `conventions` before patching, `ingest` before using source material, and `troubleshooting` when lint reports issues.

## 1. Orient

- `deck_list` lists decks under `decksRoot`. `deck_manifest` returns one deck's compact model (slides, layouts, elements, lint summary). Start there; do not read every slide.
- For a new deck call `deck_create` with `title` and, if it is not Latin or a specific folder is wanted, a kebab-case `slug`. It creates two starter slides (`title`, `summary`); replace or delete them as the plan requires. Call `theme_set` only when the user asks (v1 ships only `default`).

## 2. Scenarios

### A. A deck from scratch on a topic

1. `deck_manifest` or `deck_create`, then `guide_read('process')`, `guide_read('layouts')`, `guide_read('style')`.
2. If the brief is ambiguous, ask one short question. Above 15 slides, plan with `outline_write` and confirm before mass-creating slides.
3. Create and fill slides one by one (the slide cycle below). Keep section titles coherent across the deck.
4. Lint the whole deck, export, report.

### B. A deck from source material (file, URL or long text)

1. Create or choose the deck first so the material can be attached to it.
2. Call `ingest_prepare({source: {kind, path | url | text}, deckId})`; read the `ingest` guide first. Kinds: `md` for Markdown/plain text (`.txt` too), `docx`, `pdf`, `url` for an http(s) page, `text` for pasted material. Keep the returned `ingestId`; never invent one.
3. It returns `ingestId`, `path`, `sections: [{idx, title, chars}]`. Read sections one at a time with `ingest_read({ingestId, sectionIdx})` — only what you need next. Sections target 2–6k characters; `ingest_read` returns up to 8000.
4. After each section or group, write/update the plan with `outline_write({deckId, markdown})`, referencing source headings so coverage is checkable.
5. Run the slide cycle for each outline item.
6. If ingest fails with `E5xx`, stop and tell the user what is wrong (`E500` invalid/empty source, `E501` limit, `E502` extraction failed, `E503` blocked/unreachable URL, `E504` unknown ingest) and ask for text or another file. Do not invent content.

### C. Updating an existing deck

1. `deck_manifest` to see slides, layouts and lint status. Read only the slides you will touch with `slide_read(withSource: true)`.
2. The owner may edit in the GUI at the same time. Before patching a changed slide, re-read it; their text, order, boxes and new `li-N` ids are intentional — never revert them. After manual edits, `E012`/`E013`/`E016`/`E017`/`E019` mean stale ids or anchors: re-read and adjust, do not repeat blindly. `E409` in the GUI means a save over a changed source (nothing overwritten): re-read; the owner reloads or keeps theirs. A `data-locked` element (or `L013`): ask the owner to move/unlock it.
3. Make the smallest patches that satisfy the request. Do not reorder, delete or re-create slides unless asked; use `deck_reorder`, `slide_delete` or `slide_create({after})` when structure must change.
4. Keep existing `data-id` values and front-matter `id`; keep unrelated content byte-for-byte.
5. Run `lint_run` on touched slides (or the whole deck when many changed). Export if it was previously exported or the user asks; if you changed it after an export, say the earlier export is stale and re-export.

### D. Editing a selected element

1. If the user refers to "this", "selected" or highlighted elements, call `selection_get` first: it gives `deckId`, `slideId`, `elementIds`; `E408` means no selection — ask the user to send one or name the slide and element.
2. Read the slide (`slide_read(withSource: true)`), locate the selected `data-id` values and edit only those; do not change elements outside the selection unless asked.
3. Use `highlight_set({deckId, slideId, elementIds})` to point at elements you discuss (an empty array clears it); do not invent ids.
4. If a selected element is locked (`data-locked="true"`), do not move, resize, restyle or remove it; see `free-and-locked`.

### E. Rewriting text

1. Read the target slide and identify the heading and body `data-id` values.
2. Replace text with `slide_patch`: `replaceElement` with the same tag/attributes plus new text, or `replaceRange` for a small edit. Keep the slot structure, layout limits and one-idea-per-slide rule from `style`.
3. Watch list limits (`bullets` ≤ 6 items, ≤ 12 words each), code line limits and total text; lint afterwards.
4. Do not silently change facts, numbers or terminology; if the rewrite needs content you do not have, ask.

## 3. The plan (`outline_write`)

`outline_write({deckId, markdown})` stores a Markdown plan in the deck's ingest area and returns `{path}`. Use it for every non-trivial deck: it is the contract between material and slides. Format:

```markdown
# <Deck title>

## 1. <Slide title>
layout: <layout-id>
- key point
- key point
Source: <section title or heading from the material>

## 2. <Slide title>
layout: <layout-id>
- key point
```

- One `##` section per slide: title, `layout: <id>`, then the key points.
- Use real layout ids from `layouts`; choose the layout for the content, not the other way round.
- For source-based decks reference source headings so coverage is checkable; for topic decks the outline is the coverage check.
- The `##` count must match the planned slide count (or state the plan); adjust the outline instead of silently adding or dropping slides.
- `outline_write` accepts up to 100,000 characters; keep the plan compact (1–3 points per slide).

## 4. The slide cycle

For each planned slide, in order:

1. `slide_create({deckId, layout, title?, after?})` → `{slideId, file, source}`. Omit `after` to append. The scaffold has `data-id` values and placeholder text in required slots.
2. `slide_read({deckId, slideId, withSource: true})` when you need the exact source and ids.
3. `slide_patch({deckId, slideId, ops: [...]})` to replace placeholders with real content and set the right `data-slot`. Keep the scaffold's `data-id` values and layout structure.
4. `lint_run({deckId, slideIds: [slideId]})` (or the whole deck at the end); read `issues` and `summary`. For Mermaid or formulas, call `slide_render` and check the PNG before the final lint.
5. Fix what lint reports, then lint again. At most 3 lint iterations on one slide; if it is still not clean after 3, stop and follow "When to stop".

Finish with `lint_run({deckId})`. Export only when `summary.errors === 0`; aim for `summary.warnings === 0` too. After export, report `paths` and `pages`.

## 5. When to stop and ask

- After 3 lint iterations without a clean result: show the remaining issues (rule, element, message), say what you tried, and ask whether to accept warnings, simplify or change the layout.
- Ingest failed (`E5xx`) or material is missing: do not fabricate; ask for text, a file or another link.
- A needed image is not in `assets/`: do not invent a path; pick a layout without one, or ask.
- `export_run` is not ok: do not claim success; report the error code and the most likely fix.
- A requirement is ambiguous and would change meaning, audience or a deck structure above 15 slides: ask one short question instead of guessing.
- The same call failed with the same arguments: do not retry it unchanged.

## 6. Report

End with a short report: what was done, what remains, where you are unsure; slides changed and the final lint summary; export result (paths, pages); guides you read. If you rendered slides and can see images, say what you checked visually; otherwise say they were not checked visually. Do not paste internal schemas or tool descriptions.
