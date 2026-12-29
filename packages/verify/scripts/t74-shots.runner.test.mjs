/* global document */
/*
 * T7.4 — actual screenshot runner (executed by `t74-shots.mjs` through
 * `t74-shots.vitest.config.ts`; NOT part of `test:history`/`npm run verify`).
 *
 * Writes the T7.4 states into `docs/reports/img/stage-7/T7.4/` from the REAL
 * `dist/client.js` + REAL host (`runUiCommand`, `DeckService`, real git) on the
 * full-page stand with the live DSH light theme tokens (`PAGE_STAND_HTML`):
 *
 *   01-selection-frame-tokens  — selected title framed by `--dsw-alias-brand-primary`
 *                                (live light #0f1115 → computed rgb(15, 17, 21));
 *   02-editing-frame-tokens    — active contenteditable framed by the success-token
 *                                mix (computed color(srgb 0.11098 0.560784 0.282745));
 *   03-compare-grid-hires      — compare main ↔ variant/alt with REAL 1280 px renders
 *                                (both `<img>` naturalWidth = 1280, URLs `…/01-large.png`);
 *   04-compare-zoom-hires      — zoom overlay at 1440×900 with the same 1280 px image;
 *   05-compare-zoom-hires-1280 — zoom overlay at 1280×800.
 *
 * No manual seeding of large thumbnails: `seedHistoryDeck` calls the real
 * `openDeck`/`commitSource`, and the T7.4 host build writes `thumbnails/large/**`
 * itself; the variant edit is committed through `service.commitSource('agent')`.
 * The runner asserts the committed large files, the computed frame colours and
 * the loaded image widths (red if the host stops building the 1280 px set or the
 * frames fall back to literals).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import {
  REPO_ROOT,
  cleanupTempRoots,
  gitText,
  makeTempRoot,
  openHistoryStand,
  seedHistoryDeck,
  startHistoryStandServer,
  ui,
} from '../src/history/helpers';

const OUT = join(REPO_ROOT, 'docs', 'reports', 'img', 'stage-7', 'T7.4');
const DECK_ID = 't74-hires-deck';

const browserModule = await import('playwright');
let browser = null;
let pageErrors = [];

beforeAll(() => {
  mkdirSync(OUT, { recursive: true });
});

afterAll(async () => {
  if (browser !== null) await browser.close();
  cleanupTempRoots();
});

/* ------------------------------------------------------------------ helpers -- */

async function waitPage(page, label, predicate, timeoutMs = 60_000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last === true) return;
    } catch (error) {
      last = error;
    }
    await page.waitForTimeout(50);
  }
  throw new Error(`waitPage timed out: ${label} (last=${JSON.stringify(last)})`);
}

const count = (page, selector) => page.evaluate((sel) => document.querySelectorAll(sel).length, selector);
const texts = (page, selector) =>
  page.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((el) => String(el.textContent || '')), selector);
const attr = (page, selector, name) =>
  page.evaluate(
    ({ sel, attrName }) => {
      const el = document.querySelector(sel);
      return el ? el.getAttribute(attrName) : null;
    },
    { sel: selector, attrName: name },
  );
const widthsImgs = (page, selector) =>
  page.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((img) => Number(img.naturalWidth)), selector);
const shadowHas = (page, selector) =>
  page.evaluate((sel) => {
    const host = document.querySelector('.prs-shadow-host');
    return !!(host && host.shadowRoot && host.shadowRoot.querySelector(sel));
  }, selector);

/** Computed outline colour of the first shadow-DOM node matching `selector`. */
const outlineColor = (page, selector) =>
  page.evaluate((sel) => {
    const host = document.querySelector('.prs-shadow-host');
    const root = host && host.shadowRoot ? host.shadowRoot : null;
    const node = root ? root.querySelector(sel) : null;
    return node ? getComputedStyle(node).outlineColor : null;
  }, selector);

/** Centre of `[data-id="title"]` inside the shadow root (canvas coordinates in the page). */
const titleCentre = (page) =>
  page.evaluate(() => {
    const host = document.querySelector('.prs-shadow-host');
    const el = host && host.shadowRoot ? host.shadowRoot.querySelector('[data-id="title"]') : null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });

/** Waits until every `<img>` is loaded and decoded, sets the viewport, writes the PNG, checks its size. */
async function shot(page, name, size = { w: 1440, h: 900 }) {
  await page.setViewportSize({ width: size.w, height: size.h });
  await page.waitForTimeout(300);
  await page.evaluate(async () => {
    const imgs = Array.from(document.querySelectorAll('img'));
    for (const img of imgs) {
      if (img.complete && img.naturalWidth > 0) {
        try {
          if (typeof img.decode === 'function') await img.decode();
        } catch {
          /* a 404 cover is swapped for the placeholder by onError */
        }
      }
    }
  });
  await page.waitForTimeout(180);
  const file = join(OUT, `${name}-${size.w}x${size.h}.png`);
  await page.screenshot({ path: file });
  expect(existsSync(file), `screenshot ${file}`).toBe(true);
  expect(statSync(file).size, `screenshot ${file} is > 10 KB`).toBeGreaterThan(10 * 1024);
  console.log(`t74-shots: ${name} → ${file.split(/[\\/]/).pop()} (${Math.round(statSync(file).size / 1024)} KB)`);
}

/* -------------------------------------------------------------------- test -- */

describe('T7.4 screenshots: token frames + hi-res compare/zoom with real 1280 px renders', () => {
  it('writes the T7.4 states into docs/reports/img/stage-7/T7.4', async () => {
    execFileSync(process.execPath, [join(REPO_ROOT, 'packages', 'plugin-dsh', 'scripts', 'build-client.mjs')], {
      cwd: REPO_ROOT,
      stdio: 'pipe',
    });
    const clientCode = readFileSync(join(REPO_ROOT, 'packages', 'plugin-dsh', 'dist', 'client.js'), 'utf8');
    expect(clientCode.length).toBeGreaterThan(200_000);
    browser = await browserModule.chromium.launch({ headless: true });

    const root = makeTempRoot('prs-t74-shots-');
    const service = new DeckService({ decksRoot: root, manualDebounceMs: 60_000, externalQuietMs: 100 });
    const seed = await seedHistoryDeck(service, root, DECK_ID);
    service.versioning.enable();

    // The real host build already wrote + committed the 1280 px renders on main
    // (no stand-only seeding as in T5.5): manual:/agent: commits carry them.
    const largeIn = (ref) =>
      gitText(seed.root, ['ls-tree', '-r', '--name-only', ref, '--', 'thumbnails/large'])
        .trim()
        .split(/\r?\n/)
        .filter((line) => line !== '');
    expect(largeIn('main')).toEqual(['thumbnails/large/01.png', 'thumbnails/large/02.png', 'thumbnails/large/03.png']);

    // Variant/alt: edit the bullets slide and commit through the real service → the
    // variant gets its OWN hi-res render of 01-bullets (`thumbnails/large/01.png`).
    expect((await ui(service, 'prs_variant_create', { deckId: DECK_ID, name: 'alt' })).ok).toBe(true);
    const got = await ui(service, 'prs_slide_source_get', { deckId: DECK_ID, slideId: 'why-algorithms' });
    expect(got.ok).toBe(true);
    const variantSource = String(got.source).replace(
      'Correctness always matters more than cleverness',
      'VARIANT HI-RES: correctness always matters more than cleverness',
    );
    expect(variantSource).not.toBe(got.source);
    const put = await ui(service, 'prs_slide_source_put', {
      deckId: DECK_ID,
      slideId: 'why-algorithms',
      source: variantSource,
      baseHash: got.hash,
    });
    expect(put.ok).toBe(true);
    const committed = await service.commitSource(DECK_ID, 'agent', { description: 'variant hi-res edit' });
    expect(committed).toMatchObject({ committed: true, subject: 'agent: variant hi-res edit' });
    expect(largeIn('variant/alt')).toEqual(['thumbnails/large/01.png', 'thumbnails/large/02.png', 'thumbnails/large/03.png']);
    // Switch main ↔ variant/alt through the real commands (rebuilds views and commits pending bookkeeping).
    expect((await ui(service, 'prs_variant_switch', { deckId: DECK_ID, branch: 'main' })).ok).toBe(true);
    expect((await ui(service, 'prs_variant_switch', { deckId: DECK_ID, branch: 'variant/alt' })).ok).toBe(true);

    const server = await startHistoryStandServer(service, { clientCode });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error instanceof Error ? error.message : String(error)));
    let serviceClosed = false;
    try {
      await openHistoryStand(page, service, server, { viewport: { width: 1440, height: 900 } });
      await waitPage(page, 'deck list', async () => (await count(page, '.prs-deck')) > 0);
      await page.click('.prs-deck');
      await waitPage(
        page,
        'first slide',
        async () => (await count(page, '.prs-shadow-host')) > 0 && (await texts(page, '.prs-slide-title')).join(' ').includes('Why algorithms matter'),
      );

      // 01 — selection frame: brand token → live light #0f1115 → computed rgb(15, 17, 21).
      const title = await titleCentre(page);
      expect(title).not.toBeNull();
      await page.mouse.click(title.x, title.y);
      await waitPage(page, 'title selected', async () => await shadowHas(page, '.prs-selected'));
      const selectedColor = await outlineColor(page, '.prs-selected');
      console.log('t74-shots: selection outline =', selectedColor);
      expect(selectedColor).toBe('rgb(15, 17, 21)');
      await page.waitForTimeout(350);
      await shot(page, '01-selection-frame-tokens');

      // 02 — editing frame: success-token mix → computed color(srgb 0.11098 0.560784 0.282745).
      await page.mouse.dblclick(title.x, title.y);
      await waitPage(
        page,
        'canvas editing',
        async () => (await count(page, '.prs-save-status-editing')) === 1 && (await attr(page, '.prs-canvas-hints', 'data-hint-mode')) === 'editing',
      );
      await page.waitForTimeout(300);
      // NB: `.prs-editing` alone matches the slide root (`.prs-slide.prs-editing`, outline none);
      // the framed editable is the active `[data-id].prs-editing` (the title element here).
      const editingColor = await outlineColor(page, '[data-id="title"].prs-editing');
      console.log('t74-shots: editing outline =', editingColor);
      expect(editingColor).toBe('color(srgb 0.11098 0.560784 0.282745)');
      await shot(page, '02-editing-frame-tokens');
      await page.keyboard.press('Escape');
      await waitPage(page, 'editing exited', async () => (await count(page, '.prs-save-status-editing')) === 0);
      await page.waitForTimeout(350);

      // 03 — compare main ↔ variant/alt: both sides load the real 1280 px renders.
      await page.click('#prs-tab-history');
      await waitPage(page, 'history list', async () => (await count(page, '.prs-commit')) >= 4 && (await count(page, '.prs-variant')) >= 1);
      await page.waitForTimeout(500);
      await page.click('.prs-compare-open');
      await waitPage(
        page,
        'compare auto result',
        async () =>
          (await count(page, '.prs-compare-form')) === 1 &&
          (await count(page, '.prs-compare-side')) === 2 &&
          (await count(page, '.prs-compare-img')) === 2 &&
          (await count(page, '.prs-compare-diff')) === 1,
      );
      await waitPage(page, 'compare hi-res thumbs', async () => {
        const widths = await widthsImgs(page, '.prs-compare-img');
        return widths.length === 2 && widths.every((w) => w >= 1200);
      });
      const compareWidths = await widthsImgs(page, '.prs-compare-img');
      const compareSrcs = await page.evaluate(() =>
        Array.from(document.querySelectorAll('.prs-compare-img')).map((img) => String(img.currentSrc || img.src || '')),
      );
      console.log('t74-shots: compare naturalWidth =', JSON.stringify(compareWidths), 'urls =', compareSrcs.map((src) => src.replace(/^https?:\/\/[^/]+/, '')).join(' , '));
      expect(compareWidths).toEqual([1280, 1280]);
      expect(compareSrcs).toHaveLength(2);
      // In the history seed deck `why-algorithms` is slide 01 (`01-bullets.html`) → its large render is 01-large.png.
      expect(compareSrcs.every((src) => src.includes('01-large.png'))).toBe(true);
      await page.waitForTimeout(350);
      await shot(page, '03-compare-grid-hires');

      // 04 — zoom overlay with the same 1280 px image (side B = variant/alt).
      await page.click('.prs-compare-zoom[data-zoom-side="b"]');
      await waitPage(page, 'compare zoom overlay', async () => (await count(page, '.prs-history-overlay')) === 1);
      await waitPage(page, 'zoom hi-res image', async () => {
        const widths = await widthsImgs(page, '.prs-history-overlay-img');
        return widths.length === 1 && widths[0] >= 1200;
      });
      const zoomWidths = await widthsImgs(page, '.prs-history-overlay-img');
      const zoomSrc = await page.evaluate(() => {
        const img = document.querySelector('.prs-history-overlay-img');
        return img ? String(img.currentSrc || img.src || '') : '';
      });
      console.log('t74-shots: zoom naturalWidth =', zoomWidths[0], 'url =', zoomSrc.replace(/^https?:\/\/[^/]+/, ''));
      expect(zoomWidths).toEqual([1280]);
      expect(zoomSrc).toContain('01-large.png');
      await page.waitForTimeout(400);
      await shot(page, '04-compare-zoom-hires');
      await shot(page, '05-compare-zoom-hires', { w: 1280, h: 800 });
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
      if (!serviceClosed) {
        serviceClosed = true;
        await service.close();
      }
    }
  });
});
