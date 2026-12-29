/**
 * Export e2e (T1.6 a2): assemble the inline deck through `exportDeck()`, then open the
 * real `file://…/<slug>.html` in Chromium (Playwright from `@prs/verify`'s own
 * devDependencies) and check everything SPEC §17 asks of the export layer:
 * `Reveal.isReady()`, N sections, keyboard navigation, fragments, notes popup,
 * file-only requests, PDF = N pages, moving the folder, sizes and the KaTeX/images.
 */

import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildDeck,
  compileDeck,
  countPdfPages,
  createEngine,
  exportDeck,
  readDeck,
  readDeckTokens,
  validateSlideAsFn,
  type ExportResult,
  type RenderEngine,
} from '@prs/core';
import { DECK_SLUG, DOT_SVG, PIC_SVG, TITLE_SOURCE, assertNoCompileErrors, compileInline, writeInlineDeck, type TempDeck } from './fixture';

// Minimal structural view of Playwright (verify has no DOM lib and no @playwright/test
// dependency); the real module is resolved by the dynamic import below.
interface PwRequest {
  url(): string;
}
interface PwConsoleMessage {
  type(): string;
  text(): string;
}
interface PwKeyboard {
  press(key: string): Promise<void>;
}
interface PwElement {
  getBoundingClientRect(): { x: number; y: number; width: number; height: number; top: number; left: number; right: number; bottom: number };
  getAttribute(name: string): string | null;
  naturalWidth?: number;
  naturalHeight?: number;
  complete?: boolean;
}
interface PwLocator {
  count(): Promise<number>;
  innerText(): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  first(): PwLocator;
  nth(index: number): PwLocator;
  waitFor(options?: { timeout?: number }): Promise<void>;
  evaluate<R>(fn: (element: PwElement) => R): Promise<R>;
}
interface PwPage {
  on(event: 'request', listener: (request: PwRequest) => void): void;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  on(event: 'console', listener: (message: PwConsoleMessage) => void): void;
  goto(url: string, options?: { waitUntil?: 'load' | 'domcontentloaded' | 'networkidle' }): Promise<unknown>;
  waitForFunction<R, A = undefined>(fn: (arg: A) => R, arg?: A, options?: { timeout?: number }): Promise<unknown>;
  waitForLoadState(state?: 'load' | 'domcontentloaded' | 'networkidle'): Promise<void>;
  evaluate<R>(fn: () => R): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R, arg: A): Promise<R>;
  keyboard: PwKeyboard;
  locator(selector: string): PwLocator;
  url(): string;
  close(): Promise<void>;
}
interface PwContext {
  newPage(): Promise<PwPage>;
  on(event: 'request', listener: (request: PwRequest) => void): void;
  waitForEvent(event: 'page', options?: { timeout?: number }): Promise<PwPage>;
  close(): Promise<void>;
}
interface PwBrowser {
  newContext(options?: { viewport?: { width: number; height: number } }): Promise<PwContext>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}
const playwright = (await import('playwright')) as unknown as PwApi;
const timeout = 60_000;

// Browser globals used inside `evaluate` callbacks (verify has no DOM lib). Playwright
// serialises the callbacks; TypeScript types are erased before they reach the page.
interface DomRect {
  x: number;
  y: number;
  width: number;
  height: number;
  top: number;
  left: number;
  right: number;
  bottom: number;
}
interface DomElement {
  getBoundingClientRect(): DomRect;
  getAttribute(name: string): string | null;
  classList: { contains(name: string): boolean };
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  naturalWidth?: number;
  naturalHeight?: number;
  complete?: boolean;
}
interface DomStyle {
  fontSize: string;
  textTransform: string;
  letterSpacing: string;
  fontFamily: string;
  padding: string;
  position: string;
  opacity: string;
  display: string;
  flexDirection: string;
  backgroundColor: string;
  getPropertyValue(name: string): string;
}
interface DomDocument {
  querySelector(selector: string): DomElement | null;
  querySelectorAll(selector: string): ArrayLike<DomElement>;
  body: { innerText: string; scrollWidth: number; scrollHeight: number };
  fonts: { ready: Promise<unknown>; check(font: string): boolean };
}
interface RevealApi {
  isReady(): boolean;
  getTotalSlides(): number;
  getIndices(): { h: number; v: number; f?: number };
  getConfig(): Record<string, unknown>;
  slide(h: number, v?: number, f?: number): void;
}
interface BrowserGlobal {
  Reveal?: RevealApi;
  document: DomDocument;
  getComputedStyle(element: DomElement): DomStyle;
  innerWidth: number;
  innerHeight: number;
  performance: { getEntriesByType(type: string): Array<{ name: string }> };
}

let browser: PwBrowser | undefined;
let engine: RenderEngine;
let temp: TempDeck;
let exported: ExportResult;

function isExternal(url: string): boolean {
  return !/^(file:|about:|data:|blob:)/i.test(url);
}

async function waitReady(page: PwPage): Promise<void> {
  await page.waitForFunction(
    () => {
      const w = globalThis as unknown as BrowserGlobal;
      return w.Reveal?.isReady?.() === true;
    },
    undefined,
    { timeout },
  );
  await page.evaluate(() => (globalThis as unknown as BrowserGlobal).document.fonts.ready.then(() => true));
}

interface Opened {
  context: PwContext;
  page: PwPage;
  errors: string[];
  /** Requests of the main page only. */
  requests: string[];
  /** Requests of the whole context (popup + its iframe included). */
  contextRequests: string[];
}

async function open(url: string, viewport = { width: 1280, height: 720 }): Promise<Opened> {
  browser ??= await playwright.chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  const contextRequests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  page.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  context.on('request', (request) => contextRequests.push(request.url()));
  await page.goto(url, { waitUntil: 'load' });
  await waitReady(page);
  return { context, page, errors, requests, contextRequests };
}

beforeAll(async () => {
  temp = writeInlineDeck();
  engine = createEngine();
  const { deck, compiled } = await compileInline(temp.root, { engine, measure: false });
  assertNoCompileErrors(compiled);
  exported = await exportDeck(deck, compiled, {
    engine,
    targets: ['html', 'pdf'],
    manifest: { id: DECK_SLUG, title: 'Inline-дека экспорта', slides: 3, generator: '@prs/core 0.0.0' },
  });
  expect(exported.pages).toBe(3);
  expect(exported.checks?.ok).toBe(true);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await engine?.close();
  if (temp !== undefined) rmSync(temp.base, { recursive: true, force: true });
}, 60_000);

// T1.6b п.8: Chromium + engine + PDF under the full verify run need an explicit timeout
// (the Mermaid test below keeps its own, longer 120 s limit).
describe('export e2e: exported deck in Chromium (file://)', { timeout: 30_000 }, () => {
  it('открывается по file://: Reveal.isReady(), 3 секции, 16:9, масштаб под экран, токены деки', async () => {
    const { context, page, errors, requests } = await open(pathToFileURL(exported.htmlPath!).href);
    try {
      expect(await page.locator('.slides > section').count()).toBe(3);
      expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal?.getTotalSlides())).toBe(3);
      expect(await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal?.getIndices())).toMatchObject({ h: 0, v: 0 });

      const layout = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserGlobal;
        const reveal = w.document.querySelector('.reveal')!;
        const section = w.document.querySelector('.slides > section')!;
        const h2 = w.document.querySelector('.reveal h2')!;
        const sectionStyle = w.getComputedStyle(section);
        const revealStyle = w.getComputedStyle(reveal);
        const h2Style = w.getComputedStyle(h2);
        const box = section.getBoundingClientRect();
        const revealBox = reveal.getBoundingClientRect();
        return {
          viewport: { w: w.innerWidth, h: w.innerHeight },
          box,
          revealBox,
          padding: sectionStyle.padding,
          position: sectionStyle.position,
          display: sectionStyle.display,
          opacity: sectionStyle.opacity,
          accent: revealStyle.getPropertyValue('--prs-color-accent').trim(),
          h2FontSize: h2Style.fontSize,
          h2Transform: h2Style.textTransform,
          h2LetterSpacing: h2Style.letterSpacing,
          h2FontFamily: h2Style.fontFamily,
          bodyScroll: { w: w.document.body.scrollWidth, h: w.document.body.scrollHeight },
        };
      });

      expect(layout.viewport).toEqual({ w: 1280, h: 720 });
      // The reveal container fills the viewport and reveal scales the fixed 1920×1080 canvas.
      expect(layout.revealBox.width).toBeCloseTo(1280, 1);
      expect(layout.revealBox.height).toBeCloseTo(720, 1);
      expect(layout.box.width / layout.box.height).toBeCloseTo(16 / 9, 2);
      expect(layout.box.width).toBeGreaterThan(1100);
      expect(layout.box.width).toBeLessThanOrEqual(1280);
      expect(layout.box.height).toBeLessThanOrEqual(720);
      expect(layout.box.left).toBeGreaterThanOrEqual(0);
      expect(layout.box.top).toBeGreaterThanOrEqual(0);
      expect(layout.bodyScroll).toEqual({ w: 1280, h: 720 });
      // A section keeps the fixed 1920×1080 canvas box (base.css + the runtime bridge).
      expect(layout.position).toBe('absolute');
      expect(layout.display).toBe('block');
      expect(layout.opacity).toBe('1');
      expect(layout.padding).toBe('96px');
      // Deck tokens (theme/tokens.css) win over the default bundle.
      expect(layout.accent).toBe('#7c3aed');
      expect(layout.h2FontSize).toBe('54px');
      // The runtime bridge resets reveal's typography: Inter, no uppercase, normal tracking.
      expect(layout.h2Transform).toBe('none');
      expect(layout.h2LetterSpacing).toBe('normal');
      expect(layout.h2FontFamily).toContain('Inter');

      expect(errors).toEqual([]);
      expect(requests.every((url) => url.startsWith('file://'))).toBe(true);
      expect(requests.some((url) => url.endsWith('/assets/theme.css'))).toBe(true);
    } finally {
      await context.close();
    }
  });

  it('ArrowRight листает слайды (slide-number «2 / 3»), фрагменты появляются по одному и ведут на третий слайд', async () => {
    const { context, page, errors } = await open(pathToFileURL(exported.htmlPath!).href);
    try {
      const indices = (): Promise<{ h: number; v: number; f?: number }> =>
        page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices());
      const visible = (): Promise<number> => page.locator('section[data-id="steps"] .fragment.visible').count();

      expect(await visible()).toBe(0);
      expect(await page.locator('section[data-id="steps"] .fragment').count()).toBe(3);

      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 1, undefined, { timeout });
      expect(await indices()).toMatchObject({ h: 1, v: 0 });
      expect((await indices()).f ?? -1).toBe(-1);
      expect(await page.locator('section.present').getAttribute('data-id')).toBe('steps');
      expect(await page.locator('.slide-number').innerText()).toMatch(/2\s*\/\s*3/);
      expect(await visible()).toBe(0);

      for (const expected of [1, 2, 3]) {
        await page.keyboard.press('ArrowRight');
        await page.waitForFunction(
          (count) => {
            const w = globalThis as unknown as BrowserGlobal;
            return w.document.querySelectorAll('section[data-id="steps"] .fragment.visible').length === count;
          },
          expected,
          { timeout },
        );
        expect(await visible()).toBe(expected);
        expect((await indices()).f).toBe(expected - 1);
      }

      // After the last fragment the next ArrowRight moves to the third slide.
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 2, undefined, { timeout });
      expect(await page.locator('section.present').getAttribute('data-id')).toBe('media');
      expect(await page.locator('.slide-number').innerText()).toMatch(/3\s*\/\s*3/);
      expect(await page.locator('section[data-id="steps"] .fragment').count()).toBe(3);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('заметки: клавиша S открывает popup about:blank с заметкой текущего слайда; все запросы локальные', async () => {
    const { context, page, errors, requests, contextRequests } = await open(pathToFileURL(exported.htmlPath!).href);
    try {
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 1, undefined, { timeout });
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().f === 0, undefined, { timeout });

      // The notes plugin opens `about:blank` + document.write (SPIKE-04 §6): catch the page event.
      const popupPromise = context.waitForEvent('page', { timeout });
      await page.keyboard.press('s');
      const notes = await popupPromise;
      try {
        await notes.waitForLoadState('load');
        await notes.waitForFunction(
          () => (globalThis as unknown as BrowserGlobal).document.body.innerText.includes('Заметка'),
          undefined,
          { timeout },
        );
        expect(notes.url()).toBe('about:blank');
        const text = await notes.evaluate(() => (globalThis as unknown as BrowserGlobal).document.body.innerText);
        expect(text).toContain('NOTES');
        expect(text).toContain('Заметка **второго** слайда');
      } finally {
        await notes.close();
      }

      // Main page loads only file:// resources; the popup adds about:blank only; no http(s) anywhere.
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((url) => url.startsWith('file://'))).toBe(true);
      expect(contextRequests.filter(isExternal)).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('офлайн: 0 внешних запросов (включая ресурсы и шрифты), ошибок консоли нет', async () => {
    const { context, page, errors, requests } = await open(pathToFileURL(exported.htmlPath!).href);
    try {
      // Walk to the last slide so images, KaTeX and the code font get used.
      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 1, undefined, { timeout });
      for (let i = 0; i < 4; i += 1) await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 2, undefined, { timeout });

      const info = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserGlobal;
        return {
          fontsInter: w.document.fonts.check('32px Inter'),
          fontsMono: w.document.fonts.check('32px "JetBrains Mono"'),
          fontsMath: w.document.fonts.check('32px KaTeX_Main'),
          stylesheets: Array.from(w.document.querySelectorAll('link[rel="stylesheet"]')).map((link) => link.getAttribute('href')),
        };
      });

      expect(requests.length).toBeGreaterThan(0);
      expect(requests.filter(isExternal)).toEqual([]);
      expect(requests.every((url) => url.startsWith('file://'))).toBe(true);

      for (const suffix of [
        'assets/reveal/reset.css',
        'assets/reveal/reveal.css',
        'assets/theme.css',
        'assets/reveal/reveal.js',
        'assets/reveal/plugin/notes.js',
        'assets/runtime.js',
        'assets/img/pic.svg',
        'assets/img/nested/dot.svg',
      ]) {
        expect(requests.some((url) => url.endsWith(suffix)), suffix).toBe(true);
      }
      expect(requests.some((url) => url.endsWith('/assets/fonts/inter-latin-wght-normal.woff2'))).toBe(true);
      expect(requests.some((url) => url.endsWith('/assets/fonts/jetbrains-mono-latin-400-normal.woff2'))).toBe(true);
      expect(requests.some((url) => url.endsWith('/assets/fonts/KaTeX_Main-Regular.woff2'))).toBe(true);
      expect(info.fontsInter).toBe(true);
      expect(info.fontsMono).toBe(true);
      expect(info.fontsMath).toBe(true);
      expect(info.stylesheets).toEqual(['assets/reveal/reset.css', 'assets/reveal/reveal.css', 'assets/theme.css']);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('формула KaTeX и картинки: .katex отрисован, img загружены из assets/img, шрифты загружены', async () => {
    const { context, page, errors, requests } = await open(pathToFileURL(exported.htmlPath!).href);
    try {
      await page.evaluate(() => {
        (globalThis as unknown as BrowserGlobal).Reveal!.slide(2);
      });
      await page.waitForFunction(
        () => (globalThis as unknown as BrowserGlobal).document.querySelector('.slides > section.present')?.getAttribute('data-id') === 'media',
        undefined,
        { timeout },
      );
      // Slide 3 has transition `zoom` (0.8 s): wait until it settles, then measure.
      // At 1280×720 the 1920×1080 canvas is scaled ×0.64, so 32 px images are 20.48 px on screen.
      await page.waitForFunction(
        () => {
          const w = globalThis as unknown as BrowserGlobal;
          const img = w.document.querySelector('section[data-id="media"] img[data-id="pic"]')!;
          return Math.abs(img.getBoundingClientRect().width - 20.48) < 0.02;
        },
        undefined,
        { timeout },
      );

      const media = await page.evaluate(() => {
        const w = globalThis as unknown as BrowserGlobal;
        const katex = w.document.querySelector('section[data-id="media"] .katex')!;
        const pic = w.document.querySelector('section[data-id="media"] img[data-id="pic"]')!;
        const dot = w.document.querySelector('section[data-id="media"] img[data-id="dot"]')!;
        const katexStyle = w.getComputedStyle(katex);
        const picBox = pic.getBoundingClientRect();
        const dotBox = dot.getBoundingClientRect();
        return {
          katexCount: w.document.querySelectorAll('section[data-id="media"] .katex').length,
          katexWidth: katex.getBoundingClientRect().width,
          katexHeight: katex.getBoundingClientRect().height,
          katexFont: katexStyle.fontFamily,
          katexFontSize: katexStyle.fontSize,
          pic: { src: pic.getAttribute('src'), naturalWidth: pic.naturalWidth, naturalHeight: pic.naturalHeight, complete: pic.complete, w: picBox.width, h: picBox.height },
          dot: { src: dot.getAttribute('src'), naturalWidth: dot.naturalWidth, naturalHeight: dot.naturalHeight, complete: dot.complete, w: dotBox.width, h: dotBox.height },
          fonts: {
            inter: w.document.fonts.check('32px Inter'),
            mono: w.document.fonts.check('32px "JetBrains Mono"'),
            math: w.document.fonts.check('32px KaTeX_Main'),
          },
        };
      });

      expect(media.katexCount).toBe(1);
      // Scaled with the 1920×1080 canvas (×0.64 at 1280×720): the formula is really laid out, not 0-sized.
      expect(media.katexWidth).toBeGreaterThan(20);
      expect(media.katexHeight).toBeGreaterThan(10);
      expect(media.katexFont).toContain('KaTeX_Main');
      // T1.3b m8 + T3.7: `.katex` font-size is `calc(100% × --prs-math-scale-inline)`
      // relative to the surrounding text (not katex.min.css 1.21em). The media slide
      // sets `font-size: 64px` on the formula paragraph → 64px × 1 = 64px.
      expect(media.katexFontSize).toBe('64px');
      expect(media.pic).toMatchObject({ src: 'assets/img/pic.svg', naturalWidth: 32, naturalHeight: 32, complete: true });
      expect(media.dot).toMatchObject({ src: 'assets/img/nested/dot.svg', naturalWidth: 32, naturalHeight: 32, complete: true });
      expect(media.pic.w).toBeCloseTo(20.48, 1);
      expect(media.pic.h).toBeCloseTo(20.48, 1);
      expect(media.dot.w).toBeCloseTo(20.48, 1);
      expect(media.dot.h).toBeCloseTo(20.48, 1);
      expect(media.fonts).toEqual({ inter: true, mono: true, math: true });
      expect(requests.some((url) => url.endsWith('/assets/img/pic.svg'))).toBe(true);
      expect(requests.some((url) => url.endsWith('/assets/img/nested/dot.svg'))).toBe(true);
      expect(requests.filter(isExternal)).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  });

  it('PDF: 3 страницы = 3 слайда, %PDF, pdfPath в папке экспорта', () => {
    expect(exported.pdfPath).toBe(join(exported.dir, `${DECK_SLUG}.pdf`));
    expect(exported.pages).toBe(3);
    expect(existsSync(exported.pdfPath!)).toBe(true);
    const pdf = readFileSync(exported.pdfPath!);
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(countPdfPages(pdf)).toBe(3);
    expect(pdf.length).toBeGreaterThan(20_000);
    expect(exported.bytes.pdf).toBe(pdf.length);
    expect(exported.assets.find((asset) => asset.target === `${DECK_SLUG}.pdf`)).toMatchObject({ kind: 'pdf', bytes: pdf.length });
  });

  it('T1.9 (d): тёмная дека — фон html и body.reveal-viewport = --prs-color-bg деки (reveal-viewport не перебивает)', async () => {
    const DARK_TOKENS = '.prs-slide {\n  --prs-color-bg: #0f172a;\n  --prs-color-fg: #f8fafc;\n}\n';
    const dark = writeInlineDeck({ slug: 'dark-bg', tokensCss: DARK_TOKENS, slides: [TITLE_SOURCE] });
    try {
      const { deck, compiled } = await compileInline(dark.root, { engine, measure: false });
      assertNoCompileErrors(compiled);
      const result = await exportDeck(deck, compiled, { targets: ['html'] });
      expect(result.checks?.ok).toBe(true);
      const { context, page, errors } = await open(pathToFileURL(result.htmlPath!).href);
      try {
        const bg = await page.evaluate(() => {
          const w = globalThis as unknown as BrowserGlobal;
          const html = w.document.querySelector('html')!;
          const body = w.document.querySelector('body')!;
          const reveal = w.document.querySelector('.reveal')!;
          const section = w.document.querySelector('.slides > section')!;
          const htmlStyle = w.getComputedStyle(html);
          const bodyStyle = w.getComputedStyle(body);
          const revealStyle = w.getComputedStyle(reveal);
          return {
            htmlBg: htmlStyle.backgroundColor,
            bodyBg: bodyStyle.backgroundColor,
            bodyClass: body.getAttribute('class') ?? '',
            sectionBg: w.getComputedStyle(section).backgroundColor,
            tokenRoot: htmlStyle.getPropertyValue('--prs-color-bg').trim(),
            tokenReveal: revealStyle.getPropertyValue('--prs-color-bg').trim(),
          };
        });
        // #0f172a = rgb(15, 23, 42); reveal.css `.reveal-viewport { background-color: #fff }`
        // must lose to the export layer `html, body.reveal-viewport` (0,1,1).
        expect(bg.bodyClass).toContain('reveal-viewport');
        expect(bg.htmlBg).toBe('rgb(15, 23, 42)');
        expect(bg.bodyBg).toBe('rgb(15, 23, 42)');
        expect(bg.sectionBg).toBe('rgb(15, 23, 42)');
        // The deck tokens are on :root, .reveal and .prs-slide (the default bundle too).
        expect(bg.tokenRoot).toBe('#0f172a');
        expect(bg.tokenReveal).toBe('#0f172a');
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      rmSync(dark.base, { recursive: true, force: true });
    }
  });

  it('T1.9 BLOCKER: дека с Mermaid (inline SVG xmlns) и KaTeX экспортируется: checkExport ok, HTML и PDF созданы', async () => {
    const diagram = `---
id: diagram
layout: diagram
title: Схема
---
<h2 data-slot="title" data-id="title">Схема</h2>
<pre class="mermaid" data-slot="diagram" data-id="flow">flowchart LR
  A[Начало] --&gt; B[Конец]</pre>
`;
    const math = `---
id: math
layout: free
title: Формула
---
<p data-id="math" style="position: absolute; left: 96px; top: 96px; margin: 0; font-size: 64px">$E = mc^2$</p>
`;
    const mermaid = writeInlineDeck({ slug: 'mermaid-math', slides: [diagram, math], assets: {} });
    try {
      const { deck, compiled } = await compileInline(mermaid.root, { engine, measure: false });
      assertNoCompileErrors(compiled);
      // The inline Mermaid SVG carries xmlns="http://www.w3.org/2000/svg" (not a network resource).
      expect(compiled.slides[0]!.revealHtml).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(compiled.slides[1]!.revealHtml).toContain('class="katex"');

      const result = await exportDeck(deck, compiled, { engine, targets: ['html', 'pdf'] });
      expect(result.checks?.ok).toBe(true);
      expect(result.checks?.violations).toEqual([]);
      expect(result.pages).toBe(2);
      expect(existsSync(result.htmlPath!)).toBe(true);
      expect(existsSync(result.pdfPath!)).toBe(true);
      const html = readFileSync(result.htmlPath!, 'utf8');
      expect(html).toContain('xmlns="http://www.w3.org/2000/svg"');
      expect(html).toContain('class="katex"');
      const pdf = readFileSync(result.pdfPath!);
      expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
      expect(countPdfPages(pdf)).toBe(2);
      expect(result.assets.find((asset) => asset.target === 'mermaid-math.pdf')).toMatchObject({ kind: 'pdf', bytes: pdf.length });
    } finally {
      rmSync(mermaid.base, { recursive: true, force: true });
    }
  }, 120_000);

  it('перенос папки в другой каталог (с пробелом и кириллицей) — работает по file://', async () => {
    const moveBase = mkdtempSync(join(tmpdir(), 'prs-export-move-'));
    const movedDir = join(moveBase, 'перенесённая дека');
    try {
      cpSync(exported.dir, movedDir, { recursive: true });
      expect(existsSync(join(movedDir, `${DECK_SLUG}.html`))).toBe(true);
      const moved = await open(pathToFileURL(join(movedDir, `${DECK_SLUG}.html`)).href);
      try {
        expect(moved.errors).toEqual([]);
        expect(await moved.page.locator('.slides > section').count()).toBe(3);
        expect(await moved.page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal?.getTotalSlides())).toBe(3);
        await moved.page.keyboard.press('ArrowRight');
        await moved.page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 1, undefined, { timeout });
        expect(await moved.page.locator('section.present').getAttribute('data-id')).toBe('steps');
        await moved.page.keyboard.press('ArrowRight');
        await moved.page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().f === 0, undefined, { timeout });
        expect(await moved.page.locator('section[data-id="steps"] .fragment.visible').count()).toBe(1);
        expect(moved.requests.length).toBeGreaterThan(0);
        expect(moved.requests.every((url) => url.startsWith('file://'))).toBe(true);
        expect(moved.requests.filter(isExternal)).toEqual([]);
        expect(moved.contextRequests.filter(isExternal)).toEqual([]);
        const fontOk = await moved.page.evaluate(() => {
          const w = globalThis as unknown as BrowserGlobal;
          return w.document.fonts.check('32px Inter');
        });
        expect(fontOk).toBe(true);
      } finally {
        await moved.context.close();
      }
    } finally {
      rmSync(moveBase, { recursive: true, force: true });
    }
  });

  it('T1.6b п.1: free CSS url() из <style> и inline style загружается в Chromium из assets/img/ (file://, 0 внешних запросов)', async () => {
    const source = `---
id: bg
layout: free
title: CSS-фон
---
<style>
.slide-bg { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background: url(../assets/bg.svg) center / cover no-repeat; }
</style>
<div data-id="bg" class="slide-bg"></div>
<div data-id="dot" style="position: absolute; left: 100px; top: 100px; width: 32px; height: 32px; background: url('../assets/nested/dot.svg') no-repeat center / contain"></div>
`;
    const bgDeck = writeInlineDeck({ slug: 'css-bg', slides: [source], assets: { 'bg.svg': PIC_SVG, 'nested/dot.svg': DOT_SVG } });
    try {
      const { deck, compiled } = await compileInline(bgDeck.root, { engine, measure: false });
      assertNoCompileErrors(compiled);
      const result = await exportDeck(deck, compiled, { targets: ['html'] });
      expect(result.checks?.ok).toBe(true);
      expect(existsSync(join(result.dir, 'assets/img/bg.svg'))).toBe(true);
      expect(existsSync(join(result.dir, 'assets/img/nested/dot.svg'))).toBe(true);
      const html = readFileSync(result.htmlPath!, 'utf8');
      expect(html).not.toContain('../assets/');

      const { context, page, errors, requests } = await open(pathToFileURL(result.htmlPath!).href);
      try {
        const backgrounds = await page.evaluate(() => {
          const w = globalThis as unknown as BrowserGlobal;
          return {
            style: w.getComputedStyle(w.document.querySelector('section[data-id="bg"] .slide-bg')!).getPropertyValue('background-image'),
            inline: w.getComputedStyle(w.document.querySelector('div[data-id="dot"]')!).getPropertyValue('background-image'),
          };
        });
        expect(backgrounds.style).toContain('assets/img/bg.svg');
        expect(backgrounds.inline).toContain('assets/img/nested/dot.svg');
        expect(requests.some((url) => url.endsWith('/assets/img/bg.svg'))).toBe(true);
        expect(requests.some((url) => url.endsWith('/assets/img/nested/dot.svg'))).toBe(true);
        expect(requests.filter(isExternal)).toEqual([]);
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      rmSync(bgDeck.base, { recursive: true, force: true });
    }
  });

  it('T1.11 M1: `:root /* c */ {…}` применяется в static (Chromium: accent на .prs-slide) и в export (секция и html/body)', async () => {
    const tokensCss = ':root /* c */ {\n  --prs-color-accent: #ff0000;\n  --prs-color-bg: #101820;\n}\n';
    const tokensDeck = writeInlineDeck({ slug: 'tokens-commented', tokensCss, slides: [TITLE_SOURCE] });
    try {
      const { deck, compiled } = await compileInline(tokensDeck.root, { engine, measure: false });
      assertNoCompileErrors(compiled);
      const staticHtml = compiled.slides[0]!.staticHtml!;
      expect(staticHtml).toContain('<style id="prs-deck-tokens">\n.prs-slide /* c */ {\n  --prs-color-accent: #ff0000;');
      const staticAccent = await engine.withPage(staticHtml, async (_measure, page) =>
        page.evaluate(() => {
          const w = globalThis as unknown as {
            document: { querySelector(selector: string): unknown };
            getComputedStyle(element: unknown): { getPropertyValue(name: string): string };
          };
          const section = w.document.querySelector('.prs-slide');
          return w.getComputedStyle(section).getPropertyValue('--prs-color-accent').trim();
        }),
      );
      expect(staticAccent).toBe('#ff0000');

      const result = await exportDeck(deck, compiled, { targets: ['html'] });
      expect(result.checks?.ok).toBe(true);
      const theme = readFileSync(join(result.dir, 'assets/theme.css'), 'utf8');
      expect(theme).toContain(':root, .reveal, .prs-slide /* c */ {\n  --prs-color-accent: #ff0000;\n  --prs-color-bg: #101820;\n}');
      expect(theme).not.toMatch(/^\.prs-slide \/\* c \*\/ \{/m);

      const { context, page, errors } = await open(pathToFileURL(result.htmlPath!).href);
      try {
        const colors = await page.evaluate(() => {
          const w = globalThis as unknown as BrowserGlobal;
          const html = w.document.querySelector('html')!;
          const body = w.document.querySelector('body')!;
          const section = w.document.querySelector('.slides > section')!;
          const htmlStyle = w.getComputedStyle(html);
          return {
            htmlBg: htmlStyle.backgroundColor,
            bodyBg: w.getComputedStyle(body).backgroundColor,
            sectionAccent: w.getComputedStyle(section).getPropertyValue('--prs-color-accent').trim(),
            sectionBg: w.getComputedStyle(section).backgroundColor,
            tokenRoot: htmlStyle.getPropertyValue('--prs-color-bg').trim(),
          };
        });
        // #101820 = rgb(16, 24, 32): the deck's commented :root override reaches html/body/section.
        expect(colors.tokenRoot).toBe('#101820');
        expect(colors.sectionAccent).toBe('#ff0000');
        expect(colors.htmlBg).toBe('rgb(16, 24, 32)');
        expect(colors.bodyBg).toBe('rgb(16, 24, 32)');
        expect(colors.sectionBg).toBe('rgb(16, 24, 32)');
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      rmSync(tokensDeck.base, { recursive: true, force: true });
    }
  });

  it('T1.11 M2/M3: free CSS url(../assets/bg.svg) (URL(), u\\72l()) загружается в static-странице движка (Image naturalWidth > 0), а buildHtml указывает на ../assets/', async () => {
    const source = `---
id: bg
layout: free
title: CSS-фон static
---
<style>
.slide-bg { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background: URL(../assets/bg.svg) center / cover no-repeat; }
.dot { position: absolute; left: 100px; top: 100px; width: 32px; height: 32px; background: u\\72l('../assets/nested/dot.svg') no-repeat center / contain; }
</style>
<div data-id="bg" class="slide-bg"></div>
<div data-id="dot" class="dot"></div>
`;
    const bgDeck = writeInlineDeck({ slug: 'css-bg-static', slides: [source], assets: { 'bg.svg': PIC_SVG, 'nested/dot.svg': DOT_SVG } });
    try {
      const { compiled } = await compileInline(bgDeck.root, {
        engine,
        measure: false,
        buildRender: { assetsBaseUrl: '../assets', fontsBaseUrl: '../assets/fonts' },
      });
      assertNoCompileErrors(compiled);
      const staticHtml = compiled.slides[0]!.staticHtml!;
      const buildHtml = compiled.slides[0]!.buildHtml!;
      const assetsUrl = pathToFileURL(join(bgDeck.root, 'assets')).href;
      // Engine static page: file:// asset URLs (the slide <style> layer is rewritten like <img src>).
      expect(staticHtml).toContain(`background: URL(${assetsUrl}/bg.svg) center / cover no-repeat;`);
      expect(staticHtml).toContain(`background: u\\72l('${assetsUrl}/nested/dot.svg') no-repeat center / contain;`);
      expect(staticHtml).not.toContain('url(../assets/');
      // buildHtml: relative ../assets/ URLs, no file://.
      expect(buildHtml).toContain('background: URL(../assets/bg.svg) center / cover no-repeat;');
      expect(buildHtml).toContain("background: u\\72l('../assets/nested/dot.svg') no-repeat center / contain;");
      expect(buildHtml).not.toContain('file://');
      // Chromium (engine page): the CSS backgrounds are actually requested and decoded.
      const images = await engine.withPage(staticHtml, async (_measure, page) =>
        page.evaluate(async () => {
          interface StaticImage {
            src: string;
            naturalWidth: number;
            onload: (() => void) | null;
            onerror: (() => void) | null;
          }
          const w = globalThis as unknown as {
            document: { querySelector(selector: string): unknown };
            getComputedStyle(element: unknown): { getPropertyValue(name: string): string };
            Image: new () => StaticImage;
          };
          const computed = ['.slide-bg', 'div[data-id="dot"]'].map((selector) =>
            w.getComputedStyle(w.document.querySelector(selector)).getPropertyValue('background-image'),
          );
          const out: Array<{ url: string; width: number }> = [];
          for (const image of computed) {
            const url = /url\((?:"|')?([^"')]+)(?:"|')?\)/.exec(image)?.[1] ?? '';
            const img = new w.Image();
            await new Promise<void>((resolve) => {
              img.onload = () => resolve();
              img.onerror = () => resolve();
              img.src = url;
            });
            out.push({ url, width: img.naturalWidth });
          }
          return out;
        }),
      );
      expect(images.map((item) => item.url)).toEqual([`${assetsUrl}/bg.svg`, `${assetsUrl}/nested/dot.svg`]);
      expect(images.every((item) => item.width > 0)).toBe(true);
      expect(images.map((item) => item.width)).toEqual([32, 32]);
    } finally {
      rmSync(bgDeck.base, { recursive: true, force: true });
    }
  });

  it('T1.6b п.2: buildDeck { thumbnails, manifest } → export с manifest: thumb каждой записи deck.json — существующий PNG (копия из деки)', async () => {
    const thumbs = writeInlineDeck({ slug: 'with-thumbs' });
    try {
      const built = await buildDeck(thumbs.root, { engine, thumbnails: true, manifest: true });
      expect(built.compiled.errors).toEqual([]);
      expect(built.thumbnails).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
      expect(built.removed).toEqual([]);
      const result = await exportDeck(built.deck, built.compiled, { targets: ['html'], manifest: built.manifest });
      expect(result.checks?.ok).toBe(true);
      const onDisk = JSON.parse(readFileSync(join(result.dir, 'deck.json'), 'utf8')) as {
        slides_detail: Array<{ thumb: string }>;
      };
      expect(onDisk.slides_detail.map((slide) => slide.thumb)).toEqual(built.thumbnails);
      for (const slide of onDisk.slides_detail) {
        const exported = join(result.dir, slide.thumb);
        expect(existsSync(exported), slide.thumb).toBe(true);
        expect(readFileSync(exported).equals(readFileSync(join(thumbs.root, slide.thumb))), slide.thumb).toBe(true);
      }
    } finally {
      rmSync(thumbs.base, { recursive: true, force: true });
    }
  });

  it('размеры: фиксированная часть ≤ 5 МБ (без картинок деки), байты по видам сходятся', () => {
    const { assets, bytes } = exported;
    const sum = (kind: string): number => assets.filter((asset) => asset.kind === kind).reduce((acc, asset) => acc + asset.bytes, 0);
    const limit = 5 * 1024 * 1024;

    expect(assets.reduce((acc, asset) => acc + asset.bytes, 0)).toBe(bytes.total);
    expect(bytes.images).toBe(sum('image'));
    expect(bytes.images).toBe(135 + 137);
    expect(bytes.withoutImages).toBe(bytes.total - bytes.images);
    expect(bytes.fixed).toBe(sum('reveal') + sum('runtime') + sum('theme') + sum('font'));
    expect(bytes.html).toBe(sum('html'));
    expect(bytes.pdf).toBe(sum('pdf'));

    // Criterion 3: fixed part = reveal (4) + runtime + theme + fonts (28) — independent of deck content.
    expect(assets.filter((asset) => asset.kind === 'reveal')).toHaveLength(4);
    expect(assets.filter((asset) => asset.kind === 'font')).toHaveLength(28);
    expect(sum('font')).toBeGreaterThan(400_000);
    expect(sum('font')).toBeLessThan(600_000);
    expect(sum('theme')).toBeGreaterThan(40_000);
    expect(sum('theme')).toBeLessThan(80_000);
    expect(bytes.fixed).toBeGreaterThan(700_000);
    expect(bytes.fixed).toBeLessThan(900_000);
    expect(bytes.fixed).toBeLessThanOrEqual(limit);
    expect(bytes.withoutImages).toBeLessThanOrEqual(limit);
    expect(bytes.withoutImages).toBeGreaterThan(bytes.fixed); // + html + pdf + manifest
    expect(bytes.images).toBe(272);
    expect(bytes.pdf).toBeGreaterThan(20_000);
  });
});

// ---------------------------------------------------------------------------
// T1.10 M1: reveal.js forces `display: block` on `.present` (0,3,1) and
// `display: none` on non-present sections, beating the layouts.css flow rules
// (0,2,0). The runtime bridge restores grid/flex for steps/quote/summary in every
// state (present/future/past) so the export geometry matches the static render.
// ---------------------------------------------------------------------------

interface FlowSectionLayout {
  readonly id: string;
  readonly classes: string;
  readonly display: string;
  readonly flexDirection: string;
  readonly steps: readonly { readonly id: string; readonly top: number; readonly bottom: number }[];
  readonly stepsGap?: number | undefined;
  readonly authorGap?: number | undefined;
  readonly authorBottom?: number | undefined;
  readonly nextBottom?: number | undefined;
}

/** Measures a flow-layout section in canvas pixels (1920×1080) relative to its top. */
async function measureFlowSection(page: PwPage, id: string): Promise<FlowSectionLayout> {
  return page.evaluate((sectionId) => {
    const w = globalThis as unknown as BrowserGlobal;
    const section = w.document.querySelector(`section[data-id="${sectionId}"]`);
    if (section === null) throw new Error(`section ${sectionId} not found`);
    const box = section.getBoundingClientRect();
    const scale = box.width / 1920;
    const style = w.getComputedStyle(section);
    const topOf = (el: DomElement): number => (el.getBoundingClientRect().top - box.top) / scale;
    const bottomOf = (el: DomElement): number => (el.getBoundingClientRect().bottom - box.top) / scale;
    const steps = Array.from(section.querySelectorAll('[data-slot="steps"]')).map((el) => ({
      id: el.getAttribute('data-id') ?? '',
      top: topOf(el),
      bottom: bottomOf(el),
    }));
    const author = section.querySelector('[data-slot="author"]');
    const quoteText = section.querySelector('[data-slot="text"]');
    const next = section.querySelector('[data-slot="next"]');
    return {
      id: sectionId,
      classes: section.getAttribute('class') ?? '',
      display: style.display,
      flexDirection: style.flexDirection,
      steps,
      ...(steps.length >= 2 ? { stepsGap: steps[1]!.top - steps[0]!.bottom } : {}),
      ...(author !== null && quoteText !== null ? { authorGap: topOf(author) - bottomOf(quoteText) } : {}),
      ...(author !== null ? { authorBottom: bottomOf(author) } : {}),
      ...(next !== null ? { nextBottom: bottomOf(next) } : {}),
    };
  }, id);
}

/** T1.10 M1: steps → grid with a 24px row gap; quote/summary → flex column.
 *  T3.7: quote author follows the quote text (24px gap), not pinned to the bottom;
 *  summary next stays pinned to the bottom (bottom ≥ 950). */
function expectFlowGeometry(layout: FlowSectionLayout, kind: 'steps' | 'quote' | 'summary'): void {
  if (kind === 'steps') {
    expect(layout.display, `${layout.id} display`).toBe('grid');
    expect(layout.steps.length, `${layout.id} steps`).toBeGreaterThanOrEqual(2);
    expect(layout.stepsGap, `${layout.id} row gap`).toBeGreaterThan(23);
    expect(layout.stepsGap, `${layout.id} row gap`).toBeLessThan(25);
  } else {
    expect(layout.display, `${layout.id} display`).toBe('flex');
    expect(layout.flexDirection, `${layout.id} flex-direction`).toBe('column');
    if (kind === 'quote') {
      // T3.7: зазор «цитата → автор» = row-gap 24px в статике и в reveal (present/past/future);
      // раньше автор был прижат к низу (bottom ≈ 984, отрыв 541–698px).
      expect(layout.authorGap, `${layout.id} author gap`).toBeGreaterThan(23);
      expect(layout.authorGap, `${layout.id} author gap`).toBeLessThan(25);
      expect(layout.authorBottom, `${layout.id} author bottom`).toBeLessThan(500);
    } else {
      expect(layout.nextBottom, `${layout.id} next bottom`).toBeGreaterThanOrEqual(950);
    }
  }
}

const FLOW_STEPS_SOURCE = `---
id: flow-steps
layout: steps
title: Шаги
---
<h2 data-slot="title" data-id="title">Шаги</h2>
<div data-slot="steps" data-id="step-1" data-fragment="1"><h3>Шаг 1</h3><p>Первый шаг.</p></div>
<div data-slot="steps" data-id="step-2" data-fragment="2"><h3>Шаг 2</h3><p>Второй шаг.</p></div>
<div data-slot="steps" data-id="step-3" data-fragment="3"><h3>Шаг 3</h3><p>Третий шаг.</p></div>
`;

const FLOW_QUOTE_SOURCE = `---
id: flow-quote
layout: quote
title: Цитата
---
<blockquote data-slot="text" data-id="quote-text">Короткая цитата в одну строку.</blockquote>
<p data-slot="author" data-id="author">— Автор цитаты</p>
`;

const FLOW_SUMMARY_SOURCE = `---
id: flow-summary
layout: summary
title: Итоги
---
<h2 data-slot="title" data-id="title">Итоги</h2>
<ul data-slot="points" data-id="points">
  <li data-id="p1">Первый тезис</li>
  <li data-id="p2">Второй тезис</li>
  <li data-id="p3">Третий тезис</li>
</ul>
<p data-slot="next" data-id="next"><strong>Далее.</strong> Следующая тема.</p>
`;

const FLOW_CLOSING_SOURCE = `---
id: flow-closing
layout: title
title: Спасибо
---
<h1 data-slot="title" data-id="title">Спасибо</h1>
<p data-slot="subtitle" data-id="subtitle">Вопросы?</p>
<p data-slot="meta" data-id="meta">Конец</p>
`;

describe('export e2e: T1.10 M1 — reveal display override для steps/quote/summary', { timeout: 60_000 }, () => {
  it('steps → display:grid (зазор 24), quote author gap 24 (не прижат к низу), summary next.bottom ≥ 950; одинаково в present/future/past', async () => {
    // Order: quote (0), summary (1), steps (2), closing (3) — so every flow layout is
    // met as present, future and past during the walk below.
    const flowDeck = writeInlineDeck({
      slug: 'flow-layouts',
      slides: [FLOW_QUOTE_SOURCE, FLOW_SUMMARY_SOURCE, FLOW_STEPS_SOURCE, FLOW_CLOSING_SOURCE],
    });
    try {
      const { deck, compiled } = await compileInline(flowDeck.root, { engine, measure: false });
      assertNoCompileErrors(compiled);
      const result = await exportDeck(deck, compiled, { targets: ['html'] });
      expect(result.checks?.ok).toBe(true);
      // The bridge is the last layer of theme.css (ADR-06) and carries the override.
      const theme = readFileSync(join(result.dir, 'assets/theme.css'), 'utf8');
      expect(theme).toContain(".reveal .slides > section.prs-slide[data-layout='steps']");

      const { context, page, errors } = await open(pathToFileURL(result.htmlPath!).href);
      try {
        // Initial state: quote (0) is present, summary (1) and steps (2) are future.
        const presentQuote0 = await measureFlowSection(page, 'flow-quote');
        const futureSummary = await measureFlowSection(page, 'flow-summary');
        const futureSteps = await measureFlowSection(page, 'flow-steps');
        expect(presentQuote0.classes).toContain('present');
        expect(futureSummary.classes).toContain('future');
        expect(futureSteps.classes).toContain('future');
        expectFlowGeometry(presentQuote0, 'quote');
        expectFlowGeometry(futureSummary, 'summary');
        expectFlowGeometry(futureSteps, 'steps');

        // Slide 1 (summary) present: quote is past, steps is future.
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal!.slide(1));
        await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 1, undefined, { timeout });
        await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1100)));
        const pastQuote = await measureFlowSection(page, 'flow-quote');
        const presentSummary = await measureFlowSection(page, 'flow-summary');
        const futureSteps2 = await measureFlowSection(page, 'flow-steps');
        expect(pastQuote.classes).toContain('past');
        expect(presentSummary.classes).toContain('present');
        expect(futureSteps2.classes).toContain('future');
        expectFlowGeometry(pastQuote, 'quote');
        expectFlowGeometry(presentSummary, 'summary');
        expectFlowGeometry(futureSteps2, 'steps');

        // Slide 2 (steps) present: quote/summary are past.
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal!.slide(2));
        await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 2, undefined, { timeout });
        await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1100)));
        const pastQuote2 = await measureFlowSection(page, 'flow-quote');
        const pastSummary = await measureFlowSection(page, 'flow-summary');
        const presentSteps = await measureFlowSection(page, 'flow-steps');
        expect(pastQuote2.classes).toContain('past');
        expect(pastSummary.classes).toContain('past');
        expect(presentSteps.classes).toContain('present');
        expectFlowGeometry(pastQuote2, 'quote');
        expectFlowGeometry(pastSummary, 'summary');
        expectFlowGeometry(presentSteps, 'steps');

        // Slide 3 (closing) present: steps/quote/summary are all past.
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal!.slide(3));
        await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 3, undefined, { timeout });
        await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1100)));
        const pastSteps = await measureFlowSection(page, 'flow-steps');
        const pastQuoteFinal = await measureFlowSection(page, 'flow-quote');
        const pastSummaryFinal = await measureFlowSection(page, 'flow-summary');
        expect(pastSteps.classes).toContain('past');
        expect(pastQuoteFinal.classes).toContain('past');
        expect(pastSummaryFinal.classes).toContain('past');
        expectFlowGeometry(pastSteps, 'steps');
        expectFlowGeometry(pastQuoteFinal, 'quote');
        expectFlowGeometry(pastSummaryFinal, 'summary');
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      rmSync(flowDeck.base, { recursive: true, force: true });
    }
  });

  it('реальная дека fixtures/decks/real/binary-search (только чтение): слайды 06 steps, 13 quote, 17 summary — те же замеры в present/future/past', async () => {
    const realRoot = resolve(import.meta.dirname, '../../../../fixtures/decks/real/binary-search');
    const outBase = mkdtempSync(join(tmpdir(), 'prs-real-flow-'));
    try {
      const deck = readDeck(realRoot);
      const compiled = await compileDeck(deck, {
        engine,
        measure: false,
        validate: validateSlideAsFn(),
        deckTokens: readDeckTokens(realRoot),
      });
      expect(compiled.errors).toEqual([]);
      expect(compiled.slides).toHaveLength(19);
      // The real deck is read-only: the export goes to a temp outDir outside the repository.
      const result = await exportDeck(deck, compiled, { targets: ['html'], outDir: join(outBase, 'export') });
      expect(result.checks?.ok).toBe(true);

      const { context, page, errors } = await open(pathToFileURL(result.htmlPath!).href);
      try {
        expect(await page.locator('.slides > section').count()).toBe(19);
        // Initial state: slides 06/13/17 (indices 5/12/16) are future, all laid out.
        const futureSteps = await measureFlowSection(page, 'algorithm-steps');
        const futureQuote = await measureFlowSection(page, 'quote-bentley');
        const futureSummary = await measureFlowSection(page, 'summary');
        expect(futureSteps.classes).toContain('future');
        expect(futureQuote.classes).toContain('future');
        expect(futureSummary.classes).toContain('future');
        expectFlowGeometry(futureSteps, 'steps');
        expectFlowGeometry(futureQuote, 'quote');
        expectFlowGeometry(futureSummary, 'summary');

        // Slide 06 (index 5, steps) present.
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal!.slide(5));
        await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 5, undefined, { timeout });
        await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1100)));
        const presentSteps = await measureFlowSection(page, 'algorithm-steps');
        expect(presentSteps.classes).toContain('present');
        expectFlowGeometry(presentSteps, 'steps');

        // Slide 13 (index 12, quote) present: steps is past, summary is future.
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal!.slide(12));
        await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 12, undefined, { timeout });
        await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1100)));
        const pastSteps = await measureFlowSection(page, 'algorithm-steps');
        const presentQuote = await measureFlowSection(page, 'quote-bentley');
        expect(pastSteps.classes).toContain('past');
        expect(presentQuote.classes).toContain('present');
        expectFlowGeometry(pastSteps, 'steps');
        expectFlowGeometry(presentQuote, 'quote');

        // Slide 17 (index 16, summary) present: steps/quote are past.
        await page.evaluate(() => (globalThis as unknown as BrowserGlobal).Reveal!.slide(16));
        await page.waitForFunction(() => (globalThis as unknown as BrowserGlobal).Reveal!.getIndices().h === 16, undefined, { timeout });
        await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 1100)));
        const pastSteps2 = await measureFlowSection(page, 'algorithm-steps');
        const pastQuote2 = await measureFlowSection(page, 'quote-bentley');
        const presentSummary = await measureFlowSection(page, 'summary');
        expect(pastSteps2.classes).toContain('past');
        expect(pastQuote2.classes).toContain('past');
        expect(presentSummary.classes).toContain('present');
        expectFlowGeometry(pastSteps2, 'steps');
        expectFlowGeometry(pastQuote2, 'quote');
        expectFlowGeometry(presentSummary, 'summary');
        expect(errors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      rmSync(outBase, { recursive: true, force: true });
    }
  }, 180_000);
});
