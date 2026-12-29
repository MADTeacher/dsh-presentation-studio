/**
 * Types of `slide_patch` operations (SPEC §12) and string patches (ADR-02, ADR-04 §3).
 *
 * @module patch/types
 */

import type { LayoutDef } from '../layouts/index.js';
import type { ParsedSlide } from '../parser.js';

/** A string patch `{start, end, text}` in UTF-16 offsets of one source snapshot (ADR-02 §4). */
export interface Patch {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** One `slide_patch` operation (SPEC §12; `moveElement`/`setBox` — ADR-04). */
export type Op =
  | { op: 'setFrontMatter'; key: string; value?: string | number | boolean }
  | { op: 'replaceElement'; elementId: string; html: string }
  | { op: 'replaceRange'; start: number; end: number; text: string }
  | { op: 'setSlot'; elementId: string; slot: string }
  | { op: 'insertElement'; slot: string; html: string; afterId?: string }
  | { op: 'removeElement'; elementId: string }
  | { op: 'setLocked'; elementId: string; locked: boolean }
  | { op: 'moveElement'; elementId: string; slot?: string; beforeId?: string; afterId?: string }
  | {
      op: 'setBox';
      elementId: string;
      box: { left: number; top: number; width: number; height: number };
    };

/**
 * Structural shape of a validation error accepted from `ApplyOptions.validate`
 * (T1.1e): both `ValidationIssue` of `validateSlide` (T1.2) and
 * `PresentationError` satisfy it. `code` is an error code string (E2xx from the
 * validator, E019 from the patch engine convention).
 */
export interface ApplyValidationIssue {
  readonly code: string;
  readonly file?: string | undefined;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly message: string;
}

/** Minimal structural shape of a layout needed by the patch engine: at least its slots. */
export interface ApplyLayoutLike {
  readonly id?: string | undefined;
  readonly slots: readonly { readonly id: string }[];
}

/**
 * Layout context of the slide (T1.1e, orchestrator decision): `getLayout(...)`,
 * a layout id, or any `{ id?, slots }` object. When given, `insertElement`
 * knows the declared slots — an empty flat slot declared in the layout is
 * filled at the end of the body (before `<style>` when present), and a slot
 * that is not in the layout is `E016`. Without context only slots that already
 * have elements (or a list container) can be filled.
 */
export type ApplyLayoutContext = LayoutDef | ApplyLayoutLike | string;

export interface ApplyOptions {
  /**
   * Content validator (T1.2). Called once on the re-parsed final slide; a
   * non-empty list rolls the whole batch back (`ok: false`, `code: 'E019'`,
   * original `source`). Error positions describe the **candidate** source
   * (the re-parsed final slide), not the rolled-back original — if the result
   * is rejected, map them through the original source if needed.
   */
  validate?: (parsed: ParsedSlide) => readonly ApplyValidationIssue[];
  /** Layout catalog context for `insertElement` into an empty flat slot (T1.1e). */
  layout?: ApplyLayoutContext | null | undefined;
}

/** Forward patches of one op, in the coordinates of the snapshot immediately before that op. */
export interface PatchGroup {
  readonly op: Op;
  readonly patches: Patch[];
}

export interface ApplySuccess {
  readonly ok: true;
  /** Source after all ops. */
  readonly source: string;
  readonly changed: boolean;
  /**
   * Forward patches grouped per op that actually changed the source: each group
   * is in the coordinates of the source snapshot immediately **before** that
   * op (ops are applied one by one with a re-parse in between, so group
   * coordinates differ). No-op ops (including a move to the same place) add no
   * group: `patches: []` when nothing changed. Redo of the batch = repeat `ops`.
   */
  readonly patches: PatchGroup[];
  /** Inverse of the whole batch in the coordinates «after» — undoes to the original byte-for-byte (ADR-04 §3). */
  readonly inverse: Patch[];
}

export interface ApplyFailure {
  readonly ok: false;
  /** Validation rejection code (`E019 PATCH_VALIDATION_FAILED`); the per-issue codes come from `errors`. */
  readonly code: 'E019';
  /** Original source, untouched. */
  readonly source: string;
  readonly changed: false;
  readonly patches: [];
  readonly inverse: [];
  /**
   * Errors returned by `validate` (structural `{ code, file?, line?, column?, message }`).
   * Their positions refer to the candidate (final re-parsed) source, which was
   * rolled back; the returned `source` is the original.
   */
  readonly errors: readonly ApplyValidationIssue[];
}

export type ApplyResult = ApplySuccess | ApplyFailure;
