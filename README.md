# Presentation Studio

**Presentation Studio** — плагин для DeepSeek Harness (DSH), который превращает подготовку презентаций в работу с агентом. Агент собирает деку из HTML-исходников, вы редактируете текст и блоки на канве или в коде, а плагин проверяет вёрстку и экспортирует результат в автономный HTML и PDF.

> Текущая версия плагина — `0.1.0`. Основная проверенная среда: Windows 11 и DSH `0.4.0-rc.1`.

![Страница «Презентации» в DSH: список дек, канва слайда и инспектор](packages/plugin-dsh/docs/img/page-deck.png)

## Возможности

- 15 раскладок слайдов: `title`, `section`, `bullets`, `two-col`, `code-walk`, `code-full`, `image-focus`, `image-side`, `table`, `comparison`, `steps`, `diagram`, `quote`, `summary`, `free`.
- Формулы KaTeX, подсветка кода Shiki, схемы Mermaid, таблицы и изображения из `assets/` деки.
- Импорт исходников: Markdown и текст, DOCX, PDF, веб-страницы по URL и вставленный текст.
- Ручная правка текста на канве, перестановка блоков, перемещение и размер элементов на `free`-слайдах, редактор кода.
- История и варианты на основе git-репозитория внутри папки деки.
- Автоматическая проверка вёрстки в Chromium: переполнения, наложения, мелкий шрифт, плотность текста и ограничения раскладок.
- Экспорт в автономный HTML на reveal.js, который работает офлайн, и в PDF.
- 18 инструментов для агента, страница «Презентации» и навык, объясняющий агенту правила работы с деками.

## Требования

| Что | Назначение |
|---|---|
| DSH `0.4.0-rc.1` | Плагин объявляет совместимость `^0.4.0-rc.1`; для другой версии DSH нужна отдельная проверка. |
| Git CLI в `PATH` | История и варианты дек; без git остальное продолжает работать. |
| Chromium для Playwright | Миниатюры, lint, Mermaid, PDF и импорт URL. Около 1 ГБ, ставится отдельно от плагина. |
| Доступ к npm registry | Установка зависимостей плагина при добавлении в DSH. |
| Node.js ≥ 26 и pnpm `12.31.0` | Только для сборки и проверок из checkout. |

## Установка

Плагин распространяется как tarball в GitHub Releases и не публикуется в npm.

1. Скачайте `madteacher-dsh-presentation-studio-0.1.0.tgz` из раздела [Releases](https://github.com/MADTeacher/dsh-presentation-studio/releases) и положите файл в постоянную папку.
2. Откройте DSH → **Plugins → Add plugin** и укажите полный путь к tarball. Дождитесь установки зависимостей; при необходимости перезапустите DSH.
3. Один раз установите Chromium для Playwright из PowerShell (замените `<профиль>` на имя своего профиля DSH):

   ```powershell
   $dshProfile = "$env:USERPROFILE\.dsh\profiles\<профиль>"
   node "$dshProfile\node_modules\@madteacher\dsh-presentation-studio\scripts\setup-browser.mjs"
   ```

   Если Node.js не установлен, используйте встроенный Node DSH — команда приведена в [руководстве пользователя](docs/USER.md#3-установка).

4. Откройте в боковом меню DSH страницу **«Презентации»** и попросите агента создать деку, например: «Сделай деку на 12 слайдов по этой теме и экспортируй её в HTML и PDF».

Подробная инструкция, обновление, откат и разбор ошибок — в [docs/USER.md](docs/USER.md). Сборка и установка из checkout — в [docs/INSTALL.md](docs/INSTALL.md).

## Разработка

Из корня репозитория (команда `pnpm --version` должна быть доступна в `PATH` и возвращать `12.31.0`):

```powershell
pnpm install --frozen-lockfile
pnpm run setup:browser
pnpm run verify
pnpm run pack:plugin
```

`setup:browser` идемпотентно устанавливает Chromium и нужен до первого `verify`. Полная проверка включает TypeScript, ESLint, юнит- и контрактные тесты, golden-тесты, сборку плагина, проверку бюджета навыка и лицензий. `pack:plugin` создаёт `build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz`.

| Команда | Что делает |
|---|---|
| `pnpm run build` | Собирает клиент и host-бандл плагина. |
| `pnpm run verify` | Полная проверка репозитория; останавливается на первой ошибке. |
| `pnpm run pack:plugin` | Собирает, упаковывает и проверяет состав tarball. |
| `pnpm run test:plugin` | Контрактные тесты плагина. |
| `pnpm run test:e2e` | E2E-тесты Playwright. |
| `pnpm run clean` | Удаляет `packages/plugin-dsh/dist` и `.tsbuild`, не трогая `build/pack`. |

Устройство пакета, команды сборки и ограничения — в [packages/plugin-dsh/README.md](packages/plugin-dsh/README.md).

## Состав репозитория

| Путь | Содержимое |
|---|---|
| `packages/core`, `packages/runtime` | Переносимое ядро и рантайм без зависимостей от DSH. |
| `packages/plugin-dsh` | Host-плагин, клиент, навык, локализация и упаковка для DSH. |
| `packages/cli` | CLI `prs` для сборки, проверки и экспорта дек. |
| `packages/verify` | Тесты, фикстуры и гейты лицензий/зависимостей. |
| `skill`, `fixtures`, `eval` | Исходники навыка, тестовые деки и материалы оценки. |
| `docs` | Пользовательская и техническая документация, ADR. |

## Документация

- [docs/USER.md](docs/USER.md) — руководство пользователя: установка, работа со страницей, редактирование, история, экспорт.
- [docs/INSTALL.md](docs/INSTALL.md) и [docs/UPGRADE-DSH.md](docs/UPGRADE-DSH.md) — сборка, установка, откат и обновление DSH.
- [packages/plugin-dsh/README.md](packages/plugin-dsh/README.md) — устройство пакета, сборка, ограничения и лицензии.
- [CONTRIBUTING.md](CONTRIBUTING.md) — как предлагать изменения.
- [SECURITY.md](SECURITY.md) — как сообщить об уязвимости.
- [CHANGELOG.md](CHANGELOG.md) — история версий.

## Лицензия

Проект распространяется под лицензией [MIT](LICENSE). Код можно использовать, изменять и распространять при сохранении текста лицензии и уведомления об авторских правах.

Пакет не публикуется в npm (`private: true` в манифестах): исходники доступны на GitHub, а готовый tarball прикрепляется к GitHub Releases. Сторонние зависимости остаются под своими лицензиями; их перечень и полные тексты приведены в [packages/plugin-dsh/THIRD-PARTY-NOTICES.md](packages/plugin-dsh/THIRD-PARTY-NOTICES.md).
