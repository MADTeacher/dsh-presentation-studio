/**
 * Barrel of the Presentation Studio host service (T2.1).
 *
 * Public contract for T2.2 (agent tools), T2.4 (selection bridge / root apply)
 * and T2.5 (contract tests). It imports no `tools/`, `bridge/` or `src/index.ts`.
 *
 * @module host
 */

export { Config, DEFAULT_CONFIG, GUIDE_CHARS_MAX, GUIDE_CHARS_MIN, SELECTION_ELEMENTS_MAX, SELECTION_ELEMENTS_MIN } from './config.js';
export type { ConfigIssue, ConfigValidationResult, PrsConfig } from './config.js';

export { HostError, PRS_ERROR_CODES, fail, ok, toEnvelope, toPrsError } from './errors.js';
export type { PrsErrorCode } from './errors.js';

export { DeckService, normalizeTargets, toCanvasHtml } from './service.js';
export { HostState } from './state.js';
export { buildLintView, readDeckLintSummary, summarizeIssues, toHostIssue } from './lint-view.js';
export { decodeUrlSegment, isDeckSlug, isDirectChild, isPathInside, readGitBranch, resolveDecksRoot, resolveSafeBaseDir, resolveSafeFile } from './paths.js';

// T5.1 — git in a deck: helpers, slides watcher, versioning controller
export {
  AGENT_FALLBACK_DESCRIPTION,
  DeckGit,
  MAX_AGENT_DESCRIPTION_LENGTH,
  MAX_SUMMARY_ITEMS,
  MAX_SUMMARY_LENGTH,
  buildAgentMessage,
  buildExportMessage,
  buildExternalMessage,
  buildManualMessage,
  isSelectionMessage,
  isSlidesFile,
  isSourceContentPath,
  labelForChangedPath,
  normalizeAgentDescription,
  normalizeExternalFiles,
  summarizeChangedPaths,
  userMessageText,
} from './git.js';
export type { DeckCommitKind, DeckGitOptions, DeckSourceStatus } from './git.js';
export { EXTERNAL_QUIET_MS, MANUAL_AUTOCOMMIT_MS, VersioningController, registerVersioning } from './versioning.js';
export type { VersioningEvent, VersioningHost, VersioningOptions } from './versioning.js';
export { SlidesWatcher } from './watcher.js';
export type { SlidesWatcherOptions } from './watcher.js';

export { UI_COMMAND_NAMES, registerUiCommands, runUiCommand } from './commands.js';
export type { UiCommandDefinition, UiCommandInvocation, UiCommandName, UiCommandResult, UiCommandsHost } from './commands.js';

// T5.2 — history UI, slide diff, restore and variants as branches
export {
  DETACHED_HEAD_REASON,
  DEFAULT_HISTORY_LIMIT,
  HISTORY_COMMAND_NAMES,
  HISTORY_COMMIT_ARG_RE,
  HISTORY_THUMB_FILE_RE,
  HISTORY_THUMB_REF_RE,
  MAX_CHANGED_SLIDES,
  MAX_DIFF_CHARS,
  MAX_HISTORY_LIMIT,
  MAX_THUMBNAIL_BYTES,
  PNG_SIGNATURE,
  RESTORE_CONTENT_ROOTS,
  RESTORE_SCOPE,
  RESTORE_UNTOUCHED,
  VARIANT_NAME_MAX_LENGTH,
  VARIANT_NAME_RE,
  commitSourceOf,
  gitBusyActionLabel,
  historyList,
  historyRestore,
  historyShow,
  historyThumbUrl,
  isHistoryCommandName,
  isValidBranchArgument,
  parseCatFileBatchOutput,
  readCommitThumbnail,
  runHistoryCommand,
  variantCompare,
  variantCreate,
  variantList,
  variantSwitch,
} from './history.js';
export type { HistoryActor, HistoryCommandName, HistoryThumbnailRead } from './history.js';

export {
  applySlideOps,
  boxesOf,
  layoutInfoOf,
  previewSlide,
  putSlideSource,
  readSlideForEdit,
  singleSlideCompile,
} from './editing.js';
export type { SingleSlideCompileData, SingleSlideCompileInput, SingleSlideCompileOutcome } from './editing.js';

export {
  ASSET_CONTENT_TYPES,
  DECKS_PREFIX,
  DECKS_ROUTE,
  EXPORTS_PREFIX,
  EXPORTS_ROUTE,
  EXPORT_HTML_CSP,
  FONTS_PREFIX,
  FONTS_ROUTE,
  HISTORY_PREFIX,
  HISTORY_ROUTE,
  MAX_SERVED_FILE_BYTES,
  MAX_UI_BODY_BYTES,
  STATE_PATH,
  SVG_CSP,
  THUMBS_PREFIX,
  THUMBS_ROUTE,
  UI_COMMAND_PATH,
  assetContentTypeFor,
  buildStatePayload,
  collectFontFileMap,
  contentTypeFor,
  registerRoutes,
  resolveFontFile,
} from './routes.js';
export type { RoutesHost, WebRouteDefinition, WebServerLike } from './routes.js';

export type {
  CreateDeckArgs,
  CreateDeckResult,
  DeckManifest,
  DeckServiceOptions,
  DeckSummary,
  DeckView,
  EditBox,
  EditElementView,
  EditLayoutInfo,
  EditLayoutSlot,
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
  ExportRunArgs,
  ExportRunResult,
  ExportTarget,
  ChangedFile,
  ChangedSlide,
  CommitDetail,
  CommitInfo,
  CommitSource,
  GitBusyAction,
  GitBusyState,
  GitCommitResult,
  GitExternalChange,
  GitLastCommit,
  GitStateSnapshot,
  GetManifestResult,
  Highlight,
  HistoryListResult,
  HistoryRestoreScope,
  HistoryRestoreResult,
  HistoryRestoreTarget,
  HistoryShowResult,
  HostSeverity,
  HostStateSnapshot,
  Issue,
  LastOperation,
  LintRunArgs,
  LintRunResult,
  LintSummary,
  ListDecksResult,
  NoteOperationInput,
  OpenDeckResult,
  PrsError,
  ReadSlideArgs,
  ReadSlideResult,
  RenderEngine,
  RenderSlideArgs,
  RenderSlideResult,
  ResolveDeckResult,
  Selection,
  SelectionTarget,
  SetHighlightArgs,
  SlideDiffView,
  SlideDetail,
  SlideElementView,
  StatePayload,
  StateSlideDigest,
  SlideView,
  ThemeSetArgs,
  VariantCompareResult,
  VariantCompareSide,
  VariantCreateResult,
  VariantInfo,
  VariantListResult,
  VariantSlideOption,
  VariantSwitchResult,
} from './contracts.js';
