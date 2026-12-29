/* global document, globalThis */
/*
 * T5.5 — actual screenshot runner (executed by `history-shots.mjs` through
 * `history-shots.vitest.config.ts`; NOT part of `test:history`/`verify`).
 * Real dist/client.js + real host (`runUiCommand`) + real git temp deck + real
 * HTTP stand with real commit thumbnails. Writes the T5.5 states × 2 viewports
 * into docs/reports/img/stage-5/T5.5 with the REAL DSH light theme tokens
 * (`./dsh-light-theme.mjs` → the same PAGE_STAND_HTML as the browser tests).
 *
 * T5.5 additions: hi-res compare renders (`thumbnails/large/01.png`, 1280 px,
 * produced by the real `renderSlide({png:true,width:1280})` for both branches and
 * committed as `manual: thumbnails` service commits) → 07/07b/08 show readable
 * slide text in the zoom; editor-page shots 17/18/19 (slide selected, canvas
 * editing pill + edit hint, Code tab); every screenshot waits until the visible
 * thumbnails are loaded and `decode()`d (m4: no blank frames).
 *
 * Main session (seed history): history list/diff, restore confirm/done,
 * variants, compare (+diff), compare zoom overlay, git-busy lock, external
 * notice, git unavailable. Second session (60 commits + 2 service commits):
 * service group/detail, «Показать ещё» states, error + external notices at the
 * same time, detached HEAD.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import {
  REPO_ROOT,
  cleanupTempRoots,
  commitPathsTest,
  git,
  gitText,
  makeTempRoot,
  openHistoryStand,
  seedHistoryDeck,
  startHistoryStandServer,
  ui,
  waitFor,
} from '../src/history/helpers';

const OUT = join(REPO_ROOT, 'docs', 'reports', 'img', 'stage-5', 'T5.5');
const SIZES = [
  { w: 1280, h: 800 },
  { w: 1440, h: 900 },
];
const DECK_ID = 'shots-deck';
const UX_DECK_ID = 'shots-ux-deck';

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

/* --------------------------------------------------------------- helpers -- */

async function waitPage(page, label, predicate, timeoutMs = 40_000) {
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
  page.evaluate(({ sel, attrName }) => {
    const el = document.querySelector(sel);
    return el ? el.getAttribute(attrName) : null;
  }, { sel: selector, attrName: name });
const widthsImgs = (page, selector) =>
  page.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((img) => Number(img.naturalWidth)), selector);
const notice = async (page, part) => (await texts(page, '.prs-notice')).some((text) => text.includes(part));
const firstCommitSha = (page) =>
  page.evaluate(() => {
    const el = document.querySelector('.prs-commit');
    return el ? String(el.getAttribute('data-sha') || '') : '';
  });
const shadowHas = (page, selector) =>
  page.evaluate((sel) => {
    const host = document.querySelector('.prs-shadow-host');
    return !!(host && host.shadowRoot && host.shadowRoot.querySelector(sel));
  }, selector);
const titleCentre = (page) =>
  page.evaluate(() => {
    const host = document.querySelector('.prs-shadow-host');
    const el = host && host.shadowRoot ? host.shadowRoot.querySelector('[data-id="title"], h2') : null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
const shadowText = (page) =>
  page.evaluate(() => {
    const host = document.querySelector('.prs-shadow-host');
    return host && host.shadowRoot ? String(host.shadowRoot.textContent || '') : '';
  });

async function shot(page, name, scrollTo = null) {
  const files = [];
  for (const size of SIZES) {
    await page.setViewportSize({ width: size.w, height: size.h });
    await page.waitForTimeout(350);
    // Deterministic framing per viewport: the inspector is its own scroll container; a
    // viewport resize does not re-align a partly visible detail/confirmation, so scroll
    // explicitly to the state's focus element before the capture.
    await page.evaluate((target) => {
      const aside = document.querySelector('.prs-inspector');
      if (!aside) return;
      if (!target) {
        aside.scrollTop = 0;
        return;
      }
      const el = document.querySelector(target);
      if (!el) return;
      const ar = aside.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      if (target === '.prs-history-confirm') aside.scrollTop += er.bottom - ar.bottom + 16;
      else aside.scrollTop += er.top - ar.top - 8;
    }, scrollTo);
    await page.waitForTimeout(180);
    // T5.5 m4: never capture blank thumbnail frames — wait until every visible <img> is loaded AND decode()d.
    await page.evaluate(async () => {
      const imgs = Array.from(document.querySelectorAll('img'));
      for (const img of imgs) {
        const r = img.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        if (r.bottom < 0 || r.top > window.innerHeight || r.right < 0 || r.left > window.innerWidth) continue;
        if (!img.complete) {
          await new Promise((resolve) => {
            img.addEventListener('load', resolve, { once: true });
            img.addEventListener('error', resolve, { once: true });
            setTimeout(resolve, 4000);
          });
        }
        try {
          if (typeof img.decode === 'function') await img.decode();
        } catch {
          /* a 404 cover is swapped for the placeholder by onError */
        }
      }
    });
    await page.waitForTimeout(120);
    const file = join(OUT, `${name}-${size.w}x${size.h}.png`);
    await page.screenshot({ path: file });
    expect(existsSync(file), `screenshot ${file}`).toBe(true);
    expect(statSync(file).size, `screenshot ${file} is > 10 KB`).toBeGreaterThan(10 * 1024);
    files.push(file);
  }
  console.log(`history-shots: ${name} → ${files.map((file) => file.split(/[\\/]/).pop()).join(', ')}`);
}

async function openDeck(page, service, server, options) {
  await openHistoryStand(page, service, server, options);
  await waitPage(page, 'deck list', async () => (await count(page, '.prs-deck')) > 0);
  await page.click('.prs-deck');
  await waitPage(page, 'first slide', async () => (await count(page, '.prs-shadow-host')) > 0 && (await texts(page, '.prs-slide-title')).join(' ').includes('Why algorithms matter'));
}

/**
 * T5.5 M1: renders `why-algorithms` at 1280 px through the real host (`renderSlide png:true`,
 * the same engine call `slide_render` uses), stores it as `thumbnails/large/01.png` and commits
 * it as a `manual: thumbnails` service commit of the current branch. Both compare sides get
 * their OWN hi-res render (the variant zoom shows the variant text).
 */
async function commitLargeThumb(service, deckRoot, deckId) {
  const out = await service.renderSlide({ deckId, slideId: 'why-algorithms', png: true, width: 1280 });
  if (!out || out.ok !== true || typeof out.pngPath !== 'string') {
    throw new Error('large compare render failed: ' + JSON.stringify(out).slice(0, 240));
  }
  mkdirSync(join(deckRoot, 'thumbnails', 'large'), { recursive: true });
  writeFileSync(join(deckRoot, 'thumbnails', 'large', '01.png'), readFileSync(out.pngPath));
  return commitPathsTest(deckRoot, 'manual: thumbnails', ['thumbnails']);
}

/* ------------------------------------------------------------------ test -- */

describe('T5.5 history screenshots (stand, real dist + real host + real git, live DSH light theme)', () => {
  it('writes T5.5 states × {1280x800, 1440x900} into docs/reports/img/stage-5/T5.5', async () => {
    execFileSync(process.execPath, [join(REPO_ROOT, 'packages', 'plugin-dsh', 'scripts', 'build-client.mjs')], { cwd: REPO_ROOT, stdio: 'pipe' });
    const clientCode = readFileSync(join(REPO_ROOT, 'packages', 'plugin-dsh', 'dist', 'client.js'), 'utf8');
    expect(clientCode.length).toBeGreaterThan(200_000);
    browser = await browserModule.chromium.launch({ headless: true });

    const root = makeTempRoot('prs-history-shots-');
    const service = new DeckService({ decksRoot: root, manualDebounceMs: 60_000, externalQuietMs: 100 });
    const seed = await seedHistoryDeck(service, root, DECK_ID);
    // Enable versioning AFTER the seed writes (so the watcher baseline is the seed state) and BEFORE the page opens the deck.
    service.versioning.enable();
    const server = await startHistoryStandServer(service, { clientCode });
    const deckRoot = join(root, DECK_ID);
    let page = null;
    try {
      page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(error instanceof Error ? error.message : String(error)));
      await openDeck(page, service, server, { viewport: { width: 1280, height: 800 } });

      // 17..19 — editor-page states in the live DSH light palette (T4.7a/T4.7b key shots): selected slide,
      // canvas editing (pill «Правка в канве…» + edit hint), Code tab (CodeMirror fills the inspector).
      const titleAt = await titleCentre(page);
      expect(titleAt).not.toBeNull();
      await page.mouse.click(titleAt.x, titleAt.y);
      await waitPage(page, 'title selected', async () => await shadowHas(page, '.prs-selected'));
      await page.waitForTimeout(350);
      await shot(page, '17-editor-slides-selected');
      await page.mouse.dblclick(titleAt.x, titleAt.y);
      await waitPage(page, 'canvas editing pill', async () => (await count(page, '.prs-save-status-editing')) === 1 && (await attr(page, '.prs-canvas-hints', 'data-hint-mode')) === 'editing');
      await page.waitForTimeout(300);
      await shot(page, '18-editor-editing');
      await page.keyboard.press('Escape');
      await waitPage(page, 'editing exited', async () => (await count(page, '.prs-save-status-editing')) === 0);
      await page.waitForTimeout(300);
      await page.click('#prs-tab-code');
      await waitPage(page, 'code tab editor', async () => (await count(page, '.cm-editor')) === 1 && (await count(page, '.cm-content .cm-line')) >= 5);
      await page.waitForTimeout(700);
      await shot(page, '19-editor-code');
      await page.click('#prs-tab-slides');
      await page.waitForTimeout(450);

      // 01 — history list: badges, real covers; root is the «Создание деки» anchor; commits are «Коммиты».
      await page.click('#prs-tab-history');
      await waitPage(page, 'history list', async () => (await count(page, '.prs-commit')) >= 5 && (await count(page, '.prs-variant')) >= 1);
      await waitPage(page, 'covers', async () => {
        const widths = await widthsImgs(page, '.prs-commit-thumb img');
        return widths.length === 4 && widths.every((w) => w > 0) && (await count(page, '.prs-commit-thumb-missing')) === 1;
      });
      await page.waitForTimeout(350);
      await shot(page, '01-history-list');

      // 02 — history diff: select the agent commit; changed slide, before/after thumbnails, unified diff.
      await page.click('.prs-commit[data-source="agent"]');
      await waitPage(page, 'agent diff', async () => (await count(page, '.prs-diff-row')) >= 5);
      await waitPage(page, 'diff thumbnails', async () => {
        const widths = await widthsImgs(page, '.prs-changed-thumb-frame img');
        return widths.length === 2 && widths.every((w) => w > 0);
      });
      await page.waitForTimeout(350);
      await shot(page, '02-history-diff', '.prs-history-detail');

      // 03 — restore confirmation (M2): target subject + shortSha, full scope, focus on «Отмена», main CTA disabled.
      await page.click(`.prs-commit[data-sha="${seed.commits.manual.sha}"]`);
      await waitPage(page, 'manual detail', async () => (await count(page, '.prs-diff-row')) >= 5 && (await count(page, '.prs-history-return-btn')) === 1);
      await page.click('.prs-history-return-btn');
      await waitPage(page, 'restore confirm', async () => (await count(page, '.prs-history-confirm')) === 1);
      await page.waitForTimeout(350);
      await shot(page, '03-restore-confirm', '.prs-history-confirm');

      // 04 — restore done: confirm; restore: commit on top, notice with target/scope, focus on the notice, canvas = target.
      await page.click('.prs-restore-confirm');
      await waitPage(page, 'restore commit', async () => (await gitText(deckRoot, ['log', '-1', '--format=%s'])).startsWith('restore: ') && (await notice(page, 'Слайды возвращены к')));
      const restoreSha = gitText(deckRoot, ['rev-parse', 'HEAD']);
      await waitPage(page, 'restore listed', async () => (await firstCommitSha(page)) === restoreSha);
      await waitPage(page, 'canvas restored', async () => {
        const text = await shadowText(page);
        return text.includes('and so does clarity') && !text.includes('grows much faster');
      });
      await page.waitForTimeout(450);
      await shot(page, '04-restore-done');

      // T5.5 M1: main's own hi-res compare render (restored content) as a service commit on main.
      await commitLargeThumb(service, deckRoot, DECK_ID);
      await page.click('.prs-history-refresh');
      await waitPage(page, 'large thumb on main listed', async () => (await count(page, '.prs-history-service-toggle')) >= 1);
      await page.waitForTimeout(1400);

      // 05 — variants: create variant/alt through the inline form, then reopen the form with «beta» typed.
      await page.click('.prs-variant-new');
      await page.waitForSelector('#prs-variant-name-input');
      await page.fill('#prs-variant-name-input', 'alt');
      await page.click('.prs-variant-create');
      await waitPage(page, 'variant created', async () => (await notice(page, 'Создан вариант variant/alt.')) && (await attr(page, '.prs-variant[data-branch="variant/alt"]', 'aria-current')) === 'true');
      await page.click('.prs-variant-new');
      await page.waitForSelector('#prs-variant-name-input');
      await page.fill('#prs-variant-name-input', 'beta');
      await waitPage(page, 'create form open', async () => (await count(page, '.prs-variant-form')) === 1 && (await page.evaluate(() => String(document.querySelector('.prs-variant-branch')?.textContent || ''))).includes('variant/beta'));
      await page.waitForTimeout(350);
      await shot(page, '05-variants');

      // 06 — variant-switched: edit 01-bullets on variant/alt (+ commit), then switch main → variant/alt.
      await page.click('.prs-variant-cancel');
      const got = await ui(service, 'prs_slide_source_get', { deckId: DECK_ID, slideId: 'why-algorithms' });
      expect(got.ok).toBe(true);
      const variantSource = String(got.source).replace(
        'An algorithm is a finite sequence of unambiguous steps',
        'VARIANT ONLY: an algorithm is a finite sequence of unambiguous steps',
      );
      expect(variantSource).not.toBe(got.source);
      const put = await ui(service, 'prs_slide_source_put', { deckId: DECK_ID, slideId: 'why-algorithms', source: variantSource, baseHash: got.hash });
      expect(put.ok).toBe(true);
      await service.versioning.flushManual(DECK_ID);
      const variantTip = await waitFor(
        () => (gitText(deckRoot, ['log', '-1', '--format=%s']) === 'manual: 01-bullets' && gitText(deckRoot, ['symbolic-ref', '--short', 'HEAD']) === 'variant/alt' ? gitText(deckRoot, ['rev-parse', 'variant/alt']) : false),
        'variant edit commit',
        20_000,
      );
      await page.click('.prs-history-refresh');
      await waitPage(page, 'variant commit listed', async () => (await firstCommitSha(page)) === variantTip);

      // T5.5 M1: variant's own hi-res compare render (VARIANT ONLY text) as a service commit on variant/alt.
      await commitLargeThumb(service, deckRoot, DECK_ID);
      await page.click('.prs-history-refresh');
      await waitPage(page, 'variant hi-res thumb listed', async () => Number((await attr(page, '.prs-history-service-toggle', 'data-service-count')) || '0') >= 2);
      await waitPage(page, 'variant source tip unchanged', async () => (await firstCommitSha(page)) === variantTip);
      await page.waitForTimeout(1400);

      await page.click('.prs-variant-switch[data-switch-branch="main"]');
      await waitPage(page, 'switched to main', async () => await notice(page, 'Открыта ветка main.'));
      await page.waitForTimeout(400);
      await page.click('.prs-variant-switch[data-switch-branch="variant/alt"]');
      await waitPage(page, 'switched to variant', async () => await notice(page, 'Открыта ветка variant/alt.'));
      await waitPage(page, 'variant canvas', async () => (await shadowText(page)).includes('VARIANT ONLY'));
      await waitPage(page, 'variant history', async () => (await firstCommitSha(page)) === variantTip);
      await page.waitForTimeout(450);
      await shot(page, '06-variant-switched');

      // 07 — compare (M1): auto-runs on open; A∪B select, base/current labels, two real thumbnails + text diff.
      await page.click('.prs-compare-open');
      await waitPage(page, 'compare auto result', async () =>
        (await count(page, '.prs-compare-form')) === 1 &&
        (await count(page, '.prs-compare-side')) === 2 &&
        (await count(page, '.prs-compare-img')) === 2 &&
        (await count(page, '.prs-compare-diff')) === 1,
      );
      await waitPage(page, 'compare thumbnails', async () => {
        const widths = await widthsImgs(page, '.prs-compare-img');
        return widths.length === 2 && widths.every((w) => w >= 960);
      });
      await page.waitForTimeout(350);
      await shot(page, '07-compare');
      await shot(page, '07b-compare-diff', '.prs-compare-diff');
      // 08 — compare zoom (M1): full-size overlay with the real image.
      await page.click('.prs-compare-zoom[data-zoom-side="b"]');
      await waitPage(page, 'compare zoom overlay', async () => (await count(page, '.prs-history-overlay')) === 1);
      await waitPage(page, 'zoom image', async () => {
        const widths = await widthsImgs(page, '.prs-history-overlay-img');
        return widths.length === 1 && widths[0] >= 960;
      });
      await page.waitForTimeout(350);
      await shot(page, '08-compare-zoom');
      await page.keyboard.press('Escape');
      await waitPage(page, 'zoom closed', async () => (await count(page, '.prs-history-overlay')) === 0);
      await page.waitForTimeout(250);

      // 09 — git-busy-locked (MIN-3): banner above the whole work area + amber dot + readOnly canvas/editor.
      await page.evaluate((deckId) => {
        globalThis.__prsPageStand.setState({ gitBusy: { deckId, action: 'switch', at: Date.now() } });
      }, DECK_ID);
      await waitPage(page, 'gitBusy banner', async () => (await count(page, '.prs-git-busy-banner')) === 1 && (await attr(page, '.prs-shadow-host', 'aria-disabled')) === 'true');
      await waitPage(page, 'history disabled', async () => (await attr(page, '.prs-history-refresh', 'disabled')) !== null && (await attr(page, '.prs-variant-switch', 'disabled')) !== null);
      await page.waitForTimeout(350);
      await shot(page, '09-git-busy-locked');
      await page.evaluate(() => {
        globalThis.__prsPageStand.setState({ gitBusy: null });
      });
      await waitPage(page, 'gitBusy cleared', async () => (await count(page, '.prs-git-busy-banner')) === 0);
      await page.waitForTimeout(300);

      // 10 — external-notice (separate slot).
      if ((await count(page, '.prs-compare-form')) > 0) await page.click('.prs-compare-cancel');
      const freePath = join(deckRoot, 'slides', '03-free.html');
      const freeText = readFileSync(freePath, 'utf8');
      const changedFree = freeText.replace('Algorithm analysis toolkit', 'Algorithm analysis toolkit — external watcher edit');
      expect(changedFree).not.toBe(freeText);
      writeFileSync(freePath, changedFree, 'utf8');
      const externalSha = await waitFor(
        () => {
          const head = gitText(deckRoot, ['rev-parse', 'HEAD']);
          return gitText(deckRoot, ['log', '-1', '--format=%s']) === 'external: 03-free' && head !== variantTip ? head : false;
        },
        'watcher external commit',
        25_000,
      );
      const externalShort = gitText(deckRoot, ['rev-parse', '--short', 'HEAD']);
      await page.evaluate(
        ({ deckId, sha, short }) => {
          globalThis.__prsPageStand.setState({ externalChange: { deckId, files: ['slides/03-free.html'], commit: sha, commitShort: short, at: Date.now() } });
        },
        { deckId: DECK_ID, sha: externalSha, short: externalShort },
      );
      await waitPage(page, 'external notice', async () => await notice(page, 'Файлы деки изменены вне Presentation Studio'));
      await waitPage(page, 'external listed', async () => (await firstCommitSha(page)) === externalSha);
      await page.waitForTimeout(450);
      await shot(page, '10-external-notice');
      expect(pageErrors).toEqual([]);
      await page.close();
      page = null;

      // 11 — git-unavailable: a fresh page whose state reports git.available=false → degradation block (one retry).
      const page2 = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const errors2 = [];
      page2.on('pageerror', (error) => errors2.push(error instanceof Error ? error.message : String(error)));
      try {
        await openDeck(page2, service, server, {
          viewport: { width: 1280, height: 800 },
          initialState: { git: { available: false, error: 'E411: git не найден или не запускается' } },
        });
        await page2.click('#prs-tab-history');
        await waitPage(page2, 'degradation block', async () => (await count(page2, '.prs-history-degraded')) === 1);
        await page2.waitForTimeout(450);
        await shot(page2, '11-git-unavailable');
        expect(errors2).toEqual([]);
      } finally {
        await page2.close();
      }
      await server.close();
      await service.close();

      /* ====================================================================== */
      /* Second session: 60 commits, 2 service commits, two notices, detached.  */
      /* ====================================================================== */
      const rootB = makeTempRoot('prs-history-shots-ux-');
      const serviceB = new DeckService({ decksRoot: rootB, manualDebounceMs: 60_000, externalQuietMs: 100 });
      const seedB = await seedHistoryDeck(serviceB, rootB, UX_DECK_ID);
      const deckRootB = join(rootB, UX_DECK_ID);
      // Two real `manual: thumbnails` service commits + one content commit + 52 notes = 60 commits total.
      writeFileSync(join(deckRootB, 'thumbnails', '01.png'), readFileSync(join(deckRootB, 'thumbnails', '02.png')));
      await commitPathsTest(deckRootB, 'manual: thumbnails', ['thumbnails']);
      const freePathB = join(deckRootB, 'slides', '03-free.html');
      writeFileSync(freePathB, readFileSync(freePathB, 'utf8') + '\n<!-- service scenario content -->\n', 'utf8');
      await commitPathsTest(deckRootB, 'manual: 03-free', ['slides/03-free.html']);
      writeFileSync(join(deckRootB, 'thumbnails', '02.png'), readFileSync(join(deckRootB, 'thumbnails', '03.png')));
      await commitPathsTest(deckRootB, 'manual: thumbnails', ['thumbnails']);
      const notes = join(deckRootB, 'assets', 'notes.txt');
      for (let i = 1; i <= 52; i += 1) {
        writeFileSync(notes, `note ${i}\n`, 'utf8');
        await commitPathsTest(deckRootB, `manual: note ${i}`, ['assets/notes.txt']);
      }
      expect(gitText(deckRootB, ['rev-list', '--count', 'HEAD'])).toBe('60');
      serviceB.versioning.enable();
      const serverB = await startHistoryStandServer(serviceB, { clientCode });
      const pageB = await browser.newPage({ viewport: { width: 1280, height: 800 } });
      const errorsB = [];
      pageB.on('pageerror', (error) => errorsB.push(error instanceof Error ? error.message : String(error)));
      try {
        await openDeck(pageB, serviceB, serverB, { viewport: { width: 1280, height: 800 } });
        await pageB.click('#prs-tab-history');
        await waitPage(pageB, 'first page 50 of 60', async () => (await count(pageB, '.prs-commit')) === 50 && (await count(pageB, '.prs-variant')) >= 1);
        // 14 — «Показать ещё»: 50 of ≥51 with the button at the end of the list, and the indicator.
        await pageB.waitForTimeout(400);
        await shot(pageB, '14-show-more', '.prs-history-more');
        await shot(pageB, '14b-show-more-indicator', '.prs-history-pagination');
        await pageB.click('.prs-history-more');
        // 60 commits total, 2 of them service (collapsed) → 58 visible source rows.
        await waitPage(pageB, 'all 60 loaded', async () => (await count(pageB, '.prs-commit')) === 58 && (await count(pageB, '.prs-history-more')) === 0);
        await pageB.waitForTimeout(400);
        await shot(pageB, '14c-show-more-loaded', '.prs-history-pagination');

        // 12 — service commits: collapsed group toggled open (2 subdued rows with the «Служебный» badge).
        await waitPage(pageB, 'service toggle', async () => (await count(pageB, '.prs-history-service-toggle')) === 1);
        await pageB.click('.prs-history-service-toggle');
        await waitPage(pageB, 'service rows', async () => (await count(pageB, '.prs-commit-service')) === 2);
        await pageB.waitForTimeout(400);
        await shot(pageB, '12-service-list', '.prs-history-service-block');

        // 13 — service detail: «Только миниатюры…» note, disabled return, raw subject in the detail.
        const serviceEntries = (await waitFor(() => {
          const entries = gitText(deckRootB, ['log', '--format=%H%x09%s']).split(/\r?\n/).map((line) => {
            const [sha = '', subject = ''] = line.split('\t');
            return { sha, subject };
          });
          const found = entries.filter((entry) => entry.subject === 'manual: thumbnails');
          return found.length === 2 ? found : false;
        }, 'service entries', 10_000));
        const olderService = serviceEntries[1];
        await pageB.click(`.prs-commit[data-sha="${olderService.sha}"]`);
        await waitPage(pageB, 'service detail', async () => (await count(pageB, '.prs-service-note')) === 1 && (await count(pageB, '.prs-history-detail')) === 1);
        await waitPage(pageB, 'service detail loaded', async () => (await attr(pageB, '.prs-history-return-btn', 'disabled')) !== null);
        await pageB.waitForTimeout(400);
        await shot(pageB, '13-service-detail', '.prs-history-detail');

        // 15 — two notices at once: a real error notice (switch to a branch deleted behind the UI → E413)
        // followed by an external watcher change — both stay visible in their own slots.
        expect((await ui(serviceB, 'prs_variant_create', { deckId: UX_DECK_ID, name: 'gone', switch: false })).ok).toBe(true);
        await pageB.click('.prs-history-refresh');
        await waitPage(pageB, 'gone variant listed', async () => (await count(pageB, '.prs-variant-switch[data-switch-branch="variant/gone"]')) === 1);
        git(deckRootB, ['branch', '-D', 'variant/gone']);
        await pageB.click('.prs-variant-switch[data-switch-branch="variant/gone"]');
        await waitPage(pageB, 'error notice', async () => (await count(pageB, '.prs-notice-error')) === 1);
        const freeTextB = readFileSync(freePathB, 'utf8');
        writeFileSync(freePathB, freeTextB.replace('Algorithm analysis toolkit', 'Algorithm analysis toolkit — external watcher edit'), 'utf8');
        const externalShaB = await waitFor(
          () => {
            const head = gitText(deckRootB, ['rev-parse', 'HEAD']);
            return gitText(deckRootB, ['log', '-1', '--format=%s']) === 'external: 03-free' && head !== seedB.commits.external.sha ? head : false;
          },
          'watcher external commit B',
          25_000,
        );
        const externalShortB = gitText(deckRootB, ['rev-parse', '--short', 'HEAD']);
        await pageB.evaluate(
          ({ deckId, sha, short }) => {
            globalThis.__prsPageStand.setState({ externalChange: { deckId, files: ['slides/03-free.html'], commit: sha, commitShort: short, at: Date.now() } });
          },
          { deckId: UX_DECK_ID, sha: externalShaB, short: externalShortB },
        );
        await waitPage(pageB, 'both notices', async () => (await count(pageB, '.prs-notice-error')) === 1 && (await count(pageB, '.prs-external-notice')) === 1);
        // The list may already contain the external commit (auto-refresh on the externalChange poll) or be
        // just behind it; if it is not there after a short grace period, press «Обновить» once and look for
        // the exact sha anywhere in the source rows (a service commit never hides a source commit).
        const listedShasB = () =>
          pageB.evaluate(() => Array.from(document.querySelectorAll('.prs-commit')).map((el) => String(el.getAttribute('data-sha') || '')));
        await pageB.waitForTimeout(900);
        if (!(await listedShasB()).includes(externalShaB)) {
          await pageB.click('.prs-history-refresh');
          await pageB.waitForTimeout(800);
        }
        await waitPage(pageB, 'external listed B', async () => (await listedShasB()).includes(externalShaB), 45_000);
        await pageB.waitForTimeout(450);
        await shot(pageB, '15-two-notices');

        // 16 — detached HEAD: «не на ветке» chip + hint, create variant disabled, switch buttons still enabled.
        // Dismiss both notices first so the detached state is shown cleanly.
        await pageB.evaluate(() => {
          document.querySelectorAll('.prs-notice-error .prs-btn, .prs-external-notice .prs-btn').forEach((button) => button.click());
        });
        await waitPage(pageB, 'notices dismissed', async () => (await count(pageB, '.prs-notice')) === 0);
        git(deckRootB, ['checkout', '-q', '--detach', 'HEAD']);
        await pageB.click('.prs-history-refresh');
        await waitPage(pageB, 'detached chip', async () => (await texts(pageB, '.prs-history-branch-chip')).some((text) => text.trim() === 'не на ветке'));
        await waitPage(pageB, 'detached note', async () => (await count(pageB, '.prs-history-detached-note')) === 1 && (await attr(pageB, '.prs-variant-new', 'disabled')) !== null);
        await pageB.waitForTimeout(450);
        // Scroll to the top so the «не на ветке» chip in the header is visible next to the hint.
        await shot(pageB, '16-detached');
        expect(errorsB).toEqual([]);
      } finally {
        await pageB.close();
        await serverB.close();
        await serviceB.close();
      }
    } finally {
      if (page !== null) {
        try {
          await page.close();
        } catch {
          /* already closed */
        }
      }
      try {
        await server.close();
      } catch {
        /* already closed (second session started) */
      }
      try {
        await service.close();
      } catch {
        /* already closed */
      }
    }
    console.log(`history-shots: OK → ${OUT}`);
  });
});
