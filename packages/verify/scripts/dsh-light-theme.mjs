/**
 * T5.5 M3 — эталон светлой темы DSH для стендов verify (editor-shots, history-shots,
 * live-shots и все браузерные стенды на `PAGE_STAND_HTML`).
 *
 * Источник значений (снято 2026-12-27 с установленного DSH):
 *   `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\app.asar`
 *   → `src/styles/design-platform.css` → блок светлой темы
 *   `body{--dsw-static-amber-100:#fef5e7; … }` (до `body[data-ds-dark-theme]{…}`).
 *   Alias-токены разрешены через `var(--dsw-static-…)` из того же блока:
 *     bg-base / bg-layer-1 / bg-layer-2 = neutral-bluish-00 = #ffffff
 *     bg-overlay                        = neutral-bluish-150 = #e9ecf2
 *     border-l1 = #0000000a, border-l2 = #0000001a (literal)
 *     brand-primary / label-primary     = neutral-bluish-1000 = #0f1115
 *     label-secondary                   = neutral-bluish-700  = #61666b
 *     state-error-primary               = red-600             = #ec1313
 *     state-warn-primary                = amber-500           = #f59e0b
 *     state-success-primary             = green-500           = #22c55e
 *     state-idle-primary                = neutral-300         = #d4d4d4
 *   Проверка идентичности — `packages/verify/src/plugin/client-tokens.test.ts`
 *   (читает app.asar, если он есть на машине; в CI без asar сверяется с эталоном).
 *
 * ВАЖНО: это НЕ значения «стендовой» палитры T4.x/T5.4 (#2563eb/#15803d/#b45309/#7c3aed
 * и серые #f6f7f9/#eef0f3/#e5e8ec/#e2e5e9/#c9ced6) — те маскировали дефекты контраста
 * и «белое на белом» на живых токенах DSH. Стенды обязаны использовать ЭТИ значения.
 */

/** Откуда снят эталон (для комментария/отчёта; путь не используется во время работы тестов). */
export const DSH_LIGHT_THEME_SOURCE = {
  app: 'DeepSeek Harness (resources/app.asar)',
  file: 'src/styles/design-platform.css',
  block: 'body{…} (light; before body[data-ds-dark-theme]{…})',
  captured: '2026-12-27',
};

/**
 * Светлая тема DSH: alias-токены, которые реально использует клиент Presentation Studio.
 * Значения — ровно то, что `getComputedStyle` отдаёт в живом DSH light (hex как в app.asar).
 * @type {Readonly<Record<string, string>>}
 */
export const DSH_LIGHT_THEME = Object.freeze({
  '--dsw-alias-bg-base': '#ffffff',
  '--dsw-alias-bg-layer-1': '#ffffff',
  '--dsw-alias-bg-layer-2': '#ffffff',
  '--dsw-alias-bg-overlay': '#e9ecf2',
  '--dsw-alias-border-l1': '#0000000a',
  '--dsw-alias-border-l2': '#0000001a',
  '--dsw-alias-brand-primary': '#0f1115',
  '--dsw-alias-label-primary': '#0f1115',
  '--dsw-alias-label-secondary': '#61666b',
  '--dsw-alias-state-error-primary': '#ec1313',
  '--dsw-alias-state-warn-primary': '#f59e0b',
  '--dsw-alias-state-success-primary': '#22c55e',
  '--dsw-alias-state-idle-primary': '#d4d4d4',
});

/**
 * CSS-декларации токенов для `:root { … }` стенда (каждая строка с отступом).
 * @param {string} [indent]
 * @returns {string}
 */
export function dshLightThemeCss(indent = '  ') {
  return Object.entries(DSH_LIGHT_THEME)
    .map(([name, value]) => `${indent}${name}: ${value};`)
    .join('\n');
}
