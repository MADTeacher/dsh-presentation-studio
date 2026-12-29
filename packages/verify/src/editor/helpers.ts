/**
 * Shared helpers of the T4.1 `test:edit-golden` layer (`packages/verify/src/editor`).
 *
 * Rules:
 * - fixtures under `fixtures/**` are only READ (copied); every test writes to
 *   a fresh `mkdtemp(join(tmpdir(), 'prs-editor-'))` root, never to fixtures;
 * - one `DeckService` per test file, closed in `afterAll` (a little `miniDeck`
 *   or a copy of `fixtures/decks/basic` per test keeps tests independent);
 * - all host calls go through the public `runUiCommand` surface (as the client
 *   does), never through internal editing helpers directly;
 * - golden sources/expected results for `prs_slide_patch` are small literal
 *   slides written to a mini deck (`GOLDEN_*` constants in the test file).
 */
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { runUiCommand } from '@madteacher/dsh-presentation-studio/host';
import type { DeckService } from '@madteacher/dsh-presentation-studio/host';

/** Absolute repository root (`packages/verify/src/editor/helpers.ts` → `../../../../..`?). */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../../', import.meta.url));
export const FIXTURE_BASIC = join(REPO_ROOT, 'fixtures', 'decks', 'basic');

/** Unified envelope as seen by a UI command caller (payload fields are `unknown`). */
export type EditorEnvelope =
  | { ok: true; [key: string]: unknown }
  | {
      ok: false;
      error: { code: string; message: string; line?: number; column?: number; file?: string; details?: Record<string, unknown> };
    };

/** Fresh temp decks root; the caller removes it. */
export function makeTempRoot(prefix = 'prs-editor-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Copies `fixtures/decks/basic` to `<root>/<deckId>` (read-only fixture → writable copy). */
export function copyBasicDeck(root: string, deckId = 'basic'): string {
  const dest = join(root, deckId);
  cpSync(FIXTURE_BASIC, dest, { recursive: true });
  return dest;
}

/**
 * Writes a minimal valid deck (`deck.yaml`, empty `assets/`, `slides/<file>`) —
 * used for the small golden slides of the patch/source_put tests. The deck id
 * is the directory name (`deckId`), `deck.yaml.id` mirrors it.
 */
export function writeMiniDeck(root: string, deckId: string, slides: readonly { readonly file: string; readonly source: string }[]): string {
  const deckRoot = join(root, deckId);
  mkdirSync(join(deckRoot, 'slides'), { recursive: true });
  mkdirSync(join(deckRoot, 'assets'), { recursive: true });
  writeFileSync(
    join(deckRoot, 'deck.yaml'),
    ['format: 1', `id: ${deckId}`, `title: ${deckId}`, 'theme: default', 'aspect: "16:9"', ''].join('\n'),
    'utf8',
  );
  for (const slide of slides) writeFileSync(join(deckRoot, 'slides', slide.file), slide.source, 'utf8');
  return deckRoot;
}

/** Runs one UI command through `runUiCommand` with JSON arguments (the client's own path). */
export async function runUi(
  service: DeckService,
  name: string,
  args: unknown = {},
  sessionId = 's1',
  agentRunning = false,
): Promise<EditorEnvelope> {
  return (await runUiCommand(service, name, JSON.stringify(args ?? {}), sessionId, agentRunning)) as unknown as EditorEnvelope;
}

/** Narrows a failed envelope; throws when the command unexpectedly succeeded. */
export function errorOf(env: EditorEnvelope): { code: string; message: string; line?: number; column?: number; file?: string; details?: Record<string, unknown> } {
  if (env.ok) throw new Error('expected an error envelope, got ok');
  return env.error;
}

/** Successful envelope payload as a loose record. */
export function payloadOf(env: EditorEnvelope): Record<string, unknown> {
  if (!env.ok) throw new Error(`expected ok, got ${env.error.code}: ${env.error.message}`);
  return env;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function readBytes(file: string): Buffer {
  return readFileSync(file);
}

export function readText(file: string): string {
  return readFileSync(file, 'utf8');
}

/** Every `*.tmp` file under `root` (recursively), sorted — must be empty after any command. */
export function tmpFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: { name: string; isDirectory(): boolean }[] = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.tmp')) out.push(full);
    }
  };
  walk(root);
  out.sort();
  return out;
}

/** `{from, to, insert}` diff result of `computeDocChange` for tests. */
export interface DocChange {
  from: number;
  to: number;
  insert: string;
}
