import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  PresentationError,
  SUPPORTED_FORMAT,
  type ErrorCode,
  readDeck,
  readDeckYaml,
  reconcileIds,
  toDeck,
  writeDeckYaml,
  writeSlide,
} from '@prs/core';

const tmp: string[] = [];
function tmpDeck(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'prs-deck-'));
  tmp.push(root);
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content, 'utf8');
  }
  return root;
}
afterEach(() => {
  while (tmp.length) rmSync(tmp.pop()!, { recursive: true, force: true });
});

function errorOf(fn: () => unknown): PresentationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('expected a PresentationError');
}

const GOOD_YAML = 'format: 1\nid: algo-search\ntitle: Поиск\ntheme: default\naspect: "16:9"\n';

describe('readDeckYaml', () => {
  it('reads all fields; `format` absent means 1; `theme` defaults to `default`', () => {
    const root = tmpDeck({
      'deck.yaml': 'id: d\ntitle: T\naspect: 16:9\ntransition: fade\nsources:\n  - url: https://example.com\nnotes: |\n  n\n',
      'a.yaml': 'id: d\ntitle: T\n',
    });
    expect(readDeckYaml(root)).toEqual({
      format: 1, id: 'd', title: 'T', theme: 'default', aspect: '16:9', transition: 'fade',
      sources: [{ url: 'https://example.com' }], notes: 'n\n',
    });
    expect(readDeckYaml(root, { file: join(root, 'a.yaml') })).toEqual({ format: 1, id: 'd', title: 'T', theme: 'default' });
    expect(SUPPORTED_FORMAT).toBe(1);
  });

  it('format: 2 → E006 «дека создана более новой версией» with the position of `format`', () => {
    const root = tmpDeck({ 'deck.yaml': 'id: d\ntitle: T\nformat: 2\n' });
    const err = errorOf(() => readDeckYaml(root));
    expect(err.code).toBe('E006');
    expect(err.file).toBe('deck.yaml');
    expect(err.line).toBe(3);
    expect(err.column).toBe(1);
    expect(err.message).toContain('более новой версией');
    expect(err.message).toContain('обновите плагин');
    expect(err.details).toEqual({ format: 2, supported: 1 });
  });

  it('unknown key → E007 with the key position (line 2, column 1)', () => {
    const root = tmpDeck({ 'deck.yaml': 'format: 1\ncolour: red\ntitle: T\nid: d\n' });
    const err = errorOf(() => readDeckYaml(root));
    expect(err.code).toBe('E007');
    expect(err.line).toBe(2);
    expect(err.column).toBe(1);
    expect(err.details).toEqual({ key: 'colour' });
  });

  it('E008 for missing/empty required fields and bad scalar types, with positions', () => {
    const root = tmpDeck({ 'deck.yaml': 'format: 1\nid: d\ntitle: [a]\ntheme: default\n' });
    const err = errorOf(() => readDeckYaml(root));
    expect(err.code).toBe('E008');
    expect(err.line).toBe(3);
    expect(err.message).toContain('title');

    const root2 = tmpDeck({ 'deck.yaml': 'format: 1\nid: d\ntheme: default\n' });
    const err2 = errorOf(() => readDeckYaml(root2));
    expect(err2.code).toBe('E008');
    expect(err2.message).toContain('title');
    expect(err2.line).toBeUndefined();

    const root3 = tmpDeck({ 'deck.yaml': 'format: x\nid: d\ntitle: T\n' });
    expect(errorOf(() => readDeckYaml(root3)).code).toBe('E008');
  });

  it('E008 for an invalid transition and for a non-mapping file', () => {
    const root = tmpDeck({ 'deck.yaml': 'id: d\ntitle: T\ntransition: spin\n' });
    const err = errorOf(() => readDeckYaml(root));
    expect(err.code).toBe('E008');
    expect(err.line).toBe(3);
    const root2 = tmpDeck({ 'deck.yaml': '- a\n- b\n' });
    expect(errorOf(() => readDeckYaml(root2)).code).toBe('E008');
  });

  it('optional string fields are strict: `aspect: 42` and boolean `transition` → E008, not coerced', () => {
    const root = tmpDeck({ 'deck.yaml': 'id: d\ntitle: T\naspect: 42\n' });
    const err = errorOf(() => readDeckYaml(root));
    expect(err.code).toBe('E008');
    expect(err.line).toBe(3);
    expect(err.column).toBe(1);
    expect(err.message).toContain('aspect');
    expect(err.message).toContain('number');
    const root2 = tmpDeck({ 'deck.yaml': 'id: d\ntitle: T\ntransition: true\n' });
    const err2 = errorOf(() => readDeckYaml(root2));
    expect(err2.code).toBe('E008');
    expect(err2.message).toContain('transition');
    expect(err2.message).toContain('boolean');
  });

  it('E010 when deck.yaml is missing; E001 with a position for broken YAML', () => {
    const root = tmpDeck({ 'README.md': 'x' });
    const missing = errorOf(() => readDeckYaml(root));
    expect(missing.code).toBe('E010');
    expect(missing.file).toBe('deck.yaml');
    const root2 = tmpDeck({ 'deck.yaml': 'id: d\ntitle: [t\n' });
    const err = errorOf(() => readDeckYaml(root2));
    expect(err.code).toBe('E001');
    expect(err.file).toBe('deck.yaml');
    expect(err.line).toBe(3);
    expect(err.column).toBe(1);
  });

  it('`{ file }`: читается относительно root и в ошибках показывается относительно root; E010 называет запрошенное имя', () => {
    const root = tmpDeck({
      'a.yaml': 'id: d\ntitle: T\nformat: 2\n',
      'broken.yaml': 'id: d\ntitle: [t\n',
      'unknown.yaml': 'id: d\ntitle: T\ncolour: red\n',
      'bad.yaml': 'id: d\ntitle: [a]\n',
    });
    // A relative name and an absolute path inside the root are both reported relative to the root.
    for (const file of ['a.yaml', join(root, 'a.yaml')]) {
      const err = errorOf(() => readDeckYaml(root, { file }));
      expect(err.code).toBe('E006');
      expect(err.file).toBe('a.yaml');
    }
    expect(errorOf(() => readDeckYaml(root, { file: 'broken.yaml' }))).toMatchObject({ code: 'E001', file: 'broken.yaml' });
    expect(errorOf(() => readDeckYaml(root, { file: 'unknown.yaml' }))).toMatchObject({ code: 'E007', file: 'unknown.yaml' });
    expect(errorOf(() => readDeckYaml(root, { file: 'bad.yaml' }))).toMatchObject({ code: 'E008', file: 'bad.yaml' });
    for (const file of ['missing.yaml', join(root, 'missing.yaml')]) {
      const missing = errorOf(() => readDeckYaml(root, { file }));
      expect(missing.code).toBe('E010');
      expect(missing.file).toBe('missing.yaml');
      expect(missing.message).toContain('не найден missing.yaml');
      expect(missing.message).not.toContain('deck.yaml');
    }
  });
});

describe('writeDeckYaml', () => {
  it('round-trips data with LF and one trailing newline', () => {
    const root = tmpDeck({});
    const text = writeDeckYaml(root, { format: 1, id: 'd', title: 'Поиск', theme: 'default', transition: 'fade', notes: 'a\nb\n' });
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    expect(text).not.toContain('\r');
    expect(readDeckYaml(root)).toEqual({ format: 1, id: 'd', title: 'Поиск', theme: 'default', transition: 'fade', notes: 'a\nb\n' });
    expect(readFileSync(join(root, 'deck.yaml'))[0]).not.toBe(0xef);
  });
});

describe('readDeck', () => {
  const slides = {
    'slides/02-second.html': '\uFEFF---\r\nid: second\r\nlayout: free\r\ntitle: Второй\r\nnotes: |\r\n  заметка\r\n---\r\n<h2 data-id="h-1">B</h2>\r\n<p data-fragment="2">x</p>\r\n',
    'slides/01-first.html': '---\nid: first\nlayout: code-walk\ntitle: Первый\ntransition: slide\n---\n<h2>a</h2>\n<pre>b</pre>\n',
    'slides/notes.txt': 'ignored',
  };

  it('reads a BOM + CRLF deck without errors (criterion 5); order by number; meta fields', () => {
    const root = tmpDeck({ 'deck.yaml': GOOD_YAML, ...slides });
    const deck = readDeck(root);
    expect(deck.id).toBe('algo-search');
    expect(deck.slug).toBe(root.split(/[\\/]/).pop());
    expect(deck.format).toBe(1);
    expect(deck.aspect).toBe('16:9');
    expect(deck.theme).toBe('default');
    expect(deck.root).toBe(root);
    expect(deck.slides.map((s) => [s.index, s.file, s.id, s.title])).toEqual([
      [0, 'slides/01-first.html', 'first', 'Первый'],
      [1, 'slides/02-second.html', 'second', 'Второй'],
    ]);
    const second = deck.slides[1]!;
    expect(second.layout).toBe('free');
    expect(second.hasNotes).toBe(true);
    expect(second.notes).toBe('заметка\n');
    expect(second.fragments).toBe(2);
    expect(second.transition).toBeUndefined();
    expect(firstMeta(deck)).toMatchObject({ fragments: 0, hasNotes: false });
    expect(deck.warnings.map((w) => w.code)).toEqual(['W001']);
    // Source is kept as read (CRLF, BOM removed) and element ranges are valid in it.
    expect(second.source).toContain('\r\n');
    expect(second.source.startsWith('---\r\n')).toBe(true);
    const [h2, p] = second.elements;
    expect(second.source.slice(h2!.sourceRange.start, h2!.sourceRange.end)).toBe('<h2 data-id="h-1">B</h2>');
    expect(second.source.slice(p!.sourceRange.start, p!.sourceRange.end)).toBe('<p data-fragment="2">x</p>');
    expect(p).toMatchObject({ kind: 'text', fragment: 2, locked: false });
    expect(h2).toMatchObject({ kind: 'heading', id: 'h-1' });
  });

  it('does not call reconcileIds: elements without data-id stay without it', () => {
    const root = tmpDeck({ 'deck.yaml': GOOD_YAML, 'slides/01-a.html': '---\nid: a\nlayout: free\ntitle: A\n---\n<h2>a</h2>\n' });
    const deck = readDeck(root);
    expect(deck.slides[0]!.elements[0]!.id).toBe('');
    expect(readFileSync(join(root, 'slides', '01-a.html'), 'utf8')).not.toContain('data-id');
    // Explicit compiler step: reconcile + write normalises the file.
    const r = reconcileIds(deck.slides[0]!.parsed);
    expect(r.assigned.map((a) => a.elementId)).toEqual(['h-1']);
    writeSlide(join(root, 'slides', '01-a.html'), r.source);
    expect(readFileSync(join(root, 'slides', '01-a.html'), 'utf8')).toContain('<h2 data-id="h-1">a</h2>');
  });

  it('toDeck gives the SPEC §3 projection with ElementMeta (id, kind, slot, chars)', () => {
    const root = tmpDeck({
      'deck.yaml': GOOD_YAML,
      'slides/01-a.html': '---\nid: a\nlayout: code-walk\ntitle: A\n---\n<h2 data-slot="title" data-id="t">Привет</h2><ul data-slot="notes"><li data-id="n1">abc</li></ul>\n',
    });
    const deck = toDeck(readDeck(root));
    expect(Object.keys(deck).sort()).toEqual(['id', 'root', 'slides', 'slug', 'theme', 'title']);
    expect(deck.slides).toHaveLength(1);
    const meta = deck.slides[0]!;
    expect(meta.lint).toEqual({ errors: 0, warnings: 0 });
    expect(meta.elements).toStrictEqual([
      { id: 't', kind: 'heading', slot: 'title', chars: 6 },
      { id: '', kind: 'list', slot: 'notes', chars: 3 },
      { id: 'n1', kind: 'list-item', chars: 3 },
    ]);
  });

  it('propagates errors with file/line/column from a broken slide', () => {
    const root = tmpDeck({ 'deck.yaml': GOOD_YAML, 'slides/01-a.html': '---\nid: a\nfoo: 1\nlayout: free\n---\n<p>x</p>\n' });
    const err = errorOf(() => readDeck(root));
    expect(err.code).toBe('E004');
    expect(err.file).toBe('slides/01-a.html');
    expect(err.line).toBe(3);
    expect(err.column).toBe(1);
  });

  // Criterion 2: every error of `readDeck` names its file relative to the deck root, POSIX separators.
  const GOOD_SLIDE = '---\nid: a\nlayout: free\ntitle: A\n---\n<p>x</p>\n';
  const errors: ReadonlyArray<{ readonly code: ErrorCode; readonly file: string; readonly files: Record<string, string> }> = [
    { code: 'E001', file: 'deck.yaml', files: { 'deck.yaml': 'id: d\ntitle: [t\n', 'slides/01-a.html': GOOD_SLIDE } },
    { code: 'E002', file: 'deck.yaml', files: { 'deck.yaml': 'id: d\ntitle: T\n<<: { x: 1 }\n', 'slides/01-a.html': GOOD_SLIDE } },
    { code: 'E003', file: 'slides/01-a.html', files: { 'deck.yaml': GOOD_YAML, 'slides/01-a.html': '---\nid: a\nlayout: free\n<p>x</p>\n' } },
    { code: 'E004', file: 'slides/01-a.html', files: { 'deck.yaml': GOOD_YAML, 'slides/01-a.html': '---\nid: a\nfoo: 1\nlayout: free\n---\n<p>x</p>\n' } },
    { code: 'E005', file: 'slides/01-a.html', files: { 'deck.yaml': GOOD_YAML, 'slides/01-a.html': '---\n- 1\n- 2\n---\n<p>x</p>\n' } },
    { code: 'E006', file: 'deck.yaml', files: { 'deck.yaml': 'format: 2\nid: d\ntitle: T\n', 'slides/01-a.html': GOOD_SLIDE } },
    { code: 'E007', file: 'deck.yaml', files: { 'deck.yaml': 'id: d\ntitle: T\ncolour: red\n', 'slides/01-a.html': GOOD_SLIDE } },
    { code: 'E008', file: 'deck.yaml', files: { 'deck.yaml': 'id: d\ntitle: [a]\n', 'slides/01-a.html': GOOD_SLIDE } },
    { code: 'E009', file: 'slides/01-b.html', files: { 'deck.yaml': GOOD_YAML, 'slides/01-a.html': GOOD_SLIDE, 'slides/01-b.html': GOOD_SLIDE } },
    { code: 'E010', file: 'deck.yaml', files: { 'slides/01-a.html': GOOD_SLIDE } },
    { code: 'E010', file: 'slides', files: { 'deck.yaml': GOOD_YAML } },
  ];

  it.each(errors)('$code → file «$file»: относительно корня деки, POSIX-разделители', ({ code, file, files }) => {
    const root = tmpDeck(files);
    const err = errorOf(() => readDeck(root));
    expect(err.code).toBe(code);
    expect(err.file).toBe(file);
    expect(isAbsolute(err.file!)).toBe(false);
    expect(err.file).not.toContain('\\');
    expect(err.file).not.toContain(root);
  });
});

function firstMeta(deck: ReturnType<typeof readDeck>) {
  const meta = toDeck(deck).slides[0]!;
  return { fragments: meta.fragments, hasNotes: meta.hasNotes };
}

describe('architectural limits (criterion 7)', () => {
  const coreSrc = fileURLToPath(new URL('../../../core/src', import.meta.url));

  it('packages/core never imports @deepseek-ai/* and never serializes HTML', () => {
    const files = readdirSync(coreSrc).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(join(coreSrc, file), 'utf8');
      expect(text, `${file} imports DSH`).not.toMatch(/@deepseek-ai\//);
      expect(text, `${file} uses parse5.serialize`).not.toMatch(/\bserialize(Outer)?\s*\(/);
      expect(text, `${file} imports serialize`).not.toMatch(/import\s*\{[^}]*\bserialize(Outer)?\b[^}]*\}\s*from/);
      expect(text, `${file} imports the serializer module`).not.toMatch(/parse5\/serializer/);
    }
  });
});
