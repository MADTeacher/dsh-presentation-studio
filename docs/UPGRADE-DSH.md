# Чеклист апгрейда DSH для `@madteacher/dsh-presentation-studio` 0.1.0

Документ для обслуживания/разработки: что сделать **до** и **после** обновления
DeepSeek Harness (DSH), чтобы плагин Presentation Studio продолжил работать, и
как откатиться, если нет. Установка/обновление/откат самого плагина —
[`INSTALL.md`](INSTALL.md); устройство пакета —
[`packages/plugin-dsh/README.md`](../packages/plugin-dsh/README.md);
краткая пользовательская версия — [`USER.md`](USER.md).

Чеклист сверен с установленной DSH `0.4.0-rc.1` (2026-12-28): её
`docs/upgrade-guide/README.md`, исходники затронутых пакетов, `cordis_inspect`,
`plugin_manager`. Для будущей версии источник истины — **её** установленный
`docs/upgrade-guide/README.md` и README/исходники затронутых пакетов, а не этот
документ.

## Baseline (2026-12-28)

| Что | Значение |
|---|---|
| DSH | `0.4.0-rc.1` (`cordis_inspect` host `Runtime.getVersion` и `dsh.cmd --version`); Desktop, Electron 44.11.5 / Node 24.22.3 |
| Установка DSH | `%LOCALAPPDATA%\Programs\DeepSeek Harness` (`resources\app.asar\dsh\node_modules\@deepseek-ai\dsh`); bundled CLI — `resources\runtime\cli\bin\dsh.cmd` |
| Профиль | `desktop`, `%USERPROFILE%\.dsh\profiles\desktop` (`DSH_PROFILE=desktop`); Desktop-приложение. В этой сессии GUI — `http://127.0.0.1:64609` (порт может меняться при запуске). Плановой задачи web-воркера на этой машине нет |
| Плагин | `@madteacher/dsh-presentation-studio@0.1.0`; `engines.dsh: "^0.4.0-rc.1"`; 12 runtime-зависимостей; `dsh.bundle.patch` → `cordis.patch.yml` (строка `presentation-studio`) |
| Установка плагина | tarball `build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz` (1 180 002 Б, 97 файлов, sha256 `f0e93431…07bd8`) установлен в профиль `desktop` через `plugin_manager install_bundle` (`application: applied`, `warnings: []`); packaged-режим: `index.js` → `dist/host/index.js`, зависимости из `node_modules` профиля |
| Клиент | `dist/client.js`; клиентский `inject` — `['slots', 'remote', 'remote:commands', 'uiSession', 'uiSession:sessionStatus']` (ключи ассоциированных сервисов Cordis с `:`) |
| Chromium | Playwright Chromium ревизии `chromium-1260` (`playwright@1.66.1`), общий кэш `%LOCALAPPDATA%\ms-playwright`; ставится `scripts/setup-browser.mjs` |
| Внешние | `git` CLI в PATH; npm-registry на установку/переустановку плагина; для сборки/`verify` — Node ≥ 26 + pnpm 12.31 по `package.json` репозитория (на этой машине `verify` выполнен на Node 24.18.0 + corepack pnpm 12.31.0: только warning о `engines.node`) |

## 1. Поверхности, которые надо сверить с целевой версией

По целевому `docs/upgrade-guide/README.md` и исходникам/README затронутых
пакетов проверить:

1. **Host-плагин:** `export function apply(ctx, config)`,
   `export const inject = ['tools', 'agents', 'systemPrompt', 'commands']`,
   `Config` (Standard Schema V1, синхронный `~standard.validate` →
   `{value}` / `{issues}`), Cordis `ctx.effect`, `ctx.on`,
   `ctx.get('webServer')` / `ctx.inject(['webServer'], cb)`.
   В `0.4.0-rc.1` без изменений.
2. **Host-сервисы:** `ctx.tools.register`, `ctx.commands.register`,
   `agent.inject(UserMessage)` (`source.kind: 'presentation-studio'`),
   `ctx.systemPrompt.section({name, order, text})`,
   `webServer.register({ kind: 'exact' | 'prefix', path, auth: 'required', handler })`,
   `ctx.agents.get(sessionId)`, `execute(args, exec)` с `exec.agent.id`.
   В `0.4.0-rc.1` без изменений. Плагин регистрирует 18 инструментов,
   17 UI-команд + `prs_selection_set`, 6 HTTP-маршрутов
   (`/presentation-studio/state` — exact; `fonts`, `decks`, `thumbs`, `export`,
   `history` — prefix), 1 секцию промпта `presentation-studio`, 2 busy-слушателя
   и 4 слушателя версионирования.
3. **События:** `agent/inbox/claimed` (`payload: {agent, message, turn}`),
   `agent/turn-stopping` (`payload: {agent, turn, signal}`),
   `api-session/status` (`(sessionId, running)`), `agent/disposed`
   (`payload: {agent}`). Сигнатуры проверены `cordis_inspect` 2026-12-28.
   Слушатели плагина зарегистрированы с двумя аргументами (`ctx.on(event, fn)`)
   — булев третий аргумент (устаревший `prepend`) не используется.
4. **Клиент:** загрузчик `window.__ModuleLoader__.load({ id: '@madteacher/dsh-presentation-studio', factory(require) })`
   и таблица модулей (`react`, `react-dom`) без изменений; слоты `main`
   (keyed, `key: 'presentations'`, `locale`) и `sidebar.panellist` (id
   `presentations`, `order: 20`, `label`-thunk) — каталоги и стандартные props
   (`useSessions`, `useSessionStatus`, `useTheme`, …) на месте;
   `useSessions` по-прежнему отдаёт `SessionListState` (`byId`,
   `retainedBy.mainView`, `ids`), `useSessionStatus` — `Map.get(id)`,
   `useTheme` — `active.colorScheme`. Все 13 используемых `--dsw-alias-*`
   токенов есть в `Theme.listTokens`. `ctx.remote.commands.execute(sessionId,
   line, [])` по-прежнему возвращает `RemoteResult` (`{ok, value | error}`),
   **обращение к свойству остаётся точечным** (`ctx.remote.commands`).
   **Ломающее изменение:** ключи ассоциированных сервисов Cordis в `inject`
   теперь с `:` — `remote:commands` и `uiSession:sessionStatus` (вместо
   `remote.commands`, `uiSession.sessionStatus`); в `0.4.0-rc.1` старые ключи
   ещё молча нормализуются, но это временная совместимость. `dsh.client.inject`
   (6 пакетов: `ui-slots`, `ui-sidebar`, `ui-layout`, `ui-commands`, `ui-session`,
   `ui-session-status`) не менялся: это информационные package-edges, стандартный
   Web-бандл сам монтирует `client-commands` перед `ui-commands`.
5. **Пакет/менеджер:** `dsh.bundle.patch`, `dsh.client`, `dsh.client.inject`
   (edge-зависимости, не Cordis `inject`), `dsh.manifestVersion: 1`,
   `engines.dsh`, `exports["./client"]`, `./locale/*.json`, `./icon`,
   `detailMaxBytes` (1 MiB)/`detailImageMaxBytes` (5 MiB), поведение
   `install_bundle` (tarball → deps из registry; `already-installed`;
   `pendingBuilds`; восстановление профиля при сбое), `remove_bundle`,
   `list_bundles`/`list_plugins`. Формат манифеста в `0.4.0-rc.1` тот же;
   `engines.dsh` проверяется `plugin_manager` (нижняя граница — точная версия
   запущенного DSH, включая prerelease-суффикс).
6. **Внешние:** Node (packaged-режиму type stripping не нужен; dev-режим
   `index.js` использует TLA и `registerHooks` только при наличии исходников),
   `git` CLI, Chromium/`playwright` (обновление `playwright` → новая ревизия →
   `setup-browser.mjs`), `npm`/`pnpm`-registry на установку. Для `0.4.0-rc.1`
   Chromium остался `chromium-1260` (`playwright@1.66.1`).

## 2. До апгрейда

1. **Зафиксировать версию DSH:** `cordis_inspect { platform: "host",
   provider: "Runtime", method: "getVersion" }` (и/или
   `& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" --version`),
   версию Electron/Node (`process.versions` через Electron-node). Записать
   целевую версию.
2. **Зафиксировать плагин:** версию (`0.1.0`), путь и sha256 tarball, на
   который ссылается профиль (`package.json` профиля:
   `dependencies["@madteacher/dsh-presentation-studio"]`), сохранить копию этого tarball для отката.
3. **Снимок профиля `desktop`** — скопировать
   `profiles\desktop\{cordis.yml, cordis.patch.yml, package.json, pnpm-lock.yaml}`
   (и `pnpm-workspace.yaml`) в `build/rollback/desktop-profile-<ts>/` (gitignored).
   Сохранить список плагинов (`plugin_manager list_bundles`/`list_plugins`,
   read-only) и `dsh.profile.bundles`.
4. **Точка сравнения:** `pnpm run verify` — зелёный; живые проверки
   (`cordis_inspect` слоты/инструменты, `deck_list`, `guide_read`, HTTP-пробы);
   скриншоты и отчёты сохранены.
5. **Сохранить дистрибутив текущей DSH для отката** (см. §7): установщик/архив,
   которым ставилась версия `0.3.0-rc.4` (или зафиксировать способ её
   переустановки). Каталог `%LOCALAPPDATA%\Programs\DeepSeek Harness` — сама
   установка; `app-update.yml` указывает generic-feed
   `https://download.deepseek.com/dsh-desk/feeds/win-x64/` (channel `stable`).
   Отдельного «downgrade»-механизма в DSH нет — откат делается переустановкой
   предыдущей версии.
6. **Прочитать гайды целевой установки** (см. §3) — до начала апгрейда, чтобы
   понимать объём миграций.

## 3. Как читать `upgrade-guide` (по `dsh-doc` `upgrading.md`)

- **Где лежит индекс** (Desktop):
  `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh\docs\upgrade-guide\README.md`
  (внутри ASAR; читать встроенным Electron-node/инструментом чтения, не
  распаковывая ASAR). Для npm-установки — `<DSH_INSTALL_DIR>/docs/upgrade-guide/README.md`;
  для checkout — `<root>/docs/upgrade-guide/v<T>/<item>/guide.md`.
- **Какие разделы читать:** `## v<T>` описывает переход **из** T в следующий
  релиз. Для апгрейда с `vA` до `vB` читать разделы от `vA` до `vB`, **не
  включая** `vB`, по одному шагу; для целевого пререлиза/чекаута `vB` —
  дополнительно `v<B>/` (ломающие изменения после `vB`, которые цель может уже
  содержать). Читать `guide.md` только тех пунктов, которые затрагивают
  поверхности из §1; пропущенные перечислить с причиной.
- **Установленная `0.4.0-rc.1` (проверено 2026-12-28):** индекс — 485 строк.
  Верхние секции: `v0.4.0-alpha.3`, `v0.4.0-alpha.2`, `v0.4.0-alpha.1`,
  `v0.3.0-rc.4`, `v0.3.0-rc.3`, … (секции `v0.4.0-rc.1` нет). Для апгрейда
  **с** `0.3.0-rc.4` прочитаны и проверены:
  - **`v0.3.0-rc.4` (13 пунктов):** `agent-factory-start` — плагин не
    регистрирует `AgentFactory`, только `ctx.agents.get` → не затронут;
    `agent-request-finish-event` — плагин не слушает `agent/request-error` (его
    события: `agent/inbox/claimed`, `agent/turn-stopping`,
    `api-session/status`, `agent/disposed`) → не затронут;
    `session-directory-readers` — клиент не импортирует
    `@deepseek-ai/dsh-api-session-controller/client/directories` → не затронут;
    `tool-registry-selector` — композиция профиля, `dsh-base` уже монтирует
    `tool-registry-native`; `compaction-basic-retain-keys`,
    `compaction-summary-output-room`, `credentials-required-at-startup`,
    `cua-normalized-coordinates`, `cua-system-input-requests`,
    `forge-worktree-split`, `session-persistence-deletion-members`,
    `ssh-connect-timeout`, `subagent-results` — пропущены (поверхности не
    используются плагином).
  - **`v0.4.0-alpha.1` (12 пунктов):** **`cordis-associate-colon` — затронут:**
    клиентский `inject` переведён на `remote:commands` и
    `uiSession:sessionStatus`; `cordis-event-options` — проверен, булевых
    третьих аргументов у `ctx.on`/`ctx.once` в плагине нет → без изменений;
    `agent-carrier`, `auxiliary-models`, `compaction-pressure-trigger`,
    `job-registry-detach`, `new-file-preview-removal`,
    `pi-ai-1-11-model-catalog`, `subagent-parent-options`,
    `workspace-client-environments`, `workspace-environment`,
    `workspace-identity-by-id` — пропущены (поверхности не используются).
  - **`v0.4.0-alpha.2` (16 пунктов):** `agent-loop-create` — проверен, плагин
    только `ctx.agents.get`, без `ctx.agentLoop.create` → без изменений;
    `client-commands` — проверен, плагин не монтирует свои Web-строки и не
    использует `ctx.commandUi`; стандартный Web-бандл уже содержит
    `client-commands` перед `ui-commands` → изменений в плагине нет;
    `transcript-width-variables` — плагин не рендерится в транскрипте чата и не
    использует `--dsh-chat-content-width`/`--dsh-composer-card-max-width` → не
    затронут; `conversation-scroll-marks`, `cordis-std-timer`,
    `cua-helper-build`, `explicit-hostid-workspace-files`, `forge-service-domains`,
    `input-trigger`, `ptc-remove-execution-mode`, `session-search-remote-stream`,
    `session-search-service`, `subagent-fork-step`, `team-menu-default`,
    `workspace-session-stop-session-ids` — пропущены (поверхности не
    используются).
  - **`v0.4.0-alpha.3` (1 пункт):** `llm-type-map-declarations` — меняет только
    TypeScript-объявления; плагин не импортирует `@deepseek-ai/*` и не делает
    `declare module '@deepseek-ai/dsh-llm'` (структурные типы) → не затронут.
- **При апгрейде** фиксировать в отчёте: какие гайды прочитаны, какие пропущены
  и почему; какие поверхности затронуты и что изменено в плагине.

## 4. Совместимость и `engines.dsh`

- Для `0.4.0-rc.1`: `engines.dsh: "^0.4.0-rc.1"`. DSH проверяет диапазон
  против **запущенной** версии (`Runtime.getVersion` / `dsh --version`) при
  установке и старте профиля. Если `engines.dsh` есть — он один решает
  (peer-диапазоны не учитываются); пустой/невалидный/`workspace:` диапазон
  отклоняет всё. Старый `^0.3.0-rc.4` отвергает `0.4.0-rc.1` — именно поэтому
  диапазон поднят до `^0.4.0-rc.1` (нижняя граница — точная целевая версия,
  скопированная как есть, включая prerelease-суффикс).
- **Целевая версия вне `engines.dsh`**: не обходить исключением
  (`version-exemptions`/`allow-version`), а **отдельной задачей** проверить
  API/гайды, поднять `engines.dsh`, пересобрать/переустановить плагин и
  прогнать `verify` + живую проверку. Без этого DSH вернёт
  `incompatible-version` (с `runtimeVersion` и `requirements`) — это ожидаемый
  отказ, а не повод для исключения.
- Даже если целевая версия формально входит в диапазон, ломающие изменения
  возможны: сверять гайды и поверхности §1, а не только semver.
- **Если после апгрейда установленный плагин перестал загружаться**
  (`incompatible-version`, `failed`, ошибки импорта/отсутствующих API):
  загрузить skill **`dsh-upgrade-plugin`** — он определяет причину и выбирает
  действие (обновить диапазон/переустановить/откатить). Не выдавать exemption
  вслепую и не оставлять профиль в полусломанном состоянии.

## 5. После апгрейда DSH

1. **Запустить/перезапустить DSH Desktop** (полностью закрыть приложение и
   открыть снова; в профиле `desktop` отдельной плановой задачи воркера нет).
   Проверить `cordis_inspect Runtime.getVersion` (должна быть целевая версия) и
   `dsh --version`.
2. **Прочитать гайды целевой установки** (§3) и сверить поверхности §1; при
   необходимости — адаптировать плагин отдельной задачей (не «на месте» без
   тестов). Для `0.4.0-rc.1` фактически изменены: `engines.dsh` →
   `^0.4.0-rc.1` и клиентский `inject` (`remote:commands`,
   `uiSession:sessionStatus`); ожидания контрактных тестов обновлены. Также
   нормализованы временные каталоги тестов Windows (8.3 short path →
   `realpathSync.native`), чтобы ожидаемые пути совпадали с
   путями, которые возвращают DeckService/git.
3. **Проверить состояние плагина:** `plugin_manager { action: "list_bundles" }`
   / `list_plugins` (read-only) и `cordis_inspect`: строка `@madteacher/dsh-presentation-studio`
   активна, `meta.error` нет, слоты `main`/`presentations` и
   `sidebar.panellist`/`presentations` active, 18 инструментов на месте.
   В `0.4.0-rc.1` проверено: `presentations` active в обоих слотах,
   18 инструментов и промпт-секция зарегистрированы. `Config.listConfigs` для
   плагина показывает `status: "unsupported"` — это ограничение инспектора
   схемы (свой Standard Schema vendor), не отказ активации: конфиг
   провалидирован Cordis, `deck_list` использует `decksRoot` из патча.
   Если `failed`/`restart-required` — смотреть
   `%USERPROFILE%\.dsh\profiles\desktop\.plugin-manager\logs\operation-*\pnpm.log`,
   перезапустить DSH, повторить проверку. `incompatible-version` — см. §4.
4. **Пересобрать и переустановить плагин из актуального checkout:**

   ```powershell
   pnpm install --frozen-lockfile
   pnpm run setup:browser          # если менялся playwright/Chromium или на чистой машине
   pnpm run clean
   pnpm run build
   pnpm run verify                 # полный зелёный прогон
   pnpm run pack:plugin            # новый tarball + sha256
   ```

   Затем `plugin_manager remove_bundle @madteacher/dsh-presentation-studio` →
   `install_bundle <abs новый tarball>`; ожидать `application: "applied"`,
   `warnings: []`, `packageResult.exitCode === 0`. Если целевая версия вне
   `engines.dsh` — сначала отдельная задача по §4 (диапазон/API), иначе
   установка вернёт `incompatible-version` и откатит профиль.
5. **Chromium:** если в новой DSH/плагине изменился `playwright` (ревизия
   Chromium), выполнить
   `node "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\@madteacher\dsh-presentation-studio\scripts\setup-browser.mjs"`
   (идемпотентно; на чистой машине скачает ~1 ГБ). В `0.4.0-rc.1` ревизия
   осталась `chromium-1260`, `setup-browser.mjs` — no-op.
6. **Живая проверка (выполнено 2026-12-28 на `0.4.0-rc.1`, профиль `desktop`):**
   - `cordis_inspect` Client `Slots.listSubTree`: `sidebar.panellist` occupant
     `presentations` (order 20) `active: true`; `main` occupant
     `presentations` `active: true`.
   - Хост: `deck_list` → `{ok:true, decks:[], decksRoot:"C:\\Users\\<имя>\\Documents\\decks"}`;
     `guide_read('process')` → `ok:true`, 7750 символов, `truncated:false`;
     `selection_get` до выбора → ожидаемый `E408`; HTTP
     `GET /presentation-studio/state` без cookie → `401` (маршрут
     зарегистрирован), неизвестный путь `/presentation-studio/does-not-exist` →
     `404`.
   - `plugin_manager install_bundle` → `application: "applied"`,
     `warnings: []`, `packageResult.exitCode: 0`; профиль `desktop` содержит
     `@madteacher/dsh-presentation-studio 0.1.0` в `dsh.profile.bundles` и `node_modules\@madteacher\dsh-presentation-studio`
     (реальный каталог, не junction), `engines.dsh: "^0.4.0-rc.1"`.
   - **Не проверено:** визуальный рендер страницы «Презентации» и экспорт
     кнопкой из GUI — Computer Use не получил доступ к окну Desktop
     (APP_ACCESS_TIMED_OUT); клиентский слот зарегистрирован и active, но
     глазами страница не просмотрена. Автотесты клиента (сборка бандла, VM,
     Playwright-стенды) зелёные.
   - `pnpm run verify` — exit 0, 2299 тестов во всех слоях (unit 1256, golden 9,
     lint-fixtures 23, patches 273, edit-golden 359, versioning 51, history 121,
     export 10, plugin-build 47, tool-contracts 150); typecheck, lint, build,
     skill и licenses зелёные.
7. **Только после этого** — запись результатов в `docs/STATUS.md` и отчёт;
   фиксировать: хвост `verify`, версии DSH/плагина, tarball sha256,
   вывод `plugin_manager`/`cordis_inspect`, результаты живых вызовов и что не
   проверено.

## 6. Если HMR нестабилен / плагин не поднялся

- Симптомы: `failed to import`, `applied`, но страница/слоты не работают,
  старый код после переустановки, «залипшие» модули (семейство T3.6b).
- Порядок: логи (§5 п.3) → **перезапуск DSH Desktop** (полностью закрыть
  приложение и открыть снова) → повторная проверка §5.
- Не помогло: откат плагина на предыдущий tarball или link
  (`remove_bundle` → `install_bundle <предыдущий tarball | packages/plugin-dsh>`)
  → при необходимости рестарт DSH → проверка страницы.
- Не помогло и это / сломана сама DSH: откат DSH (§7).
- Горячая перезагрузка link-установки в живом воркере не работает (T7.2,
  T3.6c): после смены кода/способа установки — рестарт DSH, а не `set_plugin`.
  На `0.4.0-rc.1` использована установка tarball в профиль `desktop`.

## 7. Откат

### 7.1. Откат плагина

`remove_bundle @madteacher/dsh-presentation-studio` → `install_bundle <предыдущий tarball>` (или
`<repo>\packages\plugin-dsh` — dev-link) → при необходимости рестарт DSH →
проверка страницы/инструментов/живых вызовов. Деки, экспорт и git-история дек
не меняются. Подробно — [`INSTALL.md`](INSTALL.md) §7.2–7.4.

### 7.2. Откат DSH

Штатного «downgrade» в DSH нет: Desktop обновляется через generic-feed
(`app-update.yml`). Поэтому:

1. **До апгрейда** сохранить дистрибутив текущей версии (установщик/архив,
   которым ставилась `0.3.0-rc.4`, либо зафиксировать, откуда его взять) и
   снимок профиля (§2.3).
2. **Откат:** установить предыдущую версию DSH поверх сломанной (по процедуре
   поставки DSH Desktop/установщиком). **Не запускать скрипт очистки
   `desktop-uninstall-cleanup.md` и не удалять `%USERPROFILE%\.dsh`**: там
   профиль `desktop`, плагины, сессии и настройки; по документации DSH
   uninstaller Desktop обычно сохраняет Harness home. Если требовалась полная
   переустановка — после неё профиль/плагины восстанавливаются из снимка
   (`package.json`, `pnpm-lock.yaml`, `cordis.patch.yml`, `cordis.yml`,
   `pnpm-workspace.yaml`) и переустановки плагина из tarball.
3. **После отката:** перезапустить DSH Desktop; проверить
   `Runtime.getVersion` / `dsh --version` (снова `0.3.0-rc.4`);
   `plugin_manager list_bundles`/`cordis_inspect` — строка/слоты active; страница
   «Презентации» открывается; живые вызовы проходят; при необходимости —
   переустановить плагин из сохранённого tarball (`remove_bundle` →
   `install_bundle`) и/или восстановить профиль из снимка.
4. **Записать в отчёт:** что именно сломалось (текст ошибки, гайд, поверхность,
   версия DSH/плагина), какие шаги отката выполнены, логи, итоговое состояние
   профиля. Не оставлять профиль в полусломанном состоянии.

## 8. Что считать блокером апгрейда

- целевая версия вне `engines.dsh`, а отдельной задачи по API/диапазону нет
  (exemption не запрашивать);
- после апгрейда и рестарта плагин `failed`/`incompatible-version`/не
  регистрирует слоты/инструменты;
- `pnpm run verify` не зелёный или живые вызовы/HTTP-пробы не проходят;
- в Plugins GUI нет метаданных/иконки/DETAIL, страница/канва/экспорт не
  работают после переустановки плагина и рестарта DSH;
- Chromium нужной ревизии не устанавливается.

В этих случаях — откат к известному рабочему состоянию (плагин → DSH),
фиксация причины в отчёте, возврат к апгрейду отдельной задачей.

## 9. Ссылки

- `dsh-doc`: `upgrading.md`, `dsh-version.md`, `plugin-development.md`,
  `plugin-details.md`, `locate-docs.md`;
- установленная DSH `0.4.0-rc.1`: `docs/upgrade-guide/README.md`,
  `docs/user/**`, `README.md`, `resources/app-update.yml`;
- [`INSTALL.md`](INSTALL.md) — сборка/упаковка/установка/откат/рестарт DSH;
- [`packages/plugin-dsh/README.md`](../packages/plugin-dsh/README.md) — пакет,
  режимы входа, поверхности и ограничения;
- `docs/USER.md` (T7.3) — краткая пользовательская версия;
  `docs/REVIEW.md` §8 — приёмка этапа 7.
