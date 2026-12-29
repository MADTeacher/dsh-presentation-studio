/**
 * Host methods of the four slide mutations of T2.2: `slide_create`,
 * `slide_patch`, `slide_delete`, `deck_reorder`.
 *
 * Each mutation:
 * 1. resolves the deck (`service.resolveDeck` → `E401`/`E407`/`E410`);
 * 2. runs the file work inside `service.runExclusive(deckId, …)` (never calls a
 *    queued service method inside the callback — `runExclusive` is not
 *    re-entrant; `slide_patch` lints AFTER leaving the queue);
 * 3. on success invalidates the cached build and records `noteOperation(ok:true)`;
 *    on failure records `noteOperation(ok:false, errorCode)` and changes no file;
 * 4. returns the unified `Envelope`, never throws expected errors.
 *
 * Slide-file transactions (`commitSlideFiles`) are staged under
 * `build/.prs-slide-tx-<uuid>/`: new sources go to `new/`, every existing slide
 * file is moved to `old/`, the new files are moved into `slides/`, then the
 * staging directory (with the old files) is removed. Any failure rolls the old
 * files back and removes the new ones; foreign files in `slides/` (W001) are
 * never touched and `slides/` itself is kept even for a deck with zero slides.
 *
 * @module host/tools/mutations
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import {
  PresentationError,
  applyOps,
  getLayout,
  listSlideFiles,
  normalizeLineEndings,
  parseSlide,
  readDeck,
  scaffoldSlide,
  slideFileName,
  slideFromParsed,
  toPosix,
  validateSlide,
  writeSlide,
} from '@prs/core';
import type { ApplyValidationIssue, ParsedSlide } from '@prs/core';

import type { Envelope } from '../contracts.js';
import { HostError, PRS_ERROR_CODES, fail, ok, toEnvelope } from '../errors.js';
import type { DeckService } from '../service.js';
import type { DeckReorderInput, SlideCreateInput, SlideDeleteInput, SlidePatchInput } from './types.js';

const { INVALID_ARGUMENT, SLIDE_NOT_FOUND, INTERNAL } = PRS_ERROR_CODES;

const SLIDE_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SLIDE_ID_LENGTH = 64;

/** One final slide file of a transaction: its new name, final source and current file (if the slide exists). */
export interface SlideTxEntry {
  /** New file name `NN-slug.html` (no directory), from `slideFileName(number, slug)`. */
  readonly file: string;
  /** Final UTF-8 content; written to staging as-is (no normalization of existing slides). */
  readonly source: string;
  /** Current deck-relative file of an existing slide (`slides/NN-slug.html`); absent for a new slide. */
  readonly oldFile?: string | undefined;
}

type MutationOp = 'slide_create' | 'slide_patch' | 'slide_delete' | 'deck_reorder';

function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/* -------------------------------------------------------------------------- */
/* Slide ids, slugs and the atomic file transaction                            */
/* -------------------------------------------------------------------------- */

/** Latin-only kebab (same rule as core's scaffold): non-ASCII runs become separators. */
function slugifyAscii(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function truncateId(value: string): string {
  return value.slice(0, MAX_SLIDE_ID_LENGTH).replace(/-+$/g, '');
}

/**
 * Unique slide id within the deck: `base` when free, otherwise `base-2`,
 * `base-3`, … (the suffix is included in the 64-character limit).
 */
function uniqueSlideId(base: string, existing: ReadonlySet<string>): string {
  const root = truncateId(base) || 'slide';
  if (!existing.has(root)) return root;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const head = truncateId(root.slice(0, MAX_SLIDE_ID_LENGTH - suffix.length)) || 'slide';
    const candidate = `${head}${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
}

/** Slug part of an existing slide file (`slides/NN-slug.html` → `slug`); `undefined` when the name does not match. */
function slugFromFileName(file: string): string | undefined {
  const name = basename(file);
  const match = /^\d{2,3}-(.+)\.html$/.exec(name);
  const slug = match?.[1];
  return slug !== undefined && SLIDE_ID_RE.test(slug) ? slug : undefined;
}

/**
 * Slug of an existing slide for its new file: the kebab part of the old file
 * name (`^\d{2,3}-(.+)\.html$` → group 1); a non-matching name falls back to
 * the slide id (sanitized to a valid kebab if needed).
 */
export function slugForSlide(slide: { readonly id: string; readonly file: string }): string {
  const fromFile = slugFromFileName(slide.file);
  if (fromFile !== undefined) return fromFile;
  const fromId = truncateId(slugifyAscii(slide.id));
  return fromId === '' ? 'slide' : fromId;
}

/**
 * Atomically replaces the slide files of a deck with the ordered `entries`.
 *
 * 1. create `build/.prs-slide-tx-<uuid>/{new,old}` (recursively);
 * 2. write every `source` to `new/<file>` as UTF-8, bytes untouched;
 * 3. move every existing slide file (`listSlideFiles(root).files`) to `old/`;
 * 4. move `new/*` into `slides/`;
 * 5. remove the staging directory together with `old/`.
 *
 * On any failure in steps 2–4 the already moved new files are removed, the old
 * files are restored and the staging directory is removed; the error is a
 * core `E011`. Foreign files in `slides/` are never listed or moved.
 */
export function commitSlideFiles(root: string, entries: readonly SlideTxEntry[]): void {
  const slidesDir = join(root, 'slides');
  const staging = join(root, 'build', `.prs-slide-tx-${randomUUID()}`);
  const newDir = join(staging, 'new');
  const oldDir = join(staging, 'old');

  // Collect the full list of existing slide files BEFORE any change. Only
  // accepted `slides/NN-slug.html` names are listed; foreign files (W001) are
  // left where they are.
  const existing = listSlideFiles(root).slides.map((item) => item.file);
  const listed = new Set(existing);
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.file)) throw new HostError(INTERNAL, `повтор файла «${entry.file}» в списке изменений слайдов`);
    seen.add(entry.file);
    if (entry.oldFile !== undefined && !listed.has(entry.oldFile)) {
      throw new HostError(INTERNAL, `старый файл «${entry.oldFile}» не найден среди слайдов деки`);
    }
  }

  const movedOld: string[] = [];
  const movedNew: string[] = [];
  try {
    mkdirSync(newDir, { recursive: true });
    mkdirSync(oldDir, { recursive: true });
    for (const entry of entries) writeFileSync(join(newDir, entry.file), entry.source, 'utf8');
    for (const rel of existing) {
      const name = basename(rel);
      renameSync(join(slidesDir, name), join(oldDir, name));
      movedOld.push(name);
    }
    for (const entry of entries) {
      renameSync(join(newDir, entry.file), join(slidesDir, entry.file));
      movedNew.push(entry.file);
    }
    rmSync(staging, { recursive: true, force: true });
  } catch (error) {
    // Best-effort rollback: drop the new files that already landed, put every
    // old file back, then remove the staging directory. Files that cannot be
    // restored stay in `old/` unless the staging removal below succeeds.
    for (const name of movedNew) {
      try {
        rmSync(join(slidesDir, name), { force: true });
      } catch {
        // keep rolling back the remaining entries
      }
    }
    let restoredAll = true;
    for (const name of movedOld) {
      try {
        mkdirSync(slidesDir, { recursive: true });
        renameSync(join(oldDir, name), join(slidesDir, name));
      } catch {
        restoredAll = false;
        // keep rolling back the remaining entries
      }
    }
    // Only remove staging when every old file is back in `slides/`: otherwise
    // `old/` is the last copy and must survive.
    if (restoredAll) {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    throw new PresentationError({
      code: 'E011',
      file: 'slides',
      message: restoredAll
        ? `не удалось изменить файлы слайдов: ${reasonOf(error)}; исходные файлы восстановлены`
        : `не удалось изменить файлы слайдов: ${reasonOf(error)}; не все исходные файлы удалось восстановить — проверьте slides/ и build/`,
      cause: error,
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Operation bookkeeping                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Runs one mutation body, converts any thrown error to an envelope and records
 * `lastOperation` for every attempt (success or failure). Bookkeeping failures
 * never mask the result.
 */
async function runMutation(service: DeckService, op: MutationOp, deckId: unknown, body: () => Promise<Envelope>): Promise<Envelope> {
  let env: Envelope;
  try {
    env = await body();
  } catch (error) {
    env = toEnvelope(error);
  }
  try {
    service.noteOperation({
      op,
      ...(typeof deckId === 'string' ? { deckId } : {}),
      ok: env.ok,
      ...(env.ok ? {} : { errorCode: env.error.code }),
    });
  } catch {
    // State bookkeeping must never mask the operation result.
  }
  return env;
}

/* -------------------------------------------------------------------------- */
/* slide_create                                                               */
/* -------------------------------------------------------------------------- */

/**
 * `slide_create {deckId, layout, after?, title?}`: scaffolds a slide, inserts it
 * after `after` (or appends it), renumbers all slide files densely and returns
 * `{slideId, file, source}`. Unknown layout → core `E200`; unknown `after` →
 * `E402`; invalid title → core `E202`; a taken id gets `-2`, `-3`, ….
 */
export async function createSlide(service: DeckService, args: SlideCreateInput): Promise<Envelope> {
  const { deckId, layout, after, title } = args;
  return runMutation(service, 'slide_create', deckId, async () => {
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    return service.runExclusive(deckId, async (): Promise<Envelope> => {
      const deck = readDeck(root);
      const slides = deck.slides;
      if (after !== undefined && !slides.some((slide) => slide.id === after)) {
        throw new HostError(SLIDE_NOT_FOUND, `слайд «${after}» не найден в деке «${deckId}»`, { slideId: after });
      }
      const existing = new Set(slides.map((slide) => slide.id));
      // Same rule as the core scaffold: a Latin title gives the kebab id,
      // otherwise the layout id is the base; collisions get -2, -3, ….
      const base = slugifyAscii(title ?? '') || layout;
      const slideId = uniqueSlideId(base, existing);
      const source = scaffoldSlide(layout, { ...(title !== undefined ? { title } : {}), id: slideId });
      const insertAt = after !== undefined ? slides.findIndex((slide) => slide.id === after) + 1 : slides.length;
      const ordered: { slug: string; source: string; oldFile?: string }[] = [
        ...slides.slice(0, insertAt).map((slide) => ({ slug: slugForSlide(slide), source: slide.source, oldFile: slide.file })),
        { slug: slideId, source },
        ...slides.slice(insertAt).map((slide) => ({ slug: slugForSlide(slide), source: slide.source, oldFile: slide.file })),
      ];
      const entries: SlideTxEntry[] = ordered.map((item, index) => ({
        file: slideFileName(index + 1, item.slug),
        source: item.source,
        ...(item.oldFile !== undefined ? { oldFile: item.oldFile } : {}),
      }));
      commitSlideFiles(root, entries);
      service.invalidateDeck(deckId);
      const newFile = entries[insertAt]?.file;
      if (newFile === undefined) throw new HostError(INTERNAL, 'slide_create: не удалось определить файл нового слайда');
      return ok({ slideId, file: toPosix(relative(root, join(root, 'slides', newFile))), source });
    });
  });
}

/* -------------------------------------------------------------------------- */
/* slide_patch                                                                */
/* -------------------------------------------------------------------------- */

/**
 * `slide_patch {deckId, slideId, ops[]}`: normalizes the slide source to LF,
 * re-parses it, applies all ops with the core patch engine and the slide
 * validator (`layout` from the catalog), then writes the candidate atomically
 * (`writeSlide`). A validation failure returns `E019` with `details.errors`
 * and leaves the file untouched; op errors (`E012`–`E018`) come from the core
 * unchanged. After leaving the deck queue the slide is linted with
 * `service.lintRun` (never inside `runExclusive`); the applied patch stays
 * `ok:true` even when the lint engine is unavailable (`lintUnavailable`).
 */
export async function patchSlide(service: DeckService, args: SlidePatchInput): Promise<Envelope> {
  const { deckId, slideId, ops } = args;
  return runMutation(service, 'slide_patch', deckId, async () => {
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    const applied = await service.runExclusive<Envelope<{ source: string }>>(deckId, async () => {
      const deck = readDeck(root);
      const slide = deck.slides.find((item) => item.id === slideId);
      if (slide === undefined) {
        throw new HostError(SLIDE_NOT_FOUND, `слайд «${slideId}» не найден в деке «${deckId}»`, { slideId });
      }
      // applyOps requires an LF source: normalize before parsing, so CRLF files
      // do not fail with E015 and are rewritten as LF.
      const source = normalizeLineEndings(slide.source);
      const parsed = parseSlide(source, { file: slide.file });
      const layout = getLayout(slide.layout);
      const layoutContext = layout ?? slide.layout;
      // applyOps calls validate(parsed: ParsedSlide); validateSlide takes a Slide.
      const validate = (candidate: ParsedSlide): readonly ApplyValidationIssue[] =>
        validateSlide(slideFromParsed(candidate, { index: slide.index, file: slide.file }), layoutContext);
      const result = applyOps(parsed, ops, { validate, layout: layoutContext });
      if (!result.ok) {
        return fail<{ source: string }>('E019', 'патч отклонён валидацией; файл не изменён', { errors: result.errors });
      }
      if (result.changed || result.source !== slide.source) {
        writeSlide(join(root, slide.file), result.source);
      }
      service.invalidateDeck(deckId);
      return ok({ source: result.source });
    });
    if (!applied.ok) return applied;
    const source = applied.source;
    // lintRun takes the deck queue itself — call it AFTER runExclusive.
    const lint = await service.lintRun({ deckId, slideIds: [slideId] });
    if (lint.ok) {
      return ok({ source, lint: { errors: lint.summary.errors, warnings: lint.summary.warnings, issues: lint.issues } });
    }
    // The patch is already written on disk: never hide it or roll it back.
    return ok({ source, lint: { errors: 0, warnings: 0, issues: [] }, lintUnavailable: lint.error });
  });
}

/* -------------------------------------------------------------------------- */
/* slide_delete                                                               */
/* -------------------------------------------------------------------------- */

/**
 * `slide_delete {deckId, slideId}`: removes the slide and renumbers the
 * remaining files densely (`01…NN`), keeping their ids and bytes. Deleting the
 * last slide of a deck is allowed (the deck keeps `deck.yaml` and an empty
 * `slides/`). Unknown slide → `E402`.
 */
export async function deleteSlide(service: DeckService, args: SlideDeleteInput): Promise<Envelope> {
  const { deckId, slideId } = args;
  return runMutation(service, 'slide_delete', deckId, async () => {
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    return service.runExclusive(deckId, async (): Promise<Envelope> => {
      const deck = readDeck(root);
      const index = deck.slides.findIndex((slide) => slide.id === slideId);
      if (index === -1) throw new HostError(SLIDE_NOT_FOUND, `слайд «${slideId}» не найден в деке «${deckId}»`, { slideId });
      const remaining = deck.slides.filter((_, itemIndex) => itemIndex !== index);
      const entries: SlideTxEntry[] = remaining.map((slide, itemIndex) => ({
        file: slideFileName(itemIndex + 1, slugForSlide(slide)),
        source: slide.source,
        oldFile: slide.file,
      }));
      commitSlideFiles(root, entries);
      service.invalidateDeck(deckId);
      return ok({});
    });
  });
}

/* -------------------------------------------------------------------------- */
/* deck_reorder                                                               */
/* -------------------------------------------------------------------------- */

/**
 * `deck_reorder {deckId, order[]}`: `order` must be a permutation of all slide
 * ids of the deck (same length, no duplicates, every id exists), otherwise
 * `E400` with `details.expected`. Slides are written in the new order under
 * their old file slugs; ids and bytes do not change. An unchanged order is a
 * no-op (`ok:true`, no write, no invalidation).
 */
export async function reorderDeck(service: DeckService, args: DeckReorderInput): Promise<Envelope> {
  const { deckId, order } = args;
  return runMutation(service, 'deck_reorder', deckId, async () => {
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) return resolved;
    const root = resolved.root;
    return service.runExclusive(deckId, async (): Promise<Envelope> => {
      const deck = readDeck(root);
      const ids = deck.slides.map((slide) => slide.id);
      const requested: unknown[] = Array.isArray(order) ? order : [];
      const allStrings = requested.every((id): id is string => typeof id === 'string');
      const unique = new Set(requested);
      const isPermutation =
        allStrings && requested.length === ids.length && unique.size === requested.length && requested.every((id) => ids.includes(id as string));
      if (!isPermutation) {
        throw new HostError(INVALID_ARGUMENT, `order: ожидается перестановка всех слайдов деки «${deckId}» (${ids.length} шт.)`, {
          expected: ids,
        });
      }
      const wanted = requested as string[];
      const unchanged = wanted.every((id, index) => id === ids[index]);
      if (!unchanged) {
        const byId = new Map(deck.slides.map((slide) => [slide.id, slide]));
        const entries: SlideTxEntry[] = wanted.map((id, index) => {
          const slide = byId.get(id);
          if (slide === undefined) throw new HostError(INTERNAL, `слайд «${id}» не найден во время перестановки`);
          return { file: slideFileName(index + 1, slugForSlide(slide)), source: slide.source, oldFile: slide.file };
        });
        commitSlideFiles(root, entries);
        service.invalidateDeck(deckId);
      }
      return ok({});
    });
  });
}
