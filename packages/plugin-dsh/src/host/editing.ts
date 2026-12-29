/**
 * Live editing of one slide (T4.1): the host implementation behind the four
 * UI commands `prs_slide_source_get`, `prs_slide_preview`, `prs_slide_patch`
 * and `prs_slide_source_put`.
 *
 * Fast path: every operation reads/writes ONE slide file through `applyOps` +
 * `validate` and compiles ONLY the target slide (`compileDeck` on a deck with
 * that single slide — Mermaid cache, measurements and lint included). Full
 * `prs_lint_run` / `prs_deck_open` / `prs_export_run` are never used here.
 *
 * Canonical source (orchestrator decision Q3/§4): `normalizeLineEndings` →
 * `parseSlide` → `reconcileIds` (if changed: re-parse) → `parseSlide`; the hash
 * is SHA-256 of the canonical UTF-8 text. `source_get` / `preview` never write
 * the slide file. `source_put` writes the reconciled text; `patch` writes the
 * result of `applyOps` as-is (it does not add ids to newly inserted nodes).
 * Both mutations require `baseHash` of the canonical source; a mismatch is
 * `E409 STALE_SOURCE` and nothing is written.
 *
 * Validation and compilation happen BEFORE any write: an `E019` (validator),
 * a core `E0xx`/`E6xx` compile error or an `E014…E018` op error returns an
 * error envelope and leaves the file byte-for-byte untouched. Only a compiled,
 * valid candidate is written (`writeSlide`, atomic). Compile errors keep the
 * last good canvas render on the client.
 *
 * `runExclusive(deckId, …)` is the ONLY queue used (the same per-deck chain as
 * build/render/lint); `source_get` is a synchronous read without the queue.
 *
 * @module host/editing
 */

import { createHash } from 'node:crypto';
import { basename, join, resolve } from 'node:path';

import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  applyOps,
  compileDeck,
  createLintFn,
  getLayout,
  listSlideFiles,
  normalizeLineEndings,
  parseSlide,
  readDeck,
  readDeckTokens,
  readDeckYaml,
  readSlide,
  reconcileIds,
  slideFromParsed,
  validateSlide,
  validateSlideAsFn,
  writeSlide,
} from '@prs/core';
import type {
  ApplyValidationIssue,
  CompiledSlide,
  LoadedDeck,
  LoadedSlide,
  Op,
  ParsedElement,
  ParsedSlide,
  PresentationWarning,
  SourceRange,
} from '@prs/core';

import type {
  EditBox,
  EditElementView,
  EditLayoutInfo,
  EditLintView,
  EditParseError,
  EditPatchArgs,
  EditPatchResult,
  EditSlideArgs,
  EditSlideResult,
  EditSlideView,
  EditSourcePutArgs,
  EditSourcePutResult,
  EditableDomStep,
  EditableNodeView,
  Envelope,
  Issue,
  PrsError,
} from './contracts.js';
import { HostError, PRS_ERROR_CODES, ok, toEnvelope, toPrsError } from './errors.js';
import type { DeckService } from './service.js';
import { toCanvasHtml } from './service.js';

const { SLIDE_NOT_FOUND, STALE_SOURCE, INTERNAL } = PRS_ERROR_CODES;

const STALE_MESSAGE = 'исходник изменён вне этого редактора; перечитайте слайд';

/** Tags whose inner content is plain editable text (T4.1, Q7): `p, li, h1–h4, td, th, figcaption, blockquote`. */
const EDITABLE_TAGS: ReadonlySet<string> = new Set(['p', 'li', 'h1', 'h2', 'h3', 'h4', 'td', 'th', 'figcaption', 'blockquote']);

/** SVG/HTML void elements have no `endTag`; `contentRange` falls back to `range.end`. */
function contentRangeOf(el: ParsedElement): SourceRange {
  return { start: el.startTag.end, end: el.endTag !== undefined ? el.endTag.start : el.range.end };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/* -------------------------------------------------------------------------- */
/* Canonical source, hash and argument helpers                                 */
/* -------------------------------------------------------------------------- */

interface CanonicalState {
  /** Canonical source: LF, one trailing newline, reconciled `data-id`s. */
  readonly source: string;
  readonly parsed: ParsedSlide;
  readonly reconciled: boolean;
}

/** `normalizeLineEndings` → `parseSlide` → `reconcileIds` (re-parse when changed) → `parseSlide`. */
function canonicalizeSlide(rawSource: string, file: string): CanonicalState {
  const normalized = normalizeLineEndings(rawSource);
  const first = parseSlide(normalized, { file });
  const reconciled = reconcileIds(first);
  if (!reconciled.changed) return { source: normalized, parsed: first, reconciled: false };
  const parsed = parseSlide(reconciled.source, { file });
  return { source: parsed.source, parsed, reconciled: true };
}

interface CanonicalCandidate {
  /** Always LF + one trailing newline; `reconcileIds` applied when the text parses. */
  readonly source: string;
  readonly parsed: ParsedSlide | null;
}

/**
 * Canonical view of `rawSource` for a mutation: always a string (normalized raw
 * text when the old source cannot be parsed — the editor may repair a broken
 * slide through `prs_slide_source_put`); `parsed` is `null` in that case.
 */
function canonicalCandidate(rawSource: string, file: string): CanonicalCandidate {
  const normalized = normalizeLineEndings(rawSource);
  try {
    const canon = canonicalizeSlide(rawSource, file);
    return { source: canon.source, parsed: canon.parsed };
  } catch {
    return { source: normalized, parsed: null };
  }
}

function boxOfValidated(value: unknown): EditBox | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const left = raw['left'];
  const top = raw['top'];
  const width = raw['width'];
  const height = raw['height'];
  if (typeof left !== 'number' || typeof top !== 'number' || typeof width !== 'number' || typeof height !== 'number') return null;
  return { left, top, width, height };
}

/**
 * Runs `applyOps` with the same validator as `patchSlide` (`validateSlide` +
 * layout context; `getLayout(layout) ?? slide.layout`).
 */
function runApplyOps(
  parsed: ParsedSlide,
  ops: readonly Op[],
  index: number,
  file: string,
  layoutId: string,
): ReturnType<typeof applyOps> {
  const layout = getLayout(layoutId);
  const layoutContext = layout ?? layoutId;
  const validate = (candidate: ParsedSlide): readonly ApplyValidationIssue[] =>
    validateSlide(slideFromParsed(candidate, { index, file }), layoutContext);
  return applyOps(parsed, ops, { validate, layout: layoutContext });
}

/* -------------------------------------------------------------------------- */
/* Elements, editables, DOM path, layout info, boxes                           */
/* -------------------------------------------------------------------------- */

function collectElements(parsed: ParsedSlide): EditElementView[] {
  const out: EditElementView[] = [];
  for (const el of parsed.allElements) {
    const id = el.id;
    if (id === undefined || id === '') continue;
    const editable = EDITABLE_TAGS.has(el.tag);
    const view: EditElementView = {
      id,
      kind: el.kind,
      tag: el.tag,
      locked: el.locked ?? false,
      sourceRange: { start: el.range.start, end: el.range.end },
      editable,
    };
    if (el.slot !== undefined) view.slot = el.slot;
    if (el.fragment !== undefined) view.fragment = el.fragment;
    if (editable) view.contentRange = contentRangeOf(el);
    out.push(view);
  }
  return out;
}

/**
 * Browser-DOM shape of a parsed slide. The parse model hoists implied elements
 * without source location (notably an auto-inserted `<tbody>`), so the DOM path
 * is built from a virtual tree: `tr` children of a `<table>` are grouped into an
 * implied `tbody` exactly like the HTML parser does in the browser.
 */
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
      // A section (thead/tbody/tfoot/caption/colgroup) or any other element
      // closes the current implied tbody; browser DOM is built the same way.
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

function nearestAncestor(ancestors: readonly ParsedElement[], predicate: (el: ParsedElement) => boolean): ParsedElement | null {
  for (let i = ancestors.length - 1; i >= 0; i -= 1) {
    const el = ancestors[i];
    if (el !== undefined && predicate(el)) return el;
  }
  return null;
}

/** All `tr` of a table in document order, including `thead`/`tbody`/`tfoot`; nested tables are not descended into. */
function collectTableRows(table: ParsedElement): ParsedElement[] {
  const rows: ParsedElement[] = [];
  const visit = (el: ParsedElement): void => {
    for (const child of el.children) {
      if (child.type !== 'element') continue;
      if (child.tag === 'tr') {
        rows.push(child);
        continue;
      }
      if (child.tag === 'table') continue;
      visit(child);
    }
  };
  visit(table);
  return rows;
}

function editableViewOf(el: ParsedElement, domPath: readonly EditableDomStep[], ancestors: readonly ParsedElement[]): EditableNodeView {
  const view: EditableNodeView = {
    tag: el.tag,
    domPath: domPath.map((step) => ({ tag: step.tag, index: step.index })),
    sourceRange: { start: el.range.start, end: el.range.end },
    contentRange: contentRangeOf(el),
  };
  if (el.id !== undefined && el.id !== '') view.id = el.id;

  if (el.tag === 'li') {
    const list = nearestAncestor(ancestors, (item) => item.tag === 'ul' || item.tag === 'ol');
    if (list !== null) {
      if (list.id !== undefined && list.id !== '') view.listId = list.id;
      view.listTag = list.tag;
      if (list.slot !== undefined) view.listSlot = list.slot;
      view.itemTag = 'li';
      const items = list.children.filter((node): node is ParsedElement => node.type === 'element' && node.tag === 'li');
      const itemIndex = items.indexOf(el);
      if (itemIndex >= 0) view.itemIndex = itemIndex;
    }
  }

  if (el.tag === 'td' || el.tag === 'th') {
    const table = nearestAncestor(ancestors, (item) => item.tag === 'table');
    if (table !== null) {
      const idTable =
        table.id !== undefined && table.id !== ''
          ? table
          : nearestAncestor(ancestors, (item) => item.tag === 'table' && item.id !== undefined && item.id !== '');
      if (idTable !== null && idTable.id !== undefined && idTable.id !== '') view.tableId = idTable.id;
      const row = nearestAncestor(ancestors, (item) => item.tag === 'tr');
      if (row !== null) {
        const rows = collectTableRows(table);
        const rowIndex = rows.indexOf(row);
        if (rowIndex >= 0) view.rowIndex = rowIndex;
        const cells = row.children.filter(
          (node): node is ParsedElement => node.type === 'element' && (node.tag === 'th' || node.tag === 'td'),
        );
        const cellIndex = cells.indexOf(el);
        if (cellIndex >= 0) view.cellIndex = cellIndex;
      }
    }
  }

  return view;
}

/**
 * Every text node of the editable subset (with or without `data-id`), in
 * document order, with a browser-DOM `domPath` that accounts for an implied
 * `<tbody>` and with list/table addressing (`listId/itemIndex/listSlot`,
 * `tableId/rowIndex/cellIndex`).
 */
function collectEditables(parsed: ParsedSlide): EditableNodeView[] {
  const out: EditableNodeView[] = [];
  const walk = (nodes: readonly ShapeNode[], path: readonly EditableDomStep[], ancestors: readonly ParsedElement[]): void => {
    const counts = new Map<string, number>();
    for (const node of nodes) {
      const index = counts.get(node.tag) ?? 0;
      counts.set(node.tag, index + 1);
      const nextPath: EditableDomStep[] = [...path, { tag: node.tag, index }];
      const el = node.element;
      if (el !== null && EDITABLE_TAGS.has(el.tag)) out.push(editableViewOf(el, nextPath, ancestors));
      walk(node.children, nextPath, el !== null ? [...ancestors, el] : ancestors);
    }
  };
  walk(rootShape(parsed), [], []);
  return out;
}

/** `getLayout(layout)` as JSON-safe layout info; `null` for an unknown layout. */
export function layoutInfoOf(layoutId: string): EditLayoutInfo | null {
  const def = getLayout(layoutId);
  if (def === undefined) return null;
  const info: EditLayoutInfo = {
    id: def.id,
    slots: def.slots.map((slot) => ({
      id: slot.id,
      required: slot.required,
      multiple: slot.multiple,
      kinds: [...slot.kinds],
    })),
    constraints: { ...def.constraints },
  };
  if (def.name !== undefined) info.name = def.name;
  return info;
}

/** `CompiledSlide.measurements.elements` → `{[data-id]: {left, top, width, height}}`; `{}` without measurements. */
export function boxesOf(compiled: CompiledSlide): Record<string, EditBox> {
  const out: Record<string, EditBox> = {};
  const elements = compiled.measurements?.elements;
  if (!Array.isArray(elements)) return out;
  for (const metrics of elements) {
    if (metrics === null || typeof metrics !== 'object') continue;
    const id = metrics.id;
    if (typeof id !== 'string' || id === '') continue;
    const box = boxOfValidated(metrics.box);
    if (box === null) continue;
    out[id] = box;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Edit view                                                                   */
/* -------------------------------------------------------------------------- */

interface EditViewInput {
  readonly deckId: string;
  readonly slideId: string;
  readonly file: string;
  readonly index: number;
  readonly source: string;
  readonly parsed: ParsedSlide | null;
  readonly parseError?: EditParseError;
}

function buildEditView(input: EditViewInput): EditSlideView {
  const hash = sha256Hex(input.source);
  const base = { deckId: input.deckId, slideId: input.slideId, file: input.file, index: input.index, source: input.source, hash };
  if (input.parsed === null) {
    return {
      ...base,
      layout: '',
      title: '',
      elements: [],
      editables: [],
      layoutInfo: null,
      ...(input.parseError !== undefined ? { parseError: input.parseError } : {}),
    };
  }
  const fm = input.parsed.frontMatter;
  const layout = typeof fm['layout'] === 'string' ? fm['layout'] : '';
  const title = typeof fm['title'] === 'string' ? fm['title'] : '';
  return {
    ...base,
    layout,
    title,
    elements: collectElements(input.parsed),
    editables: collectEditables(input.parsed),
    layoutInfo: layoutInfoOf(layout),
  };
}

function parseErrorOf(error: unknown): EditParseError {
  const prs = toPrsError(error);
  const out: EditParseError = { code: prs.code, message: prs.message };
  if (prs.line !== undefined) out.line = prs.line;
  if (prs.column !== undefined) out.column = prs.column;
  return out;
}

/* -------------------------------------------------------------------------- */
/* Single-slide compile                                                        */
/* -------------------------------------------------------------------------- */

export interface SingleSlideCompileInput {
  readonly root: string;
  readonly deckId: string;
  readonly deck: LoadedDeck;
  readonly file: string;
  readonly index: number;
  readonly source: string;
}

export interface SingleSlideCompileData {
  html: string;
  width: number;
  height: number;
  lint: EditLintView;
  boxes: Record<string, EditBox>;
}

export type SingleSlideCompileOutcome =
  | { ok: true; data: SingleSlideCompileData }
  | { ok: false; error: PrsError };

/**
 * Compiles ONLY the target slide: `compileDeck({...deck, slides:[slide]})` with
 * the service engine, `validateSlideAsFn()`, `createLintFn()`, the deck tokens,
 * the deck's `build/mermaid` cache and `buildRender: {assetsBaseUrl:'../assets',
 * fontsBaseUrl:'../assets/fonts'}`. Does not write `build/`, `deck.json` or
 * thumbnails (only the Mermaid SVG cache is reusable). Returns the canvas-ready
 * HTML, the slide lint, `1920×1080` and measured boxes, or the first compile
 * error as a core-coded envelope (`details.slideId` added).
 */
export async function singleSlideCompile(
  service: DeckService,
  input: SingleSlideCompileInput,
): Promise<SingleSlideCompileOutcome> {
  const parsed = parseSlide(input.source, { file: input.file });
  const slide = slideFromParsed(parsed, { index: input.index, file: input.file });
  const oneDeck: LoadedDeck = { ...input.deck, slides: [slide] };
  const compiled = await compileDeck(oneDeck, {
    engine: service.getEngine(),
    validate: validateSlideAsFn(),
    lint: createLintFn(),
    deckTokens: readDeckTokens(input.root),
    mermaidCacheDir: join(input.root, 'build', 'mermaid'),
    buildRender: { assetsBaseUrl: '../assets', fontsBaseUrl: '../assets/fonts' },
  });
  const firstError = compiled.errors[0];
  if (firstError !== undefined) {
    const prs = toPrsError(firstError);
    prs.details = { ...(prs.details ?? {}), slideId: slide.id !== '' ? slide.id : input.file };
    return { ok: false, error: prs };
  }
  const compiledSlide = compiled.slides[0];
  if (compiledSlide === undefined) {
    return { ok: false, error: { code: INTERNAL, message: `слайд «${slide.id || input.file}» не скомпилирован` } };
  }
  const htmlSource = compiledSlide.buildHtml ?? compiledSlide.staticHtml;
  if (htmlSource === undefined) {
    return { ok: false, error: { code: INTERNAL, message: `слайд «${slide.id || input.file}» не имеет HTML для превью` } };
  }
  const issues: Issue[] = compiledSlide.lint.map((issue) => ({ ...issue, metrics: { ...issue.metrics } }));
  let errors = 0;
  let warnings = 0;
  for (const issue of issues) {
    if (issue.severity === 'error') errors += 1;
    else warnings += 1;
  }
  const data: SingleSlideCompileData = {
    html: toCanvasHtml(htmlSource, input.deckId),
    width: CANVAS_WIDTH,
    height: CANVAS_HEIGHT,
    lint: { errors, warnings, issues },
    boxes: boxesOf(compiledSlide),
  };
  return { ok: true, data };
}

/* -------------------------------------------------------------------------- */
/* Tolerant slide location (broken source: the editor must still open it)      */
/* -------------------------------------------------------------------------- */

interface SlideLocation {
  readonly file: string;
  readonly index: number;
  readonly rawSource: string;
}

/** Best-effort front-matter `id` of an unparseable slide (`^id: value` in the leading `---` block). */
function guessSlideId(rawSource: string): string | null {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)(?:\r?\n---(?:\r?\n|$)|$)/.exec(rawSource);
  if (block === null) return null;
  const idLine = /^id:[ \t]*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/m.exec(block[1] ?? '');
  if (idLine === null) return null;
  return idLine[1] ?? idLine[2] ?? idLine[3] ?? null;
}

/**
 * Finds a slide file by front-matter id without requiring the whole deck (or
 * the target itself) to parse. Used by `source_get` and by `source_put` when
 * the target slide is broken. Returns `null` when no file matches.
 */
function locateSlideLoose(root: string, slideId: string): SlideLocation | null {
  const files = listSlideFiles(root).slides;
  const broken: { location: SlideLocation; guessedId: string | null }[] = [];
  for (let index = 0; index < files.length; index += 1) {
    const entry = files[index];
    if (entry === undefined) continue;
    const rawSource = readSlide(entry.path, { root });
    try {
      const parsed = parseSlide(rawSource, { file: entry.file });
      const id = typeof parsed.frontMatter['id'] === 'string' ? parsed.frontMatter['id'] : '';
      if (id === slideId) return { file: entry.file, index, rawSource };
    } catch {
      broken.push({ location: { file: entry.file, index, rawSource }, guessedId: guessSlideId(rawSource) });
    }
  }
  const matched = broken.find((item) => item.guessedId === slideId);
  if (matched !== undefined) return matched.location;
  if (broken.length === 1) return broken[0]?.location ?? null;
  return null;
}

/**
 * Tolerant load of the target slide for a mutation: `readDeck` normally; when
 * the ONLY unparseable slide is the target itself, the rest of the deck is
 * re-read loosely (YAML + files) so `source_put` can repair it. Any other deck
 * error (another broken slide, duplicate ids, E010…) is returned unchanged.
 */
function loadMutationTarget(root: string, deckId: string, slideId: string): { deck: LoadedDeck; file: string; index: number; rawSource: string } {
  let readError: unknown = new HostError(INTERNAL, 'не удалось прочитать деку');
  try {
    const deck = readDeck(root);
    const slide = deck.slides.find((item) => item.id === slideId);
    if (slide === undefined) {
      throw new HostError(SLIDE_NOT_FOUND, `слайд «${slideId}» не найден в деке «${deckId}»`, { slideId });
    }
    return { deck, file: slide.file, index: slide.index, rawSource: slide.source };
  } catch (error) {
    if (error instanceof HostError) throw error;
    readError = error;
  }

  const yaml = readDeckYaml(root);
  const listed = listSlideFiles(root);
  const slides: LoadedSlide[] = [];
  const broken: { location: SlideLocation; guessedId: string | null }[] = [];
  for (let index = 0; index < listed.slides.length; index += 1) {
    const entry = listed.slides[index];
    if (entry === undefined) continue;
    const rawSource = readSlide(entry.path, { root });
    try {
      const parsed = parseSlide(rawSource, { file: entry.file });
      slides.push(slideFromParsed(parsed, { index, file: entry.file }));
    } catch {
      broken.push({ location: { file: entry.file, index, rawSource }, guessedId: guessSlideId(rawSource) });
    }
  }
  if (broken.length !== 1) throw readError;
  const targetBroken = broken[0];
  if (targetBroken === undefined) throw readError;
  if (slides.some((slide) => slide.id === slideId)) throw readError;
  const guessed = targetBroken.guessedId;
  if (guessed !== null && guessed !== slideId) throw readError;
  // Duplicate front-matter ids among the other slides are still a deck error.
  const seen = new Set<string>();
  for (const slide of slides) {
    if (slide.id === '') continue;
    if (seen.has(slide.id)) throw readError;
    seen.add(slide.id);
  }
  const warnings: PresentationWarning[] = [...listed.warnings];
  const deck: LoadedDeck = {
    ...yaml,
    slug: basename(resolve(root)),
    root: resolve(root),
    slides,
    warnings,
  };
  return { deck, file: targetBroken.location.file, index: targetBroken.location.index, rawSource: targetBroken.location.rawSource };
}

/* -------------------------------------------------------------------------- */
/* prs_slide_source_get                                                        */
/* -------------------------------------------------------------------------- */

/**
 * `prs_slide_source_get {deckId, slideId}` — canonical source + hash, elements,
 * editables, layout info. Never writes. When the canonical text cannot be
 * parsed (`parseSlide` throws: unclosed front matter, YAML error, …) the slide
 * still opens: `ok:true` with `source`, `hash`, empty element lists,
 * `layoutInfo:null` and `parseError {code,message,line?,column?}`.
 */
export function readSlideForEdit(service: DeckService, args: EditSlideArgs): Envelope<EditSlideView> {
  try {
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    let location: SlideLocation | null = null;
    try {
      const deck = readDeck(root);
      const slide = deck.slides.find((item) => item.id === args.slideId);
      if (slide === undefined) {
        throw new HostError(SLIDE_NOT_FOUND, `слайд «${args.slideId}» не найден в деке «${args.deckId}»`, { slideId: args.slideId });
      }
      location = { file: slide.file, index: slide.index, rawSource: slide.source };
    } catch (error) {
      if (error instanceof HostError) throw error;
      location = locateSlideLoose(root, args.slideId);
      if (location === null) throw error;
    }

    try {
      const canonical = canonicalizeSlide(location.rawSource, location.file);
      return ok(
        buildEditView({
          deckId: args.deckId,
          slideId: args.slideId,
          file: location.file,
          index: location.index,
          source: canonical.source,
          parsed: canonical.parsed,
        }),
      );
    } catch (error) {
      return ok(
        buildEditView({
          deckId: args.deckId,
          slideId: args.slideId,
          file: location.file,
          index: location.index,
          source: normalizeLineEndings(location.rawSource),
          parsed: null,
          parseError: parseErrorOf(error),
        }),
      );
    }
  } catch (error) {
    return toEnvelope(error);
  }
}

/* -------------------------------------------------------------------------- */
/* prs_slide_preview                                                           */
/* -------------------------------------------------------------------------- */

/**
 * `prs_slide_preview {deckId, slideId}` — canonical source + compiled single
 * slide preview (`html`, `lint`, `boxes`, `1920×1080`). Never writes the slide
 * file (only the reusable Mermaid SVG cache). A parse/validation/compile error
 * is an error envelope (`E0xx`/`E225`/`E600`… with the core position).
 */
export async function previewSlide(service: DeckService, args: EditSlideArgs): Promise<Envelope<EditSlideResult>> {
  try {
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    return await service.runExclusive(args.deckId, async (): Promise<Envelope<EditSlideResult>> => {
      const deck = readDeck(root);
      const slide = deck.slides.find((item) => item.id === args.slideId);
      if (slide === undefined) {
        throw new HostError(SLIDE_NOT_FOUND, `слайд «${args.slideId}» не найден в деке «${args.deckId}»`, { slideId: args.slideId });
      }
      const canonical = canonicalizeSlide(slide.source, slide.file);
      const compiled = await singleSlideCompile(service, {
        root,
        deckId: args.deckId,
        deck,
        file: slide.file,
        index: slide.index,
        source: canonical.source,
      });
      if (!compiled.ok) return { ok: false, error: compiled.error };
      const view = buildEditView({
        deckId: args.deckId,
        slideId: args.slideId,
        file: slide.file,
        index: slide.index,
        source: canonical.source,
        parsed: canonical.parsed,
      });
      return ok<EditSlideResult>({ ...view, ...compiled.data });
    });
  } catch (error) {
    return toEnvelope(error);
  }
}

/* -------------------------------------------------------------------------- */
/* prs_slide_patch                                                             */
/* -------------------------------------------------------------------------- */

/**
 * `prs_slide_patch {deckId, slideId, ops, baseHash}` — structured ops on the
 * canonical source through `applyOps` + `validate` + single-slide compile,
 * then an atomic `writeSlide`. `patch` does NOT reconcile newly inserted nodes
 * (the client must give ids to new addressable nodes); the returned view is
 * still canonical (`source`/`hash`/`elements`/`boxes` as `source_get`/`preview`
 * would see them) so the next `baseHash` stays consistent. A no-op batch does
 * not write (`changed:false`). Every error leaves the file byte-for-byte intact.
 */
export async function applySlideOps(service: DeckService, args: EditPatchArgs): Promise<Envelope<EditPatchResult>> {
  try {
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    return await service.runExclusive(args.deckId, async (): Promise<Envelope<EditPatchResult>> => {
      const target = loadMutationTarget(root, args.deckId, args.slideId);
      const current = canonicalCandidate(target.rawSource, target.file);
      if (args.baseHash !== sha256Hex(current.source)) {
        throw new HostError(STALE_SOURCE, STALE_MESSAGE, { expected: args.baseHash, actual: sha256Hex(current.source) });
      }
      if (current.parsed === null) {
        // Broken source: no parsed snapshot to apply structural ops to. The
        // parse error is returned as a core envelope (`E0xx` with position).
        canonicalizeSlide(target.rawSource, target.file);
        throw new HostError(INTERNAL, 'не удалось разобрать исходник слайда');
      }
      const layoutId = typeof current.parsed.frontMatter['layout'] === 'string' ? current.parsed.frontMatter['layout'] : '';
      const result = runApplyOps(current.parsed, args.ops as unknown as Op[], target.index, target.file, layoutId);
      if (!result.ok) {
        return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: result.errors } } };
      }
      const candidateSource = result.source;
      const changed = candidateSource !== current.source;
      const compiled = await singleSlideCompile(service, {
        root,
        deckId: args.deckId,
        deck: target.deck,
        file: target.file,
        index: target.index,
        source: candidateSource,
      });
      if (!compiled.ok) return { ok: false, error: compiled.error };
      if (changed) {
        writeSlide(join(root, target.file), candidateSource, { root });
        service.invalidateDeck(args.deckId);
      }
      // Canonical view of what the next `source_get`/mutation will see (new
      // nodes without ids are reconciled in memory only — the file keeps the
      // exact `applyOps` result).
      const canonicalAfter = canonicalCandidate(candidateSource, target.file);
      const view = buildEditView({
        deckId: args.deckId,
        slideId: args.slideId,
        file: target.file,
        index: target.index,
        source: canonicalAfter.source,
        parsed: canonicalAfter.parsed,
      });
      return ok<EditPatchResult>({
        ...view,
        ...compiled.data,
        changed,
        inverse: result.inverse,
        patches: result.patches,
      });
    });
  } catch (error) {
    return toEnvelope(error);
  }
}

/* -------------------------------------------------------------------------- */
/* prs_slide_source_put                                                        */
/* -------------------------------------------------------------------------- */

/**
 * `prs_slide_source_put {deckId, slideId, source, baseHash}` — replaces the
 * whole canonical source via one `replaceRange` op on the current canonical
 * parsed slide (`applyOps` + `validate`), reconciles ids of the new text,
 * compiles the candidate, then writes atomically. A broken current source can
 * be repaired: the hash is the normalized raw text then, and the replacement
 * is validated/compiled directly. The written source is the reconciled
 * canonical text; `changed:false` (equal to the current canonical source) does
 * not write the file.
 */
export async function putSlideSource(service: DeckService, args: EditSourcePutArgs): Promise<Envelope<EditSourcePutResult>> {
  try {
    const resolved = service.resolveDeck(args.deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    return await service.runExclusive(args.deckId, async (): Promise<Envelope<EditSourcePutResult>> => {
      const target = loadMutationTarget(root, args.deckId, args.slideId);
      const current = canonicalCandidate(target.rawSource, target.file);
      const currentHash = sha256Hex(current.source);
      if (args.baseHash !== currentHash) {
        throw new HostError(STALE_SOURCE, STALE_MESSAGE, { expected: args.baseHash, actual: currentHash });
      }

      const normalizedNew = normalizeLineEndings(args.source);
      let newText = normalizedNew;
      if (current.parsed !== null) {
        const layoutId = typeof current.parsed.frontMatter['layout'] === 'string' ? current.parsed.frontMatter['layout'] : '';
        const ops: Op[] = [{ op: 'replaceRange', start: 0, end: current.parsed.source.length, text: normalizedNew }];
        const result = runApplyOps(current.parsed, ops, target.index, target.file, layoutId);
        if (!result.ok) {
          return { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: result.errors } } };
        }
        newText = result.source;
      }

      // Reconcile the new text (the editor gets the ids through the minimal diff).
      const parsedNew = parseSlide(newText, { file: target.file });
      const reconciled = reconcileIds(parsedNew);
      const parsedFinal = reconciled.changed ? parseSlide(reconciled.source, { file: target.file }) : parsedNew;
      const canonicalNew = { source: reconciled.source, parsed: parsedFinal };
      const changed = canonicalNew.source !== current.source;

      const compiled = await singleSlideCompile(service, {
        root,
        deckId: args.deckId,
        deck: target.deck,
        file: target.file,
        index: target.index,
        source: canonicalNew.source,
      });
      if (!compiled.ok) return { ok: false, error: compiled.error };

      if (changed) {
        writeSlide(join(root, target.file), canonicalNew.source, { root });
        service.invalidateDeck(args.deckId);
      }
      const view = buildEditView({
        deckId: args.deckId,
        slideId: args.slideId,
        file: target.file,
        index: target.index,
        source: canonicalNew.source,
        parsed: canonicalNew.parsed,
      });
      return ok<EditSourcePutResult>({ ...view, ...compiled.data, changed });
    });
  } catch (error) {
    return toEnvelope(error);
  }
}
