/**
 * Synthetic `dom-<index>-…` selection ids: resolving nested non-editable
 * elements without `data-id`, including the implied `<tbody>` browser level,
 * and patching them through `slide_patch` (`findElement` fallback).
 */
import { describe, expect, it } from 'vitest';
import { applyOps, findElement, isDomPathId, parseSlide, resolveDomPathId } from '@prs/core';

const FREE = `---
id: frame
layout: free
title: Frame
---
<div data-id="frame" class="frame">
  <div class="box">
    <pre class="code"><code class="language-ts">const x = 1;</code></pre>
    <table class="tbl"><tr><td>A</td></tr></table>
  </div>
</div>
`;

describe('dom-path synthetic ids', () => {
  it('recognizes only canonical dom-<index>-… ids and resolves browser-shaped paths', () => {
    const parsed = parseSlide(FREE, { file: 'slides/01-frame.html' });
    expect(isDomPathId('dom-0-0-0')).toBe(true);
    expect(isDomPathId('dom-0-0')).toBe(true);
    expect(isDomPathId('frame')).toBe(false);
    expect(isDomPathId('dom-')).toBe(false);
    expect(isDomPathId('dom-0-x')).toBe(false);

    // frame > box > pre
    expect(resolveDomPathId(parsed, 'dom-0-0-0')?.tag).toBe('pre');
    // frame > box > table
    expect(resolveDomPathId(parsed, 'dom-0-0-1')?.tag).toBe('table');
    // browser inserts tbody: table > tbody > tr
    expect(resolveDomPathId(parsed, 'dom-0-0-1-0-0')?.tag).toBe('tr');
    // missing path / non-dom id
    expect(resolveDomPathId(parsed, 'dom-9')).toBeNull();
    expect(resolveDomPathId(parsed, 'dom-0-0-1-0-9')).toBeNull();
    expect(resolveDomPathId(parsed, 'frame')).toBeNull();
  });

  it('findElement / applyOps resolve a synthetic id and replace the nested element without adding data-id', () => {
    const parsed = parseSlide(FREE, { file: 'slides/01-frame.html' });
    const pre = findElement(parsed, 'dom-0-0-0');
    expect(pre.tag).toBe('pre');
    expect(pre.class).toBe('code');
    expect(pre.id).toBeUndefined();

    const result = applyOps(parsed, [
      {
        op: 'replaceElement',
        elementId: 'dom-0-0-0',
        html: '<pre class="code"><code class="language-ts">const x = 2;</code></pre>',
      },
    ]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.source).toContain('const x = 2;');
    expect(result.source).not.toContain('data-id="dom-0-0-0"');
    expect(result.source).toContain('data-id="frame"');
  });

  it('a real data-id keeps precedence and a bad synthetic id still raises E012', () => {
    const parsed = parseSlide(FREE, { file: 'slides/01-frame.html' });
    expect(findElement(parsed, 'frame').tag).toBe('div');
    let code = '';
    try {
      findElement(parsed, 'dom-7-7');
    } catch (error) {
      code = (error as { code?: string }).code ?? '';
    }
    expect(code).toBe('E012');
  });
});
