/**
 * `applyOps` — string-patch engine of `slide_patch` ops (SPEC §3, §12; ADR-04).
 *
 * Ops are applied one at a time: patches for each op are computed on a fresh
 * `parseSlide` of the current source (offsets never go stale), applied from the
 * largest `start` to the smallest, and the source is re-parsed. The inverse of
 * the whole batch is built mechanically in the coordinates «after» (ADR-04 §3):
 * an undo script of keeps/literals is transformed through every op, so any
 * sequence of ops — including edits inside text inserted by an earlier op of
 * the same batch — round-trips byte-for-byte. When `validate` (T1.2) returns
 * errors, the result is rolled back: original `source` plus the errors and
 * `ok: false, code: 'E019'`.
 *
 * Safety rules (T1.1e):
 * - the source must be LF-only (`\r` → E015 with the `normalizeLineEndings` hint);
 * - block ops (`removeElement` for top-level/`<li>`, `moveElement`) are refused
 *   with E017 when the element is not the first non-whitespace token on its
 *   line or another token follows it on the same line (compact HTML);
 * - `blockRange` ends at the next non-whitespace node of the source, so
 *   comments, `<style>` and following elements are never swallowed;
 * - unclosed elements (`<li>` without `</li>`, `<p>` without `</p>`) are
 *   addressed without their trailing whitespace trivia.
 *
 * @module patch/apply
 */

import { PresentationError, lineStarts, locationAt, locationOfRange } from '../errors.js';
import { splitFrontMatter } from '../frontmatter.js';
import { getLayout } from '../layouts/index.js';
import { SLIDE_FRONT_MATTER_KEYS, parseSlide } from '../parser.js';
import type { ParsedElement, ParsedSlide, ParsedStyle } from '../parser.js';
import { yamlScalar } from '../yaml.js';

import {
  BOX_PROPS,
  attrInsertPos,
  blockOpConflict,
  blockRange,
  boxStyleText,
  elementEnd,
  findElement,
  firstNonBlankOnLine,
  inlineDecls,
  leadAt,
  lineStartOf,
  nextNonWhitespace,
  parentOf,
  reindent,
  siblingsOf,
  slotContainers,
  slotElements,
  stripTrailingNewline,
  withPrecedingBlank,
} from './blocks.js';
import type { ApplyOptions, ApplyResult, Op, Patch, PatchGroup } from './types.js';

type PatchErrorCode = 'E013' | 'E014' | 'E015' | 'E016' | 'E017' | 'E018';

function fail(parsed: ParsedSlide, code: PatchErrorCode, message: string, details?: Record<string, unknown>): never {
  throw new PresentationError({ code, file: parsed.file, message, details });
}

/** Error with a 1-based `line:column` pointing at `offset` of `parsed.source`. */
function failAt(
  parsed: ParsedSlide,
  code: PatchErrorCode,
  offset: number,
  message: string,
  details?: Record<string, unknown>,
): never {
  const loc = locationAt(parsed.file, parsed.source, offset);
  throw new PresentationError({ code, file: loc.file, line: loc.line, column: loc.column, message, details });
}

const CRLF_MESSAGE =
  'исходник содержит CRLF/CR (символ \\r): applyOps требует LF-исходник; нормализуйте через normalizeLineEndings() перед parseSlide/applyOps (ADR-01 §1)';

/** Applies disjoint patches from the largest `start` to the smallest. */
export function applyPatches(source: string, patches: readonly Patch[]): string {
  const sorted = [...patches].sort((a, b) => b.start - a.start || b.end - a.end);
  // Ranges are in the coordinates of `source`: validate them all against the
  // original length before any patch changes the length (so an overlap after a
  // shrinking patch is still E018, not a bogus out-of-range E015).
  const length = source.length;
  for (const patch of sorted) {
    if (!Number.isInteger(patch.start) || !Number.isInteger(patch.end) || patch.start < 0 || patch.end < patch.start || patch.end > length) {
      throw new PresentationError({ code: 'E015', message: `некорректный диапазон патча [${patch.start}, ${patch.end})` });
    }
  }
  let out = source;
  let prevStart = Number.POSITIVE_INFINITY;
  for (const patch of sorted) {
    if (patch.end > prevStart) {
      throw new PresentationError({ code: 'E018', message: 'пересекающиеся патчи' });
    }
    prevStart = patch.start;
    out = out.slice(0, patch.start) + patch.text + out.slice(patch.end);
  }
  return out;
}

function requireFree(parsed: ParsedSlide): void {
  if (parsed.frontMatter.layout !== 'free') {
    fail(parsed, 'E013', `операция допустима только в «free»-слайде (layout: ${String(parsed.frontMatter.layout ?? '—')})`);
  }
}

/**
 * Slot value written into `data-slot="…"` (T1.1e, P2): ASCII letters/digits,
 * `-` and `_` are allowed; empty values and characters that would break a
 * quoted attribute or the document (`"`, `'`, `&`, `<`, `\`, newlines) are
 * rejected with E014. Layout slots are `^[a-z][a-z0-9-]*$`, so this only
 * rejects values that could never be a valid slot anyway.
 */
function checkSlotValue(parsed: ParsedSlide, slot: string): void {
  if (slot === '' || /["'&<\\\n\r]/.test(slot)) {
    fail(parsed, 'E014', `недопустимое значение слота: ${JSON.stringify(slot)} (запрещены пустое значение, кавычки, &, <, \\ и переводы строк)`, { slot });
  }
}

/* ------------------------------------------------------------------ *
 * Front matter (ADR-01 §2): set / replace / delete without reordering.
 * ------------------------------------------------------------------ */

/**
 * Block scalar for `notes` (M4): explicit indentation indicator `2` so leading
 * spaces of the first content line survive, plus chomping that round-trips the
 * value exactly:
 * - no trailing `\n` → `|2-` (strip);
 * - one trailing `\n` → `|2` (clip: exactly one trailing line break is kept);
 * - two or more trailing `\n` → `|2+` (keep: all of them are kept).
 * Only-newline / all-whitespace / CR-containing values fall back to a quoted
 * scalar (a block scalar cannot represent them unambiguously).
 */
function formatNotesLines(value: string): string[] {
  if (value === '') return ['notes: |2-'];
  if (/\r/.test(value) || value.replace(/\n/g, '').trim() === '') return [`notes: ${yamlScalar(value)}`];
  let trailing = 0;
  while (trailing < value.length && value[value.length - 1 - trailing] === '\n') trailing += 1;
  const content = trailing > 0 ? value.slice(0, value.length - trailing) : value;
  const contentLines = content.split('\n').map((line) => (line === '' ? '' : `  ${line}`));
  if (trailing === 0) return ['notes: |2-', ...contentLines];
  if (trailing === 1) return ['notes: |2', ...contentLines];
  return ['notes: |2+', ...contentLines, ...Array<string>(trailing).fill('')];
}

function formatFrontMatterLines(key: string, value: string): string[] {
  if (key === 'notes') return formatNotesLines(value);
  return [`${key}: ${yamlScalar(value)}`];
}

/** Lines after the key's line that belong to its (block) value: indented or blank, up to the next top-level key. */
function valueExtent(lines: readonly string[], idx: number): number {
  let j = idx + 1;
  while (j < lines.length && !/^[^\s#]/.test(lines[j]!)) j += 1;
  return j;
}

function opSetFrontMatter(parsed: ParsedSlide, key: string, rawValue: string | number | boolean | undefined): Patch[] {
  if (!SLIDE_FRONT_MATTER_KEYS.includes(key)) {
    fail(parsed, 'E014', `неизвестный ключ front matter «${key}»; разрешены: ${SLIDE_FRONT_MATTER_KEYS.join(', ')}`, { key });
  }
  if (rawValue !== undefined && typeof rawValue !== 'string' && typeof rawValue !== 'number' && typeof rawValue !== 'boolean') {
    fail(parsed, 'E014', `setFrontMatter: value должно быть строкой, числом или boolean (получено ${rawValue === null ? 'null' : Array.isArray(rawValue) ? 'array' : typeof rawValue})`, { key });
  }
  const value = rawValue === undefined ? undefined : String(rawValue);
  const split = splitFrontMatter(parsed.source, { file: parsed.file });
  if (!split) {
    if (value === undefined) fail(parsed, 'E014', `ключ «${key}» не найден: у слайда нет front matter`);
    const block = [`---`, ...formatFrontMatterLines(key, value), `---`, ``].join('\n');
    return [{ start: 0, end: 0, text: block }];
  }
  const fmStart = split.frontMatterOffset;
  const fm = split.frontMatter;
  const lines = fm.split('\n');
  const offsets: number[] = [];
  let acc = fmStart;
  for (const line of lines) {
    offsets.push(acc);
    acc += line.length + 1;
  }
  const idx = lines.findIndex((line) => new RegExp(`^${key}[ \\t]*:`).test(line));
  const fmEnd = fmStart + fm.length;
  const endOfFileNewline = parsed.source[fmEnd] === '\n' ? 1 : 0;
  if (value === undefined) {
    if (idx === -1) fail(parsed, 'E014', `ключ «${key}» отсутствует во front matter`);
    const j = valueExtent(lines, idx);
    const end = j < lines.length ? offsets[j]! : fmEnd + endOfFileNewline;
    return [{ start: offsets[idx]!, end, text: '' }];
  }
  const formatted = formatFrontMatterLines(key, value).join('\n');
  if (idx === -1) {
    // Empty front matter (`---\n---`) has no newline before the closing line:
    // the new key needs to bring its own trailing newline. In a non-empty
    // block the newline before `---` is already there.
    const beforeClose = parsed.source[fmEnd] === '\n';
    return [{ start: fmEnd, end: fmEnd, text: beforeClose ? `\n${formatted}` : `${formatted}\n` }];
  }
  const j = valueExtent(lines, idx);
  // Replace the key's lines but keep the newline of the last replaced line.
  const end = j < lines.length ? offsets[j]! - 1 : fmEnd;
  return [{ start: offsets[idx]!, end, text: formatted }];
}

/* ------------------------------------------------------------------ *
 * Insertion points (T1.1e): comments, `<style>` and compact HTML.
 * ------------------------------------------------------------------ */

interface InsertPoint {
  readonly pos: number;
  readonly lead: string;
  /**
   * `lineStart` — block is placed at the start of a line, keeps/adds its trailing newline;
   * `afterTag` — right after the closing tag (newline + block, original newline follows);
   * `inline` — right before the next token on the same line, no newlines added;
   * `eof` — appended at the end of the body.
   */
  readonly mode: 'lineStart' | 'afterTag' | 'inline' | 'eof';
  /** For `eof`: the body does not end with a newline, so one is prepended. */
  readonly prefixNewline?: boolean;
}

function insertTextAt(point: InsertPoint, block: string): string {
  switch (point.mode) {
    case 'lineStart':
      return block.endsWith('\n') ? block : `${block}\n`;
    case 'afterTag':
      return `\n${stripTrailingNewline(block)}`;
    case 'inline':
      return stripTrailingNewline(block);
    case 'eof':
      return `${point.prefixNewline === true ? '\n' : ''}${block.endsWith('\n') ? block : `${block}\n`}`;
  }
}

/**
 * Next non-whitespace token after `from`, skipping the `exclude` element (the
 * moved element) when it directly follows. Returns -1 at end of source.
 */
function nextTokenAfter(source: string, from: number, exclude?: ParsedElement): number {
  let k = nextNonWhitespace(source, from);
  while (exclude && k !== -1 && k === exclude.range.start) {
    k = nextNonWhitespace(source, elementEnd(source, exclude));
  }
  return k;
}

/**
 * Insertion point «after anchor»: before the next non-whitespace token
 * (comment, `<style>`, next sibling), never jumping over a comment; the
 * closing tag of the anchor's container means «right after the anchor».
 * Compact HTML (next token on the same line) is handled inline.
 */
function insertAfterPoint(parsed: ParsedSlide, anchor: ParsedElement, exclude?: ParsedElement): InsertPoint {
  const source = parsed.source;
  const anchorEnd = elementEnd(source, anchor);
  const anchorEndLine = lineStartOf(source, anchorEnd > 0 ? anchorEnd - 1 : 0);
  const anchorLead = leadAt(source, lineStartOf(source, anchor.range.start));
  const k = nextTokenAfter(source, anchorEnd, exclude);
  if (k === -1) return { pos: anchorEnd, lead: anchorLead, mode: 'afterTag' };
  const kLine = lineStartOf(source, k);
  if (kLine > anchorEndLine) {
    if (source[k] === '<' && source[k + 1] === '/') {
      // Next token is the closing tag of the container: block goes after the anchor.
      return { pos: anchorEnd, lead: anchorLead, mode: 'afterTag' };
    }
    return { pos: kLine, lead: leadAt(source, kLine), mode: 'lineStart' };
  }
  // Same line as the anchor's end: next sibling / comment / closing tag.
  return { pos: k, lead: '', mode: 'inline' };
}

/** Insertion point «before anchor»: line start when the anchor is first on its line, otherwise right before it. */
function insertBeforePoint(parsed: ParsedSlide, anchor: ParsedElement): InsertPoint {
  const source = parsed.source;
  const start = anchor.range.start;
  const lineStart = lineStartOf(source, start);
  if (firstNonBlankOnLine(source, start) === start) return { pos: lineStart, lead: leadAt(source, lineStart), mode: 'lineStart' };
  return { pos: start, lead: '', mode: 'inline' };
}

/** Insertion point for an empty `ul`/`ol` container: before its closing tag with a child indent. */
function insertIntoEmptyContainer(parsed: ParsedSlide, container: ParsedElement): InsertPoint {
  const source = parsed.source;
  const endTag = container.endTag;
  if (endTag) {
    const closePos = endTag.start;
    const closeLine = lineStartOf(source, closePos);
    if (source.slice(container.startTag.end, closePos).includes('\n')) {
      return { pos: closeLine, lead: `${leadAt(source, closeLine)}  `, mode: 'lineStart' };
    }
    return { pos: closePos, lead: '', mode: 'inline' };
  }
  const lead = `${leadAt(source, lineStartOf(source, container.range.start))}  `;
  return { pos: elementEnd(source, container), lead, mode: 'afterTag' };
}

/** End of the body: before a top-level `<style>` (byte-for-byte), otherwise at EOF with the neighbours' indent. */
function appendPoint(parsed: ParsedSlide): InsertPoint {
  const source = parsed.source;
  const style: ParsedStyle | undefined = parsed.styles.find((item) => item.depth === 0);
  if (style) {
    const lineStart = lineStartOf(source, style.range.start);
    if (firstNonBlankOnLine(source, style.range.start) === style.range.start) {
      return { pos: lineStart, lead: leadAt(source, lineStart), mode: 'lineStart' };
    }
    return { pos: style.range.start, lead: '', mode: 'lineStart' };
  }
  let lastTop: ParsedElement | undefined;
  for (const node of parsed.nodes) if (node.type === 'element') lastTop = node;
  const lead = lastTop ? leadAt(source, lineStartOf(source, lastTop.range.start)) : '';
  return {
    pos: source.length,
    lead,
    mode: 'eof',
    prefixNewline: source.length > 0 && !source.endsWith('\n'),
  };
}

/* ------------------------------------------------------------------ *
 * Body ops.
 * ------------------------------------------------------------------ */

function opReplaceElement(_parsed: ParsedSlide, el: ParsedElement, html: string): Patch[] {
  return [{ start: el.range.start, end: elementEnd(_parsed.source, el), text: html }];
}

function opReplaceRange(parsed: ParsedSlide, start: number, end: number, text: string): Patch[] {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > parsed.source.length) {
    fail(parsed, 'E015', `replaceRange: некорректный диапазон [${start}, ${end}) в исходнике длиной ${parsed.source.length}`);
  }
  return [{ start, end, text }];
}

function opSetSlot(parsed: ParsedSlide, el: ParsedElement, slot: string): Patch[] {
  checkSlotValue(parsed, slot);
  const attr = el.attributes['data-slot'];
  if (attr) {
    if (attr.quote === null) {
      // Valueless `data-slot`: rewrite the whole attribute, not just an empty value range.
      return [{ start: attr.range.start, end: attr.range.end, text: `data-slot="${slot}"` }];
    }
    return [{ start: attr.valueRange.start, end: attr.valueRange.end, text: slot }];
  }
  const pos = attrInsertPos(parsed.source, el);
  return [{ start: pos, end: pos, text: ` data-slot="${slot}"` }];
}

interface LayoutSlotList {
  readonly id: string;
  readonly slots: readonly { readonly id: string }[];
}

function layoutContext(options: ApplyOptions): LayoutSlotList | undefined {
  const layout = options.layout;
  if (layout === undefined || layout === null) return undefined;
  if (typeof layout === 'string') {
    const resolved = getLayout(layout);
    return resolved ?? { id: layout, slots: [] };
  }
  const withId = layout as { readonly id?: unknown };
  return { id: typeof withId.id === 'string' ? withId.id : 'layout', slots: layout.slots };
}

function opInsertElement(parsed: ParsedSlide, slot: string, html: string, afterId: string | undefined, options: ApplyOptions): Patch[] {
  if (html.trim() === '') fail(parsed, 'E014', 'insertElement: пустой html');
  checkSlotValue(parsed, slot);
  const layout = layoutContext(options);
  if (layout && !layout.slots.some((item) => item.id === slot)) {
    failAt(parsed, 'E016', 0, `слот «${slot}» не объявлен в раскладке «${layout.id}»; допустимые слоты: ${layout.slots.map((item) => item.id).join(', ') || '—'}`, { slot, layout: layout.id });
  }
  const ctx = slotElements(parsed, slot);
  const containers = slotContainers(parsed, slot);
  let point: InsertPoint;
  if (afterId !== undefined) {
    const anchor = findElement(parsed, afterId);
    if (!ctx.includes(anchor)) {
      failAt(parsed, 'E016', anchor.range.start, `элемент «${afterId}» не принадлежит слоту «${slot}»`, { slot, elementId: afterId });
    }
    point = insertAfterPoint(parsed, anchor);
  } else if (ctx.length > 0) {
    point = insertAfterPoint(parsed, ctx[ctx.length - 1]!);
  } else if (containers.length > 0) {
    // Empty `ul`/`ol`: insert before `</ul>` with a child indent (M2).
    point = insertIntoEmptyContainer(parsed, containers[containers.length - 1]!);
  } else if (layout) {
    // Slot declared in the layout but empty (no tagged elements): append at the end of the body.
    point = appendPoint(parsed);
  } else {
    fail(parsed, 'E016', `слот «${slot}» не найден или не принимает элементы`, { slot });
  }
  return [{ start: point.pos, end: point.pos, text: insertTextAt(point, reindent(html, '', point.lead)) }];
}

function blockConflictMessage(action: 'remove' | 'move', el: ParsedElement, conflict: 'not-first-on-line' | 'same-line-after'): string {
  const why = conflict === 'not-first-on-line'
    ? 'элемент не первый непробельный на строке'
    : 'следующий узел на той же строке';
  return `${action === 'remove' ? 'удаление' : 'перемещение'} элемента «${el.id ?? el.tag}» не поддерживается в компактном HTML: ${why}; переформатируйте слайд (элемент на отдельной строке) или используйте replaceRange/replaceElement`;
}

function opRemoveElement(parsed: ParsedSlide, el: ParsedElement): Patch[] {
  const source = parsed.source;
  if (el.depth > 0 && el.tag !== 'li') {
    // Nested inline/block children (not list items, not top-level): exact element range without trailing trivia.
    return [{ start: el.range.start, end: elementEnd(source, el), text: '' }];
  }
  const conflict = blockOpConflict(source, el);
  if (conflict) {
    failAt(parsed, 'E017', el.range.start, blockConflictMessage('remove', el, conflict), { elementId: el.id, op: 'removeElement', reason: conflict });
  }
  const block = blockRange(source, el, siblingsOf(parsed, el) ?? [el]);
  if (block.end <= block.start) {
    failAt(parsed, 'E017', el.range.start, blockConflictMessage('remove', el, 'not-first-on-line'), { elementId: el.id, op: 'removeElement' });
  }
  return [{ start: block.start, end: block.end, text: '' }];
}

function lockedValuePatches(parsed: ParsedSlide, el: ParsedElement, value: 'true' | null): Patch[] {
  const attr = el.attributes['data-locked'];
  const source = parsed.source;
  if (!attr) {
    if (value === null) return [];
    const pos = attrInsertPos(source, el);
    return [{ start: pos, end: pos, text: ` data-locked="true"` }];
  }
  if (attr.quote === null) {
    // Bare `data-locked` without a value: rewrite the whole attribute.
    const start = withPrecedingBlank(source, attr.range.start);
    return [{ start, end: attr.range.end, text: value === null ? '' : ` data-locked="true"` }];
  }
  if (value === null) {
    return [{ start: withPrecedingBlank(source, attr.range.start), end: attr.range.end, text: '' }];
  }
  return attr.value === value ? [] : [{ start: attr.valueRange.start, end: attr.valueRange.end, text: value }];
}

function stylePatches(parsed: ParsedSlide, el: ParsedElement, mode: 'box' | 'unbox', boxText: string): Patch[] {
  const attr = el.attributes['style'];
  const source = parsed.source;
  if (!attr) {
    if (mode === 'box') {
      const pos = attrInsertPos(source, el);
      const addLocked = el.attributes['data-locked'] ? '' : ` data-locked="true"`;
      return [{ start: pos, end: pos, text: `${addLocked} style="${boxText}"` }];
    }
    return [];
  }
  const decls = inlineDecls(attr.value);
  const keep = decls.filter((decl) => !BOX_PROPS.has(decl.prop)).map((decl) => decl.text);
  // Unboxing an attribute that has non-box declarations keeps them (no patch);
  // an empty/whitespace/valueless `style` has none and is removed (M7).
  if (mode === 'unbox' && decls.length > 0 && keep.length === decls.length) return [];
  const newValue = mode === 'box' ? (keep.length > 0 ? `${keep.join('; ')}; ${boxText}` : boxText) : keep.join('; ');
  if (newValue === '') {
    return [{ start: withPrecedingBlank(source, attr.range.start), end: attr.range.end, text: '' }];
  }
  if (attr.quote === null) {
    // Valueless `style`: rewrite the whole attribute.
    return [{ start: attr.range.start, end: attr.range.end, text: `style="${newValue}"` }];
  }
  if (newValue === attr.value) return [];
  return [{ start: attr.valueRange.start, end: attr.valueRange.end, text: newValue }];
}

function opSetLocked(parsed: ParsedSlide, el: ParsedElement, locked: boolean): Patch[] {
  requireFree(parsed);
  return locked
    ? [...lockedValuePatches(parsed, el, 'true')]
    : [...lockedValuePatches(parsed, el, null), ...stylePatches(parsed, el, 'unbox', '')];
}

function opSetBox(
  parsed: ParsedSlide,
  el: ParsedElement,
  box: { left: number; top: number; width: number; height: number },
): Patch[] {
  requireFree(parsed);
  for (const [name, raw] of Object.entries(box)) {
    if (!Number.isInteger(raw) || (raw as number) < 0) {
      fail(parsed, 'E014', `setBox: ${name} должно быть целым числом ≥ 0 (получено ${String(raw)})`, { box });
    }
  }
  const boxText = boxStyleText(box);
  const patches = [...lockedValuePatches(parsed, el, 'true'), ...stylePatches(parsed, el, 'box', boxText)];
  const lockedAttr = el.attributes['data-locked'];
  const styleAttr = el.attributes['style'];
  if (!lockedAttr && !styleAttr) {
    const pos = attrInsertPos(parsed.source, el);
    return [{ start: pos, end: pos, text: ` data-locked="true" style="${boxText}"` }];
  }
  return patches;
}

/** `data-slot` of the parent container (for `<li>` inside `<ul data-slot="…">`). */
function parentSlotOf(parsed: ParsedSlide, el: ParsedElement): string | undefined {
  return parentOf(parsed, el)?.slot;
}

/**
 * Rewrites (or appends) `data-slot` inside the element's text taken out of the
 * source. A valueless `data-slot` is rewritten as a whole attribute.
 */
function slotRewrittenBlockText(source: string, blockStart: number, blockText: string, el: ParsedElement, slot: string): string {
  const attr = el.attributes['data-slot'];
  if (attr) {
    const whole = attr.quote === null;
    const relStart = (whole ? attr.range.start : attr.valueRange.start) - blockStart;
    const relEnd = (whole ? attr.range.end : attr.valueRange.end) - blockStart;
    const replacement = whole ? `data-slot="${slot}"` : slot;
    return blockText.slice(0, relStart) + replacement + blockText.slice(relEnd);
  }
  const pos = attrInsertPos(source, el) - blockStart;
  return blockText.slice(0, pos) + ` data-slot="${slot}"` + blockText.slice(pos);
}

function opMove(
  parsed: ParsedSlide,
  el: ParsedElement,
  slot: string | undefined,
  beforeId: string | undefined,
  afterId: string | undefined,
  options: ApplyOptions,
): Patch[] {
  const source = parsed.source;
  if (el.depth > 0 && el.tag !== 'li') {
    failAt(parsed, 'E017', el.range.start, `перемещение вложенного элемента <${el.tag}> не поддерживается (v1: только верхний уровень и <li>)`, { elementId: el.id, op: 'moveElement' });
  }
  if (beforeId !== undefined && afterId !== undefined) {
    fail(parsed, 'E014', 'moveElement: указаны одновременно beforeId и afterId');
  }
  if (beforeId === el.id || afterId === el.id) {
    fail(parsed, 'E014', 'moveElement: beforeId/afterId не может быть самим элементом');
  }
  const parentSlot = el.tag === 'li' ? parentSlotOf(parsed, el) : undefined;
  const currentSlot = el.slot ?? parentSlot;
  const crossSlot = slot !== undefined && slot !== currentSlot;
  if (el.tag === 'li' && crossSlot) {
    failAt(parsed, 'E017', el.range.start, '<li> перемещаются только внутри своего списка', { elementId: el.id, slot });
  }
  if (slot !== undefined && crossSlot) checkSlotValue(parsed, slot);
  // Target slot = explicit `slot` or the element's current slot (for <li> — its list's slot);
  // in `free` (no slots) the sibling list of the element is the membership set.
  const targetSlot = slot ?? currentSlot;
  let members: ParsedElement[];
  if (targetSlot !== undefined) {
    members = slotElements(parsed, targetSlot);
    if (!crossSlot && !members.includes(el)) {
      // The element is the container of its own slot (`ul`/`ol` of `bullets`): not a movable member.
      failAt(parsed, 'E017', el.range.start, `элемент «${el.id ?? el.tag}» — контейнер слота «${targetSlot}»: перемещайте его <li> или укажите целевой слот`, { elementId: el.id, slot: targetSlot, op: 'moveElement' });
    }
  } else {
    members = siblingsOf(parsed, el) ?? [el];
  }
  const conflict = blockOpConflict(source, el);
  if (conflict) {
    failAt(parsed, 'E017', el.range.start, blockConflictMessage('move', el, conflict), { elementId: el.id, op: 'moveElement', reason: conflict });
  }
  const sibs = siblingsOf(parsed, el) ?? [el];
  const block = blockRange(source, el, sibs);
  if (block.end <= block.start) {
    failAt(parsed, 'E017', el.range.start, blockConflictMessage('move', el, 'not-first-on-line'), { elementId: el.id, op: 'moveElement' });
  }
  let blockText = source.slice(block.start, block.end);
  // M1: `data-slot` is written only when the effective slot changes
  // (`<li>` whose slot equals its parent list slot gets no `data-slot`).
  if (slot !== undefined && slot !== currentSlot) {
    blockText = slotRewrittenBlockText(source, block.start, blockText, el, slot);
  }
  let point: InsertPoint;
  if (beforeId !== undefined || afterId !== undefined) {
    const anchorId = (beforeId ?? afterId)!;
    const anchor = findElement(parsed, anchorId);
    if (!members.includes(anchor)) {
      failAt(parsed, 'E016', anchor.range.start, `элемент «${anchorId}» не принадлежит слоту «${targetSlot ?? '—'}»`, { slot: targetSlot, elementId: anchorId });
    }
    point = beforeId !== undefined ? insertBeforePoint(parsed, anchor) : insertAfterPoint(parsed, anchor, el);
  } else {
    const pool = members.filter((member) => member !== el);
    if (pool.length === 0) {
      // T1.11 m3: moving into an empty slot with a layout context appends the block
      // to the end of the body, exactly like `insertElement` into an empty slot.
      // Without a layout context (or when the layout does not declare the slot) the
      // old E016 stays.
      const layout = targetSlot !== undefined ? layoutContext(options) : undefined;
      const declared =
        layout !== undefined && targetSlot !== undefined && layout.slots.some((item) => item.id === targetSlot);
      if (members.length === 0 && declared) {
        point = appendPoint(parsed);
      } else {
        failAt(parsed, 'E016', el.range.start, targetSlot !== undefined ? `слот «${targetSlot}» не принимает элементы` : 'нет соседей для перемещения', { slot: targetSlot });
      }
    } else {
      const anchor = pool[pool.length - 1]!;
      point = insertAfterPoint(parsed, anchor, el);
    }
  }
  const fromLead = leadAt(source, block.start);
  const newBlock = reindent(blockText, fromLead, point.lead);
  const insertText = insertTextAt(point, newBlock);
  const removePatch: Patch = { start: block.start, end: block.end, text: '' };
  const insertPatch: Patch = { start: point.pos, end: point.pos, text: insertText };
  return [removePatch, insertPatch];
}

/* ------------------------------------------------------------------ *
 * Undo script (ADR-04 §3): keeps of the current source + literal text.
 * ------------------------------------------------------------------ */

type Token = { kind: 'keep'; start: number; end: number } | { kind: 'text'; text: string; pos: number };

function net(patch: Patch): number {
  return patch.text.length - (patch.end - patch.start);
}

/**
 * Shift for the START of a kept region: empty (insertion) patches at exactly
 * `offset` count — the content of old `offset` moves after the inserted text.
 */
function deltaStart(patches: readonly Patch[], offset: number): number {
  let delta = 0;
  for (const patch of patches) {
    if (patch.end <= offset) delta += net(patch);
  }
  return delta;
}

/**
 * Shift for the END of a kept region: an insertion at exactly `offset` does
 * not count — the region before it stays in place.
 */
function deltaEnd(patches: readonly Patch[], offset: number): number {
  let delta = 0;
  for (const patch of patches) {
    if (patch.end < offset || (patch.end === offset && patch.start < patch.end)) delta += net(patch);
  }
  return delta;
}

/** Transforms the undo script of `base` through `patches` (computed on `base`) into a script over the patched source. */
function transformTokens(tokens: readonly Token[], patches: readonly Patch[], base: string): Token[] {
  if (patches.length === 0) return [...tokens];
  const sorted = [...patches].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Token[] = [];
  for (const token of tokens) {
    if (token.kind === 'text') {
      let pos = token.pos;
      const inside = sorted.find((p) => p.start < pos && pos < p.end);
      if (inside) {
        pos = inside.start + deltaStart(sorted, inside.start);
      } else {
        pos = pos + deltaStart(sorted, pos);
      }
      out.push({ kind: 'text', text: token.text, pos });
      continue;
    }
    const { start, end } = token;
    let cursor = start;
    for (const patch of sorted) {
      if (patch.end <= cursor) continue;
      if (patch.start >= end) break;
      if (patch.start > cursor) {
        out.push({ kind: 'keep', start: cursor + deltaStart(sorted, cursor), end: patch.start + deltaEnd(sorted, patch.start) });
      }
      const from = Math.max(cursor, patch.start);
      const to = Math.min(end, patch.end);
      if (to > from) {
        const mappedStart = patch.start + deltaStart(sorted, patch.start);
        // All literals from one patch region belong to its image gap: position
        // them at the region's image start so they stay in order and merge.
        out.push({ kind: 'text', text: base.slice(from, to), pos: mappedStart });
      }
      cursor = Math.max(cursor, patch.end);
      if (cursor >= end) break;
    }
    if (cursor < end) {
      out.push({ kind: 'keep', start: cursor + deltaStart(sorted, cursor), end: end + deltaEnd(sorted, end) });
    }
  }
  out.sort((a, b) => (a.kind === 'keep' ? a.start : a.pos) - (b.kind === 'keep' ? b.start : b.pos));
  const merged: Token[] = [];
  for (const token of out) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push(token);
      continue;
    }
    if (token.kind === 'text' && prev.kind === 'text' && token.pos >= prev.pos && token.pos <= prev.pos + prev.text.length) {
      merged[merged.length - 1] = { kind: 'text', text: prev.text + token.text, pos: prev.pos };
      continue;
    }
    if (token.kind === 'keep' && prev.kind === 'keep' && prev.end === token.start) {
      merged[merged.length - 1] = { kind: 'keep', start: prev.start, end: token.end };
      continue;
    }
    merged.push(token);
  }
  return merged;
}

function tokensToPatches(tokens: readonly Token[], sourceLength: number): Patch[] {
  const patches: Patch[] = [];
  // `cursor` is the offset right after the last keep — the start of the gap
  // currently being accumulated.
  let cursor = 0;
  let text = '';
  let textPos = -1;
  const flush = (end: number): void => {
    // A gap between keeps is dropped on undo; accumulated literals replace the
    // whole gap (a pure insertion undo has no literals, only the dropped gap).
    if (textPos !== -1 || end > cursor) {
      patches.push({ start: cursor, end, text });
      text = '';
      textPos = -1;
    }
    cursor = end;
  };
  for (const token of tokens) {
    if (token.kind === 'keep') {
      flush(token.start);
      cursor = token.end;
      continue;
    }
    text += token.text;
    if (textPos === -1) textPos = token.pos;
  }
  flush(sourceLength);
  return patches;
}

/* ------------------------------------------------------------------ *
 * applyOps
 * ------------------------------------------------------------------ */

function applyOp(parsed: ParsedSlide, op: Op, options: ApplyOptions): Patch[] {
  switch (op.op) {
    case 'setFrontMatter':
      return opSetFrontMatter(parsed, op.key, op.value);
    case 'replaceElement':
      return opReplaceElement(parsed, findElement(parsed, op.elementId), op.html);
    case 'replaceRange':
      return opReplaceRange(parsed, op.start, op.end, op.text);
    case 'setSlot':
      return opSetSlot(parsed, findElement(parsed, op.elementId), op.slot);
    case 'insertElement':
      return opInsertElement(parsed, op.slot, op.html, op.afterId, options);
    case 'removeElement':
      return opRemoveElement(parsed, findElement(parsed, op.elementId));
    case 'setLocked':
      return opSetLocked(parsed, findElement(parsed, op.elementId), op.locked);
    case 'moveElement':
      return opMove(parsed, findElement(parsed, op.elementId), op.slot, op.beforeId, op.afterId, options);
    case 'setBox':
      return opSetBox(parsed, findElement(parsed, op.elementId), op.box);
    default: {
      fail(parsed, 'E014', `неизвестная операция: ${JSON.stringify((op as { op?: unknown }).op)}`);
    }
  }
}

/**
 * Applies `ops` to the slide one at a time (re-parse after each) and returns
 * the new source with forward patches grouped per op and the mechanical
 * inverse. Op-level errors (unknown id, op outside `free`, bad range, compact
 * HTML block op, CRLF source, …) throw `PresentationError` with codes
 * E012–E018; overlapping patches produced by one op on a degenerate tree (e.g.
 * a nested element of the same slot as a `moveElement` target) are reported as
 * E017 with `details.reason: 'nested-range'` (T1.11 m2), not as an internal
 * E018. A failed `validate` returns
 * `{ ok: false, code: 'E019', source: original, errors }` — rollback (ADR-04).
 *
 * A source containing `\r` is rejected with E015 before any op: normalize with
 * `normalizeLineEndings` first (host/CLI). Injected text containing `\r` is
 * rejected the same way after the op is applied.
 */
export function applyOps(parsed: ParsedSlide, ops: readonly Op[], options: ApplyOptions = {}): ApplyResult {
  const originalSource = parsed.source;
  const sourceCr = originalSource.indexOf('\r');
  if (sourceCr !== -1) {
    failAt(parsed, 'E015', sourceCr, CRLF_MESSAGE, { hint: 'normalizeLineEndings' });
  }
  let source = parsed.source;
  let current = parsed;
  const forward: PatchGroup[] = [];
  let undo: Token[] = source.length > 0 ? [{ kind: 'keep', start: 0, end: source.length }] : [];
  for (const op of ops) {
    const patches = applyOp(current, op, options).filter((patch) => source.slice(patch.start, patch.end) !== patch.text);
    if (patches.length === 0) continue;
    let nextSource: string;
    try {
      nextSource = applyPatches(source, patches);
    } catch (error) {
      // T1.11 m2: one op can produce overlapping patches on a degenerate tree
      // (nested elements sharing a range, e.g. a nested `data-slot="steps"` inside
      // a step). That is an operation-level conflict, not the internal E018 of
      // `applyPatches`; the source is untouched (the throw happens before any write).
      if (error instanceof PresentationError && error.code === 'E018') {
        const at = Math.min(...patches.map((patch) => patch.start));
        const loc = locationAt(current.file, source, Math.min(at, Math.max(0, source.length - 1)));
        throw new PresentationError({
          code: 'E017',
          file: loc.file,
          line: loc.line,
          column: loc.column,
          message: `операция «${op.op}» не может быть применена: её патчи пересекаются (вырожденное дерево — вложенный элемент в том же диапазоне); исходник не изменён`,
          details: { reason: 'nested-range', op: op.op },
        });
      }
      throw error;
    }
    const nextCr = nextSource.indexOf('\r');
    if (nextCr !== -1) {
      const loc = locationAt(current.file, nextSource, nextCr);
      throw new PresentationError({
        code: 'E015',
        file: loc.file,
        line: loc.line,
        column: loc.column,
        message: `${CRLF_MESSAGE} (CR появился в тексте, который записывает операция «${op.op}»)`,
        details: { hint: 'normalizeLineEndings', op: op.op },
      });
    }
    // A no-op op (e.g. a move to the same place, identical replacement):
    // no group, no inverse, no re-parse.
    if (nextSource === source) continue;
    const group: PatchGroup = { op, patches: [...patches] };
    undo = transformTokens(undo, patches, source);
    source = nextSource;
    forward.push(group);
    current = parseSlide(source, { file: parsed.file });
  }
  const inverse = tokensToPatches(undo, source.length);
  if (applyPatches(source, inverse) !== originalSource) {
    throw new PresentationError({
      code: 'E018',
      file: parsed.file,
      message: 'внутренняя ошибка: обратный патч не восстанавливает исходник',
    });
  }
  if (options.validate) {
    const errors = options.validate(current);
    if (errors.length > 0) {
      return { ok: false, code: 'E019', source: originalSource, changed: false, patches: [], inverse: [], errors };
    }
  }
  return { ok: true, source, changed: source !== originalSource, patches: forward, inverse };
}

/** Convenience: `{ start, end }` of a range as a `PresentationError` location helper. */
export function rangeLocation(file: string, source: string, start: number): { file: string; line: number; column: number } {
  return locationOfRange(file, source, { start, end: start }, lineStarts(source));
}
