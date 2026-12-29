/**
 * HTTP routes of the Presentation Studio host plugin (T2.1; contract for T2.3).
 *
 * Registered on the optional `webServer` service via `ctx.effect` (all
 * `auth: 'required'` — without the session cookie the web server answers 401).
 * `webServer` is optional: when it is already available `registerRoutes` keeps
 * the synchronous `ctx.get('webServer')` path; when it is not yet provided
 * (packaged DSH 0.3.0-rc.4: `apply` runs before `@deepseek-ai/dsh-host-webserver`
 * is declared, T7.2b) it subscribes through Cordis `ctx.inject(['webServer'], cb)`
 * so the routes are registered when the service appears and removed when it is
 * replaced or the plugin unloads. Outside the web profile (no service, no
 * `inject`) it returns silently. The routes are:
 *
 * - `GET /presentation-studio/state` (exact) — `StatePayload` (`HostStateSnapshot`,
 *   plus `slideDigest` when the request carries `x-prs-deck`/`x-prs-slide`),
 *   `no-store`; the digest is a read-only hash for the editor's external-change
 *   poll — it never changes the revision and creates no session command entry;
 * - `POST /presentation-studio/ui` (exact) — UI-only Presentation Studio commands
 *   (deck list/open/build, lint/export, slide preview/edit and history/variants),
 *   plus `prs_selection_set`. The client sends one JSON envelope
 *   `{ command, args, sessionId }`; the route executes the same `runUiCommand` /
 *   `runSelectionCommand` path as the slash commands **without** appending
 *   `command/run`/`command/done` events to the DSH session log, so opening the
 *   Presentations tab no longer litters the Chat transcript. Requires
 *   `content-type: application/json`, caps the request body (`MAX_UI_BODY_BYTES`)
 *   and returns the usual `{ok,…}` envelope;
 * - `GET /presentation-studio/fonts/<basename>` (prefix) — theme fonts by basename
 *   from `collectFontFaces()` (no user-controlled filesystem paths);
 * - `GET /presentation-studio/decks/<deckId>/assets/<path>` (prefix) — deck assets
 *   under `<root>/assets/` through `resolveSafeBaseDir` + `resolveSafeFile`
 *   (safe raster/font types and `.svg` only; see below);
 * - `GET /presentation-studio/thumbs/<deckId>/<NN.png>` (prefix) — deck thumbnails
 *   (`image/png`, `no-store`);
 * - `GET /presentation-studio/export/<deckId>/<rel>` (prefix) — the export folder
 *   under `<root>/export/` (the «Open in browser» button; `no-store`).
 * - `GET /presentation-studio/history/<deckId>/thumb/<NN>.png?ref=<sha>` (prefix,
 *   T5.2) — a slide thumbnail stored in the commit `<sha>` (`thumbnails/<NN>.png`
 *   through `git cat-file blob`); `image/png`, `nosniff`, `no-store`; HEAD without
 *   a body; 400 for a bad `ref`, 404 for everything else (unknown deck/commit/
 *   blob, non-PNG, > 2 MiB, unavailable git); other methods 405.
 *
 * DSH (`@deepseek-ai/dsh-host-webserver` `WebRoute.path`) registers prefix routes
 * WITHOUT a trailing slash: `match()` accepts `pathname === prefix` or
 * `pathname.startsWith(prefix + '/')`. Registering `…/fonts/` would require a
 * double slash in every real request, so `*_ROUTE` constants (no slash) are the
 * registered paths and `*_PREFIX` (with `/`) are used only inside handlers.
 *
 * Static safety (T2.6 M1/M2): the `assets` route serves only raster images,
 * fonts and `.svg`; active types (`.html/.htm/.js/.mjs/.css/.json/…`) are 404.
 * `.svg` responses carry `Content-Security-Policy: default-src 'none';
 * style-src 'unsafe-inline'; sandbox`; exported `.html` responses carry a
 * minimal document CSP (`connect-src/frame-src/object-src/base-uri/form-action
 * 'none'`, no `frame-ancestors` so the tab still opens). Every file route first
 * checks that its base directory (`assets`/`thumbnails`/`export`) is a real
 * directory strictly inside the canonical deck root, so a junction base → 404.
 * Files larger than `MAX_SERVED_FILE_BYTES` (64 MiB) are refused before reading
 * with a 500 `E410` envelope (no stack).
 *
 * The static/state routes allow only `GET`/`HEAD`: anything else gets `405` +
 * `Allow: GET, HEAD`. The UI command route allows only `POST` (`405` +
 * `Allow: POST` otherwise). A handler failure becomes `500` JSON
 * `{ok:false,error:{code:'E410',...}}` with no stack. `HEAD` never sends a body.
 *
 * @module host/routes
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { basename, extname } from 'node:path';
import { EXPORT_DIR, THUMBNAILS_DIR, collectFontFaces } from '@prs/core';

import type { Envelope, StatePayload, StateSlideDigest } from './contracts.js';
import { SELECTION_COMMAND, runSelectionCommand } from './bridge/selection.js';
import type { BridgeAgent } from './bridge/selection.js';
import { runUiCommand } from './commands.js';
import { readSlideForEdit } from './editing.js';
import { HostError, PRS_ERROR_CODES, toEnvelope } from './errors.js';
import { HISTORY_THUMB_FILE_RE, readCommitThumbnail } from './history.js';
import { decodeUrlSegment, isDeckSlug, resolveSafeBaseDir, resolveSafeFile } from './paths.js';
import type { DeckService } from './service.js';

/** Registered prefix paths: absolute pathname, NO trailing slash (DSH `WebRoute.path`). */
export const FONTS_ROUTE = '/presentation-studio/fonts';
export const DECKS_ROUTE = '/presentation-studio/decks';
export const THUMBS_ROUTE = '/presentation-studio/thumbs';
export const EXPORTS_ROUTE = '/presentation-studio/export';
/** T5.2: commit thumbnails of the history UI (`/presentation-studio/history/<deckId>/thumb/<NN>.png?ref=<sha>`). */
export const HISTORY_ROUTE = '/presentation-studio/history';
/** UI-only command endpoint (POST JSON); never appends DSH command lifecycle events. */
export const UI_COMMAND_PATH = '/presentation-studio/ui';

export const STATE_PATH = '/presentation-studio/state';
/** Handler-side prefixes (with `/`); never passed to `webServer.register`. */
export const FONTS_PREFIX = FONTS_ROUTE + '/';
export const DECKS_PREFIX = DECKS_ROUTE + '/';
export const THUMBS_PREFIX = THUMBS_ROUTE + '/';
export const EXPORTS_PREFIX = EXPORTS_ROUTE + '/';
export const HISTORY_PREFIX = HISTORY_ROUTE + '/';

/** Hard cap on one file served by a route (checked with `statSync` before reading). */
export const MAX_SERVED_FILE_BYTES = 64 * 1024 * 1024;
/** Hard cap on one UI command request body (slide source saves may carry a 2 MiB source plus JSON overhead). */
export const MAX_UI_BODY_BYTES = 8 * 1024 * 1024;

/**
 * CSP for deck `.svg` assets (and exported `.svg`): blocks scripts/network
 * (`default-src 'none'`), keeps inline styles of the drawing and forces an
 * opaque origin (`sandbox`). Raster/font types need no CSP.
 */
export const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/**
 * CSP for exported `.html`. Deliberately has no `default-src`/`script-src`/`style-src`/
 * `font-src`/`img-src`: reveal.js, runtime.js, inline Mermaid SVG, KaTeX fonts and
 * images must keep working. Only network exfiltration (`connect-src`), frames,
 * objects, `<base>` hijacking and form submission are blocked. No `frame-ancestors`
 * so opening the export in a new tab keeps working.
 */
export const EXPORT_HTML_CSP = "connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";

const THUMBNAIL_FILE_RE = /^\d{2,3}\.png$/;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.pdf': 'application/pdf',
};

/**
 * Types the deck `assets/` route may serve: raster images, fonts and `.svg`.
 * Everything else — notably `.html`, `.htm`, `.js`, `.mjs`, `.css`, `.json`,
 * `.map`, `.txt`, `.pdf` and unknown extensions — is 404 in `assets/` (an agent
 * or ingest may put arbitrary files there). `.svg` is served with `SVG_CSP`.
 */
export const ASSET_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.svg': 'image/svg+xml',
};

/** Content type by file extension; unknown extensions are `application/octet-stream`. */
export function contentTypeFor(file: string): string {
  return CONTENT_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** Content type for a deck asset, or `null` when the type is not safe to serve from `assets/`. */
export function assetContentTypeFor(file: string): string | null {
  return ASSET_CONTENT_TYPES[extname(file).toLowerCase()] ?? null;
}

/** Minimal web route definition accepted by `ctx.webServer.register`. */
export interface WebRouteDefinition {
  readonly kind: 'exact' | 'prefix';
  readonly path: string;
  readonly auth: 'required';
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;
}

/** Minimal web server face used by `registerRoutes` (`ctx.get('webServer')`). */
export interface WebServerLike {
  register(route: WebRouteDefinition): () => void;
}

/** Minimal host context used by `registerRoutes` (`ctx.get`, `ctx.effect`, optional `ctx.inject`). */
export interface RoutesHost {
  get(name: string): unknown;
  effect(callback: () => unknown, label?: string): unknown;
  /**
   * Cordis `Context.inject(deps, callback)`: runs `callback` in a child fork once
   * all `deps` are active, re-runs it when a dependency is replaced, and disposes
   * the fork's effects on replacement/unload. The real DSH host context always
   * provides it; lightweight fakes may omit it.
   */
  inject?(deps: readonly string[], callback: (fork: RoutesHost) => unknown): unknown;
}

/**
 * State payload served by `GET /presentation-studio/state`: the in-memory
 * snapshot (revision, current deck/slide, selection, highlights, busy,
 * lastOperation) — no decksRoot or absolute paths — plus, when `poll` names a
 * deck/slide, the canonical-source digest of that slide. The digest is computed
 * on the fly from disk and is never stored in the host state (no `bump()`, no
 * command, no session-transcript entry); the live editor polls it to detect
 * external file changes without a `prs_slide_source_get` command.
 */
export function buildStatePayload(service: DeckService, poll?: { deckId: string; slideId: string }): StatePayload {
  const payload: StatePayload = service.getState();
  if (poll !== undefined && poll.deckId !== '' && poll.slideId !== '') {
    const env = readSlideForEdit(service, { deckId: poll.deckId, slideId: poll.slideId });
    if (env.ok && typeof env.hash === 'string') {
      const digest: StateSlideDigest = { deckId: poll.deckId, slideId: poll.slideId, hash: env.hash };
      payload.slideDigest = digest;
    }
  }
  return payload;
}

/** First trimmed string value of a request header (Node lowercases header names); '' when absent. */
function headerValue(req: IncomingMessage, name: string): string {
  const headers = req.headers;
  if (!headers || typeof headers !== 'object') return '';
  const raw = headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim().slice(0, 256) : '';
}

/** Raw pathname of a request URL without the query string (origin-form or absolute-form). */
function pathnameOf(req: IncomingMessage): string {
  const raw = req.url ?? '';
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).pathname;
    } catch {
      return raw;
    }
  }
  const query = raw.indexOf('?');
  return query === -1 ? raw : raw.slice(0, query);
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, payload: unknown, noStore: boolean): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (noStore) res.setHeader('cache-control', 'no-store');
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

function sendText(req: IncomingMessage, res: ServerResponse, status: number, text: string, extraHeaders: Record<string, string> = {}): void {
  res.statusCode = status;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(text);
}

function sendNotFound(req: IncomingMessage, res: ServerResponse): void {
  sendText(req, res, 404, 'Not found');
}

function sendMethodNotAllowed(req: IncomingMessage, res: ServerResponse, allow = 'GET, HEAD'): void {
  sendText(req, res, 405, 'Method Not Allowed', { allow });
}

function sendFile(
  req: IncomingMessage,
  res: ServerResponse,
  file: string,
  contentType: string,
  noStore: boolean,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  // Size cap BEFORE reading: an oversized asset/export file must never be
  // loaded into memory. The thrown HostError becomes a 500 JSON E410 envelope
  // without a stack in the route error boundary.
  let size: number;
  try {
    const stats = statSync(file);
    if (!stats.isFile()) throw new Error('not a regular file');
    size = stats.size;
  } catch {
    throw new HostError(PRS_ERROR_CODES.INTERNAL, 'файл недоступен для отдачи');
  }
  if (size > MAX_SERVED_FILE_BYTES) {
    throw new HostError(PRS_ERROR_CODES.INTERNAL, `файл слишком большой для отдачи (${size} байт, лимит ${MAX_SERVED_FILE_BYTES})`);
  }
  const data = readFileSync(file);
  res.statusCode = 200;
  res.setHeader('content-type', contentType);
  res.setHeader('content-length', String(data.length));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (noStore) res.setHeader('cache-control', 'no-store');
  for (const [name, value] of Object.entries(extraHeaders)) res.setHeader(name, value);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(data);
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/** GET/HEAD guard + error boundary: an unexpected failure → 500 JSON envelope, never a stack. */
function route(fn: (req: IncomingMessage, res: ServerResponse) => void): RouteHandler {
  return (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(req, res);
      return;
    }
    try {
      fn(req, res);
    } catch (error) {
      if (res.writableEnded) return;
      try {
        sendJson(req, res, 500, toEnvelope(error), true);
      } catch {
        try {
          res.end();
        } catch {
          // The socket is already gone; nothing else to do.
        }
      }
    }
  };
}

/** Font basename → absolute file (from `collectFontFaces()`, the core node_modules only). */
export function collectFontFileMap(): Map<string, string> {
  const map = new Map<string, string>();
  for (const face of collectFontFaces()) {
    const name = basename(face.file);
    if (!map.has(name)) map.set(name, face.file);
  }
  return map;
}

/** `fonts/<basename>` → absolute font file; `null` for anything not in the font map. */
export function resolveFontFile(name: string): string | null {
  return collectFontFileMap().get(name) ?? null;
}

/** Splits `rest` after a prefix into `{ head, tail }` at the first `/`; `null` when there is no tail. */
function splitFirst(rest: string): { head: string; tail: string } | null {
  const slash = rest.indexOf('/');
  if (slash <= 0 || slash === rest.length - 1) return null;
  return { head: rest.slice(0, slash), tail: rest.slice(slash + 1) };
}

type HistoryRouteHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/** Request-level failure of the UI command route, mapped to a JSON envelope with this HTTP status. */
class UiRequestError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const UI_PAYLOAD_KEYS: ReadonlySet<string> = new Set(['command', 'args', 'sessionId']);

/** Reads a request body with a hard byte cap; rejects with 413 before buffering more. */
function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = (): void => {
      req.removeListener('data', onData);
      req.removeListener('end', onEnd);
      req.removeListener('error', onError);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        fail(new UiRequestError(413, `тело запроса слишком большое (лимит ${maxBytes} байт)`));
        try {
          (req as unknown as { resume?: () => void }).resume?.();
        } catch {
          // Draining the unread remainder is best-effort; the 413 response is still sent.
        }
        return;
      }
      chunks.push(buffer);
    };
    const onEnd = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (): void => {
      fail(new UiRequestError(400, 'не удалось прочитать тело запроса'));
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
  });
}

/** Parses and shape-checks the POST body of `/presentation-studio/ui`. */
async function readUiPayload(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = headerValue(req, 'content-type').split(';')[0]?.trim().toLowerCase() ?? '';
  if (contentType !== 'application/json') {
    throw new UiRequestError(415, 'content-type: ожидается application/json');
  }
  const lengthHeader = headerValue(req, 'content-length');
  if (lengthHeader !== '') {
    const length = Number(lengthHeader);
    if (Number.isFinite(length) && length > MAX_UI_BODY_BYTES) {
      try {
        (req as unknown as { resume?: () => void }).resume?.();
      } catch {
        // Best-effort drain; respond 413 below.
      }
      throw new UiRequestError(413, `тело запроса слишком большое (лимит ${MAX_UI_BODY_BYTES} байт)`);
    }
  }
  const raw = await readRequestBody(req, MAX_UI_BODY_BYTES);
  if (raw.length === 0) throw new UiRequestError(400, 'пустое тело запроса');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8')) as unknown;
  } catch {
    throw new UiRequestError(400, 'невалидный JSON в теле запроса');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new UiRequestError(400, 'тело запроса: ожидается JSON-объект');
  }
  const proto: unknown = Object.getPrototypeOf(parsed);
  if (proto !== Object.prototype && proto !== null) {
    throw new UiRequestError(400, 'тело запроса: ожидается JSON-объект');
  }
  return parsed as Record<string, unknown>;
}

/** Live agent of the session (for busy/selection); `undefined` outside a real DSH runtime. */
function resolveBridgeAgent(host: RoutesHost, sessionId: string): BridgeAgent | undefined {
  if (sessionId === '') return undefined;
  try {
    const agents = host.get('agents') as { get?: (id: string) => unknown } | null | undefined;
    if (agents === null || agents === undefined || typeof agents.get !== 'function') return undefined;
    const candidate = agents.get(sessionId) as Partial<BridgeAgent> | null | undefined;
    if (
      candidate === null ||
      candidate === undefined ||
      typeof candidate.id !== 'string' ||
      typeof candidate.inject !== 'function'
    ) {
      return undefined;
    }
    return candidate as BridgeAgent;
  } catch {
    return undefined;
  }
}

/** Sends a 200 PNG (or an empty HEAD response) with the T5.2 history headers. */
function sendPng(req: IncomingMessage, res: ServerResponse, data: Buffer): void {
  res.statusCode = 200;
  res.setHeader('content-type', 'image/png');
  res.setHeader('content-length', String(data.length));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('cache-control', 'no-store');
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(data);
}

/** Builds the seven route handlers bound to one service. */
function createHandlers(
  service: DeckService,
  host: RoutesHost,
): Record<'state' | 'ui' | 'fonts' | 'assets' | 'thumbs' | 'exports' | 'history', RouteHandler> {
  const state = route((req, res) => {
    const deckId = headerValue(req, 'x-prs-deck');
    const slideId = headerValue(req, 'x-prs-slide');
    const poll = deckId !== '' && slideId !== '' ? { deckId, slideId } : undefined;
    sendJson(req, res, 200, buildStatePayload(service, poll), true);
  });

  /*
   * UI-only command endpoint: same service/edit/history/selection logic as the
   * slash commands, but with no DSH command registry call — therefore no
   * `command/run`/`command/done` events and no cards in the Chat transcript.
   */
  const ui: RouteHandler = async (req, res) => {
    if (req.method !== 'POST') {
      sendMethodNotAllowed(req, res, 'POST');
      return;
    }
    let payload: Record<string, unknown>;
    try {
      payload = await readUiPayload(req);
    } catch (error) {
      if (res.writableEnded) return;
      const status = error instanceof UiRequestError ? error.status : 500;
      const envelope = toEnvelope(
        error instanceof UiRequestError
          ? new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, error.message)
          : error,
      );
      sendJson(req, res, status, envelope, true);
      return;
    }
    let env: Envelope;
    try {
      for (const key of Object.keys(payload)) {
        if (!UI_PAYLOAD_KEYS.has(key)) {
          throw new UiRequestError(400, `лишний аргумент «${key}»`);
        }
      }
      const commandValue = payload['command'];
      if (typeof commandValue !== 'string' || commandValue.trim() === '') {
        throw new UiRequestError(400, 'command: ожидается непустая строка');
      }
      const command = commandValue.trim();
      if (command.length > 128) throw new UiRequestError(400, 'command: слишком длинное имя команды');
      const argsValue = Object.prototype.hasOwnProperty.call(payload, 'args') ? payload['args'] : {};
      if (typeof argsValue !== 'object' || argsValue === null || Array.isArray(argsValue)) {
        throw new UiRequestError(400, 'args: ожидается JSON-объект');
      }
      const sessionValue = payload['sessionId'];
      if (sessionValue !== undefined && typeof sessionValue !== 'string') {
        throw new UiRequestError(400, 'sessionId: ожидается строка');
      }
      const sessionId = typeof sessionValue === 'string' ? sessionValue.trim().slice(0, 256) : '';
      const agent = resolveBridgeAgent(host, sessionId);
      const rawInput = JSON.stringify(argsValue);
      env =
        command === SELECTION_COMMAND
          ? await runSelectionCommand(service, agent, rawInput)
          : await runUiCommand(service, command, rawInput, sessionId, agent?.status === 'running');
    } catch (error) {
      env = toEnvelope(
        error instanceof UiRequestError
          ? new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, error.message)
          : error,
      );
    }
    if (res.writableEnded) return;
    sendJson(req, res, 200, env, true);
  };

  const fonts = route((req, res) => {
    const path = pathnameOf(req);
    if (!path.startsWith(FONTS_PREFIX)) {
      sendNotFound(req, res);
      return;
    }
    const rawName = path.slice(FONTS_PREFIX.length);
    if (rawName === '' || rawName.includes('/') || rawName.includes('\\')) {
      sendNotFound(req, res);
      return;
    }
    const name = decodeUrlSegment(rawName);
    if (name === null || name === '' || name.includes('/') || name.includes('\\') || name.includes('..')) {
      sendNotFound(req, res);
      return;
    }
    const file = collectFontFileMap().get(name);
    if (file === undefined) {
      sendNotFound(req, res);
      return;
    }
    sendFile(req, res, file, 'font/woff2', false);
  });

  const assets = route((req, res) => {
    const path = pathnameOf(req);
    if (!path.startsWith(DECKS_PREFIX)) {
      sendNotFound(req, res);
      return;
    }
    const parts = splitFirst(path.slice(DECKS_PREFIX.length));
    if (parts === null) {
      sendNotFound(req, res);
      return;
    }
    const deckId = decodeUrlSegment(parts.head);
    if (deckId === null || !parts.tail.startsWith('assets/')) {
      sendNotFound(req, res);
      return;
    }
    const rawAssetPath = parts.tail.slice('assets/'.length);
    if (rawAssetPath === '') {
      sendNotFound(req, res);
      return;
    }
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) {
      sendNotFound(req, res);
      return;
    }
    // The base itself must be a real directory inside the canonical deck root
    // (a junction `assets → outside` is refused here, before resolveSafeFile).
    const base = resolveSafeBaseDir(resolved.root, 'assets');
    if (base === null) {
      sendNotFound(req, res);
      return;
    }
    const safe = resolveSafeFile(base, rawAssetPath);
    if (safe === null) {
      sendNotFound(req, res);
      return;
    }
    const assetType = assetContentTypeFor(safe);
    if (assetType === null) {
      // Active / unknown types are never served from deck assets (M1).
      sendNotFound(req, res);
      return;
    }
    const headers: Record<string, string> = extname(safe).toLowerCase() === '.svg' ? { 'content-security-policy': SVG_CSP } : {};
    sendFile(req, res, safe, assetType, false, headers);
  });

  const thumbs = route((req, res) => {
    const path = pathnameOf(req);
    if (!path.startsWith(THUMBS_PREFIX)) {
      sendNotFound(req, res);
      return;
    }
    const parts = splitFirst(path.slice(THUMBS_PREFIX.length));
    if (parts === null || parts.tail.includes('/') || parts.tail.includes('\\')) {
      sendNotFound(req, res);
      return;
    }
    const deckId = decodeUrlSegment(parts.head);
    const file = decodeUrlSegment(parts.tail);
    if (deckId === null || file === null || !THUMBNAIL_FILE_RE.test(file)) {
      sendNotFound(req, res);
      return;
    }
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) {
      sendNotFound(req, res);
      return;
    }
    const base = resolveSafeBaseDir(resolved.root, THUMBNAILS_DIR);
    if (base === null) {
      sendNotFound(req, res);
      return;
    }
    const safe = resolveSafeFile(base, file);
    if (safe === null) {
      sendNotFound(req, res);
      return;
    }
    sendFile(req, res, safe, 'image/png', true);
  });

  const exportsHandler = route((req, res) => {
    const path = pathnameOf(req);
    if (!path.startsWith(EXPORTS_PREFIX)) {
      sendNotFound(req, res);
      return;
    }
    const parts = splitFirst(path.slice(EXPORTS_PREFIX.length));
    if (parts === null) {
      sendNotFound(req, res);
      return;
    }
    const deckId = decodeUrlSegment(parts.head);
    if (deckId === null) {
      sendNotFound(req, res);
      return;
    }
    const resolved = service.resolveDeck(deckId);
    if (!resolved.ok) {
      sendNotFound(req, res);
      return;
    }
    const base = resolveSafeBaseDir(resolved.root, EXPORT_DIR);
    if (base === null) {
      sendNotFound(req, res);
      return;
    }
    const safe = resolveSafeFile(base, parts.tail);
    if (safe === null) {
      sendNotFound(req, res);
      return;
    }
    const ext = extname(safe).toLowerCase();
    const headers: Record<string, string> = {};
    // Exported HTML gets the minimal document CSP (network/frames/objects/base/forms
    // blocked; scripts/styles/fonts/images stay usable for reveal + Mermaid + KaTeX).
    if (ext === '.html' || ext === '.htm') headers['content-security-policy'] = EXPORT_HTML_CSP;
    if (ext === '.svg') headers['content-security-policy'] = SVG_CSP;
    sendFile(req, res, safe, contentTypeFor(safe), true, headers);
  });

  /*
   * T5.2 history thumbnails: GET/HEAD only; deckId decoded once and required to
   * be a slug, tail strictly `thumb/<NN>.png`, `ref` strictly 7–40 lowercase hex
   * characters in the query (400 otherwise). Everything that cannot be served is
   * a plain 404 without a stack or a filesystem path; the PNG comes from the
   * commit blob (`git cat-file blob`), never from the worktree.
   */
  const history: HistoryRouteHandler = async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendMethodNotAllowed(req, res);
      return;
    }
    try {
      const path = pathnameOf(req);
      if (!path.startsWith(HISTORY_PREFIX)) {
        sendNotFound(req, res);
        return;
      }
      const parts = splitFirst(path.slice(HISTORY_PREFIX.length));
      if (parts === null) {
        sendNotFound(req, res);
        return;
      }
      const deckId = decodeUrlSegment(parts.head);
      if (deckId === null || !isDeckSlug(deckId)) {
        sendNotFound(req, res);
        return;
      }
      if (!parts.tail.startsWith('thumb/')) {
        sendNotFound(req, res);
        return;
      }
      const rawFile = parts.tail.slice('thumb/'.length);
      if (rawFile === '' || rawFile.includes('/') || rawFile.includes('\\')) {
        sendNotFound(req, res);
        return;
      }
      const file = decodeUrlSegment(rawFile);
      const match = file === null ? null : HISTORY_THUMB_FILE_RE.exec(file);
      if (match === null || match[1] === undefined) {
        sendNotFound(req, res);
        return;
      }
      let ref: string | null = null;
      try {
        ref = new URL(req.url ?? '', 'http://prs.local').searchParams.get('ref');
      } catch {
        ref = null;
      }
      if (ref === null || !/^[0-9a-f]{7,40}$/.test(ref)) {
        sendText(req, res, 400, 'Bad request');
        return;
      }
      const thumbnail = await readCommitThumbnail(service, deckId, ref, match[1]);
      if (!thumbnail.ok) {
        if (thumbnail.status === 400) sendText(req, res, 400, 'Bad request');
        else sendNotFound(req, res);
        return;
      }
      sendPng(req, res, thumbnail.data);
    } catch {
      // The history route never leaks a stack or a filesystem path.
      if (res.writableEnded) return;
      try {
        sendJson(req, res, 500, toEnvelope(new HostError(PRS_ERROR_CODES.INTERNAL, 'не удалось прочитать миниатюру коммита')), true);
      } catch {
        try {
          res.end();
        } catch {
          // The socket is already gone; nothing else to do.
        }
      }
    }
  };

  return { state, ui, fonts, assets, thumbs, exports: exportsHandler, history };
}

/** `webServer` face of `host`, or `null` while the optional service is absent/unusable. */
function findWebServer(host: RoutesHost): WebServerLike | null {
  const webServer = host.get('webServer') as WebServerLike | null | undefined;
  if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') return null;
  return webServer;
}

/** The seven route definitions bound to one service instance, in registration order. */
function routeDefinitions(service: DeckService, host: RoutesHost): readonly WebRouteDefinition[] {
  const handlers = createHandlers(service, host);
  return [
    { kind: 'exact', path: STATE_PATH, auth: 'required', handler: handlers.state },
    { kind: 'exact', path: UI_COMMAND_PATH, auth: 'required', handler: handlers.ui },
    // DSH requires "Absolute pathname, no trailing slash": match() accepts
    // `pathname === path || pathname.startsWith(path + '/')`.
    { kind: 'prefix', path: FONTS_ROUTE, auth: 'required', handler: handlers.fonts },
    { kind: 'prefix', path: DECKS_ROUTE, auth: 'required', handler: handlers.assets },
    { kind: 'prefix', path: THUMBS_ROUTE, auth: 'required', handler: handlers.thumbs },
    { kind: 'prefix', path: EXPORTS_ROUTE, auth: 'required', handler: handlers.exports },
    { kind: 'prefix', path: HISTORY_ROUTE, auth: 'required', handler: handlers.history },
  ];
}

/** Registers the seven definitions on `webServer`, one `ctx.effect` per route (disposed with `host`). */
function registerOn(
  host: RoutesHost,
  webServer: WebServerLike,
  service: DeckService,
  serviceHost: RoutesHost,
): void {
  for (const definition of routeDefinitions(service, serviceHost)) {
    host.effect(() => webServer.register(definition), 'prs: route ' + definition.path);
  }
}

/**
 * Registers the seven HTTP routes on the optional `webServer` service.
 *
 * - `webServer` is available at apply time: unchanged synchronous behaviour —
 *   seven `ctx.effect`s on the plugin context (dev/web profile, live server).
 * - `webServer` is not yet provided (packaged DSH: `apply` runs before the
 *   `@deepseek-ai/dsh-host-webserver` service is declared): subscribe through
 *   Cordis `ctx.inject(['webServer'], cb)`. The callback runs in a child fork
 *   once the service is active and re-runs when the service is replaced; its
 *   effects are disposed with the fork on replacement/unload, so the seven routes
 *   are removed from the old server and re-registered on the new one.
 * - No `webServer` and no `inject` (not a web profile, lightweight test fakes):
 *   returns silently — the state endpoint is unavailable and the client shows a
 *   poll error.
 */
export function registerRoutes(ctx: unknown, service: DeckService): void {
  const host = ctx as RoutesHost;
  const webServer = findWebServer(host);
  if (webServer !== null) {
    registerOn(host, webServer, service, host);
    return;
  }
  if (typeof host.inject !== 'function') return;
  // `webServer` stays optional in the root plugin's static `inject`, so the
  // plugin still activates outside the web profile; this fork simply waits.
  host.inject(['webServer'], (fork) => {
    const lateWebServer = findWebServer(fork);
    if (lateWebServer === null) return;
    registerOn(fork, lateWebServer, service, host);
  });
}
