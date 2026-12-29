/**
 * T2.5 — slide mutations of T2.2 on temp copies of `fixtures/decks/cyrillic`
 * (and `fixtures/lint/clean` for deleting the only slide): `slide_create`,
 * `slide_patch` (valid + lint, rollback of E012/E013/E016/E019/E400/E401/E402),
 * `slide_delete` (dense renumbering, delete the only slide), `deck_reorder`
 * (reverse order, bytes/ids preserved, invalid permutations) and cache
 * invalidation (`openDeck` → `slide_create` → `renderSlide` → `openDeck`).
 *
 * Every test gets a fresh temp root (`beforeEach`/`afterEach`), so tests are
 * independent. Chromium is touched only by the valid `slide_patch` (lint after
 * the patch) and the cache test. Covers T2.2 criteria 5–8, 10, 11 and T2.5 §6.
 */
import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readDeck } from '@prs/core';
import type { DeckService as DeckServiceType } from '@madteacher/dsh-presentation-studio/host';
import type { PresentationTool } from '@madteacher/dsh-presentation-studio/tools';

import type { ToolEnvelope } from './helpers';
import { copyDeck, copyLintDeck, errorOf, fakeAgent, fixtureDeck, makeService, makeTempRoot, toolMap } from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const DECK = 'cyrillic';
const WHY_SEARCH_FILE = join('slides', '02-bullets.html');

let tempRoot = '';
let service: DeckServiceType;
let tools: Map<string, PresentationTool>;

/** Executes a tool from the per-test `toolMap(service)`. */
async function call(name: string, args: unknown = {}): Promise<ToolEnvelope> {
  const tool = tools.get(name);
  if (tool === undefined) throw new Error(`tool ${name} is not in toolMap(service)`);
  return (await tool.execute(args, { agent: fakeAgent('ops-session'), signal: new AbortController().signal })) as unknown as ToolEnvelope;
}

interface SlideSnapshot {
  readonly ids: string[];
  readonly files: string[];
  readonly sources: Map<string, string>;
}

function deckSnapshot(): SlideSnapshot {
  const deck = readDeck(join(tempRoot, DECK));
  return {
    ids: deck.slides.map((slide) => slide.id),
    files: deck.slides.map((slide) => slide.file),
    sources: new Map(deck.slides.map((slide) => [slide.id, slide.source])),
  };
}

/** `slides/<name>` → bytes for one deck, sorted by name. */
function slidesSnapshot(deckId = DECK): Map<string, Buffer> {
  const dir = join(tempRoot, deckId, 'slides');
  return new Map(readdirSync(dir).sort().map((name) => [name, readFileSync(join(dir, name))]));
}

function slideFiles(deckId = DECK): string[] {
  return readdirSync(join(tempRoot, deckId, 'slides')).sort();
}

function expectSameSlides(before: Map<string, Buffer>, deckId = DECK): void {
  const after = slidesSnapshot(deckId);
  expect([...after.keys()], `${deckId}: slide files unchanged`).toEqual([...before.keys()]);
  for (const [name, bytes] of before) {
    expect(after.get(name)?.equals(bytes), `${deckId}/${name}: bytes unchanged`).toBe(true);
  }
}

function deckIdFromReadDeck(deckId: string): string[] {
  return readDeck(join(tempRoot, deckId)).slides.map((slide) => slide.id);
}

beforeEach(() => {
  tempRoot = makeTempRoot('prs-plugin-ops-');
  copyDeck(fixtureDeck(DECK), tempRoot);
  service = makeService(tempRoot);
  tools = toolMap(service);
});

afterEach(async () => {
  try {
    if (service !== undefined) await service.close();
  } finally {
    if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
  }
});

describe('slide_create (T2.2 §5)', () => {
  it('inserts after why-search: id/file/source, dense renumbering, old ids and bytes preserved', async () => {
    const before = deckSnapshot();
    expect(before.ids).toEqual(['title', 'why-search', 'complexity', 'code-search', 'operations', 'how-search-works', 'loop-vs-recursion', 'takeaways']);
    expect(before.files).toEqual([
      'slides/01-title.html',
      'slides/02-bullets.html',
      'slides/03-formula.html',
      'slides/04-code.html',
      'slides/05-table.html',
      'slides/06-steps.html',
      'slides/07-comparison.html',
      'slides/08-free.html',
    ]);

    const env = await call('slide_create', { deckId: DECK, after: 'why-search', layout: 'two-col', title: 'Contract create' });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    expect(Object.keys(env).sort()).toEqual(['file', 'ok', 'slideId', 'source']);
    expect(env['slideId']).toBe('contract-create');
    expect(env['file']).toBe('slides/03-contract-create.html');
    const source = env['source'] as string;
    expect(source).toBe(readFileSync(join(tempRoot, DECK, 'slides', '03-contract-create.html'), 'utf8'));
    expect(source).toContain('layout: two-col');
    expect(source).toContain('id: contract-create');
    expect(source).toContain('data-id="title"');
    expect(source).toContain('<h2 data-slot="title" data-id="title">Contract create</h2>');

    // 9 files on disk; every old slide was renumbered densely and kept its id.
    expect(slideFiles()).toEqual([
      '01-title.html',
      '02-bullets.html',
      '03-contract-create.html',
      '04-formula.html',
      '05-code.html',
      '06-table.html',
      '07-steps.html',
      '08-comparison.html',
      '09-free.html',
    ]);
    expect(existsSync(join(tempRoot, DECK, 'slides', '03-formula.html'))).toBe(false);
    expect(existsSync(join(tempRoot, DECK, 'slides', '08-free.html'))).toBe(false);

    const after = deckSnapshot();
    expect(after.ids).toEqual([
      'title',
      'why-search',
      'contract-create',
      'complexity',
      'code-search',
      'operations',
      'how-search-works',
      'loop-vs-recursion',
      'takeaways',
    ]);
    expect(after.files).toEqual([
      'slides/01-title.html',
      'slides/02-bullets.html',
      'slides/03-contract-create.html',
      'slides/04-formula.html',
      'slides/05-code.html',
      'slides/06-table.html',
      'slides/07-steps.html',
      'slides/08-comparison.html',
      'slides/09-free.html',
    ]);
    // Content of every old slide (by id) is byte-for-byte the pre-operation snapshot.
    for (const id of before.ids) {
      expect(after.sources.get(id), `${id}: source unchanged`).toBe(before.sources.get(id));
    }
    for (const file of after.files) {
      const slide = readDeck(join(tempRoot, DECK)).slides.find((item) => item.file === file);
      if (slide === undefined) throw new Error(`no slide for ${file}`);
      if (slide.id === 'contract-create') {
        expect(readFileSync(join(tempRoot, DECK, file), 'utf8'), `${file}: new slide bytes`).toBe(source);
        continue;
      }
      const oldSource = before.sources.get(slide.id);
      if (oldSource === undefined) throw new Error(`${slide.id}: old source is missing from the snapshot`);
      expect(readFileSync(join(tempRoot, DECK, file), 'utf8'), `${file}: on-disk bytes`).toBe(oldSource);
    }

    expect(service.getState().lastOperation).toMatchObject({ op: 'slide_create', deckId: DECK, ok: true });
  });

  it('unknown after → E402, unknown layout → E200, newline title → E202: no file changes', async () => {
    const before = slidesSnapshot();
    expect(errorOf(await call('slide_create', { deckId: DECK, after: 'missing', layout: 'two-col' })).code).toBe('E402');
    expectSameSlides(before);
    expect(errorOf(await call('slide_create', { deckId: DECK, layout: 'nope' })).code).toBe('E200');
    expectSameSlides(before);
    const bad = await call('slide_create', { deckId: DECK, layout: 'two-col', title: 'a\nb' });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error.code).toBe('E202');
      expect(bad.error.message.length).toBeGreaterThan(0);
    }
    expectSameSlides(before);
    expect(errorOf(await call('slide_create', { deckId: 'missing', layout: 'two-col' })).code).toBe('E401');
    expect(errorOf(await call('slide_create', { deckId: '../x', layout: 'two-col' })).code).toBe('E407');
    expect(errorOf(await call('slide_create', { deckId: DECK, layout: '' })).code).toBe('E400');
    expectSameSlides(before);
  });

  it('a Cyrillic-only title gets the layout id (`two-col`) as the slide id', async () => {
    const env = await call('slide_create', { deckId: DECK, layout: 'two-col', title: 'Привет' });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    expect(env['slideId']).toBe('two-col');
    expect(env['file']).toBe('slides/09-two-col.html');
    expect(env['source']).toContain('id: two-col');
    expect(env['source']).toContain('layout: two-col');
    expect(env['source']).toContain('title: Привет');
    expect(env['source']).toContain('<h2 data-slot="title" data-id="title">Привет</h2>');
    const ids = deckIdFromReadDeck(DECK);
    expect(ids).toHaveLength(9);
    expect(ids.at(-1)).toBe('two-col');
  });

  it('two title-less two-col slides on a fresh copy get two-col, then two-col-2', async () => {
    const first = await call('slide_create', { deckId: DECK, layout: 'two-col' });
    const second = await call('slide_create', { deckId: DECK, layout: 'two-col' });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    if (!first.ok || !second.ok) return;
    expect(first['slideId']).toBe('two-col');
    expect(first['file']).toBe('slides/09-two-col.html');
    expect(second['slideId']).toBe('two-col-2');
    expect(second['file']).toBe('slides/10-two-col-2.html');
    expect(slideFiles()).toHaveLength(10);
    expect(deckIdFromReadDeck(DECK).slice(-2)).toEqual(['two-col', 'two-col-2']);
  });
});

describe('slide_patch (T2.2 §6)', () => {
  it('valid replaceElement + setFrontMatter: file === source, lint is clean, slide_read sees both changes', async () => {
    const path = join(tempRoot, DECK, WHY_SEARCH_FILE);
    const original = readFileSync(path);
    const newHeading = '<h2 data-slot="title" data-id="title">Новый заголовок</h2>';
    const env = await call('slide_patch', {
      deckId: DECK,
      slideId: 'why-search',
      ops: [{ op: 'replaceElement', elementId: 'title', html: newHeading }],
    });
    expect(env.ok).toBe(true);
    if (!env.ok) return;
    expect(Object.keys(env).sort()).toEqual(['lint', 'ok', 'source']);
    expect('lintUnavailable' in env).toBe(false);
    const source = env['source'] as string;
    expect(source).toContain(newHeading);
    // The old <h2> is gone; the old title still lives in the front matter (replaceElement only swaps the element).
    expect(source).not.toContain('>Зачем нужен бинарный поиск</h2>');
    expect(source).toContain('title: Зачем нужен бинарный поиск\n');
    expect(readFileSync(path, 'utf8')).toBe(source);
    expect(readFileSync(path).equals(original)).toBe(false);

    const lint = env['lint'] as { errors: number; warnings: number; issues: { slideId: string; rule: string }[] };
    expect(typeof lint.errors).toBe('number');
    expect(typeof lint.warnings).toBe('number');
    expect(Array.isArray(lint.issues)).toBe(true);
    expect(lint.errors).toBe(0);
    for (const issue of lint.issues) {
      expect(['why-search', 'theme/tokens.css'], `issue ${issue.rule}`).toContain(issue.slideId);
    }

    // slide_read sees the new heading text (element chars) and the source.
    const afterReplace = await call('slide_read', { deckId: DECK, slideId: 'why-search', withSource: true });
    expect(afterReplace.ok).toBe(true);
    if (afterReplace.ok) {
      const slide = afterReplace['slide'] as { source: string; elements: { id: string; chars: number }[]; title: string };
      expect(slide.source).toContain(newHeading);
      expect(slide.elements.find((element) => element.id === 'title')?.chars).toBe('Новый заголовок'.length);
      expect(slide.title).toBe('Зачем нужен бинарный поиск');
    }

    // setFrontMatter title: front matter title changes, the <h2> stays byte-for-byte the same.
    const fm = await call('slide_patch', {
      deckId: DECK,
      slideId: 'why-search',
      ops: [{ op: 'setFrontMatter', key: 'title', value: 'Новое имя' }],
    });
    expect(fm.ok).toBe(true);
    if (!fm.ok) return;
    const fmSource = fm['source'] as string;
    expect(fmSource).toContain('\ntitle: Новое имя\n');
    expect(fmSource).toContain(newHeading);
    expect(fmSource).not.toContain('>Зачем нужен бинарный поиск</h2>');
    expect(readFileSync(path, 'utf8')).toBe(fmSource);
    expect((fm['lint'] as { errors: number }).errors).toBe(0);

    const read = await call('slide_read', { deckId: DECK, slideId: 'why-search' });
    expect(read.ok).toBe(true);
    if (read.ok) {
      const slide = read['slide'] as { title: string; elements: { id: string; chars: number }[] };
      expect(slide.title).toBe('Новое имя');
      expect(slide.elements.find((element) => element.id === 'title')?.chars).toBe('Новый заголовок'.length);
    }

    // ops: [] → E400 and the file is not touched.
    const beforeEmpty = slidesSnapshot();
    expect(errorOf(await call('slide_patch', { deckId: DECK, slideId: 'why-search', ops: [] })).code).toBe('E400');
    expectSameSlides(beforeEmpty);
  });

  it('rolls back on E012/E019/E013/E016 and validates E400/E401/E402: the file stays byte-for-byte unchanged', async () => {
    const before = slidesSnapshot();
    const path = join(tempRoot, DECK, WHY_SEARCH_FILE);
    const original = readFileSync(path);

    const missingElement = await call('slide_patch', {
      deckId: DECK,
      slideId: 'why-search',
      ops: [{ op: 'replaceElement', elementId: 'nope', html: '<p data-id="x">x</p>' }],
    });
    expect(missingElement).toMatchObject({ ok: false, error: { code: 'E012' } });
    expect(readFileSync(path).equals(original)).toBe(true);

    const forbidden = await call('slide_patch', {
      deckId: DECK,
      slideId: 'why-search',
      ops: [{ op: 'replaceElement', elementId: 'title', html: '<marquee data-id="x">x</marquee>' }],
    });
    expect(forbidden.ok).toBe(false);
    if (!forbidden.ok) {
      expect(forbidden.error.code).toBe('E019');
      expect(forbidden.error.message.length).toBeGreaterThan(0);
      const details = forbidden.error.details ?? {};
      const errors = details['errors'] as { rule: string; severity: string; slideId?: string }[] | undefined;
      expect(Array.isArray(errors)).toBe(true);
      expect((errors ?? []).length).toBeGreaterThan(0);
      expect((errors ?? []).some((issue) => issue.rule === 'L012' && issue.severity === 'error')).toBe(true);
    }
    expect(readFileSync(path).equals(original)).toBe(true);

    // setLocked is allowed only in `free`; why-search is `bullets`.
    expect(
      errorOf(await call('slide_patch', { deckId: DECK, slideId: 'why-search', ops: [{ op: 'setLocked', elementId: 'title', locked: true }] })).code,
    ).toBe('E013');
    expect(readFileSync(path).equals(original)).toBe(true);

    // insertElement into an undeclared slot → core E016.
    expect(
      errorOf(
        await call('slide_patch', {
          deckId: DECK,
          slideId: 'why-search',
          ops: [{ op: 'insertElement', slot: 'nope', html: '<p data-id="p1">p</p>' }],
        }),
      ).code,
    ).toBe('E016');
    expect(readFileSync(path).equals(original)).toBe(true);

    expect(
      errorOf(await call('slide_patch', { deckId: DECK, slideId: 'missing', ops: [{ op: 'setFrontMatter', key: 'title', value: 'x' }] })).code,
    ).toBe('E402');
    expect(errorOf(await call('slide_patch', { deckId: 'missing', slideId: 'why-search', ops: [{ op: 'setFrontMatter', key: 'title', value: 'x' }] })).code).toBe('E401');
    expect(errorOf(await call('slide_patch', { deckId: '../x', slideId: 'why-search', ops: [{ op: 'setFrontMatter', key: 'title', value: 'x' }] })).code).toBe('E407');
    expect(errorOf(await call('slide_patch', { deckId: DECK, slideId: 'why-search', ops: 'x' })).code).toBe('E400');
    expect(errorOf(await call('slide_patch', { deckId: DECK, slideId: 'why-search', ops: [] })).code).toBe('E400');
    expect(errorOf(await call('slide_patch', { deckId: DECK, slideId: 'why-search', ops: [42] })).code).toBe('E400');
    expectSameSlides(before);
    expect(readFileSync(path).equals(original)).toBe(true);
  });
});

describe('slide_delete (T2.2 §7)', () => {
  it('deletes why-search, renumbers 03..08 → 02..07, keeps ids/bytes; a second delete is E402 without changes', async () => {
    const before = deckSnapshot();
    expect(before.ids).toHaveLength(8);
    const env = await call('slide_delete', { deckId: DECK, slideId: 'why-search' });
    expect(env).toEqual({ ok: true });

    expect(slideFiles()).toEqual([
      '01-title.html',
      '02-formula.html',
      '03-code.html',
      '04-table.html',
      '05-steps.html',
      '06-comparison.html',
      '07-free.html',
    ]);
    expect(existsSync(join(tempRoot, DECK, 'slides', '02-bullets.html'))).toBe(false);

    const after = deckSnapshot();
    expect(after.ids).toEqual(['title', 'complexity', 'code-search', 'operations', 'how-search-works', 'loop-vs-recursion', 'takeaways']);
    expect(after.ids).not.toContain('why-search');
    for (const id of after.ids) {
      expect(after.sources.get(id), `${id}: source unchanged`).toBe(before.sources.get(id));
    }
    for (const file of after.files) {
      const slide = readDeck(join(tempRoot, DECK)).slides.find((item) => item.file === file);
      if (slide === undefined) throw new Error(`no slide for ${file}`);
      expect(readFileSync(join(tempRoot, DECK, file), 'utf8'), `${file}: on-disk bytes`).toBe(before.sources.get(slide.id));
    }
    expect(after.files).toEqual([
      'slides/01-title.html',
      'slides/02-formula.html',
      'slides/03-code.html',
      'slides/04-table.html',
      'slides/05-steps.html',
      'slides/06-comparison.html',
      'slides/07-free.html',
    ]);

    const snapshot = slidesSnapshot();
    expect(errorOf(await call('slide_delete', { deckId: DECK, slideId: 'why-search' })).code).toBe('E402');
    expectSameSlides(snapshot);
    expect(errorOf(await call('slide_delete', { deckId: 'missing', slideId: 'title' })).code).toBe('E401');
    expect(errorOf(await call('slide_delete', { deckId: DECK, slideId: 'title', extra: 1 })).code).toBe('E400');
    expectSameSlides(snapshot);
  });

  it('deleting the only slide of `clean` succeeds: 0 files, slides/ kept, deck still readable', async () => {
    copyLintDeck('clean', tempRoot);
    const cleanIds = deckIdFromReadDeck('clean');
    expect(cleanIds).toHaveLength(1);
    const onlyId = cleanIds[0];
    if (onlyId === undefined) throw new Error('clean fixture must have one slide');

    expect(await call('slide_delete', { deckId: 'clean', slideId: onlyId })).toEqual({ ok: true });
    expect(existsSync(join(tempRoot, 'clean', 'slides'))).toBe(true);
    expect(slideFiles('clean')).toEqual([]);
    expect(deckIdFromReadDeck('clean')).toEqual([]);
    expect(existsSync(join(tempRoot, 'clean', 'deck.yaml'))).toBe(true);

    expect(errorOf(await call('slide_delete', { deckId: 'clean', slideId: onlyId })).code).toBe('E402');
    expect(slideFiles('clean')).toEqual([]);
  });
});

describe('deck_reorder (T2.2 §8)', () => {
  it('reverses the deck: files use the old slugs, ids/bytes/deck.yaml are preserved, invalid orders are E400', async () => {
    const before = deckSnapshot();
    const yamlPath = join(tempRoot, DECK, 'deck.yaml');
    const yamlBefore = readFileSync(yamlPath);
    const order = [...before.ids].reverse();
    expect(order).toHaveLength(8);

    expect(await call('deck_reorder', { deckId: DECK, order })).toEqual({ ok: true });

    expect(slideFiles()).toEqual([
      '01-free.html',
      '02-comparison.html',
      '03-steps.html',
      '04-table.html',
      '05-code.html',
      '06-formula.html',
      '07-bullets.html',
      '08-title.html',
    ]);
    const after = deckSnapshot();
    expect(after.ids).toEqual(order);
    expect(after.files).toEqual([
      'slides/01-free.html',
      'slides/02-comparison.html',
      'slides/03-steps.html',
      'slides/04-table.html',
      'slides/05-code.html',
      'slides/06-formula.html',
      'slides/07-bullets.html',
      'slides/08-title.html',
    ]);
    // Every slide's bytes equal the source of the same id before the reorder.
    for (const id of order) {
      expect(after.sources.get(id), `${id}: source unchanged`).toBe(before.sources.get(id));
    }
    for (const file of after.files) {
      const slide = readDeck(join(tempRoot, DECK)).slides.find((item) => item.file === file);
      if (slide === undefined) throw new Error(`no slide for ${file}`);
      expect(readFileSync(join(tempRoot, DECK, file), 'utf8'), `${file}: on-disk bytes`).toBe(before.sources.get(slide.id));
    }
    expect(readFileSync(yamlPath).equals(yamlBefore)).toBe(true);

    // Invalid permutations: missing id, duplicate, unknown id, [] and non-array — all E400, files untouched.
    const snapshot = slidesSnapshot();
    const invalidOrders: [string, unknown, 'expected' | 'param'][] = [
      ['missing id', order.slice(0, 7), 'expected'],
      ['duplicate id', [order[0], ...order.slice(0, 7)], 'expected'],
      ['unknown id', [...order.slice(0, 7), 'nope'], 'expected'],
      ['empty', [], 'expected'],
      ['non-array', 'title', 'param'],
    ];
    for (const [name, value, detail] of invalidOrders) {
      const env = await call('deck_reorder', { deckId: DECK, order: value });
      expect(env.ok, name).toBe(false);
      if (!env.ok) {
        expect(env.error.code, name).toBe('E400');
        expect(env.error.message.length, name).toBeGreaterThan(0);
        if (detail === 'expected') {
          expect(env.error.details?.['expected'], name).toEqual(order);
        } else {
          expect(env.error.details?.['param'], name).toBe('order');
        }
      }
      expectSameSlides(snapshot);
      expect(readFileSync(yamlPath).equals(yamlBefore), name).toBe(true);
    }
    expect(errorOf(await call('deck_reorder', { deckId: 'missing', order })).code).toBe('E401');
    expectSameSlides(snapshot);
  });

  it('the identity order is a successful no-op', async () => {
    const before = deckSnapshot();
    const snapshot = slidesSnapshot();
    expect(await call('deck_reorder', { deckId: DECK, order: before.ids })).toEqual({ ok: true });
    expectSameSlides(snapshot);
    expect(deckSnapshot().ids).toEqual(before.ids);
  });
});

describe('cache invalidation (T2.1/T2.2)', () => {
  it('openDeck(8) → slide_create → renderSlide sees the new slide → openDeck(9) → deck.json.slides === 9', async () => {
    const first = await service.openDeck(DECK);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect((first['deck'] as { slides: unknown[] }).slides).toHaveLength(8);

    const created = await call('slide_create', { deckId: DECK, after: 'why-search', layout: 'two-col', title: 'Cache check' });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created['slideId']).toBe('cache-check');

    // renderSlide must not reuse the stale 8-slide build: the new slide renders with its title.
    const rendered = await service.renderSlide({ deckId: DECK, slideId: 'cache-check' });
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(rendered.html).toContain('Cache check');
      expect(rendered.html).toContain('data-id="title"');
      expect(rendered.slideId).toBe('cache-check');
    } else {
      throw new Error(`renderSlide of the created slide failed: ${rendered.error.code}: ${rendered.error.message}`);
    }

    const second = await service.openDeck(DECK);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    const deck = second['deck'] as { id: string; slides: { id: string }[] };
    expect(deck.id).toBe(DECK);
    expect(deck.slides).toHaveLength(9);
    expect(deck.slides.map((slide) => slide.id)).toContain('cache-check');

    const deckJson = JSON.parse(readFileSync(join(tempRoot, DECK, 'deck.json'), 'utf8')) as { slides: number; slides_detail: unknown[] };
    expect(deckJson.slides).toBe(9);
    expect(deckJson.slides_detail).toHaveLength(9);
    expect(existsSync(join(tempRoot, DECK, 'thumbnails', '09.png'))).toBe(true);
  });
});
