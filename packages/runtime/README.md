# @prs/runtime — рантайм показа (reveal.js 6.0.2)

Обёртка над `reveal.js`, из которой экспорт HTML собирает `assets/` (SPEC §9, SPIKE-04):

- `collectRuntimeAssets()` — ровно 4 файла из `node_modules/reveal.js/dist/` (`reveal.js`,
  `reveal.css`, `reset.css`, `plugin/notes.js`, ≈ 241 КБ) с целевыми путями `assets/reveal/…`.
  Тема reveal (`theme/*.css`) и плагины `highlight`/`markdown`/`math` не поставляются.
- `revealConfig(overrides)` — конфиг `Reveal.initialize` из SPEC §9 (`center:false`, холст
  1920×1080, `slideNumber:'c/t'`, `plugins:[RevealNotes]` — заметки по клавише `S`).
- `runtimeJs(config)` / `runtime.css` — обёртка `assets/runtime.js` и CSS-мостик
  `.reveal …` → токены `--prs-*` (`height:100%` секций, сброс `text-transform`/`letter-spacing`,
  `data-transition=none`, цвета controls/номера слайда; T1.10 M1 — в `@media screen`
  восстанавливает потокные раскладки экспорта, которые reveal.js ломает своим inline
  `display: block` и CSS `display: none` у не-present секций: `steps` → `display: grid`,
  `quote`/`summary` → `display: flex; flex-direction: column` с `!important` одинаково для
  `.present`/`.past`/`.future`, чтобы геометрия не прыгала при переключении; print-pdf
  reveal не затрагивается). Мостик без литеральных цветов;
  он включается в `assets/theme.css` **последним** (ADR-06).
- `buildRuntimeAssets({ outDir })` — копирует 4 файла байт-в-байт и пишет `assets/runtime.js`.
- `REVEAL_ASSET_SHA256` — pinned SHA-256 (hex) четырёх vendor-файлов по их целевому
  пути в экспорте (`assets/reveal/…`). `@prs/core` в `checkExport` пропускает
  URL/ref-скан только для байт-в-байт совпадающих копий (T1.6b п.5); изменённый или
  лишний файл под `assets/reveal/` сканируется. Хэши привязаны к версии `reveal.js`
  в `package.json`/lock и проверяются тестом `runtime.test.ts` по байтам `dist/`;
  обновлять только вместе с версией зависимости.

`RUNTIME_VERSION` — версия `reveal.js`, читается из его `package.json` (MIT; `marked` влинкован
в `notes.js`, MIT). `r-fit-text` не используется; перелом слайда — раскладками core.
