/**
 * Host contracts of Presentation Studio (T2.1): envelopes, error shape, service
 * views and the in-memory state snapshot. No DSH imports: the same types are used
 * by the agent tools (T2.2), the selection bridge (T2.4) and the contract tests
 * (T2.5), and by the HTTP/command layer of T2.1.
 *
 * @module host/contracts
 */

import type { DeckManifest, GitCommitOutcome, Patch, PatchGroup, RenderEngine, SourceRange } from '@prs/core';

/** Lint severity used by the host views (JSON-serializable mirror of core's `Severity`). */
export type HostSeverity = 'error' | 'warn';

/** Host lint issue (`SPEC §7` shape) as returned by `lintRun` and `DeckView.issues`. */
export interface Issue {
  slideId: string;
  elementId?: string;
  rule: string;
  severity: HostSeverity;
  message: string;
  metrics: Record<string, unknown>;
}

export interface LintSummary {
  errors: number;
  warnings: number;
}

/** Serializable error of the unified envelope (plugin codes `E400–E410` or core `E0xx–E6xx`). */
export interface PrsError {
  code: string;
  message: string;
  file?: string;
  line?: number;
  column?: number;
  details?: Record<string, unknown>;
}

/**
 * Unified envelope of every tool, UI command and `runUiCommand` result:
 * `{ok:true, ...payload}` on success, `{ok:false, error}` on an expected error.
 */
// The contract of T2.1 fixes the default payload as `{}`: `{ok:true}` alone is a valid success envelope.
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export type Envelope<T extends object = {}> = ({ ok: true } & T) | { ok: false; error: PrsError };

export interface DeckSummary {
  /** Directory name of the deck in `decksRoot` (slug); the `deckId` of every operation. */
  id: string;
  title: string;
  /** Absolute deck root. */
  root: string;
  slides: number;
  /** `deck.json.lint` when the manifest is readable and well-formed, otherwise `null`. */
  lint: LintSummary | null;
  /** Current branch from `.git/HEAD`; `null` for a detached HEAD or no git. */
  branch: string | null;
}

export interface SlideView {
  id: string;
  index: number;
  file: string;
  layout: string;
  title: string;
  /** Effective transition (slide's own or the deck default); omitted when neither is set. */
  transition?: string;
  fragments: number;
  hasNotes: boolean;
  lint: LintSummary;
  /** `/presentation-studio/thumbs/<deckId>/<NN.png>?v=<builtAt>` when the file exists, otherwise `null`. */
  thumbUrl: string | null;
}

export interface DeckView {
  /** `deckId` (directory name), not `deck.yaml.id`. */
  id: string;
  title: string;
  /** Absolute deck root. */
  root: string;
  theme: string;
  /** ISO time when the build finished. */
  builtAt: string;
  slides: SlideView[];
  /** Equals `manifest.lint` / `compiledLintSummary(compiled)`. */
  lint: LintSummary;
  /** Every issue of the deck (compiled slides + `compiled.errors`, E225 expanded). */
  issues: Issue[];
}

/** Resolved description of a selected synthetic `dom-<index>-…` canvas target. */
export interface SelectionTarget {
  id: string;
  tag: string;
  kind: string;
  sourceRange: { start: number; end: number };
  class?: string;
}

export interface Selection {
  sessionId: string;
  deckId: string;
  slideId: string;
  elementIds: string[];
  /**
   * Present only when the selection includes nested elements without a
   * `data-id` addressed by synthetic `dom-…` path ids (T8.x canvas selection).
   */
  targets?: SelectionTarget[];
  at: number;
}

export interface Highlight {
  slideId: string;
  elementIds: string[];
  at: number;
}

export interface LastOperation {
  op: string;
  deckId?: string;
  ok: boolean;
  at: number;
  errorCode?: string;
}

/** Input of `DeckService.noteOperation` (records `lastOperation` and bumps the revision). */
export interface NoteOperationInput {
  op: string;
  deckId?: string | undefined;
  ok: boolean;
  errorCode?: string | undefined;
}

/* -------------------------------------------------------------------------- */
/* T5.1 — git state of the deck(s) (SPEC §16; consumed by T5.2 history UI)    */
/* -------------------------------------------------------------------------- */

/** Last successful commit made by the plugin for a deck (init/agent/manual/export/external; T5.2 adds restore). */
export interface GitLastCommit {
  deckId: string;
  sha: string;
  shortSha: string;
  subject: string;
  /** Unix epoch milliseconds when the plugin recorded the commit. */
  at: number;
}

/** Latest external change noticed by the slides watcher (any deck); commit is `null` when git was unavailable. */
export interface GitExternalChange {
  deckId: string;
  files: string[];
  commit: string | null;
  commitShort: string | null;
  at: number;
}

/** `state.git`: explicit git availability/degradation and the latest commit/external change. */
export interface GitStateSnapshot {
  /** `null` — not checked yet; `false` — git is not installed / cannot be started. */
  available: boolean | null;
  /** Last degradation reason (no git / broken `.git` / failed operation) with its E41x code, `null` — ok. */
  error: string | null;
  lastCommit: GitLastCommit | null;
  externalChange: GitExternalChange | null;
}

/** Result of `commitSource`/`commitExternal`: core outcome plus host timing and optional background build warning. */
export interface GitCommitResult extends GitCommitOutcome {
  /** Wall-clock duration of the whole source commit (including the Q3 thumbnail build), milliseconds. */
  durationMs?: number | undefined;
  /** Set when the full thumbnail build before an `agent:`/`manual:` commit failed; sources are still committed. */
  buildError?: string | undefined;
}

/** In-memory state snapshot served by `GET /presentation-studio/state` (no paths, no functions). */
export interface HostStateSnapshot {
  revision: number;
  currentDeckId: string | null;
  currentSlideId: string | null;
  selection: Selection | null;
  highlights: Record<string, Highlight>;
  busy: Record<string, boolean>;
  lastOperation: LastOperation | null;
  git: GitStateSnapshot;
  /** T5.2: a mutating version operation of a deck is in progress (`restore`/`switch`/`create`), else `null`. */
  gitBusy: GitBusyState | null;
}

/**
 * Digest of the open slide published by `GET /presentation-studio/state` when
 * the request carries `x-prs-deck`/`x-prs-slide` (the live editor's external
 * change poll). Read-only projection: never bumps the state revision and never
 * creates a session command entry. `hash` equals the canonical-source hash of
 * `prs_slide_source_get` / `prs_slide_preview`.
 */
export interface StateSlideDigest {
  deckId: string;
  slideId: string;
  hash: string;
}

/** HTTP state payload: the in-memory snapshot plus the optional polled-slide digest. */
export type StatePayload = HostStateSnapshot & { slideDigest?: StateSlideDigest };

/* -------------------------------------------------------------------------- */
/* T5.2 — history UI, slide diff, restore and variants as branches            */
/* -------------------------------------------------------------------------- */

/** What `setGitBusy`/`gitBusy.action` may be: the three mutating git operations of T5.2. */
export type GitBusyAction = 'restore' | 'switch' | 'create';

/** `state.gitBusy`: one deck with a mutating version operation in progress; `at` is Unix epoch milliseconds. */
export interface GitBusyState {
  deckId: string;
  action: GitBusyAction;
  at: number;
}

/** Source of a commit, derived from the subject prefix (`agent:`, `manual:`, …, otherwise `other`). */
export type CommitSource = 'agent' | 'manual' | 'export' | 'external' | 'restore' | 'deck' | 'other';

/** One commit of the current branch, as shown in the History list (`prs_history_list`). */
export interface CommitInfo {
  /** Full 40-hex commit sha. */
  sha: string;
  /** `git log %h` short sha. */
  shortSha: string;
  /** First line of the commit message. */
  subject: string;
  /** Commit body (`%b`), trailing whitespace trimmed. */
  body: string;
  /** Author name (`%an`). */
  author: string;
  /** Author date, ISO 8601 strict (`%aI`). */
  date: string;
  /** Parent shas (`%P` split by space); `[]` for a root commit. */
  parents: string[];
  source: CommitSource;
  /** Cover thumbnail of the first slide: `/presentation-studio/history/<deckId>/thumb/01.png?ref=<sha>&v=<shortSha>`; may 404. */
  thumbUrl: string;
  /** T5.4 M3: `true` when the commit changes ONLY `thumbnails/` (actual changed paths, never the subject prefix). */
  service: boolean;
  /** T5.4 M3: `'thumbnails'` for a service commit (only `thumbnails/` changed), otherwise `'source'`. */
  kind: 'thumbnails' | 'source';
}

/** A changed path of a commit after the T5.2 filter (`thumbnails/`, `export/`, `build/`, `deck.json` are noise). */
export interface ChangedFile {
  path: string;
  status: 'A' | 'M' | 'D' | 'T';
  area: 'slide' | 'deck' | 'theme' | 'asset' | 'meta';
}

/** A changed slide of a commit (`slides/NN-slug.html`); `slideId`/`title` come from the slide front matter. */
export interface ChangedSlide {
  slideId: string | null;
  file: string;
  status: 'A' | 'M' | 'D';
  title: string | null;
  /** `null` for `A`/root commit, otherwise `…/thumb/<NN>.png?ref=<parentSha>`. */
  thumbBeforeUrl: string | null;
  /** `null` for `D`, otherwise `…/thumb/<NN>.png?ref=<sha>`. */
  thumbAfterUrl: string | null;
}

/** Unified diff of one changed slide (`-U3`, at most `MAX_DIFF_CHARS` characters). */
export interface SlideDiffView {
  file: string;
  slideId: string | null;
  status: 'A' | 'M' | 'D';
  diff: string;
  truncated: boolean;
}

export interface HistoryListResult {
  deckId: string;
  currentBranch: string | null;
  head: string | null;
  commits: CommitInfo[];
  hasMore: boolean;
  /** T5.4 MIN-9: `true` when HEAD is detached (not on a branch); `currentBranch` is then `null`. */
  detached: boolean;
}

export interface CommitDetail extends CommitInfo {
  changed: ChangedFile[];
  changedSlides: ChangedSlide[];
  /** T5.4: `true` when more than `MAX_CHANGED_SLIDES` slides changed and `changedSlides` was capped. */
  changedSlidesTruncated: boolean;
  /** T5.4: the real number of changed slides before the cap (equals `changedSlides.length` when not truncated). */
  changedSlidesTotal: number;
}

export interface HistoryShowResult {
  commit: CommitDetail;
  slide: SlideDiffView | null;
}

export interface HistoryRestoreResult {
  commit: CommitInfo;
  created: boolean;
  deck: DeckView;
  /** T5.4 M2: the commit the user chose (subject + shortSha shown in the confirmation/notice). */
  target: HistoryRestoreTarget;
  /** T5.4 M2: the full scope of the restore: what is restored and what is explicitly left untouched. */
  scope: HistoryRestoreScope;
  /** T5.4 M2: `true` when pending sources were committed first (`manual:`), so the old state stays recoverable. */
  savedCurrent: boolean;
  /** T5.4 M2: the `manual:` commit created for the pending sources, or `null` when the worktree was clean. */
  savedCommit: CommitInfo | null;
  /** T5.4 MIN-9: always `false` on success (restore is refused in a detached HEAD with E412). */
  detached: boolean;
}

/** T5.4 M2: the restore target as shown in the confirmation / success notice. */
export interface HistoryRestoreTarget {
  sha: string;
  shortSha: string;
  subject: string;
}

/** T5.4 M2: full restore scope. `restored` is content only; `untouched` lists what the restore never touches. */
export interface HistoryRestoreScope {
  restored: string[];
  untouched: string[];
}

/** One local branch of the deck in `prs_variant_list` (base, other non-variant, or `variant/*`). */
export interface VariantInfo {
  name: string;
  isVariant: boolean;
  current: boolean;
  sha: string;
  shortSha: string;
  subject: string;
  date: string;
  source: CommitSource;
}

export interface VariantListResult {
  current: string | null;
  base: string | null;
  branches: VariantInfo[];
  /** T5.4 MIN-9: `true` when HEAD is detached (not on a branch); `current` is then `null`. */
  detached: boolean;
}

export interface VariantCreateResult {
  branch: string;
  created: true;
  switched: boolean;
  current: string | null;
  deck: DeckView | null;
}

export interface VariantSwitchResult {
  current: string;
  deck: DeckView;
}

/** One side of `prs_variant_compare`: branch tip + the slide with the requested id (or `available:false`). */
export interface VariantCompareSide {
  /** The requested ref (the branch argument `a`/`b`). */
  ref: string;
  /** Exact local branch name. */
  branch: string;
  sha: string;
  shortSha: string;
  slideId: string;
  file: string | null;
  title: string | null;
  /** `true` when a slide with `slideId` exists in this branch. */
  available: boolean;
  reason?: 'slide-missing';
  /** `…/thumb/<NN>.png?ref=<sha>`; `null` only when the slide is missing. */
  thumbUrl: string | null;
  /**
   * T5.5 M1 (optional, backward compatible): hi-res compare render of the same slide
   * (`…/thumb/<NN>-large.png?ref=<sha>`, 960–1280 px wide) — present only when the commit
   * carries `thumbnails/large/<NN>.png`; absent → the UI keeps using `thumbUrl` (320 px cover).
   */
  thumbLargeUrl?: string | null;
}

export interface VariantCompareResult {
  a: VariantCompareSide;
  b: VariantCompareSide;
  /** T5.4 M1: unified diff (`-U3`) of the selected slide between A and B, capped at `MAX_DIFF_CHARS`. */
  diff: string;
  /** T5.4 M1: `true` when `diff` was cut at `MAX_DIFF_CHARS`. */
  truncated: boolean;
  /** T5.4 M1: all slides of A ∪ B (A order first, then B-only) for the slide select. */
  slides: VariantSlideOption[];
}

/** T5.4 M1: one slide of the A ∪ B union shown in the compare slide select. */
export interface VariantSlideOption {
  slideId: string;
  title: string | null;
  inA: boolean;
  inB: boolean;
}

/** Addressable element of a slide (`slide_read`); `chars` = length of the element's text. */
export interface SlideElementView {
  id: string;
  kind: string;
  slot?: string;
  fragment?: number;
  locked: boolean;
  chars: number;
}

/** Slide detail returned by `readSlide` / `slide_read`; `source` only with `withSource: true`. */
export interface SlideDetail {
  id: string;
  index: number;
  file: string;
  layout: string;
  title: string;
  transition?: string;
  fragments: number;
  hasNotes: boolean;
  elements: SlideElementView[];
  source?: string;
}

export interface ReadSlideArgs {
  deckId: string;
  slideId: string;
  withSource?: boolean | undefined;
}

export interface ReadSlideResult {
  slide: SlideDetail;
}

export interface CreateDeckArgs {
  title: string;
  slug?: string | undefined;
  theme?: string | undefined;
}

export interface CreateDeckResult {
  deckId: string;
  root: string;
  warnings?: string[];
}

export interface ResolveDeckResult {
  id: string;
  root: string;
}

export interface ListDecksResult {
  decks: DeckSummary[];
  decksRoot: string;
}

export interface OpenDeckResult {
  deck: DeckView;
}

export interface GetManifestResult {
  manifest: DeckManifest;
}

export type ExportTarget = 'html' | 'pdf';

export interface LintRunArgs {
  deckId: string;
  slideIds?: string[] | undefined;
}

export interface LintRunResult {
  issues: Issue[];
  summary: LintSummary;
}

export interface RenderSlideArgs {
  deckId: string;
  slideId: string;
  width?: number | undefined;
  png?: boolean | undefined;
}

export interface RenderSlideResult {
  deckId: string;
  slideId: string;
  title: string;
  index: number;
  /** Canvas-ready HTML: asset/font URLs point to the plugin HTTP routes, never `file://`. */
  html: string;
  width: number;
  height: number;
  pngPath?: string;
  pngWidth?: number;
}

export interface ExportRunArgs {
  deckId: string;
  targets: ExportTarget[];
  allowErrors?: boolean | undefined;
}

export interface ExportRunResult {
  /** Absolute export directory (`<root>/export/<slug>`). */
  dir: string;
  /** Absolute paths of the requested targets, in `targets` order. */
  paths: string[];
  /** PDF pages, or the number of compiled slides for an HTML-only export. */
  pages: number;
  htmlPath?: string;
  pdfPath?: string;
  /** Root-relative URL of the exported HTML (`/presentation-studio/export/<deckId>/<slug>/<slug>.html`). */
  htmlUrl?: string;
}

export interface ThemeSetArgs {
  deckId: string;
  theme: string;
}

export interface SetHighlightArgs {
  deckId: string;
  slideId: string;
  elementIds: string[];
}

/* -------------------------------------------------------------------------- */
/* T4.1 — live editing (prs_slide_source_get / prs_slide_preview /            */
/* prs_slide_patch / prs_slide_source_put)                                    */
/* -------------------------------------------------------------------------- */

/**
 * Addressable element of a slide as seen by the code editor (T4.1): every
 * element with a non-empty `data-id`, in source order. `sourceRange` is the
 * whole element `[start, end)` in the canonical UTF-16 source; `contentRange`
 * is the inner text range (`startTag.end … endTag?.start ?? range.end`) for
 * editable (text) elements; `editable` is `true` for `p, li, h1–h4, td, th,
 * figcaption, blockquote`.
 */
export interface EditElementView {
  id: string;
  kind: string;
  tag: string;
  slot?: string;
  fragment?: number;
  locked: boolean;
  sourceRange: SourceRange;
  contentRange?: SourceRange;
  editable: boolean;
}

/** One step of the DOM path from the `.prs-slide` root: tag name + index among same-tag element siblings. */
export interface EditableDomStep {
  tag: string;
  index: number;
}

/**
 * Every text node (`p, li, h1–h4, td, th, figcaption, blockquote`) of a slide,
 * including nodes without `data-id` (T4.1, Q7). `domPath` starts at the
 * `.prs-slide` root (the root itself is not included) and counts same-tag
 * element siblings; an implied `<tbody>` of a `<table>` is part of the path so
 * the browser DOM can be walked without `data-id` on table cells.
 */
export interface EditableNodeView {
  tag: string;
  id?: string;
  domPath: EditableDomStep[];
  sourceRange: SourceRange;
  contentRange: SourceRange;
  /** Nearest `ul`/`ol` ancestor with a `data-id` (lists only). */
  listId?: string;
  /** Tag of the nearest list (`ul`/`ol`). */
  listTag?: string;
  /** `data-slot` of the nearest list. */
  listSlot?: string;
  /** `li` for list items. */
  itemTag?: string;
  /** 0-based index among the `li` items of the nearest list. */
  itemIndex?: number;
  /** Nearest ancestor `table` with a `data-id`. */
  tableId?: string;
  /** 0-based index among all `tr` of the nearest table in document order (thead/tbody/tfoot included). */
  rowIndex?: number;
  /** 0-based index among the `th|td` elements of the row. */
  cellIndex?: number;
}

export interface EditLayoutSlot {
  id: string;
  required: boolean;
  multiple: boolean;
  kinds: string[];
}

/** Layout description for the editor (`getLayout(layout)`); `null` when the layout is unknown. */
export interface EditLayoutInfo {
  id: string;
  name?: string;
  slots: EditLayoutSlot[];
  constraints: Record<string, unknown>;
}

/** Bounding box of a measured element in canvas px (1920×1080). */
export interface EditBox {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** Parse error of the canonical source returned by `source_get` (the editor still opens the slide). */
export interface EditParseError {
  code: string;
  message: string;
  line?: number;
  column?: number;
}

/** State of one slide for the code editor (canonical source, hash, elements, editables, layout). */
export interface EditSlideView {
  deckId: string;
  slideId: string;
  file: string;
  layout: string;
  title: string;
  index: number;
  /** Canonical source: normalized LF + reconciled `data-id` (in memory only for reads). */
  source: string;
  /** SHA-256 (hex) of the canonical UTF-8 source; the `baseHash` of every mutation. */
  hash: string;
  elements: EditElementView[];
  editables: EditableNodeView[];
  layoutInfo: EditLayoutInfo | null;
  /** Present only by `prs_slide_source_get` when `parseSlide` of the canonical text failed. */
  parseError?: EditParseError;
}

/** Lint result of the single compiled slide. */
export interface EditLintView {
  errors: number;
  warnings: number;
  issues: Issue[];
}

/** `prs_slide_preview` success payload: the edit view + compiled single-slide preview data. */
export interface EditSlideResult extends EditSlideView {
  /** Canvas-ready HTML (`toCanvasHtml(buildHtml ?? staticHtml, deckId)`). */
  html: string;
  width: number;
  height: number;
  lint: EditLintView;
  /** `CompiledSlide.measurements.elements` → `{left, top, width, height}` by element id; `{}` without measurements. */
  boxes: Record<string, EditBox>;
}

/** `prs_slide_source_put` success payload. */
export interface EditSourcePutResult extends EditSlideResult {
  /** `false` when the normalized/reconciled source equals the current canonical source (nothing written). */
  changed: boolean;
}

/** `prs_slide_patch` success payload: preview data + change flag, inverse patches and forward patch groups. */
export interface EditPatchResult extends EditSlideResult {
  changed: boolean;
  /** Inverse of the whole batch in «after» coordinates: `applyPatches(source, inverse)` restores the source before the ops. */
  inverse: Patch[];
  /** Forward patches grouped per op (coordinates of the snapshot right before that op). */
  patches: PatchGroup[];
}

export interface EditSlideArgs {
  deckId: string;
  slideId: string;
}

export interface EditPatchArgs extends EditSlideArgs {
  ops: unknown[];
  baseHash: string;
}

export interface EditSourcePutArgs extends EditSlideArgs {
  source: string;
  baseHash: string;
}

/** Constructor options of `DeckService`; `engine` is injectable for tests. */
export interface DeckServiceOptions {
  decksRoot: string;
  allowErrors?: boolean | undefined;
  maxGuideChars?: number | undefined;
  maxSelectionElements?: number | undefined;
  engine?: RenderEngine | undefined;
  /** Git executable for deck repos (default `'git'`); tests pass a missing binary for E411 degradation. */
  gitExecutable?: string | undefined;
  /** Manual autocommit debounce in ms (default `MANUAL_AUTOCOMMIT_MS = 60_000`); tests shorten it. */
  manualDebounceMs?: number | undefined;
  /** External-change quiet period in ms (default `EXTERNAL_QUIET_MS = 400`); tests shorten it. */
  externalQuietMs?: number | undefined;
}

export type { DeckManifest, RenderEngine };
