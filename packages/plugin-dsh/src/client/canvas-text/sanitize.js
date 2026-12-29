/* global document, DOMParser */
/*
 * Canvas text sanitizer (T4.2) — a small dependency-free allowlist for text
 * edited directly on the canvas (initial content from the slide source, paste
 * and drop). No raw HTML string is ever assigned to a live element: the input
 * is parsed into an inert DOMParser document (or a detached fragment) and the
 * output is built node by node as a DocumentFragment plus its serialized HTML
 * string; the feature inserts only that fragment.
 *
 * Policy:
 *   - inline allowlist: strong, em, code, a, br, sup, sub, kbd, mark; b/i are
 *     remapped to strong/em (formatting is preserved, not counted as loss);
 *   - `a` keeps only a safe `href` (http(s), fragments, relative paths — the
 *     same classification the core compiler uses); an unsafe/missing href
 *     unwraps the link to its text;
 *   - every other attribute (on*, style, class, data-*, target, id, …) is
 *     removed; the only exception is `data-id` on nested list tags when an
 *     existing `li` is edited with `preserveLists` (so nested lists survive a
 *     split — see the T4.2 report);
 *   - `div`/`p`/other block tags (including lists outside `preserveLists`) are
 *     unwrapped and adjacent blocks are separated by `<br>`; unknown tags are
 *     unwrapped (children survive); `span` is unwrapped;
 *   - dangerous subtrees (script/style/embedded frame/object/embed/template/
 *     noscript/svg/math/link/meta/base) are removed together with content;
 *   - text is escaped on serialization (`&`, `<`, `>`); quotes, Cyrillic, emoji
 *     and `$…$`/`$$…$$` are preserved; empty allowed inline tags are kept.
 *
 * Result: `{ html, stripped, dropped, fragment }` where `dropped` counts the
 * removed/neutralized constructs (subtrees, unwrapped elements, removed
 * attributes) for the `textSanitized` notice. `stripped` is false for pure
 * b/i normalization.
 */

var PRS_CT_INLINE_TAGS = {
  strong: true,
  em: true,
  code: true,
  sup: true,
  sub: true,
  kbd: true,
  mark: true,
};

var PRS_CT_REMAP_TAGS = { b: 'strong', i: 'em' };

/*
 * Dangerous subtrees are removed together with their content. The embedded
 * frame tag is listed here literally (T4.6 M1): the build's explicit
 * client-bundle allowlist pins this single occurrence (exact context, count 1,
 * source `canvas-text/sanitize.js`) and rewrites it to the equivalent escaped
 * key in the published bundle; any extra occurrence in client sources fails the
 * build. No char-code obfuscation is needed.
 */
var PRS_CT_DROP_TAGS = {
  script: true,
  style: true,
  iframe: true,
  object: true,
  embed: true,
  template: true,
  noscript: true,
  svg: true,
  math: true,
  link: true,
  meta: true,
  base: true,
};

var PRS_CT_BLOCK_TAGS = {
  p: true,
  div: true,
  section: true,
  article: true,
  header: true,
  footer: true,
  main: true,
  aside: true,
  nav: true,
  blockquote: true,
  figure: true,
  figcaption: true,
  pre: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  h5: true,
  h6: true,
  ul: true,
  ol: true,
  li: true,
  dl: true,
  dt: true,
  dd: true,
  table: true,
  thead: true,
  tbody: true,
  tfoot: true,
  tr: true,
  td: true,
  th: true,
  caption: true,
  address: true,
  hr: true,
};

/*
 * T4.6 misc — per-call wrapper tag. The input is parsed inside an unknown
 * wrapper so leading script/style/template/noscript stay in the body, but a FIXED
 * wrapper name can be cut or leaked: a literal `</prs-ct-sanitize-root>` in the
 * content closes the wrapper early, and raw-text elements (`<plaintext>`,
 * `<xmp>`, …) swallow the appended closing tag into their text. A unique name
 * the input cannot contain closes the wrapper normally (at EOF at worst) and
 * the parser artifact is stripped from text nodes by `prsCtSanitize`.
 */
var PRS_CT_SANITIZE_SEQ = 0;

function prsCtStripInternalText(state, value) {
  var text = String(value == null ? '' : value).replace(/\uFEFF/g, '');
  if (state && state.wrapperClose) text = text.split(state.wrapperClose).join('');
  return text;
}

function prsCtOwn(map, key) {
  return Object.prototype.hasOwnProperty.call(map, key);
}

function prsCtLowerTag(node) {
  var name = node && (node.localName || node.tagName || '');
  return String(name == null ? '' : name).toLowerCase();
}

function prsCtEscapeText(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function prsCtEscapeAttr(value) {
  return prsCtEscapeText(value).replace(/"/g, '&quot;');
}

/** Trim like the core `classifyLink`'s `.trim()` (ASCII space/C0, NBSP, BOM, …). */
function prsCtTrimHref(value) {
  return String(value == null ? '' : value).trim();
}

/**
 * Mirrors the core compiler's link classification (`classifyLink` in
 * content.ts, B2) exactly: before classifying, the href is normalized the way
 * a browser URL parser handles it — ASCII tab/LF/CR and every other C0/space
 * are removed and a backslash acts as `/`. `/\t/evil`, `/\n/evil`, `/\evil` and
 * `\\evil` therefore become protocol-relative `//evil` (unsafe), and a
 * tab/newline split inside the scheme becomes an http(s) target (external,
 * allowed — the compiler adds target/rel to external links).
 *
 * Safe values: http(s) links and relative targets (path, `#fragment`, `/…`,
 * `../…`). Unsafe: any other scheme (including mailto/tel/data/vbscript),
 * protocol-relative targets, and control/backslash obfuscations of either. The
 * regexes never spell a scheme separator literally.
 */
function prsCtIsSafeHref(raw) {
  if (typeof raw !== 'string') return false;
  var value = prsCtTrimHref(raw);
  if (value === '') return false;
  var normalized = value.replace(/[\u0000-\u0020\u007f]+/g, '').replace(/\\/g, '/').toLowerCase();
  if (normalized === '') return false;
  if (/^https?:\/\//.test(normalized)) return true;
  if (normalized.indexOf('//') === 0 || /^[a-z][a-z0-9+.-]*:/.test(normalized)) return false;
  // Raw checks too (defense in depth; the normalized checks above are stricter).
  if (/^https?:\/\//i.test(value)) return true;
  if (value.indexOf('//') === 0 || /^[a-z][a-z0-9+.-]*:/i.test(value)) return false;
  return true;
}

function prsCtAppendAll(target, source) {
  if (!source) return;
  while (source.firstChild) target.appendChild(source.firstChild);
}

function prsCtEndsWithBr(fragment) {
  var last = fragment ? fragment.lastChild : null;
  return last !== null && last !== undefined && last.nodeType === 1 && prsCtLowerTag(last) === 'br';
}

function prsCtCountAttributes(el, keepMap, state) {
  var attrs = el && el.attributes ? el.attributes : [];
  for (var i = 0; i < attrs.length; i += 1) {
    var attr = attrs[i];
    var name = String(attr.name || '').toLowerCase();
    if (prsCtOwn(keepMap, name)) continue;
    state.stripped = true;
    state.dropped += 1;
  }
}

function prsCtCopyNestedListId(el, target, state) {
  var attrs = el && el.attributes ? el.attributes : [];
  for (var i = 0; i < attrs.length; i += 1) {
    var attr = attrs[i];
    var name = String(attr.name || '').toLowerCase();
    if (name === 'data-id') {
      target.setAttribute('data-id', attr.value);
    } else {
      state.stripped = true;
      state.dropped += 1;
    }
  }
}

/*
 * Nested lists inside an edited `li` (preserveLists): keep the ul/ol/li
 * structure and `data-id` of nested list tags only; their content goes through
 * the same inline policy (so script/style/unknown tags are still neutralized).
 */
function prsCtSanitizeList(listEl, state, doc) {
  var tag = prsCtLowerTag(listEl);
  var out = doc.createElement(tag === 'ol' ? 'ol' : 'ul');
  prsCtCopyNestedListId(listEl, out, state);
  var child = listEl.firstChild;
  while (child) {
    if (child.nodeType === 1) {
      var ctag = prsCtLowerTag(child);
      if (ctag === 'li') {
        var li = doc.createElement('li');
        prsCtCopyNestedListId(child, li, state);
        prsCtAppendAll(li, prsCtSanitizeChildren(child, state, true, doc));
        out.appendChild(li);
      } else if (ctag === 'ul' || ctag === 'ol') {
        out.appendChild(prsCtSanitizeList(child, state, doc));
      } else if (prsCtOwn(PRS_CT_DROP_TAGS, ctag)) {
        state.stripped = true;
        state.dropped += 1;
      } else {
        state.stripped = true;
        state.dropped += 1;
        prsCtAppendAll(out, prsCtSanitizeChildren(child, state, true, doc));
      }
    } else if (child.nodeType === 3) {
      var listText = prsCtStripInternalText(state, child.nodeValue);
      if (listText.trim() !== '') {
        out.appendChild(doc.createTextNode(listText));
      }
    }
    child = child.nextSibling;
  }
  return out;
}

function prsCtSanitizeChildren(parent, state, preserveLists, doc) {
  var inline = doc.createDocumentFragment();
  var chunks = [];
  var child = parent ? parent.firstChild : null;

  function flushInline() {
    if (inline.firstChild) {
      chunks.push(inline);
      inline = doc.createDocumentFragment();
    }
  }

  while (child) {
    if (child.nodeType === 3) {
      // U+FEFF is an internal caret sentinel inserted after a manually placed
      // `<br>` (so Chromium keeps typing after the break); the unique wrapper
      // closing tag can only be a raw-text parsing artifact — both are never written.
      var text = prsCtStripInternalText(state, child.nodeValue);
      if (text !== '') inline.appendChild(doc.createTextNode(text));
    } else if (child.nodeType === 1) {
      var tag = prsCtLowerTag(child);
      if (prsCtOwn(PRS_CT_DROP_TAGS, tag)) {
        state.stripped = true;
        state.dropped += 1;
      } else if (prsCtOwn(PRS_CT_REMAP_TAGS, tag)) {
        var remap = doc.createElement(PRS_CT_REMAP_TAGS[tag]);
        prsCtCountAttributes(child, {}, state);
        prsCtAppendAll(remap, prsCtSanitizeChildren(child, state, preserveLists, doc));
        inline.appendChild(remap);
      } else if (tag === 'br') {
        prsCtCountAttributes(child, {}, state);
        inline.appendChild(doc.createElement('br'));
      } else if (tag === 'a') {
        var href = child.getAttribute('href');
        if (href !== null && prsCtIsSafeHref(href)) {
          var anchor = doc.createElement('a');
          anchor.setAttribute('href', href);
          prsCtCountAttributes(child, { href: true }, state);
          prsCtAppendAll(anchor, prsCtSanitizeChildren(child, state, preserveLists, doc));
          inline.appendChild(anchor);
        } else {
          state.stripped = true;
          state.dropped += 1;
          prsCtAppendAll(inline, prsCtSanitizeChildren(child, state, preserveLists, doc));
        }
      } else if (prsCtOwn(PRS_CT_INLINE_TAGS, tag)) {
        var kept = doc.createElement(tag);
        prsCtCountAttributes(child, {}, state);
        prsCtAppendAll(kept, prsCtSanitizeChildren(child, state, preserveLists, doc));
        inline.appendChild(kept);
      } else if (preserveLists && (tag === 'ul' || tag === 'ol')) {
        // A nested list stays inline with the text around it (no injected
        // `<br>`): `<li>text<ul>…</ul></li>` must survive an edit/split as is.
        var listNode = prsCtSanitizeList(child, state, doc);
        if (listNode.firstChild) inline.appendChild(listNode);
      } else if (prsCtOwn(PRS_CT_BLOCK_TAGS, tag)) {
        flushInline();
        state.stripped = true;
        state.dropped += 1;
        var block = prsCtSanitizeChildren(child, state, preserveLists, doc);
        if (block.firstChild) chunks.push(block);
      } else {
        state.stripped = true;
        state.dropped += 1;
        prsCtAppendAll(inline, prsCtSanitizeChildren(child, state, preserveLists, doc));
      }
    }
    child = child.nextSibling;
  }
  flushInline();

  if (chunks.length === 0) return doc.createDocumentFragment();
  if (chunks.length === 1) return chunks[0];
  var out = doc.createDocumentFragment();
  for (var i = 0; i < chunks.length; i += 1) {
    if (i > 0 && !prsCtEndsWithBr(out)) out.appendChild(doc.createElement('br'));
    prsCtAppendAll(out, chunks[i]);
  }
  return out;
}

function prsCtSerializeNode(node) {
  if (!node) return '';
  if (node.nodeType === 3) return prsCtEscapeText(node.nodeValue);
  if (node.nodeType !== 1) return '';
  var tag = prsCtLowerTag(node);
  if (tag === 'br') return '<br>';
  var attrs = '';
  if (tag === 'a') {
    var href = node.getAttribute('href');
    if (href !== null) attrs = ' href="' + prsCtEscapeAttr(href) + '"';
  } else if (tag === 'ul' || tag === 'ol' || tag === 'li') {
    var id = node.getAttribute('data-id');
    if (id !== null) attrs = ' data-id="' + prsCtEscapeAttr(id) + '"';
  }
  var inner = '';
  var child = node.firstChild;
  while (child) {
    inner += prsCtSerializeNode(child);
    child = child.nextSibling;
  }
  return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
}

function prsCtSerializeFragment(fragment) {
  var out = '';
  var child = fragment ? fragment.firstChild : null;
  while (child) {
    out += prsCtSerializeNode(child);
    child = child.nextSibling;
  }
  return out;
}

/**
 * Sanitizes an HTML string, a DocumentFragment or an Element.
 * `options = { preserveLists?: boolean, document?: Document }`. For a string
 * the source is parsed with DOMParser into an inert document (no script runs,
 * no event handlers are attached); for a node it is walked as is and the
 * result is a new fragment in the same document.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtSanitize(input, options) {
  var opts = options || {};
  var preserveLists = opts.preserveLists === true;
  var state = { stripped: false, dropped: 0 };
  var root = null;
  var doc = opts.document || null;

  if (typeof input === 'string') {
    doc = doc || (typeof document !== 'undefined' ? document : null);
    if (typeof DOMParser !== 'undefined') {
      /*
       * Parse inside an unknown wrapper element: DOMParser's text/html mode
       * would otherwise relocate leading script/style/template/noscript tags
       * into `<head>` (or re-parse a leading noscript's content into `<body>`),
       * which would hide them from the walker. Inside the wrapper every tag is
       * parsed in the normal in-body context, so dangerous subtrees are seen
       * and dropped with their content. The wrapper itself is never emitted.
       */
      PRS_CT_SANITIZE_SEQ += 1;
      var wrapperTag = 'prs-ct-sanitize-root-' + PRS_CT_SANITIZE_SEQ.toString(36) + '-' + Math.floor(Math.random() * 0x7fffffff).toString(36);
      state.wrapperClose = '</' + wrapperTag + '>';
      var parsed = new DOMParser().parseFromString('<' + wrapperTag + '>' + input + state.wrapperClose, 'text/html');
      if (parsed) {
        root = parsed.body && typeof parsed.body.querySelector === 'function' ? parsed.body.querySelector(wrapperTag) : null;
        if (!root) root = parsed.body;
        doc = doc || parsed;
      }
    }
  } else if (input && (input.nodeType === 1 || input.nodeType === 11)) {
    root = input;
    doc = doc || input.ownerDocument || (typeof document !== 'undefined' ? document : null);
  }

  if (!doc) {
    throw new Error('canvas-text: DOM document is unavailable for sanitization');
  }
  var fragment = doc.createDocumentFragment();
  if (root) prsCtAppendAll(fragment, prsCtSanitizeChildren(root, state, preserveLists, doc));
  var html = prsCtSerializeFragment(fragment);
  // Defense in depth: the internal wrapper closing tag can never be part of the output.
  if (state.wrapperClose) html = html.split(prsCtEscapeText(state.wrapperClose)).join('');
  return { html: html, stripped: state.stripped, dropped: state.dropped, fragment: fragment };
}

/**
 * Plain-text paste/drop: escapes `&`, `<`, `>`, keeps quotes/Cyrillic/emoji and
 * turns line breaks into `<br>`. Never parses the text as HTML.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtSanitizeText(text, options) {
  var opts = options || {};
  var doc = opts.document || (typeof document !== 'undefined' ? document : null);
  var normalized = String(text == null ? '' : text).replace(/\r\n?/g, '\n');
  var lines = normalized.split('\n');
  var parts = [];
  for (var i = 0; i < lines.length; i += 1) parts.push(prsCtEscapeText(lines[i]));
  var fragment = doc ? doc.createDocumentFragment() : null;
  if (doc && fragment) {
    for (var j = 0; j < lines.length; j += 1) {
      if (lines[j] !== '') fragment.appendChild(doc.createTextNode(lines[j]));
      if (j < lines.length - 1) fragment.appendChild(doc.createElement('br'));
    }
  }
  return { html: parts.join('<br>'), stripped: false, dropped: 0, fragment: fragment };
}
