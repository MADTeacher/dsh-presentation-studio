/* global document, fetch, setInterval, clearInterval, URL, React */
/*
 * Host transport for the Presentations page:
 *   - `prsExecuteCommand` — UI → host remote command. DSH's
 *     `ctx.remote.commands.execute` resolves to a `RemoteResult<T>`:
 *     `{ok:true, value:T}` or `{ok:false, error}`. We unwrap `value` on success,
 *     pass the original `error` through on failure, and keep the legacy shapes
 *     (`{commandId, result:{kind,text}}`, `{kind,text}`) as a fallback. Never
 *     throws; local/malformed failures come back as `{ok:false, error:{code:'E410', message}}`.
 *     T2.4 bridge uses the same helper (same factory scope) for its own
 *     selection command.
 *   - `useHostState` — poll `GET /presentation-studio/state` every 1500 ms
 *     (the host has no push channel for third-party plugins; SPIKE-02 §5).
 *     One request in flight at a time (`inFlight` guard) plus an AbortController
 *     aborted on cleanup; a stale/aborted response never touches state.
 *     Keeps the last good snapshot on a transient error and reports the error
 *     separately so the page can show a small warning.
 *   - `prsParseStaticHtml` — extract `<style>` texts (document order) and the
 *     `.prs-slide` element from the host-rendered static HTML. DOMParser is
 *     inert; only host-generated HTML is ever passed here.
 *   - URL helpers.
 */

/* Root-relative state route. Same-origin, cookie-authenticated (auth: required). */
const STATE_URL = '/presentation-studio/state';
/*
 * Root-relative UI command route. UI actions go over HTTP rather than
 * `ctx.remote.commands.execute`, because DSH logs every slash-command execution
 * (`command/run`/`command/done`) into the session and renders it in Chat.
 * Keeping page-originated open/preview/save operations off the command
 * registry leaves the chat transcript clean.
 */
const UI_COMMAND_URL = '/presentation-studio/ui';

/** Absolute URL of the host state route (resolved against the document base). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- helper for callers that need the absolute state URL (T2.4 bridge)
function prsStateUrl() {
  try {
    const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : undefined;
    return base ? new URL(STATE_URL, base).href : STATE_URL;
  } catch {
    return STATE_URL;
  }
}

/** Resolve a host-supplied URL (root-relative export/thumb URL) against the document base. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by 40-page.js in the shared factory scope
function prsAbsoluteUrl(url) {
  if (typeof url !== 'string' || url === '') return '';
  try {
    const base = typeof document !== 'undefined' && document.baseURI ? document.baseURI : undefined;
    return base ? new URL(url, base).href : url;
  } catch {
    return url;
  }
}

/**
 * Execute a Presentation Studio UI command.
 *
 * Primary path: same-origin `POST /presentation-studio/ui` with
 * `{command, args, sessionId}`; the host runs the UI service operation without
 * appending DSH command lifecycle events to the session transcript. A JSON
 * envelope `{ok:boolean, ...}` is returned as-is.
 *
 * Fallback (older host / test harness without the HTTP route):
 * `ctx.remote.commands.execute(sessionId, line, [])` resolves to a
 * `RemoteResult<T>`:
 *   - `{ok:true, value}` → use `value` (the DSH `CommandExecution`
 *     `{commandId, result:{kind,text}}`, unwrapped further to `value.result` —
 *     exactly what DSH's own `execute()` does with `result.value.result` — or
 *     directly a `{kind,text}` result);
 *   - `{ok:false, error}` → return the ORIGINAL error `{ok:false, error}` (its
 *     `code`/`message` are preserved, e.g. `gateway/disconnected`);
 *   - anything else is treated as a legacy direct result (`exec.result ?? exec`).
 * `value === undefined` (or `{ok:true, value:undefined}`) is an unknown/malformed
 * command → E410. The envelope JSON is in `result.text` (also when
 * `kind === 'error'`).
 *
 * @param {Function} [t] Optional page translator; local E410 messages go through
 *   DICT (m3, T4.7a): `t(key)` → DICT.ru → the legacy Russian literal. Host
 *   errors (`exec.error`, non-JSON text) are passed through untouched.
 * @returns {Promise<{ok:boolean, error?:{code:string,message:string}, [key:string]:unknown}>}
 *   Never throws. E410 is used for a missing session/remote, a rejected
 *   execute call, an empty/undefined result and non-JSON text.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by 40-page.js and by the T2.4 bridge in the shared factory scope
async function prsExecuteCommand(ctx, sessionId, command, args, t) {
  const tr = function (key) {
    return prsText(t, key);
  };
  const fail = function (message) {
    return { ok: false, error: { code: 'E410', message: message || tr('commandNoResult') } };
  };
  try {
    if (!sessionId) return fail(tr('commandNoSession'));
    const payloadArgs = args === undefined ? {} : args;
    let response = null;
    try {
      if (typeof fetch === 'function') {
        response = await fetch(UI_COMMAND_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          credentials: 'same-origin',
          cache: 'no-store',
          body: JSON.stringify({ command: String(command), args: payloadArgs, sessionId: String(sessionId) }),
        });
      }
    } catch {
      response = null;
    }
    if (response && typeof response.json === 'function') {
      let parsed = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed;
    }
    const commands = ctx && ctx.remote && ctx.remote.commands ? ctx.remote.commands : null;
    if (!commands || typeof commands.execute !== 'function') return fail(tr('commandUnavailable'));
    const line = '/' + String(command) + (args === undefined ? '' : ' ' + JSON.stringify(args));
    let exec;
    try {
      exec = await commands.execute(sessionId, line, []);
    } catch (error) {
      return fail(prsErrorMessage(error));
    }
    /* Real DSH RemoteResult failure: keep the carrier/gateway error as-is. */
    if (exec && typeof exec === 'object' && exec.ok === false) {
      const original = exec.error;
      if (original && typeof original === 'object') return { ok: false, error: original };
      return fail(typeof original === 'string' && original ? original : tr('commandNotExecuted'));
    }
    let res;
    if (exec && typeof exec === 'object' && exec.ok === true) {
      /*
       * Real DSH RemoteResult success: the business value lives in `exec.value`
       * (a CommandExecution `{commandId, result:{kind,text}}`; DSH itself reads
       * `result.value.result`). Also accept a direct `{kind,text}` as the value.
       */
      const value = exec.value;
      res = value && typeof value === 'object' && value.result ? value.result : value;
    } else {
      /* Legacy direct CommandExecution / result object handed back by older hosts/tests. */
      res = exec && exec.result ? exec.result : exec;
    }
    if (res === undefined || res === null) return fail(tr('commandNoResult'));
    const text = res ? res.text : undefined;
    let parsed = null;
    if (typeof text === 'string') {
      try {
        parsed = JSON.parse(text);
      } catch {
        return fail(text);
      }
    } else if (text && typeof text === 'object') {
      parsed = text;
    }
    if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') {
      if (res && res.kind === 'error' && parsed.ok !== false) {
        const message = parsed.error && typeof parsed.error.message === 'string' ? parsed.error.message : 'command failed';
        return fail(message);
      }
      return parsed;
    }
    return fail(typeof text === 'string' ? text : tr('commandNoResult'));
  } catch (error) {
    return fail(prsErrorMessage(error));
  }
}

/**
 * Poll the host state snapshot while `enabled`.
 *
 * The first request runs immediately, then every 1500 ms. A failed request
 * only sets `error` (e.g. `HTTP 404`); `state` keeps the last successful
 * snapshot. All state updates are guarded by an `alive` flag and the interval
 * is cleared on unmount/dependency change.
 *
 * When both `deckId` and `slideId` are non-empty, the same request carries
 * `x-prs-deck`/`x-prs-slide`; the host then adds `slideDigest` — the
 * canonical-source hash of that slide — to the payload. The live editor compares
 * that digest with its loaded hash to detect external file changes, so the
 * 1.5 s state poll needs no `prs_slide_source_get` command (no session-transcript
 * entry and no state revision bump from polling).
 *
 * @returns {{state: object|null, error: string|null, refresh: () => void}}
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by 40-page.js in the shared factory scope
function useHostState(enabled, deckId, slideId) {
  const [state, setState] = React.useState(null);
  const [error, setError] = React.useState(null);
  const [nonce, setNonce] = React.useState(0);
  const pollDeckId = typeof deckId === 'string' ? deckId : '';
  const pollSlideId = typeof slideId === 'string' ? slideId : '';
  React.useEffect(
    function () {
      if (!enabled) return undefined;
    let alive = true;
    let inFlight = false;
    let controller = null;
    const load = async function () {
      /* At most one poll in flight: a slow response must not pile requests up. */
      if (!alive || inFlight) return;
      inFlight = true;
      controller = typeof AbortController === 'function' ? new AbortController() : null;
      try {
        const options = { credentials: 'same-origin', cache: 'no-store' };
        if (controller) options.signal = controller.signal;
        if (pollDeckId !== '' && pollSlideId !== '') {
          options.headers = { 'x-prs-deck': pollDeckId, 'x-prs-slide': pollSlideId };
        }
        const response = await fetch(STATE_URL, options);
        if (!response || !response.ok) throw new Error('HTTP ' + (response ? response.status : '?'));
        const data = await response.json();
        if (!alive) return;
          if (data && typeof data === 'object') {
            setState(data);
            setError(null);
          } else {
            setError('invalid state payload');
          }
        } catch (err) {
          const aborted = !!(controller && controller.signal && controller.signal.aborted);
          if (alive && !aborted) setError(prsErrorMessage(err) || 'state request failed');
        } finally {
          inFlight = false;
        }
      };
      load();
      const timer = setInterval(load, 1500);
      return function () {
        alive = false;
        clearInterval(timer);
        if (controller) {
          try {
            controller.abort();
          } catch {
            /* AbortController.abort is best-effort on cleanup. */
          }
          controller = null;
        }
      };
    },
    [enabled, nonce, pollDeckId, pollSlideId],
  );
  const refresh = React.useCallback(function () {
    setNonce(function (value) {
      return value + 1;
    });
  }, []);
  return { state: state, error: error, refresh: refresh };
}

/*
 * Small one-entry parse cache: `html` strings from the host are immutable per
 * render and React re-renders (selection/highlight changes) must not re-parse
 * the same document. Bounded to the last html value on purpose.
 */
const PRS_PARSE_CACHE = { html: null, parsed: null };

/**
 * Parse host static HTML into `{styles, body}`.
 *   styles — text of every `<style>` in document order;
 *   body   — `outerHTML` of the `.prs-slide` element.
 * Throws `Error('invalid slide html')` when there is no slide element.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- used by 30-shadow-canvas.js in the shared factory scope
function prsParseStaticHtml(html) {
  if (typeof html !== 'string' || html === '') throw new Error('invalid slide html');
  if (PRS_PARSE_CACHE.html === html && PRS_PARSE_CACHE.parsed) return PRS_PARSE_CACHE.parsed;
  if (typeof DOMParser === 'undefined') throw new Error('DOMParser is unavailable');
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const styles = [];
  const styleNodes = doc.querySelectorAll('style');
  for (let i = 0; i < styleNodes.length; i += 1) {
    const node = styleNodes[i];
    if (node && typeof node.textContent === 'string') styles.push(node.textContent);
  }
  const slideEl = doc.querySelector('.prs-slide');
  if (!slideEl) throw new Error('invalid slide html');
  const body = slideEl.outerHTML;
  if (typeof body !== 'string' || body === '') throw new Error('invalid slide html');
  const parsed = { styles: styles, body: body };
  PRS_PARSE_CACHE.html = html;
  PRS_PARSE_CACHE.parsed = parsed;
  return parsed;
}
