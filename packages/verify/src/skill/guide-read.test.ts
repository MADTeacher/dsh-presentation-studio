/**
 * T3.1 — `guide_read` on the real `DeckService` through `createPresentationTools`
 * (no Chromium: `guide_read` is pure data): all nine topics return the new full
 * texts with `truncated:false` at the default limit, `maxGuideChars: 300`
 * truncates with `…`, unknown topics are E404, and the served data equals
 * `guides.json` / `prompt.md` / `GUIDES` / `PROMPT_TEXT`.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService } from '@madteacher/dsh-presentation-studio/host';
import { GUIDE_TOPICS, GUIDES, PROMPT_TEXT, createPresentationTools } from '@madteacher/dsh-presentation-studio/tools';
import type { PresentationTool, ToolRunContext } from '@madteacher/dsh-presentation-studio/tools';

import {
  ARTIFACTS,
  GUIDE_TOPICS_SPEC,
  REPO_ROOT,
  readJsonFile,
  type GuidesJson,
} from './helpers';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type ToolEnvelope =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

const fakeExec: ToolRunContext = { agent: { id: 'skill-guide-read-test' }, signal: new AbortController().signal };

let decksRoot = '';
let service: DeckService;
let limitedService: DeckService;
let tools: Map<string, PresentationTool>;
let limitedTools: Map<string, PresentationTool>;

async function call(topic: unknown, from: Map<string, PresentationTool> = tools): Promise<ToolEnvelope> {
  const tool = from.get('guide_read');
  if (tool === undefined) throw new Error('guide_read tool is not registered');
  return (await tool.execute(topic === undefined ? {} : { topic }, fakeExec)) as ToolEnvelope;
}

function errorOf(env: ToolEnvelope): { code: string; message: string; details?: Record<string, unknown> } {
  if (env.ok) throw new Error('expected an error envelope, got ok');
  return env.error;
}

beforeAll(() => {
  decksRoot = mkdtempSync(join(tmpdir(), 'prs-skill-guide-read-'));
  service = new DeckService({ decksRoot });
  tools = new Map(createPresentationTools(service).map((tool) => [tool.name, tool]));
  limitedService = new DeckService({ decksRoot, maxGuideChars: 300 });
  limitedTools = new Map(createPresentationTools(limitedService).map((tool) => [tool.name, tool]));
});

afterAll(async () => {
  await service.close();
  await limitedService.close();
  if (decksRoot !== '') rmSync(decksRoot, { recursive: true, force: true });
});

describe('guide_read via the real DeckService: new full texts', () => {
  it('serves all nine topics in SPEC order: ok, chars === text.length, truncated:false at the default limit', async () => {
    expect([...GUIDE_TOPICS]).toEqual([...GUIDE_TOPICS_SPEC]);
    expect(service.maxGuideChars).toBe(8000);
    for (const topic of GUIDE_TOPICS_SPEC) {
      const env = await call(topic);
      expect(env.ok, topic).toBe(true);
      if (!env.ok) continue;
      const text = env['text'] as string;
      expect(env['topic'], topic).toBe(topic);
      expect(env['truncated'], topic).toBe(false);
      expect(env['chars'], topic).toBe(text.length);
      expect(text, topic).toBe(GUIDES[topic]);
      expect(text.trim(), topic).toBe(text);
      expect(text.length, topic).toBeGreaterThan(2000);
      expect(text.length, topic).toBeLessThanOrEqual(7800);
      expect(text.startsWith('# '), topic).toBe(true);
    }
  });

  it('the served texts are the new guides, not the T2.2 temporary texts', async () => {
    const oldPrompt =
      "Presentation Studio manages slide decks under decksRoot. Before changing a deck, call deck_manifest; read guide_read('process') for the workflow and guide_read('layouts') before choosing layouts. Make deck changes only through these tools, keep lint at zero before export_run, and use selection_get and highlight_set when the user selects elements in the Presentations panel.";
    expect(PROMPT_TEXT).not.toBe(oldPrompt);
    expect(PROMPT_TEXT.length).toBeGreaterThan(1000);
    const env = await call('ingest');
    if (env.ok) {
      const text = env['text'] as string;
      expect(text).not.toContain('E405');
      expect(text).not.toMatch(/\bstage\b/i);
      expect(text).toContain('ingest_prepare');
      expect(text).toContain('outline_write');
    }
    for (const topic of GUIDE_TOPICS_SPEC) {
      expect(GUIDES[topic].length, topic).toBeGreaterThan(2000);
    }
  });

  it('unknown topics return E404; bad argument shapes return E400', async () => {
    const missing = await call('nope');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('E404');
      expect(missing.error.details).toMatchObject({ topic: 'nope', available: [...GUIDE_TOPICS_SPEC] });
    }
    const tool = tools.get('guide_read');
    expect(tool).toBeDefined();
    if (tool === undefined) return;
    const noTopic = (await tool.execute({}, fakeExec)) as ToolEnvelope;
    expect(errorOf(noTopic).code).toBe('E400');
    const extra = (await tool.execute({ topic: 'process', extra: 1 }, fakeExec)) as ToolEnvelope;
    expect(errorOf(extra).code).toBe('E400');
    const wrongType = (await tool.execute({ topic: 42 }, fakeExec)) as ToolEnvelope;
    expect(errorOf(wrongType).code).toBe('E400');
  });

  it('serves the updated T4.5 manual-editing rules from guide_read and the prompt', async () => {
    const free = await call('free-and-locked');
    expect(free.ok).toBe(true);
    if (free.ok) {
      const text = free['text'] as string;
      for (const token of [
        '`setBox`',
        '**never call it**',
        '`moveElement` on a locked element is forbidden',
        '`setLocked {elementId, locked: false}` only when the user explicitly asks',
        '`E409`',
        '**(d) The user asks "unlock it and change the caption".**',
      ]) {
        expect(text, `guide_read('free-and-locked') must contain ${token}`).toContain(token);
      }
      expect(text).toBe(GUIDES['free-and-locked']);
    }
    const conventions = await call('conventions');
    expect(conventions.ok).toBe(true);
    if (conventions.ok) {
      const text = conventions['text'] as string;
      for (const token of [
        '`moveElement` only on non-locked elements',
        'neither the canvas nor the agent reorders `steps`',
        '`li-N`',
        '`replaceRange` offsets go stale',
      ]) {
        expect(text, `guide_read('conventions') must contain ${token}`).toContain(token);
      }
    }
    const troubleshooting = await call('troubleshooting');
    expect(troubleshooting.ok).toBe(true);
    if (troubleshooting.ok) {
      const text = troubleshooting['text'] as string;
      expect(text).toContain('`E409` | GUI conflict');
      expect(text).toContain('`data-locked`');
    }
    expect(PROMPT_TEXT).toContain('The owner edits the deck in the GUI too');
    expect(PROMPT_TEXT).toContain('If `slide_patch` fails after manual edits, re-read the slide');
  });
});

describe('guide_read: truncation with maxGuideChars', () => {
  it('maxGuideChars:300 truncates every topic to exactly 300 chars ending with … and truncated:true', async () => {
    for (const topic of GUIDE_TOPICS_SPEC) {
      const env = await call(topic, limitedTools);
      expect(env.ok, topic).toBe(true);
      if (!env.ok) continue;
      const text = env['text'] as string;
      expect(env['topic'], topic).toBe(topic);
      expect(env['truncated'], topic).toBe(true);
      expect(env['chars'], topic).toBe(300);
      expect(text.length, topic).toBe(300);
      expect(text.endsWith('…'), topic).toBe(true);
      expect(text, topic).toBe(`${GUIDES[topic].slice(0, 299)}…`);
    }
  });

  it('default maxGuideChars (8000) is larger than every guide, so the default never truncates', () => {
    for (const topic of GUIDE_TOPICS_SPEC) {
      expect(GUIDES[topic].length, topic).toBeLessThan(service.maxGuideChars);
    }
  });
});

describe('guide_read data equals guides.json / prompt.md', () => {
  it('guides.json guides equal GUIDES and its prompt equals PROMPT_TEXT', () => {
    const doc = readJsonFile<GuidesJson>(join(REPO_ROOT, ...ARTIFACTS.guidesJson.split('/')));
    expect(Object.keys(doc.guides)).toEqual([...GUIDE_TOPICS_SPEC]);
    expect(doc.prompt).toBe(PROMPT_TEXT);
    for (const topic of GUIDE_TOPICS_SPEC) {
      expect(doc.guides[topic], topic).toBe(GUIDES[topic]);
    }
  });

  it('prompt.md trimmed equals PROMPT_TEXT (the seeded prompt section)', () => {
    const promptMd = readFileSync(join(REPO_ROOT, ...ARTIFACTS.promptMd.split('/')), 'utf8');
    expect(promptMd.trim()).toBe(PROMPT_TEXT);
    expect(promptMd).toBe(`${PROMPT_TEXT}\n`);
    expect(PROMPT_TEXT.length).toBeLessThanOrEqual(7984);
    expect(Math.ceil(PROMPT_TEXT.length / 4) + 4).toBeLessThanOrEqual(2000);
  });
});
