import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  PresentationError,
  SLIDE_FILE_RE,
  listSlideFiles,
  normalizeLineEndings,
  readSlide,
  readText,
  slideFileName,
  writeSlide,
} from '@prs/core';

const tmp: string[] = [];
function tmpDeck(files: Record<string, string | null>): string {
  const root = mkdtempSync(join(tmpdir(), 'prs-slides-'));
  tmp.push(root);
  mkdirSync(join(root, 'slides'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    if (content === null) mkdirSync(path, { recursive: true });
    else writeFileSync(path, content, 'utf8');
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

describe('listSlideFiles (ADR-01 §5)', () => {
  it('orders by number, not alphabetically; returns POSIX relative paths', () => {
    const root = tmpDeck({
      'slides/10-b.html': '', 'slides/02-a.html': '', 'slides/100-c.html': '', 'slides/01-x.html': '',
    });
    const { slides, warnings } = listSlideFiles(root);
    expect(slides.map((s) => s.file)).toEqual(['slides/01-x.html', 'slides/02-a.html', 'slides/10-b.html', 'slides/100-c.html']);
    expect(slides.map((s) => s.number)).toEqual([1, 2, 10, 100]);
    expect(slides.map((s) => s.slug)).toEqual(['x', 'a', 'b', 'c']);
    expect(slides[0]!.path).toBe(join(root, 'slides', '01-x.html'));
    expect(warnings.filter((w) => w.code === 'W001')).toEqual([]);
  });

  it('gaps in numbering are a warning (W002), not an error', () => {
    const root = tmpDeck({ 'slides/01-a.html': '', 'slides/05-b.html': '' });
    const { slides, warnings } = listSlideFiles(root);
    expect(slides).toHaveLength(2);
    const gap = warnings.find((w) => w.code === 'W002')!;
    expect(gap.file).toBe('slides');
    expect(gap.details).toEqual({ gaps: [2, 3, 4] });
    expect(gap.message).toContain('2, 3, 4');
  });

  it('foreign files in slides/ are ignored with a warning (W001): other extensions, bad slug, wrong width, dirs', () => {
    const root = tmpDeck({
      'slides/01-a.html': '', 'slides/notes.txt': '', 'slides/2-b.html': '', 'slides/03_B.html': '', 'slides/1-c.html': '',
      'slides/01-.html': '', 'slides/02--x.html': '', 'slides/03-a-.html': '',
      'slides/sub': null, 'slides/README.md': '',
    });
    const { slides, warnings } = listSlideFiles(root);
    expect(slides.map((s) => s.file)).toEqual(['slides/01-a.html']);
    const ignored = warnings.filter((w) => w.code === 'W001').map((w) => w.file);
    expect(ignored.sort()).toEqual([
      'slides/01-.html', 'slides/02--x.html', 'slides/03-a-.html', 'slides/03_B.html',
      'slides/1-c.html', 'slides/2-b.html', 'slides/README.md', 'slides/notes.txt',
    ]);
  });

  it('equal numbers are an error (E009) naming every file with that number', () => {
    const root = tmpDeck({ 'slides/01-a.html': '', 'slides/01-b.html': '', 'slides/01-c.html': '' });
    const err = errorOf(() => listSlideFiles(root));
    expect(err.code).toBe('E009');
    expect(err.file).toBe('slides/01-b.html');
    expect(err.details).toEqual({ number: 1, files: ['slides/01-a.html', 'slides/01-b.html', 'slides/01-c.html'] });
    for (const name of ['01-a.html', '01-b.html', '01-c.html']) expect(err.message).toContain(name);
  });

  it('missing slides/ directory is E010', () => {
    const root = mkdtempSync(join(tmpdir(), 'prs-noslides-'));
    tmp.push(root);
    const err = errorOf(() => listSlideFiles(root));
    expect(err.code).toBe('E010');
    expect(err.file).toBe('slides');
    expect(err.message).toContain('slides');
  });

  it('empty slides/ is not an error', () => {
    const root = tmpDeck({ 'slides/.keep': '' });
    expect(listSlideFiles(root).slides).toEqual([]);
  });

  it('T1.11 m5: №0 → W001; ширина номера согласована со slideFileName (001/010/099 → W001; 99 → 100 — допустимый переход)', () => {
    const root = tmpDeck({
      'slides/00-zero.html': '',
      'slides/001-one.html': '',
      'slides/010-ten.html': '',
      'slides/099-ninety-nine.html': '',
      'slides/99-ok.html': '',
      'slides/100-ok.html': '',
    });
    const { slides, warnings } = listSlideFiles(root);
    expect(slides.map((s) => s.file)).toEqual(['slides/99-ok.html', 'slides/100-ok.html']);
    expect(slides.map((s) => s.number)).toEqual([99, 100]);
    const w001 = warnings.filter((w) => w.code === 'W001');
    expect(w001.map((w) => w.file).sort()).toEqual([
      'slides/00-zero.html',
      'slides/001-one.html',
      'slides/010-ten.html',
      'slides/099-ninety-nine.html',
    ]);
    for (const warning of w001) expect(warning.message).toContain('игнорируется');
    expect(w001.find((w) => w.file === 'slides/00-zero.html')?.message).toContain('нумерация начинается с 1');
    expect(w001.find((w) => w.file === 'slides/099-ninety-nine.html')?.message).toContain('2 цифрами');
    // Both accepted numbers match what slideFileName produces; the 99 → 100 transition is the only legal width mix.
    expect(w001.find((w) => w.file === 'slides/099-ninety-nine.html')?.details).toMatchObject({
      number: 99,
      width: 3,
      expectedWidth: 2,
    });
    for (const slide of slides) expect(slide.file.endsWith(`/${slideFileName(slide.number, slide.slug)}`)).toBe(true);
  });

  it('slideFileName validates the slug and number; the generated name matches the slide pattern', () => {
    expect(slideFileName(1, 'intro')).toBe('01-intro.html');
    expect(slideFileName(100, 'big-deck')).toBe('100-big-deck.html');
    expect(() => slideFileName(1, '')).toThrow(/slug/);
    expect(() => slideFileName(1, 'a--b')).toThrow(/slug/);
    expect(() => slideFileName(1, 'A')).toThrow(/slug/);
    expect(() => slideFileName(1, 'a-')).toThrow(/slug/);
    expect(() => slideFileName(0, 'a')).toThrow(/номер/);
  });

  it('slideFileName: номер — целое 1…999; 999 → 999-a.html, 1000 и 0 → RangeError', () => {
    expect(slideFileName(1, 'a')).toBe('01-a.html');
    expect(slideFileName(99, 'a')).toBe('99-a.html');
    expect(slideFileName(999, 'a')).toBe('999-a.html');
    expect(SLIDE_FILE_RE.test(slideFileName(999, 'a'))).toBe(true);
    for (const number of [0, -1, 1000, 1001, 1.5, Number.NaN]) {
      expect(() => slideFileName(number, 'a'), `number=${String(number)}`).toThrow(RangeError);
      expect(() => slideFileName(number, 'a'), `number=${String(number)}`).toThrow(/номер/);
    }
  });
});

describe('readSlide / writeSlide (ADR-01 §1)', () => {
  it('readText reports BOM and CRLF and removes the BOM only', () => {
    const root = tmpDeck({ 'slides/01-a.html': '\uFEFF---\r\nid: a\r\n---\r\n<p>x</p>\r\n' });
    const info = readText(join(root, 'slides', '01-a.html'));
    expect(info.hadBom).toBe(true);
    expect(info.crlf).toBe(true);
    expect(info.text.startsWith('---\r\n')).toBe(true);
    expect(info.text).not.toContain('\uFEFF');
  });

  it('readSlide keeps line endings as is ("source is stored as is")', () => {
    const root = tmpDeck({ 'slides/01-a.html': '\uFEFF<p>a</p>\r\n<p>b</p>\r\n' });
    expect(readSlide(join(root, 'slides', '01-a.html'))).toBe('<p>a</p>\r\n<p>b</p>\r\n');
  });

  it('writeSlide writes LF without BOM and exactly one trailing newline', () => {
    const root = tmpDeck({ 'slides/01-a.html': '' });
    const file = join(root, 'slides', '01-a.html');
    const written = writeSlide(file, '\uFEFF<p>a</p>\r\n<p>b</p>\r\r\n\n\n');
    expect(written).toBe('<p>a</p>\n<p>b</p>\n');
    const bytes = readFileSync(file);
    expect(bytes[0]).toBe(0x3c); // '<', not 0xEF BOM
    expect(bytes.includes(0x0d)).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('<p>a</p>\n<p>b</p>\n');
  });

  it('writeSlide adds a missing trailing newline and leaves empty text empty', () => {
    const root = tmpDeck({ 'slides/01-a.html': '', 'slides/02-b.html': '' });
    expect(writeSlide(join(root, 'slides', '01-a.html'), '<p>a</p>')).toBe('<p>a</p>\n');
    expect(writeSlide(join(root, 'slides', '02-b.html'), '')).toBe('');
  });

  it('T4.1: writeSlide is atomic — tmp+rename, no *.tmp leftovers, the old target stays intact on a failed replace', () => {
    const root = tmpDeck({ 'slides/01-a.html': 'old\n' });
    const file = join(root, 'slides', '01-a.html');
    // A successful replace: normalized bytes, old content gone, no temp files around.
    expect(writeSlide(file, '<p>new</p>')).toBe('<p>new</p>\n');
    expect(readFileSync(file, 'utf8')).toBe('<p>new</p>\n');
    const leftoversAfterSuccess = readdirSync(join(root, 'slides')).filter((name) => name.endsWith('.tmp'));
    expect(leftoversAfterSuccess).toEqual([]);

    // The replace cannot succeed when the target path is a directory (POSIX EISDIR,
    // Windows EPERM): E011 with the deck-relative file, the old target is untouched
    // and the temp file written next to it is removed.
    const blocked = join(root, 'slides', '02-blocked.html');
    mkdirSync(blocked, { recursive: true });
    writeFileSync(join(blocked, 'keep.txt'), 'old target stays', 'utf8');
    const err = errorOf(() => writeSlide(blocked, '<p>new</p>', { root }));
    expect(err.code).toBe('E011');
    expect(err.file).toBe('slides/02-blocked.html');
    expect(existsSync(blocked)).toBe(true);
    expect(readFileSync(join(blocked, 'keep.txt'), 'utf8')).toBe('old target stays');
    expect(readdirSync(join(root, 'slides')).filter((name) => name.endsWith('.tmp'))).toEqual([]);

    // A failed parent mkdir/write leaves no temp file either (the parent is a file).
    writeFileSync(join(root, 'not-a-dir'), 'x', 'utf8');
    const err2 = errorOf(() => writeSlide(join(root, 'not-a-dir', '03-c.html'), '<p>c</p>', { root }));
    expect(err2.code).toBe('E011');
    expect(readdirSync(join(root, 'slides')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('normalizeLineEndings handles CR, CRLF, BOM and trailing blank lines', () => {
    expect(normalizeLineEndings('a\rb\r\nc\n\n\n')).toBe('a\nb\nc\n');
    expect(normalizeLineEndings('\uFEFFa')).toBe('a\n');
    expect(normalizeLineEndings('')).toBe('');
  });

  it('reading a missing file is E011 with the file path', () => {
    const err = errorOf(() => readSlide(join(tmpdir(), 'definitely-missing', 'x.html')));
    expect(err.code).toBe('E011');
    expect(err.file).toContain('x.html');
    expect(err.details).toMatchObject({ reason: 'ENOENT' });
  });

  it('E011 file is relative to the deck root when the root is given (slides/NN-x.html, deck.yaml)', () => {
    const root = tmpDeck({ 'slides/01-a.html': '' });
    const missingSlide = errorOf(() => readSlide(join(root, 'slides', '02-missing.html'), { root }));
    expect(missingSlide.code).toBe('E011');
    expect(missingSlide.file).toBe('slides/02-missing.html');
    const missingYaml = errorOf(() => readText(join(root, 'deck.yaml'), { root }));
    expect(missingYaml.code).toBe('E011');
    expect(missingYaml.file).toBe('deck.yaml');
  });
});
