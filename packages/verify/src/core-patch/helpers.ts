import { expect } from 'vitest';

import {
  applyOps,
  parseSlide,
  type ApplyOptions,
  type ApplyResult,
  type Op,
  type PresentationError,
} from '@prs/core';

export const FILE = 'slides/03-t.html';

export function fm(layout = 'bullets'): string {
  return `---\nid: t\nlayout: ${layout}\ntitle: Доклад\n---\n`;
}

export function parse(source: string) {
  return parseSlide(source, { file: FILE });
}

export function apply(source: string, ops: readonly Op[], options?: ApplyOptions): Extract<ApplyResult, { ok: true }> {
  const result = applyOps(parse(source), ops, options);
  if (!result.ok) {
    throw new Error(`applyOps вернул ok:false: ${result.errors.map(String).join('; ')}`);
  }
  return result;
}

export function applyFailure(
  source: string,
  ops: readonly Op[],
  options: ApplyOptions & { validate: NonNullable<ApplyOptions['validate']> },
): Extract<ApplyResult, { ok: false }> {
  const result = applyOps(parse(source), ops, options);
  expect(result.ok).toBe(false);
  return result as Extract<ApplyResult, { ok: false }>;
}

export function throwsWithCode(source: string, ops: readonly Op[], code: string, options?: ApplyOptions): PresentationError {
  try {
    apply(source, ops, options);
  } catch (error) {
    expect((error as { code?: string }).code).toBe(code);
    return error as PresentationError;
  }
  throw new Error(`ожидалась ошибка ${code}, но applyOps прошёл`);
}

/** 1-based `{line, column}` of the first occurrence of `needle` in `source`. */
export function locOf(source: string, needle: string): { line: number; column: number } {
  const index = source.indexOf(needle);
  if (index === -1) throw new Error(`needle not found in source: ${needle}`);
  const before = source.slice(0, index).split('\n');
  return { line: before.length, column: (before[before.length - 1]?.length ?? 0) + 1 };
}
