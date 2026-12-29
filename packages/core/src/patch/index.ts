/**
 * String-patch operations of `slide_patch` (SPEC §12, ADR-04).
 *
 * @module patch
 */

export { applyOps, applyPatches } from './apply.js';
export {
  BOX_PROPS,
  attrInsertPos,
  blockOpConflict,
  blockRange,
  boxStyleText,
  elementChildren,
  elementEnd,
  findElement,
  firstNonBlankOnLine,
  inlineDecls,
  isVoidOrSelfClosing,
  leadAt,
  lineStartOf,
  nextNonWhitespace,
  reindent,
  siblingsOf,
  slotContainers,
  slotElements,
  stripTrailingNewline,
  withPrecedingBlank,
} from './blocks.js';
export { SLIDE_PATCH_OPS_SCHEMA } from './schema.js';
export type {
  ApplyFailure,
  ApplyLayoutContext,
  ApplyLayoutLike,
  ApplyOptions,
  ApplyResult,
  ApplySuccess,
  ApplyValidationIssue,
  Op,
  Patch,
  PatchGroup,
} from './types.js';
