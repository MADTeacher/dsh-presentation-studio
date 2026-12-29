/**
 * Shared helpers of the T2.5 plugin contract tests (T2.1–T2.4 on fixtures).
 *
 * Rules of the contract layer:
 * - fixtures under `fixtures/**` are only READ (to copy them); every test writes
 *   exclusively to a fresh `mkdtemp(join(tmpdir(), 'prs-plugin-'))` root;
 * - one `DeckService` / Chromium engine per test file; `close()` + `rmSync` in
 *   `afterAll`/`afterEach`;
 * - tools are exercised through the public `createPresentationTools(service)`
 *   surface and the light fake host context below — no DSH process, no model,
 *   no network;
 * - `ToolEnvelope` is the JSON-serialisable unified envelope: success has
 *   `ok:true` plus payload, an expected error is RETURNED (never thrown) as
 *   `{ok:false, error:{code,message,details?}}`.
 *
 * The helper set and its signatures follow `docs/tasks/T2.5.md` §1.
 */
import { cpSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { countPdfPages } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';
import { createPresentationTools } from '@madteacher/dsh-presentation-studio/tools';
import type { PresentationTool, ToolRunContext } from '@madteacher/dsh-presentation-studio/tools';

/** Absolute repository root (`packages/verify/src/plugin/helpers.ts` → `../../../..`). */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../..', import.meta.url));

/** Unified JSON envelope as seen by a model: values are `unknown` until narrowed. */
export type ToolEnvelope =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

/** A model-facing tool definition returned by `createPresentationTools`. */
export type { PresentationTool };

/* -------------------------------------------------------------------------- */
/* Fixtures → temp copies                                                      */
/* -------------------------------------------------------------------------- */

/** Absolute path of a deck fixture (`binary-search` lives under `fixtures/decks/real/`). */
export function fixtureDeck(name: 'basic' | 'cyrillic' | 'binary-search'): string {
  const segments = name === 'binary-search' ? ['decks', 'real', 'binary-search'] : ['decks', name];
  return join(REPO_ROOT, 'fixtures', ...segments);
}

/** Absolute path of a lint fixture (`clean` or an uppercase rule id). */
export function fixtureLint(name: 'clean' | 'L001' | 'L012' | 'L015'): string {
  return join(REPO_ROOT, 'fixtures', 'lint', name);
}

/**
 * Fresh temp root with the `prs-plugin-` prefix (the caller removes it).
 * Canonicalised because Windows `%TEMP%` can be an 8.3 short path
 * while DeckService reports paths resolved with `realpathSync`.
 */
export function makeTempRoot(prefix = 'prs-plugin-'): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

/**
 * Copies a fixture deck to `<destRoot>/<destName ?? basename(fixturePath)>` and
 * returns the copy's path. `destName` is the `deckId` of the copy.
 */
export function copyDeck(fixturePath: string, destRoot: string, destName?: string): string {
  const dest = join(destRoot, destName ?? basename(fixturePath));
  cpSync(fixturePath, dest, { recursive: true });
  return dest;
}

const LINT_DEST_NAMES: Readonly<Record<'clean' | 'L001' | 'L012' | 'L015', string>> = {
  clean: 'clean',
  L001: 'lint-l001',
  L012: 'lint-l012',
  L015: 'lint-l015',
};

/**
 * Copies a lint fixture into a LOWERCASE deck directory: `L001` → `lint-l001`,
 * `L012` → `lint-l012`, `L015` → `lint-l015`, `clean` → `clean`. `deckId` is the
 * directory name; `manifest.id` stays `lint-l001`/`lint-clean`/…
 */
export function copyLintDeck(name: 'clean' | 'L001' | 'L012' | 'L015', destRoot: string): string {
  return copyDeck(fixtureLint(name), destRoot, LINT_DEST_NAMES[name]);
}

/* -------------------------------------------------------------------------- */
/* Service and tools                                                           */
/* -------------------------------------------------------------------------- */

/** `new DeckService({decksRoot, ...opts})`; the engine (Chromium) is created lazily. */
export function makeService(
  decksRoot: string,
  opts?: { allowErrors?: boolean; maxGuideChars?: number; maxSelectionElements?: number },
): DeckService {
  return new DeckService({ decksRoot, ...(opts ?? {}) });
}

/** `name → tool` map of `createPresentationTools(service)`. */
export function toolMap(service: DeckService): Map<string, PresentationTool> {
  return new Map(createPresentationTools(service).map((tool) => [tool.name, tool]));
}

/** `{id, status, calls, inject, followup, steer}` — a light DSH `Agent` fake. */
export interface FakeAgent {
  id: string;
  status: 'idle' | 'running';
  /** Messages passed to `inject`, in call order. */
  readonly calls: unknown[];
  /** Arguments of every `followup(...)` call (the bridge must not wake the agent). */
  readonly followupCalls: unknown[][];
  /** Arguments of every `steer(...)` call. */
  readonly steerCalls: unknown[][];
  inject(message: unknown): void;
  followup(...args: unknown[]): void;
  steer(...args: unknown[]): void;
}

/**
 * Minimal agent fake: `inject` pushes the message into `calls`; `status` is
 * mutable; `followup`/`steer` are spies that only record their calls.
 */
export function fakeAgent(id = 's1'): FakeAgent {
  const agent: FakeAgent = {
    id,
    status: 'idle',
    calls: [],
    followupCalls: [],
    steerCalls: [],
    inject(message: unknown): void {
      agent.calls.push(message);
    },
    followup(...args: unknown[]): void {
      agent.followupCalls.push(args);
    },
    steer(...args: unknown[]): void {
      agent.steerCalls.push(args);
    },
  };
  return agent;
}

/** `ToolRunContext` used by `callTool`: a fresh idle agent and an unaborted signal. */
function fakeExec(): ToolRunContext {
  return { agent: fakeAgent('contract-session'), signal: new AbortController().signal };
}

/**
 * Executes one tool of `service` through the public `createPresentationTools`
 * surface with a fake run context. Expected errors come back as envelopes; an
 * exception here means an unexpected throw and fails the test.
 */
export async function callTool(service: DeckService, name: string, args: unknown = {}): Promise<ToolEnvelope> {
  const tools = toolMap(service);
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool named ${name}`);
  return (await tool.execute(args, fakeExec())) as unknown as ToolEnvelope;
}

/** Narrows a failed envelope (throws in a test when the call unexpectedly succeeded). */
export function errorOf(env: ToolEnvelope): { code: string; message: string; details?: Record<string, unknown> } {
  if (env.ok) throw new Error('expected an error envelope, got ok');
  return env.error;
}

/* -------------------------------------------------------------------------- */
/* Binary formats                                                              */
/* -------------------------------------------------------------------------- */

/** PNG dimensions from the IHDR chunk (bytes 16..23 of a PNG buffer). */
export function pngSize(buffer: Buffer): { width: number; height: number } {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(signature)) {
    throw new Error('pngSize: not a PNG buffer');
  }
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') throw new Error('pngSize: missing IHDR chunk');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/** Number of pages of a PDF buffer, counted by `@prs/core` (`countPdfPages`). */
export function pdfPages(buffer: Buffer): number {
  return countPdfPages(buffer);
}

/* -------------------------------------------------------------------------- */
/* Fake host context (registrations / bridge / routes)                         */
/* -------------------------------------------------------------------------- */

/** Listener registered through `ctx.on(event, listener)`. */
export type FakeHostListener = (...args: unknown[]) => unknown;

/** Command definition registered through `ctx.commands.register`. */
export interface FakeCommandDefinition {
  readonly name: string;
  readonly description: string;
  readonly recordInput?: boolean;
  readonly handler: (invocation: { readonly agent?: unknown; readonly rawInput?: unknown }) => Promise<{
    readonly kind: string;
    readonly text: string;
  }>;
}

/** Prompt section registered through `ctx.systemPrompt.section`. */
export interface FakePromptSection {
  readonly name: string;
  readonly order: number;
  readonly text: string;
}

/**
 * Light fake of the DSH host `ctx` used by `registerUiCommands`,
 * `registerPresentationTools`, `registerBridge` and `registerRoutes`:
 * `effect(fn)` runs `fn()` and keeps a returned disposer; `on`, `commands.register`,
 * `tools.register` and `systemPrompt.section` store their arguments and return a
 * disposer that removes them; `get('webServer')` returns `null` (routes are not
 * exercised here — no live server in T2.5).
 */
export function fakeHostCtx(): {
  ctx: {
    effect(callback: () => unknown, label?: string): unknown;
    get(name: string): unknown;
    on(event: string, listener: FakeHostListener): () => void;
    commands: { register(definition: FakeCommandDefinition): () => void };
    tools: { register(tool: PresentationTool): () => void };
    systemPrompt: { section(section: FakePromptSection): () => void };
  };
  effectLabels: string[];
  disposers: (() => unknown)[];
  listeners: Map<string, FakeHostListener[]>;
  commands: Map<string, FakeCommandDefinition>;
  tools: Map<string, PresentationTool>;
  sections: FakePromptSection[];
} {
  const effectLabels: string[] = [];
  const disposers: (() => unknown)[] = [];
  const listeners = new Map<string, FakeHostListener[]>();
  const commands = new Map<string, FakeCommandDefinition>();
  const tools = new Map<string, PresentationTool>();
  const sections: FakePromptSection[] = [];

  const ctx = {
    effect(callback: () => unknown, label?: string): unknown {
      effectLabels.push(label ?? '');
      const disposer = callback();
      if (typeof disposer === 'function') disposers.push(disposer as () => unknown);
      return disposer;
    },
    get(name: string): unknown {
      // No live web server and no locale/slots in the lightweight host fake.
      return name === 'webServer' ? null : undefined;
    },
    on(event: string, listener: FakeHostListener): () => void {
      const list = listeners.get(event) ?? [];
      list.push(listener);
      listeners.set(event, list);
      return () => {
        const current = listeners.get(event);
        if (current === undefined) return;
        const index = current.indexOf(listener);
        if (index !== -1) current.splice(index, 1);
      };
    },
    commands: {
      register(definition: FakeCommandDefinition): () => void {
        commands.set(definition.name, definition);
        return () => {
          commands.delete(definition.name);
        };
      },
    },
    tools: {
      register(tool: PresentationTool): () => void {
        tools.set(tool.name, tool);
        return () => {
          tools.delete(tool.name);
        };
      },
    },
    systemPrompt: {
      section(section: FakePromptSection): () => void {
        sections.push(section);
        return () => {
          const index = sections.indexOf(section);
          if (index !== -1) sections.splice(index, 1);
        };
      },
    },
  };

  return { ctx, effectLabels, disposers, listeners, commands, tools, sections };
}

/** Type of the object returned by `fakeHostCtx()`. */
export type FakeHost = ReturnType<typeof fakeHostCtx>;

/** Emits one host event to every listener currently registered for it. */
export function emitHostEvent(host: FakeHost, event: string, ...args: unknown[]): void {
  for (const listener of [...(host.listeners.get(event) ?? [])]) listener(...args);
}

/** Calls all `ctx.effect` disposers in reverse registration order (awaiting async ones). */
export async function disposeHostCtx(host: FakeHost): Promise<void> {
  for (const dispose of host.disposers.splice(0).reverse()) {
    await Promise.resolve(dispose());
  }
}
