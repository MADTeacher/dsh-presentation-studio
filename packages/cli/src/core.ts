/**
 * Мост CLI к `@prs/core`.
 *
 * Ядро поставляется исходниками TypeScript (`exports` → `src/index.ts`) и не
 * имеет собранных `.d.ts`; у `@prs/cli` по ADR-07 нет внешних зависимостей и
 * нет объявленной зависимости от `@prs/core` (её наличие запрещено проверкой
 * `direct-deps` для verify). Поэтому ядро загружается динамически по
 * относительному пути (`loader.ts` в `bin.ts` разрешает `.js`→`.ts` внутри
 * исходников ядра), а здесь описан тот узкий контракт, которым пользуется CLI.
 *
 * Часть API (`createDeck`, `buildDeck`, `compileDeck`, `readDeck`, `createEngine`,
 * `validateSlide`, `validateTokensCss`, `buildManifest`, `runRules`, …) уже есть в
 * `main`. API, которые приходят параллельными задачами, подключаются по наличию:
 *
 * - T1.5b: `lintDeck`, `createLintFn`, `validateSlideAsFn`/`createValidateFn`, `allRules`;
 * - T1.6a2: `exportDeck`.
 *
 * Пока их нет, CLI работает через `compileDeck` + `validateSlide` + `runRules`
 * с пустым списком правил: lint показывает ошибки валидации (L006/L012/L015) и
 * ошибки компиляции, а DOM-правила L001–L017 подключаются вместе с T1.5b.
 * `exportDeck` без T1.6a2 недоступен — команда `export` сообщает об этом.
 *
 * Код агрегированной ошибки валидации в `compileDeck` — `E225 VALIDATION_FAILED`
 * (T1.5b; `E221`–`E224` заняты T1.2b: front matter и `data-id`). Пока T1.5b не
 * слита, fallback использует тот же `E225`, чтобы поведение и тесты не менялись
 * после слияния.
 *
 * @module core
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// --- типы контракта ядра, которые использует CLI -------------------------------

export type Severity = 'error' | 'warn';

export interface IssueLike {
  readonly slideId: string;
  readonly elementId?: string | undefined;
  readonly rule: string;
  readonly severity: Severity;
  readonly message: string;
  readonly metrics: Readonly<Record<string, unknown>>;
}

export interface ValidationIssueLike extends IssueLike {
  readonly code: string;
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

export interface ErrorLike extends Error {
  readonly code: string;
  readonly file?: string | undefined;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly details?: Readonly<Record<string, unknown>> | undefined;
}

export interface PresentationErrorInitLike {
  readonly code: string;
  readonly message: string;
  readonly file?: string | undefined;
  readonly line?: number | undefined;
  readonly column?: number | undefined;
  readonly details?: Record<string, unknown> | undefined;
  readonly cause?: unknown;
}

export interface PresentationErrorConstructor {
  new (init: PresentationErrorInitLike): ErrorLike;
}

export interface WarningLike {
  readonly code: string;
  readonly message: string;
  readonly file?: string | undefined;
}

export interface LoadedSlideLike {
  readonly id: string;
  readonly file: string;
  readonly layout: string;
  readonly title: string;
  readonly source: string;
}

export interface LoadedDeckLike {
  readonly id: string;
  readonly slug?: string | undefined;
  readonly title: string;
  readonly theme: string;
  readonly root: string;
  readonly slides: readonly LoadedSlideLike[];
  readonly warnings: readonly WarningLike[];
}

export interface MeasurementsLike {
  readonly canvas: { readonly width: number; readonly height: number };
  readonly elements: readonly unknown[];
  readonly [key: string]: unknown;
}

export interface LintInputLike {
  readonly slide: LoadedSlideLike;
  readonly staticHtml: string;
  readonly measurements: MeasurementsLike | undefined;
  readonly codeLines: Readonly<Record<string, number>>;
  readonly images: readonly unknown[];
  readonly tokens: Readonly<Record<string, string>>;
}

export type LintFnLike = (input: LintInputLike) => readonly IssueLike[] | Promise<readonly IssueLike[]>;
export type ValidateFnLike = (slide: LoadedSlideLike) => unknown | Promise<unknown>;

export interface RuleLike {
  readonly id: string;
  readonly severity: string;
  run(measurements: MeasurementsLike, context: unknown): readonly unknown[];
}

export interface CompiledSlideLike {
  readonly slide: LoadedSlideLike;
  readonly source: string;
  readonly staticHtml: string | undefined;
  readonly revealHtml: string | undefined;
  readonly lint: readonly IssueLike[];
  readonly timingsMs: Readonly<Record<string, number>>;
}

export interface CompiledDeckLike {
  readonly root: string;
  readonly slides: readonly CompiledSlideLike[];
  readonly errors: readonly ErrorLike[];
  readonly timingsMs: Readonly<Record<string, number>>;
}

export interface BuildReportLike {
  readonly ok: boolean;
  readonly timingsMs: Readonly<Record<string, number>>;
}

export interface BuildResultLike {
  readonly deck: LoadedDeckLike;
  readonly compiled: CompiledDeckLike;
  readonly thumbnails: readonly string[];
  readonly written: readonly string[];
  readonly report: BuildReportLike;
}

export interface ScreenshotOptionsLike {
  readonly width?: number | undefined;
}

export interface RenderEngineLike {
  screenshot(html: string, options?: ScreenshotOptionsLike): Promise<Buffer>;
  close(): Promise<void>;
}

export interface CompileOptionsLike {
  readonly engine?: RenderEngineLike | undefined;
  readonly validate?: ValidateFnLike | undefined;
  readonly lint?: LintFnLike | undefined;
  readonly deckTokens?: string | undefined;
  readonly mermaidCacheDir?: string | undefined;
}

export interface BuildOptionsLike extends CompileOptionsLike {
  readonly manifest?: boolean | undefined;
  readonly thumbnails?: boolean | undefined;
}

export interface CreateDeckOptionsLike {
  readonly title: string;
  readonly slug?: string | undefined;
  readonly theme?: string | undefined;
}

export interface CreateDeckResultLike {
  readonly slug: string;
  readonly root: string;
  readonly warnings: readonly string[];
}

export interface LayoutLike {
  readonly constraints: Readonly<Record<string, unknown>>;
}

export interface LintDeckSlideLike {
  readonly id: string;
  readonly file: string;
  readonly layout: string;
  readonly issues: readonly IssueLike[];
}

export interface LintDeckResultLike {
  readonly issues: readonly IssueLike[];
  readonly summary: { readonly errors: number; readonly warnings: number };
  readonly slides: readonly LintDeckSlideLike[];
  readonly errors: readonly ErrorLike[];
}

export interface LintDeckOptionsLike {
  readonly engine?: RenderEngineLike | undefined;
  readonly slide?: string | undefined;
}

export type LintDeckFn = (root: string, options?: LintDeckOptionsLike) => Promise<LintDeckResultLike>;

export type ExportTargetLike = 'html' | 'pdf';

export interface ExportDeckOptionsLike {
  readonly engine?: RenderEngineLike | undefined;
  readonly targets?: readonly ExportTargetLike[] | undefined;
  readonly allowErrors?: boolean | undefined;
  readonly manifest?: unknown;
}

export interface ExportResultLike {
  readonly dir: string;
  readonly htmlPath?: string | undefined;
  readonly pdfPath?: string | undefined;
  readonly pages?: number | undefined;
}

export type ExportDeckFn = (
  deck: LoadedDeckLike,
  compiled: CompiledDeckLike,
  options?: ExportDeckOptionsLike,
) => Promise<ExportResultLike>;

/** Результат `renderThumbnails` (T1.4/T1.6b): `thumbnails/NN.png` деки. */
export interface ThumbnailResultLike {
  /** `thumbnails/NN.png` каждого отрендеренного слайда (относительно корня деки). */
  readonly files: readonly string[];
  /** Подмножество `files`, байты которых изменились и были записаны. */
  readonly written: readonly string[];
  /** Устаревшие `thumbnails/NN.png`, удалённые при рендере. */
  readonly removed: readonly string[];
}

/**
 * `renderThumbnails(engine, compiled)` из `@prs/core` (T1.4): рендерит
 * `thumbnails/NN.png` 320×180 в корне деки — тот же шаг, что `buildDeck` с
 * `thumbnails: true`. `prs export` вызывает его перед `exportDeck`, чтобы
 * переданный `manifest` и скопированные в экспорт `thumbnails/` были свежими.
 */
export type RenderThumbnailsFn = (
  engine: RenderEngineLike,
  compiled: CompiledDeckLike,
  options?: { readonly root?: string | undefined; readonly width?: number | undefined },
) => Promise<ThumbnailResultLike>;

/** Узкий контракт `@prs/core`, которым пользуется CLI. */
export interface CoreApi {
  readonly PresentationError: PresentationErrorConstructor;
  readonly createDeck: (root: string, options: CreateDeckOptionsLike) => Promise<CreateDeckResultLike>;
  readonly readDeck: (root: string) => LoadedDeckLike;
  readonly readDeckTokens: (root: string) => string | undefined;
  readonly buildDeck: (root: string, options?: BuildOptionsLike) => Promise<BuildResultLike>;
  readonly compileDeck: (deck: LoadedDeckLike, options?: CompileOptionsLike) => Promise<CompiledDeckLike>;
  readonly buildManifest: (deck: LoadedDeckLike, compiled: CompiledDeckLike) => unknown;
  readonly renderThumbnails: RenderThumbnailsFn;
  readonly createEngine: () => RenderEngineLike;
  readonly validateSlide: (slide: LoadedSlideLike, layout?: string) => readonly ValidationIssueLike[];
  readonly validateTokensCss: (
    css: string,
    options?: { readonly file?: string | undefined; readonly slideId?: string | undefined },
  ) => readonly ValidationIssueLike[];
  readonly runRules: (
    rules: readonly RuleLike[],
    measurements: MeasurementsLike,
    context: unknown,
    slideId: string,
  ) => IssueLike[];
  readonly sortIssues: (issues: readonly IssueLike[]) => IssueLike[];
  readonly getLayout: (id: string) => LayoutLike | undefined;
}

// --- загрузка ядра ------------------------------------------------------------

const CORE_URL = new URL('../../core/src/index.ts', import.meta.url).href;
const loaded = (await import(/* @vite-ignore */ CORE_URL)) as unknown;
const core = loaded as CoreApi;

export { core };

/** Файл токенов деки (относительно корня) — как в T1.3/T1.5b. */
export const TOKENS_FILE = 'theme/tokens.css';

const optionalExports = loaded as Record<string, unknown>;

function optionalFunction<T>(name: string): T | undefined {
  const value = optionalExports[name];
  return typeof value === 'function' ? (value as T) : undefined;
}

function optionalValue<T>(name: string): T | undefined {
  return optionalExports[name] as T | undefined;
}

/** `true`, если в `@prs/core` уже есть экспорт `name` (для диагностики/тестов). */
export function coreHas(name: string): boolean {
  return optionalExports[name] !== undefined;
}

// --- validate ---------------------------------------------------------------

/**
 * `ValidateFn` для `compileDeck`/`buildDeck`: из T1.5b (`validateSlideAsFn`),
 * иначе — тот же контракт локально: error-issues валидации → `PresentationError`
 * с кодом `E225` (как в T1.5b) и `details: { issues, slideId }`; чистый слайд
 * или только warn → `undefined`. `E225` появится в `ERROR_CODES` вместе с T1.5b.
 */
export function makeValidateFn(): ValidateFnLike {
  const factory =
    optionalFunction<() => ValidateFnLike>('validateSlideAsFn') ?? optionalFunction<() => ValidateFnLike>('createValidateFn');
  if (factory !== undefined) return factory();
  return (slide): void => {
    const issues = core.validateSlide(slide, slide.layout);
    const errors = issues.filter((issue) => issue.severity === 'error');
    const first = errors[0];
    if (first === undefined) return;
    throw new core.PresentationError({
      code: 'E225',
      message: `Слайд «${slide.id}» не прошёл валидацию: ${first.message}`,
      file: first.file,
      line: first.line,
      column: first.column,
      details: { issues: errors, slideId: slide.id },
    });
  };
}

// --- lint -------------------------------------------------------------------

export type LintSource = 'createLintFn' | 'registry' | 'none';

export interface LintAdapter {
  /** `LintFn` для инъекции в компилятор; `undefined` — правил ещё нет (T1.5b не слита). */
  readonly fn: LintFnLike | undefined;
  readonly source: LintSource;
}

/**
 * `LintFn` по реестру `allRules`, если он есть, а `createLintFn` ещё нет (на
 * случай частичного слияния T1.5b). Контекст — расширенный, как у T1.5b
 * (`slide`, `html`, `codeLines`, `images`, `validation`): правила читают его поля.
 */
function registryLintFn(rules: readonly RuleLike[]): LintFnLike {
  return (input: LintInputLike): IssueLike[] => {
    const measurements = input.measurements;
    if (measurements === undefined) return [];
    const layout = input.slide.layout;
    const def = core.getLayout(layout);
    const validation = core.validateSlide(input.slide, layout);
    const context = {
      layout,
      constraints: def?.constraints ?? {},
      tokens: input.tokens,
      slide: input.slide,
      html: input.staticHtml,
      codeLines: input.codeLines,
      images: input.images,
      validation,
    };
    return core.runRules(rules, measurements, context, input.slide.id);
  };
}

/**
 * Подключение правил lint: `createLintFn()` из T1.5b (основной путь),
 * иначе реестр `allRules`, иначе правил нет — `{ fn: undefined, source: 'none' }`.
 */
export function createLintAdapter(): LintAdapter {
  const factory = optionalFunction<() => LintFnLike>('createLintFn');
  if (factory !== undefined) return { fn: factory(), source: 'createLintFn' };
  const rules = optionalValue<readonly RuleLike[]>('allRules');
  if (Array.isArray(rules) && rules.length > 0) return { fn: registryLintFn(rules), source: 'registry' };
  return { fn: undefined, source: 'none' };
}

// --- deck-level L015 ---------------------------------------------------------

/** Сырой `theme/tokens.css` деки (BOM снят) либо `undefined`, если файла нет. */
export function readDeckTokensRaw(root: string): string | undefined {
  const file = join(root, TOKENS_FILE);
  if (!existsSync(file)) return undefined;
  return readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

/** Валидация `theme/tokens.css` на уровне деки (L015): `ValidationIssue[]` с позициями. */
export function themeValidationIssues(root: string): ValidationIssueLike[] {
  const css = readDeckTokensRaw(root);
  if (css === undefined) return [];
  return [...core.validateTokensCss(css, { file: TOKENS_FILE, slideId: TOKENS_FILE })];
}

/** `Issue` без полей позиции (как в SPEC §7) из `ValidationIssue`. */
export function toIssue(issue: IssueLike): IssueLike {
  const out: { -readonly [K in keyof IssueLike]: IssueLike[K] } = {
    slideId: issue.slideId,
    rule: issue.rule,
    severity: issue.severity,
    message: issue.message,
    metrics: { ...issue.metrics },
  };
  if (issue.elementId !== undefined) out.elementId = issue.elementId;
  return out;
}

/** L015 как `Issue[]` в порядке `runRules` (для lint-таблицы и `--json`). */
export function lintThemeIssues(root: string): IssueLike[] {
  return core.sortIssues(themeValidationIssues(root).map(toIssue));
}

// --- lintDeck (T1.5b) ---------------------------------------------------------

/** `lintDeck` из T1.5b либо `undefined`, пока она не слита в `main`. */
export function getLintDeck(): LintDeckFn | undefined {
  return optionalFunction<LintDeckFn>('lintDeck');
}

// --- exportDeck (T1.6a2) ------------------------------------------------------

/** `exportDeck` из T1.6a2 либо `undefined`, пока она не слита в `main`. */
export function getExportDeck(): ExportDeckFn | undefined {
  return optionalFunction<ExportDeckFn>('exportDeck');
}

/** `renderThumbnails` из T1.4 либо `undefined`, если экспорт ещё не умеет миниатюры. */
export function getRenderThumbnails(): RenderThumbnailsFn | undefined {
  return optionalFunction<RenderThumbnailsFn>('renderThumbnails');
}

// --- ошибки -------------------------------------------------------------------

/** `PresentationError` из `@prs/core` (в т. ч. если класс пришёл из другого экземпляра модуля). */
export function isPresentationError(error: unknown): error is ErrorLike {
  if (error instanceof core.PresentationError) return true;
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { name?: unknown; code?: unknown; message?: unknown };
  return candidate.name === 'PresentationError' && typeof candidate.code === 'string' && typeof candidate.message === 'string';
}
