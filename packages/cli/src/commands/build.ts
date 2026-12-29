/**
 * `prs build <root> [--no-thumbnails] [--no-manifest]` — собрать деку через
 * `buildDeck` (T1.3/T1.4). Манифест и миниатюры включены по умолчанию:
 * `manifest: !noManifest`, `thumbnails: !noThumbnails`; движок один на процесс
 * и закрывается в `finally`.
 *
 * Код выхода 1 — при ошибках компиляции (включая ошибки валидации E225 и
 * ошибки L015 в theme/tokens.css — по SPEC §7 они ошибки компиляции). Lint
 * errors DOM-правил сами по себе код не меняют: они видны в счётчике и в
 * `prs lint`.
 *
 * @module commands/build
 */

import { boolFlag, parseArgs, UsageError, type FlagSpec } from '../args.ts';
import { core, createLintAdapter, makeValidateFn, themeValidationIssues } from '../core.ts';
import type { Io } from '../io.ts';
import { formatDuration } from '../output.ts';
import { printErrors, printThemeIssues } from './shared.ts';

const FLAGS: readonly FlagSpec[] = [
  { name: 'no-thumbnails', kind: 'boolean' },
  { name: 'no-manifest', kind: 'boolean' },
];

export async function runBuild(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, FLAGS);
  if (parsed.positionals.length === 0) {
    throw new UsageError('не указан корень деки: prs build <root> [--no-thumbnails] [--no-manifest]');
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`лишние аргументы: ${parsed.positionals.slice(1).join(' ')}`);
  }
  const root = parsed.positionals[0] as string;
  const wantThumbnails = !boolFlag(parsed, 'no-thumbnails');
  const wantManifest = !boolFlag(parsed, 'no-manifest');

  const engine = core.createEngine();
  try {
    const lint = createLintAdapter();
    const result = await core.buildDeck(root, {
      engine,
      manifest: wantManifest,
      thumbnails: wantThumbnails,
      validate: makeValidateFn(),
      ...(lint.fn !== undefined ? { lint: lint.fn } : {}),
    });

    const compiled = result.compiled;
    const lintIssues = compiled.slides.flatMap((slide) => slide.lint);
    const lintErrors = lintIssues.filter((issue) => issue.severity === 'error').length;
    const lintWarnings = lintIssues.filter((issue) => issue.severity === 'warn').length;

    const compileErrors = compiled.errors;
    // T1.3b: compileDeck валидирует theme/tokens.css и кладёт E219 в
    // compiled.errors; на более старом ядре E219 в errors нет — тогда L015
    // считаем здесь. Одна и та же ошибка не должна попадать в счётчик дважды.
    const tokenErrors = compileErrors.some((error) => error.code === 'E219')
      ? []
      : themeValidationIssues(result.deck.root).filter((issue) => issue.severity === 'error');

    printErrors(io, compileErrors);
    printThemeIssues(io, tokenErrors);
    for (const warning of result.deck.warnings) io.err(`${warning.code}  ${warning.message}\n`);

    const errorCount = compileErrors.length + tokenErrors.length;
    const warningCount = lintWarnings + result.deck.warnings.length;

    io.out(`Дека «${result.deck.title}» (${result.deck.id}): ${result.deck.root}\n`);
    io.out(`Слайдов: ${result.deck.slides.length}, собрано: ${compiled.slides.length}\n`);
    io.out(`Ошибок компиляции: ${errorCount}, ошибок lint: ${lintErrors}, предупреждений: ${warningCount}\n`);
    io.out(`Записано файлов: ${result.written.length}\n`);
    io.out(`Время: ${formatDuration(result.report.timingsMs['build'] ?? compiled.timingsMs['total'] ?? 0)}\n`);
    return errorCount > 0 ? 1 : 0;
  } finally {
    await engine.close();
  }
}
