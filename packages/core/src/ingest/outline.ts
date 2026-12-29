/**
 * `writeDeckOutline` (T3.3 §3): writes the deck plan Markdown into
 * `<deckRoot>/build/ingest/<lastIngestId>/outline.md` when `current.json` is a
 * valid pointer and that ingest's `sections.json` exists, otherwise into
 * `<deckRoot>/build/ingest/outline.md`. Markdown is validated (non-empty after
 * trim, no NUL, at most `MAX_OUTLINE_CHARS` code units), BOM/CRLF are
 * normalized to LF and the content itself is kept intact (`trimEnd() + "\n"`).
 * Slides, `deck.json` and `deck.yaml` are never touched.
 *
 * @module ingest/outline
 */

import { statSync } from 'node:fs';
import { resolve } from 'node:path';

import { INGEST_LIMITS } from './limits.js';
import { resolveOutlineTarget, writeTextAtomic } from './store.js';
import { errorMessage, ingestFail } from './extract/common.js';
import type { OutlineWriteResult } from './types.js';

export interface WriteDeckOutlineOptions {
  deckRoot: string;
  markdown: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Writes the outline and returns `{path}` (absolute). Invalid arguments /
 * missing deck root → E500; too long → E501 `outline-chars`; write failure →
 * E011 (the previous file is preserved when possible: temp file + rename).
 */
export async function writeDeckOutline(options: WriteDeckOutlineOptions): Promise<OutlineWriteResult> {
  if (!isPlainObject(options)) {
    return ingestFail('E500', 'writeDeckOutline: ожидается объект {deckRoot, markdown}', { reason: 'invalid-options' });
  }
  if (typeof options.deckRoot !== 'string' || options.deckRoot.trim() === '') {
    return ingestFail('E500', 'deckRoot: ожидается непустой путь к корню деки', { reason: 'deck-root' });
  }
  const deckRoot = resolve(options.deckRoot);
  let isDirectory = false;
  try {
    isDirectory = statSync(deckRoot).isDirectory();
  } catch (error) {
    return ingestFail('E500', `deckRoot «${deckRoot}» не существует или недоступен: ${errorMessage(error)}`, { reason: 'deck-root', deckRoot });
  }
  if (!isDirectory) {
    return ingestFail('E500', `deckRoot «${deckRoot}» не является каталогом`, { reason: 'deck-root', deckRoot });
  }

  const markdown = options.markdown;
  if (typeof markdown !== 'string') {
    return ingestFail('E500', 'markdown: ожидается строка', { reason: 'invalid-markdown' });
  }
  if (markdown.includes('\u0000')) {
    return ingestFail('E500', 'markdown: содержит запрещённый символ NUL (\\u0000)', { reason: 'nul-byte' });
  }
  if (markdown.length > INGEST_LIMITS.MAX_OUTLINE_CHARS) {
    return ingestFail('E501', `план длиннее допустимых ${INGEST_LIMITS.MAX_OUTLINE_CHARS} символов`, {
      limit: 'outline-chars',
      actual: markdown.length,
      max: INGEST_LIMITS.MAX_OUTLINE_CHARS,
    });
  }
  const normalized = markdown.replace(/^\uFEFF+/, '').replace(/\r\n?/g, '\n');
  if (normalized.trim() === '') {
    return ingestFail('E500', 'markdown: план пуст или состоит из пробелов', { reason: 'empty-markdown' });
  }
  const content = `${normalized.trimEnd()}\n`;
  const path = resolveOutlineTarget(deckRoot);
  writeTextAtomic(path, content);
  return { path };
}
