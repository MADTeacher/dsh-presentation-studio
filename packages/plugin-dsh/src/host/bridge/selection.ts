/**
 * Selection operation of the Presentation Studio bridge (T2.4; SPEC §10–§12).
 *
 * `sendSelection(service, agent, args)` is the single implementation of
 * `/prs_selection_set` (UI) and is called by `runSelectionCommand` (the DSH
 * command handler). It validates in a fixed order — arguments (`E400`), agent
 * (`E406`), deck (`E407`/`E401`), slide (`E402`), elements (`E400`), busy
 * (`E403`) — then builds the identified user message, calls `agent.inject`
 * FIRST, records the selection only after a successful injection (`E410`
 * otherwise), notes the operation and returns `{ok:true, selection,
 * injected:true, wakes:false}`.
 *
 * `agent.inject` does not wake the agent: an idle agent sees the message on its
 * next user message; the UI says so. No waking API is called and no agent tool
 * is invoked here — the tools read/write the state this bridge fills. Busy
 * applies to this UI mutation only; agent tools keep working while the agent
 * runs.
 *
 * Expected errors are returned as envelopes, never thrown.
 *
 * @module host/bridge/selection
 */

import { DATA_ID_PATTERN, isDomPathId, readDeck, resolveDomPathId } from '@prs/core';
import type { LoadedSlide } from '@prs/core';

import type { Envelope, Selection, SelectionTarget } from '../contracts.js';
import { HostError, PRS_ERROR_CODES, toEnvelope } from '../errors.js';
import type { DeckService } from '../service.js';
import { buildSelectionMessage, parseSelectionText } from './message.js';
import type { UserMessageLike } from './message.js';
import type { ParsedSelectionText } from './message.js';

/** Name of the UI command registered by `registerBridge`. */
export const SELECTION_COMMAND = 'prs_selection_set';

/** Command description shown to DSH (English, short). */
export const SELECTION_COMMAND_DESCRIPTION = 'Send the selected slide elements to the agent context (Presentation Studio UI)';

/**
 * Structural agent accepted by `sendSelection`: DSH `Agent` satisfies it
 * (`id` is the session id, `status` is `'idle' | 'running'`, `inject(message)`
 * queues context for the next pre-step without waking the driver).
 */
export interface BridgeAgent {
  readonly id: string;
  readonly status?: string | undefined;
  inject(message: UserMessageLike): void | Promise<void>;
}

/**
 * Durable session read surface used by `selection_get` (T8.x): a real DSH
 * `Agent.session` provides `deriveMessages()` and `snapshotEvents()`; tests
 * may provide either. Structural, so no `@deepseek-ai/*` import is needed.
 */
export interface SelectionSessionLike {
  deriveMessages?(): readonly unknown[];
  snapshotEvents?(): readonly unknown[];
  readEvents?(): Promise<readonly unknown[]>;
}

/** Structural agent passed by the tool executor to `selection_get`. */
export interface SelectionToolAgent {
  readonly id?: string | undefined;
  readonly session?: SelectionSessionLike | null | undefined;
}

/** Success payload of `sendSelection`/`runSelectionCommand`: `wakes` is always `false` (inject does not wake). */
export interface SelectionSetResult {
  readonly selection: Selection;
  readonly injected: true;
  readonly wakes: false;
}

/** Minimal invocation shape read by the command handler (DSH `CommandInvocation` satisfies it). */
export interface SelectionCommandInvocation {
  readonly agent?: BridgeAgent | null | undefined;
  readonly rawInput?: unknown;
}

/** Result of the `/prs_selection_set` handler: `kind` mirrors the envelope's `ok`. */
export interface SelectionCommandResult {
  readonly kind: 'success' | 'error';
  readonly text: string;
}

/** Minimal command definition passed to `ctx.commands.register`. */
export interface SelectionCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly recordInput: false;
  readonly handler: (invocation: SelectionCommandInvocation) => Promise<SelectionCommandResult>;
}

/** Minimal host context used by `registerBridge` (real Cordis `ctx` and test fakes satisfy it). */
export interface BridgeHost {
  on(event: 'api-session/status', listener: (sessionId: unknown, running: unknown) => void): () => void;
  on(event: 'agent/disposed', listener: (payload: unknown) => void): () => void;
  readonly commands: { register(definition: SelectionCommandDefinition): () => void };
  effect(callback: () => unknown, label?: string): unknown;
}

/** Addressable elements of a parsed slide: `slide.parsed.elements` with an id and `slide.elements`. */
type AddressableSlide = Pick<LoadedSlide, 'parsed' | 'elements'>;

const ALLOWED_KEYS: ReadonlySet<string> = new Set(['deckId', 'slideId', 'elementIds']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Plain JSON object: null-prototype or `Object.prototype`, not an array/class instance/Date. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function reasonOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (isRecord(error) && typeof error['message'] === 'string') return error['message'];
  return String(error);
}

/**
 * Step 1 of the contract: plain object, only `{deckId, slideId, elementIds}`,
 * non-empty string deck/slide, `elementIds` an array of non-empty strings.
 * Emptiness, limit, duplicates and element existence are checked later in the
 * contract order (after deck/slide resolution).
 */
function checkArgsShape(args: unknown): { readonly deckId: string; readonly slideId: string; readonly elementIds: string[] } {
  if (!isPlainRecord(args)) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'аргументы: ожидается JSON-объект {deckId, slideId, elementIds}', { param: 'args' });
  }
  for (const key of Object.keys(args)) {
    if (!ALLOWED_KEYS.has(key)) throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `лишний аргумент «${key}»`, { key });
  }
  for (const key of ALLOWED_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `не хватает обязательного аргумента «${key}»`, { key });
    }
  }
  const deckId = args['deckId'];
  if (typeof deckId !== 'string' || deckId.trim() === '') {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'deckId: ожидается непустая строка', { param: 'deckId' });
  }
  const slideId = args['slideId'];
  if (typeof slideId !== 'string' || slideId.trim() === '') {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'slideId: ожидается непустая строка', { param: 'slideId' });
  }
  const elementIds = args['elementIds'];
  if (!Array.isArray(elementIds)) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'elementIds: ожидается массив непустых строк', { param: 'elementIds' });
  }
  for (let index = 0; index < elementIds.length; index += 1) {
    const id: unknown = elementIds[index];
    if (typeof id !== 'string' || id === '') {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'elementIds: ожидается массив непустых строк', { param: 'elementIds', index });
    }
  }
  return { deckId, slideId, elementIds: elementIds as string[] };
}

/** All addressable ids of a slide: parsed elements with a non-empty id plus `slide.elements`. */
function addressableIds(slide: AddressableSlide): Set<string> {
  const ids = new Set<string>();
  for (const element of slide.parsed.elements) {
    if (typeof element.id === 'string' && element.id !== '') ids.add(element.id);
  }
  for (const element of slide.elements) {
    if (typeof element.id === 'string' && element.id !== '') ids.add(element.id);
  }
  return ids;
}

/** Text of a user message produced by the Presentation Studio selection bridge, or `null`. */
function selectionTextOfMessage(message: unknown): string | null {
  if (!isRecord(message)) return null;
  if (message['role'] !== 'user') return null;
  const source = message['source'];
  if (!isRecord(source) || source['kind'] !== 'presentation-studio') return null;
  const content = message['content'];
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') texts.push(block['text']);
  }
  return texts.length > 0 ? texts.join('\n') : null;
}

function selectionFromParsed(service: DeckService, sessionId: string, parsed: ParsedSelectionText, at: number): Selection {
  const targets: SelectionTarget[] = [];
  try {
    const resolved = service.resolveDeck(parsed.deckId);
    if (resolved.ok) {
      const deck = readDeck(resolved.root);
      const slide = deck.slides.find((item) => item.id === parsed.slideId);
      if (slide !== undefined) {
        const available = addressableIds(slide);
        for (const id of parsed.elementIds) {
          if (available.has(id)) continue;
          if (!isDomPathId(id)) continue;
          const el = resolveDomPathId(slide.parsed, id);
          if (el === null) continue;
          targets.push({
            id,
            tag: el.tag,
            kind: el.kind,
            sourceRange: { start: el.range.start, end: el.range.end },
            ...(el.class !== undefined ? { class: el.class } : {}),
          });
        }
      }
    }
  } catch {
    // The deck may have been moved or deleted since the selection was sent;
    // the ids themselves still come from durable session history.
  }
  return {
    sessionId,
    deckId: parsed.deckId,
    slideId: parsed.slideId,
    elementIds: [...parsed.elementIds],
    ...(targets.length > 0 ? { targets } : {}),
    at,
  };
}

/**
 * Rebuilds the latest selection sent in the agent's own session from durable
 * history (`deriveMessages()`, falling back to `snapshotEvents()` /
 * `readEvents()`). This keeps `selection_get` working after a plugin reload or
 * DSH restart, when the in-memory host state has been reset but the injected
 * selection message is still part of the session context.
 */
export async function sessionSelectionForAgent(
  service: DeckService,
  agent: SelectionToolAgent | null | undefined,
): Promise<Selection | null> {
  if (agent === null || agent === undefined || typeof agent !== 'object') return null;
  const sessionId = typeof agent.id === 'string' && agent.id !== '' ? agent.id : '';
  const session = agent.session;
  if (session === null || session === undefined) return null;
  let messages: readonly unknown[] | null = null;
  try {
    if (typeof session.deriveMessages === 'function') {
      const derived = session.deriveMessages();
      if (Array.isArray(derived)) messages = derived;
    }
  } catch {
    messages = null;
  }
  if (messages === null) {
    try {
      let events: readonly unknown[] | null = null;
      if (typeof session.snapshotEvents === 'function') {
        const snapshot = session.snapshotEvents();
        if (Array.isArray(snapshot)) events = snapshot;
      } else if (typeof session.readEvents === 'function') {
        const read = await session.readEvents();
        if (Array.isArray(read)) events = read;
      }
      if (events !== null) {
        const collected: unknown[] = [];
        for (const event of events) {
          if (isRecord(event) && event['type'] === 'user/message') collected.push(event['data']);
        }
        messages = collected;
      }
    } catch {
      messages = null;
    }
  }
  if (messages === null) return null;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const text = selectionTextOfMessage(messages[index]);
    if (text === null) continue;
    const parsed = parseSelectionText(text);
    if (parsed === null) continue;
    return selectionFromParsed(service, sessionId !== '' ? sessionId : 'unknown', parsed, Date.now());
  }
  return null;
}

/**
 * Sends a selection to the agent: validates, injects the identified user
 * message (does NOT wake), records the selection and notes the operation.
 * Returns an envelope for every expected/unexpected failure; never throws.
 *
 * Order matters for the contract: `agent.inject` runs before
 * `service.recordSelection`; if injection throws, the previous selection stays.
 */
export async function sendSelection(
  service: DeckService,
  agent: BridgeAgent | null | undefined,
  args: unknown,
): Promise<Envelope<SelectionSetResult>> {
  try {
    // 1. Arguments: plain object, keys, types, non-emptiness.
    const { deckId, slideId, elementIds } = checkArgsShape(args);

    // 2. The exact agent of the session that received the command.
    if (
      agent === null ||
      agent === undefined ||
      typeof agent.id !== 'string' ||
      agent.id === '' ||
      typeof agent.inject !== 'function'
    ) {
      throw new HostError(PRS_ERROR_CODES.NO_AGENT, 'нет активного агента/сессии: выборку некому отправить');
    }
    const sessionId = agent.id;

    // 3. Deck slug/path/existence (E407 / E401).
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) return resolved;

    // 4. Read the deck and find the slide (E402).
    let slide: LoadedSlide | undefined;
    try {
      const deck = readDeck(resolved.root);
      slide = deck.slides.find((item) => item.id === slideId);
    } catch (error) {
      return toEnvelope<SelectionSetResult>(error);
    }
    if (slide === undefined) {
      throw new HostError(PRS_ERROR_CODES.SLIDE_NOT_FOUND, `слайд «${slideId}» не найден в деке «${deckId}»`);
    }

    // 5. Element list: non-empty, within the limit, unique, all addressable on this slide.
    if (elementIds.length === 0) {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'elementIds: пустая выборка — нечего отправлять', { reason: 'empty' });
    }
    // T2.6 minor: ids become part of the user message injected into the agent
    // context, so only canonical element ids are accepted (DATA_ID_PATTERN is
    // `^[a-z0-9][a-z0-9-]{0,63}$`: lower-case, digits, hyphens, ≤ 64 chars).
    // Anything else is rejected with E400 — no control characters, quotes,
    // spaces or prompt text can reach the model through this field.
    const invalidIds = elementIds.filter((id) => !DATA_ID_PATTERN.test(id));
    if (invalidIds.length > 0) {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `elementIds: недопустимый идентификатор элемента (ожидается ^[a-z0-9][a-z0-9-]{0,63}$)`, {
        reason: 'pattern',
        invalid: invalidIds.slice(0, 8),
      });
    }
    if (elementIds.length > service.maxSelectionElements) {
      throw new HostError(
        PRS_ERROR_CODES.INVALID_ARGUMENT,
        `elementIds: выбрано ${elementIds.length}, допустимо не больше ${service.maxSelectionElements}`,
        { reason: 'limit', count: elementIds.length, limit: service.maxSelectionElements },
      );
    }
    const seen = new Set<string>();
    const duplicates: string[] = [];
    for (const id of elementIds) {
      if (seen.has(id)) {
        if (!duplicates.includes(id)) duplicates.push(id);
      } else {
        seen.add(id);
      }
    }
    if (duplicates.length > 0) {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `elementIds: идентификаторы повторяются: ${duplicates.join(', ')}`, {
        reason: 'duplicate',
        duplicates,
      });
    }
    const available = addressableIds(slide);
    const unknown: string[] = [];
    const targets: SelectionTarget[] = [];
    for (const id of elementIds) {
      if (available.has(id)) continue;
      if (isDomPathId(id)) {
        const el = resolveDomPathId(slide.parsed, id);
        if (el !== null) {
          targets.push({
            id,
            tag: el.tag,
            kind: el.kind,
            sourceRange: { start: el.range.start, end: el.range.end },
            ...(el.class !== undefined ? { class: el.class } : {}),
          });
          continue;
        }
      }
      unknown.push(id);
    }
    if (unknown.length > 0) {
      throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, `неизвестные элементы слайда «${slideId}»: ${unknown.join(', ')}`, { unknown });
    }

    // 6. Busy: the host flag from api-session/status OR the invocation's agent.status.
    if (service.isBusy(sessionId) || agent.status === 'running') {
      throw new HostError(PRS_ERROR_CODES.BUSY, 'агент работает: выборку нельзя отправить, пока сессия занята', { sessionId });
    }

    // 7. Build the message, inject first, record only after a successful injection.
    const selection: Selection = {
      sessionId,
      deckId,
      slideId,
      elementIds: [...elementIds],
      ...(targets.length > 0 ? { targets } : {}),
      at: Date.now(),
    };
    const message = buildSelectionMessage(selection);
    try {
      await agent.inject(message);
    } catch (error) {
      throw new HostError(PRS_ERROR_CODES.INTERNAL, `не удалось передать выборку агенту: ${reasonOf(error)}`);
    }
    service.recordSelection(selection);
    try {
      service.noteOperation({ op: 'selection_set', deckId, ok: true });
    } catch {
      // State bookkeeping must never mask a selection that was already injected and recorded.
    }
    return { ok: true, selection, injected: true, wakes: false };
  } catch (error) {
    return toEnvelope<SelectionSetResult>(error);
  }
}

/** Parses command `rawInput` (JSON in `rawInput`): empty → `{}`, non-object/bad JSON → `E400`. */
function parseSelectionInput(rawInput: unknown): Record<string, unknown> {
  if (rawInput === undefined || rawInput === null) return {};
  if (typeof rawInput !== 'string') {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'rawInput: ожидается строка с JSON-аргументами');
  }
  const text = rawInput.trim();
  if (text === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'rawInput: невалидный JSON');
  }
  if (!isPlainRecord(parsed)) {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'rawInput: ожидается JSON-объект');
  }
  return parsed;
}

/**
 * Runs `/prs_selection_set`: parses `rawInput`, calls `sendSelection`, notes the
 * attempt (`lastOperation`: `selection_set`, success and errors alike) and never
 * throws. Success is also noted by `sendSelection` itself (direct callers get
 * the same `lastOperation`); the command layer adds the error attempts.
 */
export async function runSelectionCommand(
  service: DeckService,
  agent: BridgeAgent | null | undefined,
  rawInput: unknown,
): Promise<Envelope<SelectionSetResult>> {
  let env: Envelope<SelectionSetResult>;
  let deckId: string | undefined;
  try {
    const args = parseSelectionInput(rawInput);
    if (typeof args['deckId'] === 'string') deckId = args['deckId'];
    env = await sendSelection(service, agent, args);
  } catch (error) {
    env = toEnvelope<SelectionSetResult>(error);
  }
  try {
    service.noteOperation({
      op: 'selection_set',
      ...(deckId !== undefined ? { deckId } : {}),
      ok: env.ok,
      ...(env.ok ? {} : { errorCode: env.error.code }),
    });
  } catch {
    // lastOperation bookkeeping must never mask the command result.
  }
  return env;
}

/** Narrow a `{agent: {id}}`-shaped disposal payload without trusting the caller. */
function disposedAgentId(payload: unknown): string | undefined {
  const agent = isRecord(payload) ? payload['agent'] : undefined;
  const id = isRecord(agent) ? agent['id'] : undefined;
  return typeof id === 'string' && id !== '' ? id : undefined;
}

/**
 * Registers the selection bridge on the host context, every registration owned
 * by `ctx.effect`:
 * - `api-session/status` → `service.setBusy(sessionId, running === true)`;
 * - `agent/disposed` → `service.setBusy(agent.id, false)`;
 * - the UI command `prs_selection_set` (`recordInput: false`), handler →
 *   `runSelectionCommand` → `{kind, text: JSON.stringify(envelope)}`.
 *
 * The agent tools (`selection_get`, `highlight_set`, …) are NOT registered here
 * (T2.2); busy never blocks them. A throwing registration propagates to `apply`.
 */
export function registerBridge(ctx: unknown, service: DeckService): void {
  const host = ctx as BridgeHost;
  host.effect(
    () =>
      host.on('api-session/status', (sessionId: unknown, running: unknown) => {
        if (typeof sessionId === 'string' && sessionId !== '') service.setBusy(sessionId, running === true);
      }),
    'prs: busy status',
  );
  host.effect(
    () =>
      host.on('agent/disposed', (payload: unknown) => {
        const id = disposedAgentId(payload);
        if (id !== undefined) service.setBusy(id, false);
      }),
    'prs: busy disposed',
  );
  host.effect(
    () =>
      host.commands.register({
        name: SELECTION_COMMAND,
        description: SELECTION_COMMAND_DESCRIPTION,
        recordInput: false,
        async handler(invocation: SelectionCommandInvocation): Promise<SelectionCommandResult> {
          const agent = invocation?.agent;
          const rawInput = invocation?.rawInput;
          let env: Envelope<SelectionSetResult>;
          try {
            env = await runSelectionCommand(service, agent, rawInput);
          } catch (error) {
            env = toEnvelope<SelectionSetResult>(error);
          }
          let text: string;
          try {
            text = JSON.stringify(env);
          } catch (error) {
            return { kind: 'error', text: JSON.stringify(toEnvelope<SelectionSetResult>(error)) };
          }
          return env.ok ? { kind: 'success', text } : { kind: 'error', text };
        },
      }),
    'prs: selection command',
  );
}
