/**
 * `lintDeck(root)` — lint целой деки для CLI (`prs lint`, T1.7) и фикстур (T1.8).
 *
 * Конвейер тот же, что у сборки: `readDeck` → `compileDeck` с
 * `validate: validateSlideAsFn()` и `lint: createLintFn()` (Mermaid/картинки —
 * через переданный или собственный `RenderEngine`); L015 считается **один раз на
 * деку** по `theme/tokens.css` (или `options.tokensCss`), а не в каждом слайде.
 *
 * Слайды с ошибками валидации (`E225`) компилятор не рендерит и не измеряет —
 * их issues берутся из `E225.details.issues` (error-issues валидации) и
 * `E225.details.warnings` (warn-issues: L014, L011 missing-language, L012
 * unknown-token — T1.5c), поэтому `prs lint` показывает и ошибки, и
 * предупреждения валидации на невалидных слайдах. Прочие ошибки компиляции
 * (`E6xx`, …) возвращаются в `errors` (lint-issues для них нет).
 *
 * T1.5c: при опции `slide` фильтруются и `errors`: остаются ошибки выбранного
 * слайда и deck-level ошибки (без привязки к слайду: `E219` темы, `E101` движка
 * и т.п.).
 *
 * Форма результата (контракт для T1.7/T1.8):
 * `{ issues, summary, slides, errors }`; `issues` — L015 (если есть) первыми,
 * затем issues слайдов в порядке деки, внутри слайда — сортировка `runRules`
 * (rule → elementId → message). `slides[i] = { id, file, layout, issues }`.
 *
 * @module lint/rules/deck
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { compileDeck } from '../../compile.js';
import { readDeck } from '../../deck.js';
import { createEngine, type RenderEngine } from '../../engine/index.js';
import type { PresentationError } from '../../errors.js';
import { sortIssues, summarize } from '../run.js';
import type { Issue, IssueSummary, Rule } from '../types.js';
import { validateSlideAsFn, type ValidationIssue } from '../../validate.js';
import { createLintFn, lintTokensCss } from './apply.js';

export interface LintDeckOptions {
  /** Готовый движок; без него `lintDeck` создаст свой и закроет в `finally`. */
  readonly engine?: RenderEngine | undefined;
  /** Только этот слайд (id); L015 (дека) остаётся в `issues` в любом случае. */
  readonly slide?: string | undefined;
  /** Набор правил (по умолчанию `allRules`). */
  readonly rules?: readonly Rule[] | undefined;
  /** Сырой `theme/tokens.css`; без него читается `<root>/theme/tokens.css`, если файл есть. */
  readonly tokensCss?: string | undefined;
}

export interface LintDeckSlide {
  readonly id: string;
  readonly file: string;
  readonly layout: string;
  readonly issues: Issue[];
}

export interface LintDeckResult {
  readonly issues: Issue[];
  readonly summary: IssueSummary;
  readonly slides: LintDeckSlide[];
  /** Ошибки компиляции/валидации (E225, E6xx, …) — не lint-issues. */
  readonly errors: PresentationError[];
}

const TOKENS_FILE = 'theme/tokens.css';

/** `ValidationIssue` (T1.2) → `Issue` (SPEC §7): только поля Issue, metrics копируются. */
function issueFromValidation(validation: ValidationIssue): Issue {
  const issue: Issue = {
    slideId: validation.slideId,
    rule: validation.rule,
    severity: validation.severity,
    message: validation.message,
    metrics: { ...validation.metrics },
  };
  if (validation.elementId !== undefined) issue.elementId = validation.elementId;
  return issue;
}

/** `slideId` ошибки компиляции: `details.slideId` (E225) или `file` одного из слайдов деки. */
function errorSlideId(error: PresentationError, deck: { readonly slides: readonly { readonly id: string; readonly file: string }[] }): string | undefined {
  const fromDetails = error.details?.['slideId'];
  if (typeof fromDetails === 'string') return fromDetails;
  if (error.file !== undefined) {
    const slide = deck.slides.find((item) => item.file === error.file);
    if (slide !== undefined) return slide.id;
  }
  return undefined;
}

/**
 * Lint деки в `root`. Движок: `options.engine` или новый `createEngine()`
 * (закрывается в `finally`). Mermaid рендерится без записи кэша (lint не пишет
 * в `build/`). Ошибки чтения деки (`E010`, …) бросаются как обычно.
 */
export async function lintDeck(root: string, options: LintDeckOptions = {}): Promise<LintDeckResult> {
  const deck = readDeck(root);
  let tokensCss = options.tokensCss;
  if (tokensCss === undefined) {
    const tokensPath = join(deck.root, 'theme', 'tokens.css');
    if (existsSync(tokensPath)) tokensCss = readFileSync(tokensPath, 'utf8').replace(/^\uFEFF/, '');
  }

  const ownEngine = options.engine === undefined;
  const engine = options.engine ?? createEngine();
  try {
    const lint = createLintFn({
      ...(options.rules !== undefined ? { rules: options.rules } : {}),
    });
    const compiled = await compileDeck(deck, {
      engine,
      validate: validateSlideAsFn(),
      lint,
      ...(tokensCss !== undefined ? { deckTokens: tokensCss } : {}),
    });

    // Слайды с ошибками валидации пропущены компилятором: их issues — из
    // E225.details.issues (error) + E225.details.warnings (warn, T1.5c).
    const validationBySlide = new Map<string, Issue[]>();
    for (const error of compiled.errors) {
      if (error.code !== 'E225') continue;
      for (const key of ['issues', 'warnings'] as const) {
        const raw: unknown = error.details?.[key];
        if (!Array.isArray(raw)) continue;
        for (const item of raw) {
          const issue = issueFromValidation(item as ValidationIssue);
          const list = validationBySlide.get(issue.slideId) ?? [];
          list.push(issue);
          validationBySlide.set(issue.slideId, list);
        }
      }
    }
    for (const [slideId, list] of validationBySlide) validationBySlide.set(slideId, sortIssues(list));

    const compiledById = new Map(compiled.slides.map((item) => [item.slide.id, item] as const));
    const allSlides: LintDeckSlide[] = deck.slides.map((slide) => {
      const compiledSlide = compiledById.get(slide.id);
      if (compiledSlide !== undefined) {
        return { id: slide.id, file: slide.file, layout: slide.layout, issues: compiledSlide.lint };
      }
      return {
        id: slide.id,
        file: slide.file,
        layout: slide.layout,
        issues: validationBySlide.get(slide.id) ?? [],
      };
    });
    const slides = options.slide === undefined ? allSlides : allSlides.filter((slide) => slide.id === options.slide);

    // L015 — один раз на деку (не на слайд); в lint слайдов tokensCss не передаётся.
    const includeTheme = options.rules === undefined || options.rules.some((rule) => rule.id === 'L015');
    const themeIssues =
      includeTheme && tokensCss !== undefined
        ? lintTokensCss(tokensCss, { file: TOKENS_FILE, slideId: TOKENS_FILE })
        : [];

    const issues: Issue[] = [...themeIssues];
    for (const slide of slides) issues.push(...slide.issues);

    // T1.5c: errors фильтруются по опции slide; deck-level ошибки остаются всегда.
    const errors =
      options.slide === undefined
        ? [...compiled.errors]
        : compiled.errors.filter((error) => {
            const slideId = errorSlideId(error, deck);
            return slideId === undefined || slideId === options.slide;
          });

    return {
      issues,
      summary: summarize(issues),
      slides,
      errors,
    };
  } finally {
    if (ownEngine) await engine.close();
  }
}
