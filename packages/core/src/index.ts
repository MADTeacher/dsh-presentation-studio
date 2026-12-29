export const PACKAGE_NAME = '@prs/core';

export {
  ENGINE_ERROR,
  ERROR_CODES,
  WARNING_CODES,
  PresentationError,
  lineStarts,
  locationAt,
  locationOfRange,
  offsetToLineColumn,
  wrapIoError,
} from './errors.js';
export type {
  ErrorCode,
  ErrorLocation,
  PreciseLocation,
  PresentationErrorInit,
  PresentationErrorJson,
  PresentationWarning,
  WarningCode,
} from './errors.js';

export type {
  Box,
  Deck,
  DeckYaml,
  Element,
  ElementKind,
  ElementMeta,
  IssueSummary,
  Slide,
  SlideMeta,
  SourceRange,
} from './model.js';
export { DATA_ID_PATTERN, ID_CODES } from './model.js';

export { JSON_SCHEMA, YAML_RESERVED, parseYaml, parseYamlMap, yamlScalar } from './yaml.js';
export type { YamlKeyInfo, YamlParseOptions, YamlParseResult } from './yaml.js';

export { splitFrontMatter } from './frontmatter.js';
export type { FrontMatterOptions, FrontMatterSplit } from './frontmatter.js';

export { SLIDE_FRONT_MATTER_KEYS, classifyKind, parseSlide } from './parser.js';
export type {
  ParseSlideOptions,
  ParsedAttribute,
  ParsedElement,
  ParsedFrontMatterField,
  ParsedNode,
  ParsedSlide,
  ParsedStyle,
  ParsedText,
} from './parser.js';

export { collectIds, reconcileIds } from './reconcile.js';
export type { ReconcileAssignment, ReconcileResult } from './reconcile.js';

export { isDomPathId, resolveDomPathId } from './dom-path.js';

export {
  applyOps,
  applyPatches,
  SLIDE_PATCH_OPS_SCHEMA,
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
} from './patch/index.js';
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
} from './patch/index.js';

export {
  SLIDES_DIR,
  SLIDE_FILE_RE,
  deckPath,
  listSlideFiles,
  normalizeLineEndings,
  readSlide,
  readText,
  relativeToDeck,
  slideFileName,
  toPosix,
  writeSlide,
} from './slides.js';
export type { ListSlidesResult, ReadTextResult, SlideFile, SlideIoOptions } from './slides.js';

export { DECK_FILE, DECK_TRANSITIONS, DECK_YAML_KEYS, SUPPORTED_FORMAT, readDeckYaml, writeDeckYaml } from './deck-yaml.js';
export type { ReadDeckYamlOptions } from './deck-yaml.js';

export { elementText, readDeck, slideFromParsed, toDeck } from './deck.js';
export type { LoadedDeck, LoadedSlide } from './deck.js';

export {
  CANVAS_WIDTH,
  CANVAS_HEIGHT,
  DEFAULT_TIMEOUT_MS,
  countPdfPages,
  createEngine,
  type ChromiumLike,
  type EngineOptions,
  type RenderEngine,
  type ScreenshotOptions,
} from './engine/index.js';

export {
  DOM_RULE_IDS,
  MEASURE_SCRIPT,
  RULE_IDS,
  allRules,
  buildLintContext,
  createLintFn,
  createValidateFn,
  enclosingSlot,
  getRule,
  getRules,
  lintCompiledSlide,
  lintDeck,
  measureSlide,
  lintSlide,
  slotWidthPx,
  lintTokensCss,
  runRules,
  sortIssues,
  summarize,
  tableSlotWidth,
  validateSlideAsFn,
  type CreateLintFnOptions,
  type ElementMetrics,
  type Issue,
  type LintDeckOptions,
  type LintDeckResult,
  type LintDeckSlide,
  type LintRuleContext,
  type LintTokensCssOptions,
  type Measurements,
  type MeasureApi,
  type Rule,
  type RuleContext,
  type RuleSeverity,
  type RuleViolation,
  type Severity,
} from './lint/index.js';

// T1.2 — layout catalog (data), tokens, validation, scaffolds
export {
  ELEMENT_KINDS,
  LAYOUTS_DIR,
  LAYOUT_IDS,
  effectiveSlotLimit,
  elementHasContent,
  getLayout,
  listLayouts,
  loadLayoutCatalog,
  slotAcceptsKind,
} from './layouts/index.js';
export type {
  LayoutCatalog,
  LayoutConstraintValue,
  LayoutConstraints,
  LayoutDef,
  LayoutId,
  LayoutSlot,
  LoadLayoutCatalogOptions,
} from './layouts/index.js';

export {
  DEFAULT_THEME,
  MERMAID_THEMES,
  SHIKI_THEME_NAMES,
  SHIKI_THEME_NAMES as SHIKI_THEMES,
  THEME_DIR,
  THEME_TOKEN_NAMES,
  THEME_TOKEN_SPECS,
  TOKEN_NAMES,
  loadTokens,
  parseTokensCss,
} from './tokens.js';
export type {
  ParseTokensCssOptions,
  TokenDeclaration,
  TokenIssue,
  TokenIssueReason,
  TokenKind,
  TokenSpec,
  TokensCssResult,
} from './tokens.js';

export {
  ALLOWED_ATTRIBUTES,
  ALLOWED_TAGS,
  ALWAYS_FORBIDDEN_TAGS,
  assetPathFromSrc,
  validateSlide,
  validateTokensCss,
} from './validate.js';
export type { ValidateSlideLayout, ValidateTokensCssOptions, ValidationIssue } from './validate.js';

export { createDeck, scaffoldSlide } from './scaffold.js';
export type {
  CreateDeckOptions,
  CreateDeckResult,
  GitOutcome,
  ScaffoldSlideOptions,
} from './scaffold.js';

// T5.1 — git CLI runner and deck repository helpers (SPEC §16; system git, no shell)
export {
  DECK_GITATTRIBUTES,
  DECK_GITIGNORE,
  GIT_AUTHOR_EMAIL,
  GIT_AUTHOR_NAME,
  INIT_PATHS,
  SOURCE_PATHS,
  commitPaths,
  ensureDeckRepo,
  gitVersion,
  isGitRepo,
  readGitStatus,
  runGit,
} from './git.js';
export type {
  EnsureRepoResult,
  GitCommitOutcome,
  GitCommitRequest,
  GitRunOptions,
  GitRunResult,
  GitStatus,
  GitStatusEntry,
} from './git.js';

// T1.3 — theme assets, content transforms, renderers, compiler, build
export {
  THEME_ASSETS,
  loadDefaultTokensCss,
  loadBaseCss,
  loadLayoutsCss,
  inspectTokensCss,
  resolveTokens,
  normalizeTokensCss,
  stripCssComments,
  codeTheme,
  mermaidTheme,
  mermaidThemeVariables,
} from './theme.js';
export type { TokensCssInspection } from './theme.js';

export {
  ASSETS_DIR,
  DEFAULT_CODE_THEME,
  FRAGMENT_LAYOUT,
  FRAGMENT_SLOT,
  MATH_INLINE_TAGS,
  MATH_TAGS,
  MERMAID_ID_PLACEHOLDER,
  buildMermaidConfig,
  classifyLink,
  countRenderedCodeLines,
  escapeAttr,
  escapeHtml,
  highlightCode,
  imageDistortion,
  measureImages,
  mermaidCacheKey,
  mermaidPackageVersion,
  renderMathText,
  renderMermaid,
  resolveImageFile,
  stepElements,
  stepFragmentIndices,
  transformSlide,
} from './content.js';
export type {
  HighlightedCode,
  ImageInfo,
  ImageSize,
  MermaidConfig,
  MermaidJob,
  MermaidRenderOptions,
  MermaidResult,
  SlideContent,
  SlideTransformInput,
} from './content.js';

export { collectFontFaces } from './engine/measure-page.js';
export type { FontFace } from './engine/measure-page.js';

export {
  STATIC_STYLE_IDS,
  fontFacesCss,
  fontsStyle,
  katexCss,
  katexStyle,
  notesAside,
  effectiveTransition,
  renderRevealSection,
  renderStatic,
  rewriteStaticCssUrls,
  rewriteStaticImageSources,
  sectionAttrs,
  slideStyle,
  staticImageUrl,
  staticHead,
} from './render/index.js';
export type { RenderOptions, RevealOptions } from './render/index.js';

export { compileDeck } from './compile.js';
export type { CompiledDeck, CompiledSlide, CompileOptions, LintFn, LintInput, ValidateFn } from './compile.js';

export {
  BUILD_ASSETS_BASE_URL,
  BUILD_ASSETS_DIR,
  BUILD_DIR,
  BUILD_FONTS_BASE_URL,
  MERMAID_BUILD_DIR,
  REPORT_FILE,
  SLIDES_BUILD_DIR,
  THEME_TOKENS_FILE,
  buildDeck,
  readDeckTokens,
} from './build.js';
export type { BuildOptions, BuildReport, BuildResult } from './build.js';

// T1.4 — deck manifest (`deck.json`) and thumbnails
export {
  CORE_VERSION,
  MANIFEST_FILE,
  MANIFEST_GENERATOR,
  buildManifest,
  compiledLintSummary,
  serializeManifest,
  writeManifest,
} from './manifest/index.js';
export type {
  DeckManifest,
  ManifestElement,
  ManifestLintRef,
  ManifestSlide,
  ManifestWriteResult,
} from './manifest/index.js';

export {
  THUMBNAILS_LARGE_DIR,
  THUMBNAILS_DIR,
  THUMBNAIL_HEIGHT,
  THUMBNAIL_LARGE_HEIGHT,
  THUMBNAIL_LARGE_WIDTH,
  THUMBNAIL_WIDTH,
  renderLargeThumbnails,
  renderThumbnails,
  thumbnailLargePath,
  thumbnailPath,
} from './thumbnails.js';
export type { ThumbnailOptions, ThumbnailResult, ThumbnailSource } from './thumbnails.js';

// T3.3 — ingest (SPEC §13): md/txt/docx/pdf/url/text → sections → cache/mirror
export {
  INGEST_BUILD_DIR,
  INGEST_CACHE_DIR,
  INGEST_CURRENT_FILE,
  INGEST_GENERATED_ID_PATTERN,
  INGEST_ID_PATTERN,
  INGEST_LIMITS,
  INGEST_OUTLINE_FILE,
  INGEST_SECTIONS_FILE,
  assertUrlAllowed,
  extractFetchedContent,
  extractWithReadability,
  fetchPublicHtml,
  fetchUrl,
  findFirstHeading,
  isPrivateAddress,
  normalizeExtractedText,
  prepareIngest,
  readIngestSection,
  splitIntoSections,
  writeDeckOutline,
} from './ingest/index.js';
export type {
  DnsLookup,
  FetchedPublicHtml,
  FetchedUrl,
  FetchPublicHtmlOptions,
  IngestKind,
  IngestPrepared,
  IngestReadResult,
  IngestSection,
  IngestSectionSummary,
  IngestSource,
  IngestStoredSource,
  OutlineWriteResult,
  PrepareIngestOptions,
  ReadabilityExtractor,
  ReadabilityResult,
  StoredSectionsFile,
  UrlContent,
  UrlContentOptions,
  UrlFetchOptions,
  UrlGuardOptions,
  UrlMediaType,
} from './ingest/index.js';

// T1.6 a2 — export assembly (HTML + PDF + post-build checks)
export {
  checkExport,
  findCssImageUrlStrings,
  findCssImports,
  findCssUrls,
  findExternalUrls,
  findHtmlCssUrls,
  findHtmlRefs,
  formatViolations,
  lineColumnAt,
  maskComments,
} from './export/check.js';
export type {
  ExportCheckOptions,
  ExportCheckResult,
  ExportTextKind,
  ExportTextMatch,
  ExportViolation,
  ExportViolationKind,
  HtmlCssUrl,
} from './export/check.js';
export {
  EXPORT_DIR,
  EXPORT_ROOT_CSS,
  EXPORT_TOKEN_SELECTOR,
  EXPORT_TARGETS,
  FONTS_DIR,
  IMAGES_DIR,
  PRINT_CSS,
  RUNTIME_JS_TARGET,
  THEME_CSS_TARGET,
  buildThemeCss,
  exportDeck,
  exportKatexCss,
  exportPdf,
  planFonts,
  planImages,
  preparePdfHtml,
  renderExportHtml,
  revealSectionOf,
  rewriteImageSources,
} from './export/index.js';
export type {
  ExportAsset,
  ExportAssetKind,
  ExportBytes,
  ExportDeckOptions,
  ExportFontFile,
  ExportFontsOptions,
  ExportHtmlInput,
  ExportImageFile,
  ExportPdfInput,
  ExportPdfResult,
  ExportResult,
  ExportRuntimeModule,
  ExportTarget,
  FontBundle,
  ImagePlan,
  PreparePdfHtmlOptions,
  ThemeCssInput,
} from './export/index.js';
