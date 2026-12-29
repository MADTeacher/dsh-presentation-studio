/**
 * T2.6 M1 end-to-end — real Chromium against the REAL export of the
 * `binary-search` fixture served through the REAL route handlers + DSH match():
 *
 * 1. Exported HTML is delivered with the minimal document CSP
 *    (`connect-src/frame-src/object-src/base-uri/form-action 'none'`, no
 *    `frame-ancestors`). Under that CSP the self-contained export still works:
 *    reveal.js initialises, Inter and KaTeX fonts load, the pre-rendered Mermaid
 *    SVG and KaTeX markup are visible, the exported SVG image renders through
 *    `<img>`, and no CSP violation fires during normal use.
 * 2. The CSP is really enforced: a same-origin `fetch('/exfil')` from the export
 *    page is blocked by `connect-src 'none'` (the test server sees no request)
 *    and produces a `securitypolicyviolation`.
 * 3. `.svg` from deck assets / export assets carries
 *    `default-src 'none'; style-src 'unsafe-inline'; sandbox`: it still renders
 *    in `<img>` (canvas/export preview), its inline `<script>` never runs when
 *    navigated to directly, while scripts of a plain HTML test page do run.
 *
 * Runs in Chromium (Playwright), temp copies only; `fixtures/**` untouched.
 */
/// <reference lib="dom" />
import { createServer, type Server } from 'node:http';
import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  EXPORT_HTML_CSP,
  SVG_CSP,
  DeckService,
  registerRoutes,
} from '@madteacher/dsh-presentation-studio/host';
import type { WebRouteDefinition } from '@madteacher/dsh-presentation-studio/host';

import { REPO_ROOT, makeTempRoot } from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const EVIL_SVG = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10">',
  '<script>window.__prsSvgPwned = true;</script>',
  '<rect width="10" height="10" fill="#16a34a"/>',
  '</svg>',
].join('');

const TEST_PAGE = [
  '<!doctype html><html><head><meta charset="utf-8"><title>svg img probe</title></head><body>',
  '<img id="deck-evil" src="/presentation-studio/decks/binary-search/assets/evil.svg">',
  '<img id="export-evil" src="/presentation-studio/export/binary-search/binary-search/assets/evil.svg">',
  '<img id="invariant" src="/presentation-studio/export/binary-search/binary-search/assets/img/invariant.svg">',
  '<script>window.__prsPageScriptRan = true;</script>',
  '</body></html>',
].join('\n');

/** Same semantics as DSH `match()`: exact first, then longest prefix (`p` or `p/<anything>`). */
function dshMatch(routes: readonly WebRouteDefinition[], pathname: string): WebRouteDefinition | undefined {
  const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname);
  if (exact !== undefined) return exact;
  let best: WebRouteDefinition | undefined;
  for (const route of routes) {
    if (route.kind !== 'prefix') continue;
    const prefix = route.path;
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue;
    if (best === undefined || prefix.length > best.path.length) best = route;
  }
  return best;
}

let tempRoot = '';
let service: DeckService;
let server: Server = createServer();
let browser: Browser;
let baseUrl = '';
let htmlUrl = '';
let exportDir = '';
let deckDir = '';
const routes: WebRouteDefinition[] = [];
let exfilHits = 0;

beforeAll(async () => {
  tempRoot = makeTempRoot('prs-t26-export-e2e-');
  deckDir = join(tempRoot, 'binary-search');
  // The real fixture deck has Mermaid (diagram slide), KaTeX (formula slides)
  // and an SVG image (`assets/invariant.svg`) — everything M1 must not break.
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'real', 'binary-search'), deckDir, { recursive: true });
  writeFileSync(join(deckDir, 'assets', 'evil.svg'), EVIL_SVG);

  service = new DeckService({ decksRoot: tempRoot });
  const exported = await service.exportRun({ deckId: 'binary-search', targets: ['html'] });
  if (!exported.ok) throw new Error(`exportRun failed: ${exported.error.code}: ${exported.error.message}`);
  htmlUrl = exported.htmlUrl ?? '';
  expect(htmlUrl).toBe('/presentation-studio/export/binary-search/binary-search/binary-search.html');
  expect(exported.htmlPath).toBeDefined();
  exportDir = exported.htmlPath === undefined ? '' : join(exported.htmlPath, '..');
  // Extra malicious SVG inside the export assets (served by the export route).
  writeFileSync(join(exportDir, 'assets', 'evil.svg'), EVIL_SVG);
  expect(readFileSync(join(exportDir, 'binary-search.html'), 'utf8')).toContain('mermaid');

  const fakeCtx = {
    get(name: string): unknown {
      if (name !== 'webServer') return undefined;
      return {
        register(definition: WebRouteDefinition): () => void {
          routes.push(definition);
          return () => undefined;
        },
      };
    },
    effect(callback: () => unknown): unknown {
      return callback();
    },
  };
  registerRoutes(fakeCtx, service);
  // T5.2: state + ui + fonts + decks/assets + thumbs + export + history thumbnails.
  expect(routes).toHaveLength(7);

  server = createServer((req, res) => {
    const raw = req.url ?? '/';
    const pathname = new URL(raw, 'http://127.0.0.1').pathname;
    if (pathname === '/__test__/img.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(TEST_PAGE);
      return;
    }
    if (pathname === '/exfil') {
      exfilHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"secret":"exfiltrated"}');
      return;
    }
    const definition = dshMatch(routes, pathname);
    if (definition === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('NO ROUTE');
      return;
    }
    // The live DSH layer authenticates `auth:'required'` before the handler; the
    // test server invokes the handler directly (M1 headers are route-level).
    const outcome = definition.handler(req, res);
    if (outcome !== undefined) {
      void Promise.resolve(outcome).catch((error: unknown) => {
        res.statusCode = 500;
        res.end(String(error));
      });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('test server has no TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (service !== undefined) await service.close();
  if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
});

/** Opens a page that records CSP violations and returns it with its console errors. */
async function openExportPage(): Promise<{ page: Page; errors: string[]; close: () => Promise<void> }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push('pageerror: ' + error.message));
  await page.addInitScript(() => {
    const w = window as unknown as { __prsCspViolations: { directive: string; blocked: string }[] };
    w.__prsCspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      w.__prsCspViolations.push({ directive: event.violatedDirective, blocked: event.blockedURI });
    });
  });
  const close = async (): Promise<void> => {
    await context.close();
  };
  return { page, errors, close };
}

describe('exported HTML under CSP in Chromium (T2.6 M1 e2e)', () => {
  it('serves the export with the minimal CSP header (no frame-ancestors, no default-src)', async () => {
    const { page, close } = await openExportPage();
    try {
      const response = await page.goto(baseUrl + htmlUrl, { waitUntil: 'load' });
      expect(response, 'navigation response').not.toBeNull();
      expect(response?.status()).toBe(200);
      const headers = response?.headers() ?? {};
      expect(headers['content-security-policy']).toBe(EXPORT_HTML_CSP);
      expect(headers['content-type']).toBe('text/html; charset=utf-8');
      expect(headers['x-content-type-options']).toBe('nosniff');
      expect(headers['content-security-policy']).not.toContain('frame-ancestors');
      expect(headers['content-security-policy']).not.toContain('default-src');
      expect(EXPORT_HTML_CSP).toBe("connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    } finally {
      await close();
    }
  });

  it('reveal.js initialises, Inter + KaTeX fonts load, Mermaid SVG and KaTeX render, the SVG image decodes — with no CSP violations', async () => {
    const { page, errors, close } = await openExportPage();
    try {
      const response = await page.goto(baseUrl + htmlUrl, { waitUntil: 'load' });
      expect(response?.status()).toBe(200);
      expect(response?.headers()['content-security-policy']).toBe(EXPORT_HTML_CSP);

      // Reveal initialises from the external runtime.js (scripts are not restricted by the CSP).
      await page.waitForFunction(
        () => {
          const w = window as unknown as { Reveal?: { isReady?: () => boolean; getTotalSlides?: () => number } };
          const reveal = w.Reveal;
          return !!reveal && typeof reveal.isReady === 'function' && reveal.isReady() && !!document.querySelector('.reveal.ready');
        },
        undefined,
        { timeout: 30_000 },
      );
      const revealInfo = await page.evaluate(() => {
        const w = window as unknown as { Reveal: { getTotalSlides: () => number; isReady: () => boolean; getIndices: () => { h: number; v: number } } };
        return {
          ready: w.Reveal.isReady(),
          total: w.Reveal.getTotalSlides(),
          indices: w.Reveal.getIndices(),
          sections: document.querySelectorAll('.slides > section').length,
          runtimeLoaded: !!document.querySelector('script[src="assets/runtime.js"]'),
          revealScriptLoaded: !!document.querySelector('script[src="assets/reveal/reveal.js"]'),
        };
      });
      expect(revealInfo.ready).toBe(true);
      expect(revealInfo.total).toBe(19);
      expect(revealInfo.sections).toBe(19);
      expect(revealInfo.runtimeLoaded).toBe(true);
      expect(revealInfo.revealScriptLoaded).toBe(true);

      // Theme CSS (Inter) really applied: computed font-family on the slide title uses Inter / the theme stack.
      const fontState = await page.evaluate(async () => {
        await document.fonts.ready;
        const fonts = Array.from(document.fonts).map((face) => ({ family: face.family, status: face.status, weight: face.weight }));
        const title = document.querySelector('.prs-slide h1, .prs-slide h2, .prs-slide .title');
        return {
          faces: fonts.length,
          loadedFamilies: fonts.filter((face) => face.status === 'loaded').map((face) => face.family),
          interLoaded: fonts.some((face) => /inter/i.test(face.family) && face.status === 'loaded'),
          katexCssPresent: Array.from(document.styleSheets).some((sheet) => (sheet.href ?? '').includes('theme.css')),
          titleFont: title ? getComputedStyle(title).fontFamily : '',
        };
      });
      expect(fontState.faces).toBeGreaterThan(20);
      expect(fontState.interLoaded, JSON.stringify(fontState.loadedFamilies)).toBe(true);
      expect(fontState.katexCssPresent).toBe(true);

      // Mermaid: the pre-rendered SVG diagram exists, has real geometry and is visible on its slide.
      const mermaidState = await page.evaluate(async () => {
        const w = window as unknown as { Reveal: { slide: (index: number) => unknown } };
        const sections = Array.from(document.querySelectorAll('.slides > section'));
        const svg = document.querySelector('svg.mermaid');
        const index = sections.findIndex((section) => section.querySelector('svg.mermaid') !== null);
        if (index >= 0) w.Reveal.slide(index);
        await new Promise((resolve) => setTimeout(resolve, 350));
        const rect = svg ? svg.getBoundingClientRect() : null;
        return {
          exists: svg !== null,
          tag: svg?.tagName.toLowerCase() ?? '',
          index,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          viewBox: svg?.getAttribute('viewBox') ?? '',
          nodes: svg?.querySelectorAll('g.node, path, rect').length ?? 0,
        };
      });
      expect(mermaidState.exists).toBe(true);
      expect(mermaidState.tag).toBe('svg');
      expect(mermaidState.index).toBeGreaterThanOrEqual(0);
      expect(mermaidState.width).toBeGreaterThan(100);
      expect(mermaidState.height).toBeGreaterThan(50);
      expect(mermaidState.viewBox).not.toBe('');
      expect(mermaidState.nodes).toBeGreaterThan(5);

      // KaTeX: formula markup exists, is visible on its slide and its fonts load.
      const katexState = await page.evaluate(async () => {
        const w = window as unknown as { Reveal: { slide: (index: number) => unknown } };
        const sections = Array.from(document.querySelectorAll('.slides > section'));
        const el = document.querySelector('.katex');
        const index = sections.findIndex((section) => section.querySelector('.katex') !== null);
        if (index >= 0) w.Reveal.slide(index);
        await document.fonts.ready;
        await new Promise((resolve) => setTimeout(resolve, 350));
        await document.fonts.ready;
        const fonts = Array.from(document.fonts).map((face) => ({ family: face.family, status: face.status }));
        const rect = el ? el.getBoundingClientRect() : null;
        return {
          exists: el !== null,
          index,
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          html: el?.querySelector('.katex-html') !== null,
          katexFonts: fonts.filter((face) => /katex/i.test(face.family)),
          katexLoaded: fonts.some((face) => /katex/i.test(face.family) && face.status === 'loaded'),
          check: document.fonts.check('1em KaTeX_Main'),
        };
      });
      expect(katexState.exists).toBe(true);
      expect(katexState.index).toBeGreaterThanOrEqual(0);
      expect(katexState.width).toBeGreaterThan(10);
      expect(katexState.height).toBeGreaterThan(10);
      expect(katexState.html).toBe(true);
      expect(katexState.katexFonts.length).toBeGreaterThan(0);
      expect(katexState.katexLoaded, JSON.stringify(katexState.katexFonts.slice(0, 8))).toBe(true);

      // The exported SVG image (`assets/img/invariant.svg`) decodes through <img> under the HTML CSP + SVG CSP.
      const imageState = await page.evaluate(async () => {
        const w = window as unknown as { Reveal: { slide: (index: number) => unknown } };
        const sections = Array.from(document.querySelectorAll('.slides > section'));
        const img = document.querySelector('img[src*="invariant.svg"]') as HTMLImageElement | null;
        const index = sections.findIndex((section) => section.querySelector('img[src*="invariant.svg"]') !== null);
        if (index >= 0) w.Reveal.slide(index);
        if (img !== null && !img.complete) {
          await new Promise<void>((resolve) => {
            img.addEventListener('load', () => resolve(), { once: true });
            img.addEventListener('error', () => resolve(), { once: true });
            setTimeout(resolve, 4000);
          });
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
        return {
          exists: img !== null,
          index,
          complete: img?.complete ?? false,
          naturalWidth: img?.naturalWidth ?? 0,
          naturalHeight: img?.naturalHeight ?? 0,
          currentSrc: img?.currentSrc ?? '',
        };
      });
      expect(imageState.exists).toBe(true);
      expect(imageState.currentSrc).toContain('/presentation-studio/export/binary-search/binary-search/assets/img/invariant.svg');
      expect(imageState.complete).toBe(true);
      expect(imageState.naturalWidth).toBe(720);
      expect(imageState.naturalHeight).toBe(330);

      // No CSP violation fired during normal export use (reveal, fonts, KaTeX, Mermaid, images).
      await page.waitForTimeout(400);
      const violations = await page.evaluate(() => (window as unknown as { __prsCspViolations: unknown[] }).__prsCspViolations);
      expect(violations).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it('CSP is enforced: a same-origin fetch(/exfil) from the export is blocked by connect-src \'none\' (server never hit)', async () => {
    const { page, close } = await openExportPage();
    try {
      const response = await page.goto(baseUrl + htmlUrl, { waitUntil: 'load' });
      expect(response?.status()).toBe(200);
      await page.waitForFunction(
        () => {
          const w = window as unknown as { Reveal?: { isReady?: () => boolean } };
          return !!w.Reveal && typeof w.Reveal.isReady === 'function' && w.Reveal.isReady();
        },
        undefined,
        { timeout: 30_000 },
      );
      const before = exfilHits;
      const probe = await page.evaluate(async () => {
        try {
          const res = await fetch('/exfil', { cache: 'no-store' });
          return { outcome: 'allowed', status: res.status, text: await res.text() };
        } catch (error) {
          return { outcome: 'blocked', status: 0, text: String(error) };
        }
      });
      expect(probe.outcome).toBe('blocked');
      expect(exfilHits).toBe(before); // the request never reached the server
      await page.waitForTimeout(250);
      const violations = await page.evaluate(
        () => (window as unknown as { __prsCspViolations: { directive: string; blocked: string }[] }).__prsCspViolations,
      );
      expect(violations.some((item) => item.directive === 'connect-src')).toBe(true);
    } finally {
      await close();
    }
  });
});

describe('SVG assets under `default-src \'none\'; style-src \'unsafe-inline\'; sandbox` in Chromium (T2.6 M1 e2e)', () => {
  it('renders in <img> for both deck assets and export assets, but its inline script never runs', async () => {
    const { page, errors, close } = await openExportPage();
    try {
      const response = await page.goto(baseUrl + '/__test__/img.html', { waitUntil: 'load' });
      expect(response?.status()).toBe(200);
      await page.waitForFunction(() => Array.from(document.images).every((img) => img.complete), undefined, { timeout: 15_000 });
      await page.waitForTimeout(300);
      const state = await page.evaluate(() => {
        const img = (id: string) => document.getElementById(id) as HTMLImageElement | null;
        const read = (id: string) => {
          const el = img(id);
          return { exists: el !== null, complete: el?.complete ?? false, naturalWidth: el?.naturalWidth ?? 0, naturalHeight: el?.naturalHeight ?? 0 };
        };
        return {
          deckEvil: read('deck-evil'),
          exportEvil: read('export-evil'),
          invariant: read('invariant'),
          pageScriptRan: (window as unknown as { __prsPageScriptRan?: boolean }).__prsPageScriptRan === true,
          svgPwned: (window as unknown as { __prsSvgPwned?: boolean }).__prsSvgPwned,
        };
      });
      // The plain HTML test page script runs (JS is enabled) …
      expect(state.pageScriptRan).toBe(true);
      // … while the SVG's inline <script> did not run, neither inside <img> nor anywhere else.
      expect(state.svgPwned).toBeUndefined();
      // The malicious SVG still decodes as an image (CSP does not break <img src=svg> previews).
      expect(state.deckEvil).toEqual({ exists: true, complete: true, naturalWidth: 10, naturalHeight: 10 });
      expect(state.exportEvil).toEqual({ exists: true, complete: true, naturalWidth: 10, naturalHeight: 10 });
      // The real fixture SVG (720×330, inline styles + text) renders too.
      expect(state.invariant).toEqual({ exists: true, complete: true, naturalWidth: 720, naturalHeight: 330 });
      expect(errors).toEqual([]);
    } finally {
      await close();
    }
  });

  it('direct navigation to deck/export .svg gets the sandbox CSP header and does not execute its script', async () => {
    for (const path of [
      '/presentation-studio/decks/binary-search/assets/evil.svg',
      '/presentation-studio/export/binary-search/binary-search/assets/evil.svg',
    ]) {
      const { page, close } = await openExportPage();
      try {
        const response = await page.goto(baseUrl + path, { waitUntil: 'load' });
        expect(response?.status(), path).toBe(200);
        expect(response?.headers()['content-type'], path).toBe('image/svg+xml');
        expect(response?.headers()['content-security-policy'], path).toBe(SVG_CSP);
        expect(response?.headers()['x-content-type-options'], path).toBe('nosniff');
        await page.waitForTimeout(300);
        // The SVG script would set this flag; the sandbox/default-src 'none' blocks it.
        const pwned = await page.evaluate(() => (window as unknown as { __prsSvgPwned?: boolean }).__prsSvgPwned);
        expect(pwned, path).toBeUndefined();
      } finally {
        await close();
      }
    }
  });
});
