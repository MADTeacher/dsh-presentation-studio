/**
 * T3.3 §4 «url»: SSRF guards, manual redirects, limits, content types and the
 * isolated Playwright Readability. No live network: `fetchImpl` is injected in
 * every fetch test; the one Chromium integration runs over fixture HTML and a
 * loopback HTTP server that must receive zero requests.
 */
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  INGEST_LIMITS,
  PresentationError,
  assertUrlAllowed,
  fetchPublicHtml,
  fetchUrl,
  isPrivateAddress,
  prepareIngest,
  readIngestSection,
} from '@prs/core';
import type { ReadabilityExtractor } from '@prs/core';

import { fixtureSource, htmlResponse, makeTempRoot, responseWith } from './helpers';

type FetchArgs = Parameters<typeof fetch>;
interface FetchCall {
  url: string;
  init: FetchArgs[1];
}

function makeFetch(handler: (url: string, init?: FetchArgs[1]) => Response | Promise<Response>): {
  fetchImpl: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: FetchArgs[0], init?: FetchArgs[1]): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function failure(promise: Promise<unknown>): Promise<PresentationError> {
  try {
    await promise;
  } catch (error) {
    expect(error, 'expected PresentationError').toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('expected rejection');
}

/* -------------------------------------------------------------------------- */
/* isPrivateAddress                                                           */
/* -------------------------------------------------------------------------- */

describe('isPrivateAddress (SSRF address table)', () => {
  const privateAddresses = [
    // IPv4: 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12
    '0.0.0.0', '0.255.255.255', '10.0.0.0', '10.255.255.255', '100.64.0.0', '100.127.255.255',
    '127.0.0.1', '127.255.255.255', '169.254.0.1', '169.254.255.255', '172.16.0.0', '172.31.255.255',
    // 192.0.0/24, 192.0.2/24, 192.168/16, 198.18/15, 198.51.100/24, 203.0.113/24
    '192.0.0.0', '192.0.0.255', '192.0.2.0', '192.0.2.255', '192.168.0.0', '192.168.255.255',
    '198.18.0.0', '198.19.255.255', '198.51.100.0', '198.51.100.255', '203.0.113.0', '203.0.113.255',
    // multicast 224/4, reserved 240/4, broadcast
    '224.0.0.1', '239.255.255.255', '240.0.0.1', '255.255.255.255',
    // IPv6: ::, ::1, fc00::/7, fe80::/10, ff00::/8, IPv4-mapped
    '::', '::1', '0:0:0:0:0:0:0:1', 'fc00::1', 'fdff:ffff::1', 'fe80::1', 'febf::1', 'ff00::1', 'ff02::1',
    '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:192.168.1.1', '::ffff:169.254.169.254',
    '::ffff:7f00:1', '::ffff:c0a8:0101', '[::1]', '[::ffff:127.0.0.1]', 'fe80::1%eth0',
    // Not an IP literal — fail closed
    'example.com', 'not-an-ip', '999.1.1.1', '',
  ];

  const publicAddresses = [
    '1.1.1.1', '8.8.8.8', '9.255.255.255', '11.0.0.0', '93.184.216.34', '100.63.255.255', '100.128.0.0',
    '169.253.255.255', '169.255.0.0', '172.15.255.255', '172.32.0.0', '192.0.1.0', '192.0.3.0',
    '192.167.255.255', '192.169.0.0', '198.17.255.255', '198.20.0.0', '198.51.99.255', '198.51.101.0',
    '203.0.112.255', '203.0.114.0', '223.255.255.255', '2606:4700:4700::1111', '2001:4860:4860::8888',
    '::ffff:8.8.8.8', '::ffff:808:808',
  ];

  it('classifies every blocked private/special range and public unicast addresses', () => {
    for (const address of privateAddresses) expect(isPrivateAddress(address), address).toBe(true);
    for (const address of publicAddresses) expect(isPrivateAddress(address), address).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* assertUrlAllowed                                                           */
/* -------------------------------------------------------------------------- */

describe('assertUrlAllowed (scheme, credentials, localhost, literal IPs, DNS)', () => {
  it('rejects non-http(s) schemes, credentials and malformed URLs with E503', async () => {
    const cases: { url: string; reason: string }[] = [
      { url: 'ftp://example.test/file', reason: 'scheme' },
      { url: 'file:///etc/passwd', reason: 'scheme' },
      { url: 'javascript:alert(1)', reason: 'scheme' },
      { url: 'http://user:pass@example.test/', reason: 'credentials' },
      { url: 'https://user@example.test/', reason: 'credentials' },
      { url: 'not a url', reason: 'invalid-url' },
      { url: '', reason: 'invalid-url' },
    ];
    for (const { url, reason } of cases) {
      const error = await failure(assertUrlAllowed(url, { skipDns: true }));
      expect(error.code, url).toBe('E503');
      expect(error.details?.['reason'], url).toBe(reason);
    }
  });

  it('rejects localhost / *.localhost / *.local and private literal IPs even when DNS is skipped', async () => {
    const blockedHosts = ['http://localhost/', 'http://LOCALHOST./', 'https://api.localhost/x', 'http://printer.local/', 'http://a.b.local/'];
    for (const url of blockedHosts) {
      const error = await failure(assertUrlAllowed(url, { skipDns: true }));
      expect(error.code, url).toBe('E503');
      expect(error.details?.['reason'], url).toBe('blocked-host');
    }
    const blockedIps = [
      'http://127.0.0.1/', 'http://10.0.0.5/', 'http://169.254.169.254/latest/meta-data', 'http://192.168.1.1/',
      'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[fc00::1]/', 'http://[fe80::1]/',
      // WHATWG URL normalises decimal/hex IPv4 forms to dotted quads before the guard sees them.
      'http://2130706433/', 'http://0x7f000001/',
    ];
    for (const url of blockedIps) {
      const error = await failure(assertUrlAllowed(url, { skipDns: true }));
      expect(error.code, url).toBe('E503');
      expect(error.details?.['reason'], url).toBe('blocked-address');
    }
  });

  it('resolves hostnames and rejects when any resolved address is private; DNS errors are E503 dns', async () => {
    const seen: string[] = [];
    const publicLookup = async (host: string) => {
      seen.push(host);
      return [{ address: '93.184.216.34', family: 4 }];
    };
    const ok = await assertUrlAllowed('https://example.test/path', { lookup: publicLookup });
    expect(ok.toString()).toBe('https://example.test/path');
    expect(seen).toEqual(['example.test']);

    const mixed = await failure(assertUrlAllowed('https://evil.example.test/', {
      lookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.7', family: 4 }],
    }));
    expect(mixed.code).toBe('E503');
    expect(mixed.details).toMatchObject({ reason: 'blocked-address', host: 'evil.example.test', address: '10.0.0.7' });

    const v6 = await failure(assertUrlAllowed('https://evil.example.test/', {
      lookup: async () => [{ address: '::1', family: 6 }],
    }));
    expect(v6.code).toBe('E503');
    expect(v6.details).toMatchObject({ reason: 'blocked-address', address: '::1' });

    const dnsFail = await failure(assertUrlAllowed('https://nope.example.test/', {
      lookup: async () => {
        throw new Error('ENOTFOUND');
      },
    }));
    expect(dnsFail.code).toBe('E503');
    expect(dnsFail.details).toEqual({ reason: 'dns', host: 'nope.example.test' });

    const emptyDns = await failure(assertUrlAllowed('https://empty.example.test/', { lookup: async () => [] }));
    expect(emptyDns.code).toBe('E503');
    expect(emptyDns.details).toEqual({ reason: 'dns', host: 'empty.example.test' });
  });

  it('accepts public literal IPs without DNS', async () => {
    expect((await assertUrlAllowed('https://8.8.8.8/x', { skipDns: true })).hostname).toBe('8.8.8.8');
    expect((await assertUrlAllowed('https://[2606:4700:4700::1111]/x', { skipDns: true })).hostname).toBe('[2606:4700:4700::1111]');
  });
});

/* -------------------------------------------------------------------------- */
/* fetchPublicHtml: content types, limits, redirects, timeout, errors          */
/* -------------------------------------------------------------------------- */

const READABILITY_STUB: ReadabilityExtractor = async (html, url) => ({ title: 'Article title', text: `Readability of ${url}: ${html.length} chars` });

describe('fetchUrl / fetchPublicHtml with an injected fetch', () => {
  it('200 HTML → readabilityExtractor receives the HTML and final URL; title is trimmed', async () => {
    const html = '<html><body><article><p>Hello</p></article></body></html>';
    const calls: { html: string; url: string }[] = [];
    const { fetchImpl, calls: fetches } = makeFetch(() => htmlResponse(html));
    const result = await fetchPublicHtml('https://example.test/page', {
      fetchImpl,
      readabilityExtractor: async (receivedHtml, url) => {
        calls.push({ html: receivedHtml, url });
        return { title: '  Readable title  ', text: 'Extracted body.' };
      },
    });
    expect(fetches).toHaveLength(1);
    expect(fetches[0]?.url).toBe('https://example.test/page');
    expect(fetches[0]?.init).toMatchObject({ redirect: 'manual' });
    expect(calls).toEqual([{ html, url: 'https://example.test/page' }]);
    expect(result).toMatchObject({
      finalUrl: 'https://example.test/page',
      mediaType: 'text/html',
      title: 'Readable title',
      text: 'Extracted body.',
    });
    expect(result.body.toString('utf8')).toBe(html);
  });

  it('text/plain is decoded as UTF-8 and never goes through Readability', async () => {
    let readabilityCalls = 0;
    const { fetchImpl } = makeFetch(() => responseWith('Plain body — as is.\r\nSecond line.', 'text/plain; charset=windows-1251'));
    const result = await fetchPublicHtml('https://example.test/raw.txt', {
      fetchImpl,
      readabilityExtractor: async () => {
        readabilityCalls += 1;
        return { text: 'should not be used' };
      },
    });
    expect(readabilityCalls).toBe(0);
    expect(result.mediaType).toBe('text/plain');
    expect(result.text).toBe('Plain body — as is.\r\nSecond line.');
    expect(result.title).toBeUndefined();
    expect(result.finalUrl).toBe('https://example.test/raw.txt');
  });

  it('accepts application/xhtml+xml as HTML', async () => {
    const { fetchImpl } = makeFetch(() => responseWith('<html><body><p>x</p></body></html>', 'application/xhtml+xml; charset=utf-8'));
    const result = await fetchPublicHtml('https://example.test/xhtml', { fetchImpl, readabilityExtractor: READABILITY_STUB });
    expect(result.mediaType).toBe('application/xhtml+xml');
    expect(result.text).toContain('Readability of https://example.test/xhtml');
  });

  it('follows 1–5 redirects (relative and absolute Location), reporting the final URL', async () => {
    const routes: Record<string, () => Response> = {
      '/r0': () => htmlResponse('', 302, { location: '/r1' }),
      '/r1': () => htmlResponse('', 302, { location: 'r2' }),
      '/r2': () => htmlResponse('', 301, { location: 'https://example.test/r3' }),
      '/r3': () => htmlResponse('', 303, { location: '/r4' }),
      '/r4': () => htmlResponse('', 307, { location: '/final' }),
      '/final': () => htmlResponse('<article>done</article>'),
    };
    const { fetchImpl, calls } = makeFetch((url) => {
      const response = routes[new URL(url).pathname];
      if (response === undefined) throw new Error(`unexpected ${url}`);
      return response();
    });
    const result = await fetchPublicHtml('https://example.test/r0', { fetchImpl, readabilityExtractor: READABILITY_STUB });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(['/r0', '/r1', '/r2', '/r3', '/r4', '/final']);
    expect(result.finalUrl).toBe('https://example.test/final');
    expect(result.text).toContain('Readability of https://example.test/final');
  });

  it('>5 redirects → E503 too-many-redirects without fetching the 7th URL', async () => {
    const { fetchImpl, calls } = makeFetch((url) => {
      const match = /^\/hop(\d+)$/.exec(new URL(url).pathname);
      const n = Number(match?.[1] ?? 0);
      return htmlResponse('', 302, { location: `/hop${n + 1}` });
    });
    const error = await failure(fetchPublicHtml('https://example.test/hop0', { fetchImpl, readabilityExtractor: READABILITY_STUB }));
    expect(error.code).toBe('E503');
    expect(error.details).toMatchObject({ reason: 'too-many-redirects', max: 5 });
    expect(calls.map((call) => new URL(call.url).pathname)).toEqual(['/hop0', '/hop1', '/hop2', '/hop3', '/hop4', '/hop5']);
  });

  it('re-validates every hop: a redirect to a private IP, localhost, ftp or credentials is E503 before the next fetch', async () => {
    const cases: { location: string; reason: string }[] = [
      { location: 'http://127.0.0.1/secret', reason: 'blocked-address' },
      { location: 'http://[::1]/secret', reason: 'blocked-address' },
      { location: 'http://localhost/secret', reason: 'blocked-host' },
      { location: 'ftp://example.test/secret', reason: 'scheme' },
      { location: 'http://user:pass@example.test/secret', reason: 'credentials' },
    ];
    for (const { location, reason } of cases) {
      const { fetchImpl, calls } = makeFetch(() => htmlResponse('', 302, { location }));
      const error = await failure(fetchPublicHtml('https://example.test/start', { fetchImpl, readabilityExtractor: READABILITY_STUB }));
      expect(error.code, location).toBe('E503');
      expect(error.details?.['reason'], location).toBe(reason);
      expect(calls, location).toHaveLength(1);
    }
  });

  it('blocked initial URLs never call fetch', async () => {
    const { fetchImpl, calls } = makeFetch(() => htmlResponse('never'));
    for (const [url, reason] of [
      ['ftp://example.test/x', 'scheme'],
      ['http://user:pass@example.test/', 'credentials'],
      ['http://localhost/', 'blocked-host'],
      ['http://127.0.0.1/', 'blocked-address'],
    ] as const) {
      const error = await failure(fetchPublicHtml(url, { fetchImpl, readabilityExtractor: READABILITY_STUB }));
      expect(error.code, url).toBe('E503');
      expect(error.details?.['reason'], url).toBe(reason);
    }
    expect(calls).toHaveLength(0);
  });

  it('non-2xx → E502 http-status; a redirect without Location is also http-status', async () => {
    const { fetchImpl } = makeFetch((url) => {
      const path = new URL(url).pathname;
      if (path === '/500') return responseWith('boom', 'text/html', 500);
      if (path === '/404') return responseWith('missing', 'text/html', 404);
      return htmlResponse('', 301);
    });
    for (const [path, status] of [['/500', 500], ['/404', 404], ['/noloc', 301]] as const) {
      const error = await failure(fetchPublicHtml(`https://example.test${path}`, { fetchImpl, readabilityExtractor: READABILITY_STUB }));
      expect(error.code, path).toBe('E502');
      expect(error.details, path).toEqual({ reason: 'http-status', status });
    }
  });

  it('unsupported or missing Content-Type → E502 unsupported-content-type', async () => {
    const { fetchImpl } = makeFetch((url) => {
      const path = new URL(url).pathname;
      if (path === '/json') return responseWith('{}', 'application/json');
      if (path === '/image') return responseWith('png', 'image/png');
      return new Response(new TextEncoder().encode('no content type'), { status: 200 });
    });
    for (const [path, contentType] of [['/json', 'application/json'], ['/image', 'image/png'], ['/none', null]] as const) {
      const error = await failure(fetchPublicHtml(`https://example.test${path}`, { fetchImpl, readabilityExtractor: READABILITY_STUB }));
      expect(error.code, path).toBe('E502');
      expect(error.details, path).toEqual({ reason: 'unsupported-content-type', contentType });
    }
  });

  it('body larger than MAX_URL_BYTES → E501 url-bytes (streamed, and declared Content-Length checked early)', async () => {
    const max = INGEST_LIMITS.MAX_URL_BYTES;
    const tooBig = 'a'.repeat(max + 1);
    const { fetchImpl } = makeFetch(() => new Response(tooBig, { status: 200, headers: { 'content-type': 'text/html' } }));
    const error = await failure(fetchPublicHtml('https://example.test/big', { fetchImpl, readabilityExtractor: READABILITY_STUB }));
    expect(error.code).toBe('E501');
    expect(error.details).toMatchObject({ limit: 'url-bytes', max });
    expect(Number(error.details?.['actual'])).toBeGreaterThan(max);

    // A declared Content-Length above the limit is rejected before reading the body.
    const tiny = makeFetch(() => new Response('tiny', {
      status: 200,
      headers: { 'content-type': 'text/html', 'content-length': String(max + 1) },
    }));
    const early = await failure(fetchPublicHtml('https://example.test/declared', { fetchImpl: tiny.fetchImpl, readabilityExtractor: READABILITY_STUB }));
    expect(early.code).toBe('E501');
    expect(early.details).toEqual({ limit: 'url-bytes', actual: max + 1, max });
  });

  it('a body of exactly MAX_URL_BYTES is accepted (limit is inclusive)', async () => {
    const max = INGEST_LIMITS.MAX_URL_BYTES;
    const body = 'a'.repeat(max);
    const { fetchImpl } = makeFetch(() => new Response(body, { status: 200, headers: { 'content-type': 'text/plain' } }));
    const result = await fetchPublicHtml('https://example.test/exact', { fetchImpl });
    expect(result.body.length).toBe(max);
    expect(result.text.length).toBe(max);
  });

  it('timeout (AbortSignal) → E502 timeout; abort/network errors are mapped to E502', async () => {
    // A fetch that never resolves on its own and rejects when the guard aborts it.
    const hanging = makeFetch((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })));
    }));
    const started = Date.now();
    const timeout = await failure(fetchPublicHtml('https://example.test/slow', { fetchImpl: hanging.fetchImpl, timeoutMs: 30, readabilityExtractor: READABILITY_STUB }));
    expect(timeout.code).toBe('E502');
    expect(timeout.details).toEqual({ reason: 'timeout' });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(hanging.calls[0]?.init?.signal?.aborted).toBe(true);

    const aborting = makeFetch(() => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });
    const aborted = await failure(fetchUrl('https://example.test/abort', { fetchImpl: aborting.fetchImpl }));
    expect(aborted.code).toBe('E502');
    expect(aborted.details).toEqual({ reason: 'timeout' });

    const network = makeFetch(() => {
      throw new TypeError('fetch failed');
    });
    const failed = await failure(fetchPublicHtml('https://example.test/net', { fetchImpl: network.fetchImpl, readabilityExtractor: READABILITY_STUB }));
    expect(failed.code).toBe('E502');
    expect(failed.details).toEqual({ reason: 'fetch-failed' });
  });

  it('extractor failures and empty results are E502 (readability-failed / empty-text); invalid UTF-8 is E502 invalid-utf8', async () => {
    const { fetchImpl } = makeFetch(() => htmlResponse('<html><body><article><p>x</p></article></body></html>'));
    const throwing = await failure(fetchPublicHtml('https://example.test/a', {
      fetchImpl,
      readabilityExtractor: async () => {
        throw new Error('boom');
      },
    }));
    expect(throwing.code).toBe('E502');
    expect(throwing.details).toEqual({ reason: 'readability-failed' });

    for (const text of ['', '   \n\t ']) {
      const empty = await failure(fetchPublicHtml('https://example.test/a', {
        fetchImpl,
        readabilityExtractor: async () => ({ text }),
      }));
      expect(empty.code).toBe('E502');
      expect(empty.details).toMatchObject({ reason: 'empty-text' });
    }

    const plainEmpty = await failure(fetchPublicHtml('https://example.test/empty', {
      fetchImpl: makeFetch(() => responseWith('  \n', 'text/plain')).fetchImpl,
    }));
    expect(plainEmpty.code).toBe('E502');
    expect(plainEmpty.details).toMatchObject({ reason: 'empty-text' });

    const badPlain = await failure(fetchPublicHtml('https://example.test/bad', {
      fetchImpl: makeFetch(() => new Response(new Uint8Array([0xff, 0xfe, 0x41]), { status: 200, headers: { 'content-type': 'text/plain' } })).fetchImpl,
    }));
    expect(badPlain.code).toBe('E502');
    expect(badPlain.details).toEqual({ reason: 'invalid-utf8' });

    const badHtml = await failure(fetchPublicHtml('https://example.test/bad-html', {
      fetchImpl: makeFetch(() => new Response(new Uint8Array([0x3c, 0xff, 0x3e]), { status: 200, headers: { 'content-type': 'text/html' } })).fetchImpl,
      readabilityExtractor: READABILITY_STUB,
    }));
    expect(badHtml.code).toBe('E502');
    expect(badHtml.details).toEqual({ reason: 'invalid-utf8' });
  });
});

/* -------------------------------------------------------------------------- */
/* Integration: prepareIngest + real Playwright Readability over fixture HTML  */
/* -------------------------------------------------------------------------- */

describe('URL integration: prepareIngest + isolated Playwright Readability (no network)', () => {
  let root = '';
  let decksRoot = '';
  const articleHtml = readFileSync(fixtureSource('article.html'), 'utf8');

  beforeAll(() => {
    root = makeTempRoot('prs-ingest-url-');
    decksRoot = join(root, 'decks');
  });

  afterAll(() => {
    if (root !== '') rmSync(root, { recursive: true, force: true });
  });

  it('extracts the article (no nav/footer/script), caches it and skips Readability on a cache hit', async () => {
    let readabilityCalls = 0;
    const countingExtractor: ReadabilityExtractor = async () => {
      readabilityCalls += 1;
      return { title: 'Injected', text: 'INJECTED BY READABILITY STUB' };
    };
    const url = 'https://example.test/amortized-article';
    const fake = makeFetch(() => htmlResponse(articleHtml));

    // First run: real Playwright/Chromium Readability (no readabilityExtractor injected).
    const startedAt = Date.now();
    const first = await prepareIngest({ source: { kind: 'url', url }, fetchImpl: fake.fetchImpl, decksRoot });
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThan(60_000);
    expect(first.ingestId).toMatch(/^url-[0-9a-f]{16}$/);
    expect(first.cached).toBe(false);
    expect(first.sections.length).toBeGreaterThanOrEqual(1);
    expect(first.sections.every((section) => section.chars > 0 && section.chars <= INGEST_LIMITS.TARGET_SECTION_CHARS)).toBe(true);

    const raw = readFileSync(first.path, 'utf8');
    const doc = JSON.parse(raw) as { source: { kind: string; url: string }; title?: string; sections: { title: string; text: string; chars: number }[]; warnings: string[] };
    expect(doc.source).toEqual({ kind: 'url', url });
    expect(doc.title).toBe('Amortized Analysis of Dynamic Arrays');
    expect(doc.warnings).toEqual([]);

    const read = await readIngestSection({ decksRoot, ingestId: first.ingestId, sectionIdx: 0 });
    expect(read.truncated).toBe(false);
    expect(read.sectionCount).toBe(first.sections.length);
    expect(read.chars).toBe(read.text.length);
    expect(read.totalChars).toBe(read.text.length);

    // The extracted article: real content, no navigation/footer sentinels, no script side effects.
    const text = read.text;
    for (const phrase of [
      'A dynamic array keeps a contiguous buffer whose capacity grows when the buffer becomes full.',
      'The aggregate bound describes a long sequence of operations',
      'In practice engineers choose a growth factor between one and a half and two.',
      'Insert in the middle: linear time because elements shift.',
    ]) {
      expect(text, phrase).toContain(phrase);
    }
    expect(text).not.toContain('NAV_SENTINEL_LINK');
    expect(text).not.toContain('FOOTER_SENTINEL_LINK');
    expect(text).not.toContain('PWNED_BY_SCRIPT');
    expect(text).not.toContain('window.__pwned');
    expect(text).not.toContain('__pwned');
    expect(text).not.toContain('document.addEventListener');
    expect(text).not.toContain('Home');
    expect(text).not.toContain('Topics');

    // Second run with the same HTML: cache hit → Readability is NOT called again.
    const mtimeBefore = statSync(first.path).mtimeMs;
    const cacheBytesBefore = readFileSync(first.path);
    const second = await prepareIngest({ source: { kind: 'url', url }, fetchImpl: fake.fetchImpl, readabilityExtractor: countingExtractor, decksRoot });
    expect(second.cached).toBe(true);
    expect(second.ingestId).toBe(first.ingestId);
    expect(second.path).toBe(first.path);
    expect(second.sections).toEqual(first.sections);
    expect(readabilityCalls).toBe(0);
    expect(statSync(first.path).mtimeMs).toBe(mtimeBefore);
    expect(readFileSync(first.path).equals(cacheBytesBefore)).toBe(true);
    // The network layer still ran (needed to hash the current page), so the final URL is re-derived.
    expect(fake.calls).toHaveLength(2);

    // A changed page gives a new id and runs Readability again (injected stub counts).
    const changedHtml = articleHtml.replace('growth factor between one and a half and two', 'growth ratio between three and four');
    const changed = await prepareIngest({
      source: { kind: 'url', url },
      fetchImpl: makeFetch(() => htmlResponse(changedHtml)).fetchImpl,
      readabilityExtractor: countingExtractor,
      decksRoot,
    });
    expect(changed.cached).toBe(false);
    expect(changed.ingestId).not.toBe(first.ingestId);
    expect(readabilityCalls).toBe(1);
    // The injected stub (not Playwright) produced the second document, so its title is the stub's.
    const changedDoc = JSON.parse(readFileSync(changed.path, 'utf8')) as { title?: string };
    expect(changedDoc.title).toBe('Injected');
  }, 120_000);

  it('does not execute page scripts and makes zero network requests (CSP + route abort, loopback probe)', async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? '');
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('probe');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = (server.address() as AddressInfo).port;
      // The fixture's own script would set window.__pwned, rewrite the lead paragraph and fetch('/exfil');
      // rewrite its fetch to hit the loopback probe, and add an <img> subresource that would also hit it.
      const hostileHtml = articleHtml
        .replace("fetch('/exfil')", `fetch('http://127.0.0.1:${port}/exfil')`)
        .replace('<article>', `<article>\n      <img src="http://127.0.0.1:${port}/pixel.png" alt="tracker">`);
      expect(hostileHtml).toContain(`http://127.0.0.1:${port}/exfil`);
      expect(hostileHtml).toContain(`http://127.0.0.1:${port}/pixel.png`);

      const prepared = await prepareIngest({
        source: { kind: 'url', url: `https://example.test/hostile` },
        fetchImpl: makeFetch(() => htmlResponse(hostileHtml)).fetchImpl,
        decksRoot,
      });
      // Give a (hypothetically unblocked) script or image load time to reach the loopback server.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(requests).toEqual([]);

      const section = await readIngestSection({ decksRoot, ingestId: prepared.ingestId, sectionIdx: 0 });
      expect(section.text).toContain('A dynamic array keeps a contiguous buffer');
      expect(section.text).not.toContain('PWNED_BY_SCRIPT');
      expect(section.text).not.toContain('__pwned');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 120_000);

  it('uses the final URL after redirects as the source key and stores it in source.url', async () => {
    const finalBody = '<article><h1>Moved article</h1><p>This page lives at its new address and has enough text for a stub extractor to accept it as an article body.</p></article>';
    const { fetchImpl } = makeFetch((url) => {
      const path = new URL(url).pathname;
      if (path === '/old') return htmlResponse('', 301, { location: 'https://example.test/new' });
      return htmlResponse(finalBody);
    });
    const extractor: ReadabilityExtractor = async () => ({ title: 'Moved article', text: 'Moved article body text.' });
    const direct = await prepareIngest({ source: { kind: 'url', url: 'https://example.test/new' }, fetchImpl, readabilityExtractor: extractor, decksRoot });
    const redirected = await prepareIngest({ source: { kind: 'url', url: 'https://example.test/old' }, fetchImpl, readabilityExtractor: extractor, decksRoot });
    // Same final URL + same body → the same deterministic id, no matter which URL was requested first.
    expect(redirected.ingestId).toBe(direct.ingestId);
    expect(direct.cached).toBe(false);
    expect(redirected.cached).toBe(true);
    const redirectedDoc = JSON.parse(readFileSync(redirected.path, 'utf8')) as { source: { kind: string; url: string } };
    expect(redirectedDoc.source).toEqual({ kind: 'url', url: 'https://example.test/new' });
    // The id formula uses the final URL as `sourceKey`.
    const bodyHash = createHash('sha256').update(Buffer.from(finalBody, 'utf8')).digest('hex');
    const expectedId = `url-${createHash('sha256').update(`url\nhttps://example.test/new\n${bodyHash}`).digest('hex').slice(0, 16)}`;
    expect(redirected.ingestId).toBe(expectedId);
  });

  it('URL prepare failures leave no cache entry', async () => {
    const before = statSync(decksRoot).mtimeMs;
    const fake = makeFetch(() => responseWith('nope', 'text/html', 500));
    const error = await failure(prepareIngest({ source: { kind: 'url', url: 'https://example.test/failing-page' }, fetchImpl: fake.fetchImpl, decksRoot }));
    expect(error.code).toBe('E502');
    expect(error.details).toEqual({ reason: 'http-status', status: 500 });
    // Only the previous tests' cache directories exist; nothing was written for the failed URL.
    expect(statSync(decksRoot).mtimeMs).toBe(before);
  });
});
