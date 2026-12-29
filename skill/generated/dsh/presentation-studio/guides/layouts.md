# Layouts

Call `slide_create(layout)`; read the scaffold with `slide_read(withSource=true)`, replace the placeholder text and keep the `data-id`s. Never force content into a layout; `free` has no slots. Slots are required unless marked `(optional)`; `(multiple)` allows several.

## title — Title slide
Slots: title: heading; subtitle: text,heading; meta: text,list,heading
Limits: none beyond validation
Example:
```html
<h1 data-slot="title" data-id="title">Бинарный поиск</h1>
<p data-slot="subtitle" data-id="subtitle">Алгоритм, который делит задачу пополам</p>
<p data-slot="meta" data-id="meta">Доклад · 2026</p>
```

## section — Section divider
Slots: number: text,heading; title: heading
Limits: none beyond validation
Example:
```html
<p data-slot="number" data-id="number">01</p>
<h2 data-slot="title" data-id="title">Основы</h2>
```

## bullets — Bulleted list
Slots: title: heading; bullets: list
Limits: maxItems=6, maxWords=12
Example:
```html
<h2 data-slot="title" data-id="title">Сложность алгоритма</h2>
<ul data-slot="bullets" data-id="bullets">
  <li data-id="b1">Время: O(log n)</li>
  <li data-id="b2">Память: O(1)</li>
  <li data-id="b3">Массив отсортирован заранее</li>
</ul>
```

## two-col — Two columns
Slots: title: heading; left: heading,text,list,code,image,table,diagram,quote,group (multiple); right: heading,text,list,code,image,table,diagram,quote,group (multiple)
Limits: none beyond validation
Example:
```html
<h2 data-slot="title" data-id="title">Массив или связный список</h2>
<div data-slot="left" data-id="left">
  <h3>Массив</h3>
  <ul>
    <li data-id="left-1">Произвольный доступ за O(1)</li>
    <li data-id="left-2">Компактно хранится в памяти</li>
  </ul>
</div>
<div data-slot="right" data-id="right">
  <h3>Связный список</h3>
  <ul>
    <li data-id="right-1">Вставка за O(1)</li>
    <li data-id="right-2">Доступ к элементу за O(n)</li>
  </ul>
</div>
```

## code-walk — Code + notes
Slots: title: heading; code: code; notes: list,text,group
Limits: maxLines=18
Example:
```html
<h2 data-slot="title" data-id="title">Бинарный поиск</h2>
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
<ul data-slot="notes" data-id="notes">
  <li data-id="n1">Инвариант: ответ лежит в [lo, hi]</li>
  <li data-id="n2">Сложность O(log n)</li>
</ul>
```

## code-full — Full code
Slots: title: heading (optional); code: code
Limits: maxLines=20
Example:
```html
<h2 data-slot="title" data-id="title">Функция bsearch</h2>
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

## image-focus — Large image
Slots: title: heading; image: image; caption: text,other (optional)
Limits: minImageAreaPct=60
Example:
```html
<h2 data-slot="title" data-id="title">Как выглядит поиск</h2>
<img data-slot="image" data-id="image" src="../assets/binary-search.png" alt="Схема бинарного поиска">
<p data-slot="caption" data-id="caption">Каждый шаг отбрасывает половину массива</p>
```

## image-side — Image + text
Slots: title: heading; image: image; text: heading,text,list,code,table,diagram,quote,group
Limits: none beyond validation
Example:
```html
<h2 data-slot="title" data-id="title">Дерево решений</h2>
<img data-slot="image" data-id="image" src="../assets/decision-tree.png" alt="Дерево решений">
<div data-slot="text" data-id="text">
  <h3>Как это работает</h3>
  <p>Корень задаёт первый вопрос, а листья содержат готовые ответы.</p>
</div>
```

## table — Data table
Slots: title: heading; table: table; caption: text (optional)
Limits: maxRows=6, maxColumns=5, maxCellChars=40
Example:
```html
<h2 data-slot="title" data-id="title">Сравнение структур данных</h2>
<table data-slot="table" data-id="table">
  <thead>
    <tr><th>Операция</th><th>Массив</th><th>Связный список</th><th>Хеш-таблица</th></tr>
  </thead>
  <tbody>
    <tr><td>Поиск</td><td>O(n)</td><td>O(n)</td><td>O(1) в среднем</td></tr>
    <tr><td>Вставка</td><td>O(n)</td><td>O(1)</td><td>O(1) в среднем</td></tr>
    <tr><td>Память</td><td>Компактно</td><td>С указателями</td><td>С запасом</td></tr>
  </tbody>
</table>
<p data-slot="caption" data-id="caption">Средний случай</p>
```

## comparison — Comparison
Slots: title: heading; left: group,heading,list,text; right: group,heading,list,text
Limits: symmetricLists=true
Example:
```html
<h2 data-slot="title" data-id="title">Итерация или рекурсия</h2>
<div data-slot="left" data-id="left">
  <h3>Цикл</h3>
  <ul>
    <li data-id="left-1">Нет риска переполнения стека</li>
    <li data-id="left-2">Чуть быстрее на практике</li>
    <li data-id="left-3">Код компактнее</li>
  </ul>
</div>
<div data-slot="right" data-id="right">
  <h3>Рекурсия</h3>
  <ul>
    <li data-id="right-1">Ближе к математическому описанию</li>
    <li data-id="right-2">Глубина — O(log n)</li>
    <li data-id="right-3">Нужен базовый случай</li>
  </ul>
</div>
```

## steps — Steps
Slots: title: heading; steps: group,heading,text,list,code,image,table,diagram,quote (multiple)
Limits: fragmentPerStep=true
Example:
```html
<h2 data-slot="title" data-id="title">Поиск в ширину</h2>
<div data-slot="steps" data-id="step-1" data-fragment="1">
  <h3>Шаг 1</h3>
  <p>Помещаем стартовую вершину в очередь.</p>
</div>
<div data-slot="steps" data-id="step-2" data-fragment="2">
  <h3>Шаг 2</h3>
  <p>Извлекаем вершину и просматриваем её соседей.</p>
</div>
<div data-slot="steps" data-id="step-3" data-fragment="3">
  <h3>Шаг 3</h3>
  <p>Непосещённых соседей добавляем в очередь.</p>
</div>
<div data-slot="steps" data-id="step-4" data-fragment="4">
  <h3>Шаг 4</h3>
  <p>Повторяем, пока очередь не опустеет.</p>
</div>
```

## diagram — Diagram
Slots: title: heading; diagram: diagram; caption: text,other (optional)
Limits: none beyond validation
Example:
```html
<h2 data-slot="title" data-id="title">Поток данных</h2>
<pre data-slot="diagram" data-id="diagram" class="mermaid">flowchart LR
  A[Источник] --> B[Ingest]
  B --> C[План]
  C --> D[Слайды]
</pre>
<p data-slot="caption" data-id="caption">От источника до готовой деки</p>
```

## quote — Quote
Slots: text: quote,text; author: text (optional)
Limits: none beyond validation
Example:
```html
<blockquote data-slot="text" data-id="quote">Простота — необходимое условие надёжности.</blockquote>
<p data-slot="author" data-id="author">— Девиз инженера</p>
```

## summary — Summary
Slots: title: heading; points: list,group,text; next: heading,text,list,group (optional)
Limits: maxItems=5
Example:
```html
<h2 data-slot="title" data-id="title">Итоги</h2>
<ul data-slot="points" data-id="points">
  <li data-id="s1">Бинарный поиск работает за O(log n)</li>
  <li data-id="s2">Нужен отсортированный массив</li>
  <li data-id="s3">Инвариант упрощает доказательство</li>
</ul>
<p data-slot="next" data-id="next">Дальше: разберём деревья поиска</p>
```

## free — Free-form
Slots: none (top-level elements without data-slot; arbitrary CSS in one <style>)
Limits: none beyond validation
Example:
```html
<style>
  .accent {
    color: var(--prs-color-accent);
  }
</style>
<h2 data-id="title">Свободный слайд</h2>
<img data-id="figure" src="../assets/scheme.svg" alt="Схема" data-locked="true" style="left: 120px; top: 240px; width: 640px; height: 360px">
<p data-id="note" class="accent">Подпись к схеме</p>
```
