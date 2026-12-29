# Code, formulas and diagrams

All three are rendered at compile time into static HTML/CSS/SVG. Slides never load external libraries or run scripts; do not add them.

## Code blocks

```html
<pre data-slot="code" data-id="code-main"><code class="language-ts">function bsearch(a: number[], x: number): number {
  let lo = 0;
  let hi = a.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] === x) return mid;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}</code></pre>
```

- Shape: `<pre data-slot="code" data-id="..."><code class="language-XX">...</code></pre>`. The `language-*` class is **required** — a `<pre>` without it is `L011` (`missing-language`) even in `free`. Use a Shiki language id such as `ts`, `js`, `python`, `bash`, `json`, `html`, `css`, `sql`, `go`, `rust`, `java`, `c`, `cpp`, `yaml`, `md`. An unknown id still renders but without highlighting; do not invent one.
- HTML-escape the code text: `&lt;` for `<`, `&amp;` for `&`, `&gt;` for `>` (for example `Array&lt;number&gt;`). The code is read as HTML text before highlighting.
- `code-walk` shows the code in a half-width column next to notes: at most **18 lines** and about **49 characters per line**. `code-full` uses the full body at a smaller size: at most **20 lines** (and roughly twice the width, so longer lines fit). Line counts are the rendered lines without a trailing empty line. Exceeding `maxLines` is `L011`; `code-full` is the escape hatch for longer listings — or split it over two slides.
- **When lint says `L011: N lines > max`** (or `slide_patch` returns it), count the lines of the `<code>` block yourself before the next patch (split on `\n`; a trailing newline is not a line). Cut at least `N − max` full lines in that patch, move the surplus to a second slide, or switch `code-walk` (18) to `code-full` (20) if it fits 20; resending the same listing or deleting only blank lines cannot change the count. After two patches without effect, split over two slides.
- Code must be real, correct code: valid syntax for the chosen language, complete enough to compile or read on its own, meaningful names, no pseudo-code. Comments are fine and can replace the notes column only in `code-full`. **`code-full` from an ingested source shows real executable code from that source** — not pseudo-code or formulas in comments (formulas belong in text); if pseudo-code is unavoidable, mark it `Pseudo-code:` explicitly.
- Choose the right layout: `code-walk` (`title`, `code`, `notes` all required) for a short fragment with 2–4 points; `code-full` (`code` required, `title` optional) for one long listing. `image-side` and `two-col` also accept `code`, with no line limit — the width is small, so keep lines short; in `steps` code is allowed as a step.
- Do not shrink the font, change line-height or add CSS to squeeze lines in; shorten the code or use `code-full`. Inline `<code>foo</code>` in normal text is fine (no language class); it is not a code block.
- Keep the code consistent with the slide's point. Explain the key line in `notes` rather than dumping the whole file.

## Formulas

Write math inside normal text: `$...$` for inline math and `$$...$$` for display math. It is rendered by KaTeX at compile time and needs no script on the slide.

```html
<p data-slot="text" data-id="text">Binary search runs in $O(\log n)$ time and uses $O(1)$ extra memory.</p>
<p data-slot="text" data-id="recurrence">For merge sort, $$T(n) = 2T(n/2) + O(n)$$ which solves to $O(n \log n)$.</p>
```

- Where math is recognised: text nodes of `p`, `li`, `h1`–`h4`, `td`, `th`, `figcaption` and `blockquote` (including nested inline tags such as `<strong>`). It is **not** rendered inside `<pre>` or `<code>` — never put formulas there.
- **Currency rule:** any `$` immediately followed by a digit is currency, not the start of a formula — `$5`, `$10`, `$0.75` stay literal text. So an inline formula **cannot begin with a digit**: `$2^{32}$` and `$0{,}75$` are NOT rendered (they stay as plain text with the dollar signs).
- **Working forms** (verified against the compiler): brace the leading digit so the `$` is followed by `{`, not a digit — `${2}^{32}$` renders 2^32 and `${0}{,}75$` renders 0,75. Negative values may start with `-` (`$-1$`). Display math `$$…$$` has no currency rule: `$$2^{32}$$` and `$$0{,}75$$` render with or without braces. `\(…\)` is not a delimiter in this pipeline: `\(2^{32}\)` stays literal backslash text. For a literal dollar amount write `\$5`; an unterminated `$` can pair with a later `$` and create accidental math (`$2^{32}$ x$` renders only `x`), so keep one formula per `$…$` and escape real dollars. Lint `L018` warns about `$`+digit then `$`+non-digit or TeX markers between (`$1 + 2$`, `$3n…$`), not sums (`$5 … $10`): use `$$…$$`, brace the digit (`${3}n…$`), or a space after `$` (`$ 3n…$`).
- Use LaTeX syntax KaTeX understands: `O(\log n)`, `O(n^2)`, `\frac{a}{b}`, `\sum_{i=1}^{n} i`, `\alpha`, `\le`, `\to`. Keep the TeX simple; the formula is rendered as HTML/CSS, no external fonts are fetched.
- Do not write raw `<math>`, `<svg>` or MathML; those tags are forbidden in slide sources (`L012`). Do not use `$` delimiters inside `<pre>`/`<code>`; put formulas in a paragraph or list item instead.
- Explain symbols in words next to the formula. A display formula in a `quote`/`text`-only slot or as a second paragraph in `two-col` works well.
- **Visual check before the final lint:** render every slide with formulas or Mermaid using `slide_render` and look at the PNG. KaTeX renders wrong input silently (literal `$2^{32}$` text or accidental math) and lint does not judge whether it looks right. Fix the source and render again; run `lint_run` after the edits.

## Mermaid diagrams

```html
<pre class="mermaid" data-slot="diagram" data-id="diagram">flowchart LR
  A["Source"] --> B["Ingest"]
  B --> C["Outline"]
  C --> D["Slides"]
</pre>
```

- Markup: `<pre class="mermaid" data-slot="diagram" data-id="...">...</pre>` in the `diagram` slot (the `diagram` layout: `title`, `diagram`, optional `caption`). They are rendered to SVG in Chromium at compile time and inlined; the slide and export contain the SVG, not Mermaid source. Never write raw `<svg>` or `<script>` yourself.
- Supported well: `flowchart LR`/`flowchart TD` (or `graph TD`), `sequenceDiagram`. Keep node ids short and ASCII, put human labels in square brackets, and quote labels that contain spaces, punctuation or parentheses: `A["Step 1: ingest"]`.
- The content is parsed as HTML first, so do not put raw `<` or HTML tags inside labels or text. Use plain `-->` arrows (and `-.->` for dashed); keep one diagram per slide, small enough to read.
- A syntax error in the Mermaid source fails compilation with `E600` (`CONTENT_MERMAID`). Check the arrow syntax, matching brackets/quotes, a valid diagram type on the first line, and node ids with no spaces. Fix or simplify the diagram; do not retry the same source. If Mermaid fails repeatedly, replace the diagram with a short bullet list and say so.
- Add a one-line `caption` (`<p data-slot="caption" data-id="caption">...</p>`) that states the takeaway.
- **A call trace must match the code:** for recursion, stacks or call sequences, list every frame in the speaker notes (down to and including the base case) and check the list against the base-case condition in the code — a trace that stops before the base case contradicts the function.
- **Visual check before the final lint:** call `slide_render` and inspect the PNG for every Mermaid slide. Lint does not check node order, arrow direction or whether the scheme matches the text; a diagram with cells in the wrong order can pass lint. Compare the rendered diagram with your notes/outline, fix the source and render again.
