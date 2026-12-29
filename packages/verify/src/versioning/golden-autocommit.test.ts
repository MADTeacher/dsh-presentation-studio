/**
 * T5.1 — golden sequence of autocommit events on a temp deck (criterion 12) and
 * exact message summaries (D8): `deck: init` → `manual:` → `external:` →
 * `agent:` → `export: html,pdf`, with the changed files of every commit (no
 * dates/shas in expectations); `manual:` summaries for several slides, non-slide
 * paths and the ` +N`/120-character limits.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { loadDefaultTokensCss, scaffoldSlide } from '@prs/core';
import {
  AGENT_FALLBACK_DESCRIPTION,
  MANUAL_AUTOCOMMIT_MS,
  buildAgentMessage,
  buildExportMessage,
  buildExternalMessage,
  buildManualMessage,
  labelForChangedPath,
  normalizeAgentDescription,
  normalizeExternalFiles,
  summarizeChangedPaths,
} from '@madteacher/dsh-presentation-studio/host';
import type { DeckService } from '@madteacher/dsh-presentation-studio/host';
import type { PresentationTool } from '@madteacher/dsh-presentation-studio/tools';

import {
  claimedPayload,
  cleanupTempRoots,
  logEntries,
  logFiles,
  makeService,
  makeTempRoot,
  manualPut,
  replaceOp,
  runTool,
  statusPorcelain,
  subjects,
  toolMap,
  ui,
  userMessage,
  waitFor,
  writeMiniDeck,
} from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

let tempRoot = '';
let service: DeckService;
let tools: Map<string, PresentationTool>;

beforeAll(() => {
  tempRoot = makeTempRoot('prs-golden-autocommit-');
  service = makeService(tempRoot, { manualDebounceMs: 5000, externalQuietMs: 70 });
  service.versioning.enable();
  tools = toolMap(service);
});

afterAll(async () => {
  await service.close();
  cleanupTempRoots();
});

function expectOk(env: { ok: boolean; error?: { code: string; message: string } }): void {
  if (!env.ok) throw new Error(`expected ok, got ${env.error?.code ?? '?'}: ${env.error?.message ?? 'no error'}`);
}

describe('golden sequence: deck: init → manual → external → agent → export (T5.1 criterion 12)', () => {
  it('produces exactly the five subjects in order with the expected changed files of each commit', async () => {
    const deckId = 'golden-deck';
    const root = writeMiniDeck(tempRoot, deckId, {
      slides: [
        { slug: 'title', layout: 'title', title: 'Золотая дека' },
        { slug: 'bullets', layout: 'bullets', title: 'Тезисы' },
        { slug: 'extra', layout: 'bullets', title: 'Дополнительно' },
      ],
    });

    // 1. open → deck: init (existing deck without .git).
    expectOk(await ui(service, 'prs_deck_open', { deckId }));
    expect(subjects(root)).toEqual(['deck: init']);
    expect(logFiles(root, logEntries(root)[0]?.sha ?? 'HEAD')).toEqual([
      '.gitattributes',
      '.gitignore',
      'deck.yaml',
      'slides/01-title.html',
      'slides/02-bullets.html',
      'slides/03-extra.html',
    ]);

    // 2. manual edit via the UI command; explicit flush (the 5 s test debounce has not fired yet).
    expectOk(await manualPut(service, deckId, 'bullets', 'Первый тезис', 'Первый тезис (manual golden)'));
    const manual = await service.versioning.flushManual(deckId);
    expect(manual).toMatchObject({ committed: true, subject: 'manual: 02-bullets' });
    expect(logFiles(root, logEntries(root)[1]?.sha ?? 'HEAD')).toEqual([
      'slides/02-bullets.html',
      'thumbnails/01.png',
      'thumbnails/02.png',
      'thumbnails/03.png',
      // T7.4: the same build also writes the hi-res 1280×720 compare/zoom renders.
      'thumbnails/large/01.png',
      'thumbnails/large/02.png',
      'thumbnails/large/03.png',
    ]);

    // 3. external write to another slide (direct fs, bypassing the plugin) → exact-path external commit.
    const extra = join(root, 'slides', '03-extra.html');
    writeFileSync(extra, `${readFileSync(extra, 'utf8')}<!-- внешняя golden-правка -->\n`, 'utf8');
    await waitFor(() => subjects(root).includes('external: 03-extra'), 'golden external commit', 20_000);
    expect(logFiles(root, logEntries(root)[2]?.sha ?? 'HEAD')).toEqual(['slides/03-extra.html']);

    // 4. agent edit attributed via exec.agent.id + user message, flushed at the end of the turn.
    service.versioning.onUserMessage(claimedPayload('golden-session', userMessage('Перепиши слайд 7 короче'), 1));
    const op = await replaceOp(service, deckId, 'bullets', 'Первый тезис (manual golden)', 'Первый тезис (agent golden)');
    expectOk(await runTool(tools, 'slide_patch', { deckId, slideId: 'bullets', ops: [op] }, 'golden-session'));
    const flushed = await service.versioning.flushSession('golden-session');
    expect(flushed).toHaveLength(1);
    expect(flushed[0]).toMatchObject({ committed: true, subject: 'agent: Перепиши слайд 7 короче' });
    expect(logFiles(root, logEntries(root)[3]?.sha ?? 'HEAD')).toEqual([
      'slides/02-bullets.html',
      'thumbnails/02.png',
      // T7.4: only slide 02 changed → only its large render is rewritten and committed.
      'thumbnails/large/02.png',
    ]);

    // 5. export html+pdf → one export: html,pdf commit (pending sources + thumbnails + export/).
    expectOk(await ui(service, 'prs_export_run', { deckId, targets: ['html', 'pdf'] }));
    expect(subjects(root)).toEqual([
      'deck: init',
      'manual: 02-bullets',
      'external: 03-extra',
      'agent: Перепиши слайд 7 короче',
      'export: html,pdf',
    ]);
    const exportFiles = logFiles(root, logEntries(root)[4]?.sha ?? 'HEAD');
    // Exact export payload (deterministic): HTML + PDF + copied fonts/reveal/runtime/theme/thumbnails.
    // No sources/thumbnails changed since the agent commit: they are not re-committed by the export.
    expect(exportFiles).toEqual([
      'export/golden-deck/assets/fonts/KaTeX_AMS-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Caligraphic-Bold.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Caligraphic-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Fraktur-Bold.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Fraktur-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Main-Bold.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Main-BoldItalic.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Main-Italic.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Main-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Math-BoldItalic.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Math-Italic.woff2',
      'export/golden-deck/assets/fonts/KaTeX_SansSerif-Bold.woff2',
      'export/golden-deck/assets/fonts/KaTeX_SansSerif-Italic.woff2',
      'export/golden-deck/assets/fonts/KaTeX_SansSerif-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Script-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Size1-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Size2-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Size3-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Size4-Regular.woff2',
      'export/golden-deck/assets/fonts/KaTeX_Typewriter-Regular.woff2',
      'export/golden-deck/assets/fonts/inter-cyrillic-ext-wght-normal.woff2',
      'export/golden-deck/assets/fonts/inter-cyrillic-wght-normal.woff2',
      'export/golden-deck/assets/fonts/inter-latin-ext-wght-normal.woff2',
      'export/golden-deck/assets/fonts/inter-latin-wght-normal.woff2',
      'export/golden-deck/assets/fonts/jetbrains-mono-cyrillic-400-normal.woff2',
      'export/golden-deck/assets/fonts/jetbrains-mono-cyrillic-700-normal.woff2',
      'export/golden-deck/assets/fonts/jetbrains-mono-latin-400-normal.woff2',
      'export/golden-deck/assets/fonts/jetbrains-mono-latin-700-normal.woff2',
      'export/golden-deck/assets/reveal/plugin/notes.js',
      'export/golden-deck/assets/reveal/reset.css',
      'export/golden-deck/assets/reveal/reveal.css',
      'export/golden-deck/assets/reveal/reveal.js',
      'export/golden-deck/assets/runtime.js',
      'export/golden-deck/assets/theme.css',
      'export/golden-deck/golden-deck.html',
      'export/golden-deck/golden-deck.pdf',
      'export/golden-deck/thumbnails/01.png',
      'export/golden-deck/thumbnails/02.png',
      'export/golden-deck/thumbnails/03.png',
    ]);
    expect(statusPorcelain(root)).toBe('');
    expect(service.getState().git.lastCommit).toMatchObject({ deckId, subject: 'export: html,pdf' });

    // 6. Nothing pending: a second flush is clean and adds no commit.
    expect(await service.versioning.flushManual(deckId)).toMatchObject({ committed: false, reason: 'clean' });
    expect(await service.versioning.flushSession('golden-session')).toEqual([]);
    expect(subjects(root)).toHaveLength(5);

    // The sequence's thumbnails are part of the history: the manual commit carries thumbnails/,
    // the external commit does not rebuild them, the agent commit carries the changed thumbnail.
    expect(logFiles(root, logEntries(root)[1]?.sha ?? 'HEAD').some((file) => file.startsWith('thumbnails/'))).toBe(true);
    expect(logFiles(root, logEntries(root)[2]?.sha ?? 'HEAD').some((file) => file.startsWith('thumbnails/'))).toBe(false);
  });
});

describe('message summaries (T5.1 D8, Q5)', () => {
  it('labels slide paths NN-slug, sorts slides by number then other paths alphabetically, caps at 8 +N and 120 chars', () => {
    expect(labelForChangedPath('slides/03-bullets.html')).toBe('03-bullets');
    expect(labelForChangedPath('slides/10-wrap-up.html')).toBe('10-wrap-up');
    expect(labelForChangedPath('deck.yaml')).toBe('deck.yaml');
    expect(labelForChangedPath('theme/tokens.css')).toBe('theme/tokens.css');

    expect(summarizeChangedPaths([])).toBe('');
    expect(summarizeChangedPaths(['theme/tokens.css', 'slides/03-bullets.html', 'deck.yaml', 'slides/01-title.html', 'assets/logo.png', '.gitignore'])).toBe(
      '01-title, 03-bullets, .gitignore, assets/logo.png, deck.yaml, theme/tokens.css',
    );
    // Slides sort numerically (not lexicographically): 02 before 10.
    expect(summarizeChangedPaths(['slides/10-last.html', 'slides/02-second.html', 'slides/100-hundredth.html'])).toBe('02-second, 10-last, 100-hundredth');
    // At most 8 items, then ` +N` for every omitted one.
    const twelveSlides = Array.from({ length: 12 }, (_, index) => `slides/${String(index + 1).padStart(2, '0')}-s${index + 1}.html`);
    expect(summarizeChangedPaths([...twelveSlides].reverse())).toBe('01-s1, 02-s2, 03-s3, 04-s4, 05-s5, 06-s6, 07-s7, 08-s8 +4');
    // Exactly 8 items: no suffix.
    expect(summarizeChangedPaths(twelveSlides.slice(0, 8))).toBe('01-s1, 02-s2, 03-s3, 04-s4, 05-s5, 06-s6, 07-s7, 08-s8');
    // Total length never exceeds 120 characters, even with long paths.
    const longPaths = Array.from({ length: 10 }, (_, index) => `assets/${'very-long-segment-'.repeat(3)}${index}.bin`);
    const longSummary = summarizeChangedPaths(longPaths);
    expect(longSummary.length).toBeLessThanOrEqual(120);
    expect(longSummary.endsWith('…') || longSummary.includes(' +')).toBe(true);
    // Deduplicates identical paths.
    expect(summarizeChangedPaths(['slides/02-b.html', 'slides/02-b.html', 'deck.yaml'])).toBe('02-b, deck.yaml');
  });

  it('builds exact commit messages: manual:, external:, export:, agent: (fallback, normalisation, ≤72 with ellipsis)', () => {
    expect(buildManualMessage('03-bullets')).toBe('manual: 03-bullets');
    expect(buildManualMessage(summarizeChangedPaths(['slides/03-bullets.html']))).toBe('manual: 03-bullets');
    expect(buildExternalMessage(['slides/03-bullets.html'])).toBe('external: 03-bullets');
    expect(buildExternalMessage(['slides/03-bullets.html', 'slides/01-title.html'])).toBe('external: 01-title, 03-bullets');
    expect(buildExportMessage(['html'])).toBe('export: html');
    expect(buildExportMessage(['pdf'])).toBe('export: pdf');
    expect(buildExportMessage(['html', 'pdf'])).toBe('export: html,pdf');

    expect(AGENT_FALLBACK_DESCRIPTION).toBe('правки агента');
    expect(buildAgentMessage('')).toBe('agent: правки агента');
    expect(buildAgentMessage(undefined)).toBe('agent: правки агента');
    expect(buildAgentMessage('   \n\t  ')).toBe('agent: правки агента');
    expect(buildAgentMessage('  Перепиши   слайд 7\nкороче  ')).toBe('agent: Перепиши слайд 7 короче');
    expect(normalizeAgentDescription('Обычная задача')).toBe('Обычная задача');

    const long = 'Очень длинное описание задачи, которое заведомо превышает семьдесят два символа и должно быть обрезано многоточием';
    const shortened = normalizeAgentDescription(long);
    expect(Array.from(shortened).length).toBeLessThanOrEqual(72);
    expect(shortened.endsWith('…')).toBe(true);
    expect(Array.from(shortened).slice(0, 71).join('').trimEnd()).toBe(shortened.slice(0, -1));
    expect(shortened).not.toMatch(/ {2}/);
    expect(long.startsWith(shortened.slice(0, -1))).toBe(true);
    // Exactly 72 characters stays untouched.
    const exact72 = 'я'.repeat(72);
    expect(normalizeAgentDescription(exact72)).toBe(exact72);
    expect(Array.from(normalizeAgentDescription('я'.repeat(73))).length).toBe(72);
    expect(normalizeAgentDescription('я'.repeat(73)).endsWith('…')).toBe(true);
    expect(MANUAL_AUTOCOMMIT_MS).toBe(60_000);
  });

  it('normalizeExternalFiles accepts only direct slides/ children (no dot-files, no *.tmp, no subdirs)', () => {
    expect(
      normalizeExternalFiles([
        'slides/02-bullets.html',
        'slides/02-bullets.html',
        'slides/.hidden.html',
        'slides/02-bullets.html.tmp',
        'slides/sub/03-x.html',
        '../slides/03-x.html',
        'deck.yaml',
        'slides/01-title.html',
      ]),
    ).toEqual(['slides/01-title.html', 'slides/02-bullets.html']);
    expect(normalizeExternalFiles([])).toEqual([]);
  });

  it('end-to-end manual: with several slides and non-slide paths; +N for more than 8 changed slides', async () => {
    // a) two slides + deck.yaml + theme/tokens.css in one manual commit
    const mixedId = 'summary-mixed';
    const mixedRoot = writeMiniDeck(tempRoot, mixedId);
    expectOk(await ui(service, 'prs_deck_open', { deckId: mixedId }));
    expectOk(await manualPut(service, mixedId, 'title', 'Мини-дека summary-mixed', 'Мини-дека summary-mixed (ручная)'));
    expectOk(await manualPut(service, mixedId, 'bullets', 'Первый тезис', 'Первый тезис (ручная)'));
    writeFileSync(join(mixedRoot, 'deck.yaml'), `${readFileSync(join(mixedRoot, 'deck.yaml'), 'utf8')}# manual golden note\n`, 'utf8');
    mkdirSync(join(mixedRoot, 'theme'), { recursive: true });
    writeFileSync(join(mixedRoot, 'theme', 'tokens.css'), `${loadDefaultTokensCss()}\n/* manual golden note */\n`, 'utf8');
    const mixed = await service.versioning.flushManual(mixedId);
    expect(mixed).toMatchObject({ committed: true, subject: 'manual: 01-title, 02-bullets, deck.yaml, theme/tokens.css' });
    expect(mixed.files).toEqual(
      expect.arrayContaining(['deck.yaml', 'slides/01-title.html', 'slides/02-bullets.html', 'theme/tokens.css', 'thumbnails/01.png', 'thumbnails/02.png']),
    );
    expect(statusPorcelain(mixedRoot)).toBe('');

    // b) 10 changed slides in one manual commit → first 8 labels + ` +2`
    const manyId = 'summary-many';
    const manySlides = Array.from({ length: 10 }, (_, index) => ({
      slug: `s${index + 1}`,
      layout: 'bullets',
      title: `Слайд ${index + 1}`,
      source: scaffoldSlide('bullets', { title: `Слайд ${index + 1}`, id: `s${index + 1}` }),
    }));
    const manyRoot = writeMiniDeck(tempRoot, manyId, { slides: manySlides });
    expectOk(await ui(service, 'prs_deck_open', { deckId: manyId }));
    for (let index = 1; index <= 10; index += 1) {
      const file = join(manyRoot, 'slides', `${String(index).padStart(2, '0')}-s${index}.html`);
      writeFileSync(file, `${readFileSync(file, 'utf8')}<!-- many ${index} -->\n`, 'utf8');
    }
    const many = await service.versioning.flushManual(manyId);
    expect(many).toMatchObject({ committed: true, subject: 'manual: 01-s1, 02-s2, 03-s3, 04-s4, 05-s5, 06-s6, 07-s7, 08-s8 +2' });
    expect(statusPorcelain(manyRoot)).toBe('');
    expect(subjects(manyRoot)).toEqual(['deck: init', 'manual: 01-s1, 02-s2, 03-s3, 04-s4, 05-s5, 06-s6, 07-s7, 08-s8 +2']);
  });
});
