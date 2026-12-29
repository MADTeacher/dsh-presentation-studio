/**
 * `DeckService` (T2.1) — the single implementation of deck/slide operations of the
 * Presentation Studio host plugin. Every agent tool (T2.2), UI command (T2.1/T2.4)
 * and HTTP route calls these methods; the service knows nothing about DSH `ctx`
 * and is testable in plain Node/Vitest.
 *
 * Guarantees:
 * - `decksRoot` is an absolute directory; a `deckId` is a direct child slug of it
 *   (`..`, absolute paths, symlink escapes → `E407`; no directory/`deck.yaml` → `E401`);
 * - one Playwright engine per service (lazy `createEngine()`), closed by `close()`;
 * - `runExclusive(deckId, fn)` serializes build/export/render/lint/mutations per deck;
 * - the last build per deck is cached (`invalidateDeck` drops it);
 * - in-memory state: current deck/slide, selection, highlights, busy, lastOperation,
 *   monotonic `revision`.
 *
 * All public operation methods return the unified `Envelope` and do not throw on
 * expected errors (core `E0xx–E6xx` codes are preserved by `toEnvelope`).
 *
 * @module host/service
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  EXPORT_DIR,
  PresentationError,
  buildDeck as buildDeckCore,
  createDeck as createDeckCore,
  createEngine,
  createLintFn,
  elementText,
  exportDeck as exportDeckCore,
  isDomPathId,
  lintDeck as lintDeckCore,
  resolveDomPathId,
  listSlideFiles,
  readDeck as readDeckCore,
  readDeckYaml as readDeckYamlCore,
  rewriteStaticImageSources,
  validateSlideAsFn,
  validateTokensCss,
  writeDeckYaml as writeDeckYamlCore,
} from '@prs/core';
import type { CompiledDeck, DeckManifest, GitCommitOutcome, LoadedDeck, RenderEngine } from '@prs/core';

import { DEFAULT_CONFIG } from './config.js';
import type {
  CreateDeckArgs,
  CreateDeckResult,
  DeckServiceOptions,
  DeckSummary,
  DeckView,
  Envelope,
  ExportRunArgs,
  ExportRunResult,
  ExportTarget,
  GitBusyAction,
  GitCommitResult,
  GitLastCommit,
  GetManifestResult,
  HostStateSnapshot,
  Issue,
  LastOperation,
  LintRunArgs,
  LintRunResult,
  LintSummary,
  ListDecksResult,
  NoteOperationInput,
  OpenDeckResult,
  ReadSlideArgs,
  ReadSlideResult,
  RenderSlideArgs,
  RenderSlideResult,
  ResolveDeckResult,
  Selection,
  SetHighlightArgs,
  SlideDetail,
  SlideElementView,
  SlideView,
  ThemeSetArgs,
} from './contracts.js';
import { HostError, PRS_ERROR_CODES, ok, toEnvelope, toPrsError } from './errors.js';
import { DeckGit, normalizeExternalFiles } from './git.js';
import { buildLintView, readDeckLintSummary, summarizeIssues, toHostIssue } from './lint-view.js';
import { isDeckSlug, isDirectChild, isFile, readGitBranch, resolveDecksRoot } from './paths.js';
import { HostState } from './state.js';
import { VersioningController } from './versioning.js';

const { INVALID_ARGUMENT, DECK_NOT_FOUND, SLIDE_NOT_FOUND, UNSUPPORTED, PATH_FORBIDDEN, INTERNAL } = PRS_ERROR_CODES;

/** Maximum width of a slide PNG (the engine accepts `0 < width <= 3840`). */
const MAX_RENDER_WIDTH = CANVAS_WIDTH * 2;
const DEFAULT_PNG_WIDTH = CANVAS_WIDTH;
const TOKENS_FILE = 'theme/tokens.css';

/** A cached build of one deck: compiled deck, manifest, re-read deck and the `DeckView`. */
interface CachedBuild {
  readonly root: string;
  readonly compiled: CompiledDeck;
  readonly manifest: DeckManifest;
  readonly deck: LoadedDeck;
  readonly builtAt: string;
  readonly view: DeckView;
}

/* -------------------------------------------------------------------------- */
/* Canvas HTML                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Marker base for the two-step asset rewrite. `rewriteStaticImageSources` of core
 * rewrites only real URL positions (CSS `url()`/image-set strings in `<style>` and
 * `style=`, and `<img src>`), so the marker never occurs in slide text; replacing
 * it afterwards cannot touch text nodes.
 */
const CANVAS_ASSET_BASE = '__PRS_CANVAS_ASSET_BASE__';

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function encodeUrlPath(rel: string): string {
  return rel
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

/** Maps the part after `../assets/` to its plugin route (fonts first, then deck assets). */
function assetRoute(assetRel: string, deckId: string): string {
  const match = /^([^?#]*)([?#][\s\S]*)?$/.exec(assetRel);
  const pathPart = match?.[1] ?? assetRel;
  const suffix = match?.[2] ?? '';
  if (pathPart.startsWith('fonts/')) {
    return `/presentation-studio/fonts/${encodeUrlPath(pathPart.slice('fonts/'.length))}${suffix}`;
  }
  return `/presentation-studio/decks/${encodeURIComponent(deckId)}/assets/${encodeUrlPath(pathPart)}${suffix}`;
}

const RESOURCE_ATTR_RE = /(\s)([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/** Rewrites `src`, `href`, `poster`, `srcset` attributes of real tags; never text nodes or CSS. */
function rewriteTagResourceAttrs(tag: string, deckId: string): string {
  return tag.replace(
    RESOURCE_ATTR_RE,
    (match: string, space: string, rawName: string, dq: string | undefined, sq: string | undefined, bare: string | undefined): string => {
      const name = rawName.toLowerCase();
      if (name !== 'src' && name !== 'href' && name !== 'poster' && name !== 'srcset') return match;
      const rawValue = dq ?? sq ?? bare ?? '';
      if (!rawValue.includes('../assets/')) return match;
      const value = decodeHtmlEntities(rawValue);
      let next: string;
      if (name === 'srcset') {
        next = value
          .split(',')
          .map((part) => {
            const parsed = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
            if (parsed === null) return part;
            const lead = parsed[1] ?? '';
            const url = parsed[2] ?? '';
            const rest = parsed[3] ?? '';
            if (!url.startsWith('../assets/')) return part;
            return `${lead}${assetRoute(url.slice('../assets/'.length), deckId)}${rest}`;
          })
          .join(',');
      } else {
        next = value.startsWith('../assets/') ? assetRoute(value.slice('../assets/'.length), deckId) : value;
      }
      if (next === value) return match;
      return `${space}${rawName}="${escapeHtmlAttr(next)}"`;
    },
  );
}

/**
 * Walks real HTML tags (skipping comments, `<style>`/`<script>`/`<textarea>`/`<title>`
 * bodies) and rewrites asset URLs of `src`/`href`/`poster`/`srcset`. Text nodes are
 * copied verbatim.
 */
function rewriteResourceAttrs(html: string, deckId: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < html.length) {
    if (html.startsWith('<!--', i)) {
      const end = html.indexOf('-->', i + 4);
      const stop = end === -1 ? html.length : end + 3;
      out.push(html.slice(i, stop));
      i = stop;
      continue;
    }
    const ch = html[i];
    if (ch !== '<') {
      out.push(ch ?? '');
      i += 1;
      continue;
    }
    // End of the tag, respecting quoted attribute values.
    let j = i + 1;
    let quote: string | null = null;
    while (j < html.length) {
      const current = html[j];
      if (quote !== null) {
        if (current === quote) quote = null;
      } else if (current === '"' || current === "'") {
        quote = current;
      } else if (current === '>') {
        break;
      }
      j += 1;
    }
    if (j >= html.length) {
      out.push(html.slice(i));
      break;
    }
    const tag = html.slice(i, j + 1);
    const nameMatch = /^<\/?\s*([a-zA-Z][a-zA-Z0-9:-]*)/.exec(tag);
    if (nameMatch === null) {
      out.push(tag);
      i = j + 1;
      continue;
    }
    const tagName = (nameMatch[1] ?? '').toLowerCase();
    const closing = /^<\//.test(tag);
    out.push(rewriteTagResourceAttrs(tag, deckId));
    i = j + 1;
    if (!closing && (tagName === 'style' || tagName === 'script' || tagName === 'textarea' || tagName === 'title')) {
      const closeRe = new RegExp(`</${tagName}\\s*>`, 'ig');
      closeRe.lastIndex = i;
      const close = closeRe.exec(html);
      const stop = close === null ? html.length : close.index + close[0].length;
      out.push(html.slice(i, stop));
      i = stop;
    }
  }
  return out.join('');
}

/**
 * Turns the compiler's `buildHtml` (`../assets/...` URLs, opened from `build/`) into
 * canvas-ready HTML for the Shadow DOM: URL positions are rewritten — fonts
 * (`../assets/fonts/…`) to `/presentation-studio/fonts/…`, all other deck assets
 * (`../assets/…`) to `/presentation-studio/decks/<deckId>/assets/…`. Only URL
 * positions are touched (`url()` and image-function strings in `<style>`/`style=`,
 * `<img src>`, and `src`/`href`/`poster`/`srcset` attributes); text nodes, Shiki
 * code and comments stay byte-for-byte. No `file://` or filesystem paths appear.
 */
export function toCanvasHtml(buildHtml: string, deckId: string): string {
  let html = rewriteStaticImageSources(buildHtml, CANVAS_ASSET_BASE);
  html = rewriteResourceAttrs(html, deckId);
  html = html.replaceAll(`${CANVAS_ASSET_BASE}/fonts/`, '/presentation-studio/fonts/');
  html = html.replaceAll(`${CANVAS_ASSET_BASE}/`, `/presentation-studio/decks/${encodeURIComponent(deckId)}/assets/`);
  return html;
}

/* -------------------------------------------------------------------------- */
/* Argument helpers                                                            */
/* -------------------------------------------------------------------------- */

/** Validates `targets`: non-empty array of unique `'html' | 'pdf'`; else `E400`. */
export function normalizeTargets(raw: unknown): ExportTarget[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HostError(INVALID_ARGUMENT, 'targets: ожидается непустой массив из "html" | "pdf"');
  }
  const out: ExportTarget[] = [];
  for (const item of raw) {
    if (item !== 'html' && item !== 'pdf') {
      throw new HostError(INVALID_ARGUMENT, `targets: неизвестная цель ${JSON.stringify(item)} (допустимо: "html", "pdf")`);
    }
    if (out.includes(item)) throw new HostError(INVALID_ARGUMENT, `targets: цель "${item}" указана дважды`);
    out.push(item);
  }
  return out;
}

function isArgsObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/* -------------------------------------------------------------------------- */
/* DeckService                                                                 */
/* -------------------------------------------------------------------------- */

export class DeckService {
  /** Absolute resolved decks root. */
  readonly decksRoot: string;
  readonly allowErrors: boolean;
  readonly maxGuideChars: number;
  readonly maxSelectionElements: number;
  /** Normalised git executable for deck repos (`gitExecutable` option, default `'git'`); exposed for T5.2. */
  readonly gitExecutable: string;
  /** T5.1 versioning controller: manual timers, agent end-of-turn flush, slides watchers (off until `enable()`). */
  readonly versioning: VersioningController;

  private readonly state = new HostState();
  private readonly cache = new Map<string, CachedBuild>();
  /** Per-deck promise chain tails; never rejects (a failed operation does not break the next). */
  private readonly queues = new Map<string, Promise<void>>();
  private engine: RenderEngine | undefined;
  private ownsEngine = false;

  constructor(options: DeckServiceOptions) {
    if (!isArgsObject(options)) throw new HostError(INVALID_ARGUMENT, 'DeckService: ожидается объект настроек {decksRoot}');
    this.decksRoot = resolveDecksRoot(options.decksRoot);
    this.allowErrors = options.allowErrors === true;
    this.maxGuideChars = typeof options.maxGuideChars === 'number' ? options.maxGuideChars : DEFAULT_CONFIG.maxGuideChars;
    this.maxSelectionElements =
      typeof options.maxSelectionElements === 'number' ? options.maxSelectionElements : DEFAULT_CONFIG.maxSelectionElements;
    if (options.engine !== undefined) {
      this.engine = options.engine;
      this.ownsEngine = false;
    }
    this.gitExecutable =
      typeof options.gitExecutable === 'string' && options.gitExecutable.trim() !== '' ? options.gitExecutable.trim() : 'git';
    this.versioning = new VersioningController(this, {
      gitExecutable: this.gitExecutable,
      ...(typeof options.manualDebounceMs === 'number' ? { manualDebounceMs: options.manualDebounceMs } : {}),
      ...(typeof options.externalQuietMs === 'number' ? { externalQuietMs: options.externalQuietMs } : {}),
    });
  }

  /* ------------------------------------------------------------ internals -- */

  private ensureEngine(): RenderEngine {
    if (this.engine === undefined) {
      this.engine = createEngine();
      this.ownsEngine = true;
    }
    return this.engine;
  }

  /**
   * The service's render engine (lazily created, closed by `close()`). Exposed
   * for the T4.1 single-slide compile of `host/editing.ts` so previews and
   * mutations reuse the service's Chromium singleton; nothing else changes in
   * the service for live editing.
   */
  getEngine(): RenderEngine {
    return this.ensureEngine();
  }

  private deckGit(root: string): DeckGit {
    return new DeckGit(root, { gitExecutable: this.gitExecutable });
  }

  private queueKey(deckId: unknown): string {
    return typeof deckId === 'string' && deckId !== '' ? deckId : '@invalid';
  }

  /**
   * Resolves and validates `deckId` as a direct child slug of `decksRoot`:
   * slug → `E407`; missing directory or `deck.yaml` → `E401`; the canonical
   * (`realpath`) directory must be a direct child of the canonical `decksRoot`
   * (symlink/junction escape → `E407`).
   */
  private resolveDeckOrThrow(deckId: unknown): ResolveDeckResult {
    if (typeof deckId !== 'string') throw new HostError(INVALID_ARGUMENT, 'deckId: ожидается строка');
    if (!isDeckSlug(deckId)) {
      throw new HostError(PATH_FORBIDDEN, `недопустимый deckId «${deckId}»: ожидается slug ^[a-z0-9]+(-[a-z0-9]+)*$ (не длиннее 64)`);
    }
    let realRoot: string;
    try {
      realRoot = realpathSync.native(this.decksRoot);
    } catch {
      throw new HostError(DECK_NOT_FOUND, `дека «${deckId}» не найдена: каталог decksRoot не существует`);
    }
    try {
      if (!statSync(realRoot).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new HostError(DECK_NOT_FOUND, `дека «${deckId}» не найдена: decksRoot не является каталогом`);
    }
    const candidate = join(this.decksRoot, deckId);
    let real: string;
    try {
      real = realpathSync.native(candidate);
    } catch {
      throw new HostError(DECK_NOT_FOUND, `дека «${deckId}» не найдена в decksRoot`);
    }
    try {
      if (!statSync(real).isDirectory()) throw new Error('not a directory');
    } catch {
      throw new HostError(DECK_NOT_FOUND, `дека «${deckId}» не найдена: это не каталог`);
    }
    if (!isDirectChild(realRoot, real)) {
      throw new HostError(PATH_FORBIDDEN, `deckId «${deckId}» ведёт за пределы decksRoot (symlink/выход запрещены)`);
    }
    if (!isFile(join(real, 'deck.yaml'))) {
      throw new HostError(DECK_NOT_FOUND, `дека «${deckId}» не найдена: в каталоге нет deck.yaml`);
    }
    return { id: deckId, root: real };
  }

  /** Updates current deck/slide; keeps the current slide when it still belongs to the opened deck. */
  private applyCurrent(deckId: string, view: DeckView, slideId?: string): void {
    if (slideId !== undefined) {
      this.state.setCurrent(deckId, slideId);
      return;
    }
    const previousDeck = this.state.currentDeckId;
    const previousSlide = this.state.currentSlideId;
    const keep = previousDeck === deckId && previousSlide !== null && view.slides.some((slide) => slide.id === previousSlide);
    const next = keep ? previousSlide : (view.slides[0]?.id ?? null);
    this.state.setCurrent(deckId, next);
  }

  private buildDeckView(
    deckId: string,
    root: string,
    manifest: DeckManifest,
    builtAt: string,
    issues: readonly Issue[],
    summary: LintSummary,
  ): DeckView {
    const slides: SlideView[] = manifest.slides_detail.map((item) => {
      const counts: LintSummary = { errors: 0, warnings: 0 };
      for (const issue of issues) {
        if (issue.slideId !== item.id) continue;
        if (issue.severity === 'error') counts.errors += 1;
        else counts.warnings += 1;
      }
      const name = item.thumb.split('/').pop() ?? '';
      const thumbUrl =
        /^\d{2,3}\.png$/.test(name) && isFile(join(root, ...item.thumb.split('/')))
          ? `/presentation-studio/thumbs/${encodeURIComponent(deckId)}/${name}?v=${encodeURIComponent(builtAt)}`
          : null;
      const slide: SlideView = {
        id: item.id,
        index: item.index,
        file: item.file,
        layout: item.layout,
        title: item.title,
        ...(item.transition !== undefined ? { transition: item.transition } : {}),
        fragments: item.fragments,
        hasNotes: item.notes,
        lint: counts,
        thumbUrl,
      };
      return slide;
    });
    return {
      id: deckId,
      title: manifest.title,
      root,
      theme: manifest.theme,
      builtAt,
      slides,
      lint: summary,
      issues: issues.map((issue) => ({ ...issue, metrics: { ...issue.metrics } })),
    };
  }

  /**
   * Builds the deck (`buildDeck` with manifest + optional thumbnails), re-reads it
   * after reconcile, builds the `DeckView`, updates the cache and bumps the revision.
   * T7.4: whenever the regular 320 px thumbnails are built, the hi-res
   * `thumbnails/large/NN.png` (1280×720) compare/zoom renders are built too
   * (`thumbnailsLarge`), so real decks carry them in their commits
   * (`manual: thumbnails` / source / restore / export) and compare uses 1280 px.
   * Compile/lint errors do NOT throw: they land in `manifest`/`issues`/`lint`, the
   * view is still built and `openDeck`/`buildDeck` succeed.
   */
  private async buildView(deckId: string, options: { readonly thumbnails: boolean }): Promise<CachedBuild> {
    const resolved = this.resolveDeckOrThrow(deckId);
    const built = await buildDeckCore(resolved.root, {
      engine: this.ensureEngine(),
      validate: validateSlideAsFn(),
      lint: createLintFn(),
      manifest: true,
      thumbnails: options.thumbnails,
      thumbnailsLarge: options.thumbnails,
    });
    const builtAt = new Date().toISOString();
    const deck = readDeckCore(resolved.root);
    const manifest = built.manifest;
    if (manifest === undefined) throw new HostError(INTERNAL, 'сборка деки не вернула manifest');
    const { issues, summary } = buildLintView(built.compiled, deck.slides);
    const view = this.buildDeckView(deckId, resolved.root, manifest, builtAt, issues, summary);
    const entry: CachedBuild = { root: resolved.root, compiled: built.compiled, manifest, deck, builtAt, view };
    this.cache.set(deckId, entry);
    this.state.bump();
    return entry;
  }

  /* ---------------------------------------------------------- operations -- */

  /**
   * `resolveDeck`: slug check (`E407`), canonical direct child of canonical
   * `decksRoot` (`E407` on escape), `deck.yaml` must exist (`E401`).
   */
  resolveDeck(deckId: string): Envelope<ResolveDeckResult> {
    try {
      return ok(this.resolveDeckOrThrow(deckId));
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Lists decks under `decksRoot` without building or Chromium. Directories without
   * `deck.yaml`, with an invalid slug or read errors are skipped; a missing
   * `decksRoot` yields an empty list and is NOT created. Sorted by `id`.
   */
  listDecks(): Envelope<ListDecksResult> {
    try {
      let entries: Dirent[] = [];
      try {
        entries = readdirSync(this.decksRoot, { withFileTypes: true });
      } catch {
        return ok({ decks: [], decksRoot: this.decksRoot });
      }
      const decks: DeckSummary[] = [];
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const id = entry.name;
        if (!isDeckSlug(id)) continue;
        const root = join(this.decksRoot, id);
        if (!isFile(join(root, 'deck.yaml'))) continue;
        try {
          const yaml = readDeckYamlCore(root);
          const slides = listSlideFiles(root).slides.length;
          decks.push({
            id,
            title: yaml.title,
            root,
            slides,
            lint: readDeckLintSummary(root),
            branch: readGitBranch(root),
          });
        } catch {
          // A broken deck must not break the list: skip it.
        }
      }
      decks.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      return ok({ decks, decksRoot: this.decksRoot });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Creates a deck under `decksRoot` in the `@create` queue: `mkdir -p` the root,
   * `core.createDeck({title, slug?, theme?})`, invalidate the new deck's cache.
   * Core errors (`E202`–`E206`) pass through unchanged.
   */
  async createDeck(args: CreateDeckArgs): Promise<Envelope<CreateDeckResult>> {
    try {
      if (!isArgsObject(args)) throw new HostError(INVALID_ARGUMENT, 'createDeck: ожидается объект {title, slug?, theme?}');
      const { title, slug, theme } = args;
      if (typeof title !== 'string') throw new HostError(INVALID_ARGUMENT, 'title: ожидается строка');
      if (slug !== undefined && typeof slug !== 'string') throw new HostError(INVALID_ARGUMENT, 'slug: ожидается строка');
      if (theme !== undefined && typeof theme !== 'string') throw new HostError(INVALID_ARGUMENT, 'theme: ожидается строка');
      return await this.runExclusive('@create', async () => {
        mkdirSync(this.decksRoot, { recursive: true });
        const result = await createDeckCore(this.decksRoot, {
          title,
          ...(slug !== undefined ? { slug } : {}),
          ...(theme !== undefined ? { theme } : {}),
        });
        this.invalidateDeck(result.deckId);
        if (this.versioning.enabled) {
          // The deck already has `.git` + `deck: created` from core.createDeck; validate it
          // (git may be missing → E411 in state.git) and record the initial commit.
          const ensured = await this.ensureGitLocked(result.deckId);
          if (ensured.ok) {
            const head = await this.deckGit(result.root).headCommit();
            if (head !== null) this.recordCommit(result.deckId, head);
          }
        }
        const payload: CreateDeckResult = { deckId: result.deckId, root: result.root };
        if (result.warnings.length > 0) payload.warnings = [...result.warnings];
        return ok(payload);
      });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Opens a deck: full build (`manifest: true`, `thumbnails: true`), writes
   * `deck.json`, `build/` and `thumbnails/`, updates the cache, `currentDeckId`
   * and `currentSlideId` (the first slide when the previous one is not in this
   * deck). Compile/lint errors still yield `ok:true` with `deck.lint`/`deck.issues`.
   */
  async openDeck(deckId: string): Promise<Envelope<OpenDeckResult>> {
    try {
      return await this.runExclusive(this.queueKey(deckId), async () => {
        // T5.1: with versioning enabled, an existing deck without `.git` gets its repo
        // and `deck: init` before the build (ensure errors are recorded in state.git,
        // never thrown out of openDeck); the watcher starts only after the build.
        if (this.versioning.enabled) await this.ensureGitLocked(deckId);
        const entry = await this.buildView(deckId, { thumbnails: true });
        this.applyCurrent(deckId, entry.view);
        // watchDeck remembers the deck even when versioning is off; the watcher itself
        // is created only while enabled (so service without versioning stays inert).
        this.versioning.watchDeck(deckId, entry.root);
        return ok({ deck: entry.view });
      });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /** Explicit rebuild: the same operation as `openDeck` (see its contract). */
  async buildDeck(deckId: string): Promise<Envelope<OpenDeckResult>> {
    return this.openDeck(deckId);
  }

  /**
   * Builds/updates the manifest without thumbnails (`buildDeck({manifest:true,
   * thumbnails:false})`) and returns `{manifest}`. The compiled deck stays cached
   * for `renderSlide`; `currentDeckId` is not changed.
   */
  async getManifest(deckId: string): Promise<Envelope<GetManifestResult>> {
    try {
      return await this.runExclusive(this.queueKey(deckId), async () => {
        const entry = await this.buildView(deckId, { thumbnails: false });
        return ok({ manifest: entry.manifest });
      });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Reads one slide's metadata and addressable elements (`slide_read`) without a
   * build or Chromium. `elements` are all elements of `slide.parsed.elements`
   * with a non-empty `id`, in source order; `chars = elementText(el).length`.
   */
  readSlide(args: ReadSlideArgs): Envelope<ReadSlideResult> {
    try {
      if (!isArgsObject(args)) throw new HostError(INVALID_ARGUMENT, 'readSlide: ожидается объект {deckId, slideId, withSource?}');
      const { deckId, slideId, withSource } = args;
      if (typeof deckId !== 'string') throw new HostError(INVALID_ARGUMENT, 'deckId: ожидается строка');
      if (typeof slideId !== 'string') throw new HostError(INVALID_ARGUMENT, 'slideId: ожидается строка');
      if (withSource !== undefined && typeof withSource !== 'boolean') {
        throw new HostError(INVALID_ARGUMENT, 'withSource: ожидается boolean');
      }
      const resolved = this.resolveDeckOrThrow(deckId);
      const deck = readDeckCore(resolved.root);
      const slide = deck.slides.find((item) => item.id === slideId);
      if (slide === undefined) throw new HostError(SLIDE_NOT_FOUND, `слайд «${slideId}» не найден в деке «${deckId}»`);
      const elements: SlideElementView[] = [];
      for (const el of slide.parsed.elements) {
        if (el.id === undefined || el.id === '') continue;
        const view: SlideElementView = {
          id: el.id,
          kind: el.kind,
          ...(el.slot !== undefined ? { slot: el.slot } : {}),
          ...(el.fragment !== undefined ? { fragment: el.fragment } : {}),
          locked: el.locked ?? false,
          chars: elementText(el).length,
        };
        elements.push(view);
      }
      const detail: SlideDetail = {
        id: slide.id,
        index: slide.index,
        file: slide.file,
        layout: slide.layout,
        title: slide.title,
        ...(slide.transition !== undefined ? { transition: slide.transition } : {}),
        fragments: slide.fragments,
        hasNotes: slide.hasNotes,
        elements,
      };
      if (withSource === true) detail.source = slide.source;
      return ok({ slide: detail });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Lints the deck with the service engine (`core.lintDeck`). With `slideIds`: a
   * non-empty array of unique existing slide ids (`E400`/`E402`); issues are
   * filtered to those slides plus the deck-level `theme/tokens.css` L015, and the
   * summary is recomputed over the filtered issues.
   */
  async lintRun(args: LintRunArgs): Promise<Envelope<LintRunResult>> {
    try {
      if (!isArgsObject(args)) throw new HostError(INVALID_ARGUMENT, 'lintRun: ожидается объект {deckId, slideIds?}');
      const { deckId } = args;
      if (typeof deckId !== 'string') throw new HostError(INVALID_ARGUMENT, 'deckId: ожидается строка');
      let slideIds: string[] | undefined;
      if (args.slideIds !== undefined) {
        const raw = args.slideIds;
        if (!Array.isArray(raw) || raw.length === 0) {
          throw new HostError(INVALID_ARGUMENT, 'slideIds: ожидается непустой массив строк');
        }
        const seen = new Set<string>();
        for (const item of raw) {
          if (typeof item !== 'string' || item === '') throw new HostError(INVALID_ARGUMENT, 'slideIds: ожидается массив непустых строк');
          if (seen.has(item)) throw new HostError(INVALID_ARGUMENT, `slideIds: идентификатор «${item}» повторяется`);
          seen.add(item);
        }
        slideIds = [...seen];
      }
      return await this.runExclusive(deckId, async () => {
        const resolved = this.resolveDeckOrThrow(deckId);
        const deck = readDeckCore(resolved.root);
        if (slideIds !== undefined) {
          const available = new Set(deck.slides.map((slide) => slide.id));
          const unknown = slideIds.filter((id) => !available.has(id));
          if (unknown.length > 0) {
            throw new HostError(SLIDE_NOT_FOUND, `слайд(ы) не найдены в деке «${deckId}»: ${unknown.join(', ')}`, { unknown });
          }
        }
        const result = await lintDeckCore(resolved.root, { engine: this.ensureEngine() });
        let coreIssues = result.issues;
        if (slideIds !== undefined) {
          const wanted = new Set(slideIds);
          coreIssues = coreIssues.filter((issue) => wanted.has(issue.slideId) || issue.slideId === TOKENS_FILE);
        }
        const issues: Issue[] = coreIssues.map((issue) => toHostIssue(issue));
        return ok({ issues, summary: summarizeIssues(issues) });
      });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Renders one slide. Uses the cached build when present, otherwise builds without
   * thumbnails. Returns canvas-ready HTML (`toCanvasHtml`); with `png:true` also
   * screenshots the static render to `<root>/build/render/<slideId>-<width>.png`
   * (`width` integer 1..3840, default 1920). A slide that failed to compile returns
   * its compile error (`E225`/`E600`/… with `details.slideId`).
   */
  async renderSlide(args: RenderSlideArgs): Promise<Envelope<RenderSlideResult>> {
    try {
      if (!isArgsObject(args)) {
        throw new HostError(INVALID_ARGUMENT, 'renderSlide: ожидается объект {deckId, slideId, width?, png?}');
      }
      const { deckId, slideId } = args;
      if (typeof deckId !== 'string') throw new HostError(INVALID_ARGUMENT, 'deckId: ожидается строка');
      if (typeof slideId !== 'string') throw new HostError(INVALID_ARGUMENT, 'slideId: ожидается строка');
      if (args.png !== undefined && typeof args.png !== 'boolean') throw new HostError(INVALID_ARGUMENT, 'png: ожидается boolean');
      const png = args.png === true;
      let width = DEFAULT_PNG_WIDTH;
      if (png) {
        const rawWidth = args.width ?? DEFAULT_PNG_WIDTH;
        if (
          typeof rawWidth !== 'number' ||
          !Number.isInteger(rawWidth) ||
          rawWidth < 1 ||
          rawWidth > MAX_RENDER_WIDTH
        ) {
          throw new HostError(INVALID_ARGUMENT, `width: ожидается целое число от 1 до ${MAX_RENDER_WIDTH}`);
        }
        width = rawWidth;
      }
      return await this.runExclusive(deckId, async () => {
        const resolved = this.resolveDeckOrThrow(deckId);
        const deck = readDeckCore(resolved.root);
        const slide = deck.slides.find((item) => item.id === slideId);
        if (slide === undefined) throw new HostError(SLIDE_NOT_FOUND, `слайд «${slideId}» не найден в деке «${deckId}»`);
        let entry = this.cache.get(deckId);
        if (entry === undefined || entry.root !== resolved.root) entry = await this.buildView(deckId, { thumbnails: false });
        const compiledSlide = entry.compiled.slides.find((item) => item.slide.id === slideId);
        if (compiledSlide === undefined) {
          const error = entry.compiled.errors.find((item) => {
            if (item.details?.['slideId'] === slideId) return true;
            return item.file !== undefined && item.file === slide.file;
          });
          if (error !== undefined) {
            const prs = toPrsError(error);
            prs.details = { ...(prs.details ?? {}), slideId };
            const failed: Envelope<RenderSlideResult> = { ok: false, error: prs };
            return failed;
          }
          throw new HostError(SLIDE_NOT_FOUND, `слайд «${slideId}» не скомпилирован в деке «${deckId}»`);
        }
        const htmlSource = compiledSlide.buildHtml ?? compiledSlide.staticHtml;
        if (htmlSource === undefined) throw new HostError(INTERNAL, `слайд «${slideId}» не имеет HTML для рендера`);
        const html = toCanvasHtml(htmlSource, deckId);
        this.state.setCurrent(deckId, slideId);
        const result: RenderSlideResult = {
          deckId,
          slideId,
          title: compiledSlide.slide.title,
          index: compiledSlide.slide.index,
          html,
          width: CANVAS_WIDTH,
          height: CANVAS_HEIGHT,
        };
        if (png) {
          const staticHtml = compiledSlide.staticHtml;
          if (staticHtml === undefined) throw new HostError(INTERNAL, `слайд «${slideId}» не имеет static-рендера для PNG`);
          const pngBuffer = await this.ensureEngine().screenshot(staticHtml, { width });
          const pngPath = join(resolved.root, 'build', 'render', `${slideId}-${width}.png`);
          try {
            mkdirSync(dirname(pngPath), { recursive: true });
            writeFileSync(pngPath, pngBuffer);
          } catch (error) {
            throw new PresentationError({
              code: 'E011',
              file: `build/render/${slideId}-${width}.png`,
              message: `не удалось записать PNG: ${error instanceof Error ? error.message : String(error)}`,
              cause: error,
            });
          }
          result.pngPath = pngPath;
          result.pngWidth = width;
        }
        return ok(result);
      });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Exports the deck: fresh build (`manifest: true`, `thumbnails: true`) once, then
   * `exportDeck(re-read deck, compiled, {engine, targets, allowErrors, manifest})`.
   * `allowErrors` defaults to the service config; `paths` are the requested targets
   * in order; HTML-only `pages` = number of compiled slides; `htmlUrl` is the
   * root-relative URL served by the export route.
   */
  async exportRun(args: ExportRunArgs): Promise<Envelope<ExportRunResult>> {
    try {
      if (!isArgsObject(args)) throw new HostError(INVALID_ARGUMENT, 'exportRun: ожидается объект {deckId, targets, allowErrors?}');
      const { deckId } = args;
      if (typeof deckId !== 'string') throw new HostError(INVALID_ARGUMENT, 'deckId: ожидается строка');
      const targets = normalizeTargets(args.targets);
      if (args.allowErrors !== undefined && typeof args.allowErrors !== 'boolean') {
        throw new HostError(INVALID_ARGUMENT, 'allowErrors: ожидается boolean');
      }
      const allowErrors = args.allowErrors ?? this.allowErrors;
      return await this.runExclusive(deckId, async () => {
        const resolved = this.resolveDeckOrThrow(deckId);
        const entry = await this.buildView(deckId, { thumbnails: true });
        const exported = await exportDeckCore(entry.deck, entry.compiled, {
          engine: this.ensureEngine(),
          targets,
          allowErrors,
          manifest: entry.manifest,
        });
        const paths: string[] = [];
        for (const target of targets) {
          const file = target === 'html' ? exported.htmlPath : exported.pdfPath;
          if (typeof file === 'string') paths.push(file);
        }
        const payload: ExportRunResult = {
          dir: exported.dir,
          paths,
          pages: exported.pages ?? entry.compiled.slides.length,
        };
        if (exported.htmlPath !== undefined) {
          payload.htmlPath = exported.htmlPath;
          const rel = relative(join(resolved.root, EXPORT_DIR), exported.htmlPath);
          if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) {
            const encoded = rel
              .split(/[\\/]+/)
              .filter((segment) => segment !== '')
              .map((segment) => encodeURIComponent(segment))
              .join('/');
            payload.htmlUrl = `/presentation-studio/export/${encodeURIComponent(deckId)}/${encoded}`;
          }
        }
        if (exported.pdfPath !== undefined) payload.pdfPath = exported.pdfPath;
        // T5.1 D7: one commit `export: <targets>` after a successful export, inside the
        // same critical section (pending sources + thumbnails + export/). A failed export
        // throws above and never reaches this point. Git bookkeeping never fails the export.
        if (this.versioning.enabled) {
          try {
            const commit = await this.commitSourceLocked(deckId, 'export', { targets });
            if (commit.committed || commit.reason === 'clean') this.versioning.cancelManual(deckId);
          } catch {
            // Already exported: a git problem is recorded in state.git by commitSourceLocked.
          }
        }
        return ok(payload);
      });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Sets the theme of a deck: v1 supports only `default` (`theme !== 'default'` →
   * `E405`); an invalid `theme/tokens.css` → `E219` (file untouched); a deck whose
   * `deck.yaml` says another theme is rewritten to `default` and invalidated, a
   * deck already on `default` is not written. Runs in the deck queue.
   */
  async themeSet(args: ThemeSetArgs): Promise<Envelope> {
    try {
      if (!isArgsObject(args)) throw new HostError(INVALID_ARGUMENT, 'themeSet: ожидается объект {deckId, theme}');
      const { deckId, theme } = args;
      if (typeof deckId !== 'string') throw new HostError(INVALID_ARGUMENT, 'deckId: ожидается строка');
      if (typeof theme !== 'string') throw new HostError(INVALID_ARGUMENT, 'theme: ожидается строка');
      return await this.runExclusive(deckId, async () => {
        const resolved = this.resolveDeckOrThrow(deckId);
        if (theme !== 'default') {
          throw new HostError(UNSUPPORTED, `тема «${theme}» недоступна: в v1 поддерживается только «default»`, {
            theme,
            available: ['default'],
          });
        }
        const yaml = readDeckYamlCore(resolved.root);
        const tokensPath = join(resolved.root, ...TOKENS_FILE.split('/'));
        if (existsSync(tokensPath)) {
          let tokens: string;
          try {
            tokens = readFileSync(tokensPath, 'utf8').replace(/^\uFEFF/, '');
          } catch (error) {
            throw new PresentationError({
              code: 'E011',
              file: TOKENS_FILE,
              message: `не удалось прочитать theme/tokens.css: ${error instanceof Error ? error.message : String(error)}`,
              cause: error,
            });
          }
          const issues = validateTokensCss(tokens, { file: TOKENS_FILE });
          if (issues.length > 0) {
            const first = issues[0];
            const failed: Envelope = {
              ok: false,
              error: {
                code: 'E219',
                message: first?.message ?? 'невалидный theme/tokens.css',
                details: { issues },
              },
            };
            return failed;
          }
        }
        if (yaml.theme !== 'default') {
          writeDeckYamlCore(resolved.root, { ...yaml, theme: 'default' });
          this.invalidateDeck(deckId);
        }
        return ok({});
      });
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /**
   * Sets or clears the highlight of a deck (`highlight_set`): the deck and slide
   * must exist; `elementIds` is an array of unique addressable element ids of the
   * slide; an empty array removes the record. Unknown ids → `E400` with
   * `details.unknown`, state untouched. Does not require `busy`.
   */
  setHighlight(args: SetHighlightArgs): Envelope {
    try {
      if (!isArgsObject(args)) throw new HostError(INVALID_ARGUMENT, 'setHighlight: ожидается объект {deckId, slideId, elementIds}');
      const { deckId, slideId, elementIds } = args;
      if (typeof deckId !== 'string') throw new HostError(INVALID_ARGUMENT, 'deckId: ожидается строка');
      if (typeof slideId !== 'string') throw new HostError(INVALID_ARGUMENT, 'slideId: ожидается строка');
      if (!Array.isArray(elementIds)) throw new HostError(INVALID_ARGUMENT, 'elementIds: ожидается массив строк');
      const unique = new Set<string>();
      for (const id of elementIds) {
        if (typeof id !== 'string' || id === '') throw new HostError(INVALID_ARGUMENT, 'elementIds: ожидается массив непустых строк');
        if (unique.has(id)) throw new HostError(INVALID_ARGUMENT, `elementIds: идентификатор «${id}» повторяется`);
        unique.add(id);
      }
      const resolved = this.resolveDeckOrThrow(deckId);
      const deck = readDeckCore(resolved.root);
      const slide = deck.slides.find((item) => item.id === slideId);
      if (slide === undefined) throw new HostError(SLIDE_NOT_FOUND, `слайд «${slideId}» не найден в деке «${deckId}»`);
      const available = new Set<string>();
      for (const el of slide.parsed.elements) {
        if (el.id !== undefined && el.id !== '') available.add(el.id);
      }
      const unknown = [...unique].filter((id) => {
        if (available.has(id)) return false;
        return !isDomPathId(id) || resolveDomPathId(slide.parsed, id) === null;
      });
      if (unknown.length > 0) {
        throw new HostError(INVALID_ARGUMENT, `неизвестные элементы слайда «${slideId}»: ${unknown.join(', ')}`, { unknown });
      }
      if (unique.size === 0) {
        this.state.removeHighlight(deckId);
        return ok({});
      }
      this.state.putHighlight(deckId, { slideId, elementIds: [...unique], at: Date.now() });
      return ok({});
    } catch (error) {
      return toEnvelope(error);
    }
  }

  /** Stores the last selection sent to an agent (validation and `inject` are T2.4); bumps the revision. */
  recordSelection(selection: Selection): void {
    this.state.setSelection(selection);
  }

  /** Last selection sent to an agent, or `null`. */
  getSelection(): Selection | null {
    return this.state.getSelection();
  }

  /** Sets a session's busy flag; revision grows only when the value changes. */
  setBusy(sessionId: string, running: boolean): void {
    this.state.setBusy(sessionId, running === true);
  }

  /** `true` when the session's busy flag is set (T2.4 subscribes to `api-session/status`). */
  isBusy(sessionId: string): boolean {
    return this.state.isBusy(sessionId);
  }

  /** Deep snapshot of the in-memory state; never changes the revision. */
  getState(): HostStateSnapshot {
    return this.state.snapshot();
  }

  /** Drops the cached build/view of a deck and bumps the revision (call after any slide/theme write). */
  invalidateDeck(deckId: string): void {
    this.cache.delete(deckId);
    this.state.bump();
  }

  /**
   * T5.2: marks a mutating version operation (`restore`/`switch`/`create`) of a
   * deck as in progress (`action !== null`) or finished (`null`); `gitBusy` and
   * the revision change so the polling UI locks the canvas/editor immediately.
   */
  setGitBusy(deckId: string, action: GitBusyAction | null): void {
    this.state.setGitBusy(deckId, action);
  }

  /** `true` while a mutating version operation of `deckId` holds the git lock (T5.2 D8). */
  isGitBusy(deckId: string): boolean {
    return this.state.isGitBusy(deckId);
  }

  /**
   * T5.2 D6/D7: full rebuild for callers that already hold the deck queue
   * (`historyRestore`/`variantSwitch`/`variantCreate`): builds with thumbnails
   * (`build/`, `deck.json`, `thumbnails/`), applies `state.current` (keeps the
   * current slide when it still exists, otherwise the first slide) and bumps the
   * revision. Not re-entrant: it never takes the queue itself.
   */
  async rebuildView(deckId: string): Promise<DeckView> {
    const entry = await this.buildView(deckId, { thumbnails: true });
    this.applyCurrent(deckId, entry.view);
    return entry.view;
  }

  /* ------------------------------------------------------------------ git -- */

  private gitFailureResult(error: { code: 'E411' | 'E412'; message: string }, started: number): GitCommitResult {
    return {
      committed: false,
      sha: null,
      shortSha: null,
      subject: null,
      files: [],
      reason: error.code === 'E411' ? 'unavailable' : 'failed',
      error: { code: error.code, message: error.message },
      durationMs: Math.max(0, Date.now() - started),
    };
  }

  /**
   * Applies a commit result to `state.git`: a real commit records `lastCommit`;
   * `unavailable`/`failed` update `available`/`error` (with the E41x code);
   * `clean` leaves the state healthy. Never throws.
   */
  private applyGitOutcomeState(deckId: string, result: GitCommitResult): void {
    if (result.committed && result.sha !== null) {
      this.recordCommit(deckId, {
        sha: result.sha,
        subject: result.subject ?? '',
        ...(result.shortSha !== null ? { shortSha: result.shortSha } : {}),
      });
      this.state.setGit({ available: true, error: null });
      return;
    }
    if (result.reason === 'unavailable') {
      const error = result.error;
      this.state.setGit({ available: false, error: error !== undefined ? `${error.code}: ${error.message}` : 'E411: git недоступен' });
      return;
    }
    if (result.reason === 'failed') {
      const error = result.error;
      this.state.setGit({ available: true, error: error !== undefined ? `${error.code}: ${error.message}` : 'E412: git-коммит не выполнен' });
      return;
    }
    this.state.setGit({ available: true, error: null });
  }

  /**
   * Ensures the git repo of a deck (`deck: init` for an existing deck without
   * `.git`), taking the deck queue itself. Errors (`E411`/`E412`) are returned
   * and recorded in `state.git`; never throws. With versioning disabled nothing
   * is initialised automatically — call this explicitly (or enable versioning).
   */
  ensureGit(deckId: string): Promise<{ ok: boolean; error?: { code: 'E411' | 'E412'; message: string } }> {
    return this.runExclusive(this.queueKey(deckId), () => this.ensureGitLocked(deckId));
  }

  /**
   * `ensureGit` for callers that already hold the deck queue (T5.2 `history.ts`,
   * `openDeck`, `commitSourceLocked`); does not take the queue again. Never throws.
   */
  async ensureGitLocked(deckId: string): Promise<{ ok: boolean; error?: { code: 'E411' | 'E412'; message: string } }> {
    let root: string;
    try {
      root = this.resolveDeckOrThrow(deckId).root;
    } catch (error) {
      return { ok: false, error: { code: 'E412', message: error instanceof Error ? error.message : String(error) } };
    }
    const result = await this.deckGit(root).ensure('deck: init');
    if (!result.ok) {
      const code: 'E411' | 'E412' = result.error?.code === 'E411' ? 'E411' : 'E412';
      const message = result.error?.message ?? 'не удалось подготовить git-репозиторий деки';
      this.state.setGit({ available: code !== 'E411', error: `${code}: ${message}` });
      return { ok: false, error: { code, message } };
    }
    this.state.setGit({ available: true, error: null });
    if (result.committed && result.commit !== null) {
      this.recordCommit(deckId, { sha: result.commit, subject: 'deck: init' });
    }
    return { ok: true };
  }

  /**
   * Explicit/background source commit (`agent` or `manual`), taking the deck
   * queue itself. The Q3 full thumbnail build runs inside the same critical
   * section; a build failure is reported in `buildError` and sources are still
   * committed. Never rejects for expected git/build problems.
   */
  commitSource(
    deckId: string,
    kind: 'agent' | 'manual',
    options: { description?: string | undefined } = {},
  ): Promise<GitCommitResult> {
    return this.runExclusive(this.queueKey(deckId), () => this.commitSourceLocked(deckId, kind, options));
  }

  /**
   * `commitSource` for callers that already hold the deck queue (`exportRun`,
   * T5.2 pre-commit before restore/switch); does not take the queue again.
   * `kind: 'export'` commits `export: <targets>` over sources + thumbnails +
   * `export/` without a thumbnail build (exportRun built them just before).
   */
  async commitSourceLocked(
    deckId: string,
    kind: 'agent' | 'manual' | 'export',
    options: { description?: string | undefined; targets?: readonly ExportTarget[] | undefined } = {},
  ): Promise<GitCommitResult> {
    const started = Date.now();
    try {
      const ensured = await this.ensureGitLocked(deckId);
      if (!ensured.ok) {
        return this.gitFailureResult(ensured.error ?? { code: 'E412', message: 'не удалось подготовить git-репозиторий деки' }, started);
      }
      const resolved = this.resolveDeckOrThrow(deckId);
      const git = this.deckGit(resolved.root);
      let outcome: GitCommitOutcome;
      let buildError: string | undefined;
      if (kind === 'export') {
        outcome = await git.commitSource('export', { targets: options.targets ?? [] });
      } else {
        // D8/Q3: no content changes (e.g. only thumbnails or a no-op flush) → clean
        // without a full build; otherwise build ALL thumbnails in this queue turn
        // so `thumbnails/` matches the sources being committed.
        const pending = await git.sourceStatus();
        if (pending.ok && pending.entries.length === 0) {
          outcome = { committed: false, sha: null, shortSha: null, subject: null, files: [], reason: 'clean' };
        } else {
          try {
            await this.buildView(deckId, { thumbnails: true });
          } catch (error) {
            // D11: a build failure must not lose the source commit; commit whatever is there.
            buildError = error instanceof Error ? error.message : String(error);
          }
          outcome = await git.commitSource(kind, { description: options.description });
        }
      }
      const result: GitCommitResult = {
        ...outcome,
        durationMs: Math.max(0, Date.now() - started),
        ...(buildError !== undefined ? { buildError } : {}),
      };
      this.applyGitOutcomeState(deckId, result);
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: GitCommitResult = {
        committed: false,
        sha: null,
        shortSha: null,
        subject: null,
        files: [],
        reason: 'failed',
        error: { code: 'E412', message },
        durationMs: Math.max(0, Date.now() - started),
      };
      try {
        this.state.setGit({ available: true, error: `E412: ${message}` });
      } catch {
        // State bookkeeping must never mask the returned result.
      }
      return result;
    }
  }

  /**
   * Commits only the exact external `slides/…` files noticed by the watcher
   * (`external: <summary>`), taking the deck queue itself; never rebuilds
   * thumbnails and never touches pending edits of other slides. Records
   * `state.git.externalChange` (with `commit: null` when git is unavailable or
   * the commit failed). Never rejects for expected git problems.
   */
  commitExternal(deckId: string, files: readonly string[]): Promise<GitCommitResult> {
    return this.runExclusive(this.queueKey(deckId), () => this.commitExternalLocked(deckId, files));
  }

  /** `commitExternal` for callers that already hold the deck queue; does not take it again. */
  async commitExternalLocked(deckId: string, files: readonly string[]): Promise<GitCommitResult> {
    const started = Date.now();
    const safeFiles = normalizeExternalFiles(files);
    if (safeFiles.length === 0) {
      return { committed: false, sha: null, shortSha: null, subject: null, files: [], reason: 'clean', durationMs: 0 };
    }
    try {
      const ensured = await this.ensureGitLocked(deckId);
      if (!ensured.ok) {
        const result = this.gitFailureResult(ensured.error ?? { code: 'E412', message: 'не удалось подготовить git-репозиторий деки' }, started);
        this.applyGitOutcomeState(deckId, result);
        this.state.setGitExternalChange({ deckId, files: safeFiles, commit: null, commitShort: null, at: Date.now() });
        return result;
      }
      const resolved = this.resolveDeckOrThrow(deckId);
      const outcome = await this.deckGit(resolved.root).commitExternal(safeFiles);
      const result: GitCommitResult = { ...outcome, durationMs: Math.max(0, Date.now() - started) };
      this.applyGitOutcomeState(deckId, result);
      if (result.committed && result.sha !== null) {
        this.state.setGitExternalChange({
          deckId,
          files: safeFiles,
          commit: result.sha,
          commitShort: result.shortSha ?? result.sha.slice(0, 7),
          at: Date.now(),
        });
      } else if (result.reason === 'failed' || result.reason === 'unavailable') {
        // D12: even without a commit the external change is reported (notice in T5.2, commit:null).
        this.state.setGitExternalChange({ deckId, files: safeFiles, commit: null, commitShort: null, at: Date.now() });
      }
      // reason 'clean' (e.g. the file returned to HEAD) leaves externalChange untouched.
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const result: GitCommitResult = {
        committed: false,
        sha: null,
        shortSha: null,
        subject: null,
        files: [],
        reason: 'failed',
        error: { code: 'E412', message },
        durationMs: Math.max(0, Date.now() - started),
      };
      try {
        this.applyGitOutcomeState(deckId, result);
        this.state.setGitExternalChange({ deckId, files: safeFiles, commit: null, commitShort: null, at: Date.now() });
      } catch {
        // State bookkeeping must never mask the returned result.
      }
      return result;
    }
  }

  /**
   * A successful manual UI edit (`prs_slide_patch` / `prs_slide_source_put`):
   * when versioning is enabled, (re)starts the 60 s manual debounce timer of
   * the deck. No-op when versioning is off (tests of older layers) or after close.
   */
  noteManualEdit(deckId: string): void {
    this.versioning.noteManualEdit(deckId);
  }

  /** A successful agent tool mutation (with `exec.agent.id`): accumulates the deck for the end-of-turn `agent:` commit. */
  noteAgentMutation(input: { sessionId: string; deckId: string; op: string }): void {
    this.versioning.noteAgentMutation(input);
  }

  /**
   * Records `state.git.lastCommit` after a commit made outside `commitSource*`
   * (T5.2 `restore:`/switch commits; `createDeck` records `deck: created`).
   * Bumps the revision only when the record changed.
   */
  recordCommit(deckId: string, commit: { sha: string; subject: string; at?: number | undefined; shortSha?: string | undefined }): void {
    if (typeof deckId !== 'string' || deckId === '' || typeof commit?.sha !== 'string' || commit.sha === '') return;
    const at = typeof commit.at === 'number' && Number.isFinite(commit.at) ? commit.at : Date.now();
    const record: GitLastCommit = {
      deckId,
      sha: commit.sha,
      shortSha: typeof commit.shortSha === 'string' && commit.shortSha !== '' ? commit.shortSha : commit.sha.slice(0, 7),
      subject: typeof commit.subject === 'string' ? commit.subject : '',
      at,
    };
    this.state.setGitLastCommit(record);
  }

  /**
   * Runs `fn` after all previously queued operations of `deckId` have settled. A
   * failed operation never breaks the following ones; `fn` itself rejects to its
   * caller. Not re-entrant: do not call queued public methods of this service
   * (`lintRun`, `openDeck`, `buildDeck`, `renderSlide`, `exportRun`, `getManifest`,
   * `themeSet`, `createDeck`) inside `fn`.
   */
  runExclusive<T>(deckId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(deckId) ?? Promise.resolve();
    // T5.1 D12: every plugin write inside the deck queue pauses the slides watcher
    // (own-work counter) and re-snapshots its baseline once the task settles, so
    // atomic writeSlide renames and reconcileIds writes never produce `external:`.
    const result = previous.then(async () => {
      this.versioning.beginOwnWork(deckId);
      try {
        return await fn();
      } finally {
        this.versioning.endOwnWork(deckId);
      }
    });
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(deckId, tail);
    void tail.then(() => {
      if (this.queues.get(deckId) === tail) this.queues.delete(deckId);
    });
    return result;
  }

  /** Records the last operation (`runUiCommand` for every attempt; tools/mutations may call it too). */
  noteOperation(operation: NoteOperationInput): void {
    const record: LastOperation = { op: operation.op, ok: operation.ok === true, at: Date.now() };
    if (typeof operation.deckId === 'string') record.deckId = operation.deckId;
    if (typeof operation.errorCode === 'string') record.errorCode = operation.errorCode;
    this.state.setLastOperation(record);
  }

  /**
   * Closes the engine created by this service; an injected engine is left alone.
   * Idempotent: repeated calls are no-ops, and a later operation lazily creates a
   * fresh engine if needed.
   */
  async close(): Promise<void> {
    // Stop timers/watchers and await in-flight autocommits before tearing the engine down;
    // pending manual timers are cancelled, not flushed (D13). dispose() is idempotent.
    try {
      await this.versioning.dispose();
    } catch {
      // Versioning teardown must never prevent closing the engine.
    }
    const engine = this.engine;
    const owned = this.ownsEngine;
    this.engine = undefined;
    this.ownsEngine = false;
    if (engine !== undefined && owned) await engine.close();
  }
}

export type { NoteOperationInput };
