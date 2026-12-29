/**
 * Справка `prs`: общая и по каждой команде. Печатается в stdout, код выхода 0.
 *
 * @module help
 */

export type CommandName = 'new' | 'build' | 'lint' | 'export' | 'render';

export const GLOBAL_HELP = `prs — CLI Presentation Studio: создание, сборка, lint, экспорт и рендер дек

Использование:
  prs <команда> [параметры]
  prs --help
  prs --version

Команды:
  new <название> [--slug s] [--theme t] [--root dir]   создать деку (deck.yaml, 2 слайда, git)
  build <root> [--no-thumbnails] [--no-manifest]       собрать деку: build/, deck.json, thumbnails/
  lint <root> [--json] [--slide id]                    проверить деку правилами lint
  export <root> [--html] [--pdf] [--allow-errors]      экспорт HTML/PDF + deck.json, thumbnails/ в export/<slug>/
  render <root> <slideId> [--width 768] [--out file]   PNG одного слайда
  help [команда]                                       эта справка

Коды выхода:
  0 — успех (в том числе lint только с предупреждениями);
  1 — ошибка деки или операции: PresentationError, ошибки компиляции, lint errors;
  2 — неверные аргументы или неизвестная команда;
  3 — неожиданная внутренняя ошибка (в stderr печатается стек).

Подробнее: prs <команда> --help
`;

export const NEW_HELP = `prs new — создать новую деку

Использование:
  prs new <название> [--slug s] [--theme t] [--root dir]

Аргументы:
  <название>    название деки (одно или несколько слов; для кириллицы нужен --slug)

Параметры:
  --slug s      slug и каталог деки: ^[a-z0-9]+(-[a-z0-9]+)*$
                (по умолчанию — из латинского названия; транслитерации нет)
  --theme t     тема деки (в v1 доступна только default)
  --root dir    каталог, в котором создать <slug>/ (по умолчанию — текущий)

Результат: <root>/<slug>/ с deck.yaml, slides/01-title.html, slides/02-summary.html,
assets/, theme/, .gitattributes, .gitignore и git-коммитом «deck: created».
Вывод: «Создана дека <slug> в <path>».

Код выхода: 0 — дека создана; 1 — ошибка (например, E203 нужен --slug, E205 каталог уже есть).
`;

export const BUILD_HELP = `prs build — собрать деку

Использование:
  prs build <root> [--no-thumbnails] [--no-manifest]

Аргументы:
  <root>             корень деки (каталог с deck.yaml)

Параметры:
  --no-thumbnails    не рендерить thumbnails/NN.png (320×180)
  --no-manifest      не писать deck.json

По умолчанию пишет build/slides/<id>.{static,reveal}.html, build/mermaid/*.svg,
build/report.json, deck.json и thumbnails/NN.png; исправленные data-id
записываются обратно в слайды.
Вывод: число слайдов, ошибок компиляции и lint, предупреждений, записанных файлов и время.
Ошибки компиляции печатаются в stderr как file:line:col  E0XX  сообщение.

Код выхода: 1 — есть ошибки компиляции (включая валидацию и L015); 0 — иначе
(lint errors без ошибок компиляции сами по себе код не меняют).
`;

export const LINT_HELP = `prs lint — проверить деку правилами lint

Использование:
  prs lint <root> [--json] [--slide id]

Аргументы:
  <root>         корень деки (каталог с deck.yaml)

Параметры:
  --json         вывести Issue[] как JSON в stdout (итог и ошибки компиляции — в stderr)
  --slide id     проверить только слайд с этим id (L015 по theme/tokens.css остаётся)

Вывод: таблица «SLIDE  ELEM  RULE  SEV  СООБЩЕНИЕ» и итог «Ошибок: N, предупреждений: M».
Ошибки компиляции, не ставшие lint-issue, печатаются в stderr и входят в число ошибок.

Код выхода: 1 — есть ошибки lint или компиляции; 0 — чисто или только предупреждения.
`;

export const EXPORT_HELP = `prs export — экспортировать деку в автономные HTML и/или PDF

Использование:
  prs export <root> [--html] [--pdf] [--allow-errors]

Аргументы:
  <root>           корень деки (каталог с deck.yaml)

Параметры:
  --html           только HTML-сборка: export/<slug>/<slug>.html + assets/ + deck.json + thumbnails/
  --pdf            только PDF: export/<slug>/<slug>.pdf (+ deck.json и thumbnails/ при манифесте)
  --allow-errors   экспортировать несмотря на ошибки компиляции и lint
                   (слайды, которые не скомпилировались, в экспорт не попадают)

Без --html/--pdf собирается и HTML, и PDF. Вывод: каталог экспорта, пути HTML и PDF,
число страниц PDF (= числу скомпилированных слайдов).
Экспорт передаёт манифест деки: в export/<slug>/ появляются deck.json и
thumbnails/NN.png (320×180; свежие миниатюры рендерятся в деке тем же
рендерером, что prs build, и копируются в экспорт).
Без --allow-errors при ошибках компиляции или lint экспорт отменяется (E300).

Код выхода: 0 — экспорт готов; 1 — отказ или ошибка (в т. ч. E300/E301).
`;

export const RENDER_HELP = `prs render — отрендерить один слайд в PNG

Использование:
  prs render <root> <slideId> [--width 768] [--out file]

Аргументы:
  <root>         корень деки (каталог с deck.yaml)
  <slideId>      id слайда из front matter (например, title)

Параметры:
  --width px     ширина PNG, целое 1…3840 (по умолчанию 768; высота — 16:9, для 768 это 432)
  --out file     путь PNG (по умолчанию <root>/build/render/<slideId>-<width>.png)

Вывод: «PNG: <path> (<width>×<height>, <bytes> байт)».
Код выхода: 0 — PNG записан; 1 — ошибка деки/слайда/рендера (E010 — слайд не найден).
`;

export const COMMAND_HELP: Readonly<Record<CommandName, string>> = {
  new: NEW_HELP,
  build: BUILD_HELP,
  lint: LINT_HELP,
  export: EXPORT_HELP,
  render: RENDER_HELP,
};
