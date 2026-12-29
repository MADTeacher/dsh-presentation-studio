/**
 * T2.6 transport seam tests — the REAL `20-transport.js` evaluated in a VM.
 *
 * The T2.5 tests only checked the client source as strings; the gate-2 review
 * showed both live bugs stayed invisible:
 * - `prsExecuteCommand` unwrapped `exec.result` but real DSH
 *   `ctx.remote.commands.execute` resolves to `RemoteResult<T>`
 *   (`{ok:true, value}` | `{ok:false, error}` — `@deepseek-ai/dsh-typert-protocol/src/types.ts`,
 *   used by `dsh-client-ui-commands/src/client/service.ts` as `result.value.result`);
 * - `useHostState` polled with bare `setInterval` (overlapping requests possible).
 *
 * Covered here:
 * 0. primary UI path: same-origin `POST /presentation-studio/ui` returns the
 *    envelope and NEVER calls `ctx.remote.commands.execute` (so DSH writes no
 *    `command/run`/`command/done` card into Chat);
 * 1. `{ok:true, value:{commandId, result:{kind,text}}}` → the parsed command envelope;
 * 2. `{ok:true, value:{kind,text}}` → the parsed command envelope;
 * 3. `{ok:false, error}` → the ORIGINAL error (code/message preserved);
 * 4. `undefined` / `{ok:true}` / `{ok:true, value:undefined}` → E410;
 * 5. legacy `{commandId,result}` and `{kind,text}` shapes keep working;
 * 6. missing session/remote, throwing execute and non-JSON text → E410 (never throws);
 * 7. `useHostState`: one in-flight request at a time, `AbortController` aborted on
 *    cleanup, a stale/aborted response never sets state, last good state kept on
 *    a transient error.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

import { REPO_ROOT } from './helpers';

const TRANSPORT_FILE = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts', '20-transport.js');
// The real bundle is one factory scope; `20-transport.js` calls `prsErrorMessage`
// from `00-prelude.js`, so the VM evaluates both fragments in the same context.
const PRELUDE_FILE = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts', '00-prelude.js');
const SOURCE = readFileSync(PRELUDE_FILE, 'utf8') + '\n\n' + readFileSync(TRANSPORT_FILE, 'utf8');

type Envelope = { ok: boolean; error?: { code?: string; message?: string }; [key: string]: unknown };

interface TransportApi {
  prsExecuteCommand: (ctx: unknown, sessionId: unknown, command: string, args?: unknown) => Promise<Envelope>;
  useHostState: (enabled: boolean, deckId?: string | null, slideId?: string | null) => { state: unknown; error: unknown; refresh: () => void };
  prsAbsoluteUrl: (url: unknown) => string;
}

interface Sandbox {
  React: Record<string, unknown>;
  fetch: unknown;
  setInterval: unknown;
  clearInterval: unknown;
  AbortController: unknown;
  [key: string]: unknown;
}

/** Evaluates the real transport fragment in a fresh VM context with the given globals. */
function loadTransport(overrides: Record<string, unknown> = {}): TransportApi {
  const React = {
    useState: (init: unknown) => [init, () => {}],
    useEffect: () => undefined,
    useCallback: (fn: unknown) => fn,
  };
  const sandbox: Sandbox = {
    console,
    document: undefined,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    setInterval,
    clearInterval,
    URL,
    AbortController,
    React,
    ...overrides,
  };
  runInNewContext(SOURCE, sandbox, { filename: '20-transport.js' });
  if (typeof sandbox['prsExecuteCommand'] !== 'function') throw new Error('prsExecuteCommand is not reachable in the VM context');
  return sandbox as unknown as TransportApi;
}

/** Runs `prsExecuteCommand` against a fake remote whose execute resolves to `result`. */
async function executeWith(
  result: unknown,
  args: unknown = { a: 1 },
): Promise<{ env: Envelope; execute: ReturnType<typeof vi.fn> }> {
  const execute = vi.fn(async () => result);
  const api = loadTransport();
  const env = await api.prsExecuteCommand({ remote: { commands: { execute } } }, 'sess-1', 'prs_decks_list', args);
  return { env, execute };
}

const COMMAND_ENVELOPE = { ok: true, decks: [{ id: 'basic', title: 'Basic', slides: 15, lint: null }], decksRoot: '/tmp/decks' };
const TEXT = JSON.stringify(COMMAND_ENVELOPE);

describe('prsExecuteCommand primary HTTP UI route (no Chat transcript entries)', () => {
  it('POSTs {command,args,sessionId} to /presentation-studio/ui and returns its envelope without calling the DSH commands remote', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => COMMAND_ENVELOPE }));
    const execute = vi.fn(async () => ({ ok: true, value: { kind: 'success', text: TEXT } }));
    const api = loadTransport({ fetch: fetchMock });
    const env = await api.prsExecuteCommand({ remote: { commands: { execute } } }, 'sess-1', 'prs_decks_list', { a: 1 });
    expect(env).toEqual(COMMAND_ENVELOPE);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith('/presentation-studio/ui', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      credentials: 'same-origin',
      cache: 'no-store',
      body: JSON.stringify({ command: 'prs_decks_list', args: { a: 1 }, sessionId: 'sess-1' }),
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('passes an empty object as args when args is undefined and returns a domain error envelope as-is', async () => {
    const domainError = { ok: false, error: { code: 'E403', message: 'busy' } };
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => domainError }));
    const execute = vi.fn(async () => ({ ok: true, value: { kind: 'success', text: TEXT } }));
    const api = loadTransport({ fetch: fetchMock });
    expect(await api.prsExecuteCommand({ remote: { commands: { execute } } }, 'sess-1', 'prs_slide_preview', undefined)).toEqual(domainError);
    expect(JSON.parse(String((fetchMock.mock.calls[0] as unknown[])[1] && ((fetchMock.mock.calls[0] as unknown[])[1] as { body?: string }).body))).toEqual({
      command: 'prs_slide_preview',
      args: {},
      sessionId: 'sess-1',
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it('falls back to the DSH commands remote only when the HTTP route is unavailable (404/non-JSON/network failure)', async () => {
    for (const response of [
      { ok: false, status: 404, json: async () => ({}) },
      { ok: true, status: 200, json: async () => { throw new SyntaxError('not json'); } },
    ]) {
      const execute = vi.fn(async () => ({ ok: true, value: { kind: 'success', text: TEXT } }));
      const api = loadTransport({ fetch: vi.fn(async () => response) });
      expect(await api.prsExecuteCommand({ remote: { commands: { execute } } }, 'sess-1', 'prs_decks_list', {})).toEqual(COMMAND_ENVELOPE);
      expect(execute).toHaveBeenCalledTimes(1);
    }
    const execute = vi.fn(async () => ({ ok: true, value: { kind: 'success', text: TEXT } }));
    const api = loadTransport({ fetch: vi.fn(async () => { throw new Error('offline'); }) });
    expect(await api.prsExecuteCommand({ remote: { commands: { execute } } }, 'sess-1', 'prs_decks_list', {})).toEqual(COMMAND_ENVELOPE);
    expect(execute).toHaveBeenCalledTimes(1);
  });
});

describe('prsExecuteCommand and the real DSH RemoteResult envelope (T2.6 B2)', () => {
  it('unwraps {ok:true, value:{commandId, result:{kind,text}}} from the real remote', async () => {
    const remote: unknown = { ok: true, value: { commandId: 'cmd-1', result: { kind: 'success', text: TEXT } } };
    const { env, execute } = await executeWith(remote);
    expect(env).toEqual(COMMAND_ENVELOPE);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith('sess-1', '/prs_decks_list {"a":1}', []);
  });

  it('unwraps {ok:true, value:{kind,text}} (a direct result as the value)', async () => {
    const { env } = await executeWith({ ok: true, value: { kind: 'success', text: TEXT } });
    expect(env).toEqual(COMMAND_ENVELOPE);
    expect(env.ok).toBe(true);
  });

  it('passes {ok:false, error} through unchanged (original code and message preserved)', async () => {
    const error = { code: 'gateway/disconnected', message: 'carrier lost', details: { attempt: 2 } };
    const { env } = await executeWith({ ok: false, error });
    expect(env).toEqual({ ok: false, error });
    expect(env.ok).toBe(false);
    expect(env.error).toEqual(error);
    expect(env.error?.code).toBe('gateway/disconnected');
    expect(env.error?.message).toBe('carrier lost');
  });

  it('maps undefined / {ok:true} / {ok:true,value:undefined} / null value to E410 without throwing', async () => {
    for (const remote of [undefined, { ok: true }, { ok: true, value: undefined }, null]) {
      const { env } = await executeWith(remote);
      expect(env, JSON.stringify(remote)).toMatchObject({ ok: false, error: { code: 'E410' } });
      expect(env.error?.message).toBe('команда не вернула результат');
      expect(JSON.stringify(env)).not.toContain('at ');
    }
  });

  it('keeps the legacy {commandId,result} and {kind,text} shapes as a fallback', async () => {
    const commandExecution = { commandId: 'cmd-legacy', result: { kind: 'success', text: TEXT } };
    expect((await executeWith(commandExecution)).env).toEqual(COMMAND_ENVELOPE);
    expect((await executeWith({ kind: 'success', text: TEXT })).env).toEqual(COMMAND_ENVELOPE);
  });

  it('handles legacy error results and non-JSON text as before', async () => {
    const plain = await executeWith({ kind: 'error', text: 'boom' });
    expect(plain.env).toEqual({ ok: false, error: { code: 'E410', message: 'boom' } });

    const notJson = await executeWith({ ok: true, value: { kind: 'success', text: '<html>not json' } });
    expect(notJson.env).toEqual({ ok: false, error: { code: 'E410', message: '<html>not json' } });

    const malformed = await executeWith({ ok: true, value: { kind: 'success', text: '{bad' } });
    expect(malformed.env).toMatchObject({ ok: false, error: { code: 'E410' } });

    // A JSON envelope that says ok:false is returned as-is even when the transport kind is 'error'.
    const domainError = JSON.stringify({ ok: false, error: { code: 'E401', message: 'дека не найдена' } });
    expect((await executeWith({ ok: true, value: { kind: 'error', text: domainError } })).env).toEqual({
      ok: false,
      error: { code: 'E401', message: 'дека не найдена' },
    });
    // Error kind + an affirmative envelope is treated as a failure with its message.
    const contradiction = await executeWith({ ok: true, value: { kind: 'error', text: TEXT } });
    expect(contradiction.env).toEqual({ ok: false, error: { code: 'E410', message: 'command failed' } });
  });

  it('turns a throwing execute, missing session/remote and {ok:false} without error into E410 — never throws', async () => {
    const api = loadTransport();
    const throwing = {
      remote: {
        commands: {
          execute: async () => {
            throw new Error('socket closed');
          },
        },
      },
    };
    expect(await api.prsExecuteCommand(throwing, 'sess-1', 'prs_decks_list', {})).toEqual({
      ok: false,
      error: { code: 'E410', message: 'socket closed' },
    });
    expect(await api.prsExecuteCommand({ remote: { commands: { execute: async () => ({ ok: true }) } } }, '', 'x', {})).toMatchObject({
      ok: false,
      error: { code: 'E410' },
    });
    expect(await api.prsExecuteCommand({}, 'sess-1', 'x', {})).toMatchObject({ ok: false, error: { code: 'E410' } });
    expect(await api.prsExecuteCommand(null, 'sess-1', 'x', {})).toMatchObject({ ok: false, error: { code: 'E410' } });
    expect(await executeWith({ ok: false })).toMatchObject({ env: { ok: false, error: { code: 'E410' } } });
  });

  it('builds the command line without arguments when args is undefined', async () => {
    const execute = vi.fn(async () => ({ ok: true, value: { kind: 'success', text: TEXT } }));
    const api = loadTransport();
    await api.prsExecuteCommand({ remote: { commands: { execute } } }, 'sess-1', 'prs_decks_list', undefined);
    expect(execute).toHaveBeenCalledWith('sess-1', '/prs_decks_list', []);
  });

  it('prsAbsoluteUrl resolves root-relative URLs against document.baseURI (or returns them unchanged)', () => {
    const api = loadTransport({ document: { baseURI: 'http://192.0.2.71:3081/chat/abc' } });
    expect(api.prsAbsoluteUrl('/presentation-studio/export/basic/basic/basic.html')).toBe(
      'http://192.0.2.71:3081/presentation-studio/export/basic/basic/basic.html',
    );
    expect(api.prsAbsoluteUrl('')).toBe('');
    expect(loadTransport().prsAbsoluteUrl('/x')).toBe('/x');
  });
});

/* -------------------------------------------------------------------------- */
/* useHostState polling: in-flight guard + AbortController                     */
/* -------------------------------------------------------------------------- */

interface PendingFetch {
  url: string;
  options: { credentials?: string; cache?: string; signal?: AbortSignal; headers?: Record<string, string> };
  resolve: (response: unknown) => void;
  reject: (error: unknown) => void;
}

interface PollHarness {
  api: TransportApi;
  sets: { index: number; value: unknown }[];
  effects: (() => unknown)[];
  fetchCalls: PendingFetch[];
  intervals: { callback: () => unknown; ms: number }[];
  cleared: unknown[];
  runEffect: () => () => void;
}

function makePollHarness(deckId?: string, slideId?: string): PollHarness {
  const states: unknown[] = [null, null, 0];
  let hookIndex = 0;
  const sets: { index: number; value: unknown }[] = [];
  const effects: (() => unknown)[] = [];
  const React = {
    useState() {
      const index = hookIndex;
      hookIndex += 1;
      return [
        states[index],
        (value: unknown) => {
          sets.push({ index, value });
          const next = typeof value === 'function' ? (value as (previous: unknown) => unknown)(states[index]) : value;
          states[index] = next;
        },
      ];
    },
    useEffect(effect: () => unknown) {
      effects.push(effect);
      return undefined;
    },
    useCallback(fn: unknown) {
      return fn;
    },
  };
  const fetchCalls: PendingFetch[] = [];
  const fakeFetch = (url: string, options: PendingFetch['options']) =>
    new Promise((resolve, reject) => {
      fetchCalls.push({ url, options, resolve, reject });
    });
  const intervals: { callback: () => unknown; ms: number }[] = [];
  const cleared: unknown[] = [];
  const fakeSetInterval = (callback: () => unknown, ms: number) => {
    intervals.push({ callback, ms });
    return intervals.length;
  };
  const fakeClearInterval = (id: unknown) => {
    cleared.push(id);
  };
  hookIndex = 0;
  const api = loadTransport({
    React,
    fetch: fakeFetch,
    setInterval: fakeSetInterval,
    clearInterval: fakeClearInterval,
    AbortController,
  });
  api.useHostState(true, deckId, slideId);
  const runEffect = () => {
    const effect = effects[0];
    if (effect === undefined) throw new Error('useHostState registered no effect');
    const cleanup = effect();
    if (typeof cleanup !== 'function') throw new Error('useHostState effect returned no cleanup');
    return cleanup as () => void;
  };
  return { api, sets, effects, fetchCalls, intervals, cleared, runEffect };
}

/** Lets promise chains (fetch → json → setState) settle. */
async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

describe('useHostState polling guard (T2.6 minor)', () => {
  it('starts one poll immediately, never overlaps requests, updates state and clears the interval', async () => {
    const harness = makePollHarness();
    const cleanup = harness.runEffect();
    expect(harness.intervals).toHaveLength(1);
    expect(harness.intervals[0]?.ms).toBe(1500);
    expect(harness.fetchCalls).toHaveLength(1);

    const first = harness.fetchCalls[0];
    expect(first?.url).toBe('/presentation-studio/state');
    expect(first?.options.credentials).toBe('same-origin');
    expect(first?.options.cache).toBe('no-store');
    expect(first?.options.signal).toBeInstanceOf(AbortSignal);
    expect(first?.options.signal?.aborted).toBe(false);
    // No slide requested → no editor-poll headers on the state request.
    expect(first?.options.headers).toBeUndefined();

    // A tick while the first request is still pending must NOT start a second one.
    harness.intervals[0]?.callback();
    await flush();
    expect(harness.fetchCalls).toHaveLength(1);

    // Resolve the first response: state is stored, the error is cleared.
    first?.resolve({ ok: true, status: 200, json: async () => ({ revision: 7, busy: {} }) });
    await flush();
    expect(harness.sets).toContainEqual({ index: 0, value: { revision: 7, busy: {} } });
    expect(harness.sets).toContainEqual({ index: 1, value: null });

    // The next tick starts exactly one new request.
    harness.intervals[0]?.callback();
    await flush();
    expect(harness.fetchCalls).toHaveLength(2);

    // Cleanup aborts the request in flight and clears the timer.
    cleanup();
    expect(harness.cleared).toEqual([1]);
    expect(harness.fetchCalls[1]?.options.signal?.aborted).toBe(true);

    // A late rejection/response after cleanup never touches state.
    const setsBefore = harness.sets.length;
    harness.fetchCalls[1]?.reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    await flush();
    expect(harness.sets.length).toBe(setsBefore);
    expect(harness.fetchCalls).toHaveLength(2);

    // No further polling after cleanup even if a stray tick survives.
    harness.intervals[0]?.callback();
    await flush();
    expect(harness.fetchCalls).toHaveLength(2);
  });

  it('carries the open deck/slide ids as x-prs-deck/x-prs-slide so the host can attach slideDigest to the same state poll', async () => {
    const harness = makePollHarness('d1', 's1');
    const cleanup = harness.runEffect();
    expect(harness.fetchCalls).toHaveLength(1);
    const first = harness.fetchCalls[0];
    expect(first?.url).toBe('/presentation-studio/state');
    expect(first?.options.headers).toEqual({ 'x-prs-deck': 'd1', 'x-prs-slide': 's1' });
    expect(first?.options.credentials).toBe('same-origin');
    expect(first?.options.cache).toBe('no-store');
    // A state snapshot with a digest is stored like any other snapshot.
    const payload = { revision: 4, busy: {}, slideDigest: { deckId: 'd1', slideId: 's1', hash: 'a'.repeat(64) } };
    first?.resolve({ ok: true, status: 200, json: async () => payload });
    await flush();
    expect(harness.sets).toContainEqual({ index: 0, value: payload });
    cleanup();
  });

  it('sends no digest headers while either id is missing', async () => {
    const onlyDeck = makePollHarness('d1', undefined);
    onlyDeck.runEffect();
    expect(onlyDeck.fetchCalls[0]?.options.headers).toBeUndefined();
    const onlySlide = makePollHarness('', 's1');
    onlySlide.runEffect();
    expect(onlySlide.fetchCalls[0]?.options.headers).toBeUndefined();
  });

  it('keeps the last good snapshot on a transient error and reports the error separately', async () => {
    const harness = makePollHarness();
    const cleanup = harness.runEffect();

    harness.fetchCalls[0]?.resolve({ ok: true, status: 200, json: async () => ({ revision: 2, busy: {} }) });
    await flush();
    expect(harness.sets).toContainEqual({ index: 0, value: { revision: 2, busy: {} } });

    // Next poll fails: the error is reported; `state` is never reset.
    harness.intervals[0]?.callback();
    await flush();
    expect(harness.fetchCalls).toHaveLength(2);
    harness.fetchCalls[1]?.resolve({ ok: false, status: 503, json: async () => ({}) });
    await flush();
    expect(harness.sets).toContainEqual({ index: 1, value: 'HTTP 503' });
    const stateWrites = harness.sets.filter((entry) => entry.index === 0);
    expect(stateWrites).toHaveLength(1);
    expect(stateWrites[0]?.value).toEqual({ revision: 2, busy: {} });

    cleanup();
  });
});
