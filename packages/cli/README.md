# @prs/cli — `prs`

CLI Presentation Studio поверх `@prs/core`: создание деки, сборка, lint, экспорт HTML/PDF и рендер слайда в PNG. Без сборки и без внешних зависимостей — Node 26 исполняет `src/bin.ts` через type stripping.

```bash
pnpm exec prs --help
pnpm exec prs new "Binary Search" --root ~/decks
pnpm exec prs build ~/decks/binary-search
pnpm exec prs lint ~/decks/binary-search
pnpm exec prs export ~/decks/binary-search
pnpm exec prs render ~/decks/binary-search title
```

Требования: Node ≥ 26 (type stripping), `pnpm install`, Chromium для Playwright (`pnpm exec playwright install chromium`); для `prs new` нужен `git` в `PATH`.

## Команды

| Команда | Что делает | Код 1 при |
|---|---|---|
| `prs new <название> [--slug s] [--theme t] [--root dir]` | `createDeck`: `<root>/<slug>/` с `deck.yaml`, `slides/01-title.html`, `slides/02-summary.html`, `assets/`, `theme/`, git-коммитом `deck: created` | ошибке аргументов/создания (E203 нужен `--slug` для кириллицы, E204, E205 каталог уже есть, E206 git) |
| `prs build <root> [--no-thumbnails] [--no-manifest]` | `buildDeck`: `build/slides/*.{static,reveal}.html`, `build/mermaid/*.svg`, `build/report.json`; по умолчанию ещё `deck.json` и `thumbnails/NN.png` (320×180) | ошибках компиляции: валидация (`E225`), контент (`E6xx`), `L015` в `theme/tokens.css` |
| `prs lint <root> [--json] [--slide id]` | `lintDeck`: правила L001–L017 + L015 на деку; `--json` → `Issue[]` в stdout | errors > 0 (lint или компиляции); только warnings → 0 |
| `prs export <root> [--html] [--pdf] [--allow-errors]` | `exportDeck`: `export/<slug>/<slug>.html`, `<slug>.pdf`, `assets/…`, `deck.json`, `thumbnails/NN.png`; по умолчанию HTML+PDF | ошибках компиляции/lint без `--allow-errors` (`E300`) или ошибке экспорта (`E301`–`E304`) |
| `prs render <root> <slideId> [--width 768] [--out file]` | PNG слайда через `compileDeck` + `engine.screenshot`; по умолчанию `<root>/build/render/<slideId>-<width>.png` | неизвестном слайде (`E010`), ошибке компиляции слайда (`E6xx`/`E225`), записи PNG (`E011`) |

`--help`, `-h`, `prs <команда> --help`, `prs help [команда]`, `prs --version` — код 0. Неизвестная команда/параметр, отсутствие обязательных аргументов, `--width` вне 1…3840 — код 2. Неожиданное исключение — стек в stderr, код 3.

### `new`

```bash
prs new "Binary Search" --root C:\decks            # → C:\decks\binary-search
prs new "Привет, мир" --slug privet-mir --root .   # кириллица: slug обязателен (транслитерации нет)
```

Вывод: `Создана дека <slug> в <path>`. `--root` по умолчанию — текущий каталог; `--theme` в v1 только `default`. Название можно писать несколькими аргументами (`prs new Binary Search`).

### `build`

```bash
prs build C:\decks\binary-search
prs build C:\decks\binary-search --no-thumbnails --no-manifest
```

```
Дека «Binary Search» (binary-search): C:\decks\binary-search
Слайдов: 2, собрано: 2
Ошибок компиляции: 0, ошибок lint: 0, предупреждений: 0
Записано файлов: 8
Время: 610 мс
```

`manifest: !noManifest`, `thumbnails: !noThumbnails` (оба включены по умолчанию). Ошибки компиляции печатаются в stderr как `file:line:col  E0XX  сообщение`; lint errors DOM-правил сами по себе код выхода не меняют (их показывает `prs lint`), но входят в счётчик «ошибок lint». `L015` — ошибка компиляции по SPEC §7 — даёт код 1: на T1.3b `compileDeck` сам валидирует `theme/tokens.css` (`E219`), и CLI не дублирует её в счётчике; на более старом ядре CLI проверяет `validateTokensCss` сам.

### `lint`

```
SLIDE   ELEM  RULE  SEV    СООБЩЕНИЕ
defect  bad   L012  error  тег <marquee> не входит в подмножество HTML …
Слайдов: 1
Ошибок: 1, предупреждений: 0
```

Колонки: `SLIDE` — id слайда, `ELEM` — `elementId` (или `—`), `RULE` — `L001`…`L017`, `SEV` — `error`/`warn`. Для `L015` `SLIDE` = `theme/tokens.css`. Итог — всегда строка `Ошибок: N, предупреждений: M`.

`--json` печатает в stdout только `Issue[]` (валидный JSON), итог и ошибки компиляции — в stderr. Ошибки компиляции, не ставшие lint-issue (например `E601`), печатаются в stderr и входят в `N`. `--slide id` фильтрует issues, ошибки компиляции и код выхода по выбранному слайду; `L015` остаётся. Неизвестный id — `E010`, код 1. `E225` (агрегат ошибок валидации) не удваивается: его issues уже в таблице/JSON; `E219` (невалидный `theme/tokens.css` из `compileDeck` T1.3b) тоже не дублируется — он показан строкой `L015`. **T1.10 m10:** при фатальной ошибке (`E010` — нет деки/`slides/`, ошибка чтения и т.п.) `prs lint --json` печатает **пустой stdout** (не `[]`), код выхода 1, ошибка — в stderr; поведение не менялось.

### `export`

```bash
prs export C:\decks\binary-search           # HTML + PDF
prs export C:\decks\binary-search --html    # только HTML
prs export C:\decks\binary-search --pdf     # только PDF
prs export C:\decks\binary-search --allow-errors
```

```
Экспорт готов: export\binary-search
HTML: export\binary-search\binary-search.html
PDF: export\binary-search\binary-search.pdf (страниц: 2)
```

`страниц` = число скомпилированных слайдов (у чистой деки — число слайдов). `deck.json` передаётся в `exportDeck` из манифеста T1.4 (`buildManifest(deck, compiled)`), поэтому в `export/<slug>/` появляются `deck.json` и `thumbnails/NN.png` (320×180): перед экспортом команда рендерит свежие миниатюры деки `renderThumbnails` — тем же рендерером, что `prs build` (`thumbnails/NN.png` в корне деки, только изменившиеся байты) — а `exportDeck` копирует их в экспорт, так что `thumb` в `deck.json` ведёт на существующий файл. Каталог `build/` при этом не создаётся. При отказе `E300` (ошибки компиляции/lint без `--allow-errors`) миниатюры не рендерятся и дека не меняется. Без `--allow-errors` при ошибках компиляции или lint `exportDeck` бросает `E300` с перечнем ошибок, каталог экспорта не создаётся/не очищается; с `--allow-errors` экспортируются скомпилированные слайды (невалидные/несобранные в экспорт не попадают). `L015` проверяется до вызова `exportDeck` и без `--allow-errors` даёт код 1 с `L015`/`E219` и «Экспорт остановлен». **T1.10 B1:** очистка в экспорте идёт по запрошенным `targets` — `--html` не удаляет существующий `<slug>.pdf`, а `--pdf` не удаляет `<slug>.html`/`assets/` прошлого экспорта (флаги задают, что собрать, а не что удалить); сборка staged, поэтому при ошибке прошлый экспорт цел. **T1.10 D9:** если `thumb` манифеста указывает на отсутствующий файл, `exportDeck` удаляет ключ из экспортного `deck.json` и возвращает `warnings` (в штатном `prs export` миниатюры рендерятся заранее, поэтому `thumb` остаются).

### `render`

```bash
prs render C:\decks\binary-search title                 # build/render/title-768.png
prs render C:\decks\binary-search summary --width 320 --out out\summary.png
```

```
PNG: C:\decks\binary-search\build\render\title-768.png (768×432, 9824 байт)
```

Ширина — целое 1…3840; высота сохраняет 16:9 (`768 → 432`, `320 → 180`). Компилируется только выбранный слайд (ошибки других слайдов не мешают превью), Mermaid-кэш — `<root>/build/mermaid/`; `theme/tokens.css` деки учитывается. `--out` разрешается от текущего каталога; родительские каталоги создаются. `--width` проверяется до запуска Chromium (код 2).

## Коды выхода

| Код | Значение |
|---|---|
| `0` | успех; для `lint` — чисто или только предупреждения |
| `1` | ошибка деки/операции: `PresentationError` (`E0xx`/`E1xx`/`E2xx`/`E3xx`/`E6xx`), ошибки компиляции, lint errors; для `export` — отказ/ошибка экспорта |
| `2` | неверные аргументы: неизвестная команда/параметр, нет обязательного аргумента, плохой `--width`, повтор/пустое значение флага |
| `3` | неожиданная внутренняя ошибка: стек в stderr |

Ошибки `PresentationError` печатаются в stderr: `file:line:col  E0XX  сообщение` (без позиции — `E0XX  сообщение`), по-русски. Основной результат (`new`/`build`/`lint`/`export`/`render`) — в stdout.

## Как это устроено

- `src/bin.ts` — исполняемый вход (`bin: { "prs": "./src/bin.ts" }`): ставит resolve-хук `src/loader.ts`, затем динамически импортирует `src/cli.ts`; необработанная ошибка → стек и код 3.
- `src/loader.ts` — `node:module.registerHooks`: `@prs/core` → `packages/core/src/index.ts`, `@prs/runtime` → `packages/runtime/src/index.ts`, относительные импорты `.js`/без расширения в исходниках workspace → `.ts`. Нужен, потому что ядро поставляется TypeScript-исходниками с `.js`-спецификаторами и не собирается; внешних зависимостей у CLI нет.
- `src/core.ts` — динамическая загрузка `@prs/core` и узкий типизированный контракт; API T1.5b (`lintDeck`, `createLintFn`, `validateSlideAsFn`, `allRules`) и T1.6a2 (`exportDeck`) подключаются по наличию. Fallback без `lintDeck`: `compileDeck` + `validateSlide` (агрегат `E225`) + `runRules` с пустым списком правил (только L006/L012/L014/L015 из валидации); fallback без `exportDeck` отвечает `E300` с пояснением. На синхронизированной с `main` ветке используются реальные `lintDeck`/`exportDeck`.
- `src/args.ts` — свой минимальный парсер (`--flag`, `--flag value`, `--flag=value`, `--`, `-h`); `src/help.ts` — справка; `src/output.ts` — форматирование ошибок, таблицы, длительностей, PNG.
- `src/commands/{new,build,lint,export,render}.ts` — команды; один `createEngine()` на процесс, `close()` в `finally` (у `new` движок не нужен).
- `packages/cli/scripts/link-root-bin.mjs` — корневой шим `node_modules/.bin/prs` (postinstall/preverify корня): pnpm не линкует bin workspace-пакета в корень без зависимости корня, а сгенерированный pnpm Windows-шим для `.ts`-цели не вызывает `node`. Шим запускает `node packages/cli/src/bin.ts`; на Unix исполняется напрямую.

## Установка и `pnpm exec prs`

После `pnpm install` корневой `postinstall` создаёт `node_modules/.bin/prs`, и `pnpm exec prs …` работает из корня workspace. Если `node_modules` уже был установлен до появления скрипта и pnpm пишет «Already up to date», выполните один раз `pnpm run postinstall` (или `pnpm install --force`). Альтернатива без шима: `node packages/cli/src/bin.ts …`.

## Тесты

`packages/verify/src/cli/cli.test.ts` — 38 тестов, каждый запускает `node packages/cli/src/bin.ts …` отдельным процессом (`execFile(process.execPath, [bin, …])`, без shell): справка/коды 2, `new` (включая кириллицу и E203/E205), `build` (артефакты, `--no-*`, дефект → E225), `lint` (чистая дека из `prs new` → 0, `--json`, L012 + элемент, `--slide`, L015, DOM L001), `render` (768×432, `--width/--out`, E010, плохой width), `export` (HTML+PDF, страницы PDF, `--html`, `--pdf`, отказ E300 на ошибках компиляции/L001, `--allow-errors`, L015; манифест + `thumbnails/` 320×180 в экспорте и `build/` не создаётся).

```bash
pnpm exec vitest run packages/verify/src/cli
```

## Известные ограничения

- `prs export --allow-errors` на деке, где не скомпилировался ни один слайд (например, только ошибки валидации), отказывает `E300` «нет скомпилированных слайдов» — поведение `exportDeck` T1.6; осмысленный `--allow-errors` — для lint errors компилируемых слайдов.
- После слияния T1.3b дека из `prs new` lint-чиста (`prs lint` → `Ошибок: 0, предупреждений: 0`) и экспортируется без `--allow-errors`; на более старом ядре (до T1.3b) слайд `summary` давал ложное `L003`.
