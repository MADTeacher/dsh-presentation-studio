/**
 * T5.2 — full-page browser test on the REAL `dist/client.js` + REAL host
 * (`runUiCommand`) + REAL git temp deck with REAL PNG thumbnails over a real
 * local HTTP stand (`startHistoryStandServer` / `openHistoryStand`).
 *
 * Scenarios (criterion 9):
 *  1. History tab: seed commits with source badges, real covers (naturalWidth > 0;
 *     the root `deck: created` has no thumbnails → placeholder), 340 px inspector
 *     invariant on Slides/Code/History, CodeMirror NOT recreated across
 *     «Слайды → Код → История → Код», changed slide diff rows in the DOM;
 *  2. restore: inline confirmation (cancel then confirm) → `restore:` commit in
 *     `git log`, files on disk + canvas content match the target, notice shown,
 *     the new commit appears in the list, `export/` untouched;
 *  3. variants: create via the inline form, edit + commit on `variant/alt`,
 *     switch to `main` (base content + base history), switch back (variant edit
 *     is there), compare → two real thumbnails with A/B labels;
 *  4. gitBusy in the polled state → banner, read-only canvas + editor, disabled
 *     toolbar/history buttons, CodeMirror still mounted; clearing unlocks;
 *  5. external change (real watcher commit + `externalChange` in state) → notice
 *     with files + `external: <short>`, list refresh, no duplicate notice;
 *  6. git unavailable: `git.available=false` in state and a real E411 command
 *     failure → the «git недоступен…» degradation block, no crash.
 *
 * Chromium is required (`npm run setup:browser`); the test fails (never skips)
 * if it cannot start. No `test.skip`.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from '../editor/build-once.helper';
import {
  REPO_ROOT,
  catFile,
  cleanupTempRoots,
  commitPathsTest,
  git,
  gitText,
  logEntries,
  makeTempRoot,
  openHistoryStand,
  seedHistoryDeck,
  startHistoryStandServer,
  statusPorcelain,
  ui,
  waitFor,
  writeHistoryDeck,
  type HistoryEnvelope,
  type HistoryStandServer,
  type PgPage,
} from './helpers';

// T5.6: file budget 300 s → 360 s (slowest non-overridden test measured 228 s
// under two parallel full verify runs). The restore test overrides its own
// budget: 600 s (measured 239.4 s = 40 %); see the comment at that test.
vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');

interface PwBrowser {
  newPage(options?: { viewport?: { width: number; height: number } }): Promise<PgPage>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}
const playwright = (await import('playwright')) as unknown as PwApi;

let browser: PwBrowser | undefined;
let clientCode = '';

beforeAll(async () => {
  await ensureClientBuilt();
  clientCode = readFileSync(DIST_FILE, 'utf8');
  expect(clientCode.length).toBeGreaterThan(200_000);
  try {
    browser = await playwright.chromium.launch({ headless: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для history-page.browser.test.ts не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  cleanupTempRoots();
});

/* -------------------------------------------------------------------------- */
/* Small page helpers (structural DOM face; verify has no DOM lib)             */
/* -------------------------------------------------------------------------- */

async function count(page: PgPage, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<unknown> } };
    return w.document.querySelectorAll(sel).length;
  }, selector);
}

async function textOf(page: PgPage, selector: string): Promise<string> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as {
      document: { querySelector(s: string): { textContent: string | null } | null };
    };
    const el = w.document.querySelector(sel);
    return el ? String(el.textContent || '') : '';
  }, selector);
}

async function allTexts(page: PgPage, selector: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as {
      document: { querySelectorAll(s: string): ArrayLike<{ textContent: string | null }> };
    };
    return Array.from(w.document.querySelectorAll(sel)).map((el) => String(el.textContent || ''));
  }, selector);
}

async function attrOf(page: PgPage, selector: string, attr: string): Promise<string | null> {
  return page.evaluate(
    ({ sel, name }) => {
      const w = globalThis as unknown as { document: { querySelector(s: string): { getAttribute(n: string): string | null } | null } };
      const el = w.document.querySelector(sel);
      return el ? el.getAttribute(name) : null;
    },
    { sel: selector, name: attr },
  );
}

async function hasClassInShadow(page: PgPage, selector: string): Promise<boolean> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as {
      document: { querySelector(s: string): { shadowRoot: { querySelector(s: string): unknown } | null } | null };
    };
    const host = w.document.querySelector('.prs-shadow-host');
    return !!(host && host.shadowRoot && host.shadowRoot.querySelector(sel));
  }, selector);
}

async function shadowText(page: PgPage): Promise<string> {
  return page.evaluate(() => {
    const w = globalThis as unknown as {
      document: { querySelector(s: string): { shadowRoot: { textContent: string | null } | null } | null };
    };
    const host = w.document.querySelector('.prs-shadow-host');
    return host && host.shadowRoot ? String(host.shadowRoot.textContent || '') : '';
  });
}

async function naturalWidths(page: PgPage, selector: string): Promise<number[]> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as {
      document: { querySelectorAll(s: string): ArrayLike<{ naturalWidth: number }> };
    };
    return Array.from(w.document.querySelectorAll(sel)).map((img) => Number(img.naturalWidth));
  }, selector);
}

async function commitShas(page: PgPage): Promise<string[]> {
  return page.evaluate(() => {
    const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<{ getAttribute(n: string): string | null }> } };
    return Array.from(w.document.querySelectorAll('.prs-commit')).map((el) => String(el.getAttribute('data-sha') || ''));
  });
}

async function attrList(page: PgPage, selector: string, name: string): Promise<string[]> {
  return page.evaluate(
    ({ sel, attr }) => {
      const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<{ getAttribute(n: string): string | null }> } };
      return Array.from(w.document.querySelectorAll(sel)).map((el) => {
        const value = el.getAttribute(attr);
        return value === null ? '<none>' : value;
      });
    },
    { sel: selector, attr: name },
  );
}

async function valueOf(page: PgPage, selector: string): Promise<string> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as { document: { querySelector(s: string): { value?: string | null } | null } };
    const el = w.document.querySelector(sel);
    return el && typeof el.value === 'string' ? el.value : '';
  }, selector);
}

/** T5.4 focus checks: tag/id/classes/data-notice of the active element. */
async function activeElementInfo(page: PgPage): Promise<{ tag: string; id: string; cls: string; notice: string | null }> {
  return page.evaluate(() => {
    const w = globalThis as unknown as {
      document: { activeElement: { tagName?: string; id?: string; className?: unknown; getAttribute?: (n: string) => string | null } | null };
    };
    const el = w.document.activeElement;
    if (!el) return { tag: '', id: '', cls: '', notice: null };
    return {
      tag: String(el.tagName || ''),
      id: String(el.id || ''),
      cls: typeof el.className === 'string' ? el.className : '',
      notice: typeof el.getAttribute === 'function' ? el.getAttribute('data-notice') : null,
    };
  });
}

async function setStandState(page: PgPage, patch: Record<string, unknown>): Promise<void> {
  await page.evaluate((next) => {
    const w = globalThis as unknown as { __prsPageStand: { setState(state: Record<string, unknown>): void } };
    w.__prsPageStand.setState(next);
  }, patch);
}

async function widths(page: PgPage): Promise<{ inspector: number; frame: number }> {
  return page.evaluate(() => {
    const w = globalThis as unknown as {
      document: { querySelector(s: string): { getBoundingClientRect(): { width: number } } | null };
    };
    const inspector = w.document.querySelector('.prs-inspector');
    const frame = w.document.querySelector('.prs-canvas-frame');
    return { inspector: inspector ? inspector.getBoundingClientRect().width : 0, frame: frame ? frame.getBoundingClientRect().width : 0 };
  });
}

interface StandCtx {
  root: string;
  deckId: string;
  service: DeckService;
  server: HistoryStandServer;
  page: PgPage;
  pageErrors: string[];
  consoleErrors: string[];
}

interface OpenOptions {
  deckId?: string;
  seed?: 'heavy' | 'light' | 'none';
  gitExecutable?: string;
  initialState?: Record<string, unknown>;
  viewport?: { width: number; height: number };
  /** T5.4: extra git commits / checkout BEFORE versioning is enabled and the page opens (no watcher races). */
  prepare?: (service: DeckService, root: string, deckId: string) => Promise<void> | void;
}

/**
 * Fresh temp root + service + (heavy|light|none) deck seed + stand server + page.
 * The deck is opened through the page's own deck list button (`prs_deck_open`).
 * Versioning is enabled AFTER the heavy seed (the watcher must not see the seed
 * writes as external edits) and BEFORE the page opens the deck.
 */
async function openDeckStand(options: OpenOptions = {}): Promise<StandCtx> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  const deckId = options.deckId ?? 'history-browser';
  const root = makeTempRoot('prs-history-browser-');
  const service = new DeckService({
    decksRoot: root,
    // The tests call `flushManual` explicitly (no debounce race); external quiet is short for the watcher scenario.
    manualDebounceMs: 60_000,
    externalQuietMs: 100,
    ...(options.gitExecutable !== undefined ? { gitExecutable: options.gitExecutable } : {}),
  });
  const seed = options.seed ?? 'heavy';
  if (seed === 'heavy') await seedHistoryDeck(service, root, deckId);
  else if (seed === 'light') {
    const { seedHistoryLight } = await import('./helpers');
    await seedHistoryLight(root, deckId);
  } else writeHistoryDeck(root, deckId);
  if (typeof options.prepare === 'function') await options.prepare(service, root, deckId);
  service.versioning.enable();
  const server = await startHistoryStandServer(service, { clientCode });
  const page = await browser.newPage({ viewport: options.viewport ?? { width: 1280, height: 800 } });
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error instanceof Error ? error.message : String(error)));
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await openHistoryStand(page, service, server, {
    viewport: options.viewport ?? { width: 1280, height: 800 },
    ...(options.initialState !== undefined ? { initialState: options.initialState } : {}),
  });
  await waitForPage(page, 'deck list', () => page.evaluate(() => {
    const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<unknown> } };
    return w.document.querySelectorAll('.prs-deck').length > 0;
  }));
  await page.click('.prs-deck');
  await waitForPage(page, 'first slide rendered', async () => (await count(page, '.prs-shadow-host')) > 0 && (await textOf(page, '.prs-slide-title')).includes('Why algorithms matter'));
  return { root, deckId, service, server, page, pageErrors, consoleErrors };
}

async function closeStand(ctx: StandCtx): Promise<void> {
  try {
    await ctx.page.close();
  } catch {
    /* already closed */
  }
  await ctx.server.close();
  await ctx.service.close();
}

/** Opens the History tab and waits for the seeded commits + variants. */
async function openHistoryTab(ctx: StandCtx, expectedCommits = 5): Promise<void> {
  await ctx.page.click('#prs-tab-history');
  await waitForPage(ctx.page, 'history tab active', async () => (await attrOf(ctx.page, '#prs-tab-history', 'aria-selected')) === 'true');
  await waitForPage(ctx.page, 'history commits rendered', async () => (await count(ctx.page, '.prs-commit')) >= expectedCommits);
  await waitForPage(ctx.page, 'variants rendered', async () => (await count(ctx.page, '.prs-variant')) >= 1);
}

/** Console errors caused ONLY by the deliberately missing root cover (404 → placeholder) are expected. */
function unexpectedConsoleErrors(ctx: StandCtx): string[] {
  return ctx.consoleErrors.filter((message) => !/Failed to load resource|net::ERR_ABORTED|status of 404/.test(message));
}

function okOf<T>(env: HistoryEnvelope, label = ''): T {
  if (!env.ok) throw new Error(`${label}: expected ok, got ${env.error.code}: ${env.error.message}`);
  return env as unknown as T;
}

/**
 * Page-first polling helper (mirrors the T4.7a browser-test `waitFor`): short
 * pauses via the page, no fixed sleeps. T5.6: default budget 25 s → 60 s — a
 * real page/git transition under two parallel verify runs can take 30–45 s
 * (e.g. `changed slide + diff` timed out at 25 s while the rest of the suite
 * passed); the condition itself is unchanged. Restore's commit/notice waits
 * below get an explicit 120 s.
 */
async function waitForPage(page: PgPage, label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  let last: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last === true) return;
    } catch (error) {
      last = error;
    }
    await page.waitForTimeout(40);
  }
  throw new Error(`waitForPage timed out: ${label} (last=${JSON.stringify(last)})`);
}

/* -------------------------------------------------------------------------- */
/* 1. History tab: list, covers, badges, B1 width, CodeMirror, diff            */
/* -------------------------------------------------------------------------- */

describe('T5.2 history tab on the real bundle + real host + real git', () => {
  it('shows seed commits with badges + real covers (root placeholder), keeps 340 px / CodeMirror across Slides → Code → History → Code and renders the diff rows', async () => {
    const ctx = await openDeckStand({ deckId: 'browser-list' });
    const { page } = ctx;
    try {
      // Baseline widths on «Слайды».
      const slidesWidths = await widths(page);
      expect(slidesWidths.inspector).toBeCloseTo(340, 0);

      // Open «Код» first: CodeMirror mounts; mark the very DOM node to detect recreation.
      await page.click('#prs-tab-code');
      await waitForPage(page, 'CodeMirror mounted', async () => (await count(page, '.cm-editor')) === 1);
      await page.evaluate(() => {
        const w = globalThis as unknown as {
          document: { querySelector(s: string): (HTMLElement & { __prsMarker?: string }) | null };
        };
        const el = w.document.querySelector('.cm-editor');
        if (el) el.__prsMarker = 'kept';
      });
      const codeWidths = await widths(page);
      expect(codeWidths.frame).toBeCloseTo(slidesWidths.frame, 0);

      // History tab: list loads; CodeMirror stays MOUNTED (hidden) — the third tab never unmounts it.
      await openHistoryTab(ctx);
      expect(await attrOf(page, '#prs-tab-history', 'aria-controls')).toBe('prs-panel-history');
      expect(await attrOf(page, '#prs-tab-history', 'aria-selected')).toBe('true');
      expect(await attrOf(page, '#prs-tab-slides', 'aria-controls')).toBeNull();
      expect(await attrOf(page, '#prs-panel-code', 'hidden')).not.toBeNull();
      expect(await count(page, '.cm-editor')).toBe(1);
      const markerKept = await page.evaluate(() => {
        const w = globalThis as unknown as { document: { querySelector(s: string): (HTMLElement & { __prsMarker?: string }) | null } };
        const el = w.document.querySelector('.cm-editor');
        return el ? el.__prsMarker === 'kept' : false;
      });
      expect(markerKept, 'CodeMirror was not recreated by the History tab').toBe(true);
      const historyWidths = await widths(page);
      expect(historyWidths.inspector).toBeCloseTo(340, 0);
      expect(historyWidths.inspector).toBeCloseTo(slidesWidths.inspector, 0);
      expect(historyWidths.frame).toBeCloseTo(slidesWidths.frame, 0);

      // Branch chip + tabs.
      expect((await textOf(page, '.prs-history-branch-chip')).trim()).toBe('main');
      expect((await textOf(page, '#prs-tab-history')).trim()).toBe('История');

      // Commits: newest first; sources agent/export/external/manual/deck.
      const commitShas = await page.evaluate(() => {
        const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<{ getAttribute(n: string): string | null }> } };
        return Array.from(w.document.querySelectorAll('.prs-commit')).map((el) => String(el.getAttribute('data-sha') || ''));
      });
      const entries = logEntries(join(ctx.root, ctx.deckId)).reverse(); // newest → oldest
      expect(commitShas).toEqual(entries.map((entry) => entry.sha));
      expect(commitShas).toHaveLength(5);
      const sources = await allTexts(page, '.prs-source-badge');
      expect(sources.slice(0, 5)).toEqual(['Внешнее изменение', 'Экспорт', 'Агент', 'Вручную', 'Дека']);
      expect((await textOf(page, '.prs-head-badge')).trim()).toBe('HEAD');
      // T5.4 MIN-2: badge carries the source, the list shows the prefix-less subject, the RAW subject is the title,
      // and HEAD lives in the meta line (not as a prefix next to the subject).
      expect((await textOf(page, '.prs-commit[data-source="agent"]')).replace(/\s+/g, ' ')).toContain('add scaling comparison');
      expect((await textOf(page, '.prs-commit[data-source="agent"]')).replace(/\s+/g, ' ')).not.toContain('agent: add scaling comparison');
      expect(await attrOf(page, '.prs-commit[data-source="agent"]', 'title')).toBe('agent: add scaling comparison');
      // HEAD is the top (external) commit: the badge sits in its meta line, not next to the subject.
      expect((await textOf(page, '.prs-commit[data-source="external"] .prs-commit-meta')).replace(/\s+/g, ' ')).toContain('HEAD');
      expect((await textOf(page, '.prs-commit[data-source="agent"] .prs-commit-line')).replace(/\s+/g, ' ')).not.toContain('HEAD');
      // T5.4 MIN-1: one «История» heading (panel) and «Коммиты» for the list section below.
      expect((await textOf(page, '.prs-history-head .prs-panel-title')).trim()).toBe('История');
      expect((await allTexts(page, '.prs-history-subtitle')).map((t) => t.trim())).toEqual(['Варианты', 'Коммиты']);

      // Real covers: manual/agent/export/external have PNG thumbnails; `deck: created` has none → placeholder.
      await waitForPage(page, 'covers loaded', async () => {
        const widthsNow = await naturalWidths(page, '.prs-commit-thumb img');
        return widthsNow.length === 4 && widthsNow.every((w) => w > 0);
      });
      await waitForPage(page, 'root cover placeholder', async () => (await count(page, '.prs-commit-thumb-missing')) === 1);
      const rootCommit = await page.evaluate(() => {
        const w = globalThis as unknown as {
          document: {
            querySelector(s: string): { getAttribute(n: string): string | null; textContent: string | null } | null;
            querySelectorAll(s: string): ArrayLike<{ textContent: string | null }>;
          };
        };
        const buttons = w.document.querySelectorAll('.prs-commit');
        return Array.from(buttons).map((el) => String(el.textContent || '')).find((text) => text.includes('Создание деки')) ?? '';
      });
      expect(rootCommit).toContain('Нет миниатюры');
      // T5.4 M3/MIN-2: `deck: created` stays the visible anchor labelled «Создание деки» (raw subject in title).
      expect(rootCommit).toContain('Создание деки');
      expect(rootCommit).not.toContain('deck: created');
      expect(await attrOf(page, `.prs-commit[data-sha="${entries[entries.length - 1]!.sha}"]`, 'title')).toBe('deck: created');

      // Select the agent commit: changed slides + diff rows are in the DOM.
      await page.click('.prs-commit[data-source="agent"]');
      await waitForPage(page, 'changed slide + diff', async () => (await count(page, '.prs-changed-slide')) >= 1 && (await count(page, '.prs-diff-row')) >= 5);
      expect(await attrOf(page, '.prs-history-detail', 'aria-label')).toBe('Детали коммита');
      expect((await textOf(page, '.prs-changed-slide')).replace(/\s+/g, ' ')).toContain('why-algorithms');
      expect((await textOf(page, '.prs-changed-slide')).replace(/\s+/g, ' ')).toContain('Why algorithms matter');
      // Before + after thumbnails load from the commit blobs (naturalWidth > 0).
      await waitForPage(page, 'before/after thumbnails', async () => {
        const w = await naturalWidths(page, '.prs-changed-thumb-frame img');
        return w.length === 2 && w.every((x) => x > 0);
      });
      expect(await attrOf(page, '.prs-changed-thumb[data-thumb="before"]', 'data-thumb')).toBe('before');
      expect((await allTexts(page, '.prs-changed-thumb-caption')).slice(0, 2)).toEqual(['до', 'после']);
      // Diff: `-`/`+` rows (with the leading sign in the text), hunk header and the diff meta.
      const delRows = await allTexts(page, '.prs-diff-row.prs-diff-del');
      const addRows = await allTexts(page, '.prs-diff-row.prs-diff-add');
      const hunkRows = await allTexts(page, '.prs-diff-row.prs-diff-hunk');
      expect(delRows).toContain('-  <li data-id="b5">Notation such as $O(n \\log n)$ describes scaling</li>');
      expect(addRows.some((text) => text.startsWith('+  <li data-id="b5">') && text.includes('grows much faster'))).toBe(true);
      expect(hunkRows.some((text) => /^@@ -\d+,\d+ \+\d+,\d+ @@/.test(text))).toBe(true);
      expect(await count(page, '.prs-diff-row.prs-diff-meta')).toBeGreaterThanOrEqual(4);
      expect(await attrOf(page, '.prs-commit[data-source="agent"]', 'aria-current')).toBe('true');
      expect(await attrOf(page, '.prs-changed-slide', 'aria-current')).toBe('true');

      // Back to «Код»: the SAME CodeMirror node is still there (no recreation, document kept).
      await page.click('#prs-tab-code');
      await waitForPage(page, 'Code tab active again', async () => (await attrOf(page, '#prs-tab-code', 'aria-selected')) === 'true');
      expect(await count(page, '.cm-editor')).toBe(1);
      const markerStill = await page.evaluate(() => {
        const w = globalThis as unknown as { document: { querySelector(s: string): (HTMLElement & { __prsMarker?: string }) | null } };
        const el = w.document.querySelector('.cm-editor');
        return el ? el.__prsMarker === 'kept' : false;
      });
      expect(markerStill, 'CodeMirror node survives Slides → Code → History → Code').toBe(true);
      const docText = await textOf(page, '.cm-content');
      expect(docText).toContain('Why algorithms matter');
      expect(await attrOf(page, '#prs-panel-history', 'id')).toBeNull(); // History panel is unmounted when inactive

      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });

  /* ------------------------------------------------------------------------ */
  /* 2. Restore                                                               */
  /* ------------------------------------------------------------------------ */

  /*
   * T5.6: per-test budget 600 s (file default 360 s). The restore does real
   * product work (pre-commit of pending thumbnails, content restore, rebuild
   * of the thumbnails, commit, history reload + canvas render) while other
   * browser and git-heavy files of the same layer compete for the CPU; under
   * two parallel verify runs the test is the slowest in the layer. The waits
   * below poll the real conditions up to 120 s each; 600 s is a hang guard
   * with ≥ 2× headroom over the measured 239.4 s under two parallel verify
   * runs (40 % of budget; before: failed at the 25 s waitForPage), not an
   * invariant. Assertions are unchanged.
   */
  it('restore: inline confirm (cancel + confirm) → restore: commit in git log, target files on disk + on the canvas, notice and the new commit in the list', async () => {
    const ctx = await openDeckStand({ deckId: 'browser-restore' });
    const { page } = ctx;
    const root = join(ctx.root, ctx.deckId);
    try {
      await openHistoryTab(ctx);
      const entries = logEntries(root);
      const manualEntry = entries.find((entry) => entry.subject === 'manual: 01-bullets');
      const externalEntry = entries.find((entry) => entry.subject === 'external: 03-free');
      expect(manualEntry && externalEntry).toBeTruthy();
      const exportFile = join(root, 'export', ctx.deckId, `${ctx.deckId}.html`);
      const exportBefore = readFileSync(exportFile, 'utf8');

      // Select the manual commit (older than HEAD) → return button enabled.
      const manualSelector = `.prs-commit[data-sha="${manualEntry!.sha}"]`;
      await page.click(manualSelector);
      await waitForPage(page, 'manual detail + return button', async () => (await count(page, '.prs-history-return-btn')) === 1 && (await count(page, '.prs-diff-row')) >= 5);
      expect(await attrOf(page, '.prs-history-return-btn', 'disabled')).toBeNull();

      // Inline confirmation; cancel keeps everything unchanged.
      await page.click('.prs-history-return-btn');
      await waitForPage(page, 'inline restore confirm', async () => (await count(page, '.prs-history-confirm')) === 1);
      // T5.4 M2: alertdialog with target (subject + shortSha) + scope; focus lands on «Отмена»; the main CTA is disabled.
      expect(await attrOf(page, '.prs-history-confirm', 'role')).toBe('alertdialog');
      const confirmTarget = (await textOf(page, '.prs-history-confirm-target')).replace(/\s+/g, ' ');
      expect(confirmTarget).toContain('manual: 01-bullets');
      expect(confirmTarget).toContain(manualEntry!.shortSha);
      expect((await textOf(page, '.prs-history-confirm-text')).replace(/\s+/g, ' ')).toBe(
        `Вернуть слайды к ${manualEntry!.shortSha} «manual: 01-bullets»? Текущее состояние останется в истории; несохранённые правки, если есть, будут зафиксированы отдельным коммитом.`,
      );
      expect((await textOf(page, '.prs-history-confirm-scope')).replace(/\s+/g, ' ')).toBe(
        'Восстанавливается: slides/, deck.yaml, theme/, assets/. Не трогается: export/.',
      );
      const focusOnCancel = await activeElementInfo(page);
      expect(focusOnCancel.cls, 'focus moves to «Отмена» when the inline confirm opens').toContain('prs-restore-cancel');
      expect(await attrOf(page, '.prs-history-return-btn', 'disabled')).not.toBeNull();
      expect((await allTexts(page, '.prs-history-confirm-actions button')).map((t) => t.replace(/\s+/g, ' '))).toEqual(['Вернуть', 'Отмена']);
      await page.click('.prs-restore-cancel');
      await waitForPage(page, 'confirm closed', async () => (await count(page, '.prs-history-confirm')) === 0);
      // T5.4 M2: cancel returns focus to the restore CTA.
      const focusAfterCancel = await activeElementInfo(page);
      expect(focusAfterCancel.cls, 'focus returns to the restore CTA after cancel').toContain('prs-history-return-btn');
      expect(gitText(root, ['log', '-1', '--format=%s'])).toBe('external: 03-free');

      // Confirm: the restore runs; wait for the restore: commit + the success notice.
      await page.click('.prs-history-return-btn');
      await waitForPage(page, 'inline restore confirm again', async () => (await count(page, '.prs-restore-confirm')) === 1);
      await page.click('.prs-restore-confirm');
      // T5.6: the restore is a real product commit (pre-commit of pending
      // thumbnails, content restore, thumbnail rebuild, commit). Under two
      // parallel verify runs its git/browser work can exceed the generic 25 s
      // poll budget, so THIS condition is polled for up to 120 s: it is still
      // "the restore: commit really appeared in git log", never a fixed sleep.
      await waitForPage(
        page,
        'restore commit in git log',
        () => (gitText(root, ['log', '-1', '--format=%s']) === `restore: ${manualEntry!.shortSha} manual: 01-bullets` ? true : false),
        120_000,
      );
      // The notice is rendered from the same command result the commit comes
      // from; give it the same generous poll budget instead of the 25 s default.
      await waitForPage(page, 'restore notice', async () => (await textOf(page, '.prs-notice-info')).includes('Слайды возвращены к'), 120_000);
      const restoreSha = gitText(root, ['rev-parse', 'HEAD']);
      const restoreShort = gitText(root, ['rev-parse', '--short', 'HEAD']);
      const notice = (await textOf(page, '.prs-notice-info .prs-notice-text')).replace(/\s+/g, ' ');
      // T5.4 M2: the success notice names the target (shortSha + subject) and the full scope.
      expect(notice).toBe(
        `Слайды возвращены к ${manualEntry!.shortSha} «manual: 01-bullets»; восстановлены slides/, deck.yaml, theme/, assets/, export/ не затронут. Создан коммит ${restoreShort}.`,
      );
      // T5.4 M2: after success focus moves to the notice (role=status, tabIndex=-1).
      await waitForPage(page, 'focus on notice after restore', async () => (await activeElementInfo(page)).notice === 'notice');

      // Files on disk == the target commit; the later agent/external edits are gone; export/ untouched.
      for (const file of ['slides/01-bullets.html', 'slides/02-steps.html', 'slides/03-free.html', 'deck.yaml']) {
        expect(readFileSync(join(root, file), 'utf8'), file).toBe(catFile(root, `${manualEntry!.sha}:${file}`));
      }
      expect(readFileSync(join(root, 'slides', '01-bullets.html'), 'utf8')).not.toContain('grows much faster');
      expect(readFileSync(join(root, 'slides', '03-free.html'), 'utf8')).not.toContain('edited externally');
      expect(readFileSync(exportFile, 'utf8')).toBe(exportBefore);
      expect(existsSync(join(root, 'export', ctx.deckId, `${ctx.deckId}.pdf`))).toBe(true);
      expect(gitText(root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
      expect(statusPorcelain(root)).toBe('');
      // The restore is a NEW commit on top of the old HEAD (history not rewritten).
      // (The workbench build after opening the deck may leave modified thumbnails;
      // the D6/D7 pre-commit rule then saves them as `manual: thumbnails` before the
      // restore — that bookkeeping commit is not part of the scripted history.)
      const subjectsAfterRestore = logEntries(root).map((entry) => entry.subject);
      expect(subjectsAfterRestore[subjectsAfterRestore.length - 1]).toBe(`restore: ${manualEntry!.shortSha} manual: 01-bullets`);
      expect(subjectsAfterRestore.filter((subject) => subject !== 'manual: thumbnails')).toEqual([
        'deck: created',
        'manual: 01-bullets',
        'agent: add scaling comparison',
        'export: html,pdf',
        'external: 03-free',
        `restore: ${manualEntry!.shortSha} manual: 01-bullets`,
      ]);
      for (const subject of subjectsAfterRestore.slice(0, -1)) {
        if (subject !== 'manual: thumbnails') expect(['deck: created', 'manual: 01-bullets', 'agent: add scaling comparison', 'export: html,pdf', 'external: 03-free']).toContain(subject);
      }
      // Real thumbnails were rebuilt and committed in the restore commit.
      const thumbDisk = readFileSync(join(root, 'thumbnails', '01.png'));
      expect(thumbDisk.equals(git(root, ['show', `${restoreSha}:thumbnails/01.png`], { encoding: 'buffer' }) as Buffer)).toBe(true);

      // The page: new restore: commit at the top of the list, nothing selected, notice visible.
      await waitForPage(page, 'restore commit in the list', async () => {
        const first = await page.evaluate(() => {
          const w = globalThis as unknown as { document: { querySelector(s: string): { getAttribute(n: string): string | null } | null } };
          const el = w.document.querySelector('.prs-commit');
          return el ? String(el.getAttribute('data-sha') || '') : '';
        });
        return first === restoreSha;
      });
      await waitForPage(page, 'list shows restore badge', async () => (await allTexts(page, '.prs-source-badge')).includes('Возврат'));
      expect(await count(page, '.prs-history-confirm')).toBe(0);
      expect(await count(page, '.prs-history-detail')).toBe(0);
      expect(await count(page, '.prs-commit-active')).toBe(0);

      // The canvas shows the restored slide (manual target: b2 clarity variant, no agent b5).
      await waitForPage(page, 'canvas shows restored content', async () => {
        const text = await shadowText(page);
        return text.includes('and so does clarity') && !text.includes('grows much faster');
      });
      expect(await hasClassInShadow(page, '[data-id="b2"]')).toBe(true);
      // HEAD is now the restore commit → selecting it disables the return button («Это текущая версия»).
      await page.click('.prs-commit');
      await waitForPage(page, 'HEAD detail', async () => (await count(page, '.prs-history-current-note')) === 1);
      expect(await attrOf(page, '.prs-history-return-btn', 'disabled')).not.toBeNull();
      expect((await textOf(page, '.prs-history-current-note')).trim()).toBe('Это текущая версия');

      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  }, 600_000);
});

/* -------------------------------------------------------------------------- */
/* 3. Variants: create, edit on the variant, switch isolation, compare          */
/* -------------------------------------------------------------------------- */

describe('T5.2 variants in the full page — create, isolation, switch, compare', () => {
  it('creates variant/alt via the inline form, commits an edit on the variant only, switches main ↔ variant without mixing content/history, compares two real thumbnails', async () => {
    const ctx = await openDeckStand({ deckId: 'browser-variants' });
    const { page, service } = ctx;
    const root = join(ctx.root, ctx.deckId);
    try {
      await openHistoryTab(ctx);
      const mainTipBefore = gitText(root, ['rev-parse', 'main']);
      const mainSubjectsBefore = gitText(root, ['log', 'main', '--format=%s']).split(/\r?\n/);
      expect(mainSubjectsBefore[0]).toBe('external: 03-free');

      // --- create variant/alt through the inline form ---------------------------
      await page.click('.prs-variant-new');
      await waitForPage(page, 'create form focus', async () => (await count(page, '#prs-variant-name-input')) === 1);
      const focusedId = await page.evaluate(() => {
        const w = globalThis as unknown as { document: { activeElement: { id?: string } | null } };
        return w.document.activeElement ? String(w.document.activeElement.id || '') : '';
      });
      expect(focusedId, 'the name input is focused when the form opens').toBe('prs-variant-name-input');
      await page.fill('#prs-variant-name-input', 'alt');
      expect((await textOf(page, '.prs-variant-branch')).trim()).toBe('Ветка: variant/alt');
      await page.click('.prs-variant-create');
      await waitForPage(page, 'variant created notice', async () => (await allTexts(page, '.prs-notice')).some((t) => t.includes('Создан вариант variant/alt.')));
      await waitForPage(page, 'variant/alt is current', async () => (await attrOf(page, '.prs-variant[data-branch="variant/alt"]', 'aria-current')) === 'true');
      expect(gitText(root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
      // The create pre-commits pending thumbnails of the page build on main (`manual: thumbnails`)
      // before branching, so main/variant/alt start at the same new tip; meaningful history is unchanged.
      const mainTipAfterCreate = gitText(root, ['rev-parse', 'main']);
      expect(gitText(root, ['rev-parse', 'variant/alt'])).toBe(mainTipAfterCreate);
      // main may have gained the `manual: thumbnails` bookkeeping of the page build before
      // branching; its meaningful history is unchanged and the variant starts at that tip.
      const mainLogAfterCreate = gitText(root, ['log', 'main', '--format=%s']).split(/\r?\n/);
      expect(mainLogAfterCreate.filter((subject) => subject !== 'manual: thumbnails')).toEqual(mainSubjectsBefore);
      if (mainLogAfterCreate[0] === 'manual: thumbnails') expect(gitText(root, ['rev-parse', 'main~1'])).toBe(mainTipBefore);
      else expect(mainTipAfterCreate).toBe(mainTipBefore);
      expect((await textOf(page, '.prs-history-branch-chip')).trim()).toBe('variant/alt');
      expect(gitText(root, ['rev-parse', 'main'])).toBe(mainTipAfterCreate);
      expect(gitText(root, ['log', 'main', '--format=%s']).split(/\r?\n/).filter((subject) => subject !== 'manual: thumbnails')).toEqual(mainSubjectsBefore);
      expect(await attrOf(page, '.prs-variant[data-branch="main"]', 'aria-current')).toBeNull();
      expect(await attrList(page, '.prs-variant-switch', 'data-switch-branch')).toEqual(['main']);

      // --- edit 01-bullets on the variant through the UI edit command + commit ----
      const got = okOf<{ source: string; hash: string }>(await ui(service, 'prs_slide_source_get', { deckId: ctx.deckId, slideId: 'why-algorithms' }), 'source_get');
      const variantSource = got.source.replace(
        'An algorithm is a finite sequence of unambiguous steps',
        'VARIANT ONLY: an algorithm is a finite sequence of unambiguous steps',
      );
      expect(variantSource).not.toBe(got.source);
      const put = await ui(service, 'prs_slide_source_put', { deckId: ctx.deckId, slideId: 'why-algorithms', source: variantSource, baseHash: got.hash });
      expect(put.ok).toBe(true);
      const flushed = await service.versioning.flushManual(ctx.deckId);
      expect(flushed.committed).toBe(true);
      const variantCommit = gitText(root, ['rev-parse', 'variant/alt']);
      expect(gitText(root, ['log', '-1', '--format=%s'])).toBe('manual: 01-bullets');
      expect(gitText(root, ['rev-parse', 'main'])).toBe(mainTipAfterCreate);
      expect(gitText(root, ['branch', '--contains', variantCommit, '--format=%(refname:short)']).trim()).toBe('variant/alt');
      expect(catFile(root, 'variant/alt:slides/01-bullets.html')).toContain('VARIANT ONLY');
      expect(catFile(root, 'main:slides/01-bullets.html')).not.toContain('VARIANT ONLY');

      // Refresh the History panel (the stand's fake state does not see Node-side commits):
      // the variant's manual: commit is on top.
      await page.click('.prs-history-refresh');
      await waitForPage(page, 'variant commit listed', async () => (await commitShas(page))[0] === variantCommit);
      expect((await allTexts(page, '.prs-source-badge'))[0]).toBe('Вручную');
      // T5.4 MIN-2: prefix-less subject in the list; the raw subject stays in the title.
      expect((await textOf(page, '.prs-commit')).replace(/\s+/g, ' ')).toContain('01-bullets');
      expect((await textOf(page, '.prs-commit')).replace(/\s+/g, ' ')).not.toContain('manual: 01-bullets');
      expect(await attrOf(page, '.prs-commit', 'title')).toBe('manual: 01-bullets');

      // --- switch to main: base files/canvas/history ---------------------------------
      await page.click('.prs-variant-switch[data-switch-branch="main"]');
      await waitForPage(page, 'switched to main notice', async () => (await allTexts(page, '.prs-notice')).some((t) => t.includes('Открыта ветка main.')));
      await waitForPage(page, 'main is current', async () => (await attrOf(page, '.prs-variant[data-branch="main"]', 'aria-current')) === 'true');
      expect(gitText(root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
      expect((await textOf(page, '.prs-history-branch-chip')).trim()).toBe('main');
      await waitForPage(page, 'canvas shows base content', async () => {
        const text = await shadowText(page);
        return text.includes('Why algorithms matter') && !text.includes('VARIANT ONLY');
      });
      const mainTipNow = gitText(root, ['rev-parse', 'main']);
      expect(readFileSync(join(root, 'slides', '01-bullets.html'), 'utf8')).toBe(catFile(root, `${mainTipNow}:slides/01-bullets.html`));
      expect(readFileSync(join(root, 'slides', '01-bullets.html'), 'utf8')).not.toContain('VARIANT ONLY');
      expect(readFileSync(join(root, 'slides', '03-free.html'), 'utf8')).toContain('edited externally');
      // Base history is still the base one (no variant commit reached main; only optional thumbnail bookkeeping).
      const mainMeaningful = gitText(root, ['log', 'main', '--format=%s'])
        .split(/\r?\n/)
        .filter((subject) => subject !== 'manual: thumbnails');
      expect(mainMeaningful).toEqual(mainSubjectsBefore);
      expect(gitText(root, ['branch', '--contains', variantCommit, '--format=%(refname:short)']).trim()).toBe('variant/alt');
      // T5.4 M3: `manual: thumbnails` bookkeeping commits are collapsed as service commits, so the top
      // visible (source) row is the newest non-thumbnails commit of main — resolve it through the host list.
      const mainList = (await ui(ctx.service, 'prs_history_list', { deckId: ctx.deckId, limit: 100 })) as unknown as {
        commits: Array<{ sha: string; kind?: string; service?: boolean }>;
      };
      const mainFirstSource = (mainList.commits ?? []).find((commit) => commit.kind !== 'thumbnails' && commit.service !== true)?.sha ?? '';
      expect(mainFirstSource).not.toBe('');
      await waitForPage(page, 'main history reloaded', async () => (await commitShas(page))[0] === mainFirstSource);

      // --- switch back to variant/alt: the variant edit and history are there again ---
      await page.click('.prs-variant-switch[data-switch-branch="variant/alt"]');
      await waitForPage(page, 'switched back to variant notice', async () => (await allTexts(page, '.prs-notice')).some((t) => t.includes('Открыта ветка variant/alt.')));
      await waitForPage(page, 'variant is current again', async () => (await attrOf(page, '.prs-variant[data-branch="variant/alt"]', 'aria-current')) === 'true');
      expect(gitText(root, ['symbolic-ref', '--short', 'HEAD'])).toBe('variant/alt');
      expect(gitText(root, ['rev-parse', 'variant/alt'])).toBe(variantCommit);
      await waitForPage(page, 'canvas shows the variant edit', async () => (await shadowText(page)).includes('VARIANT ONLY'));
      expect(readFileSync(join(root, 'slides', '01-bullets.html'), 'utf8')).toContain('VARIANT ONLY');
      const mainMeaningfulAfter = gitText(root, ['log', 'main', '--format=%s'])
        .split(/\r?\n/)
        .filter((subject) => subject !== 'manual: thumbnails');
      expect(mainMeaningfulAfter).toEqual(mainSubjectsBefore);
      expect(gitText(root, ['branch', '--contains', variantCommit, '--format=%(refname:short)']).trim()).toBe('variant/alt');
      await waitForPage(page, 'variant history reloaded', async () => (await commitShas(page))[0] === variantCommit);

      // --- T5.4 M1: compare main vs variant/alt — auto-runs on open, A∪B select, base/current labels, diff, zoom ---
      await page.click('.prs-compare-open');
      await waitForPage(page, 'compare auto result', async () =>
        (await count(page, '.prs-compare-form')) === 1 &&
        (await count(page, '.prs-compare-side')) === 2 &&
        (await count(page, '.prs-compare-img')) === 2 &&
        (await count(page, '.prs-compare-diff')) === 1,
      );
      expect(await valueOf(page, '#prs-compare-a')).toBe('main');
      expect(await valueOf(page, '#prs-compare-b')).toBe('variant/alt');
      expect(await valueOf(page, '#prs-compare-slide')).toBe('why-algorithms');
      await waitForPage(page, 'compare thumbnails loaded', async () => {
        const widthsNow = await naturalWidths(page, '.prs-compare-img');
        return widthsNow.length === 2 && widthsNow.every((w) => w > 0);
      });
      const sideTexts = (await allTexts(page, '.prs-compare-side')).map((t) => t.replace(/\s+/g, ' '));
      expect(sideTexts[0]).toContain('A');
      expect(sideTexts[0]).toContain('main');
      expect(sideTexts[0]).toContain('основная');
      expect(sideTexts[0]).toContain('Why algorithms matter');
      expect(sideTexts[1]).toContain('B');
      expect(sideTexts[1]).toContain('variant/alt');
      expect(sideTexts[1]).toContain('текущая');
      const compareSrcs = await attrList(page, '.prs-compare-img', 'src');
      expect(compareSrcs[0]).toContain(`ref=${gitText(root, ['rev-parse', 'main'])}`);
      expect(compareSrcs[1]).toContain(`ref=${variantCommit}`);
      // The slide field is a <select> whose options are the A∪B union returned by the compare (id — title [marks]).
      const slideOptions = await allTexts(page, '#prs-compare-slide option');
      expect(slideOptions.some((text) => text.includes('why-algorithms') && text.includes('Why algorithms matter') && text.includes('A+B'))).toBe(true);
      expect(slideOptions.some((text) => text.includes('merge-sort-steps') && text.includes('A+B'))).toBe(true);
      // Text diff of the selected slide between A and B (A→B): the variant-only line is an add, the original a del.
      const compareAdd = await allTexts(page, '.prs-compare-diff .prs-diff-row.prs-diff-add');
      const compareDel = await allTexts(page, '.prs-compare-diff .prs-diff-row.prs-diff-del');
      expect(compareDel.some((text) => text.includes('An algorithm is a finite sequence of unambiguous steps'))).toBe(true);
      expect(compareAdd.some((text) => text.includes('VARIANT ONLY'))).toBe(true);
      // Zoom overlay: click B → dialog with the full-size image, focus on the close button; Tab is trapped; Esc closes
      // and returns focus to the thumbnail trigger; a backdrop click closes as well.
      await page.click('.prs-compare-zoom[data-zoom-side="b"]');
      await waitForPage(page, 'zoom overlay', async () => (await count(page, '.prs-history-overlay')) === 1);
      expect(await attrOf(page, '.prs-history-overlay-card', 'role')).toBe('dialog');
      expect(await attrOf(page, '.prs-history-overlay-card', 'aria-modal')).toBe('true');
      await waitForPage(page, 'overlay image loaded', async () => {
        const widthsNow = await naturalWidths(page, '.prs-history-overlay-img');
        return widthsNow.length === 1 && widthsNow[0]! > 0;
      });
      const overlaySrc = await attrList(page, '.prs-history-overlay-img', 'src');
      expect(overlaySrc[0]).toContain(`ref=${variantCommit}`);
      expect((await activeElementInfo(page)).cls, 'focus starts on the overlay close button').toContain('prs-history-overlay-close');
      await page.keyboard.press('Tab');
      expect((await activeElementInfo(page)).cls, 'Tab stays inside the overlay (focus trap)').toContain('prs-history-overlay-close');
      await page.keyboard.press('Escape');
      await waitForPage(page, 'zoom closed by Esc', async () => (await count(page, '.prs-history-overlay')) === 0);
      expect((await activeElementInfo(page)).cls, 'focus returns to the zoom trigger after Esc').toContain('prs-compare-zoom');
      await page.click('.prs-compare-zoom[data-zoom-side="a"]');
      await waitForPage(page, 'zoom overlay again', async () => (await count(page, '.prs-history-overlay')) === 1);
      await page.mouse.click(8, 8);
      await waitForPage(page, 'zoom closed by backdrop click', async () => (await count(page, '.prs-history-overlay')) === 0);
      // Selecting another slide from the A∪B select + «Сравнить» re-runs for that slide (02-steps is identical → no-diff message).
      await page.selectOption('#prs-compare-slide', 'merge-sort-steps');
      await page.click('.prs-compare-submit');
      await waitForPage(page, 'compare second slide: no diff', async () =>
        (await textOf(page, '.prs-compare-diff')).replace(/\s+/g, ' ').includes('Слайд не отличается между ветками A и B.'),
      );
      expect(await count(page, '.prs-compare-side')).toBe(2);
      // Back to the meaningful slide (keeps the compare state showing the variant diff for screenshots/follow-up checks).
      await page.selectOption('#prs-compare-slide', 'why-algorithms');
      await page.click('.prs-compare-submit');
      await waitForPage(page, 'compare back to why-algorithms', async () =>
        (await allTexts(page, '.prs-compare-diff .prs-diff-row.prs-diff-add')).some((text) => text.includes('VARIANT ONLY')),
      );

      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 4. gitBusy → locked (banner, read-only canvas/editor, disabled buttons)      */
/* -------------------------------------------------------------------------- */

describe('T5.2 gitBusy lock in the full page', () => {
  it('gitBusy in the polled state → banner, read-only canvas + editor, disabled toolbar/history buttons, CodeMirror still mounted; clearing unlocks and the History tab works', async () => {
      const ctx = await openDeckStand({ deckId: 'browser-busy' });
      const { page } = ctx;
      try {
        // A non-current branch so the variant switch button exists (switch:false → main stays current).
        expect((await ui(ctx.service, 'prs_variant_create', { deckId: ctx.deckId, name: 'alt', switch: false })).ok).toBe(true);
        // Mount the code editor first, then go to History (the editor stays mounted, hidden).
      await page.click('#prs-tab-code');
      await waitForPage(page, 'CodeMirror mounted', async () => (await count(page, '.cm-editor')) === 1);
      await page.evaluate(() => {
        const w = globalThis as unknown as { document: { querySelector(s: string): (HTMLElement & { __prsMarker?: string }) | null } };
        const el = w.document.querySelector('.cm-editor');
        if (el) el.__prsMarker = 'kept';
      });
      await openHistoryTab(ctx);
      expect(await attrOf(page, '.prs-shadow-host', 'aria-disabled')).toBeNull();
      expect(await attrOf(page, '.prs-editor-pane', 'data-readonly')).toBeNull();
      expect(await attrOf(page, '.prs-history-refresh', 'disabled')).toBeNull();

      // The host reports a version operation in progress (polled state).
      await setStandState(page, { gitBusy: { deckId: ctx.deckId, action: 'switch', at: Date.now() } });
      await waitForPage(page, 'gitBusy banner', async () => (await count(page, '.prs-git-busy-banner')) === 1);
      expect((await textOf(page, '.prs-git-busy-banner')).replace(/\s+/g, ' ')).toBe(
        'Выполняется операция с историей и вариантами: переключаем вариант. Канва и редактор только для чтения.',
      );
      // T5.4 MIN-3: the banner spans the whole work area (direct child of .prs-root, right before .prs-columns),
      // not only the canvas; the header dot follows `locked` (amber, version-operation label).
      const bannerPlacement = await page.evaluate(() => {
        const w = globalThis as unknown as {
          document: {
            querySelector(s: string): {
              parentElement: { className?: unknown } | null;
              nextElementSibling: { className?: unknown } | null;
            } | null;
          };
        };
        const el = w.document.querySelector('.prs-git-busy-banner');
        return {
          parent: el && el.parentElement ? String(el.parentElement.className || '') : '',
          next: el && el.nextElementSibling ? String(el.nextElementSibling.className || '') : '',
        };
      });
      expect(bannerPlacement.parent).toContain('prs-root');
      expect(bannerPlacement.next).toContain('prs-columns');
      expect(await attrOf(page, '.prs-git-busy-banner', 'data-git-busy')).toBe('switch');
      expect(await attrOf(page, '.prs-status-dot', 'aria-label')).toBe('Выполняется операция с версиями');
      expect(await attrOf(page, '.prs-status-dot', 'title')).toBe('Выполняется операция с версиями');
      expect(await attrOf(page, '.prs-status-dot', 'class')).toContain('prs-status-busy');
      await waitForPage(page, 'canvas readOnly', async () => (await attrOf(page, '.prs-shadow-host', 'aria-disabled')) === 'true');
      await waitForPage(page, 'editor readOnly', async () => (await attrOf(page, '.prs-editor-pane', 'data-readonly')) === 'true');
      expect((await textOf(page, '.prs-editor-pane .prs-editor-status-text')).trim()).toBe('Выполняется операция с версиями — редактор только для чтения.');
      // History / variant buttons are disabled with the lock reason.
      expect(await attrOf(page, '.prs-history-refresh', 'disabled')).not.toBeNull();
      expect(await attrOf(page, '.prs-history-refresh', 'title')).toBe('Выполняется операция с версиями — изменения недоступны');
      expect(await attrOf(page, '.prs-variant-switch', 'disabled')).not.toBeNull();
      expect(await attrOf(page, '.prs-variant-switch', 'title')).toBe('Выполняется операция с версиями — изменения недоступны');
      expect(await attrOf(page, '.prs-variant-new', 'disabled')).not.toBeNull();
      expect(await attrOf(page, '.prs-compare-open', 'disabled')).not.toBeNull();
      const commitDisabled = await attrList(page, '.prs-commit', 'disabled');
      expect(commitDisabled.length).toBeGreaterThanOrEqual(5);
      expect(commitDisabled.every((value) => value !== '<none>')).toBe(true);
      // Toolbar actions (rebuild/export/open/undo/redo/send) are disabled too.
      const toolbar = await page.evaluate(() => {
        const w = globalThis as unknown as {
          document: { querySelectorAll(s: string): ArrayLike<{ textContent: string | null; disabled?: boolean }> };
        };
        return Array.from(w.document.querySelectorAll('.prs-toolbar button')).map((b) => ({ text: String(b.textContent || '').trim(), disabled: b.disabled === true }));
      });
      for (const label of ['В контекст агента', 'Отменить', 'Повторить', 'Пересобрать', 'Экспорт HTML+PDF', 'Открыть в браузере']) {
        expect(toolbar.find((b) => b.text === label)?.disabled, label).toBe(true);
      }
      // The code editor is still mounted (hidden) and is the same node.
      expect(await count(page, '.cm-editor')).toBe(1);
      const markerKept = await page.evaluate(() => {
        const w = globalThis as unknown as { document: { querySelector(s: string): (HTMLElement & { __prsMarker?: string }) | null } };
        const el = w.document.querySelector('.cm-editor');
        return el ? el.__prsMarker === 'kept' : false;
      });
      expect(markerKept).toBe(true);

      // Clearing gitBusy unlocks everything again; the History tab is usable.
      await setStandState(page, { gitBusy: null });
      await waitForPage(page, 'gitBusy banner gone', async () => (await count(page, '.prs-git-busy-banner')) === 0);
      expect(await attrOf(page, '.prs-status-dot', 'aria-label')).toBe('Готово');
      expect(await attrOf(page, '.prs-status-dot', 'class')).not.toContain('prs-status-busy');
      await waitForPage(page, 'canvas unlocked', async () => (await attrOf(page, '.prs-shadow-host', 'aria-disabled')) === null);
      await waitForPage(page, 'editor unlocked', async () => (await attrOf(page, '.prs-editor-pane', 'data-readonly')) === null);
      // The History panel reloads its list when the gitBusy lock clears; its controls are enabled again afterwards.
      await waitForPage(
        page,
        'history controls unlocked',
        async () =>
          (await attrOf(page, '.prs-history-refresh', 'disabled')) === null &&
          (await attrOf(page, '.prs-variant-switch', 'disabled')) === null &&
          (await attrOf(page, '.prs-commit', 'disabled')) === null,
      );
      expect(await attrOf(page, '.prs-history-refresh', 'disabled')).toBeNull();
      expect(await attrOf(page, '.prs-variant-switch', 'disabled')).toBeNull();
      expect(await attrOf(page, '.prs-commit', 'disabled')).toBeNull();
      expect((await textOf(page, '.prs-editor-pane .prs-editor-status-text')).trim()).not.toContain('только для чтения');
      // Selecting a commit now works (detail + diff appear).
      await page.click('.prs-commit[data-source="agent"]');
      await waitForPage(page, 'detail after unlock', async () => (await count(page, '.prs-diff-row')) >= 5);
      expect(await count(page, '.prs-history-detail')).toBe(1);

      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 5. External change notice                                                    */
/* -------------------------------------------------------------------------- */

describe('T5.2 external edits in the full page', () => {
  it('a real external watcher commit + externalChange in state → notice with files + external: <short>, history list refreshed, no duplicate on the next polls', async () => {
    const ctx = await openDeckStand({ deckId: 'browser-external' });
    const { page } = ctx;
    const root = join(ctx.root, ctx.deckId);
    try {
      await openHistoryTab(ctx);
      // T5.4 M5: first produce a real ERROR notice — switch to a branch that disappears (host E413).
      expect((await ui(ctx.service, 'prs_variant_create', { deckId: ctx.deckId, name: 'gone', switch: false })).ok).toBe(true);
      await page.click('.prs-history-refresh');
      await waitForPage(page, 'variant gone listed', async () => (await count(page, '.prs-variant-switch[data-switch-branch="variant/gone"]')) === 1);
      git(root, ['branch', '-D', 'variant/gone']);
      await page.click('.prs-variant-switch[data-switch-branch="variant/gone"]');
      await waitForPage(page, 'error notice after failed switch', async () => (await count(page, '.prs-notice-error')) === 1);
      const errorNoticeText = (await textOf(page, '.prs-notice-error')).replace(/\s+/g, ' ');
      expect(errorNoticeText).toContain('Не удалось переключиться');
      expect(errorNoticeText).toContain('E413');
      const beforeCount = logEntries(root).length;
      // Edit 03-free (NOT the loaded canvas slide 01-bullets) directly on disk: the T5.1 watcher commits it as external:.
      const freePath = join(root, 'slides', '03-free.html');
      const freeText = readFileSync(freePath, 'utf8');
      const changed = freeText.replace('Algorithm analysis toolkit', 'Algorithm analysis toolkit — external watcher edit');
      expect(changed).not.toBe(freeText);
      writeFileSync(freePath, changed, 'utf8');
      const externalSha = await waitFor(
        () => {
          const last = gitText(root, ['log', '-1', '--format=%s']);
          if (last === 'external: 03-free' && logEntries(root).length === beforeCount + 1) return gitText(root, ['rev-parse', 'HEAD']);
          return false;
        },
        'watcher external commit',
        20_000,
      );
      const externalShort = gitText(root, ['rev-parse', '--short', 'HEAD']);
      expect(externalSha).toBe(gitText(root, ['rev-parse', 'HEAD']));

      // The host state would report this external change (the stand's fake state is updated by hand).
      await setStandState(page, {
        externalChange: { deckId: ctx.deckId, files: ['slides/03-free.html'], commit: externalSha, commitShort: externalShort, at: Date.now() },
      });
      await waitForPage(page, 'external notice', async () =>
        (await allTexts(page, '.prs-notice')).some((text) => text.includes('Файлы деки изменены вне Presentation Studio')),
      );
      // T5.4 M5: the external notice lives in its OWN slot — the error notice is still there (not overwritten).
      expect(await count(page, '.prs-notice-error')).toBe(1);
      expect((await textOf(page, '.prs-notice-error')).replace(/\s+/g, ' ')).toBe(errorNoticeText);
      expect(await count(page, '.prs-external-notice')).toBe(1);
      expect(await attrOf(page, '.prs-external-notice', 'data-notice')).toBe('external');
      expect(await attrOf(page, '.prs-external-notice', 'role')).toBe('status');
      const noticeText = (await allTexts(page, '.prs-notice'))
        .find((text) => text.includes('Файлы деки изменены вне Presentation Studio'))!
        .replace(/\s+/g, ' ');
      expect(noticeText).toContain('03-free');
      expect(noticeText).toContain(`external: ${externalShort}`);
      expect(noticeText).toContain('сохранено в коммите');
      // The History list is re-read on the active tab: the new external: commit is on top.
      await waitForPage(page, 'external commit listed', async () => (await commitShas(page))[0] === externalSha);
      await waitForPage(page, 'external badge on top', async () => (await allTexts(page, '.prs-source-badge'))[0] === 'Внешнее изменение');
      expect((await textOf(page, '.prs-commit')).replace(/\s+/g, ' ')).toContain('03-free');
      expect(await attrOf(page, '.prs-commit', 'title')).toBe('external: 03-free');

      // No duplicate notice on the following 1.5 s state polls (dedupe by deckId@at).
      await page.waitForTimeout(2400);
      const externalNotices = (await allTexts(page, '.prs-notice')).filter((text) => text.includes('Файлы деки изменены вне Presentation Studio'));
      expect(externalNotices).toHaveLength(1);
      // ...and the error notice is still visible after the following polls too.
      expect(await count(page, '.prs-notice-error')).toBe(1);
      // The external change is a real commit on the current branch, on disk as well.
      expect(readFileSync(freePath, 'utf8')).toContain('external watcher edit');
      expect(catFile(root, `${externalSha}:slides/03-free.html`)).toContain('external watcher edit');
      expect(gitText(root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');

      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Degradation without git                                                   */
/* -------------------------------------------------------------------------- */

describe('T5.2 git unavailable in the full page', () => {
  it('git.available=false in state → the degradation block («git недоступен — история и варианты отключены» + install hint) instead of the lists; the page keeps working', async () => {
    const ctx = await openDeckStand({
      deckId: 'browser-nogit-state',
      initialState: { git: { available: false, error: 'E411: git не найден или не запускается' } },
    });
    const { page } = ctx;
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'degradation block', async () => (await count(page, '.prs-history-degraded')) === 1);
      const text = (await textOf(page, '.prs-history-degraded')).replace(/\s+/g, ' ');
      expect(text).toContain('Git недоступен — история и варианты отключены');
      expect(text).toContain('Установите Git и перезапустите DSH');
      expect(await attrOf(page, '.prs-history-degraded', 'role')).toBe('alert');
      expect(await count(page, '.prs-commit')).toBe(0);
      expect(await count(page, '.prs-variant')).toBe(0);
      expect(await count(page, '.prs-history-commits')).toBe(0);
      expect(await count(page, '.prs-history-retry')).toBe(1);
      // T5.4 MIN-8: exactly one retry — no second «Обновить» button while degraded.
      expect(await count(page, '.prs-history-refresh')).toBe(0);
      // The history tab stays available, the canvas still shows the slide.
      expect(await attrOf(page, '#prs-tab-history', 'aria-selected')).toBe('true');
      expect((await textOf(page, '.prs-slide-title')).trim()).toContain('Why algorithms matter');
      expect(await count(page, '.prs-shadow-host')).toBe(1);
      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });

  it('a real E411 from the host (git executable missing): prs_history_list fails → the same degradation block with the error text, no crash', async () => {
    const ctx = await openDeckStand({ deckId: 'browser-nogit-cmd', seed: 'none', gitExecutable: 'prs-missing-git-binary-xyz' });
    const { page } = ctx;
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'degradation block after E411', async () => (await count(page, '.prs-history-degraded')) === 1);
      const text = (await textOf(page, '.prs-history-degraded')).replace(/\s+/g, ' ');
      expect(text).toContain('Git недоступен — история и варианты отключены');
      expect(text).toContain('Установите Git и перезапустите DSH');
      expect(text).toContain('E411');
      expect(await count(page, '.prs-commit')).toBe(0);
      expect(await count(page, '.prs-variant')).toBe(0);
      // The deck itself still opened and rendered (git degradation never breaks the page).
      expect((await textOf(page, '.prs-slide-title')).trim()).toContain('Why algorithms matter');
      expect(await count(page, '.prs-shadow-host')).toBe(1);
      // No .git directory was created by the failed history reads.
      expect(existsSync(join(ctx.root, ctx.deckId, '.git'))).toBe(false);
      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T5.4 M3 — service commits (actual paths: only thumbnails/)                   */
/* -------------------------------------------------------------------------- */

describe('T5.4 M3 — service commits in the full page', () => {
  it('collapses thumbnails-only commits under «Показать служебные (2)», shows subdued rows + badge, a service detail note and a disabled return', async () => {
    const ctx = await openDeckStand({
      deckId: 'browser-service',
      prepare: async (_service, decksRoot, deckId) => {
        const deckRoot = join(decksRoot, deckId);
        // Two real `manual: thumbnails` commits (only thumbnails/ paths changed) around one content commit.
        writeFileSync(join(deckRoot, 'thumbnails', '01.png'), readFileSync(join(deckRoot, 'thumbnails', '02.png')));
        await commitPathsTest(deckRoot, 'manual: thumbnails', ['thumbnails']);
        const free = join(deckRoot, 'slides', '03-free.html');
        writeFileSync(free, readFileSync(free, 'utf8') + '\n<!-- service scenario content -->\n', 'utf8');
        await commitPathsTest(deckRoot, 'manual: 03-free', ['slides/03-free.html']);
        writeFileSync(join(deckRoot, 'thumbnails', '02.png'), readFileSync(join(deckRoot, 'thumbnails', '03.png')));
        await commitPathsTest(deckRoot, 'manual: thumbnails', ['thumbnails']);
      },
    });
    const { page } = ctx;
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'history list with service commits', async () =>
        (await count(page, '.prs-commit')) === 6 && (await count(page, '.prs-variant')) >= 1,
      );
      // Default: the 2 service commits are collapsed; only the 6 source commits are rendered.
      expect(await count(page, '.prs-commit-service')).toBe(0);
      expect(await count(page, '.prs-history-service-commits')).toBe(0);
      const toggle = '.prs-history-service-toggle';
      expect((await textOf(page, toggle)).trim()).toBe('Показать служебные (2)');
      expect(await attrOf(page, toggle, 'aria-expanded')).toBe('false');
      expect(await attrOf(page, toggle, 'data-service-count')).toBe('2');
      // `deck: created` stays the anchor: «Создание деки» visible, the raw subject in title/aria-label.
      expect((await textOf(page, '.prs-commit[title="deck: created"]')).replace(/\s+/g, ' ')).toContain('Создание деки');
      expect(await attrOf(page, '.prs-commit[title="deck: created"]', 'aria-label')).toContain('deck: created');
      // The content commit `manual: 03-free` is NOT service (its paths are slides only).
      expect((await textOf(page, '.prs-commit[title="manual: 03-free"]')).replace(/\s+/g, ' ')).toContain('03-free');
      expect(await attrOf(page, '.prs-commit[title="manual: 03-free"]', 'data-kind')).toBe('source');
      // Expand: both service commits appear, subdued, with the badge and kind:thumbnails.
      await page.click(toggle);
      await waitForPage(page, 'service rows expanded', async () => (await count(page, '.prs-commit-service')) === 2);
      expect((await textOf(page, toggle)).trim()).toBe('Скрыть служебные (2)');
      expect(await attrOf(page, toggle, 'aria-expanded')).toBe('true');
      const serviceTexts = (await allTexts(page, '.prs-commit-service')).map((text) => text.replace(/\s+/g, ' '));
      expect(serviceTexts.every((text) => text.includes('Служебный') && text.includes('thumbnails'))).toBe(true);
      expect(await attrList(page, '.prs-commit-service', 'data-kind')).toEqual(['thumbnails', 'thumbnails']);
      expect(await attrList(page, '.prs-commit-service', 'data-service')).toEqual(['true', 'true']);
      // The newest service commit is HEAD (its return reason is «Это текущая версия»); select the OLDER one:
      // the detail explains «только миниатюры…» and the return button is disabled with the service reason.
      const serviceEntries = logEntries(join(ctx.root, ctx.deckId)).filter((entry) => entry.subject === 'manual: thumbnails');
      expect(serviceEntries).toHaveLength(2);
      const olderService = serviceEntries[0]!; // logEntries is oldest → newest
      expect(olderService.sha).not.toBe(gitText(join(ctx.root, ctx.deckId), ['rev-parse', 'HEAD']));
      await page.click(`.prs-commit[data-sha="${olderService.sha}"]`);
      await waitForPage(page, 'service detail', async () => (await count(page, '.prs-service-note')) === 1 && (await count(page, '.prs-history-detail')) === 1);
      expect((await textOf(page, '.prs-service-note')).trim()).toBe('Только миниатюры, содержимое не менялось.');
      expect((await textOf(page, '.prs-detail-head')).replace(/\s+/g, ' ')).toContain('manual: thumbnails');
      expect(await attrOf(page, '.prs-history-return-btn', 'disabled')).not.toBeNull();
      expect(await attrOf(page, '.prs-history-return-btn', 'title')).toBe('Только миниатюры — содержимое не менялось, возвращать нечего');
      // A forced DOM click on the disabled CTA does nothing: no confirmation, no restore.
      await page.evaluate(() => {
        const w = globalThis as unknown as { document: { querySelector(s: string): { click(): void } | null } };
        w.document.querySelector('.prs-history-return-btn')?.click();
      });
      await page.waitForTimeout(200);
      expect(await count(page, '.prs-history-confirm')).toBe(0);
      // Collapse again: the service rows disappear from the DOM.
      await page.click(toggle);
      await waitForPage(page, 'service rows collapsed again', async () => (await count(page, '.prs-commit-service')) === 0);
      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T5.4 M4 — «Показать ещё» with 60 commits                                    */
/* -------------------------------------------------------------------------- */

describe('T5.4 M4 — pagination «Показать ещё» with 60 commits', () => {
  it('shows 50 of ≥51, loads limit 100 → all 60 with the indicator, and the button disappears', async () => {
    const ctx = await openDeckStand({
      deckId: 'browser-paging',
      seed: 'light',
      prepare: async (_service, decksRoot, deckId) => {
        const deckRoot = join(decksRoot, deckId);
        const notes = join(deckRoot, 'assets', 'paging-notes.txt');
        for (let i = 1; i <= 55; i += 1) {
          writeFileSync(notes, `note ${i}\n`, 'utf8');
          await commitPathsTest(deckRoot, `manual: note ${i}`, ['assets/paging-notes.txt']);
        }
      },
    });
    const { page } = ctx;
    const root = join(ctx.root, ctx.deckId);
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'first page (50 of 60)', async () => (await count(page, '.prs-commit')) === 50 && (await count(page, '.prs-variant')) >= 1);
      // T5.4 M4: the wrong `…` indicator/title is gone; the panel says how many of the latest commits are shown.
      expect((await textOf(page, '.prs-history-pagination')).trim()).toBe('Показаны последние 50 из ≥51');
      expect(await count(page, '.prs-history-commits-section .prs-panel-meta')).toBe(1);
      expect((await textOf(page, '.prs-history-commits-section .prs-panel-meta')).trim()).not.toContain('…');
      expect((await textOf(page, '.prs-history-more')).trim()).toBe('Показать ещё');
      expect(await attrOf(page, '.prs-history-more', 'title')).toBe('Загрузить ещё коммиты (лимит 50 → 100 → 200)');
      // «Показать ещё» requests limit 100 → all 60 commits, no more button.
      await page.click('.prs-history-more');
      await waitForPage(page, 'second page (60 of 60)', async () => (await count(page, '.prs-commit')) === 60);
      expect((await textOf(page, '.prs-history-pagination')).trim()).toBe('Показаны последние 60 из 60');
      expect(await count(page, '.prs-history-more')).toBe(0);
      const shas = await commitShas(page);
      const entries = logEntries(root).reverse();
      expect(entries).toHaveLength(60);
      expect(shas).toEqual(entries.map((entry) => entry.sha));
      // Newest first: the 55th prepared note is the top commit; the root `deck: created` is the last anchor.
      expect((await textOf(page, '.prs-commit')).replace(/\s+/g, ' ')).toContain('note 55');
      expect((await allTexts(page, '.prs-commit')).pop() ?? '').toContain('Создание деки');
      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T5.4 MIN-9 — detached HEAD in the full page                                 */
/* -------------------------------------------------------------------------- */

describe('T5.4 MIN-9 — detached HEAD in the full page', () => {
  it('shows «не на ветке», disables create/restore with hints, keeps switch allowed and clears the state after switching', async () => {
    const ctx = await openDeckStand({
      deckId: 'browser-detached',
      seed: 'light',
      prepare: async (_service, decksRoot, deckId) => {
        git(join(decksRoot, deckId), ['checkout', '-q', '--detach', 'HEAD']);
      },
    });
    const { page } = ctx;
    const root = join(ctx.root, ctx.deckId);
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'detached history', async () =>
        (await count(page, '.prs-commit')) === 5 &&
        (await count(page, '.prs-variant')) === 1 &&
        (await textOf(page, '.prs-history-branch-chip')).trim() === 'не на ветке',
      );
      // T5.4 MIN-9: the chip says «не на ветке» (no fake branch name), the hint explains the limits.
      expect(await attrOf(page, '.prs-history-branch-chip', 'data-detached')).toBe('true');
      expect(await attrOf(page, '.prs-history-head', 'data-detached')).toBe('true');
      expect((await textOf(page, '.prs-history-detached-note')).replace(/\s+/g, ' ')).toContain('Репозиторий не на ветке (detached HEAD)');
      expect((await textOf(page, '.prs-history-detached-note')).replace(/\s+/g, ' ')).toContain('переключитесь на ветку');
      expect(await count(page, '.prs-history-branch-chip[data-branch]')).toBe(0);
      // Create variant is disabled with a reason.
      expect(await attrOf(page, '.prs-variant-new', 'disabled')).not.toBeNull();
      expect(await attrOf(page, '.prs-variant-new', 'title')).toBe('Нельзя создать вариант: репозиторий не на ветке — сначала переключитесь на ветку');
      // Switching stays allowed (main offers a switch button).
      expect(await attrOf(page, '.prs-variant-switch[data-switch-branch="main"]', 'disabled')).toBeNull();
      // Restore is disabled on an older commit with the detached reason; the CTA is inert.
      const entries = logEntries(root);
      const manualEntry = entries.find((entry) => entry.subject === 'manual: 01-bullets');
      expect(manualEntry).toBeTruthy();
      await page.click(`.prs-commit[data-sha="${manualEntry!.sha}"]`);
      await waitForPage(page, 'detached detail', async () => (await count(page, '.prs-history-return-btn')) === 1 && (await count(page, '.prs-diff-row')) >= 5);
      expect(await attrOf(page, '.prs-history-return-btn', 'disabled')).not.toBeNull();
      expect(await attrOf(page, '.prs-history-return-btn', 'title')).toBe('Нельзя вернуть: репозиторий не на ветке — сначала переключитесь на ветку');
      await page.evaluate(() => {
        const w = globalThis as unknown as { document: { querySelector(s: string): { click(): void } | null } };
        w.document.querySelector('.prs-history-return-btn')?.click();
      });
      await page.waitForTimeout(200);
      expect(await count(page, '.prs-history-confirm')).toBe(0);
      // Switch to main: allowed from detached, notice «Открыта ветка main.», chip becomes main, create unlocks.
      await page.click('.prs-variant-switch[data-switch-branch="main"]');
      await waitForPage(page, 'switched from detached', async () => (await allTexts(page, '.prs-notice')).some((text) => text.includes('Открыта ветка main.')));
      await waitForPage(page, 'chip is main again', async () => (await textOf(page, '.prs-history-branch-chip')).trim() === 'main');
      expect(gitText(root, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
      expect(await count(page, '.prs-history-detached-note')).toBe(0);
      await waitForPage(page, 'create unlocked after switch', async () => (await attrOf(page, '.prs-variant-new', 'disabled')) === null);
      expect(await attrOf(page, '.prs-variant-switch[data-switch-branch="main"]', 'disabled')).toBeNull();
      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});
