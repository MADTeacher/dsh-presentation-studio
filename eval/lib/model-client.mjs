/**
 * OpenAI-compatible chat-completions client for the executable eval mode
 * (`eval/run.mjs --run`, T6.1). Pure Node built-ins + injectable `fetch` so the
 * unit tests run against a mock without network.
 *
 * Contract (T6.1 p.3):
 *   - par=1: one request at a time (the runner awaits each `chat`);
 *   - timeout >= 300 s from the profile; a timed-out request is retried once
 *     (`retry=1`) and then surfaces as a task-level error (`ModelError.kind`);
 *   - retry only on timeout / network / 429 / 5xx, never on a 4xx client error;
 *   - Lemonade `timings` + `usage` are parsed into one compact `meta` object
 *     (`promptMs`, `promptPerSecond`, `predictedPerSecond`, `ttftMs`,
 *     `reasoningTokens`, ...).
 */

/** Error of a model call after all attempts. `kind`: timeout | network | http-client | http-server | rate-limit | invalid-response. */
export class ModelError extends Error {
  constructor(message, { kind = 'error', status = null, retryable = false, attempts = 1, attemptLog = [] } = {}) {
    super(message);
    this.name = 'ModelError';
    this.kind = kind;
    this.status = status;
    this.retryable = retryable;
    this.attempts = attempts;
    this.attemptLog = attemptLog;
  }
}

/**
 * Extracts the compact metrics of one chat completion from Lemonade's response
 * (`timings`, `usage`, `usage.gufo`, `choices[0]`). Missing fields become null.
 */
export function parseCompletionMetrics(json, { elapsedMs = null, httpStatus = 200 } = {}) {
  const t = (json && typeof json.timings === 'object' && json.timings !== null ? json.timings : {}) || {};
  const u = (json && typeof json.usage === 'object' && json.usage !== null ? json.usage : {}) || {};
  const g = (u && typeof u.gufo === 'object' && u.gufo !== null ? u.gufo : {}) || {};
  const choice = Array.isArray(json?.choices) ? json.choices[0] : undefined;
  const m = (choice && typeof choice.message === 'object' && choice.message !== null ? choice.message : {}) || {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const reasoning = u.completion_tokens_details?.reasoning_tokens;
  return {
    httpStatus,
    elapsedMs,
    promptTokens: num(t.prompt_n) ?? num(u.prompt_tokens),
    promptMs: num(t.prompt_ms) ?? num(g.prefill_ms),
    promptPerSecond: num(t.prompt_per_second) ?? num(u.prompt_tokens_per_second),
    predictedN: num(t.predicted_n),
    predictedMs: num(t.predicted_ms) ?? num(g.decode_ms),
    predictedPerSecond: num(t.predicted_per_second) ?? num(u.completion_tokens_per_second),
    ttftMs: num(g.ttft_ms),
    queueMs: num(g.queue_ms),
    cacheN: num(t.cache_n),
    cachedTokens: num(u.cached_tokens),
    completionTokens: num(u.completion_tokens),
    reasoningTokens: num(reasoning),
    finishReason: typeof choice?.finish_reason === 'string' ? choice.finish_reason : null,
    contentChars: typeof m.content === 'string' ? m.content.length : 0,
    reasoningChars: typeof m.reasoning_content === 'string' ? m.reasoning_content.length : 0,
    toolCallCount: Array.isArray(m.tool_calls) ? m.tool_calls.length : 0,
  };
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Builds a single-flight chat client.
 *
 * @param {{
 *   baseUrl: string, model: string, apiKey?: string|null,
 *   retry?: number, retryDelayMs?: number, requestTimeoutMs?: number,
 *   fetchImpl?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => number,
 * }} options
 */
export function createModelClient(options = {}) {
  const baseUrl = String(options.baseUrl ?? '').replace(/\/+$/, '');
  if (baseUrl === '') throw new Error('createModelClient: baseUrl is required');
  const model = options.model;
  if (typeof model !== 'string' || model === '') throw new Error('createModelClient: model is required');
  const apiKey = typeof options.apiKey === 'string' && options.apiKey !== '' ? options.apiKey : null;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('createModelClient: fetch is not available');
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const defaultRetry = options.retry ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 3000;
  const requestTimeoutMs = options.requestTimeoutMs ?? 300_000;
  const stats = { requests: 0, attempts: 0, retries: 0, failures: 0 };

  /**
   * One chat completion (with up to `retries` retries). Returns {json, meta}.
   * @param {Record<string, unknown>} payload OpenAI payload without `model` (messages, tools, max_tokens, ...)
   * @param {{label?: string, timeoutMs?: number, retries?: number, onAttempt?: (info: object) => void}} [callOptions]
   */
  async function chat(payload, callOptions = {}) {
    const label = callOptions.label ?? 'chat';
    const timeoutMs = callOptions.timeoutMs ?? requestTimeoutMs;
    const retries = callOptions.retries ?? defaultRetry;
    const url = `${baseUrl}/chat/completions`;
    const body = JSON.stringify({ model, ...payload });
    const headers = { 'content-type': 'application/json', ...(apiKey !== null ? { authorization: `Bearer ${apiKey}` } : {}) };
    const attemptLog = [];
    let lastError = null;
    stats.requests += 1;

    for (let attempt = 1; attempt <= retries + 1; attempt += 1) {
      stats.attempts += 1;
      if (attempt > 1) stats.retries += 1;
      const started = now();
      const controller = new AbortController();
      let timer = null;
      const timeoutError = () =>
        new ModelError(`${label}: timeout after ${timeoutMs} ms (attempt ${attempt}/${retries + 1})`, {
          kind: 'timeout',
          retryable: true,
        });
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          try {
            controller.abort();
          } catch {
            // ignore abort errors of mock controllers
          }
          reject(timeoutError());
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      // The timeout promise must never become an unhandled rejection when the
      // request settles first and the timer is cleared afterwards.
      timeoutPromise.catch(() => {});

      try {
        let response;
        try {
          response = await Promise.race([fetchImpl(url, { method: 'POST', headers, body, signal: controller.signal }), timeoutPromise]);
        } catch (error) {
          if (error instanceof ModelError) throw error;
          const name = error && typeof error === 'object' ? String(error.name ?? '') : '';
          const message = error instanceof Error ? error.message : String(error);
          if (name === 'AbortError' || name === 'TimeoutError' || /abort|timeout|timed out/i.test(message)) {
            throw new ModelError(`${label}: timeout after ${timeoutMs} ms (${message})`, { kind: 'timeout', retryable: true });
          }
          throw new ModelError(`${label}: network error: ${message}`, { kind: 'network', retryable: true });
        }
        let text;
        try {
          text = await Promise.race([response.text(), timeoutPromise]);
        } catch (error) {
          if (error instanceof ModelError) throw error;
          throw new ModelError(`${label}: network error while reading body: ${error instanceof Error ? error.message : String(error)}`, {
            kind: 'network',
            retryable: true,
          });
        }
        const elapsedMs = Math.round(now() - started);
        const status = typeof response.status === 'number' ? response.status : null;
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        const ok = response.ok === true && json !== null && json.error === undefined && Array.isArray(json.choices) && json.choices.length > 0;
        if (!ok) {
          const retryable = status === null || status === 429 || status >= 500;
          const kind = status === 429 ? 'rate-limit' : status !== null && status >= 500 ? 'http-server' : status === null ? 'invalid-response' : 'http-client';
          const snippet = text.length > 400 ? `${text.slice(0, 400)}…` : text;
          const err = new ModelError(`${label}: HTTP ${status ?? '?'}: ${snippet}`, { kind, status, retryable });
          err._attempt = { attempt, ok: false, status, elapsedMs, error: err.message };
          err._retryable = retryable;
          throw err;
        }
        const meta = {
          ...parseCompletionMetrics(json, { elapsedMs, httpStatus: status }),
          attempts: attempt,
          retried: attempt > 1,
          attemptLog: [...attemptLog, { attempt, ok: true, status, elapsedMs }],
        };
        attemptLog.push({ attempt, ok: true, status, elapsedMs });
        if (typeof callOptions.onAttempt === 'function') callOptions.onAttempt({ label, attempt, ok: true, elapsedMs, status });
        return { json, meta };
      } catch (error) {
        const elapsedMs = Math.round(now() - started);
        let err;
        if (error instanceof ModelError) err = error;
        else {
          const message = error instanceof Error ? error.message : String(error);
          err = new ModelError(`${label}: ${message}`, { kind: 'network', retryable: true });
        }
        const entry = error && error._attempt ? error._attempt : { attempt, ok: false, status: null, elapsedMs, error: err.message };
        attemptLog.push(entry);
        if (typeof callOptions.onAttempt === 'function') callOptions.onAttempt({ label, attempt, ok: false, elapsedMs, status: entry.status ?? null, error: err.message });
        lastError = err;
        const retryable = error && error._retryable !== undefined ? error._retryable : err.retryable !== false;
        if (!retryable || attempt > retries) break;
        await sleep(retryDelayMs);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }
    stats.failures += 1;
    const finalError = new ModelError(lastError instanceof Error ? lastError.message : `${label}: request failed`, {
      kind: lastError?.kind ?? 'error',
      status: lastError?.status ?? null,
      retryable: lastError?.retryable ?? false,
      attempts: attemptLog.length,
      attemptLog,
    });
    throw finalError;
  }

  return {
    chat,
    stats,
    baseUrl,
    model,
  };
}
