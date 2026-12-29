/**
 * Inline slides for core-compile tests (fixtures decks are T1.8; here everything is
 * in the source). `slide()` builds a `LoadedSlide` the way `readDeck` does.
 */

import { getLayout, slideFromParsed, type LoadedSlide } from '@prs/core';
import { parseSlide } from '@prs/core';

/**
 * Slide source built from a catalog layout block (`template` or `example`) with
 * the minimal front matter. The catalog YAML is the single source of truth for
 * layout markup (B2: the `steps` fixture comes from `layouts/steps.yaml`).
 */
export function catalogSource(layout: string, block: 'template' | 'example'): string {
  const def = getLayout(layout);
  if (!def) throw new Error(`layout «${layout}» не найден в каталоге`);
  return `---\nid: ${layout}\nlayout: ${layout}\ntitle: Тест\n---\n${def[block]}`;
}

export const BULLETS_SOURCE = `---
id: bullets
layout: bullets
title: Почему двоичный поиск
transition: fade
notes: |
  Спросить: что будет при пустом массиве?
---
<h2 data-slot="title" data-id="title">Почему двоичный поиск</h2>
<ul data-slot="bullets" data-id="points">
  <li data-id="p1">Массив отсортирован — <strong>порядок</strong> известен</li>
  <li data-id="p2">Каждый шаг отбрасывает половину: O(log n)</li>
  <li data-id="p3">Инвариант: ответ внутри [lo, hi]</li>
</ul>
`;

export const CODE_SOURCE = `---
id: code
layout: code-walk
title: Бинарный поиск
---
<h2 data-slot="title" data-id="title">Бинарный поиск</h2>
<pre data-slot="code" data-id="code-main"><code class="language-ts">function bsearch(a: number[], x: number) {
  // a &amp; b | c &lt; d
  if (a.length === 0) return -1;
  return a.indexOf(x);
}</code></pre>
<ul data-slot="notes" data-id="notes-list">
  <li data-id="n1">Инвариант: ответ в [lo, hi]</li>
</ul>
`;

export const MATH_SOURCE = `---
id: math
layout: free
title: Формулы
---
<p data-id="m1">Сложность $O(n \\log n)$ при $x^2$ и цена \$5.</p>
<p data-id="m2">$$\\int_0^1 x^2\\,dx = \\frac13$$</p>
<p data-id="m3"><code>$not math$</code> и <span data-id="s1">$a+b$</span></p>
`;

export const MERMAID_SOURCE = `---
id: diagram
layout: diagram
title: Схема
---
<h2 data-slot="title" data-id="title">Схема</h2>
<pre class="mermaid" data-slot="diagram" data-id="flow">flowchart LR
  A[Начало] --&gt; B{Условие?}
  B -- да --&gt; C[Действие]</pre>
`;

/** `steps` template from the catalog: title + 3 top-level steps, explicit 1-based `data-fragment="1…3"`. */
export const STEPS_SOURCE = catalogSource('steps', 'template');
/** `steps` example from the catalog: title + 4 top-level steps. */
export const STEPS_EXAMPLE = catalogSource('steps', 'example');

export const FREE_SOURCE = `---
id: free
layout: free
title: Свободный
---
<style>
  [data-id="box"] { left: 10px; top: 20px; width: 300px; height: 200px; }
</style>
<div data-id="box" data-locked="true" style="left: 10px; top: 20px; width: 300px; height: 200px">Блок</div>
<p data-id="p1"><a href="https://example.com/doc" data-id="link">Ссылка</a> и <a href="javascript:alert(1)">плохая</a></p>
`;

export const FLOWCHART = `flowchart LR
  A[Начало] --> B{Условие?}
  B -- да --> C[Действие]
  B -- нет --> A`;

export function slide(source: string, index = 0, file = 'slides/01-test.html'): LoadedSlide {
  return slideFromParsed(parseSlide(source, { file }), { index, file });
}

/** Valid 2×1 PNG (two red RGBA pixels): natural size 2×1, decodable by Chromium. */
export const PNG_2X1_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADklEQVR4nGP4z8DwH4QBEfcD/ePF9e8AAAAASUVORK5CYII=';

export function png2x1(): Buffer {
  return Buffer.from(PNG_2X1_BASE64, 'base64');
}

/** Minimal `LoadedDeck` around inline slides. */
export function deck(root: string, slides: LoadedSlide[], theme = 'default') {
  return {
    id: 'test-deck',
    slug: 'test-deck',
    title: 'Тест',
    theme,
    root,
    format: 1,
    slides,
    warnings: [],
  };
}
