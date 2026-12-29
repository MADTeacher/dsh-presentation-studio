/*
 * Canvas DOM → `editables` mapping (T4.2).
 *
 * Two layers:
 *   - `prsCanvasTextDescribeEditable(target, slideEl)` walks the real DOM and
 *     describes the nearest editable ancestor (cell / list item / data-id /
 *     DOM path) — table rows are counted across thead/tbody/tfoot and an
 *     auto-inserted tbody is just part of the DOM path; list items are counted
 *     among their OWN parent list's `li` children;
 *   - `prsCanvasTextResolveEditable(editables, descriptor)` is a pure lookup:
 *     exactly one match or `null`. It never guesses a range: a missing or
 *     ambiguous entry means "not editable on the canvas".
 *
 * `td/th` are addressed through tableId/rowIndex/cellIndex (the template has
 * no data-id on cells); a table without any `data-id` yields no match and the
 * feature refuses to edit it instead of guessing.
 */

var PRS_CT_EDITABLE_TAGS = {
  p: true,
  li: true,
  h1: true,
  h2: true,
  h3: true,
  h4: true,
  td: true,
  th: true,
  figcaption: true,
  blockquote: true,
};

function prsCtTagOf(node) {
  if (!node) return '';
  return String(node.localName || node.tagName || '').toLowerCase();
}

function prsCtIsEditableTag(tag) {
  return prsCtOwn(PRS_CT_EDITABLE_TAGS, tag);
}

/** Nearest ancestor element with one of the given tag names, within `slideEl`. */
function prsCtClosestTag(node, tags, slideEl) {
  var cur = node && node.nodeType === 1 ? node : node && node.parentElement ? node.parentElement : null;
  while (cur && cur !== slideEl) {
    if (cur.nodeType === 1 && prsCtOwn(tags, prsCtTagOf(cur))) return cur;
    cur = cur.parentElement;
  }
  return null;
}

/** DOM path from `.prs-slide` (root excluded): `{tag, index}` among same-tag element siblings. */
function prsCtDomPath(element, slideEl) {
  var steps = [];
  var cur = element;
  while (cur && cur !== slideEl && cur.nodeType === 1) {
    var tag = prsCtTagOf(cur);
    var index = 0;
    var sib = cur.previousElementSibling;
    while (sib) {
      if (prsCtTagOf(sib) === tag) index += 1;
      sib = sib.previousElementSibling;
    }
    steps.unshift({ tag: tag, index: index });
    cur = cur.parentElement;
  }
  return steps;
}

function prsCtSamePath(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (var i = 0; i < a.length; i += 1) {
    var left = a[i];
    var right = b[i];
    if (!left || !right) return false;
    if (left.tag !== right.tag || left.index !== right.index) return false;
  }
  return true;
}

function prsCtPathStartsWith(path, prefix) {
  if (!Array.isArray(path) || !Array.isArray(prefix) || path.length < prefix.length) return false;
  for (var i = 0; i < prefix.length; i += 1) {
    var left = path[i];
    var right = prefix[i];
    if (!left || !right || left.tag !== right.tag || left.index !== right.index) return false;
  }
  return true;
}

/** All `tr` rows of the nearest table, in document order, without descending into nested tables. */
function prsCtTableRows(table) {
  var rows = [];
  if (!table || typeof table.querySelectorAll !== 'function') return rows;
  var all = table.querySelectorAll('tr');
  for (var i = 0; i < all.length; i += 1) {
    var row = all[i];
    if (prsCtClosestTag(row, { table: true }, table) === null) rows.push(row);
  }
  return rows;
}

function prsCtRowCells(row) {
  if (row && row.cells && typeof row.cells.length === 'number') return Array.prototype.slice.call(row.cells);
  var out = [];
  var child = row ? row.firstElementChild : null;
  while (child) {
    var tag = prsCtTagOf(child);
    if (tag === 'td' || tag === 'th') out.push(child);
    child = child.nextElementSibling;
  }
  return out;
}

/** True when the list containing this `li` is not itself nested inside another `li`. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtIsTopLevelListItem(li, slideEl) {
  var list = prsCtClosestTag(li ? li.parentElement : null, { ul: true, ol: true }, slideEl);
  if (!list) return false;
  return prsCtClosestTag(list.parentElement, { li: true }, slideEl) === null;
}

/**
 * Nearest editable ancestor of `target` + its mapping descriptor. Returns
 * `{ element, tag, descriptor }` or `{ element: null, tag: '', descriptor: null }`
 * when there is no editable tag above the target; the descriptor is `null`
 * when the DOM cannot be addressed (e.g. a table without any data-id).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCanvasTextDescribeEditable(target, slideEl) {
  var none = { element: null, tag: '', descriptor: null };
  if (!slideEl) return none;
  var start = target && target.nodeType === 1 ? target : target && target.parentElement ? target.parentElement : null;
  var el = null;
  var cur = start;
  while (cur && cur !== slideEl) {
    if (cur.nodeType === 1 && prsCtIsEditableTag(prsCtTagOf(cur))) {
      el = cur;
      break;
    }
    cur = cur.parentElement;
  }
  if (!el) return none;
  var tag = prsCtTagOf(el);

  if (tag === 'td' || tag === 'th') {
    var table = prsCtClosestTag(el, { table: true }, slideEl);
    if (!table) return { element: el, tag: tag, descriptor: null };
    // The nearest table gives row/cell indexes; the nearest table WITH a
    // data-id gives tableId (the host fills tableId from an ancestor table if
    // the nearest one has none).
    var tableId = table.getAttribute('data-id') || '';
    var idTable = table;
    while (!tableId && idTable && idTable !== slideEl) {
      idTable = prsCtClosestTag(idTable.parentElement, { table: true }, slideEl);
      if (idTable) tableId = idTable.getAttribute('data-id') || '';
    }
    var row = prsCtClosestTag(el, { tr: true }, slideEl);
    if (!row) return { element: el, tag: tag, descriptor: null };
    var rows = prsCtTableRows(table);
    var rowIndex = rows.indexOf(row);
    var cells = prsCtRowCells(row);
    var cellIndex = cells.indexOf(el);
    if (rowIndex < 0 || cellIndex < 0) return { element: el, tag: tag, descriptor: null };
    return {
      element: el,
      tag: tag,
      descriptor: { kind: 'cell', tag: tag, tableId: tableId, rowIndex: rowIndex, cellIndex: cellIndex },
    };
  }

  if (tag === 'li') {
    var list = prsCtClosestTag(el.parentElement, { ul: true, ol: true }, slideEl);
    if (!list) return { element: el, tag: tag, descriptor: null };
    var itemIndex = -1;
    var count = 0;
    var child = list.firstElementChild;
    while (child) {
      if (prsCtTagOf(child) === 'li') {
        if (child === el) itemIndex = count;
        count += 1;
      }
      child = child.nextElementSibling;
    }
    if (itemIndex < 0) return { element: el, tag: tag, descriptor: null };
    var listDescriptor = {
      kind: 'list-item',
      tag: 'li',
      listId: list.getAttribute('data-id') || '',
      listTag: prsCtTagOf(list),
      listSlot: list.getAttribute('data-slot') || '',
      itemIndex: itemIndex,
      listPath: prsCtDomPath(list, slideEl),
    };
    return { element: el, tag: tag, descriptor: listDescriptor };
  }

  var domPath = prsCtDomPath(el, slideEl);
  var id = el.getAttribute('data-id') || '';
  if (id !== '') {
    return { element: el, tag: tag, descriptor: { kind: 'id', tag: tag, id: id, domPath: domPath } };
  }
  return { element: el, tag: tag, descriptor: { kind: 'path', tag: tag, domPath: domPath } };
}

/**
 * Pure lookup of a DOM descriptor in the host-provided `editables`. Returns
 * the single matching record or `null` (not found OR ambiguous — never guess).
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCanvasTextResolveEditable(editables, descriptor) {
  if (!Array.isArray(editables) || !descriptor || typeof descriptor !== 'object') return null;
  var kind = descriptor.kind;
  var found = [];
  for (var i = 0; i < editables.length; i += 1) {
    var e = editables[i];
    if (!e || typeof e !== 'object') continue;
    if (kind === 'cell') {
      if (typeof descriptor.tableId !== 'string' || descriptor.tableId === '') continue;
      var tableId = descriptor.tableId;
      var rowIndex = descriptor.rowIndex;
      var cellIndex = descriptor.cellIndex;
      if (e.tag !== descriptor.tag) continue;
      if (e.tableId !== tableId || e.rowIndex !== rowIndex || e.cellIndex !== cellIndex) continue;
      found.push(e);
    } else if (kind === 'list-item') {
      if (e.tag !== 'li') continue;
      if (e.itemIndex !== descriptor.itemIndex) continue;
      if (descriptor.listTag && e.listTag !== descriptor.listTag) continue;
      if (descriptor.listId) {
        if (e.listId !== descriptor.listId) continue;
      } else {
        if (e.listId) continue;
        /*
         * The li must be a DIRECT child item of the descriptor's list: a nested
         * li also starts with the outer list path and may share itemIndex 0,
         * so a plain prefix match would make nested lists ambiguous.
         */
        if (!prsCtPathStartsWith(e.domPath, descriptor.listPath)) continue;
        if (!Array.isArray(e.domPath) || e.domPath.length !== descriptor.listPath.length + 1) continue;
      }
      found.push(e);
    } else if (kind === 'id') {
      if (!descriptor.id || e.id !== descriptor.id || e.tag !== descriptor.tag) continue;
      found.push(e);
    } else if (kind === 'path') {
      if (e.tag !== descriptor.tag || e.id !== undefined) continue;
      if (!prsCtSamePath(e.domPath, descriptor.domPath)) continue;
      found.push(e);
    } else {
      return null;
    }
  }
  return found.length === 1 ? found[0] : null;
}

/**
 * True when a double-click target is (inside) an interactive control: links
 * and buttons do not enter canvas text editing. `role="button"` counts too.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- shared factory-scope helper (used by the canvas-text feature/tests)
function prsCtIsInteractiveTarget(target, slideEl) {
  var cur = target && target.nodeType === 1 ? target : target && target.parentElement ? target.parentElement : null;
  while (cur && cur.nodeType === 1) {
    var tag = prsCtTagOf(cur);
    if (tag === 'a' || tag === 'button' || tag === 'input' || tag === 'textarea' || tag === 'select' || tag === 'option' || tag === 'label' || tag === 'summary') return true;
    if (typeof cur.getAttribute === 'function') {
      var role = cur.getAttribute('role');
      if (role === 'button' || role === 'link') return true;
    }
    if (cur === slideEl) break;
    cur = cur.parentElement;
  }
  return false;
}
