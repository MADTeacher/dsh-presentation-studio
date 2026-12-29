# `fixtures/ingest` — статические источники для ingest (T3.3)

Учебные материалы, написанные специально для проекта (собственная проза, без сторонних текстов; лицензия — как у репозитория). Используются тестами `packages/verify/src/core-ingest/**` и ручными проверками `ingest_prepare` / `ingest_read` / `outline_write`. Сеть не нужна.

## Состав

| Файл | Kind | Что проверяет |
|---|---|---|
| `sources/lecture-notes.md` | `md` | 5 заголовков `##` (плюс вводный абзац до первого), 5014 символов, кириллица, абзацы разной длины, fenced-блок кода с `##` внутри (не заголовок) |
| `sources/notes.txt` | `md` (`.txt`) | один заголовок `##` и два абзаца; `.txt` читается как Markdown |
| `sources/article.html` | `url` | страница с `<nav>`, `<header>`, `<footer>`, `<script>window.__pwned=1; fetch('/exfil')</script>` (и DOM-порчей `PWNED_BY_SCRIPT`) и статьёй `<article>`; Readability оставляет статью, убирает навигацию; скрипт не исполняется |
| `sources/handout.docx` | `docx` | валидный DOCX (ZIP: `[Content_Types].xml`, `_rels/.rels`, `word/document.xml`), 5 абзацев, кириллица и латиница; plain text без структуры заголовков |
| `sources/paper.pdf` | `pdf` | валидный PDF 1.4, 3 страницы, текстовый слой Helvetica (латиница), у каждой страницы свой заголовок и фразы |
| `sources/blank.pdf` | `pdf` | 1 страница без текстового слоя → `E502 {reason:"empty-text", hint:…}` (OCR не поддерживается) |
| `sources/empty.docx` | `docx` | валидный DOCX без текста в теле → `E502 {reason:"empty-text"}` |
| `sources/broken.docx` | `docx` | несколько байт мусора → `E502 {reason:"docx-unreadable"}` |
| `sources/broken.pdf` | `pdf` | несколько байт мусора → `E502 {reason:"pdf-unreadable"}` |
| `sources/empty.md` | `md` | пустой файл → `E502 {reason:"empty-text"}` |

## Происхождение и перегенерация

Текстовые файлы (`*.md`, `*.txt`, `*.html`) — исходники, написаны вручную для этих фикстур.

Бинарные файлы (`handout.docx`, `paper.pdf`, `blank.pdf`, `broken.docx`, `broken.pdf`) генерируются детерминированно скриптом `scripts/generate.mjs` (только встроенные модули Node: собственный ZIP-writer для stored-записей с CRC-32 и минимальный PDF-writer с классической таблицей `xref`; фиксированные ZIP-даты, без дат/ID в PDF):

```powershell
node fixtures/ingest/scripts/generate.mjs
```

Скрипт перезаписывает только перечисленные бинарные файлы; повторный запуск даёт байт-в-байт те же файлы. Текст в PDF набран 14 pt Helvetica: при большем кегле строки выходят за правый край `MediaBox`, и PDF.js при извлечении обрезает глифы (проверено при подготовке фикстуры).

Ограничения материалов: только латиница в PDF (Helvetica/WinAnsi), DOCX без стилей и заголовков (word-extractor отдаёт plain text), HTML без внешних ресурсов — страница изолированно обрабатывается Playwright/Readability, сеть не используется.
