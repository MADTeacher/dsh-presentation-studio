/**
 * Barrel of the Presentation Studio selection bridge (T2.4).
 *
 * Public contract for the root `apply` (`registerBridge`), the DSH command
 * handler and the T2.5 contract tests (`sendSelection`, `runSelectionCommand`,
 * `buildSelectionMessage`, `buildSelectionText`, `SELECTION_COMMAND` and the
 * structural types). It imports no `@deepseek-ai/*`; `agent`, `ctx` and the
 * command invocation are typed structurally.
 *
 * @module host/bridge
 */

export {
  SELECTION_COMMAND,
  SELECTION_COMMAND_DESCRIPTION,
  registerBridge,
  runSelectionCommand,
  sessionSelectionForAgent,
  sendSelection,
} from './selection.js';
export type {
  BridgeAgent,
  BridgeHost,
  SelectionCommandDefinition,
  SelectionCommandInvocation,
  SelectionCommandResult,
  SelectionSetResult,
  SelectionSessionLike,
  SelectionToolAgent,
} from './selection.js';

export {
  MAX_SELECTION_ID_LENGTH,
  MAX_SELECTION_TEXT_IDS,
  buildSelectionMessage,
  buildSelectionText,
  parseSelectionText,
} from './message.js';
export type { ParsedSelectionText, SelectionMessage, SelectionMessageInput, SelectionMessageTextBlock, UserMessageLike } from './message.js';

export type { Envelope, Selection } from '../contracts.js';
export type { DeckService } from '../service.js';
