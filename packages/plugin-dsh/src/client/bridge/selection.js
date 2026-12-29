/* global React */
/*
 * Selection bridge (T2.4): local selection state, sending it to the host with
 * `prs_selection_set`, and the reverse highlight read from the polled host
 * state. This is a plain-JS fragment of the shared factory scope (after
 * `00-prelude.js`, `20-transport.js` and `40-page.js`); no module syntax, no
 * DOM access, no timers. The page calls the hook unconditionally through
 * `prsExtensions.bridge`; the last statement installs it.
 */

/**
 * Hook used by the Presentations page. Always calls the same hooks, also when
 * there is no session/deck/slide yet.
 *
 * @param {{ctx?: unknown, sessionId?: string|null, deckId?: string|null, slideId?: string|null,
 *          busy?: boolean, hostState?: object|null, setNotice?: Function, t?: Function}} input
 * @returns {{selected: string[], highlighted: string[], onPick: Function,
 *            sendSelection: Function, sending: boolean}}
 */
function useSelectionBridge(input) {
  const args = input || {};
  const ctx = args.ctx;
  const sessionId = args.sessionId;
  const deckId = args.deckId;
  const slideId = args.slideId;
  const busy = args.busy === true;
  const hostState = args.hostState;
  const setNotice = args.setNotice;
  const t = args.t;

  const [selected, setSelected] = React.useState([]);
  const [sending, setSending] = React.useState(false);

  /* Switching slide or deck clears only the local (not yet sent) selection. */
  React.useEffect(function () {
    setSelected([]);
  }, [deckId, slideId]);

  /* Reverse highlight: only a highlight of the current deck AND current slide. */
  const highlighted = React.useMemo(function () {
    const h = deckId ? hostState?.highlights?.[deckId] : null;
    return h && h.slideId === slideId && Array.isArray(h.elementIds) ? h.elementIds : [];
  }, [deckId, slideId, hostState]);

  /* busy blocks local picking; it does not clear what was already selected. */
  const onPick = React.useCallback(function (id, additive) {
    if (busy) return;
    if (id === null || id === undefined) {
      setSelected([]);
      return;
    }
    setSelected(function (prev) {
      const current = Array.isArray(prev) ? prev : [];
      if (additive) {
        if (current.indexOf(id) !== -1) {
          return current.filter(function (item) {
            return item !== id;
          });
        }
        return current.concat([id]);
      }
      if (current.length === 1 && current[0] === id) return [];
      return [id];
    });
  }, [busy]);

  const sendSelection = React.useCallback(async function () {
    if (busy || sending || !sessionId || !deckId || !slideId || selected.length === 0) return;
    setSending(true);
    try {
      let env = null;
      try {
        env = await prsExecuteCommand(ctx, sessionId, 'prs_selection_set', {
          deckId: deckId,
          slideId: slideId,
          elementIds: selected,
        });
      } catch (error) {
        env = {
          ok: false,
          error: { code: 'E410', message: error && typeof error.message === 'string' ? error.message : String(error) },
        };
      }
      if (env && env.ok === true) {
        let text = '';
        try {
          text = typeof t === 'function' ? t('selectionSent', selected.length) : '';
        } catch {
          text = '';
        }
        if (typeof text !== 'string' || text === '' || text === 'selectionSent') text = 'Selection sent.';
        if (typeof setNotice === 'function') {
          try {
            setNotice({ kind: 'info', text: text });
          } catch {
            /* a notice failure must not fail an already delivered selection */
          }
        }
        return;
      }
      const message = env && env.error && typeof env.error.message === 'string' ? env.error.message : '';
      let text = '';
      try {
        text = typeof t === 'function' ? t('selectionFailed', message) : '';
      } catch {
        text = '';
      }
      if (typeof text !== 'string' || text === '' || text === 'selectionFailed') text = message || 'Could not send the selection.';
      if (typeof setNotice === 'function') {
        try {
          setNotice({ kind: 'error', text: text });
        } catch {
          /* notices are best-effort */
        }
      }
    } catch (error) {
      if (typeof setNotice === 'function') {
        try {
          setNotice({ kind: 'error', text: error && typeof error.message === 'string' ? error.message : String(error) });
        } catch {
          /* never throw from the hook */
        }
      }
    } finally {
      setSending(false);
    }
  }, [busy, sending, ctx, sessionId, deckId, slideId, selected, setNotice, t]);

  return {
    selected: selected,
    highlighted: highlighted,
    onPick: onPick,
    sendSelection: sendSelection,
    sending: sending,
  };
}

prsExtensions.bridge = useSelectionBridge;
