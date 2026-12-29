/**
 * `prs lint <root> [--json] [--slide id]` — проверить деку.
 *
 * Основной путь — `lintDeck(root, { engine, slide? })` из T1.5b (если слита):
 * она сама считает L015 на деку, прогоняет L001–L017 и возвращает issues
 * невалидных слайдов из E225. Пока T1.5b нет, используется тот же конвейер
 * вручную: `validateSlide` + `compileDeck` с `LintFn` по реестру (если он есть)
 * или без правил. Ошибки валидации (L006/L012/L014) и L015 показываются и в
 * этом режиме; DOM-правила подключаются вместе с T1.5b.
 *
 * Код выхода: 1 — есть ошибки lint/компиляции; 0 — чисто или только warn.
 *
 * @module commands/lint
 */

import { boolFlag, parseArgs, stringFlag, UsageError, type FlagSpec } from '../args.ts';
import {
  core,
  createLintAdapter,
  getLintDeck,
  lintThemeIssues,
  makeValidateFn,
  readDeckTokensRaw,
  toIssue,
  type ErrorLike,
  type IssueLike,
  type LoadedDeckLike,
  type RenderEngineLike,
} from '../core.ts';
import type { Io } from '../io.ts';
import { formatIssuesTable, formatSummary } from '../output.ts';
import { printErrors, slideNotFound } from './shared.ts';

const FLAGS: readonly FlagSpec[] = [
  { name: 'json', kind: 'boolean' },
  { name: 'slide', kind: 'value' },
];

interface LintCollection {
  readonly issues: readonly IssueLike[];
  readonly errors: readonly ErrorLike[];
  readonly slideCount: number;
}

/** Ошибка относится к выбранному слайду (E225 — по details.slideId, остальные — по file). */
function belongsToSlide(error: ErrorLike, slideId: string, slideFile: string): boolean {
  const details = error.details;
  if (details !== undefined && details['slideId'] === slideId) return true;
  if (error.file === slideFile) return true;
  return error.file === undefined && (details === undefined || details['slideId'] === undefined);
}

/**
 * Резервный lint без `lintDeck` (T1.5b ещё не слита): ошибки валидации —
 * напрямую из `validateSlide`, DOM-правила — из `createLintFn`/реестра, если
 * они уже есть. L015 считается один раз на деку.
 */
async function lintViaCompile(
  deck: LoadedDeckLike,
  engine: RenderEngineLike,
  slideId: string | undefined,
): Promise<LintCollection> {
  const tokensCss = readDeckTokensRaw(deck.root);
  const themeIssues = lintThemeIssues(deck.root);
  const lint = createLintAdapter();
  const compiled = await core.compileDeck(deck, {
    engine,
    validate: makeValidateFn(),
    ...(lint.fn !== undefined ? { lint: lint.fn } : {}),
    ...(tokensCss !== undefined ? { deckTokens: tokensCss } : {}),
  });
  const compiledById = new Map(compiled.slides.map((item) => [item.slide.id, item] as const));
  const selected = slideId === undefined ? deck.slides : deck.slides.filter((slide) => slide.id === slideId);

  const issues: IssueLike[] = [...themeIssues];
  for (const slide of selected) {
    const item = compiledById.get(slide.id);
    const validation = core.validateSlide(slide, slide.layout).map(toIssue);
    const slideIssues = lint.fn !== undefined ? (item?.lint ?? validation) : validation;
    issues.push(...core.sortIssues(slideIssues));
  }

  let errors: readonly ErrorLike[] = compiled.errors;
  if (slideId !== undefined) {
    const file = selected[0]?.file;
    if (file !== undefined) errors = errors.filter((error) => belongsToSlide(error, slideId, file));
  }
  return { issues, errors, slideCount: selected.length };
}

async function collectLint(root: string, engine: RenderEngineLike, slideId: string | undefined): Promise<LintCollection> {
  const deck = core.readDeck(root);
  if (slideId !== undefined && !deck.slides.some((slide) => slide.id === slideId)) throw slideNotFound(deck, slideId);

  const lintDeck = getLintDeck();
  if (lintDeck !== undefined) {
    const result = await lintDeck(root, { engine, ...(slideId !== undefined ? { slide: slideId } : {}) });
    let errors: readonly ErrorLike[] = result.errors;
    if (slideId !== undefined) {
      const target = deck.slides.find((slide) => slide.id === slideId);
      if (target !== undefined) errors = errors.filter((error) => belongsToSlide(error, slideId, target.file));
    }
    return {
      issues: result.issues,
      errors,
      slideCount: slideId === undefined ? deck.slides.length : 1,
    };
  }
  return lintViaCompile(deck, engine, slideId);
}

export async function runLint(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, FLAGS);
  if (parsed.positionals.length === 0) {
    throw new UsageError('не указан корень деки: prs lint <root> [--json] [--slide id]');
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`лишние аргументы: ${parsed.positionals.slice(1).join(' ')}`);
  }
  const root = parsed.positionals[0] as string;
  const slideId = stringFlag(parsed, 'slide');
  const asJson = boolFlag(parsed, 'json');

  const engine = core.createEngine();
  try {
    const { issues, errors, slideCount } = await collectLint(root, engine, slideId);
    const lintErrors = issues.filter((issue) => issue.severity === 'error').length;
    const lintWarnings = issues.filter((issue) => issue.severity === 'warn').length;
    // T1.3b: compileDeck тоже валидирует theme/tokens.css и кладёт E219 в
    // compiled.errors; lintDeck отдаёт ту же проблему как L015. В таблице/JSON
    // она уже есть — E219 не печатаем и не считаем вторым разом.
    const compileErrors = errors.filter((error) => error.code !== 'E219');
    // E225 (агрегат ошибок валидации) несёт свои issues в details — они уже в
    // `issues`; остальные ошибки компиляции (E6xx, E101, …) учитываются отдельно.
    const extraErrors = compileErrors.filter((error) => error.code !== 'E225').length;
    const errorCount = lintErrors + extraErrors;

    printErrors(io, compileErrors);
    if (asJson) {
      io.out(`${JSON.stringify(issues, null, 2)}\n`);
      io.err(`${formatSummary(errorCount, lintWarnings)}\n`);
    } else {
      io.out(`${formatIssuesTable(issues)}\n`);
      io.out(`Слайдов: ${slideCount}\n`);
      io.out(`${formatSummary(errorCount, lintWarnings)}\n`);
    }
    return errorCount > 0 ? 1 : 0;
  } finally {
    await engine.close();
  }
}
