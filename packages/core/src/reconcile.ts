/**
 * `data-id` reconciliation (ADR-01 §4): elements that need an id (top-level
 * elements, `li` of top-level lists) but have none get `<kind>-<n>` with the
 * smallest free `n` among **all** ids of the slide. The attribute is inserted
 * right after the tag name as ` data-id="…"` — a string patch, nothing else in
 * the file is touched. Deterministic and idempotent.
 *
 * @module reconcile
 */

import { ID_CODES } from './model.js';
import type { ParsedElement, ParsedSlide } from './parser.js';

export interface ReconcileAssignment {
  readonly elementId: string;
  readonly kind: ParsedElement['kind'];
  /**
   * Insertion point (offset of the inserted ` data-id="…"` attribute) in the **old**
   * `parsed.source`, not in `result.source`: edits are applied from the end of the file,
   * so the patched text shifts the positions of later assignments.
   */
  readonly at: number;
}

export interface ReconcileResult {
  /** Patched source (same string object when nothing changed). */
  readonly source: string;
  readonly changed: boolean;
  readonly assigned: ReconcileAssignment[];
}

/** Every `data-id` of the slide, including nested and manual ones. */
export function collectIds(parsed: ParsedSlide): string[] {
  const ids: string[] = [];
  for (const el of parsed.allElements) {
    if (el.id !== undefined) ids.push(el.id);
  }
  return ids;
}

function nextId(code: string, taken: Set<string>): string {
  let n = 1;
  while (taken.has(`${code}-${n}`)) n += 1;
  return `${code}-${n}`;
}

/**
 * Assigns missing `data-id`s. Edits are applied from the end of the file so
 * earlier offsets stay valid. The returned ranges of `parsed` refer to the
 * **old** source — re-parse `result.source` when positions are needed again.
 * `assigned[].at` is an offset in the same old source.
 */
export function reconcileIds(parsed: ParsedSlide): ReconcileResult {
  const taken = new Set(collectIds(parsed));
  const edits: { at: number; text: string; elementId: string; kind: ParsedElement['kind'] }[] = [];
  for (const el of parsed.elements) {
    if (!el.requiresId || el.id !== undefined) continue;
    const elementId = nextId(ID_CODES[el.kind], taken);
    taken.add(elementId);
    const tagNameLength = el.tag.length;
    edits.push({ at: el.startTag.start + 1 + tagNameLength, text: ` data-id="${elementId}"`, elementId, kind: el.kind });
  }
  if (edits.length === 0) return { source: parsed.source, changed: false, assigned: [] };

  let source = parsed.source;
  for (const edit of [...edits].sort((a, b) => b.at - a.at)) {
    source = source.slice(0, edit.at) + edit.text + source.slice(edit.at);
  }
  return {
    source,
    changed: true,
    assigned: edits.map(({ at, elementId, kind }) => ({ elementId, kind, at })),
  };
}
