#!/usr/bin/env node
/**
 * Screenshot helper for T3.5: renders every slide (or selected ones) of a deck
 * to PNG at a given width (default 1280 → 1280×720) via `prs build` + `prs render`.
 *
 *   node eval/screenshots.mjs --deck <root> --out <dir> [--width 1280] [--slides id1,id2]
 *
 * Files are named `<NN>-<slideId>.png` where NN is the slide's 1-based position
 * in the deck (so selecting one slide keeps its deck number). Exit codes:
 * 0 — all PNGs created; 1 — build/deck/render failure; 2 — bad arguments.
 *
 * This helper is not used by `--score` (which runs `prs render` itself when
 * `--screenshots` is given); it is meant for the real deck #2 and manual runs.
 */

import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { REPO_ROOT } from './lib/tasks.mjs';
import { runPrs } from './lib/observe.mjs';

export const DEFAULT_WIDTH = 1280;
export const MIN_WIDTH = 1;
export const MAX_WIDTH = 3840;

export const HELP_TEXT = [
  'Eval screenshots helper — PNG каждого слайда деки (1280×720 по умолчанию)',
  '',
  'Использование:',
  '  node eval/screenshots.mjs --deck <root> --out <dir> [--width 1280] [--slides id1,id2]',
  '',
  'Опции:',
  '  --deck <root>    корень деки (обязательно); перед рендером выполняется `prs build <root>`',
  '  --out <dir>      каталог для PNG (обязательно); имена <NN>-<slideId>.png',
  '  --width <px>     ширина PNG, целое 1…3840 (по умолчанию 1280 → высота 720)',
  '  --slides a,b     отрендерить только выбранные слайды (id из deck.json); по умолчанию все',
  '  --help, -h       эта справка',
  '',
  'Коды выхода: 0 — успех; 1 — ошибка сборки/деки/рендера; 2 — неверные аргументы.',
  '',
  'Пример:',
  '  node eval/screenshots.mjs --deck fixtures/decks/real/binary-search --out docs/reports/img/stage-3/real-binary-search --width 1280',
].join('\n');

export class ScreenshotArgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ScreenshotArgError';
  }
}

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function parseWidth(raw) {
  if (!/^\d+$/.test(raw)) throw new ScreenshotArgError(`--width должен быть целым числом от ${MIN_WIDTH} до ${MAX_WIDTH} (получено «${raw}»)`);
  const width = Number(raw);
  if (!Number.isInteger(width) || width < MIN_WIDTH || width > MAX_WIDTH) {
    throw new ScreenshotArgError(`--width должен быть целым числом от ${MIN_WIDTH} до ${MAX_WIDTH} (получено «${raw}»)`);
  }
  return width;
}

/**
 * Parses `eval/screenshots.mjs` arguments. Throws `ScreenshotArgError` (exit 2).
 * @param {string[]} argv
 */
export function parseScreenshotsArgs(argv) {
  const flags = {};
  const unknown = [];
  const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf('=');
    const name = eq >= 0 ? body.slice(0, eq) : body;
    let value = eq >= 0 ? body.slice(eq + 1) : undefined;
    if (name === 'help') {
      flags.help = true;
      continue;
    }
    if (!['deck', 'out', 'width', 'slides'].includes(name)) {
      unknown.push(arg);
      continue;
    }
    if (value === undefined) {
      index += 1;
      if (index >= argv.length) throw new ScreenshotArgError(`флагу --${name} нужно значение`);
      value = argv[index];
    }
    if (value === '') throw new ScreenshotArgError(`пустое значение флага --${name}`);
    if (flags[name] !== undefined) throw new ScreenshotArgError(`флаг --${name} указан дважды`);
    flags[name] = value;
  }
  if (flags.help === true) return { help: true };
  if (unknown.length > 0) throw new ScreenshotArgError(`неизвестные аргументы: ${unknown.join(' ')}`);
  if (positionals.length > 0) throw new ScreenshotArgError(`лишние позиционные аргументы: ${positionals.join(' ')}`);
  if (flags.deck === undefined) throw new ScreenshotArgError('--deck обязателен (корень деки)');
  if (flags.out === undefined) throw new ScreenshotArgError('--out обязателен (каталог для PNG)');
  const width = flags.width === undefined ? DEFAULT_WIDTH : parseWidth(flags.width);
  let slides = null;
  if (flags.slides !== undefined) {
    slides = [];
    for (const part of flags.slides.split(',')) {
      const id = part.trim();
      if (id === '') continue;
      if (!slides.includes(id)) slides.push(id);
    }
    if (slides.length === 0) throw new ScreenshotArgError('--slides: пустой список слайдов');
  }
  return { help: false, deck: flags.deck, out: flags.out, width, slides };
}

/**
 * Builds the deck and renders slides to PNG.
 * @param {{deck: string, out: string, width: number, slides: string[]|null}} options
 * @returns {Promise<number>} 0 ok, 1 build/deck/render failure, 2 unknown slide id
 */
export async function runScreenshots(options) {
  const cwd = process.cwd();
  const deckAbs = resolve(cwd, options.deck);
  const outAbs = resolve(cwd, options.out);
  if (!isDir(deckAbs)) {
    process.stderr.write(`eval/screenshots: каталог деки не найден: ${deckAbs}\n`);
    return 1;
  }

  const buildResult = await runPrs(['build', deckAbs], { repoRoot: REPO_ROOT });
  if (buildResult.exit !== 0) {
    process.stderr.write(`eval/screenshots: prs build завершился с кодом ${buildResult.exit ?? 'null'}\n${buildResult.stderr || buildResult.stdout}\n`);
    return 1;
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(deckAbs, 'deck.json'), 'utf8'));
  } catch (error) {
    process.stderr.write(`eval/screenshots: не удалось прочитать deck.json: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  if (manifest === null || typeof manifest !== 'object' || !Array.isArray(manifest.slides_detail) || manifest.slides_detail.length === 0) {
    process.stderr.write('eval/screenshots: deck.json не содержит slides_detail\n');
    return 1;
  }
  const all = manifest.slides_detail.map((slide, index) => ({ id: String(slide.id), index }));
  let selected = all;
  if (options.slides !== null) {
    const unknown = options.slides.filter((id) => !all.some((slide) => slide.id === id));
    if (unknown.length > 0) {
      process.stderr.write(`eval/screenshots: неизвестные слайды: ${unknown.join(', ')}\n`);
      return 2;
    }
    const wanted = new Set(options.slides);
    selected = all.filter((slide) => wanted.has(slide.id));
  }

  mkdirSync(outAbs, { recursive: true });
  let failures = 0;
  for (const slide of selected) {
    const fileName = `${String(slide.index + 1).padStart(2, '0')}-${slide.id}.png`;
    const outFile = join(outAbs, fileName);
    const renderResult = await runPrs(['render', deckAbs, slide.id, '--width', String(options.width), '--out', outFile], { repoRoot: REPO_ROOT });
    if (renderResult.exit !== 0) {
      process.stderr.write(`eval/screenshots: prs render ${slide.id} завершился с кодом ${renderResult.exit ?? 'null'}\n${renderResult.stderr || renderResult.stdout}\n`);
      failures += 1;
      continue;
    }
    let bytes = 0;
    try {
      bytes = statSync(outFile).size;
    } catch {
      bytes = 0;
    }
    if (bytes <= 0) {
      process.stderr.write(`eval/screenshots: PNG не создан: ${outFile}\n`);
      failures += 1;
      continue;
    }
    process.stdout.write(`PNG: ${outFile} (${bytes} байт)\n`);
  }
  return failures === 0 ? 0 : 1;
}

/** CLI entry: returns the exit code. */
export async function main(argv) {
  try {
    if (argv.includes('--help') || argv.includes('-h')) {
      process.stdout.write(`${HELP_TEXT}\n`);
      return 0;
    }
    const options = parseScreenshotsArgs(argv);
    if (options.help === true) {
      process.stdout.write(`${HELP_TEXT}\n`);
      return 0;
    }
    return await runScreenshots(options);
  } catch (error) {
    if (error instanceof ScreenshotArgError) {
      process.stderr.write(`eval/screenshots: ${error.message}\nПодсказка: node eval/screenshots.mjs --help\n`);
      return 2;
    }
    process.stderr.write(`eval/screenshots: внутренняя ошибка\n${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    return 1;
  }
}

function isEntryPoint() {
  if (typeof process.argv[1] !== 'string' || process.argv[1] === '') return false;
  try {
    return pathToFileURL(resolve(process.argv[1])).href.toLowerCase() === import.meta.url.toLowerCase();
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  process.exitCode = await main(process.argv.slice(2));
}
