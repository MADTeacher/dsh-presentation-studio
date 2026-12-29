/**
 * Plugin-local error codes and the unified envelope helpers (T2.1).
 *
 * The `E4xx` range is free in `@prs/core` (README «Коды ошибок»); the plugin codes
 * live here and are NOT added to core's `ERROR_CODES`. Core errors
 * (`PresentationError`, `E0xx–E6xx`) keep their codes and fields through
 * `toEnvelope`.
 *
 * @module host/errors
 */

import type { Envelope, PrsError } from './contracts.js';

/**
 * Plugin-local codes:
 * - `E400 INVALID_ARGUMENT` — bad tool/command arguments, invalid JSON, extra key, wrong type/range;
 * - `E401 DECK_NOT_FOUND` — no directory or no `deck.yaml` under `decksRoot`;
 * - `E402 SLIDE_NOT_FOUND` — slide id not found in the deck;
 * - `E403 BUSY` — a UI mutation while the session's agent is running;
 * - `E404 GUIDE_NOT_FOUND` — unknown guide topic (T2.2);
 * - `E405 UNSUPPORTED` — operation not available in v1/stage 2;
 * - `E406 NO_AGENT` — `/prs_selection_set` without a live agent/session (T2.4);
 * - `E407 PATH_FORBIDDEN` — unsafe deckId/path (not a slug, absolute, `..`, symlink escape);
 * - `E408 NO_SELECTION` — `selection_get` before any selection was sent;
 * - `E409 STALE_SOURCE` — a UI edit was based on an outdated slide source (`baseHash` mismatch);
 * - `E410 INTERNAL` — unexpected exception (short message, no stack).
 *
 * T5.1 (git in a deck, SPEC §16; plugin-local, core does not use `E4xx`):
 * - `E411 GIT_UNAVAILABLE` — git is not installed / cannot be started (`ENOENT`):
 *   history and variants are off (T5.2), autocommits are skipped silently, the
 *   deck still opens and edits (`state.git.available === false`);
 * - `E412 GIT_FAILED` — git exists but the operation failed, `.git` is broken,
 *   the repository toplevel does not match the deck root, or a checkout failed;
 * - `E413 REVISION_NOT_FOUND` — unknown commit or branch (T5.2);
 * - `E414 BRANCH_EXISTS` — `variant/<name>` already exists (T5.2).
 */
export const PRS_ERROR_CODES = {
  INVALID_ARGUMENT: 'E400',
  DECK_NOT_FOUND: 'E401',
  SLIDE_NOT_FOUND: 'E402',
  BUSY: 'E403',
  GUIDE_NOT_FOUND: 'E404',
  UNSUPPORTED: 'E405',
  NO_AGENT: 'E406',
  PATH_FORBIDDEN: 'E407',
  NO_SELECTION: 'E408',
  STALE_SOURCE: 'E409',
  INTERNAL: 'E410',
  GIT_UNAVAILABLE: 'E411',
  GIT_FAILED: 'E412',
  REVISION_NOT_FOUND: 'E413',
  BRANCH_EXISTS: 'E414',
} as const;

export type PrsErrorCode = (typeof PRS_ERROR_CODES)[keyof typeof PRS_ERROR_CODES];

/** An expected host error: `Error` with a plugin/core code and optional structured details. */
export class HostError extends Error {
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'HostError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** Success envelope: `{ok:true, ...payload}`; an omitted payload gives `{ok:true}`. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- the contract default payload is `{}`
export function ok<T extends object = {}>(payload?: T): Envelope<T> {
  return { ok: true, ...(payload ?? ({} as T)) } as Envelope<T>;
}

/** Error envelope with a plugin/core code; the third argument is `error.details`. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- the contract default payload is `{}`
export function fail<T extends object = {}>(code: string, message: string, details?: Record<string, unknown>): Envelope<T> {
  const error: PrsError = { code, message };
  if (details !== undefined) error.details = details;
  return { ok: false, error } as Envelope<T>;
}

const CODE_RE = /^E\d{3}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Converts an error to the envelope `PrsError`:
 * - `HostError` → its own code/message/details;
 * - any error with `code` matching `/^E\d{3}$/` and a string `message` (core
 *   `PresentationError` included) → `code`/`message`/`file?`/`line?`/`column?`/`details?`;
 * - anything else → `E410` with `'внутренняя ошибка: ' + reason` (no stack).
 */
export function toPrsError(error: unknown): PrsError {
  if (error instanceof HostError) {
    const out: PrsError = { code: error.code, message: error.message };
    if (error.details !== undefined) out.details = { ...error.details };
    return out;
  }
  if (typeof error === 'object' && error !== null) {
    const candidate = error as {
      code?: unknown;
      message?: unknown;
      file?: unknown;
      line?: unknown;
      column?: unknown;
      details?: unknown;
    };
    if (typeof candidate.code === 'string' && CODE_RE.test(candidate.code) && typeof candidate.message === 'string') {
      const out: PrsError = { code: candidate.code, message: candidate.message };
      if (typeof candidate.file === 'string') out.file = candidate.file;
      if (typeof candidate.line === 'number' && Number.isFinite(candidate.line)) out.line = candidate.line;
      if (typeof candidate.column === 'number' && Number.isFinite(candidate.column)) out.column = candidate.column;
      if (isPlainRecord(candidate.details)) out.details = candidate.details;
      return out;
    }
  }
  let reason: string;
  if (error instanceof Error) reason = error.message;
  else if (isPlainRecord(error) && typeof error['message'] === 'string') reason = error['message'];
  else reason = String(error);
  return { code: PRS_ERROR_CODES.INTERNAL, message: `внутренняя ошибка: ${reason}` };
}

/**
 * Converts any thrown value to an error envelope. Expected errors are returned,
 * never thrown: tools/commands catch and call this helper.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- the contract default payload is `{}`
export function toEnvelope<T extends object = {}>(error: unknown): Envelope<T> {
  return { ok: false, error: toPrsError(error) } as Envelope<T>;
}
