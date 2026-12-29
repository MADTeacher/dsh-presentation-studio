/**
 * T3.3 §6: `ingest_prepare` / `ingest_read` / `outline_write` through the real
 * `DeckService` and `createPresentationTools` on temp copies of deck fixtures.
 * No DSH process, no model, no network, no Chromium.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { INGEST_LIMITS } from '@prs/core';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';
import { TOOL_NAMES, createPresentationTools } from '@madteacher/dsh-presentation-studio/tools';
import type { PresentationTool, ToolRunContext } from '@madteacher/dsh-presentation-studio/tools';

import { copyDeckFixture, fixtureSource, makeTempRoot } from './helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

type ToolEnvelope =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

const fakeExec: ToolRunContext = { agent: { id: 'core-ingest-test' }, signal: new AbortController().signal };

let tempRoot = '';
let service: DeckService;
let tools: Map<string, PresentationTool>;

async function call(name: string, args?: unknown): Promise<ToolEnvelope> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return (await tool.execute(args, fakeExec)) as ToolEnvelope;
}

function errorOf(env: ToolEnvelope): { code: string; message: string; details?: Record<string, unknown> } {
  if (env.ok) throw new Error('expected an error envelope, got ok');
  return env.error;
}

function listFiles(dir: string, base: string = dir): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(relative(base, full).split('\\').join('/'));
  }
  return out.sort();
}

function snapshotDir(dir: string): Map<string, Buffer> {
  return new Map(listFiles(dir).map((file) => [file, readFileSync(join(dir, file))]));
}

function mirrorSections(id: string, deck = 'basic'): string {
  return join(tempRoot, deck, 'build', 'ingest', id, 'sections.json');
}

beforeAll(() => {
  tempRoot = makeTempRoot('prs-ingest-tools-');
  copyDeckFixture('basic', tempRoot);
  copyDeckFixture('cyrillic', tempRoot);
  service = new DeckService({ decksRoot: tempRoot });
  tools = new Map(createPresentationTools(service).map((tool) => [tool.name, tool]));
});

afterAll(async () => {
  try {
    if (service !== undefined) await service.close();
  } finally {
    if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('ingest tool definitions (names, order, descriptions, schemas)', () => {
  it('keeps 18 tools in SPEC §12 order and the ingest schemas closed; descriptions are real (no stage 3 / E405)', () => {
    expect(TOOL_NAMES).toHaveLength(18);
    expect([...tools.keys()]).toEqual([...TOOL_NAMES]);
    expect(TOOL_NAMES.slice(12, 15)).toEqual(['ingest_prepare', 'ingest_read', 'outline_write']);

    const prepare = tools.get('ingest_prepare');
    const read = tools.get('ingest_read');
    const outline = tools.get('outline_write');
    expect(prepare?.description).toBe(
      'Extract text from md/docx/pdf/url/text, split it into sections and cache it under build/ingest. Returns {ingestId, sections:[{idx,title,chars}], path, cached}; pass deckId to attach it to a deck.',
    );
    expect(read?.description).toBe(
      'Read one cached ingest section (up to 8000 chars). Returns {ingestId, sectionIdx, title, text, chars, totalChars, truncated, sectionCount}.',
    );
    expect(outline?.description).toBe(
      'Write the deck plan markdown (one section per slide: layout id, title, key points) into build/ingest. Returns {path}.',
    );
    for (const tool of [prepare, read, outline]) {
      expect(tool?.description).not.toMatch(/stage 3|E405|not available/i);
      expect(tool?.parameters['type']).toBe('object');
      expect(tool?.parameters['additionalProperties']).toBe(false);
      expect(Array.isArray(tool?.parameters['required'])).toBe(true);
    }

    const prepareParams = prepare?.parameters as { properties: Record<string, Record<string, unknown>>; required: string[] };
    expect(Object.keys(prepareParams.properties)).toEqual(['source', 'deckId']);
    expect(prepareParams.required).toEqual(['source']);
    expect(prepareParams.properties['deckId']).toMatchObject({ type: 'string' });
    expect(prepareParams.properties['deckId']?.['description']).toContain("that deck's build/ingest");
    const source = prepareParams.properties['source'] as { properties: Record<string, Record<string, unknown>>; required: string[]; additionalProperties: boolean; description: string };
    expect(source.additionalProperties).toBe(false);
    expect(source.required).toEqual(['kind']);
    expect(Object.keys(source.properties)).toEqual(['kind', 'path', 'url', 'text']);
    expect(source.properties['kind']).toMatchObject({ type: 'string', enum: ['md', 'docx', 'pdf', 'url', 'text'] });
    expect(source.properties['kind']?.['description']).toBe('Source kind: md (also .txt), docx, pdf, url, or text; exactly one matching field is required.');
    expect(source.properties['path']?.['description']).toBe('File path for md/docx/pdf: absolute, or relative to the host process cwd.');
    expect(source.properties['url']).toMatchObject({ type: 'string', description: 'http(s) URL for kind url.' });
    expect(source.properties['text']).toMatchObject({ type: 'string', description: 'Inline source text for kind text.' });

    const readParams = read?.parameters as { properties: Record<string, Record<string, unknown>>; required: string[] };
    expect(Object.keys(readParams.properties)).toEqual(['ingestId', 'sectionIdx']);
    expect(readParams.required).toEqual(['ingestId', 'sectionIdx']);
    expect(readParams.properties['ingestId']).toMatchObject({ type: 'string', minLength: 1 });
    expect(readParams.properties['sectionIdx']).toMatchObject({ type: 'integer', minimum: 0 });

    const outlineParams = outline?.parameters as { properties: Record<string, Record<string, unknown>>; required: string[] };
    expect(Object.keys(outlineParams.properties)).toEqual(['deckId', 'markdown']);
    expect(outlineParams.required).toEqual(['deckId', 'markdown']);
    expect(outlineParams.properties['markdown']).toMatchObject({ type: 'string', minLength: 1 });
  });
});

describe('ingest_prepare through DeckService', () => {
  it('deckless prepare caches under <decksRoot>/.ingest (invisible to deck_list) and returns the expected shape', async () => {
    const beforeList = await call('deck_list');
    expect(beforeList.ok).toBe(true);

    const env = await call('ingest_prepare', { source: { kind: 'text', text: 'hello' } });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    expect(Object.keys(env)).toEqual(['ok', 'ingestId', 'sections', 'path', 'cached']);
    const ingestId = env['ingestId'] as string;
    expect(ingestId).toMatch(/^text-[0-9a-f]{16}$/);
    expect(env['sections']).toEqual([{ idx: 0, title: 'hello', chars: 5 }]);
    expect(env['cached']).toBe(false);
    expect(env['path']).toBe(join(tempRoot, '.ingest', ingestId, 'sections.json'));
    expect(existsSync(env['path'] as string)).toBe(true);
    expect(existsSync(join(tempRoot, 'basic', 'build'))).toBe(false);
    expect(existsSync(join(tempRoot, 'cyrillic', 'build'))).toBe(false);

    const listed = await call('deck_list');
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const decks = listed['decks'] as { id: string }[];
      expect(decks.map((deck) => deck.id)).toEqual(['basic', 'cyrillic']);
      expect(decks.map((deck) => deck.id)).not.toContain('.ingest');
    }

    // Repeat is a cache hit.
    const again = await call('ingest_prepare', { source: { kind: 'text', text: 'hello' } });
    expect(again).toMatchObject({ ok: true, ingestId, cached: true, path: env['path'] });
  });

  it('attached prepare (deckId: basic) returns the mirror path, writes mirror + template + current.json and does not touch deck sources', async () => {
    const slidesBefore = snapshotDir(join(tempRoot, 'basic', 'slides'));
    const yamlBefore = readFileSync(join(tempRoot, 'basic', 'deck.yaml'));
    const stateBefore = service.getState();

    const env = await call('ingest_prepare', { source: { kind: 'text', text: 'hello attached' }, deckId: 'basic' });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    const ingestId = env['ingestId'] as string;
    expect(ingestId).toMatch(/^text-[0-9a-f]{16}$/);
    expect(env['sections']).toEqual([{ idx: 0, title: 'hello attached', chars: 14 }]);
    expect(env['cached']).toBe(false);
    const mirror = mirrorSections(ingestId);
    expect(env['path']).toBe(mirror);
    expect(existsSync(mirror)).toBe(true);
    expect(readFileSync(mirror).equals(readFileSync(join(tempRoot, '.ingest', ingestId, 'sections.json')))).toBe(true);
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', ingestId, 'outline.md'), 'utf8')).toBe('');
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', 'current.json'), 'utf8')).toBe(`{"ingestId":"${ingestId}"}\n`);

    expect(snapshotDir(join(tempRoot, 'basic', 'slides'))).toEqual(slidesBefore);
    expect(readFileSync(join(tempRoot, 'basic', 'deck.yaml')).equals(yamlBefore)).toBe(true);
    expect(existsSync(join(tempRoot, 'basic', 'deck.json'))).toBe(false);
    expect(service.getState()).toEqual(stateBefore);
  });

  it('attaching Markdown (md) material splits by headings and moves current.json; a repeat is cached:true and keeps the outline', async () => {
    const md = fixtureSource('lecture-notes.md');
    const env = await call('ingest_prepare', { source: { kind: 'md', path: md }, deckId: 'basic' });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    const id = env['ingestId'] as string;
    expect(id).toMatch(/^md-[0-9a-f]{16}$/);
    expect(env['sections']).toHaveLength(6);
    expect((env['sections'] as { title: string }[]).map((s) => s.title)).toContain('Удвоение ёмкости');
    expect(env['path']).toBe(mirrorSections(id));
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', 'current.json'), 'utf8')).toBe(`{"ingestId":"${id}"}\n`);

    // Write an outline into the latest ingest dir, then prepare the same source again.
    const plan = '# План лекции\n\n## Слайд 1 — Динамические массивы\n- layout: bullets\n- Source: Динамические массивы\n';
    const outlined = await call('outline_write', { deckId: 'basic', markdown: plan });
    expect(outlined).toEqual({ ok: true, path: join(tempRoot, 'basic', 'build', 'ingest', id, 'outline.md') });
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', id, 'outline.md'), 'utf8')).toBe(plan);

    const again = await call('ingest_prepare', { source: { kind: 'md', path: md }, deckId: 'basic' });
    expect(again).toMatchObject({ ok: true, ingestId: id, cached: true, path: mirrorSections(id) });
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', id, 'outline.md'), 'utf8')).toBe(plan);
  });

  it('E400 for malformed shapes (validator unchanged), E500/E501/E502 from core for bad sources, E401/E407 for bad deckId before any write', async () => {
    // E400 — shape errors stay in validate.ts and never reach core (the old expectations are preserved).
    for (const args of [
      {},
      { source: 'text' },
      { source: { text: 'hello' } },
      { source: { kind: 'text', extra: 1 } },
      { source: { kind: 'bogus', text: 'x' } },
      { source: { kind: 'text', text: 'x' }, extra: 1 },
      { source: { kind: 'text', text: 'x' }, deckId: 7 },
      { source: { kind: 'text', text: 5 } },
    ]) {
      const env = await call('ingest_prepare', args);
      expect(env.ok, JSON.stringify(args)).toBe(false);
      expect(errorOf(env).code, JSON.stringify(args)).toBe('E400');
      expect(errorOf(env).code).not.toBe('E405');
    }
    expect(errorOf(await call('ingest_prepare', null)).code).toBe('E400');

    // E500 — valid shape, invalid source semantics (was E405 for `{kind:'docx'}` before T3.3).
    const docxNoPath = await call('ingest_prepare', { source: { kind: 'docx' } });
    expect(docxNoPath).toMatchObject({ ok: false, error: { code: 'E500', details: { reason: 'missing-field', field: 'path', kind: 'docx' } } });

    const expectError = async (args: unknown, code: string, reason?: string): Promise<void> => {
      const env = await call('ingest_prepare', args);
      expect(env.ok, JSON.stringify(args)).toBe(false);
      const error = errorOf(env);
      expect(error.code, JSON.stringify(args)).toBe(code);
      expect(error.code).not.toBe('E405');
      if (reason !== undefined) expect(error.details?.['reason'], JSON.stringify(args)).toBe(reason);
      expect(error.message).not.toContain('    at ');
    };
    await expectError({ source: { kind: 'text', text: '   ' } }, 'E500', 'empty-text');
    await expectError({ source: { kind: 'md', text: '# x' } }, 'E500', 'field-mismatch');
    await expectError({ source: { kind: 'md', path: fixtureSource('article.html') } }, 'E500', 'extension');
    await expectError({ source: { kind: 'md', path: join(tempRoot, 'missing.md') } }, 'E502', 'read-failed');
    await expectError({ source: { kind: 'docx', path: fixtureSource('broken.docx') } }, 'E502', 'docx-unreadable');
    await expectError({ source: { kind: 'pdf', path: fixtureSource('blank.pdf') } }, 'E502', 'empty-text');
    await expectError({ source: { kind: 'text', text: 'a'.repeat(INGEST_LIMITS.MAX_TEXT_CHARS + 1) } }, 'E501', undefined);

    // E401/E407 for deckId — resolved before prepareIngest, so nothing is cached or mirrored.
    const ingestEntriesBefore = readdirSync(join(tempRoot, '.ingest')).sort();
    const basicBefore = snapshotDir(join(tempRoot, 'basic', 'build'));
    await expectError({ source: { kind: 'text', text: 'never written' }, deckId: 'missing' }, 'E401', undefined);
    await expectError({ source: { kind: 'text', text: 'never written' }, deckId: '../basic' }, 'E407', undefined);
    await expectError({ source: { kind: 'text', text: 'never written' }, deckId: 'not a slug' }, 'E407', undefined);
    expect(readdirSync(join(tempRoot, '.ingest')).sort()).toEqual(ingestEntriesBefore);
    expect(snapshotDir(join(tempRoot, 'basic', 'build'))).toEqual(basicBefore);
  });
});

describe('ingest_read through DeckService', () => {
  it('reads a real id/idx 0 ("hello"), falls back to the deck mirror, and returns E504/E500 as specified', async () => {
    const prepared = await call('ingest_prepare', { source: { kind: 'text', text: 'hello' }, deckId: 'basic' });
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    const ingestId = prepared['ingestId'] as string;

    const stateBefore = service.getState();
    const read = await call('ingest_read', { ingestId, sectionIdx: 0 });
    expect(read).toEqual({
      ok: true,
      ingestId,
      sectionIdx: 0,
      title: 'hello',
      text: 'hello',
      chars: 5,
      totalChars: 5,
      truncated: false,
      sectionCount: 1,
    });
    expect(service.getState()).toEqual(stateBefore);

    // Remove the canonical cache → read still works from basic/build/ingest/<id>/sections.json.
    rmSync(join(tempRoot, '.ingest', ingestId), { recursive: true, force: true });
    const fromMirror = await call('ingest_read', { ingestId, sectionIdx: 0 });
    expect(fromMirror).toMatchObject({ ok: true, ingestId, text: 'hello', sectionCount: 1 });
    expect(existsSync(join(tempRoot, '.ingest', ingestId))).toBe(false); // read wrote nothing

    // Unknown id / out-of-range section → E504.
    expect(await call('ingest_read', { ingestId: 'text-0000000000000000', sectionIdx: 0 })).toMatchObject({
      ok: false,
      error: { code: 'E504', details: { ingestId: 'text-0000000000000000' } },
    });
    expect(await call('ingest_read', { ingestId, sectionIdx: 3 })).toMatchObject({
      ok: false,
      error: { code: 'E504', details: { ingestId, sectionIdx: 3, sectionCount: 1 } },
    });
    // 'x' is a syntactically valid id → not found (E504), not E405.
    expect(errorOf(await call('ingest_read', { ingestId: 'x', sectionIdx: 0 })).code).toBe('E504');
    // Invalid id → E500.
    for (const badId of ['../basic', 'a/b', '', 'UPPER']) {
      const error = errorOf(await call('ingest_read', { ingestId: badId, sectionIdx: 0 }));
      expect(error.code, badId).toBe(badId === '' ? 'E400' : 'E500');
      if (badId !== '') expect(error.details?.['reason']).toBe('invalid-ingest-id');
    }

    // E400 shape errors are preserved (validate.ts).
    for (const args of [
      null,
      {},
      { ingestId: 'x' },
      { sectionIdx: 0 },
      { ingestId: 'x', sectionIdx: -1 },
      { ingestId: 'x', sectionIdx: 1.5 },
      { ingestId: 'x', sectionIdx: '0' },
      { ingestId: 'x', sectionIdx: 0, extra: 1 },
    ]) {
      const env = await call('ingest_read', args);
      expect(env.ok, JSON.stringify(args)).toBe(false);
      expect(errorOf(env).code, JSON.stringify(args)).toBe('E400');
      expect(errorOf(env).code).not.toBe('E405');
    }
  });
});

describe('outline_write through DeckService', () => {
  it('writes into the latest attached ingest dir, falls back without one, and leaves slides/deck.yaml/deck.json untouched on every path', async () => {
    // `basic` currently has the md ingest attached (from the previous describe): latest dir is used.
    const current = JSON.parse(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', 'current.json'), 'utf8')) as { ingestId: string };
    const slidesBefore = snapshotDir(join(tempRoot, 'basic', 'slides'));
    const yamlBefore = readFileSync(join(tempRoot, 'basic', 'deck.yaml'));

    const plan = '# План\n\n## Слайд 1 — title\n- layout: title\n- Source: Конспект\n';
    const written = await call('outline_write', { deckId: 'basic', markdown: plan });
    expect(written).toEqual({ ok: true, path: join(tempRoot, 'basic', 'build', 'ingest', current.ingestId, 'outline.md') });
    expect(readFileSync(join(tempRoot, 'basic', 'build', 'ingest', current.ingestId, 'outline.md'), 'utf8')).toBe(plan);
    expect(existsSync(join(tempRoot, 'basic', 'build', 'ingest', 'outline.md'))).toBe(false);
    expect(snapshotDir(join(tempRoot, 'basic', 'slides'))).toEqual(slidesBefore);
    expect(readFileSync(join(tempRoot, 'basic', 'deck.yaml')).equals(yamlBefore)).toBe(true);
    expect(existsSync(join(tempRoot, 'basic', 'deck.json'))).toBe(false);

    // `cyrillic` has no ingest attached → fallback build/ingest/outline.md.
    const cyrSlidesBefore = snapshotDir(join(tempRoot, 'cyrillic', 'slides'));
    const fallback = await call('outline_write', { deckId: 'cyrillic', markdown: '# План без ingest\n' });
    expect(fallback).toEqual({ ok: true, path: join(tempRoot, 'cyrillic', 'build', 'ingest', 'outline.md') });
    expect(readFileSync(join(tempRoot, 'cyrillic', 'build', 'ingest', 'outline.md'), 'utf8')).toBe('# План без ingest\n');
    expect(snapshotDir(join(tempRoot, 'cyrillic', 'slides'))).toEqual(cyrSlidesBefore);
    expect(existsSync(join(tempRoot, 'cyrillic', 'deck.json'))).toBe(false);
  });

  it('E400 for malformed args, E401/E407 for bad deckId, E500/E501 from core; failures write nothing', async () => {
    for (const args of [null, {}, { deckId: 'basic' }, { markdown: '# x' }, { deckId: 'basic', markdown: '' }, { deckId: 'basic', markdown: 3 }, { deckId: 'basic', markdown: '# x', extra: 1 }]) {
      const env = await call('outline_write', args);
      expect(env.ok, JSON.stringify(args)).toBe(false);
      expect(errorOf(env).code, JSON.stringify(args)).toBe('E400');
    }
    const whitespace = errorOf(await call('outline_write', { deckId: 'basic', markdown: '   \n\t ' }));
    expect(whitespace.code).toBe('E500');
    expect(whitespace.details?.['reason']).toBe('empty-markdown');
    const nul = errorOf(await call('outline_write', { deckId: 'basic', markdown: '# a\u0000b' }));
    expect(nul.code).toBe('E500');
    expect(nul.details?.['reason']).toBe('nul-byte');
    const tooLong = errorOf(await call('outline_write', { deckId: 'basic', markdown: 'a'.repeat(INGEST_LIMITS.MAX_OUTLINE_CHARS + 1) }));
    expect(tooLong.code).toBe('E501');
    expect(tooLong.details).toEqual({ limit: 'outline-chars', actual: INGEST_LIMITS.MAX_OUTLINE_CHARS + 1, max: INGEST_LIMITS.MAX_OUTLINE_CHARS });

    // Bad deckId: E401/E407 before any write.
    const before = snapshotDir(join(tempRoot, 'basic', 'build'));
    expect(errorOf(await call('outline_write', { deckId: 'missing', markdown: '# x' })).code).toBe('E401');
    expect(errorOf(await call('outline_write', { deckId: '../basic', markdown: '# x' })).code).toBe('E407');
    expect(snapshotDir(join(tempRoot, 'basic', 'build'))).toEqual(before);
  });
});

describe('cross-cutting: no E405 for ingest, tool surface and service state stay intact', () => {
  it('never returns E405 for any ingest tool call and keeps the 18-tool list unchanged', async () => {
    const calls: [string, unknown][] = [
      ['ingest_prepare', { source: { kind: 'docx' } }],
      ['ingest_prepare', { source: { kind: 'url', url: 'http://127.0.0.1/' } }],
      ['ingest_read', { ingestId: 'text-0000000000000000', sectionIdx: 0 }],
      ['outline_write', { deckId: 'missing', markdown: '# x' }],
      ['outline_write', { deckId: 'basic', markdown: '   ' }],
    ];
    for (const [name, args] of calls) {
      const env = await call(name, args);
      expect(env.ok).toBe(false);
      expect(errorOf(env).code).not.toBe('E405');
    }
    expect([...tools.keys()]).toEqual([...TOOL_NAMES]);
    expect(createPresentationTools(service).map((tool) => tool.name)).toEqual([...TOOL_NAMES]);
    expect(TOOL_NAMES).toHaveLength(18);

    // The URL guard is reached through the tool too (E503, not E405).
    const blocked = errorOf(await call('ingest_prepare', { source: { kind: 'url', url: 'http://127.0.0.1/' } }));
    expect(blocked.code).toBe('E503');
    expect(blocked.details?.['reason']).toBe('blocked-address');

    // Nothing new appeared outside `.ingest` / `build/ingest` for deck sources.
    expect(listFiles(join(tempRoot, 'basic')).filter((file) => file.startsWith('build/') && !file.startsWith('build/ingest/'))).toEqual([]);
    expect(existsSync(join(tempRoot, 'basic', 'deck.json'))).toBe(false);
  });

  it('does not create build/ingest for decks that were never used and leaves ingest cache files intact', async () => {
    // Only basic (attached + outline) and cyrillic (fallback outline) have build/ingest.
    expect(existsSync(join(tempRoot, 'basic', 'build', 'ingest'))).toBe(true);
    expect(existsSync(join(tempRoot, 'cyrillic', 'build', 'ingest'))).toBe(true);
    // `.ingest` has directories only for real prepared ids.
    const entries = readdirSync(join(tempRoot, '.ingest'), { withFileTypes: true });
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.isDirectory()).toBe(true);
      expect(entry.name).toMatch(/^(md|docx|pdf|url|text)-[0-9a-f]{16}$/);
      expect(existsSync(join(tempRoot, '.ingest', entry.name, 'sections.json'))).toBe(true);
      expect(readdirSync(join(tempRoot, '.ingest', entry.name))).toEqual(['sections.json']);
    }
  });
});
