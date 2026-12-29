/**
 * T2.5 layer `tool-contracts` — the 18 Presentation Studio agent tools on temp
 * copies of the real fixtures, driven through the REAL registrations on a fake
 * host `ctx` (`registerUiCommands`, `registerRoutes`, `registerPresentationTools`,
 * `registerBridge`); one `DeckService`/Chromium engine for the whole file.
 *
 * Covers:
 * - T2.2: 18 names/schemas/render, `deck_list`, `deck_manifest`, `slide_read`,
 *   `slide_render` (PNG), `lint_run`, `export_run` (HTML+PDF pages), `guide_read`
 *   (9 topics + `maxGuideChars` truncation), ingest tools through DeckService
 *   (`E400`/`E500`/`E502`/`E504`; T3.3),
 *   `theme_set` (`default` / `E405` / `E219`), `highlight_set`, `selection_get`;
 * - T2.1: `registerPresentationTools` + `registerUiCommands` + `registerBridge` +
 *   `registerRoutes` registration surface, `deck_create` (files, E205/E203/E400),
 *   UI commands (`prs_deck_open`, `prs_slide_render`, `prs_lint_run`,
 *   `prs_export_run`, `prs_decks_list`, `prs_deck_build`) and `htmlUrl`, canvas
 *   HTML with `/presentation-studio/fonts/` + deck assets, no `file://`/`http(s)`.
 *
 * Fixture copies: `basic`, `cyrillic`, `binary-search` (real), `clean`,
 * `lint-l001`, `lint-l012`, `lint-l015` (lowercase dirs). Originals are read-only.
 * Tests run sequentially: `deck_list` first (before any build), then builds.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { LAYOUT_IDS, readDeck } from '@prs/core';
import type { DeckService as DeckServiceType } from '@madteacher/dsh-presentation-studio/host';
import { UI_COMMAND_NAMES, registerRoutes, registerUiCommands } from '@madteacher/dsh-presentation-studio/host';
import {
  GUIDE_TOPICS,
  PROMPT_SECTION_NAME,
  PROMPT_SECTION_ORDER,
  PROMPT_TEXT,
  TOOL_NAMES,
  registerPresentationTools,
} from '@madteacher/dsh-presentation-studio/tools';
import { SELECTION_COMMAND, registerBridge } from '@madteacher/dsh-presentation-studio/bridge';

import type { FakeHost, ToolEnvelope } from './helpers';
import {
  callTool,
  copyDeck,
  copyLintDeck,
  errorOf,
  fakeAgent,
  fakeHostCtx,
  fixtureDeck,
  makeService,
  makeTempRoot,
  pdfPages,
  pngSize,
  toolMap,
} from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });

/** Exactly the SPEC §12 / T2.2 tool order. */
const EXPECTED_TOOL_NAMES = [
  'deck_list',
  'deck_create',
  'deck_manifest',
  'slide_read',
  'slide_create',
  'slide_patch',
  'slide_delete',
  'deck_reorder',
  'lint_run',
  'slide_render',
  'export_run',
  'guide_read',
  'ingest_prepare',
  'ingest_read',
  'outline_write',
  'theme_set',
  'highlight_set',
  'selection_get',
] as const;

const DECK_IDS = ['basic', 'binary-search', 'clean', 'cyrillic', 'lint-l001', 'lint-l012', 'lint-l015'] as const;
const DECK_SLIDES: Readonly<Record<(typeof DECK_IDS)[number], number>> = {
  basic: 15,
  'binary-search': 19,
  clean: 1,
  cyrillic: 8,
  'lint-l001': 1,
  'lint-l012': 1,
  'lint-l015': 1,
};

interface DeckListEntry {
  id: string;
  title: string;
  root: string;
  slides: number;
  lint: unknown;
  branch: unknown;
}

interface SlideElement {
  id: string;
  kind: string;
  slot?: string;
  locked: boolean;
  chars: number;
}

interface SlideDetail {
  id: string;
  index: number;
  file: string;
  layout: string;
  title: string;
  fragments: number;
  hasNotes: boolean;
  elements: SlideElement[];
  source?: string;
}

interface IssueView {
  slideId: string;
  rule: string;
  severity: string;
  message: string;
  elementId?: string;
}

let tempRoot = '';
let service: DeckServiceType;
let host: FakeHost;

/** Executes a tool from the map registered on the fake host ctx. */
async function call(name: string, args: unknown = {}): Promise<ToolEnvelope> {
  const tool = host.tools.get(name);
  if (tool === undefined) throw new Error(`tool ${name} is not registered on the fake ctx`);
  const exec = { agent: fakeAgent('contract-session'), signal: new AbortController().signal };
  return (await tool.execute(args, exec)) as unknown as ToolEnvelope;
}

/** Runs a UI command through the registered `ctx.commands` handler, parsing its JSON envelope. */
async function runUi(name: string, args: Record<string, unknown> = {}): Promise<ToolEnvelope> {
  const definition = host.commands.get(name);
  if (definition === undefined) throw new Error(`command ${name} is not registered on the fake ctx`);
  const agent = fakeAgent('ui-session');
  const result = await definition.handler({ agent, rawInput: JSON.stringify(args) });
  const env = JSON.parse(result.text) as ToolEnvelope;
  expect(result.kind, `${name}: kind mirrors the envelope ok`).toBe(env.ok ? 'success' : 'error');
  return env;
}

function listDecks(env: ToolEnvelope): DeckListEntry[] {
  expect(env.ok).toBe(true);
  if (!env.ok) throw new Error('deck_list failed');
  expect(Array.isArray(env['decks'])).toBe(true);
  return env['decks'] as DeckListEntry[];
}

function slideOf(env: ToolEnvelope): SlideDetail {
  expect(env.ok).toBe(true);
  if (!env.ok) throw new Error(`slide_read failed: ${env.error.code}`);
  return env['slide'] as SlideDetail;
}

beforeAll(() => {
  tempRoot = makeTempRoot('prs-plugin-');
  for (const name of ['basic', 'cyrillic', 'binary-search'] as const) copyDeck(fixtureDeck(name), tempRoot);
  for (const name of ['clean', 'L001', 'L012', 'L015'] as const) copyLintDeck(name, tempRoot);
  service = makeService(tempRoot);

  // The real plugin registration surface on a fake host ctx (no DSH process).
  host = fakeHostCtx();
  registerUiCommands(host.ctx, service);
  registerRoutes(host.ctx, service);
  registerPresentationTools(host.ctx, service);
  registerBridge(host.ctx, service);
});

afterAll(async () => {
  try {
    if (service !== undefined) await service.close();
  } finally {
    if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
  }
});

// Vitest 5.1.2 has no `describe.sequential`: tests of one file run sequentially in
// declaration order by default (no `concurrent`), which is exactly what the
// "deck_list before any build, then builds" order below needs.
describe('tools.contract (T2.1/T2.2 integration on fixtures)', () => {
  /* ---------------------------------------------------------------------- */
  /* 0. Registration surface via fake ctx                                    */
  /* ---------------------------------------------------------------------- */

  it('fake-ctx registrations: 18 tools, 6 UI commands + prs_selection_set, prompt section, busy listeners, no routes', () => {
    expect([...host.tools.keys()]).toEqual([...EXPECTED_TOOL_NAMES]);
    expect(TOOL_NAMES).toEqual([...EXPECTED_TOOL_NAMES]);
    expect([...toolMap(service).keys()]).toEqual([...EXPECTED_TOOL_NAMES]);
    expect([...host.commands.keys()].sort()).toEqual([...UI_COMMAND_NAMES, SELECTION_COMMAND].sort());
    expect(SELECTION_COMMAND).toBe('prs_selection_set');
    expect(host.sections).toEqual([{ name: PROMPT_SECTION_NAME, order: PROMPT_SECTION_ORDER, text: PROMPT_TEXT }]);
    expect(PROMPT_SECTION_NAME).toBe('presentation-studio');
    expect(PROMPT_SECTION_ORDER).toBe(9500);
    expect(host.listeners.get('api-session/status')).toHaveLength(1);
    expect(host.listeners.get('agent/disposed')).toHaveLength(1);
    // registerRoutes saw get('webServer') === null and registered nothing.
    expect(host.effectLabels.filter((label) => label.startsWith('prs: route '))).toEqual([]);
    expect(host.effectLabels).toContain('prs: busy status');
    expect(host.effectLabels).toContain('prs: selection command');
    expect(host.effectLabels.filter((label) => label.startsWith('prs: tool '))).toHaveLength(18);
  });

  /* ---------------------------------------------------------------------- */
  /* 1. Definitions and schemas                                              */
  /* ---------------------------------------------------------------------- */

  it('18 registered tools: descriptions, object schemas, output.render JSON roundtrip, ops/enums/width/targets', () => {
    const tools = [...host.tools.values()];
    expect(tools.map((tool) => tool.name)).toEqual([...EXPECTED_TOOL_NAMES]);
    for (const tool of tools) {
      expect(tool.description.length, `${tool.name} description`).toBeGreaterThanOrEqual(20);
      expect(tool.parameters['type'], `${tool.name} parameters.type`).toBe('object');
      expect(tool.parameters['additionalProperties'], `${tool.name} additionalProperties`).toBe(false);
      expect(Array.isArray(tool.parameters['required']), `${tool.name} required`).toBe(true);
      expect(tool.output.schema, `${tool.name} output.schema`).toEqual({ type: 'object' });
      const value = { ok: true, tool: tool.name, nested: { items: [1, 2, 3] } };
      const blocks = tool.output.render({}, value);
      expect(blocks, `${tool.name} output.render`).toEqual([{ type: 'text', text: JSON.stringify(value) }]);
      expect(JSON.parse(blocks[0]?.text ?? 'null'), `${tool.name} render roundtrip`).toEqual(value);
    }

    const properties = (name: string): Record<string, unknown> => {
      const value = host.tools.get(name)?.parameters['properties'];
      expect(typeof value, `${name}.properties`).toBe('object');
      return value as Record<string, unknown>;
    };

    // slide_patch.ops: 9 inlined ops (no $ref), minItems 1, closed variants.
    const ops = properties('slide_patch')['ops'] as Record<string, unknown>;
    expect(ops['type']).toBe('array');
    expect(ops['minItems']).toBe(1);
    const opsJson = JSON.stringify(ops);
    expect(opsJson).not.toContain('$ref');
    expect(opsJson).not.toContain('"definitions"');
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

    const layoutParam = properties('slide_create')['layout'] as { type?: unknown; enum?: unknown };
    expect(layoutParam.type).toBe('string');
    expect(layoutParam.enum).toEqual([...LAYOUT_IDS]);
    const topicParam = properties('guide_read')['topic'] as { type?: unknown; enum?: unknown };
    expect(topicParam.type).toBe('string');
    expect(topicParam.enum).toEqual([...GUIDE_TOPICS]);
    expect(GUIDE_TOPICS).toHaveLength(9);
    expect(properties('slide_render')['width']).toMatchObject({ type: 'integer', minimum: 1, maximum: 3840, default: 768 });
    // targets is an array of unique 'html' | 'pdf' items (the enum lives on `items`, as JSON Schema requires).
    expect(properties('export_run')['targets']).toMatchObject({
      type: 'array',
      minItems: 1,
      uniqueItems: true,
      items: { type: 'string', enum: ['html', 'pdf'] },
    });
  });

  /* ---------------------------------------------------------------------- */
  /* 2. deck_list — first, before any build                                  */
  /* ---------------------------------------------------------------------- */

  it('deck_list before any build: 7 fixture decks, slide counts, lint:null, roots inside temp, no build dirs', async () => {
    const env = await call('deck_list');
    const decks = listDecks(env);
    expect(decks.map((deck) => deck.id)).toEqual([...DECK_IDS]);
    if (!env.ok) throw new Error('deck_list failed');
    expect(env['decksRoot']).toBe(tempRoot);
    for (const deck of decks) {
      expect(deck.slides, deck.id).toBe(DECK_SLIDES[deck.id as (typeof DECK_IDS)[number]]);
      expect(deck.lint, deck.id).toBeNull();
      expect(deck.branch, deck.id).toBeNull();
      expect(deck.root, deck.id).toBe(join(tempRoot, deck.id));
      expect(deck.root.startsWith(tempRoot), deck.id).toBe(true);
      expect(typeof deck.title, deck.id).toBe('string');
      expect(deck.title.length, deck.id).toBeGreaterThan(0);
      expect(existsSync(join(tempRoot, deck.id, 'build')), `${deck.id}: deck_list must not build`).toBe(false);
    }
    expect(errorOf(await call('deck_list', { extra: 1 })).code).toBe('E400');
    expect(errorOf(await call('deck_list', null)).code).toBe('E400');
  });

  /* ---------------------------------------------------------------------- */
  /* 3. deck_manifest                                                        */
  /* ---------------------------------------------------------------------- */

  it('deck_manifest basic: manifest equals deck.json, 15 slides, lint {0,0}; E401/E407/E400; deck_list sees lint', async () => {
    const env = await call('deck_manifest', { deckId: 'basic' });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    const manifest = env['manifest'] as Record<string, unknown>;
    expect(manifest['id']).toBe('algorithms-intro');
    expect(manifest['slides']).toBe(15);
    expect((manifest['slides_detail'] as unknown[]).length).toBe(15);
    expect(manifest['lint']).toEqual({ errors: 0, warnings: 0 });

    const deckJsonPath = join(tempRoot, 'basic', 'deck.json');
    expect(existsSync(deckJsonPath)).toBe(true);
    const onDisk: unknown = JSON.parse(readFileSync(deckJsonPath, 'utf8'));
    expect(onDisk).toEqual(manifest);

    expect(errorOf(await call('deck_manifest', { deckId: 'missing' })).code).toBe('E401');
    expect(errorOf(await call('deck_manifest', { deckId: '../basic' })).code).toBe('E407');
    expect(errorOf(await call('deck_manifest', { deckId: 'basic', extra: 1 })).code).toBe('E400');

    const after = listDecks(await call('deck_list'));
    for (const deck of after) {
      expect(deck.lint, deck.id).toEqual(deck.id === 'basic' ? { errors: 0, warnings: 0 } : null);
    }
  });

  /* ---------------------------------------------------------------------- */
  /* 4. slide_read                                                           */
  /* ---------------------------------------------------------------------- */

  it('slide_read basic/cyrillic/binary-search: addressable elements, optional source, Cyrillic title, E401/E402/E400', async () => {
    const basic = await call('slide_read', { deckId: 'basic', slideId: 'why-algorithms' });
    const slide = slideOf(basic);
    expect(basic.ok).toBe(true);
    expect('source' in slide).toBe(false);
    expect(slide.source).toBeUndefined();
    expect(slide.id).toBe('why-algorithms');
    expect(slide.layout).toBe('bullets');
    expect(slide.elements.map((element) => [element.id, element.kind])).toEqual([
      ['title', 'heading'],
      ['bullets', 'list'],
      ['b1', 'list-item'],
      ['b2', 'list-item'],
      ['b3', 'list-item'],
      ['b4', 'list-item'],
      ['b5', 'list-item'],
    ]);
    expect(slide.elements.find((element) => element.id === 'title')).toMatchObject({ id: 'title', kind: 'heading', slot: 'title', locked: false });
    expect(slide.elements.find((element) => element.id === 'bullets')).toMatchObject({ id: 'bullets', kind: 'list', slot: 'bullets', locked: false });
    for (const element of slide.elements) {
      expect(element.chars, element.id).toBeGreaterThan(0);
      expect(element.locked, element.id).toBe(false);
    }

    // withSource: exact file bytes; Cyrillic title matches readDeck and contains Cyrillic letters.
    const cyrEnv = await call('slide_read', { deckId: 'cyrillic', slideId: 'why-search', withSource: true });
    const cyrSlide = slideOf(cyrEnv);
    const cyrSource = readFileSync(join(tempRoot, 'cyrillic', 'slides', '02-bullets.html'), 'utf8');
    expect(cyrSlide.source).toBe(cyrSource);
    expect(cyrSlide.elements.map((element) => [element.id, element.kind])).toEqual([
      ['title', 'heading'],
      ['bullets', 'list'],
      ['b1', 'list-item'],
      ['b2', 'list-item'],
      ['b3', 'list-item'],
      ['b4', 'list-item'],
    ]);
    const cyrLoaded = readDeck(join(tempRoot, 'cyrillic')).slides.find((item) => item.id === 'why-search');
    expect(cyrLoaded?.title).toBeTypeOf('string');
    expect(cyrSlide.title).toBe(cyrLoaded?.title);
    expect(cyrSlide.title).toMatch(/[А-Яа-яЁё]/);
    expect(cyrSlide.title).toContain('бинарный поиск');
    const cyrTitleFromFile = /<h2[^>]*data-id="title"[^>]*>([^<]+)<\/h2>/.exec(cyrSource)?.[1];
    expect(cyrSlide.title).toBe(cyrTitleFromFile);

    // binary-search (real fixture, no build): the first slide is readable.
    const bsDeck = readDeck(join(tempRoot, 'binary-search'));
    const bsFirst = bsDeck.slides[0];
    if (bsFirst === undefined) throw new Error('binary-search fixture has no slides');
    const bsSlide = slideOf(await call('slide_read', { deckId: 'binary-search', slideId: bsFirst.id }));
    expect(bsSlide.id).toBe(bsFirst.id);
    expect(bsSlide.title).toBe(bsFirst.title);
    expect(bsSlide.title.length).toBeGreaterThan(0);
    expect(bsSlide.elements.length).toBeGreaterThan(0);

    expect(errorOf(await call('slide_read', { deckId: 'missing', slideId: 'why-algorithms' })).code).toBe('E401');
    expect(errorOf(await call('slide_read', { deckId: 'basic', slideId: 'missing' })).code).toBe('E402');
    expect(errorOf(await call('slide_read', { deckId: '../basic', slideId: 'why-algorithms' })).code).toBe('E407');
    expect(errorOf(await call('slide_read', { deckId: 'basic', slideId: 'why-algorithms', withSource: 'yes' })).code).toBe('E400');
    expect(errorOf(await call('slide_read', { deckId: 'basic', slideId: 'why-algorithms', extra: 1 })).code).toBe('E400');
    expect(errorOf(await call('slide_read', { deckId: 'basic' })).code).toBe('E400');
  });

  /* ---------------------------------------------------------------------- */
  /* 5. slide_render                                                         */
  /* ---------------------------------------------------------------------- */

  it('slide_render basic: PNG 768x432 (default) and 320x180, E400/E402/E401, lint-l012 fails without a PNG or html', async () => {
    const env = await call('slide_render', { deckId: 'basic', slideId: 'why-algorithms' });
    expect(Object.keys(env).sort()).toEqual(['ok', 'pngPath']);
    expect('html' in env).toBe(false);
    if (!env.ok) throw new Error(`slide_render failed: ${env.error.code}`);
    const pngPath = env['pngPath'] as string;
    expect(pngPath).toBe(join(tempRoot, 'basic', 'build', 'render', 'why-algorithms-768.png'));
    expect(pngPath.startsWith(tempRoot)).toBe(true);
    expect(existsSync(pngPath)).toBe(true);
    expect(pngSize(readFileSync(pngPath))).toEqual({ width: 768, height: 432 });

    const env320 = await call('slide_render', { deckId: 'basic', slideId: 'why-algorithms', width: 320 });
    expect(Object.keys(env320).sort()).toEqual(['ok', 'pngPath']);
    if (!env320.ok) throw new Error(`slide_render width 320 failed: ${env320.error.code}`);
    const png320 = env320['pngPath'] as string;
    expect(png320).toBe(join(tempRoot, 'basic', 'build', 'render', 'why-algorithms-320.png'));
    expect(pngSize(readFileSync(png320))).toEqual({ width: 320, height: 180 });
    expect(readdirSync(join(tempRoot, 'basic', 'build', 'render')).sort()).toEqual(['why-algorithms-320.png', 'why-algorithms-768.png']);

    for (const width of [0, 5000, 1.5, '768']) {
      expect(errorOf(await call('slide_render', { deckId: 'basic', slideId: 'why-algorithms', width })).code, `width ${String(width)}`).toBe('E400');
    }
    expect(errorOf(await call('slide_render', { deckId: 'basic', slideId: 'missing' })).code).toBe('E402');
    expect(errorOf(await call('slide_render', { deckId: 'missing', slideId: 'why-algorithms' })).code).toBe('E401');
    expect(errorOf(await call('slide_render', { deckId: '../basic', slideId: 'why-algorithms' })).code).toBe('E407');
    expect(errorOf(await call('slide_render', { deckId: 'basic', slideId: 'why-algorithms', extra: 1 })).code).toBe('E400');
    expect(errorOf(await call('slide_render', { deckId: 'basic' })).code).toBe('E400');

    // lint-l012: compile error (actual E225) — no PNG for that slide, no html in the result.
    const l012Slide = readDeck(join(tempRoot, 'lint-l012')).slides[0];
    if (l012Slide === undefined) throw new Error('lint-l012 fixture has no slides');
    const bad = await call('slide_render', { deckId: 'lint-l012', slideId: l012Slide.id });
    expect(bad.ok).toBe(false);
    expect('html' in bad).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code === 'E225' || /^E6\d{2}$/.test(bad.error.code), `lint-l012 render code ${bad.error.code}`).toBe(true);
    expect(bad.error.message.length).toBeGreaterThan(0);
    expect(bad.error.message).not.toContain('Error:');
    expect(bad.error.message).not.toContain('    at ');
    const details = bad.error.details ?? {};
    const issues = details['issues'] as IssueView[] | undefined;
    expect(Array.isArray(issues)).toBe(true);
    expect(issues?.some((issue) => issue.rule === 'L012' && issue.severity === 'error')).toBe(true);
    expect(details['slideId']).toBe(l012Slide.id);
    expect(existsSync(join(tempRoot, 'lint-l012', 'build', 'render', `${l012Slide.id}-768.png`))).toBe(false);
    expect(existsSync(join(tempRoot, 'lint-l012', 'build', 'render'))).toBe(false);
  });

  /* ---------------------------------------------------------------------- */
  /* 6. lint_run                                                             */
  /* ---------------------------------------------------------------------- */

  it('lint_run: clean/basic {0,0}; L001 and L012 errors; slideIds filter keeps theme/tokens.css; E402/E400/E401', async () => {
    expect(await call('lint_run', { deckId: 'clean' })).toEqual({ ok: true, issues: [], summary: { errors: 0, warnings: 0 } });
    expect(await call('lint_run', { deckId: 'basic' })).toEqual({ ok: true, issues: [], summary: { errors: 0, warnings: 0 } });

    const l001 = await call('lint_run', { deckId: 'lint-l001' });
    expect(l001.ok).toBe(true);
    if (!l001.ok) return;
    const l001Issues = l001['issues'] as IssueView[];
    expect(l001Issues.some((issue) => issue.rule === 'L001' && issue.severity === 'error')).toBe(true);
    expect(l001['summary']).toMatchObject({ errors: 1, warnings: 0 });
    expect(l001Issues.filter((issue) => issue.severity === 'error')).toHaveLength(1);

    const l012 = await call('lint_run', { deckId: 'lint-l012' });
    expect(l012.ok).toBe(true);
    if (!l012.ok) return;
    const l012Issues = l012['issues'] as IssueView[];
    expect(l012Issues.some((issue) => issue.rule === 'L012' && issue.severity === 'error')).toBe(true);
    expect((l012['summary'] as { errors: number }).errors).toBeGreaterThanOrEqual(1);

    // Filter: basic has no issues; on lint-l015 the deck-level tokens issue survives the slide filter.
    const basicFiltered = await call('lint_run', { deckId: 'basic', slideIds: ['why-algorithms'] });
    expect(basicFiltered.ok).toBe(true);
    if (basicFiltered.ok) {
      const issues = basicFiltered['issues'] as IssueView[];
      expect(issues).toEqual([]);
      expect(issues.every((issue) => issue.slideId === 'why-algorithms' || issue.slideId === 'theme/tokens.css')).toBe(true);
    }
    const l015Slide = readDeck(join(tempRoot, 'lint-l015')).slides[0];
    if (l015Slide === undefined) throw new Error('lint-l015 fixture has no slides');
    const l015 = await call('lint_run', { deckId: 'lint-l015', slideIds: [l015Slide.id] });
    expect(l015.ok).toBe(true);
    if (l015.ok) {
      const issues = l015['issues'] as IssueView[];
      expect(issues.length).toBeGreaterThan(0);
      expect(issues.every((issue) => issue.slideId === l015Slide.id || issue.slideId === 'theme/tokens.css')).toBe(true);
      expect(issues.some((issue) => issue.rule === 'L015' && issue.slideId === 'theme/tokens.css')).toBe(true);
      expect((l015['summary'] as { errors: number }).errors).toBeGreaterThanOrEqual(1);
    }

    expect(errorOf(await call('lint_run', { deckId: 'basic', slideIds: ['missing'] })).code).toBe('E402');
    expect(errorOf(await call('lint_run', { deckId: 'basic', slideIds: [] })).code).toBe('E400');
    expect(errorOf(await call('lint_run', { deckId: 'basic', slideIds: ['a', 'a'] })).code).toBe('E400');
    expect(errorOf(await call('lint_run', { deckId: 'missing' })).code).toBe('E401');
    expect(errorOf(await call('lint_run', { deckId: 'basic', extra: 1 })).code).toBe('E400');
  });

  /* ---------------------------------------------------------------------- */
  /* 7. export_run                                                           */
  /* ---------------------------------------------------------------------- */

  it('export_run cyrillic: html+pdf (8 pages), html-only, pdf-only; lint-l001 E300 then allowErrors; E400/E401', async () => {
    const both = await call('export_run', { deckId: 'cyrillic', targets: ['html', 'pdf'] });
    expect(Object.keys(both).sort()).toEqual(['ok', 'pages', 'paths']);
    if (!both.ok) throw new Error(`export_run cyrillic failed: ${both.error.code}: ${both.error.message}`);
    const bothPaths = both['paths'] as string[];
    expect(bothPaths).toHaveLength(2);
    for (const file of bothPaths) {
      expect(existsSync(file), file).toBe(true);
      expect(file.startsWith(join(tempRoot, 'cyrillic', 'export'))).toBe(true);
    }
    expect(bothPaths[0]?.endsWith('.html')).toBe(true);
    expect(bothPaths[1]?.endsWith('.pdf')).toBe(true);
    expect(basename(bothPaths[0] ?? '')).toBe('cyrillic.html');
    expect(basename(bothPaths[1] ?? '')).toBe('cyrillic.pdf');
    expect(both['pages']).toBe(8);
    expect(pdfPages(readFileSync(bothPaths[1] ?? ''))).toBe(8);

    const htmlOnly = await call('export_run', { deckId: 'cyrillic', targets: ['html'] });
    if (!htmlOnly.ok) throw new Error(`export_run html-only failed: ${htmlOnly.error.code}`);
    const htmlPaths = htmlOnly['paths'] as string[];
    expect(htmlPaths).toHaveLength(1);
    expect(htmlPaths[0]?.endsWith('.html')).toBe(true);
    expect(basename(htmlPaths[0] ?? '')).toBe('cyrillic.html');
    expect(existsSync(htmlPaths[0] ?? '')).toBe(true);
    expect(htmlOnly['pages']).toBe(8);

    const pdfOnly = await call('export_run', { deckId: 'cyrillic', targets: ['pdf'] });
    if (!pdfOnly.ok) throw new Error(`export_run pdf-only failed: ${pdfOnly.error.code}`);
    const pdfPaths = pdfOnly['paths'] as string[];
    expect(pdfPaths).toHaveLength(1);
    expect(pdfPaths[0]?.endsWith('.pdf')).toBe(true);
    expect(basename(pdfPaths[0] ?? '')).toBe('cyrillic.pdf');
    expect(pdfOnly['pages']).toBe(8);
    expect(pdfPages(readFileSync(pdfPaths[0] ?? ''))).toBe(8);

    // lint-l001: without allowErrors the export is blocked with E300 and no export/ dir is created…
    const blocked = await call('export_run', { deckId: 'lint-l001', targets: ['html', 'pdf'] });
    expect(blocked.ok).toBe(false);
    expect('paths' in blocked).toBe(false);
    if (!blocked.ok) {
      expect(blocked.error.code).toBe('E300');
      expect(blocked.error.message.length).toBeGreaterThan(0);
      expect(blocked.error.message).not.toContain('Error:');
    }
    expect(existsSync(join(tempRoot, 'lint-l001', 'export'))).toBe(false);

    // …and allowErrors:true writes both targets, 1 page.
    const allowed = await call('export_run', { deckId: 'lint-l001', targets: ['html', 'pdf'], allowErrors: true });
    if (!allowed.ok) throw new Error(`export_run allowErrors failed: ${allowed.error.code}: ${allowed.error.message}`);
    const allowedPaths = allowed['paths'] as string[];
    expect(allowedPaths).toHaveLength(2);
    for (const file of allowedPaths) expect(existsSync(file), file).toBe(true);
    expect(basename(allowedPaths[0] ?? '')).toBe('lint-l001.html');
    expect(basename(allowedPaths[1] ?? '')).toBe('lint-l001.pdf');
    expect(allowed['pages']).toBe(1);
    expect(existsSync(join(tempRoot, 'lint-l001', 'export', 'lint-l001', 'lint-l001.html'))).toBe(true);
    expect(existsSync(join(tempRoot, 'lint-l001', 'export', 'lint-l001', 'lint-l001.pdf'))).toBe(true);

    expect(errorOf(await call('export_run', { deckId: 'cyrillic', targets: [] })).code).toBe('E400');
    expect(errorOf(await call('export_run', { deckId: 'cyrillic', targets: ['docx'] })).code).toBe('E400');
    expect(errorOf(await call('export_run', { deckId: 'cyrillic', targets: ['html', 'html'] })).code).toBe('E400');
    expect(errorOf(await call('export_run', { deckId: 'cyrillic', targets: ['html'], allowErrors: 'yes' })).code).toBe('E400');
    expect(errorOf(await call('export_run', { deckId: 'missing', targets: ['html'] })).code).toBe('E401');
  });

  /* ---------------------------------------------------------------------- */
  /* 8. UI commands through registered handlers (runUiCommand)              */
  /* ---------------------------------------------------------------------- */

  it('UI commands: open/render/lint/export/list/build succeed and return the expected payloads; traversal E407/E402', async () => {
    const opened = await runUi('prs_deck_open', { deckId: 'cyrillic' });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const deck = opened['deck'] as { id: string; slides: { id: string; thumbUrl: string | null }[]; lint: unknown; builtAt: string };
    expect(deck.id).toBe('cyrillic');
    expect(deck.slides).toHaveLength(8);
    expect(deck.lint).toEqual({ errors: 0, warnings: 0 });
    expect(deck.slides.map((slide) => slide.id)).toEqual([
      'title',
      'why-search',
      'complexity',
      'code-search',
      'operations',
      'how-search-works',
      'loop-vs-recursion',
      'takeaways',
    ]);
    for (const slide of deck.slides) {
      expect(slide.thumbUrl, slide.id).toMatch(/^\/presentation-studio\/thumbs\/cyrillic\/\d{2}\.png\?v=/);
    }
    expect(new Date(deck.builtAt).toISOString()).toBe(deck.builtAt);
    for (let index = 1; index <= 8; index += 1) {
      expect(existsSync(join(tempRoot, 'cyrillic', 'thumbnails', `${String(index).padStart(2, '0')}.png`))).toBe(true);
    }
    expect(existsSync(join(tempRoot, 'cyrillic', 'deck.json'))).toBe(true);

    const rendered = await runUi('prs_slide_render', { deckId: 'cyrillic', slideId: 'why-search' });
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      const html = rendered['html'] as string;
      expect(rendered['deckId']).toBe('cyrillic');
      expect(rendered['slideId']).toBe('why-search');
      expect(html).toContain('/presentation-studio/fonts/');
      expect(html).not.toContain('file://');
      expect(html).not.toMatch(/https?:\/\//);
      expect(html.length).toBeGreaterThan(1000);
    }

    const lint = await runUi('prs_lint_run', { deckId: 'cyrillic' });
    expect(lint.ok).toBe(true);
    if (lint.ok) expect(lint['summary']).toEqual({ errors: 0, warnings: 0 });

    const exported = await runUi('prs_export_run', { deckId: 'cyrillic', targets: ['html'] });
    expect(exported.ok).toBe(true);
    if (exported.ok) {
      const htmlUrl = exported['htmlUrl'] as string;
      expect(htmlUrl.startsWith('/presentation-studio/export/cyrillic/')).toBe(true);
      expect(htmlUrl).toBe('/presentation-studio/export/cyrillic/cyrillic/cyrillic.html');
      expect((exported['paths'] as string[])[0]?.endsWith('.html')).toBe(true);
      expect(existsSync((exported['paths'] as string[])[0] ?? '')).toBe(true);
      expect(exported['pages']).toBe(8);
    }

    const listed = await runUi('prs_decks_list', {});
    const decks = listDecks(listed);
    expect(decks.map((item) => item.id)).toEqual([...DECK_IDS]);
    if (listed.ok) expect(listed['decksRoot']).toBe(tempRoot);

    const rebuilt = await runUi('prs_deck_build', { deckId: 'cyrillic' });
    expect(rebuilt.ok).toBe(true);
    if (rebuilt.ok) {
      const deckView = rebuilt['deck'] as { id: string; slides: unknown[] };
      expect(deckView.id).toBe('cyrillic');
      expect(deckView.slides).toHaveLength(8);
    }

    // Traversal on deckId → E407; unknown slideId → E402; slideId '../x' is not a path → E402.
    expect(errorOf(await runUi('prs_slide_render', { deckId: '../x', slideId: 'why-search' })).code).toBe('E407');
    expect(errorOf(await runUi('prs_slide_render', { deckId: 'cyrillic', slideId: 'nope' })).code).toBe('E402');
    expect(errorOf(await runUi('prs_slide_render', { deckId: 'cyrillic', slideId: '../x' })).code).toBe('E402');
    expect(errorOf(await runUi('prs_deck_build', { deckId: 'missing' })).code).toBe('E401');
  });

  /* ---------------------------------------------------------------------- */
  /* 9. Canvas HTML image/font paths                                        */
  /* ---------------------------------------------------------------------- */

  it('canvas HTML rewrites image and font URLs to /presentation-studio routes only (growth.png; cyrillic has no assets)', async () => {
    const img = await runUi('prs_slide_render', { deckId: 'basic', slideId: 'growth-rates' });
    expect(img.ok).toBe(true);
    if (img.ok) {
      const html = img['html'] as string;
      expect(html).toContain('/presentation-studio/decks/basic/assets/growth.png');
      expect(html).not.toContain('file://');
      expect(html).not.toContain('../assets/');
      expect(html).not.toMatch(/https?:\/\//);
    }

    expect(existsSync(join(tempRoot, 'cyrillic', 'assets'))).toBe(false);
    const cyr = await runUi('prs_slide_render', { deckId: 'cyrillic', slideId: 'why-search' });
    expect(cyr.ok).toBe(true);
    if (cyr.ok) {
      const html = cyr['html'] as string;
      expect(html).toContain('/presentation-studio/fonts/');
      expect(html).not.toContain('file://');
      expect(html).not.toMatch(/https?:\/\//);
    }
  });

  /* ---------------------------------------------------------------------- */
  /* 10. guide_read                                                          */
  /* ---------------------------------------------------------------------- */

  it('guide_read: all 9 topics >=150 chars, chars===text.length, truncated:false; E404/E400; maxGuideChars 300 truncates', async () => {
    for (const topic of GUIDE_TOPICS) {
      const env = await call('guide_read', { topic });
      expect(env.ok, topic).toBe(true);
      if (!env.ok) continue;
      const text = env['text'] as string;
      expect(text.length, topic).toBeGreaterThanOrEqual(150);
      expect(env['chars'], topic).toBe(text.length);
      expect(env['truncated'], topic).toBe(false);
      expect(env['topic'], topic).toBe(topic);
    }
    const processGuide = await call('guide_read', { topic: 'process' });
    if (processGuide.ok) {
      const text = processGuide['text'] as string;
      for (const token of ['deck_manifest', 'lint_run', 'export_run']) expect(text, `process guide mentions ${token}`).toContain(token);
    }
    const layouts = await call('guide_read', { topic: 'layouts' });
    if (layouts.ok) {
      const text = layouts['text'] as string;
      expect(text).toContain('code-walk');
      expect(text).toContain('free');
    }
    const troubleshooting = await call('guide_read', { topic: 'troubleshooting' });
    if (troubleshooting.ok) {
      const text = troubleshooting['text'] as string;
      expect(text).toContain('L001');
      expect(text).toContain('L012');
    }

    expect(errorOf(await call('guide_read', { topic: 'nope' })).code).toBe('E404');
    expect(errorOf(await call('guide_read', {})).code).toBe('E400');
    expect(errorOf(await call('guide_read', { topic: 'process', extra: 1 })).code).toBe('E400');

    // Separate service with a small guide limit: truncation to exactly maxGuideChars incl. the ellipsis.
    const limited = makeService(tempRoot, { maxGuideChars: 300 });
    try {
      const env = await callTool(limited, 'guide_read', { topic: 'process' });
      expect(env.ok).toBe(true);
      if (env.ok) {
        const text = env['text'] as string;
        expect(env['truncated']).toBe(true);
        expect(text.length).toBe(300);
        expect(env['chars']).toBe(300);
        expect(text.endsWith('…')).toBe(true);
        expect(env['topic']).toBe('process');
      }
    } finally {
      await limited.close();
    }
  });

  /* ---------------------------------------------------------------------- */
  /* 11. theme_set                                                           */
  /* ---------------------------------------------------------------------- */

  it('theme_set: default ok without touching deck.yaml, dark E405, lint-l015 E219 with tokens.css unchanged, E401/E400', async () => {
    const yamlPath = join(tempRoot, 'basic', 'deck.yaml');
    const yamlBefore = readFileSync(yamlPath);
    expect(await call('theme_set', { deckId: 'basic', theme: 'default' })).toEqual({ ok: true });
    expect(readFileSync(yamlPath).equals(yamlBefore)).toBe(true);

    const dark = await call('theme_set', { deckId: 'basic', theme: 'dark' });
    expect(dark.ok).toBe(false);
    if (!dark.ok) {
      expect(dark.error.code).toBe('E405');
      expect(dark.error.message.length).toBeGreaterThan(0);
    }
    expect(readFileSync(yamlPath).equals(yamlBefore)).toBe(true);

    const tokensPath = join(tempRoot, 'lint-l015', 'theme', 'tokens.css');
    const tokensBefore = readFileSync(tokensPath);
    const invalid = await call('theme_set', { deckId: 'lint-l015', theme: 'default' });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe('E219');
      expect(invalid.error.message.length).toBeGreaterThan(0);
      expect(invalid.error.message).not.toContain('Error:');
    }
    expect(readFileSync(tokensPath).equals(tokensBefore)).toBe(true);

    expect(errorOf(await call('theme_set', { deckId: 'missing', theme: 'default' })).code).toBe('E401');
    expect(errorOf(await call('theme_set', { deckId: 'basic', theme: 'default', extra: 1 })).code).toBe('E400');
    // The dark check must not have rewritten deck.yaml even after the successful default call.
    expect(readFileSync(yamlPath).equals(yamlBefore)).toBe(true);
  });

  /* ---------------------------------------------------------------------- */
  /* 12. highlight_set / selection_get                                       */
  /* ---------------------------------------------------------------------- */

  it('selection_get: E408 before any selection, success after recording; highlight_set sets/clears with state untouched on errors', async () => {
    const fresh = makeService(tempRoot);
    try {
      expect(errorOf(await callTool(fresh, 'selection_get', {})).code).toBe('E408');
      expect(errorOf(await callTool(fresh, 'selection_get', { extra: 1 })).code).toBe('E400');
    } finally {
      await fresh.close();
    }

    // No selection was sent to the shared service yet: E408, not an empty selection.
    expect(errorOf(await call('selection_get', {})).code).toBe('E408');

    expect(await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title'] })).toEqual({ ok: true });
    const highlight = service.getState().highlights['basic'];
    expect(highlight).toMatchObject({ slideId: 'why-algorithms', elementIds: ['title'] });
    expect(typeof highlight?.at).toBe('number');
    expect(Number.isFinite(highlight?.at)).toBe(true);

    const beforeUnknown = service.getState();
    const unknown = await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title', 'ghost'] });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'E400', details: { unknown: ['ghost'] } } });
    expect(service.getState()).toEqual(beforeUnknown);

    expect(errorOf(await call('highlight_set', { deckId: 'basic', slideId: 'missing', elementIds: ['title'] })).code).toBe('E402');
    expect(errorOf(await call('highlight_set', { deckId: 'missing', slideId: 'x', elementIds: ['title'] })).code).toBe('E401');
    expect(errorOf(await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title'], extra: 1 })).code).toBe('E400');
    expect(errorOf(await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title', 'title'] })).code).toBe('E400');

    // Clearing removes the deck record; a later empty clear is still ok and keeps it absent.
    expect(await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: [] })).toEqual({ ok: true });
    expect(service.getState().highlights['basic']).toBeUndefined();
    expect(await call('highlight_set', { deckId: 'basic', slideId: 'why-algorithms', elementIds: [] })).toEqual({ ok: true });
    expect(service.getState().highlights['basic']).toBeUndefined();

    // selection_get success: the recorded selection is returned verbatim.
    const selection = { sessionId: 's1', deckId: 'basic', slideId: 'why-algorithms', elementIds: ['title'], at: 123 };
    service.recordSelection(selection);
    expect(await call('selection_get', {})).toEqual({ ok: true, selection });
  });

  /* ---------------------------------------------------------------------- */
  /* 13. Ingest tools (T3.3)                                                 */
  /* ---------------------------------------------------------------------- */

  it('ingest tools: real prepare/read/outline success, E400 shapes preserved, E500/E502/E504, E401/E407, writes only build/ingest of touched decks', async () => {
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

    // E400 shape checks are preserved (validate.ts is untouched; malformed args never reach core).
    expect(errorOf(await call('ingest_prepare', { source: { text: 'hello' } })).code).toBe('E400');
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'text', extra: 1 } })).code).toBe('E400');
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'bogus', text: 'x' } })).code).toBe('E400');
    expect(errorOf(await call('ingest_prepare', {})).code).toBe('E400');
    expect(errorOf(await call('ingest_prepare', { source: 'text' })).code).toBe('E400');

    // E500 (was E405 before T3.3): missing source field / whitespace text; E502 for an unreadable file; E401/E407 for deckId.
    expect(await call('ingest_prepare', { source: { kind: 'docx' } })).toMatchObject({
      ok: false,
      error: { code: 'E500', details: { reason: 'missing-field', field: 'path', kind: 'docx' } },
    });
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'text', text: '   ' } })).code).toBe('E500');
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'md', path: join(tempRoot, 'missing.md') } })).code).toBe('E502');
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'text', text: 'hello' }, deckId: 'missing' })).code).toBe('E401');
    expect(errorOf(await call('ingest_prepare', { source: { kind: 'text', text: 'hello' }, deckId: '../basic' })).code).toBe('E407');

    // Attach the same source to `basic`: cache hit (same id) + mirror + outline template + current.json.
    const attached = await call('ingest_prepare', { source: { kind: 'text', text: 'hello' }, deckId: 'basic' });
    expect(attached).toMatchObject({
      ok: true,
      ingestId,
      cached: true,
      path: join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'sections.json'),
    });
    expect(existsSync(join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'outline.md'))).toBe(true);
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', 'current.json'), 'utf8')).toBe(`{"ingestId":"${ingestId}"}\n`);

    // Read back: real id/idx 0 → "hello"; unknown id / out-of-range → E504 (was E405); bad id → E500; malformed → E400.
    const read = await call('ingest_read', { ingestId, sectionIdx: 0 });
    expect(read).toEqual({ ok: true, ingestId, sectionIdx: 0, title: 'hello', text: 'hello', chars: 5, totalChars: 5, truncated: false, sectionCount: 1 });
    const unknown = await call('ingest_read', { ingestId: 'x', sectionIdx: 0 });
    expect(unknown).toMatchObject({ ok: false, error: { code: 'E504', details: { ingestId: 'x' } } });
    expect(errorOf(await call('ingest_read', { ingestId, sectionIdx: 9 })).code).toBe('E504');
    expect(errorOf(await call('ingest_read', { ingestId: '../evil', sectionIdx: 0 })).code).toBe('E500');
    expect(errorOf(await call('ingest_read', { ingestId: 'x', sectionIdx: -1 })).code).toBe('E400');
    expect(errorOf(await call('ingest_read', { ingestId: 'x', sectionIdx: 1.5 })).code).toBe('E400');
    expect(errorOf(await call('ingest_read', { ingestId: '', sectionIdx: 0 })).code).toBe('E400');

    // outline_write on `basic` → the latest attached ingest dir; fallback on `cyrillic` (no ingest attached yet).
    const outline = await call('outline_write', { deckId: 'basic', markdown: '# Plan' });
    expect(outline).toEqual({ ok: true, path: join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'outline.md') });
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'outline.md'), 'utf8')).toBe('# Plan\n');
    const fallback = await call('outline_write', { deckId: 'cyrillic', markdown: '# План\n' });
    expect(fallback).toEqual({ ok: true, path: join(tempRoot, 'cyrillic', 'build', 'ingest', 'outline.md') });
    expect(errorOf(await call('outline_write', { deckId: 'basic', markdown: '' })).code).toBe('E400');
    expect(errorOf(await call('outline_write', { deckId: 'basic' })).code).toBe('E400');
    expect(errorOf(await call('outline_write', { deckId: 'missing', markdown: '# Plan' })).code).toBe('E401');
    expect(errorOf(await call('outline_write', { deckId: '../basic', markdown: '# Plan' })).code).toBe('E407');

    // Only the two touched decks have build/ingest; the others must stay clean.
    for (const id of DECK_IDS) {
      const ingestDir = join(tempRoot, id, 'build', 'ingest');
      if (id === 'basic' || id === 'cyrillic') expect(existsSync(ingestDir), `${id}: ingest output expected`).toBe(true);
      else expect(existsSync(ingestDir), `${id}: ingest must not write build/ingest`).toBe(false);
    }
  });

  /* ---------------------------------------------------------------------- */
  /* 14. deck_create (isolated temp root)                                    */
  /* ---------------------------------------------------------------------- */

  it('deck_create: contract-demo with slides, listed by deck_list, E205/E203/E400 on bad input', async () => {
    const createRoot = makeTempRoot('prs-plugin-create-');
    const createService = makeService(createRoot);
    try {
      const created = await callTool(createService, 'deck_create', { title: 'Contract Demo' });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created['deckId']).toBe('contract-demo');
      expect(created['root']).toBe(join(createRoot, 'contract-demo'));
      for (const file of ['deck.yaml', 'slides/01-title.html', 'slides/02-summary.html']) {
        expect(existsSync(join(createRoot, 'contract-demo', file)), file).toBe(true);
      }
      expect(readFileSync(join(createRoot, 'contract-demo', 'slides', '01-title.html'), 'utf8')).toContain('Contract Demo');
      expect(readdirSync(join(createRoot, 'contract-demo', 'slides')).sort()).toEqual(['01-title.html', '02-summary.html']);

      const listed = await callTool(createService, 'deck_list', {});
      expect(listed.ok).toBe(true);
      if (listed.ok) {
        const decks = listed['decks'] as DeckListEntry[];
        expect(decks.map((deck) => [deck.id, deck.slides])).toEqual([['contract-demo', 2]]);
        expect(decks[0]?.root).toBe(join(createRoot, 'contract-demo'));
      }

      const again = await callTool(createService, 'deck_create', { title: 'Contract Demo' });
      expect(again).toMatchObject({ ok: false, error: { code: 'E205' } });

      const cyr = await callTool(createService, 'deck_create', { title: 'Привет' });
      expect(cyr).toMatchObject({ ok: false, error: { code: 'E203' } });
      expect(existsSync(join(createRoot, 'привет'))).toBe(false);

      expect(errorOf(await callTool(createService, 'deck_create', { title: 'X', extra: 1 })).code).toBe('E400');
      expect(errorOf(await callTool(createService, 'deck_create', {})).code).toBe('E400');
      expect(errorOf(await callTool(createService, 'deck_create', { title: 'X', slug: '../evil' })).code).toBe('E204');
      expect(errorOf(await callTool(createService, 'deck_create', { title: 'X', theme: 'dark' })).code).toBe('E202');

      const only = await callTool(createService, 'deck_list', {});
      if (only.ok) expect((only['decks'] as DeckListEntry[]).map((deck) => deck.id)).toEqual(['contract-demo']);
    } finally {
      await createService.close();
      rmSync(createRoot, { recursive: true, force: true });
    }
  });
});
