#!/usr/bin/env node
/**
 * T1.8 — явное обновление golden-снимков фикстурных дек.
 *
 * Использование:
 *   node packages/verify/scripts/update-snapshots.mjs --deck basic
 *   node packages/verify/scripts/update-snapshots.mjs --deck cyrillic
 *   node packages/verify/scripts/update-snapshots.mjs --deck all
 *
 * Почему так: снимки создаёт тот же код, что их и проверяет — `golden.test.ts`
 * с `UPDATE_SNAPSHOTS=1` (компилятор + `buildManifest`), поэтому скрипт не
 * дублирует рендер, а лишь запускает нужный набор тестов с явной переменной.
 * Без `UPDATE_SNAPSHOTS=1` отсутствующий снимок — падение теста, а не молчаливое
 * создание файла; `--deck basic|cyrillic` обновляет только снимки выбранной деки
 * (`-t "golden: <deck>"`), остальные не трогаются.
 *
 * Код выхода: 0 — vitest зелёный; 1 — тесты/обновление упали; 2 — неверные аргументы.
 */

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DECKS = ['basic', 'cyrillic', 'all'];

const USAGE = [
  'Использование: node packages/verify/scripts/update-snapshots.mjs --deck <basic|cyrillic|all>',
  '',
  'Перезаписывает golden-снимки фикстурных дек через golden.test.ts (UPDATE_SNAPSHOTS=1):',
  '  basic     — 15 раскладок × {static,reveal} + deck.basic.json',
  '  cyrillic  — cyrillic-formula.static.html, cyrillic-table.static.html + deck.cyrillic.json',
  '  all       — обе деки (по умолчанию)',
  'Файлы: packages/verify/snapshots/golden/.',
  'Обновление снимка требует обоснования в отчёте задачи (T1.8).',
].join('\n');

function fail(message) {
  process.stderr.write(`${message}\n\n${USAGE}\n`);
  process.exit(2);
}

const argv = process.argv.slice(2);
let deck = 'all';
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--help' || arg === '-h') {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  }
  if (arg === '--deck') {
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('-')) fail('не указано значение --deck');
    deck = value;
    i += 1;
    continue;
  }
  if (arg.startsWith('--deck=')) {
    deck = arg.slice('--deck='.length);
    continue;
  }
  fail(`неизвестный аргумент «${arg}»`);
}
if (!DECKS.includes(deck)) fail(`неизвестная дека «${deck}»: допустимо ${DECKS.join(', ')}`);

const vitest = resolve(ROOT, 'node_modules/vitest/vitest.mjs');
if (!existsSync(vitest)) {
  process.stderr.write(`vitest не найден: ${vitest}. Выполните pnpm install в корне репозитория.\n`);
  process.exit(1);
}

const args = [vitest, 'run', 'packages/verify/src/golden.test.ts'];
if (deck !== 'all') args.push('-t', `golden: ${deck}`);

process.stdout.write(`Обновляю golden-снимки: ${deck} (UPDATE_SNAPSHOTS=1)\n`);
const result = spawnSync(process.execPath, args, {
  cwd: ROOT,
  stdio: 'inherit',
  env: { ...process.env, UPDATE_SNAPSHOTS: '1' },
});
if (result.error !== undefined) {
  process.stderr.write(`Не удалось запустить vitest: ${result.error.message}\n`);
  process.exit(1);
}
process.exit(result.status ?? 1);
