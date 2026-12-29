/**
 * Общие помощники команд: «слайд не найден» и печать ошибок/предупреждений.
 *
 * @module commands/shared
 */

import { core, type ErrorLike, type LoadedDeckLike, type ValidationIssueLike } from '../core.ts';
import type { Io } from '../io.ts';
import { formatError } from '../output.ts';

/** E010: слайд с запрошенным id не найден; перечисляет доступные id. */
export function slideNotFound(deck: LoadedDeckLike, slideId: string): ErrorLike {
  const available = deck.slides.map((slide) => slide.id);
  return new core.PresentationError({
    code: 'E010',
    message:
      available.length > 0
        ? `слайд «${slideId}» не найден в деке «${deck.id}»; доступные id: ${available.join(', ')}`
        : `слайд «${slideId}» не найден: в деке «${deck.id}» нет слайдов`,
    details: { slide: slideId, available },
  });
}

/** Печатает `PresentationError` в stderr по одному в строке. */
export function printErrors(io: Io, errors: readonly ErrorLike[]): void {
  for (const error of errors) io.err(`${formatError(error)}\n`);
}

/** Печатает ошибки `theme/tokens.css` (L015) с позициями file:line:col и кодом E219. */
export function printThemeIssues(io: Io, issues: readonly ValidationIssueLike[]): void {
  for (const issue of issues) {
    const error = new core.PresentationError({
      code: issue.code,
      file: issue.file,
      line: issue.line,
      column: issue.column,
      message: issue.message,
      details: { rule: issue.rule },
    });
    io.err(`${formatError(error)}\n`);
  }
}
