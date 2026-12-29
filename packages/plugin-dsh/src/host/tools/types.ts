/**
 * Structural tool types of Presentation Studio (T2.2). They mirror the DSH
 * 0.4.0-rc.1 host contract (`ToolDefinition` / `ToolOutputDefinition`) without
 * importing `@deepseek-ai/*`: the real Cordis `ctx` and the light fakes of the
 * contract tests both fit these shapes.
 *
 * @module host/tools/types
 */

import type { Op } from '@prs/core';

import type { Envelope, ExportTarget } from '../contracts.js';

/** JSON-serializable value (structural mirror of the DSH `JsonValue`). */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** Text content block returned by `output.render` (DSH renders it as tool output). */
export interface ToolTextBlock {
  readonly type: 'text';
  readonly text: string;
}

/**
 * Output definition shared by every tool: a JSON-serializable value with an
 * object schema and a JSON text rendering. Errors are rendered the same way.
 */
export interface ToolOutput {
  readonly schema: { readonly type: 'object' };
  render(args: unknown, value: unknown): ToolTextBlock[];
}

/** Durable session read surface exposed by DSH `Agent.session` (structural subset). */
export interface ToolSessionLike {
  deriveMessages?(): readonly unknown[];
  snapshotEvents?(): readonly unknown[];
  readEvents?(): Promise<readonly unknown[]>;
}

/**
 * Minimal run context an `execute` implementation may read. Every field is
 * optional, so the real DSH `ToolRunContext` (with `agent`, `signal`, `callId`,
 * …) and the light test fake `{agent, signal}` both satisfy it. T5.1 reads
 * `exec.agent.id` to attribute a successful mutating tool to the agent session
 * for the end-of-turn `agent:` autocommit (D5); calls without `exec` still work.
 */
export interface ToolRunContext {
  readonly agent?: { readonly id?: string | undefined; readonly session?: ToolSessionLike | null | undefined } | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * One agent tool, assignable to DSH `ToolDefinition`:
 * `{ name, description, parameters, output: { schema, render }, execute(args, exec) }`.
 * `execute` never throws expected errors: it returns the unified `Envelope`.
 */
export interface PresentationTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: ToolOutput;
  execute(args: unknown, exec?: ToolRunContext): Promise<Envelope>;
}

/* -------------------------------------------------------------------------- */
/* Validated tool arguments (output of validate.ts, input of the handlers)     */
/* -------------------------------------------------------------------------- */

export interface DeckCreateInput {
  readonly title: string;
  readonly slug?: string | undefined;
  readonly theme?: string | undefined;
}

export interface DeckOnlyInput {
  readonly deckId: string;
}

export interface SlideReadInput {
  readonly deckId: string;
  readonly slideId: string;
  readonly withSource?: boolean | undefined;
}

export interface SlideCreateInput {
  readonly deckId: string;
  readonly layout: string;
  readonly after?: string | undefined;
  readonly title?: string | undefined;
}

export interface SlidePatchInput {
  readonly deckId: string;
  readonly slideId: string;
  readonly ops: Op[];
}

export interface SlideDeleteInput {
  readonly deckId: string;
  readonly slideId: string;
}

export interface DeckReorderInput {
  readonly deckId: string;
  readonly order: string[];
}

export interface LintRunInput {
  readonly deckId: string;
  readonly slideIds?: string[] | undefined;
}

export interface SlideRenderInput {
  readonly deckId: string;
  readonly slideId: string;
  /** PNG width, already defaulted to 768 (integer 1..3840). */
  readonly width: number;
}

export interface ExportRunInput {
  readonly deckId: string;
  readonly targets: ExportTarget[];
  readonly allowErrors?: boolean | undefined;
}

export interface GuideReadInput {
  readonly topic: string;
}

export type IngestKind = 'md' | 'docx' | 'pdf' | 'url' | 'text';

export interface IngestSourceInput {
  readonly kind: IngestKind;
  readonly path?: string | undefined;
  readonly url?: string | undefined;
  readonly text?: string | undefined;
}

export interface IngestPrepareInput {
  readonly source: IngestSourceInput;
  readonly deckId?: string | undefined;
}

export interface IngestReadInput {
  readonly ingestId: string;
  readonly sectionIdx: number;
}

export interface OutlineWriteInput {
  readonly deckId: string;
  readonly markdown: string;
}

export interface ThemeSetInput {
  readonly deckId: string;
  readonly theme: string;
}

export interface HighlightSetInput {
  readonly deckId: string;
  readonly slideId: string;
  readonly elementIds: string[];
}
