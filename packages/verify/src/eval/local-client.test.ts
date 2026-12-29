/**
 * T6.1 — model client of the eval `--run` mode, tested with a mock fetch (no
 * network): parsing of Lemonade `timings`/`usage`, timeout → task error with
 * retry 1, retry only on timeout/network/429/5xx, never on a 4xx client error.
 */

import { describe, expect, it, vi } from 'vitest';

import { loadEvalLib } from './helpers';

interface CompletionMetrics {
  httpStatus: number | null;
  elapsedMs: number | null;
  promptTokens: number | null;
  promptMs: number | null;
  promptPerSecond: number | null;
  predictedN: number | null;
  predictedMs: number | null;
  predictedPerSecond: number | null;
  ttftMs: number | null;
  queueMs: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
  finishReason: string | null;
  contentChars: number;
  reasoningChars: number;
  toolCallCount: number;
}

interface ModelErrorLike extends Error {
  kind: string;
  status: number | null;
  retryable: boolean;
  attempts: number;
  attemptLog: unknown[];
}

interface ChatResult {
  json: unknown;
  meta: CompletionMetrics & { attempts: number; retried: boolean; attemptLog: Array<{ attempt: number; ok: boolean; status: number | null }> };
}

interface ChatCallOptions {
  label?: string;
  timeoutMs?: number;
  retries?: number;
  onAttempt?: (info: { label: string; attempt: number; ok: boolean; elapsedMs: number; status: number | null; error?: string }) => void;
}

interface ModelClient {
  chat(payload: Record<string, unknown>, options?: ChatCallOptions): Promise<ChatResult>;
  stats: { requests: number; attempts: number; retries: number; failures: number };
}

type FetchInit = { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal };
type FetchResponse = { ok: boolean; status: number; text(): Promise<string> };
type FetchImpl = (url: string, init: FetchInit) => Promise<FetchResponse>;

interface ModelClientLib {
  ModelError: new (message: string, options?: Record<string, unknown>) => ModelErrorLike;
  parseCompletionMetrics(json: unknown, options?: { elapsedMs?: number | null; httpStatus?: number }): CompletionMetrics;
  createModelClient(options: {
    baseUrl: string;
    model: string;
    apiKey?: string | null;
    retry?: number;
    retryDelayMs?: number;
    requestTimeoutMs?: number;
    fetchImpl?: FetchImpl;
    sleep?: (ms: number) => Promise<void>;
  }): ModelClient;
}

const lib = await loadEvalLib<ModelClientLib>('model-client.mjs');

function jsonResponse(status: number, body: unknown): FetchResponse {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

const SAMPLE = {
  choices: [
    {
      finish_reason: 'tool_calls',
      message: {
        role: 'assistant',
        content: '',
        reasoning_content: 'Нужно проверить линт.',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lint_run', arguments: '{"deckId":"hash-tables"}' } }],
      },
    },
  ],
  timings: {
    prompt_n: 1200,
    prompt_ms: 900,
    prompt_per_second: 1333.3,
    predicted_n: 80,
    predicted_ms: 1100,
    predicted_per_second: 72.7,
    cache_n: 0,
  },
  usage: {
    prompt_tokens: 1200,
    completion_tokens: 80,
    cached_tokens: 0,
    completion_tokens_details: { reasoning_tokens: 20 },
    gufo: { ttft_ms: 950, queue_ms: 3 },
  },
};

describe('parseCompletionMetrics: Lemonade timings/usage', () => {
  it('parses timings.prompt_*/predicted_*, usage.gufo.ttft_ms/queue_ms and reasoning_tokens', () => {
    const meta = lib.parseCompletionMetrics(SAMPLE, { elapsedMs: 2100, httpStatus: 200 });
    expect(meta.promptTokens).toBe(1200);
    expect(meta.promptMs).toBe(900);
    expect(meta.promptPerSecond).toBe(1333.3);
    expect(meta.predictedN).toBe(80);
    expect(meta.predictedMs).toBe(1100);
    expect(meta.predictedPerSecond).toBe(72.7);
    expect(meta.ttftMs).toBe(950);
    expect(meta.queueMs).toBe(3);
    expect(meta.completionTokens).toBe(80);
    expect(meta.reasoningTokens).toBe(20);
    expect(meta.finishReason).toBe('tool_calls');
    expect(meta.reasoningChars).toBe('Нужно проверить линт.'.length);
    expect(meta.toolCallCount).toBe(1);
    expect(meta.elapsedMs).toBe(2100);
    expect(meta.httpStatus).toBe(200);
  });

  it('falls back to usage speeds and returns null for missing fields (no NaN/undefined)', () => {
    const meta = lib.parseCompletionMetrics({
      choices: [{ finish_reason: 'stop', message: { content: 'готово' } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, completion_tokens_per_second: 50, prompt_tokens_per_second: 500 },
    });
    expect(meta.promptMs).toBeNull();
    expect(meta.promptPerSecond).toBe(500);
    expect(meta.predictedPerSecond).toBe(50);
    expect(meta.ttftMs).toBeNull();
    expect(meta.reasoningTokens).toBeNull();
    expect(meta.finishReason).toBe('stop');
    expect(meta.contentChars).toBe('готово'.length);
    expect(meta.toolCallCount).toBe(0);
    expect(JSON.stringify(meta)).not.toContain('null,undefined');
  });
});

describe('createModelClient.chat: request shape and meta', () => {
  it('POSTs {model, messages, ...} to <baseUrl>/chat/completions and returns parsed meta', async () => {
    const fetchImpl = vi.fn<FetchImpl>(async () => jsonResponse(200, SAMPLE));
    const client = lib.createModelClient({ baseUrl: 'http://192.0.2.25:13305/v1/', model: 'Qwen4-35B-A3B-Gufo', fetchImpl, sleep: async () => {} });
    const onAttempt = vi.fn();
    const result = await client.chat({ messages: [{ role: 'user', content: 'Проверь линт' }], max_tokens: 512, temperature: 0 }, { label: 'lint', onAttempt });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, FetchInit];
    expect(url).toBe('http://192.0.2.25:13305/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body.model).toBe('Qwen4-35B-A3B-Gufo');
    expect(body.max_tokens).toBe(512);
    expect(body.messages).toEqual([{ role: 'user', content: 'Проверь линт' }]);
    expect(result.meta.promptMs).toBe(900);
    expect(result.meta.predictedPerSecond).toBe(72.7);
    expect(result.meta.ttftMs).toBe(950);
    expect(result.meta.reasoningTokens).toBe(20);
    expect(result.meta.attempts).toBe(1);
    expect(result.meta.retried).toBe(false);
    expect(client.stats.requests).toBe(1);
    expect(onAttempt).toHaveBeenCalledWith(expect.objectContaining({ label: 'lint', attempt: 1, ok: true, status: 200 }));
  });

  it('sends Authorization: Bearer only when an API key is configured (cloud profile)', async () => {
    const fetchImpl = vi.fn<FetchImpl>(async () => jsonResponse(200, SAMPLE));
    const client = lib.createModelClient({ baseUrl: 'https://api.example.test/v1', model: 'deepseek-flash', apiKey: 'secret', fetchImpl, sleep: async () => {} });
    await client.chat({ messages: [{ role: 'user', content: 'x' }] });
    const [, init] = fetchImpl.mock.calls[0] as [string, FetchInit];
    expect(init.headers?.authorization).toBe('Bearer secret');
  });
});

describe('createModelClient.chat: retry 1 and error kinds', () => {
  it('retries once on HTTP 5xx and succeeds on the second attempt (attempts=2, sleep(retryDelayMs))', async () => {
    const fetchImpl = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(jsonResponse(503, { error: { message: 'model is loading' } }))
      .mockResolvedValueOnce(jsonResponse(200, SAMPLE));
    const sleep = vi.fn(async () => {});
    const client = lib.createModelClient({ baseUrl: 'http://lan/v1', model: 'm', retry: 1, retryDelayMs: 3000, fetchImpl, sleep });
    const result = await client.chat({ messages: [{ role: 'user', content: 'x' }] });
    expect(result.meta.attempts).toBe(2);
    expect(result.meta.retried).toBe(true);
    expect(result.meta.attemptLog.map((a) => a.ok)).toEqual([false, true]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(3000);
    expect(client.stats).toMatchObject({ requests: 1, attempts: 2, retries: 1, failures: 0 });
  });

  it('retries once on a network error (fetch rejects)', async () => {
    const fetchImpl = vi
      .fn<FetchImpl>()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(jsonResponse(200, SAMPLE));
    const sleep = vi.fn(async () => {});
    const client = lib.createModelClient({ baseUrl: 'http://lan/v1', model: 'm', retry: 1, fetchImpl, sleep });
    const result = await client.chat({ messages: [{ role: 'user', content: 'x' }] });
    expect(result.meta.attempts).toBe(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it('does NOT retry a 4xx client error (e.g. unsupported response_format)', async () => {
    const fetchImpl = vi.fn<FetchImpl>(async () => jsonResponse(400, { error: { message: 'response_format is not supported' } }));
    const sleep = vi.fn(async () => {});
    const client = lib.createModelClient({ baseUrl: 'http://lan/v1', model: 'm', retry: 1, fetchImpl, sleep });
    const error = (await client.chat({ messages: [{ role: 'user', content: 'x' }] }).catch((e: unknown) => e)) as ModelErrorLike;
    expect(error).toBeInstanceOf(lib.ModelError);
    expect(error.kind).toBe('http-client');
    expect(error.status).toBe(400);
    expect(error.attempts).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(error.message).toContain('response_format is not supported');
    expect(client.stats.failures).toBe(1);
  });

  it('gives up after retry 1 on repeated 5xx: ModelError http-server with 2 attempts', async () => {
    const fetchImpl = vi.fn<FetchImpl>(async () => jsonResponse(500, { error: 'boom' }));
    const client = lib.createModelClient({ baseUrl: 'http://lan/v1', model: 'm', retry: 1, fetchImpl, sleep: async () => {} });
    const error = (await client.chat({ messages: [{ role: 'user', content: 'x' }] }).catch((e: unknown) => e)) as ModelErrorLike;
    expect(error.kind).toBe('http-server');
    expect(error.attempts).toBe(2);
    expect(error.attemptLog).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('createModelClient.chat: timeout', () => {
  it('a hung request times out, is retried once and then fails with ModelError kind=timeout (attempts=2)', async () => {
    // Behaves like fetch: never resolves, rejects with AbortError once the client aborts.
    const fetchImpl = vi.fn<FetchImpl>(
      (_url, init) =>
        new Promise<FetchResponse>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
        }),
    );
    const sleep = vi.fn(async () => {});
    const onAttempt = vi.fn();
    const client = lib.createModelClient({ baseUrl: 'http://lan/v1', model: 'm', retry: 1, retryDelayMs: 5, fetchImpl, sleep });
    const started = Date.now();
    const error = (await client.chat({ messages: [{ role: 'user', content: 'x' }] }, { label: 'hung', timeoutMs: 25, onAttempt }).catch((e: unknown) => e)) as ModelErrorLike;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(error).toBeInstanceOf(lib.ModelError);
    expect(error.kind).toBe('timeout');
    expect(error.attempts).toBe(2);
    expect(error.attemptLog).toHaveLength(2);
    expect(error.message).toContain('hung');
    expect(error.message).toContain('timeout after 25 ms');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledTimes(1);
    expect(onAttempt).toHaveBeenCalledTimes(2);
    expect(onAttempt.mock.calls.every((call) => call[0].ok === false)).toBe(true);
    expect(client.stats).toMatchObject({ requests: 1, attempts: 2, retries: 1, failures: 1 });
  });

  it('a fetch mock that ignores AbortSignal still times out via the race', async () => {
    const fetchImpl = vi.fn<FetchImpl>(() => new Promise<FetchResponse>(() => {}));
    const client = lib.createModelClient({ baseUrl: 'http://lan/v1', model: 'm', retry: 0, fetchImpl, sleep: async () => {} });
    const error = (await client.chat({ messages: [{ role: 'user', content: 'x' }] }, { timeoutMs: 20 }).catch((e: unknown) => e)) as ModelErrorLike;
    expect(error.kind).toBe('timeout');
    expect(error.attempts).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
