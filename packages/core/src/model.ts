/**
 * Document model (SPEC §3, §2.2) plus the parser-level element metadata.
 *
 * @module model
 */

/** `[start, end)` UTF-16 offsets in the slide `source` (whole-file coordinates, ADR-02 §4). */
export interface SourceRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Element kinds of SPEC §3. `list-item` is added for `<li>`: ADR-01 §4 gives it
 * its own id code (`li-<n>`), so a list item cannot share the `list` kind.
 */
export type ElementKind =
  | 'heading'
  | 'text'
  | 'list'
  | 'list-item'
  | 'code'
  | 'image'
  | 'table'
  | 'math'
  | 'diagram'
  | 'quote'
  | 'group'
  | 'other';

/** id code per kind (ADR-01 §4): `<code>-<n>` is the generated `data-id`. */
export const ID_CODES: Record<ElementKind, string> = {
  heading: 'h',
  text: 'p',
  list: 'list',
  'list-item': 'li',
  code: 'code',
  image: 'img',
  table: 'table',
  math: 'math',
  diagram: 'diagram',
  quote: 'quote',
  group: 'box',
  other: 'el',
};

export const DATA_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** SPEC §2.2: one level of element detail for the manifest. */
export interface ElementMeta {
  readonly id: string;
  readonly kind: ElementKind;
  readonly slot?: string | undefined;
  /** Number of characters of the element's text content. */
  readonly chars: number;
}

export interface IssueSummary {
  readonly errors: number;
  readonly warnings: number;
}

export interface SlideMeta {
  readonly id: string;
  readonly index: number;
  /** Path relative to the deck root, POSIX separators (`slides/01-intro.html`). */
  readonly file: string;
  readonly layout: string;
  readonly title: string;
  readonly transition?: string | undefined;
  readonly fragments: number;
  readonly hasNotes: boolean;
  readonly elements: ElementMeta[];
  readonly lint: IssueSummary;
}

export interface Slide extends Omit<SlideMeta, 'elements'> {
  readonly frontMatter: Record<string, unknown>;
  readonly notes: string;
  /** Slide source exactly as read (BOM removed, line endings untouched). */
  readonly source: string;
  /** Addressable elements (ADR-01 §4) in document order. */
  readonly elements: Element[];
}

export interface Element {
  readonly id: string;
  readonly kind: ElementKind;
  readonly slot?: string | undefined;
  readonly fragment?: number | undefined;
  readonly locked: boolean;
  readonly sourceRange: SourceRange;
  readonly box?: Box | undefined;
}

export interface Deck {
  readonly id: string;
  readonly slug: string;
  readonly title: string;
  readonly theme: string;
  readonly root: string;
  readonly slides: SlideMeta[];
}

/** Deck-level metadata of `deck.yaml` (SPEC §2). */
export interface DeckYaml {
  readonly format: number;
  readonly id: string;
  readonly title: string;
  readonly theme: string;
  readonly aspect?: string | undefined;
  readonly transition?: string | undefined;
  readonly sources?: unknown;
  readonly notes?: string | undefined;
}
