/**
 * T4.2 `test:edit-golden` — golden "before → operation → after" for canvas
 * text, applied through the REAL core/host (`prs_slide_patch` on temp copies
 * of fixtures; `fixtures/**` is never modified):
 *
 *   - `p` text replacement: only the contentRange changes; data-id/class/
 *     neighbours byte-for-byte; `inverse` restores the source; formulas `$…$`
 *     and `$$…$$` stay literal in the source and still render (KaTeX in html);
 *   - `h2` text replacement;
 *   - `li` split in the middle and at the end (single `replaceRange`, new
 *     unique `li-N`, original id/indent/container kept) and removal of the
 *     empty new `li` (`removeElement`) → source returns to `before`;
 *   - compact one-line lists: split inserts a readable newline; removing the
 *     new li uses the exact `replaceRange` fallback; `removeElement` raises
 *     E017 there without touching the file; split→remove returns `before`
 *     byte-for-byte;
 *   - unclosed `li`: split adds a closing tag, the rest of the source is kept;
 *   - `td`/`th`: table cells without ids are addressed by
 *     `tableId/rowIndex/cellIndex`; thead is row 0, tbody rows follow; a table
 *     without `<tbody>` in the source (browser/parser-implied tbody in
 *     `domPath`) is edited without inserting `<tbody>` into the file;
 *   - nested `p` / `blockquote` without `data-id` are mapped by `domPath`;
 *   - real fixture `hash-tables-lru`: all six table slides map every cell by
 *     tableId/rowIndex/cellIndex without ambiguity; a real cell is edited via
 *     the real host and re-rendered;
 *   - invalid text → E019 (file untouched, first error with position),
 *     stale baseHash → E409, busy → E403: no write, no `*.tmp`.
 *
 * The operation builders are the very helpers from `src/client/canvas-text/`
 * used by the feature (`prsCtBuildListSplitOp`, `prsCtBuildListItemRemoveOp`,
 * `prsCtNextListItemId`, `prsCanvasTextResolveEditable`).
 */
import { cpSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { applyPatches } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { REPO_ROOT, errorOf, makeTempRoot, payloadOf, readBytes, readText, runUi, tmpFiles, writeMiniDeck } from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const CT_DIR = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'canvas-text');
const PURE_CODE = [
  readText(join(CT_DIR, 'list-ops.js')),
  readText(join(CT_DIR, 'dom-map.js')),
  'globalThis.__prsPure = { prsCtNextListItemId, prsCtBuildListSplitOp, prsCtBuildListItemRemoveOp, prsCtListItemOwnLine, prsCtEffectiveContentRange, prsCanvasTextResolveEditable };',
].join('\n');

interface PureApi {
  prsCtNextListItemId(source: string, extra?: string[]): string;
  prsCtBuildListSplitOp(source: string, record: EditableView, left: string, right: string, id: string): { op: Op; text: string; indent: string };
  prsCtBuildListItemRemoveOp(source: string, record: EditableView): { op: Op; start: number; end: number; ownLine: boolean };
  prsCtListItemOwnLine(source: string, record: EditableView): boolean;
  prsCtEffectiveContentRange(source: string, record: EditableView): Range;
  prsCanvasTextResolveEditable(editables: EditableView[], descriptor: CellDescriptor): EditableView | null;
}
interface Op {
  op: string;
  start?: number;
  end?: number;
  text?: string;
  elementId?: string;
}
interface CellDescriptor {
  kind: 'cell';
  tag: string;
  tableId: string;
  rowIndex: number;
  cellIndex: number;
}
interface Range {
  start: number;
  end: number;
}
interface EditableView {
  tag: string;
  id?: string;
  domPath: Array<{ tag: string; index: number }>;
  sourceRange: Range;
  contentRange: Range;
  listId?: string;
  listTag?: string;
  listSlot?: string;
  itemIndex?: number;
  tableId?: string;
  rowIndex?: number;
  cellIndex?: number;
}

function loadPure(): PureApi {
  const sandbox: Record<string, unknown> = {};
  runInNewContext(PURE_CODE, sandbox);
  return sandbox['__prsPure'] as unknown as PureApi;
}
const pure = loadPure();

/** Replaces one exact range (single replaceRange patch arithmetic). */
function replaceAt(source: string, range: Range, text: string): string {
  return source.slice(0, range.start) + text + source.slice(range.end);
}

/* -------------------------------------------------------------------------- */
/* Fixtures (temp copies only)                                                 */
/* -------------------------------------------------------------------------- */

const FREE_SLIDE = [
  '---',
  'id: free-text',
  'layout: free',
  'title: Free text',
  '---',
  '<h2 data-id="title">Заголовок</h2>',
  '<p data-id="lead" class="lead">Старый текст и формула $E = mc^2$.</p>',
  '<p data-id="display">$$T(n) = 2T(n/2) + O(n)$$</p>',
  '<p data-id="tail">Соседний абзац</p>',
  '<div data-id="card">',
  '  <p>Вложенный абзац</p>',
  '  <blockquote>Цитата внутри</blockquote>',
  '</div>',
  '',
].join('\n');

const BULLETS_SLIDE = [
  '---',
  'id: bullets-edit',
  'layout: bullets',
  'title: Bullets edit',
  '---',
  '<h2 data-slot="title" data-id="title">Bullets edit</h2>',
  '<ul data-slot="bullets" data-id="bullets">',
  '  <li data-id="b1">Первый <strong>жирный</strong> пункт</li>',
  '  <li data-id="b2">Второй пункт со ссылкой <a href="#frag">ссылка</a></li>',
  '  <li data-id="b3">Третий пункт $O(1)$</li>',
  '</ul>',
  '',
].join('\n');

const TABLE_SLIDE = [
  '---',
  'id: table-edit',
  'layout: table',
  'title: Table edit',
  '---',
  '<h2 data-slot="title" data-id="title">Table edit</h2>',
  '<table data-slot="table" data-id="table">',
  '  <thead>',
  '    <tr><th>Колонка A</th><th>Колонка B</th><th>Колонка C</th></tr>',
  '  </thead>',
  '  <tbody>',
  '    <tr><td>Ячейка 1</td><td>Ячейка 2</td><td>Ячейка 3</td></tr>',
  '    <tr><td>Ячейка 4</td><td>Ячейка 5</td><td><code>get</code>, ключ</td></tr>',
  '  </tbody>',
  '</table>',
  '',
].join('\n');

const TABLE_NO_TBODY_SLIDE = [
  '---',
  'id: table-no-tbody',
  'layout: table',
  'title: Table no tbody',
  '---',
  '<h2 data-slot="title" data-id="title">Table no tbody</h2>',
  '<table data-slot="table" data-id="table">',
  '  <thead>',
  '    <tr><th>H1</th><th>H2</th></tr>',
  '  </thead>',
  '  <tr><td>alpha</td><td>beta</td></tr>',
  '  <tr><td>gamma</td><td>delta</td></tr>',
  '</table>',
  '',
].join('\n');

const COMPACT_SLIDE = [
  '---',
  'id: compact-list',
  'layout: free',
  'title: Compact list',
  '---',
  '<h2 data-id="title">Compact</h2>',
  '<ul data-id="list-1"><li data-id="a">One</li><li data-id="b">Two</li></ul>',
  '',
].join('\n');

const UNCLOSED_SLIDE = [
  '---',
  'id: unclosed-list',
  'layout: free',
  'title: Unclosed list',
  '---',
  '<h2 data-id="title">Unclosed</h2>',
  '<ul data-id="list-1">',
  '  <li data-id="a">One',
  '  <li data-id="b">Two',
  '</ul>',
  '',
].join('\n');

/** T4.6 misc: unclosed <p>/<h3> followed by a newline and the next element (host contentRange includes the "\n"). */
const UNCLOSED_BLOCKS_SLIDE = [
  '---',
  'id: unclosed-blocks',
  'layout: free',
  'title: Unclosed blocks',
  '---',
  '<h2 data-id="title">Unclosed blocks</h2>',
  '<p data-id="p-unclosed">Первый абзац',
  '<p data-id="p-next">Второй абзац</p>',
  '<h3 data-id="h-unclosed">Заголовок без закрытия',
  '<h3 data-id="h-next">Следующий заголовок</h3>',
  '',
].join('\n');

const NESTED_SLIDE = [
  '---',
  'id: nested-list',
  'layout: free',
  'title: Nested list',
  '---',
  '<h2 data-id="title">Nested</h2>',
  '<ul data-id="outer">',
  '  <li data-id="a">Top <ul>',
  '    <li data-id="n1">Inner one</li>',
  '    <li data-id="n2">Inner two</li>',
  '  </ul> tail</li>',
  '  <li data-id="b">Second</li>',
  '</ul>',
  '',
].join('\n');

const SLIDES: ReadonlyArray<{ file: string; source: string }> = [
  { file: '01-free.html', source: FREE_SLIDE },
  { file: '02-bullets.html', source: BULLETS_SLIDE },
  { file: '03-table.html', source: TABLE_SLIDE },
  { file: '04-table-no-tbody.html', source: TABLE_NO_TBODY_SLIDE },
  { file: '05-compact.html', source: COMPACT_SLIDE },
  { file: '06-unclosed.html', source: UNCLOSED_SLIDE },
  { file: '07-nested.html', source: NESTED_SLIDE },
  { file: '08-unclosed-blocks.html', source: UNCLOSED_BLOCKS_SLIDE },
];

const REAL_TABLE_SLIDES = ['table', 'load-factor-n-m', 'table-2', 'load-factor', 'o-1-2', 'lru-5'] as const;

let root = '';
let service: DeckService;
let templateDeck = '';

/** Fresh copy of the mini deck under a new deck id (each mutating test owns its copy). */
function fresh(deckId: string): string {
  const dest = join(root, deckId);
  cpSync(templateDeck, dest, { recursive: true });
  return deckId;
}

/** Fresh copy of the real fixture deck (read-only fixture → writable temp copy). */
function freshReal(deckId: string): string {
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru'), join(root, deckId), { recursive: true });
  return deckId;
}

interface PreviewPayload {
  source: string;
  hash: string;
  file: string;
  html: string;
  elements: Array<{ id: string; tag: string }>;
  editables: EditableView[];
  [key: string]: unknown;
}

async function preview(deckId: string, slideId: string): Promise<PreviewPayload> {
  const env = await runUi(service, 'prs_slide_preview', { deckId, slideId });
  return payloadOf(env) as unknown as PreviewPayload;
}

interface PatchPayload extends PreviewPayload {
  changed: boolean;
  inverse: Array<{ start: number; end: number; text: string }>;
  patches: unknown[];
}

async function patch(deckId: string, slideId: string, ops: Op[], baseHash: string, sessionId = 's1'): Promise<PatchPayload> {
  const env = await runUi(service, 'prs_slide_patch', { deckId, slideId, ops, baseHash }, sessionId);
  return payloadOf(env) as unknown as PatchPayload;
}

function slidePath(deckId: string, file: string): string {
  return join(root, deckId, file);
}

function findById(editables: EditableView[], id: string): EditableView {
  const found = editables.filter((e) => e.id === id);
  expect(found, `editable with data-id="${id}"`).toHaveLength(1);
  return found[0]!;
}

function findCell(editables: EditableView[], tag: string, rowIndex: number, cellIndex: number): EditableView {
  const found = editables.filter((e) => e.tag === tag && e.tableId === 'table' && e.rowIndex === rowIndex && e.cellIndex === cellIndex);
  expect(found, `${tag} row=${rowIndex} cell=${cellIndex}`).toHaveLength(1);
  return found[0]!;
}

function inner(source: string, e: EditableView): string {
  return source.slice(e.contentRange.start, e.contentRange.end);
}

beforeAll(() => {
  root = makeTempRoot('prs-canvas-text-');
  service = new DeckService({ decksRoot: root });
  templateDeck = writeMiniDeck(root, 'golden-template', SLIDES);
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

/* -------------------------------------------------------------------------- */
/* p / h2 / formulas                                                           */
/* -------------------------------------------------------------------------- */

describe('canvas-text golden: paragraphs, headings and formulas', () => {
  it('p (data-id + class): replaceRange over contentRange changes only the inner text; attributes/neighbours intact; inverse restores; fresh contentRange for the next edit', async () => {
    const deckId = fresh('p-edit');
    const env = await preview(deckId, 'free-text');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    expect(before).toBe(env.source);
    const lead = findById(env.editables, 'lead');
    expect(lead.tag).toBe('p');
    expect(lead.domPath).toEqual([{ tag: 'p', index: 0 }]);
    const oldInner = inner(env.source, lead);
    expect(oldInner).toBe('Старый текст и формула $E = mc^2$.');
    const newInner = 'Новый текст и формула $E = mc^2$.';
    const op: Op = { op: 'replaceRange', start: lead.contentRange.start, end: lead.contentRange.end, text: newInner };
    const res = await patch(deckId, 'free-text', [op], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    expect(after).toBe(replaceAt(before, lead.contentRange, newInner));
    // Byte-exact outside the contentRange: opening tag with data-id/class, closing tag, siblings.
    expect(after.slice(0, lead.contentRange.start)).toBe(before.slice(0, lead.contentRange.start));
    expect(after.slice(lead.contentRange.start + newInner.length)).toBe(before.slice(lead.contentRange.end));
    expect(after).toContain('<p data-id="lead" class="lead">Новый текст и формула $E = mc^2$.</p>');
    expect(after).toContain('<p data-id="tail">Соседний абзац</p>');
    expect(after.startsWith('---\nid: free-text\nlayout: free\ntitle: Free text\n---\n<h2 data-id="title">Заголовок</h2>\n')).toBe(true);
    // Formula stays literal in the source and still renders (KaTeX) in the preview.
    expect(after).toContain('$E = mc^2$');
    expect(after).not.toContain('katex');
    expect(res.html).toContain('katex');
    expect(res.html).toContain('Новый текст');
    expect(res.source).toBe(after);
    expect(res.hash).not.toBe(env.hash);
    expect(applyPatches(after, res.inverse)).toBe(before);
    // Fresh editables/contentRange from the response; a second edit only touches the new inner text.
    const lead2 = findById(res.editables, 'lead');
    expect(lead2.contentRange).toEqual({ start: lead.contentRange.start, end: lead.contentRange.start + newInner.length });
    expect(inner(res.source, lead2)).toBe(newInner);
    const second = 'Новый текст и формула $E = mc^2$. Ещё.';
    const res2 = await patch(deckId, 'free-text', [{ op: 'replaceRange', start: lead2.contentRange.start, end: lead2.contentRange.end, text: second }], res.hash);
    expect(res2.changed).toBe(true);
    const after2 = readText(file);
    expect(after2).toBe(replaceAt(after, lead2.contentRange, second));
    expect(applyPatches(after2, res2.inverse)).toBe(after);
  });

  it('h2: replaceRange changes only the heading text; title front matter and neighbours untouched; inverse restores', async () => {
    const deckId = fresh('h2-edit');
    const env = await preview(deckId, 'free-text');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    const title = findById(env.editables, 'title');
    expect(title.tag).toBe('h2');
    const oldInner = inner(env.source, title);
    expect(oldInner).toBe('Заголовок');
    const newInner = 'Заголовок — правка в канве';
    const res = await patch(deckId, 'free-text', [{ op: 'replaceRange', start: title.contentRange.start, end: title.contentRange.end, text: newInner }], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    expect(after).toBe(before.replace('>Заголовок</h2>', `>${newInner}</h2>`));
    expect(after.slice(0, title.contentRange.start)).toBe(before.slice(0, title.contentRange.start));
    expect(after.slice(title.contentRange.start + newInner.length)).toBe(before.slice(title.contentRange.end));
    expect(after).toContain('<h2 data-id="title">Заголовок — правка в канве</h2>');
    expect(after).toContain('title: Free text\n'); // front matter title is not the heading
    expect(applyPatches(after, res.inverse)).toBe(before);
    expect(res.html).toContain('Заголовок — правка в канве');
  });

  it('display formula $$…$$ in a paragraph: appending text keeps the formula literal in the source and rendered in the preview; inverse restores', async () => {
    const deckId = fresh('formula-edit');
    const env = await preview(deckId, 'free-text');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    const display = findById(env.editables, 'display');
    expect(inner(env.source, display)).toBe('$$T(n) = 2T(n/2) + O(n)$$');
    expect(env.html).toContain('katex');
    const newInner = '$$T(n) = 2T(n/2) + O(n)$$ (проверено)';
    const res = await patch(deckId, 'free-text', [{ op: 'replaceRange', start: display.contentRange.start, end: display.contentRange.end, text: newInner }], env.hash);
    const after = readText(file);
    // NB: String.replace would interpret "$$" in the replacement string; compare via splice arithmetic instead.
    expect(after).toBe(replaceAt(before, display.contentRange, newInner));
    expect(after).toContain('$$T(n) = 2T(n/2) + O(n)$$ (проверено)');
    expect(after).not.toContain('katex');
    expect(res.html).toContain('katex');
    expect(res.html).toContain('проверено');
    expect(applyPatches(after, res.inverse)).toBe(before);
  });

  it('T4.6 misc: unclosed <p>/<h3> with a newline before the next element — the effective range excludes the separator; the commit re-appends it and changes only the text', async () => {
    const deckId = fresh('blocks-unclosed');
    const env = await preview(deckId, 'unclosed-blocks');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    expect(before).toBe(env.source);
    const p = findById(env.editables, 'p-unclosed');
    const h = findById(env.editables, 'h-unclosed');
    // Host contentRange of an element with an omitted end tag includes the trailing "\n" separator.
    expect(inner(env.source, p)).toBe('Первый абзац\n');
    expect(inner(env.source, h)).toBe('Заголовок без закрытия\n');
    const effP = pure.prsCtEffectiveContentRange(env.source, p);
    expect(effP).toEqual({ start: p.contentRange.start, end: p.contentRange.start + 'Первый абзац'.length });
    expect(inner(env.source, { ...p, contentRange: effP })).toBe('Первый абзац');
    const effH = pure.prsCtEffectiveContentRange(env.source, h);
    expect(inner(env.source, { ...h, contentRange: effH })).toBe('Заголовок без закрытия');

    // Commit the paragraph over the effective range: the "\n" before <p data-id="p-next"> stays byte-for-byte.
    const pNew = 'Первый абзац!';
    const resP = await patch(deckId, 'unclosed-blocks', [{ op: 'replaceRange', start: effP.start, end: effP.end, text: pNew }], env.hash);
    expect(resP.changed).toBe(true);
    let after = readText(file);
    expect(after).toBe(replaceAt(before, effP, pNew));
    expect(after).toContain('<p data-id="p-unclosed">Первый абзац!\n<p data-id="p-next">Второй абзац</p>');
    expect(applyPatches(after, resP.inverse)).toBe(before);

    // Then the unclosed heading (fresh map/ranges after the first edit).
    const env2 = await preview(deckId, 'unclosed-blocks');
    const h2 = findById(env2.editables, 'h-unclosed');
    const effH2 = pure.prsCtEffectiveContentRange(env2.source, h2);
    const hNew = 'Заголовок без закрытия!';
    const resH = await patch(deckId, 'unclosed-blocks', [{ op: 'replaceRange', start: effH2.start, end: effH2.end, text: hNew }], env2.hash);
    expect(resH.changed).toBe(true);
    after = readText(file);
    expect(after).toBe(replaceAt(env2.source, effH2, hNew));
    expect(after).toContain('<h3 data-id="h-unclosed">Заголовок без закрытия!\n<h3 data-id="h-next">Следующий заголовок</h3>');
    expect(applyPatches(after, resH.inverse)).toBe(env2.source);
  });
});

/* -------------------------------------------------------------------------- */
/* Lists                                                                       */
/* -------------------------------------------------------------------------- */

describe('canvas-text golden: list split / empty-li removal', () => {
  it('li split in the middle: one replaceRange, new unique li-1 after the current li with the same indent, original id kept, container/siblings untouched; inverse; then edit the new li via the fresh contentRange', async () => {
    const deckId = fresh('li-split-middle');
    const env = await preview(deckId, 'bullets-edit');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    expect(before).toBe(env.source);
    const b1 = findById(env.editables, 'b1');
    expect(b1.tag).toBe('li');
    expect(b1.listId).toBe('bullets');
    expect(b1.listTag).toBe('ul');
    expect(b1.listSlot).toBe('bullets');
    expect(b1.itemIndex).toBe(0);
    expect(inner(env.source, b1)).toBe('Первый <strong>жирный</strong> пункт');
    const leftHtml = 'Первый <strong>жирный</strong>';
    const rightHtml = ' пункт';
    const extraIds = [...env.elements.map((e) => e.id), ...env.editables.map((e) => e.id).filter((id): id is string => typeof id === 'string')];
    const newId = pure.prsCtNextListItemId(env.source, extraIds);
    expect(newId).toBe('li-1');
    const built = pure.prsCtBuildListSplitOp(env.source, b1, leftHtml, rightHtml, newId);
    expect(built.op).toEqual({
      op: 'replaceRange',
      start: b1.sourceRange.start,
      end: b1.sourceRange.end,
      text: '<li data-id="b1">Первый <strong>жирный</strong></li>\n  <li data-id="li-1"> пункт</li>',
    });
    const res = await patch(deckId, 'bullets-edit', [built.op], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    const oldLi = '<li data-id="b1">Первый <strong>жирный</strong> пункт</li>';
    const newLis = '<li data-id="b1">Первый <strong>жирный</strong></li>\n  <li data-id="li-1"> пункт</li>';
    expect(after).toBe(before.replace(oldLi, newLis));
    // Only the b1 range changed; ul wrapper and other items are byte-for-byte.
    expect(after.slice(0, b1.sourceRange.start)).toBe(before.slice(0, b1.sourceRange.start));
    expect(after.slice(after.indexOf('  <li data-id="b2">'))).toBe(before.slice(before.indexOf('  <li data-id="b2">')));
    expect(after).toContain('<ul data-slot="bullets" data-id="bullets">');
    expect(after.match(/data-id="b1"/g)).toHaveLength(1);
    expect(after.match(/data-id="li-1"/g)).toHaveLength(1);
    expect(applyPatches(after, res.inverse)).toBe(before);
    // Next free id after the split never reuses li-1.
    expect(pure.prsCtNextListItemId(after)).toBe('li-2');
    // Fresh editables: the new li is addressable; its contentRange points at the right text.
    const b1After = findById(res.editables, 'b1');
    const newLi = findById(res.editables, 'li-1');
    expect(inner(res.source, b1After)).toBe(leftHtml);
    expect(inner(res.source, newLi)).toBe(rightHtml);
    expect(newLi.listId).toBe('bullets');
    expect(newLi.itemIndex).toBe(1);
    expect(newLi.sourceRange.start).toBe(b1After.sourceRange.end + 1 + 2); // "\n  " before the new li
    // Second edit on the new li uses the fresh contentRange (shifted by the inserted text).
    const appended = ' добавленный пункт';
    const res2 = await patch(deckId, 'bullets-edit', [{ op: 'replaceRange', start: newLi.contentRange.start, end: newLi.contentRange.end, text: appended }], res.hash);
    const after2 = readText(file);
    expect(after2).toBe(after.replace('<li data-id="li-1"> пункт</li>', `<li data-id="li-1">${appended}</li>`));
    expect(res2.html).toContain('добавленный пункт');
    expect(applyPatches(after2, res2.inverse)).toBe(after);
    expect(findById(res2.editables, 'li-1').itemIndex).toBe(1);
  });

  it('li split at the end → empty new li (one replaceRange); Enter on that empty li removes it via removeElement and the file returns to `before` byte-for-byte; inverse of the removal restores the split state', async () => {
    const deckId = fresh('li-split-end-remove');
    const env = await preview(deckId, 'bullets-edit');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    const b3 = findById(env.editables, 'b3');
    expect(b3.itemIndex).toBe(2);
    const oldInner = inner(env.source, b3);
    expect(oldInner).toBe('Третий пункт $O(1)$');
    const newId = pure.prsCtNextListItemId(env.source, [...env.elements.map((e) => e.id), ...env.editables.map((e) => e.id).filter((id): id is string => typeof id === 'string')]);
    const built = pure.prsCtBuildListSplitOp(env.source, b3, oldInner, '', newId);
    expect(built.text).toBe(`<li data-id="b3">${oldInner}</li>\n  <li data-id="li-1"></li>`);
    const splitRes = await patch(deckId, 'bullets-edit', [built.op], env.hash);
    expect(splitRes.changed).toBe(true);
    const afterSplit = readText(file);
    expect(afterSplit).toBe(before.replace(`<li data-id="b3">${oldInner}</li>`, `<li data-id="b3">${oldInner}</li>\n  <li data-id="li-1"></li>`));
    expect(splitRes.html).toContain('Третий пункт');
    // Empty new li is a valid, addressable editable with an empty contentRange.
    const newLi = findById(splitRes.editables, 'li-1');
    expect(newLi.tag).toBe('li');
    expect(newLi.itemIndex).toBe(3);
    expect(newLi.contentRange.start).toBe(newLi.contentRange.end);
    expect(inner(splitRes.source, newLi)).toBe('');
    expect(pure.prsCtListItemOwnLine(afterSplit, newLi)).toBe(true);
    // Second Enter on the empty li: removeElement (block op).
    const removeRes = await patch(deckId, 'bullets-edit', [{ op: 'removeElement', elementId: 'li-1' }], splitRes.hash);
    expect(removeRes.changed).toBe(true);
    const afterRemove = readText(file);
    expect(afterRemove).toBe(before);
    expect(afterRemove.match(/data-id="li-1"/g)).toBeNull();
    expect(removeRes.editables.map((e) => e.id)).toEqual(['title', 'b1', 'b2', 'b3']);
    expect(applyPatches(afterRemove, removeRes.inverse)).toBe(afterSplit);
    expect(removeRes.html).toContain('Третий пункт');
    // The original ids are untouched and still addressable after removal.
    expect(findById(removeRes.editables, 'b3').itemIndex).toBe(2);
  });

  it('compact one-line list: split inserts a newline + li-1; removeElement → E017 (file intact), replaceRange fallback removes exactly the new li and returns `before`; a middle split in the compact list is valid and invertible', async () => {
    const deckId = fresh('li-compact');
    const env = await preview(deckId, 'compact-list');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    expect(before).toBe(env.source);
    const a = findById(env.editables, 'a');
    expect(a.listId).toBe('list-1');
    expect(a.itemIndex).toBe(0);
    // Split "a" at the end: right side is empty → empty new li.
    const newId = pure.prsCtNextListItemId(env.source, [...env.elements.map((e) => e.id), ...env.editables.map((e) => e.id).filter((id): id is string => typeof id === 'string')]);
    expect(newId).toBe('li-1');
    const built = pure.prsCtBuildListSplitOp(env.source, a, 'One', '', newId);
    expect(built.op).toEqual({ op: 'replaceRange', start: a.sourceRange.start, end: a.sourceRange.end, text: '<li data-id="a">One</li>\n<li data-id="li-1"></li>' });
    const splitRes = await patch(deckId, 'compact-list', [built.op], env.hash);
    expect(splitRes.changed).toBe(true);
    const afterSplit = readText(file);
    expect(afterSplit).toBe(replaceAt(before, a.sourceRange, '<li data-id="a">One</li>\n<li data-id="li-1"></li>'));
    expect(afterSplit).toBe(before.replace('<li data-id="a">One</li>', '<li data-id="a">One</li>\n<li data-id="li-1"></li>'));
    expect(splitRes.html).toContain('Compact');
    const newLi = findById(splitRes.editables, 'li-1');
    expect(pure.prsCtListItemOwnLine(afterSplit, newLi)).toBe(false);
    // removeElement refuses compact HTML with E017 and leaves the file untouched.
    const refused = await runUi(service, 'prs_slide_patch', { deckId, slideId: 'compact-list', ops: [{ op: 'removeElement', elementId: 'li-1' }], baseHash: splitRes.hash });
    const err = errorOf(refused);
    expect(err.code).toBe('E017');
    expect(readBytes(file).equals(Buffer.from(afterSplit, 'utf8'))).toBe(true);
    // Fallback: exact replaceRange over the new li's line (newline included) → the original one-line list.
    const builtRemove = pure.prsCtBuildListItemRemoveOp(afterSplit, newLi);
    expect(builtRemove.ownLine).toBe(false);
    expect(builtRemove.op).toEqual({ op: 'replaceRange', start: afterSplit.indexOf('\n<li data-id="li-1">'), end: afterSplit.indexOf('</li>', afterSplit.indexOf('<li data-id="li-1">')) + '</li>'.length, text: '' });
    const removeRes = await patch(deckId, 'compact-list', [builtRemove.op], splitRes.hash);
    expect(removeRes.changed).toBe(true);
    const afterRemove = readText(file);
    expect(afterRemove).toBe(before); // split + fallback remove == original, byte-for-byte
    expect(applyPatches(afterRemove, removeRes.inverse)).toBe(afterSplit);

    // A split in the middle of a compact item is valid too: "<li a>On</li>\n<li li-1>e</li><li b>Two</li>".
    const a2 = findById(removeRes.editables, 'a');
    const mid = pure.prsCtBuildListSplitOp(afterRemove, a2, 'On', 'e', 'li-1');
    const midRes = await patch(deckId, 'compact-list', [mid.op], removeRes.hash);
    const afterMid = readText(file);
    expect(afterMid).toBe(afterRemove.replace('<li data-id="a">One</li>', '<li data-id="a">On</li>\n<li data-id="li-1">e</li>'));
    expect(afterMid).toContain('<ul data-id="list-1"><li data-id="a">On</li>\n<li data-id="li-1">e</li><li data-id="b">Two</li></ul>');
    expect(afterMid).toContain('<li data-id="b">Two</li></ul>');
    expect(applyPatches(afterMid, midRes.inverse)).toBe(afterRemove);
  });

  it('unclosed <li>: the split adds a closing tag for the current li and keeps the following unclosed item valid; removeElement works for the unclosed item', async () => {
    const deckId = fresh('li-unclosed');
    const env = await preview(deckId, 'unclosed-list');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    const a = findById(env.editables, 'a');
    // The host contentRange of an unclosed li includes the trailing "\n  "
    // separator; the effective range used for editing trims it away.
    expect(inner(env.source, a)).toBe('One\n  ');
    expect(env.source.slice(a.contentRange.end, a.sourceRange.end)).toBe(''); // no closing tag
    const effective = pure.prsCtEffectiveContentRange(env.source, a);
    expect(effective).toEqual({ start: a.contentRange.start, end: a.contentRange.start + 'One'.length });
    const effectiveA: EditableView = { ...a, contentRange: effective };
    expect(inner(env.source, effectiveA)).toBe('One');
    const built = pure.prsCtBuildListSplitOp(env.source, effectiveA, 'One', ' more', 'li-1');
    expect(built.text).toBe('<li data-id="a">One</li>\n  <li data-id="li-1"> more</li>\n  ');
    const res = await patch(deckId, 'unclosed-list', [built.op], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    expect(after).toBe(before.replace('<li data-id="a">One', '<li data-id="a">One</li>\n  <li data-id="li-1"> more</li>'));
    expect(after).toContain('<li data-id="b">Two\n</ul>'); // the following unclosed item is untouched
    expect(after).toContain('<li data-id="li-1"> more</li>');
    expect(findById(res.editables, 'li-1').itemIndex).toBe(1);
    expect(applyPatches(after, res.inverse)).toBe(before);
    // The unclosed original "b" is on its own line (starts with "<li", ends at line end) → removable through the block op.
    const afterPreview = await preview(deckId, 'unclosed-list');
    const b = findById(afterPreview.editables, 'b');
    // Unclosed li is never removed by the block op (its range includes trivia) — the feature falls back to replaceRange.
    expect(pure.prsCtListItemOwnLine(after, b)).toBe(false);
    const fallbackB = pure.prsCtBuildListItemRemoveOp(after, b);
    expect(fallbackB.ownLine).toBe(false);
    expect(replaceAt(after, { start: fallbackB.start, end: fallbackB.end }, '')).toBe(after.slice(0, b.sourceRange.start) + after.slice(b.sourceRange.end));
    const removed = await patch(deckId, 'unclosed-list', [{ op: 'removeElement', elementId: 'b' }], afterPreview.hash);
    expect(removed.changed).toBe(true);
    const afterRemove = readText(file);
    const frontMatter = before.slice(0, before.indexOf('<h2'));
    expect(afterRemove).toBe(frontMatter + '<h2 data-id="title">Unclosed</h2>\n<ul data-id="list-1">\n  <li data-id="a">One</li>\n  <li data-id="li-1"> more</li>\n</ul>\n');
    expect(applyPatches(afterRemove, removed.inverse)).toBe(after);
  });

  it('nested list inside the edited li: the split keeps the nested <ul> in the part where it was (left of the caret), the new li gets the text after it; nested ids stay addressable; inverse restores', async () => {
    const deckId = fresh('li-nested');
    const env = await preview(deckId, 'nested-list');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    expect(before).toBe(env.source);
    const a = findById(env.editables, 'a');
    expect(a.listId).toBe('outer');
    expect(a.itemIndex).toBe(0);
    expect(a.tag).toBe('li');
    const innerA = inner(env.source, a);
    expect(innerA).toBe('Top <ul>\n    <li data-id="n1">Inner one</li>\n    <li data-id="n2">Inner two</li>\n  </ul> tail');
    // Nested li are addressable too (own parent list, itemIndex 0/1; no listId because the nested ul has none).
    const n1 = findById(env.editables, 'n1');
    const n2 = findById(env.editables, 'n2');
    expect(n1.itemIndex).toBe(0);
    expect(n2.itemIndex).toBe(1);
    expect(n1.listId).toBeUndefined();
    expect(n1.domPath).toEqual([
      { tag: 'ul', index: 0 },
      { tag: 'li', index: 0 },
      { tag: 'ul', index: 0 },
      { tag: 'li', index: 0 },
    ]);
    expect(inner(env.source, n1)).toBe('Inner one');
    // Split the top-level li before " tail": the nested <ul> goes left, the trailing text goes right.
    const leftHtml = 'Top <ul>\n    <li data-id="n1">Inner one</li>\n    <li data-id="n2">Inner two</li>\n  </ul>';
    const rightHtml = ' tail';
    const newId = pure.prsCtNextListItemId(env.source, [...env.elements.map((e) => e.id), ...env.editables.map((e) => e.id).filter((id): id is string => typeof id === 'string')]);
    expect(newId).toBe('li-1');
    const built = pure.prsCtBuildListSplitOp(env.source, a, leftHtml, rightHtml, newId);
    const res = await patch(deckId, 'nested-list', [built.op], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    expect(after).toBe(before.replace(`<li data-id="a">${innerA}</li>`, `<li data-id="a">${leftHtml}</li>\n  <li data-id="li-1">${rightHtml}</li>`));
    expect(after).toContain('<li data-id="a">Top <ul>\n    <li data-id="n1">Inner one</li>\n    <li data-id="n2">Inner two</li>\n  </ul></li>\n  <li data-id="li-1"> tail</li>');
    expect(after).toContain('  <li data-id="b">Second</li>');
    expect(after).toContain('<ul data-id="outer">');
    // All ids are unique and the nested items are still addressable after the split.
    expect(after.match(/data-id="n1"/g)).toHaveLength(1);
    expect(after.match(/data-id="n2"/g)).toHaveLength(1);
    expect(inner(res.source, findById(res.editables, 'n1'))).toBe('Inner one');
    expect(inner(res.source, findById(res.editables, 'n2'))).toBe('Inner two');
    expect(inner(res.source, findById(res.editables, 'li-1'))).toBe(' tail');
    expect(findById(res.editables, 'n1').itemIndex).toBe(0);
    expect(applyPatches(after, res.inverse)).toBe(before);
    expect(res.html).toContain('Inner one');
    expect(res.html).toContain('tail');
  });
});

/* -------------------------------------------------------------------------- */
/* Tables                                                                      */
/* -------------------------------------------------------------------------- */

describe('canvas-text golden: table cells by tableId/rowIndex/cellIndex', () => {
  it('td/th without ids: thead is row 0, tbody rows follow; replacing a td content changes only that cell (code markup preserved); inverse restores', async () => {
    const deckId = fresh('td-edit');
    const env = await preview(deckId, 'table-edit');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    expect(before).toBe(env.source);
    const cells = env.editables.filter((e) => e.tag === 'td' || e.tag === 'th');
    expect(cells.length).toBe(9);
    for (const cell of cells) {
      expect(cell.id, `cell ${cell.tag} ${cell.rowIndex}/${cell.cellIndex} has no data-id`).toBeUndefined();
      expect(cell.tableId).toBe('table');
      expect(typeof cell.rowIndex).toBe('number');
      expect(typeof cell.cellIndex).toBe('number');
    }
    // thead row 0, tbody rows 1 and 2; cells 0..2 in each row.
    expect(cells.filter((e) => e.rowIndex === 0).map((e) => e.cellIndex)).toEqual([0, 1, 2]);
    expect(cells.filter((e) => e.rowIndex === 1).map((e) => e.cellIndex)).toEqual([0, 1, 2]);
    expect(cells.filter((e) => e.rowIndex === 2).map((e) => e.cellIndex)).toEqual([0, 1, 2]);
    expect(cells.filter((e) => e.rowIndex === 1 && e.cellIndex === 0)[0]!.tag).toBe('td');
    expect(cells.filter((e) => e.rowIndex === 0 && e.cellIndex === 1)[0]!.tag).toBe('th');
    // The pure resolver finds each cell by the descriptor the browser DOM yields (unique match).
    for (const cell of cells) {
      const resolved = pure.prsCanvasTextResolveEditable(env.editables, {
        kind: 'cell',
        tag: cell.tag,
        tableId: cell.tableId!,
        rowIndex: cell.rowIndex!,
        cellIndex: cell.cellIndex!,
      });
      expect(resolved).toBe(cell);
    }
    const cell = findCell(env.editables, 'td', 2, 2);
    expect(inner(env.source, cell)).toBe('<code>get</code>, ключ');
    const newInner = '<code>put</code>, ключ';
    const op: Op = { op: 'replaceRange', start: cell.contentRange.start, end: cell.contentRange.end, text: newInner };
    const res = await patch(deckId, 'table-edit', [op], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    expect(after).toBe(before.replace('<td><code>get</code>, ключ</td>', '<td><code>put</code>, ключ</td>'));
    // Only that cell changed.
    expect(after.slice(0, cell.contentRange.start)).toBe(before.slice(0, cell.contentRange.start));
    expect(after.slice(cell.contentRange.start + newInner.length)).toBe(before.slice(cell.contentRange.end));
    expect(after).toContain('<tr><td>Ячейка 4</td><td>Ячейка 5</td><td><code>put</code>, ключ</td></tr>');
    expect(after).toContain('<thead>');
    expect(applyPatches(after, res.inverse)).toBe(before);
    expect(res.html).toContain('put');
    // Header cell edit (th row 0, cell 1).
    const th = findCell(res.editables, 'th', 0, 1);
    expect(inner(res.source, th)).toBe('Колонка B');
    const res2 = await patch(deckId, 'table-edit', [{ op: 'replaceRange', start: th.contentRange.start, end: th.contentRange.end, text: 'Колонка B2' }], res.hash);
    const after2 = readText(file);
    expect(after2).toBe(after.replace('<th>Колонка B</th>', '<th>Колонка B2</th>'));
    expect(after2).not.toContain('<th>Колонка B</th>');
    expect(applyPatches(after2, res2.inverse)).toBe(after);
  });

  it('table without <tbody> in the source: editables use the implied tbody in domPath and rowIndex counts all tr; editing a td never inserts <tbody> into the file', async () => {
    const deckId = fresh('td-no-tbody');
    const env = await preview(deckId, 'table-no-tbody');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    expect(before).not.toContain('<tbody');
    const cells = env.editables.filter((e) => e.tag === 'td' || e.tag === 'th');
    expect(cells.length).toBe(6);
    for (const cell of cells) expect(cell.tableId).toBe('table');
    // thead row 0; the two implied-tbody rows are 1 and 2.
    expect(cells.filter((e) => e.rowIndex === 1).map((e) => e.cellIndex)).toEqual([0, 1]);
    expect(cells.filter((e) => e.rowIndex === 2).map((e) => e.cellIndex)).toEqual([0, 1]);
    const beta = findCell(env.editables, 'td', 1, 1);
    expect(beta.domPath).toEqual([
      { tag: 'table', index: 0 },
      { tag: 'tbody', index: 0 },
      { tag: 'tr', index: 0 },
      { tag: 'td', index: 1 },
    ]);
    expect(inner(env.source, beta)).toBe('beta');
    const newInner = 'beta — правка';
    const res = await patch(deckId, 'table-no-tbody', [{ op: 'replaceRange', start: beta.contentRange.start, end: beta.contentRange.end, text: newInner }], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    expect(after).toBe(before.replace('<td>beta</td>', `<td>${newInner}</td>`));
    expect(after).not.toContain('<tbody');
    expect(after).toContain('<tr><td>alpha</td><td>beta — правка</td></tr>');
    expect(after).toContain('<tr><td>gamma</td><td>delta</td></tr>');
    expect(applyPatches(after, res.inverse)).toBe(before);
    expect(res.html).toContain('beta — правка');
  });

  it('real fixture hash-tables-lru: all six table slides map every td/th by tableId/rowIndex/cellIndex without ambiguity; a real cell on slide `table` is edited through the host and re-rendered', async () => {
    const deckId = freshReal('real-deck');
    let totalTables = 0;
    let totalCells = 0;
    for (const slideId of REAL_TABLE_SLIDES) {
      const env = await preview(deckId, slideId);
      const cells = env.editables.filter((e) => e.tag === 'td' || e.tag === 'th');
      expect(cells.length, `${slideId}: cells`).toBeGreaterThan(0);
      totalTables += 1;
      totalCells += cells.length;
      const seen = new Set<string>();
      for (const cell of cells) {
        expect(cell.id, `${slideId}: ${cell.tag} ${cell.rowIndex}/${cell.cellIndex} has no id`).toBeUndefined();
        expect(cell.tableId, `${slideId}: tableId`).toBe('table');
        expect(typeof cell.rowIndex).toBe('number');
        expect(typeof cell.cellIndex).toBe('number');
        const key = `${cell.tag}:${cell.rowIndex}:${cell.cellIndex}`;
        expect(seen.has(key), `${slideId}: duplicate cell key ${key}`).toBe(false);
        seen.add(key);
        const resolved = pure.prsCanvasTextResolveEditable(env.editables, {
          kind: 'cell',
          tag: cell.tag,
          tableId: 'table',
          rowIndex: cell.rowIndex!,
          cellIndex: cell.cellIndex!,
        });
        expect(resolved, `${slideId}: ${key} resolves uniquely`).toBe(cell);
      }
      // Missing cell coordinates never resolve.
      expect(pure.prsCanvasTextResolveEditable(env.editables, { kind: 'cell', tag: 'td', tableId: 'table', rowIndex: 99, cellIndex: 0 })).toBeNull();
    }
    expect(totalTables).toBe(6);
    expect(totalCells).toBeGreaterThan(100);

    // Slide `table`: thead row 0; tbody rows 1..5. Edit the "≈ 37 233" cell (row 5, cell 1).
    const env = await preview(deckId, 'table');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    const cell = findCell(env.editables, 'td', 5, 1);
    expect(inner(env.source, cell)).toBe('≈ 37 233');
    expect(findCell(env.editables, 'th', 0, 0).tag).toBe('th');
    expect(inner(env.source, findCell(env.editables, 'td', 4, 1))).toBe('≈ 1 178');
    const newInner = '≈ 37 000';
    const res = await patch(deckId, 'table', [{ op: 'replaceRange', start: cell.contentRange.start, end: cell.contentRange.end, text: newInner }], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    expect(after).toBe(before.replace('<td>≈ 37 233</td>', `<td>${newInner}</td>`));
    expect(after.match(/≈ 37 233/g)).toBeNull();
    expect(after).toContain('<td>≈ 37 000</td>');
    expect(applyPatches(after, res.inverse)).toBe(before);
    expect(res.html).toContain('37 000');
    expect(res.html).toContain('<table');
    // The neighbouring cells and the rest of the 40-slide deck stay intact.
    expect(after).toContain('<td>≈ 95 970</td>');
    expect(existsSync(join(root, deckId, 'slides', '33-3-a-b-c-a-d.html'))).toBe(true);
  });

  it('B1 golden: real 20-table-2 th with &nbsp; — the sanitized baseline (NBSP) is the committed text; only that th changes; inverse restores', async () => {
    const deckId = freshReal('real-deck-b1');
    const env = await preview(deckId, 'table-2');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    const th = findCell(env.editables, 'th', 0, 1);
    // The raw source inner is NOT what the sanitizer returns on entry: `&nbsp;`
    // becomes U+00A0. Editing must still commit instead of reporting a conflict.
    const rawInner = inner(env.source, th);
    const normalized = 'Проба\u00a0pᵢ\u00a0(mod\u00a0m)';
    expect(rawInner).toBe('Проба&nbsp;pᵢ&nbsp;(mod&nbsp;m)');
    expect(rawInner).not.toBe(normalized);
    expect(env.source).toContain('<th>' + rawInner + '</th>');
    const newInner = normalized + ' ✓';
    const res = await patch(deckId, 'table-2', [{ op: 'replaceRange', start: th.contentRange.start, end: th.contentRange.end, text: newInner }], env.hash);
    expect(res.changed).toBe(true);
    const after = readText(file);
    // Byte-for-byte: only this th's inner text changes (all other cells, ids, table markup stay).
    expect(after).toBe(before.slice(0, th.contentRange.start) + newInner + before.slice(th.contentRange.end));
    expect(after).toContain('<th>Метод</th><th>' + newInner + '</th><th>Плюсы</th>');
    expect(after).toContain('<tr><td>Линейное</td><td>$h + i$</td>');
    expect(after).not.toContain('&#160;');
    expect(applyPatches(after, res.inverse)).toBe(before);
    expect(res.html).toContain('✓');
    // The file on disk is the patched canonical source; no *.tmp leftovers.
    expect(readText(file)).toBe(after);
  });
});

/* -------------------------------------------------------------------------- */
/* Nested editables by domPath                                                 */
/* -------------------------------------------------------------------------- */

describe('canvas-text golden: nested editables without data-id map by domPath', () => {
  it('nested p and blockquote inside a div: contentRange edits change only their inner text; inverse restores', async () => {
    const deckId = fresh('dompath-edit');
    const env = await preview(deckId, 'free-text');
    const file = slidePath(deckId, env.file);
    const before = readText(file);
    const nestedP = env.editables.filter((e) => e.tag === 'p' && e.id === undefined);
    expect(nestedP).toHaveLength(1);
    expect(nestedP[0]!.domPath).toEqual([
      { tag: 'div', index: 0 },
      { tag: 'p', index: 0 },
    ]);
    expect(inner(env.source, nestedP[0]!)).toBe('Вложенный абзац');
    const res = await patch(deckId, 'free-text', [{ op: 'replaceRange', start: nestedP[0]!.contentRange.start, end: nestedP[0]!.contentRange.end, text: 'Вложенный абзац — правка' }], env.hash);
    const after = readText(file);
    expect(after).toBe(before.replace('>Вложенный абзац</p>', '>Вложенный абзац — правка</p>'));
    expect(after).toContain('<div data-id="card">');
    expect(after).toContain('<blockquote>Цитата внутри</blockquote>');
    expect(applyPatches(after, res.inverse)).toBe(before);

    const nestedQuote = res.editables.filter((e) => e.tag === 'blockquote' && e.id === undefined);
    expect(nestedQuote).toHaveLength(1);
    expect(nestedQuote[0]!.domPath).toEqual([
      { tag: 'div', index: 0 },
      { tag: 'blockquote', index: 0 },
    ]);
    expect(inner(res.source, nestedQuote[0]!)).toBe('Цитата внутри');
    const res2 = await patch(deckId, 'free-text', [{ op: 'replaceRange', start: nestedQuote[0]!.contentRange.start, end: nestedQuote[0]!.contentRange.end, text: 'Цитата внутри — правка' }], res.hash);
    const after2 = readText(file);
    expect(after2).toBe(after.replace('>Цитата внутри</blockquote>', '>Цитата внутри — правка</blockquote>'));
    expect(applyPatches(after2, res2.inverse)).toBe(after);
    // Top-level editables keep their own ids / domPaths.
    expect(findById(res2.editables, 'lead').domPath).toEqual([{ tag: 'p', index: 0 }]);
    expect(findById(res2.editables, 'tail').domPath).toEqual([{ tag: 'p', index: 2 }]);
  });
});

/* -------------------------------------------------------------------------- */
/* Errors: E019 / E409 / E403                                                  */
/* -------------------------------------------------------------------------- */

describe('canvas-text golden: host errors leave the file untouched', () => {
  it('invalid text (empty required title) → E019 with details.errors + position, file byte-for-byte intact, no *.tmp; valid retry succeeds', async () => {
    const deckId = fresh('err-e019');
    const env = await preview(deckId, 'bullets-edit');
    const file = slidePath(deckId, env.file);
    const beforeBytes = readBytes(file);
    const title = findById(env.editables, 'title');
    expect(inner(env.source, title)).toBe('Bullets edit');
    const envErr = await runUi(service, 'prs_slide_patch', {
      deckId,
      slideId: 'bullets-edit',
      ops: [{ op: 'replaceRange', start: title.contentRange.start, end: title.contentRange.end, text: '' }],
      baseHash: env.hash,
    });
    const error = errorOf(envErr);
    expect(error.code).toBe('E019');
    const details = error.details as { errors?: Array<{ code?: string; message?: string; line?: number; column?: number }> };
    expect(Array.isArray(details.errors)).toBe(true);
    expect(details.errors!.length).toBeGreaterThan(0);
    expect(typeof details.errors![0]!.line).toBe('number');
    expect(typeof details.errors![0]!.column).toBe('number');
    expect(error.message).toContain('файл не изменён');
    expect(readBytes(file).equals(beforeBytes)).toBe(true);
    expect(tmpFiles(join(root, deckId))).toEqual([]);
    // The slide still previews the old text; a valid retry works with the same baseHash.
    const again = await preview(deckId, 'bullets-edit');
    expect(again.hash).toBe(env.hash);
    const ok = await patch(deckId, 'bullets-edit', [{ op: 'replaceRange', start: title.contentRange.start, end: title.contentRange.end, text: 'Bullets edit 2' }], env.hash);
    expect(ok.changed).toBe(true);
    expect(readText(file)).toBe(readText(file).replace('>Bullets edit</h2>', '>Bullets edit 2</h2>'));
    expect(readText(file)).not.toBe(beforeBytes.toString('utf8'));
  });

  it('E409 stale baseHash and E403 busy: no write, file intact, no *.tmp; details carry expected/actual for E409', async () => {
    const deckId = fresh('err-e409-e403');
    const env = await preview(deckId, 'bullets-edit');
    const file = slidePath(deckId, env.file);
    const beforeBytes = readBytes(file);
    const b2 = findById(env.editables, 'b2');
    const op: Op = { op: 'replaceRange', start: b2.contentRange.start, end: b2.contentRange.end, text: 'Второй пункт — правка' };
    const staleHash = '0'.repeat(64);
    const stale = await runUi(service, 'prs_slide_patch', { deckId, slideId: 'bullets-edit', ops: [op], baseHash: staleHash });
    const staleErr = errorOf(stale);
    expect(staleErr.code).toBe('E409');
    expect(staleErr.details).toMatchObject({ expected: staleHash, actual: env.hash });
    expect(readBytes(file).equals(beforeBytes)).toBe(true);
    expect(tmpFiles(join(root, deckId))).toEqual([]);

    service.setBusy('s1', true);
    try {
      const busy = await runUi(service, 'prs_slide_patch', { deckId, slideId: 'bullets-edit', ops: [op], baseHash: env.hash }, 's1');
      expect(errorOf(busy).code).toBe('E403');
      expect(readBytes(file).equals(beforeBytes)).toBe(true);
      // Reads are still allowed while busy.
      const read = await preview(deckId, 'bullets-edit');
      expect(read.hash).toBe(env.hash);
    } finally {
      service.setBusy('s1', false);
    }
    // After busy clears the same valid patch succeeds and only the li inner text changes.
    const ok = await patch(deckId, 'bullets-edit', [op], env.hash);
    expect(ok.changed).toBe(true);
    const before = beforeBytes.toString('utf8');
    const after = readText(file);
    expect(after).toBe(before.replace('<li data-id="b2">Второй пункт со ссылкой <a href="#frag">ссылка</a></li>', '<li data-id="b2">Второй пункт — правка</li>'));
    expect(after).toContain('<li data-id="b1">Первый <strong>жирный</strong> пункт</li>');
    expect(after).toContain('<li data-id="b3">Третий пункт $O(1)$</li>');
    expect(applyPatches(after, ok.inverse)).toBe(before);
    expect(tmpFiles(join(root, deckId))).toEqual([]);
  });
});
