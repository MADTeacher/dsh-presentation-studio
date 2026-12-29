/**
 * Selection message injected into the agent context (T2.4; SPEC §10–§11).
 *
 * `agent.inject` expects an identified `UserMessage`-like object. We build it
 * locally (no `@deepseek-ai/*` dependency, no `createUserMessage` import):
 * `{id: randomUUID(), role: 'user', content: [{type: 'text', text}],
 * source: {kind: 'presentation-studio'}}`. The producer `kind` is
 * merge-extensible in DSH; no `form` fields are attached on purpose.
 *
 * The text is a single short paragraph with deck/slide/element ids only — no
 * slide source or HTML. The agent reads the structured selection with
 * `selection_get`; the text just explains what happened.
 *
 * @module host/bridge/message
 */

import { randomUUID } from 'node:crypto';

/**
 * T2.6 minor: the paragraph below is injected into the agent context as a user
 * message, so ids from the UI are untrusted text there. The builder itself is
 * defensive: every id is reduced to the `[a-z0-9-]` alphabet and at most 64
 * characters, and the list length is bounded. `sendSelection` additionally
 * rejects non-`DATA_ID_PATTERN` ids with E400 before this builder is called.
 */
export const MAX_SELECTION_ID_LENGTH = 64;
/** Hard cap on how many ids the model-facing paragraph will ever list. */
export const MAX_SELECTION_TEXT_IDS = 128;

/** `[a-z0-9-]`, at most 64 characters, never empty — safe inside the quoted paragraph. */
function textSafeId(value: unknown): string {
  const id = String(value == null ? '' : value)
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, MAX_SELECTION_ID_LENGTH);
  return id === '' ? '?' : id;
}

/** Input of `buildSelectionMessage`/`buildSelectionText`; a `Selection` also satisfies it. */
export interface SelectionMessageInput {
  readonly deckId: string;
  readonly slideId: string;
  readonly elementIds: readonly string[];
}

/** One text content block of the injected user message. */
export interface SelectionMessageTextBlock {
  readonly type: 'text';
  readonly text: string;
}

/**
 * Locally built user message for `agent.inject` (structural mirror of DSH
 * 0.4.0-rc.1 `UserMessage`: `id` is a plain UUID string, `role: 'user'`, text
 * content blocks, producer source).
 */
export interface SelectionMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly [SelectionMessageTextBlock];
  readonly source: { readonly kind: 'presentation-studio' };
}

/** Structural message type accepted by `BridgeAgent.inject` (alias of `SelectionMessage`). */
export type UserMessageLike = SelectionMessage;

/**
 * Model-facing text of the selection context. `deckId`/`slideId` are passed as
 * validated by `sendSelection`; ids keep the user's selection order. Every part
 * goes through `textSafeId` (length ≤ 64, `[a-z0-9-]` only; valid ids are
 * unchanged) and at most `MAX_SELECTION_TEXT_IDS` ids are listed, so even a
 * direct caller cannot inject arbitrary instructions or blow up the message.
 */
export function buildSelectionText(deckId: string, slideId: string, elementIds: readonly string[]): string {
  const list = (Array.isArray(elementIds) ? elementIds : []).slice(0, MAX_SELECTION_TEXT_IDS).map(textSafeId);
  return (
    `User selected elements in Presentation Studio — deck "${textSafeId(deckId)}", slide "${textSafeId(slideId)}": ` +
    `${list.join(', ')}. Call selection_get to read the structured selection; ` +
    'use highlight_set to point at elements in the canvas.'
  );
}

/** Parsed structured selection from the model-facing selection message. */
export interface ParsedSelectionText {
  readonly deckId: string;
  readonly slideId: string;
  readonly elementIds: string[];
}

const SELECTION_TEXT_RE =
  /^User selected elements in Presentation Studio — deck "([^"]+)", slide "([^"]+)": ([^.]*)\. Call selection_get\b/;
const SELECTION_TEXT_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Parses the message produced by {@link buildSelectionText} back into
 * `{deckId, slideId, elementIds}`. Returns `null` for anything that is not a
 * well-formed selection message. Used by `selection_get` to rebuild the
 * selection from durable session history after the plugin reloads.
 */
export function parseSelectionText(text: unknown): ParsedSelectionText | null {
  if (typeof text !== 'string') return null;
  const match = SELECTION_TEXT_RE.exec(text);
  if (match === null) return null;
  const deckId = match[1] ?? '';
  const slideId = match[2] ?? '';
  const listText = (match[3] ?? '').trim();
  if (deckId === '' || slideId === '') return null;
  if (listText === '') return null;
  const elementIds = listText.split(', ');
  if (elementIds.length > MAX_SELECTION_TEXT_IDS) return null;
  if (elementIds.some((id) => !SELECTION_TEXT_ID_RE.test(id))) return null;
  return { deckId, slideId, elementIds };
}

/**
 * Builds a fresh identified message for `agent.inject`: new `randomUUID()` on
 * every call, frozen content/source (and message), JSON-serializable.
 */
export function buildSelectionMessage(input: SelectionMessageInput): SelectionMessage {
  const text = buildSelectionText(input.deckId, input.slideId, input.elementIds);
  const block: SelectionMessageTextBlock = Object.freeze({ type: 'text' as const, text });
  const content = Object.freeze([block] as const);
  const source = Object.freeze({ kind: 'presentation-studio' as const });
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content,
    source,
  });
}
