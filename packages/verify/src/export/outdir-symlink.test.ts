/**
 * T1.11 m8 — independent verification of the outDir guards (implemented in T1.10 B1):
 * `realpath` for outDir / cleanup entries, no following symlinks or junctions when
 * deleting (only the link itself is removed), and case-insensitive comparison of the
 * default `export/<slug>` path on Windows.
 *
 * These tests complement `export.test.ts` (T1.10 m8): they cover the cwd and
 * `export/` junction targets and a cleanup that replaces BOTH export-owned
 * directories (`assets`, `thumbnails`) with junctions to one external directory.
 * Junctions are created with `symlinkSync(..., 'junction')` on Windows (no admin
 * rights needed); a failure to create one fails the test explicitly.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { exportDeck, type PresentationError } from '@prs/core';

import { DECK_SLUG, assertNoCompileErrors, compileInline, writeInlineDeck, type InlineDeckOptions } from './fixture';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const temps: string[] = [];
const links: string[] = [];

function deckFixture(options: InlineDeckOptions = {}) {
  const temp = writeInlineDeck(options);
  temps.push(temp.base);
  return temp;
}

/** Directory link: a junction on Windows (works without admin), a dir symlink elsewhere. */
function makeDirLink(target: string, link: string): void {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    throw new Error(`не удалось создать junction/symlink ${link} → ${target}: ${error instanceof Error ? error.message : String(error)}`);
  }
  links.push(link);
}

afterEach(() => {
  // Unlink the links themselves first so cleanup can never walk into their targets.
  for (const link of links.splice(0)) {
    try {
      if (lstatSync(link).isSymbolicLink()) rmSync(link, { force: true });
    } catch {
      // already gone
    }
  }
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function compiledDeck() {
  const temp = deckFixture();
  const { deck, compiled } = await compileInline(temp.root);
  assertNoCompileErrors(compiled);
  return { temp, deck, compiled };
}

async function rejectCode(promise: Promise<unknown>, code: string): Promise<PresentationError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason as PresentationError,
  );
  expect(error, `ожидалась ошибка ${code}`).toBeDefined();
  expect(error?.code).toBe(code);
  return error as PresentationError;
}

describe('T1.11 m8: outDir-гарды через realpath — независимая проверка', () => {
  it('outDir — junction на cwd или на export/ → E302; export/keep.txt и исходники дека целы', async () => {
    const { temp, deck, compiled } = await compiledDeck();
    const slidesBefore = readFileSync(join(temp.root, 'slides', '01-intro.html'), 'utf8');
    const exportDir = join(temp.root, 'export');
    mkdirSync(exportDir, { recursive: true });
    writeFileSync(join(exportDir, 'keep.txt'), 'keep\n', 'utf8');

    const cwdLink = join(temp.base, 'cwd-link');
    makeDirLink(process.cwd(), cwdLink);
    const exportLink = join(temp.base, 'export-link');
    makeDirLink(exportDir, exportLink);

    const cwdError = await rejectCode(exportDeck(deck, compiled, { targets: ['html'], outDir: cwdLink }), 'E302');
    expect(cwdError.message).toContain('рабочим каталогом');
    const exportError = await rejectCode(exportDeck(deck, compiled, { targets: ['html'], outDir: exportLink }), 'E302');
    expect(exportError.message).toContain('внутри деки');

    expect(existsSync(join(temp.root, 'export', `${DECK_SLUG}.html`))).toBe(false);
    expect(readFileSync(join(exportDir, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(readFileSync(join(temp.root, 'slides', '01-intro.html'), 'utf8')).toBe(slidesBefore);
    expect(existsSync(join(process.cwd(), `${DECK_SLUG}.html`))).toBe(false);
  });

  it('Windows: default-путь export/<slug> сравнивается без учёта регистра и для каталога, и для slug (EXPORT/INLINE-E2E); повторный default-экспорт переиспользует его', async () => {
    if (process.platform !== 'win32') return; // case-insensitive only on Windows; on POSIX this is a foreign in-deck path (covered by T1.10/export.test.ts)
    const { temp, deck, compiled } = await compiledDeck();
    const alt = join(temp.root, 'EXPORT', DECK_SLUG.toUpperCase());
    const result = await exportDeck(deck, compiled, { targets: ['html'], outDir: alt });
    expect(result.dir).toBe(alt);
    expect(result.checks?.ok).toBe(true);
    // Written through the differently-cased path, visible at the canonical default location.
    expect(existsSync(join(result.dir, `${DECK_SLUG}.html`))).toBe(true);
    expect(existsSync(join(temp.root, 'export', DECK_SLUG, 'assets', 'theme.css'))).toBe(true);
    const viaDefault = readFileSync(join(temp.root, 'export', DECK_SLUG, `${DECK_SLUG}.html`), 'utf8');
    expect(viaDefault).toContain('<div class="reveal prs-slide">');
    expect(readFileSync(join(result.dir, `${DECK_SLUG}.html`), 'utf8')).toBe(viaDefault);

    const again = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(again.checks?.ok).toBe(true);
    expect(readFileSync(join(again.dir, `${DECK_SLUG}.html`), 'utf8')).toBe(viaDefault);
    expect(existsSync(join(temp.root, 'slides', '01-intro.html'))).toBe(true);
    expect(existsSync(join(alt, 'keep.txt'))).toBe(false);
  });

  it('очистка экспорта снимает junction-записи assets/ и thumbnails/, не следуя во внешний каталог: keep.txt цели цел, новые реальные каталоги на месте', async () => {
    const { temp, deck, compiled } = await compiledDeck();
    const first = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(first.checks?.ok).toBe(true);
    expect(existsSync(join(first.dir, 'assets', 'theme.css'))).toBe(true);

    const precious = join(temp.base, 'precious');
    mkdirSync(precious, { recursive: true });
    writeFileSync(join(precious, 'keep.txt'), 'do not delete me\n', 'utf8');
    writeFileSync(join(precious, 'inner.md'), 'notes\n', 'utf8');

    // Both export-owned directories of the previous export are replaced by junctions
    // to the external directory (the classic data-loss vector for blind `rm -rf`).
    rmSync(join(first.dir, 'assets'), { recursive: true, force: true });
    makeDirLink(precious, join(first.dir, 'assets'));
    makeDirLink(precious, join(first.dir, 'thumbnails'));
    expect(lstatSync(join(first.dir, 'assets')).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(first.dir, 'thumbnails')).isSymbolicLink()).toBe(true);

    const second = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(second.dir).toBe(first.dir);
    expect(second.checks?.ok).toBe(true);
    // Only the links were removed; the external directory and its files are intact,
    // and nothing was written through the links into it.
    expect(readFileSync(join(precious, 'keep.txt'), 'utf8')).toBe('do not delete me\n');
    expect(readFileSync(join(precious, 'inner.md'), 'utf8')).toBe('notes\n');
    expect(existsSync(join(precious, 'theme.css'))).toBe(false);
    expect(existsSync(join(precious, 'runtime.js'))).toBe(false);
    expect(existsSync(join(precious, 'img'))).toBe(false);
    // Fresh, real export-owned entries were committed in their place.
    expect(lstatSync(join(second.dir, 'assets')).isSymbolicLink()).toBe(false);
    expect(lstatSync(join(second.dir, 'assets')).isDirectory()).toBe(true);
    expect(existsSync(join(second.dir, 'assets', 'theme.css'))).toBe(true);
    expect(existsSync(join(second.dir, 'assets', 'runtime.js'))).toBe(true);
    // html-only re-export owns `thumbnails/` too: the stale junction is gone (no manifest → no thumbnails).
    expect(existsSync(join(second.dir, 'thumbnails'))).toBe(false);
    // The deck itself was not touched.
    expect(readFileSync(join(temp.root, 'deck.yaml'), 'utf8')).toContain(`id: ${DECK_SLUG}`);
  });
});
