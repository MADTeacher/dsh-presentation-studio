/**
 * Host-service contract checks (T2.1; T2.4/T2.5 extended the unit layer to the
 * full T2.1 contract on temp copies of `basic`/`cyrillic`).
 *
 * First block (fast, no browser): Config, resolveSafeFile, envelopes,
 * listDecks/readSlide, state/revision, runUiCommand validation + busy E403
 * without disk changes, registerUiCommands/registerRoutes.
 * T2.5 additions: createDeck (files/E202–E205), openDeck/getManifest/thumbnails
 * on Chromium (one lazy engine for the file), readSlide element kinds on
 * cyrillic, and read-only UI commands under busy (mutations stay E403).
 *
 * Covers T2.1 criteria 3, 4, 5, 10, 11 and T2.5 §4.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  Config,
  DEFAULT_CONFIG,
  DeckService,
  HostError,
  PRS_ERROR_CODES,
  UI_COMMAND_NAMES,
  fail,
  ok,
  registerRoutes,
  registerUiCommands,
  resolveDecksRoot,
  resolveSafeBaseDir,
  resolveSafeFile,
  runUiCommand,
  toEnvelope,
} from '@madteacher/dsh-presentation-studio/host';

import { makeService, makeTempRoot } from './helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

/** `runUiCommand` is typed with the default `{ok:true}` payload; the tests read the real payload fields. */
type UiEnvelope =
  | { ok: true; [key: string]: unknown }
  | { ok: false; error: { code: string; message: string; details?: Record<string, unknown> } };

const REPO_ROOT = fileURLToPath(new URL('../../../..', import.meta.url));
const FIXTURES = join(REPO_ROOT, 'fixtures');

let tempRoot = '';
let service: DeckService;

beforeAll(() => {
  tempRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'prs-host-service-')));
  cpSync(join(FIXTURES, 'decks', 'basic'), join(tempRoot, 'basic'), { recursive: true });
  cpSync(join(FIXTURES, 'decks', 'cyrillic'), join(tempRoot, 'cyrillic'), { recursive: true });
  mkdirSync(join(tempRoot, 'junk'), { recursive: true });
  writeFileSync(join(tempRoot, 'note.txt'), 'not a deck\n');
  service = new DeckService({ decksRoot: tempRoot });
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
});

describe('Config (T2.1 criterion 3)', () => {
  it('empty config yields defaults; explicit values are normalized; input is not mutated', () => {
    expect(DEFAULT_CONFIG).toEqual({
      decksRoot: '~/Documents/decks',
      allowErrors: false,
      maxGuideChars: 8000,
      maxSelectionElements: 64,
      versioning: true,
    });
    for (const input of [undefined, null, {}]) {
      expect(Config['~standard'].validate(input)).toEqual({ value: DEFAULT_CONFIG });
    }
    const input = { decksRoot: '~/decks', allowErrors: true, maxGuideChars: 1000, maxSelectionElements: 10, versioning: false };
    const snapshot = JSON.stringify(input);
    expect(Config['~standard'].validate(input)).toEqual({
      value: { decksRoot: join(homedir(), 'decks'), allowErrors: true, maxGuideChars: 1000, maxSelectionElements: 10, versioning: false },
    });
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(resolveDecksRoot('~/x')).toBe(join(homedir(), 'x'));
    expect(resolveDecksRoot('relative/dir')).toBe(join(process.cwd(), 'relative', 'dir'));
  });

  it('reports issues for unknown keys, wrong types and out-of-range values', () => {
    for (const bad of [{ extra: 1 }, { maxGuideChars: 5 }, { maxSelectionElements: 0 }, { allowErrors: 'yes' }, { versioning: 'yes' }, { decksRoot: '' }, 'str', 42, []]) {
      const result = Config['~standard'].validate(bad);
      expect('issues' in result, JSON.stringify(bad)).toBe(true);
      if ('issues' in result) {
        expect(result.issues.length).toBeGreaterThan(0);
        expect(typeof result.issues[0]?.message).toBe('string');
      }
    }
    const extra = Config['~standard'].validate({ extra: 1 });
    expect('issues' in extra && extra.issues[0]?.path).toEqual(['extra']);
  });
});

describe('resolveSafeFile (T2.1 criterion 11)', () => {
  it('accepts an existing file inside the base and rejects traversal, absolute paths and symlink escapes', () => {
    const base = mkdtempSync(join(tmpdir(), 'prs-safe-base-'));
    const outside = mkdtempSync(join(tmpdir(), 'prs-safe-outside-'));
    try {
      mkdirSync(join(base, 'sub'), { recursive: true });
      writeFileSync(join(base, 'a.txt'), 'a');
      writeFileSync(join(outside, 'a.txt'), 'secret');
      expect(resolveSafeFile(base, 'a.txt')).toBe(join(base, 'a.txt'));
      for (const rel of ['../a.txt', '/etc/passwd', 'C:\\Windows\\win.ini', 'a/../../b', '', '.', '..', '..%2f..', '%2e%2e/a.txt', 'sub', 'missing.txt', 'a\0.txt']) {
        expect(resolveSafeFile(base, rel), rel).toBeNull();
      }
      const link = join(base, 'link');
      symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
      expect(resolveSafeFile(base, 'link/a.txt')).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('envelopes (T2.1 §2)', () => {
  it('ok/fail/toEnvelope keep plugin and core E-codes', () => {
    expect(ok({ a: 1 })).toEqual({ ok: true, a: 1 });
    expect(ok()).toEqual({ ok: true });
    expect(fail('E400', 'bad', { param: 'x' })).toEqual({ ok: false, error: { code: 'E400', message: 'bad', details: { param: 'x' } } });
    expect(toEnvelope(new HostError('E407', 'no', { a: 1 }))).toEqual({ ok: false, error: { code: 'E407', message: 'no', details: { a: 1 } } });
    const core = Object.assign(new Error('deck broken'), { code: 'E022', file: 'slides/01-x.html', line: 2, column: 3, details: { id: 'x' } });
    expect(toEnvelope(core)).toEqual({
      ok: false,
      error: { code: 'E022', message: 'deck broken', file: 'slides/01-x.html', line: 2, column: 3, details: { id: 'x' } },
    });
    expect(toEnvelope(new Error('boom'))).toEqual({ ok: false, error: { code: 'E410', message: 'внутренняя ошибка: boom' } });
    expect(PRS_ERROR_CODES.BUSY).toBe('E403');
    expect(PRS_ERROR_CODES.INTERNAL).toBe('E410');
  });
});

describe('listDecks / readSlide (T2.1 criterion 4)', () => {
  it('missing decksRoot → empty list; the root directory is not created', () => {
    const missing = join(tempRoot, 'no-such-root');
    const local = new DeckService({ decksRoot: missing });
    expect(local.listDecks()).toEqual({ ok: true, decks: [], decksRoot: missing });
    expect(existsSync(missing)).toBe(false);
  });

  it('lists only real decks sorted by id; junk and files are skipped; lint is null before a build', () => {
    const listed = service.listDecks();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.decks.map((deck) => deck.id)).toEqual(['basic', 'cyrillic']);
    expect(listed.decksRoot).toBe(tempRoot);
    expect(listed.decks[0]).toMatchObject({ id: 'basic', slides: 15, lint: null, branch: null, root: join(tempRoot, 'basic') });
    expect(listed.decks[1]).toMatchObject({ id: 'cyrillic', slides: 8, lint: null, branch: null, root: join(tempRoot, 'cyrillic') });
  });

  it('readSlide returns addressable elements, optional source and E401/E402/E407', () => {
    const basic = service.readSlide({ deckId: 'basic', slideId: 'why-algorithms' });
    expect(basic.ok).toBe(true);
    if (basic.ok) {
      expect(basic.slide.source).toBeUndefined();
      expect(basic.slide.elements.map((el) => el.id)).toEqual(['title', 'bullets', 'b1', 'b2', 'b3', 'b4', 'b5']);
      expect(basic.slide.elements.find((el) => el.id === 'title')).toMatchObject({ kind: 'heading', slot: 'title', locked: false });
      expect(basic.slide.elements.find((el) => el.id === 'b1')).toMatchObject({ kind: 'list-item', locked: false });
      for (const el of basic.slide.elements) expect(el.chars).toBeGreaterThan(0);
    }
    const cyr = service.readSlide({ deckId: 'cyrillic', slideId: 'why-search', withSource: true });
    expect(cyr.ok).toBe(true);
    if (cyr.ok) {
      expect(cyr.slide.source).toBe(readFileSync(join(tempRoot, 'cyrillic', 'slides', '02-bullets.html'), 'utf8'));
      expect(cyr.slide.elements.map((el) => el.id)).toEqual(['title', 'bullets', 'b1', 'b2', 'b3', 'b4']);
    }
    expect(service.readSlide({ deckId: 'cyrillic', slideId: 'missing' })).toMatchObject({ ok: false, error: { code: 'E402' } });
    expect(service.readSlide({ deckId: 'missing', slideId: 'x' })).toMatchObject({ ok: false, error: { code: 'E401' } });
    expect(service.readSlide({ deckId: '../x', slideId: 'x' })).toMatchObject({ ok: false, error: { code: 'E407' } });
  });
});

describe('state (T2.1 criterion 11)', () => {
  it('revision grows on selection/busy/highlight/lastOperation; snapshots are deep copies', () => {
    const initial = service.getState();
    expect(initial).toMatchObject({ currentDeckId: null, currentSlideId: null, selection: null, highlights: {}, busy: {}, lastOperation: null });

    const selection = { sessionId: 's1', deckId: 'cyrillic', slideId: 'why-search', elementIds: ['title'], at: 1 };
    service.recordSelection(selection);
    expect(service.getSelection()).toEqual(selection);
    const afterSelection = service.getState().revision;
    expect(afterSelection).toBeGreaterThan(initial.revision);

    service.setBusy('s1', true);
    expect(service.isBusy('s1')).toBe(true);
    expect(service.getState().busy['s1']).toBe(true);
    const afterBusy = service.getState().revision;
    expect(afterBusy).toBeGreaterThan(afterSelection);
    service.setBusy('s1', true);
    expect(service.getState().revision).toBe(afterBusy);
    service.setBusy('s1', false);
    expect(service.isBusy('s1')).toBe(false);
    expect(service.getState().busy['s1']).toBe(false);

    expect(service.setHighlight({ deckId: 'cyrillic', slideId: 'why-search', elementIds: ['title', 'bullets'] })).toEqual({ ok: true });
    expect(service.getState().highlights['cyrillic']).toMatchObject({ slideId: 'why-search', elementIds: ['title', 'bullets'] });
    expect(service.getState().revision).toBeGreaterThan(afterBusy);

    const beforeBad = service.getState();
    const bad = service.setHighlight({ deckId: 'cyrillic', slideId: 'why-search', elementIds: ['nope'] });
    expect(bad).toMatchObject({ ok: false, error: { code: 'E400' } });
    if (!bad.ok) expect(bad.error.details?.['unknown']).toEqual(['nope']);
    expect(service.getState()).toEqual(beforeBad);
    expect(service.setHighlight({ deckId: 'cyrillic', slideId: 'missing', elementIds: ['title'] })).toMatchObject({ ok: false, error: { code: 'E402' } });
    expect(service.setHighlight({ deckId: 'missing', slideId: 'x', elementIds: ['title'] })).toMatchObject({ ok: false, error: { code: 'E401' } });
    expect(service.setHighlight({ deckId: 'cyrillic', slideId: 'why-search', elementIds: [] })).toEqual({ ok: true });
    expect(service.getState().highlights['cyrillic']).toBeUndefined();

    const beforeNote = service.getState().revision;
    service.noteOperation({ op: 'unit_op', deckId: 'cyrillic', ok: false, errorCode: 'E400' });
    expect(service.getState().revision).toBeGreaterThan(beforeNote);
    expect(service.getState().lastOperation).toMatchObject({ op: 'unit_op', deckId: 'cyrillic', ok: false, errorCode: 'E400' });

    const snapshot = service.getState();
    snapshot.highlights['x'] = { slideId: 'y', elementIds: ['z'], at: 0 };
    snapshot.busy['s1'] = true;
    expect(service.getState().highlights['x']).toBeUndefined();
    expect(service.getState().busy['s1']).toBe(false);
  });
});

describe('runUiCommand and registrations (T2.1 criterion 10)', () => {
  it('validates arguments, blocks UI mutations while busy and leaves the disk untouched', async () => {
    expect([...UI_COMMAND_NAMES]).toEqual([
      'prs_decks_list',
      'prs_deck_open',
      'prs_deck_build',
      'prs_slide_render',
      'prs_lint_run',
      'prs_export_run',
      'prs_slide_source_get',
      'prs_slide_preview',
      'prs_slide_patch',
      'prs_slide_source_put',
      // T5.2 — history UI + variants as branches (7 commands; total 17).
      'prs_history_list',
      'prs_history_show',
      'prs_history_restore',
      'prs_variant_list',
      'prs_variant_create',
      'prs_variant_switch',
      'prs_variant_compare',
    ]);
    const hex64 = '0'.repeat(64);
    const badInputs: [string, string][] = [
      ['prs_decks_list', '{'],
      ['prs_decks_list', 'null'],
      ['prs_decks_list', '[]'],
      ['prs_decks_list', '{"x":1}'],
      ['prs_deck_open', '{}'],
      ['prs_deck_open', '{"deckId":1}'],
      ['prs_deck_open', '{"deckId":"basic","x":1}'],
      ['prs_slide_render', '{"deckId":"basic"}'],
      ['prs_lint_run', '{"deckId":"basic","slideIds":[]}'],
      ['prs_export_run', '{"deckId":"basic","targets":[]}'],
      ['prs_export_run', '{"deckId":"basic","targets":["docx"]}'],
      ['prs_export_run', '{"deckId":"basic","targets":["html","html"]}'],
      // T4.1 live editing: missing/extra args, bad baseHash, empty/oversized ops, bad source.
      ['prs_slide_source_get', '{}'],
      ['prs_slide_source_get', '{"deckId":"basic"}'],
      ['prs_slide_source_get', '{"deckId":"basic","slideId":"title","x":1}'],
      ['prs_slide_preview', '{}'],
      ['prs_slide_preview', '{"deckId":"basic"}'],
      ['prs_slide_preview', '{"deckId":"basic","slideId":"title","x":1}'],
      ['prs_slide_patch', '{}'],
      ['prs_slide_patch', `{"deckId":"basic","slideId":"title","ops":[]}`],
      ['prs_slide_patch', `{"deckId":"basic","slideId":"title","ops":[{"op":"setFrontMatter","key":"title","value":"x"}]}`],
      ['prs_slide_patch', `{"deckId":"basic","slideId":"title","ops":[],"baseHash":"${hex64}"}`],
      ['prs_slide_patch', '{"deckId":"basic","slideId":"title","ops":[{"op":"setFrontMatter","key":"title","value":"x"}],"baseHash":"abc"}'],
      ['prs_slide_patch', '{"deckId":"basic","slideId":"title","ops":[{"op":"setFrontMatter","key":"title","value":"x"}],"baseHash":"' + 'A'.repeat(64) + '"}'],
      [
        'prs_slide_patch',
        JSON.stringify({
          deckId: 'basic',
          slideId: 'title',
          ops: Array.from({ length: 65 }, () => ({ op: 'setFrontMatter', key: 'title', value: 'x' })),
          baseHash: hex64,
        }),
      ],
      ['prs_slide_patch', `{"deckId":"basic","slideId":"title","ops":"nope","baseHash":"${hex64}"}`],
      ['prs_slide_source_put', '{}'],
      ['prs_slide_source_put', '{"deckId":"basic","slideId":"title","source":"x"}'],
      ['prs_slide_source_put', `{"deckId":"basic","slideId":"title","source":42,"baseHash":"${hex64}"}`],
      ['prs_slide_source_put', `{"deckId":"basic","slideId":"title","source":"x","baseHash":"${hex64}","x":1}`],
      ['prs_slide_source_put', `{"deckId":"basic","slideId":"title","source":"${'x'.repeat(2 * 1024 * 1024 + 1)}","baseHash":"${hex64}"}`],
      ['prs_nope', '{}'],
    ];
    for (const [name, raw] of badInputs) {
      expect(await runUiCommand(service, name, raw, 's1'), `${name} ${raw}`).toMatchObject({ ok: false, error: { code: 'E400' } });
    }
    expect(await runUiCommand(service, 'prs_decks_list', '{}', 's1')).toMatchObject({ ok: true });

    service.setBusy('s1', true);
    expect(await runUiCommand(service, 'prs_deck_build', '{"deckId":"basic"}', 's1')).toMatchObject({
      ok: false,
      error: { code: 'E403', details: { sessionId: 's1' } },
    });
    expect(existsSync(join(tempRoot, 'basic', 'build'))).toBe(false);
    expect(existsSync(join(tempRoot, 'basic', 'deck.json'))).toBe(false);
    expect(await runUiCommand(service, 'prs_export_run', '{"deckId":"basic","targets":["html"]}', 's1')).toMatchObject({
      ok: false,
      error: { code: 'E403' },
    });
    expect(existsSync(join(tempRoot, 'basic', 'export'))).toBe(false);
    service.setBusy('s1', false);
    expect(await runUiCommand(service, 'prs_deck_build', '{"deckId":"basic"}', 's2', true)).toMatchObject({ ok: false, error: { code: 'E403' } });
    expect(existsSync(join(tempRoot, 'basic', 'build'))).toBe(false);
    expect(service.getState().lastOperation).toMatchObject({ op: 'prs_deck_build', deckId: 'basic', ok: false, errorCode: 'E403' });
  });

  it('registerUiCommands registers seventeen commands via effect; handler envelopes mirror ok; disposers remove them', async () => {
    interface FakeDefinition {
      name: string;
      description: string;
      recordInput?: boolean;
      handler: (invocation: { agent: { id: string; status: string }; rawInput: string }) => Promise<{ kind: string; text: string }>;
    }
    const definitions = new Map<string, FakeDefinition>();
    const disposers: (() => void)[] = [];
    const fakeCtx = {
      effect(callback: () => unknown) {
        const disposer = callback();
        if (typeof disposer === 'function') disposers.push(disposer as () => void);
        return disposer;
      },
      commands: {
        register(definition: FakeDefinition) {
          definitions.set(definition.name, definition);
          return () => definitions.delete(definition.name);
        },
      },
    };
    registerUiCommands(fakeCtx, service);
    expect(definitions.size).toBe(17);
    for (const name of UI_COMMAND_NAMES) {
      expect(definitions.get(name)?.recordInput, name).toBe(false);
      expect((definitions.get(name)?.description ?? '').length, name).toBeGreaterThan(5);
    }
    const okResult = await definitions.get('prs_decks_list')?.handler({ agent: { id: 's1', status: 'idle' }, rawInput: '{}' });
    expect(okResult?.kind).toBe('success');
    expect(JSON.parse(okResult?.text ?? '')).toMatchObject({ ok: true });
    const errorResult = await definitions.get('prs_decks_list')?.handler({ agent: { id: 's1', status: 'idle' }, rawInput: '{' });
    expect(errorResult?.kind).toBe('error');
    expect(JSON.parse(errorResult?.text ?? '')).toMatchObject({ ok: false, error: { code: 'E400' } });
    for (const dispose of disposers) dispose();
    expect(definitions.size).toBe(0);
  });

  it('registerRoutes without webServer returns silently', () => {
    expect(() => registerRoutes({ get: () => null, effect: () => undefined }, service)).not.toThrow();
  });
});

/* -------------------------------------------------------------------------- */
/* T2.5 contract additions (T2.1 criteria 4–6, 10)                             */
/* -------------------------------------------------------------------------- */

describe('createDeck (T2.1 criterion 4)', () => {
  it('creates contract-demo with deck.yaml + two slides, lists it, and passes core E202/E203/E204/E205 through', async () => {
    const createRoot = makeTempRoot('prs-host-create-');
    const createService = makeService(createRoot);
    try {
      const created = await createService.createDeck({ title: 'Contract Demo', slug: 'contract-demo', theme: 'default' });
      if (!created.ok) throw new Error(`createDeck failed: ${created.error.code}: ${created.error.message}`);
      expect(created.deckId).toBe('contract-demo');
      expect(created.root).toBe(join(createRoot, 'contract-demo'));
      for (const file of ['deck.yaml', 'slides/01-title.html', 'slides/02-summary.html']) {
        expect(existsSync(join(createRoot, 'contract-demo', file)), file).toBe(true);
      }
      expect(readFileSync(join(createRoot, 'contract-demo', 'deck.yaml'), 'utf8')).toContain('id: contract-demo');
      expect(readFileSync(join(createRoot, 'contract-demo', 'slides', '01-title.html'), 'utf8')).toContain('Contract Demo');

      const listed = createService.listDecks();
      if (!listed.ok) throw new Error(`listDecks failed: ${listed.error.code}`);
      expect(listed.decks.map((deck) => [deck.id, deck.slides, deck.lint])).toEqual([['contract-demo', 2, null]]);
      expect(listed.decks[0]?.root).toBe(join(createRoot, 'contract-demo'));
      expect(listed.decksRoot).toBe(createRoot);

      // Same slug → E205 (the existing directory is not overwritten).
      const again = await createService.createDeck({ title: 'Contract Demo', slug: 'contract-demo', theme: 'default' });
      expect(again).toMatchObject({ ok: false, error: { code: 'E205' } });

      // Cyrillic title without a slug → E203 (no transliteration, nothing created).
      expect(await createService.createDeck({ title: 'Привет' })).toMatchObject({ ok: false, error: { code: 'E203' } });

      // Invalid slug → E204; unsupported theme → E202; empty title → E202 (allowed by T2.5: E400 or E202; actual E202).
      expect(await createService.createDeck({ title: 'Evil', slug: '../evil' })).toMatchObject({ ok: false, error: { code: 'E204' } });
      expect(await createService.createDeck({ title: 'Dark', theme: 'dark' })).toMatchObject({ ok: false, error: { code: 'E202' } });
      const emptyTitle = await createService.createDeck({ title: '' });
      expect(emptyTitle).toMatchObject({ ok: false, error: { code: 'E202' } });

      // Failed attempts leave no deck directories behind.
      expect(existsSync(join(createRoot, 'evil'))).toBe(false);
      expect(existsSync(join(createRoot, 'dark'))).toBe(false);
      const still = createService.listDecks();
      if (still.ok) expect(still.decks.map((deck) => deck.id)).toEqual(['contract-demo']);
    } finally {
      await createService.close();
      rmSync(createRoot, { recursive: true, force: true });
    }
  });
});

describe('resolveSafeFile NUL reference (T2.1 criterion 11)', () => {
  it('rejects a bare NUL byte and an encoded NUL inside a reference', () => {
    const base = mkdtempSync(join(tmpdir(), 'prs-host-nul-'));
    try {
      writeFileSync(join(base, 'a.txt'), 'a');
      expect(resolveSafeFile(base, 'a.txt')).toBe(join(base, 'a.txt'));
      expect(resolveSafeFile(base, '\0')).toBeNull();
      expect(resolveSafeFile(base, 'a\0.txt')).toBeNull();
      expect(resolveSafeFile(base, 'a%00.txt')).toBeNull();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe('resolveSafeBaseDir and junction base (T2.6 M2)', () => {
  it('accepts only a real directory strictly inside the canonical deck root; a junction base / file / root itself → null', () => {
    const root = mkdtempSync(join(tmpdir(), 'prs-safe-basedir-'));
    const outside = mkdtempSync(join(tmpdir(), 'prs-safe-base-outside-'));
    try {
      const deck = join(root, 'basic');
      cpSync(join(FIXTURES, 'decks', 'basic'), deck, { recursive: true });
      mkdirSync(join(deck, 'assets'), { recursive: true });
      writeFileSync(join(deck, 'assets', 'a.png'), 'png');
      const realDeck = realpathSync.native(deck);
      expect(resolveSafeBaseDir(deck, 'assets')).toBe(join(realDeck, 'assets'));
      expect(resolveSafeBaseDir(deck, 'missing')).toBeNull();
      // The deck root itself is not a strict subset, nor is a file.
      expect(resolveSafeBaseDir(deck, '.')).toBeNull();
      writeFileSync(join(deck, 'export'), 'a regular file, not a directory');
      expect(resolveSafeBaseDir(deck, 'export')).toBeNull();

      // assets/ → junction to an outside directory: the base escapes the deck root.
      writeFileSync(join(outside, 'secret.txt'), 'secret');
      rmSync(join(deck, 'assets'), { recursive: true, force: true });
      symlinkSync(outside, join(deck, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(resolveSafeBaseDir(deck, 'assets')).toBeNull();
      // …while resolveSafeFile alone would still accept it (it trusts its base),
      // which is exactly why the route must check the base first.
      const viaJunction = resolveSafeFile(join(deck, 'assets'), 'secret.txt');
      expect(viaJunction).toBe(join(deck, 'assets', 'secret.txt'));
      expect(realpathSync.native(viaJunction ?? '')).toBe(join(realpathSync.native(outside), 'secret.txt'));

      // A junction to a directory INSIDE the deck root is not an escape: still a strict subset → allowed.
      mkdirSync(join(deck, 'real-thumbs'), { recursive: true });
      symlinkSync(join(deck, 'real-thumbs'), join(deck, 'thumbnails'), process.platform === 'win32' ? 'junction' : 'dir');
      expect(resolveSafeBaseDir(deck, 'thumbnails')).toBe(join(realDeck, 'real-thumbs'));
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('the registered assets route answers 404 for a deck whose assets/ is a junction to outside (file exists there)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prs-junction-route-'));
    const outside = mkdtempSync(join(tmpdir(), 'prs-junction-outside-'));
    const local = new DeckService({ decksRoot: root });
    try {
      const deck = join(root, 'linked');
      cpSync(join(FIXTURES, 'decks', 'basic'), deck, { recursive: true });
      rmSync(join(deck, 'assets'), { recursive: true, force: true });
      writeFileSync(join(outside, 'secret.txt'), 'TOP SECRET OUTSIDE');
      symlinkSync(outside, join(deck, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');

      const defs: { kind: string; path: string; handler: (req: unknown, res: unknown) => void }[] = [];
      registerRoutes(
        {
          get: (name: string) =>
            name === 'webServer'
              ? {
                  register: (definition: (typeof defs)[number]) => {
                    defs.push(definition);
                    return () => undefined;
                  },
                }
              : undefined,
          effect: (callback: () => unknown) => callback(),
        },
        local,
      );
      const assetsDef = defs.find((item) => item.kind === 'prefix' && item.path === '/presentation-studio/decks');
      expect(assetsDef, 'assets prefix must be registered without a trailing slash').toBeDefined();
      if (assetsDef === undefined) return;

      const headers: Record<string, string> = {};
      const chunks: Buffer[] = [];
      const res = {
        statusCode: 0,
        setHeader(name: string, value: unknown) {
          headers[name.toLowerCase()] = String(value);
        },
        end(chunk?: unknown) {
          if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        },
      };
      assetsDef.handler({ method: 'GET', url: '/presentation-studio/decks/linked/assets/secret.txt' }, res);
      expect(res.statusCode).toBe(404);
      expect(Buffer.concat(chunks).toString('utf8')).toBe('Not found');
      expect(headers['content-type']).toBe('text/plain; charset=utf-8');
      expect(headers['x-content-type-options']).toBe('nosniff');
      // Control: the junction target really contains the secret (404 is the base check).
      expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('TOP SECRET OUTSIDE');
    } finally {
      await local.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('openDeck / getManifest / thumbnails on cyrillic (T2.1 criterion 5)', () => {
  it('openDeck builds deck.json + thumbnails and a clean 8-slide view; getManifest/listDecks agree; E401/E407', async () => {
    const opened = await service.openDeck('cyrillic');
    if (!opened.ok) throw new Error(`openDeck failed: ${opened.error.code}: ${opened.error.message}`);
    const deck = opened.deck;
    expect(deck.id).toBe('cyrillic');
    expect(deck.root).toBe(join(tempRoot, 'cyrillic'));
    expect(deck.theme).toBe('default');
    expect(deck.slides).toHaveLength(8);
    expect(deck.lint).toEqual({ errors: 0, warnings: 0 });
    expect(deck.issues).toEqual([]);
    expect(Number.isFinite(Date.parse(deck.builtAt))).toBe(true);
    expect(new Date(deck.builtAt).toISOString()).toBe(deck.builtAt);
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
    for (const [index, slide] of deck.slides.entries()) {
      expect(slide.index, slide.id).toBe(index);
      expect(slide.thumbUrl, slide.id).toMatch(/^\/presentation-studio\/thumbs\/cyrillic\/\d{2}\.png\?v=/);
      expect(slide.lint, slide.id).toEqual({ errors: 0, warnings: 0 });
      expect(slide.thumbUrl, slide.id).toContain(`/${String(index + 1).padStart(2, '0')}.png?v=`);
    }
    expect(existsSync(join(tempRoot, 'cyrillic', 'deck.json'))).toBe(true);
    for (let index = 1; index <= 8; index += 1) {
      expect(existsSync(join(tempRoot, 'cyrillic', 'thumbnails', `${String(index).padStart(2, '0')}.png`)), `thumbnail ${index}`).toBe(true);
    }
    // openDeck updates the in-memory current deck/slide.
    expect(service.getState().currentDeckId).toBe('cyrillic');
    expect(service.getState().currentSlideId).toBe('title');

    const manifestEnv = await service.getManifest('cyrillic');
    if (!manifestEnv.ok) throw new Error(`getManifest failed: ${manifestEnv.error.code}`);
    expect(manifestEnv.manifest.slides).toBe(8);
    expect(manifestEnv.manifest.slides_detail).toHaveLength(8);
    expect(manifestEnv.manifest.lint).toEqual(deck.lint);
    expect(JSON.parse(readFileSync(join(tempRoot, 'cyrillic', 'deck.json'), 'utf8'))).toEqual(manifestEnv.manifest);

    const listed = service.listDecks();
    if (!listed.ok) throw new Error(`listDecks failed: ${listed.error.code}`);
    const byId = new Map(listed.decks.map((item) => [item.id, item]));
    expect(byId.get('cyrillic')?.lint).toEqual({ errors: 0, warnings: 0 });
    expect(byId.get('basic')?.lint).toBeNull();

    expect(await service.openDeck('missing')).toMatchObject({ ok: false, error: { code: 'E401' } });
    expect(await service.openDeck('../x')).toMatchObject({ ok: false, error: { code: 'E407' } });
  });

  it('readSlide cyrillic why-search: title/bullets/b1..b4 kinds, no source unless withSource', () => {
    const read = service.readSlide({ deckId: 'cyrillic', slideId: 'why-search' });
    if (!read.ok) throw new Error(`readSlide failed: ${read.error.code}`);
    expect(read.slide.source).toBeUndefined();
    expect(read.slide.elements.map((element) => [element.id, element.kind])).toEqual([
      ['title', 'heading'],
      ['bullets', 'list'],
      ['b1', 'list-item'],
      ['b2', 'list-item'],
      ['b3', 'list-item'],
      ['b4', 'list-item'],
    ]);
    expect(read.slide.elements.find((element) => element.id === 'title')).toMatchObject({ kind: 'heading', slot: 'title', locked: false });
    expect(read.slide.elements.find((element) => element.id === 'bullets')).toMatchObject({ kind: 'list', slot: 'bullets', locked: false });
    for (const element of read.slide.elements) expect(element.chars).toBeGreaterThan(0);
    const withSource = service.readSlide({ deckId: 'cyrillic', slideId: 'why-search', withSource: true });
    if (!withSource.ok) throw new Error(`readSlide withSource failed: ${withSource.error.code}`);
    expect(withSource.slide.source).toBe(readFileSync(join(tempRoot, 'cyrillic', 'slides', '02-bullets.html'), 'utf8'));
  });
});

describe('runUiCommand while busy: read-only commands allowed, mutations E403 (T2.1 criterion 10)', () => {
  it('prs_deck_open / prs_slide_render / prs_lint_run / prs_decks_list work under busy; build/export stay E403', async () => {
    const cyrRoot = join(tempRoot, 'cyrillic');
    expect(existsSync(join(cyrRoot, 'build'))).toBe(true);
    const whySearchFile = join(cyrRoot, 'slides', '02-bullets.html');
    const whySearchBytes = readFileSync(whySearchFile);
    service.setBusy('s1', true);
    try {
      const opened = (await runUiCommand(service, 'prs_deck_open', '{"deckId":"cyrillic"}', 's1')) as unknown as UiEnvelope;
      expect(opened.ok).toBe(true);
      if (opened.ok) expect((opened['deck'] as { slides: unknown[] }).slides).toHaveLength(8);

      const rendered = (await runUiCommand(service, 'prs_slide_render', '{"deckId":"cyrillic","slideId":"why-search"}', 's1')) as unknown as UiEnvelope;
      expect(rendered.ok).toBe(true);
      if (rendered.ok) {
        expect(rendered['slideId']).toBe('why-search');
        expect((rendered['html'] as string).length).toBeGreaterThan(1000);
      }

      const linted = (await runUiCommand(service, 'prs_lint_run', '{"deckId":"cyrillic"}', 's1')) as unknown as UiEnvelope;
      expect(linted.ok).toBe(true);
      if (linted.ok) expect(linted['summary']).toEqual({ errors: 0, warnings: 0 });

      expect((await runUiCommand(service, 'prs_decks_list', '{}', 's1')).ok).toBe(true);

      // T4.1: reads of the live-editing layer are allowed while busy; its
      // mutations are E403 after argument validation and before any write.
      const sourceGet = (await runUiCommand(service, 'prs_slide_source_get', '{"deckId":"cyrillic","slideId":"why-search"}', 's1')) as unknown as UiEnvelope;
      expect(sourceGet.ok).toBe(true);
      let sourceHash = '';
      if (sourceGet.ok) {
        expect(typeof sourceGet['hash']).toBe('string');
        expect(typeof sourceGet['source']).toBe('string');
        sourceHash = String(sourceGet['hash']);
      }
      expect(sourceHash).toMatch(/^[0-9a-f]{64}$/);
      const preview = await runUiCommand(service, 'prs_slide_preview', '{"deckId":"cyrillic","slideId":"why-search"}', 's1');
      expect(preview).toMatchObject({ ok: true });

      // UI mutations are still blocked while the session is busy.
      const build = await runUiCommand(service, 'prs_deck_build', '{"deckId":"cyrillic"}', 's1');
      expect(build).toMatchObject({ ok: false, error: { code: 'E403', details: { sessionId: 's1' } } });
      const exp = await runUiCommand(service, 'prs_export_run', '{"deckId":"cyrillic","targets":["html"]}', 's1');
      expect(exp).toMatchObject({ ok: false, error: { code: 'E403', details: { sessionId: 's1' } } });
      const patchBusy = await runUiCommand(
        service,
        'prs_slide_patch',
        JSON.stringify({
          deckId: 'cyrillic',
          slideId: 'why-search',
          ops: [{ op: 'setFrontMatter', key: 'title', value: 'Busy must not write' }],
          baseHash: sourceHash,
        }),
        's1',
      );
      expect(patchBusy).toMatchObject({ ok: false, error: { code: 'E403', details: { sessionId: 's1' } } });
      const putBusy = await runUiCommand(
        service,
        'prs_slide_source_put',
        JSON.stringify({ deckId: 'cyrillic', slideId: 'why-search', source: '<p>busy</p>\n', baseHash: sourceHash }),
        's1',
      );
      expect(putBusy).toMatchObject({ ok: false, error: { code: 'E403', details: { sessionId: 's1' } } });
      // The busy export attempt did not (re)write the export folder.
      expect(existsSync(join(cyrRoot, 'export'))).toBe(false);
      // …and neither busy mutation touched the slide file.
      expect(readFileSync(whySearchFile).equals(whySearchBytes)).toBe(true);
    } finally {
      service.setBusy('s1', false);
    }

    // agentRunning=true (host flag false) blocks the export mutation too: basic/export is not created.
    const agentBusyExport = await runUiCommand(service, 'prs_export_run', '{"deckId":"basic","targets":["html"]}', 's1', true);
    expect(agentBusyExport).toMatchObject({ ok: false, error: { code: 'E403' } });
    expect(existsSync(join(tempRoot, 'basic', 'export'))).toBe(false);
    // agentRunning=true blocks the T4.1 mutations too (the hash is irrelevant: E403 comes first, after resolveDeck).
    const basicTitleFile = join(tempRoot, 'basic', 'slides', '01-title.html');
    const basicTitleBytes = readFileSync(basicTitleFile);
    const agentBusyPatch = await runUiCommand(
      service,
      'prs_slide_patch',
      JSON.stringify({
        deckId: 'basic',
        slideId: 'title',
        ops: [{ op: 'setFrontMatter', key: 'title', value: 'Agent busy must not write' }],
        baseHash: '0'.repeat(64),
      }),
      's1',
      true,
    );
    expect(agentBusyPatch).toMatchObject({ ok: false, error: { code: 'E403' } });
    const agentBusyPut = await runUiCommand(
      service,
      'prs_slide_source_put',
      JSON.stringify({ deckId: 'basic', slideId: 'title', source: '<p>agent busy</p>\n', baseHash: '0'.repeat(64) }),
      's1',
      true,
    );
    expect(agentBusyPut).toMatchObject({ ok: false, error: { code: 'E403' } });
    expect(readFileSync(basicTitleFile).equals(basicTitleBytes)).toBe(true);
    expect(service.isBusy('s1')).toBe(false);

    // After busy is cleared the same read-only command still works.
    expect((await runUiCommand(service, 'prs_decks_list', '{}', 's1')).ok).toBe(true);
  });
});
