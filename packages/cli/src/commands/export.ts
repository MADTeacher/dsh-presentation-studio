/**
 * `prs export <root> [--html] [--pdf] [--allow-errors]` — экспорт деки через
 * `exportDeck(deck, compiled, { engine, targets, allowErrors, manifest })` из
 * T1.6a2 (контракт docs/tasks/T1.6.md).
 *
 * Сборка: `readDeck` → `compileDeck` с валидацией и lint (чтобы `allowErrors`
 * работал по реальным lint errors) → `renderThumbnails` (T1.8: `thumbnails/NN.png`
 * деки тем же рендерером, что `buildDeck`) → `buildManifest` → `exportDeck`.
 * Каталог `build/` не создаётся; пишутся `thumbnails/NN.png` деки (320×180,
 * только изменившиеся байты) и `export/<slug>/` с `deck.json` и `thumbnails/`.
 * При отказе `E300` (ошибки компиляции/lint без `--allow-errors`) миниатюры не
 * рендерятся — отказ не оставляет следов в деке.
 *
 * Если `exportDeck` ещё нет в `@prs/core` (T1.6a2 не слита), команда сообщает
 * об этом кодом 1 и ничего не пишет; после слияния T1.6a2 работает без правок.
 * L015 (theme/tokens.css) — ошибка lint уровня деки: без `--allow-errors`
 * экспорт отменяется до вызова `exportDeck` (он проверяет только lint слайдов).
 *
 * @module commands/export
 */

import { boolFlag, parseArgs, UsageError, type FlagSpec } from '../args.ts';
import {
  core,
  createLintAdapter,
  getExportDeck,
  getRenderThumbnails,
  makeValidateFn,
  readDeckTokensRaw,
  themeValidationIssues,
  type ExportTargetLike,
} from '../core.ts';
import type { Io } from '../io.ts';
import { displayPath } from '../output.ts';
import { printThemeIssues } from './shared.ts';

const FLAGS: readonly FlagSpec[] = [
  { name: 'html', kind: 'boolean' },
  { name: 'pdf', kind: 'boolean' },
  { name: 'allow-errors', kind: 'boolean' },
];

export async function runExport(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, FLAGS);
  if (parsed.positionals.length === 0) {
    throw new UsageError('не указан корень деки: prs export <root> [--html] [--pdf] [--allow-errors]');
  }
  if (parsed.positionals.length > 1) {
    throw new UsageError(`лишние аргументы: ${parsed.positionals.slice(1).join(' ')}`);
  }
  const root = parsed.positionals[0] as string;
  const wantHtml = boolFlag(parsed, 'html');
  const wantPdf = boolFlag(parsed, 'pdf');
  const allowErrors = boolFlag(parsed, 'allow-errors');
  const targets: ExportTargetLike[] =
    wantHtml || wantPdf ? [...(wantHtml ? (['html'] as const) : []), ...(wantPdf ? (['pdf'] as const) : [])] : ['html', 'pdf'];

  const exportDeck = getExportDeck();
  if (exportDeck === undefined) {
    throw new core.PresentationError({
      code: 'E300',
      message:
        'команда export требует exportDeck из @prs/core, но его ещё нет (T1.6a2 не слита в main). После слияния T1.6a2 команда заработает без изменений.',
      details: { missing: 'exportDeck', task: 'T1.6a2' },
    });
  }

  const engine = core.createEngine();
  try {
    const deck = core.readDeck(root);
    const lint = createLintAdapter();
    const tokensCss = readDeckTokensRaw(deck.root);

    if (!allowErrors) {
      const themeErrors = themeValidationIssues(deck.root).filter((issue) => issue.severity === 'error');
      if (themeErrors.length > 0) {
        printThemeIssues(io, themeErrors);
        io.err(
          `Экспорт остановлен: ошибок lint (L015): ${themeErrors.length}. Исправьте theme/tokens.css или передайте --allow-errors.\n`,
        );
        return 1;
      }
    }

    const compiled = await core.compileDeck(deck, {
      engine,
      validate: makeValidateFn(),
      ...(lint.fn !== undefined ? { lint: lint.fn } : {}),
      ...(tokensCss !== undefined ? { deckTokens: tokensCss } : {}),
    });
    // T1.8: `deck.json` ссылается на `thumbnails/NN.png`, а `exportDeck` копирует
    // миниатюры деки в экспорт. Рендерим их до экспорта (как buildDeck с
    // thumbnails: true), но только если экспорт не будет отклонён E300: отказ
    // не должен оставлять новых файлов в деке.
    const lintErrors = compiled.slides
      .flatMap((slide) => slide.lint)
      .filter((issue) => issue.severity === 'error').length;
    const willRefuse = !allowErrors && (compiled.errors.length > 0 || lintErrors > 0);
    const renderThumbnails = getRenderThumbnails();
    if (!willRefuse && renderThumbnails !== undefined) {
      await renderThumbnails(engine, compiled);
    }
    const manifest = core.buildManifest(deck, compiled);
    const result = await exportDeck(deck, compiled, { engine, targets, allowErrors, manifest });

    io.out(`Экспорт готов: ${displayPath(result.dir)}\n`);
    if (result.htmlPath !== undefined) io.out(`HTML: ${displayPath(result.htmlPath)}\n`);
    if (result.pdfPath !== undefined) io.out(`PDF: ${displayPath(result.pdfPath)} (страниц: ${result.pages ?? 0})\n`);
    return 0;
  } finally {
    await engine.close();
  }
}
