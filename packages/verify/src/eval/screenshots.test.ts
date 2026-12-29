/**
 * T3.4 — `eval/screenshots.mjs`: argument parsing/errors (exit 2) and a live
 * single-slide render on a temp copy of `fixtures/decks/cyrillic` (PNG 1280×720,
 * `<NN>-<slideId>.png`). Not used by `--score`; meant for the real deck #2.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  CYRILLIC_DECK,
  cleanupTempRoots,
  copyFixture,
  loadScreenshotsModule,
  pngSize,
  runScreenshotsCli,
  tempRoot,
} from './helpers';

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

const mod = await loadScreenshotsModule();

afterAll(cleanupTempRoots);

describe('eval/screenshots.mjs: аргументы', () => {
  it('--help → exit 0, справка с --deck/--out/--width/--slides', async () => {
    const result = await runScreenshotsCli(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Eval screenshots helper');
    expect(result.stdout).toContain('--deck');
    expect(result.stdout).toContain('--out');
    expect(result.stdout).toContain('--width');
    expect(result.stdout).toContain('--slides');
    expect(result.stderr).toBe('');
  });

  it('без --deck / без --out / плохой --width / неизвестный флаг / позиционный аргумент → exit 2', async () => {
    const cases: Array<{ name: string; args: string[] }> = [
      { name: 'без аргументов', args: [] },
      { name: 'без --deck', args: ['--out', 'shots'] },
      { name: 'без --out', args: ['--deck', 'some-deck'] },
      { name: '--width 0', args: ['--deck', 'some-deck', '--out', 'shots', '--width', '0'] },
      { name: '--width abc', args: ['--deck', 'some-deck', '--out', 'shots', '--width', 'abc'] },
      { name: '--width 4000', args: ['--deck', 'some-deck', '--out', 'shots', '--width', '4000'] },
      { name: 'неизвестный флаг', args: ['--deck', 'some-deck', '--out', 'shots', '--nope'] },
      { name: 'позиционный аргумент', args: ['--deck', 'some-deck', '--out', 'shots', 'extra'] },
      { name: 'пустой --slides', args: ['--deck', 'some-deck', '--out', 'shots', '--slides', ' , '] },
      { name: '--deck без значения', args: ['--out', 'shots', '--deck'] },
    ];
    for (const item of cases) {
      const result = await runScreenshotsCli(item.args);
      expect(result.code, `${item.name}: ${result.stderr}`).toBe(2);
      expect(result.stderr.length, item.name).toBeGreaterThan(0);
    }
  });

  it('parseScreenshotsArgs: значения по умолчанию, --slides с повторами/пробелами, ошибки', () => {
    expect(mod.parseScreenshotsArgs(['--deck', 'd', '--out', 'o'])).toEqual({ help: false, deck: 'd', out: 'o', width: 1280, slides: null });
    expect(mod.parseScreenshotsArgs(['--deck=d', '--out=o', '--width', '1920', '--slides', 'a, b ,a'])).toEqual({
      help: false,
      deck: 'd',
      out: 'o',
      width: 1920,
      slides: ['a', 'b'],
    });
    expect(mod.parseScreenshotsArgs(['--help'])).toEqual({ help: true });
    expect(() => mod.parseScreenshotsArgs(['--out', 'o'])).toThrow(/--deck/);
    expect(() => mod.parseScreenshotsArgs(['--deck', 'd'])).toThrow(/--out/);
    expect(() => mod.parseScreenshotsArgs(['--deck', 'd', '--out', 'o', '--width', '0'])).toThrow(/--width/);
    expect(() => mod.parseScreenshotsArgs(['--deck', 'd', '--out', 'o', '--slides', ' , '])).toThrow(/--slides/);
  });
});

describe('eval/screenshots.mjs: живой рендер PNG 1280×720', () => {
  it('на копии cyrillic с --slides title создаёт ровно один PNG 1280×720 с именем 01-title.png', async () => {
    const root = tempRoot('prs-eval-shots-');
    const deck = join(root, 'cyrillic');
    copyFixture(CYRILLIC_DECK, deck);
    const out = join(root, 'shots');
    const result = await runScreenshotsCli(['--deck', deck, '--out', out, '--slides', 'title'], { timeoutMs: 240_000 });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('01-title.png');
    expect(result.stdout).toContain('PNG:');
    const files = readdirSync(out).filter((name) => name.endsWith('.png'));
    expect(files).toEqual(['01-title.png']);
    const png = readFileSync(join(out, '01-title.png'));
    expect(png.length).toBeGreaterThan(1000);
    expect(pngSize(png)).toEqual({ width: 1280, height: 720 });
    // The helper built the deck first (deck.json generated in the temp copy).
    expect(existsSync(join(deck, 'deck.json'))).toBe(true);
  });

  it('неизвестный id в --slides → exit 2, PNG не создаются', async () => {
    const root = tempRoot('prs-eval-shots-unknown-');
    const deck = join(root, 'cyrillic');
    copyFixture(CYRILLIC_DECK, deck);
    const out = join(root, 'shots');
    const result = await runScreenshotsCli(['--deck', deck, '--out', out, '--slides', 'no-such-slide'], { timeoutMs: 240_000 });
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/неизвестн/i);
    expect(existsSync(out) ? readdirSync(out).filter((name) => name.endsWith('.png')) : []).toEqual([]);
  });

  it('несуществующая дека → exit 1, понятная ошибка', async () => {
    const root = tempRoot('prs-eval-shots-missing-');
    const result = await runScreenshotsCli(['--deck', join(root, 'nope'), '--out', join(root, 'shots')], { timeoutMs: 60_000 });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/каталог деки не найден/);
  });
});
