/**
 * Deck compilation (SPEC §6): for every slide — `validate` → `reconcileIds` → content
 * transform → `renderStatic` → measure → `lint` → `renderRevealSection`. Deterministic:
 * the same sources + theme give byte-identical static/reveal HTML; Mermaid SVGs come
 * from `build/mermaid/<sha256>.svg` and are identical between runs.
 *
 * `validate` and `lint` are injected (T1.2 / T1.5b); the compiler itself does not
 * know their rules. Errors of a slide are collected in `CompiledDeck.errors`
 * (one per slide) — the other slides are still compiled.
 *
 * @module compile
 */

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import type { RenderEngine } from './engine/index.js';
import { PresentationError } from './errors.js';
import { slideFromParsed, type LoadedDeck, type LoadedSlide } from './deck.js';
import type { ParsedElement } from './parser.js';
import { parseSlide } from './parser.js';
import { reconcileIds, type ReconcileAssignment } from './reconcile.js';
import {
  ASSETS_DIR,
  measureImages,
  mermaidPackageVersion,
  renderMermaid,
  resolveImageFile,
  transformSlide,
  type ImageInfo,
  type ImageSize,
  type MermaidJob,
  type ThemeTokens,
} from './content.js';
import type { Issue } from './lint/types.js';
import type { Measurements } from './lint/measure.js';
import { renderRevealSection, renderStatic, type RenderOptions } from './render/index.js';
import { loadDefaultTokensCss, resolveTokens } from './theme.js';
import { assetPathFromSrc, validateTokensCss } from './validate.js';

/** Injected validation (T1.2): throws `PresentationError` with a position. */
export type ValidateFn = (slide: LoadedSlide) => unknown | Promise<unknown>;

export interface LintInput {
  readonly slide: LoadedSlide;
  readonly staticHtml: string;
  readonly measurements: Measurements | undefined;
  /** Lines of code per element id (L011). */
  readonly codeLines: Readonly<Record<string, number>>;
  readonly images: readonly ImageInfo[];
  readonly tokens: ThemeTokens;
}

/** Injected lint (T1.5b): returns issues of the slide (already sorted). */
export type LintFn = (input: LintInput) => Issue[] | Promise<Issue[]>;

export interface CompileOptions extends RenderOptions {
  /** Render engine: Mermaid, image sizes, measurements. Without it Mermaid is cache-only. */
  readonly engine?: RenderEngine | undefined;
  readonly validate?: ValidateFn | undefined;
  readonly lint?: LintFn | undefined;
  /** Measure the static render in Chromium (default `true` when `engine` is given). */
  readonly measure?: boolean | undefined;
  /** `build/mermaid/`; absent → no SVG cache. */
  readonly mermaidCacheDir?: string | undefined;
  /**
   * When set, compile also renders the static HTML for the delivered build
   * (`build/slides/*.static.html`) with self-contained relative URLs
   * (`assetsBaseUrl: '../assets'`, `fontsBaseUrl: '../assets/fonts'`) into
   * `CompiledSlide.buildHtml`. `staticHtml` stays engine-resolvable (`file://`)
   * for measurements, thumbnails and PDF (B3/M4).
   */
  readonly buildRender?: { readonly assetsBaseUrl: string; readonly fontsBaseUrl: string } | undefined;
}

export interface CompiledSlide {
  readonly slide: LoadedSlide;
  /** Slide source after `reconcileIds` (what should be written back when `changed`). */
  readonly source: string;
  readonly changed: boolean;
  readonly assigned: readonly ReconcileAssignment[];
  readonly staticHtml: string | undefined;
  /**
   * Static HTML for `build/slides/*.static.html`: relative image/font URLs
   * (no `file://`, no absolute paths), present only when `CompileOptions.buildRender`
   * was given. Engine consumers (`staticHtml`) keep absolute `file://` URLs.
   */
  readonly buildHtml?: string | undefined;
  readonly revealHtml: string | undefined;
  readonly measurements: Measurements | undefined;
  readonly lint: Issue[];
  readonly codeLines: Readonly<Record<string, number>>;
  readonly images: readonly ImageInfo[];
  readonly fragments: number;
  readonly timingsMs: Record<string, number>;
}

export interface CompiledDeck {
  /** Absolute deck root the slides were read from (thumbnails are written under it). */
  readonly root: string;
  readonly slides: CompiledSlide[];
  /**
   * All slide files of the deck in order, including slides that failed to compile
   * (they are absent from `slides`). T1.11 m6: thumbnail cleanup keys its stale set
   * by these numbers, so a slide with a compile error keeps its previous thumbnail.
   */
  readonly allSlides: readonly { readonly file: string; readonly index: number }[];
  /** One error per failed slide; the slide has no `staticHtml`/`revealHtml`. */
  readonly errors: PresentationError[];
  readonly tokens: ThemeTokens;
  /**
   * Effective `theme/tokens.css` override of the deck as validated by this compile
   * (T1.10 B2): the raw CSS when it is valid and non-empty, `undefined` when the deck
   * has no override or when it is invalid (`E219` in `errors` → bundle defaults are
   * used, the invalid override is never applied). Export (`theme.css`, PDF) must use
   * this value instead of re-reading `theme/tokens.css` from disk.
   */
  readonly deckTokensCss: string | undefined;
  readonly mermaid: {
    /** Diagrams rendered successfully (cache misses that produced SVG). */
    readonly rendered: number;
    readonly cached: number;
    /** Diagrams that failed (`errors` has an `E600` for each). */
    readonly failed: number;
    readonly version: string;
  };
  readonly timingsMs: Record<string, number>;
}

interface PreparedSlide {
  readonly slide: LoadedSlide;
  readonly changed: boolean;
  readonly assigned: readonly ReconcileAssignment[];
  readonly parsed: ReturnType<typeof parseSlide>;
}

function now(): number {
  return performance.now();
}

function diagramsOf(parsed: ReturnType<typeof parseSlide>): { el: ParsedElement; diagram: string }[] {
  const out: { el: ParsedElement; diagram: string }[] = [];
  for (const el of parsed.allElements) {
    if (el.tag !== 'pre' || el.kind !== 'diagram') continue;
    const text: string[] = [];
    const walk = (node: ParsedElement): void => {
      for (const child of node.children) {
        if (child.type === 'text') text.push(child.value);
        else if (child.type === 'element') walk(child);
      }
    };
    walk(el);
    out.push({ el, diagram: text.join('') });
  }
  return out;
}

function imageFiles(parsed: ReturnType<typeof parseSlide>, deckRoot: string): string[] {
  const files = new Set<string>();
  for (const el of parsed.allElements) {
    if (el.tag !== 'img') continue;
    const src = el.attributes.src?.value ?? '';
    if (src === '' || /^data:/i.test(src)) continue;
    // Not an asset path → `transformSlide` reports E601 with the src position;
    // do not let the deck-wide image batch fail without a position first.
    if (assetPathFromSrc(src) === null) continue;
    files.add(resolveImageFile(deckRoot, src));
  }
  return [...files];
}

export async function compileDeck(deck: LoadedDeck, options: CompileOptions = {}): Promise<CompiledDeck> {
  const t0 = now();
  const errors: PresentationError[] = [];
  const bundleCss = options.tokens ?? loadDefaultTokensCss();
  const deckTokens = options.deckTokens;
  // L015 (M2, T1.9 п.1): `theme/tokens.css` is validated by the single T1.2 parser
  // before anything is compiled. An invalid file is a deck-level `E219` error
  // (one per deck, added to `errors` once); the slides are STILL compiled, with the
  // bundle's default tokens (fallback), so lint / thumbnails / export show every
  // problem at once. `buildDeck.report.ok` stays `false` because `errors` is non-empty.
  let tokens: ThemeTokens;
  // `false` when deck tokens are invalid: the fallback bundle tokens are used for the
  // whole compile, and the invalid `deckTokens` CSS is not passed to the renderers.
  let tokensValid = true;
  // T1.10 B2: effective override for export (validated deck tokens only).
  let effectiveDeckTokensCss: string | undefined;
  if (deckTokens !== undefined && deckTokens.trim() !== '') {
    const issues = validateTokensCss(deckTokens);
    const first = issues[0];
    if (first !== undefined) {
      errors.push(
        new PresentationError({
          code: 'E219',
          file: first.file,
          line: first.line,
          column: first.column,
          message: first.message,
          details: { issues },
        }),
      );
      // Fallback: bundle defaults, the invalid deck overrides are never applied.
      tokens = resolveTokens(bundleCss);
      tokensValid = false;
    } else {
      tokens = resolveTokens(bundleCss, deckTokens);
      effectiveDeckTokensCss = deckTokens;
    }
  } else {
    tokens = resolveTokens(bundleCss);
  }
  const prepared: PreparedSlide[] = [];

  // 1. validate → reconcileIds (re-parse the patched source so ranges are valid).
  for (const slide of deck.slides) {
    try {
      if (options.validate) await options.validate(slide);
      const result = reconcileIds(slide.parsed);
      const parsed = result.changed ? parseSlide(result.source, { file: slide.file }) : slide.parsed;
      const next = result.changed ? slideFromParsed(parsed, { index: slide.index, file: slide.file }) : slide;
      prepared.push({ slide: next, changed: result.changed, assigned: result.assigned, parsed });
    } catch (error) {
      errors.push(toPresentationError(error, slide));
    }
  }

  // 2. Deck-wide Mermaid render (one page, cache first).
  const jobs: MermaidJob[] = [];
  for (const item of prepared) {
    for (const { el, diagram } of diagramsOf(item.parsed)) {
      jobs.push({ file: item.slide.file, source: item.slide.source, element: el, diagram });
    }
  }
  let mermaidSvg = new Map<ParsedElement, string>();
  let rendered = 0;
  let cached = 0;
  let failed = 0;
  const failedFiles = new Set<string>();
  if (jobs.length > 0) {
    try {
      const result = await renderMermaid(jobs, { ...(options.engine ? { engine: options.engine } : {}), tokens, ...(options.mermaidCacheDir ? { cacheDir: options.mermaidCacheDir } : {}) });
      mermaidSvg = result.svg;
      rendered = result.rendered;
      cached = result.cached;
      failed = result.failed;
      for (const error of result.errors) {
        errors.push(error);
        if (error.file) failedFiles.add(error.file);
      }
    } catch (error) {
      // Deck-wide Mermaid failure (engine/cache I/O, no engine): there is no
      // offending slide, so the error must not borrow the first slide's file (m11).
      errors.push(error instanceof PresentationError ? error : toPresentationError(error, undefined));
      failed = jobs.length;
      for (const job of jobs) failedFiles.add(job.file);
    }
  }

  // B3/m12: natural sizes of every image of the deck in ONE engine page (not one
  // page per slide). The map is keyed by the file URL of the asset.
  const imageSizes = new Map<string, ImageSize>();
  if (options.engine) {
    const files = new Set<string>();
    for (const item of prepared) for (const file of imageFiles(item.parsed, deck.root)) files.add(file);
    if (files.size > 0) {
      try {
        for (const [fileUrl, size] of await measureImages(options.engine, [...files])) imageSizes.set(fileUrl, size);
      } catch (error) {
        errors.push(toPresentationError(error, undefined));
      }
    }
  }
  // Engine static HTML resolves images through absolute `file://` URLs (the
  // engine opens pages from a temp directory); the delivered build HTML uses
  // `buildRender` relative URLs (no `file://`, no absolute paths — M4).
  // Render options with the effective tokens: invalid deck tokens are not applied
  // to the static/reveal CSS either (only the bundle defaults are rendered).
  const effectiveOptions: CompileOptions = tokensValid ? options : { ...options, deckTokens: undefined };
  const engineRenderOptions: RenderOptions = {
    ...effectiveOptions,
    assetsBaseUrl: options.assetsBaseUrl ?? pathToFileURL(resolve(deck.root, ASSETS_DIR)).href,
  };

  const compiled: CompiledSlide[] = [];
  for (const item of prepared) {
    const tSlide = now();
    const { slide } = item;
    // A slide with a broken diagram gets no render: its E600 is already in `errors`.
    if (failedFiles.has(slide.file)) continue;
    try {
      const content = await transformSlide({
        parsed: item.parsed,
        layout: slide.layout,
        tokens,
        svg: mermaidSvg,
        imageSizes,
        deckRoot: deck.root,
      });
      const tContent = now();
      const staticHtml = renderStatic(slide, content.body, engineRenderOptions);
      const buildHtml = options.buildRender
        ? renderStatic(slide, content.body, {
            ...effectiveOptions,
            assetsBaseUrl: options.buildRender.assetsBaseUrl,
            fontsBaseUrl: options.buildRender.fontsBaseUrl,
          })
        : undefined;
      const tStatic = now();
      let measurements: Measurements | undefined;
      if (options.engine && options.measure !== false) {
        measurements = await options.engine.withPage(staticHtml, async (measure) => measure());
      }
      const tMeasure = now();
      let lint: Issue[] = [];
      if (options.lint) lint = await options.lint({ slide, staticHtml, measurements, codeLines: content.codeLines, images: content.images, tokens });
      const tLint = now();
      // Effective transition (T1.9 п.4, SPEC §2.1): the slide's own value or the
      // deck default from `deck.yaml`; without either the attribute is omitted.
      const revealHtml = renderRevealSection(slide, content.body, { ...effectiveOptions, deckTransition: deck.transition });
      compiled.push({
        slide,
        source: item.slide.source,
        changed: item.changed,
        assigned: item.assigned,
        staticHtml,
        ...(buildHtml !== undefined ? { buildHtml } : {}),
        revealHtml,
        measurements,
        lint,
        codeLines: content.codeLines,
        images: content.images,
        fragments: content.fragments,
        timingsMs: {
          content: Math.round(tContent - tSlide),
          static: Math.round(tStatic - tContent),
          measure: Math.round(tMeasure - tStatic),
          lint: Math.round(tLint - tMeasure),
          reveal: Math.round(now() - tLint),
        },
      });
    } catch (error) {
      errors.push(toPresentationError(error, slide));
    }
  }

  return {
    root: deck.root,
    slides: compiled,
    allSlides: deck.slides.map((slide) => ({ file: slide.file, index: slide.index })),
    errors,
    tokens,
    deckTokensCss: effectiveDeckTokensCss,
    mermaid: { rendered, cached, failed, version: mermaidPackageVersion() },
    timingsMs: { total: Math.round(now() - t0) },
  };
}

function toPresentationError(error: unknown, slide: LoadedSlide | undefined): PresentationError {
  if (error instanceof PresentationError) return error;
  return new PresentationError({
    code: 'E101',
    ...(slide !== undefined ? { file: slide.file } : {}),
    message:
      slide !== undefined
        ? `Компиляция слайда «${slide.id}»: ${error instanceof Error ? error.message : String(error)}`
        : `Компиляция деки: ${error instanceof Error ? error.message : String(error)}`,
    cause: error,
  });
}
