/**
 * Движок рендера (T1.5a, SPEC §6/§8, SPIKE-03): headless Chromium через Playwright.
 *
 * - браузер — singleton на инстанс, lazy launch (`chromium.launch({ headless: true })`),
 *   счётчик `launches` для тестов;
 * - на каждый вызов — свой `newContext()` (параллельные сессии не мешают друг другу);
 * - страница 1920×1080, `deviceScaleFactor 1`; шрифты — `@font-face file://` на `node_modules`,
 *   HTML пишется во временный файл и открывается по `file://` (SPIKE-03 §4.5);
 * - все ошибки — `PresentationError` (E100–E104) с `cause`; таймаут — E102.
 */

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium, type Browser, type BrowserContext, type BrowserType, type Page } from 'playwright';

import { ENGINE_ERROR, PresentationError } from '../errors';
import { MEASURE_SCRIPT, type Measurements, type MeasureApi } from '../lint/measure';
import {
  buildPageHtml,
  buildPdfHtml,
  collectFontFaces,
  fontFaceCss,
  resolvePackageDir,
  type PdfOptions,
} from './measure-page';

export { collectFontFaces, fontFaceCss, normalizeSlideHtml, buildPageHtml, buildPdfHtml } from './measure-page';
export type { PdfOptions, NormalizedSlide, FontFace } from './measure-page';

export const CANVAS_WIDTH = 1920;
export const CANVAS_HEIGHT = 1080;
export const DEFAULT_TIMEOUT_MS = 30_000;

export type ChromiumLike = Pick<BrowserType, 'launch'>;

export interface EngineOptions {
  /** Подставная реализация для тестов; по умолчанию — Playwright `chromium`. */
  chromium?: ChromiumLike;
  /** Таймаут на launch/goto/screenshot/pdf/mermaid, мс. */
  timeoutMs?: number;
}

export interface ScreenshotOptions {
  /** Ширина PNG; < 1920 — масштаб через `deviceScaleFactor = width / 1920`. */
  width?: number;
  /** Кадр в координатах холста (CSS px 1920×1080). */
  clip?: { x: number; y: number; width: number; height: number };
}

export interface RenderEngine {
  /** Сколько раз запущен браузер (singleton: остаётся 1 между вызовами). */
  readonly launches: number;
  withPage<T>(html: string, fn: (measure: MeasureApi, page: Page) => Promise<T>): Promise<T>;
  screenshot(html: string, options?: ScreenshotOptions): Promise<Buffer>;
  /** Один слайд = одна страница; `@page { size: 1920px 1080px; margin: 0 }`, `preferCSSPageSize`. */
  pdf(htmls: readonly string[], options?: PdfOptions): Promise<Buffer>;
  /** SVG для каждой схемы Mermaid (исполнение в странице с `mermaid.min.js`). */
  mermaid(sources: readonly string[], config?: Record<string, unknown>): Promise<string[]>;
  close(): Promise<void>;
}

const PDF_PAGE_RE = /\/Type\s*\/Page(?![A-Za-z])/g;

/** Raw index just past a PDF literal string starting at `from` (`(` … `)` with nesting and `\` escapes). */
function skipPdfLiteralString(text: string, from: number): number {
  let depth = 0;
  let i = from;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return text.length;
}

/**
 * Raw index just past an embedded `<< … >>` dictionary starting at `from`, with
 * strings, comments, nested dictionaries and hex strings skipped (T1.11 m4).
 */
function skipPdfEmbeddedDictionary(text: string, from: number): number {
  let depth = 0;
  let i = from;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '%') {
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      i = skipPdfLiteralString(text, i);
      continue;
    }
    if (ch === '<') {
      if (text[i + 1] === '<') {
        depth += 1;
        i += 2;
        continue;
      }
      const close = text.indexOf('>', i + 1);
      i = close === -1 ? text.length : close + 1;
      continue;
    }
    if (ch === '>') {
      if (text[i + 1] === '>') {
        depth -= 1;
        i += 2;
        if (depth === 0) return i;
        continue;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return text.length;
}

/**
 * `/Length N` of a stream dictionary: only an entry at the **top level** of the
 * dictionary counts (T1.11 m4). Nested `<< … >>` (e.g. `/DecodeParms << /Length 5 >>`),
 * literal strings `(…)` and comments are skipped, so their `/Length` is not mistaken
 * for the stream's. `undefined` when there is no top-level direct integer length
 * (`/Length 12 0 R` is an indirect reference, missing `/Length` is unknown).
 */
function directStreamLength(dictionary: string): number | undefined {
  const end = dictionary.length - 2; // before the closing `>>`
  let i = 2;
  while (i < end) {
    const ch = dictionary[i] as string;
    if (ch === '%') {
      while (i < end && dictionary[i] !== '\n' && dictionary[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      i = skipPdfLiteralString(dictionary, i);
      continue;
    }
    if (ch === '<') {
      if (dictionary[i + 1] === '<') {
        i = skipPdfEmbeddedDictionary(dictionary, i);
        continue;
      }
      const close = dictionary.indexOf('>', i + 1);
      i = close === -1 ? end : close + 1;
      continue;
    }
    if (ch === '/') {
      let j = i + 1;
      while (j < end && !/[\s()[\]{}/%<>]/.test(dictionary[j] as string)) j += 1;
      if (dictionary.slice(i + 1, j) === 'Length') {
        let k = j;
        while (k < end && /\s/.test(dictionary[k] as string)) k += 1;
        let d = k;
        while (d < end && /[0-9]/.test(dictionary[d] as string)) d += 1;
        if (d === k) return undefined;
        // `/Length 12 0 R` is an indirect reference, not a direct integer.
        if (/^\s+\d+\s+R(?![A-Za-z0-9])/.test(dictionary.slice(d))) return undefined;
        const next = dictionary[d];
        if (next !== undefined && !/[\s/<>[\]()%]/.test(next)) return undefined;
        return Number(dictionary.slice(k, d));
      }
      i = j;
      continue;
    }
    i += 1;
  }
  return undefined;
}

/**
 * Payload ranges `[start, end)` of PDF stream objects, located by the stream dictionary's
 * **direct top-level** `/Length N`. A stream whose `/Length` is an indirect reference
 * (`N 0 R`), missing, nested only (e.g. `/DecodeParms << /Length 5 >>`), or whose payload
 * does not end with `endstream` where `/Length` says is not skipped at all — that is the
 * documented fallback to the plain byte scan. Locating the payload by `/Length` (not by
 * searching for `endstream`) also survives `endstream`/`/Type /Page` literals inside the
 * bytes, e.g. an uncompressed content stream `BT ( endstream /Type /Page ) Tj ET`.
 *
 * The text is tokenized forward (T1.11 m4): literal strings `(…)`, hex strings `<…>`,
 * comments and nested dictionaries are skipped, so `>>`/`stream`/`/Length` inside them
 * cannot confuse the dictionary-owner detection.
 */
function pdfStreamPayloads(text: string): { start: number; end: number }[] {
  const ranges: { start: number; end: number }[] = [];
  const dictStack: number[] = [];
  let lastDict: { open: number; close: number } | undefined;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i] as string;
    if (ch === '%') {
      while (i < n && text[i] !== '\n' && text[i] !== '\r') i += 1;
      continue;
    }
    if (ch === '(') {
      i = skipPdfLiteralString(text, i);
      continue;
    }
    if (ch === '<') {
      if (text[i + 1] === '<') {
        dictStack.push(i);
        i += 2;
        continue;
      }
      const close = text.indexOf('>', i + 1);
      i = close === -1 ? n : close + 1;
      continue;
    }
    if (ch === '>') {
      if (text[i + 1] === '>' && dictStack.length > 0) {
        const open = dictStack.pop() as number;
        if (dictStack.length === 0) lastDict = { open, close: i + 2 };
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '/') {
      let j = i + 1;
      while (j < n && !/[\s()[\]{}/%<>]/.test(text[j] as string)) j += 1;
      lastDict = undefined;
      i = j;
      continue;
    }
    if (/[A-Za-z]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z]/.test(text[j] as string)) j += 1;
      const word = text.slice(i, j);
      if (
        word === 'stream' &&
        dictStack.length === 0 &&
        lastDict !== undefined &&
        text.slice(lastDict.close, i).trim() === ''
      ) {
        // `stream` is followed by an end-of-line; the payload starts right after it.
        let dataStart = j;
        if (text.startsWith('\r\n', dataStart)) dataStart += 2;
        else if (text[dataStart] === '\n' || text[dataStart] === '\r') dataStart += 1;
        const length = dataStart > j ? directStreamLength(text.slice(lastDict.open, lastDict.close)) : undefined;
        lastDict = undefined;
        if (length !== undefined) {
          const dataEnd = dataStart + length;
          if (dataEnd <= n && /^\s*endstream/.test(text.slice(dataEnd, dataEnd + 32))) {
            ranges.push({ start: dataStart, end: dataEnd });
            i = dataEnd;
            continue;
          }
        }
        i = j;
        continue;
      }
      lastDict = undefined;
      i = j;
      continue;
    }
    if (!/\s/.test(ch)) lastDict = undefined;
    i += 1;
  }
  return ranges;
}

/**
 * Подсчёт страниц PDF по байтам: Skia пишет словари объектов несжатыми (`/Type /Page` без `s`).
 * Содержимое stream-объектов пропускается по `/Length`, чтобы литералы `( /Type /Page )`
 * в потоках (несжатый контент, метаданные) не считались страницами; при косвенной ссылке
 * `/Length` — прежний подсчёт по всем байтам. Без новых зависимостей (ADR-07); проверено на
 * 1/3/10/25 страницах и на сконструированных байтах в `verify/src/lint-core`.
 */
export function countPdfPages(bytes: Uint8Array): number {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
  // Blank out stream payloads (same length, so nothing else moves) before counting page dictionaries.
  let outside = '';
  let cursor = 0;
  for (const range of pdfStreamPayloads(text)) {
    outside += text.slice(cursor, range.start) + ' '.repeat(range.end - range.start);
    cursor = range.end;
  }
  outside += text.slice(cursor);
  return (outside.match(PDF_PAGE_RE) ?? []).length;
}

function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new PresentationError({ code: ENGINE_ERROR.timeout, message: `Таймаут движка рендера (${ms} мс): ${what}` })),
      ms,
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

interface MermaidRenderResult {
  svg: string;
}
interface MermaidGlobal {
  initialize(config: Record<string, unknown>): Promise<void> | void;
  render(id: string, source: string): Promise<MermaidRenderResult>;
}

export function createEngine(options: EngineOptions = {}): RenderEngine {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const chromiumImpl: ChromiumLike = options.chromium ?? chromium;
  const fontsCss = fontFaceCss(collectFontFaces());
  const mermaidJsUrl = pathToFileURL(
    join(resolvePackageDir('mermaid'), 'dist', 'mermaid.min.js'),
  ).href;

  let browser: Promise<Browser> | undefined;
  let launches = 0;
  let dirPromise: Promise<string> | undefined;
  let fileCounter = 0;

  const getBrowser = (): Promise<Browser> => {
    if (!browser) {
      browser = withDeadline(
        (async () => {
          launches += 1;
          try {
            return await chromiumImpl.launch({ headless: true });
          } catch (error) {
            throw new PresentationError({ code: ENGINE_ERROR.launch,
              message:
                'Не удалось запустить Chromium. Выполните `pnpm exec playwright install chromium` или, для установленного бандла @madteacher/dsh-presentation-studio, скрипт профиля: ' +
                '`node "<профиль>/node_modules/@madteacher/dsh-presentation-studio/scripts/setup-browser.mjs"` (Windows-профиль web: `%USERPROFILE%\\.dsh\\profiles\\web\\node_modules\\@madteacher\\dsh-presentation-studio\\scripts\\setup-browser.mjs`).',
              cause: error,
              details: { hint: 'Chromium not found' },
            });
          }
        })(),
        timeoutMs,
        'launch',
      );
      browser.catch(() => {
        browser = undefined;
      });
    }
    return browser;
  };

  const getDir = (): Promise<string> => {
    if (!dirPromise) {
      dirPromise = mkdtemp(join(tmpdir(), 'prs-engine-'));
    }
    return dirPromise;
  };

  const writePage = async (html: string): Promise<string> => {
    const dir = await getDir();
    fileCounter += 1;
    const file = join(dir, `page-${fileCounter}.html`);
    await writeFile(file, html, 'utf8');
    return pathToFileURL(file).href;
  };

  const newPage = async (deviceScaleFactor: number): Promise<{ context: BrowserContext; page: Page }> => {
    const b = await getBrowser();
    const context = await b.newContext({
      viewport: { width: CANVAS_WIDTH, height: CANVAS_HEIGHT },
      deviceScaleFactor,
    });
    context.setDefaultTimeout(timeoutMs);
    const page = await context.newPage();
    return { context, page };
  };

  const openPage = async (page: Page, html: string, head = ''): Promise<void> => {
    const url = await writePage(buildPageHtml(html, fontsCss, { head }));
    await withDeadline(
      page.goto(url, { waitUntil: 'load', timeout: timeoutMs }),
      timeoutMs,
      'goto',
    );
    await withDeadline(
      page.evaluate('document.fonts.ready.then(() => true)'),
      timeoutMs,
      'document.fonts.ready',
    );
  };

  const measure = (page: Page): MeasureApi => async () =>
    page.evaluate<Measurements>(MEASURE_SCRIPT);

  const run = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await withDeadline(fn(), timeoutMs, what);
    } catch (error) {
      if (error instanceof PresentationError) throw error;
      throw new PresentationError({ code: ENGINE_ERROR.render, message: `Ошибка рендера: ${what}`, cause: error });
    }
  };

  const engine: RenderEngine = {
    get launches(): number {
      return launches;
    },

    async withPage<T>(html: string, fn: (measure: MeasureApi, page: Page) => Promise<T>): Promise<T> {
      if (typeof html !== 'string' || html.length === 0) {
        throw new PresentationError({ code: ENGINE_ERROR.argument, message: 'withPage: пустой html слайда' });
      }
      return run('withPage', async () => {
        const { context, page } = await newPage(1);
        try {
          await openPage(page, html);
          return await fn(measure(page), page);
        } finally {
          await context.close().catch(() => undefined);
        }
      });
    },

    async screenshot(html: string, opts: ScreenshotOptions = {}): Promise<Buffer> {
      const width = opts.width ?? CANVAS_WIDTH;
      if (!(width > 0) || width > CANVAS_WIDTH * 2) {
        throw new PresentationError({ code: ENGINE_ERROR.argument,
          message: `screenshot: недопустимая ширина ${width} (ожидалось 0 < width ≤ 3840)`,
        });
      }
      if (opts.clip) {
        const c = opts.clip;
        if (!(c.width > 0 && c.height > 0 && c.x >= 0 && c.y >= 0 && c.x + c.width <= CANVAS_WIDTH && c.y + c.height <= CANVAS_HEIGHT)) {
          throw new PresentationError({ code: ENGINE_ERROR.argument, message: `screenshot: clip вне холста ${JSON.stringify(c)}` });
        }
      }
      const scale = width / CANVAS_WIDTH;
      return run('screenshot', async () => {
        const { context, page } = await newPage(scale);
        try {
          await openPage(page, html);
          const buffer = opts.clip
            ? await page.screenshot({ type: 'png', clip: { ...opts.clip } })
            : await page.screenshot({ type: 'png' });
          return Buffer.from(buffer);
        } finally {
          await context.close().catch(() => undefined);
        }
      });
    },

    async pdf(htmls: readonly string[], options: PdfOptions = {}): Promise<Buffer> {
      if (!Array.isArray(htmls) || htmls.length === 0) {
        throw new PresentationError({ code: ENGINE_ERROR.argument, message: 'pdf: пустой список слайдов' });
      }
      return run('pdf', async () => {
        const { context, page } = await newPage(1);
        try {
          await openPage(page, buildPdfHtml(htmls, fontsCss, options));
          await page.emulateMedia({ media: 'print' });
          const buffer = await page.pdf({
            preferCSSPageSize: true,
            printBackground: true,
            margin: { top: '0', right: '0', bottom: '0', left: '0' },
          });
          return Buffer.from(buffer);
        } finally {
          await context.close().catch(() => undefined);
        }
      });
    },

    async mermaid(sources: readonly string[], config: Record<string, unknown> = {}): Promise<string[]> {
      if (!Array.isArray(sources) || sources.length === 0) {
        throw new PresentationError({ code: ENGINE_ERROR.argument, message: 'mermaid: пустой список схем' });
      }
      return run('mermaid', async () => {
        const { context, page } = await newPage(1);
        try {
          const blank = '<!doctype html><html><head><meta charset="utf-8"></head><body></body></html>';
          await openPage(page, blank, `<script src="${mermaidJsUrl}"></script>`);
          try {
            return await page.evaluate(
              async ({ list, cfg }: { list: readonly string[]; cfg: Record<string, unknown> }) => {
                const mm = (globalThis as unknown as { mermaid?: MermaidGlobal }).mermaid;
                if (!mm) throw new Error('mermaid.js не загрузился (file:// → mermaid.min.js)');
                await mm.initialize({
                  startOnLoad: false,
                  securityLevel: 'strict',
                  deterministicIds: true,
                  ...cfg,
                });
                const out: string[] = [];
                for (const [i, source] of list.entries()) {
                  const result = await mm.render(`prs-mermaid-${i}`, source);
                  out.push(result.svg);
                }
                return out;
              },
              { list: sources, cfg: config },
            );
          } catch (error) {
            throw new PresentationError({ code: ENGINE_ERROR.mermaid,
              message: `Mermaid не смог отрендерить схему: ${(error as Error).message}`,
              cause: error,
              details: { count: sources.length },
            });
          }
        } finally {
          await context.close().catch(() => undefined);
        }
      });
    },

    async close(): Promise<void> {
      const b = browser;
      browser = undefined;
      const dir = dirPromise;
      dirPromise = undefined;
      if (b) await b.then((x) => x.close()).catch(() => undefined);
      if (dir) await rm(await dir, { recursive: true, force: true }).catch(() => undefined);
    },
  };

  return engine;
}
