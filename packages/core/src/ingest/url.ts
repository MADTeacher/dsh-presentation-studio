/**
 * URL ingest (T3.3 §4, «url»): built-in Node `fetch` with manual redirects,
 * strict SSRF guards on every hop and article extraction with
 * `@mozilla/readability` inside an isolated Playwright page.
 *
 * ## Network and guards
 * - only `http:`/`https:` URLs, no credentials → otherwise E503;
 * - `localhost`, `*.localhost`, `*.local` → E503 before any socket;
 * - a hostname (or literal IP) is resolved with `dns.lookup(host, {all: true})`;
 *   every address must be public (IPv4/IPv6 block lists in `isPrivateAddress`),
 *   DNS failure → E503 `{reason: 'dns'}`; literal private IPs → E503 even when
 *   `fetchImpl` is injected; with `fetchImpl` only DNS resolution is skipped
 *   (tests use fake public hostnames);
 * - redirects are followed manually, at most `MAX_URL_REDIRECTS` (5); every
 *   hop is validated again; more → E503 `too-many-redirects`;
 * - one URL has `URL_TIMEOUT_MS` (20 s) via `AbortSignal`; timeout → E502 `timeout`;
 * - body is streamed and limited to `MAX_URL_BYTES` (5 MiB) → E501 `url-bytes`;
 * - non-2xx → E502 `http-status`; only `text/html`, `application/xhtml+xml`
 *   and `text/plain` are accepted → other → E502 `unsupported-content-type`.
 *
 * Residual risk: DNS is resolved before the request but Node's fetch resolves
 * the name again for the socket, so a TTL-0 DNS-rebinding server could still
 * answer with a private address; v1 accepts this (see T3.3 report).
 *
 * ## Readability isolation
 * The default extractor launches its own Chromium (Playwright), aborts every
 * network request (`page.route('**\/*', r => r.abort())`), and feeds the page
 * through `setContent` with a nonce-based CSP: `default-src 'none'`,
 * `script-src 'nonce-<random>'`, inline styles only. `Readability.js` is
 * injected inline as the only allowed script; scripts of the source page,
 * inline event handlers, `javascript:` URLs and subresources are blocked by
 * the CSP, and any attempted request is aborted by the route. The browser,
 * context and page are closed in `finally`.
 *
 * @module ingest/url
 */

import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

import { PresentationError } from '../errors.js';
import { INGEST_LIMITS } from './limits.js';
import type { ReadabilityExtractor, ReadabilityResult } from './types.js';
import { decodeUtf8Strict, errorMessage, ingestFail } from './extract/common.js';

/* -------------------------------------------------------------------------- */
/* SSRF: address guards                                                        */
/* -------------------------------------------------------------------------- */

function parseIPv4(address: string): number[] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets;
}

function isPrivateIPv4(octets: readonly number[]): boolean {
  const a = octets[0] as number;
  const b = octets[1] as number;
  const c = octets[2] as number;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24
  if (a >= 224) return true; // 224.0.0.0/4 (multicast), 240.0.0.0/4 (reserved), 255.255.255.255
  return false;
}

/** Parses an IPv6 literal (with `::`, optional zone and optional embedded dotted IPv4) into 8 hextets. */
function parseIPv6(raw: string): number[] | null {
  let value = raw.toLowerCase();
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);
  if (value.includes('.')) {
    const colon = value.lastIndexOf(':');
    if (colon === -1) return null;
    const v4 = parseIPv4(value.slice(colon + 1));
    if (v4 === null) return null;
    const hi = ((v4[0] as number) << 8) | (v4[1] as number);
    const lo = ((v4[2] as number) << 8) | (v4[3] as number);
    value = `${value.slice(0, colon + 1)}${hi.toString(16)}:${lo.toString(16)}`;
  }
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
      out.push(Number.parseInt(group, 16));
    }
    return out;
  };
  const halves = value.split('::');
  if (halves.length > 2) return null;
  if (halves.length === 2) {
    const left = parseGroups(halves[0] as string);
    const right = parseGroups(halves[1] as string);
    if (left === null || right === null) return null;
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    return [...left, ...Array.from({ length: missing }, () => 0), ...right];
  }
  const all = parseGroups(value);
  if (all === null || all.length !== 8) return null;
  return all;
}

function isPrivateIPv6(groups: readonly number[]): boolean {
  const first = groups[0] as number;
  // :: (unspecified)
  if (groups.every((group) => group === 0)) return true;
  // ::1 (loopback)
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true;
  // fc00::/7 (unique local)
  if ((first & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (link-local) and fec0::/10 (deprecated site-local — also non-public)
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (multicast)
  if ((first & 0xff00) === 0xff00) return true;
  // IPv4-mapped ::ffff:0:0/96 and IPv4-compatible ::/96: judge by the embedded IPv4.
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0) {
    if (groups[5] === 0xffff || groups[5] === 0) {
      const v4 = [(groups[6] as number) >> 8, (groups[6] as number) & 0xff, (groups[7] as number) >> 8, (groups[7] as number) & 0xff];
      return groups[5] === 0 ? true : isPrivateIPv4(v4);
    }
  }
  return false;
}

/**
 * `true` when `address` is not a public unicast IP: private, loopback,
 * link-local, CGNAT, documentation/test, multicast, reserved, unspecified,
 * IPv4-mapped private and non-IP input (fail closed). IPv4 private ranges:
 * `0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.0.0/24, 192.0.2/24,
 * 192.168.0/16, 198.18/15, 198.51.100/24, 203.0.113/24, 224/4, 240/4,
 * 255.255.255.255`; IPv6: `::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`,
 * IPv4-mapped/compatible. Brackets and a `%zone` suffix are tolerated.
 */
export function isPrivateAddress(address: string): boolean {
  let value = address.trim().toLowerCase();
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1);
  const family = isIP(value);
  if (family === 4) {
    const octets = parseIPv4(value);
    return octets === null ? true : isPrivateIPv4(octets);
  }
  if (family === 6) {
    const groups = parseIPv6(value);
    return groups === null ? true : isPrivateIPv6(groups);
  }
  return true;
}

/** DNS resolver seam for tests of `assertUrlAllowed` / `fetchUrl`. */
export type DnsLookup = (host: string) => Promise<readonly { address: string; family?: number }[]>;

export interface UrlGuardOptions {
  /** Skip DNS resolution (used with an injected `fetchImpl`): literal IPs and localhost/.local are still checked. */
  skipDns?: boolean;
  /** DNS resolver seam; default `dns.lookup(host, {all: true})`. */
  lookup?: DnsLookup;
}

const defaultDnsLookup: DnsLookup = async (host) => dnsLookup(host, { all: true });

/**
 * Validates a URL before a request: http(s) only, no credentials, no
 * localhost/.local host, literal IPs and (unless `skipDns`) all resolved
 * addresses must be public. Returns the parsed `URL`; throws E503 otherwise.
 */
export async function assertUrlAllowed(input: string | URL, options?: UrlGuardOptions): Promise<URL> {
  let url: URL;
  if (input instanceof URL) {
    url = input;
  } else {
    try {
      url = new URL(input);
    } catch {
      return ingestFail('E503', 'URL некорректен', { reason: 'invalid-url' });
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return ingestFail('E503', `URL со схемой «${url.protocol}» запрещён: разрешены только http и https`, { reason: 'scheme', protocol: url.protocol });
  }
  if (url.username !== '' || url.password !== '') {
    return ingestFail('E503', 'URL с логином/паролем запрещён', { reason: 'credentials' });
  }
  const rawHost = url.hostname;
  const host = rawHost.replace(/\.+$/, '').toLowerCase();
  if (host === '') return ingestFail('E503', 'URL без хоста', { reason: 'invalid-url' });
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) {
    return ingestFail('E503', `хост «${rawHost}» запрещён: локальные адреса не загружаются`, { reason: 'blocked-host', host: rawHost });
  }

  const literal = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(literal) !== 0) {
    if (isPrivateAddress(literal)) {
      return ingestFail('E503', `адрес «${rawHost}» запрещён: внутренние и специальные адреса не загружаются`, { reason: 'blocked-address', host: rawHost, address: literal });
    }
    return url;
  }

  if (options?.skipDns === true) return url;

  let addresses: readonly { address: string; family?: number }[];
  try {
    addresses = await (options?.lookup ?? defaultDnsLookup)(host);
  } catch {
    return ingestFail('E503', `не удалось разрешить хост «${rawHost}» (DNS)`, { reason: 'dns', host: rawHost });
  }
  if (addresses.length === 0) {
    return ingestFail('E503', `не удалось разрешить хост «${rawHost}» (DNS)`, { reason: 'dns', host: rawHost });
  }
  for (const entry of addresses) {
    if (isPrivateAddress(entry.address)) {
      return ingestFail('E503', `хост «${rawHost}» разрешается во внутренний адрес «${entry.address}» — загрузка запрещена`, {
        reason: 'blocked-address',
        host: rawHost,
        address: entry.address,
      });
    }
  }
  return url;
}

/* -------------------------------------------------------------------------- */
/* Fetch: redirects, timeout, body limit, content type                         */
/* -------------------------------------------------------------------------- */

export type UrlMediaType = 'text/html' | 'application/xhtml+xml' | 'text/plain';

const SUPPORTED_MEDIA_TYPES: readonly string[] = ['text/html', 'application/xhtml+xml', 'text/plain'];

export interface FetchedUrl {
  /** Final URL after redirects (used as `sourceKey` and stored in `source.url`). */
  readonly finalUrl: string;
  /** Raw response body bytes (hashed for `sourceHash`). */
  readonly body: Buffer;
  /** Raw `Content-Type` header value (diagnostics). */
  readonly contentType: string;
  /** Lower-cased media type without parameters. */
  readonly mediaType: UrlMediaType;
}

export interface UrlFetchOptions {
  /** Replaces Node `fetch` (tests); DNS resolution is then skipped. */
  fetchImpl?: typeof fetch;
  /** Timeout of the whole URL; default `URL_TIMEOUT_MS` (20 s). Test seam. */
  timeoutMs?: number;
  /** DNS resolver seam for SSRF tests (ignored when `fetchImpl` is given). */
  lookup?: DnsLookup;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isAbortError(error: unknown): boolean {
  const candidate = error as { name?: unknown } | null;
  return candidate !== null && typeof candidate === 'object' && (candidate.name === 'AbortError' || candidate.name === 'TimeoutError');
}

/** Reads a response body as a stream, failing with E501 as soon as it exceeds `max` bytes. */
async function readBodyLimited(response: Response, max: number): Promise<Buffer> {
  const body = response.body;
  if (body !== null && body !== undefined && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value === undefined || value === null) continue;
        total += value.byteLength;
        if (total > max) {
          try {
            await reader.cancel();
          } catch {
            /* the stream may already be closed */
          }
          return ingestFail('E501', `тело ответа больше допустимых ${max} байт`, { limit: 'url-bytes', actual: total, max });
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } catch (error) {
      if (error instanceof PresentationError) throw error;
      throw error;
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof response.arrayBuffer === 'function') {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > max) {
      return ingestFail('E501', `тело ответа больше допустимых ${max} байт`, { limit: 'url-bytes', actual: buffer.length, max });
    }
    return buffer;
  }
  return Buffer.alloc(0);
}

/**
 * Fetches a URL with the full guard set (see module docs) and returns the raw
 * body plus the final URL. No text decoding / Readability happens here, so
 * `prepareIngest` can check the cache before running Readability.
 */
export async function fetchUrl(rawUrl: string, options?: UrlFetchOptions): Promise<FetchedUrl> {
  const maxBytes = INGEST_LIMITS.MAX_URL_BYTES;
  const timeoutMs = options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : INGEST_LIMITS.URL_TIMEOUT_MS;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    let current: URL;
    try {
      current = new URL(rawUrl);
    } catch {
      return ingestFail('E503', 'URL некорректен', { reason: 'invalid-url' });
    }
    const doFetch = options?.fetchImpl ?? fetch;
    const guardOptions: UrlGuardOptions = {
      ...(options?.fetchImpl !== undefined ? { skipDns: true } : {}),
      ...(options?.lookup !== undefined ? { lookup: options.lookup } : {}),
    };
    let redirects = 0;
    for (;;) {
      current = await assertUrlAllowed(current, guardOptions);

      const response = await doFetch(current.toString(), { redirect: 'manual', signal: controller.signal });
      const status = response.status;
      const location = response.headers.get('location');
      if (isRedirectStatus(status) && location !== null && location !== '') {
        try {
          if (response.body !== null) await response.body.cancel().catch(() => undefined);
        } catch {
          /* body cancel is best-effort */
        }
        redirects += 1;
        if (redirects > INGEST_LIMITS.MAX_URL_REDIRECTS) {
          return ingestFail('E503', `URL перенаправляет больше ${INGEST_LIMITS.MAX_URL_REDIRECTS} раз`, {
            reason: 'too-many-redirects',
            max: INGEST_LIMITS.MAX_URL_REDIRECTS,
          });
        }
        try {
          current = new URL(location, current);
        } catch {
          return ingestFail('E502', 'сервер вернул некорректный Location в редиректе', { reason: 'invalid-redirect', location });
        }
        continue;
      }
      if (status < 200 || status >= 300) {
        try {
          if (response.body !== null) await response.body.cancel().catch(() => undefined);
        } catch {
          /* ignore */
        }
        return ingestFail('E502', `сервер ответил HTTP ${status}`, { reason: 'http-status', status });
      }

      const rawContentType = response.headers.get('content-type') ?? '';
      const mediaType = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
      if (!SUPPORTED_MEDIA_TYPES.includes(mediaType)) {
        try {
          if (response.body !== null) await response.body.cancel().catch(() => undefined);
        } catch {
          /* ignore */
        }
        return ingestFail('E502', `неподдерживаемый Content-Type «${rawContentType || '(нет)'}»: ожидается HTML или text/plain`, {
          reason: 'unsupported-content-type',
          contentType: rawContentType === '' ? null : rawContentType,
        });
      }

      const lengthHeader = response.headers.get('content-length');
      if (lengthHeader !== null) {
        const declared = Number(lengthHeader);
        if (Number.isFinite(declared) && declared > maxBytes) {
          try {
            if (response.body !== null) await response.body.cancel().catch(() => undefined);
          } catch {
            /* ignore */
          }
          return ingestFail('E501', `тело ответа больше допустимых ${maxBytes} байт`, { limit: 'url-bytes', actual: declared, max: maxBytes });
        }
      }

      const body = await readBodyLimited(response, maxBytes);
      return { finalUrl: current.toString(), body, contentType: rawContentType, mediaType: mediaType as UrlMediaType };
    }
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    if (timedOut || controller.signal.aborted || isAbortError(error)) {
      return ingestFail('E502', 'таймаут при загрузке URL', { reason: 'timeout' });
    }
    return ingestFail('E502', `не удалось загрузить URL: ${errorMessage(error)}`, { reason: 'fetch-failed' });
  } finally {
    clearTimeout(timer);
  }
}

/* -------------------------------------------------------------------------- */
/* Readability in an isolated Playwright page                                  */
/* -------------------------------------------------------------------------- */

let readabilitySourceCache: string | undefined;

function readabilitySource(): string {
  if (readabilitySourceCache === undefined) {
    const require = createRequire(import.meta.url);
    const path = require.resolve('@mozilla/readability/Readability.js');
    readabilitySourceCache = readFileSync(path, 'utf8');
  }
  return readabilitySourceCache;
}

/**
 * Wraps the untrusted HTML with a nonce CSP and injects `Readability.js` as
 * the only allowed inline script. The block goes right after the doctype (or
 * at the very start), before any attacker markup, so no page script can run
 * before the policy is in force. `</script` inside the library is escaped
 * defensively.
 */
function buildIsolatedHtml(html: string, nonce: string, librarySource: string): string {
  const csp =
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; ` +
    `script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; ` +
    `frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`;
  const library = librarySource.replace(/<\/script/gi, '<\\/script');
  const injected = `<head>${csp}<script nonce="${nonce}">${library}</script></head>`;
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype !== null) {
    return `${html.slice(0, doctype[0].length)}${injected}${html.slice(doctype[0].length)}`;
  }
  return `${injected}${html}`;
}

interface ArticleFromPage {
  title?: string | null;
  textContent?: string | null;
}

/**
 * Default URL extractor: runs `@mozilla/readability` inside an isolated
 * Playwright page. The page has its own browser/context, every network
 * request is aborted, and the nonce CSP from `buildIsolatedHtml` blocks the
 * source page's scripts. Browser, context and page are closed in `finally`.
 * Returns `{title?, text}`; empty text is judged by the caller (E502
 * `empty-text`). Playwright failures → E502 `readability-failed`.
 */
export async function extractWithReadability(html: string, url: string): Promise<ReadabilityResult> {
  void url;
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  try {
    browser = await chromium.launch({ headless: true });
    context = await browser.newContext();
    page = await context.newPage();
    page.setDefaultTimeout(INGEST_LIMITS.URL_TIMEOUT_MS);
    await page.route('**/*', (route) => {
      void route.abort().catch(() => undefined);
    });
    const nonce = randomBytes(16).toString('hex');
    await page.setContent(buildIsolatedHtml(html, nonce, readabilitySource()), { waitUntil: 'domcontentloaded', timeout: INGEST_LIMITS.URL_TIMEOUT_MS });
    const article = await page.evaluate((): { error?: string; article?: ArticleFromPage | null } => {
      const scope = globalThis as unknown as {
        Readability?: new (document: unknown, options?: Record<string, unknown>) => { parse(): ArticleFromPage | null };
        document: { cloneNode(deep: boolean): unknown };
      };
      const ReadabilityCtor = scope.Readability;
      if (typeof ReadabilityCtor !== 'function') return { error: 'readability-unavailable' };
      const parsed = new ReadabilityCtor(scope.document.cloneNode(true)).parse();
      if (parsed === null) return { article: null };
      return {
        article: {
          title: typeof parsed.title === 'string' ? parsed.title : null,
          textContent: typeof parsed.textContent === 'string' ? parsed.textContent : null,
        },
      };
    });
    if (article.error !== undefined || article.article === undefined || article.article === null) {
      return ingestFail('E502', 'Readability не смог выделить статью из страницы', { reason: 'empty-text' });
    }
    const title = typeof article.article.title === 'string' ? article.article.title.trim() : '';
    const text = typeof article.article.textContent === 'string' ? article.article.textContent : '';
    return title === '' ? { text } : { text, title };
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    return ingestFail('E502', `не удалось выделить статью из HTML: ${errorMessage(error)}`, { reason: 'readability-failed' });
  } finally {
    try {
      await page?.close();
    } catch {
      /* the browser may already be gone */
    }
    try {
      await context?.close();
    } catch {
      /* the browser may already be gone */
    }
    try {
      await browser?.close();
    } catch {
      /* ignore close failures */
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Content extraction and the public fetchPublicHtml                           */
/* -------------------------------------------------------------------------- */

export interface UrlContentOptions {
  /** Replaces Playwright Readability (tests / callers with their own extractor). */
  readabilityExtractor?: ReadabilityExtractor;
}

export interface UrlContent {
  readonly text: string;
  readonly title?: string;
}

/**
 * Turns a fetched response into text: `text/plain` is decoded as UTF-8 as-is;
 * HTML goes through `readabilityExtractor` (default: isolated Playwright
 * Readability). Invalid UTF-8 → E502 `invalid-utf8`; empty result → E502
 * `empty-text`; an extractor error → E502 `readability-failed`.
 */
export async function extractFetchedContent(fetched: FetchedUrl, options?: UrlContentOptions): Promise<UrlContent> {
  if (fetched.mediaType === 'text/plain') {
    const text = decodeUtf8Strict(fetched.body);
    if (text.trim() === '') {
      return ingestFail('E502', 'текст по URL пуст', { reason: 'empty-text' });
    }
    return { text };
  }
  const html = decodeUtf8Strict(fetched.body);
  const extractor: ReadabilityExtractor = options?.readabilityExtractor ?? extractWithReadability;
  let result: ReadabilityResult;
  try {
    result = await extractor(html, fetched.finalUrl);
  } catch (error) {
    if (error instanceof PresentationError) throw error;
    return ingestFail('E502', `не удалось выделить статью из HTML: ${errorMessage(error)}`, { reason: 'readability-failed' });
  }
  const text = typeof result?.text === 'string' ? result.text : '';
  if (text.trim() === '') {
    return ingestFail('E502', 'не удалось извлечь текст из URL: страница пуста или статья не найдена', { reason: 'empty-text' });
  }
  const title = typeof result?.title === 'string' ? result.title.trim() : '';
  return title === '' ? { text } : { text, title };
}

export interface FetchPublicHtmlOptions extends UrlFetchOptions, UrlContentOptions {}

export interface FetchedPublicHtml extends FetchedUrl, UrlContent {}

/**
 * One-call URL ingest used by tests and callers that want ready text:
 * `fetchUrl` (SSRF, redirects, limits, timeout, content type) followed by
 * `extractFetchedContent` (Readability for HTML, as-is for `text/plain`).
 */
export async function fetchPublicHtml(url: string, options?: FetchPublicHtmlOptions): Promise<FetchedPublicHtml> {
  const fetched = await fetchUrl(url, options);
  const contentOptions: UrlContentOptions = options?.readabilityExtractor !== undefined ? { readabilityExtractor: options.readabilityExtractor } : {};
  const content = await extractFetchedContent(fetched, contentOptions);
  return { ...fetched, ...content };
}
