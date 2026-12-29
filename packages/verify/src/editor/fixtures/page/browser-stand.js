/* global window, document, React, ReactDOM */
/*
 * T4.7a — full-page browser stand for the REAL `dist/client.js`.
 *
 * Unlike the canvas-feature stands (`fixtures/dnd/browser-stand.js`), this one
 * mounts the real `PresentationsPage` registered in the DSH `conversation.view` slot:
 *
 *   1. `window.__ModuleLoader__.load` captures the real lazy-CJS factory;
 *   2. the React/ReactDOM UMD globals (vendored test fixture, see
 *      `fixtures/page/react-umd/README.md`) feed `require('react'|'react-dom')`
 *      exactly like the DSH module table does at runtime;
 *   3. a minimal fake `ctx` registers the real plugin (`conversation.view`
 *      entry `presentations`), the translator comes from the real DICT (ru — the default);
 *   4. `ctx.remote.commands.execute` forwards every UI command to the real host
 *      through `window.__prsHostCall(command, args)` (Playwright
 *      `page.exposeFunction`, backed by `runUiCommand` on a temp deck copy);
 *   5. `GET /presentation-studio/state` is served from a mutable in-page state
 *      (`window.__prsPageStand.setBusy(...)` → the page's normal 1.5 s poll),
 *      so busy/readOnly can be exercised without DSH.
 *
 * No production code is replaced or patched: the unmodified `dist/client.js`
 * runs the real workbench, canvas, canvas-text/dnd/free-box/undo features,
 * CodeMirror and this stand only supplies the host + browser environment.
 */
(function () {
  var moduleDef = null;
  window.__ModuleLoader__ = {
    load: function (def) {
      moduleDef = def;
    },
  };

  var state = {
    revision: 1,
    busy: {},
    highlights: {},
    git: { available: true, error: null, lastCommit: null, externalChange: null },
    gitBusy: null,
  };
  var bootLocale = 'ru';
  var captured = {};
  var booted = null;

  /*
   * T5.2 — merges a partial host-state snapshot into the in-page state:
   * busy/highlights are merged, `git` is merged shallowly, `gitBusy` and
   * `externalChange` are accepted both top-level and inside `git`, and any
   * other key is assigned as is (additive; existing T4 calls keep working).
   */
  function applyStatePatch(next) {
    if (!next || typeof next !== 'object') return;
    if (next.busy && typeof next.busy === 'object') state.busy = Object.assign({}, state.busy, next.busy);
    if (next.highlights && typeof next.highlights === 'object') state.highlights = Object.assign({}, state.highlights, next.highlights);
    if (next.git && typeof next.git === 'object') {
      var gitNext = Object.assign({}, state.git || {}, next.git);
      if (next.git.externalChange === undefined && next.externalChange !== undefined) gitNext.externalChange = next.externalChange;
      state.git = gitNext;
    } else if (Object.prototype.hasOwnProperty.call(next, 'externalChange')) {
      state.git = Object.assign({}, state.git || {}, { externalChange: next.externalChange });
    }
    if (Object.prototype.hasOwnProperty.call(next, 'gitBusy')) state.gitBusy = next.gitBusy;
    Object.keys(next).forEach(function (key) {
      if (key === 'busy' || key === 'highlights' || key === 'git' || key === 'gitBusy' || key === 'externalChange' || key === 'revision') return;
      state[key] = next[key];
    });
  }

  function fakeLocale() {
    return {
      getLocale: function () {
        return { active: bootLocale, locales: [], revision: 1 };
      },
      bind: function () {
        return function (key) {
          return key;
        };
      },
      register: function () {
        return function () {};
      },
    };
  }

  function makeCtx() {
    var locale = fakeLocale();
    return {
      slots: {
        inject: function (name, fn) {
          var dispose = fn();
          return typeof dispose === 'function' ? dispose : function () {};
        },
        register: function (meta, component) {
          captured[meta.name + ':' + (meta.key || meta.id)] = component;
          return function () {};
        },
      },
      effect: function (fn) {
        var dispose = fn();
        return typeof dispose === 'function' ? dispose : function () {};
      },
      get: function (name) {
        return name === 'locale' ? locale : undefined;
      },
      locale: locale,
      remote: {
        commands: {
          execute: async function (sessionId, line) {
            var space = line.indexOf(' ');
            var command = space < 0 ? line.slice(1) : line.slice(1, space);
            var args = space < 0 ? {} : JSON.parse(line.slice(space + 1));
            var env;
            try {
              env = await window.__prsHostCall(command, args);
            } catch (error) {
              env = { ok: false, error: { code: 'E410', message: String(error && error.message ? error.message : error) } };
            }
            return { ok: true, value: { commandId: 'stand', result: { kind: 'success', text: JSON.stringify(env) } } };
          },
        },
      },
    };
  }

  async function boot(config) {
    config = config || {};
    if (!moduleDef || typeof moduleDef.factory !== 'function') throw new Error('prs client module was not loaded (window.__ModuleLoader__)');
    if (!window.React || !window.ReactDOM) throw new Error('React/ReactDOM UMD globals are missing');
    state.busy = {};
    state.highlights = {};
    state.revision = 1;
    state.git = { available: true, error: null, lastCommit: null, externalChange: null };
    state.gitBusy = null;
    delete state.slideDigest;
    bootLocale = config.locale === 'en' ? 'en' : 'ru';
    var sessionId = typeof config.sessionId === 'string' && config.sessionId ? config.sessionId : 's1';
    if (config.busy === true) state.busy[sessionId] = true;
    /* T5.2: optional initial host state (git availability, gitBusy, externalChange, lastCommit…). */
    if (config.state && typeof config.state === 'object') applyStatePatch(config.state);

    /* Poll target for useHostState: same-origin state snapshot, no network.
     * Like the real GET /presentation-studio/state, a request carrying
     * x-prs-deck/x-prs-slide also gets the canonical-source digest of that
     * slide (read through the real host command here; the production client
     * only sends the two headers and never calls prs_slide_source_get). */
    window.fetch = async function (url, options) {
      if (String(url).indexOf('/presentation-studio/state') !== -1) {
        var snapshot = JSON.parse(JSON.stringify(state));
        var requestHeaders = (options && options.headers) || {};
        var deckId = requestHeaders['x-prs-deck'];
        var slideId = requestHeaders['x-prs-slide'];
        if (deckId && slideId && typeof window.__prsHostCall === 'function') {
          try {
            var digestEnv = await window.__prsHostCall('prs_slide_source_get', { deckId: deckId, slideId: slideId });
            if (digestEnv && digestEnv.ok === true && typeof digestEnv.hash === 'string') {
              snapshot.slideDigest = { deckId: deckId, slideId: slideId, hash: digestEnv.hash };
            }
          } catch {
            /* Best-effort, like the host route: no digest means "no external-change signal". */
          }
        }
        return {
          ok: true,
          status: 200,
          json: async function () {
            return snapshot;
          },
        };
      }
      return { ok: false, status: 404, json: async function () { return {}; } };
    };

    var factory = moduleDef.factory;
    var req = function (name) {
      if (name === 'react') return window.React;
      if (name === 'react-dom') return window.ReactDOM;
      throw new Error('unexpected require: ' + name);
    };
    var plugin = factory(req);
    plugin.apply(makeCtx());
    var Page = captured['conversation.view:presentations'];
    if (typeof Page !== 'function') throw new Error('conversation.view:presentations page was not registered');

    var mount = document.getElementById(config.mountId || 'app');
    if (!mount) throw new Error('mount element not found');
    var sessions = { byId: {}, ids: [sessionId] };
    sessions.byId[sessionId] = { id: sessionId, retainedBy: { mainView: 1 } };
    var root = ReactDOM.createRoot(mount);
    var props = {
      useTheme: function (selector) {
        return selector({ active: { colorScheme: 'light' } });
      },
      useSessions: function (selector) {
        return selector(sessions);
      },
      useSessionStatus: function (selector) {
        return selector(new Map([[sessionId, { running: false }]]));
      },
    };
    root.render(React.createElement(Page, props));
    booted = { root: root, page: Page, plugin: plugin, mount: mount, sessionId: sessionId, captured: captured };
    return { ok: true, registered: Object.keys(captured) };
  }

  window.__prsPageStand = {
    boot: boot,
    getState: function () {
      return JSON.parse(JSON.stringify(state));
    },
    setBusy: function (sessionId, busy) {
      state.busy[sessionId] = busy === true;
      state.revision += 1;
    },
    setState: function (next) {
      if (next && typeof next === 'object') {
        applyStatePatch(next);
        state.revision += 1;
      }
    },
    moduleDef: function () {
      return moduleDef;
    },
    booted: function () {
      return booted;
    },
    unmount: function () {
      if (booted) {
        try {
          booted.root.unmount();
        } catch {
          /* already gone */
        }
        booted = null;
      }
    },
  };
})();
