/**
 * Selection of nested non-editable canvas elements without `data-id`:
 * synthetic `dom-<index>-…` ids pass selection validation, carry resolved
 * `targets` (tag/kind/sourceRange), work with highlight_set and slide_patch.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { buildSelectionMessage, sendSelection, sessionSelectionForAgent } from '@madteacher/dsh-presentation-studio/bridge';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';
import type { Envelope } from '@madteacher/dsh-presentation-studio/host';
import { createPresentationTools } from '@madteacher/dsh-presentation-studio/tools';
import type { PresentationTool } from '@madteacher/dsh-presentation-studio/tools';

const SLIDE = `---
id: frame-slide
layout: free
title: Frame slide
---
<div data-id="frame" class="frame">
  <div class="box">
    <pre class="code"><code class="language-ts">const x = 1;</code></pre>
    <table class="tbl"><tbody><tr><td>A</td><td>B</td></tr></tbody></table>
  </div>
</div>
`;

let tempRoot = '';
let service: DeckService;
let tools: Map<string, PresentationTool>;

function errorOf(env: Envelope): { code: string; message: string; details?: Record<string, unknown> } {
  if (env.ok) throw new Error('expected an error envelope, got ok');
  return env.error;
}

beforeEach(() => {
  tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-selection-dom-')));
  mkdirSync(join(tempRoot, 'frame-deck', 'slides'), { recursive: true });
  mkdirSync(join(tempRoot, 'frame-deck', 'assets'), { recursive: true });
  writeFileSync(
    join(tempRoot, 'frame-deck', 'deck.yaml'),
    'format: 1\nid: frame-deck\ntitle: frame-deck\ntheme: default\naspect: "16:9"\n',
    'utf8',
  );
  writeFileSync(join(tempRoot, 'frame-deck', 'slides', '01-frame.html'), SLIDE, 'utf8');
  service = new DeckService({ decksRoot: tempRoot });
  tools = new Map(createPresentationTools(service).map((tool) => [tool.name, tool]));
});

afterAll(() => {
  if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
});

describe('synthetic DOM-path selection of nested non-editable elements', () => {
  it('accepts a dom- id, injects it and records resolved targets in selection_get', async () => {
    const injected: string[] = [];
    const agent = {
      id: 's1',
      inject: (message: { content: readonly { text: string }[] }) => {
        injected.push(message.content[0]!.text);
      },
    };
    const env = await sendSelection(service, agent, {
      deckId: 'frame-deck',
      slideId: 'frame-slide',
      elementIds: ['dom-0-0-0'],
    });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    expect(injected[0]).toContain('dom-0-0-0');
    const selection = (env as unknown as { selection: { elementIds: string[]; targets?: Array<Record<string, unknown>> } }).selection;
    expect(selection.elementIds).toEqual(['dom-0-0-0']);
    expect(selection.targets).toHaveLength(1);
    expect(selection.targets?.[0]).toMatchObject({ id: 'dom-0-0-0', tag: 'pre', kind: 'code', class: 'code' });
    expect(selection.targets?.[0]?.['sourceRange']).toEqual({ start: expect.any(Number), end: expect.any(Number) });

    const get = await tools.get('selection_get')!.execute({});
    expect(get).toMatchObject({ ok: true, selection: { elementIds: ['dom-0-0-0'], targets: selection.targets } });
  });

  it('rejects a non-resolving dom- id (E400) and still accepts ordinary data-id selection without targets', async () => {
    const agent = { id: 's1', inject: () => {} };
    const bad = await sendSelection(service, agent, {
      deckId: 'frame-deck',
      slideId: 'frame-slide',
      elementIds: ['dom-9-9'],
    });
    expect(errorOf(bad).code).toBe('E400');

    const normal = await sendSelection(service, agent, {
      deckId: 'frame-deck',
      slideId: 'frame-slide',
      elementIds: ['frame'],
    });
    expect(normal.ok).toBe(true);
    if (!normal.ok) return;
    expect((normal as unknown as { selection: Record<string, unknown> }).selection).not.toHaveProperty('targets');
  });

  it('highlight_set accepts a resolving dom- id and rejects an unknown one', async () => {
    const okEnv = await tools.get('highlight_set')!.execute({
      deckId: 'frame-deck',
      slideId: 'frame-slide',
      elementIds: ['dom-0-0-0'],
    });
    expect(okEnv).toEqual({ ok: true });
    expect(service.getState().highlights['frame-deck']).toMatchObject({ slideId: 'frame-slide', elementIds: ['dom-0-0-0'] });

    const badEnv = await tools.get('highlight_set')!.execute({
      deckId: 'frame-deck',
      slideId: 'frame-slide',
      elementIds: ['dom-9-9'],
    });
    expect(errorOf(badEnv).code).toBe('E400');
  });

  it('rebuilds dom- targets from durable session history after a plugin reload', async () => {
    const message = buildSelectionMessage({ deckId: 'frame-deck', slideId: 'frame-slide', elementIds: ['dom-0-0-0'] });
    const reloaded = new DeckService({ decksRoot: tempRoot });
    try {
      expect(reloaded.getSelection()).toBeNull();
      const selection = await sessionSelectionForAgent(reloaded, {
        id: 's1',
        session: { deriveMessages: () => [message] },
      });
      expect(selection).toMatchObject({
        sessionId: 's1',
        deckId: 'frame-deck',
        slideId: 'frame-slide',
        elementIds: ['dom-0-0-0'],
        targets: [{ id: 'dom-0-0-0', tag: 'pre', kind: 'code', class: 'code' }],
      });
      const reloadedTools = new Map(createPresentationTools(reloaded).map((tool) => [tool.name, tool]));
      const env = await reloadedTools.get('selection_get')!.execute(
        {},
        { agent: { id: 's1', session: { deriveMessages: () => [message] } }, signal: new AbortController().signal },
      );
      expect(env).toMatchObject({ ok: true, selection: { elementIds: ['dom-0-0-0'], targets: selection?.targets } });
    } finally {
      await reloaded.close();
    }
  });

  it('slide_patch replaces the nested element by its synthetic id without writing a data-id', async () => {
    const env = await tools.get('slide_patch')!.execute({
      deckId: 'frame-deck',
      slideId: 'frame-slide',
      ops: [
        {
          op: 'replaceElement',
          elementId: 'dom-0-0-0',
          html: '<pre class="code"><code class="language-ts">const x = 2;</code></pre>',
        },
      ],
    });
    expect(env.ok).toBe(true);
    const source = readFileSync(join(tempRoot, 'frame-deck', 'slides', '01-frame.html'), 'utf8');
    expect(source).toContain('const x = 2;');
    expect(source).not.toContain('data-id="dom-0-0-0"');
    expect(source).toContain('data-id="frame"');
  });
});
