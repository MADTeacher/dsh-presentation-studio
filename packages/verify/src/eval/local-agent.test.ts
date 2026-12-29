/**
 * T6.1 — agent loop of the eval `--run` mode, tested without network or
 * Chromium: fake OpenAI-compatible model responses + fake tool executor.
 * Covers: tool-call round trips, multiple calls per turn, invalid/unknown
 * tool arguments, nudge on an early stop, max turns, task timeout and a hung
 * model request → retry 1 → task-level timeout error.
 */

import { describe, expect, it, vi } from 'vitest';

import { loadEvalLib } from './helpers';

interface AgentTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

interface ModelMeta {
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  predictedN: number | null;
  predictedMs: number | null;
  promptMs: number | null;
  elapsedMs: number | null;
  predictedPerSecond: number | null;
  ttftMs: number | null;
  finishReason: string | null;
  attempts: number;
}

interface ChatResult {
  json: { choices: Array<{ finish_reason: string; message: { role: string; content: string; tool_calls?: RawToolCall[] } }> };
  meta: ModelMeta;
}

interface RawToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments: string };
}

type Chat = (payload: Record<string, unknown>, options?: { label?: string; timeoutMs?: number }) => Promise<ChatResult>;
type ExecuteTool = (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;

interface TurnLog {
  turn: number;
  finishReason: string | null;
  contentHead: string;
  nudge: number | null;
  loopNudge?: boolean;
  toolCalls: Array<{ id: string; name: string; arguments: string }>;
  toolResults: Array<{ name: string; ok: boolean; code?: string | null; ms: number; message?: string; errors?: number; warnings?: number; issues?: unknown[] }>;
}

interface AgentResult {
  taskId: string;
  status: string;
  error: { kind: string; message: string; attempts?: number | null } | null;
  nudges: number;
  turns: number;
  turnsLog: TurnLog[];
  usage: {
    promptTokens: number;
    completionTokens: number;
    reasoningTokens: number;
    predictedN: number;
    predictedMs: number;
    modelRequests: number;
    attempts: number;
    retries: number;
    predictedPerSecondAvg: number | null;
    reasoningSharePct: number | null;
  };
  toolCalls: number;
  toolErrors: number;
  guards?: { noChange: number; repeatedCall: number; loopNudges: number };
  exportedTargets: string[];
  finalContent: string;
  durationMs: number;
  transcript?: Array<{ role: string; content?: string; tool_call_id?: string; tool_calls?: RawToolCall[] }>;
}

interface AgentOptions {
  taskId: string;
  prompt: string;
  systemPrompt: string;
  tools: AgentTool[];
  chat: Chat;
  executeTool: ExecuteTool;
  maxTurns?: number;
  maxNudges?: number;
  taskTimeoutMs?: number;
  requestTimeoutMs?: number;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: string | null;
  pauseMs?: number;
  requiredExport?: string[];
  onEvent?: (event: Record<string, unknown>) => void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  captureTranscript?: boolean;
}

interface AgentLib {
  HARNESS_AUTONOMOUS_NOTE: string;
  CONTINUE_NUDGE: string;
  LOOP_BREAK_NUDGE: string;
  buildSystemPrompt(skillPrompt: string): string;
  runAgentTask(options: AgentOptions): Promise<AgentResult>;
}

interface ModelErrorLike extends Error {
  kind: string;
  attempts: number;
}

interface ClientLib {
  ModelError: new (message: string, options?: Record<string, unknown>) => ModelErrorLike;
  createModelClient(options: {
    baseUrl: string;
    model: string;
    retry?: number;
    retryDelayMs?: number;
    requestTimeoutMs?: number;
    fetchImpl?: (url: string, init: { signal?: AbortSignal }) => Promise<unknown>;
    sleep?: (ms: number) => Promise<void>;
  }): { chat: Chat };
}

const lib = await loadEvalLib<AgentLib>('agent.mjs');
const clientLib = await loadEvalLib<ClientLib>('model-client.mjs');

const TOOLS: AgentTool[] = [
  { type: 'function', function: { name: 'deck_create', description: 'Create a deck', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'slide_read', description: 'Read a slide', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'slide_create', description: 'Create a slide', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'slide_patch', description: 'Patch a slide', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'lint_run', description: 'Lint a deck', parameters: { type: 'object' } } },
  { type: 'function', function: { name: 'export_run', description: 'Export a deck', parameters: { type: 'object' } } },
];

function toolCall(id: string, name: string, args: string | Record<string, unknown>): RawToolCall {
  return { id, type: 'function', function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) } };
}

function reply(content: string, toolCalls: RawToolCall[] = [], overrides: Partial<ModelMeta> = {}): ChatResult {
  return {
    json: {
      choices: [
        {
          finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
          message: { role: 'assistant', content, ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) },
        },
      ],
    },
    meta: {
      promptTokens: 10,
      completionTokens: 4,
      reasoningTokens: 2,
      predictedN: 4,
      predictedMs: 55,
      promptMs: 100,
      elapsedMs: 170,
      predictedPerSecond: 72.7,
      ttftMs: 110,
      finishReason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
      attempts: 1,
      ...overrides,
    },
  };
}

function okTool(name: string, args: Record<string, unknown>): Record<string, unknown> {
  if (name === 'deck_create') return { ok: true, deckId: String(args.slug ?? 'deck'), root: 'decks/x' };
  if (name === 'export_run') return { ok: true, paths: ['export/x/x.html', 'export/x/x.pdf'], pages: 10 };
  if (name === 'lint_run') return { ok: true, issues: [], summary: { errors: 0, warnings: 0 } };
  if (name === 'slide_patch') return { ok: true, source: '...', lint: { errors: 0, warnings: 0, issues: [] } };
  return { ok: true };
}

function scripted(responses: ChatResult[]): { chat: Chat; payloads: Array<Record<string, unknown>> } {
  const payloads: Array<Record<string, unknown>> = [];
  const queue = [...responses];
  const chat = vi.fn<Chat>(async (payload) => {
    // Snapshot: the agent keeps mutating `messages`, the model would see a JSON copy.
    payloads.push(JSON.parse(JSON.stringify(payload)) as Record<string, unknown>);
    const next = queue.shift();
    if (next === undefined) throw new Error('scripted chat: no more responses');
    return next;
  });
  return { chat, payloads };
}

function baseOptions(queue: { chat: Chat }, executeTool: ExecuteTool = vi.fn<ExecuteTool>(async (name, args) => okTool(name, args))): AgentOptions {
  return {
    taskId: 'hash-tables',
    prompt: 'Сделай учебную презентацию по хеш-таблицам.',
    systemPrompt: lib.buildSystemPrompt('SKILL PROMPT'),
    tools: TOOLS,
    chat: queue.chat,
    executeTool,
    maxTurns: 10,
    maxNudges: 2,
    taskTimeoutMs: 60_000,
    requestTimeoutMs: 30_000,
    temperature: 0.2,
    maxTokens: 2048,
    reasoningEffort: 'low',
    captureTranscript: true,
  };
}

describe('runAgentTask: tool-calling round trip', () => {
  it('executes real tool calls, feeds envelopes back, finishes after a successful export and sums usage', async () => {
    const { chat, payloads } = scripted([
      reply('', [toolCall('call_1', 'deck_create', { title: 'Хеш-таблицы', slug: 'hash-tables' })]),
      reply('', [toolCall('call_2', 'export_run', { deckId: 'hash-tables', targets: ['html', 'pdf'] })]),
      reply('Готово: 10 слайдов, lint 0/0, экспорт HTML+PDF.'),
    ]);
    const executeTool = vi.fn<ExecuteTool>(async (name, args) => okTool(name, args));
    const result = await lib.runAgentTask(baseOptions({ chat }, executeTool));

    expect(result.status).toBe('ok');
    expect(result.error).toBeNull();
    expect(result.turns).toBe(3);
    expect(result.toolCalls).toBe(2);
    expect(result.toolErrors).toBe(0);
    expect(result.nudges).toBe(0);
    expect(result.exportedTargets).toEqual(['html', 'pdf']);
    expect(result.finalContent).toContain('Готово');
    expect(executeTool.mock.calls.map((call) => call[0])).toEqual(['deck_create', 'export_run']);
    expect(executeTool.mock.calls[0]?.[1]).toEqual({ title: 'Хеш-таблицы', slug: 'hash-tables' });

    // Every model call carries the same tools and sampling parameters.
    expect(payloads).toHaveLength(3);
    for (const payload of payloads) {
      expect(payload.tools).toEqual(TOOLS);
      expect(payload.tool_choice).toBe('auto');
      expect(payload.max_tokens).toBe(2048);
      expect(payload.temperature).toBe(0.2);
      expect(payload.reasoning_effort).toBe('low');
    }
    // Turn 2 sees the assistant tool call + its tool result.
    const secondMessages = payloads[1]?.messages as Array<{ role: string; tool_call_id?: string; content?: string; tool_calls?: RawToolCall[] }>;
    expect(secondMessages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool']);
    expect(secondMessages[2]?.tool_calls?.[0]).toMatchObject({ id: 'call_1', type: 'function', function: { name: 'deck_create' } });

    // Transcript: system + user + (assistant, tool) x2 + final assistant.
    const transcript = result.transcript ?? [];
    expect(transcript.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
    expect(transcript[0]?.content).toContain('SKILL PROMPT');
    expect(transcript[0]?.content).toContain(lib.HARNESS_AUTONOMOUS_NOTE);
    expect(transcript[3]?.tool_call_id).toBe('call_1');
    expect(JSON.parse(String(transcript[3]?.content))).toMatchObject({ ok: true, deckId: 'hash-tables' });
    expect(transcript[3]?.tool_call_id).toBe('call_1');
    expect(transcript[5]?.tool_call_id).toBe('call_2');

    // Usage aggregation over three model calls.
    expect(result.usage).toMatchObject({ promptTokens: 30, completionTokens: 12, reasoningTokens: 6, modelRequests: 3, attempts: 3, retries: 0 });
    expect(result.usage.reasoningSharePct).toBe(50);
    expect(result.usage.predictedPerSecondAvg).toBe(72.7);

    // Turn log: tool results are summarised; lint is empty; export reports pages.
    expect(result.turnsLog).toHaveLength(3);
    expect(result.turnsLog[0]?.toolResults[0]).toMatchObject({ name: 'deck_create', ok: true, deckId: 'hash-tables' });
    expect(result.turnsLog[1]?.toolResults[0]).toMatchObject({ name: 'export_run', ok: true, pages: 10 });
  });

  it('omits reasoning_effort when the profile default is used', async () => {
    const { chat, payloads } = scripted([reply('', [toolCall('call_1', 'export_run', { deckId: 'd', targets: ['html', 'pdf'] })]), reply('Готово.')]);
    const result = await lib.runAgentTask({ ...baseOptions({ chat }), reasoningEffort: null });
    expect(result.status).toBe('ok');
    expect(payloads[0]).not.toHaveProperty('reasoning_effort');
  });

  it('executes several tool calls from one assistant message in order and returns one tool message per call', async () => {
    const { chat, payloads } = scripted([
      reply('', [
        toolCall('call_a', 'deck_create', { title: 'A', slug: 'a' }),
        toolCall('call_b', 'deck_create', { title: 'B', slug: 'b' }),
      ]),
      reply('', [toolCall('call_c', 'export_run', { deckId: 'a', targets: ['html', 'pdf'] })]),
      reply('Готово.'),
    ]);
    const executeTool = vi.fn<ExecuteTool>(async (name, args) => okTool(name, args));
    const result = await lib.runAgentTask(baseOptions({ chat }, executeTool));
    expect(result.status).toBe('ok');
    expect(result.toolCalls).toBe(3);
    expect(executeTool.mock.calls.map((call) => [call[0], call[1].slug])).toEqual([
      ['deck_create', 'a'],
      ['deck_create', 'b'],
      ['export_run', undefined],
    ]);
    const secondMessages = payloads[1]?.messages as Array<{ role: string; tool_call_id?: string }>;
    expect(secondMessages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'tool', 'tool']);
    expect(secondMessages[3]?.tool_call_id).toBe('call_a');
    expect(secondMessages[4]?.tool_call_id).toBe('call_b');
    expect(result.transcript?.filter((m) => m.role === 'tool')).toHaveLength(3);
  });
});

describe('runAgentTask: early stop, nudges, malformed calls, limits', () => {
  it('a text-only answer before export gets a fixed nudge and the run continues', async () => {
    const { chat, payloads } = scripted([
      reply('Какой объём презентации вам нужен?'),
      reply('', [toolCall('call_1', 'export_run', { deckId: 'hash-tables', targets: ['html', 'pdf'] })]),
      reply('Готово.'),
    ]);
    const result = await lib.runAgentTask(baseOptions({ chat }));
    expect(result.status).toBe('ok');
    expect(result.nudges).toBe(1);
    expect(result.turns).toBe(3);
    const second = payloads[1]?.messages as Array<{ role: string; content: string }>;
    expect(second[second.length - 1]).toEqual({ role: 'user', content: lib.CONTINUE_NUDGE });
    expect(second[second.length - 2]).toEqual({ role: 'assistant', content: 'Какой объём презентации вам нужен?' });
    expect(result.turnsLog[0]?.nudge).toBe(1);
  });

  it('without an export and after maxNudges the task ends with status no_export (not ok)', async () => {
    const { chat } = scripted([reply('Вопрос №1'), reply('Вопрос №2')]);
    const result = await lib.runAgentTask({ ...baseOptions({ chat }), maxNudges: 1 });
    expect(result.status).toBe('no_export');
    expect(result.error?.kind).toBe('no_export');
    expect(result.nudges).toBe(1);
    expect(result.turns).toBe(2);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('invalid JSON arguments never reach executeTool: the model gets EVAL_BAD_ARGUMENTS and can recover', async () => {
    const { chat, payloads } = scripted([
      reply('', [toolCall('call_bad', 'slide_patch', '{"deckId": "hash-tables", oops')]),
      reply('', [toolCall('call_ok', 'export_run', { deckId: 'hash-tables', targets: ['html', 'pdf'] })]),
      reply('Готово.'),
    ]);
    const executeTool = vi.fn<ExecuteTool>(async (name, args) => okTool(name, args));
    const result = await lib.runAgentTask(baseOptions({ chat }, executeTool));
    expect(result.status).toBe('ok');
    expect(result.toolErrors).toBe(1);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(executeTool.mock.calls[0]?.[0]).toBe('export_run');
    expect(result.turnsLog[0]?.toolResults[0]).toMatchObject({ name: 'slide_patch', ok: false, code: 'EVAL_BAD_ARGUMENTS' });
    const second = payloads[1]?.messages as Array<{ role: string; content?: string }>;
    const toolMsg = second[second.length - 1];
    expect(toolMsg?.role).toBe('tool');
    expect(JSON.parse(String(toolMsg?.content))).toMatchObject({ ok: false, error: { code: 'EVAL_BAD_ARGUMENTS' } });
  });

  it('unknown tools and throwing tool handlers become error envelopes, not crashes', async () => {
    const { chat } = scripted([
      reply('', [toolCall('call_u', 'rm_rf', {}), toolCall('call_t', 'lint_run', { deckId: 'x' })]),
      reply('', [toolCall('call_e', 'export_run', { deckId: 'x', targets: ['html', 'pdf'] })]),
      reply('Готово.'),
    ]);
    const executeTool = vi.fn<ExecuteTool>(async (name, args) => {
      if (name === 'lint_run') throw new Error('engine exploded');
      return okTool(name, args);
    });
    const result = await lib.runAgentTask(baseOptions({ chat }, executeTool));
    expect(result.status).toBe('ok');
    expect(result.toolCalls).toBe(3);
    expect(result.toolErrors).toBe(2);
    expect(result.turnsLog[0]?.toolResults.map((r) => r.code)).toEqual(['EVAL_UNKNOWN_TOOL', 'EVAL_TOOL_EXCEPTION']);
    expect(executeTool).toHaveBeenCalledTimes(2); // lint_run + export_run; rm_rf never executed
  });

  it('stops at maxTurns with status max_turns', async () => {
    const { chat } = scripted([reply('', [toolCall('c1', 'lint_run', { deckId: 'x' })]), reply('', [toolCall('c2', 'lint_run', { deckId: 'x' })])]);
    const result = await lib.runAgentTask({ ...baseOptions({ chat }), maxTurns: 2 });
    expect(result.status).toBe('max_turns');
    expect(result.error?.kind).toBe('max_turns');
    expect(result.turns).toBe(2);
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('a task deadline exceeded between turns yields status task_timeout', async () => {
    let clock = 0;
    const { chat } = scripted([reply('', [toolCall('c1', 'lint_run', { deckId: 'x' })]), reply('Готово.')]);
    const slowChat = vi.fn<Chat>(async (payload, options) => {
      clock += 600;
      return chat(payload, options);
    });
    const result = await lib.runAgentTask({ ...baseOptions({ chat: slowChat }), taskTimeoutMs: 500, now: () => clock });
    expect(result.status).toBe('task_timeout');
    expect(result.error?.kind).toBe('task_timeout');
    expect(result.turns).toBe(1);
    expect(slowChat).toHaveBeenCalledTimes(1);
  });
});

describe('task-level timeout with the real client + mock fetch: retry 1 then task error', () => {
  it('hung model → 2 attempts (retry 1) → runAgentTask returns status=model_error, kind=timeout, no hang', async () => {
    const fetchImpl = vi.fn(async (_url: string, init: { signal?: AbortSignal }) => {
      return await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
      });
    });
    const client = clientLib.createModelClient({
      baseUrl: 'http://lan.test/v1',
      model: 'Qwen4-35B-A3B-Gufo',
      retry: 1,
      retryDelayMs: 1,
      requestTimeoutMs: 25,
      fetchImpl,
      sleep: async () => {},
    });
    const started = Date.now();
    const result = await lib.runAgentTask({
      taskId: 'hash-tables',
      prompt: 'Сделай деку.',
      systemPrompt: lib.buildSystemPrompt('SKILL'),
      tools: TOOLS,
      chat: client.chat,
      executeTool: vi.fn<ExecuteTool>(async (name, args) => okTool(name, args)),
      maxTurns: 5,
      taskTimeoutMs: 5000,
      requestTimeoutMs: 25,
      reasoningEffort: 'low',
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.status).toBe('model_error');
    expect(result.error?.kind).toBe('timeout');
    expect(result.error?.attempts).toBe(2);
    expect(result.turns).toBe(0);
    expect(result.toolCalls).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('the same timeout inside a longer task budget is reported as model_error (not task_timeout)', async () => {
    const fetchImpl = vi.fn(async () => await new Promise(() => {}));
    const client = clientLib.createModelClient({
      baseUrl: 'http://lan.test/v1',
      model: 'm',
      retry: 0,
      requestTimeoutMs: 20,
      fetchImpl,
      sleep: async () => {},
    });
    const result = await lib.runAgentTask({
      taskId: 't',
      prompt: 'p',
      systemPrompt: lib.buildSystemPrompt('SKILL'),
      tools: TOOLS,
      chat: client.chat,
      executeTool: vi.fn<ExecuteTool>(async (name, args) => okTool(name, args)),
      taskTimeoutMs: 60_000,
      requestTimeoutMs: 20,
      reasoningEffort: null,
    });
    expect(result.status).toBe('model_error');
    expect(result.error?.kind).toBe('timeout');
    expect(result.error?.attempts).toBe(1);
  });
});

describe('runAgentTask: no-op / repetition guards (T6.2 iter2)', () => {
  it('a slide_patch whose source is byte-identical becomes EVAL_NO_CHANGE; the model recovers with replaceElement', async () => {
    const { chat, payloads } = scripted([
      reply('', [toolCall('c1', 'slide_read', { deckId: 'hash-tables', slideId: 'title', withSource: true })]),
      reply('', [toolCall('c2', 'slide_patch', { deckId: 'hash-tables', slideId: 'title', ops: [{ op: 'setSlot', elementId: 'title', slot: 'title' }] })]),
      reply('', [
        toolCall('c3', 'slide_patch', {
          deckId: 'hash-tables',
          slideId: 'title',
          ops: [{ op: 'replaceElement', elementId: 'title', html: '<h2 data-slot="title" data-id="title">Новый заголовок</h2>' }],
        }),
      ]),
      reply('', [toolCall('c4', 'export_run', { deckId: 'hash-tables', targets: ['html', 'pdf'] })]),
      reply('Готово.'),
    ]);
    const executeTool = vi.fn<ExecuteTool>(async (name, args) => {
      if (name === 'slide_read') return { ok: true, slide: { id: 'title', source: 'SRC-1', elements: [] } };
      if (name === 'slide_patch') {
        const ops = args.ops as Array<{ op: string }>;
        return { ok: true, source: ops[0]?.op === 'setSlot' ? 'SRC-1' : 'SRC-2', lint: { errors: 0, warnings: 0, issues: [] } };
      }
      return okTool(name, args);
    });
    const result = await lib.runAgentTask(baseOptions({ chat }, executeTool));
    expect(result.status).toBe('ok');
    expect(result.toolErrors).toBe(1);
    expect(result.guards).toEqual({ noChange: 1, repeatedCall: 0, loopNudges: 0 });
    expect(result.turnsLog[1]?.toolResults[0]).toMatchObject({ name: 'slide_patch', ok: false, code: 'EVAL_NO_CHANGE' });
    expect(result.turnsLog[2]?.toolResults[0]).toMatchObject({ name: 'slide_patch', ok: true });
    expect(executeTool.mock.calls.map((call) => call[0])).toEqual(['slide_read', 'slide_patch', 'slide_patch', 'export_run']);
    const transcript = result.transcript ?? [];
    const noChangeMessage = transcript.find((m) => m.role === 'tool' && String(m.content ?? '').includes('EVAL_NO_CHANGE'));
    expect(noChangeMessage).toBeTruthy();
    expect(String(noChangeMessage?.content)).toContain('replaceElement');
    expect(payloads).toHaveLength(5);
  });

  it('an identical repeat of a mutating call is not executed again (EVAL_REPEATED_CALL); reads may repeat', async () => {
    const { chat } = scripted([
      reply('', [toolCall('c1', 'slide_create', { deckId: 'd', layout: 'bullets', title: 'A' })]),
      // Same arguments in a different key order — still the same call.
      reply('', [toolCall('c2', 'slide_create', { title: 'A', layout: 'bullets', deckId: 'd' })]),
      reply('', [toolCall('c3', 'lint_run', { deckId: 'd' })]),
      reply('', [toolCall('c4', 'lint_run', { deckId: 'd' })]),
      reply('', [toolCall('c5', 'export_run', { deckId: 'd', targets: ['html', 'pdf'] })]),
      reply('Готово.'),
    ]);
    const executeTool = vi.fn<ExecuteTool>(async (name, args) => {
      if (name === 'slide_create') return { ok: true, slideId: 'a', source: 'SRC' };
      return okTool(name, args);
    });
    const result = await lib.runAgentTask(baseOptions({ chat }, executeTool));
    expect(result.status).toBe('ok');
    expect(result.toolErrors).toBe(1);
    expect(result.guards).toEqual({ noChange: 0, repeatedCall: 1, loopNudges: 0 });
    expect(executeTool.mock.calls.map((call) => call[0])).toEqual(['slide_create', 'lint_run', 'lint_run', 'export_run']);
    expect(result.turnsLog[1]?.toolResults[0]).toMatchObject({ name: 'slide_create', ok: false, code: 'EVAL_REPEATED_CALL' });
    expect(result.turnsLog[2]?.toolResults[0]).toMatchObject({ name: 'lint_run', ok: true });
    expect(result.turnsLog[3]?.toolResults[0]).toMatchObject({ name: 'lint_run', ok: true });
  });

  it('three guard hits in a row inject LOOP_BREAK_NUDGE as a user message', async () => {
    const { chat, payloads } = scripted([
      reply('', [toolCall('c0', 'slide_read', { deckId: 'd', slideId: 'title', withSource: true })]),
      reply('', [toolCall('c1', 'slide_patch', { deckId: 'd', slideId: 'title', ops: [{ op: 'setSlot', elementId: 'title', slot: 'title' }] })]),
      reply('', [toolCall('c2', 'slide_patch', { deckId: 'd', slideId: 'title', ops: [{ op: 'setSlot', elementId: 'title', slot: 'title' }] })]),
      reply('', [toolCall('c3', 'slide_patch', { deckId: 'd', slideId: 'title', ops: [{ op: 'setSlot', elementId: 'title', slot: 'title' }] })]),
      reply('', [toolCall('c4', 'export_run', { deckId: 'd', targets: ['html', 'pdf'] })]),
      reply('Готово.'),
    ]);
    const executeTool = vi.fn<ExecuteTool>(async (name, args) => {
      if (name === 'slide_read') return { ok: true, slide: { id: 'title', source: 'SAME', elements: [] } };
      if (name === 'slide_patch') return { ok: true, source: 'SAME', lint: { errors: 0, warnings: 0, issues: [] } };
      return okTool(name, args);
    });
    const result = await lib.runAgentTask(baseOptions({ chat }, executeTool));
    expect(result.status).toBe('ok');
    expect(result.guards).toEqual({ noChange: 1, repeatedCall: 2, loopNudges: 1 });
    expect(executeTool.mock.calls.filter((call) => call[0] === 'slide_patch')).toHaveLength(1);
    expect(result.turnsLog[3]?.loopNudge).toBe(true);
    const afterNudge = payloads[4]?.messages as Array<{ role: string; content?: string }>;
    expect(afterNudge[afterNudge.length - 1]).toEqual({ role: 'user', content: lib.LOOP_BREAK_NUDGE });
    expect(result.transcript?.some((m) => m.role === 'user' && m.content === lib.LOOP_BREAK_NUDGE)).toBe(true);
    expect(result.toolErrors).toBe(3);
  });
});
