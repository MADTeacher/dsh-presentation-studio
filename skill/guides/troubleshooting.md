# Troubleshooting

Run `lint_run` after every fix. An issue carries `rule`, `severity` (`error`/`warn`), `message`, optional `elementId` and `metrics`. Fix the cause: never shrink fonts, hide overflow with CSS, bypass validation or hand-edit `build/`/`export/`.

## Lint rules

| Rule | Means | Do |
|---|---|---|
| `L001` error | Element wider than its box | Shorten lines or split; never shrink fonts or hide overflow |
| `L002` error | Content taller than its box | Cut words/bullets/rows, split or use `code-full`/`two-col` |
| `L003` error | Overlapping rectangles (not `locked`, not nested) | Reduce content or change layout; in `free` move boxes apart |
| `L004` warn | Font below 18 px (0.75 × `--prs-size-small`) | Use theme sizes; no custom `font-size`; cut or split |
| `L005` warn / error | Text density: > 600 chars warns, > 900 errors | One idea per slide; trim to ~300–500 chars; move detail to `notes` or a diagram |
| `L006` error | A required slot is empty | Fill every required slot with real content or pick a fitting layout |
| `L007` warn | No heading (exempt: `title`, `quote`, `image-focus`, `free`) | Add a heading in the `title` slot or use a layout with one |
| `L008` warn (error if not loaded) | Image distorted > 2% (stretched with `fill`), or not loaded | Use a real `../assets/<file>` (missing is `E601`), keep aspect ratio, prefer `contain` |
| `L009` warn | Contrast below 4.5 against its background or `--prs-color-bg` | Use theme text colours (`--prs-color-fg`, `--prs-color-accent`); avoid custom pale/dark colours |
| `L010` error | Table wider than its slot | Fewer columns, shorter cells, or bullets/`two-col`/split |
| `L011` warn | Code over the layout limit (`code-walk` 18 lines, `code-full` 20), or `<pre>` without `<code class="language-...">` | Shorten it or use `code-full`; add `language-*`; never shrink the font or line-height |
| `L012` error (unknown token: warn) | Forbidden tag/attribute, wrong slot/kind, bad `<style>`, locked/box outside `free`, bad `img src`, unsafe `href` | Use the allowed subset and slots/kinds; styled or locked content goes to `free`; use `../assets/<file>` and `--prs-*` tokens |
| `L013` error | Element beyond the 1920×1080 canvas | In `free`, bring `left/top/width/height` inside; for `data-locked` ask the owner to drag it back or unlock it; elsewhere cut or split |
| `L014` warn | `data-fragment` outside `steps`/`free` | Remove `data-fragment`; use `steps` for progressive reveal |
| `L015` error | Invalid `theme/tokens.css` (`E219`): new token name, foreign CSS, `@import`, bad value | Override existing `--prs-*` names only; do not edit the theme unless asked |
| `L016` warn | Layout limit: `bullets` > 6 items (`maxItems`), `summary` `points` > 5, `table` > 6 rows / > 5 cols / cell > 40 chars (`maxRows`, `maxColumns`, `maxCellChars`), asymmetric `comparison` lists | Cut items/cell text, balance lists or split; `maxItems` is for the main list slot |
| `L017` warn | `bullets` item longer than 12 words (`maxWords`) | Shorten each point to a phrase; move detail to `notes` or another slide |
| `L018` warn | Raw TeX from the currency rule (heuristic): `$`+digit then a `$` before a non-digit or TeX markers `\`, `^`, `_`, `{` between; sums `$5 … $10`, `$100`, `\$5` clean | Formula: `$$…$$`, space after `$` (`$ 3n…$`), or brace a leading digit (`${2}^{32}$`); money: escape `\$5`; run `slide_render` |

`minImageAreaPct` (image-focus ≥ 60%) and `fragmentPerStep` are catalog data, not lint checks: keep the image large, one step per element.

## Patch errors (`slide_patch`)

| Code | Means | Do |
|---|---|---|
| `E012` | Element id not found (`elementId`, `afterId`, `beforeId`) | Re-read with `slide_read(withSource: true)`; use an existing `data-id`; do not guess |
| `E013` | `setBox`/`setLocked` on a non-`free` slide | Box/lock ops are `free`-only and never yours; re-read, do not retry |
| `E014` | Invalid op arguments: empty `html`, both ids, unknown op/key, bad slot value | Fix the op shape per the tool schema |
| `E015` | Bad range or `\r` in source/text | Use offsets from the current source in one `replaceRange`; LF only |
| `E016` | Slot not declared, empty without layout context, or anchor in another slot | Use a slot from `layouts` that accepts the kind; anchors must be in that slot |
| `E017` | `moveElement` on a nested element or `<li>` outside its list, or a block op on compact one-line HTML | Move only top-level elements or `<li>` within their list; put it on its own lines with `replaceElement` first |
| `E019` | Result failed validation; rolled back, file unchanged | Read `details.errors`, fix the markup, retry |
| `E409` | GUI conflict: the canvas/editor tried to save over a source changed meanwhile (not from `slide_patch`) | Nothing was overwritten; re-read, do not overwrite the owner's edit |

After manual edits, `E012`/`E016`/`E017`/`E019` mean stale ids, anchors or offsets: re-read with `slide_read(withSource: true)` and retry differently — never repeat the same call. `data-locked` elements belong to the owner: if a fix needs one moved/unlocked, ask them to do it in the canvas.

## Ingest errors

| Code | Means | Do |
|---|---|---|
| `E500` | Invalid source/id: missing/mismatched field, bad kind, empty text | Provide the field for the kind (`path` for `md`/`docx`/`pdf`, `url`, `text`), non-empty text, the returned `ingestId` |
| `E501` | Limit: file > 20 MiB, URL body > 5 MiB, PDF > 300 pages, > 400 sections, outline > 100,000 chars | Split the material or shorten the outline; do not retry unchanged |
| `E502` | Extraction failed: unreadable/broken/encrypted file, bad UTF-8, empty text (e.g. a scan), timeout, HTTP error, unsupported type | A scan has no text (no OCR): ask for a text file; broken file: ask for another; URL error: ask to paste the text |
| `E503` | URL blocked: not `http(s)`, credentials, local/private address, DNS failure, too many redirects | Do not bypass; ask the user to paste the text or provide a file |
| `E504` | Ingest not found: unknown `ingestId` or `sectionIdx` out of range | Re-check the id and `sections` list from `ingest_prepare`; if the cache is gone, prepare again |

## Export errors

| Code | Means | Do |
|---|---|---|
| `E300` | Export blocked by lint or compile errors (`allowErrors` not set) | Run `lint_run`, fix the errors, retry; never pass `allowErrors` without the user's explicit permission |
| `E301` | Export self-check failed: external resource URL or missing/absolute reference | Point `img src` and CSS `url()` at existing `../assets/...`; remove remote resources |
| `E302` | Invalid targets or output path: non-ASCII-kebab slug, blocked/foreign export folder, PDF without engine | Use `['html']`, `['pdf']` or both; rename the deck folder or set a kebab-case `deck.yaml` `id` |
| `E303` | PDF page count differs from the slide count | Fix the slides listed in details, retry |
| `E304` | I/O error writing the export or reading an asset/font | Check the asset exists and is readable, the deck folder is writable, retry |

`E219`/`E225`/`E6xx` during export mean a theme or slide compile error: fix that first.

## The three-iteration rule

One iteration = one `lint_run`, then applying fixes. If a slide is not clean after **3 iterations**, stop:

1. Report the remaining issues (rule, element, message), what you changed, and the options: simplify, split the slide, change the layout, or accept warnings if the user agrees.
2. Do not keep looping, retry the same failing call unchanged, bypass with `allowErrors`, shrink fonts or hide elements.
3. When a patch keeps failing with the same code, re-read the slide with `slide_read(withSource: true)` before retrying differently.

Warnings do not block export, but fix them unless the user accepts them. Errors always block export.
