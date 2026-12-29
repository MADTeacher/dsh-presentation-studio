/**
 * Резолвер для запуска CLI без сборки (`node packages/cli/src/bin.ts`).
 *
 * `@prs/core` и `@prs/runtime` — workspace-пакеты без собранного JS: их
 * `exports` указывают на `src/index.ts`, а внутренние импорты написаны как
 * `./x.js` (так требует `moduleResolution: Bundler` в TS). Node 26 исполняет
 * `.ts` через type stripping, но сам по себе не переписывает `.js`→`.ts` и не
 * ищет `@prs/*` в `node_modules` CLI (у CLI нет внешних зависимостей, а
 * `pnpm exec prs` задаёт `NODE_PATH` только для своего шима). Поэтому `bin.ts`
 * до динамического импорта `cli.ts` ставит синхронные resolve-хуки
 * (`node:module.registerHooks`):
 *
 * - `@prs/core` → `packages/core/src/index.ts`, `@prs/runtime` → `packages/runtime/src/index.ts`;
 * - относительные импорты без расширения / с `.js` из исходников workspace
 *   (`./errors.js`, `../errors`) → тот же `.ts`-файл;
 * - всё остальное (внешние пакеты из `node_modules`, `node:*`) — обычно.
 *
 * Хуки не влияют на `node_modules` и не требуют зависимостей.
 *
 * @module loader
 */

import { registerHooks } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Workspace-пакеты, которые CLI/экспорт импортируют по имени. */
const WORKSPACE_ALIASES: Readonly<Record<string, string>> = {
  '@prs/core': resolve(here, '../../core/src/index.ts'),
  '@prs/runtime': resolve(here, '../../runtime/src/index.ts'),
};

let registered = false;

/** Регистрирует resolve-хуки один раз на процесс. */
export function registerWorkspaceLoader(): void {
  if (registered) return;
  registered = true;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const alias = WORKSPACE_ALIASES[specifier];
      if (alias !== undefined) return { url: pathToFileURL(alias).href, shortCircuit: true };

      const parent = context.parentURL ?? '';
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        parent.startsWith('file:') &&
        !parent.includes('/node_modules/') &&
        !specifier.endsWith('.ts')
      ) {
        const base = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
        for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
          try {
            return nextResolve(candidate, context);
          } catch {
            // пробуем следующий вариант; если ничего не подошло — обычная резолюция ниже
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}
