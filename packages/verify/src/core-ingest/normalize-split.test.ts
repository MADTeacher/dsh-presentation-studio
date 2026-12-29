/**
 * T3.3 §5: normalization and section splitting (pure, no IO, no Chromium).
 */
import { describe, expect, it } from 'vitest';

import {
  INGEST_LIMITS,
  PresentationError,
  normalizeExtractedText,
  splitIntoSections,
} from '@prs/core';
import type { IngestSection } from '@prs/core';

import { joinSections, sentenceParagraph } from './helpers';

function captureError(fn: () => unknown): PresentationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('expected a PresentationError');
}

function expectInvariants(sections: readonly IngestSection[]): void {
  expect(sections.length).toBeGreaterThan(0);
  expect(sections.length).toBeLessThanOrEqual(INGEST_LIMITS.MAX_SECTIONS);
  sections.forEach((section, index) => {
    expect(section.idx).toBe(index);
    expect(typeof section.title).toBe('string');
    expect(section.title.length).toBeGreaterThan(0);
    expect(section.chars).toBe(section.text.length);
    expect(section.text.length).toBeGreaterThan(0);
    expect(section.text).toBe(section.text.trim());
    expect(section.text.length).toBeLessThanOrEqual(INGEST_LIMITS.TARGET_SECTION_CHARS);
  });
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('normalizeExtractedText', () => {
  it('strips BOM and NUL, converts CRLF/CR to LF, trims trailing spaces/tabs, collapses blank runs and trims ends', () => {
    const input = '\uFEFF  # Title  \r\n\r\n\r\nParagraph one.  \r\n\r\n\r\n\r\nParagraph two.\u0000\t ';
    expect(normalizeExtractedText(input)).toBe('# Title\n\nParagraph one.\n\nParagraph two.');
    expect(normalizeExtractedText('a\rb\r\rc')).toBe('a\nb\n\nc');
    expect(normalizeExtractedText('\uFEFF\uFEFF  hello \t\n\n\n')).toBe('hello');
    expect(normalizeExtractedText('a\u0000b\u0000c')).toBe('abc');
  });

  it('keeps inner indentation of code and lists, trims only line ends', () => {
    const input = 'Intro\n\n    const x = 1;   \n\tconst y = 2;\t\n\n- item one  \n  - nested\n';
    expect(normalizeExtractedText(input)).toBe('Intro\n\n    const x = 1;\n\tconst y = 2;\n\n- item one\n  - nested');
  });

  it('is idempotent and deterministic', () => {
    const once = normalizeExtractedText('\uFEFF A \r\n\r\n\r\n B\u0000 ');
    expect(normalizeExtractedText(once)).toBe(once);
    expect(normalizeExtractedText('same')).toBe(normalizeExtractedText('same'));
    expect(normalizeExtractedText('  \n\n\t ')).toBe('');
  });
});

describe('splitIntoSections: Markdown headings, intro and fenced code', () => {
  it('splits by ATX headings, excludes the heading line from the section text and names sections after headings', () => {
    const input = 'Intro line.\n\n## One\n\nAlpha.\n\nBeta.\n\n## Two\n\nGamma.\n\n### Sub\n\nDelta.';
    const sections = splitIntoSections(input, { markdown: true });
    expectInvariants(sections);
    expect(sections.map((section) => section.title)).toEqual(['Intro line.', 'One', 'Two', 'Sub']);
    expect(sections.map((section) => section.text)).toEqual([
      'Intro line.',
      'Alpha.\n\nBeta.',
      'Gamma.',
      'Delta.',
    ]);
    expect(sections[1]?.text).not.toContain('## One');
    expect(sections[2]?.text).not.toContain('## Two');
  });

  it('treats a text before the first heading as an intro section (first non-empty line, ≤ 80 chars, trimmed)', () => {
    const multi = splitIntoSections('First intro line.\nSecond line.\n\n## H\n\nbody', { markdown: true });
    expect(multi.map((s) => s.title)).toEqual(['First intro line.', 'H']);
    expect(multi[0]?.text).toBe('First intro line.\nSecond line.');

    const introParas = splitIntoSections('Intro one.\n\nIntro two.\n\n## H\n\nbody', { markdown: true });
    expect(introParas[0]).toMatchObject({ title: 'Intro one.', text: 'Intro one.\n\nIntro two.' });
    expect(introParas[1]?.title).toBe('H');

    const longLine = `${'A'.repeat(100)}\nrest\n\n## H\n\nbody`;
    const longIntro = splitIntoSections(longLine, { markdown: true });
    expect(longIntro[0]?.title).toBe('A'.repeat(80));
    expect(longIntro[0]?.text.startsWith('A'.repeat(100))).toBe(true);

    const spacedFirst = splitIntoSections('   \n\n  Short intro.  \n\n## H\n\nbody', { markdown: true });
    expect(spacedFirst.map((s) => s.title)).toEqual(['Short intro.', 'H']);

    // No intro when the text starts with a heading.
    const noIntro = splitIntoSections('## H\n\nbody', { markdown: true });
    expect(noIntro.map((s) => s.title)).toEqual(['H']);
    expect(noIntro).toHaveLength(1);
  });

  it('recognises #…######, strips closing hashes, and ignores non-headings (7 hashes, no space)', () => {
    const input = '# H1\n\na\n\n###### H6\n\nb\n\n####### Not heading\n\nc\n\n#NoSpace\n\nd';
    const sections = splitIntoSections(input, { markdown: true });
    expectInvariants(sections);
    expect(sections.map((s) => s.title)).toEqual(['H1', 'H6']);
    expect(sections[1]?.text).toBe('b\n\n####### Not heading\n\nc\n\n#NoSpace\n\nd');
    const trailing = splitIntoSections('## Title ##\n\nbody', { markdown: true });
    expect(trailing.map((s) => s.title)).toEqual(['Title']);
  });

  it('ignores headings inside ``` / ~~~ fences and does not split fenced blocks on blank lines', () => {
    const md = [
      '# Doc',
      '',
      'Intro before.',
      '',
      '## Code',
      '',
      'Before fence.',
      '',
      '```ts',
      '// ## not a heading',
      'const x = 1;',
      '',
      '',
      'const y = 2;',
      '```',
      '',
      'After fence.',
      '',
      '~~~',
      '## also not heading',
      '~~~',
      '',
      '## Last',
      '',
      'Tail.',
    ].join('\n');
    const sections = splitIntoSections(md, { markdown: true });
    expectInvariants(sections);
    expect(sections.map((s) => s.title)).toEqual(['Doc', 'Code', 'Last']);
    expect(sections[0]?.text).toBe('Intro before.');
    const codeText = sections[1]?.text ?? '';
    expect(codeText).toContain('Before fence.');
    expect(codeText).toContain('```ts\n// ## not a heading\nconst x = 1;\n\nconst y = 2;\n```');
    expect(codeText).toContain('After fence.');
    expect(codeText).toContain('~~~\n## also not heading\n~~~');
    expect(sections[2]?.text).toBe('Tail.');
    expect(sections.map((s) => s.title)).not.toContain('not a heading');
    expect(sections.map((s) => s.title)).not.toContain('also not heading');
  });

  it('treats an unclosed fence as code up to the end (no headings inside)', () => {
    const sections = splitIntoSections('## H\n\nbody\n\n```\n## inside\nmore', { markdown: true });
    expect(sections.map((s) => s.title)).toEqual(['H']);
    expect(sections[0]?.text).toBe('body\n\n```\n## inside\nmore');
  });

  it('skips headings with empty bodies instead of creating empty sections', () => {
    const sections = splitIntoSections('## Empty\n\n## Filled\n\nbody', { markdown: true });
    expect(sections.map((s) => s.title)).toEqual(['Filled']);
    const onlyHeadings = captureError(() => splitIntoSections('## Only\n\n### Headings', { markdown: true }));
    expect(onlyHeadings.code).toBe('E502');
    expect(onlyHeadings.details).toEqual({ reason: 'empty-text' });
  });
});

describe('splitIntoSections: plain text and markdown without headings', () => {
  it('does not recognise headings when markdown is false; the first line becomes the title', () => {
    const input = '## not a heading\n\nfirst para\n\nsecond para';
    const plain = splitIntoSections(input, { markdown: false });
    expectInvariants(plain);
    expect(plain).toHaveLength(1);
    expect(plain[0]?.title).toBe('## not a heading');
    expect(plain[0]?.text).toBe('## not a heading\n\nfirst para\n\nsecond para');

    const markdown = splitIntoSections(input, { markdown: true });
    expect(markdown.map((s) => s.title)).toEqual(['not a heading']);
    expect(markdown[0]?.text).toBe('first para\n\nsecond para');
  });

  it('splits markdown without headings by paragraphs with the intro title rule', () => {
    const sections = splitIntoSections('First line\n\nsecond para\n\nthird para', { markdown: true });
    expect(sections).toHaveLength(1);
    expect(sections[0]?.title).toBe('First line');
    expect(sections[0]?.text).toBe('First line\n\nsecond para\n\nthird para');
  });

  it('defaults to markdown:false when options are omitted', () => {
    const sections = splitIntoSections('## literal\n\nbody');
    expect(sections.map((s) => s.title)).toEqual(['## literal']);
  });

  it('names continuations of the same plain/intro group `<title> (part N)`', () => {
    const paragraph = (index: number): string => `P${index} ${'p'.repeat(1000 - `P${index} `.length)}`;
    const paras = Array.from({ length: 7 }, (_, index) => paragraph(index));
    const input = paras.join('\n\n');
    const sections = splitIntoSections(input, { markdown: false });
    expectInvariants(sections);
    expect(sections.map((s) => s.title)).toEqual([
      `P0 ${'p'.repeat(1000 - 'P0 '.length)}`.slice(0, 80),
      `P0 ${'p'.repeat(1000 - 'P0 '.length)}`.slice(0, 80) + ' (part 2)',
    ]);
    expect(sections[0]?.text).toBe(paras.slice(0, 5).join('\n\n'));
    expect(sections[0]?.text.length).toBe(5008);
    expect(sections[1]?.text).toBe(paras.slice(5).join('\n\n'));
    expect(sections[1]?.text.length).toBe(2002);
    // Concatenation with `\n\n` preserves the normalized paragraphs.
    expect(joinSections(sections)).toBe(input);
  });
});

describe('splitIntoSections: packing and oversized paragraphs', () => {
  it('packs paragraphs up to exactly 6000 code units and starts a new section otherwise', () => {
    const para = (index: number): string => {
      const tag = `Q${index} `;
      return `${tag}${'q'.repeat(1000 - tag.length)}`;
    };
    const first = para(0);
    expect(first.length).toBe(1000);
    const five = Array.from({ length: 5 }, (_, index) => para(index));
    expect(five.join('\n\n').length).toBe(5008);
    const six = [...five, para(5)];
    expect(six.join('\n\n').length).toBe(6010);

    const exact = splitIntoSections(five.join('\n\n'), { markdown: false });
    expect(exact).toHaveLength(1);
    expect(exact[0]?.text.length).toBe(5008);

    const overflow = splitIntoSections(six.join('\n\n'), { markdown: false });
    expectInvariants(overflow);
    expect(overflow).toHaveLength(2);
    expect(overflow[0]?.text).toBe(five.join('\n\n'));
    expect(overflow[1]?.text).toBe(six[5]);
    expect(joinSections(overflow)).toBe(six.join('\n\n'));
    for (const section of overflow) expect(section.text.length).toBeLessThanOrEqual(6000);
  });

  it('keeps exactly-6000-char paragraphs whole and hard-cuts 6001-char ones (no data loss)', () => {
    const exact = splitIntoSections('z'.repeat(6000), { markdown: false });
    expect(exact).toHaveLength(1);
    expect(exact[0]?.text.length).toBe(6000);

    const over = splitIntoSections('z'.repeat(6001), { markdown: false });
    expectInvariants(over);
    expect(over.map((s) => s.text.length)).toEqual([6000, 1]);
    expect(over.map((s) => s.text).join('')).toBe('z'.repeat(6001));
  });

  it('cuts a long heading section at sentence boundaries and names continuations `<heading> (part N)`', () => {
    const paragraph = sentenceParagraph(8, 1400);
    const sections = splitIntoSections(`## Long analysis\n\n${paragraph}`, { markdown: true });
    expectInvariants(sections);
    expect(sections.length).toBeGreaterThanOrEqual(2);
    expect(sections[0]?.title).toBe('Long analysis');
    sections.slice(1).forEach((section, index) => {
      expect(section.title).toBe(`Long analysis (part ${index + 2})`);
    });
    // No sentence is cut: every original sentence is contained verbatim in one section.
    const sentences = paragraph.split(/(?<=[.!?…])\s+/);
    for (const sentence of sentences) {
      expect(sections.some((section) => section.text.includes(sentence)), sentence.slice(0, 40)).toBe(true);
    }
    expect(sections.map((s) => s.text).join('\n\n').replace(/\s+/g, ' ').trim()).toBe(paragraph.replace(/\s+/g, ' ').trim());
    // All parts except the last are substantial (≥ 2000) for a long heading section.
    for (const section of sections.slice(0, -1)) expect(section.text.length).toBeGreaterThanOrEqual(2000);
  });

  it('splits headings with many medium paragraphs into `<heading>` + `(part N)` sections ≥ 2000 except the last', () => {
    const paragraph = (index: number): string => `R${index} ${'r'.repeat(1000 - String(index).length - 3)}.`;
    expect(paragraph(0).length).toBe(1000);
    const body = Array.from({ length: 7 }, (_, index) => paragraph(index)).join('\n\n');
    const sections = splitIntoSections(`## Parts\n\n${body}`, { markdown: true });
    expectInvariants(sections);
    expect(sections.map((s) => s.title)).toEqual(['Parts', 'Parts (part 2)']);
    expect(sections[0]?.text.length).toBe(5008);
    expect(sections[1]?.text.length).toBe(2002);
    for (const section of sections.slice(0, -1)) expect(section.text.length).toBeGreaterThanOrEqual(2000);
    expect(joinSections(sections)).toBe(body);

    const longer = Array.from({ length: 13 }, (_, index) => paragraph(index)).join('\n\n');
    const many = splitIntoSections(`## Parts\n\n${longer}`, { markdown: true });
    expectInvariants(many);
    expect(many.map((s) => s.title)).toEqual(['Parts', 'Parts (part 2)', 'Parts (part 3)']);
    expect(many[0]?.text.length).toBe(5008);
    expect(many[1]?.text.length).toBe(5008);
    expect(many[2]?.text.length).toBe(3004);
  });

  it('cuts an oversized sentence of many lines at line boundaries, keeping every line and never exceeding 6000', () => {
    const lines = Array.from({ length: 100 }, (_, index) => `L${String(index).padStart(3, '0')}${'y'.repeat(96)}`);
    expect(lines.every((line) => line.length === 100)).toBe(true);
    const para = lines.join('\n');
    const sections = splitIntoSections(para, { markdown: false });
    expectInvariants(sections);
    expect(sections.map((s) => s.text.split('\n').length)).toEqual([59, 41]);
    expect(sections[0]?.text.length).toBe(5958);
    expect(sections[1]?.text.length).toBe(4140);
    expect(sections.flatMap((s) => s.text.split('\n'))).toEqual(lines);
  });

  it('never splits a surrogate pair when hard-cutting at 6000 code units', () => {
    // The emoji starts at index 5999: a naive cut at 6000 would split its high/low surrogates.
    const first = `${'a'.repeat(5999)}😀${'b'.repeat(500)}`;
    const sections = splitIntoSections(first, { markdown: false });
    expectInvariants(sections);
    expect(sections.map((s) => s.text.length)).toEqual([5999, 502]);
    expect(sections.map((s) => s.text).join('')).toBe(first);
    for (const section of sections) expect(LONE_SURROGATE.test(section.text), 'lone surrogate').toBe(false);

    // The emoji ends exactly at index 6000 (5998..5999): the cut after it is safe and nothing shifts.
    const second = `${'a'.repeat(5998)}😀${'b'.repeat(500)}`;
    const whole = splitIntoSections(second, { markdown: false });
    expectInvariants(whole);
    expect(whole.map((s) => s.text.length)).toEqual([6000, 500]);
    expect(whole.map((s) => s.text).join('')).toBe(second);
    for (const section of whole) expect(LONE_SURROGATE.test(section.text), 'lone surrogate').toBe(false);
  });

  it('splits a huge paragraph at sentence boundaries first, then hard-cuts an unbroken token', () => {
    const sentence = `${'s'.repeat(6500)}.`;
    const sections = splitIntoSections(sentence, { markdown: false });
    expectInvariants(sections);
    // The sentence is 6501 chars: first hard chunk 6000 (no surrogate trouble), rest 501 including the dot.
    expect(sections.map((s) => s.text.length)).toEqual([6000, 501]);
    expect(sections.map((s) => s.text).join('')).toBe(sentence);
  });
});

describe('splitIntoSections: errors and determinism', () => {
  it('throws E502 empty-text on empty/whitespace input', () => {
    for (const input of ['', '   ', '\n\n\t\n', '\uFEFF\u0000 ']) {
      const error = captureError(() => splitIntoSections(input, { markdown: true }));
      expect(error.code).toBe('E502');
      expect(error.details).toEqual({ reason: 'empty-text' });
    }
  });

  it('throws E501 sections when more than 400 sections are produced', () => {
    const headings = Array.from({ length: INGEST_LIMITS.MAX_SECTIONS + 1 }, (_, index) => `## H${index}\n\nBody ${index}`);
    const error = captureError(() => splitIntoSections(headings.join('\n\n'), { markdown: true }));
    expect(error.code).toBe('E501');
    expect(error.details).toEqual({ limit: 'sections', actual: 401, max: 400 });

    // Exactly 400 sections is allowed.
    const ok = splitIntoSections(headings.slice(0, 400).join('\n\n'), { markdown: true });
    expect(ok).toHaveLength(400);
    expectInvariants(ok);
  });

  it('is deterministic: identical input gives deep-equal sections', () => {
    const input = '## A\n\nParagraph one.\n\nParagraph two.\n\n## B\n\nParagraph three.';
    expect(splitIntoSections(input, { markdown: true })).toEqual(splitIntoSections(input, { markdown: true }));
  });

  it('normalizes input before splitting (BOM, CRLF, trailing spaces)', () => {
    const sections = splitIntoSections('\uFEFF## H  \r\n\r\nline one  \r\n\r\n\r\n\r\nline two\t\r\n', { markdown: true });
    expect(sections).toHaveLength(1);
    expect(sections[0]).toMatchObject({ idx: 0, title: 'H', text: 'line one\n\nline two' });
    expect(sections[0]?.chars).toBe('line one\n\nline two'.length);
  });
});
