/**
 * Адаптер правил T1.5b к компилятору T1.3 (`LintInput` / `LintFn` из `compile.ts`).
 *
 * `compileDeck(deck, { validate: validateSlideAsFn(), lint: createLintFn(), ... })`
 * — компилятор передаёт `{ slide, staticHtml, measurements, codeLines, images, tokens }`;
 * адаптер собирает `RuleContext` (`layout`, `constraints` из `getLayout(layout)`,
 * `tokens`) и расширенный контекст правил (слайд, HTML, codeLines, images,
 * validation, tokensCss), затем запускает `runRules(allRules, …)`.
 *
 * Без `measurements` (компиляция с `measure: false`) выполняются только правила,
 * не зависящие от DOM-геометрии: L006, L008, L011, L012, L015, L016, L017, L018.
 *
 * @module lint/rules/apply
 */

import type { LintFn, LintInput } from '../../compile.js';
import { getLayout } from '../../layouts/index.js';
import { validateSlide, validateTokensCss } from '../../validate.js';
import type { Measurements } from '../measure.js';
import { runRules } from '../run.js';
import type { Issue, Rule, RuleContext } from '../types.js';
import type { LintRuleContext } from './context.js';
import { allRules, getRule } from './registry.js';

/** Правила, которым нужны DOM-измерения (`Measurements`). Остальные работают и без них. */
export const DOM_RULE_IDS: readonly string[] = [
  'L001',
  'L002',
  'L003',
  'L004',
  'L005',
  'L007',
  'L009',
  'L010',
  'L013',
  'L014',
];

/** Пустые измерения для правил, которым DOM не нужен (компиляция без `measure`). */
const EMPTY_MEASUREMENTS: Measurements = {
  canvas: { width: 1920, height: 1080 },
  fontsStatus: 'loaded',
  rootFound: false,
  elements: [],
};

export interface CreateLintFnOptions {
  /** Набор правил (по умолчанию `allRules`). */
  readonly rules?: readonly Rule[] | undefined;
  /**
   * Сырой `theme/tokens.css` для L015. `lintDeck` его не передаёт (L015 считается
   * один раз на деку); при прямом использовании `createLintFn({ tokensCss })`
   * L015 будет в каждом слайде.
   */
  readonly tokensCss?: string | undefined;
  /** Имя файла для L015; по умолчанию `theme/tokens.css`. */
  readonly tokensFile?: string | undefined;
}

/**
 * Собрать контекст правила из входа компилятора: `layout`, `constraints`
 * (`getLayout(layout)?.constraints`, T1.2), `tokens` + данные T1.3/T1.2.
 * `validateSlide` вызывается один раз на слайд и кладётся в `ctx.validation`.
 */
export function buildLintContext(input: LintInput, options: CreateLintFnOptions = {}): LintRuleContext {
  const layout = input.slide.layout;
  const def = getLayout(layout);
  const validation = validateSlide(input.slide, layout);
  const ctx: LintRuleContext = {
    layout,
    constraints: def?.constraints ?? {},
    tokens: input.tokens,
    slide: input.slide,
    html: input.staticHtml,
    codeLines: input.codeLines,
    images: input.images,
    validation,
    ...(options.tokensCss !== undefined
      ? {
          tokensCss: options.tokensCss,
          tokenIssues: validateTokensCss(options.tokensCss, {
            slideId: input.slide.id,
            file: options.tokensFile ?? 'theme/tokens.css',
          }),
        }
      : {}),
    ...(options.tokensFile !== undefined ? { tokensFile: options.tokensFile } : {}),
  };
  return ctx;
}

/**
 * Применить правила к одному слайду, скомпилированному `compileDeck`
 * (`LintInput` T1.3 → отсортированные `Issue[]`). Чистая синхронная функция.
 */
export function lintCompiledSlide(input: LintInput, options: CreateLintFnOptions = {}): Issue[] {
  const rules = options.rules ?? allRules;
  const ctx = buildLintContext(input, options);
  const measurements = input.measurements;
  const applicable =
    measurements !== undefined ? rules : rules.filter((rule) => !DOM_RULE_IDS.includes(rule.id));
  return runRules(applicable, measurements ?? EMPTY_MEASUREMENTS, ctx, input.slide.id);
}

/**
 * `LintFn` для инъекции в `compileDeck` / `buildDeck`:
 * `const lint = createLintFn(); compileDeck(deck, { validate: validateSlideAsFn(), lint, engine })`.
 */
export function createLintFn(options: CreateLintFnOptions = {}): LintFn {
  return (input: LintInput) => lintCompiledSlide(input, options);
}

export interface LintTokensCssOptions {
  /** Имя файла в issues; по умолчанию `theme/tokens.css`. */
  readonly file?: string | undefined;
  /** `slideId` в issues; по умолчанию `theme/tokens.css`. */
  readonly slideId?: string | undefined;
  /** Правило (по умолчанию L015); для тестового шва. */
  readonly rule?: Rule | undefined;
}

/**
 * L015 для сырого `theme/tokens.css` — тот же прокси к `validateTokensCss`, что
 * и правило L015, но без слайда (используется `lintDeck` один раз на деку).
 */
export function lintTokensCss(css: string, options: LintTokensCssOptions = {}): Issue[] {
  const file = options.file ?? 'theme/tokens.css';
  const slideId = options.slideId ?? 'theme/tokens.css';
  const rule = options.rule ?? getRule('L015');
  if (rule === undefined) return [];
  const ctx: RuleContext & { tokensCss: string; tokensFile: string } = {
    layout: '',
    constraints: {},
    tokens: {},
    tokensCss: css,
    tokensFile: file,
  };
  return runRules([rule], EMPTY_MEASUREMENTS, ctx, slideId);
}
