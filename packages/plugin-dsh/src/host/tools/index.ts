/**
 * Agent tools of Presentation Studio (SPEC §12, T2.2): the 18 tool definitions
 * with their JSON Schemas, host handlers over `DeckService`, the temporary
 * guides and the prompt section.
 *
 * - `createPresentationTools(service)` builds the definitions without any DSH
 *   context — used by `registerPresentationTools` and by contract tests.
 * - `registerPresentationTools(ctx, service)` registers the 18 tools on
 *   `ctx.tools` and the `presentation-studio` prompt section on
 *   `ctx.systemPrompt`, every registration owned by `ctx.effect`. It imports no
 *   `@deepseek-ai/*`; `ctx` is typed structurally (`ToolsHost`).
 * - Expected errors are returned as envelopes (`{ok:false,error:{code,message,…}}`),
 *   never thrown: the model sees JSON and keeps the E-code. Tools never return
 *   `E403 BUSY` — busy applies to UI commands only; the agent's own tools work
 *   while the agent works.
 * - `ingest_prepare`, `ingest_read` and `outline_write` (T3.3, SPEC §13) call
 *   the deterministic ingest API of `@prs/core`: validation stays in
 *   `validate.ts` (E400), `deckId` goes through `service.resolveDeck`
 *   (E401/E407 before any write), core errors E500–E504 keep their code and
 *   details through `toEnvelope`. No slides, `deck.yaml` or `deck.json` are
 *   touched; `invalidateDeck` is not needed. `guide_read` serves the generated
 *   texts of `skill/guides/*` (T3.1).
 *
 * @module host/tools
 */

import { prepareIngest, readIngestSection, writeDeckOutline } from '@prs/core';
import type { IngestSource } from '@prs/core';

import type { Envelope } from '../contracts.js';
import { HostError, PRS_ERROR_CODES, fail, ok, toEnvelope } from '../errors.js';
import { sessionSelectionForAgent } from '../bridge/selection.js';
import type { DeckService } from '../service.js';
import { GUIDE_TOPICS, GUIDES, PROMPT_TEXT, readGuide } from './guides.js';
import { createSlide, deleteSlide, patchSlide, reorderDeck } from './mutations.js';
import { TOOL_NAMES, getToolSpec } from './schemas.js';
import type { ToolName } from './schemas.js';
import type { PresentationTool, ToolOutput, ToolRunContext, ToolTextBlock } from './types.js';
import {
  validateDeckCreate,
  validateDeckManifest,
  validateDeckReorder,
  validateExportRun,
  validateGuideRead,
  validateHighlightSet,
  validateIngestPrepare,
  validateIngestRead,
  validateLintRun,
  validateNoArgs,
  validateOutlineWrite,
  validateSlideCreate,
  validateSlideDelete,
  validateSlidePatch,
  validateSlideRead,
  validateSlideRender,
  validateThemeSet,
} from './validate.js';

/** Name of the prompt section registered on `ctx.systemPrompt` (temporary, T3.1 replaces the text). */
export const PROMPT_SECTION_NAME = 'presentation-studio';
/** Order of the prompt section (SPEC §14 / SPIKE-02: 9500). */
export const PROMPT_SECTION_ORDER = 9500;

/** `TOOL_NAMES` in the SPEC §12 table order (re-exported from `schemas.ts`). */
export { TOOL_NAMES };
export type { ToolName };
export { GUIDE_TOPICS, GUIDES, PROMPT_TEXT, readGuide };
export type { GuideResult, GuideTopic } from './guides.js';
export type { Envelope } from '../contracts.js';
export type { JsonValue, PresentationTool, ToolOutput, ToolRunContext, ToolTextBlock } from './types.js';

/** Shared output definition: JSON value, object schema, JSON text rendering (errors included). */
const TOOL_OUTPUT: ToolOutput = {
  schema: { type: 'object' },
  render(_args: unknown, value: unknown): ToolTextBlock[] {
    return [{ type: 'text', text: JSON.stringify(value) ?? 'null' }];
  },
};

/**
 * Tools whose successful run mutates the deck and therefore marks the deck for
 * the end-of-turn `agent:` autocommit (T5.1 D5): `deck_create` takes the deckId
 * from the result, the rest from the validated `args.deckId`. Read-only tools
 * and failed envelopes (`E4xx`/validation) never mark a deck.
 */
const AGENT_MUTATING_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  'deck_create',
  'slide_create',
  'slide_patch',
  'slide_delete',
  'deck_reorder',
  'theme_set',
  'export_run',
]);

/** Deck touched by a successful mutating tool (`deck_create` → result.deckId; others → args.deckId). */
function touchedDeckId(name: ToolName, args: unknown, env: Envelope): string | undefined {
  const raw = name === 'deck_create' ? (env as { deckId?: unknown }).deckId : (args as { deckId?: unknown } | null | undefined)?.deckId;
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
}

type ToolHandler = (service: DeckService, args: unknown, exec?: ToolRunContext) => Promise<Envelope>;

/**
 * One handler per tool: validate arguments (`E400`), call the host method and
 * return its envelope. Handlers throw only for unexpected failures; `execute`
 * converts those to `E410` via `toEnvelope`.
 */
const HANDLERS: Readonly<Record<ToolName, ToolHandler>> = {
  async deck_list(service, args) {
    validateNoArgs('deck_list', args);
    return service.listDecks();
  },

  async deck_create(service, args) {
    const input = validateDeckCreate(args);
    return service.createDeck({
      title: input.title,
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.theme !== undefined ? { theme: input.theme } : {}),
    });
  },

  async deck_manifest(service, args) {
    const input = validateDeckManifest(args);
    return service.getManifest(input.deckId);
  },

  async slide_read(service, args) {
    const input = validateSlideRead(args);
    return service.readSlide({
      deckId: input.deckId,
      slideId: input.slideId,
      ...(input.withSource !== undefined ? { withSource: input.withSource } : {}),
    });
  },

  async slide_create(service, args) {
    return createSlide(service, validateSlideCreate(args));
  },

  async slide_patch(service, args) {
    return patchSlide(service, validateSlidePatch(args));
  },

  async slide_delete(service, args) {
    return deleteSlide(service, validateSlideDelete(args));
  },

  async deck_reorder(service, args) {
    return reorderDeck(service, validateDeckReorder(args));
  },

  async lint_run(service, args) {
    const input = validateLintRun(args);
    return service.lintRun({
      deckId: input.deckId,
      ...(input.slideIds !== undefined ? { slideIds: input.slideIds } : {}),
    });
  },

  async slide_render(service, args) {
    const input = validateSlideRender(args);
    const rendered = await service.renderSlide({
      deckId: input.deckId,
      slideId: input.slideId,
      width: input.width,
      png: true,
    });
    if (!rendered.ok) return rendered;
    if (typeof rendered.pngPath !== 'string') {
      return toEnvelope(new HostError(PRS_ERROR_CODES.INTERNAL, `slide_render: PNG для слайда «${input.slideId}» не создан`));
    }
    // Only the path is returned to the model: the canvas HTML stays a UI/HTTP matter.
    return ok({ pngPath: rendered.pngPath });
  },

  async export_run(service, args) {
    const input = validateExportRun(args);
    const exported = await service.exportRun({
      deckId: input.deckId,
      targets: input.targets,
      ...(input.allowErrors !== undefined ? { allowErrors: input.allowErrors } : {}),
    });
    if (!exported.ok) return exported;
    // The model gets paths and page count; dir/htmlUrl/pdfPath details stay internal.
    return ok({ paths: exported.paths, pages: exported.pages });
  },

  async guide_read(service, args) {
    const input = validateGuideRead(args);
    return ok(readGuide(input.topic, service.maxGuideChars));
  },

  async ingest_prepare(service, args) {
    const input = validateIngestPrepare(args);
    let deckRoot: string | undefined;
    // `IngestSourceInput` allows `undefined` fields; core's `IngestSource` (exactOptionalPropertyTypes)
    // wants absent keys, so rebuild the object with only the field that was provided.
    const source: IngestSource = {
      kind: input.source.kind,
      ...(input.source.path !== undefined ? { path: input.source.path } : {}),
      ...(input.source.url !== undefined ? { url: input.source.url } : {}),
      ...(input.source.text !== undefined ? { text: input.source.text } : {}),
    };
    if (input.deckId !== undefined) {
      // E401/E407 before anything is written; resolved.root is the canonical deck root.
      const resolved = service.resolveDeck(input.deckId);
      if (!resolved.ok) return resolved;
      deckRoot = resolved.root;
    }
    return service.runExclusive(input.deckId ?? '@ingest', async () => {
      try {
        const prepared = await prepareIngest({
          source,
          decksRoot: service.decksRoot,
          ...(deckRoot !== undefined ? { deckRoot } : {}),
        });
        return ok(prepared);
      } catch (error) {
        return toEnvelope(error);
      }
    });
  },

  async ingest_read(service, args) {
    const input = validateIngestRead(args);
    try {
      // Read-only: no deck queue, no writes to the cache or the deck.
      return ok(await readIngestSection({ decksRoot: service.decksRoot, ingestId: input.ingestId, sectionIdx: input.sectionIdx }));
    } catch (error) {
      return toEnvelope(error);
    }
  },

  async outline_write(service, args) {
    const input = validateOutlineWrite(args);
    const resolved = service.resolveDeck(input.deckId);
    if (!resolved.ok) return resolved;
    const deckRoot = resolved.root;
    return service.runExclusive(input.deckId, async () => {
      try {
        return ok(await writeDeckOutline({ deckRoot, markdown: input.markdown }));
      } catch (error) {
        return toEnvelope(error);
      }
    });
  },

  async theme_set(service, args) {
    const input = validateThemeSet(args);
    return service.themeSet({ deckId: input.deckId, theme: input.theme });
  },

  async highlight_set(service, args) {
    const input = validateHighlightSet(args);
    return service.setHighlight({ deckId: input.deckId, slideId: input.slideId, elementIds: input.elementIds });
  },

  async selection_get(service, args, exec) {
    validateNoArgs('selection_get', args);
    // Prefer the selection recorded in this agent's own durable session history:
    // the in-memory state may have been reset by a plugin reload/DSH restart
    // while the injected selection message is still part of the context.
    const fromSession = await sessionSelectionForAgent(service, exec?.agent);
    const selection = fromSession !== null ? fromSession : service.getSelection();
    if (selection === null) {
      return fail(PRS_ERROR_CODES.NO_SELECTION, 'выборка ещё не отправлялась: отправьте элементы из панели «Презентации» в контекст агента');
    }
    return ok({ selection });
  },
};

/**
 * Builds the 18 tool definitions in the SPEC §12 order without any DSH context.
 * Every `execute` returns an `Envelope` and never throws: unexpected exceptions
 * become `E410 INTERNAL` through `toEnvelope`.
 */
export function createPresentationTools(service: DeckService): PresentationTool[] {
  return TOOL_NAMES.map((name) => {
    const spec = getToolSpec(name);
    const handler = HANDLERS[name];
    return {
      name,
      description: spec.description,
      parameters: spec.parameters,
      output: TOOL_OUTPUT,
      async execute(args: unknown, exec?: ToolRunContext): Promise<Envelope> {
        try {
          const env = await handler(service, args, exec);
          if (env.ok && AGENT_MUTATING_TOOLS.has(name)) {
            // T5.1 D5: attribute the successful mutation to the calling agent session
            // (`exec.agent.id`, DSH `ToolRunContext.agent`). Calls without `exec`
            // (older contract tests) simply do not mark a deck.
            const sessionId = typeof exec?.agent?.id === 'string' && exec.agent.id !== '' ? exec.agent.id : undefined;
            const deckId = touchedDeckId(name, args, env);
            if (sessionId !== undefined && deckId !== undefined) {
              try {
                service.noteAgentMutation({ sessionId, deckId, op: name });
              } catch {
                // Autocommit bookkeeping must never mask a successful tool result.
              }
            }
          }
          return env;
        } catch (error) {
          return toEnvelope(error);
        }
      },
    } satisfies PresentationTool;
  });
}

/** Minimal host context used by `registerPresentationTools` (real Cordis `ctx` and test fakes satisfy it). */
export interface ToolsHost {
  readonly tools: { register(tool: PresentationTool): () => void };
  readonly systemPrompt: {
    section(section: { readonly name: string; readonly order: number; readonly text: string }): () => void;
  };
  effect(callback: () => unknown, label?: string): unknown;
}

/**
 * Registers the 18 tools on `ctx.tools` and the `presentation-studio` prompt
 * section on `ctx.systemPrompt`. Every registration is owned by `ctx.effect`
 * (disposing the effect removes the tool / the section). Returns `void`.
 */
export function registerPresentationTools(ctx: unknown, service: DeckService): void {
  const host = ctx as ToolsHost;
  for (const tool of createPresentationTools(service)) {
    host.effect(() => host.tools.register(tool), `prs: tool ${tool.name}`);
  }
  host.effect(
    () =>
      host.systemPrompt.section({
        name: PROMPT_SECTION_NAME,
        order: PROMPT_SECTION_ORDER,
        text: PROMPT_TEXT,
      }),
    'prs: prompt section',
  );
}

/**
 * Alias of `registerPresentationTools` for callers that pass a deps object:
 * `registerTools(ctx, service)` or `registerTools(ctx, {service})`. Both call
 * the same registration.
 */
export function registerTools(ctx: unknown, deps: DeckService | { readonly service: DeckService }): void {
  registerPresentationTools(ctx, 'service' in deps ? deps.service : deps);
}
