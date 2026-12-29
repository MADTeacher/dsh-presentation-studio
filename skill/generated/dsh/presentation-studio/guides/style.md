# Style rules (draft)

> **ЧЕРНОВИК — для правки владельцем / DRAFT — for owner review and editing.**
> These are team proposals based on general presentation principles, not the owner's house style.
> The owner will review, edit or replace them. Until then, treat every rule here as a recommendation,
> not as an owner requirement.

A slide exists so the audience grasps one idea faster than from a paragraph. Design serves that; decoration does not. Final sections separate lint checks from editorial advice.

## One idea per slide

- Each slide makes one point. If stating it needs "and", split the slide.
- The title is a claim or an action, not a topic. Read in order, titles should tell the argument.
  - Before: `Тема 3. Сложность` · After: `Бинарный поиск вдвое сужает отрезок`.
- Make the main point readable in 3–5 seconds: one dominant element (list, code, table or diagram), not several.
- Introduce at most one new concept per slide (recommendation). If the slide needs two, split it.

## Text and lists

- `bullets`: aim for 4–6 short items; the layout limit is **6 items** (L016, warn). Keep each item to **12 words** or fewer (L017, warn) and write a phrase, not a sentence with a subordinate clause.
- `summary` takes at most **5 items** (its `points` slot).
- Keep visible slide text around **300–450 characters**. Above 600 characters is a lint warning (L005); above 900 is an error. Move detail to speaker notes or another slide.
- Use one nesting level at most; no paragraphs inside lists. Do not repeat on the slide what the speaker will say.
- Prefer the concrete: an example, a number, a counterexample, a before → after contrast. "O(log n) instead of O(n) for a million records" beats "efficient search".
- Do not invent facts, numbers or quotes; if the material has no figure, stay qualitative or ask.
- Use active voice and parallel grammar: all verb phrases or all noun phrases.

## A deck as a story

- `title`: topic + promise of benefit + audience or duration. Example: `Бинарный поиск – от O(n) к O(log n) · 60–90 минут`.
- `section`: 1–3 words, one per part; number the parts so readers can orient.
- Build each part as claim → evidence → conclusion; 3–7 slides per part is usually enough.
- `summary`: 3–5 takeaways plus a `next` step. `quote`: one thought or quotation, not a wall of text; `author` is optional.
- `steps` suits an algorithm: one step per fragment, short imperative phrases, revealed in order. Do not put the whole algorithm in one step.

## Code, formulas, tables and diagrams

- `code-walk`: at most **18 lines**, about **49 characters** per line; show only the essential fragment. `code-full`: at most **20 lines** for one full listing. Exceeding either is L011 (warn).
- Always set `language-*` on `<code>`; without it L011 reports `missing-language`. Use meaningful names, minimal boilerplate, and explain the key line in the `notes` list or in front-matter `notes`.
- Formulas: only when needed; one main formula per slide, inline `$O(\log n)$` or display `$$...$$`; explain symbols in words and keep notation consistent. Do not use a formula instead of an explanation.
- `table`: at most **6 rows including the header**, **5 columns** and about **40 characters per cell** (L016, warn). A table is for comparison, not paragraphs; put units in the header.
- Mermaid: for structure or flow, one idea per diagram, about 5–12 nodes (recommendation), short readable labels, a caption stating the takeaway. Do not repeat in bullets what the diagram already shows.
- Images: real assets only, keep the natural aspect ratio (L008 flags > 2% distortion), write meaningful `alt`; a diagram built from the content beats decorative stock.

## Visual hierarchy and air

- Use the theme tokens (`default` is the baseline) and the layout's spacing. Do not invent a palette, font or logo.
- At most two accent colours. Accent one to two emphasis points per slide, not whole paragraphs; use `<strong>` sparingly and no bold sentences, underlines or ALL CAPS phrases.
- Stay at the theme's sizes: never force a smaller font. Text below 18px in the `default` theme is L004 (warn). Do not add ad-hoc `font-size` in catalog layouts; in `free`, use `--prs-*` tokens.
- Keep text contrast at 4.5 or higher (L009, warn); use theme text colours, not one-off hex values.
- Leave white space: an airy slide reads better than a crowded one. Align to the layout grid; in `comparison`, keep both lists equal in length and shape (L016).
- `free` is for a composition the catalog cannot express; it also runs fewer lint rules.

## Speaker notes

- Write 1–3 sentences per slide: what to say, a question to ask, or where the common mistake is. Notes are not a script of the slide.
- Do not copy slide text into the notes. Put detailed numbers, caveats and sources there.
- Notes are not shown to the audience or included in the PDF; anything the audience must see belongs on the slide.

## Language and typography

- Write for a specific group (e.g. students who know arrays and O-notation) and in the language of the request or material (usually Russian). Define each term once, then use it consistently; only common anglicisms.
- Russian: «елочки» quotes, en dash `–` with spaces, not the em dash `—` or a hyphen; write `е` instead of `ё`. English: curly quotes or straight; spaced en dash. Keep one style per deck.
- No CAPS LOCK for phrases, no emoji in teaching slides. Numbers and units take spaces where the language expects them: `O(n log n)`, `1 024`, `60–90 минут`.
- Lists: punctuate every item alike — either all end with a period or none do.

## Before → After

- Title: `Тема 3. Сложность` → `Бинарный поиск вдвое сужает отрезок`.
- Dense list: `В худшем случае алгоритм делает n сравнений, а для миллиона элементов – миллион шагов` → `Худший случай: n сравнений` · `n = 10^6 → миллион шагов` (two items).
- Table cell: `O(1) – в конец несортированного` → `O(1) в конец`.

## When it does not fit

- Fix in this order: cut words → split into two slides → switch to a layout that fits → move detail into speaker notes.
- When it does not fit, never shrink the font, squeeze margins or force extra lines into a slot; never hide overflow. The slide has too much content; the text is not too big.
- Do not use `free` to bypass catalog limits. Lint errors block a "done" deck; warnings should be fixed too.

## What lint checks — and what it does not

| Rule | What it measures (warn unless noted) |
|---|---|
| L004 | Text smaller than 18px in `default` (`--prs-size-small × 0.75`) |
| L005 | Text density: warn > 600 characters, error > 900 |
| L008 | Image distortion > 2%; error if the image is not loaded |
| L009 | Text contrast < 4.5 |
| L011 | Code over `maxLines` (18 / 20) or missing `language-*` |
| L016 | `bullets` > 6, `summary` > 5, table > 6×5 or cell > 40 chars, asymmetric `comparison` lists |
| L017 | A `bullets` item over 12 words |

Everything else in this guide is an editorial recommendation. Lint measures geometry and limits; it does not judge clarity, taste, narrative or layout choice. A clean lint run does not prove a good slide: read the titles in order and check the argument.

## For the owner: how to edit this file

This file is the source of the `style` guide — edit it directly in plain Markdown (Russian or English). Remove, reword, reorder or add rules freely; nothing here is final. After editing, run `node skill/scripts/build.mjs` from the repository root to refresh the generated copies that `guide_read` and the DSH skill serve. Wording-only changes need no code edits; `node skill/scripts/build.mjs --check` confirms the generated files match.
