/**
 * Inline deck for the export tests (T1.6 a2): 3 slides, fragments, notes, a formula
 * and two deck images. Everything lives in the source / mkdtemp — no fixture decks
 * (T1.8) are touched.
 */

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  PresentationError,
  compileDeck,
  getLayout,
  readDeck,
  readDeckTokens,
  validateSlide,
  type CompileOptions,
  type CompiledDeck,
  type LoadedDeck,
} from '@prs/core';

export const DECK_SLUG = 'inline-e2e';
export const DECK_TITLE = 'Inline-дека экспорта';

/** Accent override of the deck: must land in `assets/theme.css` after `layouts.css`. */
export const DECK_TOKENS = `.prs-slide {
  --prs-color-accent: #7c3aed;
  --prs-size-h2: 54px;
}
`;

/** Slide 1 — `title` layout, transition `none`. */
export const TITLE_SOURCE = `---
id: intro
layout: title
title: Экспорт деки
transition: none
---
<h1 data-slot="title" data-id="title">Экспорт деки</h1>
<p data-slot="subtitle" data-id="subtitle">Три слайда, фрагменты и заметки</p>
<p data-slot="meta" data-id="meta">Presentation Studio · 2026</p>
`;

/**
 * `steps` fixture from the layout catalog (ADR-06/SPEC §5; T1.9 п.2): a step is a
 * top-level `<div data-slot="steps" data-id="step-N" data-fragment="N">`, not an
 * `<li>` inside a list. `getLayout('steps').template` is the single source of truth
 * for the markup: three steps → fragments with indices 0, 1, 2 at compile time.
 */
const STEPS_TEMPLATE = getLayout('steps')?.template;
if (STEPS_TEMPLATE === undefined) throw new Error('Каталог раскладок: steps не найден');

/**
 * Slide 2 — `steps` layout in catalog form: three top-level `div`-steps become
 * fragments 0, 1, 2 in order; notes are plain markdown text passed to the notes
 * plugin (`Заметка **второго** слайда`).
 */
export const STEPS_SOURCE = `---
id: steps
layout: steps
title: Как устроен экспорт
transition: fade
notes: |
  Заметка **второго** слайда
---
${STEPS_TEMPLATE}`;

/**
 * Slide 3 — `free` layout: a KaTeX formula, two images (root and nested under
 * `assets/`), a third slide note. The deck also has an unreferenced asset
 * (`unused.svg`) that must not be copied.
 */
export const MEDIA_SOURCE = `---
id: media
layout: free
title: Формула и картинка
transition: zoom
notes: |
  Заметка третьего слайда
---
<p data-id="math" style="position: absolute; left: 96px; top: 96px; margin: 0; font-size: 64px">$E = mc^2$</p>
<p data-id="code" style="position: absolute; left: 96px; top: 212px; margin: 0"><code>const answer = 42;</code></p>
<img data-id="pic" src="../assets/pic.svg" alt="Синий квадрат" width="32" height="32" style="position: absolute; left: 96px; top: 300px; width: 32px; height: 32px">
<img data-id="dot" src="../assets/nested/dot.svg" alt="Красная точка" width="32" height="32" style="position: absolute; left: 160px; top: 300px; width: 32px; height: 32px">
`;

export const SLIDE_SOURCES: readonly string[] = [TITLE_SOURCE, STEPS_SOURCE, MEDIA_SOURCE];

export const PIC_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2563eb"/></svg>\n';
export const DOT_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><circle cx="16" cy="16" r="12" fill="#dc2626"/></svg>\n';
export const UNUSED_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#16a34a"/></svg>\n';

export interface InlineDeckOptions {
  /** Directory name under the temp base (= `deck.slug`); default `inline-e2e`. */
  readonly slug?: string | undefined;
  /** `deck.yaml` `id`; default = `slug` (folder name). For the ASCII-slug fallback test. */
  readonly id?: string | undefined;
  readonly title?: string | undefined;
  /** Default: `SLIDE_SOURCES`. */
  readonly slides?: readonly string[] | undefined;
  /** `theme/tokens.css`; `null` → no file; default `DECK_TOKENS`. */
  readonly tokensCss?: string | null | undefined;
  /** Files under `assets/`; default: `pic.svg`, `nested/dot.svg`, `unused.svg`. */
  readonly assets?: Readonly<Record<string, string>> | undefined;
}

export const DEFAULT_ASSETS: Readonly<Record<string, string>> = {
  'pic.svg': PIC_SVG,
  'nested/dot.svg': DOT_SVG,
  'unused.svg': UNUSED_SVG,
};

export interface TempDeck {
  /** mkdtemp base (remove this to clean up). */
  readonly base: string;
  /** Deck root (`<base>/<slug>`), created. */
  readonly root: string;
  readonly slug: string;
}

/** Creates `<tmp>/<slug>/` with `deck.yaml`, `slides/*.html`, `assets/` and `theme/`. */
export function writeInlineDeck(options: InlineDeckOptions = {}): TempDeck {
  const slug = options.slug ?? DECK_SLUG;
  const base = mkdtempSync(join(tmpdir(), 'prs-export-'));
  const root = join(base, slug);
  mkdirSync(join(root, 'slides'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(
    join(root, 'deck.yaml'),
    `format: 1\nid: ${options.id ?? slug}\ntitle: ${options.title ?? DECK_TITLE}\ntheme: default\n`,
    'utf8',
  );
  const slides = options.slides ?? SLIDE_SOURCES;
  slides.forEach((source, index) => {
    const id = /^id:\s*(\S+)/m.exec(source)?.[1] ?? `slide-${index + 1}`;
    writeFileSync(join(root, 'slides', `${String(index + 1).padStart(2, '0')}-${id}.html`), source, 'utf8');
  });
  const assets = options.assets ?? DEFAULT_ASSETS;
  for (const [rel, text] of Object.entries(assets)) {
    const file = join(root, 'assets', rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, text, 'utf8');
  }
  const tokens = options.tokensCss === undefined ? DECK_TOKENS : options.tokensCss;
  if (tokens !== null) {
    mkdirSync(join(root, 'theme'), { recursive: true });
    writeFileSync(join(root, 'theme', 'tokens.css'), tokens, 'utf8');
  }
  return { base, root, slug };
}

/** `validate` injection for `compileDeck`: throws `PresentationError` on error-severity validation issues. */
export function validateInline(slide: Parameters<typeof validateSlide>[0]): void {
  const issues = validateSlide(slide, slide.layout).filter((issue) => issue.severity === 'error');
  const first = issues[0];
  if (first !== undefined) {
    throw new PresentationError({
      code: first.code,
      message: first.message,
      file: first.file,
      line: first.line,
      column: first.column,
      details: { ...first.metrics },
    });
  }
}

/** `readDeck` + `compileDeck` with the standard validation and the deck tokens from disk. */
export async function compileInline(
  root: string,
  options: CompileOptions = {},
): Promise<{ deck: LoadedDeck; compiled: CompiledDeck }> {
  const deck = readDeck(root);
  const compiled = await compileDeck(deck, {
    validate: validateInline,
    deckTokens: readDeckTokens(root),
    ...options,
  });
  return { deck, compiled };
}

export function assertNoCompileErrors(compiled: CompiledDeck): void {
  if (compiled.errors.length > 0) {
    throw new Error(`compileDeck errors: ${compiled.errors.map((error) => error.toString()).join('; ')}`);
  }
}

/** Reads a file as UTF-8 (for tests that inspect export output). */
export function readText(file: string): string {
  return readFileSync(file, 'utf8');
}
