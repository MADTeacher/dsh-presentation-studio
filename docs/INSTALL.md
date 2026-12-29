# Установка, обновление и откат `@madteacher/dsh-presentation-studio` в DSH

Runbook для разработчика/обслуживающего: как собрать и упаковать бандл
Presentation Studio `0.1.0`, поставить его в профиль DSH `web` из tarball,
проверить и откатить. Пользовательская инструкция для владельца (чистый профиль,
без команд разработчика) — `docs/USER.md` (T7.3); чеклист апгрейда DSH —
[`UPGRADE-DSH.md`](UPGRADE-DSH.md); устройство пакета, режимы входа и
технические детали — [`packages/plugin-dsh/README.md`](../packages/plugin-dsh/README.md).

Команды — PowerShell из корня репозитория (`<repo>`); `npx` в этом окружении
сломан, используйте `pnpm exec` / `pnpm run`. Значения приведены для Windows;
на POSIX пути аналогичны (не проверялось).

> **Актуально на 2026-12-28 (DSH `0.4.0-rc.1`):** на машине разработки
> используется Desktop-профиль `desktop`
> (`%USERPROFILE%\.dsh\profiles\desktop`), плагин установлен из
> `build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz`. Runbook ниже в основном сохраняет
> прежние команды для web-профиля `web` (DSH `0.3.0-rc.4`): для профиля
> `desktop` заменяйте в путях `web` на `desktop`, а перезапуск выполняйте
> полным закрытием и повторным запуском DSH Desktop (плановой задачи
> web-воркера «DeepSeek Harness Web Interactive» в этом профиле нет).

## 1. Что понадобится

- **Node.js ≥ 26 и pnpm 12.31** (корневой `package.json`: `engines.node >=26`,
  `packageManager: pnpm@12.31.0`) — для сборки, тестов и `pack:plugin`.
- **Доступный npm-registry на время установки tarball:** `install_bundle <tarball>`
  выполняет `pnpm add` в профиле и тянет 12 runtime-зависимостей плагина и их
  транзитивное замыкание из registry. Preflight:
  `pnpm view katex@0.19.2 version` (или `pnpm ping`). Без registry установку не
  начинать — link-установка остаётся рабочей.
- **Запущенный DSH `0.4.0-rc.1`** (Desktop, Electron 44.11.5 / Node 24.22.3) с
  профилем `desktop` (актуально; `%USERPROFILE%\.dsh\profiles\desktop`, GUI —
  `http://127.0.0.1:64609`, порт может меняться). Историческая схема
  web-воркера: профиль `web`, плановая задача Windows «DeepSeek Harness Web
  Interactive», GUI `http://<LAN-IP>:3081/`, свежий логин-URL с токеном —
  `%USERPROFILE%\.dsh\remote\interactive\login-url.txt` (обновляется при
  рестарте воркера).
- **`git` CLI в PATH** — история и варианты дек.
- **Права на изменение профиля DSH:** действия `plugin_manager`, меняющие
  профиль, выполняет оркестратор/владелец (или в GUI: **Plugins → Add plugin**).
  Субагентские сессии профиль не меняют.
- **Место на диске:** Chromium Playwright ~1 ГБ (один раз, общий кэш
  `%LOCALAPPDATA%\ms-playwright`), tarball ~1,1–1,2 МБ, зависимости плагина в
  `node_modules` профиля.

## 2. Сборка и упаковка

```powershell
cd <repo>
pnpm install --frozen-lockfile
pnpm run setup:browser        # Chromium для verify (host-bundle: slide_render/export_run) и живых проверок; идемпотентно
pnpm run clean
pnpm run build:plugin         # dist/client.js + dist/host/index.js + 20 ассетов; печатает сводку с sha256 хоста
pnpm run verify               # полный прогон; до установки в профиль должен быть зелёным
pnpm run pack:plugin          # build:plugin → pnpm pack → build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz + проверка состава
Get-FileHash build\pack\madteacher-dsh-presentation-studio-0.1.0.tgz -Algorithm SHA256
```

- `pnpm run setup:browser` нужен **до** `verify` на машине без Chromium:
  `verify` включает `test:plugin-build` → `host-bundle.test.ts`, который реально
  запускает `slide_render`/`export_run` в Chromium (и изолированный
  tarball-smoke). Сам `verify` браузер не скачивает; на машине с общим кэшем
  `chromium-1260` это идемпотентный no-op.
- `packages/plugin-dsh/dist/client.js` (gzip < 300 КиБ), `dist/host/index.js`
  (~735 КБ) и 20 ассетов в `dist/host/` (всего 21 файл) — gitignored;
  `pnpm run clean` удаляет только `packages/plugin-dsh/dist` и `.tsbuild` и
  **не трогает** `build/pack`.
- `build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz` — gitignored; `pack:plugin` сам
  пересобирает обе половины, пакует и сверяет tarball с `package.json.files` и
  упакованный manifest (0.1.0, 12 точных `dependencies` без `@prs/*`/`workspace:`).
  `pnpm --dir packages/plugin-dsh pack --dry-run --json` — состав без записи.
- **Контрольная точка T7.2 (ветка `task/T7.2-install`, до мержа T5.5):**
  `pack:plugin: build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz 1165693 байт, files: 97,
  sha256: 8eca82c6f4a6b7d94e24428becade8f10a785a25fae1ce238d7a097284805c0c`
  (97 = 96 файлов T7.1 + `scripts/embedded-licenses.mjs`). Любая пересборка
  после правок исходников меняет sha256/размер — фиксируйте фактический вывод
  `pack:plugin` и `Get-FileHash` в отчёте; не хардкодьте это значение в
  инструкциях для владельца.
- `--frozen-lockfile` обязателен: lock должен быть консистентен; новых
  зависимостей/лицензий установка не добавляет.

## 3. Снимок профиля и предусловия установки

До любых изменений профиля (выполняет оркестратор):

```powershell
$repo    = '<repo>'
$profile = "$env:USERPROFILE\.dsh\profiles\web"
$stamp   = Get-Date -Format 'yyyyMMdd-HHmmss'
$snap    = Join-Path $repo "build\rollback\web-profile-$stamp"
New-Item -ItemType Directory -Force -Path $snap | Out-Null
Copy-Item "$profile\cordis.yml", "$profile\cordis.patch.yml", "$profile\package.json", `
          "$profile\pnpm-lock.yaml", "$profile\pnpm-workspace.yaml" -Destination $snap
Get-ChildItem $snap | Select-Object Name, Length
```

`build/rollback/` gitignored. Дополнительно зафиксировать:

- версию DSH: `cordis_inspect { platform: "host", provider: "Runtime", method: "getVersion" }`
  (на 2026-12-28 — `0.4.0-rc.1`) или `& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" --version`;
- версию плагина (`0.1.0`) и **sha256 + путь tarball**, который ставится;
- список плагинов профиля: `plugin_manager { action: "list_bundles" }` /
  `list_plugins` (read-only) и `dsh.profile.bundles` в `package.json` профиля
  (до T7.2: `@madteacher/dsh-presentation-studio` = `link:C:/.../packages/plugin-dsh`);
- точку сравнения: зелёный `pnpm run verify` и зелёный `pnpm run live:shots`
  (см. §6) на текущем рабочем состоянии; сохранить отчёт/скриншоты;
- **предыдущий tarball** (если уже ставили) — для отката; текущий tarball из
  `build/pack/` не удалять, пока профиль на него ссылается.

Preflight registry: `pnpm view katex@0.19.2 version` (должен вернуть `0.19.2`).
Если registry недоступен — установку не начинать, зафиксировать внешнюю причину.

## 4. Установка tarball в профиль `web` (замена link)

Штатный релизный путь — tarball (packaged-режим: `index.js` → `dist/host/index.js`,
зависимости из `node_modules` профиля). Текущая link-установка заменяется:

1. **Удалить link-бандл** (только оркестратор, через `plugin_manager`):

   ```json
   { "action": "remove_bundle", "target": "@madteacher/dsh-presentation-studio" }
   ```

   Проверить результат: `application: "applied"`; при ошибке — разобраться, не
   продолжать вслепую.

2. **Установить tarball** (абсолютный путь к `.tgz`):

   ```json
   { "action": "install_bundle", "target": "<repo>\\build\\pack\\madteacher-dsh-presentation-studio-0.1.0.tgz" }
   ```

   Ожидания: `application: "applied"`, `warnings: []`,
   `packageResult.exitCode === 0`. Менеджер выполнит `pnpm add <tarball>` в
   профиле: пакет и его 12 runtime-зависимостей встанут в `node_modules`
   профиля (hoisted-линкер), бандл будет добавлен в `dsh.profile.bundles` и
   активирован. `pendingBuilds` не ожидаются (у `playwright` нет install-скриптов,
   `esbuild` в prod-дерево не входит; `allowBuilds` профиля не трогать).
   `engines.dsh` проверяется после установки; при несовместимости/провале DSH
   сам восстанавливает `package.json`/`pnpm-lock.yaml`.

   Если вернулся `already-installed` — значит, `remove_bundle` не отработал или
   профиль не очищен: разобраться, не повторять слепо. `restart-required` /
   `failed` / `incompatible-version` — см. §7.

3. **Проверить состояние профиля** (после `applied`):

   ```powershell
   $profile = "$env:USERPROFILE\.dsh\profiles\web"
   $pkg = Get-Content "$profile\package.json" -Raw | ConvertFrom-Json
   $pkg.dependencies.'@madteacher/dsh-presentation-studio'          # ожидается file:...\madteacher-dsh-presentation-studio-0.1.0.tgz, НЕ link:
   $pkg.dsh.profile.bundles                     # содержит @madteacher/dsh-presentation-studio
   Get-Item "$profile\node_modules\@madteacher\dsh-presentation-studio" | Select-Object Name, LinkType, Target
   # LinkType пуст / не Junction => реальный каталог, а не ссылка на checkout
   Test-Path "$profile\node_modules\@madteacher\dsh-presentation-studio\dist\host\index.js"
   Test-Path "$profile\node_modules\@madteacher\dsh-presentation-studio\dist\client.js"
   foreach ($d in 'playwright','katex','mermaid','reveal.js','shiki','@mozilla/readability','parse5','yaml','unpdf','word-extractor','@fontsource-variable/inter','@fontsource/jetbrains-mono') {
     "$d : " + (Test-Path "$profile\node_modules\$d")
   }
   ```

   Ожидается: зависимость — `file:` на tarball; `node_modules\@madteacher\dsh-presentation-studio` —
   реальный каталог (не junction); `dist/host/index.js` и `dist/client.js` на
   месте; все 12 зависимостей (и `playwright`) установлены.

4. **Альтернатива для чистой установки без замены link:** сразу
   `install_bundle <abs tarball>` (в GUI — **Plugins → Add plugin** с полным
   путём к `.tgz`). Для возврата к разработке через checkout:
   `remove_bundle @madteacher/dsh-presentation-studio` → `install_bundle <abs>\packages\plugin-dsh`
   (link; зависимости берутся из `node_modules` checkout).

## 5. Chromium для профиля (один раз)

`playwright` приходит как зависимость пакета, но браузер pnpm не скачивает
(install-скриптов у `playwright` нет, `postinstall` у плагина нет). После
установки tarball один раз выполните:

```powershell
node "$env:USERPROFILE\.dsh\profiles\web\node_modules\@madteacher\dsh-presentation-studio\scripts\setup-browser.mjs"
```

Ожидаемый вывод на машине с общим кэшем:

```text
Chromium: C:\Users\<имя>\AppData\Local\ms-playwright\chromium-1260\chrome-win64\chrome.exe
exists: true
Chromium уже установлен — установка не требуется (no-op).
```

На чистой машине скрипт запускает `playwright install chromium` и скачивает
~1 ГБ (сеть, без прав администратора); повторный запуск идемпотентен. Скрипт
использует только `process.execPath` и `node_modules` пакета, работает под
обычным Node и под встроенным Electron-node DSH Desktop. Альтернативы:
`pnpm --dir "$env:USERPROFILE\.dsh\profiles\web" exec playwright install chromium`;
если `node` нет в PATH — тот же скрипт под Electron-node:

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\DeepSeek Harness.exe" `
  "$env:USERPROFILE\.dsh\profiles\web\node_modules\@madteacher\dsh-presentation-studio\scripts\setup-browser.mjs"
```

Системные Edge/Chrome и Electron DSH движок не использует: только Playwright
Chromium закреплённой ревизии (`chromium-1260` для `playwright@1.66.1`).
Обновление `playwright` меняет ревизию — повторите `setup-browser.mjs`.

## 6. Проверка после установки

Порядок — от «строка активна» к живой странице; всё делает оркестратор (read-only
вызовы — можно из сессии).

1. **Плагин активен.** `plugin_manager { action: "list_plugins" }` /
   `list_bundles` (read-only): `@madteacher/dsh-presentation-studio` `version 0.1.0`, строка/бандл
   активны, `meta` без `error` (заголовок «Presentation Studio», описание,
   иконка — data URL, `detail` доступен). `cordis_inspect`:
   - Host-строка плагина активна, инструменты доступны;
   - клиентские слоты `main` (key `presentations`) и `sidebar.panellist`
     (id `presentations`) — active.
   Если строка `failed`/`restart-required` — см. §7 (логи, рестарт воркера).
2. **Страница «Презентации».** Открыть GUI по свежему `login-url.txt` →
   сайдбар **«Презентации»** → список дек → открыть деку → канва/миниатюры;
   вкладки «Код» (CodeMirror) и «История». Ошибок загрузки/`pageerror` быть не
   должно; `canvasError` пуст.
3. **Инструменты в живой сессии:** `deck_list` → `ok:true`;
   `ingest_prepare` (например, `source: { kind: "text", text: "# Заголовок\n\nТекст" }`)
   → `ok:true`; `slide_render`/`export_run` на деке → `ok:true`.
4. **Живая проверка `live-shots`** (скрипт `packages/verify/scripts/live-shots.mjs`,
   корневой скрипт `pnpm run live:shots`; в `verify` не входит — нужен
   запущенный DSH и свежий логин-URL):

   ```powershell
   pnpm run live:shots -- --out docs/reports/img/stage-7/live --locale ru-RU
   pnpm run live:shots -- --out docs/reports/img/stage-7/live --plugins-only --locale en-US
   ```

   Скрипт копирует фикстуру во временную деку `prs-live-<YYYYMMDD-HHmmss>/` в
   `decksRoot`, проверяет Plugins GUI (заголовок/описание/иконка/DETAIL),
   страницу, канву, правку с `Ctrl+Z`/`Escape` без изменения файла, вкладки
   «Код»/«История», экспорт HTML+PDF из UI, затем удаляет temp-деку; чужие деки
   не трогает. Итог — `report-<locale>.json` и скриншоты в `--out`; код выхода 0
   только при `ok:true`. Прогон занимает 1–3 минуты; не запускать параллельно с
   `verify`/другими браузерными слоями. `--decks-root` должен совпадать с
   фактическим `decksRoot` DSH (по умолчанию `~/Documents/decks`). Опции —
   `pnpm run live:shots -- --help`; подробнее — раздел «Живая проверка» в
   [`packages/plugin-dsh/README.md`](../packages/plugin-dsh/README.md).
5. **Визуальный контроль:** просмотреть скриншоты (`plugins-*.png`,
   `plugin-detail-*.png`, `presentations-list.png`, `01-deck-slides.png`,
   `03-editing.png`, `06-code-tab.png`, `07-history-tab.png`,
   `export-done.png`): иконка/заголовок/описание/DETAIL, канва, правка, код,
   история, экспорт. EN-отображение в GUI зависит от языка DSH; если GUI не
   переключился — зафиксировать «EN в GUI не проверено», локали проверены
   статически тестами.
6. **Экспорт:** `live-shots` проверяет создание `export/<slug>/<slug>.html` и
   `<slug>.pdf` из UI; PDF — по странице на слайд. При необходимости —
   `--no-export` для быстрого прогона без экспорта.
7. **Чистый профиль/другая машина** — зона владельца (`docs/USER.md`, T7.3,
   ворота 7); на машине разработки проверяется только профиль `web`.

Результаты (вывод `plugin_manager`, `cordis_inspect`, `report-*.json`, список
скриншотов, sha256 tarball) — в `docs/reports/stage-7.md` (пишет оркестратор).

## 7. Обновление, откат и диагностика

### 7.1. Обновление плагина

Packaged-версия — артефакт сборки; сама по себе она не обновляется. Штатный
цикл: `pnpm install --frozen-lockfile` → `pnpm run clean && pnpm run build` →
`pnpm run verify` → `pnpm run pack:plugin` (новый tarball + sha256) →
`remove_bundle @madteacher/dsh-presentation-studio` → `install_bundle <новый tarball>`.
Повторный `install_bundle` того же tarball под HMR даёт `already-installed` —
это не обновление. **Tarball из `build/pack/`, на который ссылается профиль, не
удалять и не перемещать** (в `package.json` профиля — `file:` на абсолютный
путь); для отката сохраните предыдущий tarball. После обновления — проверки §6;
при нестабильном HMR — рестарт воркера (§7.4). Старый tarball/новый — меняются
только файлы пакета; деки, экспорт и git-история дек не затрагиваются.

### 7.2. Откат плагина

1. **Если `install_bundle` упал до активации:** DSH восстанавливает
   `package.json`/`pnpm-lock.yaml`. Проверить, что профиль не остался без
   бандла (`list_bundles`; `package.json` профиля; `node_modules\@madteacher\dsh-presentation-studio`).
   Повторить `install_bundle` или вернуть link:
   `install_bundle <repo>\packages\plugin-dsh`. Скачанные файлы в
   `node_modules`/store могли остаться — не критично.
2. **Если установка прошла, но страница/инструменты не работают:** сначала
   диагностика (логи, `cordis_inspect`, `list_bundles`/`list_plugins`), затем
   рестарт воркера (§7.4) и повторная проверка. Если и после рестарта плохо:
   `remove_bundle @madteacher/dsh-presentation-studio` → `install_bundle <предыдущий tarball>` или
   `install_bundle <repo>\packages\plugin-dsh` (возврат к dev-link, известному
   рабочему состоянию) → при необходимости рестарт воркера → проверка страницы.
3. **Ручное восстановление профиля из снимка** (крайний случай, когда
   `package.json`/lock повреждены): остановить воркер (§7.4), скопировать файлы
   из `build\rollback\web-profile-<ts>\` обратно в
   `%USERPROFILE%\.dsh\profiles\web\`, запустить воркер, проверить
   `node_modules\@madteacher\dsh-presentation-studio`/`list_bundles`; при необходимости —
   `pnpm install --frozen-lockfile` в профиле не запускать вручную: операции
   профиля — только через `plugin_manager`. Если профиль не поднимается —
   см. откат DSH в [`UPGRADE-DSH.md`](UPGRADE-DSH.md).
4. Всё, что откатывали, записать в отчёт: шаги, вывод `plugin_manager`, логи,
   результат проверки страницы.

### 7.3. Где смотреть логи

- `%USERPROFILE%\.dsh\remote\interactive\dsh-web.log` — лог воркера `web`
  (перезаписывается при рестарте; ошибки загрузки/импорта плагина, данные о
  запуске);
- `%USERPROFILE%\.dsh\profiles\web\.plugin-manager\logs\operation-*\pnpm.log` —
  логи операций `plugin_manager` (`remove_bundle`/`install_bundle`, `pnpm add`);
- `cordis_inspect` (строка плагина, слоты, инструменты) и
  `plugin_manager list_bundles`/`list_plugins` (read-only);
- `report-<locale>.json` и скриншоты `live-shots` — в `--out`.

### 7.4. Рестарт воркера DSH (HMR-нестабильность, смена link/tarball)

Воркер `web` запущен плановой задачей Windows **«DeepSeek Harness Web
Interactive»** (`\DeepSeek Harness Web Interactive`): задача выполняет
`%USERPROFILE%\.dsh\remote\start-dsh-web-interactive.ps1`, который в цикле
запускает `dsh --profile web --no-open --host <LAN-IP> --port 3081` и пишет
логин-URL в `%USERPROFILE%\.dsh\remote\interactive\login-url.txt`.

Перезапуск — из **отдельного** PowerShell (не изнутри останавливаемой сессии).
Предпочтительно — скриптом репозитория (T8.1; находит воркер по командной строке
`dsh-desktop-host` + `--profile web`, без pid-констант, пишет журнал
`%USERPROFILE%\.dsh\remote\restart-dsh-worker.log`):

```powershell
powershell -File scripts\restart-dsh-worker.ps1 -WhatIf   # только план, ничего не делает
powershell -File scripts\restart-dsh-worker.ps1           # рестарт (~1 мин)
```

Из сессии DSH оркестратор заранее регистрирует одноразовую плановую задачу,
которая выполняет те же шаги через ~45 с. Вручную — эквивалент:

```powershell
$task = 'DeepSeek Harness Web Interactive'
Stop-ScheduledTask -TaskName $task
Start-Sleep -Seconds 30
# Stop-ScheduledTask останавливает supervisor, но дочерний dsh может остаться жив:
Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" |
  Where-Object { $_.CommandLine -match 'dsh' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 5
Start-ScheduledTask -TaskName $task
Start-Sleep -Seconds 15
Get-ScheduledTask -TaskName $task | Select-Object TaskName, State
Get-Content "$env:USERPROFILE\.dsh\remote\interactive\login-url.txt"
```

После рестарта: `State = Running`, логин-URL в `login-url.txt` новый (старая
вкладка/URL с прежним токеном недействительны), в `dsh-web.log` — строка
`Launching interactive DSH web...`/`listening ...`. Время старта и PID
воркера — `Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'"`.
Рестарт не удаляет профили, деки, историю и `build/pack`.

#### 7.4.1. Почему правки dev-линка не подхватываются (T3.6c, корневая причина — T8.1)

`dsh-app-boot/src/profile-resolution/resolver.ts` кэширует **первый** ESM-резолв
`@madteacher/dsh-presentation-studio` (на boot — раньше, чем наш `index.js` регистрирует sync
resolve-hooks), а `dsh-hmr` строит граф замены только по **статическим**
импортам; наш entry импортирует `./src/index.ts?v=…` динамически, поэтому entry
не эвиктится. При рекомпозиции HMR останавливает fiber и вычищает изменённые
модули, но Loader снова импортирует тот же URL entry из Node-кэша → поднимается
**старый** `apply`. Plugin-only фикса нет (статический реэкспорт ломает холодный
старт: хуки не успевают зарегистрироваться до резолва статического графа).
Подробности, лог реплики и текст issue для DSH — `docs/tasks/T8.1.md`,
`docs/spikes/T3.6c-dsh-hmr-issue.md`, `docs/spikes/T3.6c-replicate.txt`.

Dev-воркфлоу: правка кода → `plugin_manager set_plugin include:presentation-studio
enabled:true` → если поведение не изменилось → `scripts/restart-dsh-worker.ps1`.

### 7.5. Известные ограничения

- **Горячая перезагрузка link-установки не работает.** По итогам живой проверки
  T7.2 после смены кода или способа установки (link ↔ tarball,
  `remove_bundle` → `install_bundle`, `set_plugin`) старый граф модулей остаётся
  в процессе воркера. Штатный путь — рестарт воркера (§7.4); механизм
  dev-режима T3.6/T3.6b в `packages/plugin-dsh/README.md` описывает
  историческую попытку обойти это и не заменяет рестарт в живом воркере.
- **Packaged-версия обновляется только переустановкой** (`build:plugin` →
  `pack:plugin` → `remove_bundle` → `install_bundle`): правки исходников
  checkout не влияют на установленный из tarball пакет; `?v=`-перезагрузка и
  прогрев CJS в packaged-режиме не выполняются.
- **Tarball по `file:`-пути:** профиль ссылается на конкретный абсолютный файл
  `.tgz`; не удаляйте и не перемещайте его, пока профиль на него ссылается.
  Для чистой машины/другой установки tarball передаётся файлом и кладётся в
  постоянное место до `install_bundle` (см. `docs/USER.md`).
- **Сеть:** `install_bundle` тянет зависимости из registry; Chromium (~1 ГБ,
  один раз) — из сети Playwright; офлайн-установка не предусмотрена.
- **EN-отображение в GUI** зависит от языка DSH; если GUI не переключился на
  английский, EN-локаль и DETAIL проверяются статически тестами T7.1, а в
  отчёте фиксируется «EN в GUI не проверено».
- **Платформа:** проверялось только на Windows (профиль `web`); macOS/Linux не
  проверялись. Тёмная тема DSH, popup заметок и чистая машина — на приёмке
  владельца (`docs/USER.md`, `docs/REVIEW.md` §8).
- **Удаление плагина:** `remove_bundle @madteacher/dsh-presentation-studio` (или Plugins → Remove);
  деки в `~/Documents/decks` остаются, история/экспорт в них сохраняются.
  Chromium в общем кэше `%LOCALAPPDATA%\ms-playwright` не удаляется.

## 8. Быстрая шпаргалка

| Шаг | Команда/вызов |
|---|---|
| Сборка | `pnpm install --frozen-lockfile` → `pnpm run clean` → `pnpm run build:plugin` |
| Chromium (checkout) | `pnpm run setup:browser` (до `verify`) |
| Проверка | `pnpm run verify` (зелёный до установки) |
| Упаковка | `pnpm run pack:plugin` → `build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz`; `Get-FileHash ... -Algorithm SHA256` |
| Снимок профиля | `profiles/web/{cordis.yml,cordis.patch.yml,package.json,pnpm-lock.yaml,pnpm-workspace.yaml}` → `build/rollback/web-profile-<ts>/` |
| Установка | `plugin_manager remove_bundle @madteacher/dsh-presentation-studio` → `install_bundle <abs tarball>`; ждать `applied`, `warnings: []` |
| Chromium (профиль) | `node "$env:USERPROFILE\.dsh\profiles\web\node_modules\@madteacher\dsh-presentation-studio\scripts\setup-browser.mjs"` |
| Живая проверка | `pnpm run live:shots -- --out docs/reports/img/stage-7/live --locale ru-RU`; `--plugins-only --locale en-US` |
| Откат | `remove_bundle` → `install_bundle <предыдущий tarball>` или `<repo>\packages\plugin-dsh` → при необходимости рестарт воркера |
| Рестарт воркера | плановая задача «DeepSeek Harness Web Interactive»: `Stop-ScheduledTask` → (при необходимости `Stop-Process` оставшегося `dsh`) → `Start-ScheduledTask` (§7.4) |

Связанные документы: [`UPGRADE-DSH.md`](UPGRADE-DSH.md) — чеклист апгрейда DSH;
[`packages/plugin-dsh/README.md`](../packages/plugin-dsh/README.md) — установка,
режимы входа, сборка, лицензии, ограничения; `docs/USER.md` (T7.3) — инструкция
владельцу; `docs/REVIEW.md` §8 — приёмка этапа 7.
# Замечание о замене link → tarball в работающем DSH (проверено 2026-12-27)

**Правило обновления packaged-плагина: `remove_bundle` → `install_bundle <tgz>` → рестарт воркера DSH — всегда.**
Два живых наблюдения: (1) смена пути установки → `failed to import: ENOENT …\index.js` (Loader держит URL входа);
(2) переустановка того же пути с **изменёнными модулями** → `failed to import: TypeError: Cannot read properties of
undefined (reading 'playwright')` — повторный импорт в живом процессе не очищает CJS-кэш (природа T3.6). Единственный
случай, когда рестарт не понадобился, — переустановка с совпадающим составом модулей (T7.2b). Не полагайтесь на него.

**Опасно: `remove_bundle` для link-установки удаляет файлы цели линка.** В DSH 0.3.0-rc.4 / pnpm 11.28.5
`remove_bundle @madteacher/dsh-presentation-studio` при `source: link:<checkout>\packages\plugin-dsh` прошёл сквозь junction и стёр
78 файлов в самом checkout (`packages/plugin-dsh/**`, включая `index.js`, `src/`, `README.md`). Перед удалением
link-бандла: закоммитьте/запушьте checkout и убедитесь `git status` чист; после — `git checkout -- packages/plugin-dsh`
(или `git restore`), пересоберите `pnpm run build:plugin`. Для разработческой установки лучше не удалять link через
`remove_bundle`, а ставить tarball **поверх** после рестарта воркера, либо держать два профиля (dev-link и packaged).

При `remove_bundle` → `install_bundle <tgz>` в **работающем** воркере активация падает с
`failed to import: ENOENT …\<checkout>\packages\plugin-dsh\index.js`: Loader DSH держит URL входа по старому
разрешению линка, и повторные рекомпозиции (`set_plugin`, disable/enable) импортируют его же. Пакет при этом
установлен корректно (`pnpm` +103 пакета, `dependencies: @madteacher/dsh-presentation-studio 0.1.0`). Лечение — **рестарт воркера DSH**
(Windows: `Stop-ScheduledTask` + `Start-ScheduledTask` для «DeepSeek Harness Web Interactive», или скрипт
`~/.dsh/remote/restart-interactive.ps1`); после старта плагин активируется из `profiles/web/node_modules/@madteacher/dsh-presentation-studio`.
Поэтому шаг «перезапустите DSH» после смены способа установки — обязательный, а не опциональный.
