/**
 * Splitting normalized text into ingest sections (T3.3 §5).
 *
 * `md` / `text` are split by ATX headings (`#`…`######`) outside fenced code
 * blocks; an intro before the first heading and plain text without headings are
 * split by paragraphs. `docx` / `pdf` / `url` pass `markdown: false` and are
 * split by paragraphs only. Paragraphs are packed into sections of at most
 * `TARGET_SECTION_CHARS` (6000) UTF-16 code units; overlong paragraphs are cut
 * at sentence boundaries, then at line boundaries, then hard at 6000 (never
 * between a high and a low surrogate). Every heading group starts a new
 * section; continuations are named `<title> (part N)`.
 *
 * @module ingest/split
 */

import { PresentationError } from '../errors.js';
import { INGEST_LIMITS } from './limits.js';
import { normalizeExtractedText } from './normalize.js';
import type { IngestSection } from './types.js';

/** ATX heading: 1–6 `#` at the very start of the line, whitespace, title, optional closing `#`s. */
const HEADING_RE = /^#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const BLANK_RE = /^[ \t]*$/;
const SENTENCE_BOUNDARY_RE = /(?<=[.!?…])\s+/;

interface Fence {
  readonly ch: string;
  readonly len: number;
}

function openFence(line: string): Fence | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (match === null) return null;
  const run = match[1] as string;
  const info = match[2] ?? '';
  // A backtick fence's info string cannot contain a backtick (CommonMark).
  if (run[0] === '`' && info.includes('`')) return null;
  return { ch: run[0] as string, len: run.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const match = FENCE_CLOSE_RE.exec(line);
  if (match === null) return false;
  const run = match[1] as string;
  return run[0] === fence.ch && run.length >= fence.len;
}

/** Title of an ATX heading line, or `null` when the line is not a heading. */
export function parseHeadingLine(line: string): string | null {
  const match = HEADING_RE.exec(line);
  if (match === null) return null;
  const title = (match[1] as string).trim();
  return title === '' ? null : title;
}

/**
 * First ATX heading outside fenced code in `text`, or `undefined`. Used for the
 * optional top-level `title` of `sections.json`.
 */
export function findFirstHeading(text: string): string | undefined {
  const normalized = normalizeExtractedText(text);
  if (normalized === '') return undefined;
  let fence: Fence | null = null;
  for (const line of normalized.split('\n')) {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    const opening = openFence(line);
    if (opening !== null) {
      fence = opening;
      continue;
    }
    const heading = parseHeadingLine(line);
    if (heading !== null) return heading;
  }
  return undefined;
}

type GroupKind = 'heading' | 'intro' | 'plain';

interface Group {
  readonly kind: GroupKind;
  readonly heading: string | null;
  readonly lines: string[];
}

/** Splits a body into paragraphs; blank lines inside fenced code (markdown only) do not split. */
function bodyBlocks(lines: readonly string[], markdown: boolean): string[] {
  const blocks: string[] = [];
  let buf: string[] = [];
  let fence: Fence | null = null;

  const flush = (): void => {
    const block = buf.join('\n').trim();
    if (block !== '') blocks.push(block);
    buf = [];
  };

  for (const line of lines) {
    if (markdown) {
      if (fence !== null) {
        buf.push(line);
        if (closesFence(line, fence)) fence = null;
        continue;
      }
      const opening = openFence(line);
      if (opening !== null) {
        fence = opening;
        buf.push(line);
        continue;
      }
    }
    if (BLANK_RE.test(line)) {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return blocks;
}

/** First non-empty line of the body, trimmed to at most 80 code units; `fallback` if none. */
function firstLineTitle(blocks: readonly string[], fallback: string): string {
  const first = blocks[0];
  if (first === undefined) return fallback;
  const line = (first.split('\n')[0] ?? '').trim();
  if (line === '') return fallback;
  return line.slice(0, 80).trim() || fallback;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Hard cut of a string into pieces of at most `max` code units, never splitting a surrogate pair. */
function hardCut(text: string, max: number): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + max, text.length);
    if (end < text.length && end - 1 > start) {
      const before = text.charCodeAt(end - 1);
      const after = text.charCodeAt(end);
      if (isHighSurrogate(before) && isLowSurrogate(after)) end -= 1;
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces;
}

/** Cuts a single oversized line (no sentence/line break left) into ≤ `max` chunks. */
function splitLongLine(line: string, max: number): string[] {
  return hardCut(line, max).map((piece) => piece.trim()).filter((piece) => piece !== '');
}

/** Splits an oversized sentence at line boundaries; a line longer than `max` is hard-cut. */
function splitSentenceByLines(sentence: string, max: number): string[] {
  const chunks: string[] = [];
  let acc = '';
  const flush = (): void => {
    const text = acc.trim();
    if (text !== '') chunks.push(text);
    acc = '';
  };
  for (const line of sentence.split('\n')) {
    if (line.length > max) {
      flush();
      chunks.push(...splitLongLine(line, max));
      continue;
    }
    if (acc === '') acc = line;
    else if (acc.length + 1 + line.length <= max) acc += `\n${line}`;
    else {
      flush();
      acc = line;
    }
  }
  flush();
  return chunks;
}

/**
 * Splits a paragraph longer than `max` into chunks of at most `max` code units:
 * first at sentence boundaries, then at line boundaries, then hard. Sentences
 * are rejoined with a single space; line pieces with a newline; hard-cut pieces
 * keep their exact content.
 */
function splitOversizedBlock(block: string, max: number): string[] {
  if (block.length <= max) return [block];
  const sentences = block.split(SENTENCE_BOUNDARY_RE);
  const chunks: string[] = [];
  let acc = '';
  const flush = (): void => {
    const text = acc.trim();
    if (text !== '') chunks.push(text);
    acc = '';
  };
  for (const sentence of sentences) {
    if (sentence.length > max) {
      flush();
      chunks.push(...splitSentenceByLines(sentence, max));
      continue;
    }
    if (acc === '') acc = sentence;
    else if (acc.length + 1 + sentence.length <= max) acc += ` ${sentence}`;
    else {
      flush();
      acc = sentence;
    }
  }
  flush();
  return chunks;
}

/** Packs paragraph chunks into strings of at most `max` code units, separated by `\n\n`. */
function packChunks(chunks: readonly string[], max: number): string[] {
  const packed: string[] = [];
  let current = '';
  for (const chunk of chunks) {
    if (chunk === '') continue;
    if (current === '') current = chunk;
    else if (current.length + 2 + chunk.length <= max) current += `\n\n${chunk}`;
    else {
      packed.push(current);
      current = chunk;
    }
  }
  if (current !== '') packed.push(current);
  return packed;
}

/**
 * Splits `text` into sections.
 *
 * `opts.markdown` (default `false`): recognise ATX headings and fenced code
 * blocks. The text is normalized first (`normalizeExtractedText`). Empty input
 * (or markdown that contains only headings without body) throws `E502`
 * `{reason: 'empty-text'}`; more than `MAX_SECTIONS` sections throw `E501`
 * `{limit: 'sections', actual, max}`.
 */
export function splitIntoSections(text: string, opts?: { markdown?: boolean }): IngestSection[] {
  const markdown = opts?.markdown === true;
  const max = INGEST_LIMITS.TARGET_SECTION_CHARS;
  const normalized = normalizeExtractedText(text);
  if (normalized === '') {
    throw new PresentationError({ code: 'E502', message: 'не удалось разбить текст на разделы: текст пуст', details: { reason: 'empty-text' } });
  }

  const groups: Group[] = [];
  let current: Group = { kind: markdown ? 'intro' : 'plain', heading: null, lines: [] };
  let fence: Fence | null = null;
  for (const line of normalized.split('\n')) {
    if (markdown) {
      if (fence !== null) {
        current.lines.push(line);
        if (closesFence(line, fence)) fence = null;
        continue;
      }
      const opening = openFence(line);
      if (opening !== null) {
        fence = opening;
        current.lines.push(line);
        continue;
      }
      const heading = parseHeadingLine(line);
      if (heading !== null) {
        groups.push(current);
        current = { kind: 'heading', heading, lines: [] };
        continue;
      }
    }
    current.lines.push(line);
  }
  groups.push(current);

  const drafts: { title: string; text: string }[] = [];
  for (const group of groups) {
    const blocks = bodyBlocks(group.lines, markdown);
    if (blocks.length === 0) continue;

    let baseTitle: string;
    if (group.kind === 'heading') baseTitle = group.heading ?? 'Section';
    else if (group.kind === 'intro') baseTitle = firstLineTitle(blocks, 'Introduction');
    else baseTitle = firstLineTitle(blocks, 'Section 1');

    const chunks: string[] = [];
    for (const block of blocks) chunks.push(...splitOversizedBlock(block, max));
    const packed = packChunks(chunks, max);
    packed.forEach((sectionText, index) => {
      drafts.push({
        title: index === 0 ? baseTitle : `${baseTitle} (part ${index + 1})`,
        text: sectionText,
      });
    });
  }

  if (drafts.length === 0) {
    throw new PresentationError({
      code: 'E502',
      message: 'не удалось разбить текст на разделы: после заголовков нет текста',
      details: { reason: 'empty-text' },
    });
  }
  if (drafts.length > INGEST_LIMITS.MAX_SECTIONS) {
    throw new PresentationError({
      code: 'E501',
      message: `текст разбивается на ${drafts.length} разделов — больше максимума ${INGEST_LIMITS.MAX_SECTIONS}`,
      details: { limit: 'sections', actual: drafts.length, max: INGEST_LIMITS.MAX_SECTIONS },
    });
  }

  return drafts.map((draft, idx) => ({
    idx,
    title: draft.title,
    chars: draft.text.length,
    text: draft.text,
  }));
}
