/**
 * Scaffolds (T1.2): `scaffoldSlide(layoutId, { title?, id? })` builds a slide
 * source from a catalog template (front matter + template with `data-id`s
 * already in place), `createDeck(root, { title, slug?, theme? })` creates a new
 * deck directory (SPEC §2): `deck.yaml`, `.gitattributes`, `.gitignore`,
 * `assets/`, `slides/01-title.html`, `slides/02-summary.html`, `theme/`, and a
 * git repository with the initial commit `deck: created`.
 *
 * Git is invoked through the shared `runGit` runner of `./git.ts`
 * (`node:child_process.execFile('git', …)` — no shell, D1). A missing git
 * executable is a **warning** (the deck files are still created), any other git
 * failure is `E206`.
 *
 * @module scaffold
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { writeDeckYaml } from './deck-yaml.js';
import { PresentationError, wrapIoError } from './errors.js';
import { DECK_GITATTRIBUTES, DECK_GITIGNORE, runGit } from './git.js';
import type { GitRunResult } from './git.js';
import { LAYOUT_IDS, getLayout, type LayoutDef } from './layouts/index.js';
import { parseSlide, type ParsedElement } from './parser.js';
import { normalizeLineEndings, toPosix, writeSlide } from './slides.js';
import { DEFAULT_THEME } from './tokens.js';
import { yamlScalar } from './yaml.js';

export interface ScaffoldSlideOptions {
  /** Slide title: written to front matter and substituted into the template's `title` slot. */
  readonly title?: string | undefined;
  /** Slide id (`^[a-z0-9]+(-[a-z0-9]+)*$`); derived from a Latin title, otherwise the layout id. */
  readonly id?: string | undefined;
}

export interface CreateDeckOptions {
  readonly title: string;
  /** Deck slug / id / directory name; derived from the title only when the title is Latin. */
  readonly slug?: string | undefined;
  /** Theme bundle id; v1 ships only `default`. */
  readonly theme?: string | undefined;
  /** Git executable (default `git`); tests pass a missing binary to check the warning path. */
  readonly gitExecutable?: string | undefined;
}

export interface GitOutcome {
  readonly initialized: boolean;
  readonly committed: boolean;
}

export interface CreateDeckResult {
  readonly deckId: string;
  readonly slug: string;
  /** Absolute path of the created deck directory (`<root>/<slug>`). */
  readonly root: string;
  readonly title: string;
  readonly theme: string;
  /** Files written, relative to the deck root (POSIX). */
  readonly files: readonly string[];
  /** Directories created (some are empty until content is added), relative to the deck root. */
  readonly directories: readonly string[];
  /** Non-fatal problems, e.g. git missing. */
  readonly warnings: readonly string[];
  readonly git: GitOutcome;
}

const SLIDE_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SLUG_RE = SLIDE_ID_RE;
const MAX_ID_LENGTH = 64;

/** Human-readable detail of a failed `runGit` result (stderr, timeout or exit code). */
function gitFailureText(result: GitRunResult): string {
  if (result.stderr.trim() !== '') return result.stderr.trim();
  if (result.timedOut === true) return 'команда git превысила таймаут';
  return `git завершился с кодом ${String(result.exitCode ?? 'null')}`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Latin-only slug; non-ASCII runs become separators (no transliteration). */
function slugifyAscii(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function truncateSlug(slug: string): string {
  return slug.slice(0, MAX_ID_LENGTH).replace(/-+$/g, '');
}

function hasNonLatinLetter(text: string): boolean {
  for (const ch of text) {
    if (/\p{L}/u.test(ch) && !/[A-Za-z]/.test(ch)) return true;
  }
  return false;
}

function invalidSlideId(id: string, what = 'id'): PresentationError {
  return new PresentationError({
    code: 'E202',
    message: `недопустимый ${what} слайда «${id}»: ожидается ^[a-z0-9]+(-[a-z0-9]+)*$ (латиница, цифры, одиночные дефисы; ≤ ${MAX_ID_LENGTH} символов), например «binary-search»`,
    details: { id },
  });
}

function normalizeSlideTitle(title: string | undefined): string | undefined {
  if (title === undefined) return undefined;
  if (typeof title !== 'string') {
    throw new PresentationError({ code: 'E202', message: `title должен быть строкой (получено ${typeof title})` });
  }
  const trimmed = title.trim();
  if (trimmed === '') return undefined;
  if (/[\r\n]/.test(trimmed)) {
    throw new PresentationError({ code: 'E202', message: 'title слайда должен быть строкой в одну строку (ADR-01 §2)' });
  }
  return trimmed;
}

/**
 * Builds a slide source from the layout template: front matter
 * (`id`, `layout`, `title`) + the template body. `title` also replaces the
 * content of the template's `title` slot (or of the top-level heading with
 * `data-id="title"` in `free`; `quote` has no title slot). When no title is
 * given, the layout name becomes the front-matter title and the template
 * placeholders stay untouched.
 */
export function scaffoldSlide(layoutId: string, options: ScaffoldSlideOptions = {}): string {
  const layout: LayoutDef | undefined = getLayout(layoutId);
  if (!layout) {
    throw new PresentationError({
      code: 'E200',
      message: `неизвестная раскладка «${layoutId}»; доступны: ${LAYOUT_IDS.join(', ')}`,
      details: { layout: layoutId, available: [...LAYOUT_IDS] },
    });
  }
  const title = normalizeSlideTitle(options.title);

  let slideId: string;
  if (options.id !== undefined) {
    if (typeof options.id !== 'string' || options.id.trim() === '') {
      throw new PresentationError({ code: 'E202', message: 'id слайда не может быть пустым: укажите ^[a-z0-9]+(-[a-z0-9]+)*$ или не передавайте id' });
    }
    slideId = options.id.trim();
    if (slideId.length > MAX_ID_LENGTH || !SLIDE_ID_RE.test(slideId)) throw invalidSlideId(slideId);
  } else if (title !== undefined) {
    const derived = truncateSlug(slugifyAscii(title));
    slideId = derived !== '' ? derived : layout.id;
  } else {
    slideId = layout.id;
  }

  const template = layout.template;
  let body = template;
  if (title !== undefined) {
    // `template` is a fragment, so offsets from parseSlide are offsets in `template`.
    const parsedTemplate = parseSlide(template, { file: `layouts/${layout.id}.yaml#template` });
    const top: ParsedElement[] = [];
    for (const node of parsedTemplate.nodes) if (node.type === 'element') top.push(node);
    const target =
      top.find((el) => el.slot === 'title') ??
      top.find((el) => el.id === 'title' && (el.tag === 'h1' || el.tag === 'h2' || el.tag === 'h3' || el.tag === 'h4'));
    if (target && target.endTag) {
      body = template.slice(0, target.startTag.end) + escapeHtml(title) + template.slice(target.endTag.start);
    }
  }

  const frontMatterTitle = title ?? layout.name;
  // `id`/`layout` go through `yamlScalar` too (T1.2b): derived ids such as
  // `null`, `true`, `2026`, `1e3`, `0` must stay strings in YAML.
  const frontMatter = [
    '---',
    `id: ${yamlScalar(slideId)}`,
    `layout: ${yamlScalar(layout.id)}`,
    `title: ${yamlScalar(frontMatterTitle)}`,
    '---',
    '',
  ].join('\n');
  return normalizeLineEndings(frontMatter + body);
}

/**
 * Creates a new deck at `<root>/<slug>/` (SPEC §2): `deck.yaml`
 * (`format: 1`, `id`, `title`, `theme`, `aspect: 16:9`), `.gitattributes`
 * (`* text=auto eol=lf`), `.gitignore` (`build/`, `deck.json`, `*.tmp`; Q1),
 * empty `assets/` and
 * `theme/`, `slides/01-title.html` (layout `title`) and
 * `slides/02-summary.html` (layout `summary`), then `git init` + initial
 * commit `deck: created`. Missing git → warning in `result.warnings`.
 *
 * Throws: E200 unknown layout (never for the two built-in slides), E202 bad
 * title/theme, E203 slug required (non-Latin title without `slug`), E204
 * invalid slug, E205 target exists, E206 git failed (git present but errored).
 */
export async function createDeck(root: string, options: CreateDeckOptions): Promise<CreateDeckResult> {
  const rawTitle: unknown = options?.title;
  if (typeof rawTitle !== 'string' || rawTitle.trim() === '') {
    throw new PresentationError({
      code: 'E202',
      message: 'title деки обязателен: передайте непустую строку, например createDeck(root, { title: "Binary Search" })',
    });
  }
  const title = rawTitle.trim();
  if (/[\r\n]/.test(title)) {
    throw new PresentationError({ code: 'E202', message: 'title деки должен быть строкой в одну строку: он попадает в title слайда 01-title' });
  }
  const theme = options.theme ?? DEFAULT_THEME;
  if (theme !== DEFAULT_THEME) {
    throw new PresentationError({
      code: 'E202',
      message: `тема «${theme}» недоступна: в v1 поставляется только бандл «${DEFAULT_THEME}» (ADR-06 §5)`,
      details: { theme, available: [DEFAULT_THEME] },
    });
  }

  let slug: string;
  if (options.slug !== undefined) {
    if (typeof options.slug !== 'string' || options.slug.trim() === '') {
      throw new PresentationError({
        code: 'E204',
        message: 'slug не может быть пустым: ожидается ^[a-z0-9]+(-[a-z0-9]+)*$, например «binary-search»',
      });
    }
    slug = options.slug.trim();
    if (slug.length > MAX_ID_LENGTH || !SLUG_RE.test(slug)) {
      throw new PresentationError({
        code: 'E204',
        message: `недопустимый slug «${options.slug}»: ожидается ^[a-z0-9]+(-[a-z0-9]+)*$ (латиница, цифры, одиночные дефисы; ≤ ${MAX_ID_LENGTH} символов), например «binary-search»`,
        details: { slug: options.slug },
      });
    }
  } else {
    // E203 — no transliteration: suggest a slug from the Latin words of the
    // title when there are any, otherwise the neutral example `my-deck`.
    const latinSlug = truncateSlug(slugifyAscii(title));
    const hint = latinSlug !== '' ? latinSlug : 'my-deck';
    if (hasNonLatinLetter(title)) {
      throw new PresentationError({
        code: 'E203',
        message: `не удалось получить slug из названия «${title}»: транслитерация не выполняется; укажите slug явно, например { title: "${title}", slug: "${hint}" } (латиница, цифры и дефисы)`,
        details: { title },
      });
    }
    const derived = truncateSlug(slugifyAscii(title));
    if (derived === '') {
      throw new PresentationError({
        code: 'E203',
        message: `не удалось получить slug из названия «${title}»: укажите slug явно, например { title: "${title}", slug: "${hint}" } (латиница, цифры и дефисы)`,
        details: { title },
      });
    }
    slug = derived;
  }

  const deckDir = join(resolve(root), slug);
  if (existsSync(deckDir)) {
    throw new PresentationError({
      code: 'E205',
      file: toPosix(deckDir),
      message: `каталог деки уже существует: ${deckDir}; выберите другой slug или удалите/переименуйте существующий каталог`,
      details: { root: deckDir, slug },
    });
  }

  // Build both slide sources before touching the disk: a bad argument must not leave a half-created deck.
  const titleSource = scaffoldSlide('title', { title, id: 'title' });
  const summarySource = scaffoldSlide('summary', { title: 'Итоги', id: 'summary' });

  try {
    mkdirSync(deckDir, { recursive: true });
  } catch (error) {
    wrapIoError(deckDir, error);
  }

  const files = ['deck.yaml', '.gitattributes', '.gitignore', 'slides/01-title.html', 'slides/02-summary.html'];
  const directories = ['assets', 'slides', 'theme'];
  try {
    writeDeckYaml(deckDir, { format: 1, id: slug, title, theme, aspect: '16:9' });
    writeFileSync(join(deckDir, '.gitattributes'), DECK_GITATTRIBUTES, 'utf8');
    writeFileSync(join(deckDir, '.gitignore'), DECK_GITIGNORE, 'utf8');
    mkdirSync(join(deckDir, 'assets'), { recursive: true });
    mkdirSync(join(deckDir, 'theme'), { recursive: true });
    mkdirSync(join(deckDir, 'slides'), { recursive: true });
    writeSlide(join(deckDir, 'slides', '01-title.html'), titleSource);
    writeSlide(join(deckDir, 'slides', '02-summary.html'), summarySource);
  } catch (error) {
    wrapIoError(deckDir, error);
  }

  const git: { initialized: boolean; committed: boolean } = { initialized: false, committed: false };
  const warnings: string[] = [];
  const gitBin = options.gitExecutable ?? 'git';
  const gitOptions = { gitExecutable: gitBin };
  const init = await runGit(deckDir, ['init', '-q'], gitOptions);
  let failure: { stage: string; detail: string } | undefined;
  if (!init.ok) {
    failure = { stage: 'init', detail: gitFailureText(init) };
  } else {
    git.initialized = true;
    const add = await runGit(deckDir, ['add', '--', '.gitattributes', '.gitignore', 'deck.yaml', 'slides'], gitOptions);
    if (!add.ok) {
      failure = { stage: 'add', detail: gitFailureText(add) };
    } else {
      // Explicit identity only for the initial commit: decks are created on machines without git user.name/email.
      const commit = await runGit(
        deckDir,
        [
          '-c',
          'user.name=Presentation Studio',
          '-c',
          'user.email=prs@localhost',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '--no-verify',
          '-q',
          '-m',
          'deck: created',
        ],
        gitOptions,
      );
      if (commit.ok) git.committed = true;
      else failure = { stage: 'commit', detail: gitFailureText(commit) };
    }
  }
  if (failure !== undefined) {
    if (failure.stage === 'init' && !git.initialized && init.unavailable) {
      warnings.push(
        `git не найден (${gitBin}): дека создана без git-репозитория; установите git и выполните «git init» и первый коммит в каталоге деки вручную`,
      );
    } else {
      throw new PresentationError({
        code: 'E206',
        file: toPosix(deckDir),
        message: `не удалось создать git-репозиторий деки: ${failure.stage}: ${failure.detail}`,
        details: { git: gitBin, initialized: git.initialized, committed: git.committed },
      });
    }
  }

  return {
    deckId: slug,
    slug,
    root: deckDir,
    title,
    theme,
    files,
    directories,
    warnings,
    git,
  };
}
