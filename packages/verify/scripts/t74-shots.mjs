#!/usr/bin/env node
/**
 * T7.4 — генератор иллюстративных скриншотов этапа 7 для отчёта T7.4:
 * рамки выделения/правки из токенов DSH и compare/zoom с РЕАЛЬНЫМИ
 * 1280-миниатюрами, которые штатно строит и коммитит хост (без ручного сида,
 * как было на стенде T5.5). Пишет `docs/reports/img/stage-7/T7.4/`.
 *
 * ВАЖНО: это НЕ живой DSH. Снимается реальный `dist/client.js` на стенде полной
 * страницы (`openHistoryStand`, живая светлая тема DSH из `PAGE_STAND_HTML`),
 * реальный `DeckService` / `runUiCommand` и реальный git-репозиторий temp-деки
 * (`seedHistoryDeck` → `openDeck`/`commitSource` → `thumbnails/large/**`).
 *
 * Использование:
 *   node packages/verify/scripts/t74-shots.mjs
 * Пишет `docs/reports/img/stage-7/T7.4/NN-<state>-<w>x<h>.png` для состояний
 * 01-selection-frame-tokens, 02-editing-frame-tokens, 03-compare-grid-hires,
 * 04-compare-zoom-hires (1440×900) и 05-compare-zoom-hires (1280×800).
 * Chromium ставится `npm run setup:browser`.
 *
 * Сам скрипт — тонкая обёртка: он запускает через Vitest
 * (`t74-shots.runner.test.mjs`) настоящий host-код (TypeScript), который в
 * plain Node не импортируется. Код выхода 1 — ошибка сборки/браузера/записи.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CONFIG = join(ROOT, 'packages', 'verify', 'scripts', 't74-shots.vitest.config.ts');
const VITEST = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');

if (!existsSync(VITEST)) {
  console.error('t74-shots: не найден node_modules/vitest/vitest.mjs — выполните pnpm install');
  process.exit(1);
}
console.log('t74-shots: реальный dist/client.js + реальный host + temp git-дека + живые токены DSH (стенд) → docs/reports/img/stage-7/T7.4');
const result = spawnSync(process.execPath, [VITEST, 'run', '--config', CONFIG], { cwd: ROOT, stdio: 'inherit' });
process.exitCode = typeof result.status === 'number' ? result.status : 1;
