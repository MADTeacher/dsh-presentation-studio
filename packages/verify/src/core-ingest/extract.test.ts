/**
 * T3.3 §4: md / text / docx / pdf extraction through `prepareIngest` and the
 * `sections.json` it writes (no network, no Chromium).
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { INGEST_LIMITS, PresentationError, prepareIngest } from '@prs/core';
import type { IngestPrepared } from '@prs/core';

import { fixtureSource, makeTempRoot } from './helpers';

const ID_RE = /^(md|docx|pdf|url|text)-[0-9a-f]{16}$/;

let root = '';
let decksRoot = '';

beforeAll(() => {
  root = makeTempRoot('prs-ingest-extract-');
  decksRoot = join(root, 'decks');
});

afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true });
});

function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function cachePath(ingestId: string): string {
  return join(decksRoot, '.ingest', ingestId, 'sections.json');
}

/** Reads and parses the canonical `sections.json` of a deckless prepare. */
function readDoc(prepared: IngestPrepared): Record<string, unknown> {
  return JSON.parse(readFileSync(prepared.path, 'utf8')) as Record<string, unknown>;
}

async function failure(promise: Promise<unknown>): Promise<PresentationError> {
  try {
    await promise;
  } catch (error) {
    expect(error, 'expected PresentationError').toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('expected prepareIngest to reject');
}

function expectSections(doc: Record<string, unknown>, prepared: IngestPrepared): void {
  const sections = doc['sections'] as { idx: number; title: string; chars: number; text: string }[];
  expect(prepared.sections).toEqual(sections.map(({ idx, title, chars }) => ({ idx, title, chars })));
  sections.forEach((section, index) => {
    expect(Object.keys(section)).toEqual(['idx', 'title', 'chars', 'text']);
    expect(section.idx).toBe(index);
    expect(section.chars).toBe(section.text.length);
    expect(section.text.length).toBeGreaterThan(0);
    expect(section.text.length).toBeLessThanOrEqual(INGEST_LIMITS.TARGET_SECTION_CHARS);
    expect(section.text).toBe(section.text.trim());
  });
  expect(Object.keys(prepared.sections[0] ?? {})).toEqual(['idx', 'title', 'chars']);
}

describe('md: lecture-notes.md (headings, intro, fenced code, Cyrillic)', () => {
  it('extracts the Markdown, splits by ## headings, keeps fenced code and writes a deterministic sections.json', async () => {
    const file = fixtureSource('lecture-notes.md');
    const prepared = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot });

    expect(prepared.ingestId).toMatch(/^md-[0-9a-f]{16}$/);
    expect(prepared.cached).toBe(false);
    expect(Object.keys(prepared)).toEqual(['ingestId', 'sections', 'path', 'cached']);
    expect(prepared.path).toBe(cachePath(prepared.ingestId));
    expect(existsSync(prepared.path)).toBe(true);
    expect(existsSync(join(decksRoot, 'build'))).toBe(false);

    // Intro + five `##` headings. The `##` inside the fenced block is not a heading.
    expect(prepared.sections.map((section) => section.title)).toEqual([
      'Конспект к лекции по структурам данных и анализу алгоритмов.',
      'Динамические массивы',
      'Почему рост стоит дорого',
      'Удвоение ёмкости',
      'Амортизированная стоимость',
      'Итоги',
    ]);
    expect(prepared.sections).toHaveLength(6);

    const raw = readFileSync(prepared.path, 'utf8');
    expect(raw.endsWith('\n')).toBe(true);
    expect(raw).not.toContain('\r');
    expect(raw.startsWith('\uFEFF')).toBe(false);
    const doc = JSON.parse(raw) as Record<string, unknown>;
    expect(raw).toBe(`${JSON.stringify(doc, null, 2)}\n`);
    expect(Object.keys(doc)).toEqual(['format', 'ingestId', 'kind', 'source', 'title', 'sourceHash', 'sections', 'warnings']);
    expect(doc).toMatchObject({
      format: 1,
      ingestId: prepared.ingestId,
      kind: 'md',
      source: { kind: 'md', path: file },
      title: 'Динамические массивы',
      sourceHash: `sha256:${sha256(readFileSync(file))}`,
      warnings: [],
    });
    expectSections(doc, prepared);

    const sections = doc['sections'] as { title: string; text: string; chars: number }[];
    const byTitle = new Map(sections.map((section) => [section.title, section]));
    // The heading line itself is not duplicated in the section text.
    expect(byTitle.get('Динамические массивы')?.text.startsWith('Динамический массив — это массив фиксированной ёмкости')).toBe(true);
    expect(byTitle.get('Динамические массивы')?.text).not.toContain('## Динамические массивы');
    // Fenced code block survives intact (fence lines, comment, blank line inside, indentation).
    const code = byTitle.get('Удвоение ёмкости');
    expect(code?.text).toContain('```ts\n// Удвоение ёмкости: копируем все элементы в новый буфер\nfunction grow<T>');
    expect(code?.text).toContain('  return { items: next, capacity: capacity * 2 };\n}\n```');
    expect(code?.text).toContain('внутри блока кода выше — не заголовок');
    // Cyrillic prose and the whole body are present.
    const all = sections.map((section) => section.text).join('\n\n');
    expect(all).toContain('геометрическая прогрессия');
    expect(all).toContain('На экзамене стоит уметь');
    expect(all.length).toBeGreaterThan(3000);
    expect(sections.reduce((sum, section) => sum + section.chars, 0) + 2 * (sections.length - 1)).toBe(all.length);
    expect(existsSync(join(decksRoot, '.ingest', prepared.ingestId, 'outline.md'))).toBe(false);
  });

  it('writes the same bytes for the same source in another decksRoot (deterministic)', async () => {
    const other = makeTempRoot('prs-ingest-extract-other-');
    try {
      const file = fixtureSource('lecture-notes.md');
      const first = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot });
      const second = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot: other });
      expect(second.ingestId).toBe(first.ingestId);
      expect(second.cached).toBe(false);
      expect(readFileSync(second.path).equals(readFileSync(first.path))).toBe(true);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe('md: .txt, relative paths, BOM, plain files without headings', () => {
  it('reads notes.txt as Markdown (kind md, .txt extension)', async () => {
    const file = fixtureSource('notes.txt');
    const prepared = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot });
    expect(prepared.ingestId).toMatch(/^md-[0-9a-f]{16}$/);
    const doc = readDoc(prepared);
    expect(doc['source']).toEqual({ kind: 'md', path: file });
    expect(doc['title']).toBe('Заметки к семинару');
    const sections = doc['sections'] as { title: string; text: string }[];
    expect(sections.map((s) => s.title)).toEqual(['Заметки к семинару']);
    expect(sections[0]?.text).toContain('Хеш-таблица хранит пары «ключ — значение»');
    expect(sections[0]?.text).not.toContain('## Заметки');
    expectSections(doc, prepared);
  });

  it('resolves a relative path against cwd and derives the title from the stem when there is no heading', async () => {
    const dir = join(root, 'relative');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plain-name.md'), 'Just a plain paragraph.\n\nAnother one.');
    const prepared = await prepareIngest({ source: { kind: 'md', path: 'plain-name.md' }, cwd: dir, decksRoot });
    const doc = readDoc(prepared);
    expect(doc['source']).toEqual({ kind: 'md', path: join(dir, 'plain-name.md') });
    expect(doc['title']).toBe('plain-name');
    const sections = doc['sections'] as { title: string; text: string }[];
    expect(sections.map((s) => s.title)).toEqual(['Just a plain paragraph.']);
    expect(sections[0]?.text).toBe('Just a plain paragraph.\n\nAnother one.');
  });

  it('accepts a UTF-8 BOM and finds the heading after it', async () => {
    const dir = join(root, 'bom');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'bom.md');
    writeFileSync(file, '\uFEFF# Заголовок\n\nТекст после заголовка.');
    const prepared = await prepareIngest({ source: { kind: 'md', path: file }, decksRoot });
    const doc = readDoc(prepared);
    expect(doc['title']).toBe('Заголовок');
    expect(doc['sections']).toEqual([{ idx: 0, title: 'Заголовок', chars: 'Текст после заголовка.'.length, text: 'Текст после заголовка.' }]);
  });

  it('treats an empty md file as E502 empty-text', async () => {
    const error = await failure(prepareIngest({ source: { kind: 'md', path: fixtureSource('empty.md') }, decksRoot }));
    expect(error.code).toBe('E502');
    expect(error.details).toEqual({ reason: 'empty-text' });
    expect(error.message).not.toContain('    at ');
  });
});

describe('text: inline source', () => {
  it('extracts inline Markdown text and stores {kind:"text", chars}', async () => {
    const text = '# План\n\nПервый абзац.\n\nВторой абзац.';
    const prepared = await prepareIngest({ source: { kind: 'text', text }, decksRoot });
    expect(prepared.ingestId).toMatch(/^text-[0-9a-f]{16}$/);
    expect(prepared.cached).toBe(false);
    expect(prepared.sections).toEqual([{ idx: 0, title: 'План', chars: 'Первый абзац.\n\nВторой абзац.'.length }]);
    const doc = readDoc(prepared);
    expect(Object.keys(doc)).toEqual(['format', 'ingestId', 'kind', 'source', 'title', 'sourceHash', 'sections', 'warnings']);
    expect(doc['source']).toEqual({ kind: 'text', chars: text.length });
    expect(doc['title']).toBe('План');
    // The hash is the SHA-256 of the UTF-8 bytes of the inline text.
    expect(doc['sourceHash']).toBe(`sha256:${sha256(Buffer.from(text, 'utf8'))}`);
    expect((doc['sections'] as { text: string }[])[0]?.text).toBe('Первый абзац.\n\nВторой абзац.');
    expectSections(doc, prepared);
  });

  it('omits the top-level title when inline text has no heading; the first line becomes the section title', async () => {
    const prepared = await prepareIngest({ source: { kind: 'text', text: 'hello world' }, decksRoot });
    expect(prepared.sections).toEqual([{ idx: 0, title: 'hello world', chars: 11 }]);
    const doc = readDoc(prepared);
    expect('title' in doc).toBe(false);
    expect(Object.keys(doc)).toEqual(['format', 'ingestId', 'kind', 'source', 'sourceHash', 'sections', 'warnings']);
    expect(doc['source']).toEqual({ kind: 'text', chars: 11 });
  });

  it('rejects empty / whitespace-only inline text with E500 empty-text', async () => {
    for (const text of ['', '   ', '\n\t \n']) {
      const error = await failure(prepareIngest({ source: { kind: 'text', text }, decksRoot }));
      expect(error.code).toBe('E500');
      expect(error.details).toEqual({ reason: 'empty-text' });
    }
  });

  it('rejects inline text longer than MAX_TEXT_CHARS with E501 text-chars', async () => {
    const text = 'a'.repeat(INGEST_LIMITS.MAX_TEXT_CHARS + 1);
    const error = await failure(prepareIngest({ source: { kind: 'text', text }, decksRoot }));
    expect(error.code).toBe('E501');
    expect(error.details).toEqual({ limit: 'text-chars', actual: INGEST_LIMITS.MAX_TEXT_CHARS + 1, max: INGEST_LIMITS.MAX_TEXT_CHARS });
    expect(error.message).not.toContain('    at ');
  });
});

describe('docx: handout.docx via word-extractor (plain text)', () => {
  it('extracts Cyrillic and Latin body text and splits by paragraphs (no heading structure)', async () => {
    const file = fixtureSource('handout.docx');
    const prepared = await prepareIngest({ source: { kind: 'docx', path: file }, decksRoot });
    expect(prepared.ingestId).toMatch(/^docx-[0-9a-f]{16}$/);
    expect(prepared.cached).toBe(false);
    const doc = readDoc(prepared);
    expect(doc['kind']).toBe('docx');
    expect(doc['source']).toEqual({ kind: 'docx', path: file });
    expect(doc['title']).toBe('handout');
    expect(doc['sourceHash']).toBe(`sha256:${sha256(readFileSync(file))}`);
    expect(doc['warnings']).toEqual([]);
    expectSections(doc, prepared);

    const sections = doc['sections'] as { title: string; text: string }[];
    expect(sections).toHaveLength(1);
    expect(sections[0]?.title).toBe('Dynamic Arrays: конспект лекции');
    const text = sections[0]?.text ?? '';
    for (const phrase of [
      'Dynamic Arrays: конспект лекции',
      'Массив растёт удвоением ёмкости',
      'Each push costs O(1) amortized time',
      'Кириллица и латиница вместе',
      'Итог: динамический массив',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
    // Five paragraphs separated by blank lines; no XML leaks into the text.
    expect(text.split('\n\n')).toHaveLength(5);
    expect(text).not.toContain('<w:');
    expect(text).not.toContain('<?xml');
  });

  it('returns E502 empty-text for a valid DOCX with an empty body', async () => {
    const error = await failure(prepareIngest({ source: { kind: 'docx', path: fixtureSource('empty.docx') }, decksRoot }));
    expect(error.code).toBe('E502');
    expect(error.details).toEqual({ reason: 'empty-text' });
  });

  it('returns E502 docx-unreadable for garbage bytes', async () => {
    const error = await failure(prepareIngest({ source: { kind: 'docx', path: fixtureSource('broken.docx') }, decksRoot }));
    expect(error.code).toBe('E502');
    expect(error.details).toEqual({ reason: 'docx-unreadable' });
    expect(error.message).not.toContain('    at ');
  });
});

describe('pdf: paper.pdf / blank.pdf via unpdf (text layer only, no OCR)', () => {
  it('extracts all three pages, keeps quiet (verbosity 0) and derives the title from the file stem', async () => {
    const file = fixtureSource('paper.pdf');
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(`${level}: ${args.map((arg) => String(arg)).join(' ')}`);
      }),
    );
    let prepared: IngestPrepared;
    try {
      prepared = await prepareIngest({ source: { kind: 'pdf', path: file }, decksRoot });
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    // verbosity: 0 → PDF.js prints nothing while opening/extracting/destroying the document.
    expect(logs.filter((line) => /warning|pdf\.js|indexing|error/i.test(line))).toEqual([]);

    expect(prepared.ingestId).toMatch(/^pdf-[0-9a-f]{16}$/);
    expect(prepared.cached).toBe(false);
    const doc = readDoc(prepared);
    expect(doc['kind']).toBe('pdf');
    expect(doc['source']).toEqual({ kind: 'pdf', path: file });
    expect(doc['title']).toBe('paper');
    expect(doc['sourceHash']).toBe(`sha256:${sha256(readFileSync(file))}`);
    expectSections(doc, prepared);

    const sections = doc['sections'] as { title: string; text: string }[];
    expect(sections).toHaveLength(1);
    expect(sections[0]?.title).toBe('Dynamic Arrays and Amortized Analysis');
    const text = sections[0]?.text ?? '';
    for (const phrase of [
      'Dynamic Arrays and Amortized Analysis',
      'Page one introduces the doubling rule for a growable array.',
      'Aggregate and Potential Bounds',
      'Page two proves that n pushes cost O(n) total time.',
      'Summary of the Lecture',
      'Page three compares aggregate, banker and potential methods.',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
    // Lines from all three pages, in order.
    expect(text.indexOf('Page one')).toBeLessThan(text.indexOf('Page two'));
    expect(text.indexOf('Page two')).toBeLessThan(text.indexOf('Page three'));
  });

  it('returns E502 empty-text with the OCR hint for a blank PDF', async () => {
    const error = await failure(prepareIngest({ source: { kind: 'pdf', path: fixtureSource('blank.pdf') }, decksRoot }));
    expect(error.code).toBe('E502');
    expect(error.details).toMatchObject({ reason: 'empty-text' });
    expect(String(error.details?.['hint'])).toContain('OCR is not supported');
    expect(error.details?.['hint']).toBe('scanned or image-only PDF; OCR is not supported — provide text');
    expect(error.message).not.toContain('    at ');
  });

  it('returns E502 pdf-unreadable for a broken PDF', async () => {
    const error = await failure(prepareIngest({ source: { kind: 'pdf', path: fixtureSource('broken.pdf') }, decksRoot }));
    expect(error.code).toBe('E502');
    expect(error.details).toEqual({ reason: 'pdf-unreadable' });
  });
});

describe('common source errors and limits', () => {
  it('E500 for a mismatched kind/field, unknown kind, missing field and wrong extension', async () => {
    const cases: { source: Record<string, unknown>; reason: string }[] = [
      { source: { kind: 'docx' }, reason: 'missing-field' },
      { source: { kind: 'md' }, reason: 'missing-field' },
      { source: { kind: 'url' }, reason: 'missing-field' },
      { source: { kind: 'text' }, reason: 'missing-field' },
      { source: { kind: 'md', path: '' }, reason: 'missing-field' },
      { source: { kind: 'md', text: '# x' }, reason: 'field-mismatch' },
      { source: { kind: 'text', path: fixtureSource('notes.txt') }, reason: 'field-mismatch' },
      { source: { kind: 'url', text: 'x' }, reason: 'field-mismatch' },
      { source: { kind: 'docx', path: fixtureSource('notes.txt') }, reason: 'extension' },
      { source: { kind: 'md', path: fixtureSource('article.html') }, reason: 'extension' },
      { source: { kind: 'pdf', path: fixtureSource('handout.docx') }, reason: 'extension' },
      { source: { kind: 'bogus', path: 'x' }, reason: 'unknown-kind' },
      { source: { kind: 'md', path: fixtureSource('notes.txt'), extra: 1 }, reason: 'unexpected-field' },
    ];
    for (const { source, reason } of cases) {
      const error = await failure(prepareIngest({ source: source as never, decksRoot }));
      expect(error.code, JSON.stringify(source)).toBe('E500');
      expect(error.details?.['reason'], JSON.stringify(source)).toBe(reason);
      expect(error.message).not.toContain('    at ');
    }
    const notObject = await failure(prepareIngest({ source: 'text' as never, decksRoot }));
    expect(notObject.code).toBe('E500');
    expect(notObject.details).toEqual({ reason: 'invalid-source' });
  });

  it('E502 read-failed for a missing file and for a directory named like a source', async () => {
    const missing = await failure(prepareIngest({ source: { kind: 'md', path: join(root, 'no-such-file.md') }, decksRoot }));
    expect(missing.code).toBe('E502');
    expect(missing.details).toEqual({ reason: 'read-failed', path: join(root, 'no-such-file.md') });

    const dir = join(root, 'folder.md');
    mkdirSync(dir, { recursive: true });
    const directory = await failure(prepareIngest({ source: { kind: 'md', path: dir }, decksRoot }));
    expect(directory.code).toBe('E502');
    expect(directory.details?.['reason']).toBe('read-failed');
  });

  it('E502 invalid-utf8 for invalid UTF-8 bytes in a Markdown file', async () => {
    const dir = join(root, 'utf8');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'bad.md');
    writeFileSync(file, Buffer.from([0x23, 0x20, 0xff, 0xfe, 0x0a, 0x41]));
    const error = await failure(prepareIngest({ source: { kind: 'md', path: file }, decksRoot }));
    expect(error.code).toBe('E502');
    expect(error.details).toEqual({ reason: 'invalid-utf8' });
  });

  it('E501 source-bytes for a source file larger than 20 MiB (checked via stat before reading)', async () => {
    const dir = join(root, 'huge');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'huge.md');
    const fd = openSync(file, 'w');
    try {
      // Sparse file: 20 MiB + 1 byte, without allocating the data.
      ftruncateSync(fd, INGEST_LIMITS.MAX_SOURCE_BYTES + 1);
    } finally {
      closeSync(fd);
    }
    const error = await failure(prepareIngest({ source: { kind: 'md', path: file }, decksRoot }));
    expect(error.code).toBe('E501');
    expect(error.details).toEqual({ limit: 'source-bytes', actual: INGEST_LIMITS.MAX_SOURCE_BYTES + 1, max: INGEST_LIMITS.MAX_SOURCE_BYTES });
    expect(error.message).not.toContain('    at ');
  });

  it('E500 for invalid options (bad decksRoot / non-function seams)', async () => {
    const badDecksRoot = await failure(prepareIngest({ source: { kind: 'text', text: 'x' }, decksRoot: '' }));
    expect(badDecksRoot.code).toBe('E500');
    expect(badDecksRoot.details?.['reason']).toBe('decks-root');

    const badFetch = await failure(prepareIngest({ source: { kind: 'text', text: 'x' }, decksRoot, fetchImpl: 'nope' as never }));
    expect(badFetch.code).toBe('E500');
    expect(badFetch.details?.['reason']).toBe('invalid-options');

    const notObject = await failure(prepareIngest(null as never));
    expect(notObject.code).toBe('E500');
    expect(notObject.details?.['reason']).toBe('invalid-options');
  });

  it('exposes the ingest limit constants as a frozen object', () => {
    expect(Object.isFrozen(INGEST_LIMITS)).toBe(true);
    expect(INGEST_LIMITS).toMatchObject({
      MAX_SOURCE_BYTES: 20 * 1024 * 1024,
      MAX_URL_BYTES: 5 * 1024 * 1024,
      MAX_TEXT_CHARS: 1_500_000,
      MAX_PDF_PAGES: 300,
      TARGET_SECTION_CHARS: 6000,
      MAX_SECTIONS: 400,
      MAX_READ_CHARS: 8000,
      MAX_OUTLINE_CHARS: 100_000,
      MAX_URL_REDIRECTS: 5,
      URL_TIMEOUT_MS: 20_000,
    });
    expect(ID_RE.test('text-0123456789abcdef')).toBe(true);
  });
});
