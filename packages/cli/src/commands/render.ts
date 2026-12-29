/**
 * `prs render <root> <slideId> [--width 768] [--out file]` — PNG одного слайда
 * через `compileDeck` (только выбранный слайд) + `engine.screenshot(staticHtml, { width })`.
 *
 * По умолчанию пишет `<root>/build/render/<slideId>-<width>.png`. Ширина — целое
 * 1…3840 (масштаб движка); высота сохраняет 16:9 (768 → 432).
 *
 * @module commands/render
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { parseArgs, stringFlag, UsageError, type FlagSpec } from '../args.ts';
import { core, type LoadedDeckLike } from '../core.ts';
import type { Io } from '../io.ts';
import { displayPath, pngSize } from '../output.ts';
import { printErrors, slideNotFound } from './shared.ts';

const FLAGS: readonly FlagSpec[] = [
  { name: 'width', kind: 'value' },
  { name: 'out', kind: 'value' },
];

const DEFAULT_WIDTH = 768;
const MIN_WIDTH = 1;
const MAX_WIDTH = 3840;

function parseWidth(raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new UsageError(`--width должен быть целым числом от ${MIN_WIDTH} до ${MAX_WIDTH}, получено «${raw}»`);
  }
  const width = Number(raw);
  if (!Number.isInteger(width) || width < MIN_WIDTH || width > MAX_WIDTH) {
    throw new UsageError(`--width должен быть целым числом от ${MIN_WIDTH} до ${MAX_WIDTH}, получено «${raw}»`);
  }
  return width;
}

export async function runRender(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, FLAGS);
  if (parsed.positionals.length < 2) {
    throw new UsageError('нужны два аргумента: prs render <root> <slideId> [--width 768] [--out file]');
  }
  if (parsed.positionals.length > 2) {
    throw new UsageError(`лишние аргументы: ${parsed.positionals.slice(2).join(' ')}`);
  }
  const root = parsed.positionals[0] as string;
  const slideId = parsed.positionals[1] as string;
  const widthArg = stringFlag(parsed, 'width');
  const width = widthArg === undefined ? DEFAULT_WIDTH : parseWidth(widthArg);
  const outArg = stringFlag(parsed, 'out');

  const engine = core.createEngine();
  try {
    const deck = core.readDeck(root);
    const slide = deck.slides.find((item) => item.id === slideId);
    if (slide === undefined) throw slideNotFound(deck, slideId);

    // Компилируем только выбранный слайд: ошибки других слайдов не мешают превью.
    const single: LoadedDeckLike = { ...deck, slides: [slide] };
    const tokensCss = core.readDeckTokens(deck.root);
    const compiled = await core.compileDeck(single, {
      engine,
      ...(tokensCss !== undefined ? { deckTokens: tokensCss } : {}),
      mermaidCacheDir: join(deck.root, 'build', 'mermaid'),
    });
    if (compiled.errors.length > 0) {
      printErrors(io, compiled.errors);
      return 1;
    }
    const item = compiled.slides.find((entry) => entry.slide.id === slideId);
    const html = item?.staticHtml;
    if (html === undefined) {
      io.err(`E101  слайд «${slideId}» не дал статичного HTML для рендера\n`);
      return 1;
    }

    const png = await engine.screenshot(html, { width });
    const outPath =
      outArg !== undefined ? resolve(process.cwd(), outArg) : join(deck.root, 'build', 'render', `${slideId}-${width}.png`);
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, png);
    } catch (error) {
      throw new core.PresentationError({
        code: 'E011',
        file: outPath,
        message: `не удалось записать PNG: ${error instanceof Error ? error.message : String(error)}`,
        cause: error,
      });
    }

    const size = pngSize(png);
    io.out(`PNG: ${displayPath(outPath)} (${size.width}×${size.height}, ${png.length} байт)\n`);
    return 0;
  } finally {
    await engine.close();
  }
}
