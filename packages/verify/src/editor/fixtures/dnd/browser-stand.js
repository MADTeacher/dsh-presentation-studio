/* global window, document, Promise, setTimeout */
/*
 * T4.3 Playwright stand (test-only; NOT client source).
 *
 * dnd-browser.test.ts loads the REAL built `dist/client.js` with a test-only
 * exposure line appended inside its factory (`prsExtensions`, the workbench
 * hook, `prsParseStaticHtml`, `PRS_OVERLAY_CSS`, `DICT`), then this file:
 *   - installs the tiny module loader that captures the factory;
 *   - renders the same shadow-DOM structure ShadowSlide produces (slide styles,
 *     PRS_OVERLAY_CSS, .prs-canvas-stage-root → .prs-shadow-body + overlay),
 *     scaled by `transform: scale(0.5)` like ShadowCanvas;
 *   - runs the real `useSlideWorkbench` and the real history hook via the same
 *     tiny hook runtime the T4.1 tests use;
 *   - builds the `surface` contract and installs the real `dnd` feature from
 *     `prsExtensions.canvasFeatures` (no production code is replaced);
 *   - serves host envelopes (from the real host commands, precomputed in Node)
 *     through a fake `ctx.remote.commands.execute` and logs every command.
 */
(function () {
  'use strict';

  var captured = null;

  window.__ModuleLoader__ = {
    load: function (cap) {
      captured = cap;
    },
  };

  function createHookRuntime() {
    var slots = [];
    var cursor = 0;
    var component = null;
    var scheduled = false;
    var unmounted = false;

    function depsChanged(prev, next) {
      if (prev === undefined || next === undefined) return true;
      if (prev.length !== next.length) return true;
      for (var i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) return true;
      }
      return false;
    }

    function render() {
      if (component === null) throw new Error('stand: no component set');
      scheduled = false;
      cursor = 0;
      component();
      for (var i = 0; i < slots.length; i += 1) {
        var slot = slots[i];
        if (!slot || slot.kind !== 'effect' || !slot.run) continue;
        slot.run = false;
        if (typeof slot.cleanup === 'function') {
          try {
            slot.cleanup();
          } catch {
            /* keep rendering */
          }
        }
        var cleanup = slot.effect();
        slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
      }
    }

    function schedule() {
      if (scheduled || unmounted) return;
      scheduled = true;
      Promise.resolve().then(function () {
        scheduled = false;
        if (!unmounted) render();
      });
    }

    var React = {
      useState: function (initial) {
        var index = cursor;
        cursor += 1;
        var slot = slots[index];
        if (slot === undefined || slot.kind !== 'state') {
          slot = { kind: 'state', value: typeof initial === 'function' ? initial() : initial };
          slots[index] = slot;
        }
        var stateSlot = slot;
        return [
          stateSlot.value,
          function (next) {
            var value = typeof next === 'function' ? next(stateSlot.value) : next;
            if (Object.is(value, stateSlot.value)) return;
            stateSlot.value = value;
            schedule();
          },
        ];
      },
      useRef: function (initial) {
        var index = cursor;
        cursor += 1;
        var slot = slots[index];
        if (slot === undefined || slot.kind !== 'ref') {
          slot = { kind: 'ref', value: { current: initial } };
          slots[index] = slot;
        }
        return slot.value;
      },
      useCallback: function (fn) {
        cursor += 1;
        return fn;
      },
      useMemo: function (fn, deps) {
        var index = cursor;
        cursor += 1;
        var existing = slots[index];
        if (existing !== undefined && existing.kind === 'memo' && !depsChanged(existing.deps, deps)) return existing.value;
        var value = fn();
        slots[index] = { kind: 'memo', value: value, deps: deps === undefined ? undefined : deps.slice() };
        return value;
      },
      useEffect: function (fn, deps) {
        var index = cursor;
        cursor += 1;
        var existing = slots[index];
        var changed = existing === undefined || depsChanged(existing.deps, deps);
        slots[index] = {
          kind: 'effect',
          deps: deps === undefined ? undefined : deps.slice(),
          effect: fn,
          cleanup: existing !== undefined && existing.kind === 'effect' ? existing.cleanup : undefined,
          run: changed,
        };
      },
    };

    return {
      React: React,
      setComponent: function (fn) {
        component = fn;
      },
      render: render,
      unmount: function () {
        unmounted = true;
        for (var i = 0; i < slots.length; i += 1) {
          var slot = slots[i];
          if (!slot || slot.kind !== 'effect' || typeof slot.cleanup !== 'function') continue;
          try {
            slot.cleanup();
          } catch {
            /* best-effort */
          }
          slot.cleanup = undefined;
        }
      },
    };
  }

  function flush() {
    var chain = Promise.resolve();
    for (var i = 0; i < 12; i += 1) {
      chain = chain.then(function () {
        return Promise.resolve();
      });
    }
    return chain.then(function () {
      return new Promise(function (resolve) {
        setTimeout(resolve, 0);
      });
    });
  }

  function makeT(exposed) {
    return function t(key) {
      var args = Array.prototype.slice.call(arguments, 1);
      var ru = (exposed.DICT && exposed.DICT.ru) || {};
      var extra = (exposed.prsExtensions.extraDict && exposed.prsExtensions.extraDict.ru) || {};
      var value = Object.prototype.hasOwnProperty.call(ru, key) ? ru[key] : Object.prototype.hasOwnProperty.call(extra, key) ? extra[key] : key;
      var text = typeof value === 'string' ? value : key;
      for (var i = 0; i < args.length; i += 1) text = text.split('{' + i + '}').join(String(args[i] == null ? '' : args[i]));
      return text;
    };
  }

  function installStage(preview, exposed, scale) {
    var frame = document.getElementById('frame');
    frame.innerHTML = '';
    var host = document.createElement('div');
    host.id = 'shadow-host';
    host.style.width = '1920px';
    host.style.height = '1080px';
    host.style.position = 'absolute';
    host.style.left = '0';
    host.style.top = '0';
    host.style.transform = 'scale(' + scale + ')';
    host.style.transformOrigin = 'top left';
    frame.appendChild(host);
    var shadowRoot = host.attachShadow({ mode: 'open' });
    var parsed = exposed.prsParseStaticHtml(preview.html);
    for (var i = 0; i < parsed.styles.length; i += 1) {
      var style = document.createElement('style');
      style.textContent = parsed.styles[i];
      shadowRoot.appendChild(style);
    }
    var overlayStyle = document.createElement('style');
    overlayStyle.textContent = exposed.PRS_OVERLAY_CSS;
    shadowRoot.appendChild(overlayStyle);
    var stage = document.createElement('div');
    stage.className = 'prs-canvas-stage-root';
    var body = document.createElement('div');
    body.className = 'prs-shadow-body';
    body.innerHTML = parsed.body;
    var overlay = document.createElement('div');
    overlay.className = 'prs-canvas-overlay';
    overlay.setAttribute('aria-hidden', 'true');
    stage.appendChild(body);
    stage.appendChild(overlay);
    shadowRoot.appendChild(stage);
    var slideEl = shadowRoot.querySelector('.prs-slide');
    if (!slideEl) throw new Error('stand: .prs-slide not found');
    return { host: host, shadowRoot: shadowRoot, slideEl: slideEl, overlayEl: overlay, stage: stage, scale: scale };
  }

  function parseCommand(line) {
    var text = typeof line === 'string' && line.charAt(0) === '/' ? line.slice(1) : String(line || '');
    var gap = text.indexOf(' ');
    var name = gap === -1 ? text : text.slice(0, gap);
    var args = {};
    if (gap !== -1) {
      try {
        args = JSON.parse(text.slice(gap + 1));
      } catch {
        args = {};
      }
    }
    return { name: name, args: args && typeof args === 'object' ? args : {} };
  }

  function createTransport(plan) {
    var current = {
      preview: plan.preview,
      sourceGet: plan.sourceGet || plan.preview,
      patchResponse: plan.patchResponse || null,
      sourcePutResponses: plan.sourcePutResponses || {},
    };
    var log = { commands: [], notices: [], claims: 0, slideErrors: [] };
    function execute(sessionId, line) {
      var parsed = parseCommand(line);
      // Background source_get polls are transport noise for the assertions; record every mutation command.
      if (parsed.name !== 'prs_slide_source_get') log.commands.push({ name: parsed.name, args: parsed.args, at: Date.now() });
      var env;
      if (parsed.name === 'prs_slide_preview') {
        env = current.preview;
      } else if (parsed.name === 'prs_slide_source_get') {
        env = current.sourceGet;
      } else if (parsed.name === 'prs_slide_patch') {
        env = current.patchResponse;
        if (env && env.ok === true) {
          current.sourceGet = env;
          current.preview = env;
        }
      } else if (parsed.name === 'prs_slide_source_put') {
        var map = current.sourcePutResponses;
        env = Object.prototype.hasOwnProperty.call(map, parsed.args.source || '') ? map[parsed.args.source] : { ok: false, error: { code: 'E410', message: 'stand: no source_put response for this source' } };
        if (env && env.ok === true) {
          current.sourceGet = env;
          current.preview = env;
        }
      } else {
        env = { ok: false, error: { code: 'E410', message: 'stand: unexpected command ' + parsed.name } };
      }
      return Promise.resolve({ ok: true, value: { kind: 'text', text: JSON.stringify(env) } });
    }
    return {
      ctx: { remote: { commands: { execute: execute } } },
      log: log,
      current: current,
    };
  }

  async function boot(config) {
    if (captured === null || typeof captured.factory !== 'function') throw new Error('stand: client factory was not captured');
    var runtime = createHookRuntime();
    var fakeReactDom = { createPortal: function (node, target) { return { node: node, target: target }; } };
    captured.factory(function (name) {
      if (name === 'react') return runtime.React;
      if (name === 'react-dom') return fakeReactDom;
      throw new Error('stand: unexpected require(' + name + ')');
    });
    var exposed = window.__prsStandExposed;
    if (!exposed) throw new Error('stand: test-only exposure missing (instrumented client not loaded)');
    var preview = config.preview;
    var transport = createTransport(config.plan || {});
    var log = transport.log;
    var t = makeT(exposed);
    var scale = typeof config.scale === 'number' && config.scale > 0 ? config.scale : 0.5;
    var stage = installStage(preview, exposed, scale);
    var wb = null;
    var hist = null;
    var editing = false;
    function setNotice(notice) {
      log.notices.push(notice);
    }
    runtime.setComponent(function () {
      wb = exposed.useSlideWorkbench({
        ctx: transport.ctx,
        sessionId: 's-test',
        deckId: preview.deckId,
        slideId: preview.slideId,
        busy: false,
        hostState: null,
        setNotice: setNotice,
        t: t,
        onSlideData: function () {},
        onSlideError: function (error) {
          log.slideErrors.push(error);
        },
        onLint: function () {},
      });
      hist = exposed.prsExtensions.historyHook({ workbench: wb.workbench, busy: false, t: t, setNotice: setNotice });
    });
    runtime.render();
    var loaded = await wb.loadPreview(preview.deckId, preview.slideId);
    if (!loaded || loaded.ok !== true) throw new Error('stand: loadPreview failed: ' + JSON.stringify(loaded));
    await flush();
    var surface = {
      shadowRoot: stage.shadowRoot,
      slideEl: stage.slideEl,
      overlayEl: stage.overlayEl,
      getScale: function () {
        return stage.scale;
      },
      getState: function () {
        var state = wb.getState();
        return {
          deckId: preview.deckId,
          slideId: preview.slideId,
          layout: typeof state.layout === 'string' && state.layout !== '' ? state.layout : preview.layout || '',
          layoutInfo: state.layoutInfo || preview.layoutInfo || null,
          source: state.source || '',
          hash: state.hash || '',
          elements: Array.isArray(state.elements) ? state.elements : [],
          editables: Array.isArray(state.editables) ? state.editables : [],
          boxes: state.boxes || {},
          selected: [],
          busy: false,
          readOnly: false,
          pending: state.pending === true,
          editing: editing,
        };
      },
      applyOps: function (ops, opts) {
        return wb.applyOps(ops, opts);
      },
      saveSource: function (source, opts) {
        return wb.saveSource(source, opts);
      },
      select: function () {},
      focusSource: function () {},
      notify: function (kind, text) {
        log.notices.push({ kind: kind === 'error' ? 'error' : 'info', text: text == null ? '' : String(text) });
      },
      t: t,
      setEditing: function (value) {
        editing = value === true;
        if (stage.slideEl && stage.slideEl.classList && typeof stage.slideEl.classList.toggle === 'function') {
          try {
            stage.slideEl.classList.toggle('prs-editing', editing);
          } catch {
            /* class toggle is best-effort */
          }
        }
        return editing;
      },
      isEditing: function () {
        return editing;
      },
      claimClick: function () {
        log.claims += 1;
      },
      holdPreview: function () {
        var release = wb.holdPreview();
        return typeof release === 'function' ? release : function () {};
      },
    };
    var list = Array.isArray(exposed.prsExtensions.canvasFeatures) ? exposed.prsExtensions.canvasFeatures : [];
    // `features` defaults to ['dnd'] (T4.3 tests); T4.6 passes e.g. ['canvas-text'].
    var wanted = Array.isArray(config.features) && config.features.length > 0 ? config.features : ['dnd'];
    var installed = [];
    for (var f = 0; f < wanted.length; f += 1) {
      var feature = null;
      for (var i = 0; i < list.length; i += 1) {
        if (list[i] && list[i].id === wanted[f]) feature = list[i];
      }
      if (feature === null || typeof feature.install !== 'function') throw new Error('stand: feature not registered: ' + wanted[f]);
      installed.push(feature.install(surface));
    }
    function dispose() {
      var results = [];
      for (var d = 0; d < installed.length; d += 1) {
        try {
          if (typeof installed[d] === 'function') results.push(installed[d]());
        } catch {
          /* keep disposing the rest */
        }
      }
      installed = [];
      return results;
    }
    window.__stand = {
      runtime: runtime,
      exposed: exposed,
      stage: stage,
      surface: surface,
      log: log,
      transport: transport,
      plan: config.plan || {},
      t: t,
      dispose: dispose,
      getWb: function () {
        return wb;
      },
      getHist: function () {
        return hist;
      },
    };
    return { ready: true, layout: preview.layout, slideId: preview.slideId, historyHook: typeof hist === 'object' && hist !== null };
  }

  window.__prsTest = {
    boot: boot,
    flush: flush,
  };
})();
