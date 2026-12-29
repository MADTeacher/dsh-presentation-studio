/**
 * Element «blocks» and slot boundaries over `ParsedSlide` (ADR-04 §1).
 *
 * A block of an element is the unit of moving/removal: from the start of the
 * line where the element opens to the start of the line of the next
 * non-whitespace node of the source (an element, a comment, `<style>` or a
 * closing tag). So no empty lines are left behind, no tags glue together and
 * comments / `<style>` / sibling markup after the element stay byte-for-byte.
 *
 * Block operations are only defined for «clean» block elements: an element
 * that is the first non-whitespace token on its line and is followed by a line
 * break before the next non-whitespace token (or by the end of the file).
 * Compact HTML (several elements on one line, inline content on the same line)
 * is rejected by the callers with E017 instead of guessing a range.
 *
 * @module patch/blocks
 */

import { isDomPathId, resolveDomPathId } from '../dom-path.js';
import { PresentationError } from '../errors.js';
import type { SourceRange } from '../model.js';
import type { ParsedElement, ParsedNode, ParsedSlide } from '../parser.js';

/** HTML void elements: no end tag, `range` is the start tag only. */
const VOID_TAGS: ReadonlySet<string> = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** Start of the line containing `offset` (0 for offset 0). */
export function lineStartOf(source: string, offset: number): number {
  if (offset <= 0) return 0;
  return source.lastIndexOf('\n', offset - 1) + 1;
}

/** Leading blanks (`[ \t]*`) of a line starting at `pos`. */
export function leadAt(source: string, pos: number): string {
  const m = /^[ \t]*/.exec(source.slice(pos, pos + 200));
  return m ? m[0] : '';
}

/** First non-blank character on the line containing `offset` (line end when the line is blank). */
export function firstNonBlankOnLine(source: string, offset: number): number {
  const start = lineStartOf(source, offset);
  let i = start;
  while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i += 1;
  return i;
}

/** Offset of the next non-whitespace character at/after `from`, or -1 at the end of the source. */
export function nextNonWhitespace(source: string, from: number): number {
  let i = Math.max(0, from);
  while (i < source.length && /\s/.test(source[i] as string)) i += 1;
  return i < source.length ? i : -1;
}

/** Void or XML-style self-closing (`<img …>`, `<img … />`, `<svg …/>`): no end tag by design. */
export function isVoidOrSelfClosing(source: string, el: ParsedElement): boolean {
  if (VOID_TAGS.has(el.tag)) return true;
  return /\/\s*>$/.test(source.slice(el.startTag.start, el.startTag.end));
}

/**
 * End of the element without trailing trivia (B4). parse5 gives an element
 * with a missing end tag (`<li>…\n  <li>…`, `<p>…\n<h2>`) a range that
 * swallows the whitespace text node up to the next tag; replacing or removing
 * that range would eat the newline and indentation. For unclosed non-void
 * elements the trailing `[ \t\r\n]` is trimmed; for paired, void and
 * self-closing elements `range.end` is exact already.
 */
export function elementEnd(source: string, el: ParsedElement): number {
  if (el.endTag !== undefined || isVoidOrSelfClosing(source, el)) return el.range.end;
  let end = el.range.end;
  while (end > el.startTag.end && /[ \t\r\n]/.test(source[end - 1] as string)) end -= 1;
  return end;
}

function isElementNode(node: ParsedNode): node is ParsedElement {
  return node.type === 'element';
}

export function elementChildren(el: ParsedElement): ParsedElement[] {
  return el.children.filter(isElementNode);
}

/** The element-children list (siblings) that directly contains `el`. */
function findChildList(nodes: readonly ParsedNode[], el: ParsedElement): ParsedElement[] | undefined {
  const elems = nodes.filter(isElementNode);
  if (elems.includes(el)) return elems;
  for (const node of nodes) {
    if (node.type === 'element') {
      const found = findChildList(node.children, el);
      if (found) return found;
    }
  }
  return undefined;
}

/** Sibling elements sharing the parent of `el` (top-level list for depth 0). */
export function siblingsOf(parsed: ParsedSlide, el: ParsedElement): ParsedElement[] | undefined {
  return findChildList(parsed.nodes, el);
}

/** The parent element of `el` (`undefined` at top level). */
export function parentOf(parsed: ParsedSlide, el: ParsedElement): ParsedElement | undefined {
  const visit = (nodes: readonly ParsedNode[]): ParsedElement | undefined => {
    for (const node of nodes) {
      if (node.type !== 'element') continue;
      if (node.children.filter(isElementNode).includes(el)) return node;
      const deep = visit(node.children);
      if (deep) return deep;
    }
    return undefined;
  };
  return visit(parsed.nodes);
}

/**
 * Why a block operation (`removeElement` / `moveElement`) is not defined for
 * `el` (B2), or `null` when the element forms a clean line block:
 * - `not-first-on-line` — the element is not the first non-whitespace token on
 *   its line (compact HTML such as `<ul><li>…</li><li>…</li></ul>`);
 * - `same-line-after` — some non-whitespace token (next sibling, comment,
 *   `</ul>`, …) follows the element on the same line as its end.
 */
export type BlockConflict = 'not-first-on-line' | 'same-line-after';

export function blockOpConflict(source: string, el: ParsedElement): BlockConflict | null {
  if (firstNonBlankOnLine(source, el.range.start) !== el.range.start) return 'not-first-on-line';
  const end = elementEnd(source, el);
  const next = nextNonWhitespace(source, end);
  if (next === -1) return null;
  const endLine = lineStartOf(source, end > 0 ? end - 1 : 0);
  return lineStartOf(source, next) === endLine ? 'same-line-after' : null;
}

/**
 * The block of `el`: ADR-04 §1 — from the line start of the element to the
 * line start of the next non-whitespace node of the source (element, comment,
 * `<style>` or a closing tag); for the last node of the file — to the end of
 * the element plus trailing blanks and one newline. The `siblings` argument is
 * kept for API compatibility; the source itself decides where the block ends
 * so comments and `<style>` between siblings are never consumed.
 *
 * Callers must check `blockOpConflict` first: for compact HTML this function
 * falls back to the exact element range (never a corrupting line range).
 */
export function blockRange(source: string, el: ParsedElement, _siblings?: readonly ParsedElement[]): SourceRange {
  // `_siblings` is intentionally unused: the next non-whitespace node of the source decides the end.
  void _siblings;
  const start = lineStartOf(source, el.range.start);
  const end = elementEnd(source, el);
  const next = nextNonWhitespace(source, end);
  if (next !== -1) {
    const nextLineStart = lineStartOf(source, next);
    if (nextLineStart > start) return { start, end: nextLineStart };
    return { start, end };
  }
  let tail = end;
  while (tail < source.length && (source[tail] === ' ' || source[tail] === '\t')) tail += 1;
  if (source[tail] === '\r') tail += 1;
  if (source[tail] === '\n') tail += 1;
  return { start, end: tail };
}

/**
 * Finds an element by `data-id` or by a synthetic `dom-<index>-…` path id
 * (nested non-editable elements selected on the canvas), or throws `E012`.
 */
export function findElement(parsed: ParsedSlide, elementId: string): ParsedElement {
  let el = parsed.allElements.find((candidate) => candidate.id === elementId);
  if (!el && isDomPathId(elementId)) {
    const resolved = resolveDomPathId(parsed, elementId);
    if (resolved !== null) el = resolved;
  }
  if (!el) {
    throw new PresentationError({
      code: 'E012',
      file: parsed.file,
      message: `элемент «${elementId}» не найден в слайде`,
      details: { elementId },
    });
  }
  return el;
}

/** Top-level `ul`/`ol` containers tagged with `data-slot="slot"` (container slot model). */
export function slotContainers(parsed: ParsedSlide, slot: string): ParsedElement[] {
  return parsed.allElements.filter((el) => el.slot === slot && (el.tag === 'ul' || el.tag === 'ol'));
}

/**
 * Elements of a slot (ADR-04 §1). Container model: a slot whose tagged
 * elements are all `ul`/`ol` containers yields their `<li>` items (an empty
 * container yields `[]`); flat model: the elements tagged `data-slot`
 * themselves. So `bullets` yields its `<li>`, while `right` in the ADR-04
 * «two-col» example yields `box-2` itself.
 */
export function slotElements(parsed: ParsedSlide, slot: string): ParsedElement[] {
  const tagged = parsed.allElements.filter((el) => el.slot === slot);
  if (tagged.length > 0 && tagged.every((el) => el.tag === 'ul' || el.tag === 'ol')) {
    return tagged.flatMap((container) => elementChildren(container).filter((child) => child.tag === 'li'));
  }
  return tagged;
}

/** `el` is tagged with the slot or lives inside an element tagged with it. */
export function inSlot(parsed: ParsedSlide, el: ParsedElement, slot: string): boolean {
  let current: ParsedElement | undefined = el;
  while (current) {
    if (current.slot === slot) return true;
    current = parentOf(parsed, current);
  }
  return false;
}

/**
 * Insertion offset inside the opening tag: before `>` (or before the `/>` of a
 * self-closing tag), left of any blanks, so a new attribute with its leading
 * space lands at the end of the attribute list (ADR-01 §4).
 */
export function attrInsertPos(source: string, el: ParsedElement): number {
  const st = el.startTag;
  let pos = source[st.end - 2] === '/' && source[st.end - 1] === '>' ? st.end - 2 : st.end - 1;
  while (pos > st.start && (source[pos - 1] === ' ' || source[pos - 1] === '\t')) pos -= 1;
  return pos;
}

/** `pos` moved left over one preceding blank (so attribute removal eats the gap). */
export function withPrecedingBlank(source: string, pos: number): number {
  const ch = source[pos - 1];
  return ch === ' ' || ch === '\t' ? pos - 1 : pos;
}

/**
 * Re-indents a block: the first line gets the target indent, nested lines keep
 * the relative shift (ADR-04 §1). Empty lines are untouched.
 */
export function reindent(block: string, fromLead: string, toLead: string): string {
  const delta = toLead.length - fromLead.length;
  const adjust = (line: string, first: boolean): string => {
    if (first) return toLead + line.slice(fromLead.length);
    if (line.trim() === '') return line;
    if (delta === 0) return line;
    if (delta > 0) return ' '.repeat(delta) + line;
    return line.slice(Math.min(-delta, /^[ \t]*/.exec(line)![0].length));
  };
  const lines = block.split('\n');
  return lines.map((line, i) => adjust(line, i === 0)).join('\n');
}

/** Strips one trailing `\n` (possibly after `\r`). */
export function stripTrailingNewline(text: string): string {
  return text.endsWith('\n') ? text.slice(0, text.length - 1) : text;
}

/**
 * Inline `style` declarations with their original text: splits on `;` and the
 * first `:` **outside** quotes and brackets, so `url('data:…;…')` and
 * `content:'a;b'` stay one declaration (M7). Returns trimmed declaration texts
 * in source order, `prop` lower-cased for comparisons (custom properties keep
 * their case as part of the text).
 */
export function inlineDecls(value: string): { prop: string; text: string }[] {
  const out: { prop: string; text: string }[] = [];
  const pushDecl = (start: number, end: number, colon: number): void => {
    const prop = value.slice(start, colon).replace(/\/\*[\s\S]*?\*\//g, ' ').trim();
    const text = value.slice(start, end).trim();
    if (prop !== '' && text !== '') out.push({ prop: prop.toLowerCase(), text });
  };
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let declStart = 0;
  let colon = -1;
  let i = 0;
  while (i < value.length) {
    const ch = value[i] as string;
    if (quote !== null) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && value[i + 1] === '*') {
      const close = value.indexOf('*/', i + 2);
      i = close === -1 ? value.length : close + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      depth = Math.max(0, depth - 1);
      i += 1;
      continue;
    }
    if (depth === 0) {
      if (ch === ':' && colon === -1) colon = i;
      if (ch === ';') {
        if (colon !== -1) pushDecl(declStart, i, colon);
        declStart = i + 1;
        colon = -1;
      }
    }
    i += 1;
  }
  if (colon !== -1) pushDecl(declStart, value.length, colon);
  return out;
}

export const BOX_PROPS: ReadonlySet<string> = new Set(['left', 'top', 'width', 'height']);

/** `left: Xpx; top: Ypx; width: Wpx; height: Hpx` — exact format of ADR-04 §2. */
export function boxStyleText(box: { left: number; top: number; width: number; height: number }): string {
  return `left: ${box.left}px; top: ${box.top}px; width: ${box.width}px; height: ${box.height}px`;
}
