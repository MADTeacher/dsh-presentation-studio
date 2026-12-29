#!/usr/bin/env node
/**
 * T1.8 — скриншоты фикстурных дек для отчёта этапа 1 (ворота 1: «скриншоты
 * экспорта HTML приложены к отчёту»).
 *
 * Каждый выбранный слайд компилируется тем же конвейером, что `prs build`
 * (`readDeck` → `compileDeck` с валидацией и lint), и снимается движком по
 * static-рендеру: `engine.screenshot(staticHtml, { width: 1280 })` → PNG 1280×720
 * в `docs/reports/img/stage-1-<deck>-<NN>.png`, где `<NN>` — номер файла слайда
 * (`slides/07-image-focus.html` → `stage-1-basic-07.png`).
 *
 * Набор: basic — 8 слайдов (01 title, 04 two-col с display-формулой, 05 code-walk
 * TypeScript, 07 image-focus с PNG, 08 image-side с SVG, 09 table, 12 diagram с
 * Mermaid flowchart, 15 free с locked, `<style>` и sequenceDiagram); cyrillic —
 * все 8 слайдов (кириллица, формула с \text{}, код с комментариями, таблица,
 * steps, comparison, free).
 *
 * Использование:
 *   node packages/verify/scripts/export-shots.mjs
 *   node packages/verify/scripts/export-shots.mjs --deck basic
 *   node packages/verify/scripts/export-shots.mjs --deck cyrillic
 *
 * Код выхода: 0 — скриншоты записаны; 1 — ошибка компиляции/рендера/записи;
 * 2 — неверные аргументы. Движок закрывается в `finally`.
 */

import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerWorkspaceLoader } from '../../cli/src/loader.ts';

registerWorkspaceLoader();
const core = await import('@prs/core');

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DECKS = join(ROOT, 'fixtures/decks');
const OUT = join(ROOT, 'docs/reports/img');
const WIDTH = 1280;

/** Номера файлов слайдов (NN из `slides/NN-*.html`) для каждого скриншота. */
const SHOTS = {
  basic: ['01', '04', '05', '07', '08', '09', '12', '15'],
  cyrillic: ['01', '02', '03', '04', '05', '06', '07', '08'],
};

const USAGE = [
  'Использование: node packages/verify/scripts/export-shots.mjs [--deck basic|cyrillic]',
  '',
  'Пишет docs/reports/img/stage-1-<deck>-<NN>.png (1280×720) по static-рендеру фикстурных дек.',
  '  basic     — 8 слайдов: 01, 04, 05, 07, 08, 09, 12, 15',
  '  cyrillic  — все 8 слайдов: 01–08',
  'Без --deck — обе деки.',
].join('\n');

const argv = process.argv.slice(2);
let requested = null;
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--help' || arg === '-h') {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (arg === '--deck') {
    const value = argv[i + 1];
    if (value === undefined) {
      process.stderr.write(`не указано значение --deck\n\n${USAGE}\n`);
      process.exit(2);
    }
    requested = value;
    i += 1;
    continue;
  }
  if (arg.startsWith('--deck=')) {
    requested = arg.slice('--deck='.length);
    continue;
  }
  process.stderr.write(`неизвестный аргумент «${arg}»\n\n${USAGE}\n`);
  process.exit(2);
}
if (requested !== null && !Object.prototype.hasOwnProperty.call(SHOTS, requested)) {
  process.stderr.write(`неизвестная дека «${requested}»: допустимо ${Object.keys(SHOTS).join(', ')}\n\n${USAGE}\n`);
  process.exit(2);
}
const decks = requested === null ? Object.keys(SHOTS) : [requested];

mkdirSync(OUT, { recursive: true });
const engine = core.createEngine();
let failed = false;
try {
  for (const deckId of decks) {
    const deckRoot = join(DECKS, deckId);
    const deck = core.readDeck(deckRoot);
    const compiled = await core.compileDeck(deck, {
      engine,
      validate: core.validateSlideAsFn(),
      lint: core.createLintFn(),
      deckTokens: core.readDeckTokens(deckRoot),
    });
    if (compiled.errors.length > 0) {
      process.stderr.write(`Дека ${deckId}: ошибки компиляции: ${compiled.errors.map((e) => e.toString()).join('; ')}\n`);
      failed = true;
      continue;
    }
    // Устаревшие скриншоты этой деки (из прошлого набора) убираем — набор соответствует SHOTS.
    const prefix = `stage-1-${deckId}-`;
    for (const name of readdirSync(OUT)) {
      if (name.startsWith(prefix) && name.toLowerCase().endsWith('.png')) rmSync(join(OUT, name));
    }
    for (const nn of SHOTS[deckId]) {
      const item = compiled.slides.find((slide) => slide.slide.file.split(/[\\/]/).pop()?.startsWith(`${nn}-`) === true);
      if (item === undefined) {
        process.stderr.write(`Дека ${deckId}: нет слайда с номером ${nn}\n`);
        failed = true;
        continue;
      }
      if (item.staticHtml === undefined) {
        process.stderr.write(`Дека ${deckId}: слайд ${item.slide.id} без static-рендера\n`);
        failed = true;
        continue;
      }
      const png = await engine.screenshot(item.staticHtml, { width: WIDTH });
      const file = join(OUT, `${prefix}${nn}.png`);
      writeFileSync(file, png);
      process.stdout.write(`${file.slice(ROOT.length + 1).replaceAll('\\', '/')}  ${WIDTH}×${(WIDTH * 1080) / 1920}  ${png.length} Б  (${item.slide.id})\n`);
    }
  }
} finally {
  await engine.close();
}
process.exit(failed ? 1 : 0);
