/**
 * Публичный вход правил lint T1.5b: реестр (`allRules`, `getRule`), адаптеры
 * компилятора (`createLintFn`, `lintCompiledSlide`) и `lintDeck` (CLI/фикстуры).
 * Правила — `./l001…l017-*.ts`, реестр — `./registry.ts`.
 *
 * @module lint/rules
 */

export { RULE_IDS, allRules, getRule, getRules } from './registry.js';
export {
  DOM_RULE_IDS,
  buildLintContext,
  createLintFn,
  lintCompiledSlide,
  lintTokensCss,
} from './apply.js';
export type { CreateLintFnOptions, LintTokensCssOptions } from './apply.js';
export { lintDeck } from './deck.js';
export type { LintDeckOptions, LintDeckResult, LintDeckSlide } from './deck.js';
export { validateSlideAsFn, createValidateFn } from '../../validate.js';
export { enclosingSlot, slotWidthPx, tableSlotWidth } from './context.js';
export type { LintRuleContext } from './context.js';
