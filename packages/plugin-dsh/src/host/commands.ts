/**
 * UI commands of the Presentation Studio host plugin (T2.1; contract for T2.3).
 *
 * Seventeen slash commands are registered by `registerUiCommands(ctx, service)`:
 * the six T2.1 commands `prs_decks_list`, `prs_deck_open`, `prs_deck_build`,
 * `prs_slide_render`, `prs_lint_run`, `prs_export_run`, followed by the four
 * T4.1 live-editing commands `prs_slide_source_get`, `prs_slide_preview`,
 * `prs_slide_patch`, `prs_slide_source_put`, followed by the seven T5.2
 * history/variant commands `prs_history_list`, `prs_history_show`,
 * `prs_history_restore`, `prs_variant_list`, `prs_variant_create`,
 * `prs_variant_switch`, `prs_variant_compare` (dispatched to `host/history.ts`).
 * `/prs_selection_set` belongs to the selection bridge (T2.4) and is NOT
 * registered here.
 *
 * Arguments travel in `rawInput` as a JSON object; the result is ALWAYS
 * `text = JSON.stringify(envelope)` and `kind` mirrors `envelope.ok` (the client
 * parses the JSON; the human-readable message is `envelope.error.message`).
 * Expected errors are returned, never thrown.
 *
 * Busy rule: `/prs_deck_build`, `/prs_export_run`, `/prs_slide_patch` and
 * `/prs_slide_source_put` (UI mutations) return `E403` when
 * `agentRunning || service.isBusy(sessionId) || service.isGitBusy(deckId)` —
 * the latter covers a T5.2 `restore`/`switch`/`create` in progress (the UI is
 * locked while `state.gitBusy` is set) — after argument validation and
 * `resolveDeck`, before any write/queue entry. `/prs_decks_list`, `/prs_deck_open`,
 * `/prs_slide_render`, `/prs_lint_run`, `/prs_slide_source_get` and
 * `/prs_slide_preview` are allowed while the agent is busy; the read-only T5.2
 * commands are allowed while busy/gitBusy too.
 *
 * `runUiCommand` is exported for tests (T2.5) and does not require DSH.
 *
 * @module host/commands
 */

import type { DeckService } from './service.js';
import { normalizeTargets } from './service.js';
import type { Envelope } from './contracts.js';
import { HostError, PRS_ERROR_CODES, toEnvelope } from './errors.js';
import { applySlideOps, previewSlide, putSlideSource, readSlideForEdit } from './editing.js';
import { HISTORY_COMMAND_NAMES, gitBusyActionLabel, isHistoryCommandName, runHistoryCommand } from './history.js';

/** Commands registered by T2.1 + T4.1 + T5.2 (exactly seventeen; `/prs_selection_set` is T2.4). */
export const UI_COMMAND_NAMES = [
  'prs_decks_list',
  'prs_deck_open',
  'prs_deck_build',
  'prs_slide_render',
  'prs_lint_run',
  'prs_export_run',
  'prs_slide_source_get',
  'prs_slide_preview',
  'prs_slide_patch',
  'prs_slide_source_put',
  ...HISTORY_COMMAND_NAMES,
] as const;

export type UiCommandName = (typeof UI_COMMAND_NAMES)[number];

const COMMAND_DESCRIPTIONS: Readonly<Record<UiCommandName, string>> = {
  prs_decks_list: 'List decks in Presentations (UI)',
  prs_deck_open: 'Open and build a deck for the Presentations canvas (UI)',
  prs_deck_build: 'Rebuild a deck in Presentations (UI)',
  prs_slide_render: 'Render a slide to canvas-ready HTML for Presentations (UI)',
  prs_lint_run: 'Run lint for a deck in Presentations (UI)',
  prs_export_run: 'Export a deck as HTML and/or PDF for Presentations (UI)',
  prs_slide_source_get: 'Read one slide source with hash, elements and editables for the Presentations code editor (UI)',
  prs_slide_preview: 'Compile one slide for the live preview: HTML, lint and measured boxes (UI)',
  prs_slide_patch: 'Apply structured slide_patch ops from the Presentations canvas/code editor with a base hash (UI)',
  prs_slide_source_put: 'Save the whole slide source from the code editor with a base hash (UI)',
  prs_history_list: 'List commits of the current deck branch with source badges and cover thumbnails (UI)',
  prs_history_show: 'Show changed slides/files of a commit and the unified diff of one changed slide (UI)',
  prs_history_restore: 'Restore the slide content of a commit as a new restore: commit on the current branch (UI)',
  prs_variant_list: 'List local branches of a deck: base, variants and the current branch (UI)',
  prs_variant_create: 'Create variant/<name> from the current state and switch to it (UI)',
  prs_variant_switch: 'Switch the deck to an existing local branch and rebuild the view (UI)',
  prs_variant_compare: 'Compare a slide by id in two local branches: file, title and thumbnails (UI)',
};

/** Result of a slash command handler: `kind` mirrors the envelope's `ok`. */
export type UiCommandResult = { readonly kind: 'success'; readonly text: string } | { readonly kind: 'error'; readonly text: string };

/** Minimal invocation shape the handlers read (DSH `CommandInvocation` satisfies it). */
export interface UiCommandInvocation {
  readonly agent?: { readonly id?: string; readonly status?: string } | undefined;
  readonly rawInput?: string | undefined;
}

/** Minimal command definition passed to `ctx.commands.register`. */
export interface UiCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly recordInput: false;
  readonly handler: (invocation: UiCommandInvocation) => Promise<UiCommandResult>;
}

/** Minimal host context used by `registerUiCommands` (`ctx.commands`, `ctx.effect`). */
export interface UiCommandsHost {
  readonly commands: { register(definition: UiCommandDefinition): () => void };
  effect(callback: () => unknown, label?: string): unknown;
}

function isUiCommandName(value: unknown): value is UiCommandName {
  return typeof value === 'string' && (UI_COMMAND_NAMES as readonly string[]).includes(value);
}

const hasOwn = (record: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(record, key);

/** Parses `rawInput`: empty → `{}`, invalid JSON / non-object → `E400`. */
function parseArgsObject(rawInput: unknown): Record<string, unknown> {
  if (rawInput !== undefined && rawInput !== null && typeof rawInput !== 'string') {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'rawInput: ожидается строка с JSON-аргументами');
  }
  const text = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (text === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'rawInput: невалидный JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'rawInput: ожидается JSON-объект');
  }
  return parsed as Record<string, unknown>;
}

/** Rejects missing required and unexpected keys with `E400`. */
function checkKeys(args: Record<string, unknown>, required: readonly string[], optional: readonly string[]): void {
  for (const key of Object.keys(args)) {
    if (!required.includes(key) && !optional.includes(key)) {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `лишний аргумент «${key}»`, { key });
    }
  }
  for (const key of required) {
    if (!hasOwn(args, key)) throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `не хватает обязательного аргумента «${key}»`, { key });
  }
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key];
  if (typeof value !== 'string') throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `${key}: ожидается строка`, { param: key });
  return value;
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  if (!hasOwn(args, key) || args[key] === undefined) return undefined;
  const value = args[key];
  if (typeof value !== 'boolean') throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `${key}: ожидается boolean`, { param: key });
  return value;
}

/** `slideIds?`: non-empty array of unique non-empty strings; else `E400`. */
function optionalSlideIds(args: Record<string, unknown>): string[] | undefined {
  if (!hasOwn(args, 'slideIds') || args['slideIds'] === undefined) return undefined;
  const raw = args['slideIds'];
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'slideIds: ожидается непустой массив строк', { param: 'slideIds' });
  }
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string' || item === '') {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'slideIds: ожидается массив непустых строк', { param: 'slideIds' });
    }
    if (seen.has(item)) throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `slideIds: идентификатор «${item}» повторяется`, { param: 'slideIds' });
    seen.add(item);
  }
  return [...seen];
}

const BASE_HASH_RE = /^[0-9a-f]{64}$/;
/** Maximum size of `source` in `prs_slide_source_put` (2 MiB of UTF-8). */
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;
/** Maximum number of ops in one `prs_slide_patch` batch. */
const MAX_PATCH_OPS = 64;

/** `baseHash`: required string of 64 lowercase hex chars; else `E400`. */
function requireBaseHash(args: Record<string, unknown>): string {
  const value = args['baseHash'];
  if (typeof value !== 'string' || !BASE_HASH_RE.test(value)) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'baseHash: ожидается строка ^[0-9a-f]{64}$ (sha256 канонического исходника)', {
      param: 'baseHash',
    });
  }
  return value;
}

/** `ops`: non-empty array of at most 64 operations; the ops themselves are validated by `applyOps` (E014…). */
function requireOps(args: Record<string, unknown>): unknown[] {
  const value = args['ops'];
  if (!Array.isArray(value) || value.length === 0) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'ops: ожидается непустой массив операций', { param: 'ops' });
  }
  if (value.length > MAX_PATCH_OPS) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `ops: не более ${MAX_PATCH_OPS} операций за один патч`, {
      param: 'ops',
      max: MAX_PATCH_OPS,
    });
  }
  return value;
}

/** `source`: string of at most 2 MiB (UTF-8); else `E400`. */
function requireSource(args: Record<string, unknown>): string {
  const value = args['source'];
  if (typeof value !== 'string') {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'source: ожидается строка', { param: 'source' });
  }
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes > MAX_SOURCE_BYTES) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `source: не больше ${MAX_SOURCE_BYTES} байт (получено ${bytes})`, {
      param: 'source',
      maxBytes: MAX_SOURCE_BYTES,
    });
  }
  return value;
}

/**
 * Busy rule of UI mutations: running agent (status fallback), the session's
 * busy flag, or a T5.2 `gitBusy` version operation of this deck. The `E403`
 * details carry `sessionId` for the agent case and `{deckId, gitBusy}` for the
 * version lock.
 */
function assertNotBusy(service: DeckService, sessionId: string, agentRunning: boolean, command: string, deckId: string): void {
  if (agentRunning || service.isBusy(sessionId)) {
    throw new HostError(PRS_ERROR_CODES.BUSY, `агент работает: команда «${command}» недоступна, пока сессия занята`, { sessionId });
  }
  if (service.isGitBusy(deckId)) {
    const active = service.getState().gitBusy;
    const action = active !== null && active.deckId === deckId ? active.action : null;
    throw new HostError(
      PRS_ERROR_CODES.BUSY,
      `выполняется операция с версиями: ${action === null ? 'история' : gitBusyActionLabel(action)}`,
      { deckId, ...(action !== null ? { gitBusy: action } : {}) },
    );
  }
}

/**
 * Executes one UI command without DSH: parses `rawInput` JSON, validates the
 * arguments (`E400`), applies the busy rule (`E403` for the UI mutations
 * `prs_deck_build`, `prs_export_run`, `prs_slide_patch`, `prs_slide_source_put`),
 * calls the matching `DeckService` method / editing helper and records
 * `lastOperation` for every attempt (including errors). Never throws.
 */
export async function runUiCommand(
  service: DeckService,
  name: string,
  rawInput: string,
  sessionId: string,
  agentRunning = false,
): Promise<Envelope> {
  // T5.2: the seven history/variant commands live in `host/history.ts`; they
  // parse/validate their own arguments, check busy/gitBusy, run git and record
  // `lastOperation` themselves.
  if (isHistoryCommandName(name)) {
    return runHistoryCommand(service, name, rawInput, sessionId, agentRunning);
  }
  let env: Envelope = toEnvelope(new HostError(PRS_ERROR_CODES.INTERNAL, 'команда не выполнена'));
  let deckId: string | undefined;
  const commandName = typeof name === 'string' ? name : String(name);
  try {
    if (!isUiCommandName(name)) throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `неизвестная команда «${commandName}»`);
    const args = parseArgsObject(rawInput);
    if (typeof args['deckId'] === 'string') deckId = args['deckId'];
    switch (name) {
      case 'prs_decks_list': {
        checkKeys(args, [], []);
        env = await service.listDecks();
        break;
      }
      case 'prs_deck_open': {
        checkKeys(args, ['deckId'], []);
        const id = requireString(args, 'deckId');
        deckId = id;
        env = await service.openDeck(id);
        break;
      }
      case 'prs_deck_build': {
        checkKeys(args, ['deckId'], []);
        const id = requireString(args, 'deckId');
        deckId = id;
        assertNotBusy(service, sessionId, agentRunning, name, id);
        env = await service.buildDeck(id);
        break;
      }
      case 'prs_slide_render': {
        checkKeys(args, ['deckId', 'slideId'], []);
        const id = requireString(args, 'deckId');
        const slideId = requireString(args, 'slideId');
        deckId = id;
        env = await service.renderSlide({ deckId: id, slideId, png: false });
        break;
      }
      case 'prs_lint_run': {
        checkKeys(args, ['deckId'], ['slideIds']);
        const id = requireString(args, 'deckId');
        deckId = id;
        const slideIds = optionalSlideIds(args);
        env = await service.lintRun({ deckId: id, ...(slideIds !== undefined ? { slideIds } : {}) });
        break;
      }
      case 'prs_export_run': {
        checkKeys(args, ['deckId', 'targets'], ['allowErrors']);
        const id = requireString(args, 'deckId');
        deckId = id;
        const targets = normalizeTargets(args['targets']);
        const allowErrors = optionalBoolean(args, 'allowErrors');
        assertNotBusy(service, sessionId, agentRunning, name, id);
        env = await service.exportRun({ deckId: id, targets, ...(allowErrors !== undefined ? { allowErrors } : {}) });
        break;
      }
      case 'prs_slide_source_get': {
        checkKeys(args, ['deckId', 'slideId'], []);
        const id = requireString(args, 'deckId');
        const slideId = requireString(args, 'slideId');
        deckId = id;
        env = readSlideForEdit(service, { deckId: id, slideId });
        break;
      }
      case 'prs_slide_preview': {
        checkKeys(args, ['deckId', 'slideId'], []);
        const id = requireString(args, 'deckId');
        const slideId = requireString(args, 'slideId');
        deckId = id;
        env = await previewSlide(service, { deckId: id, slideId });
        break;
      }
      case 'prs_slide_patch': {
        checkKeys(args, ['deckId', 'slideId', 'ops', 'baseHash'], []);
        const id = requireString(args, 'deckId');
        const slideId = requireString(args, 'slideId');
        const ops = requireOps(args);
        const baseHash = requireBaseHash(args);
        deckId = id;
        // Order fixed by T4.1 §1: args → resolveDeck (E407/E401) → busy (E403) → queue.
        const resolved = service.resolveDeck(id);
        if (!resolved.ok) {
          env = resolved;
          break;
        }
        assertNotBusy(service, sessionId, agentRunning, name, id);
        env = await applySlideOps(service, { deckId: id, slideId, ops, baseHash });
        if (env.ok) {
          // T5.1 D6: only a successful manual edit (code editor or canvas via these two
          // commands) (re)starts the 60 s manual autocommit timer.
          try {
            service.noteManualEdit(id);
          } catch {
            // Autocommit bookkeeping must never mask a successful edit.
          }
        }
        break;
      }
      case 'prs_slide_source_put': {
        checkKeys(args, ['deckId', 'slideId', 'source', 'baseHash'], []);
        const id = requireString(args, 'deckId');
        const slideId = requireString(args, 'slideId');
        const source = requireSource(args);
        const baseHash = requireBaseHash(args);
        deckId = id;
        const resolved = service.resolveDeck(id);
        if (!resolved.ok) {
          env = resolved;
          break;
        }
        assertNotBusy(service, sessionId, agentRunning, name, id);
        env = await putSlideSource(service, { deckId: id, slideId, source, baseHash });
        if (env.ok) {
          try {
            service.noteManualEdit(id);
          } catch {
            // Autocommit bookkeeping must never mask a successful edit.
          }
        }
        break;
      }
    }
  } catch (error) {
    env = toEnvelope(error);
  }

  try {
    service.noteOperation({
      op: commandName,
      ...(deckId !== undefined ? { deckId } : {}),
      ok: env.ok,
      ...(env.ok ? {} : { errorCode: env.error.code }),
    });
  } catch {
    // State bookkeeping must never mask the command result.
  }
  return env;
}

/**
 * Registers the seventeen UI commands on `ctx.commands`; every registration is owned by
 * `ctx.effect`, so unloading the plugin disposes all commands. Handlers never
 * throw: the envelope is serialized into `text` and `kind` mirrors `ok`.
 */
export function registerUiCommands(ctx: unknown, service: DeckService): void {
  const host = ctx as UiCommandsHost;
  for (const name of UI_COMMAND_NAMES) {
    host.effect(
      () =>
        host.commands.register({
          name,
          description: COMMAND_DESCRIPTIONS[name],
          recordInput: false,
          async handler(invocation: UiCommandInvocation): Promise<UiCommandResult> {
            const agent = invocation?.agent;
            const sessionId = typeof agent?.id === 'string' ? agent.id : '';
            const agentRunning = agent?.status === 'running';
            const rawInput = typeof invocation?.rawInput === 'string' ? invocation.rawInput : '';
            let env: Envelope;
            try {
              env = await runUiCommand(service, name, rawInput, sessionId, agentRunning);
            } catch (error) {
              env = toEnvelope(error);
            }
            let text: string;
            try {
              text = JSON.stringify(env);
            } catch (error) {
              const fallback = toEnvelope(error);
              return { kind: 'error', text: JSON.stringify(fallback) };
            }
            return env.ok ? { kind: 'success', text } : { kind: 'error', text };
          },
        }),
      'prs: command ' + name,
    );
  }
}
