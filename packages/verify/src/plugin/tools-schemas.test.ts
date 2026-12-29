/**
 * Minimal unit checks of the T2.2 tool layer (fast, no Chromium; the full
 * contract layer — slide mutations on fixtures, render/export/lint — is T2.5
 * `tools.contract.test.ts` and `slide-ops.test.ts`).
 *
 * Covers T2.2 criteria: 2 (18 definitions, schemas, envelopes, never throws),
 * 3 (`ops` schema with 9 ops, enums, widths, targets), 9 (guide_read all nine
 * topics, E404, truncation), 10 (ingest tools via real storage + E400/E500/E502/E504
 * — T3.3; highlight/selection/theme), 11 (`registerPresentationTools` with fake ctx).
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LAYOUT_IDS } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';
import {
  GUIDE_TOPICS,
  GUIDES,
  PROMPT_SECTION_NAME,
  PROMPT_SECTION_ORDER,
  PROMPT_TEXT,
  TOOL_NAMES,
  createPresentationTools,
  registerPresentationTools,
} from '@madteacher/dsh-presentation-studio/tools';
import type { PresentationTool, ToolRunContext } from '@madteacher/dsh-presentation-studio/tools';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const FIXTURES = join(REPO_ROOT, 'fixtures');

type ToolEnvelope =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

let tempRoot = '';
let service: DeckService;
let tools: Map<string, PresentationTool>;

const fakeExec: ToolRunContext = { agent: { id: 'test-session' }, signal: new AbortController().signal };

async function call(name: string, args?: unknown): Promise<ToolEnvelope> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return (await tool.execute(args, fakeExec)) as ToolEnvelope;
}

function errorOf(env: ToolEnvelope): { code: string; message: string; details?: Record<string, unknown> } {
  if (env.ok) throw new Error('expected an error envelope, got ok');
  return env.error;
}

beforeAll(() => {
  tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-tools-schemas-')));
  cpSync(join(FIXTURES, 'decks', 'basic'), join(tempRoot, 'basic'), { recursive: true });
  cpSync(join(FIXTURES, 'decks', 'cyrillic'), join(tempRoot, 'cyrillic'), { recursive: true });
  service = new DeckService({ decksRoot: tempRoot });
  tools = new Map(createPresentationTools(service).map((tool) => [tool.name, tool]));
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
});

describe('tool definitions and schemas (T2.2 criterion 2, 3)', () => {
  it('returns 18 tools in SPEC §12 order with object schemas and JSON rendering', () => {
    const list = createPresentationTools(service);
    expect(TOOL_NAMES).toHaveLength(18);
    expect(list.map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    for (const tool of list) {
      expect(tool.description.length, tool.name).toBeGreaterThanOrEqual(20);
      expect(tool.parameters['type'], tool.name).toBe('object');
      expect(tool.parameters['additionalProperties'], tool.name).toBe(false);
      expect(Array.isArray(tool.parameters['required']), tool.name).toBe(true);
      expect(tool.output.schema).toEqual({ type: 'object' });
      const value = { ok: true, deckId: 'basic', n: 3, nested: { items: [1, 2] } };
      const blocks = tool.output.render({}, value);
      expect(blocks).toEqual([{ type: 'text', text: JSON.stringify(value) }]);
      expect(JSON.parse(blocks[0]?.text ?? 'null')).toEqual(value);
    }
  });

  it('slide_patch.ops: 9 inlined ops, minItems 1, additionalProperties false; enums and ranges', () => {
    const properties = (name: string): Record<string, unknown> => {
      const value = tools.get(name)?.parameters['properties'];
      expect(value, name).toBeTypeOf('object');
      return value as Record<string, unknown>;
    };

    const ops = properties('slide_patch')['ops'] as Record<string, unknown>;
    expect(ops['type']).toBe('array');
    expect(ops['minItems']).toBe(1);
    const opsText = JSON.stringify(ops);
    expect(opsText).not.toContain('$ref');
    expect(opsText).not.toContain('"definitions"');
    expect(opsText).not.toContain('$schema');

    const opNames: string[] = [];
    const walk = (node: unknown): void => {
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (node === null || typeof node !== 'object') return;
      const record = node as Record<string, unknown>;
      const op = record['op'];
      if (op !== null && typeof op === 'object') {
        const constant = (op as Record<string, unknown>)['const'];
        if (typeof constant === 'string') opNames.push(constant);
      }
      for (const value of Object.values(record)) walk(value);
    };
    walk(ops);
    expect(opNames).toEqual([
      'setFrontMatter',
      'replaceElement',
      'replaceRange',
      'setSlot',
      'insertElement',
      'removeElement',
      'setLocked',
      'moveElement',
      'setBox',
    ]);
    const variants = ((ops['items'] as Record<string, unknown>)['oneOf'] ?? []) as Record<string, unknown>[];
    expect(variants).toHaveLength(9);
    for (const variant of variants) {
      expect(variant['additionalProperties']).toBe(false);
      expect(Array.isArray(variant['required'])).toBe(true);
    }

    expect(properties('slide_create')['layout']).toMatchObject({ type: 'string', enum: [...LAYOUT_IDS] });
    expect(properties('guide_read')['topic']).toMatchObject({ type: 'string', enum: [...GUIDE_TOPICS] });
    expect(properties('slide_render')['width']).toMatchObject({ type: 'integer', minimum: 1, maximum: 3840, default: 768 });
    expect(properties('export_run')['targets']).toMatchObject({
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: { type: 'string', enum: ['html', 'pdf'] },
    });
    expect(properties('highlight_set')['elementIds']).toMatchObject({
      type: 'array',
      uniqueItems: true,
      maxItems: 256,
      items: { type: 'string' },
    });
  });
});

describe('registration surface (T2.2 criterion 11)', () => {
  it('registers 18 tools and one presentation-studio prompt section through ctx.effect; disposers clean up', () => {
    const registered = new Map<string, PresentationTool>();
    const sections: { name: string; order: number; text: string }[] = [];
    const disposers: (() => void)[] = [];
    const labels: string[] = [];
    const ctx = {
      tools: {
        register(tool: PresentationTool): () => void {
          registered.set(tool.name, tool);
          return () => registered.delete(tool.name);
        },
      },
      systemPrompt: {
        section(section: { name: string; order: number; text: string }): () => void {
          const copy = { ...section };
          sections.push(copy);
          return () => {
            const index = sections.indexOf(copy);
            if (index !== -1) sections.splice(index, 1);
          };
        },
      },
      effect(fn: () => unknown, label?: string): unknown {
        labels.push(label ?? '');
        const disposer = fn();
        if (typeof disposer === 'function') disposers.push(disposer as () => void);
        return disposer;
      },
    };

    registerPresentationTools(ctx, service);

    expect([...registered.keys()]).toEqual([...TOOL_NAMES]);
    expect(sections).toEqual([{ name: PROMPT_SECTION_NAME, order: PROMPT_SECTION_ORDER, text: PROMPT_TEXT }]);
    expect(PROMPT_SECTION_NAME).toBe('presentation-studio');
    expect(PROMPT_SECTION_ORDER).toBe(9500);
    expect(labels).toHaveLength(19);
    expect(labels[0]).toBe('prs: tool deck_list');
    expect(labels[18]).toBe('prs: prompt section');

    for (const dispose of disposers) dispose();
    expect(registered.size).toBe(0);
    expect(sections).toHaveLength(0);
  });
});

describe('validation and envelopes (T2.2 criterion 2, 10)', () => {
  it('every tool returns an E400 envelope for null args and never throws', async () => {
    for (const name of TOOL_NAMES) {
      const env = await call(name, null);
      expect(env.ok, name).toBe(false);
      if (!env.ok) {
        expect(env.error.code, name).toBe('E400');
        expect(env.error.details?.['param'], name).toBeDefined();
        expect(env.error.message.length, name).toBeGreaterThan(0);
        expect(env.error.message, name).not.toContain('Error:');
      }
    }
    expect(errorOf(await call('deck_list', { extra: 1 })).code).toBe('E400');
    expect(errorOf(await call('slide_read', { deckId: 'basic' })).code).toBe('E400');
    expect(errorOf(await call('slide_read', { deckId: 'basic', slideId: 'why-algorithms', withSource: 'yes' })).code).toBe('E400');
    expect(errorOf(await call('slide_render', { deckId: 'basic', slideId: 'why-algorithms', width: 0 })).code).toBe('E400');
    expect(errorOf(await call('slide_render', { deckId: 'basic', slideId: 'why-algorithms', width: 1.5 })).code).toBe('E400');
    expect(errorOf(await call('export_run', { deckId: 'basic', targets: [] })).code).toBe('E400');
    expect(errorOf(await call('export_run', { deckId: 'basic', targets: ['docx'] })).code).toBe('E400');
    expect(errorOf(await call('export_run', { deckId: 'basic', targets: ['html', 'html'] })).code).toBe('E400');
    expect(errorOf(await call('lint_run', { deckId: 'basic', slideIds: [] })).code).toBe('E400');
    expect(errorOf(await call('lint_run', { deckId: 'basic', slideIds: ['a', 'a'] })).code).toBe('E400');
    expect(errorOf(await call('guide_read', {})).code).toBe('E400');
    expect(errorOf(await call('guide_read', { topic: 'process', extra: 1 })).code).toBe('E400');
  });

  it('deck_list and slide_read work on fixture copies without building', async () => {
    const listed = await call('deck_list');
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const decks = listed['decks'] as { id: string; slides: number; lint: unknown }[];
      expect(decks.map((deck) => [deck.id, deck.slides])).toEqual([
        ['basic', 15],
        ['cyrillic', 8],
      ]);
      expect(decks.every((deck) => deck.lint === null)).toBe(true);
      expect(listed['decksRoot']).toBe(tempRoot);
      expect(existsSync(join(tempRoot, 'basic', 'build'))).toBe(false);
    }
    const read = await call('slide_read', { deckId: 'basic', slideId: 'why-algorithms' });
    expect(read.ok).toBe(true);
    if (read.ok) {
      const slide = read['slide'] as { elements: { id: string; kind: string; slot?: string }[]; source?: string };
      expect(slide.elements.map((element) => element.id)).toEqual(['title', 'bullets', 'b1', 'b2', 'b3', 'b4', 'b5']);
      expect(slide.elements[0]).toMatchObject({ id: 'title', kind: 'heading', slot: 'title' });
      expect(slide.source).toBeUndefined();
    }
    const withSource = await call('slide_read', { deckId: 'cyrillic', slideId: 'why-search', withSource: true });
    expect(withSource.ok).toBe(true);
    if (withSource.ok) {
      const slide = withSource['slide'] as { source: string };
      expect(slide.source).toBe(readFileSync(join(tempRoot, 'cyrillic', 'slides', '02-bullets.html'), 'utf8'));
    }
    expect(errorOf(await call('slide_read', { deckId: 'missing', slideId: 'why-algorithms' })).code).toBe('E401');
    expect(errorOf(await call('slide_read', { deckId: '../basic', slideId: 'why-algorithms' })).code).toBe('E407');
    expect(errorOf(await call('slide_read', { deckId: 'basic', slideId: 'missing' })).code).toBe('E402');
    expect(errorOf(await call('slide_read', { deckId: 'basic', slideId: 'missing' })).message).not.toContain('Error:');
  });
});

describe('guide_read (T2.2 criterion 9)', () => {
  it('serves all nine topics, enforces the length limit and returns E404/E400', async () => {
    expect(PROMPT_TEXT.length).toBeLessThanOrEqual(7984); expect(Math.ceil(PROMPT_TEXT.length / 4) + 4).toBeLessThanOrEqual(2000);
    expect(TOOL_NAMES).toContain('guide_read');
    for (const topic of GUIDE_TOPICS) {
      const env = await call('guide_read', { topic });
      expect(env.ok, topic).toBe(true);
      if (!env.ok) continue;
      const text = env['text'] as string;
      expect(text.length, topic).toBeGreaterThanOrEqual(150);
      expect(env['chars'], topic).toBe(text.length);
      expect(env['truncated'], topic).toBe(false);
      expect(env['topic'], topic).toBe(topic);
      expect(text, topic).toBe(GUIDES[topic]);
    }
    expect(GUIDES.process).toContain('deck_manifest');
    expect(GUIDES.process).toContain('lint_run');
    expect(GUIDES.process).toContain('export_run');
    expect(GUIDES.layouts).toContain('code-walk');
    expect(GUIDES.layouts).toContain('free');
    expect(GUIDES.troubleshooting).toContain('L001');
    expect(GUIDES.troubleshooting).toContain('L012');
    expect(errorOf(await call('guide_read', { topic: 'nope' })).code).toBe('E404');

    const limited = new DeckService({ decksRoot: tempRoot, maxGuideChars: 300 });
    try {
      const limitedTools = new Map(createPresentationTools(limited).map((tool) => [tool.name, tool]));
      const tool = limitedTools.get('guide_read');
      const env = (await tool?.execute({ topic: 'process' }, fakeExec)) as ToolEnvelope;
      expect(env.ok).toBe(true);
      if (env.ok) {
        expect(env['truncated']).toBe(true);
        expect((env['text'] as string).length).toBe(300);
        expect(env['chars']).toBe(300);
        expect((env['text'] as string).endsWith('…')).toBe(true);
      }
    } finally {
      await limited.close();
    }
  });
});

describe('ingest tools, theme, highlight, selection (T2.2 criteria 9, 10; T3.3)', () => {
  it('ingest_prepare/ingest_read/outline_write work on real storage; invalid shapes stay E400, bad sources are E500/E502/E504', async () => {
    const prepare = await call('ingest_prepare', { source: { kind: 'text', text: 'hello' } });
    expect(prepare.ok).toBe(true);
    if (!prepare.ok) throw new Error(`ingest_prepare failed: ${prepare.error.code}`);
    const ingestId = prepare['ingestId'] as string;
    expect(ingestId).toMatch(/^text-[0-9a-f]{16}$/);
    expect(prepare['sections']).toEqual([{ idx: 0, title: 'hello', chars: 5 }]);
    expect(prepare['cached']).toBe(false);
    const cacheFile = join(tempRoot, '.ingest', ingestId, 'sections.json');
    expect(prepare['path']).toBe(cacheFile);
    expect(existsSync(cacheFile)).toBe(true);

    // E400 shape checks are preserved (validate.ts is unchanged; these never reach core).
    expect(errorOf(await call('ingest_prepare', { source: { text: 'hello' } })).code).toBe('E400');
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'text', extra: 1 } })).code).toBe('E400');
    expect(errorOf(await call('ingest_prepare', {})).code).toBe('E400');
    expect(errorOf(await call('ingest_prepare', { source: 'text' })).code).toBe('E400');

    // E500 (was E405 before T3.3): valid shape, missing source field. E502/E500 from core sources.
    const noPath = await call('ingest_prepare', { source: { kind: 'docx' } });
    expect(noPath).toMatchObject({ ok: false, error: { code: 'E500', details: { reason: 'missing-field', field: 'path', kind: 'docx' } } });
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'text', text: '   ' } })).code).toBe('E500');
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'md', path: join(tempRoot, 'no-such-file.md') } })).code).toBe('E502');

    // Attach the same source to `basic`: cache hit (same id) + mirror, template and current.json.
    const attached = await call('ingest_prepare', { source: { kind: 'text', text: 'hello' }, deckId: 'basic' });
    expect(attached).toMatchObject({
      ok: true,
      ingestId,
      cached: true,
      path: join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'sections.json'),
    });
    expect(existsSync(join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'outline.md'))).toBe(true);
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', 'current.json'), 'utf8')).toBe(`{"ingestId":"${ingestId}"}\n`);

    // ingest_read with the real id/idx 0 → "hello"; unknown id → E504 (was E405); malformed args → E400.
    const read = await call('ingest_read', { ingestId, sectionIdx: 0 });
    expect(read).toEqual({ ok: true, ingestId, sectionIdx: 0, title: 'hello', text: 'hello', chars: 5, totalChars: 5, truncated: false, sectionCount: 1 });
    const unknown = await call('ingest_read', { ingestId: 'x', sectionIdx: 0 });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'E504', details: { ingestId: 'x' } } });
    expect(errorOf(await call('ingest_read', { ingestId, sectionIdx: 4 })).code).toBe('E504');
    expect(errorOf(await call('ingest_read', { ingestId: '../evil', sectionIdx: 0 })).code).toBe('E500');
    expect(errorOf(await call('ingest_read', { ingestId: 'x', sectionIdx: -1 })).code).toBe('E400');
    expect(errorOf(await call('ingest_read', { ingestId: 'x', sectionIdx: 1.5 })).code).toBe('E400');

    // outline_write on `basic` → the latest attached ingest dir (not the fallback); E401/E407 are errors.
    const outline = await call('outline_write', { deckId: 'basic', markdown: '# Plan' });
    expect(outline).toEqual({ ok: true, path: join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'outline.md') });
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'outline.md'), 'utf8')).toBe('# Plan\n');
    expect(errorOf(await call('outline_write', { deckId: 'missing', markdown: '# Plan' })).code).toBe('E401');
    expect(errorOf(await call('outline_write', { deckId: '../basic', markdown: '# Plan' })).code).toBe('E407');
    expect(errorOf(await call('outline_write', { deckId: 'basic', markdown: '' })).code).toBe('E400');

    // Only `basic` got build/ingest; `cyrillic` was not touched by ingest.
    expect(existsSync(join(tempRoot, 'basic', 'build', 'ingest'))).toBe(true);
    expect(existsSync(join(tempRoot, 'cyrillic', 'build', 'ingest'))).toBe(false);
  });

  it('theme_set: default ok without rewriting deck.yaml, dark → E405; highlight_set and selection_get', async () => {
    const yamlBefore = readFileSync(join(tempRoot, 'basic', 'deck.yaml'));
    expect((await call('theme_set', { deckId: 'basic', theme: 'default' })).ok).toBe(true);
    expect(readFileSync(join(tempRoot, 'basic', 'deck.yaml')).equals(yamlBefore)).toBe(true);
    expect(errorOf(await call('theme_set', { deckId: 'basic', theme: 'dark' })).code).toBe('E405');
    expect(readFileSync(join(tempRoot, 'basic', 'deck.yaml')).equals(yamlBefore)).toBe(true);
    expect(errorOf(await call('theme_set', { deckId: 'missing', theme: 'default' })).code).toBe('E401');
    expect(errorOf(await call('theme_set', { deckId: 'basic', theme: 'dark', extra: 1 })).code).toBe('E400');

    expect(errorOf(await call('selection_get')).code).toBe('E408');
    expect(errorOf(await call('selection_get', { extra: 1 })).code).toBe('E400');
    service.recordSelection({ sessionId: 's1', deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title'], at: 123 });
    const selection = await call('selection_get', {});
    expect(selection.ok).toBe(true);
    if (selection.ok) {
      expect(selection['selection']).toEqual({ sessionId: 's1', deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title'], at: 123 });
    }

    expect((await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title'] })).ok).toBe(true);
    expect(service.getState().highlights['basic']?.elementIds).toEqual(['title']);
    const unknown = await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title', 'nope'] });
    expect(errorOf(unknown).code).toBe('E400');
    if (!unknown.ok) expect(unknown.error.details?.['unknown']).toEqual(['nope']);
    expect(service.getState().highlights['basic']?.elementIds).toEqual(['title']);
    expect(errorOf(await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title', 'title'] })).code).toBe('E400');
    expect(errorOf(await call('highlight_set', { deckId: 'basic', slideId: 'missing', elementIds: ['title'] })).code).toBe('E402');
    expect(errorOf(await call('highlight_set', { deckId: 'missing', slideId: 'x', elementIds: ['title'] })).code).toBe('E401');
    expect((await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: [] })).ok).toBe(true);
    expect(service.getState().highlights['basic']).toBeUndefined();
  });
});
