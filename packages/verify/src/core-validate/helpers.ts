import { expect } from 'vitest';

import {
  parseSlide,
  slideFromParsed,
  type ParsedSlide,
  type Slide,
  type ValidationIssue,
} from '@prs/core';

let counter = 0;

export interface SlideSourceOptions {
  readonly id?: string;
  readonly title?: string;
}

/** Whole slide source with front matter (5 lines: `---`, id, layout, title, `---`); body starts on line 6. */
export function slideSource(layout: string, body: string, options: SlideSourceOptions = {}): string {
  counter += 1;
  const id = options.id ?? `s${counter}`;
  const title = options.title ?? 'Тест';
  return `---\nid: ${id}\nlayout: ${layout}\ntitle: ${title}\n---\n${body}`;
}

export function parsedOf(source: string, file = 'slides/01-test.html'): ParsedSlide {
  return parseSlide(source, { file });
}

export function slideFromSource(source: string, file = 'slides/01-test.html'): Slide {
  return slideFromParsed(parseSlide(source, { file }), { index: 0, file });
}

/** Builds a `Slide` for an inline body (front matter is generated). */
export function slideOf(layout: string, body: string, options: SlideSourceOptions = {}): Slide {
  return slideFromSource(slideSource(layout, body, options));
}

/** 1-based position of the first occurrence of `needle` in `source`. */
export function locOf(source: string, needle: string): { line: number; column: number } {
  const index = source.indexOf(needle);
  if (index === -1) throw new Error(`needle not found in source: ${needle}`);
  const before = source.slice(0, index).split('\n');
  return { line: before.length, column: (before[before.length - 1]?.length ?? 0) + 1 };
}

/** Asserts that an issue points at the first occurrence of `needle` in `source`. */
export function expectAt(issue: ValidationIssue | undefined, source: string, needle: string): void {
  expect(issue, `нет issue для «${needle}»`).toBeDefined();
  expect({ line: issue?.line, column: issue?.column }).toEqual(locOf(source, needle));
}

export function rulesOf(issues: readonly ValidationIssue[]): string[] {
  return issues.map((issue) => issue.rule);
}
