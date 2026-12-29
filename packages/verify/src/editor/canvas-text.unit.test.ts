/**
 * T4.2 `test:edit-golden` — VM tests for the canvas-text feature (no browser):
 *
 *  - pure helpers: safe-href policy, `li-N` id generation, list split text
 *    envelope / removal range (own line, compact one-line list, unclosed li),
 *    error notice text, DOM descriptor → `editables` resolution (cells, list
 *    items incl. nested lists, id / domPath fallback, ambiguity → null);
 *  - feature registration: `prsExtensions.canvasFeatures` gets
 *    `{id:'canvas-text', install}`, extraDict ru/en keys, the constant marker;
 *  - feature control flow on a tiny fake DOM + fake `surface`: listeners,
 *    dblclick entry (`holdPreview`, `setEditing(true)`, contenteditable/aria/
 *    class), commit on blur → one `applyOps([replaceRange])` with `textEditLabel`,
 *    `claimClick` before exit, `setEditing(false)`, `release()`; E019 keeps the
 *    session + typed text (first Escape stays, second Escape rolls back), E403
 *    rolls back and exits with the busy message, busy/readOnly/pending dblclick
 *    is ignored, `pending` never gets a parallel `applyOps` and later input is
 *    sent after the response (no lost text), disposer removes listeners and
 *    closes an active session on busy.
 *
 * The real sanitizer, real DOM/selection and real host roundtrip live in
 * `canvas-text.browser.test.ts` and `canvas-text.golden.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from './helpers';

const CLIENT = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client');
const CT_DIR = join(CLIENT, 'canvas-text');
const read = (name: string): string => readFileSync(join(CT_DIR, name), 'utf8');

const PURE_CODE = [
  read('list-ops.js'),
  read('dom-map.js'),
  read('sanitize.js'),
  'globalThis.__prsPure = { prsCtIsSafeHref, prsCtNextListItemId, prsCtBuildListSplitOp, prsCtEffectiveContentRange, prsCtListItemOwnLine, prsCtListItemRemovalRange, prsCtBuildListItemRemoveOp, prsCtListItemIndent, prsCtErrorNotice, prsCanvasTextResolveEditable, prsCanvasTextDescribeEditable, prsCtIsEditableTag, prsCtIsTopLevelListItem, prsCtIsInteractiveTarget, prsCtSanitize };',
].join('\n');

interface PureApi {
  prsCtIsSafeHref(value: unknown): boolean;
  prsCtNextListItemId(source: string, extra?: string[]): string;
  prsCtBuildListSplitOp(source: string, record: RangeRecord, left: string, right: string, id: string): SplitOp;
  prsCtEffectiveContentRange(source: string, record: RangeRecord): { start: number; end: number };
  prsCtListItemOwnLine(source: string, record: RangeRecord): boolean;
  prsCtListItemRemovalRange(source: string, record: RangeRecord): { start: number; end: number; ownLine: boolean };
  prsCtBuildListItemRemoveOp(source: string, record: RangeRecord): { op: PatchOp; start: number; end: number; ownLine: boolean };
  prsCtListItemIndent(source: string, start: number): string;
  prsCtErrorNotice(error: unknown, translate?: (key: string) => string): string;
  prsCanvasTextResolveEditable(editables: Editable[], descriptor: Descriptor): Editable | null;
  prsCanvasTextDescribeEditable(target: unknown, slideEl: unknown): { element: unknown; tag: string; descriptor: Descriptor | null };
  prsCtIsEditableTag(tag: string): boolean;
  prsCtIsTopLevelListItem(li: unknown, slideEl: unknown): boolean;
  prsCtIsInteractiveTarget(target: unknown, slideEl: unknown): boolean;
  prsCtSanitize(input: unknown, options?: Record<string, unknown>): unknown;
}
interface PatchOp {
  op: string;
  start?: number;
  end?: number;
  text?: string;
  elementId?: string;
}
interface RangeRecord {
  id?: string;
  tag: string;
  sourceRange: { start: number; end: number };
  contentRange: { start: number; end: number };
  domPath?: Array<{ tag: string; index: number }>;
  listId?: string;
  listTag?: string;
  listSlot?: string;
  itemIndex?: number;
  tableId?: string;
  rowIndex?: number;
  cellIndex?: number;
}
interface SplitOp {
  op: PatchOp;
  text: string;
  indent: string;
  newId: string;
  leftHtml: string;
  rightHtml: string;
}
interface Editable extends RangeRecord {
  id?: string;
  domPath: Array<{ tag: string; index: number }>;
  sourceRange: { start: number; end: number };
  contentRange: { start: number; end: number };
}
type Descriptor =
  | { kind: 'cell'; tag: string; tableId: string; rowIndex: number; cellIndex: number }
  | { kind: 'list-item'; tag: string; listId: string; listTag: string; listSlot: string; itemIndex: number; listPath: Array<{ tag: string; index: number }> }
  | { kind: 'id'; tag: string; id: string; domPath: Array<{ tag: string; index: number }> }
  | { kind: 'path'; tag: string; domPath: Array<{ tag: string; index: number }> };

function loadPure(): PureApi {
  const sandbox: Record<string, unknown> = {};
  runInNewContext(PURE_CODE, sandbox);
  return sandbox['__prsPure'] as unknown as PureApi;
}

/** Replaces one exact range in `source` (same arithmetic as a single replaceRange patch). */
function replaceRange(source: string, op: PatchOp): string {
  if (typeof op.start !== 'number' || typeof op.end !== 'number' || typeof op.text !== 'string') throw new Error('not a replaceRange op');
  return source.slice(0, op.start) + op.text + source.slice(op.end);
}

/** Range record for the literal occurrence of `tagged` inside `source`. */
function recordFor(source: string, tagged: string, extra: Partial<RangeRecord> = {}): RangeRecord {
  const start = source.indexOf(tagged);
  if (start < 0) throw new Error(`fixture not found: ${tagged}`);
  const end = start + tagged.length;
  const openEnd = source.indexOf('>', start) + 1;
  if (openEnd <= start || openEnd > end) throw new Error(`bad open tag: ${tagged}`);
  const closeAt = tagged.lastIndexOf('</');
  const contentEnd = closeAt > 0 ? start + closeAt : end;
  return { tag: 'li', sourceRange: { start, end }, contentRange: { start: openEnd, end: contentEnd }, ...extra };
}

/* -------------------------------------------------------------------------- */
/* 1. Pure helpers                                                             */
/* -------------------------------------------------------------------------- */

describe('canvas-text pure helpers (VM)', () => {
  const api = loadPure();

  it('safe href policy mirrors the core link classification: http(s)/relative ok; javascript/vbscript/data/other schemes/protocol-relative not', () => {
    const safe = [
      'https' + '://example.com/a?b=1&c=2',
      'http' + '://example.com',
      '#frag',
      '../assets/x.svg',
      '/abs/path',
      'page.html?x=1',
      '?q=1',
      'relative/path',
      // B2: URL-parser normalization — tabs/newlines inside the scheme are removed
      // and backslashes behave as `/`, so these are real external http(s) targets
      // (the core compiler classifies them `external` and adds target/rel).
      'ht\ntps' + '://example.com/x',
      'ht\ttps' + '://example.com/x',
      'http:/\\' + 'example.com/x',
      'https:\\\\' + 'example.com/x',
      '\u00a0https' + '://example.com',
      '\ufeffhttps' + '://example.com',
    ];
    for (const href of safe) expect(api.prsCtIsSafeHref(href), JSON.stringify(href)).toBe(true);
    const unsafe = [
      'javascript:alert(1)',
      'JaVaScRiPt:alert(1)',
      '  javascript:alert(1)',
      'java\tscript:alert(1)',
      'java\nscript:alert(1)',
      'vbscript:msgbox(1)',
      'data:text/html,<b>x</b>',
      'data:image/svg+xml,<svg/>',
      'mailto:a@b.c',
      'tel:+10000000000',
      'file:/etc/passwd',
      'ftp://example.com/x',
      '//evil.example/x',
      // B2 review table: backslash and tab/newline obfuscation of protocol-relative
      // targets (`/\t/evil`, `/\n/evil`, `/\evil`, `\\evil` all become `//evil` in a
      // browser URL parser) and NBSP/BOM-prefixed schemes (core `.trim()` strips them).
      '/\t/evil',
      '/\n/evil',
      '/\r/evil',
      '/\\evil',
      '\\\\evil',
      '\\/evil',
      '/\\/evil',
      '\t//evil',
      '\u00a0javascript:alert(1)',
      '\ufeffjavascript:alert(1)',
      '\u00a0/\t/evil',
      '',
      '   ',
      null,
      undefined,
    ];
    for (const href of unsafe) expect(api.prsCtIsSafeHref(href), String(href)).toBe(false);
  });

  it('li-N id generation takes the first free id across the WHOLE source (nested/manual ids) plus extra ids; ignores no-id sources', () => {
    expect(api.prsCtNextListItemId('<ul><li data-id="b1">x</li></ul>')).toBe('li-1');
    const src = [
      '<li data-id="li-1">a</li>',
      '<li data-id=\'li-3\'>b</li>',
      '<ul data-id="nested"><li data-id="li-2">c</li></ul>',
      '<p data-id="li-4">d</p>',
    ].join('\n');
    expect(api.prsCtNextListItemId(src)).toBe('li-5');
    expect(api.prsCtNextListItemId(src, ['li-5', 'li-6'])).toBe('li-7');
    // IDs in nested lists / comments / other attributes are all reserved.
    expect(api.prsCtNextListItemId('<ul><li data-id="li-1">a</li></ul><!-- data-id="li-2" -->')).toBe('li-3');
    // Only the first free n is returned; existing ids are never reused.
    const ids = ['li-1', 'li-2', 'li-4'].map((id) => `<li data-id="${id}">x</li>`).join('');
    expect(api.prsCtNextListItemId(ids)).toBe('li-3');
    expect(api.prsCtNextListItemId(ids, ['li-3'])).toBe('li-5');
    // Format: lowercase latin/digits/hyphen, ≤ 64 chars.
    expect(api.prsCtNextListItemId('')).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
  });

  it('list split envelope: middle split inserts a new li on the next line with the li indent; only the li range changes; original opening tag kept', () => {
    const before = [
      '---',
      'id: s',
      'layout: bullets',
      'title: T',
      '---',
      '<h2 data-slot="title" data-id="title">T</h2>',
      '<ul data-slot="bullets" data-id="list-1">',
      '  <li data-id="b1" class="hot">First item</li>',
      '  <li data-id="b2">Second item</li>',
      '</ul>',
      '',
    ].join('\n');
    const rec = recordFor(before, '<li data-id="b1" class="hot">First item</li>');
    const built = api.prsCtBuildListSplitOp(before, rec, 'First', ' item', 'li-1');
    expect(built.op.op).toBe('replaceRange');
    expect(built.op.start).toBe(rec.sourceRange.start);
    expect(built.op.end).toBe(rec.sourceRange.end);
    expect(built.text).toBe('<li data-id="b1" class="hot">First</li>\n  <li data-id="li-1"> item</li>');
    expect(built.indent).toBe('  ');
    const after = replaceRange(before, built.op);
    expect(after).toBe(before.replace('<li data-id="b1" class="hot">First item</li>', '<li data-id="b1" class="hot">First</li>\n  <li data-id="li-1"> item</li>'));
    // The container, the sibling and every byte outside the li range are unchanged.
    expect(after.slice(0, rec.sourceRange.start)).toBe(before.slice(0, rec.sourceRange.start));
    expect(after.slice(after.indexOf('<li data-id="b2">'))).toBe(before.slice(before.indexOf('<li data-id="b2">')));
    expect(after).toContain('<ul data-slot="bullets" data-id="list-1">');
    expect(after.match(/data-id="b1"/g)).toHaveLength(1);
    expect(after.match(/data-id="li-1"/g)).toHaveLength(1);
  });

  it('list split at the end yields an empty new li; unclosed original li gets a closing tag; compact one-line lists get a readable newline', () => {
    const before = '<ul data-id="l"><li data-id="b1">One</li><li data-id="b2">Two</li></ul>';
    const rec = recordFor(before, '<li data-id="b1">One</li>');
    const built = api.prsCtBuildListSplitOp(before, rec, 'One', '', 'li-1');
    expect(built.text).toBe('<li data-id="b1">One</li>\n<li data-id="li-1"></li>');
    expect(built.indent).toBe('');
    expect(replaceRange(before, built.op)).toBe('<ul data-id="l"><li data-id="b1">One</li>\n<li data-id="li-1"></li><li data-id="b2">Two</li></ul>');

    const unclosed = ['<ul data-id="l">', '  <li data-id="b1">One', '</ul>', ''].join('\n');
    const recUnclosed = recordFor(unclosed, '<li data-id="b1">One');
    expect(recUnclosed.contentRange.end).toBe(recUnclosed.sourceRange.end);
    const builtUnclosed = api.prsCtBuildListSplitOp(unclosed, recUnclosed, 'One', ' more', 'li-1');
    expect(builtUnclosed.text).toBe('<li data-id="b1">One</li>\n  <li data-id="li-1"> more</li>');
    expect(replaceRange(unclosed, builtUnclosed.op)).toBe('<ul data-id="l">\n  <li data-id="b1">One</li>\n  <li data-id="li-1"> more</li>\n</ul>\n');
  });

  it('closing tags with inner whitespace (`</p >`, `</li >`, `</li\\n>`) count as closed: the effective range keeps trailing whitespace and own-line removal still uses the block op', () => {
    // `</p >` is a normal closing tag; the trailing "  \n" inside the content is NOT treated as unclosed trivia.
    const pSrc = '<div>\n  <p data-id="p-1">Text  \n</p >\n  <p>Next</p>\n</div>';
    const recP = recordFor(pSrc, '<p data-id="p-1">Text  \n</p >', { tag: 'p' });
    expect(recP.contentRange.end - recP.contentRange.start).toBe('Text  \n'.length);
    expect(api.prsCtEffectiveContentRange(pSrc, recP)).toEqual(recP.contentRange);
    // `</li >` / `</li\n>` are closed list items → `removeElement` (block op) is allowed, not a range fallback.
    for (const close of ['</li >', '</li\n>']) {
      const liSrc = ['<ul data-id="l">', '  <li data-id="b1">One' + close, '  <li data-id="b2">Two</li>', '</ul>', ''].join('\n');
      const recLi = recordFor(liSrc, '<li data-id="b1">One' + close);
      expect(api.prsCtEffectiveContentRange(liSrc, recLi), close).toEqual(recLi.contentRange);
      expect(api.prsCtListItemOwnLine(liSrc, recLi), close).toBe(true);
      const op = api.prsCtBuildListItemRemoveOp(liSrc, recLi);
      expect(op.ownLine, close).toBe(true);
      expect(op.op, close).toEqual({ op: 'replaceRange', start: liSrc.indexOf('  <li data-id="b1">'), end: liSrc.indexOf('  <li data-id="b2">'), text: '' });
      expect(replaceRange(liSrc, op.op), close).toBe(['<ul data-id="l">', '  <li data-id="b2">Two</li>', '</ul>', ''].join('\n'));
    }
  });

  it('removal range: own line removes the whole line (incl. trailing newline); compact first-on-line with siblings removes the preceding newline; inline removes only the element; unclosed li is removable', () => {
    const own = ['<ul data-id="l">', '  <li data-id="b1">One</li>', '  <li data-id="b2">Two</li>', '</ul>', ''].join('\n');
    const rec1 = recordFor(own, '<li data-id="b1">One</li>');
    expect(api.prsCtListItemOwnLine(own, rec1)).toBe(true);
    const op1 = api.prsCtBuildListItemRemoveOp(own, rec1);
    expect(op1.ownLine).toBe(true);
    expect(op1.op).toEqual({ op: 'replaceRange', start: own.indexOf('  <li data-id="b1">'), end: own.indexOf('  <li data-id="b2">'), text: '' });
    expect(replaceRange(own, op1.op)).toBe(['<ul data-id="l">', '  <li data-id="b2">Two</li>', '</ul>', ''].join('\n'));

    // Last line item at EOF without a trailing newline: remove through EOF.
    const last = '<ul data-id="l">\n  <li data-id="b1">One</li>\n  <li data-id="b2">Two</li>\n</ul>';
    const recLast = recordFor(last, '<li data-id="b2">Two</li>');
    expect(api.prsCtListItemOwnLine(last, recLast)).toBe(true);
    const opLast = api.prsCtBuildListItemRemoveOp(last, recLast);
    expect(replaceRange(last, opLast.op)).toBe('<ul data-id="l">\n  <li data-id="b1">One</li>\n</ul>');

    // Compact one-line list: the split inserted "\n" before li-1; removing it consumes that newline → original one-line list.
    const compactBefore = '<ul data-id="l"><li data-id="a">One</li><li data-id="b">Two</li></ul>';
    const compactAfterSplit = '<ul data-id="l"><li data-id="a">One</li>\n<li data-id="li-1"></li><li data-id="b">Two</li></ul>';
    const recEmpty = recordFor(compactAfterSplit, '<li data-id="li-1"></li>');
    expect(api.prsCtListItemOwnLine(compactAfterSplit, recEmpty)).toBe(false);
    const opCompact = api.prsCtBuildListItemRemoveOp(compactAfterSplit, recEmpty);
    expect(replaceRange(compactAfterSplit, opCompact.op)).toBe(compactBefore);

    // Non-empty new li split off at the end of the compact list: same fallback removes just the added li + its newline.
    const compactEndAfter = '<ul data-id="l"><li data-id="a">One</li>\n<li data-id="li-1">more</li><li data-id="b">Two</li></ul>';
    const recEnd = recordFor(compactEndAfter, '<li data-id="li-1">more</li>');
    expect(api.prsCtListItemOwnLine(compactEndAfter, recEnd)).toBe(false);
    expect(replaceRange(compactEndAfter, api.prsCtBuildListItemRemoveOp(compactEndAfter, recEnd).op)).toBe(compactBefore);

    // Inline (not at line start): only the element's own range goes away.
    const inline = '<ul data-id="l"><li data-id="a">One</li><li data-id="x"></li><li data-id="b">Two</li></ul>';
    const recInline = recordFor(inline, '<li data-id="x"></li>');
    expect(api.prsCtListItemOwnLine(inline, recInline)).toBe(false);
    expect(replaceRange(inline, api.prsCtBuildListItemRemoveOp(inline, recInline).op)).toBe('<ul data-id="l"><li data-id="a">One</li><li data-id="b">Two</li></ul>');

    // Unclosed li with no closing tag on its own line.
    const unclosed = ['<ul data-id="l">', '  <li data-id="b1">One', '</ul>', ''].join('\n');
    const recUnclosed = recordFor(unclosed, '<li data-id="b1">One');
    // No closing tag → the block op is not used (the feature falls back to replaceRange);
    // the fallback removes the whole line and leaves the list valid.
    expect(api.prsCtListItemOwnLine(unclosed, recUnclosed)).toBe(false);
    expect(api.prsCtBuildListItemRemoveOp(unclosed, recUnclosed).ownLine).toBe(false);
    expect(replaceRange(unclosed, api.prsCtBuildListItemRemoveOp(unclosed, recUnclosed).op)).toBe('<ul data-id="l">\n</ul>\n');

    // Indent helper.
    expect(api.prsCtListItemIndent('a\n\t\t<li>x</li>', 4)).toBe('\t\t');
    expect(api.prsCtListItemIndent('<ul><li>x</li></ul>', 4)).toBe('');
  });

  it('error notice: message + code, first E019 validation error with code and line:column, core error position, fallback text', () => {
    const e019 = {
      code: 'E019',
      message: 'патч отклонён валидацией; файл не изменён',
      details: { errors: [{ code: 'E213', message: 'обязательный слот пуст', line: 8, column: 5 }, { code: 'E212', message: 'second' }] },
    };
    const notice = api.prsCtErrorNotice(e019, (key) => key);
    expect(notice).toContain('E019');
    expect(notice).toContain('E213: обязательный слот пуст');
    expect(notice).toContain('8:5');
    expect(notice).not.toContain('second');
    expect(api.prsCtErrorNotice({ code: 'E601', message: 'нет файла', line: 12, column: 3 })).toBe('нет файла (E601) — 12:3');
    expect(api.prsCtErrorNotice({ code: 'E600', message: 'mermaid' })).toBe('mermaid (E600)');
    expect(api.prsCtErrorNotice({ message: 'plain' })).toBe('plain');
    expect(api.prsCtErrorNotice(null, (key) => `tr:${key}`)).toBe('tr:editorError');
    expect(api.prsCtErrorNotice(e019)).toContain('E213');
  });
});

/* -------------------------------------------------------------------------- */
/* 2. DOM descriptor → editables (pure lookup)                                 */
/* -------------------------------------------------------------------------- */

const p = (tag: string, index: number): { tag: string; index: number } => ({ tag, index });

function range(start: number, end: number): { start: number; end: number } {
  return { start, end };
}

const EDITABLES: Editable[] = [
  { tag: 'h2', id: 'title', domPath: [p('h2', 0)], sourceRange: range(100, 140), contentRange: range(114, 130) },
  { tag: 'li', id: 'b1', listId: 'list-1', listTag: 'ul', listSlot: 'bullets', itemIndex: 0, domPath: [p('ul', 0), p('li', 0)], sourceRange: range(200, 240), contentRange: range(220, 230) },
  { tag: 'li', id: 'b2', listId: 'list-1', listTag: 'ul', listSlot: 'bullets', itemIndex: 1, domPath: [p('ul', 0), p('li', 1)], sourceRange: range(241, 280), contentRange: range(260, 270) },
  // second (id-less) list, with a nested list inside its first item
  { tag: 'li', id: 'n1', listTag: 'ul', itemIndex: 0, domPath: [p('ul', 1), p('li', 0)], sourceRange: range(300, 340), contentRange: range(320, 330) },
  { tag: 'li', id: 'n2', listTag: 'ul', itemIndex: 0, domPath: [p('ul', 1), p('li', 0), p('ul', 0), p('li', 0)], sourceRange: range(330, 350), contentRange: range(340, 345) },
  { tag: 'li', id: 'n3', listTag: 'ul', itemIndex: 1, domPath: [p('ul', 1), p('li', 0), p('ul', 0), p('li', 1)], sourceRange: range(351, 370), contentRange: range(360, 365) },
  // another list with a different data-id that reuses itemIndex 0
  { tag: 'li', id: 'o1', listId: 'list-2', listTag: 'ol', listSlot: 'steps', itemIndex: 0, domPath: [p('ol', 0), p('li', 0)], sourceRange: range(400, 440), contentRange: range(420, 430) },
  // table cells without ids: thead row 0, tbody rows 1..; implied tbody is in domPath
  { tag: 'th', tableId: 'table', rowIndex: 0, cellIndex: 0, domPath: [p('table', 0), p('tbody', 0), p('tr', 0), p('th', 0)], sourceRange: range(500, 520), contentRange: range(508, 514) },
  { tag: 'td', tableId: 'table', rowIndex: 1, cellIndex: 0, domPath: [p('table', 0), p('tbody', 0), p('tr', 1), p('td', 0)], sourceRange: range(530, 550), contentRange: range(538, 544) },
  { tag: 'td', tableId: 'table', rowIndex: 1, cellIndex: 2, domPath: [p('table', 0), p('tbody', 0), p('tr', 1), p('td', 1)], sourceRange: range(551, 570), contentRange: range(559, 565) },
  // a second table without any id — cells are NOT addressable (tableId is empty on the host record)
  { tag: 'td', rowIndex: 0, cellIndex: 0, domPath: [p('table', 1), p('tbody', 0), p('tr', 0), p('td', 0)], sourceRange: range(600, 620), contentRange: range(608, 614) },
  // nested paragraph without data-id (mapped by domPath)
  { tag: 'p', domPath: [p('div', 0), p('p', 0)], sourceRange: range(700, 740), contentRange: range(723, 733) },
  // nested blockquote/figcaption without ids
  { tag: 'blockquote', domPath: [p('div', 0), p('blockquote', 0)], sourceRange: range(741, 780), contentRange: range(754, 770) },
  { tag: 'figcaption', domPath: [p('div', 0), p('figure', 0), p('figcaption', 0)], sourceRange: range(781, 820), contentRange: range(800, 812) },
];

describe('canvas-text DOM → editables resolution (pure)', () => {
  const api = loadPure();
  const resolve = (descriptor: Descriptor): Editable | null => api.prsCanvasTextResolveEditable(EDITABLES, descriptor);

  it('p / h2 with data-id resolve by id; a wrong tag or unknown id never falls back to a path match', () => {
    expect(resolve({ kind: 'id', tag: 'h2', id: 'title', domPath: [p('h2', 0)] })?.contentRange).toEqual(range(114, 130));
    expect(resolve({ kind: 'id', tag: 'p', id: 'title', domPath: [p('h2', 0)] })).toBeNull();
    expect(resolve({ kind: 'id', tag: 'h2', id: 'nope', domPath: [p('h2', 0)] })).toBeNull();
    // A domPath descriptor only matches records WITHOUT an id: never guess by path for an id'd element.
    expect(resolve({ kind: 'path', tag: 'h2', domPath: [p('h2', 0)] })).toBeNull();
    expect(resolve({ kind: 'path', tag: 'p', domPath: [p('div', 0), p('p', 0)] })?.id).toBeUndefined();
    expect(resolve({ kind: 'path', tag: 'p', domPath: [p('div', 0), p('p', 1)] })).toBeNull();
    expect(resolve({ kind: 'path', tag: 'blockquote', domPath: [p('div', 0), p('blockquote', 0)] })?.contentRange).toEqual(range(754, 770));
    expect(resolve({ kind: 'path', tag: 'figcaption', domPath: [p('div', 0), p('figure', 0), p('figcaption', 0)] })?.contentRange).toEqual(range(800, 812));
  });

  it('li: listId/listTag/listSlot + itemIndex; multiple lists and nested lists (itemIndex among its own parent list)', () => {
    expect(resolve({ kind: 'list-item', tag: 'li', listId: 'list-1', listTag: 'ul', listSlot: 'bullets', itemIndex: 0, listPath: [p('ul', 0)] })?.id).toBe('b1');
    expect(resolve({ kind: 'list-item', tag: 'li', listId: 'list-1', listTag: 'ul', listSlot: 'bullets', itemIndex: 1, listPath: [p('ul', 0)] })?.id).toBe('b2');
    expect(resolve({ kind: 'list-item', tag: 'li', listId: 'list-1', listTag: 'ul', listSlot: 'bullets', itemIndex: 2, listPath: [p('ul', 0)] })).toBeNull();
    expect(resolve({ kind: 'list-item', tag: 'li', listId: 'list-2', listTag: 'ol', listSlot: 'steps', itemIndex: 0, listPath: [p('ol', 0)] })?.id).toBe('o1');
    // A listId identifies the list: same itemIndex in another list is never guessed.
    expect(resolve({ kind: 'list-item', tag: 'li', listId: 'list-3', listTag: 'ul', listSlot: 'bullets', itemIndex: 0, listPath: [p('ul', 0)] })).toBeNull();
    expect(resolve({ kind: 'list-item', tag: 'li', listId: 'list-1', listTag: 'ol', listSlot: 'bullets', itemIndex: 0, listPath: [p('ul', 0)] })).toBeNull();
    // List without data-id → domPath prefix + itemIndex. Top-level li n1 is [ul,1] → [li,0].
    expect(resolve({ kind: 'list-item', tag: 'li', listId: '', listTag: 'ul', listSlot: '', itemIndex: 0, listPath: [p('ul', 1)] })?.id).toBe('n1');
    // Nested list: its listPath is the nested ul path; itemIndex is among the nested list's own li children.
    const nestedListPath = [p('ul', 1), p('li', 0), p('ul', 0)];
    expect(resolve({ kind: 'list-item', tag: 'li', listId: '', listTag: 'ul', listSlot: '', itemIndex: 0, listPath: nestedListPath })?.id).toBe('n2');
    expect(resolve({ kind: 'list-item', tag: 'li', listId: '', listTag: 'ul', listSlot: '', itemIndex: 1, listPath: nestedListPath })?.id).toBe('n3');
    // The outer list lookup for itemIndex 0 does not match the nested li (its domPath does not start with [ul,1] as a direct item; n2 path starts with it though!). A host record for a nested li has listTag/listPath of its own parent list; when the caller has the nested list path, only n2/n3 match.
    expect(resolve({ kind: 'list-item', tag: 'li', listId: '', listTag: 'ol', listSlot: '', itemIndex: 0, listPath: [p('ul', 1)] })).toBeNull();
    // Wrong list type is rejected even when the path prefix matches.
    expect(resolve({ kind: 'list-item', tag: 'li', listId: '', listTag: 'ol', listSlot: '', itemIndex: 0, listPath: nestedListPath })).toBeNull();
  });

  it('td/th: tableId/rowIndex/cellIndex (thead row 0, tbody rows 1+, auto-tbody in path); table without data-id → null; wrong tag/row/cell → null', () => {
    expect(resolve({ kind: 'cell', tag: 'th', tableId: 'table', rowIndex: 0, cellIndex: 0 })?.contentRange).toEqual(range(508, 514));
    expect(resolve({ kind: 'cell', tag: 'td', tableId: 'table', rowIndex: 1, cellIndex: 0 })?.contentRange).toEqual(range(538, 544));
    expect(resolve({ kind: 'cell', tag: 'td', tableId: 'table', rowIndex: 1, cellIndex: 2 })?.contentRange).toEqual(range(559, 565));
    expect(resolve({ kind: 'cell', tag: 'td', tableId: 'table', rowIndex: 1, cellIndex: 1 })).toBeNull();
    expect(resolve({ kind: 'cell', tag: 'td', tableId: 'table', rowIndex: 2, cellIndex: 0 })).toBeNull();
    expect(resolve({ kind: 'cell', tag: 'th', tableId: 'table', rowIndex: 1, cellIndex: 0 })).toBeNull();
    // No table data-id → descriptor has tableId '' → refuse instead of matching by row/cell alone.
    expect(resolve({ kind: 'cell', tag: 'td', tableId: '', rowIndex: 0, cellIndex: 0 })).toBeNull();
    expect(resolve({ kind: 'cell', tag: 'td', tableId: 'other-table', rowIndex: 1, cellIndex: 0 })).toBeNull();
  });

  it('ambiguity: duplicate matches and unknown descriptors → null; a missing editables array → null', () => {
    const dup = EDITABLES.concat([{ ...EDITABLES[0]! }]);
    expect(api.prsCanvasTextResolveEditable(dup, { kind: 'id', tag: 'h2', id: 'title', domPath: [p('h2', 0)] })).toBeNull();
    expect(api.prsCanvasTextResolveEditable(dup, { kind: 'cell', tag: 'td', tableId: 'table', rowIndex: 1, cellIndex: 0 })).not.toBeNull();
    expect(api.prsCanvasTextResolveEditable(null as unknown as Editable[], { kind: 'id', tag: 'h2', id: 'title', domPath: [] })).toBeNull();
    expect(api.prsCanvasTextResolveEditable(EDITABLES, { kind: 'unknown' } as unknown as Descriptor)).toBeNull();
    expect(api.prsCanvasTextResolveEditable(EDITABLES, null as unknown as Descriptor)).toBeNull();
    // Duplicate li records for the same list position are ambiguous.
    const dupLi = EDITABLES.concat([{ ...EDITABLES[1]! }]);
    expect(api.prsCanvasTextResolveEditable(dupLi, { kind: 'list-item', tag: 'li', listId: 'list-1', listTag: 'ul', listSlot: 'bullets', itemIndex: 0, listPath: [p('ul', 0)] })).toBeNull();
  });

  it('editable tag set matches the T4.2 contract (p, li, h1–h4, td, th, figcaption, blockquote)', () => {
    for (const tag of ['p', 'li', 'h1', 'h2', 'h3', 'h4', 'td', 'th', 'figcaption', 'blockquote']) expect(api.prsCtIsEditableTag(tag), tag).toBe(true);
    for (const tag of ['div', 'span', 'ul', 'ol', 'pre', 'code', 'img', 'figure', 'table', 'tr', 'h5', 'h6', 'a', 'strong']) expect(api.prsCtIsEditableTag(tag), tag).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Feature VM harness (fake DOM + fake surface)                             */
/* -------------------------------------------------------------------------- */

const FEATURE_CODE = [
  'const prsExtensions = { bridge: null, canvasFeatures: [], history: null, historyHook: null, extraDict: { ru: {}, en: {} } };',
  read('sanitize.js'),
  read('dom-map.js'),
  read('list-ops.js'),
  read('canvas-text.js'),
  read('index.js'),
  // Browser-only pieces are replaced for the DOM-less VM: sanitizer/serializer
  // and selection/caret. Everything else (install, listeners, state machine,
  // op construction, error handling, surface calls) is the real feature code.
  'function prsCtSanitize(input, options) { return globalThis.__prsSanitize(input, options); }',
  'function prsCtSanitizeText(text) { return { html: String(text), stripped: false, dropped: 0, fragment: globalThis.__prsMakeFragment([globalThis.__prsText(String(text))]) }; }',
  'prsCtGetSelection = function () { return globalThis.__prsSelection; };',
  'prsCtSelectionRange = function (el) { var r = { startContainer: el, startOffset: el.childNodes.length, endContainer: el, endOffset: el.childNodes.length, collapsed: true, deleteContents: function () {}, collapse: function () {}, insertNode: function () {}, setStartAfter: function () {} }; return r; };',
  'prsCtSetCaret = function () {};',
  'globalThis.__prsFeature = { prsExtensions: prsExtensions, installEntry: prsExtensions.canvasFeatures[0], prsInstallCanvasText: prsInstallCanvasText, PRS_CANVAS_TEXT_FEATURE: PRS_CANVAS_TEXT_FEATURE };',
].join('\n');

interface FakeText {
  nodeType: 3;
  nodeValue: string;
  textContent: string;
  parentElement: FakeEl | null;
}
interface FakeEl {
  nodeType: 1;
  localName: string;
  tagName: string;
  parentElement: FakeEl | null;
  ownerDocument: FakeDoc;
  children: Array<FakeEl | FakeText | FakeFragment>;
  readonly childNodes: Array<FakeEl | FakeText | FakeFragment>;
  readonly firstChild: FakeEl | FakeText | FakeFragment | null;
  textContent: string;
  attrs: Record<string, string>;
  classList: { add(name: string): void; remove(name: string): void; contains(name: string): boolean };
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
  appendChild(node: FakeEl | FakeText | FakeFragment): unknown;
  replaceChildren(...nodes: Array<FakeEl | FakeText | FakeFragment>): void;
  focus(options?: unknown): void;
  contains(node: unknown): boolean;
  querySelector(selector: string): null;
  readonly previousElementSibling: FakeEl | null;
  readonly nextElementSibling: FakeEl | null;
  addEventListener(type: string, handler: (event: FakeEvent) => void, capture?: boolean): void;
  removeEventListener(type: string, handler: (event: FakeEvent) => void, capture?: boolean): void;
}
interface FakeFragment {
  nodeType: 11;
  children: Array<FakeEl | FakeText>;
  readonly firstChild: FakeEl | FakeText | null;
  readonly lastChild: FakeEl | FakeText | null;
  appendChild(node: FakeEl | FakeText | FakeFragment): unknown;
}
interface FakeDoc {
  activeElement: FakeEl | null;
  ownerDocument?: FakeDoc;
  defaultView: null;
  createRange(): unknown;
}
interface FakeEvent {
  target: unknown;
  key?: string;
  code?: string;
  keyCode?: number;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
  inputType?: string;
  button?: number;
  relatedTarget?: unknown;
  clipboardData?: { getData(type: string): string };
  dataTransfer?: { files: ArrayLike<unknown>; getData(type: string): string };
  clientX?: number;
  clientY?: number;
  preventDefault(): void;
  defaultPrevented?: boolean;
}
interface SurfaceCall {
  kind: string;
  detail?: unknown;
}
interface Harness {
  pEl: FakeEl;
  slideEl: FakeEl;
  doc: FakeDoc;
  shadowRoot: { activeElement: FakeEl | null; ownerDocument: FakeDoc; getSelection(): unknown };
  fire(type: string, event: Partial<FakeEvent>): FakeEvent;
  advance(ms: number): void;
  settle(): Promise<void>;
  calls: SurfaceCall[];
  notices: Array<{ kind: string; text: string }>;
  applyOpsCalls: Array<{ ops: Array<Record<string, unknown>>; opts: Record<string, unknown> }>;
  state: {
    source: string;
    hash: string;
    editables: Editable[];
    elements: Array<Record<string, unknown>>;
    busy: boolean;
    readOnly: boolean;
    pending: boolean;
    editing: boolean;
  };
  setApplyHandler(handler: (ops: Array<Record<string, unknown>>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>): void;
  setText(text: string): void;
  stubs: Record<string, unknown>;
  setSelection(sel: unknown): void;
  listeners: Map<string, Array<{ handler: (event: FakeEvent) => void; capture: boolean }>>;
  dispose(): void;
}

const FEATURE_SOURCE = ['---', 'id: s1', 'layout: free', 'title: T', '---', '<p data-id="p-1">Hello</p>', ''].join('\n');
const P_TAGGED = '<p data-id="p-1">Hello</p>';
const P_START = FEATURE_SOURCE.indexOf(P_TAGGED);
const P_CONTENT_START = P_START + '<p data-id="p-1">'.length;
const P_CONTENT_END = P_CONTENT_START + 'Hello'.length;

function makeHarness(): Harness {
  const calls: SurfaceCall[] = [];
  const notices: Array<{ kind: string; text: string }> = [];
  const applyOpsCalls: Array<{ ops: Array<Record<string, unknown>>; opts: Record<string, unknown> }> = [];
  const listeners = new Map<string, Array<{ handler: (event: FakeEvent) => void; capture: boolean }>>();
  let now = 0;
  let timerId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  function fakeSetTimeout(fn: () => void, ms?: number): number {
    const id = timerId;
    timerId += 1;
    timers.set(id, { fn, at: now + Math.max(0, Number(ms) || 0) });
    return id;
  }
  function fakeClearTimeout(id: number): void {
    timers.delete(id);
  }
  function advance(ms: number): void {
    const target = now + ms;
    for (let guard = 0; guard < 1000; guard += 1) {
      let next: { id: number; fn: () => void; at: number } | null = null;
      for (const [id, timer] of timers) {
        if (timer.at <= target && (next === null || timer.at < next.at)) next = { id, fn: timer.fn, at: timer.at };
      }
      if (next === null) break;
      now = next.at;
      timers.delete(next.id);
      next.fn();
    }
    now = target;
  }
  const doc: FakeDoc = { activeElement: null, defaultView: null, createRange: () => ({}) };
  const shadowRoot = { activeElement: null as FakeEl | null, ownerDocument: doc, getSelection: () => null as unknown };

  function makeText(value: string, parent: FakeEl | null): FakeText {
    return { nodeType: 3, nodeValue: value, textContent: value, parentElement: parent };
  }
  function makeFragment(items: Array<FakeEl | FakeText>): FakeFragment {
    const frag: FakeFragment = {
      nodeType: 11,
      children: [],
      get firstChild() {
        return this.children[0] ?? null;
      },
      get lastChild() {
        return this.children[this.children.length - 1] ?? null;
      },
      appendChild(node) {
        if (node.nodeType === 11) {
          const f = node as FakeFragment;
          while (f.children.length > 0) this.children.push(f.children.shift()!);
          return node;
        }
        this.children.push(node as FakeEl | FakeText);
        return node;
      },
    };
    for (const item of items) frag.appendChild(item);
    return frag;
  }
  function makeEl(tag: string, attrs: Record<string, string> = {}, parent: FakeEl | null = null): FakeEl {
    const classes = new Set<string>();
    const el: FakeEl = {
      nodeType: 1,
      localName: tag,
      tagName: tag.toUpperCase(),
      parentElement: parent,
      ownerDocument: doc,
      children: [],
      attrs: { ...attrs },
      classList: {
        add(name: string) {
          classes.add(name);
        },
        remove(name: string) {
          classes.delete(name);
        },
        contains(name: string) {
          return classes.has(name);
        },
      },
      get childNodes() {
        return this.children;
      },
      get firstChild() {
        return this.children[0] ?? null;
      },
      get textContent(): string {
        return this.children.map((c) => (c.nodeType === 3 ? (c as FakeText).nodeValue : c.nodeType === 1 ? (c as FakeEl).textContent : '')).join('');
      },
      set textContent(value: string) {
        this.children = [makeText(String(value), this)];
      },
      getAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? (this.attrs[name] ?? null) : null;
      },
      setAttribute(name: string, value: string) {
        this.attrs[name] = String(value);
      },
      removeAttribute(name: string) {
        delete this.attrs[name];
      },
      hasAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(this.attrs, name);
      },
      appendChild(node) {
        if (node && (node as FakeFragment).nodeType === 11) {
          const frag = node as FakeFragment;
          while (frag.children.length > 0) {
            const child = frag.children.shift()!;
            child.parentElement = this;
            this.children.push(child);
          }
          return node;
        }
        const child = node as FakeEl | FakeText;
        child.parentElement = this;
        this.children.push(child);
        return node;
      },
      replaceChildren(...nodes) {
        const flat: Array<FakeEl | FakeText> = [];
        for (const node of nodes) {
          if (!node) continue;
          if ((node as FakeFragment).nodeType === 11) {
            const frag = node as FakeFragment;
            while (frag.children.length > 0) {
              const child = frag.children.shift()!;
              child.parentElement = this;
              flat.push(child);
            }
          } else {
            const child = node as FakeEl | FakeText;
            child.parentElement = this;
            flat.push(child);
          }
        }
        this.children = flat;
      },
      focus() {
        doc.activeElement = this;
        shadowRoot.activeElement = this;
      },
      contains(node: unknown) {
        let cur = node as (FakeEl | null) | undefined;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      querySelector() {
        return null;
      },
      get previousElementSibling(): FakeEl | null {
        if (!this.parentElement) return null;
        const list = this.parentElement.children.filter((c): c is FakeEl => c.nodeType === 1);
        const index = list.indexOf(this);
        return index > 0 ? (list[index - 1] ?? null) : null;
      },
      get nextElementSibling(): FakeEl | null {
        if (!this.parentElement) return null;
        const list = this.parentElement.children.filter((c): c is FakeEl => c.nodeType === 1);
        const index = list.indexOf(this);
        return index >= 0 && index < list.length - 1 ? (list[index + 1] ?? null) : null;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  }

  const slideEl = makeEl('div', {});
  const pEl = makeEl('p', { 'data-id': 'p-1' }, slideEl);
  const originalText = makeText('Hello', pEl);
  pEl.children = [originalText];
  slideEl.children = [pEl];

  slideEl.addEventListener = (type: string, handler: (event: FakeEvent) => void, capture?: boolean): void => {
    const list = listeners.get(type) ?? [];
    list.push({ handler, capture: capture === true });
    listeners.set(type, list);
  };
  slideEl.removeEventListener = (type: string, handler: (event: FakeEvent) => void, capture?: boolean): void => {
    const list = listeners.get(type) ?? [];
    listeners.set(
      type,
      list.filter((item) => item.handler !== handler || item.capture !== (capture === true)),
    );
  };

  function fakeSanitize(input: unknown, options?: Record<string, unknown>): Record<string, unknown> {
    void options;
    if (typeof input === 'string') {
      // Entry: inner source text is plain "Hello" in this fixture.
      return { html: input, stripped: false, dropped: 0, fragment: makeFragment([makeText(input, null)]) };
    }
    if (input === pEl) {
      const text = pEl.textContent;
      return { html: text, stripped: false, dropped: 0, fragment: makeFragment([makeText(text, null)]) };
    }
    const text = String((input as { textContent?: string } | null)?.textContent ?? '');
    return { html: text, stripped: false, dropped: 0, fragment: makeFragment([makeText(text, null)]) };
  }

  const editables: Editable[] = [
    { tag: 'p', id: 'p-1', domPath: [{ tag: 'p', index: 0 }], sourceRange: { start: P_START, end: P_START + P_TAGGED.length }, contentRange: { start: P_CONTENT_START, end: P_CONTENT_END } },
  ];
  const state = {
    source: FEATURE_SOURCE,
    hash: 'h0',
    editables,
    elements: [{ id: 'p-1', tag: 'p', sourceRange: { start: P_START, end: P_START + P_TAGGED.length }, contentRange: { start: P_CONTENT_START, end: P_CONTENT_END } }],
    busy: false,
    readOnly: false,
    pending: false,
    editing: false,
  };

  let applyHandler: (ops: Array<Record<string, unknown>>, opts: Record<string, unknown>) => Promise<Record<string, unknown>> = (ops, opts) => {
    void opts;
    const op = ops[0] ?? {};
    const start = Number(op['start']);
    const end = Number(op['end']);
    const text = String(op['text'] ?? '');
    state.source = state.source.slice(0, start) + text + state.source.slice(end);
    state.hash = `h${state.hash.length}`;
    const editable = state.editables[0]!;
    if (start === editable.contentRange.start && end === editable.contentRange.end) {
      editable.contentRange = { start, end: start + text.length };
      editable.sourceRange = { start: editable.sourceRange.start, end: editable.sourceRange.start + (editable.sourceRange.end - editable.sourceRange.start) + (text.length - (end - start)) };
    }
    return Promise.resolve({ ok: true, changed: true, source: state.source, hash: state.hash, elements: state.elements, editables: state.editables });
  };

  const surface = {
    slideEl,
    shadowRoot,
    overlayEl: {},
    getScale: () => 1,
    getState: () => ({
      deckId: 'd1',
      slideId: 's1',
      layout: 'free',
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
    }),
    applyOps: (ops: Array<Record<string, unknown>>, opts?: Record<string, unknown>) => {
      applyOpsCalls.push({ ops: JSON.parse(JSON.stringify(ops)) as Array<Record<string, unknown>>, opts: { ...(opts ?? {}) } });
      return applyHandler(ops, opts ?? {});
    },
    saveSource: () => Promise.resolve({ ok: false }),
    select: () => undefined,
    focusSource: (id: string) => {
      calls.push({ kind: 'focusSource', detail: id });
    },
    notify: (kind: string, text: string) => {
      notices.push({ kind, text });
    },
    t: (key: string, ...args: unknown[]) => (args.length > 0 ? `${key}:${args.join(',')}` : key),
    setEditing: (value: boolean) => {
      state.editing = value === true;
      calls.push({ kind: 'setEditing', detail: value === true });
    },
    isEditing: () => state.editing,
    claimClick: () => {
      calls.push({ kind: 'claimClick' });
    },
    holdPreview: () => {
      calls.push({ kind: 'holdPreview' });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        calls.push({ kind: 'release' });
      };
    },
  };

  const sandbox: Record<string, unknown> = {
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    console: { log() {}, warn() {}, error() {} },
    __prsSanitize: fakeSanitize,
    __prsSelection: null,
    __prsMakeFragment: makeFragment,
    __prsText: (value: string) => makeText(value, null),
  };
  runInNewContext(FEATURE_CODE, sandbox);
  const feature = sandbox['__prsFeature'] as {
    prsExtensions: { canvasFeatures: Array<{ id: string; install: (surface: unknown) => () => void }>; extraDict: { ru: Record<string, string>; en: Record<string, string> } };
    installEntry: { id: string; install: (surface: unknown) => () => void };
    prsInstallCanvasText: unknown;
    PRS_CANVAS_TEXT_FEATURE: string;
  };
  const dispose = feature.installEntry.install(surface);

  return {
    pEl,
    slideEl,
    doc,
    shadowRoot,
    listeners,
    calls,
    notices,
    applyOpsCalls,
    state,
    stubs: sandbox,
    setSelection(sel: unknown) {
      sandbox['__prsSelection'] = sel;
    },
    setApplyHandler(handler) {
      applyHandler = handler;
    },
    fire(type: string, event: Partial<FakeEvent>): FakeEvent {
      const full: FakeEvent = {
        target: pEl,
        preventDefault() {
          full.defaultPrevented = true;
        },
        ...event,
      };
      for (const item of listeners.get(type) ?? []) item.handler(full);
      return full;
    },
    advance,
    dispose,
    setText(text: string) {
      pEl.textContent = text;
    },
    async settle(): Promise<void> {
      for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

/** A deferred result the test resolves with a successful host-like envelope. */
function makeDeferred(): { promise: Promise<Record<string, unknown>>; resolve: (value: Record<string, unknown>) => void } {
  let resolve!: (value: Record<string, unknown>) => void;
  const promise = new Promise<Record<string, unknown>>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** Applies a replaceRange op to the harness state and returns an ok envelope (like the host). */
function hostApply(h: Harness, ops: Array<Record<string, unknown>>): Record<string, unknown> {
  const op = ops[0] ?? {};
  const start = Number(op['start']);
  const end = Number(op['end']);
  const text = String(op['text'] ?? '');
  h.state.source = h.state.source.slice(0, start) + text + h.state.source.slice(end);
  h.state.hash = 'h' + (h.state.hash.length + 1);
  const editable = h.state.editables[0];
  if (editable && start === editable.contentRange.start && end === editable.contentRange.end) {
    editable.contentRange = { start, end: start + text.length };
    editable.sourceRange = { start: editable.sourceRange.start, end: editable.sourceRange.end + (text.length - (end - start)) };
  }
  return { ok: true, changed: true, source: h.state.source, hash: h.state.hash, elements: h.state.elements, editables: h.state.editables };
}

describe('canvas-text feature in a DOM-less VM (fake DOM + fake surface)', () => {
  it('registers exactly one canvas feature {id:"canvas-text", install}, adds ru/en extraDict keys, and exposes the structural constant', () => {
    const h = makeHarness();
    try {
      // Read the registration captured inside the VM via a fresh load (the harness already called install).
      const sandbox: Record<string, unknown> = {
        setTimeout: () => 0,
        clearTimeout: () => undefined,
        console: { log() {}, warn() {}, error() {} },
      };
      runInNewContext(FEATURE_CODE, sandbox);
      const feature = sandbox['__prsFeature'] as {
        prsExtensions: { canvasFeatures: Array<{ id: string; install: unknown }>; extraDict: { ru: Record<string, string>; en: Record<string, string> } };
        prsInstallCanvasText: unknown;
        PRS_CANVAS_TEXT_FEATURE: string;
      };
      expect(feature.PRS_CANVAS_TEXT_FEATURE).toBe('canvas-text');
      expect(feature.prsExtensions.canvasFeatures).toHaveLength(1);
      expect(feature.prsExtensions.canvasFeatures[0]!.id).toBe('canvas-text');
      expect(feature.prsExtensions.canvasFeatures[0]!.install).toBe(feature.prsInstallCanvasText);
      for (const key of ['textEditLabel', 'textSanitized', 'textEditAria', 'textEditUnavailable', 'textPasteDropped', 'listItemNew', 'listItemDelete', 'textEditBusy', 'textEditFailed', 'textEditConflict']) {
        expect(feature.prsExtensions.extraDict.ru[key], `ru.${key}`).toBeTruthy();
        expect(feature.prsExtensions.extraDict.en[key], `en.${key}`).toBeTruthy();
      }
      expect(feature.prsExtensions.extraDict.ru['textSanitized']).toContain('strong, em, code, a, br, sup, sub, kbd, mark');
      expect(feature.prsExtensions.extraDict.en['textSanitized']).toContain('strong, em, code, a, br, sup, sub, kbd, mark');
    } finally {
      h.dispose();
    }
  });

  it('install subscribes to dblclick/keydown/input/beforeinput/paste/drop/composition*/focusout/pointerdown (never click); disposer removes them', () => {
    const h = makeHarness();
    try {
      for (const type of ['dblclick', 'pointerdown', 'keydown', 'input', 'beforeinput', 'paste', 'drop', 'compositionstart', 'compositionupdate', 'compositionend', 'focusout']) {
        expect(h.listeners.get(type)?.length, `listener ${type}`).toBe(1);
      }
      expect(h.listeners.get('click')).toBeUndefined();
      h.dispose();
      for (const [type, list] of h.listeners) expect(list.length, `remaining ${type}`).toBe(0);
    } finally {
      h.dispose();
    }
  });

  it('dblclick → holdPreview + setEditing(true) + contenteditable/spellcheck/aria-label/prs-editing + focus; editing is built from the source inner', async () => {
    const h = makeHarness();
    try {
      expect(h.pEl.getAttribute('contenteditable')).toBeNull();
      const ev = h.fire('dblclick', { target: h.pEl });
      expect(ev.defaultPrevented).toBe(true);
      expect(h.state.editing).toBe(true);
      expect(h.calls.filter((c) => c.kind === 'holdPreview')).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'setEditing' && c.detail === true)).toHaveLength(1);
      // holdPreview is taken before setEditing(true).
      expect(h.calls.findIndex((c) => c.kind === 'holdPreview')).toBeLessThan(h.calls.findIndex((c) => c.kind === 'setEditing'));
      expect(h.pEl.getAttribute('contenteditable')).toBe('true');
      expect(h.pEl.getAttribute('spellcheck')).toBe('false');
      expect(h.pEl.getAttribute('aria-label')).toBe('textEditAria');
      expect(h.pEl.classList.contains('prs-editing')).toBe(true);
      expect(h.pEl.textContent).toBe('Hello');
      expect(h.doc.activeElement).toBe(h.pEl);
      expect(h.applyOpsCalls).toHaveLength(0);
      // A second dblclick inside the active editable does not start a second session and does not prevent native word selection.
      const ev2 = h.fire('dblclick', { target: h.pEl });
      expect(ev2.defaultPrevented).not.toBe(true);
      expect(h.calls.filter((c) => c.kind === 'holdPreview')).toHaveLength(1);
    } finally {
      h.dispose();
    }
  });

  it('input debounce 400 ms → one replaceRange over contentRange; blur flushes, claims the click, leaves editing, releases hold; only the inner text changes', async () => {
    const h = makeHarness();
    try {
      h.fire('dblclick', { target: h.pEl });
      h.setText('Hello world');
      h.fire('input', { target: h.pEl });
      h.advance(399);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(0); // still debouncing
      // Blur before the timer fires: immediate flush (timer cleared), no duplicate op.
      h.doc.activeElement = null;
      h.shadowRoot.activeElement = null;
      h.fire('focusout', { target: h.pEl, relatedTarget: null });
      h.advance(0);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.applyOpsCalls[0]!.ops).toEqual([{ op: 'replaceRange', start: P_CONTENT_START, end: P_CONTENT_END, text: 'Hello world' }]);
      expect(h.applyOpsCalls[0]!.opts).toEqual({ label: 'textEditLabel' });
      expect(h.state.source).toBe(FEATURE_SOURCE.replace('Hello', 'Hello world'));
      // Only contentRange changed: tags, data-id and trailing newline are intact.
      expect(h.state.source.slice(0, P_CONTENT_START)).toBe(FEATURE_SOURCE.slice(0, P_CONTENT_START));
      expect(h.state.source.slice(P_CONTENT_START + 'Hello world'.length)).toBe(FEATURE_SOURCE.slice(P_CONTENT_END));
      expect(h.state.editing).toBe(false);
      expect(h.pEl.getAttribute('contenteditable')).toBeNull();
      expect(h.pEl.getAttribute('aria-label')).toBeNull();
      expect(h.pEl.classList.contains('prs-editing')).toBe(false);
      expect(h.pEl.textContent).toBe('Hello world');
      // claimClick is called once for the pointer/blur exit, before setEditing(false) and release().
      const claimAt = h.calls.findIndex((c) => c.kind === 'claimClick');
      const offAt = h.calls.findIndex((c) => c.kind === 'setEditing' && c.detail === false);
      const releaseAt = h.calls.findIndex((c) => c.kind === 'release');
      expect(claimAt).toBeGreaterThan(-1);
      expect(offAt).toBeGreaterThan(claimAt);
      expect(releaseAt).toBeGreaterThan(offAt);
      expect(h.calls.filter((c) => c.kind === 'claimClick')).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(1);
      expect(h.notices).toEqual([]);
      // Timer cleared: firing it later must not write again.
      h.advance(1000);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(1);
    } finally {
      h.dispose();
    }
  });

  it('T7.4 m7: native historyUndo/historyRedo input flags the next flush with nativeHistory (undo/redo); a following plain edit clears it', async () => {
    const h = makeHarness();
    try {
      h.fire('dblclick', { target: h.pEl });
      // 1) Ordinary typing: the commit carries no nativeHistory flag.
      h.setText('Hello!');
      h.fire('input', { target: h.pEl, inputType: 'insertText' });
      h.advance(400);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.applyOpsCalls[0]!.opts).toEqual({ label: 'textEditLabel' });

      // 2) Native Ctrl+Z inside the contenteditable: beforeinput historyUndo is NOT
      //    prevented (the browser performs its native undo), the DOM returns to the
      //    previous text and the debounced flush marks the commit as a native undo.
      const beforeUndo = h.fire('beforeinput', { target: h.pEl, inputType: 'historyUndo' });
      expect(beforeUndo.defaultPrevented).not.toBe(true);
      h.setText('Hello');
      h.fire('input', { target: h.pEl }); // some engines omit inputType on the input event
      h.advance(400);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(2);
      // The saved slice is the typed 'Hello!' (start..start+6); the undo commit replaces it with 'Hello'.
      expect(h.applyOpsCalls[1]!.ops).toEqual([{ op: 'replaceRange', start: P_CONTENT_START, end: P_CONTENT_START + 6, text: 'Hello' }]);
      expect(h.applyOpsCalls[1]!.opts).toEqual({ label: 'textEditLabel', nativeHistory: 'undo' });

      // 3) Native redo (Ctrl+Shift+Z / Ctrl+Y): the input event itself carries historyRedo.
      const beforeRedo = h.fire('beforeinput', { target: h.pEl, inputType: 'historyRedo' });
      expect(beforeRedo.defaultPrevented).not.toBe(true);
      h.setText('Hello!');
      h.fire('input', { target: h.pEl, inputType: 'historyRedo' });
      h.advance(400);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(3);
      expect(h.applyOpsCalls[2]!.ops).toEqual([{ op: 'replaceRange', start: P_CONTENT_START, end: P_CONTENT_START + 5, text: 'Hello!' }]);
      expect(h.applyOpsCalls[2]!.opts).toEqual({ label: 'textEditLabel', nativeHistory: 'redo' });

      // 4) A native undo followed by ordinary typing before the debounce is a new edit,
      //    not an undo: the insertText input clears the pending nativeHistory flag.
      h.fire('beforeinput', { target: h.pEl, inputType: 'historyUndo' });
      h.setText('Hello!?');
      h.fire('input', { target: h.pEl, inputType: 'insertText' });
      h.advance(400);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(4);
      expect(h.applyOpsCalls[3]!.opts).toEqual({ label: 'textEditLabel' });
      expect(h.applyOpsCalls[3]!.ops[0]!['text']).toBe('Hello!?');
    } finally {
      h.dispose();
    }
  });

  it('typing again while a commit is in flight queues the latest DOM text only after the response — no parallel applyOps, no lost input', async () => {
    const h = makeHarness();
    const deferreds: Array<ReturnType<typeof makeDeferred>> = [];
    h.setApplyHandler((ops) => {
      const d = makeDeferred();
      deferreds.push(d);
      void ops;
      return d.promise;
    });
    try {
      h.fire('dblclick', { target: h.pEl });
      h.setText('A');
      h.fire('input', { target: h.pEl });
      h.advance(400);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.applyOpsCalls[0]!.ops[0]!['text']).toBe('A');
      // Type more and let the debounce fire while the first request is still pending.
      h.setText('AB');
      h.fire('input', { target: h.pEl });
      h.advance(400);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(1); // no second applyOps while pending
      expect(deferreds).toHaveLength(1);
      // First response arrives: the loop immediately sends the latest desired text with the updated contentRange.
      deferreds[0]!.resolve(hostApply(h, h.applyOpsCalls[0]!.ops));
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(2);
      expect(h.applyOpsCalls[1]!.ops).toEqual([{ op: 'replaceRange', start: P_CONTENT_START, end: P_CONTENT_START + 1, text: 'AB' }]);
      // Type while the second is in flight too.
      h.setText('ABC');
      h.fire('input', { target: h.pEl });
      h.advance(400);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(2);
      deferreds[1]!.resolve(hostApply(h, h.applyOpsCalls[1]!.ops));
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(3);
      expect(h.applyOpsCalls[2]!.ops).toEqual([{ op: 'replaceRange', start: P_CONTENT_START, end: P_CONTENT_START + 2, text: 'ABC' }]);
      deferreds[2]!.resolve(hostApply(h, h.applyOpsCalls[2]!.ops));
      await h.settle();
      expect(h.state.source).toBe(FEATURE_SOURCE.replace('Hello', 'ABC'));
      expect(h.state.editing).toBe(true); // still editing until blur/Escape
      // Blur now: nothing left to write, exit cleanly.
      h.doc.activeElement = null;
      h.shadowRoot.activeElement = null;
      h.fire('focusout', { target: h.pEl, relatedTarget: null });
      h.advance(0);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(3);
      expect(h.state.editing).toBe(false);
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'claimClick')).toHaveLength(1);
    } finally {
      h.dispose();
    }
  });

  it('E019: file unchanged, typed text and editing session stay, notice carries the first error with position; first Escape stays, second Escape rolls back the DOM and leaves without a click claim', async () => {
    const h = makeHarness();
    const e019 = {
      ok: false,
      error: {
        code: 'E019',
        message: 'патч отклонён валидацией; файл не изменён',
        details: { errors: [{ code: 'E213', message: 'обязательный слот «bullets» пуст', line: 8, column: 5 }] },
      },
    };
    h.setApplyHandler(() => Promise.resolve(e019 as unknown as Record<string, unknown>));
    try {
      h.fire('dblclick', { target: h.pEl });
      h.setText('Broken text');
      h.fire('input', { target: h.pEl });
      // First Escape → flush fails → stay editing with the typed text.
      const esc1 = h.fire('keydown', { key: 'Escape', target: h.pEl });
      expect(esc1.defaultPrevented).toBe(true);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.state.source).toBe(FEATURE_SOURCE); // file untouched
      expect(h.state.editing).toBe(true);
      expect(h.pEl.getAttribute('contenteditable')).toBe('true');
      expect(h.pEl.classList.contains('prs-editing')).toBe(true);
      expect(h.pEl.textContent).toBe('Broken text');
      expect(h.doc.activeElement).toBe(h.pEl);
      expect(h.calls.filter((c) => c.kind === 'setEditing' && c.detail === false)).toHaveLength(0);
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(0);
      const notice = h.notices.at(-1)!;
      expect(notice.kind).toBe('error');
      expect(notice.text).toContain('E019');
      expect(notice.text).toContain('E213: обязательный слот «bullets» пуст');
      expect(notice.text).toContain('8:5');
      // Second Escape → roll back to the last saved (initial) DOM, leave, release; no claimClick for Escape.
      const esc2 = h.fire('keydown', { key: 'Escape', target: h.pEl });
      expect(esc2.defaultPrevented).toBe(true);
      await h.settle();
      expect(h.state.editing).toBe(false);
      expect(h.pEl.getAttribute('contenteditable')).toBeNull();
      expect(h.pEl.classList.contains('prs-editing')).toBe(false);
      expect(h.pEl.textContent).toBe('Hello');
      expect(h.calls.filter((c) => c.kind === 'setEditing' && c.detail === false)).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'claimClick')).toHaveLength(0);
      expect(h.applyOpsCalls).toHaveLength(1); // no second write attempt on rollback
    } finally {
      h.dispose();
    }
  });

  it('blur after an E019 save does not leave the session; E403 rolls back, exits with the busy message and releases the hold', async () => {
    const h = makeHarness();
    let mode: 'e019' | 'e403' = 'e019';
    h.setApplyHandler(() =>
      Promise.resolve(
        (mode === 'e019'
          ? { ok: false, error: { code: 'E019', message: 'патч отклонён валидацией; файл не изменён', details: { errors: [{ code: 'E212', message: 'bad', line: 3, column: 2 }] } } }
          : { ok: false, error: { code: 'E403', message: 'агент работает' } }) as unknown as Record<string, unknown>,
      ),
    );
    try {
      h.fire('dblclick', { target: h.pEl });
      h.advance(0); // flush pending zero-delay timers before the blur sequence
      h.setText('Typed');
      h.fire('input', { target: h.pEl });
      h.doc.activeElement = null;
      h.shadowRoot.activeElement = null;
      h.fire('focusout', { target: h.pEl, relatedTarget: null });
      h.advance(0);
      await h.settle();
      // E019 on blur: error stays visible, editing is NOT left silently.
      expect(h.state.editing).toBe(true);
      expect(h.pEl.getAttribute('contenteditable')).toBe('true');
      expect(h.pEl.textContent).toBe('Typed');
      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(0);
      // Come back to the element and try again; now the host answers E403 (busy).
      h.pEl.focus();
      mode = 'e403';
      h.setText('Typed again');
      h.fire('input', { target: h.pEl });
      h.doc.activeElement = null;
      h.shadowRoot.activeElement = null;
      h.fire('focusout', { target: h.pEl, relatedTarget: null });
      h.advance(0);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(2);
      expect(h.state.editing).toBe(false);
      expect(h.pEl.getAttribute('contenteditable')).toBeNull();
      expect(h.pEl.textContent).toBe('Hello'); // rolled back to the last saved DOM
      expect(h.calls.filter((c) => c.kind === 'setEditing' && c.detail === false)).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'claimClick')).toHaveLength(1);
      expect(h.notices.at(-1)).toEqual({ kind: 'error', text: 'textEditBusy' });
      expect(h.state.source).toBe(FEATURE_SOURCE);
    } finally {
      h.dispose();
    }
  });

  it('E409 conflict leaves editing without an own notice (workbench shows the banner), rolls the DOM back and releases', async () => {
    const h = makeHarness();
    h.setApplyHandler(() =>
      Promise.resolve({
        ok: false,
        error: { code: 'E409', message: 'исходник изменён вне этого редактора; перечитайте слайд', details: { expected: 'a', actual: 'b' } },
      } as unknown as Record<string, unknown>),
    );
    try {
      h.fire('dblclick', { target: h.pEl });
      h.advance(0);
      h.setText('Conflict');
      h.fire('input', { target: h.pEl });
      h.doc.activeElement = null;
      h.shadowRoot.activeElement = null;
      h.fire('focusout', { target: h.pEl, relatedTarget: null });
      h.advance(0);
      await h.settle();
      expect(h.state.editing).toBe(false);
      expect(h.pEl.textContent).toBe('Hello');
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'claimClick')).toHaveLength(1);
      expect(h.notices.filter((n) => n.kind === 'error')).toHaveLength(0);
      expect(h.state.source).toBe(FEATURE_SOURCE);
    } finally {
      h.dispose();
    }
  });

  it('busy/readOnly/pending dblclick is ignored; a busy/readOnly transition during editing (disposer) rolls back, exits, releases and shows the busy message', async () => {
    const h = makeHarness();
    try {
      h.state.busy = true;
      h.fire('dblclick', { target: h.pEl });
      expect(h.state.editing).toBe(false);
      expect(h.pEl.getAttribute('contenteditable')).toBeNull();
      expect(h.calls).toEqual([]);
      h.state.busy = false;
      h.state.readOnly = true;
      h.fire('dblclick', { target: h.pEl });
      expect(h.state.editing).toBe(false);
      h.state.readOnly = false;
      h.state.pending = true;
      h.fire('dblclick', { target: h.pEl });
      expect(h.state.editing).toBe(false);
      h.state.pending = false;

      // Start editing, type, then T4.1 re-installs features because busy became true.
      h.fire('dblclick', { target: h.pEl });
      h.setText('Unsaved busy text');
      h.fire('input', { target: h.pEl });
      h.state.busy = true;
      h.dispose();
      expect(h.state.editing).toBe(false);
      expect(h.pEl.getAttribute('contenteditable')).toBeNull();
      expect(h.pEl.textContent).toBe('Hello');
      expect(h.calls.filter((c) => c.kind === 'setEditing' && c.detail === false)).toHaveLength(1);
      expect(h.calls.filter((c) => c.kind === 'release')).toHaveLength(1);
      expect(h.notices.at(-1)).toEqual({ kind: 'error', text: 'textEditBusy' });
      expect(h.applyOpsCalls).toHaveLength(0); // the debounce was cancelled, nothing written
      h.advance(1000);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(0);
      for (const [, list] of h.listeners) expect(list).toHaveLength(0);
    } finally {
      h.dispose();
    }
  });

  it('dblclick on a link/button is ignored; a dblclick on a non-editable [data-id] element shows the unavailable notice and enters nothing', () => {
    const h = makeHarness();
    try {
      // Fake link inside the paragraph.
      const linkEl = { nodeType: 1, localName: 'a', tagName: 'A', parentElement: h.pEl, getAttribute: (name: string) => (name === 'href' ? '#x' : null) } as unknown as FakeEl;
      h.pEl.children.push(linkEl as unknown as FakeEl);
      h.fire('dblclick', { target: linkEl });
      expect(h.state.editing).toBe(false);
      expect(h.calls).toEqual([]);
      h.pEl.children.pop();

      // Non-editable element with data-id (e.g. an image/code block): notice, no edit.
      const imgEl = { nodeType: 1, localName: 'pre', tagName: 'PRE', parentElement: h.slideEl, getAttribute: (name: string) => (name === 'data-id' ? 'code-1' : null) } as unknown as FakeEl;
      h.slideEl.children.push(imgEl);
      h.fire('dblclick', { target: imgEl });
      expect(h.state.editing).toBe(false);
      // Cannot edit on the canvas → the source editor is opened on the element instead.
      expect(h.calls).toEqual([{ kind: 'focusSource', detail: 'code-1' }]);
      expect(h.notices.at(-1)).toEqual({ kind: 'info', text: 'textEditUnavailable' });

      // Double-click on empty canvas space stays quiet.
      const before = h.notices.length;
      h.fire('dblclick', { target: h.slideEl });
      expect(h.state.editing).toBe(false);
      expect(h.notices.length).toBe(before);
    } finally {
      h.dispose();
    }
  });
});
