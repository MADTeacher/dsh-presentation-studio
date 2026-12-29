#!/usr/bin/env node
/**
 * Исполняемый вход `prs` (`bin: { "prs": "./src/bin.ts" }`).
 *
 * Запускается напрямую Node 26 (type stripping, без сборки и без tsx):
 *   node packages/cli/src/bin.ts --help
 *
 * Сначала ставится resolve-хук `loader.ts` (`.js`→`.ts` в исходниках workspace
 * и `@prs/core`/`@prs/runtime` → `src/index.ts`), затем динамически
 * загружается `cli.ts` — статические импорты `@prs/core` в нём резолвятся уже
 * через хук. Любая необработанная ошибка загрузки/запуска — стек и код 3.
 *
 * @module bin
 */

import { registerWorkspaceLoader } from './loader.ts';

registerWorkspaceLoader();

let exitCode = 3;
try {
  const { main } = await import('./cli.ts');
  exitCode = await main(process.argv.slice(2));
} catch (error) {
  const text = error instanceof Error && typeof error.stack === 'string' && error.stack !== '' ? error.stack : String(error);
  process.stderr.write(`prs: внутренняя ошибка (неожиданное исключение)\n${text}\n`);
  exitCode = 3;
}
process.exitCode = exitCode;
