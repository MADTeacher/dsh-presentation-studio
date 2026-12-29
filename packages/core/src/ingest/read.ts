/**
 * `readIngestSection` (T3.3 §3): reads one section from the canonical cache
 * `<decksRoot>/.ingest/<id>/sections.json` or, when the cache is gone, from the
 * first valid deck mirror `<decksRoot>/<deck>/build/ingest/<id>/sections.json`
 * (directories with `deck.yaml`, sorted by name). Read-only: never writes.
 *
 * Errors: bad `ingestId` / non-integer `sectionIdx` (direct core call) → E500;
 * unknown id or out-of-range section → E504 `{ingestId}`; a found but invalid
 * `sections.json` → E502 `{reason: 'corrupt-sections', ingestId}`.
 *
 * @module ingest/read
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { INGEST_LIMITS } from './limits.js';
import {
  corruptSections,
  deckMarkerPath,
  ingestCacheSectionsPath,
  ingestMirrorSectionsPath,
  isIngestId,
  readSectionsCandidate,
} from './store.js';
import { ingestFail } from './extract/common.js';
import type { IngestReadResult, StoredSectionsFile } from './types.js';

export interface ReadIngestSectionOptions {
  decksRoot: string;
  ingestId: string;
  sectionIdx: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Mirror candidates: direct children of `decksRoot` that are decks (have `deck.yaml`), sorted by name. */
function mirrorCandidates(decksRoot: string, ingestId: string): string[] {
  let entries: { name: string; isDirectory(): boolean }[];
  try {
    entries = readdirSync(decksRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && entry.name !== '.ingest')
    .map((entry) => entry.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: string[] = [];
  for (const name of names) {
    const deckRoot = join(decksRoot, name);
    if (!existsSync(deckMarkerPath(deckRoot))) continue;
    const candidate = ingestMirrorSectionsPath(deckRoot, ingestId);
    if (existsSync(candidate)) out.push(candidate);
  }
  return out;
}

/**
 * Reads one cached ingest section (up to `MAX_READ_CHARS` = 8000 code units;
 * longer sections are cut to 7999 + `…` with `truncated: true`). No writes.
 */
export async function readIngestSection(options: ReadIngestSectionOptions): Promise<IngestReadResult> {
  if (!isPlainObject(options)) {
    return ingestFail('E500', 'readIngestSection: ожидается объект {decksRoot, ingestId, sectionIdx}', { reason: 'invalid-options' });
  }
  if (typeof options.decksRoot !== 'string' || options.decksRoot.trim() === '') {
    return ingestFail('E500', 'decksRoot: ожидается непустой путь к корню дек', { reason: 'decks-root' });
  }
  const ingestId = options.ingestId;
  if (!isIngestId(ingestId)) {
    return ingestFail('E500', `ingestId «${String(ingestId)}» недопустим: ожидается ^[a-z0-9][a-z0-9-]{0,63}$`, {
      reason: 'invalid-ingest-id',
      ingestId: ingestId ?? null,
    });
  }
  const sectionIdx = options.sectionIdx;
  if (typeof sectionIdx !== 'number' || !Number.isInteger(sectionIdx) || sectionIdx < 0) {
    return ingestFail('E500', `sectionIdx «${String(sectionIdx)}» недопустим: ожидается целое число ≥ 0`, {
      reason: 'invalid-section-idx',
      sectionIdx: sectionIdx ?? null,
    });
  }

  const decksRoot = resolve(options.decksRoot);
  const candidates = [ingestCacheSectionsPath(decksRoot, ingestId), ...mirrorCandidates(decksRoot, ingestId)];

  let found: StoredSectionsFile | undefined;
  let sawCorrupt = false;
  for (const candidate of candidates) {
    const result = readSectionsCandidate(candidate, ingestId);
    if (result.status === 'ok') {
      found = result.doc;
      break;
    }
    if (result.status === 'corrupt') sawCorrupt = true;
  }
  if (found === undefined) {
    if (sawCorrupt) return corruptSections(ingestId);
    return ingestFail('E504', `ingest «${ingestId}» не найден: вызовите ingest_prepare заново`, { ingestId });
  }

  const sections = found.sections;
  const section = sections[sectionIdx];
  if (section === undefined) {
    return ingestFail('E504', `раздел ${sectionIdx} не найден в ingest «${ingestId}» (разделов: ${sections.length})`, {
      ingestId,
      sectionIdx,
      sectionCount: sections.length,
    });
  }

  const totalChars = section.text.length;
  let text = section.text;
  let truncated = false;
  if (text.length > INGEST_LIMITS.MAX_READ_CHARS) {
    text = `${text.slice(0, INGEST_LIMITS.MAX_READ_CHARS - 1)}…`;
    truncated = true;
  }
  return {
    ingestId,
    sectionIdx,
    title: section.title,
    text,
    chars: text.length,
    totalChars,
    truncated,
    sectionCount: sections.length,
  };
}
