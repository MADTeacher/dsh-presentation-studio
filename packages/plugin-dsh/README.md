# `@madteacher/dsh-presentation-studio` — плагин Presentation Studio для DSH

`@madteacher/dsh-presentation-studio@0.1.0` — самодостаточный бандл Presentation Studio для DSH
`0.4.0-rc.1`: host-плагин (18 инструментов агента, 17 UI-команд + команда
выборки, HTTP-маршруты, секция промпта), клиент (`./client` →
`dist/client.js`: канва, редактор кода, история и варианты) и метаданные
страницы плагина (`./locale/*.json`, `./icon`, `docs/DETAIL*.md`). Пакет
описывает бандл (`dsh.bundle.patch` → `cordis.patch.yml`, строка
`presentation-studio`) и ставится в профиль DSH из tarball либо как `link:` на
checkout. Требования к манифесту, клиенту и контракт инструментов — в
`docs/tasks/T2.*.md`; здесь — установка, устройство входа, перезагрузка кода,
сборка/упаковка, лицензии и ограничения.

## Назначение и состав пакета

- **Host-бандл `dist/host/index.js`** (T7.1) — один ESM-файл с кодом
  `@madteacher/dsh-presentation-studio`, `@prs/core` и `@prs/runtime` (esbuild, `target: node24`,
  без минификации). Рядом лежат 20 ассетов, которые core/runtime читают с диска:
  `dist/host/theme/{default.tokens.css,base.css,layouts.css}`, 15 `*.yaml`
  раскладок в корне `dist/host/` и `runtime.template.js` + `runtime.css`.
  Внешними остаются только 12 npm-зависимостей из `dependencies`.
- **Клиент `dist/client.js`** — ленивый CJS-модуль для загрузчика DSH
  (`window.__ModuleLoader__.load`), самодостаточный: редактор кода (20 MIT-пакетов
  CodeMirror/@lezer и транзитивных) встроен в IIFE, React/ReactDOM берутся из
  таблицы модулей DSH. `dist/editor.bundle.js` — отладочный артефакт, в tarball
  не попадает.
- **Метаданные DSH**: `locale/en.json`, `locale/ru.json` (`meta.title`,
  `meta.description`, `meta.detail`), `icon.svg` (экспорт `./icon`), `docs/DETAIL.md`,
  `docs/DETAIL.ru.md` и скриншоты `docs/img/*.png`. `dsh.manifestVersion: 1`.
- **Документы**: `README.md`, `LICENSE` (MIT,
  `"license": "MIT"`, `"private": true`), `THIRD-PARTY-NOTICES.md`
  (12 runtime-зависимостей, их prod-замыкание и полные MIT-тексты 20 пакетов,
  встроенных в `dist/client.js`, а также полный текст ISC-лицензии
  `saxes@5.0.1`, который не поставляет license-файл).
- **Экспорты**: рантайм DSH использует только `.` (`index.js`) и `./client`
  (`dist/client.js`), а также ресурсы `./icon`, `./locale/*.json`. Экспорты
  `./host`, `./tools`, `./bridge` указывают на TypeScript-исходники `src/**` и
  предназначены только для разработки/тестов в checkout (`src` включён в `files`,
  чтобы объявленные subpath-экспорты существовали и в tarball); DSH их не
  импортирует.

## Установка

Пакет не публикуется в npm (`private: true`); штатная поставка — tarball из
репозитория: `build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz` (собирается
`pnpm run pack:plugin`, см. ниже).

1. **Tarball (релизный/профильный режим).** Соберите и проверьте tarball:
   `pnpm install --frozen-lockfile`, `pnpm run clean && pnpm run build`,
   `pnpm run setup:browser`, `pnpm run verify`, `pnpm run pack:plugin` — затем
   установите его в DSH:
   **Plugins → Add plugin** с абсолютным путём к `.tgz`, либо
   `plugin_manager { action: "install_bundle", target: "<абсолютный путь>\\madteacher-dsh-presentation-studio-0.1.0.tgz" }`.
   Менеджер плагинов выполнит `pnpm add <tarball>` в профиле: пакет и его 12
   runtime-зависимостей из registry встанут в `node_modules` профиля
   (hoisted-линкер профиля), `@prs/*` в `dependencies` нет — только код внутри
   бандла. Обновление/переустановка того же tarball: `remove_bundle` →
   `install_bundle` (та же спека под HMR даёт `already-installed`). Перед
   установкой нужен доступный registry. `pnpm run setup:browser` перед `verify`
   обязателен на машине без Chromium: `verify` включает `test:plugin-build`, а
   `host-bundle.test.ts` реально запускает `slide_render`/`export_run` в
   Chromium (и изолированный tarball-smoke); сам `verify` браузер не скачивает.
   На машине с общим кэшем Playwright (`chromium-1260`) это идемпотентный no-op.
   Подробный runbook сборки/установки/отката — [`docs/INSTALL.md`](../../docs/INSTALL.md).
2. **Dev-link (разработка/отладка).** В профиле:
   `install_bundle { target: "<abs>/packages/plugin-dsh" }` (или уже настроенный
   `link:` в `package.json` профиля) — зависимости берутся из `node_modules`
   checkout. По итогам живой проверки T7.2 горячая перезагрузка link в живом
   воркере не работает: после смены кода или способа установки (link ↔ tarball)
   перезапускайте воркер DSH (см. «Известные ограничения» в
   [`docs/INSTALL.md`](../../docs/INSTALL.md)); механизм dev-режима T3.6/T3.6b
   описан ниже. В checkout предварительно `pnpm install`.
3. **Chromium (один раз после установки).** `playwright` приходит как
   зависимость пакета, но браузер pnpm не скачивает (install-скриптов у
   `playwright` нет, `postinstall` у плагина нет, `allowBuilds` не трогается).
   Выполните из любого каталога:

   ```powershell
   node "<профиль>/node_modules/@madteacher/dsh-presentation-studio/scripts/setup-browser.mjs"
   # Windows, профиль web:
   node "$env:USERPROFILE\.dsh\profiles\web\node_modules\@madteacher\dsh-presentation-studio\scripts\setup-browser.mjs"
   # альтернатива:
   pnpm --dir "<профиль>" exec playwright install chromium
   ```

   Скрипт идемпотентен: если Chromium закреплённой ревизии уже есть в общем кэше
   Playwright (`%LOCALAPPDATA%\ms-playwright\chromium-1260`), он печатает
   `executablePath`/`exists: true` и завершается 0 без сети. На чистой машине
   скачивается около 1 ГБ (сеть, без прав администратора). Скрипт работает под
   обычным Node и под встроенным Electron-node DSH Desktop (дочерний запуск с
   `ELECTRON_RUN_AS_NODE=1`), использует только `process.execPath` и
   `node_modules` пакета. Системные Edge/Chrome и Electron DSH движок не
   использует: только Playwright Chromium закреплённой ревизии. В checkout
   доступны `pnpm run setup:browser` и `pnpm --dir packages/plugin-dsh run setup:browser`.

## Сборка и упаковка

```powershell
pnpm run clean          # удаляет только packages/plugin-dsh/dist и .tsbuild; build/pack не трогает
pnpm run build          # = build:plugin: клиент + хост-бандл + 20 ассетов
pnpm run build:host     # только dist/host/index.js + ассеты (node packages/plugin-dsh/scripts/build-host.mjs)
pnpm run build:client   # только dist/client.js + dist/editor.bundle.js
pnpm run pack:plugin    # build + pnpm pack → build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz + проверка состава
pnpm run test:plugin-build   # plugin-build.test.ts + host-bundle.test.ts
```

`scripts/build-host.mjs` — детерминированный esbuild-бандл (ESM, `node24`,
`minify:false`, `legalComments:'none'`, `sourcemap:false`, статичный баннер,
`absWorkingDir` = корень репозитория): внешние — ровно 12 имён из
`dependencies`; `@prs/core`/`@prs/runtime` входят в бандл исходниками. Ассеты
копируются байт-в-байт; новые `core/src/theme/*.css` и `core/src/layouts/*.yaml`
подхватываются автоматически, отсутствие каталога/пустой состав — ошибка сборки.
Публикация атомарная и идемпотентная (идентичные байты не перезаписываются,
mtime стабилен; иначе уникальный `*.tmp` + `rename` с ретраями EPERM/EACCES/EBUSY
~1 с), конкурентные сборки сериализуются файловым локом
`packages/plugin-dsh/dist/.build-host.lock` (O_EXCL, как в T5.3
`ensureClientBuilt`; лок лежит в `dist/`, не в `dist/host/`, и снимается в
`finally`). После публикации лишние файлы в `dist/host/` удаляются. Сводка:
`@madteacher/dsh-presentation-studio: host/index.js <bytes> байт, deps: 12, assets: 20, sha256: <hex16>`.
Сборка сама проверяет спецификаторы импортов (7 импортируемых пакетов + 5
asset-only), отсутствие `@prs/*`/`@deepseek-ai/*`/относительных/`workspace:`
импортов, dev-маркеров входа и абсолютных путей.

`scripts/pack-plugin.mjs` запускает обе сборки, пакует в `build/pack/`, читает
tarball встроенным tar-ридером и сверяет состав с `files` (нет
`dist/editor.bundle.js`, stamp/lock/`*.tmp`, `node_modules`, `generated/`), а
также упакованный `package.json` (0.1.0, 12 точных `dependencies` без
`@prs/*`/`workspace:`, `@prs/core`/`@prs/runtime` только в `devDependencies`).
`build/pack` в git не попадает и командой `clean` не удаляется: на tarball из
него ссылается профиль после установки (T7.2).

Скрипты сборки (`build-host.mjs`, `build-client.mjs`, `pack-plugin.mjs`,
`third-party-notices.mjs`) рассчитаны на checkout с devDependencies
(`esbuild`, CodeMirror); в установленном из tarball пакете для пользователя
нужен только `scripts/setup-browser.mjs`. `pnpm pack` заменяет `workspace:*`
на фактическую версию (`0.1.0`) во **всех** секциях упакованного манифеста,
включая `devDependencies` (`@prs/core`/`@prs/runtime`); на установку это не
влияет — `pnpm add <tgz>` ставит только `dependencies`, а в `dependencies`
никаких `@prs/*`/`workspace:` нет (проверяется `pack-plugin.mjs`,
`host-bundle.test.ts` и `plugin-build.test.ts`).

## Вход `index.js`: два режима

DSH 0.4.0-rc.1 (Electron 44 / Node 24.22.3) исполняет `exports['.']` →
`index.js` как обычный ESM (top-level await). Режим выбирается при исполнении по
тому, что лежит рядом с файлом:

| Режим | Когда | Что делает вход |
|---|---|---|
| **dev / link** | рядом есть `src/index.ts`, `../core/src/index.ts` и `../runtime/src/index.ts` (checkout, `link:`) | регистрирует resolve-хуки, `?v=`-cache-busting и CJS-прогрев `playwright`, затем `await import('./src/index.ts?v=' + version)` — исходники TypeScript грузятся Node напрямую (type stripping) |
| **packaged** | рядом нет исходников `core`/`runtime` (tarball/профиль) | хуки не регистрируются, `?v=` и прогрев не выполняются; `await import('./dist/host/index.js')` — самодостаточный бандл. Если бандла нет — ошибка с текстом `dist/host/index.js не собран: выполните pnpm run build:plugin или установите пакет из tarball` |

В обоих режимах экспорты входа одинаковы: `PACKAGE_NAME` (`@madteacher/dsh-presentation-studio`),
`inject` (`['tools','agents','systemPrompt','commands']`), `Config`, `apply`.
Пакет `src/` в tarball содержит `src/index.ts`, поэтому одного наличия
`src/index.ts` недостаточно для выбора dev-режима: нужны именно linked-исходники
`@prs/core` и `@prs/runtime`.

### Dev-режим: resolve-хуки

В dev-режиме `index.js` регистрирует синхронные resolve-хуки (`node:module`
`registerHooks`) и через top-level `await import()` грузит TypeScript-исходники
`./src/index.ts`, `@prs/core` (`../core/src/index.ts`) и `@prs/runtime`
(`../runtime/src/index.ts`). Хуки делают три вещи и только для доверенных
корней воркспейса (`packages/plugin-dsh`, `packages/core`, `packages/runtime`):

- алиасы `@prs/core` / `@prs/runtime` — только для импортёров из самого плагина;
- относительные `./x.js` / без расширения → `./x.ts` / `./x/index.ts` — для
  плагина и его linked-исходников (вне `node_modules`);
- `?v=<версия>` — для **всех** разрешённых `file:`-URL под тремя корнями
  (включая алиасы, относительные импорты и сам вход) — см. ниже.

Чужие модули (другие плагины, пользовательские скрипты вне корней) и всё под
`node_modules` (включая внешние зависимости `@prs/core`) не переписываются:
для них резолв остаётся обычным Node. Packaged-режим этих хуков не регистрирует
вообще.

## Перезагрузка без рестарта DSH (T3.6 + T3.6b; только dev-режим / `link:`)

> **T8.1 (T3.6c, root cause и рабочий воркфлоу).** Горячая перезагрузка
> dev-линка в живом DSH **не работает** и не может быть починена только
> `index.js`: HMR действительно планирует замену (находит running plugin по
> `src/index.ts`, эвиктит 3 модуля замыкания и останавливает fiber), но
> `dsh-app-boot/src/profile-resolution/resolver.ts` кэширует первый
> `ResolveResult` для `@madteacher/dsh-presentation-studio` из каталога профиля
> (`:936-949`, возврат кэша `:890-891`, запись `:895/:911`) и на
> рекомпозиции отдаёт старый `…/index.js` **без** `?v=` — наш resolve-хук не
> вызывается; `index.js` не входит в статическое affected-замыкание
> (`dsh-hmr/src/index.ts:801-817`), не эвиктится, и Loader получает старую
> закэшированную namespace/`apply`. Подробности и логи реплики
> (`node spikes/hmr-reload/replicate.mjs`) описывают проблему кэша резолвера DSH.
>
> **Dev-воркфлоу (link):** правка кода → `plugin_manager set_plugin`
> (`include:presentation-studio`, `enabled:true`; при необходимости
> disable → enable). Если поведение не изменилось (ожидаемо для живого DSH) —
> перезапуск воркера из **отдельного** PowerShell:
> `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\restart-dsh-worker.ps1`
> (dry-run: тот же вызов с `-WhatIf`). Скрипт останавливает/запускает плановую
> задачу «DeepSeek Harness Web Interactive», находит worker по командной строке
> без жёстких pid и пишет лог в `%USERPROFILE%\.dsh\remote\restart-dsh-worker.log`.
> Packaged-режим обновляется переустановкой (`remove_bundle` → `install_bundle`)
> + рестарт воркера. Механизм `?v=` ниже оставлен как историческая попытка и
> проверен только вне живого DSH (в Electron-node без DSH-интерцептора).

> **T7.1.** Всё ниже относится к dev-режиму (`link:` на checkout), где вход
> исполняет TypeScript-исходники через resolve-хуки. В packaged-режиме
> (tarball/профиль) бандл `dist/host/index.js` — артефакт сборки: правка
> исходников требует `pnpm run build:plugin` → `pnpm run pack:plugin` →
> `remove_bundle` → `install_bundle` (та же спека tarball под HMR даёт
> `already-installed`) → рекомпозиция; `?v=` и прогрев CJS там не нужны, потому
> что файлы установленного пакета лежат внутри каталога профиля
> (`profileRoots`) и DSH-HMR сам эвиктит загруженные модули. Если HMR после
> замены поведёт себя нестабильно, запасной путь — рестарт DSH (проверяется в
> T7.2).
>
> **T7.2 (живая проверка).** Горячая перезагрузка link-установки в живом
> воркере не работает: после смены кода или способа установки (link ↔ tarball,
> `remove_bundle` → `install_bundle`) старый граф модулей может остаться в
> процессе. Штатный путь — рестарт воркера DSH через плановую задачу Windows
> «DeepSeek Harness Web Interactive» (команды — в [`docs/INSTALL.md`](../../docs/INSTALL.md)).
> Packaged-версия обновляется только переустановкой (`remove_bundle` →
> `install_bundle`). Текст ниже описывает механизм dev-режима T3.6/T3.6b.

**Изменение файлов → рекомпозиция профиля перезагружает код плагина без
перезапуска приложения** — включая `packages/plugin-dsh/src/**`,
`packages/core/src/**` и `packages/runtime/src/**`. Рекомпозиция
(`plugin_manager set_plugin` с `enabled: true` для уже включённой строки,
`install_bundle`/`remove_bundle`, обновление патча/манифеста) останавливает
старый fiber и заново импортирует вход через Loader. Node кэширует ESM по URL,
поэтому одного повторного импорта `index.js` недостаточно: `./src/index.ts` и
`@prs/core` вернулись бы из кэша процесса старым графом.

### Рабочая схема

1. При каждом исполнении `index.js` вычисляет `v` — короткий SHA-256 по именам и
   содержимому `index.js`, `plugin-dsh/src/**`, `core/src/**`, `runtime/src/**`
   (не по `Date.now()`: неизменённое дерево сохраняет тот же `v` и остаётся в
   кэше; правка в пределах одного тика mtime всё равно меняет `v`).
2. `import('./src/index.ts?v=' + v)`, а resolve-хук добавляет `?v=` ко всем
   URL под тремя корнями. Поэтому весь граф (плагин → `src/host/**` →
   `@prs/core` → `@prs/runtime` → относительные модули) получает одну версию и
   переоценивается согласованно.
3. Когда Loader импортирует сам вход (`@madteacher/dsh-presentation-studio` / `index.js`), хук
   пересчитывает `v` из файлов на диске и отдаёт `index.js?v=<новый>`. Если
   что-то изменилось, это новый URL → `index.js` исполняется заново и тянет
   новый граф; если ничего не менялось — тот же URL и кэш.
4. **T3.6b: перед импортом графа вход «прогревает» CJS-вход `playwright`** —
   `createRequire(join(state.coreSrcRoot, 'engine', 'index.ts'))('playwright')`
   (в `try/catch`; в минимальных фикстурах без playwright просто пропускается).
   Это лечение последствия eviction DSH (см. ниже): `playwright-core/index.js`
   успевает загрузиться обычным CJS-путём, и ESM-импорт `playwright` из
   `@prs/core` переиспользует уже загруженный CJS-модуль. При обычном старте
   это просто загрузка CJS-модуля на такт раньше его ESM-фасада.
5. `registerHooks` процесс-глобальный: хуки регистрируются **один раз на
   процесс**, а корни и текущая версия лежат в общем состоянии
   (`globalThis[Symbol.for('@madteacher/dsh-presentation-studio/reload')]`). Повторное исполнение
   `index.js` обновляет это состояние, а не наслаивает дубли хуков.

### Root cause отказа T3.6 в живом DSH (T3.6b)

Симптом: после слияния T3.6 `plugin_manager set_plugin` вернул
`failed to import: TypeError: Cannot read properties of undefined (reading 'playwright')`,
а в `~/.dsh/remote/interactive/dsh-web.log` появилось
`Accessing non-existent property 'inprocess' of module exports inside circular dependency`.

Это **не** двойной query и не вторая копия `playwright-core`: DSH не добавляет
к входу свой `?t=`/hash (Loader импортирует `@madteacher/dsh-presentation-studio` через
`internal.import` / `Tree.import`, `cordis-plugin-loader/src/config/tree.ts:243-245`),
и наш хук не переписывает URL под `node_modules`. Механизм такой:

1. **DSH HMR evict'ит зависимости linked-плагина.** `dsh-hmr/src/index.ts`:
   `reconcileProfile()` (`:937`) при рекомпозиции сравнивает загруженные модули
   под `profileRoots(profile.dir)` (`:1111` — профиль + linked-пакеты из
   `<profile>/node_modules`) и в `finally` (`:987-988`) вызывает
   `evictDropped(dropped, kept)` (`:902`), где `mapped`/`kept` строятся по
   `mappedDirectories(resolution)` (`:1087`). Runtime resolution профиля
   (`dsh-app-boot/src/profile.ts`: `linkedProfileRoots` `:290`,
   `collectProfileScopePackages` `:632`, обход `dependencyClosure` `:609-626`)
   включает в profile-scope **всё транзитивное замыкание зависимостей**
   плагина: `@prs/core`, `@prs/runtime`, `playwright`, `playwright-core`, …
   Поэтому `remove_bundle`/disable (в расследовании — 21:34, `remove_bundle
   @madteacher/dsh-presentation-studio`) вычищает `evict()` (`:765`) их URL из ESM `loadCache` и их
   файлы из `require.cache`. Сам `packages/plugin-dsh` остаётся в `kept` (он
   linked-root), поэтому вход и модули плагина остаются в кэше — старый граф
   продолжает работать.
2. **Node 24.22.3 не чистит `relativeResolveCache`.** `evict()` умеет удалять
   только ESM `loadCache` и `Module._cache`; приватный
   `relativeResolveCache` CJS-загрузчика (`internal/modules/cjs/loader:239`,
   быстрый путь `Module._load` `:1329-1341`: `${parent.path}\0${request} →
   filename`; запись — `:1445`) сохраняет старые связки, в т.ч.
   `playwright-core → ./lib/coreBundle`.
3. **Рекомпозиция T3.6 с `?v=` переоценивает граф.** Новый вход тянет
   `@prs/core?...&v=H`, `engine/index.ts?...&v=H`, который снова выполняет
   `import 'playwright'`. ESM-загрузчик Node 24 при импорте CJS
   (`internal/modules/esm/translators:203` `createCJSModuleWrap` →
   `:217`/`:426` `cjsPreparseModuleExports` → `:403`
   `cjsEmplaceModuleCacheEntry`) **предварительно кладёт** `lib/coreBundle.js` в
   `Module._cache` как незагруженный (`kIsCachedByESMLoader = true`, `:413`) —
   он видит `module.exports = require('./lib/coreBundle').inprocess.playwright`
   как re-export. Затем `playwright-core/index.js:17` делает
   `require('./lib/coreBundle')`; быстрый путь `Module._load` (`:1329-1341`) по
   устаревшей записи `relativeResolveCache` находит этот незагруженный модуль и
   возвращает `getExportsForCircularRequire` (`:1087`) — proxy пустых exports с
   предупреждением (`emitCircularRequireWarning`, `:1050`), **не доходя** до
   ESM-ветки `:1383-1394` (`kIsCachedByESMLoader`/`kModuleCircularVisited`).
   Чтение `.inprocess` даёт предупреждение и `undefined`, `.playwright` —
   TypeError. Без `?v=` старый граф оставался в кэше и ошибка не проявлялась до
   рестарта.

Проверено локальной репликой в Electron-node 44.11.5 / Node 24.22.3
(`packages/verify/src/plugin/index.reload.test.ts`, раздел `DSH HMR eviction +
recomposition`): gen1 (реальный вход) → evict профильного замыкания
(`@prs/core`, `@prs/runtime`, `playwright`, `playwright-core`) из ESM и CJS
кэшей → правка TS-маркера → gen2. Негативный контроль — тот же вход без
маркированного блока прогрева — падает ровно с этим сообщением и
предупреждением `inprocess`; с прогревом gen2 загружается (новый `apply`, новый
`?v=`). В Node 26.15.1 баг не воспроизводится (исправлен в CJS-загрузчике) —
поэтому реплика запускается именно бинарником DSH; при отсутствии установленного
DSH Electron тест пропускается.

### Что это значит на практике

- **(dev-режим / `link:`)** `?v=`-схема T3.6/T3.6b воспроизводится в
  Electron-node-реплике без DSH-интерцептора, но в живом DSH не срабатывает:
  кэш резолвера DSH отдаёт для входа старый URL в обход resolve-хука (T8.1,
  см. блок выше). Поэтому после правки кода: `set_plugin`; если не
  подхватилось — перезапуск воркера
  (`scripts/restart-dsh-worker.ps1`, dry-run `-WhatIf`); packaged — переустановка
  + рестарт;
- в базовом профиле DSH `hmr.root: []` (`dsh-base/cordis.patch.yml`): watcher
  файлов не включён, поэтому само по себе изменение файла рекомпозицию не
  запускает — нужен `set_plugin`/изменение патча или манифеста. Это осознанное
  поведение DSH, а не плагина;
- изменения только в `core/src`/`runtime/src` DSH-HMR не сравнивает (вне
  `profileRoots`), но их переоценит `?v=` при рекомпозиции;
- `node_modules` и модули DSH не cache-busting'ятся — их обновление требует
  переустановки/рестарта по обычным правилам DSH;
- клиентский бандл `dist/client.js` живёт отдельным HMR клиента DSH.
- **Живая проверка** в запущенном DSH (после рестарта владельцем) — за
  оркестратором: `set_plugin` → `applied`; `ingest_prepare` → `ok:true`; правка
  маркера в `plugin-dsh/src/host/index.ts` → `set_plugin` → поведение изменилось;
  откат маркера.

## Очистка старого экземпляра

`apply(ctx, rawConfig)` синхронно создаёт `DeckService`, владеет его движком
Chromium (lazy) и регистрирует всё через `ctx.effect` / `ctx.on`:

- `ctx.effect(() => () => service.close(), 'prs: close')` — закрытие движка
  (`service.close()` идемпотентен, закрывает только собственный engine);
- 17 UI-команд (`registerUiCommands`) + команда выборки `prs_selection_set`
  (T2.4) — итого 18 регистраций `ctx.commands`; 7 HTTP-маршрутов, если есть
  `webServer`: exact `GET /presentation-studio/state`, exact
  `POST /presentation-studio/ui` (UI-команды страницы без записи
  `command/run`/`command/done` в журнал сессии DSH) и prefix `fonts`, `decks`,
  `thumbs`, `export`, `history` (`registerRoutes`, константы — `src/host/routes.ts`,
  реэкспорт — `src/host/index.ts`); 18 инструментов; секция промпта
  `presentation-studio`; 2 busy-слушателя (`api-session/status`,
  `agent/disposed`) и при `versioning: true` (по умолчанию) ещё 4 слушателя
  версионирования — у каждой регистрации свой disposer.

При рекомпозиции DSH останавливает старый runtime/fiber: Cordis `_unload()`
вызывает все disposers (и ждёт асинхронные), поэтому `service.close()` закрывает
Chromium и удаляет его временный профиль, а инструменты/команды/маршруты/
слушатели снимаются до создания нового экземпляра. Утечки старого движка или
таймеров нет. Это проверяется в дочернем Node-процессе:
`packages/verify/src/plugin/index.reload.test.ts` — реальный `index.js` в
temp-копии пакета переимпортируется после правки маркерных TS-файлов в
plugin/core/runtime и видит новый код; старый `apply`-инстанс получает dispose
через `ctx.effect`-disposer ровно один раз; отдельный дочерний процесс с
настоящим плагином и `slide_render` показывает, что disposer `prs: close`
закрывает движок (временный каталог `prs-engine-*` исчезает).

## Версионирование деки (T5.1, SPEC §16)

История деки — обычный git-репозиторий в `<deck>/.git`; новых зависимостей
нет, все команды идут через системный `git` CLI (`execFile`, без shell,
`core.quotepath=false`, `core.longpaths=true`, `GIT_TERMINAL_PROMPT=0`,
таймаут 60 с). Публичный контракт для T5.2 — `@madteacher/dsh-presentation-studio/host`:
`DeckService.ensureGit/ensureGitLocked`, `commitSource/commitSourceLocked`,
`commitExternal/commitExternalLocked`, `noteManualEdit`, `noteAgentMutation`,
`recordCommit`, `readonly versioning`, `readonly gitExecutable`,
`registerVersioning`, `VersioningController`, `SlidesWatcher`, `DeckGit`,
`summarizeChangedPaths`, `buildManualMessage/buildExternalMessage/buildAgentMessage`,
константы `MANUAL_AUTOCOMMIT_MS = 60_000`, `EXTERNAL_QUIET_MS = 400`.

**Автокоммиты (сообщения и триггеры).** `deck: created` — `core.createDeck`;
`deck: init` — первое открытие существующей деки без `.git`; `manual: <сводка>` —
через 60 с после последней успешной ручной правки (`prs_slide_patch` /
`prs_slide_source_put`, т.е. код и канва); `agent: <задача>` — в конце хода
агента; `export: html|pdf|html,pdf` — один коммит после успешного экспорта
(ожидающие исходники + `thumbnails/` + `export/`); `external: <файлы>` —
watcher `slides/` (только точные изменённые файлы, без пересборки миниатюр);
`restore: <shortsha> <subject>` — T5.2. Сводка `manual:`/`external:` — метки
слайдов `NN-slug` по номеру, затем прочие пути по алфавиту, ≤ 8 + ` +N`, ≤ 120
символов. Перед `agent:`/`manual:` в фоне (в очереди деки) делается полная
сборка миниатюр; её ошибка не отменяет коммит исходников (`buildError`).
`export:` и `deck: init` дополнительно включают `export/`. `build/`, `deck.json`,
`*.tmp` не коммитятся никогда; `.gitignore` = `build/`, `deck.json`, `*.tmp`
(старые деки дополняются, `.gitattributes` не перезаписывается).

**События DSH (0.4.0-rc.1, проверено `cordis_inspect` 2026-12-28).**
`agent/inbox/claimed` — описание задачи из первого не-selection сообщения хода
(`source.kind !== 'presentation-studio'`), нормализация пробелов, ≤ 72 символов
с `…`, fallback `правки агента`; `agent/turn-stopping` — ранний
fire-and-forget флаш; `api-session/status` — `true` флашит ожидающие
`manual:`-таймеры до правок агента, `false` — конец хода (идемпотентно с
`turn-stopping`); `agent/disposed` — страховка. Атрибуция — `exec.agent.id`
успешного мутирующего инструмента (`deck_create`, `slide_create`,
`slide_patch`, `slide_delete`, `deck_reorder`, `theme_set`, `export_run`).
Все четыре слушателя — через `ctx.effect`; `registerVersioning` включает
контроллер (`Config.versioning` по умолчанию `true`; `false` — без
регистрации, поведение как до T5.1). Служба без `registerVersioning`/`enable()`
не запускает таймеры/watcher/`export:`-коммит; явные `flushManual`,
`flushSession`, `commitSource`, `commitExternal`, `ensureGit` работают всегда.

**Состояние.** `HostStateSnapshot.git`: `{available: boolean|null, error:
string|null, lastCommit: {deckId, sha, shortSha, subject, at}|null,
externalChange: {deckId, files, commit, commitShort, at}|null}`; `revision`
растёт при смене этих полей. `externalChange` — последнее внешнее изменение
любой деки; при недоступном git/ошибке коммита `commit:null` (T5.2 показывает
notice). **Коды:** `E411 GIT_UNAVAILABLE` (нет git/`ENOENT`) → дека
открывается/редактируется, `available=false`; `E412 GIT_FAILED` (сломанный
`.git`, toplevel ≠ корню, ошибка операции/checkout); `E413 REVISION_NOT_FOUND` и
`E414 BRANCH_EXISTS` зарезервированы для T5.2. `createDeck` при отсутствии git
по-прежнему даёт warning, а не ошибку.

**Ограничения.** Watcher следит только за непосредственными файлами `slides/`
(не `deck.yaml`/`theme/`/`assets/`), нерекурсивно; `*.tmp` и dot-файлы
игнорируются. Внешняя правка, попавшая ровно внутрь работы плагина по той же
деке (очередь/`runExclusive`), watcher'ом может быть не замечена — её ловит
штатный поллинг клиента/E409. Меняется только `slides/`; внешние правки
`deck.yaml`/`theme/`/`assets/` попадут в следующий автокоммит. Git for Windows
не запускается с cwd ≥ 260 символов при выключенном `LongPathsEnabled`
(`getcwd`/`chdir`); `core.longpaths=true` покрывает длинные пути файлов внутри
репозитория. Живой DSH в T5.1 не перезапускался: события проверены
`cordis_inspect` и fake-ctx; живая проверка — оркестратор после рестарта.
Тесты слоя — `npm run test:versioning` (`packages/verify/src/versioning/**`,
реальный git на temp-копиях, без skip).

## Зависимости и лицензии

- `dependencies` — ровно 12 npm-пакетов точных версий: `reveal.js@6.0.2`,
  `katex@0.19.2`, `shiki@4.8.2`, `parse5@8.1.1`, `yaml@2.9.1`, `mermaid@13.0.0`,
  `word-extractor@1.0.4`, `unpdf@3.1.0`, `@mozilla/readability@0.6.0`,
  `playwright@1.66.1`, `@fontsource-variable/inter@6.0.0`,
  `@fontsource/jetbrains-mono@6.0.0`. Из них 7 импортируются бандлом
  (`katex`, `parse5`, `playwright`, `shiki`, `unpdf`, `word-extractor`, `yaml`),
  5 находятся через `require.resolve`/`resolvePackageDir` (`mermaid`,
  `reveal.js`, `@mozilla/readability`, оба `@fontsource*`).
- `@prs/core` и `@prs/runtime` — только `devDependencies` (`workspace:*`): они
  входят в `dist/host/index.js` исходниками и в упакованном `dependencies` их
  нет. `esbuild` и 9 пакетов CodeMirror/@lezer — тоже `devDependencies`
  (сборка/клиент). React/ReactDOM, `@codemirror/lint`, любые `@deepseek-ai/*` не
  объявляются. Install-хуков (`postinstall`/`install`/`prepare`/`prepack` и т.п.)
  в пакете нет.
- Лицензия собственного кода — MIT (`LICENSE`, `"license": "MIT"`,
  `"private": true`). Третьи стороны: `THIRD-PARTY-NOTICES.md` — таблица 12
  runtime-зависимостей с ролями, транзитивное prod-замыкание (102 пакета, из
  `pnpm-lock.yaml`/`pnpm -r licenses list --json`), полные тексты лицензий 20
  пакетов, встроенных в `dist/client.js` (все MIT, copyright-строки включены), и
  полный текст лицензии `saxes@5.0.1` (ISC; см. ниже).
  `scripts/third-party-notices.mjs` пересобирает файл офлайн:
  `node packages/plugin-dsh/scripts/third-party-notices.mjs [--check]`.
  Для 101 из 102 пакетов prod-замыкания полный текст — это license-файл
  (`LICENSE`/`LICENCE`/`COPYING`/…) в каталоге установленного пакета в
  `node_modules` (они устанавливаются вместе с пакетом). Единственный пакет без
  такого файла — `saxes@5.0.1` (транзитивная зависимость `word-extractor@1.0.4`,
  ISC): его npm-tarball не содержит `LICENSE`, поэтому полный текст лицензии
  (с copyright-атрибуцией Louis-Dominique Dubeau и участников проекта; в
  апстримном тексте — `Copyright (c) Contributors`) встроен в
  `scripts/embedded-licenses.mjs` и воспроизведён дословно в
  `THIRD-PARTY-NOTICES.md` §2.1. Генератор и `host-bundle.test.ts` падают, если
  у пакета замыкания нет ни license-файла, ни встроенного текста.
  `dist/host/index.js` третьих сторон не содержит. Шрифты Inter/JetBrains Mono
  (OFL-1.1) и KaTeX (MIT) распространяются файлами в экспорте деки из своих
  npm-пакетов.

## Обновление, откат и апгрейд DSH (кратко)

> Полный runbook сборки, установки, обновления и отката —
> [`docs/INSTALL.md`](../../docs/INSTALL.md); полный чеклист апгрейда DSH
> (baseline, поверхности, «до/после», `engines.dsh`, откат) —
> [`docs/UPGRADE-DSH.md`](../../docs/UPGRADE-DSH.md). Оба документа лежат в
> репозитории и в tarball не входят.

- **Обновление плагина из checkout:** `pnpm install --frozen-lockfile` →
  `pnpm run clean && pnpm run build` → `pnpm run verify` → `pnpm run pack:plugin`
  → `remove_bundle @madteacher/dsh-presentation-studio` → `install_bundle <новый tarball>` →
  рекомпозиция (при нестабильном HMR — рестарт DSH). Tarball из `build/pack`
  при этом не удаляйте: на него ссылается профиль.
- **Откат:** `remove_bundle @madteacher/dsh-presentation-studio` → `install_bundle <предыдущий
  tarball>` или `<abs>/packages/plugin-dsh` (возврат к dev-link); при
  необходимости — рестарт DSH. Деки, экспорт и git-история дек при этом не
  меняются. Снимок профиля (`package.json`, `pnpm-lock.yaml`,
  `pnpm-workspace.yaml`, `cordis.patch.yml`, `cordis.yml`) до установки —
  страховка для ручного восстановления.
- **Апгрейд DSH:** `engines.dsh` — `^0.4.0-rc.1`; выход за диапазон не
  обходится исключением, а требует отдельной проверки поверхностей плагина,
  поднятия `engines.dsh` и пересборки/переустановки. После апгрейда: сверить
  `docs/upgrade-guide/README.md` целевой установки, пересобрать/переустановить
  плагин, прогнать `pnpm run verify` и живую проверку GUI, при поломке —
  откатить tarball/DSH. Полный чеклист — [`docs/UPGRADE-DSH.md`](../../docs/UPGRADE-DSH.md);
  при нестабильном HMR — перезапуск DSH Desktop (в профиле `desktop` плановой
  задачи web-воркера нет). В `0.4.0-rc.1` клиентский `inject` использует ключи
  ассоциированных сервисов Cordis с `:` — `remote:commands` и
  `uiSession:sessionStatus` (обращение к свойствам остаётся
  `ctx.remote.commands` / `ctx.uiSession.sessionStatus`).
- **Смена Chromium:** обновление `playwright` меняет ревизию Chromium —
  повторите `node "<профиль>/node_modules/@madteacher/dsh-presentation-studio/scripts/setup-browser.mjs"`
  (идемпотентный no-op, если ревизия уже в кэше).

## Ограничения

- Только локальный однопользовательский сценарий: деки — папки на диске в
  `decksRoot`; облачной синхронизации/совместной работы нет. HTTP-маршруты
  плагина доступны в профиле DSH (аутентификация — штатная для DSH).
- Слайды — HTML 1920×1080 (16:9), тема `default`, каталог раскладок; экспорт —
  только HTML+PDF (без PPTX); PDF-ingest без OCR (сканы без текстового слоя не
  читаются); URL-ingest блокирует локальные/приватные адреса.
- История и варианты требуют `git` CLI в PATH; без него дека открывается,
  редактируется и экспортируется, но история/варианты показывают недоступность
  git, автокоммиты не выполняются. Watcher следит только за `slides/`.
- Рендер/линт/PDF/Mermaid/Readability/URL-ingest требуют установленного
  Playwright Chromium (см. «Chromium»); системный браузер не используется.
- `private: true` и `"license": "MIT"`: пакет не публикуется в npm; исходники
  доступны на GitHub, готовый tarball прикрепляется к GitHub Releases.

## Проверки

```powershell
node --check packages/plugin-dsh/index.js
node --check packages/plugin-dsh/dist/host/index.js
pnpm exec vitest run --project verify packages/verify/src/plugin/host-bundle.test.ts
pnpm exec vitest run --project verify packages/verify/src/plugin/plugin-build.test.ts
pnpm exec vitest run --project verify packages/verify/src/plugin/index.hooks.test.ts `
  packages/verify/src/plugin/index.reload.test.ts packages/verify/src/smoke.test.ts
pnpm run build:host          # dist/host/index.js + 20 ассетов (не в git)
pnpm run build:client        # dist/client.js (не в git)
pnpm run setup:browser       # Chromium для host-bundle (slide_render/export_run) и живых проверок
pnpm run test:plugin-build   # plugin-build.test.ts + host-bundle.test.ts
```

`host-bundle.test.ts` (T7.1) — сборка хоста: детерминизм, идемпотентность
(mtime не меняется), две параллельные сборки, `node --check`, разбор импортов
(7 импортируемых + 5 asset-only = 12 `dependencies`), байт-в-байт ассеты, состав
`dist/host`, негатив «нет бандла и нет исходников → понятная ошибка», а также
настоящий tarball → `pnpm add` в изолированный consumer с hoisted-линкером →
`import('@madteacher/dsh-presentation-studio')` packaged-веткой → `apply(fakeCtx)` → 18
инструментов/17 UI-команд + `prs_selection_set`/1 секция промпта → `lint_run`,
`export_run {targets:['html']}` (generator `@prs/core 0.1.0`, `checks.ok`) и
`slide_render` (PNG 768×432) на temp-копии `fixtures/decks/basic`. Секция под
Electron-node DSH (`DSH_NODE_EXECUTABLE`) выполняется, когда он доступен.
Проверка лицензий (T7.2 F1): каждый пакет 102-пакетного prod-замыкания имеет
либо license-файл в каталоге установленного пакета, либо встроенный полный
текст (`scripts/embedded-licenses.mjs` → `THIRD-PARTY-NOTICES.md` §2.1; сейчас
это только `saxes@5.0.1`).

`index.hooks.test.ts` — изоляция dev-хуков (чужой плагин не переключается на
`.ts`, `@prs/core` для него не алиасится, сам плагин грузится).
`index.reload.test.ts` — перезагрузка графа в dev-режиме (fixture gen1→gen2 в
Node), dispose реального плагина с Chromium и реплика DSH eviction в
Electron-node 24.22.3 (негативный контроль без прогрева падает с `TypeError …
reading 'playwright'` и предупреждением `inprocess`; с прогревом gen2
загружается; при отсутствии DSH Electron раздел пропускается).
`spikes/hmr-reload/replicate.mjs` (T8.1, вне `verify`) — офлайн-реплика
HMR-реконсиляции с реальными namespace/кэшами: варианты `a`/`a-live`/`b`/
`b-cold`/`b-live`/`c`, лог `spikes/hmr-reload/replicate.log` (копия — `docs/spikes/T3.6c-replicate.txt`); показывает
`a` = reload, `a-live` (DSH resolver cache) = no reload, `b` = reload в
steady-state, `b-cold` = статический вход не стартует.
`smoke.test.ts` импортирует `@madteacher/dsh-presentation-studio` через package exports и проверяет
`PACKAGE_NAME`.

## Живая проверка (`live-shots`)

`packages/verify/scripts/live-shots.mjs` (корневой скрипт `pnpm run live:shots`) —
переносимая проверка установленного бандла в живом DSH: Plugins GUI
(заголовок/описание/иконка/DETAIL), страница «Презентации», канва, правка в
канве с нативным `Ctrl+Z` и `Escape` без изменения файла, вкладки «Код» и
«История», экспорт HTML+PDF из UI. В `verify` не входит: нужен запущенный DSH.

- **Когда:** после установки/обновления плагина, после апгрейда DSH, перед
  релизом/приёмкой.
- **Что нужно:** запущенный DSH (профиль `web`) и свежий `login-url.txt`
  (`%USERPROFILE%\.dsh\remote\interactive\login-url.txt`), установленный
  Playwright Chromium (см. «Chromium»), `git` в PATH (для истории), свободная
  машина — не запускать параллельно с `verify`/другими браузерными слоями.
- **Команды:**

  ```powershell
  pnpm run live:shots -- --help
  pnpm run live:shots -- --out docs/reports/img/stage-7/live --locale ru-RU
  pnpm run live:shots -- --out docs/reports/img/stage-7/live --plugins-only --locale en-US
  ```

  Скриншоты и `report-<locale>.json` пишутся в `--out`. `--decks-root` должен
  совпадать с фактическим `decksRoot` работающего DSH (по умолчанию
  `~/Documents/decks`). Остальные опции (`--login-url-file`, `--url`,
  `--fixture`, `--keep`, `--no-export`, `--headed`) — в `--help`.
- **Безопасность:** существующие деки не редактируются и не удаляются; фикстура
  копируется во временную деку `prs-live-<YYYYMMDD-HHmmss>/` в `decksRoot` и
  удаляется в `finally` (кроме `--keep`). Временная дека при открытии становится
  git-репозиторием (`deck: init`). Подробнее — [`docs/INSTALL.md`](../../docs/INSTALL.md).
