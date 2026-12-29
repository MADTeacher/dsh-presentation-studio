/*
 * Pure list/text operation builders for canvas text (T4.2). No DOM access:
 * these helpers turn source + contentRange + sanitized inner HTML into the
 * exact `slide_patch` ops, so they are unit-testable in a VM and the golden
 * tests apply the very same ops through the real host.
 */

/**
 * First free `li-<n>` among ALL data-id values of the slide source (including
 * nested/manual ids not present in `elements`) plus optional extra ids (e.g.
 * ids of nodes created optimistically while a response is in flight).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtNextListItemId(source, extraIds) {
  var used = {};
  var text = typeof source === 'string' ? source : '';
  var re = /\bdata-id\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  var match = re.exec(text);
  while (match) {
    var found = match[1] !== undefined ? match[1] : match[2];
    if (found) used[found] = true;
    match = re.exec(text);
  }
  if (Array.isArray(extraIds)) {
    for (var j = 0; j < extraIds.length; j += 1) {
      if (typeof extraIds[j] === 'string' && extraIds[j] !== '') used[extraIds[j]] = true;
    }
  }
  for (var n = 1; n < 100000; n += 1) {
    var candidate = 'li-' + n;
    if (!used[candidate]) return candidate;
  }
  return 'li-100000';
}

/** Leading whitespace (spaces/tabs) of the line where `rangeStart` sits; '' for compact inline lists. */
function prsCtListItemIndent(source, rangeStart) {
  var text = typeof source === 'string' ? source : '';
  var lineStart = text.lastIndexOf('\n', rangeStart - 1) + 1;
  var prefix = text.slice(lineStart, rangeStart);
  return /^[ \t]*$/.test(prefix) ? prefix : '';
}

/**
 * Builds the single `replaceRange` op for splitting an `li` at the caret.
 * Only the `sourceRange` of the li is replaced: its original opening tag
 * (attributes preserved), left sanitized HTML, its original closing tag (or
 * `</li>` when the source omitted it), a newline + the li's own line indent, a
 * new `<li data-id="newId">` with the right HTML and `</li>`. Nothing in the
 * list container, `data-slot` or sibling items changes.
 *
 * Newlines inside the replacement are `\n` (the host works on LF source). For a
 * compact one-line list this still yields valid, readable HTML
 * (`<li>a</li>\n<li data-id="li-1">b</li><li>c</li>`), covered by a golden test.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtBuildListSplitOp(source, record, leftHtml, rightHtml, newId) {
  var text = typeof source === 'string' ? source : '';
  var sr = record.sourceRange;
  var cr = record.contentRange;
  var opening = text.slice(sr.start, cr.start);
  var rawClosing = text.slice(cr.end, sr.end);
  var closingTrim = rawClosing.replace(/^\s+|\s+$/g, '');
  // No closing tag (omitted in the source): add `</li>`; whitespace that was
  // inside the host sourceRange after an unclosed item's text is put back
  // after the new li, so the next item keeps its line/indent.
  var closing = closingTrim === '' ? '</li>' : rawClosing;
  var trailing = closingTrim === '' ? rawClosing : '';
  var indent = prsCtListItemIndent(text, sr.start);
  var replacement = opening + leftHtml + closing + '\n' + indent + '<li data-id="' + newId + '">' + rightHtml + '</li>' + trailing;
  return {
    op: { op: 'replaceRange', start: sr.start, end: sr.end, text: replacement },
    text: replacement,
    indent: indent,
    newId: newId,
    leftHtml: leftHtml,
    rightHtml: rightHtml,
  };
}

/**
 * Effective inner range for editing. Host `contentRange` of an element with an
 * omitted closing tag (`endTag === undefined`, e.g. `<li>One` followed by the
 * next `<li>`) extends through trailing whitespace/trivia up to `range.end`
 * (`"One\n  "`). Editing must not swallow that separator: trailing whitespace
 * of an unclosed element stays outside the effective range, so a text commit
 * changes only the visible text and a split re-creates `</li>` + the new li +
 * the original separator. Closed elements use `contentRange` unchanged.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtEffectiveContentRange(source, record) {
  var text = typeof source === 'string' ? source : '';
  var cr = record && record.contentRange ? record.contentRange : null;
  var sr = record && record.sourceRange ? record.sourceRange : cr;
  if (!cr || !sr) return { start: 0, end: 0 };
  var start = cr.start;
  var end = cr.end;
  if (!(start >= 0 && end >= start && end <= text.length)) return { start: start, end: end };
  var tag = record && typeof record.tag === 'string' ? record.tag.toLowerCase() : '';
  // Closing tag with inner whitespace (`</p >`, `</li\n>`) is still a closing tag:
  // strip all whitespace of the tail before comparing, not just its ends.
  var tail = text.slice(end, sr.end).replace(/\s+/g, '').toLowerCase();
  var expected = tag ? '</' + tag + '>' : '';
  if (tail !== expected) {
    var trimmed = text.slice(start, end).replace(/[ \t\r\n]+$/, '');
    end = start + trimmed.length;
  }
  return { start: start, end: end };
}

/** True when the element range may be removed by the block op `removeElement` (ADR-04 §1/§4). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtListItemOwnLine(source, record) {
  var text = typeof source === 'string' ? source : '';
  var sr = record.sourceRange;
  // A block op needs a properly closed element; an unclosed li uses the exact
  // replaceRange fallback (its host range includes trailing trivia).
  var tail = text.slice(record.contentRange.end, sr.end).replace(/\s+/g, '');
  if (tail !== '</li>') return false;
  var lineStart = text.lastIndexOf('\n', sr.start - 1) + 1;
  var before = text.slice(lineStart, sr.start);
  var lineEnd = text.indexOf('\n', sr.end);
  if (lineEnd < 0) lineEnd = text.length;
  var after = text.slice(sr.end, lineEnd);
  return /^[ \t]*$/.test(before) && /^[ \t]*$/.test(after);
}

/**
 * Range that removes exactly one `li` and nothing else, for the compact-HTML
 * fallback (`replaceRange`) and for `li` without `data-id`:
 *   - on its own line: whole line including its indentation and the trailing
 *     newline (the last line: through EOF);
 *   - first on its line but with same-line siblings after it: from the
 *     preceding newline (when there is one) through the element — this undoes
 *     the newline a compact split inserted, so split-then-remove returns the
 *     original one-line list byte-for-byte;
 *   - inline inside a one-line list: just the element range.
 */
function prsCtListItemRemovalRange(source, record) {
  var text = typeof source === 'string' ? source : '';
  var sr = record.sourceRange;
  var closedTail = text.slice(record.contentRange.end, sr.end).replace(/\s+/g, '');
  if (closedTail !== '</li>') {
    /*
     * No closing tag: the host range may already include trailing trivia. If
     * the item occupies its own line, remove that line; otherwise remove just
     * the element range (the next item's indent stays before it).
     */
    var ownStart = text.lastIndexOf('\n', sr.start - 1) + 1;
    var ownBefore = text.slice(ownStart, sr.start);
    var ownLineEnd = text.indexOf('\n', sr.end);
    if (ownLineEnd < 0) ownLineEnd = text.length;
    var ownAfter = text.slice(sr.end, ownLineEnd);
    if (/^[ \t]*$/.test(ownBefore) && /^[ \t]*$/.test(ownAfter)) {
      return { start: ownStart, end: ownLineEnd < text.length ? ownLineEnd + 1 : text.length, ownLine: false };
    }
    return { start: sr.start, end: sr.end, ownLine: false };
  }
  var lineStart = text.lastIndexOf('\n', sr.start - 1) + 1;
  var before = text.slice(lineStart, sr.start);
  var lineEnd = text.indexOf('\n', sr.end);
  if (lineEnd < 0) lineEnd = text.length;
  var after = text.slice(sr.end, lineEnd);
  var beforeWs = /^[ \t]*$/.test(before);
  var afterWs = /^[ \t]*$/.test(after);
  if (beforeWs && afterWs) {
    return { start: lineStart, end: lineEnd < text.length ? lineEnd + 1 : text.length, ownLine: true };
  }
  if (beforeWs && !afterWs) {
    var start = lineStart > 0 && text.charAt(lineStart - 1) === '\n' ? lineStart - 1 : lineStart;
    return { start: start, end: sr.end, ownLine: false };
  }
  return { start: sr.start, end: sr.end, ownLine: false };
}

/** Single `replaceRange` op removing one `li` (fallback for compact HTML / li without data-id). */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtBuildListItemRemoveOp(source, record) {
  var range = prsCtListItemRemovalRange(source, record);
  return {
    op: { op: 'replaceRange', start: range.start, end: range.end, text: '' },
    start: range.start,
    end: range.end,
    ownLine: range.ownLine,
  };
}

/**
 * Human-readable notice for a failed text commit: message + code, and for
 * `E019`/validator payloads the first error with its position. The workbench
 * already shows a generic notice for op errors; the feature shows this more
 * specific one (E019 text + line:column) so the user can fix the text in place.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtErrorNotice(error, translate) {
  var tr = typeof translate === 'function' ? translate : function (key) { return key; };
  var code = error && typeof error.code === 'string' ? error.code : '';
  var message = error && typeof error.message === 'string' ? error.message : '';
  var base = '';
  if (message && code) base = message + ' (' + code + ')';
  else if (message) base = message;
  else if (code) base = code;
  else base = tr('editorError');
  var details = error && error.details && typeof error.details === 'object' ? error.details : null;
  var list = details && Array.isArray(details.errors) ? details.errors : null;
  var first = list && list.length > 0 ? list[0] : null;
  if (first && typeof first === 'object') {
    var head = '';
    if (typeof first.code === 'string' && first.code !== '') head += first.code + ': ';
    if (typeof first.message === 'string') head += first.message;
    if (typeof first.line === 'number') {
      head += ' — ' + first.line + ':' + (typeof first.column === 'number' ? first.column : 1);
    }
    if (head !== '') return base + ' — ' + head;
  }
  if (error && typeof error.line === 'number') {
    return base + ' — ' + error.line + ':' + (typeof error.column === 'number' ? error.column : 1);
  }
  return base;
}
