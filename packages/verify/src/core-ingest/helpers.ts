/**
 * Shared helpers of the T3.3 core-ingest tests.
 *
 * Fixtures under `fixtures/ingest/**` and `fixtures/decks/**` are read-only;
 * every test writes only into a fresh `mkdtemp(join(tmpdir(), 'prs-core-ingest-'))`
 * root. No live network: URL tests inject `fetchImpl` and `readabilityExtractor`
 * (one integration test runs the real Playwright Readability over fixture HTML).
 */
import { cpSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { IngestSection } from '@prs/core';

/** Absolute repository root (`packages/verify/src/core-ingest/helpers.ts` → `../../../..`). */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../..', import.meta.url));

/** Directory of the static ingest sources (`fixtures/ingest/sources`). */
export const INGEST_SOURCES: string = join(REPO_ROOT, 'fixtures', 'ingest', 'sources');

/** Absolute path of one ingest fixture source. */
export function fixtureSource(name: string): string {
  return join(INGEST_SOURCES, name);
}

/**
 * Fresh temp root (`prs-core-ingest-…`); the caller removes it.
 * Canonicalised because Windows `%TEMP%` can be an 8.3 short path while
 * DeckService reports paths resolved by `realpathSync`.
 */
export function makeTempRoot(prefix = 'prs-core-ingest-'): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

/** Copies a deck fixture to `<destRoot>/<name>` and returns the copy's absolute path. */
export function copyDeckFixture(name: 'basic' | 'cyrillic', destRoot: string, destName = name): string {
  const dest = join(destRoot, destName);
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', name), dest, { recursive: true });
  return dest;
}

/** A `Response` with a `text/html; charset=utf-8` content type by default. */
export function htmlResponse(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8', ...headers } });
}

/** A `Response` with the given content type (or none when `null`). */
export function responseWith(body: string, contentType: string | null, status = 200): Response {
  const headers: Record<string, string> = {};
  if (contentType !== null) headers['content-type'] = contentType;
  return new Response(body, { status, headers });
}

/** Concatenates section texts the same way the splitter joins paragraphs (`\n\n`). */
export function joinSections(sections: readonly IngestSection[]): string {
  return sections.map((section) => section.text).join('\n\n');
}

/** Deterministic long paragraph made of `count` sentences of roughly `charsEach` chars (Latin, ends with `.`). */
export function sentenceParagraph(count: number, charsEach: number, prefix = 'Sentence'): string {
  const sentences: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const head = `${prefix} ${i + 1}: `;
    const fill = 'lorem ipsum dolor sit amet '.repeat(1000).slice(0, Math.max(0, charsEach - head.length - 1));
    sentences.push(`${head}${fill}.`);
  }
  return sentences.join(' ');
}
