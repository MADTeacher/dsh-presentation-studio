/**
 * Deck manifest `deck.json` (SPEC §2.2, ADR-01 §6, T1.4): a compact map of the deck
 * for the agent and the UI, regenerated on every build. It is never a source of
 * truth: full text lives in the slide sources (`slide_read`), detailed lint
 * messages — in the lint output / `build/report.json`.
 *
 * Layout of the document (key order is fixed by construction and locked by the
 * `packages/verify/snapshots/manifest/mini.json` snapshot; `JSON.stringify` keeps
 * insertion order, never sort keys afterwards):
 *
 *   { format, generator, id, title, theme, slides, lint, slides_detail }
 *   slides_detail[i] = { id, index, file, layout, title, fragments, notes,
 *                        transition?, elements, lint, thumb }
 *   elements[j]      = { id, kind, slot?, chars }   // one level: top-level + `li`
 *   lint[k]          = { rule, severity }           // distinct pairs, sorted
 *
 * Budget (SPEC §2.2): ≤ 40 tokens per slide without the nested `elements`; the
 * verify suite pins `JSON.stringify(slideWithoutElements).length ≤ 160` on the
 * mini deck. That is why the per-slide `lint` is compact (no elementId/message)
 * and duplicate `{ rule, severity }` pairs collapse into one entry.
 *
 * @module manifest/manifest
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

import type { CompiledDeck, CompiledSlide } from '../compile.js';
import { elementText, type LoadedDeck, type LoadedSlide } from '../deck.js';
import { wrapIoError, type PresentationError } from '../errors.js';
import type { Issue, Severity } from '../lint/types.js';
import type { ElementKind, IssueSummary } from '../model.js';
import { thumbnailPath } from '../thumbnails.js';

/** Manifest file name at the deck root. */
export const MANIFEST_FILE = 'deck.json';
export const CORE_PACKAGE = '@prs/core';

const nodeRequire = createRequire(import.meta.url);
const corePackage = nodeRequire('../../package.json') as { readonly version?: unknown };
const version = corePackage.version;
if (typeof version !== 'string' || version === '') {
  throw new Error(`${CORE_PACKAGE}: packages/core/package.json не содержит version`);
}
/** Version of `@prs/core` read from `packages/core/package.json` (never hard-coded). */
export const CORE_VERSION: string = version;
/** `generator` of `deck.json` (ADR-01 §6): package name + package version. */
export const MANIFEST_GENERATOR = `${CORE_PACKAGE} ${CORE_VERSION}`;

/** Compact element entry: address and size, never text (SPEC §2.2). */
export interface ManifestElement {
  readonly id: string;
  readonly kind: ElementKind;
  /** `data-slot`; omitted for elements without a slot (e.g. `free` layout). */
  readonly slot?: string | undefined;
  /** Length of the element's text content; for code/diagram — the length of its source. */
  readonly chars: number;
}

/** Per-slide lint reference: the rule and its severity, without message/metrics. */
export interface ManifestLintRef {
  readonly rule: string;
  readonly severity: Severity;
}

/** One slide of `slides_detail` (SPEC §2.2). */
export interface ManifestSlide {
  readonly id: string;
  readonly index: number;
  readonly file: string;
  readonly layout: string;
  readonly title: string;
  /** Number of fragment steps (`CompiledSlide.fragments`; `steps` counts its items). */
  readonly fragments: number;
  readonly notes: boolean;
  /** Effective transition of the slide: own `transition` or the deck default; omitted if neither is set. */
  readonly transition?: string | undefined;
  /** Top-level elements and `li` of top-level lists, in document order; nested elements are not expanded. */
  readonly elements: ManifestElement[];
  readonly lint: ManifestLintRef[];
  readonly thumb: string;
}

/** `deck.json` (SPEC §2.2, ADR-01 §6). */
export interface DeckManifest {
  readonly format: number;
  readonly generator: string;
  readonly id: string;
  readonly title: string;
  readonly theme: string;
  readonly slides: number;
  readonly lint: IssueSummary;
  readonly slides_detail: ManifestSlide[];
}

/**
 * `elements` of the manifest: top-level body elements plus `li` of top-level lists
 * (one level). T1.6b п.7: a slide that did not compile has no reconciled ids, so its
 * `elements` is `[]`; an element without an id is never emitted as `{ id: '' }`.
 */
function manifestElements(slide: LoadedSlide, compiled: CompiledSlide | undefined): ManifestElement[] {
  if (compiled === undefined) return [];
  const elements: ManifestElement[] = [];
  for (const el of slide.parsed.allElements) {
    // `requiresId` is exactly "top-level or li of a top-level list" (ADR-01 §4).
    if (!el.requiresId || el.id === undefined || el.id === '') continue;
    const chars = elementText(el).length;
    elements.push(
      el.slot !== undefined
        ? { id: el.id, kind: el.kind, slot: el.slot, chars }
        : { id: el.id, kind: el.kind, chars },
    );
  }
  return elements;
}

/** Distinct `{ rule, severity }` pairs, sorted by rule then severity (`error` before `warn`). */
function manifestLint(issues: readonly Issue[]): ManifestLintRef[] {
  const seen = new Map<string, ManifestLintRef>();
  for (const issue of issues) {
    const key = `${issue.rule}\u0000${issue.severity}`;
    if (!seen.has(key)) seen.set(key, { rule: issue.rule, severity: issue.severity });
  }
  return [...seen.values()].sort((a, b) => {
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    if (a.severity !== b.severity) return a.severity < b.severity ? -1 : 1;
    return 0;
  });
}

/** `slideId` an error belongs to: `details.slideId` (E225) or the slide file; `undefined` — deck-level. */
function errorSlideId(error: PresentationError, deck: LoadedDeck): string | undefined {
  const fromDetails = error.details?.['slideId'];
  if (typeof fromDetails === 'string' && deck.slides.some((slide) => slide.id === fromDetails)) return fromDetails;
  if (error.file !== undefined) {
    const slide = deck.slides.find((item) => item.file === error.file);
    if (slide !== undefined) return slide.id;
  }
  return undefined;
}

interface ErrorLint {
  /** Distinct `{ rule, severity }` pairs of the error (its validation issues when present). */
  readonly refs: ManifestLintRef[];
  readonly errors: number;
  readonly warnings: number;
}

/**
 * Lint representation of one compile/validation error (T1.10 M2):
 * - `E225` carries the validation issues in `details.issues` (errors) and
 *   `details.warnings` (warnings); they become the slide's `lint` refs and counts.
 *   An `E225` without issue lists still counts as one error `{ rule: 'E225' }`.
 * - Any other compile error (`E600`, `E101`, `E219`, …) counts as one error with
 *   `{ rule: <code>, severity: 'error' }`.
 */
function errorLint(error: PresentationError): ErrorLint {
  const refs: ManifestLintRef[] = [];
  let errors = 0;
  let warnings = 0;
  const add = (rule: string, severity: Severity): void => {
    if (!refs.some((ref) => ref.rule === rule && ref.severity === severity)) refs.push({ rule, severity });
    if (severity === 'error') errors += 1;
    else warnings += 1;
  };
  if (error.code === 'E225') {
    for (const key of ['issues', 'warnings'] as const) {
      const raw: unknown = error.details?.[key];
      if (!Array.isArray(raw)) continue;
      for (const item of raw) {
        if (typeof item !== 'object' || item === null) continue;
        const record = item as { rule?: unknown; severity?: unknown };
        if (typeof record.rule !== 'string' || record.rule === '') continue;
        add(record.rule, record.severity === 'warn' ? 'warn' : 'error');
      }
    }
  }
  if (errors + warnings === 0) add(error.code, 'error');
  return { refs, errors, warnings };
}

/**
 * Summary of everything that makes the deck not clean (T1.10 M2): lint issues of the
 * compiled slides plus every compile/validation error in `compiled.errors` (validation
 * issues of `E225`, one error per `E600`/`E101`/`E219`/…). Clean deck → `{ 0, 0 }`.
 * This is the summary `buildManifest` computes when no explicit `lint` is passed and
 * the one `buildDeck` passes explicitly, so `report.ok === (manifest.lint.errors === 0)`.
 */
export function compiledLintSummary(compiled: CompiledDeck): IssueSummary {
  let errors = 0;
  let warnings = 0;
  for (const item of compiled.slides) {
    for (const issue of item.lint) {
      if (issue.severity === 'error') errors += 1;
      else warnings += 1;
    }
  }
  for (const error of compiled.errors) {
    const lint = errorLint(error);
    errors += lint.errors;
    warnings += lint.warnings;
  }
  return { errors, warnings };
}

function mergeLintRefs(...lists: readonly (readonly ManifestLintRef[])[]): ManifestLintRef[] {
  const seen = new Map<string, ManifestLintRef>();
  for (const list of lists) {
    for (const ref of list) {
      const key = `${ref.rule}\u0000${ref.severity}`;
      if (!seen.has(key)) seen.set(key, ref);
    }
  }
  return [...seen.values()].sort((a, b) => {
    if (a.rule !== b.rule) return a.rule < b.rule ? -1 : 1;
    if (a.severity !== b.severity) return a.severity < b.severity ? -1 : 1;
    return 0;
  });
}

function manifestSlide(
  deck: LoadedDeck,
  slide: LoadedSlide,
  compiled: CompiledSlide | undefined,
  errorRefs: readonly ManifestLintRef[] = [],
): ManifestSlide {
  const transition = slide.transition ?? deck.transition;
  return {
    id: slide.id,
    index: slide.index,
    file: slide.file,
    layout: slide.layout,
    title: slide.title,
    fragments: compiled?.fragments ?? slide.fragments,
    notes: slide.hasNotes,
    ...(transition !== undefined ? { transition } : {}),
    elements: manifestElements(slide, compiled),
    lint: mergeLintRefs(manifestLint(compiled?.lint ?? []), errorRefs),
    thumb: thumbnailPath(slide),
  };
}

/**
 * Builds the `deck.json` value from a loaded deck and its compilation.
 *
 * - Slides come from the deck in file order. A slide that failed to compile is
 *   still listed (from its parsed source: metadata, lint `[]`, `thumb` path) so the
 *   deck map always covers every slide; it simply has no rendered thumbnail. Its
 *   `elements` is `[]` (T1.6b п.7: the slide was not reconciled/compiled, so there
 *   are no ids to address; `{ id: '' }` is never emitted).
 * - `notes` is `hasNotes`; `fragments` is `CompiledSlide.fragments` (so `steps`
 *   fragments assigned at compile time are counted), falling back to the slide's
 *   explicit `data-fragment` maximum for a slide that did not compile.
 * - `transition` is the effective one: the slide's own value or the deck default
 *   (`deck.yaml` `transition`); omitted when neither is set.
 * - `lint` summary (T1.10 M2): the explicitly passed `{ errors, warnings }` when given
 *   (e.g. `compiledLintSummary(compiled)` or a deck-level lint run — it is used
 *   as is), otherwise `compiledLintSummary(compiled)`: the compiled slides' lint
 *   issues plus every error of `compiled.errors` (validation issues of `E225`, one
 *   error per `E600`/`E101`, deck-level `E219`, …). So a slide that failed validation
 *   or compilation makes `lint.errors > 0`, never a silently clean manifest.
 * - per-slide `lint`: `CompiledSlide.lint` for compiled slides; for a slide that did
 *   not compile — the refs derived from its compile error(s): `E225.details.issues`
 *   (+ `details.warnings`) or `{ rule: <code>, severity: 'error' }` (`E600`, …).
 *   A slide without errors and without lint issues keeps `lint: []`.
 * - `generator` is `@prs/core <version>` with the version read from
 *   `packages/core/package.json`; `format` is the deck format.
 */
export function buildManifest(deck: LoadedDeck, compiled: CompiledDeck, lint?: IssueSummary): DeckManifest {
  const byFile = new Map<string, CompiledSlide>();
  for (const item of compiled.slides) byFile.set(item.slide.file, item);
  const errorsBySlide = new Map<string, PresentationError[]>();
  for (const error of compiled.errors) {
    const slideId = errorSlideId(error, deck);
    if (slideId === undefined) continue;
    const list = errorsBySlide.get(slideId) ?? [];
    list.push(error);
    errorsBySlide.set(slideId, list);
  }
  const slides = deck.slides.map((deckSlide) => {
    const item = byFile.get(deckSlide.file);
    const errorRefs = mergeLintRefs(...(errorsBySlide.get(deckSlide.id) ?? []).map((error) => errorLint(error).refs));
    return manifestSlide(deck, item?.slide ?? deckSlide, item, errorRefs);
  });
  const summary: IssueSummary = lint
    ? { errors: lint.errors, warnings: lint.warnings }
    : compiledLintSummary(compiled);
  return {
    format: deck.format,
    generator: MANIFEST_GENERATOR,
    id: deck.id,
    title: deck.title,
    theme: deck.theme,
    slides: slides.length,
    lint: summary,
    slides_detail: slides,
  };
}

/** Canonical `deck.json` text: 2-space JSON, LF, exactly one trailing newline, no BOM. */
export function serializeManifest(manifest: DeckManifest): string {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export interface ManifestWriteResult {
  /** Path relative to the deck root: `deck.json` (POSIX). */
  readonly file: string;
  /** `true` when the file was created or its bytes changed; `false` — it was already up to date. */
  readonly written: boolean;
}

/**
 * Writes `<root>/deck.json` deterministically (`serializeManifest`). The file is
 * not touched when its content is already identical — a rebuild of an unchanged
 * deck leaves the mtime alone. I/O failures are wrapped as `E011`.
 */
export function writeManifest(root: string, manifest: DeckManifest): ManifestWriteResult {
  const absRoot = resolve(root);
  const file = join(absRoot, MANIFEST_FILE);
  const text = serializeManifest(manifest);
  let previous: string | undefined;
  try {
    previous = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') wrapIoError(file, error, absRoot);
  }
  if (previous === text) return { file: MANIFEST_FILE, written: false };
  try {
    mkdirSync(absRoot, { recursive: true });
    writeFileSync(file, text, { encoding: 'utf8' });
  } catch (error) {
    wrapIoError(file, error, absRoot);
  }
  return { file: MANIFEST_FILE, written: true };
}
