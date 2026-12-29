/**
 * Reading a whole deck: `deck.yaml` + every slide file. `reconcileIds` is **not**
 * called here — it is a separate compiler step (ADR-01 §4) because it rewrites
 * files.
 *
 * @module deck
 */

import { basename, resolve } from 'node:path';

import type { Deck, DeckYaml, ElementKind, ElementMeta, Slide, SlideMeta } from './model.js';
import { parseSlide, type ParsedElement, type ParsedSlide } from './parser.js';
import { readDeckYaml } from './deck-yaml.js';
import { listSlideFiles, readSlide, toPosix } from './slides.js';
import { PresentationError, offsetToLineColumn, type PresentationWarning } from './errors.js';

export type LoadedSlide = Slide & {
  /** Parser output (all nodes, text ranges, comments, `<style>`). */
  readonly parsed: ParsedSlide;
};

export type LoadedDeck = Omit<Deck, 'slides'> &
  DeckYaml & {
    readonly slides: LoadedSlide[];
    readonly warnings: PresentationWarning[];
  };

/** Concatenated text content of an element, decoded. */
export function elementText(el: ParsedElement): string {
  const parts: string[] = [];
  const walk = (node: ParsedElement | ParsedElement['children'][number]): void => {
    if (node.type === 'text') {
      parts.push(node.value);
      return;
    }
    if (node.type === 'element') for (const child of node.children) walk(child);
  };
  for (const child of el.children) walk(child);
  return parts.join('');
}

function toMeta(slide: LoadedSlide, index: number): SlideMeta {
  const elements: ElementMeta[] = slide.parsed.elements.map((el) => {
    const meta: { id: string; kind: ElementKind; slot?: string | undefined; chars: number } = { id: el.id ?? '', kind: el.kind, chars: elementText(el).length };
    if (el.slot !== undefined) meta.slot = el.slot;
    return meta;
  });
  return {
    id: slide.id,
    index,
    file: slide.file,
    layout: slide.layout,
    title: slide.title,
    transition: slide.transition,
    fragments: slide.fragments,
    hasNotes: slide.hasNotes,
    elements,
    lint: { errors: 0, warnings: 0 },
  };
}

function toString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

type SlideWithId = Pick<LoadedSlide, 'id' | 'file' | 'source' | 'parsed'>;

/**
 * Deck-level uniqueness of front-matter `id` (ADR-01 §2, T1.2b): the second and
 * later slides with the same non-empty `id` → `E022 SLIDE_ID_DUPLICATE` at the
 * duplicate's `id` value. Slides without `id` are left to front matter
 * validation (`E222`), not treated as duplicates of each other.
 */
export function assertUniqueSlideIds(slides: readonly SlideWithId[]): void {
  const seen = new Map<string, SlideWithId>();
  for (const slide of slides) {
    if (slide.id === '') continue;
    const first = seen.get(slide.id);
    if (!first) {
      seen.set(slide.id, slide);
      continue;
    }
    const field = slide.parsed.frontMatterFields.get('id');
    const offset = field?.valueStart ?? field?.key.start ?? 0;
    const pos = offsetToLineColumn(slide.source, offset);
    const files = [first.file, slide.file];
    throw new PresentationError({
      code: 'E022',
      file: slide.file,
      line: pos.line,
      column: pos.column,
      message: `id слайда «${slide.id}» повторяется в деке: «${first.file}» и «${slide.file}»; id слайда должен быть уникален в деке (ADR-01 §2)`,
      details: { id: slide.id, files },
    });
  }
}

/** Builds the `Slide` view from parser output. */
export function slideFromParsed(parsed: ParsedSlide, meta: { readonly index: number; readonly file: string }): LoadedSlide {
  const fm = parsed.frontMatter;
  let fragments = 0;
  for (const el of parsed.elements) {
    if (el.fragment !== undefined && el.fragment > fragments) fragments = el.fragment;
  }
  const transition = toString(fm.transition);
  return {
    id: toString(fm.id),
    index: meta.index,
    file: meta.file,
    layout: toString(fm.layout),
    title: toString(fm.title),
    transition: transition === '' ? undefined : transition,
    fragments,
    hasNotes: parsed.notes.trim() !== '',
    lint: { errors: 0, warnings: 0 },
    frontMatter: fm,
    notes: parsed.notes,
    source: parsed.source,
    elements: parsed.elements.map((el) => ({
      id: el.id ?? '',
      kind: el.kind,
      slot: el.slot,
      fragment: el.fragment,
      locked: el.locked ?? false,
      sourceRange: el.range,
    })),
    parsed,
  };
}

/**
 * Reads the deck at `root` (`deck.yaml` + `slides/*.html`). Throws
 * `PresentationError` (with `file`, `line`, `column`, `code`) on any problem.
 */
export function readDeck(root: string): LoadedDeck {
  const absRoot = resolve(root);
  const yaml = readDeckYaml(absRoot);
  const { slides: files, warnings } = listSlideFiles(absRoot);
  const slides: LoadedSlide[] = files.map((entry, index) => {
    const source = readSlide(entry.path, { root: absRoot });
    const parsed = parseSlide(source, { file: toPosix(entry.file) });
    return slideFromParsed(parsed, { index, file: entry.file });
  });
  assertUniqueSlideIds(slides);
  return {
    id: yaml.id,
    slug: basename(absRoot),
    title: yaml.title,
    theme: yaml.theme,
    root: absRoot,
    format: yaml.format,
    aspect: yaml.aspect,
    transition: yaml.transition,
    sources: yaml.sources,
    notes: yaml.notes,
    slides,
    warnings,
  };
}

/** `Deck` projection (SPEC §3) of a loaded deck. */
export function toDeck(deck: LoadedDeck): Deck {
  assertUniqueSlideIds(deck.slides);
  return {
    id: deck.id,
    slug: deck.slug,
    title: deck.title,
    theme: deck.theme,
    root: deck.root,
    slides: deck.slides.map(toMeta),
  };
}
