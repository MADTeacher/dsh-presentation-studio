import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { buildRuntimeAssets, runtimeCss } from '@prs/runtime';

// T1.6b п.8: Chromium launch/close under the full parallel verify run needs an explicit
// timeout — the default 10 s hook timeout is not enough for `afterAll` (browser.close).
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// `playwright` is a devDependency of `@prs/verify` (T1.6 a2), so the browser test always runs
// in `npm run verify`. The module is imported dynamically and narrowed to the minimal local
// interfaces below (verify has no DOM lib). The export e2e suite (a2) runs through
// `exportDeck()` + `@prs/verify`'s own Playwright checks on the assembled `export/<slug>/`.
const playwright = (await import('playwright')) as unknown as Playwright;
const timeout = 60_000;

interface Playwright {
  chromium: { launch(options: { headless: boolean }): Promise<Browser> };
}
interface Browser {
  newContext(): Promise<BrowserContext>;
  close(): Promise<void>;
}
interface BrowserContext {
  newPage(): Promise<Page>;
  waitForEvent(event: 'page', options: { timeout: number }): Promise<Page>;
  close(): Promise<void>;
}
interface Page {
  on(event: 'pageerror' | 'console' | 'request', listener: (arg: never) => void): void;
  goto(url: string): Promise<unknown>;
  waitForFunction(fn: () => unknown, arg?: unknown, options?: { timeout: number }): Promise<unknown>;
  waitForLoadState(): Promise<void>;
  keyboard: { press(key: string): Promise<void> };
  evaluate(fn: () => unknown, arg?: unknown): Promise<unknown>;
  locator(selector: string): Locator;
}
interface Locator {
  count(): Promise<number>;
  innerText(): Promise<string>;
  getAttribute(name: string): Promise<string | null>;
  waitFor(): Promise<void>;
  first(): Locator;
  evaluate<R>(fn: (element: DomElement) => R, arg?: unknown): Promise<R>;
}

type RevealApi = {
  isReady(): boolean;
  getTotalSlides(): number;
  getIndices(): { h: number; v: number; f: number };
};
/** Minimal view of the browser globals used inside `page.evaluate` (verify has no DOM lib);
 * referenced only through `globalThis` casts, which Playwright erases when serialising callbacks. */
interface DomElement {
  getBoundingClientRect(): { width: number; height: number };
}
interface DomGlobal {
  Reveal: RevealApi;
  getComputedStyle(element: DomElement): { textTransform: string; transitionDuration: string };
  document: { body: { innerText: string }; querySelectorAll(selector: string): unknown[] };
}

describe('runtime e2e: reveal.js runtime in Chromium (file://)', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'prs-runtime-e2e-'));
  let browser: Browser | undefined;
  afterAll(async () => {
    await browser?.close();
    rmSync(outDir, { recursive: true, force: true });
  });

  async function open() {
    browser ??= await playwright.chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push((error as Error).message));
    page.on('console', (message) => {
      const msg = message as { type(): string; text(): string };
      if (msg.type() === 'error') errors.push(msg.text());
    });
    const requests: string[] = [];
    page.on('request', (request) => requests.push((request as { url(): string }).url()));
    const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>runtime e2e</title>
<link rel="stylesheet" href="assets/reveal/reset.css">
<link rel="stylesheet" href="assets/reveal/reveal.css">
<style>.reveal.prs-slide{--prs-color-bg:#ffffff;--prs-color-fg:#1f2328;--prs-color-muted:#59636e;--prs-color-accent:#2563eb;--prs-font-text:sans-serif;--prs-font-heading:var(--prs-font-text);--prs-font-code:monospace;--prs-weight-heading:700;--prs-line-height:1.4}${runtimeCss()}</style>
</head><body><div class="reveal prs-slide"><div class="slides">
<section data-id="s1" data-transition="none"><h2>Первый</h2></section>
<section data-id="s2"><h2>Второй</h2><p class="fragment" data-fragment-index="0">шаг</p><aside class="notes">Заметка **второго** слайда</aside></section>
<section data-id="s3"><h2>Третий</h2></section>
</div></div>
<script src="assets/reveal/reveal.js"></script>
<script src="assets/reveal/plugin/notes.js"></script>
<script src="assets/runtime.js"></script>
</body></html>`;
    writeFileSync(join(outDir, 'deck.html'), html);
    await page.goto(pathToFileURL(join(outDir, 'deck.html')).href);
    await page.waitForFunction(() => (globalThis as unknown as DomGlobal).Reveal.isReady(), undefined, { timeout });
    expect(errors).toEqual([]);
    return { context, page, requests };
  }

  it(
    'runs offline from file://: ready, 3 sections, keyboard, fragments, notes via S',
    async () => {
      buildRuntimeAssets({ outDir });
      const { context, page, requests } = await open();

      expect(await page.locator('.slides > section').count()).toBe(3);
      expect(await page.evaluate(() => (globalThis as unknown as DomGlobal).Reveal.getTotalSlides())).toBe(3);
      const heading = await page
        .locator('.reveal h2')
        .first()
        .evaluate((el) => (globalThis as unknown as DomGlobal).getComputedStyle(el).textTransform);
      expect(heading).toBe('none');
      const box = await page
        .locator('.slides > section')
        .first()
        .evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return { w: rect.width, h: rect.height };
        });
      expect(box.h / box.w).toBeCloseTo(1080 / 1920, 2);

      await page.keyboard.press('ArrowRight');
      await page.waitForFunction(() => (globalThis as unknown as DomGlobal).Reveal.getIndices().h === 1);
      expect(await page.evaluate(() => (globalThis as unknown as DomGlobal).Reveal.getIndices())).toMatchObject({ h: 1, v: 0, f: -1 });
      expect(await page.locator('.slide-number').innerText()).toMatch(/2\s*\/\s*3/);
      const duration = await page
        .locator('section[data-id="s1"]')
        .evaluate((el) => (globalThis as unknown as DomGlobal).getComputedStyle(el).transitionDuration);
      expect(duration).toBe('0s');

      await page.keyboard.press('ArrowRight');
      await page.locator('.fragment.visible').waitFor();
      expect(await page.evaluate(() => (globalThis as unknown as DomGlobal).Reveal.getIndices())).toMatchObject({ h: 1, f: 0 });
      expect(await page.locator('section.present').getAttribute('data-id')).toBe('s2');

      // The notes plugin opens `about:blank` + `document.write` (SPIKE-04 §6): catch the page event.
      const popup = context.waitForEvent('page', { timeout });
      await page.keyboard.press('s');
      const notes = await popup;
      await notes.waitForLoadState();
      await notes.waitForFunction(() => (globalThis as unknown as DomGlobal).document.body.innerText.includes('Заметка'), undefined, {
        timeout,
      });
      const text = await notes.evaluate(() => (globalThis as unknown as DomGlobal).document.body.innerText);
      // The speaker view shows the note of the current slide (markdown is passed through as text).
      expect(text).toContain('NOTES');
      expect(text).toContain('Заметка **второго** слайда');

      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((url) => url.startsWith('file://'))).toBe(true);
      await context.close();
    },
    timeout,
  );
});
