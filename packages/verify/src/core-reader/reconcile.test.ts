import { describe, expect, it } from 'vitest';

import { collectIds, parseSlide, reconcileIds } from '@prs/core';

const FILE = 'slides/03-adr.html';

const FM = '---\nid: adr\nlayout: free\ntitle: ADR\n---\n';

function reconcile(source: string) {
  return reconcileIds(parseSlide(source, { file: FILE }));
}

describe('reconcileIds — ADR-01 §4 example (criterion 3)', () => {
  const before = `${FM}<ul data-slot="notes">\n  <li>Инвариант: ответ в [lo, hi]</li>\n  <li data-id="n2">Сложность O(log n)</li>\n</ul>\n`;
  // Rule 1 of ADR-01 §4: the top-level list is an element too, and `data-id` is inserted right
  // after the tag name — `<ul data-id="list-1" data-slot="notes">`.
  const after = `${FM}<ul data-id="list-1" data-slot="notes">\n  <li data-id="li-1">Инвариант: ответ в [lo, hi]</li>\n  <li data-id="n2">Сложность O(log n)</li>\n</ul>\n`;

  it('assigns `list-1` to the list container and `li-1` to the item without id; result is exactly the «После» text', () => {
    const result = reconcile(before);
    expect(result.changed).toBe(true);
    expect(result.source.slice(FM.length)).toBe(
      '<ul data-id="list-1" data-slot="notes">\n  <li data-id="li-1">Инвариант: ответ в [lo, hi]</li>\n  <li data-id="n2">Сложность O(log n)</li>\n</ul>\n',
    );
    expect(result.source).toBe(after);
    expect(result.assigned).toEqual([
      { elementId: 'list-1', kind: 'list', at: FM.length + '<ul'.length },
      { elementId: 'li-1', kind: 'list-item', at: FM.length + '<ul data-slot="notes">\n  <li'.length },
    ]);
    // The patch is a pure insertion: removing the inserted attribute gives the original.
    expect(result.source.replace(' data-id="list-1"', '').replace(' data-id="li-1"', '')).toBe(before);
  });

  it('second call is a no-op: changed=false, same source byte for byte', () => {
    const first = reconcile(before);
    const second = reconcile(first.source);
    expect(second.changed).toBe(false);
    expect(second.assigned).toEqual([]);
    expect(second.source).toBe(first.source);
    const third = reconcile(second.source);
    expect(third.source).toBe(after);
  });
});

describe('reconcileIds — ReconcileAssignment.at', () => {
  it('is an insertion offset in the old parsed.source, not in the patched result', () => {
    const before = `${FM}<p>a</p>\n<p>b</p>\n`;
    const result = reconcile(before);
    expect(result.assigned.map((a) => `${a.elementId}:${a.kind}`)).toEqual(['p-1:text', 'p-2:text']);
    const oldSecond = before.indexOf('<p>b');
    const newSecond = result.source.indexOf('<p data-id="p-2">');
    expect(oldSecond).toBeGreaterThan(0);
    expect(newSecond).toBe(oldSecond + ' data-id="p-1"'.length); // the first insertion shifts the second <p>
    // `at` points right after the tag name in the old source …
    expect(result.assigned[1]!.at).toBe(oldSecond + '<p'.length);
    expect(before.slice(result.assigned[1]!.at - 2, result.assigned[1]!.at)).toBe('<p');
    // … and does not point at the tag name in the patched source: there the offset is shifted.
    expect(result.assigned[1]!.at).not.toBe(newSecond + '<p'.length);
    expect(result.source.slice(result.assigned[1]!.at - 2, result.assigned[1]!.at)).not.toBe('<p');
    // Applying `assigned` to the old source (back to front) reproduces result.source exactly.
    let rebuilt = before;
    for (const a of [...result.assigned].sort((x, y) => y.at - x.at)) {
      rebuilt = rebuilt.slice(0, a.at) + ` data-id="${a.elementId}"` + rebuilt.slice(a.at);
    }
    expect(rebuilt).toBe(result.source);
    expect(result.source).toBe(`${FM}<p data-id="p-1">a</p>\n<p data-id="p-2">b</p>\n`);
  });
});

describe('reconcileIds — numbering rules', () => {
  it('skips `n` taken by manual ids of any element (collision with manual `code-1`)', () => {
    const source = `${FM}<pre data-id="code-1">a</pre>\n<pre>b</pre>\n<pre><code data-id="code-2">c</code></pre>\n<pre>d</pre>\n<pre data-id="code-1">dup</pre>\n`;
    const result = reconcile(source);
    expect(result.assigned.map((a) => a.elementId)).toEqual(['code-3', 'code-4', 'code-5']);
    expect(result.source).toContain('<pre data-id="code-3">b</pre>');
    expect(result.source).toContain('<pre data-id="code-4"><code data-id="code-2">c</code></pre>');
    expect(result.source).toContain('<pre data-id="code-5">d</pre>');
  });

  it('uses the kind code: h-, p-, list-, li-, img-, table-, quote-, diagram-, box-, el-', () => {
    const source = [
      '<h2>a</h2><p>b</p><ul><li>c</li></ul><img src="x.png"><table><tr><td>1</td></tr></table>',
      '<blockquote>q</blockquote><pre class="mermaid">graph</pre><div><p>w</p></div><a href="#">l</a><span>s</span>',
    ].join('\n');
    const result = reconcile(source);
    expect(result.assigned.map((a) => `${a.kind}:${a.elementId}`)).toEqual([
      'heading:h-1', 'text:p-1', 'list:list-1', 'list-item:li-1', 'image:img-1', 'table:table-1',
      'quote:quote-1', 'diagram:diagram-1', 'group:box-1', 'other:el-1', 'text:p-2',
    ]);
    expect(result.source).toContain('<ul data-id="list-1"><li data-id="li-1">c</li></ul>');
  });

  it('a list that already has an id is not touched: only its missing `li` ids are assigned', () => {
    const before = `${FM}<ol data-slot="steps" data-id="steps-list">\n  <li>a</li>\n  <li data-id="n2">b</li>\n</ol>\n`;
    const result = reconcile(before);
    expect(result.assigned).toEqual([
      { elementId: 'li-1', kind: 'list-item', at: FM.length + '<ol data-slot="steps" data-id="steps-list">\n  <li'.length },
    ]);
    expect(result.source).toBe(`${FM}<ol data-slot="steps" data-id="steps-list">\n  <li data-id="li-1">a</li>\n  <li data-id="n2">b</li>\n</ol>\n`);
    expect(result.source).not.toContain('list-1');
  });

  it('an auto-id for a list skips a manual `list-1` taken by another element', () => {
    const result = reconcile(`${FM}<p data-id="list-1">x</p><ul><li>a</li></ul>\n`);
    expect(result.source).toContain('<ul data-id="list-2"><li data-id="li-1">a</li></ul>');
    expect(result.assigned.map((a) => a.elementId)).toEqual(['list-2', 'li-1']);
  });

  it('top-level `ol` gets `list-N` as well; list numbering follows document order', () => {
    const result = reconcile(`${FM}<ol><li>a</li></ol><ul><li>b</li></ul>\n`);
    expect(result.assigned.map((a) => `${a.kind}:${a.elementId}`)).toEqual([
      'list:list-1', 'list-item:li-1', 'list:list-2', 'list-item:li-2',
    ]);
    expect(result.source).toContain('<ol data-id="list-1"><li data-id="li-1">a</li></ol><ul data-id="list-2"><li data-id="li-2">b</li></ul>');
  });

  it('a nested list inside a top-level `li` is not addressable and gets no auto-id', () => {
    const result = reconcile(`${FM}<ol><li>a<ul><li>deep</li></ul></li></ol>\n`);
    expect(result.assigned.map((a) => `${a.kind}:${a.elementId}`)).toEqual(['list:list-1', 'list-item:li-1']);
    expect(result.source).toContain('<ol data-id="list-1"><li data-id="li-1">a<ul><li>deep</li></ul></li></ol>');
  });

  it('reuses the smallest free number (gaps from deleted elements are not errors)', () => {
    const result = reconcile(`${FM}<h2 data-id="h-2">a</h2><h2>b</h2><h2 data-id="h-3">c</h2><h2>d</h2>\n`);
    expect(result.assigned.map((a) => a.elementId)).toEqual(['h-1', 'h-4']);
  });

  it('inserts right after the tag name, before existing attributes; nothing else changes', () => {
    const before = `${FM}<li\nclass="x"\n  data-fragment="1">t</li>`;
    const result = reconcile(before);
    expect(result.source).toBe(`${FM}<li data-id="li-1"\nclass="x"\n  data-fragment="1">t</li>`);
  });

  it('does not touch nested elements without id, but counts their ids as taken', () => {
    const before = `${FM}<div data-id="box-1"><span data-id="h-1">x</span><em>y</em></div>\n<p>z</p>\n`;
    const result = reconcile(before);
    expect(result.assigned.map((a) => a.elementId)).toEqual(['p-1']);
    expect(result.source).toContain('<p data-id="p-1">z</p>');
    expect(result.source).toContain('<em>y</em>');
  });

  it('edits earlier in the file do not shift later insertions (applied back to front)', () => {
    const result = reconcile(`${FM}<p>a</p>\n<p>b</p>\n<p>c</p>\n`);
    expect(result.source).toBe(`${FM}<p data-id="p-1">a</p>\n<p data-id="p-2">b</p>\n<p data-id="p-3">c</p>\n`);
  });

  it('returns the same string when nothing changes and collectIds lists every id', () => {
    const source = `${FM}<p data-id="a">x</p><div data-id="d"><span data-id="b">y</span></div>\n`;
    const parsed = parseSlide(source, { file: FILE });
    const result = reconcileIds(parsed);
    expect(result.changed).toBe(false);
    expect(result.source).toBe(source);
    expect(collectIds(parsed)).toEqual(['a', 'd', 'b']);
  });

  it('is deterministic across repeated runs on the same input', () => {
    const source = `${FM}<ul><li>a</li><li>b</li></ul><p>c</p>\n`;
    const runs = Array.from({ length: 3 }, () => reconcile(source).source);
    expect(new Set(runs).size).toBe(1);
    expect(runs[0]).toContain('<ul data-id="list-1"><li data-id="li-1">a</li><li data-id="li-2">b</li></ul><p data-id="p-1">c</p>');
  });
});
