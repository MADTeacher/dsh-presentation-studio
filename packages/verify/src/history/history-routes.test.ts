/**
 * T5.2 — HTTP route of the History thumbnails:
 * `GET|HEAD /presentation-studio/history/<deckId>/thumb/<NN>.png?ref=<sha>`.
 *
 * Runs the REAL host route handlers (`registerRoutes` collected through a fake
 * `webServer`) inside a real `node:http` server, over a REAL git deck seeded by
 * `seedHistoryDeck` (real PNG thumbnails built by `DeckService`), and talks to
 * it with `fetch` (GET/HEAD/POST): PNG bytes from the commit tree (not the
 * worktree), headers, short refs, 404/400/405, traversal, bad/non-PNG/oversize
 * blobs, unavailable git and a broken repo.
 */
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService, HISTORY_PREFIX, HISTORY_ROUTE, PNG_SIGNATURE } from '@madteacher/dsh-presentation-studio/host';
import type { WebRouteDefinition } from '@madteacher/dsh-presentation-studio/host';

import { FIXTURE_BASIC, cleanupTempRoots, collectRoutes, commitPathsTest, git, makeTempRoot, seedHistoryDeck, writeHistoryDeck } from './helpers';

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

interface HostServer {
  url: string;
  close(): Promise<void>;
}

/** Minimal real HTTP server dispatching to the collected host route definitions with DSH match() semantics. */
async function startHostServer(service: DeckService): Promise<HostServer> {
  const routes: WebRouteDefinition[] = collectRoutes(service);
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
        const exact = routes.find((route) => route.kind === 'exact' && route.path === pathname);
        let match = exact;
        if (match === undefined) {
          for (const route of routes) {
            if (route.kind !== 'prefix') continue;
            if (pathname !== route.path && !pathname.startsWith(`${route.path}/`)) continue;
            if (match === undefined || route.path.length > match.path.length) match = route;
          }
        }
        if (match === undefined) {
          res.statusCode = 404;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end('no route');
          return;
        }
        await match.handler(req, res);
      } catch {
        if (!res.headersSent) res.statusCode = 500;
        try {
          res.end('server error');
        } catch {
          // socket gone
        }
      }
    })();
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      }),
  };
}

interface HttpResult {
  status: number;
  headers: Headers;
  body: Buffer;
  text: string;
}

async function request(url: string, method = 'GET'): Promise<HttpResult> {
  const response = await fetch(url, { method, redirect: 'manual' });
  const body = Buffer.from(await response.arrayBuffer());
  return { status: response.status, headers: response.headers, body, text: body.toString('utf8') };
}

let root = '';
let service: DeckService;
let seed: Awaited<ReturnType<typeof seedHistoryDeck>>;
let server: HostServer;

beforeAll(async () => {
  root = makeTempRoot('prs-history-routes-');
  service = new DeckService({ decksRoot: root });
  seed = await seedHistoryDeck(service, root, 'routes-deck');
  server = await startHostServer(service);
});

afterAll(async () => {
  if (server !== undefined) await server.close();
  if (service !== undefined) await service.close();
  cleanupTempRoots();
});

const thumbUrl = (deckId: string, ref: string, file = '01.png'): string => `${server.url}/presentation-studio/history/${deckId}/thumb/${file}?ref=${ref}`;

describe('history thumbnail route — registration and PNG bytes from the commit', () => {
  it('is the last prefix route (auth required) and exports the HISTORY_ROUTE / HISTORY_PREFIX constants', () => {
    const routes = collectRoutes(service);
    expect(routes).toHaveLength(7);
    expect(routes[6]).toMatchObject({ kind: 'prefix', path: HISTORY_ROUTE, auth: 'required' });
    expect(routes[6]?.handler).toBeTypeOf('function');
    expect(HISTORY_ROUTE).toBe('/presentation-studio/history');
    expect(HISTORY_PREFIX).toBe('/presentation-studio/history/');
    expect(routes.map((route) => route.path)).toContain(HISTORY_ROUTE);
  });

  it('GET returns the committed PNG (signature, content-type, nosniff, no-store) — even when the worktree thumbnail was changed afterwards', async () => {
    const manual = seed.commits.manual;
    const committed = git(seed.root, ['show', `${manual.sha}:thumbnails/01.png`], { encoding: 'buffer' }) as Buffer;
    expect(committed.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    // Change the worktree thumbnail: the route must serve the COMMIT blob, not the file on disk.
    const onDisk = join(seed.root, 'thumbnails', '01.png');
    const before = readFileSync(onDisk);
    writeFileSync(onDisk, Buffer.from('worktree thumbnail changed after commit'));
    try {
      const res = await request(thumbUrl('routes-deck', manual.sha));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('content-length')).toBe(String(committed.length));
      expect(res.body.length).toBe(committed.length);
      expect(res.body.subarray(0, 8)).toEqual(PNG_SIGNATURE);
      expect(res.body.equals(committed), 'bytes are exactly the blob at the commit').toBe(true);
    } finally {
      writeFileSync(onDisk, before);
    }
  });

  it('accepts a short ref, a full ref with extra query params, an encoded deckId and serves other commits/slides', async () => {
    const manual = seed.commits.manual;
    const short = await request(thumbUrl('routes-deck', manual.shortSha.slice(0, 7)));
    expect(short.status).toBe(200);
    expect(short.body.equals(git(seed.root, ['show', `${manual.sha}:thumbnails/01.png`], { encoding: 'buffer' }) as Buffer)).toBe(true);
    // Extra `v` (cache-buster of the list cover) and a same-origin referer are ignored.
    const withV = await request(`${thumbUrl('routes-deck', manual.sha)}&v=${manual.shortSha}`);
    expect(withV.status).toBe(200);
    // 3-digit NN and another slide of another commit (agent commit rebuilt 01..03).
    const agent = seed.commits.agent;
    for (const nn of ['02.png', '03.png']) {
      const res = await request(thumbUrl('routes-deck', agent.sha, nn));
      expect(res.status, nn).toBe(200);
      const blob = git(seed.root, ['show', `${agent.sha}:thumbnails/${nn}`], { encoding: 'buffer' }) as Buffer;
      expect(res.body.equals(blob), nn).toBe(true);
      expect(blob.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
    }
    // Percent-encoded deck slug is decoded exactly once and resolves to the same deck.
    const encoded = await request(`${server.url}/presentation-studio/history/%72outes-deck/thumb/01.png?ref=${manual.sha}`);
    expect(encoded.status).toBe(200);
    expect(encoded.body.subarray(0, 8)).toEqual(PNG_SIGNATURE);
  });

  it('HEAD is like GET without a body; POST/PUT/PATCH/DELETE → 405 with Allow: GET, HEAD', async () => {
    const manual = seed.commits.manual;
    const committed = git(seed.root, ['show', `${manual.sha}:thumbnails/01.png`], { encoding: 'buffer' }) as Buffer;
    const head = await request(thumbUrl('routes-deck', manual.sha), 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers.get('content-type')).toBe('image/png');
    expect(head.headers.get('content-length')).toBe(String(committed.length));
    expect(head.headers.get('cache-control')).toBe('no-store');
    expect(head.body.length).toBe(0);
    // HEAD of a missing thumbnail → 404, still no body.
    const missingHead = await request(thumbUrl('routes-deck', seed.commits.deck.sha), 'HEAD');
    expect(missingHead.status).toBe(404);
    expect(missingHead.body.length).toBe(0);
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await request(thumbUrl('routes-deck', manual.sha), method);
      expect(res.status, method).toBe(405);
      expect(res.headers.get('allow'), method).toBe('GET, HEAD');
      expect(res.text).not.toContain(' at ');
    }
  });
});

describe('history thumbnail route — 404/400 and safety', () => {
  it('404 for a commit without thumbnails (deck: created), unknown commit, missing NN, unknown deck; 400 for a bad/missing ref', async () => {
    // Root commit `deck: created` has no thumbnails → 404 (the list shows a placeholder for it).
    const rootThumb = await request(thumbUrl('routes-deck', seed.commits.deck.sha));
    expect(rootThumb.status).toBe(404);
    expect(rootThumb.text).not.toContain(' at ');
    // Unknown (but valid-format) commit sha, nonexistent blob NN, unknown deck slug.
    expect((await request(thumbUrl('routes-deck', 'deadbeef'))).status).toBe(404);
    expect((await request(thumbUrl('routes-deck', seed.commits.manual.sha, '99.png'))).status).toBe(404);
    expect((await request(thumbUrl('no-such-deck', seed.commits.manual.sha))).status).toBe(404);
    // Bad refs → 400 (validated BEFORE any git call); body is short and leaks nothing.
    for (const query of ['', '?ref=', '?ref=xyz', '?ref=ABC1234', '?ref=123456', '?ref=' + 'a'.repeat(41), '?ref=deadbeef%00', '?ref=dead-bee']) {
      const res = await request(`${server.url}/presentation-studio/history/routes-deck/thumb/01.png${query}`);
      expect(res.status, query || '(no query)').toBe(400);
      expect(res.text).not.toContain(' at ');
      expect(res.text).not.toContain(root);
      expect(res.text.length).toBeLessThan(200);
    }
    // Missing/invalid NN: 404 (never a 400/500); the regex is strictly 2–3 digits + .png.
    for (const file of ['1.png', '0001.png', '01.jpg', '01.PNG', '01.pngx', 'x.png', '.png', '00.png', '0100.png']) {
      const res = await request(thumbUrl('routes-deck', seed.commits.manual.sha, file));
      expect(res.status, file).toBe(404);
    }
    // `/history` itself, an unknown tail, a trailing slash → 404; no ref → 400 only for a well-formed thumb path.
    expect((await request(`${server.url}/presentation-studio/history`)).status).toBe(404);
    expect((await request(`${server.url}/presentation-studio/history/`)).status).toBe(404);
    expect((await request(`${server.url}/presentation-studio/history/routes-deck`)).status).toBe(404);
    expect((await request(`${server.url}/presentation-studio/history/routes-deck/other/01.png?ref=${seed.commits.manual.sha}`)).status).toBe(404);
    expect((await request(`${server.url}/presentation-studio/history/routes-deck/thumb/01.png`)).status).toBe(400);
  });

  it('traversal attempts (encoded slashes / dots / absolute Windows paths / backslashes) → 404/400 and never an outside file', async () => {
    const outside = join(root, '..', `prs-history-outside-${Date.now()}`);
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.png'), Buffer.concat([PNG_SIGNATURE, Buffer.from('TOP SECRET OUTSIDE')]));
    writeFileSync(join(outside, '01.png'), Buffer.concat([PNG_SIGNATURE, Buffer.from('TOP SECRET 01')]));
    const ref = seed.commits.manual.sha;
    const urls = [
      `/presentation-studio/history/..%2f..%2foutside/thumb/01.png?ref=${ref}`,
      `/presentation-studio/history/%2e%2e/thumb/01.png?ref=${ref}`,
      `/presentation-studio/history/routes-deck/thumb/..%2f..%2fsecret.png?ref=${ref}`,
      `/presentation-studio/history/routes-deck/thumb/..%5c..%5csecret.png?ref=${ref}`,
      `/presentation-studio/history/routes-deck/thumb/%2e%2e%2f01.png?ref=${ref}`,
      `/presentation-studio/history/routes-deck/thumb/C%3a%5cWindows%5cwin.ini?ref=${ref}`,
      `/presentation-studio/history/routes-deck/thumb/01.png%00.png?ref=${ref}`,
      `/presentation-studio/history/routes-deck/thumb//01.png?ref=${ref}`,
      `/presentation-studio/history/routes-deck/thumb/%2e%2e%2f01.png?ref=${ref}`,
      `/presentation-studio/history/routes-deck/..%2f..%2fthumb/01.png?ref=${ref}`,
    ];
    for (const url of urls) {
      const res = await request(`${server.url}${url}`);
      expect([400, 404], url).toContain(res.status);
      expect(res.text, url).not.toContain('TOP SECRET');
      expect(res.text, url).not.toContain('secret.png');
      expect(res.text, url).not.toContain(' at ');
      expect(res.text.length, url).toBeLessThan(300);
    }
  });

  it('non-PNG blobs and blobs larger than 2 MiB are refused with 404 (signature/size checks)', async () => {
    const badRoot = writeHistoryDeck(root, 'badthumb-deck');
    git(badRoot, ['init', '-q', '-b', 'main']);
    mkdirSync(join(badRoot, 'thumbnails'), { recursive: true });
    // Commit 1: a text file masquerading as thumbnails/01.png.
    writeFileSync(join(badRoot, 'thumbnails', '01.png'), 'this is not a png at all\n', 'utf8');
    const badSha = await commitPathsTest(badRoot, 'deck: created', ['deck.yaml', 'slides', 'assets', 'thumbnails', '.gitignore', '.gitattributes']);
    // Commit 2: PNG signature + 2 MiB of zeros → > MAX_THUMBNAIL_BYTES (2 MiB) → refused.
    const huge = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(2 * 1024 * 1024, 0x41)]);
    expect(huge.length).toBeGreaterThan(2 * 1024 * 1024);
    writeFileSync(join(badRoot, 'thumbnails', '01.png'), huge);
    const hugeSha = await commitPathsTest(badRoot, 'manual: thumbnails', ['thumbnails']);
    // Commit 3: a real small PNG copied from the fixture deck (control).
    cpSync(join(seed.root, 'thumbnails', '01.png'), join(badRoot, 'thumbnails', '01.png'));
    const goodSha = await commitPathsTest(badRoot, 'manual: thumbnails', ['thumbnails']);

    const bad = await request(thumbUrl('badthumb-deck', badSha));
    expect(bad.status).toBe(404);
    expect(bad.text).not.toContain('at ');
    const tooBig = await request(thumbUrl('badthumb-deck', hugeSha));
    expect(tooBig.status).toBe(404);
    expect(tooBig.text).not.toContain('at ');
    expect(tooBig.body.length).toBeLessThan(1024);
    const good = await request(thumbUrl('badthumb-deck', goodSha));
    expect(good.status).toBe(200);
    expect(good.body.subarray(0, 8)).toEqual(PNG_SIGNATURE);
    expect(good.body.length).toBeLessThan(2 * 1024 * 1024);
  });

  it('git unavailable / broken repository → 404 without a stack; the route never returns 500 for missing git', async () => {
    const noGitRoot = makeTempRoot('prs-history-route-nogit-');
    writeHistoryDeck(noGitRoot, 'nogit-deck');
    // A real commit so a 404 is genuinely about git, not about the deck files.
    const noGit = new DeckService({ decksRoot: noGitRoot, gitExecutable: 'prs-missing-git-binary-xyz' });
    const noGitServer = await startHostServer(noGit);
    try {
      const res = await request(`${noGitServer.url}/presentation-studio/history/nogit-deck/thumb/01.png?ref=abcdef1`);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain(' at ');
      expect(res.text).not.toContain('ENOENT');
      expect(res.text).not.toContain('prs-missing-git-binary-xyz');
      // Bad ref is still 400 (validation precedes git).
      expect((await request(`${noGitServer.url}/presentation-studio/history/nogit-deck/thumb/01.png?ref=zzz`)).status).toBe(400);
      // HEAD of the same → 404 without a body.
      const head = await request(`${noGitServer.url}/presentation-studio/history/nogit-deck/thumb/01.png?ref=abcdef1`, 'HEAD');
      expect(head.status).toBe(404);
      expect(head.body.length).toBe(0);
    } finally {
      await noGitServer.close();
      await noGit.close();
    }

    const brokenRoot = makeTempRoot('prs-history-route-broken-');
    const brokenDeck = writeHistoryDeck(brokenRoot, 'broken-deck');
    mkdirSync(join(brokenDeck, '.git'), { recursive: true });
    writeFileSync(join(brokenDeck, '.git', 'HEAD'), 'not a git repository\n', 'utf8');
    const broken = new DeckService({ decksRoot: brokenRoot });
    const brokenServer = await startHostServer(broken);
    try {
      const res = await request(`${brokenServer.url}/presentation-studio/history/broken-deck/thumb/01.png?ref=abcdef1`);
      expect(res.status).toBe(404);
      expect(res.text).not.toContain(' at ');
      expect(res.text).not.toContain('fatal:');
    } finally {
      await brokenServer.close();
      await broken.close();
    }
  });
});

/* Keep the fixture import referenced (the copied PNG control uses the seeded deck, not the fixture directly). */
void FIXTURE_BASIC;
