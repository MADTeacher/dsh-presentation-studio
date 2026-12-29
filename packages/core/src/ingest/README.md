# `@prs/core` → ingest (T3.3, SPEC §13)

Кратко о модуле; полный контракт, лимиты и коды — в [`../../README.md`](../../README.md#ingest-t33-spec-13).

| Файл | Роль |
|---|---|
| `types.ts` | публичные типы (`IngestKind`, `IngestSource`, `IngestSection`, `IngestPrepared`, `IngestReadResult`, `OutlineWriteResult`, `PrepareIngestOptions`, …) и форма `sections.json` |
| `limits.ts` | `INGEST_LIMITS` (заморожен), `INGEST_ID_PATTERN`, `INGEST_GENERATED_ID_PATTERN`, имена каталогов/файлов |
| `normalize.ts` | `normalizeExtractedText`: BOM/NUL, CRLF→LF, хвостовые пробелы, `\n{3,}`→`\n\n`, `trim` |
| `split.ts` | `splitIntoSections`, `findFirstHeading`, `parseHeadingLine`: ATX-заголовки вне fenced code, intro/plain, упаковка ≤ 6000, `(part N)`, surrogate-safe жёсткий рез, `E501`/`E502` |
| `extract/common.ts` | чтение файла с лимитами/хэшем, строгий UTF-8, `E5xx`-хелперы |
| `extract/md.ts`, `extract/text.ts` | Markdown/txt и inline `text` (`markdown: true`) |
| `extract/docx.ts` + `word-extractor.d.ts` | `word-extractor@1.0.4`: plain text тела DOCX (`markdown: false`); локальная декларация для нетипизированного CJS-пакета |
| `extract/pdf.ts` | `unpdf@3.1.0`: текстовый слой PDF, `verbosity: 0`, лимит страниц, `loadingTask.destroy()` в `finally`; без OCR |
| `url.ts` | SSRF-гард (`isPrivateAddress`, `assertUrlAllowed`), `fetchUrl` (редиректы ≤ 5, таймаут 20 с, тело ≤ 5 МиБ, Content-Type), `extractFetchedContent`, `fetchPublicHtml`; Readability в изолированной Playwright-странице (nonce-CSP + `route.abort`) |
| `store.ts` | `computeIngestId`, сериализация/валидация `sections.json`, атомарные записи (`E011`), зеркало `build/ingest/<id>/`, шаблон `outline.md`, `current.json`, выбор цели `outline_write` |
| `prepare.ts` | `prepareIngest`: валидация источника, id, кэш-хит до экстрактора/Readability, извлечение → разбиение → кэш + зеркало |
| `read.ts` | `readIngestSection`: канонический кэш → зеркала дек (по имени, только с `deck.yaml`), первый валидный; `E504`/`E502`/`E500`; обрезка до 8000 |
| `outline.ts` | `writeDeckOutline`: валидация/normalize Markdown, запись в последний ingest или fallback |
| `index.ts` | реэкспорт модуля (и через `../index.ts` — публичный API `@prs/core`) |

Зависимости: `word-extractor@1.0.4` (MIT), `unpdf@3.1.0` (MIT), `@mozilla/readability@0.6.0` (Apache-2.0), `playwright@1.66.1` (уже был в core). Запрещённые `mammoth`, `pdfjs-dist`, `@napi-rs/canvas` не используются; `@deepseek-ai/*` модуль не импортирует. Тесты — `packages/verify/src/core-ingest/**`, фикстуры — `fixtures/ingest/**`.
