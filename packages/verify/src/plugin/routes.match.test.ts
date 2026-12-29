/**
 * T2.6 route seam tests — the five HTTP routes of the host plugin are actually
 * REGISTERED, MATCHED with DSH's semantics and EXECUTED (fake req/res).
 *
 * Gate-2 review found the T2.1–T2.5 tests never ran a route: `fakeHostCtx`
 * returns `get('webServer') → null`, so the trailing-slash prefix bug (B1: DSH
 * requires "Absolute pathname, no trailing slash" and matches
 * `pathname === prefix || pathname.startsWith(prefix + '/')`) and the static
 * security holes (M1: active MIME from `assets/`, M2: junction base) stayed
 * invisible. This file:
 *
 * 1. registers the routes on a fake `webServer` that collects definitions;
 * 2. runs a verbatim copy of DSH's `match()` (`@deepseek-ai/dsh-host-webserver`
 *    `src/index.ts`: exact table first, then longest-prefix-wins over the
 *    prefixes) against the REAL client/export URLs;
 * 3. invokes `handler(req, res)` with fake `IncomingMessage`/`ServerResponse`
 *    for GET/HEAD/405, traversal, junction bases, MIME/CSP and the 64 MiB cap.
 *
 * Fixtures are copied to a temp root; every file is written there only.
 */
import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ASSET_CONTENT_TYPES,
  DECKS_PREFIX,
  DECKS_ROUTE,
  EXPORTS_PREFIX,
  EXPORTS_ROUTE,
  EXPORT_HTML_CSP,
  FONTS_PREFIX,
  FONTS_ROUTE,
  HISTORY_PREFIX,
  HISTORY_ROUTE,
  MAX_SERVED_FILE_BYTES,
  MAX_UI_BODY_BYTES,
  STATE_PATH,
  SVG_CSP,
  THUMBS_PREFIX,
  THUMBS_ROUTE,
  UI_COMMAND_PATH,
  collectFontFileMap,
  DeckService,
  readSlideForEdit,
  registerRoutes,
} from '@madteacher/dsh-presentation-studio/host';
import type { WebRouteDefinition } from '@madteacher/dsh-presentation-studio/host';

import { REPO_ROOT, makeTempRoot } from './helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>window.__prsSvgPwned = true;</script><rect width="10" height="10" fill="#16a34a"/></svg>',
  'utf8',
);
const EXPORT_HTML = '<!doctype html><html><head><title>basic</title></head><body><script src="assets/runtime.js"></script></body></html>';
const EXPORT_JS = 'window.__prsExportRuntime = true;';

/** `fake webServer.register` collector: every definition is recorded in order. */
function collectRoutes(
  service: DeckService,
  agents?: { get(id: string): unknown },
): {
  routes: WebRouteDefinition[];
  disposers: (() => void)[];
  effectLabels: string[];
} {
  const routes: WebRouteDefinition[] = [];
  const disposers: (() => void)[] = [];
  const effectLabels: string[] = [];
  const ctx = {
    get(name: string): unknown {
      if (name === 'agents') return agents;
      if (name !== 'webServer') return undefined;
      return {
        register(definition: WebRouteDefinition): () => void {
          routes.push(definition);
          return () => {
            const index = routes.indexOf(definition);
            if (index !== -1) routes.splice(index, 1);
          };
        },
      };
    },
    effect(callback: () => unknown, label?: string): unknown {
      effectLabels.push(label ?? '');
      const disposer = callback();
      if (typeof disposer === 'function') disposers.push(disposer as () => void);
      return disposer;
    },
  };
  registerRoutes(ctx, service);
  return { routes, disposers, effectLabels };
}

/**
 * Verbatim semantics of the installed DSH 0.3.0-rc.4 private `match()` in
 * `@deepseek-ai/dsh-host-webserver/src/index.ts`:
 *   const exact = this.exact.get(pathname); if (exact !== undefined) return exact;
 *   for (const [prefix, route] of this.prefixes) {
 *     if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) continue;
 *     if (best === undefined || prefix.length > best.path.length) best = route;
 *   }
 * Here the two tables are derived from the collected definitions (`kind`).
 */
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

interface FakeResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
}

/** Invokes one handler with minimal fake `IncomingMessage`/`ServerResponse`. */
function callHandler(definition: WebRouteDefinition, method: string, url: string, reqHeaders: Record<string, string> = {}): FakeResult {
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 0,
    writableEnded: false,
    setHeader(name: string, value: unknown): void {
      headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: unknown): void {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.writableEnded = true;
    },
  };
  const req = { method, url, headers: reqHeaders };
  const outcome = definition.handler(req as never, res as never);
  if (outcome !== undefined && typeof (outcome as Promise<void>).then === 'function') throw new Error('route handler unexpectedly returned a promise');
  const body = Buffer.concat(chunks);
  return { status: res.statusCode, headers, body, text: body.toString('utf8') };
}

/** Async variant for the POST UI route: feeds a real Readable body and awaits the handler. */
async function callHandlerAsync(
  definition: WebRouteDefinition,
  method: string,
  url: string,
  reqHeaders: Record<string, string> = {},
  body = '',
): Promise<FakeResult> {
  const headers: Record<string, string> = {};
  const chunks: Buffer[] = [];
  const res = {
    statusCode: 0,
    writableEnded: false,
    setHeader(name: string, value: unknown): void {
      headers[name.toLowerCase()] = String(value);
    },
    end(chunk?: unknown): void {
      if (chunk !== undefined && chunk !== null) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      this.writableEnded = true;
    },
  };
  const source = Readable.from(body === '' ? [] : [Buffer.from(body, 'utf8')]);
  const req = Object.assign(source, { method, url, headers: reqHeaders });
  await definition.handler(req as never, res as never);
  const responseBody = Buffer.concat(chunks);
  return { status: res.statusCode, headers, body: responseBody, text: responseBody.toString('utf8') };
}

let tempRoot = '';
let outsideDir = '';
let service: DeckService;
let routes: WebRouteDefinition[] = [];
let disposers: (() => void)[] = [];
let effectLabels: string[] = [];
let fontName = '';

beforeAll(() => {
  tempRoot = makeTempRoot('prs-t26-routes-');
  outsideDir = makeTempRoot('prs-t26-outside-');
  writeFileSync(join(outsideDir, 'secret.txt'), 'TOP SECRET OUTSIDE');
  writeFileSync(join(outsideDir, '01.png'), PNG_BYTES);
  writeFileSync(join(outsideDir, 'secret.html'), '<!doctype html><p>outside html</p>');

  // --- basic: a real fixture deck plus test assets/thumbs/exports -----------
  const basic = join(tempRoot, 'basic');
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'basic'), basic, { recursive: true });
  const assets = join(basic, 'assets');
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(assets, 'pic.png'), PNG_BYTES);
  writeFileSync(join(assets, 'pic.jpg'), JPEG_BYTES);
  writeFileSync(join(assets, 'pic.jpeg'), JPEG_BYTES);
  writeFileSync(join(assets, 'pic.gif'), Buffer.from('GIF89a'));
  writeFileSync(join(assets, 'pic.webp'), Buffer.from('RIFF....WEBP'));
  writeFileSync(join(assets, 'pic.ico'), Buffer.from([0, 0, 1, 0]));
  writeFileSync(join(assets, 'font.woff2'), Buffer.from('wOF2'));
  writeFileSync(join(assets, 'font.woff'), Buffer.from('wOFF'));
  writeFileSync(join(assets, 'font.ttf'), Buffer.from([0, 1, 0, 0]));
  writeFileSync(join(assets, 'font.otf'), Buffer.from('OTTO'));
  writeFileSync(join(assets, 'evil.svg'), SVG_BYTES);
  writeFileSync(join(assets, 'pic.svg'), SVG_BYTES);
  // Active / unknown types that must never be served from deck assets.
  for (const name of [
    'evil.html',
    'evil.htm',
    'evil.js',
    'evil.mjs',
    'evil.css',
    'evil.json',
    'evil.map',
    'evil.txt',
    'evil.pdf',
    'evil.bin',
    'evil.xml',
    'evil.xhtml',
  ]) {
    writeFileSync(join(assets, name), `ACTIVE ${name} <script>alert(1)</script>`);
  }
  writeFileSync(join(basic, 'secret-root.txt'), 'deck-root secret (not under assets/)');
  // Junction INSIDE assets → outside: resolveSafeFile already rejects this.
  symlinkSync(outsideDir, join(assets, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  // Oversized files (sparse): must be refused by stat before readFileSync.
  writeFileSync(join(assets, 'huge.png'), '');
  truncateSync(join(assets, 'huge.png'), MAX_SERVED_FILE_BYTES + 1);

  mkdirSync(join(basic, 'thumbnails'), { recursive: true });
  writeFileSync(join(basic, 'thumbnails', '01.png'), PNG_BYTES);
  const exportRoot = join(basic, 'export');
  mkdirSync(join(exportRoot, 'basic', 'assets'), { recursive: true });
  // export/<slug>/<slug>.html + export/<slug>/assets/… (core `exportDeck` layout):
  // URL `/presentation-studio/export/basic/basic/basic.html` = prefix + deckId + rel `basic/basic.html`,
  // i.e. file `<deck>/export/basic/basic.html`; assets live under `<deck>/export/basic/assets/`.
  writeFileSync(join(exportRoot, 'basic', 'basic.html'), EXPORT_HTML);
  writeFileSync(join(exportRoot, 'basic', 'other.htm'), EXPORT_HTML);
  writeFileSync(join(exportRoot, 'basic', 'huge.html'), '');
  truncateSync(join(exportRoot, 'basic', 'huge.html'), MAX_SERVED_FILE_BYTES + 1);
  writeFileSync(join(exportRoot, 'basic', 'assets', 'runtime.js'), EXPORT_JS);
  writeFileSync(join(exportRoot, 'basic', 'assets', 'theme.css'), 'body { color: #000; }');
  writeFileSync(join(exportRoot, 'basic', 'assets', 'pic.png'), PNG_BYTES);
  writeFileSync(join(exportRoot, 'basic', 'assets', 'icon.svg'), SVG_BYTES);
  writeFileSync(join(exportRoot, 'basic', 'basic.pdf'), '%PDF-1.4\n');

  // --- junction BASES: assets/, export/, thumbnails/ point outside the deck --
  const linkedAssets = join(tempRoot, 'linked-assets');
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'basic'), linkedAssets, { recursive: true });
  rmSync(join(linkedAssets, 'assets'), { recursive: true, force: true });
  symlinkSync(outsideDir, join(linkedAssets, 'assets'), process.platform === 'win32' ? 'junction' : 'dir');

  const linkedExport = join(tempRoot, 'linked-export');
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'basic'), linkedExport, { recursive: true });
  rmSync(join(linkedExport, 'export'), { recursive: true, force: true });
  symlinkSync(outsideDir, join(linkedExport, 'export'), process.platform === 'win32' ? 'junction' : 'dir');

  const linkedThumbs = join(tempRoot, 'linked-thumbs');
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'basic'), linkedThumbs, { recursive: true });
  rmSync(join(linkedThumbs, 'thumbnails'), { recursive: true, force: true });
  symlinkSync(outsideDir, join(linkedThumbs, 'thumbnails'), process.platform === 'win32' ? 'junction' : 'dir');

  // `assets` as a regular file (not a directory) → no base → 404.
  const fileBase = join(tempRoot, 'file-base');
  cpSync(join(REPO_ROOT, 'fixtures', 'decks', 'basic'), fileBase, { recursive: true });
  rmSync(join(fileBase, 'assets'), { recursive: true, force: true });
  writeFileSync(join(fileBase, 'assets'), 'not a directory');

  service = new DeckService({ decksRoot: tempRoot });
  const collected = collectRoutes(service);
  routes = collected.routes;
  disposers = collected.disposers;
  effectLabels = collected.effectLabels;

  const fonts = [...collectFontFileMap().keys()].filter((name) => name.endsWith('.woff2'));
  fontName = fonts[0] ?? '';
});

afterAll(async () => {
  if (service !== undefined) await service.close();
  if (tempRoot !== '') rmSync(tempRoot, { recursive: true, force: true });
  if (outsideDir !== '') rmSync(outsideDir, { recursive: true, force: true });
});

/** Runs one request the way DSH does: match on the parsed pathname, invoke handler with raw req.url. */
function dispatch(method: string, rawUrl: string, table: readonly WebRouteDefinition[] = routes, reqHeaders: Record<string, string> = {}): FakeResult {
  const pathname = new URL(rawUrl, 'http://dsh.local').pathname;
  const definition = dshMatch(table, pathname);
  if (definition === undefined) return { status: 404, headers: {}, body: Buffer.alloc(0), text: 'NO ROUTE' };
  return callHandler(definition, method, rawUrl, reqHeaders);
}

async function dispatchAsync(
  method: string,
  rawUrl: string,
  body: Record<string, unknown> | string = '',
  table: readonly WebRouteDefinition[] = routes,
  reqHeaders: Record<string, string> = {},
): Promise<FakeResult> {
  const pathname = new URL(rawUrl, 'http://dsh.local').pathname;
  const definition = dshMatch(table, pathname);
  if (definition === undefined) return { status: 404, headers: {}, body: Buffer.alloc(0), text: 'NO ROUTE' };
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return callHandlerAsync(definition, method, rawUrl, { 'content-type': 'application/json', ...reqHeaders }, text);
}

/* -------------------------------------------------------------------------- */
/* 1. Registration + DSH match() semantics (B1)                                */
/* -------------------------------------------------------------------------- */

describe('registered routes and DSH match() semantics (T2.6 B1)', () => {
  it('registers state/ui exact + five prefixes WITHOUT a trailing slash, all auth:required, through ctx.effect', () => {
    expect(routes.map((route) => [route.kind, route.path, route.auth])).toEqual([
      ['exact', STATE_PATH, 'required'],
      ['exact', UI_COMMAND_PATH, 'required'],
      ['prefix', FONTS_ROUTE, 'required'],
      ['prefix', DECKS_ROUTE, 'required'],
      ['prefix', THUMBS_ROUTE, 'required'],
      ['prefix', EXPORTS_ROUTE, 'required'],
      // T5.2: the sixth route — commit thumbnails of the History tab.
      ['prefix', HISTORY_ROUTE, 'required'],
    ]);
    expect(FONTS_ROUTE).toBe('/presentation-studio/fonts');
    expect(UI_COMMAND_PATH).toBe('/presentation-studio/ui');
    expect(DECKS_ROUTE).toBe('/presentation-studio/decks');
    expect(THUMBS_ROUTE).toBe('/presentation-studio/thumbs');
    expect(EXPORTS_ROUTE).toBe('/presentation-studio/export');
    expect(HISTORY_ROUTE).toBe('/presentation-studio/history');
    // DSH `WebRoute.path`: "Absolute pathname, no trailing slash".
    for (const route of routes) {
      expect(route.path.startsWith('/'), route.path).toBe(true);
      expect(route.path.endsWith('/'), route.path).toBe(false);
      expect(typeof route.handler).toBe('function');
      expect(route.path).not.toContain('//');
    }
    // Handler-side prefixes keep the slash and are NOT registration paths.
    expect([FONTS_PREFIX, DECKS_PREFIX, THUMBS_PREFIX, EXPORTS_PREFIX, HISTORY_PREFIX]).toEqual([
      '/presentation-studio/fonts/',
      '/presentation-studio/decks/',
      '/presentation-studio/thumbs/',
      '/presentation-studio/export/',
      '/presentation-studio/history/',
    ]);
    for (const route of routes.filter((item) => item.kind === 'prefix')) {
      expect([FONTS_PREFIX, DECKS_PREFIX, THUMBS_PREFIX, EXPORTS_PREFIX, HISTORY_PREFIX]).not.toContain(route.path);
    }
    // One effect per route, labelled with the registered path, and disposal removes it.
    expect(effectLabels).toEqual(routes.map((route) => 'prs: route ' + route.path));
    expect(disposers).toHaveLength(7);
    const second = collectRoutes(service);
    expect(second.routes).toHaveLength(7);
    expect(second.disposers).toHaveLength(7);
    for (const dispose of [...second.disposers].reverse()) dispose();
    expect(second.routes).toHaveLength(0);
  });

  it('DSH match() hits all four prefixes for the real client/export URLs; state is exact-only; fontsX does not match', () => {
    const cases: readonly [string, string][] = [
      [STATE_PATH, STATE_PATH],
      ['/presentation-studio/fonts/' + encodeURIComponent(fontName), FONTS_ROUTE],
      ['/presentation-studio/decks/basic/assets/pic.png', DECKS_ROUTE],
      ['/presentation-studio/thumbs/basic/01.png', THUMBS_ROUTE],
      ['/presentation-studio/export/basic/basic/basic.html', EXPORTS_ROUTE],
      // Query strings are not part of the pathname DSH matches.
      ['/presentation-studio/thumbs/basic/01.png?v=2026-01-01T00%3A00%3A00.000Z', THUMBS_ROUTE],
    ];
    for (const [url, expectedPath] of cases) {
      const pathname = new URL(url, 'http://dsh.local').pathname;
      expect(dshMatch(routes, pathname)?.path, url).toBe(expectedPath);
      expect(dispatch('GET', url).status, url).not.toBe(404);
    }

    // Exact route: only the exact pathname; `/state/…` falls to the SPA fallback.
    expect(dshMatch(routes, '/presentation-studio/state/')).toBeUndefined();
    expect(dshMatch(routes, '/presentation-studio/state/extra')).toBeUndefined();
    expect(dshMatch(routes, '/presentation-studio/stateX')).toBeUndefined();
    expect(dshMatch(routes, '/presentation-studio/state/ui')).toBeUndefined();
    expect(dshMatch(routes, UI_COMMAND_PATH)?.path).toBe(UI_COMMAND_PATH);
    // `fontsX` must not be caught by the `fonts` prefix.
    expect(dshMatch(routes, '/presentation-studio/fontsX/Inter.woff2')).toBeUndefined();
    expect(dshMatch(routes, '/presentation-studio/fontsX')).toBeUndefined();
    expect(dshMatch(routes, '/presentation-studio/decksX/basic/assets/pic.png')).toBeUndefined();
    expect(dshMatch(routes, '/presentation-studio/thumbsX/basic/01.png')).toBeUndefined();
    expect(dshMatch(routes, '/presentation-studio/exportX/basic/basic/basic.html')).toBeUndefined();
    expect(dshMatch(routes, '/other')).toBeUndefined();
    expect(dispatch('GET', '/presentation-studio/fontsX/Inter.woff2').status).toBe(404);
    expect(dispatch('GET', '/presentation-studio/fontsX/Inter.woff2').text).toBe('NO ROUTE');

    // A prefix also matches the bare prefix pathname (DSH: `pathname === prefix`);
    // our handlers then refuse it because there is no trailing slash + segment → 404.
    expect(dshMatch(routes, FONTS_ROUTE)?.path).toBe(FONTS_ROUTE);
    expect(dshMatch(routes, DECKS_ROUTE)?.path).toBe(DECKS_ROUTE);
    expect(dshMatch(routes, THUMBS_ROUTE)?.path).toBe(THUMBS_ROUTE);
    expect(dshMatch(routes, EXPORTS_ROUTE)?.path).toBe(EXPORTS_ROUTE);
    for (const bare of [FONTS_ROUTE, DECKS_ROUTE, THUMBS_ROUTE, EXPORTS_ROUTE]) {
      const res = dispatch('GET', bare);
      expect(res.status, bare).toBe(404);
      expect(res.text, bare).toBe('Not found');
    }
    // A hypothetical trailing-slash registration could never see the real URL:
    // DSH would require `/presentation-studio/fonts//Inter.woff2`. Regression guard.
    const trailingSlashTable: WebRouteDefinition[] = routes.map((route) =>
      route.kind === 'prefix' ? { ...route, path: route.path + '/' } : route,
    );
    expect(dshMatch(trailingSlashTable, '/presentation-studio/fonts/Inter.woff2')).toBeUndefined();
    expect(dshMatch(trailingSlashTable, '/presentation-studio/fonts//Inter.woff2')?.path).toBe('/presentation-studio/fonts/');
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Handlers: state, real files, methods                                     */
/* -------------------------------------------------------------------------- */

describe('route handlers executed for state/fonts/assets/thumbs/export', () => {
  it('GET/HEAD state: 200 JSON HostStateSnapshot, no-store, nosniff; HEAD has no body; other methods → 405 + Allow', () => {
    const get = dispatch('GET', STATE_PATH);
    expect(get.status).toBe(200);
    expect(get.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(get.headers['cache-control']).toBe('no-store');
    expect(get.headers['x-content-type-options']).toBe('nosniff');
    const state = JSON.parse(get.text) as Record<string, unknown>;
    for (const key of ['revision', 'currentDeckId', 'currentSlideId', 'selection', 'highlights', 'busy', 'lastOperation']) {
      expect(Object.prototype.hasOwnProperty.call(state, key), `state.${key}`).toBe(true);
    }
    // The snapshot never leaks the decks root or absolute paths.
    expect(state).not.toHaveProperty('decksRoot');
    expect(get.text).not.toContain(tempRoot);
    expect(get.text).not.toContain('C:\\');
    expect(get.text).not.toContain('C:/');

    const head = dispatch('HEAD', STATE_PATH);
    expect(head.status).toBe(200);
    expect(head.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(head.headers['cache-control']).toBe('no-store');
    expect(head.body.length).toBe(0);

    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const res = dispatch(method, STATE_PATH);
      expect(res.status, method).toBe(405);
      expect(res.headers['allow'], method).toBe('GET, HEAD');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.text).toBe('Method Not Allowed');
    }
  });

  it('POST ui: executes UI commands over HTTP with a JSON envelope (no DSH command registry), validates method/body and caps the body', async () => {
    const list = await dispatchAsync('POST', UI_COMMAND_PATH, {
      command: 'prs_decks_list',
      args: {},
      sessionId: 'sess-1',
    });
    expect(list.status).toBe(200);
    expect(list.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(list.headers['cache-control']).toBe('no-store');
    expect(list.headers['x-content-type-options']).toBe('nosniff');
    const listed = JSON.parse(list.text) as { ok: boolean; decks?: Array<{ id: string }> };
    expect(listed.ok).toBe(true);
    expect(listed.decks?.some((deck) => deck.id === 'basic')).toBe(true);

    const preview = await dispatchAsync('POST', UI_COMMAND_PATH, {
      command: 'prs_slide_preview',
      args: { deckId: 'basic', slideId: 'title' },
      sessionId: 'sess-1',
    });
    const previewEnv = JSON.parse(preview.text) as { ok: boolean; html?: string; hash?: string };
    expect(previewEnv.ok, preview.text).toBe(true);
    expect(typeof previewEnv.html).toBe('string');
    expect(previewEnv.hash).toMatch(/^[0-9a-f]{64}$/);

    const unknown = await dispatchAsync('POST', UI_COMMAND_PATH, {
      command: 'prs_not_a_command',
      args: {},
      sessionId: 'sess-1',
    });
    expect(unknown.status).toBe(200);
    expect(JSON.parse(unknown.text)).toMatchObject({ ok: false, error: { code: 'E400' } });

    const malformed = await dispatchAsync('POST', UI_COMMAND_PATH, '{bad');
    expect(malformed.status).toBe(400);
    expect(JSON.parse(malformed.text)).toMatchObject({ ok: false, error: { code: 'E400' } });

    const wrongType = await dispatchAsync('POST', UI_COMMAND_PATH, {
      command: 'prs_decks_list',
      args: {},
    }, routes, { 'content-type': 'text/plain' });
    expect(wrongType.status).toBe(415);
    expect(JSON.parse(wrongType.text)).toMatchObject({ ok: false, error: { code: 'E400' } });

    const extraKey = await dispatchAsync('POST', UI_COMMAND_PATH, {
      command: 'prs_decks_list',
      args: {},
      sessionId: 'sess-1',
      nope: true,
    });
    expect(JSON.parse(extraKey.text)).toMatchObject({ ok: false, error: { code: 'E400' } });

    const badArgs = await dispatchAsync('POST', UI_COMMAND_PATH, {
      command: 'prs_decks_list',
      args: [],
      sessionId: 'sess-1',
    });
    expect(JSON.parse(badArgs.text)).toMatchObject({ ok: false, error: { code: 'E400' } });

    const method = await callHandlerAsync(dshMatch(routes, UI_COMMAND_PATH) as WebRouteDefinition, 'GET', UI_COMMAND_PATH);
    expect(method.status).toBe(405);
    expect(method.headers['allow']).toBe('POST');

    const tooLarge = await dispatchAsync(
      'POST',
      UI_COMMAND_PATH,
      { command: 'prs_decks_list', args: {} },
      routes,
      { 'content-length': String(MAX_UI_BODY_BYTES + 1) },
    );
    expect(tooLarge.status).toBe(413);
    expect(JSON.parse(tooLarge.text)).toMatchObject({ ok: false, error: { code: 'E400' } });

    const noAgent = await dispatchAsync('POST', UI_COMMAND_PATH, {
      command: 'prs_selection_set',
      args: { deckId: 'basic', slideId: 'title', elementIds: ['title'] },
      sessionId: 'missing-session',
    });
    expect(JSON.parse(noAgent.text)).toMatchObject({ ok: false, error: { code: 'E406' } });
  });

  it('POST ui resolves prs_selection_set to the live agent of the session and injects the selection', async () => {
    const injected: unknown[] = [];
    const agents = new Map([
      [
        'sess-ui',
        {
          id: 'sess-ui',
          status: 'idle',
          inject(message: unknown): void {
            injected.push(message);
          },
        },
      ],
    ]);
    const collected = collectRoutes(service, agents);
    const response = await dispatchAsync(
      'POST',
      UI_COMMAND_PATH,
      {
        command: 'prs_selection_set',
        args: { deckId: 'basic', slideId: 'title', elementIds: ['title'] },
        sessionId: 'sess-ui',
      },
      collected.routes,
    );
    expect(response.status).toBe(200);
    const env = JSON.parse(response.text) as { ok: boolean; selection?: unknown; injected?: boolean; wakes?: boolean };
    expect(env.ok, response.text).toBe(true);
    expect(env.injected).toBe(true);
    expect(env.wakes).toBe(false);
    expect(env.selection).toMatchObject({
      sessionId: 'sess-ui',
      deckId: 'basic',
      slideId: 'title',
      elementIds: ['title'],
    });
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ role: 'user', source: { kind: 'presentation-studio' } });
    for (const dispose of collected.disposers) dispose();
  });

  it('GET state with x-prs-deck/x-prs-slide attaches slideDigest (the canonical hash of prs_slide_source_get) from disk without bumping the revision', () => {
    const before = service.getState().revision;
    const own = readSlideForEdit(service, { deckId: 'basic', slideId: 'title' });
    if (!own.ok) throw new Error('fixture slide title must open');

    const get = dispatch('GET', STATE_PATH, routes, { 'x-prs-deck': 'basic', 'x-prs-slide': 'title' });
    expect(get.status).toBe(200);
    const payload = JSON.parse(get.text) as Record<string, unknown>;
    expect(payload['slideDigest']).toEqual({ deckId: 'basic', slideId: 'title', hash: own.hash });
    expect(payload['slideDigest']).toMatchObject({ hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(payload).not.toHaveProperty('decksRoot');
    expect(get.text).not.toContain(tempRoot);
    // The read-only digest is computed on the fly: the state revision is untouched.
    expect(service.getState().revision).toBe(before);

    // A file edit on disk changes the next digest (the editor then reloads or conflicts).
    const titleFile = join(tempRoot, 'basic', 'slides', '01-title.html');
    const original = readFileSync(titleFile, 'utf8');
    try {
      writeFileSync(titleFile, original + '\n<!-- digest probe -->\n', 'utf8');
      const next = dispatch('GET', STATE_PATH, routes, { 'x-prs-deck': 'basic', 'x-prs-slide': 'title' });
      const nextPayload = JSON.parse(next.text) as { slideDigest?: { hash?: string } };
      expect(nextPayload.slideDigest?.hash).toBeDefined();
      expect(nextPayload.slideDigest?.hash).not.toBe(own.hash);
      expect(service.getState().revision).toBe(before);
    } finally {
      writeFileSync(titleFile, original, 'utf8');
    }

    // No ids, only one id, or an unknown slide → the plain snapshot, no digest (still 200).
    expect(JSON.parse(dispatch('GET', STATE_PATH).text)).not.toHaveProperty('slideDigest');
    expect(JSON.parse(dispatch('GET', STATE_PATH, routes, { 'x-prs-deck': 'basic' }).text)).not.toHaveProperty('slideDigest');
    const unknown = dispatch('GET', STATE_PATH, routes, { 'x-prs-deck': 'basic', 'x-prs-slide': 'no-such-slide' });
    expect(unknown.status).toBe(200);
    expect(JSON.parse(unknown.text)).not.toHaveProperty('slideDigest');
    expect(service.getState().revision).toBe(before);
  });

  it('GET/HEAD real files: theme font, png asset, thumbnail, exported HTML/JS/PDF with their MIME + cache headers', () => {
    if (fontName === '') throw new Error('collectFontFileMap() returned no .woff2 font');
    const font = dispatch('GET', '/presentation-studio/fonts/' + encodeURIComponent(fontName));
    expect(font.status).toBe(200);
    expect(font.headers['content-type']).toBe('font/woff2');
    expect(font.headers['x-content-type-options']).toBe('nosniff');
    expect(Number(font.headers['content-length'])).toBe(font.body.length);
    expect(font.body.length).toBeGreaterThan(1000);
    expect(font.headers['cache-control']).toBeUndefined();
    expect(dispatch('GET', '/presentation-studio/fonts/NotAThemeFont.woff2').status).toBe(404);
    expect(dispatch('GET', '/presentation-studio/fonts/').status).toBe(404);

    const png = dispatch('GET', '/presentation-studio/decks/basic/assets/pic.png');
    expect(png.status).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
    expect(png.headers['x-content-type-options']).toBe('nosniff');
    expect(png.headers['cache-control']).toBeUndefined();
    expect(png.headers['content-security-policy']).toBeUndefined();
    expect(png.body.equals(PNG_BYTES)).toBe(true);
    expect(png.headers['content-length']).toBe(String(PNG_BYTES.length));

    const pngHead = dispatch('HEAD', '/presentation-studio/decks/basic/assets/pic.png');
    expect(pngHead.status).toBe(200);
    expect(pngHead.headers['content-type']).toBe('image/png');
    expect(pngHead.headers['content-length']).toBe(String(PNG_BYTES.length));
    expect(pngHead.body.length).toBe(0);

    const thumb = dispatch('GET', '/presentation-studio/thumbs/basic/01.png');
    expect(thumb.status).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/png');
    expect(thumb.headers['cache-control']).toBe('no-store');
    expect(thumb.body.equals(PNG_BYTES)).toBe(true);
    expect(dispatch('GET', '/presentation-studio/thumbs/basic/02.png').status).toBe(404);
    expect(dispatch('GET', '/presentation-studio/thumbs/basic/01.PNG').status).toBe(404);
    expect(dispatch('GET', '/presentation-studio/thumbs/missing/01.png').status).toBe(404);
    const thumbHead = dispatch('HEAD', '/presentation-studio/thumbs/basic/01.png');
    expect(thumbHead.status).toBe(200);
    expect(thumbHead.body.length).toBe(0);
    expect(thumbHead.headers['content-length']).toBe(String(PNG_BYTES.length));

    const html = dispatch('GET', '/presentation-studio/export/basic/basic/basic.html');
    expect(html.status).toBe(200);
    expect(html.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(html.headers['cache-control']).toBe('no-store');
    expect(html.headers['x-content-type-options']).toBe('nosniff');
    expect(html.text).toBe(EXPORT_HTML);
    const htmlHead = dispatch('HEAD', '/presentation-studio/export/basic/basic/basic.html');
    expect(htmlHead.status).toBe(200);
    expect(htmlHead.body.length).toBe(0);
    expect(htmlHead.headers['content-type']).toBe('text/html; charset=utf-8');

    const js = dispatch('GET', '/presentation-studio/export/basic/basic/assets/runtime.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(js.text).toBe(EXPORT_JS);
    const css = dispatch('GET', '/presentation-studio/export/basic/basic/assets/theme.css');
    expect(css.status).toBe(200);
    expect(css.headers['content-type']).toBe('text/css; charset=utf-8');
    const pdf = dispatch('GET', '/presentation-studio/export/basic/basic/basic.pdf');
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const exportedPng = dispatch('GET', '/presentation-studio/export/basic/basic/assets/pic.png');
    expect(exportedPng.status).toBe(200);
    expect(exportedPng.headers['content-type']).toBe('image/png');

    // Unknown deck / missing files → 404.
    expect(dispatch('GET', '/presentation-studio/decks/missing/assets/pic.png').status).toBe(404);
    expect(dispatch('GET', '/presentation-studio/export/missing/basic/basic/basic.html').status).toBe(404);
    expect(dispatch('GET', '/presentation-studio/decks/basic/assets/missing.png').status).toBe(404);
    expect(dispatch('GET', '/presentation-studio/export/basic/basic/missing.html').status).toBe(404);

    // Non-GET/HEAD on every prefix route → 405 + Allow.
    for (const url of [
      '/presentation-studio/fonts/' + encodeURIComponent(fontName),
      '/presentation-studio/decks/basic/assets/pic.png',
      '/presentation-studio/thumbs/basic/01.png',
      '/presentation-studio/export/basic/basic/basic.html',
    ]) {
      for (const method of ['POST', 'PUT', 'DELETE']) {
        const res = dispatch(method, url);
        expect(res.status, method + ' ' + url).toBe(405);
        expect(res.headers['allow']).toBe('GET, HEAD');
      }
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3. M1: active content, MIME, CSP                                            */
/* -------------------------------------------------------------------------- */

describe('static security: assets allowlist, SVG CSP, export HTML CSP (T2.6 M1)', () => {
  it('assets: raster images, fonts and svg are served with safe MIME; html/htm/js/mjs/css/json/txt/pdf/unknown → 404', () => {
    const expected: readonly [string, string][] = [
      ['pic.png', 'image/png'],
      ['pic.jpg', 'image/jpeg'],
      ['pic.jpeg', 'image/jpeg'],
      ['pic.gif', 'image/gif'],
      ['pic.webp', 'image/webp'],
      ['pic.ico', 'image/x-icon'],
      ['font.woff2', 'font/woff2'],
      ['font.woff', 'font/woff'],
      ['font.ttf', 'font/ttf'],
      ['font.otf', 'font/otf'],
    ];
    for (const [name, contentType] of expected) {
      const res = dispatch('GET', '/presentation-studio/decks/basic/assets/' + name);
      expect(res.status, name).toBe(200);
      expect(res.headers['content-type'], name).toBe(contentType);
      expect(res.headers['x-content-type-options'], name).toBe('nosniff');
      expect(res.headers['content-security-policy'], name).toBeUndefined();
    }
    // The asset allowlist itself is explicit and excludes every active type.
    for (const active of ['.html', '.htm', '.js', '.mjs', '.css', '.json', '.map', '.txt', '.pdf']) {
      expect(Object.prototype.hasOwnProperty.call(ASSET_CONTENT_TYPES, active), active).toBe(false);
    }

    for (const name of [
      'evil.html',
      'evil.htm',
      'evil.js',
      'evil.mjs',
      'evil.css',
      'evil.json',
      'evil.map',
      'evil.txt',
      'evil.pdf',
      'evil.bin',
      'evil.xml',
      'evil.xhtml',
    ]) {
      const res = dispatch('GET', '/presentation-studio/decks/basic/assets/' + name);
      expect(res.status, name).toBe(404);
      expect(res.text, name).toBe('Not found');
      expect(res.text, name).not.toContain('ACTIVE');
      expect(res.headers['content-type'], name).toBe('text/plain; charset=utf-8');
      expect(res.headers['x-content-type-options'], name).toBe('nosniff');
    }
    expect(dispatch('HEAD', '/presentation-studio/decks/basic/assets/evil.html').status).toBe(404);
    expect(dispatch('HEAD', '/presentation-studio/decks/basic/assets/evil.html').body.length).toBe(0);
  });

  it('assets/*.svg is served only with `default-src \'none\'; style-src \'unsafe-inline\'; sandbox`', () => {
    expect(SVG_CSP).toBe("default-src 'none'; style-src 'unsafe-inline'; sandbox");
    for (const name of ['evil.svg', 'pic.svg']) {
      const res = dispatch('GET', '/presentation-studio/decks/basic/assets/' + name);
      expect(res.status, name).toBe(200);
      expect(res.headers['content-type'], name).toBe('image/svg+xml');
      expect(res.headers['content-security-policy'], name).toBe(SVG_CSP);
      expect(res.headers['x-content-type-options'], name).toBe('nosniff');
      expect(res.headers['content-disposition'], name).toBeUndefined();
      expect(res.body.equals(SVG_BYTES), name).toBe(true);
    }
    const head = dispatch('HEAD', '/presentation-studio/decks/basic/assets/evil.svg');
    expect(head.status).toBe(200);
    expect(head.headers['content-security-policy']).toBe(SVG_CSP);
    expect(head.body.length).toBe(0);
  });

  it('exported HTML carries the minimal CSP (no frame-ancestors); export JS/CSS are not HTML-CSP; export SVG gets SVG CSP', () => {
    expect(EXPORT_HTML_CSP).toBe("connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'");
    for (const name of ['basic.html', 'other.htm']) {
      const res = dispatch('GET', '/presentation-studio/export/basic/basic/' + name);
      expect(res.status, name).toBe(200);
      expect(res.headers['content-type'], name).toBe('text/html; charset=utf-8');
      expect(res.headers['content-security-policy'], name).toBe(EXPORT_HTML_CSP);
      expect(res.headers['x-content-type-options'], name).toBe('nosniff');
      expect(res.headers['cache-control'], name).toBe('no-store');
    }
    // Minimal: no default-src/script-src/style-src/font-src/img-src restriction
    // (reveal + fonts + inline Mermaid SVG + KaTeX must work) and no frame-ancestors.
    expect(EXPORT_HTML_CSP).not.toContain('default-src');
    expect(EXPORT_HTML_CSP).not.toContain('script-src');
    expect(EXPORT_HTML_CSP).not.toContain('style-src');
    expect(EXPORT_HTML_CSP).not.toContain('font-src');
    expect(EXPORT_HTML_CSP).not.toContain('img-src');
    expect(EXPORT_HTML_CSP).not.toContain('frame-ancestors');
    expect(EXPORT_HTML_CSP).not.toContain('sandbox');
    expect(EXPORT_HTML_CSP).toContain("connect-src 'none'");
    expect(EXPORT_HTML_CSP).toContain("object-src 'none'");
    expect(EXPORT_HTML_CSP).toContain("base-uri 'none'");
    expect(EXPORT_HTML_CSP).toContain("form-action 'none'");

    const js = dispatch('GET', '/presentation-studio/export/basic/basic/assets/runtime.js');
    expect(js.status).toBe(200);
    expect(js.headers['content-security-policy']).toBeUndefined();
    const css = dispatch('GET', '/presentation-studio/export/basic/basic/assets/theme.css');
    expect(css.headers['content-security-policy']).toBeUndefined();
    const svg = dispatch('GET', '/presentation-studio/export/basic/basic/assets/icon.svg');
    expect(svg.status).toBe(200);
    expect(svg.headers['content-type']).toBe('image/svg+xml');
    expect(svg.headers['content-security-policy']).toBe(SVG_CSP);
    const head = dispatch('HEAD', '/presentation-studio/export/basic/basic/basic.html');
    expect(head.status).toBe(200);
    expect(head.headers['content-security-policy']).toBe(EXPORT_HTML_CSP);
    expect(head.body.length).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Traversal + junction bases (M2)                                          */
/* -------------------------------------------------------------------------- */

describe('traversal and junction bases (T2.6 M2)', () => {
  it('all traversal / absolute / wrong-base attempts → 404 and never leak a file', () => {
    const attempts = [
      '/presentation-studio/decks/basic/assets/..%2f..%2fdeck.yaml',
      '/presentation-studio/decks/basic/assets/%2e%2e/%2e%2e/deck.yaml',
      '/presentation-studio/decks/basic/assets/..%5c..%5cdeck.yaml',
      '/presentation-studio/decks/basic/assets/%2e%2e%5cdeck.yaml',
      '/presentation-studio/decks/basic/assets/..%252f..%252fdeck.yaml',
      '/presentation-studio/decks/basic/assets//etc/passwd',
      '/presentation-studio/decks/basic/assets/C:%5cWindows%5cwin.ini',
      '/presentation-studio/decks/basic/assets/secret-root.txt',
      '/presentation-studio/decks/basic/assets/link/secret.txt',
      '/presentation-studio/decks/basic/assets/../deck.yaml',
      '/presentation-studio/decks/basic/assets/%2Fetc%2Fpasswd',
      '/presentation-studio/decks/basic/assets/%00.png',
      '/presentation-studio/decks/basic/assets/',
      '/presentation-studio/decks/basic/deck.yaml',
      '/presentation-studio/decks/..%2fbasic/assets/pic.png',
      '/presentation-studio/decks/basic%5cassets%5cpic.png',
      '/presentation-studio/export/basic/..%2f..%2fdeck.yaml',
      '/presentation-studio/export/basic/%2e%2e/%2e%2e/deck.yaml',
      '/presentation-studio/export/basic/../deck.yaml',
      '/presentation-studio/export/basic/%2Fetc%2Fpasswd',
      '/presentation-studio/export/basic/basic/assets/..%2f..%2f..%2fsecret-root.txt',
      '/presentation-studio/export/basic/basic/assets/../../deck.yaml',
      '/presentation-studio/thumbs/basic/..%2f..%2fdeck.yaml',
      '/presentation-studio/thumbs/basic/secret.txt',
      '/presentation-studio/thumbs/basic/01.png%2f..%2f..%2fdeck.yaml',
      '/presentation-studio/thumbs/basic/..%5c..%5cdeck.yaml',
      '/presentation-studio/fonts/..%2f..%2fdeck.yaml',
      '/presentation-studio/fonts/%2e%2e%2fdeck.yaml',
      '/presentation-studio/fonts/..%5cdeck.yaml',
      '/presentation-studio/fonts/Inter.woff2%2f..%2fsecret',
    ];
    for (const url of attempts) {
      const res = dispatch('GET', url);
      expect(res.status, url).toBe(404);
      expect(res.text, url).not.toContain('secret');
      expect(res.text, url).not.toContain('TOP SECRET');
      expect(res.text, url).not.toContain('deck.yaml');
      expect(res.text, url).not.toContain('root:');
    }
  });

  it('a junction used as the BASE (assets/, export/, thumbnails/) → 404 even though the outside file exists', () => {
    // assets/ → outside: `secret.txt` is a regular file under the junction target.
    const viaAssets = dispatch('GET', '/presentation-studio/decks/linked-assets/assets/secret.txt');
    expect(viaAssets.status).toBe(404);
    expect(viaAssets.text).toBe('Not found');
    // Even an allowed extension under the junction base is refused.
    expect(dispatch('GET', '/presentation-studio/decks/linked-assets/assets/01.png').status).toBe(404);
    // export/ → outside: an .html target with the HTML CSP must not be served.
    const viaExport = dispatch('GET', '/presentation-studio/export/linked-export/secret.html');
    expect(viaExport.status).toBe(404);
    expect(viaExport.text).not.toContain('outside html');
    // thumbnails/ → outside: file name matches `^\d{2,3}\.png$` yet the base is a junction.
    const viaThumbs = dispatch('GET', '/presentation-studio/thumbs/linked-thumbs/01.png');
    expect(viaThumbs.status).toBe(404);
    expect(viaThumbs.text).toBe('Not found');
    // A plain file named `assets` is not a directory base either.
    expect(dispatch('GET', '/presentation-studio/decks/file-base/assets/anything.png').status).toBe(404);
    // Control: the same outside file is really there (the 404 is the base check, not a missing file).
    expect(readFileSync(join(outsideDir, 'secret.txt'), 'utf8')).toBe('TOP SECRET OUTSIDE');
  });
});

/* -------------------------------------------------------------------------- */
/* 5. readFileSync size cap (minor)                                            */
/* -------------------------------------------------------------------------- */

describe('served-file size cap (T2.6 minor)', () => {
  it('a file larger than 64 MiB is refused with a 500 E410 JSON envelope (no stack, never read); HEAD too', () => {
    expect(MAX_SERVED_FILE_BYTES).toBe(64 * 1024 * 1024);

    const png = dispatch('GET', '/presentation-studio/decks/basic/assets/huge.png');
    expect(png.status).toBe(500);
    expect(png.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(png.headers['cache-control']).toBe('no-store');
    expect(png.headers['x-content-type-options']).toBe('nosniff');
    expect(png.body.length).toBeLessThan(1024);
    const payload = JSON.parse(png.text) as { ok: boolean; error: { code: string; message: string } };
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe('E410');
    expect(payload.error.message).toContain('слишком большой');
    expect(payload.error.message).not.toContain('\n');
    expect(png.text).not.toContain('at ');
    expect(png.text).not.toContain('sendFile');

    const html = dispatch('GET', '/presentation-studio/export/basic/basic/huge.html');
    expect(html.status).toBe(500);
    expect(html.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(html.headers['cache-control']).toBe('no-store');
    const htmlPayload = JSON.parse(html.text) as { ok: boolean; error: { code: string; message: string } };
    expect(htmlPayload.ok).toBe(false);
    expect(htmlPayload.error.code).toBe('E410');
    expect(htmlPayload.error.message).toContain('слишком большой');
    // The oversized export HTML error is not an HTML document and carries no HTML CSP.
    expect(html.headers['content-security-policy']).toBeUndefined();
    expect(html.text).not.toContain('<script');

    const head = dispatch('HEAD', '/presentation-studio/decks/basic/assets/huge.png');
    expect(head.status).toBe(500);
    expect(head.body.length).toBe(0);
    // Control: the sparse fixture really is over the limit (and it is a valid PNG name).
    expect(statSync(join(tempRoot, 'basic', 'assets', 'huge.png')).size).toBe(MAX_SERVED_FILE_BYTES + 1);
  });
});
