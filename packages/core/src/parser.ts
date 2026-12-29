/**
 * Slide parser with source positions (ADR-02): front matter → YAML, body →
 * `parse5.parseFragment(body, { sourceCodeLocationInfo: true })`. Every node
 * gets `sourceRange` in **whole-file** coordinates (`bodyOffset + fragment
 * offset`). Comments are kept out of the tree; `<style>` is a separate node type,
 * not an element. Nothing is ever serialized back (ADR-02 §5).
 *
 * @module parser
 */

import { parseFragment, type DefaultTreeAdapterTypes, type Token } from 'parse5';

import { PresentationError, lineStarts, locationOfRange } from './errors.js';
import { splitFrontMatter } from './frontmatter.js';
import type { ElementKind, SourceRange } from './model.js';
import { parseYaml } from './yaml.js';

export interface ParsedText {
  readonly type: 'text';
  /** Decoded text (`&amp;` → `&`). */
  readonly value: string;
  readonly range: SourceRange;
}

export interface ParsedAttribute {
  readonly name: string;
  /** Attribute value as written (decoded). */
  readonly value: string;
  /** Whole attribute: `name="value"`. */
  readonly range: SourceRange;
  readonly nameRange: SourceRange;
  /** Value without quotes; empty range for valueless attributes. */
  readonly valueRange: SourceRange;
  readonly quote: '"' | "'" | null;
}

/** Front matter key/value positions in **whole-file** coordinates (T1.2b). */
export interface ParsedFrontMatterField {
  /** Range of the key token. */
  readonly key: SourceRange;
  /** Offset of the value token, or `undefined` when the key has no value (`title:`, `title: # …`). */
  readonly valueStart: number | undefined;
}

/** `<style>` of a `free` slide: not an element, never gets `data-id` (ADR-01 §3). */
export interface ParsedStyle {
  readonly type: 'style';
  readonly range: SourceRange;
  readonly startTag: SourceRange;
  readonly endTag: SourceRange | undefined;
  readonly css: SourceRange;
  readonly cssText: string;
  /** Attributes of the `<style>` start tag (T1.10 D8: none are allowed — kept for diagnostics). */
  readonly attributes: Record<string, ParsedAttribute>;
  readonly attributeNames: readonly string[];
  readonly depth: number;
  /** Text nodes of the element (the CSS) and comments are not included. */
  readonly children: ParsedNode[];
}

export interface ParsedElement {
  readonly type: 'element';
  /** Lower-cased tag name (HTML parsing rules). */
  readonly tag: string;
  readonly kind: ElementKind;
  /** `data-id` */
  readonly id: string | undefined;
  /** `data-slot` */
  readonly slot: string | undefined;
  /** `data-fragment` (integer) */
  readonly fragment: number | undefined;
  /** `data-locked` (boolean) */
  readonly locked: boolean | undefined;
  /** `class` */
  readonly class: string | undefined;
  /** All attributes by name, with ranges. */
  readonly attributes: Record<string, ParsedAttribute>;
  /** Attribute names in source order. */
  readonly attributeNames: string[];
  /** Whole element: from `<` of the start tag to `>` of the end tag (or end of start tag for void). */
  readonly range: SourceRange;
  readonly startTag: SourceRange;
  readonly endTag: SourceRange | undefined;
  /** 0 for top-level body elements. */
  readonly depth: number;
  /** Tag of the parent element (`null` at top level). */
  readonly parentTag: string | null;
  /** Element gets a generated `data-id` when it has none (ADR-01 §4). */
  readonly requiresId: boolean;
  /** Addressable node: requires an id or already has one (ADR-01 §4). */
  readonly addressable: boolean;
  readonly children: ParsedNode[];
}

export type ParsedNode = ParsedElement | ParsedText | ParsedStyle;

export interface ParsedSlide {
  readonly file: string;
  readonly source: string;
  readonly frontMatter: Record<string, unknown>;
  /** Top-level front matter keys with key/value positions (whole-file offsets). */
  readonly frontMatterFields: ReadonlyMap<string, ParsedFrontMatterField>;
  readonly notes: string;
  readonly bodyOffset: number;
  /** Top-level body nodes in source order (whitespace text nodes included). */
  readonly nodes: ParsedNode[];
  /** Addressable elements (ADR-01 §4) in document order. */
  readonly elements: ParsedElement[];
  /** Every element of the tree, including nested ones, in document order. */
  readonly allElements: ParsedElement[];
  readonly styles: ParsedStyle[];
  /** Ranges of `<!-- … -->` nodes: preserved in the source, never elements. */
  readonly comments: SourceRange[];
}

export interface ParseSlideOptions {
  readonly file: string;
}

/** Front matter keys allowed by ADR-01 §2 (content validation itself is T1.2). */
export const SLIDE_FRONT_MATTER_KEYS: readonly string[] = ['id', 'layout', 'title', 'transition', 'notes'];

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const LIST_TAGS = new Set(['ul', 'ol']);
/** Inline children do not turn a `div`/`figure` into a group wrapper. */
const INLINE_TAGS = new Set([
  'a', 'abbr', 'b', 'br', 'code', 'em', 'figcaption', 'i', 'img', 'kbd', 'mark', 's', 'small', 'span', 'strong', 'sub',
  'sup', 'u',
]);

type ElementLocation = Token.ElementLocation;

function isElement(node: DefaultTreeAdapterTypes.ChildNode): node is DefaultTreeAdapterTypes.Element {
  return 'tagName' in node && typeof node.tagName === 'string';
}

function hasBlockChildren(el: DefaultTreeAdapterTypes.Element): boolean {
  return el.childNodes.some(
    (child) => isElement(child) && !INLINE_TAGS.has(child.tagName),
  );
}

/** Kind by tag (task T1.1 / ADR-01 §4). */
export function classifyKind(el: DefaultTreeAdapterTypes.Element): ElementKind {
  const tag = el.tagName;
  if (HEADING_TAGS.has(tag)) return 'heading';
  if (tag === 'p' || tag === 'span') return 'text';
  if (tag === 'div') return hasBlockChildren(el) ? 'group' : 'text';
  if (LIST_TAGS.has(tag)) return 'list';
  if (tag === 'li') return 'list-item';
  if (tag === 'pre') {
    const cls = el.attrs.find((attr) => attr.name === 'class')?.value ?? '';
    return cls.split(/\s+/).includes('mermaid') ? 'diagram' : 'code';
  }
  if (tag === 'img') return 'image';
  if (tag === 'figure') return hasBlockChildren(el) ? 'group' : 'image';
  if (tag === 'table') return 'table';
  if (tag === 'blockquote') return 'quote';
  if (tag === 'svg') return 'diagram';
  if (tag === 'math') return 'math';
  return 'other';
}

function locToRange(location: { startOffset: number; endOffset: number }, base: number): SourceRange {
  return { start: base + location.startOffset, end: base + location.endOffset };
}

/**
 * Splits an attribute range (`SRC='x'`, `alt=y`, `disabled`) into name/value
 * ranges. parse5 reports one range per attribute covering the whole thing.
 */
function attributeRanges(
  body: string,
  location: { startOffset: number; endOffset: number },
  name: string,
  value: string,
  base: number,
): ParsedAttribute {
  const raw = body.slice(location.startOffset, location.endOffset);
  const eq = raw.indexOf('=');
  // The name ends before `=` and before any spaces that precede it (`class = "x"`).
  const nameEndInRaw = eq === -1 ? raw.length : raw.slice(0, eq).trimEnd().length;
  const nameEnd = location.startOffset + nameEndInRaw;
  let valueRange: SourceRange;
  let quote: '"' | "'" | null = null;
  if (eq === -1) {
    valueRange = { start: base + nameEnd, end: base + nameEnd };
  } else {
    // Skip spaces around `=`: in `class = "x"` the quote is the first non-space after `=`.
    let valueStart = eq + 1;
    while (valueStart < raw.length && /\s/.test(raw[valueStart] as string)) valueStart += 1;
    let valueEnd = raw.length;
    while (valueEnd > valueStart && /\s/.test(raw[valueEnd - 1] as string)) valueEnd -= 1;
    const first = raw[valueStart];
    if (first !== undefined && (first === '"' || first === "'") && valueEnd - valueStart >= 2 && raw[valueEnd - 1] === first) {
      quote = first;
      valueRange = {
        start: base + location.startOffset + valueStart + 1,
        end: base + location.startOffset + valueEnd - 1,
      };
    } else {
      valueRange = { start: base + location.startOffset + valueStart, end: base + location.startOffset + valueEnd };
    }
  }
  return {
    name,
    value,
    range: locToRange(location, base),
    nameRange: { start: base + location.startOffset, end: base + nameEnd },
    valueRange,
    quote,
  };
}

interface WalkContext {
  readonly body: string;
  readonly base: number;
  readonly allElements: ParsedElement[];
  readonly elements: ParsedElement[];
  readonly styles: ParsedStyle[];
  readonly comments: SourceRange[];
}

function walkChildren(
  parent: DefaultTreeAdapterTypes.ParentNode,
  depth: number,
  parentTag: string | null,
  parentIsTopLevelList: boolean,
  ctx: WalkContext,
  out: ParsedNode[],
): ParsedNode[] {
  for (const child of parent.childNodes) {
    const location = child.sourceCodeLocation as ElementLocation | undefined;
    if (child.nodeName === '#text') {
      if (!location) continue;
      const text = child as DefaultTreeAdapterTypes.TextNode;
      out.push({ type: 'text', value: text.value, range: locToRange(location, ctx.base) });
      continue;
    }
    if (child.nodeName === '#comment') {
      if (!location) continue;
      ctx.comments.push(locToRange(location, ctx.base));
      continue;
    }
    if (isElement(child) && !location) {
      // Synthesized element (implied `<tbody>`, `<p>`…): no source of its own,
      // but its children have valid positions — hoist them, keep the depth.
      walkChildren(child, depth + 1, child.tagName, depth === 0 && LIST_TAGS.has(child.tagName), ctx, out);
      continue;
    }
    if (isElement(child)) {
      if (!location) continue;
      const el = child as DefaultTreeAdapterTypes.Element;
      const tag = el.tagName;
      const children: ParsedNode[] = [];
      if (tag === 'style') {
        walkChildren(el, depth + 1, tag, false, ctx, children);
        const cssNode = children.find((node) => node.type === 'text');
        const cssText = cssNode && cssNode.type === 'text' ? cssNode.value : '';
        const css = cssNode && cssNode.type === 'text' ? cssNode.range : { start: ctx.base + (location.startTag?.endOffset ?? 0), end: ctx.base + (location.startTag?.endOffset ?? 0) };
        const styleAttrs = location.attrs ?? {};
        const attributes: Record<string, ParsedAttribute> = {};
        const attributeNames: string[] = [];
        for (const attr of el.attrs) {
          const attrLoc = styleAttrs[attr.name];
          if (!attrLoc) continue;
          attributes[attr.name] = attributeRanges(ctx.body, attrLoc, attr.name, attr.value, ctx.base);
          attributeNames.push(attr.name);
        }
        ctx.styles.push({
          type: 'style',
          range: locToRange(location, ctx.base),
          startTag: location.startTag ? locToRange(location.startTag, ctx.base) : locToRange(location, ctx.base),
          endTag: location.endTag ? locToRange(location.endTag, ctx.base) : undefined,
          css,
          cssText,
          attributes,
          attributeNames,
          depth,
          children,
        });
        out.push(ctx.styles[ctx.styles.length - 1] as ParsedStyle);
        continue;
      }
      const attrs = location.attrs ?? {};
      const attributes: Record<string, ParsedAttribute> = {};
      const attributeNames: string[] = [];
      for (const attr of el.attrs) {
        const attrLoc = attrs[attr.name];
        if (!attrLoc) continue;
        attributes[attr.name] = attributeRanges(ctx.body, attrLoc, attr.name, attr.value, ctx.base);
        attributeNames.push(attr.name);
      }
      const id = attributes['data-id']?.value;
      const slot = attributes['data-slot']?.value;
      const fragmentRaw = attributes['data-fragment']?.value;
      const fragmentNum = fragmentRaw !== undefined ? Number.parseInt(fragmentRaw, 10) : NaN;
      const lockedRaw = attributes['data-locked']?.value;
      // ADR-01 §4: every top-level element (ul/ol included — a list is addressed as a whole)
      // and every `li` of a top-level list requires a `data-id`.
      const requiresId = depth === 0 || (tag === 'li' && parentIsTopLevelList);
      const addressable = requiresId || id !== undefined;
      const parsed: ParsedElement = {
        type: 'element',
        tag,
        kind: classifyKind(el),
        id,
        slot,
        fragment: Number.isInteger(fragmentNum) ? fragmentNum : undefined,
        locked: lockedRaw === undefined ? undefined : lockedRaw.trim().toLowerCase() !== 'false',
        class: attributes.class?.value,
        attributes,
        attributeNames,
        range: locToRange(location, ctx.base),
        startTag: location.startTag ? locToRange(location.startTag, ctx.base) : locToRange(location, ctx.base),
        endTag: location.endTag ? locToRange(location.endTag, ctx.base) : undefined,
        depth,
        parentTag,
        requiresId,
        addressable,
        children,
      };
      // Document (source) order: register the element before descending.
      ctx.allElements.push(parsed);
      if (addressable) ctx.elements.push(parsed);
      out.push(parsed);
      walkChildren(el, depth + 1, tag, depth === 0 && LIST_TAGS.has(tag), ctx, children);
    }
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Offset (inside the raw front matter text) of the value token that follows a
 * key, or `undefined` when the key has no value. Handles `key: value`,
 * `key: "quoted"`, block scalars (`key: |` → points at `|`) and values written
 * on the next line.
 */
function frontMatterValueStart(frontMatter: string, keyEnd: number): number | undefined {
  const length = frontMatter.length;
  let p = keyEnd;
  while (p < length && (frontMatter[p] === ' ' || frontMatter[p] === '\t')) p += 1;
  if (frontMatter[p] !== ':') return undefined;
  p += 1;
  while (p < length && (frontMatter[p] === ' ' || frontMatter[p] === '\t')) p += 1;
  if (p >= length) return undefined;
  const ch = frontMatter[p];
  if (ch === '\n' || ch === '\r') {
    let q = p;
    while (q < length && (frontMatter[q] === ' ' || frontMatter[q] === '\t' || frontMatter[q] === '\n' || frontMatter[q] === '\r')) q += 1;
    if (q >= length || frontMatter[q] === '#') return undefined;
    return q;
  }
  if (ch === '#') return undefined;
  return p;
}

/**
 * Parses one slide source (whole file text). Throws `PresentationError` with a
 * position for YAML errors, unclosed front matter and unknown front matter keys.
 * Does not validate the HTML subset (T1.2).
 */
export function parseSlide(source: string, options: ParseSlideOptions): ParsedSlide {
  const split = splitFrontMatter(source, { file: options.file });
  let frontMatter: Record<string, unknown> = {};
  const frontMatterFields = new Map<string, ParsedFrontMatterField>();
  let bodyOffset = 0;
  if (split) {
    const starts = lineStarts(source.slice(0, split.frontMatterOffset));
    const lineOffset = starts.length - 1;
    if (split.frontMatter.trim() !== '') {
      const result = parseYaml(split.frontMatter, { file: options.file, lineOffset });
      if (!isPlainObject(result.data)) {
        throw new PresentationError({ code: 'E005',
          ...locationAtRange(options.file, source, split, result.keys[0]?.range),
          message: `front matter должен быть отображением ключ: значение (получен ${Array.isArray(result.data) ? 'список' : typeof result.data})`,
        });
      }
      frontMatter = result.data;
      for (const key of result.keys) {
        const valueStart = frontMatterValueStart(split.frontMatter, key.range.end);
        frontMatterFields.set(key.key, {
          key: { start: split.frontMatterOffset + key.range.start, end: split.frontMatterOffset + key.range.end },
          valueStart: valueStart === undefined ? undefined : split.frontMatterOffset + valueStart,
        });
        if (!SLIDE_FRONT_MATTER_KEYS.includes(key.key)) {
          const loc = locationOfKey(options.file, source, split, key.range);
          throw new PresentationError({ code: 'E004',
            file: options.file,
            line: loc.line,
            column: loc.column,
            message: `неизвестный ключ front matter «${key.key}»; разрешены: ${SLIDE_FRONT_MATTER_KEYS.join(', ')}`,
            details: { key: key.key },
          });
        }
      }
    }
    bodyOffset = split.bodyOffset;
  }

  const body = source.slice(bodyOffset);
  const ctx: WalkContext = { body, base: bodyOffset, allElements: [], elements: [], styles: [], comments: [] };
  let nodes: ParsedNode[];
  try {
    const fragment = parseFragment(body, { sourceCodeLocationInfo: true });
    nodes = walkChildren(fragment, 0, null, false, ctx, []);
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    throw new PresentationError({ code: 'E011', file: options.file, message: `ошибка разбора HTML: ${String(error)}` });
  }
  const notes = typeof frontMatter.notes === 'string' ? frontMatter.notes : '';

  return {
    file: options.file,
    source,
    frontMatter,
    frontMatterFields,
    notes,
    bodyOffset,
    nodes,
    elements: ctx.elements,
    allElements: ctx.allElements,
    styles: ctx.styles,
    comments: ctx.comments,
  };
}

function locationOfKey(file: string, source: string, split: NonNullable<ReturnType<typeof splitFrontMatter>>, range: SourceRange) {
  const starts = lineStarts(source);
  return locationOfRange(file, source, { start: range.start + split.frontMatterOffset, end: range.end + split.frontMatterOffset }, starts);
}

function locationAtRange(file: string, source: string, split: NonNullable<ReturnType<typeof splitFrontMatter>>, range: SourceRange | undefined) {
  const start = range ? range.start + split.frontMatterOffset : split.frontMatterOffset;
  return locationOfRange(file, source, { start, end: start });
}
