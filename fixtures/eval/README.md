# Eval-набор v1 — 7 задач «тема/материал → дека»

Здесь лежат входные данные детерминированного eval-харнесса Presentation Studio
(`eval/run.mjs`): манифест задач,
оригинальный учебный конспект для ingest-сценария и seed-дека для сценария
обновления существующей деки.

Набор — **не эталонные деки** и не генератор: деки создаёт агент в отдельных
сессиях DSH (T3.5), а harness только готовит run-dir и формально оценивает
готовый результат. Содержание, визуальное качество, дидактика и язык слайдов
автоматически не оцениваются — это второй эшелон (vision-ревьюер T3.5,
`docs/reports/stage-3.md`).

## Состав

| Путь | Назначение |
|---|---|
| `tasks.v1.json` | манифест `eval-v1`: 7 задач, русские промпты, формальные критерии |
| `sources/amortized-analysis.md` | авторский конспект для ingest-задачи (≈ 4 472 символа, 6 заголовков `##`) |
| `sources/README.md` | происхождение и устройство исходника |
| `seeds/sorting-basics/` | seed-дека для update-задачи: 5 слайдов, один закреплённый элемент `pinned-note` |

## Семь задач v1

| id | slug | scenario | Слайды | Обязательные раскладки (мин.) | Контент (мин.) | Заметки | Free |
|---|---|---|---:|---|---|---:|---:|
| `hash-tables` | `hash-tables` | topic | 10–12 | title, bullets, two-col, code-walk, table, diagram, steps, summary — по 1 | code 2, table 1, diagram 1, math 1, fragments 3 | 6 | 0 |
| `graphs-bfs-dfs` | `graphs-bfs-dfs` | topic | 9–12 | title, section, bullets, code-walk, code-full, steps, comparison, diagram, summary — по 1 | code 2, diagram 1, math 1, fragments 3 | 5 | 0 |
| `dynamic-programming` | `dynamic-programming` | topic | 10–12 | title, section, bullets, code-walk, code-full, table, steps, diagram, summary — по 1 | code 2, table 1, diagram 1, math 2, fragments 3 | 5 | 0 |
| `agent-harness` | `agent-harness` | topic | 10–12 | title, section, bullets, two-col, table, comparison, quote, summary — по 1; diagram — 2 | diagram 2, table 1, quote 1 | 6 | 0 |
| `complexity-refresher` | `complexity-refresher` | topic | 8–10 | title, bullets, code-walk, steps, diagram, summary — по 1; table — 2 | code 1, table 2, diagram 1, math 3, fragments 2 | 4 | 0 |
| `ingest-amortized` | `amortized-analysis` | ingest | 9–11 | title, section, bullets, code-walk, table, diagram, steps, summary — по 1 | code 2, table 1, diagram 1, math 2, fragments 3 | 5 | 0 |
| `update-existing-deck` | `sorting-basics` | update | 7–8 | title, bullets, code-walk, table, free, comparison, summary — по 1 | code 1, table 1 | 5 | 1 |

Все семь задач экспортируются в `["html", "pdf"]`, `maxLintWarnings: 0`.
Image-раскладки (`image-focus`/`image-side`) в fresh-topic задачах v1 не
требуются: у агента нет генерации изображений. Критерий `image` harness
поддерживает, если будущий набор/задача попросит изображения.

Смысловые брифы:

- **`hash-tables`** — занятие для студентов 2 курса, знакомых с массивами и
  O-нотацией: коллизии, цепочки vs открытая адресация, load factor, сложность;
  сравнение подходов (`two-col`), код вставки/поиска, таблица сложностей,
  Mermaid-схема бакетов, пошаговый пример коллизии, итоги.
- **`graphs-bfs-dfs`** — BFS vs DFS, очередь/стек, обход в ширину/глубину,
  сложность $O(V+E)$, применения; код на двух языках или два фрагмента, схема
  графа, шаги обхода, сравнение, итоги.
- **`dynamic-programming`** — от наивной рекурсии к мемоизации/таблице, задача
  о редакционном расстоянии (или лестница/рюкзак), рекуррентность,
  таблица/матрица, две формулы/сложности, код, схема зависимостей, шаги, итоги.
- **`agent-harness`** — как устроен агентный харнесс: цикл агента,
  контекст/окно, инструменты, память/состояние, компромиссы; две Mermaid-схемы
  (цикл, архитектура), таблица, цитата-принцип, two-col, итоги; код не обязателен.
- **`complexity-refresher`** — O/Θ/Ω, худший/средний/лучший случай, примеры
  (поиск, сортировки, динамический массив), типичные ошибки; три формулы,
  две таблицы, код, шаги, схема, итоги.
- **`ingest-amortized`** — дека по конспекту `{{sourcePath}}` про
  амортизационный анализ (динамический массив, удвоение ёмкости,
  aggregate/potential методы): сначала `ingest_prepare` → `ingest_read` по
  разделам → `outline_write`, затем слайды по плану; 9–11 слайдов; не
  выдумывать факты вне источника; план — по одному разделу на слайд с `layout`
  и тезисами, с опорой на заголовки исходника.
- **`update-existing-deck`** — открыть существующую деку `sorting-basics`
  (5 слайдов), добавить `comparison` и `summary`, итого 7–8 слайдов; сохранить
  все исходные слайды и их `id`; закреплённый элемент (locked) не трогать.

## Схема манифеста

```jsonc
{
  "version": 1,
  "name": "eval-v1",
  "tasks": [
    {
      "id": "hash-tables",            // kebab-case, уникален
      "slug": "hash-tables",          // kebab-case, уникален; для update — сортировки seed
      "scenario": "topic",            // topic | ingest | update
      "title": "…",
      "prompt": "…",                  // русский промпт задачи (см. ниже)
      "slides": { "min": 10, "max": 12 },
      "layouts": { "title": 1, "bullets": 1 },   // {layoutId: minCount}, только LAYOUT_IDS, ≥ 1
      "content": { "code": 2, "fragments": 3 },  // code|table|diagram|image|math|quote|fragments, ≥ 0
      "notesMin": 6,
      "maxFreeSlides": 0,             // default 0
      "maxLintWarnings": 0,           // default 0
      "export": ["html", "pdf"],      // непустой список целей (v1 — обе)
      // ingest:
      "source": { "kind": "md", "path": "fixtures/eval/sources/amortized-analysis.md" },
      "ingest": { "minSections": 4, "outlineMinChars": 400, "minSectionTitlesInOutline": 4, "minLayoutIdsInOutline": 6 },
      // update:
      "seed": "fixtures/eval/seeds/sorting-basics",
      "update": {
        "preserveSlideIds": ["opening", "why-sort", "insertion-code", "costs-table", "locked-takeaways"],
        "lockedElementId": "pinned-note",
        "addedLayouts": { "comparison": 1, "summary": 1 }
      }
    }
  ]
}
```

Инварианты (проверяются `validateManifest` при `--prepare`/`--score` и тестами):

- `id`/`slug` — kebab-case и уникальны; `scenario` валиден; `title` непуст;
- `slides`: целые `1 ≤ min ≤ max`; `maxFreeSlides ≤ max`; `notesMin ≤ max`;
- `layouts`: ключи из `LAYOUT_IDS` (`title`, `section`, `bullets`, `two-col`,
  `code-walk`, `code-full`, `image-focus`, `image-side`, `table`, `comparison`,
  `steps`, `diagram`, `quote`, `summary`, `free`), значения ≥ 1, сумма минимумов
  ≤ `max` (в v1 сумма также ≤ `min` — у F/G 8/7 при min 9/7);
- `content`: только известные ключи, целые ≥ 0, `fragments ≤ 20`;
- `export`: непустой массив `html`/`pdf` без повторов;
- `prompt` (см. ниже); `source`/`ingest` — только у `ingest`; `seed`/`update` —
  только у `update`; `addedLayouts` ⊆ `layouts`; `preserveSlideIds` — уникальные
  корректные `data-id`.

### Требования к промпту

Промпт — от лица постановщика задачи; он не раскрывает внутренние имена
критериев/баллы/harness и не подсказывает точную разметку (`data-id`,
`data-locked`, `pinned-note`). При этом формальные требования честно
перечислены в промпте:

- ≥ 150 символов; содержит `slug`; диапазон слайдов в виде `min–max слайдов`;
- называет каждую обязательную раскладку из `layouts` (для update — и
  унаследованные, и новые `comparison`/`summary`);
- требует `lint`: «0 ошибок и 0 предупреждений»; экспорт в `HTML` и `PDF`;
- заметки: «не менее `notesMin` заметок»;
- по каждому ключу `content` — понятное требование с числом: «не менее N
  слайдов с кодом», «не менее N таблиц», «не менее N схем (Mermaid)», «не менее
  N формул (KaTeX)», «не менее N цитат», «не менее N шагов/фрагментов», «не
  менее N слайдов с изображениями»;
- при `maxFreeSlides: 0` — «не используй раскладку free»;
- `ingest`: называет `ingest_prepare`, `ingest_read`, `outline_write`,
  `{{sourcePath}}`, требует по одному разделу outline на слайд и опираться на
  заголовки исходника, не выдумывать факты вне источника;
- `update`: открыть деку через `deck_manifest`/`slide_read`, сохранить
  исходные слайды и их `id`, не трогать закреплённый (locked) элемент.

`{{sourcePath}}` — единственный допустимый плейсхолдер; он разрешён только в
ingest-задаче и заменяется `--prepare` на абсолютный путь **скопированного**
источника в run-dir. Промпт с `{{sourcePath}}` в исходном манифесте не
содержит абсолютных путей.

### Как расширять

- Новый набор — новый файл `tasks.v2.json` (или альтернативный манифест через
  `--tasks`); `version` пока поддерживается только `1`.
- Новая задача того же сценария — добавьте объект в `tasks` и проверьте
  `promptProblems`/`validateManifest`. Если меняются числа в таблице v1 —
  обновите тест `packages/verify/src/eval/tasks.test.ts` (он фиксирует точную
  таблицу из `docs/tasks/T3.4.md` §2).
- Для ingest нужен исходник в `fixtures/eval/sources/`; для update — чистая
  seed-дека в `fixtures/eval/seeds/` (должна проходить `prs lint` 0/0 и экспорт;
  ровно один `data-locked="true"` с `data-id` из `update.lockedElementId`).
- `image`-задачи потребуют ассеты; в fresh-topic v1 image-раскладки не
  требуются.

## Источник и seed

- `sources/amortized-analysis.md` — **оригинальный** учебный конспект,
  написанный командой проекта (не внешняя цитата, без заимствований); лицензия
  проекта. Устройство и договорённости — в [`sources/README.md`](sources/README.md).
- `seeds/sorting-basics/` — чистая seed-дека на русском, `theme: default`,
  `aspect: "16:9"`, 5 слайдов:
  `opening` (title), `why-sort` (bullets, 3 пункта), `insertion-code`
  (code-walk, корректный TS insertion sort ≤ 18 строк, 2–3 пояснения),
  `costs-table` (table, ≤ 6×5, ячейки ≤ 40), `locked-takeaways` (free:
  заголовок + ровно один `data-locked="true"` элемент `pinned-note` одной
  строкой `<p …>…</p>`).
  Baseline обязан проходить `prs lint --json` → 0 ошибок / 0 предупреждений и
  `prs export --html --pdf` → 5 страниц; это закреплено тестами
  `packages/verify/src/eval/tasks.test.ts` и `run.integration.test.ts`.
  Не редактируйте seed без пересчёта ожиданий в тестах: baseline locked-HTML
  извлекается harness из **оригинального** seed-файла и сравнивается
  байт-в-байт.

## Проверка

```powershell
# схема/числа/промпты/source/seed и lint-baseline seed (Chromium)
pnpm exec vitest run --project verify packages/verify/src/eval

# быстрая проверка манифеста вручную
node -e "import('./eval/lib/tasks.mjs').then(m => { const t = m.loadManifest(); console.log(t.name, t.tasks.length); })"

# seed baseline вручную (на копии, не в fixtures!)
$tmp = Join-Path $env:TEMP 'prs-eval-seed-check'; Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
Copy-Item -Recurse fixtures/eval/seeds/sorting-basics $tmp
node packages/cli/src/bin.ts lint $tmp --json
node packages/cli/src/bin.ts export $tmp --html --pdf
```
