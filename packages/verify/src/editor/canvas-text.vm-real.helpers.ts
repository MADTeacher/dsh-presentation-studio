/**
 * B1 (T4.6) — DOM-less VM harness that runs the REAL `canvas-text` feature with
 * the REAL sanitizer (`src/client/canvas-text/sanitize.js`), NOT an identity
 * stub. Node has no DOM, so the script below appends a tiny HTML parser +
 * DOM/Selection shim (elements, attributes, comments, fragments, ranges,
 * querySelector(All) for simple tag/attribute selectors, entity decoding) to
 * the real fragments and exposes `globalThis.__prsVm.create(config)`.
 *
 * Everything under test is production code: `sanitize.js` parses the entry
 * inner source via DOMParser and rebuilds the editable DOM node by node;
 * `canvas-text.js` runs its real state machine, listeners and op builders.
 * The shim is test-only (not client source) and lives in this verify helper.
 *
 * Harness API (`h = __prsVm.create(config)`):
 *   - config: `{ source, hash?, editables, elements?, domHtml, target,
 *     applyHost? }` — `domHtml` is the slide DOM (`<div class="prs-slide">…`);
 *     `target` is `{tag, id?}` or `{tag, index?}`; `applyHost(ops, opts)` is
 *     an optional real-host callback (returns a host envelope); without it a
 *     local replaceRange simulator applies the op (enough for one-shot edits);
 *   - `h.target`, `h.fire(type, event)`, `h.advance(ms)`, `h.settle()`,
 *     `h.setText(el, text)`, `h.setCaretAtText(el, offset)`, `h.state`,
 *     `h.applyOpsCalls`, `h.calls`, `h.notices`, `h.doc`, `h.slideEl`,
 *     `h.dispose()`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { REPO_ROOT } from './helpers';

const CT_DIR = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'canvas-text');

const VM_RUNTIME = String.raw`
(function () {
  'use strict';

  var NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

  function decodeEntities(text) {
    return String(text).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, function (whole, entity) {
      if (entity.charAt(0) === '#') {
        var code = entity.charAt(1) === 'x' || entity.charAt(1) === 'X' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
        if (isFinite(code) && code > 0 && code <= 1114111) return String.fromCodePoint(code);
        return whole;
      }
      return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, entity) ? NAMED_ENTITIES[entity] : whole;
    });
  }

  function detach(node) {
    var parent = node && node.parentNode;
    if (parent && parent.children) {
      var at = parent.children.indexOf(node);
      if (at !== -1) parent.children.splice(at, 1);
    }
    if (node) {
      node.parentNode = null;
      if (node.nodeType === 1) node.parentElement = null;
    }
  }

  function appendNode(parent, node) {
    if (!node) return node;
    if (node.nodeType === 11) {
      while (node.children.length > 0) appendNode(parent, node.children[0]);
      return node;
    }
    detach(node);
    node.parentNode = parent;
    if (parent.nodeType === 1) node.parentElement = parent;
    parent.children.push(node);
    return node;
  }

  function insertNode(parent, node, ref) {
    if (!node) return node;
    if (node.nodeType === 11) {
      while (node.children.length > 0) insertNode(parent, node.children[0], ref);
      return node;
    }
    detach(node);
    var at = ref ? parent.children.indexOf(ref) : -1;
    if (at === -1) at = parent.children.length;
    node.parentNode = parent;
    if (parent.nodeType === 1) node.parentElement = parent;
    parent.children.splice(at, 0, node);
    return node;
  }

  function detachChildren(el) {
    while (el.children.length > 0) detach(el.children[0]);
  }

  function textOf(node) {
    if (!node) return '';
    if (node.nodeType === 3) return String(node.nodeValue == null ? '' : node.nodeValue);
    if (node.nodeType !== 1 && node.nodeType !== 11) return '';
    var out = '';
    for (var i = 0; i < node.children.length; i += 1) out += textOf(node.children[i]);
    return out;
  }

  function firstElement(el) {
    for (var i = 0; i < el.children.length; i += 1) if (el.children[i].nodeType === 1) return el.children[i];
    return null;
  }

  function siblingOf(el, dir) {
    var parent = el.parentNode;
    if (!parent || !parent.children) return null;
    var at = parent.children.indexOf(el);
    if (at < 0) return null;
    return parent.children[at + dir] || null;
  }

  function elementSiblingOf(el, dir) {
    var cur = siblingOf(el, dir);
    while (cur) {
      if (cur.nodeType === 1) return cur;
      cur = siblingOf(cur, dir);
    }
    return null;
  }

  function cloneNode(node, deep) {
    if (!node) return null;
    if (node.nodeType === 3) return node.ownerDocument.createTextNode(node.nodeValue);
    if (node.nodeType === 8) return node.ownerDocument.createComment(node.nodeValue);
    if (node.nodeType === 11) {
      var f = node.ownerDocument.createDocumentFragment();
      if (deep) for (var j = 0; j < node.children.length; j += 1) f.appendChild(cloneNode(node.children[j], true));
      return f;
    }
    var copy = node.ownerDocument.createElement(node.localName);
    for (var i = 0; i < node.attrs.length; i += 1) copy.setAttribute(node.attrs[i].name, node.attrs[i].value);
    if (deep) for (var k = 0; k < node.children.length; k += 1) copy.appendChild(cloneNode(node.children[k], true));
    return copy;
  }

  function matchesSimple(el, selector) {
    var sel = String(selector).trim();
    if (sel === '' || sel === '*') return true;
    var tag = '';
    var head = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(sel);
    if (head) {
      tag = head[1].toLowerCase();
      sel = sel.slice(head[0].length);
    }
    if (tag && el.localName !== tag) return false;
    if (sel === '') return true;
    var attr = /^\[([a-zA-Z0-9:-]+)(?:=("([^"]*)"|'([^']*)'|([^\]]*)))?\]$/.exec(sel);
    if (!attr) return false;
    var value = el.getAttribute(attr[1]);
    if (value === null) return false;
    if (attr[2] !== undefined) {
      var want = attr[3] !== undefined ? attr[3] : attr[4] !== undefined ? attr[4] : attr[5];
      if (value !== want) return false;
    }
    return true;
  }

  function selectorParts(selector) {
    return String(selector).split(',').map(function (part) {
      return part.trim();
    }).filter(function (part) {
      return part !== '';
    });
  }

  function collectMatches(root, parts, out) {
    for (var i = 0; i < root.children.length; i += 1) {
      var child = root.children[i];
      if (child.nodeType !== 1) continue;
      for (var p = 0; p < parts.length; p += 1) {
        if (matchesSimple(child, parts[p])) {
          out.push(child);
          break;
        }
      }
      collectMatches(child, parts, out);
    }
  }

  function queryAll(root, selector) {
    var out = [];
    collectMatches(root, selectorParts(selector), out);
    return out;
  }

  function makeText(doc, value) {
    var node = {
      nodeType: 3,
      nodeValue: String(value == null ? '' : value),
      ownerDocument: doc,
      parentNode: null,
    };
    Object.defineProperty(node, 'textContent', {
      get: function () {
        return this.nodeValue;
      },
      set: function (v) {
        this.nodeValue = String(v == null ? '' : v);
      },
    });
    return node;
  }

  function makeComment(doc, value) {
    return { nodeType: 8, nodeValue: String(value == null ? '' : value), ownerDocument: doc, parentNode: null, textContent: String(value == null ? '' : value) };
  }

  function makeFragment(doc) {
    var frag = { nodeType: 11, ownerDocument: doc, parentNode: null, children: [] };
    Object.defineProperty(frag, 'childNodes', { get: function () { return frag.children; } });
    Object.defineProperty(frag, 'firstChild', { get: function () { return frag.children.length ? frag.children[0] : null; } });
    Object.defineProperty(frag, 'lastChild', { get: function () { return frag.children.length ? frag.children[frag.children.length - 1] : null; } });
    frag.appendChild = function (node) { return appendNode(frag, node); };
    frag.insertBefore = function (node, ref) { return insertNode(frag, node, ref); };
    frag.removeChild = function (node) { detach(node); return node; };
    frag.replaceChildren = function () {
      detachChildren(frag);
      for (var i = 0; i < arguments.length; i += 1) appendNode(frag, arguments[i]);
    };
    return frag;
  }

  function makeElement(doc, tag) {
    var el = {
      nodeType: 1,
      localName: String(tag).toLowerCase(),
      tagName: String(tag).toUpperCase(),
      ownerDocument: doc,
      parentNode: null,
      parentElement: null,
      attrs: [],
      children: [],
    };
    el.classList = {
      _list: function () {
        return (el.getAttribute('class') || '').split(/\s+/).filter(Boolean);
      },
      add: function (name) {
        var list = el.classList._list();
        if (list.indexOf(name) === -1) list.push(name);
        el.setAttribute('class', list.join(' '));
      },
      remove: function (name) {
        el.setAttribute('class', el.classList._list().filter(function (item) { return item !== name; }).join(' '));
      },
      contains: function (name) {
        return el.classList._list().indexOf(name) !== -1;
      },
    };
    Object.defineProperty(el, 'attributes', { get: function () { return el.attrs; } });
    Object.defineProperty(el, 'childNodes', { get: function () { return el.children; } });
    Object.defineProperty(el, 'firstChild', { get: function () { return el.children.length ? el.children[0] : null; } });
    Object.defineProperty(el, 'lastChild', { get: function () { return el.children.length ? el.children[el.children.length - 1] : null; } });
    Object.defineProperty(el, 'firstElementChild', { get: function () { return firstElement(el); } });
    Object.defineProperty(el, 'nextSibling', { get: function () { return siblingOf(el, 1); } });
    Object.defineProperty(el, 'previousSibling', { get: function () { return siblingOf(el, -1); } });
    Object.defineProperty(el, 'nextElementSibling', { get: function () { return elementSiblingOf(el, 1); } });
    Object.defineProperty(el, 'previousElementSibling', { get: function () { return elementSiblingOf(el, -1); } });
    Object.defineProperty(el, 'cells', {
      get: function () {
        return el.children.filter(function (c) { return c.nodeType === 1 && (c.localName === 'td' || c.localName === 'th'); });
      },
    });
    Object.defineProperty(el, 'textContent', {
      get: function () { return textOf(el); },
      set: function (value) {
        detachChildren(el);
        appendNode(el, doc.createTextNode(String(value == null ? '' : value)));
      },
    });
    el.getAttribute = function (name) {
      var key = String(name).toLowerCase();
      for (var i = 0; i < el.attrs.length; i += 1) if (el.attrs[i].name === key) return el.attrs[i].value;
      return null;
    };
    el.hasAttribute = function (name) { return el.getAttribute(name) !== null; };
    el.setAttribute = function (name, value) {
      var key = String(name).toLowerCase();
      for (var i = 0; i < el.attrs.length; i += 1) {
        if (el.attrs[i].name === key) {
          el.attrs[i].value = String(value);
          return;
        }
      }
      el.attrs.push({ name: key, value: String(value) });
    };
    el.removeAttribute = function (name) {
      var key = String(name).toLowerCase();
      el.attrs = el.attrs.filter(function (attr) { return attr.name !== key; });
    };
    el.appendChild = function (node) { return appendNode(el, node); };
    el.insertBefore = function (node, ref) { return insertNode(el, node, ref); };
    el.removeChild = function (node) { detach(node); return node; };
    el.replaceChildren = function () {
      detachChildren(el);
      for (var i = 0; i < arguments.length; i += 1) appendNode(el, arguments[i]);
    };
    el.contains = function (node) {
      var cur = node;
      while (cur) {
        if (cur === el) return true;
        cur = cur.parentNode;
      }
      return false;
    };
    el.querySelector = function (selector) {
      var list = queryAll(el, selector);
      return list.length ? list[0] : null;
    };
    el.querySelectorAll = function (selector) { return queryAll(el, selector); };
    el.focus = function () { if (doc) doc.activeElement = el; };
    el.addEventListener = function () {};
    el.removeEventListener = function () {};
    return el;
  }

  function makeDocument() {
    var doc = {
      nodeType: 9,
      activeElement: null,
      defaultView: null,
      body: null,
      documentElement: null,
    };
    doc.createElement = function (tag) { return makeElement(doc, tag); };
    doc.createTextNode = function (value) { return makeText(doc, value); };
    doc.createComment = function (value) { return makeComment(doc, value); };
    doc.createDocumentFragment = function () { return makeFragment(doc); };
    doc.createRange = function () { return makeRange(doc); };
    doc.querySelector = function (selector) { return doc.body ? doc.body.querySelector(selector) : null; };
    doc.querySelectorAll = function (selector) { return doc.body ? doc.body.querySelectorAll(selector) : []; };
    doc.ownerDocument = doc;
    return doc;
  }

  /* ---------------------------------------------------------- range -- */

  function makeRange(doc) {
    var range = {
      startContainer: null,
      startOffset: 0,
      endContainer: null,
      endOffset: 0,
      collapsed: true,
    };
    range.setStart = function (node, offset) {
      range.startContainer = node;
      range.startOffset = offset;
      if (range.endContainer === null) {
        range.endContainer = node;
        range.endOffset = offset;
      }
      range.collapsed = range.startContainer === range.endContainer && range.startOffset === range.endOffset;
    };
    range.setEnd = function (node, offset) {
      range.endContainer = node;
      range.endOffset = offset;
      range.collapsed = range.startContainer === range.endContainer && range.startOffset === range.endOffset;
    };
    range.selectNodeContents = function (node) {
      range.startContainer = node;
      range.startOffset = 0;
      range.endContainer = node;
      range.endOffset = node.childNodes ? node.childNodes.length : 0;
      range.collapsed = range.startOffset === range.endOffset;
    };
    range.collapse = function (toStart) {
      if (toStart === true) {
        range.endContainer = range.startContainer;
        range.endOffset = range.startOffset;
      } else {
        range.startContainer = range.endContainer;
        range.startOffset = range.endOffset;
      }
      range.collapsed = true;
    };
    range.deleteContents = function () {
      // Only the collapsed caret is used by the B1 flows; non-collapsed
      // selection deletion is not exercised in this DOM shim.
    };
    range.insertNode = function () {
      // Enter-in-p / paste are covered by the real-DOM browser suite.
    };
    range.setStartAfter = function () {};
    range.cloneContents = function () {
      var frag = doc.createDocumentFragment();
      var sc = range.startContainer;
      var ec = range.endContainer;
      if (sc === ec && sc && sc.nodeType === 3) {
        frag.appendChild(doc.createTextNode(String(sc.nodeValue).slice(range.startOffset, range.endOffset)));
        return frag;
      }
      var root = sc && sc.nodeType === 1 ? sc : ec && ec.nodeType === 1 ? ec : null;
      if (!root) return frag;
      function directChildIndex(node) {
        var cur = node;
        while (cur && cur.parentNode !== root) cur = cur.parentNode;
        if (!cur) return -1;
        return root.childNodes.indexOf(cur);
      }
      var startIdx = sc === root ? range.startOffset : directChildIndex(sc);
      var endIdx = ec === root ? range.endOffset : directChildIndex(ec);
      if (startIdx < 0 || endIdx < 0) return frag;
      var startDirect = sc === root ? null : root.childNodes[startIdx];
      var endDirect = ec === root ? null : root.childNodes[endIdx];
      for (var i = startIdx; i <= endIdx && i < root.childNodes.length; i += 1) {
        var child = root.childNodes[i];
        var isStart = i === startIdx && child === startDirect;
        var isEnd = i === endIdx && child === endDirect;
        if (isStart || isEnd) {
          if (child.nodeType === 3) {
            var from = isStart ? range.startOffset : 0;
            var to = isEnd ? range.endOffset : String(child.nodeValue).length;
            if (to > from) frag.appendChild(doc.createTextNode(String(child.nodeValue).slice(from, to)));
            continue;
          }
          // Boundary inside a nested element: clone it whole (best effort;
          // the browser suite covers the real DOM split inside inline tags).
          frag.appendChild(cloneNode(child, true));
          continue;
        }
        frag.appendChild(cloneNode(child, true));
      }
      return frag;
    };
    return range;
  }

  /* ---------------------------------------------------------- parser -- */

  function parseAttributes(attrText, el) {
    var re = /([^\s=\/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    var m = re.exec(attrText);
    while (m) {
      var name = m[1].toLowerCase();
      if (name && name !== '/') {
        var value = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
        if (el.getAttribute(name) === null) el.setAttribute(name, decodeEntities(value));
      }
      m = re.exec(attrText);
    }
  }

  var VOID_TAGS = { area: true, base: true, br: true, col: true, embed: true, hr: true, img: true, input: true, link: true, meta: true, param: true, source: true, track: true, wbr: true };

  function parseHtml(doc, html) {
    var text = String(html);
    var container = doc.createElement('div');
    var stack = [container];
    var i = 0;
    function top() { return stack[stack.length - 1]; }
    function pushText(value) { if (value !== '') appendNode(top(), doc.createTextNode(value)); }
    while (i < text.length) {
      var lt = text.indexOf('<', i);
      if (lt < 0) {
        pushText(decodeEntities(text.slice(i)));
        break;
      }
      if (lt > i) pushText(decodeEntities(text.slice(i, lt)));
      if (text.slice(lt, lt + 4) === '<!--') {
        var endComment = text.indexOf('-->', lt + 4);
        var commentEnd = endComment < 0 ? text.length : endComment + 3;
        appendNode(top(), doc.createComment(text.slice(lt + 4, endComment < 0 ? text.length : endComment)));
        i = commentEnd;
        continue;
      }
      if (text.charAt(lt + 1) === '!') {
        var bang = text.indexOf('>', lt);
        i = bang < 0 ? text.length : bang + 1;
        continue;
      }
      if (text.charAt(lt + 1) === '/') {
        var gtClose = text.indexOf('>', lt);
        if (gtClose < 0) break;
        var closeName = text.slice(lt + 2, gtClose).trim().toLowerCase();
        for (var s = stack.length - 1; s > 0; s -= 1) {
          if (stack[s].localName === closeName) {
            stack.length = s;
            break;
          }
        }
        i = gtClose + 1;
        continue;
      }
      var j = lt + 1;
      var quote = '';
      while (j < text.length) {
        var ch = text.charAt(j);
        if (quote) {
          if (ch === quote) quote = '';
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          break;
        }
        j += 1;
      }
      if (j >= text.length) {
        pushText(decodeEntities(text.slice(lt)));
        break;
      }
      var rawTag = text.slice(lt + 1, j);
      var selfClose = /\/\s*$/.test(rawTag);
      if (selfClose) rawTag = rawTag.replace(/\/\s*$/, '');
      var tagMatch = /^([a-zA-Z][a-zA-Z0-9:-]*)/.exec(rawTag);
      if (!tagMatch) {
        pushText('<');
        i = lt + 1;
        continue;
      }
      var tag = tagMatch[1].toLowerCase();
      var el = doc.createElement(tag);
      parseAttributes(rawTag.slice(tagMatch[0].length), el);
      appendNode(top(), el);
      i = j + 1;
      if (VOID_TAGS[tag] || selfClose) continue;
      if (tag === 'script' || tag === 'style') {
        var closeRe = new RegExp('</' + tag + '\\s*>', 'i');
        var rest = text.slice(i);
        var closeMatch = closeRe.exec(rest);
        var rawText = closeMatch ? rest.slice(0, closeMatch.index) : rest;
        if (rawText !== '') appendNode(el, doc.createTextNode(rawText));
        i = closeMatch ? i + closeMatch.index + closeMatch[0].length : text.length;
        continue;
      }
      stack.push(el);
    }
    var nodes = container.children.slice();
    for (var n = 0; n < nodes.length; n += 1) detach(nodes[n]);
    return nodes;
  }

  function FakeDOMParser() {}
  FakeDOMParser.prototype.parseFromString = function (html) {
    var d = makeDocument();
    d.documentElement = d.createElement('html');
    d.body = d.createElement('body');
    var nodes = parseHtml(d, html);
    for (var i = 0; i < nodes.length; i += 1) appendNode(d.body, nodes[i]);
    return d;
  };
  globalThis.DOMParser = FakeDOMParser;

  /* ---------------------------------------------------------- harness -- */

  var MAIN_DOC = makeDocument();
  globalThis.document = MAIN_DOC;

  var clockNow = 0;
  var timerNextId = 1;
  var timers = new Map();
  function fakeSetTimeout(fn, ms) {
    var id = timerNextId;
    timerNextId += 1;
    timers.set(id, { fn: fn, at: clockNow + Math.max(0, Number(ms) || 0) });
    return id;
  }
  function fakeClearTimeout(id) {
    timers.delete(id);
  }
  function advanceTimers(ms) {
    var target = clockNow + ms;
    for (var guard = 0; guard < 2000; guard += 1) {
      var nextId = null;
      var nextAt = Infinity;
      timers.forEach(function (timer, id) {
        if (timer.at <= target && timer.at < nextAt) {
          nextId = id;
          nextAt = timer.at;
        }
      });
      if (nextId === null) break;
      var timer = timers.get(nextId);
      timers.delete(nextId);
      clockNow = timer.at;
      timer.fn();
    }
    clockNow = target;
  }
  globalThis.setTimeout = fakeSetTimeout;
  globalThis.clearTimeout = fakeClearTimeout;

  function slideBody(source) {
    var text = String(source == null ? '' : source);
    var end = text.indexOf('\n---', 3);
    if (end < 0) return text;
    var start = text.indexOf('\n', end + 4);
    return start < 0 ? '' : text.slice(start + 1);
  }

  function createHarness(config) {
    var cfg = config && typeof config === 'object' ? config : {};
    clockNow = 0;
    timerNextId = 1;
    timers.clear();
    MAIN_DOC.activeElement = null;
    var doc = MAIN_DOC;
    var listeners = new Map();
    var calls = [];
    var notices = [];
    var applyOpsCalls = [];
    var clockLog = [];

    var domHtml = typeof cfg.domHtml === 'string' ? cfg.domHtml : '<div class="prs-slide">' + slideBody(cfg.source || '') + '</div>';
    var parsedNodes = parseHtml(doc, domHtml);
    var slideEl = null;
    for (var n = 0; n < parsedNodes.length; n += 1) {
      if (parsedNodes[n].nodeType === 1 && parsedNodes[n].classList.contains('prs-slide')) {
        slideEl = parsedNodes[n];
        break;
      }
    }
    if (!slideEl) {
      slideEl = doc.createElement('div');
      slideEl.setAttribute('class', 'prs-slide');
      for (var m = 0; m < parsedNodes.length; m += 1) slideEl.appendChild(parsedNodes[m]);
    }
    slideEl.addEventListener = function (type, handler, capture) {
      var list = listeners.get(type) || [];
      list.push({ handler: handler, capture: capture === true });
      listeners.set(type, list);
    };
    slideEl.removeEventListener = function (type, handler, capture) {
      var list = listeners.get(type) || [];
      listeners.set(type, list.filter(function (item) { return item.handler !== handler || item.capture !== (capture === true); }));
    };

    var state = {
      source: String(cfg.source == null ? '' : cfg.source),
      hash: typeof cfg.hash === 'string' ? cfg.hash : 'h0',
      editables: Array.isArray(cfg.editables) ? JSON.parse(JSON.stringify(cfg.editables)) : [],
      elements: Array.isArray(cfg.elements) ? JSON.parse(JSON.stringify(cfg.elements)) : [],
      busy: false,
      readOnly: false,
      pending: false,
      editing: false,
    };

    var selection = { node: null, offset: 0, endNode: null, endOffset: 0 };
    function rangeFromSelection() {
      var r = makeRange(doc);
      r.startContainer = selection.node;
      r.startOffset = selection.offset;
      r.endContainer = selection.endNode === null ? selection.node : selection.endNode;
      r.endOffset = selection.endNode === null ? selection.offset : selection.endOffset;
      r.collapsed = r.startContainer === r.endContainer && r.startOffset === r.endOffset;
      return r;
    }
    var selectionApi = {
      get rangeCount() { return selection.node ? 1 : 0; },
      getRangeAt: function () { return rangeFromSelection(); },
      removeAllRanges: function () {
        selection.node = null;
        selection.offset = 0;
        selection.endNode = null;
        selection.endOffset = 0;
      },
      addRange: function (range) {
        selection.node = range.startContainer;
        selection.offset = range.startOffset;
        selection.endNode = range.endContainer;
        selection.endOffset = range.endOffset;
      },
    };
    var shadowRoot = {
      get activeElement() { return doc.activeElement; },
      ownerDocument: doc,
      getSelection: function () { return selectionApi; },
      querySelector: function (selector) { return slideEl.querySelector(selector); },
      querySelectorAll: function (selector) { return slideEl.querySelectorAll(selector); },
    };

    function findTarget(desc) {
      if (typeof desc === 'string') return slideEl.querySelector(desc);
      var spec = desc && typeof desc === 'object' ? desc : {};
      var tag = typeof spec.tag === 'string' ? spec.tag : '';
      var list = tag ? slideEl.querySelectorAll(tag) : queryAll(slideEl, '*');
      var i;
      if (typeof spec.id === 'string') {
        for (i = 0; i < list.length; i += 1) if (list[i].getAttribute('data-id') === spec.id) return list[i];
        return null;
      }
      if (typeof spec.index === 'number') return list[spec.index] || null;
      return list[0] || null;
    }

    function localApply(ops) {
      var op = ops && ops[0] ? ops[0] : {};
      if (op.op === 'replaceRange') {
        var src = state.source;
        state.source = src.slice(0, op.start) + op.text + src.slice(op.end);
        state.hash = 'h' + (state.hash.length + 1);
        for (var i = 0; i < state.editables.length; i += 1) {
          var editable = state.editables[i];
          if (!editable || !editable.contentRange) continue;
          if (editable.contentRange.start === op.start && editable.contentRange.end === op.end) {
            var delta = op.text.length - (op.end - op.start);
            editable.contentRange = { start: op.start, end: op.start + op.text.length };
            if (editable.sourceRange) editable.sourceRange = { start: editable.sourceRange.start, end: editable.sourceRange.end + delta };
          }
        }
        return { ok: true, changed: true, source: state.source, hash: state.hash, elements: state.elements, editables: state.editables };
      }
      return { ok: false, error: { code: 'E410', message: 'VM host: unsupported local op ' + String(op.op) } };
    }

    var holdCount = 0;
    /*
     * T4.7b M9: the surface mirrors ShadowSlide's dirty/flush seam:
     *   setCanvasDirty(bool)    ← canvas-text publishes unsaved on-canvas text;
     *   registerEditingFlush(fn) ← canvas-text registers commit+exit (null on dispose);
     *   flushEditing()           ← what the page calls on Ctrl+S.
     */
    var dirtyFlags = [];
    var flushers = [];
    var flusherLog = [];
    var surface = {
      slideEl: slideEl,
      shadowRoot: shadowRoot,
      overlayEl: doc.createElement('div'),
      getScale: function () { return 1; },
      getState: function () {
        return {
          deckId: 'd1',
          slideId: 's1',
          layout: typeof cfg.layout === 'string' ? cfg.layout : 'free',
          layoutInfo: null,
          source: state.source,
          hash: state.hash,
          elements: state.elements,
          editables: state.editables,
          boxes: {},
          selected: [],
          busy: state.busy,
          readOnly: state.readOnly,
          pending: state.pending,
          editing: state.editing,
        };
      },
      applyOps: function (ops, opts) {
        applyOpsCalls.push({ ops: JSON.parse(JSON.stringify(ops)), opts: Object.assign({}, opts || {}) });
        state.pending = true;
        var pendingResult;
        if (typeof cfg.applyHost === 'function') {
          try {
            pendingResult = Promise.resolve(cfg.applyHost(ops, opts || {}));
          } catch (error) {
            pendingResult = Promise.reject(error);
          }
        } else {
          pendingResult = Promise.resolve(localApply(ops));
        }
        return pendingResult.then(function (env) {
          state.pending = false;
          if (env && env.ok === true) {
            if (typeof env.source === 'string') state.source = env.source;
            if (typeof env.hash === 'string') state.hash = env.hash;
            if (Array.isArray(env.editables)) state.editables = env.editables;
            if (Array.isArray(env.elements)) state.elements = env.elements;
          }
          return env;
        }, function (error) {
          state.pending = false;
          return { ok: false, error: { code: 'E410', message: String(error && error.message ? error.message : error) } };
        });
      },
      saveSource: function () { return Promise.resolve({ ok: false, error: { code: 'E410', message: 'not used in the B1 VM harness' } }); },
      select: function () {},
      focusSource: function (id) { calls.push('focusSource:' + String(id)); },
      notify: function (kind, text) { notices.push({ kind: kind === 'error' ? 'error' : 'info', text: String(text == null ? '' : text) }); },
      t: function (key) {
        var args = Array.prototype.slice.call(arguments, 1);
        var out = 't:' + key;
        for (var i = 0; i < args.length; i += 1) out += '|' + args[i];
        return out;
      },
      setEditing: function (value) {
        state.editing = value === true;
        calls.push('setEditing:' + String(value === true));
        if (typeof slideEl.classList.toggle === 'function') slideEl.classList.toggle('prs-editing', value === true);
      },
      isEditing: function () { return state.editing; },
      setCanvasDirty: function (value) {
        dirtyFlags.push(value === true);
        calls.push('setCanvasDirty:' + String(value === true));
      },
      isDirty: function () { return dirtyFlags.length > 0 && dirtyFlags[dirtyFlags.length - 1] === true; },
      registerEditingFlush: function (fn) {
        flusherLog.push(typeof fn === 'function' ? 'fn' : 'null');
        flushers.push(typeof fn === 'function' ? fn : null);
      },
      flushEditing: function () {
        calls.push('flushEditing');
        var fn = null;
        for (var i = flushers.length - 1; i >= 0; i -= 1) {
          if (typeof flushers[i] === 'function') {
            fn = flushers[i];
            break;
          }
        }
        if (fn === null) return Promise.resolve({ ok: true });
        try {
          return Promise.resolve(fn()).then(function (res) {
            return res && typeof res === 'object' ? res : { ok: true };
          });
        } catch (error) {
          return Promise.resolve({ ok: false, error: error });
        }
      },
      claimClick: function () { calls.push('claimClick'); },
      holdPreview: function () {
        holdCount += 1;
        calls.push('holdPreview');
        var released = false;
        return function release() {
          if (released) return;
          released = true;
          holdCount -= 1;
          calls.push('release');
        };
      },
    };

    var entry = prsExtensions.canvasFeatures[0];
    if (!entry || typeof entry.install !== 'function') throw new Error('VM harness: canvas-text feature is not registered');
    var dispose = entry.install(surface);
    var target = findTarget(cfg.target);

    function fire(type, event) {
      var full = Object.assign({
        target: target,
        preventDefault: function () { full.defaultPrevented = true; },
      }, event || {});
      var list = (listeners.get(type) || []).slice();
      for (var i = 0; i < list.length; i += 1) list[i].handler(full);
      return full;
    }

    function textNodes(el) {
      var out = [];
      function walk(node) {
        for (var i = 0; i < node.children.length; i += 1) {
          var child = node.children[i];
          if (child.nodeType === 3) out.push(child);
          else if (child.nodeType === 1) walk(child);
        }
      }
      walk(el);
      return out;
    }

    return {
      doc: doc,
      slideEl: slideEl,
      state: state,
      calls: calls,
      notices: notices,
      dirtyFlags: dirtyFlags,
      flusherLog: flusherLog,
      surface: surface,
      applyOpsCalls: applyOpsCalls,
      clockLog: clockLog,
      target: target,
      fire: fire,
      advance: advanceTimers,
      setText: function (el, text) { el.textContent = String(text); },
      setCaretAtText: function (el, globalOffset) {
        var remaining = globalOffset;
        var nodes = textNodes(el);
        var found = null;
        for (var i = 0; i < nodes.length; i += 1) {
          var value = String(nodes[i].nodeValue);
          if (remaining <= value.length) {
            found = { node: nodes[i], offset: remaining };
            break;
          }
          remaining -= value.length;
        }
        if (!found) throw new Error('setCaretAtText: offset out of range');
        selection.node = found.node;
        selection.offset = found.offset;
        selection.endNode = found.node;
        selection.endOffset = found.offset;
      },
      clearSelection: function () {
        selection.node = null;
        selection.offset = 0;
        selection.endNode = null;
        selection.endOffset = 0;
      },
      textNodes: function (el) { return textNodes(el).map(function (node) { return String(node.nodeValue); }); },
      settle: async function () {
        for (var i = 0; i < 16; i += 1) await new Promise(function (resolve) { setImmediate(resolve); });
      },
      dispose: function () { dispose(); },
    };
  }

  globalThis.__prsVm = { create: createHarness, slideBody: slideBody };
})();
`;

/** Full script for `runInNewContext`: real canvas-text fragments + real sanitizer + DOM shim. */
export function buildRealSanitizerVmScript(): string {
  const files = readdirSync(CT_DIR)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => readFileSync(join(CT_DIR, name), 'utf8'));
  // The production factory scope provides `prsExtensions` (00-prelude.js); the
  // real feature fragments are concatenated after it in dist/client.js.
  const preamble = 'const prsExtensions = { bridge: null, canvasFeatures: [], history: null, historyHook: null, extraDict: { ru: {}, en: {} } };';
  return [preamble, ...files, VM_RUNTIME].join('\n\n');
}
