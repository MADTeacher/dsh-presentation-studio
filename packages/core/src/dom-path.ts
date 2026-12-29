/**
 * Synthetic DOM-path ids for nested elements without `data-id`.
 *
 * The canvas can select a nested non-editable element (a code block, a table,
 * an image, a diagram, a custom `div` inside a slide frame) that has no
 * `data-id` of its own. The client encodes the element's position as
 * `dom-<index>-<index>…`, where every index is the element's 0-based position
 * among its parent's element children in the browser DOM (an implied `<tbody>`
 * counts as a level, exactly like the HTML parser inserts it).
 *
 * The path is resolved against the parsed slide tree, so the agent can pass
 * such an id to `slide_patch` (`findElement`) without mutating the source just
 * to make the element addressable. Synthetic ids are never written to files.
 *
 * @module dom-path
 */

import type { ParsedElement, ParsedSlide } from './parser.js';

const DOM_ID_RE = /^dom-(\d+(?:-\d+)*)$/;

interface ShapeNode {
  readonly tag: string;
  readonly element: ParsedElement | null;
  readonly children: ShapeNode[];
}

function shapeForElement(el: ParsedElement): ShapeNode {
  return { tag: el.tag, element: el, children: shapeChildren(el) };
}

function shapeChildren(el: ParsedElement): ShapeNode[] {
  const out: ShapeNode[] = [];
  if (el.tag === 'table') {
    // The HTML parser inserts an implied <tbody> around direct <tr> children;
    // the slide parser hoists that synthesized element's children up to the
    // table. Recreate the browser shape so DOM paths match the canvas.
    let implied: ShapeNode | null = null;
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.tag === 'tr') {
        if (implied === null) {
          implied = { tag: 'tbody', element: null, children: [] };
          out.push(implied);
        }
        implied.children.push(shapeForElement(child));
        continue;
      }
      implied = null;
      out.push(shapeForElement(child));
    }
    return out;
  }
  for (const child of el.children) {
    if (child.type === 'element') out.push(shapeForElement(child));
  }
  return out;
}

function rootShape(parsed: ParsedSlide): ShapeNode[] {
  const out: ShapeNode[] = [];
  for (const node of parsed.nodes) {
    if (node.type === 'element') out.push(shapeForElement(node));
  }
  return out;
}

/** True for a synthetic `dom-<index>-…` path id (never for a canonical `data-id` match alone). */
export function isDomPathId(id: string): boolean {
  return typeof id === 'string' && DOM_ID_RE.test(id);
}

/** Resolves a synthetic `dom-<index>-…` id to the parsed element, or `null` when no such path exists. */
export function resolveDomPathId(parsed: ParsedSlide, id: string): ParsedElement | null {
  const match = DOM_ID_RE.exec(id);
  const path = match === null ? undefined : match[1];
  if (path === undefined) return null;
  const parts = path.split('-').map((part) => Number(part));
  let children = rootShape(parsed);
  let node: ShapeNode | null = null;
  for (const index of parts) {
    if (!Number.isInteger(index) || index < 0 || index >= children.length) return null;
    const next = children[index];
    if (next === undefined) return null;
    node = next;
    children = next.children;
  }
  return node === null ? null : node.element;
}
