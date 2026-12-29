# Export

`export_run({deckId, targets, allowErrors?})` builds the deck and writes the requested outputs into the deck's `export/<slug>/` folder. `targets` is a non-empty array of unique values from `'html'` and `'pdf'`; pass `['html']`, `['pdf']` or `['html', 'pdf']` for both. The tool returns `{paths, pages}` where `paths` are the written files and `pages` is the page/slide count.

## Before you export

1. `lint_run({deckId})` on the whole deck. Export requires **zero lint errors** (`summary.errors === 0`). Warnings do not block export, but aim for zero warnings too — fix what `troubleshooting` describes instead of exporting around it.
2. Fix and re-lint; never call `export_run` with unresolved errors unless the user has explicitly said to export anyway.
3. Check that all slides you meant to change are saved (every `slide_patch` succeeded) and that the deck is complete.

## What you get

- **HTML** (`targets: ['html']`): `export/<slug>/<slug>.html` plus `export/<slug>/assets/` (reveal.js, `theme.css`, `runtime.js`, fonts and images). It is a self-contained, offline reveal.js presentation: no network requests, no CDN; all references are relative, so the whole `export/<slug>/` folder can be copied and opened by `file://`. Content links (`<a href="https://...">`) still open in a new tab. It includes speaker notes (press `S` in the show), fragments and per-slide transitions. `pages` equals the number of slides for an HTML-only export.
- **PDF** (`targets: ['pdf']`): `export/<slug>/<slug>.pdf`, one 1920×1080 page per slide, with all fragments visible. `pages` equals the PDF page count, which must equal the number of slides. Speaker notes are **not** included in the PDF (v1); if a note carries essential information, put a short version on the slide or in the report.
- **Both** (`targets: ['html', 'pdf']`): both of the above in the same `export/<slug>/` folder; `pages` is the PDF page count.

`<slug>` is an ASCII kebab-case name derived from the deck's folder name, or from `deck.yaml` `id` when the folder name is not suitable; the export folder is always `export/<slug>/`. Repeated exports overwrite only the exported files; the deck's sources are never changed.

## Opening and checking the result

- Tell the user the `paths` from the result and the `pages` count.
- The exported HTML can be opened in a browser (or via the Presentations panel's "open in browser" action) to see the full reveal.js show; the editor canvas only shows a static slide.
- Do **not** edit anything under `export/` by hand: every export regenerates it. Make changes in the slides and export again.
- If the user changed the deck after an export (manually or in another session), the earlier export is stale — export again or say clearly that it is outdated.

## Errors

| Code | Meaning | What to check / do |
|---|---|---|
| `E300` | Export blocked: lint or compile errors remain (with `allowErrors: false`) | Run `lint_run`, fix the errors listed in the message/details, retry. Only pass `allowErrors: true` when the user explicitly allowed exporting despite errors |
| `E301` | Export self-check failed: an external URL in a resource position (image, font, CSS `url()`, `@import`), or a missing/absolute/escaping reference | Check every `img src` is `../assets/<file>` with a real file, and every CSS `url()` points to an existing `../assets/...`, `#id` or `data:`; no remote resources; then export again |
| `E302` | Invalid export arguments or output path: empty/unknown targets, PDF without a browser engine, a non-ASCII slug (folder and `deck.id` both unsuitable), or a blocked/foreign output directory | Use `['html']`/`['pdf']`/both; fix the deck folder name or `deck.yaml` `id` to kebab-case ASCII; do not point the export at a custom foreign folder |
| `E303` | PDF page count differs from the slide count | A slide failed to render or content produced extra pages; run `lint_run`, check the slides listed in details, fix and retry |
| `E304` | I/O error while building the export: an image or font could not be read or a file could not be written | Check that referenced asset files exist and are readable, and that the deck folder is writable; retry. A failed export leaves the previous export intact |

`E219` (invalid `theme/tokens.css`) and compile errors (`E2xx`/`E6xx`) can also surface during export; fix the underlying slide or theme first. If `export_run` is not `ok`, do not claim the deck was exported — report the error code and what needs fixing.

## `allowErrors`

`allowErrors: true` lets export proceed despite lint/compile errors. Use it **only** when the user explicitly asks to export even with errors; pass it as a deliberate argument, never by default or as a retry trick. In the report, state that the export may have omissions or broken slides.
