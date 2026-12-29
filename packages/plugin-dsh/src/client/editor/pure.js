/*
 * Pure helpers of the Presentation Studio code editor (T4.1).
 *
 * No CodeMirror import and no DOM access here: this module is evaluated when
 * `__prsEditorRuntime` is created (factory scope, before the first `mount()`),
 * so it is safe to load in a VM without a browser. `mount.js` is loaded
 * lazily by `index.js` on the first `mountCodeEditor()` call.
 */

/**
 * `true` when `offset` belongs to `[start, end)`; the very end of the LAST
 * element of the slide (`offset === end === maxEnd`) is accepted too, so the
 * cursor placed right after the last closing tag still points at that element.
 */
function rangeContains(range, offset, maxEnd) {
  if (!range || typeof range.start !== 'number' || typeof range.end !== 'number') return false;
  if (offset < range.start) return false;
  if (offset < range.end) return true;
  return offset === range.end && range.end === maxEnd;
}

/**
 * Deepest addressable element at a document offset: the candidate with the
 * smallest range among `elements` (all have an id) and `editables` with a
 * non-empty `id`, whose `sourceRange` contains `offset`. Editables without an
 * id cannot be focused in the canvas, so the nearest addressable ancestor wins.
 * A cursor in the front matter (before the first element) or outside every
 * element gives `null`.
 *
 * @param {number} offset UTF-16 offset in the canonical slide source (cursor `from`).
 * @param {Array} elements `EditElementView[]` of the current preview.
 * @param {Array} editables `EditableNodeView[]` of the current preview.
 * @returns {string|null}
 */
export function findElementAt(offset, elements, editables) {
  const pos = typeof offset === 'number' && Number.isFinite(offset) ? offset : -1;
  if (pos < 0) return null;
  const els = Array.isArray(elements) ? elements : [];
  const eds = Array.isArray(editables) ? editables : [];
  let maxEnd = -1;
  for (const item of els) {
    if (item && item.sourceRange && typeof item.sourceRange.end === 'number' && item.sourceRange.end > maxEnd) maxEnd = item.sourceRange.end;
  }
  for (const item of eds) {
    if (!item || !item.id || !item.sourceRange || typeof item.sourceRange.end !== 'number') continue;
    if (item.sourceRange.end > maxEnd) maxEnd = item.sourceRange.end;
  }
  if (maxEnd < 0) return null;

  let bestId = null;
  let bestSpan = Number.POSITIVE_INFINITY;
  let bestStart = -1;
  const consider = function (item) {
    if (!item || typeof item.id !== 'string' || item.id === '') return;
    const range = item.sourceRange;
    if (!rangeContains(range, pos, maxEnd)) return;
    const span = range.end - range.start;
    if (span < bestSpan || (span === bestSpan && range.start > bestStart)) {
      bestId = item.id;
      bestSpan = span;
      bestStart = range.start;
    }
  };
  for (const item of els) consider(item);
  for (const item of eds) consider(item);
  return bestId;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * Minimal single change `{from, to, insert}` turning `oldDoc` into `newDoc`:
 * longest common prefix + longest common suffix, never splitting a UTF-16
 * surrogate pair at either boundary (an emoji is replaced as a whole).
 * Returns `null` when the documents are equal.
 *
 * @param {string} oldDoc
 * @param {string} newDoc
 * @returns {{from:number,to:number,insert:string}|null}
 */
export function computeDocChange(oldDoc, newDoc) {
  const a = typeof oldDoc === 'string' ? oldDoc : '';
  const b = typeof newDoc === 'string' ? newDoc : '';
  if (a === b) return null;
  const minLen = Math.min(a.length, b.length);

  let prefix = 0;
  while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix += 1;
  if (prefix > 0 && prefix < minLen && isHighSurrogate(a.charCodeAt(prefix - 1)) && isLowSurrogate(a.charCodeAt(prefix))) {
    prefix -= 1;
  }

  let suffix = 0;
  while (suffix < minLen - prefix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix += 1;
  while (suffix > 0) {
    const startA = a.length - suffix;
    if (startA > 0 && startA < a.length && isLowSurrogate(a.charCodeAt(startA)) && isHighSurrogate(a.charCodeAt(startA - 1))) {
      suffix -= 1;
    } else {
      break;
    }
  }
  if (prefix + suffix > minLen) suffix = Math.max(0, minLen - prefix);

  return { from: prefix, to: a.length - suffix, insert: b.slice(prefix, b.length - suffix) };
}

/**
 * Diagnostics as line-based decorations input (pure, VM-testable): items with
 * a 1-based `line` or a `{start,end}` range (range → line of `start`).
 * Several diagnostics on one line merge into one decoration (error wins,
 * titles joined by a newline). Out-of-range lines are clamped to the document.
 *
 * @param {{length?:number, lines?:number, lineAt?:(pos:number)=>{number:number, from:number}}} doc Like a CodeMirror Text (only `.length`, `.lines`, `.lineAt`).
 * @param {Array} items
 * @returns {{line:number, severity:'error'|'warn', message:string, from:number}[]}
 */
export function collectLineDiagnostics(doc, items) {
  const list = Array.isArray(items) ? items : [];
  if (!doc || typeof doc.lineAt !== 'function') return [];
  const totalLines = typeof doc.lines === 'number' && doc.lines > 0 ? doc.lines : 1;
  const byLine = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    let line = null;
    if (typeof item.line === 'number' && Number.isFinite(item.line)) line = Math.floor(item.line);
    else if (typeof item.start === 'number' && Number.isFinite(item.start)) {
      const pos = Math.max(0, Math.min(doc.length || 0, Math.floor(item.start)));
      line = doc.lineAt(pos).number;
    }
    if (line === null) continue;
    if (line < 1) line = 1;
    if (line > totalLines) line = totalLines;
    const severity = item.severity === 'warn' ? 'warn' : 'error';
    const message = typeof item.message === 'string' ? item.message : '';
    const current = byLine.get(line);
    if (current) {
      if (severity === 'error') current.severity = 'error';
      if (message && current.messages.indexOf(message) === -1) current.messages.push(message);
    } else {
      byLine.set(line, { severity: severity, messages: message ? [message] : [] });
    }
  }
  const out = [];
  const lines = Array.from(byLine.keys()).sort(function (left, right) {
    return left - right;
  });
  for (const lineNo of lines) {
    const info = byLine.get(lineNo);
    let from = 0;
    if (typeof doc.line === 'function') from = doc.line(lineNo).from;
    else if (typeof doc.lineAt === 'function') from = doc.lineAt(Math.max(0, (doc.length || 0) - 1)).from;
    out.push({ line: lineNo, severity: info.severity, message: info.messages.join('\n'), from: from });
  }
  return out;
}
