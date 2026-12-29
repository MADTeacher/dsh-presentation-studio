/**
 * Slide files on disk (ADR-01 §1, §5): `slides/NN-<slug>.html`, ordered by number.
 * Reading tolerates BOM and CRLF; writing normalizes to UTF-8 without BOM, LF,
 * exactly one trailing newline.
 *
 * @module slides
 */

import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { PresentationError, wrapIoError, type PresentationWarning } from './errors.js';

export const SLIDES_DIR = 'slides';
/** File name pattern of a slide (ADR-01 §5): `NN-<slug>.html`, the slug is non-empty kebab-case. */
export const SLIDE_FILE_RE = /^\d{2,3}-[a-z0-9]+(?:-[a-z0-9]+)*\.html$/;
/** Slug part of a slide file name: `[a-z0-9]+` groups joined by single `-` (never empty or `--`). */
const SLIDE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SlideFile {
  /** Path relative to the deck root, POSIX separators: `slides/01-intro.html`. */
  readonly file: string;
  /** Absolute path. */
  readonly path: string;
  readonly number: number;
  readonly slug: string;
}

export interface ListSlidesResult {
  readonly slides: SlideFile[];
  readonly warnings: PresentationWarning[];
}

/** Converts a path to POSIX separators (manifest paths are always `/`-separated). */
export function toPosix(p: string): string {
  return p.split('\\').join('/');
}

/** `NN-<slug>.html` (ADR-01 §5): the number is an integer in 1…999, the slug is non-empty kebab-case. */
export function slideFileName(number: number, slug: string): string {
  if (!Number.isInteger(number) || number < 1 || number > 999) {
    throw new RangeError(`недопустимый номер слайда: ${String(number)} (ожидается целое 1…999)`);
  }
  if (!SLIDE_SLUG_RE.test(slug)) {
    throw new RangeError(`недопустимый slug слайда «${slug}»: ожидается [a-z0-9]+(-[a-z0-9]+)*`);
  }
  const width = number >= 100 ? 3 : 2;
  return `${String(number).padStart(width, '0')}-${slug}.html`;
}

/**
 * Lists slide files of a deck. Foreign files in `slides/` produce `W001`, and so do
 * names whose number does not follow `slideFileName` (T1.11 m5): number `0` and a
 * number written with the wrong width (`099-…` for 99, `001-…` for 1) are ignored
 * with `W001` — 2 digits below 100, 3 digits from 100 (`99-…` → `100-…` is the one
 * legitimate mix of widths). Gaps in numbering `W002`, equal numbers — `E009`.
 * Missing `slides/` — `E010`.
 */
export function listSlideFiles(root: string): ListSlidesResult {
  const dir = join(root, SLIDES_DIR);
  if (!existsSync(dir)) {
    throw new PresentationError({ code: 'E010', file: SLIDES_DIR, message: `каталог «${SLIDES_DIR}» не найден в деке` });
  }
  const warnings: PresentationWarning[] = [];
  const byNumber = new Map<number, SlideFile[]>();
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const name = entry.name;
    const match = SLIDE_FILE_RE.exec(name);
    if (!match) {
      warnings.push({ code: 'W001', file: toPosix(join(SLIDES_DIR, name)), message: `файл «${name}» не соответствует шаблону NN-<slug>.html и игнорируется` });
      continue;
    }
    const [numPart, slug] = name.replace(/\.html$/, '').split(/-(.+)/) as [string, string];
    const number = Number.parseInt(numPart, 10);
    const rel = toPosix(join(SLIDES_DIR, name));
    // T1.11 m5: align the accepted names with `slideFileName`: number ≥ 1 and the
    // width `number >= 100 ? 3 : 2`. `00-…`, `001-…`, `099-…` are not slide files.
    const width = number >= 100 ? 3 : 2;
    if (number < 1) {
      warnings.push({
        code: 'W001',
        file: rel,
        message: `файл «${name}»: номер слайда 0 недопустим — нумерация начинается с 1 (slideFileName) и файл игнорируется`,
        details: { name, number },
      });
      continue;
    }
    if (numPart.length !== width) {
      warnings.push({
        code: 'W001',
        file: rel,
        message: `файл «${name}»: номер ${number} должен быть записан ${width} цифрами (как в slideFileName), а не ${numPart.length}; файл игнорируется`,
        details: { name, number, width: numPart.length, expectedWidth: width },
      });
      continue;
    }
    const list = byNumber.get(number) ?? [];
    list.push({ file: rel, path: join(dir, name), number, slug });
    byNumber.set(number, list);
  }

  const slides: SlideFile[] = [];
  const numbers = [...byNumber.keys()].sort((a, b) => a - b);
  for (const number of numbers) {
    const list = (byNumber.get(number) ?? []).sort((a, b) => a.file.localeCompare(b.file));
    const first = list[0];
    if (!first) continue;
    const second = list[1];
    if (second) {
      const files = list.map((slide) => slide.file);
      throw new PresentationError({ code: 'E009',
        file: second.file,
        message: `несколько слайдов с номером ${number}: ${files.map((file) => `«${file}»`).join(', ')}`,
        details: { number, files },
      });
    }
    slides.push(first);
  }

  const gaps: number[] = [];
  for (let n = 1; n <= (numbers[numbers.length - 1] ?? 0); n += 1) {
    if (!byNumber.has(n)) gaps.push(n);
  }
  if (gaps.length > 0) {
    warnings.push({
      code: 'W002',
      file: SLIDES_DIR,
      message: `пропуски в нумерации слайдов: ${gaps.join(', ')}`,
      details: { gaps },
    });
  }
  return { slides, warnings };
}

export interface ReadTextResult {
  /** File content as is, only a leading BOM removed. */
  readonly text: string;
  readonly hadBom: boolean;
  readonly crlf: boolean;
}

export interface SlideIoOptions {
  /** Deck root: when set, an `E011` error reports `file` relative to it (`deck.yaml`, `slides/NN-x.html`). */
  readonly root?: string;
}

/** Reads UTF-8 text; the BOM is removed (it would break `---` on line 1), line endings are kept. */
export function readText(file: string, options: SlideIoOptions = {}): ReadTextResult {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    wrapIoError(file, error, options.root);
  }
  const hadBom = raw.charCodeAt(0) === 0xfeff;
  const text = hadBom ? raw.slice(1) : raw;
  return { text, hadBom, crlf: /\r\n/.test(text) };
}

/** Normalizes line endings for writing: no BOM, CRLF/CR → LF, exactly one trailing `\n`. */
export function normalizeLineEndings(text: string): string {
  let out = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  out = out.replace(/\r\n?/g, '\n');
  if (out.length === 0) return out;
  return out.replace(/\n*$/, '\n');
}

/** Reads a slide source (`readText(file).text`). */
export function readSlide(file: string, options: SlideIoOptions = {}): string {
  return readText(file, options).text;
}

/**
 * Writes a slide with normalization (ADR-01 §1). Returns the written text.
 *
 * T4.1: the write is atomic for every caller (build, agent `slide_patch`, UI
 * `prs_slide_patch`/`prs_slide_source_put`): the normalized text goes to a
 * unique `*.tmp` in the SAME directory, then `renameSync` replaces the target
 * in one step. On Windows a concurrent reader can make the replace transiently
 * fail (EPERM/EACCES/EBUSY), so the rename is retried briefly; any failure
 * removes the temp file (no `*.tmp` leftovers) and keeps the old file intact,
 * and is reported as the same `E011` as before. Normalization is unchanged
 * (no BOM, LF, exactly one trailing newline; empty text stays empty).
 */
export function writeSlide(file: string, source: string, options: SlideIoOptions = {}): string {
  const text = normalizeLineEndings(source);
  const tmp = file + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(tmp, text, { encoding: 'utf8' });
    let renameError: unknown;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      try {
        renameSync(tmp, file);
        renameError = undefined;
        break;
      } catch (error) {
        renameError = error;
        const code = (error as { code?: string } | null)?.code;
        if (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') break;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    if (renameError !== undefined) throw renameError;
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of the temp file; the write error below matters.
    }
    wrapIoError(file, error, options.root);
  }
  return text;
}

/** Absolute path of a file inside the deck root. */
export function deckPath(root: string, ...parts: string[]): string {
  return resolve(root, ...parts);
}

/** Path relative to the deck root, POSIX separators. */
export function relativeToDeck(root: string, file: string): string {
  return toPosix(relative(root, file));
}
