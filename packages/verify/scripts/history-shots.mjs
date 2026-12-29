#!/usr/bin/env node
/**
 * T5.5 — генератор иллюстративных скриншотов этапа 5 по фиксам rev-ux5b
 * (M1 compare zoom на hi-res 1280 px, M2 контраст, M3 живая палитра DSH;
 * m1–m6, m10–m14). Пишет `docs/reports/img/stage-5/T5.5/`.
 *
 * ВАЖНО: это НЕ живой DSH. Снимается реальный `dist/client.js` на стенде полной
 * страницы (`openHistoryStand`, локальный HTTP-сервер отдаёт настоящие
 * миниатюры коммитов через реальные маршруты хоста), реальный `DeckService` /
 * `runUiCommand` и реальный git-репозиторий temp-деки с seed-историей
 * (`deck: created` → `manual:` → `agent:` → `export:` → `external:`), второй
 * сессией — 60 коммитов с 2 служебными (`manual: thumbnails`), два notice и
 * detached HEAD, и настоящими PNG-миниатюрами. DSH-токены темы на стенде заданы
 * РЕАЛЬНЫМИ значениями светлой темы DSH (`./dsh-light-theme.mjs`, снято с `app.asar`
 * → `design-platform.css` → блок light `body{…}`); в приложении они приходят из той же
 * темы DSH. Дополнительно: 17–19 — ключевые состояния editor-page (выделенный слайд,
 * правка в канве с пилюлей «Правка в канве…» и подсказкой, вкладка «Код»).
 *
 * Использование:
 *   node packages/verify/scripts/history-shots.mjs
 * Пишет `docs/reports/img/stage-5/T5.5/NN-<state>-<w>x<h>.png` для состояний
 * 01-history-list, 02-history-diff, 03-restore-confirm, 04-restore-done,
 * 05-variants, 06-variant-switched, 07-compare, 07b-compare-diff,
 * 08-compare-zoom, 09-git-busy-locked, 10-external-notice, 11-git-unavailable,
 * 12-service-list, 13-service-detail, 14-show-more, 14b-show-more-indicator,
 * 14c-show-more-loaded, 15-two-notices, 16-detached в 1280×800 и 1440×900.
 * Chromium ставится `npm run setup:browser`.
 *
 * Сам скрипт — тонкая обёртка: он запускает через Vitest (`scripts/history-shots.runner.test.mjs`)
 * настоящий host-код (TypeScript), который в plain Node не импортируется.
 * Код выхода 1 — ошибка сборки/браузера/записи.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const CONFIG = join(ROOT, 'packages', 'verify', 'scripts', 'history-shots.vitest.config.ts');
const VITEST = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');

if (!existsSync(VITEST)) {
  console.error('history-shots: не найден node_modules/vitest/vitest.mjs — выполните pnpm install');
  process.exit(1);
}
console.log('history-shots: реальный dist/client.js + реальный host + temp git-дека + живая палитра DSH (стенд, не живой DSH) → docs/reports/img/stage-5/T5.5');
const result = spawnSync(process.execPath, [VITEST, 'run', '--config', CONFIG], { cwd: ROOT, stdio: 'inherit' });
process.exitCode = typeof result.status === 'number' ? result.status : 1;
