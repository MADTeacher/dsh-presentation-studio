# ADR-07 — Allow-список зависимостей

- **Статус:** принято
- **Дата:** 2026-12-26
- **Задача:** T0.6

## Контекст

SPEC §18: только open-source, разрешены лицензии MIT, Apache-2.0, BSD-2/3-Clause, ISC, OFL-1.1 (шрифты), CC0; запрещены GPL/AGPL/SSPL, коммерческие, `unknown`; новая зависимость — через задачу и этот ADR. Проект — монорепозиторий с thin-плагином DSH и переносимым ядром (CONTEXT §4): `core`/`runtime` без DSH-пакетов, без нативных модулей, кроссплатформенно. Размер клиента DSH ограничен (ADR-03). Владелец не читает код — список зависимостей и их роли должны быть понятны из документа. Все версии и лицензии ниже получены из реестра npm командой `pnpm view <pkg> license version` 2026-12-26 (pnpm 12.31.0), а не по памяти.

## Решение

**Разрешены только перечисленные прямые зависимости** (в точных версиях, без `^`, lock-файл коммитится). Всё, чего нет в таблице, запрещено на всех уровнях — включая «маленькие хелперы». Транзитивные зависимости не перечисляются поименно, но проверяются воротами `pnpm licenses list --prod` (SPEC §17): каждая транзитивная лицензия должна быть из allow-списка SPEC §18; дуальная лицензия (`A OR B`) допустима, если **хотя бы один** вариант из списка (например `dompurify` — `MPL-2.0 OR Apache-2.0` — проходит как Apache-2.0). Любая транзитивная зависимость вне списка — блокер: заменяем прямую зависимость или добавляем исключение правкой этого ADR.

### Таблица зависимостей

Команда проверки (пример): `pnpm view parse5 license version` → `license = 'MIT'`, `version = '8.1.1'`.

| Пакет | Версия | Лицензия | Роль | Пакет(ы) | ADR |
|---|---|---|---|---|---|
| `reveal.js` | 6.0.2 | MIT | рантайм показа в экспорте (навигация, фрагменты, переходы, заметки) | `runtime` → `assets/` экспорта | SPIKE-04 |
| `katex` | 0.19.2 | MIT | рендер формул `$…$`/`$$…$$` в HTML+CSS на этапе компиляции; шрифты OFL-1.1 в `assets/` | `core` | SPEC §4 |
| `shiki` | 4.8.2 | MIT | подсветка кода на этапе компиляции (без runtime-JS) | `core` | SPEC §4 |
| `parse5` | 8.1.1 | MIT | парсер HTML с позициями (`sourceCodeLocationInfo`) | `core` | ADR-02 |
| `yaml` | 2.9.1 | ISC | front matter слайдов, `deck.yaml`, каталог раскладок (YAML; `schema: 'json'`); без зависимостей | `core` | ADR-02 |
| `mermaid` | 13.0.0 | MIT | рендер схем → SVG на этапе компиляции (в Chromium); в экспорт не попадает | `core` | ADR-05 |
| `word-extractor` | 1.0.4 | MIT | ingest: извлечение текста из `.docx` (plain text, без структуры заголовков; дерево — MIT/ISC/BSD-2-Clause). **Замена `mammoth`** (этап 3, 2026-12-26): `mammoth@1.13.1` тянет `argparse@3.0.5` (PSF-2.0), `mammoth@1.12.0` — `pako` (`MIT AND Zlib`) и `duck` (неспецифичная `BSD`) — т.е. требует расширения allow-списка в любой версии | `core` (ingest) | SPEC §13 |
| `unpdf` | 3.1.0 | MIT | ingest: text layer `.pdf`; несёт serverless-сборку PDF.js 6.5.438 (Apache-2.0) внутри, без зависимостей; Node ≥ 24. **Замена `pdfjs-dist`** (этап 3): `pdfjs-dist@6.5.438` требует optional `@napi-rs/canvas`, а Node-сборка без него падает на `DOMMatrix` (mozilla/pdf.js#21720) | `core` (ingest) | SPEC §13 |
| `@mozilla/readability` | 0.6.0 | Apache-2.0 | ingest: очистка веб-страниц; исполняется **внутри страницы Playwright** (DOM уже есть), поэтому `jsdom` не нужен | `core` (ingest) | SPEC §13 |
| `@codemirror/state` | 6.7.6 | MIT | модель редактора (документ, транзакции, история) | `plugin-dsh` (client) | ADR-03 |
| `@codemirror/view` | 6.44.5 | MIT | DOM-представление редактора | `plugin-dsh` (client) | ADR-03 |
| `@codemirror/language` | 6.13.1 | MIT | подсветка/складки, база для `lang-*` | `plugin-dsh` (client) | ADR-03 |
| `@codemirror/commands` | 6.11.2 | MIT | стандартные клавиши, undo/redo (`history`) | `plugin-dsh` (client) | ADR-03 |
| `@codemirror/search` | 6.7.3 | MIT | поиск/замена в редакторе | `plugin-dsh` (client) | ADR-03 |
| `@codemirror/lang-html` | 6.4.12 | MIT | подсветка HTML (+ встроенные CSS/JS) | `plugin-dsh` (client) | ADR-03 |
| `@codemirror/lang-css` | 6.3.1 | MIT | подсветка CSS (для `lang-html` и `<style>`) | `plugin-dsh` (client) | ADR-03 |
| `@codemirror/lang-javascript` | 6.2.5 | MIT | подсветка JS-вставок внутри `lang-html` | `plugin-dsh` (client) | ADR-03 |
| `@lezer/highlight` | 1.2.5 | MIT | стили подсветки (классы токенов → `--dsw-alias-*`) | `plugin-dsh` (client) | ADR-03 |
| `esbuild` | 0.28.2 | MIT | сборка `src/client/editor/**` + CodeMirror в один IIFE-бандл, встраиваемый в `dist/client.js` (T4.1; был в lock транзитивно, `allowBuilds` уже разрешён) | `plugin-dsh` (dev) | ADR-03; этап 4 |
| `playwright` | 1.66.1 | Apache-2.0 | Chromium: измерения lint, статичный рендер → PNG/PDF, Mermaid, readability; браузер ставится скриптом под ОС | `core` (dev/runtime host), `verify` (dev — e2e экспорта/рантайма, с T1.6a2) | SPIKE-03 |
| `typescript` | 6.0.3 | Apache-2.0 | компиляция и типы. **Пин 6.0.x** (последняя JS-линия): peer `typescript-eslint` 8.77.0 = `>=4.8.4 <6.1.0`; TS 7.x (нативный Go-порт) — отдельной задачей после поддержки в `typescript-eslint` | все (dev) | — |
| `@types/node` | 26.6.12 | MIT | типы Node для скриптов и тестов | все (dev) | — |
| `eslint` | 10.17.0 | MIT | статический анализ | все (dev) | — |
| `typescript-eslint` | 8.77.0 | MIT | правила ESLint для TS | все (dev) | — |
| `vitest` | 5.1.2 | MIT | тесты `verify` | `verify` (dev) | — |
| `@playwright/test` | 1.66.1 | Apache-2.0 | e2e-тесты клиента/экспорта (там, где нужен браузер) | `verify` (dev) | — |
| `@fontsource-variable/inter` | 6.0.0 | OFL-1.1 | шрифт текста (`--prs-font-text`), файлы шрифтов в `assets/` | `core` (шрифты) | ADR-06 |
| `@fontsource/jetbrains-mono` | 6.0.0 | OFL-1.1 | шрифт кода (`--prs-font-code`) | `core` (шрифты) | ADR-06 |

**Не нужны / явно не добавляем:** `jsdom`, `linkedom` (readability идёт в Chromium); `@codemirror/lint` (диагностики рисуем сами, ADR-03); `@codemirror/merge` (diff — свой минимальный префикс/суффикс); `js-yaml` (MIT, но тянет `argparse` PSF-2.0 — вне allow-списка; заменён на `yaml`, ADR-02); `vite` — сборка клиента DSH не предоставляет: таблица модулей клиента даёт только React/ReactDOM/`@tanstack/react-virtual` (README `dsh-client-ui-react`), чужие npm-библиотеки в чанках плагин раздавать не может → **принят `esbuild`** (этап 4, T4.1): CodeMirror объявлен в `devDependencies` `plugin-dsh` и бандлится в `dist/client.js`; «лениво» (ADR-03) означает ленивую инициализацию при открытии вкладки «Код», а не отдельный сетевой чанк.

**Известные транзитивные, проверенные по факту установки (T1.0, 2026-12-26, `pnpm -r licenses list --json`, 219 пакетов):** Mermaid 13.0.0 — замыкание 38 пакетов, **все MIT** (`mermaid` + 37 `@mermaid-js/*`: `core`, `shared`, `mermaid-base`, 34 `diagram-*`); `dompurify`, `d3`, `cytoscape`, `dagre-d3-es`, `langium`, `dayjs`, `lodash`, `khroma`, `elkjs`, `@napi-rs/canvas` в lock-файле **отсутствуют** (Mermaid 13 перепакован; inlined-код — только MIT/BSD-3/ISC по `THIRD_PARTY_NOTICES`). `marked` (MIT, влинкован в notes-плагин reveal.js) — проходит; `playwright-core` 1.66.1 (Apache-2.0). `@napi-rs/canvas` исключён вместе с `pdfjs-dist` (заменён на `unpdf`); при появлении в дереве — `pnpm.neverBuiltDependencies` и разбор. Единственное нарушение полного дерева — `argparse@3.0.5` (PSF-2.0) через `js-yaml` — устранено заменой на `yaml`.

**Важно про гейт:** `pnpm licenses list` без `-r` в pnpm 12 покрывает только корневой проект (dev-граф) и **не видит** зависимости `packages/*`; гейт обязан вызывать `pnpm -r licenses list --json` (T1.0b).

**Override (осознанный техдолг, T0.1b):** ESLint 10.x (через `@eslint/config-array ^0.23`) и `typescript-estree ≥ 8.60` требуют `minimatch ^10|^11`, лицензия которого `BlueOak-1.0.0` — вне allow-списка SPEC §18 (расширять список — решение владельца, не команды). ESLint 9 не выход: тянет `argparse` (`Python-2.0`). Поэтому в `pnpm-workspace.yaml` закреплён **скоупленный** override `minimatch → 9.0.5` (ISC) только для родителей `eslint@10.17.0`, `@eslint/config-array@0.23.7`, `@typescript-eslint/typescript-estree@8.77.0`; глобальный override запрещён (тихо подсунет v9 будущим зависимостям). Используемый API (`minimatch()`, `new Minimatch(p, {dot, flipNegate}).match()`) в v9 есть, семантика на наших glob совпадает (проверено ревью T0.1 на 18 кейсах). Пересмотр при каждом обновлении ESLint / typescript-eslint; альтернатива для владельца — добавить `BlueOak-1.0.0` в allow-список (либеральная лицензия, не OSI-Approved) и снять override.

### Правило добавления

1. Задача (`correction`/этапная) с обоснованием: какую потребность закрывает, почему нельзя существующими, размер/нативность/влияние на клиент DSH.
2. `pnpm view <pkg> license version` — результат в тексте задачи; лицензия вне allow-списка SPEC §18 → отказ без обсуждения.
3. Правка **этого** ADR: новая строка таблицы (пакет, версия, лицензия, роль, пакет, ссылка на ADR/SPEC). ADR — единственный источник списка; `package.json` без строки в ADR — ошибка ревью.
4. Ворота: `npm run licenses` зелёный (оба скрипта: `licenses.mjs` — полное дерево через `pnpm -r licenses list --json`, `direct-deps.mjs` — прямые зависимости ⊆ таблица этого ADR); для клиента — замер размера бандла (ADR-03).
5. Обновление мажорной версии — тоже правка ADR (строка таблицы), минорной/патч — lock-файл.

## Альтернативы

- **Разрешить всё «популярное с MIT» без списка** — против SPEC §18 и принципа «истина в документах»: владелец не может проверить, что приползло. Отклонено.
- **`typescript` 7.x (нативный)** — `latest` в реестре, но `typescript-eslint` 8.77 и экосистема типов на нём не проверены; v1 — 5.9.3, переход — отдельной задачей. Отклонено пока.
- **`jsdom` для readability в Node** — +≈ 3 МБ и ещё одно DOM-окружение; Chromium уже есть для lint/PDF. Отклонено.
- **Mermaid в экспорте вместо Chromium** — ADR-05. Отклонено.
- **Свой парсер YAML** — ADR-02. Отклонено.

## Последствия

- Список короткий (27 прямых зависимостей; `playwright` объявлен и в `core`, и в `verify` — зеркало `direct-deps.allowlist.json` перечисляет оба пакета), каждая с ролью — владелец читает таблицу, а не `package.json`.
- Lock-файл и пины делают сборку воспроизводимой; обновление = задача + правка таблицы.
- Основной лицензионный риск — дерево Mermaid; ворота `pnpm licenses list` обязательны на каждом CI/`verify`.
- Шрифты — OFL-1.1 (разрешено SPEC §18), в `assets/` экспорта попадают файлы шрифтов, а не npm-пакеты.
- При апгрейде DSH список не меняется: DSH-пакеты — не наши зависимости (плагин получает их из хоста), в таблице их нет намеренно.

## Предложения по SPEC (для v1, T0.7)

1. **§9:** «reveal.js (BSD)» → «reveal.js (MIT, 6.0.2)»; упомянуть влинкованный `marked` (MIT) в notes-плагине как транзитивную зависимость экспорта.
2. **§18:** дополнить правило лицензий: (а) транзитивные проверяются `pnpm licenses list --prod`, (б) дуальная лицензия проходит, если один из вариантов в allow-списке, (в) прямые зависимости — только из ADR-07, точные версии, lock-файл коммитится.
3. **§18:** добавить «без нативных модулей в core; `@napi-rs/canvas` (нативный, optional у `pdfjs-dist`) не используется — `pdfjs-dist` заменён на `unpdf`».
4. **§1:** в таблице пакетов указать, что `playwright` живёт в `core` как optional-runtime (CLI/verify ставят Chromium скриптом; `runtime` и клиент его не имеют).
5. **§17:** ворота лицензий — `pnpm licenses list --prod` без `FORBIDDEN|unknown`, плюс тест «каждая прямая зависимость `package.json` есть в ADR-07» (скрипт `license-gate` в `verify`).
6. **§2/§8:** шрифты Inter и JetBrains Mono (OFL-1.1) — в `assets/` экспорта; в бюджет ≤ 5 МБ они входят (≈ 300–500 КБ woff2).

## Дополнение 2026-12-27 (T7.1/T7.2, этап 7 — упаковка)

- **Распределение зависимостей при упаковке:** `@madteacher/dsh-presentation-studio@0.1.0` объявляет **те же 12 runtime-зависимостей точными версиями** (`@fontsource-variable/inter`, `@fontsource/jetbrains-mono`, `@mozilla/readability`, `katex`, `mermaid`, `parse5`, `playwright`, `reveal.js`, `shiki`, `unpdf`, `word-extractor`, `yaml`) в `dependencies`; `@prs/core`/`@prs/runtime` — `devDependencies` (`workspace:*`) и входят в tarball **исходниками** через esbuild-бандл хоста (`dist/host/index.js`, ESM, `target: node24`, externals = 12 имён, 20 ассетов рядом). Новых зависимостей и лицензий нет — `direct-deps.allowlist.json` зеркально относит те же пакеты к `plugin-dsh`, `licenses: OK, 249` / `direct-deps: OK, 28` неизменны.
- **Chromium:** DSH 0.3.0-rc.4 не содержит Playwright/Puppeteer (SPIKE-03), `engine` запускает `chromium.launch({headless:true})` без `executablePath` → нужен Playwright Chromium из общего кэша (`%LOCALAPPDATA%\ms-playwright`); ставится **вручную один раз** скриптом `scripts/setup-browser.mjs` (идемпотентный `playwright install chromium`, совместим с Electron-node). Без `postinstall`/`allowBuilds` (pnpm 11 блокирует build-скрипты, политику профиля не трогаем). Системные Edge/Chrome не используем (детерминизм рендера/lint/PDF, пин ревизии).
- **Лиензионные тексты:** `THIRD-PARTY-NOTICES.md` генерируется (`scripts/third-party-notices.mjs --check` в sync): таблица 12 direct + prod-замыкание (102) + полные MIT-тексты пакетов, встроенных в `client.js` (20, CodeMirror/@lezer); для пакетов замыкания без license-файла (`saxes`, ISC) текст встроен (`scripts/embedded-licenses.mjs`), генератор падает без покрытия. Собственный код — `MIT` (лицензия выбрана владельцем 29.12.2026).
- **Установка:** tarball (`pnpm pack`, 97 файлов) через `plugin_manager install_bundle`; dev-линк остаётся для разработки (dual-mode `index.js`). Факты DSH: смена способа установки требует рестарта воркера; `remove_bundle` dev-линка удаляет файлы цели линка (`docs/INSTALL.md`).
