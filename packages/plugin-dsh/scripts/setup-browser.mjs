/**
 * Installs the Playwright Chromium build used by Presentation Studio (T7.1).
 *
 * `playwright` is a runtime dependency of `@madteacher/dsh-presentation-studio`, but the browser
 * itself is NOT downloaded by `pnpm install` (no `postinstall`/install script,
 * `allowBuilds` is not touched — pnpm 11/12 blocks dependency scripts anyway).
 * Run this script once after installing the bundle, or simply rely on the
 * shared Playwright cache when it already has the pinned Chromium revision:
 *
 *   node "<profile>/node_modules/@madteacher/dsh-presentation-studio/scripts/setup-browser.mjs"
 *   # or: pnpm --dir <profile> run setup:browser   (package script)
 *
 * It is idempotent: when `chromium.executablePath()` already exists the script
 * prints the path and exits 0 without touching the network. Otherwise it runs
 * `<playwright>/cli.js install chromium` with `process.execPath`, so it works
 * both under a normal Node and under the Electron-node runtime of DSH Desktop
 * (`ELECTRON_RUN_AS_NODE=1` is set for the child; the Electron binary then
 * behaves as Node). No global `playwright`/`pnpm` is required: only this
 * package's own `node_modules` and `process.execPath`.
 *
 * The engine (`packages/core/src/engine`) launches only Playwright's Chromium
 * (`chromium.launch({ headless: true })`, no `channel`/`executablePath`), so
 * system Edge/Chrome and any Electron bundled by DSH are deliberately not used.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);

function fail(message) {
  console.error('setup-browser: ' + message);
  process.exitCode = 1;
}

/** Prints the expected Chromium executable and whether it is present on disk. */
function reportChromium(chromium) {
  let executable;
  try {
    executable = chromium.executablePath();
  } catch (error) {
    fail('не удалось определить путь Chromium: ' + (error && error.message ? error.message : String(error)));
    return false;
  }
  const present = typeof executable === 'string' && executable !== '' && existsSync(executable);
  console.log('Chromium: ' + String(executable));
  console.log('exists: ' + String(present));
  return present;
}

async function main() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (error) {
    fail(
      'не удалось загрузить playwright из node_modules пакета: ' +
        (error && error.message ? error.message : String(error)) +
        '. Установите зависимости пакета (pnpm install в профиле/checkout).',
    );
    return;
  }

  if (reportChromium(chromium)) {
    console.log('Chromium уже установлен — установка не требуется (no-op).');
    return;
  }

  let cli;
  try {
    cli = join(dirname(require.resolve('playwright/package.json')), 'cli.js');
  } catch (error) {
    fail(
      'не найден пакет playwright: ' +
        (error && error.message ? error.message : String(error)) +
        '. Установите зависимости пакета (pnpm install в профиле/checkout).',
    );
    return;
  }
  if (!existsSync(cli)) {
    fail('не найден CLI playwright: ' + cli);
    return;
  }

  console.log('Chromium для Playwright не найден; запускаю: playwright install chromium');
  const env = { ...process.env };
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  const result = spawnSync(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit', env });
  if (result.error) {
    fail('не удалось запустить установку Chromium: ' + result.error.message);
    return;
  }
  if (result.status !== 0) {
    fail('playwright install chromium завершился с кодом ' + String(result.status) + (result.signal ? ' (' + result.signal + ')' : ''));
    process.exitCode = result.status ?? 1;
    return;
  }

  if (!reportChromium(chromium)) {
    fail('Chromium не найден после установки: ' + String(chromium.executablePath()) + '. Проверьте сеть/права и повторите запуск.');
    return;
  }
  console.log('Chromium установлен.');
}

try {
  await main();
} catch (error) {
  fail(error && error.message ? error.message : String(error));
}
