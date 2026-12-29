/**
 * T5.5 — browser acceptance of the rev-ux5b fixes on the REAL `dist/client.js` + real
 * host + real git + the REAL DSH light theme tokens (PAGE_STAND_HTML → dsh-light-theme).
 *
 *  M2  contrast on live tokens: every visible text run of the history panel (badges
 *      «основная»/«текущая», source badges, M-chips, «Внешнее изменение», meta, service
 *      rows…) + the «Правка в канве…» pill + CodeMirror tokens (`data-*`, strings, numbers)
 *      ≥ 4.5:1 against their effective background; status pill/badge borders ≥ 3:1.
 *  M1  compare zoom: dialog = min(92vw, 1200px), img width 100 % / height auto, aspect
 *      preserved, scrim + shadow + border, hi-res compare render (naturalWidth 1280,
 *      `-large.png`) and readable slide text (bullets ≥ 11 px on screen) at 1280×800
 *      and 1440×900; the grid also uses the hi-res render.
 *  m1  sticky restore header includes shortSha; solid border/shadow; while confirm is
 *      open the «до/после» previews are hidden and the confirm block fits on 1280×800.
 *  m3  `.prs-tabs` and the history header stay in the inspector viewport after scrolling
 *      to the diff/detail/confirm; the detail header sticks under them.
 *  m5  a lone `deck: created` commit: hint «История наполнится…», no pagination counter,
 *      variant meta in the same vocabulary («Создание деки»), «Нет миниатюры» ≥ 11 px.
 *  m6  editing hint switches to «Esc — завершить правку (сохранить) · Ctrl+Z — отменить · Enter — новая строка»
 *      (Esc finishes editing and SAVES the typed text — rollback is only the second Esc after a failed commit;
 *      Ctrl+Z is the native undo; Enter is a new line / list split).
 *  m10 CodeMirror fills the inspector height (no 46vh void), scroller has a scroll
 *      affordance, «Показать в коде» is hidden on the Code tab.
 *  m11 detached HEAD: the deck card says «не на ветке» (and returns to «ветка: main»
 *      after switching); m12 the disabled return shows its reason as text, not only `title`.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from '../editor/build-once.helper';
import {
  REPO_ROOT,
  cleanupTempRoots,
  commitPathsTest,
  git,
  initHistoryRepo,
  logEntries,
  makeTempRoot,
  openHistoryStand,
  seedHistoryDeck,
  seedHistoryLight,
  startHistoryStandServer,
  type HistoryStandServer,
  type PgPage,
} from './helpers';

vi.setConfig({ testTimeout: 360_000, hookTimeout: 300_000 });

const DIST_FILE = join(REPO_ROOT, 'packages', 'plugin-dsh', 'dist', 'client.js');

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
  browser = await playwright.chromium.launch({ headless: true });
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  cleanupTempRoots();
});

/* -------------------------------------------------------------------------- */
/* Structural DOM face (verify has no DOM lib)                                 */
/* -------------------------------------------------------------------------- */

interface PEl {
  nodeType: number;
  nodeValue: string | null;
  textContent: string | null;
  className: unknown;
  children: ArrayLike<PEl>;
  childNodes: ArrayLike<PEl>;
  disabled?: boolean;
  hidden?: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  getAttribute(name: string): string | null;
  closest(selector: string): PEl | null;
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number };
  parentElement: PEl | null;
  querySelectorAll(selector: string): ArrayLike<PEl>;
}
interface PWin {
  document: {
    querySelector(s: string): PEl | null;
    querySelectorAll(s: string): ArrayLike<PEl>;
    activeElement: PEl | null;
    body: PEl;
  };
  getComputedStyle(el: PEl): {
    color: string;
    backgroundColor: string;
    borderTopColor: string;
    borderTopWidth: string;
    borderTopStyle: string;
    boxShadow: string;
    opacity: string;
    overflowY: string;
    fontSize: string;
    display: string;
    visibility: string;
  };
  innerWidth: number;
  innerHeight: number;
  NodeFilter: { SHOW_TEXT: number };
  createTreeWalker(root: PEl, what: number): { nextNode(): PEl | null };
}

async function count(page: PgPage, selector: string): Promise<number> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as PWin;
    return w.document.querySelectorAll(sel).length;
  }, selector);
}

async function textOf(page: PgPage, selector: string): Promise<string> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as PWin;
    const el = w.document.querySelector(sel);
    return el ? String(el.textContent || '') : '';
  }, selector);
}

async function allTexts(page: PgPage, selector: string): Promise<string[]> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as PWin;
    return Array.from(w.document.querySelectorAll(sel)).map((el) => String(el.textContent || ''));
  }, selector);
}

async function attrOf(page: PgPage, selector: string, attr: string): Promise<string | null> {
  return page.evaluate(
    ({ sel, name }) => {
      const w = globalThis as unknown as PWin;
      const el = w.document.querySelector(sel);
      return el ? el.getAttribute(name) : null;
    },
    { sel: selector, name: attr },
  );
}

async function naturalWidths(page: PgPage, selector: string): Promise<number[]> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<{ naturalWidth: number }> } };
    return Array.from(w.document.querySelectorAll(sel)).map((img) => Number(img.naturalWidth));
  }, selector);
}

async function waitForPage(page: PgPage, label: string, predicate: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const started = Date.now();
  let last: unknown = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last === true) return;
    } catch (error) {
      last = error;
    }
    await page.waitForTimeout(45);
  }
  throw new Error(`waitForPage timed out: ${label} (last=${JSON.stringify(last)})`);
}

/* -------------------------------------------------------------------------- */
/* Colour math (computed styles; color-mix resolves to color(srgb …) in Chromium) */
/* -------------------------------------------------------------------------- */

function parseCssColor(input: string): [number, number, number, number] {
  const s = String(input || '').trim().toLowerCase();
  if (s === '' || s === 'transparent') return [0, 0, 0, 0];
  let m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m !== null) {
    const parts = (m[1] ?? '').split(/[\s,/]+/).filter((part) => part !== '').map(Number);
    const a = parts.length > 3 ? Number(parts[3]) : 1;
    return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0, Number.isFinite(a) ? a : 1];
  }
  m = /^color\(srgb\s+([^)]+)\)$/.exec(s);
  if (m !== null) {
    const parts = (m[1] ?? '').split(/[\s/]+/).filter((part) => part !== '').map(Number);
    const a = parts.length > 3 ? Number(parts[3]) : 1;
    return [(parts[0] ?? 0) * 255, (parts[1] ?? 0) * 255, (parts[2] ?? 0) * 255, Number.isFinite(a) ? a : 1];
  }
  m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/.exec(s);
  if (m !== null) {
    const hex = m[1] ?? '000000';
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16), m[2] ? parseInt(m[2], 16) / 255 : 1];
  }
  m = /^#([0-9a-f]{3})$/.exec(s);
  if (m !== null) {
    const hex = m[1] ?? '000';
    return [parseInt(hex[0]! + hex[0]!, 16), parseInt(hex[1]! + hex[1]!, 16), parseInt(hex[2]! + hex[2]!, 16), 1];
  }
  throw new Error(`parseCssColor: unsupported computed colour "${input}"`);
}

function luminance([r, g, b]: [number, number, number, number]): number {
  const lin = [r, g, b].map((value) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * (lin[0] ?? 0) + 0.7152 * (lin[1] ?? 0) + 0.0722 * (lin[2] ?? 0);
}

function contrastRatio(fgRaw: string, bgRaw: string): number {
  const fg = parseCssColor(fgRaw);
  const bg = parseCssColor(bgRaw);
  // Composite a translucent foreground over the opaque background (all our text is opaque).
  const text: [number, number, number, number] = [fg[0] * fg[3] + bg[0] * (1 - fg[3]), fg[1] * fg[3] + bg[1] * (1 - fg[3]), fg[2] * fg[3] + bg[2] * (1 - fg[3]), 1];
  const l1 = luminance(text);
  const l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

interface StyleSample {
  label: string;
  color: string;
  bg: string;
  borderColor?: string;
  borderWidth?: string;
  borderStyle?: string;
  boxShadow?: string;
  fontSize?: string;
  background?: string;
}

/** Computed text colour + effective opaque background of the first element matching `selector`. */
async function styleOf(page: PgPage, selector: string): Promise<StyleSample> {
  return page.evaluate((sel) => {
    const w = globalThis as unknown as PWin;
    const el = w.document.querySelector(sel);
    if (!el) return { label: sel, color: '', bg: '' };
    const cs = w.getComputedStyle(el);
    let bg = cs.backgroundColor;
    let cur: PEl | null = el;
    let guard = 0;
    while (cur !== null && guard < 30) {
      const rawBg = w.getComputedStyle(cur).backgroundColor;
      let alpha = 0;
      const rgba = /^rgba?\(([^)]+)\)$/.exec(rawBg);
      if (rgba !== null) {
        const parts = (rgba[1] ?? '').split(/[\s,/]+/).filter((part) => part !== '').map(Number);
        alpha = parts.length > 3 ? Number(parts[3]) : 1;
      } else if (rawBg === 'transparent' || rawBg === '') {
        alpha = 0;
      } else {
        const srgb = /^color\(srgb\s+([^)]+)\)$/.exec(rawBg);
        if (srgb !== null) {
          const parts = (srgb[1] ?? '').split(/[\s/]+/).filter((part) => part !== '').map(Number);
          alpha = parts.length > 3 ? Number(parts[3]) : 1;
        } else {
          alpha = 1;
        }
      }
      if (alpha > 0.5) {
        bg = w.getComputedStyle(cur).backgroundColor;
        break;
      }
      cur = cur.parentElement;
      guard += 1;
    }
    return {
      label: sel,
      color: cs.color,
      bg,
      borderColor: cs.borderTopColor,
      borderWidth: cs.borderTopWidth,
      borderStyle: cs.borderTopStyle,
      boxShadow: cs.boxShadow,
      fontSize: cs.fontSize,
      background: cs.backgroundColor,
    };
  }, selector);
}

interface TextRun {
  text: string;
  cls: string;
  color: string;
  bg: string;
}

/**
 * Collects every visible direct text run under `rootSelector` with its computed colour and
 * effective opaque background. Skips disabled controls (WCAG exempts inactive UI), hidden
 * nodes and the overlay. Returns raw computed colours; contrast is computed in Node.
 */
async function collectTextRuns(page: PgPage, rootSelector: string): Promise<TextRun[]> {
  return page.evaluate((rootSel) => {
    const w = globalThis as unknown as PWin;
    const root = w.document.querySelector(rootSel);
    if (!root) return [];
    const out: Array<{ text: string; cls: string; color: string; bg: string }> = [];
    const all = root.querySelectorAll('*');
    for (let i = 0; i < all.length; i += 1) {
      const el = all[i]!;
      if (el.hidden === true || el.getAttribute('hidden') !== null) continue;
      const cs = w.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      // Disabled controls are exempt from the contrast requirement.
      let disabled = false;
      let anc: PEl | null = el;
      let g = 0;
      while (anc !== null && g < 8) {
        if (anc.disabled === true || anc.getAttribute('disabled') !== null) disabled = true;
        anc = anc.parentElement;
        g += 1;
      }
      if (disabled) continue;
      // Direct text runs only (a run is the text of the element's own text nodes).
      let text = '';
      for (let k = 0; k < el.childNodes.length; k += 1) {
        const child = el.childNodes[k]!;
        if (child.nodeType === 3) text += String(child.nodeValue || '');
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (text === '') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) continue;
      if (rect.bottom < 0 || rect.top > w.innerHeight) continue;
      // Effective opaque background: first ancestor with a non-transparent background-color.
      let bg = '';
      let cur: PEl | null = el;
      let guard = 0;
      while (cur !== null && guard < 40) {
        const raw = w.getComputedStyle(cur).backgroundColor;
        if (raw !== '' && raw !== 'transparent' && raw !== 'rgba(0, 0, 0, 0)') {
          // color-mix(... transparent) → alpha in color(srgb … / a) or rgba(…, a)
          let alpha = 1;
          const rgba = /^rgba?\(([^)]+)\)$/.exec(raw);
          if (rgba !== null) {
            const parts = (rgba[1] ?? '').split(/[\s,/]+/).filter((x) => x !== '').map(Number);
            alpha = parts.length > 3 ? Number(parts[3]) : 1;
          }
          const srgb = /^color\(srgb\s+([^)]+)\)$/.exec(raw);
          if (srgb !== null) {
            const parts = (srgb[1] ?? '').split(/[\s/]+/).filter((x) => x !== '').map(Number);
            alpha = parts.length > 3 ? Number(parts[3]) : 1;
          }
          if (alpha > 0.5) {
            bg = raw;
            break;
          }
        }
        cur = cur.parentElement;
        guard += 1;
      }
      if (bg === '') bg = 'rgb(255, 255, 255)';
      out.push({ text: text.slice(0, 48), cls: typeof el.className === 'string' ? el.className : '', color: cs.color, bg });
    }
    return out;
  }, rootSelector);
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
  seed?: 'heavy' | 'light' | 'root';
  viewport?: { width: number; height: number };
  prepare?: (service: DeckService, root: string, deckId: string) => Promise<void> | void;
}

async function openStand(options: OpenOptions = {}): Promise<StandCtx> {
  if (browser === undefined) throw new Error('Chromium is not launched');
  const deckId = options.deckId ?? 'ux5b-browser';
  const root = makeTempRoot('prs-ux5b-browser-');
  const service = new DeckService({ decksRoot: root, manualDebounceMs: 60_000, externalQuietMs: 100 });
  const seed = options.seed ?? 'heavy';
  if (seed === 'heavy') await seedHistoryDeck(service, root, deckId);
  else if (seed === 'light') await seedHistoryLight(root, deckId);
  else await initHistoryRepo(root, deckId);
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
  await openHistoryStand(page, service, server, { viewport: options.viewport ?? { width: 1280, height: 800 } });
  await waitForPage(page, 'deck list', async () => (await count(page, '.prs-deck')) > 0);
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

function unexpectedConsoleErrors(ctx: StandCtx): string[] {
  return ctx.consoleErrors.filter((message) => !/Failed to load resource|net::ERR_ABORTED|status of 404/.test(message));
}

/** Title centre inside the shadow canvas (for the real dblclick that enters canvas-text editing). */
async function titleCentre(page: PgPage): Promise<{ x: number; y: number } | null> {
  return page.evaluate(() => {
    const w = globalThis as unknown as {
      document: { querySelector(s: string): { shadowRoot: { querySelector(s: string): PEl | null } | null } | null };
    };
    const host = w.document.querySelector('.prs-shadow-host');
    const el = host && host.shadowRoot ? host.shadowRoot.querySelector('[data-id="title"], h2') : null;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  });
}

interface InspectorGeometry {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  inspTop: number;
  inspBottom: number;
  tabsTop: number;
  tabsBottom: number;
  headTop: number;
  headBottom: number;
  detailTop: number | null;
  detailBottom: number | null;
  confirmTop: number | null;
  confirmBottom: number | null;
  vh: number;
  vw: number;
}

async function inspectorGeometry(page: PgPage, scroll: 'top' | 'bottom' | 'confirm' = 'top'): Promise<InspectorGeometry> {
  if (scroll !== 'top') {
    await page.evaluate((mode) => {
      const w = globalThis as unknown as PWin;
      const aside = w.document.querySelector('.prs-inspector');
      if (!aside) return;
      if (mode === 'bottom') {
        aside.scrollTop = 0;
      }
      if (mode === 'confirm') {
        const confirm = w.document.querySelector('.prs-history-confirm');
        if (confirm) aside.scrollTop = confirm.getBoundingClientRect().top - aside.getBoundingClientRect().top + aside.scrollTop - 20;
      } else {
        aside.scrollTop = 0;
      }
      // let layout settle, then jump to the end for 'bottom'
      if (mode === 'bottom') aside.scrollTop = 100000;
    }, scroll);
  }
  await page.waitForTimeout(180);
  return page.evaluate(() => {
    const w = globalThis as unknown as PWin;
    const rect = (sel: string): { top: number; bottom: number } | null => {
      const el = w.document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom };
    };
    const aside = w.document.querySelector('.prs-inspector');
    const a = aside ? aside.getBoundingClientRect() : { top: 0, bottom: 0 };
    const tabs = rect('.prs-tabs') ?? { top: 0, bottom: 0 };
    const head = rect('.prs-history-head') ?? { top: 0, bottom: 0 };
    const detail = rect('.prs-detail-head');
    const confirm = rect('.prs-history-confirm');
    return {
      scrollTop: aside ? Number((aside as unknown as { scrollTop: number }).scrollTop) : 0,
      scrollHeight: aside ? Number((aside as unknown as { scrollHeight: number }).scrollHeight) : 0,
      clientHeight: aside ? Number((aside as unknown as { clientHeight: number }).clientHeight) : 0,
      inspTop: a.top,
      inspBottom: a.bottom,
      tabsTop: tabs.top,
      tabsBottom: tabs.bottom,
      headTop: head.top,
      headBottom: head.bottom,
      detailTop: detail ? detail.top : null,
      detailBottom: detail ? detail.bottom : null,
      confirmTop: confirm ? confirm.top : null,
      confirmBottom: confirm ? confirm.bottom : null,
      vh: w.innerHeight,
      vw: w.innerWidth,
    };
  });
}

/* -------------------------------------------------------------------------- */
/* 1. M2 contrast on live tokens + m6 editing hint + m10 code panel            */
/* -------------------------------------------------------------------------- */

describe('T5.5 M2 — text contrast on the live DSH light tokens (pill, «основная», history, CodeMirror)', () => {
  it('pill «Правка в канве…», badge «основная», all history text runs and CodeMirror data-* tokens are ≥ 4.5:1; borders ≥ 3:1; editing hint m6; Code panel m10', async () => {
    const ctx = await openStand({ deckId: 'ux5b-contrast', seed: 'heavy' });
    const { page } = ctx;
    try {
      // ---- m6: enter canvas editing (real dblclick) → hint switches to edit shortcuts, pill appears.
      const centre = await titleCentre(page);
      expect(centre, 'canvas title found in the shadow root').not.toBeNull();
      await page.mouse.click(centre!.x, centre!.y);
      await page.waitForTimeout(450);
      await page.mouse.dblclick(centre!.x, centre!.y);
      await waitForPage(page, 'canvas editing pill', async () => (await count(page, '.prs-save-status-editing')) === 1);
      await waitForPage(page, 'editing hint', async () => (await attrOf(page, '.prs-canvas-hints', 'data-hint-mode')) === 'editing');
      expect((await textOf(page, '.prs-save-status-editing')).trim()).toBe('Правка в канве…');
      const hintText = (await textOf(page, '.prs-canvas-hints')).trim();
      expect(hintText).toBe('Esc — завершить правку (сохранить) · Ctrl+Z — отменить · Enter — новая строка');
      expect(hintText, 'm6: Esc = finish + save; no «выйти/отмена/без сохранения» wording').not.toMatch(/выйти|без сохран|Готово/);
      const pill = await styleOf(page, '.prs-save-status-editing');
      expect(pill.color, 'pill text colour').not.toBe('');
      const pillContrast = contrastRatio(pill.color, pill.bg);
      expect(pillContrast, `pill text contrast ${pillContrast.toFixed(2)}:1 (${pill.color} on ${pill.bg})`).toBeGreaterThanOrEqual(4.5);
      expect(pill.borderStyle).toBe('solid');
      const pillBorderContrast = contrastRatio(pill.borderColor ?? '', pill.bg);
      expect(pillBorderContrast, `pill border contrast ${pillBorderContrast.toFixed(2)}:1 (${pill.borderColor} on ${pill.bg})`).toBeGreaterThanOrEqual(3);
      console.log(`T55 M2: pill «Правка в канве…» text ${pillContrast.toFixed(2)}:1, border ${pillBorderContrast.toFixed(2)}:1`);
      await page.keyboard.press('Escape');
      await waitForPage(page, 'editing exited', async () => (await count(page, '.prs-save-status-editing')) === 0);

      // ---- History tab: «основная» badge + every visible text run in the panel.
      await page.click('#prs-tab-history');
      await waitForPage(page, 'history rendered', async () => (await count(page, '.prs-commit')) >= 5 && (await count(page, '.prs-badge-base')) >= 1);
      expect((await allTexts(page, '.prs-badge-base')).map((text) => text.trim())).toContain('основная');
      const badge = await styleOf(page, '.prs-badge-base');
      const badgeContrast = contrastRatio(badge.color, badge.bg);
      expect(badgeContrast, `badge «основная» contrast ${badgeContrast.toFixed(2)}:1 (${badge.color} on ${badge.bg})`).toBeGreaterThanOrEqual(4.5);
      const badgeBorderContrast = contrastRatio(badge.borderColor ?? '', badge.bg);
      expect(badgeBorderContrast, `badge «основная» border contrast ${badgeBorderContrast.toFixed(2)}:1`).toBeGreaterThanOrEqual(3);
      console.log(`T55 M2: badge «основная» text ${badgeContrast.toFixed(2)}:1, border ${badgeBorderContrast.toFixed(2)}:1`);

      const audit = async (rootSel: string): Promise<void> => {
        const runs = await collectTextRuns(page, rootSel);
        expect(runs.length, `text runs audited in ${rootSel}`).toBeGreaterThan(5);
        const bad: Array<{ text: string; cls: string; ratio: number; color: string; bg: string }> = [];
        for (const run of runs) {
          const ratio = contrastRatio(run.color, run.bg);
          if (ratio < 4.5 - 1e-6) bad.push({ text: run.text, cls: run.cls, ratio: Number(ratio.toFixed(2)), color: run.color, bg: run.bg });
        }
        expect(bad, `text runs below 4.5:1 in ${rootSel}`).toEqual([]);
      };
      await audit('.prs-inspector');
      // Service rows (m2): expand the collapsed service group and audit them too — no faded opacity, framed badge.
      if ((await count(page, '.prs-history-service-toggle')) > 0) {
        await page.click('.prs-history-service-toggle');
        await waitForPage(page, 'service rows', async () => (await count(page, '.prs-commit-service')) >= 1);
        await audit('.prs-history-service-commits');
        const service = await styleOf(page, '.prs-commit-service .prs-commit-subject');
        expect(contrastRatio(service.color, service.bg)).toBeGreaterThanOrEqual(4.5);
        const serviceOpacity = await page.evaluate(() => {
          const w = globalThis as unknown as PWin;
          const el = w.document.querySelector('.prs-history-service-commits');
          return el ? w.getComputedStyle(el).opacity : '0';
        });
        expect(Number(serviceOpacity), 'service list opacity (m2: no opacity:.82)').toBe(1);
        const svcBadge = await styleOf(page, '.prs-service-badge');
        expect(svcBadge.borderStyle, 'service badge has a visible frame').toBe('solid');
        expect(svcBadge.borderWidth).toBe('1px');
        expect(contrastRatio(svcBadge.color, svcBadge.bg)).toBeGreaterThanOrEqual(4.5);
        await page.click('.prs-history-service-toggle');
        await waitForPage(page, 'service rows collapsed', async () => (await count(page, '.prs-commit-service')) === 0);
      }

      // ---- Code tab: CodeMirror fills the inspector, scroller scrolls, «Показать в коде» hidden, tokens readable.
      await page.click('#prs-tab-code');
      await waitForPage(page, 'codemirror mounted', async () => (await count(page, '.cm-editor')) === 1 && (await count(page, '.cm-content .cm-line')) >= 5);
      await page.waitForTimeout(500);
      expect(await count(page, '.prs-show-code'), 'm10: «Показать в коде» hidden on the Code tab').toBe(0);
      const layout = await page.evaluate(() => {
        const w = globalThis as unknown as PWin;
        const rect = (sel: string): { top: number; bottom: number; height: number } | null => {
          const el = w.document.querySelector(sel);
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { top: r.top, bottom: r.bottom, height: r.height };
        };
        const aside = rect('.prs-inspector');
        const host = rect('.prs-editor-host');
        const scrollerEl = w.document.querySelector('.cm-scroller');
        const scroller = scrollerEl
          ? {
              overflowY: w.getComputedStyle(scrollerEl).overflowY,
              scrollHeight: Number((scrollerEl as unknown as { scrollHeight: number }).scrollHeight),
              clientHeight: Number((scrollerEl as unknown as { clientHeight: number }).clientHeight),
            }
          : null;
        return { aside, host, scroller, vh: w.innerHeight };
      });
      console.log('T55 m10 code panel metrics:', JSON.stringify(layout));
      expect(layout.aside, 'inspector rect').not.toBeNull();
      expect(layout.host, 'editor host rect').not.toBeNull();
      const aside = layout.aside!;
      const host = layout.host!;
      // m10: not the old 46vh box — the editor fills (almost) the whole inspector height.
      expect(host.height, `editor host height ${host.height}px vs inspector ${aside.height}px`).toBeGreaterThanOrEqual(0.6 * aside.height);
      expect(host.height).toBeGreaterThan(440);
      expect(layout.scroller, 'cm scroller exists').not.toBeNull();
      expect(['auto', 'scroll']).toContain(layout.scroller!.overflowY);
      expect(layout.scroller!.scrollHeight).toBeGreaterThan(layout.scroller!.clientHeight);

      // CodeMirror token contrast: every highlighted span + specifically `data-*` attribute names/values.
      const cmRuns = await collectTextRuns(page, '.cm-content');
      expect(cmRuns.length, 'CodeMirror token runs').toBeGreaterThan(12);
      const badCm = cmRuns
        .map((run) => ({ ...run, ratio: contrastRatio(run.color, run.bg) }))
        .filter((run) => run.ratio < 4.5 - 1e-6)
        .map((run) => ({ text: run.text, cls: run.cls, ratio: Number(run.ratio.toFixed(2)), color: run.color, bg: run.bg }));
      expect(badCm, 'CodeMirror tokens below 4.5:1').toEqual([]);
      const dataTokens = cmRuns.filter((run) => /data-[a-z]+/.test(run.text));
      expect(dataTokens.length, 'data-* attribute tokens are visible and highlighted as their own spans').toBeGreaterThanOrEqual(5);
      const minData = Math.min(...dataTokens.map((run) => contrastRatio(run.color, run.bg)));
      expect(minData, `data-* token min contrast ${minData.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      console.log(`T55 M2: CodeMirror ${cmRuns.length} token runs audited, min ${Math.min(...cmRuns.map((r) => contrastRatio(r.color, r.bg))).toFixed(2)}:1; ${dataTokens.length} data-* tokens, min ${minData.toFixed(2)}:1`);

      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. M1 hi-res zoom geometry + m1 restore confirm + m3 sticky                 */
/* -------------------------------------------------------------------------- */

describe('T5.5 M1 — compare zoom dialog on hi-res renders + m1/m3 sticky restore UI', () => {
  it('zoom card = min(92vw,1200px), img width 100 % hi-res 1280 px, readable bullets ≥11 px, scrim/shadow; confirm hides previews and sticks tabs/headers on 1280×800', async () => {
    const ctx = await openStand({
      deckId: 'ux5b-zoom',
      seed: 'heavy',
      prepare: async (service, root, deckId) => {
        const deckRoot = join(root, deckId);
        const renderLarge = async (): Promise<void> => {
          const out = await service.renderSlide({ deckId, slideId: 'why-algorithms', png: true, width: 1280 });
          if (!out.ok) throw new Error(`renderSlide(1280) failed: ${out.error.code} ${out.error.message}`);
          const pngPath = (out as unknown as { pngPath?: string }).pngPath;
          if (typeof pngPath !== 'string') throw new Error('renderSlide(1280) returned no pngPath');
          mkdirSync(join(deckRoot, 'thumbnails', 'large'), { recursive: true });
          writeFileSync(join(deckRoot, 'thumbnails', 'large', '01.png'), readFileSync(pngPath));
        };
        // Hi-res render of main's 01-bullets (current worktree = external tip), committed as a service commit.
        await renderLarge();
        // T7.4: the real host build (`seedHistoryDeck` → openDeck/commitSource) already wrote AND
        // committed `thumbnails/large/01.png`; re-rendering the same content is byte-identical, so
        // there is nothing to commit. Only an older tree without the large render needs this step.
        if (String(git(deckRoot, ['status', '--porcelain', '--', 'thumbnails'])).trim() !== '') {
          await commitPathsTest(deckRoot, 'manual: thumbnails', ['thumbnails']);
        }
        // variant/alt from main: edit 01-bullets, commit, render its own hi-res, commit the thumbnail.
        git(deckRoot, ['checkout', '-q', '-b', 'variant/alt']);
        const slidePath = join(deckRoot, 'slides', '01-bullets.html');
        const before = readFileSync(slidePath, 'utf8');
        const edited = before.replace('An algorithm is a finite sequence of unambiguous steps', 'VARIANT ONLY: an algorithm is a finite sequence of unambiguous steps');
        expect(edited).not.toBe(before);
        writeFileSync(slidePath, edited, 'utf8');
        await commitPathsTest(deckRoot, 'manual: 01-bullets', ['slides/01-bullets.html']);
        await service.rebuildView(deckId);
        await renderLarge();
        await commitPathsTest(deckRoot, 'manual: thumbnails', ['thumbnails']);
        git(deckRoot, ['checkout', '-q', 'main']);
      },
    });
    const { page } = ctx;
    const deckRoot = join(ctx.root, ctx.deckId);
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'history + variants', async () => (await count(page, '.prs-commit')) >= 5 && (await count(page, '.prs-variant')) >= 2);
      // ---- M1: compare grid uses the hi-res render (1280 px) on both sides.
      await page.click('.prs-compare-open');
      await waitForPage(page, 'compare rendered', async () => (await count(page, '.prs-compare-img')) === 2 && (await count(page, '.prs-compare-diff')) === 1);
      await waitForPage(page, 'hi-res compare images decoded', async () => {
        const widthsNow = await naturalWidths(page, '.prs-compare-img');
        return widthsNow.length === 2 && widthsNow.every((w) => w >= 960);
      });
      const compareWidths = await naturalWidths(page, '.prs-compare-img');
      expect(compareWidths.every((w) => w >= 960 && w <= 1280), `compare natural widths ${compareWidths.join(', ')}`).toBe(true);
      const compareSrcs = await page.evaluate(() => {
        const w = globalThis as unknown as PWin;
        return Array.from(w.document.querySelectorAll('.prs-compare-img')).map((el) => String(el.getAttribute('src') || ''));
      });
      expect(compareSrcs.every((src) => /01-large\.png\?ref=[0-9a-f]{7,40}/.test(src)), `compare srcs use -large.png: ${compareSrcs.join(' | ')}`).toBe(true);

      // ---- M1: zoom overlay at 1280×800.
      await page.click('.prs-compare-zoom[data-zoom-side="b"]');
      await waitForPage(page, 'zoom overlay', async () => (await count(page, '.prs-history-overlay')) === 1);
      await waitForPage(page, 'zoom hi-res image decoded', async () => {
        const widthsNow = await naturalWidths(page, '.prs-history-overlay-img');
        return widthsNow.length === 1 && widthsNow[0]! >= 960;
      });
      await page.waitForTimeout(250);

      const zoomMetrics = async (): Promise<{
        vw: number;
        vh: number;
        card: { left: number; top: number; width: number; height: number };
        img: { width: number; height: number; naturalWidth: number; naturalHeight: number };
        overlayBg: string;
        overlayAlpha: number;
        cardShadow: string;
        cardBorderWidth: string;
        cardBorderStyle: string;
        bulletPx: number;
      }> =>
        page.evaluate(() => {
          const w = globalThis as unknown as PWin;
          const rect = (sel: string): { left: number; top: number; width: number; height: number } => {
            const el = w.document.querySelector(sel);
            if (!el) return { left: 0, top: 0, width: 0, height: 0 };
            const r = el.getBoundingClientRect();
            return { left: r.left, top: r.top, width: r.width, height: r.height };
          };
          const cardEl = w.document.querySelector('.prs-history-overlay-card');
          const imgEl = w.document.querySelector('.prs-history-overlay-img') as unknown as { naturalWidth: number; naturalHeight: number } | null;
          const overlay = w.document.querySelector('.prs-history-overlay');
          const overlayBg = overlay ? w.getComputedStyle(overlay).backgroundColor : '';
          const cardCs = cardEl ? w.getComputedStyle(cardEl) : null;
          const host = w.document.querySelector('.prs-shadow-host');
          const sh = host && (host as unknown as { shadowRoot: { querySelector(s: string): PEl | null } | null }).shadowRoot;
          const bullet = sh ? sh.querySelector('[data-id="b1"], li') : null;
          const bulletFont = bullet ? parseFloat(w.getComputedStyle(bullet).fontSize) : 0;
          const imgRect = rect('.prs-history-overlay-img');
          return {
            vw: w.innerWidth,
            vh: w.innerHeight,
            card: rect('.prs-history-overlay-card'),
            img: { width: imgRect.width, height: imgRect.height, naturalWidth: imgEl ? imgEl.naturalWidth : 0, naturalHeight: imgEl ? imgEl.naturalHeight : 0 },
            overlayBg,
            overlayAlpha: 0,
            cardShadow: cardCs ? cardCs.boxShadow : '',
            cardBorderWidth: cardCs ? cardCs.borderTopWidth : '',
            cardBorderStyle: cardCs ? cardCs.borderTopStyle : '',
            // Stage is 1920 px wide; the slide's bullet font is `bulletFont` px in stage coordinates.
            bulletPx: bulletFont > 0 ? (bulletFont * imgRect.width) / 1920 : 0,
          };
        });
      const z1280 = await zoomMetrics();
      const overlayColor = parseCssColor(z1280.overlayBg);
      console.log('T55 M1 zoom@1280:', JSON.stringify({ card: z1280.card, img: z1280.img, overlayBg: z1280.overlayBg, cardShadow: z1280.cardShadow.slice(0, 80), bulletPx: z1280.bulletPx }));
      expect(z1280.card.width, `zoom card width at 1280 (expected min(92vw,1200)=${Math.min(0.92 * 1280, 1200)})`).toBeCloseTo(Math.min(0.92 * 1280, 1200), 0);
      expect(z1280.card.width).toBeGreaterThanOrEqual(0.9 * z1280.vw * 0.92);
      expect(z1280.img.naturalWidth).toBeGreaterThanOrEqual(960);
      expect(z1280.img.width, 'img fills the card content width').toBeGreaterThanOrEqual(z1280.card.width - 24);
      expect(Math.abs(z1280.img.width / z1280.img.height - 16 / 9), 'aspect ratio preserved').toBeLessThan(0.03);
      expect(z1280.bulletPx, `slide bullets on screen in the zoom (${z1280.bulletPx.toFixed(1)} px)`).toBeGreaterThanOrEqual(11);
      expect(overlayColor[3], 'scrim is a translucent wash').toBeGreaterThanOrEqual(0.6);
      expect(overlayColor[3]).toBeLessThanOrEqual(0.98);
      expect(z1280.cardShadow, 'visible card shadow').not.toBe('none');
      expect(z1280.cardBorderWidth).toBe('1px');
      expect(z1280.cardBorderStyle).toBe('solid');
      // Fits inside the viewport (no clipped dialog).
      expect(z1280.card.top).toBeGreaterThanOrEqual(0);
      expect(z1280.card.top + z1280.card.height).toBeLessThanOrEqual(z1280.vh);

      // ---- M1: same dialog at 1440×900: capped at 1200 px, image still full width.
      if (typeof page.setViewportSize === 'function') await page.setViewportSize({ width: 1440, height: 900 });
      await page.waitForTimeout(450);
      const z1440 = await zoomMetrics();
      console.log('T55 M1 zoom@1440:', JSON.stringify({ card: z1440.card, img: z1440.img, bulletPx: z1440.bulletPx }));
      expect(z1440.card.width, 'zoom card width at 1440 (expected 1200)').toBeCloseTo(1200, 0);
      expect(z1440.card.width).toBeGreaterThanOrEqual(0.9 * 1200);
      expect(z1440.img.width).toBeGreaterThanOrEqual(z1440.card.width - 24);
      expect(Math.abs(z1440.img.width / z1440.img.height - 16 / 9)).toBeLessThan(0.03);
      expect(z1440.bulletPx).toBeGreaterThanOrEqual(11);
      expect(z1440.card.top + z1440.card.height).toBeLessThanOrEqual(z1440.vh);

      // Close zoom, back to 1280×800 for the restore-confirm / sticky checks.
      await page.keyboard.press('Escape');
      await waitForPage(page, 'zoom closed', async () => (await count(page, '.prs-history-overlay')) === 0);
      if (typeof page.setViewportSize === 'function') await page.setViewportSize({ width: 1280, height: 800 });
      await page.waitForTimeout(350);
      if ((await count(page, '.prs-compare-cancel')) > 0) await page.click('.prs-compare-cancel');

      // ---- m1/m3: select the seed `manual: 01-bullets` commit → diff with previews → open restore confirm.
      const entries = logEntries(deckRoot);
      const manual = entries.find((entry) => entry.subject === 'manual: 01-bullets');
      expect(manual).toBeTruthy();
      await page.click(`.prs-commit[data-sha="${manual!.sha}"]`);
      await waitForPage(page, 'manual detail with previews', async () => (await count(page, '.prs-diff-row')) >= 5 && (await count(page, '.prs-changed-thumb')) === 2);
      await waitForPage(page, 'preview thumbnails decoded', async () => {
        const widthsNow = await naturalWidths(page, '.prs-changed-thumb-frame img');
        // `manual`'s parent is the root commit without thumbnails → «до» is a placeholder; «после» is a real image.
        return widthsNow.length >= 1 && widthsNow.every((w) => w > 0);
      });
      // m1: the sticky detail header names the target commit (shortSha).
      const headTextBefore = (await textOf(page, '.prs-detail-head')).replace(/\s+/g, ' ');
      expect(headTextBefore).toContain('manual: 01-bullets');
      expect(headTextBefore).toContain(manual!.shortSha);
      await page.click('.prs-history-return-btn');
      await waitForPage(page, 'restore confirm', async () => (await count(page, '.prs-history-confirm')) === 1);
      // m1: previews «до/после» are hidden while the confirmation is open.
      expect(await count(page, '.prs-changed-thumb'), 'm1: before/after previews hidden during confirm').toBe(0);
      const geo = await inspectorGeometry(page, 'confirm');
      console.log('T55 m1/m3 geometry at confirm:', JSON.stringify(geo));
      expect(geo.scrollHeight).toBeGreaterThan(geo.clientHeight + 80);
      // m3: tabs stay pinned at the top of the inspector viewport, history header right under them.
      expect(geo.tabsTop).toBeGreaterThanOrEqual(geo.inspTop - 2);
      expect(geo.tabsTop).toBeLessThanOrEqual(geo.inspTop + 3);
      expect(geo.tabsBottom).toBeGreaterThan(geo.inspTop + 16);
      expect(geo.tabsBottom).toBeLessThan(geo.inspTop + 52);
      expect(geo.headTop, 'history header sticks under the tabs').toBeGreaterThanOrEqual(geo.tabsBottom - 4);
      expect(geo.headTop).toBeLessThanOrEqual(geo.tabsBottom + 16);
      expect(geo.headBottom).toBeLessThan(geo.inspTop + 96);
      // m1: the detail header sticks under the history header and still shows the shortSha.
      expect(geo.detailTop).not.toBeNull();
      expect(geo.detailTop!, 'detail header sticks below the history header').toBeGreaterThanOrEqual(geo.headBottom - 4);
      expect(geo.detailTop!).toBeLessThanOrEqual(geo.headBottom + 34);
      expect(geo.detailBottom!).toBeLessThan(geo.inspTop + 170);
      expect(geo.confirmTop).not.toBeNull();
      expect(geo.confirmBottom!).toBeLessThanOrEqual(geo.inspBottom + 1);
      expect(geo.confirmTop!).toBeGreaterThanOrEqual(geo.detailBottom! - 2);
      const stickyHeadAfterScroll = (await textOf(page, '.prs-detail-head')).replace(/\s+/g, ' ');
      expect(stickyHeadAfterScroll).toContain(manual!.shortSha);
      // The sticky headers are painted (opaque background), so text does not show through.
      const headBg = await page.evaluate(() => {
        const w = globalThis as unknown as PWin;
        const el = w.document.querySelector('.prs-detail-head');
        return el ? w.getComputedStyle(el).backgroundColor : '';
      });
      expect(parseCssColor(headBg)[3], 'sticky detail header has an opaque background').toBeGreaterThanOrEqual(0.99);
      // Cancel: previews come back, confirm closes.
      await page.click('.prs-restore-cancel');
      await waitForPage(page, 'confirm cancelled', async () => (await count(page, '.prs-history-confirm')) === 0);
      await waitForPage(page, 'previews restored', async () => (await count(page, '.prs-changed-thumb')) === 2);

      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3. m5 — lone `deck: created` commit: empty-history explanation              */
/* -------------------------------------------------------------------------- */

describe('T5.5 m5 — empty history (a lone `deck: created` commit)', () => {
  it('shows the «История наполнится…» hint, hides the 1-of-1 pagination counter, uses «Создание деки» in the variant meta and ≥11 px «Нет миниатюры»', async () => {
    const ctx = await openStand({ deckId: 'ux5b-empty', seed: 'root' });
    const { page } = ctx;
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'lone root commit rendered', async () => (await count(page, '.prs-commit')) === 1 && (await count(page, '.prs-variant')) === 1);
      // The cover URL points at a 404 blob → onError swaps the <img> for the «Нет миниатюры» placeholder.
      await waitForPage(page, 'missing-thumbnail placeholder', async () => (await count(page, '.prs-commit-thumb-missing')) === 1);
      const commitText = (await textOf(page, '.prs-commit')).replace(/\s+/g, ' ');
      expect(commitText).toContain('Создание деки');
      // m5: explanation shown instead of «Показаны последние 1 из 1».
      expect((await textOf(page, '.prs-history-empty-hint')).trim()).toBe('История наполнится после правок и автосохранений.');
      expect(await count(page, '.prs-history-pagination'), 'no «Показаны последние 1 из 1» counter for a lone root commit').toBe(0);
      expect((await textOf(page, '.prs-history-commits-section')).replace(/\s+/g, ' ')).not.toContain('Показаны последние 1 из 1');
      // m5: variant meta uses the same subject vocabulary, never the raw `deck: created`.
      const variantMeta = (await textOf(page, '.prs-variant-meta')).replace(/\s+/g, ' ');
      expect(variantMeta).toContain('Создание деки');
      expect(variantMeta).not.toContain('deck: created');
      // m5: «Нет миниатюры» is ≥ 11 px and label-secondary.
      const missing = await styleOf(page, '.prs-commit-thumb-missing');
      expect(parseFloat(missing.fontSize ?? '0'), `«Нет миниатюры» font-size ${missing.fontSize}`).toBeGreaterThanOrEqual(11);
      const missingContrast = contrastRatio(missing.color, missing.bg);
      expect(missingContrast, `«Нет миниатюры» contrast ${missingContrast.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      // No orphaned skeleton: the root commit has no thumbnail at all → only the placeholder.
      expect(await count(page, '.prs-thumb-skeleton')).toBe(0);
      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 4. m11/m12 — detached HEAD reflected on the deck card; disabled reason as text */
/* -------------------------------------------------------------------------- */

describe('T5.5 m11/m12 — detached HEAD on the deck card + visible disabled reason', () => {
  it('deck card shows «не на ветке» while detached (and «ветка: main» after switching); restore reason is visible text without the generic scope line; tabs/headers stick on scroll', async () => {
    const ctx = await openStand({
      deckId: 'ux5b-detached',
      seed: 'light',
      prepare: async (_service, root, deckId) => {
        git(join(root, deckId), ['checkout', '-q', '--detach', 'HEAD']);
      },
    });
    const { page } = ctx;
    const root = join(ctx.root, ctx.deckId);
    try {
      await page.click('#prs-tab-history');
      await waitForPage(page, 'detached history', async () => (await count(page, '.prs-commit')) === 5 && (await textOf(page, '.prs-history-branch-chip')).trim() === 'не на ветке');
      // m11: the left deck card says «не на ветке» instead of «ветка: main».
      await waitForPage(page, 'deck card detached', async () => (await count(page, '.prs-deck-detached')) === 1);
      expect((await textOf(page, '.prs-deck-detached')).trim()).toBe('не на ветке');
      expect(await attrOf(page, '.prs-deck-detached', 'data-deck-detached')).toBe('true');
      expect((await textOf(page, '.prs-deck-branch')).trim()).not.toContain('ветка:');
      // m12: selecting an older commit shows the disabled reason as visible text; the generic scope line is gone.
      const manual = logEntries(root).find((entry) => entry.subject === 'manual: 01-bullets');
      expect(manual).toBeTruthy();
      await page.click(`.prs-commit[data-sha="${manual!.sha}"]`);
      await waitForPage(page, 'detached detail', async () => (await count(page, '.prs-history-return-btn')) === 1 && (await count(page, '.prs-diff-row')) >= 5);
      expect(await count(page, '.prs-history-return-reason')).toBe(1);
      expect((await textOf(page, '.prs-history-return-reason')).trim()).toBe('Нельзя вернуть: репозиторий не на ветке — сначала переключитесь на ветку');
      expect(await count(page, '.prs-history-scope-hint'), 'generic scope hint is not shown for a disabled CTA').toBe(0);
      // m3: scroll to the very bottom of the detail → tabs and both sticky headers stay in the inspector viewport.
      const bottom = await inspectorGeometry(page, 'bottom');
      console.log('T55 m3 geometry at bottom (detached detail):', JSON.stringify(bottom));
      expect(bottom.scrollTop).toBeGreaterThan(40);
      expect(bottom.tabsTop).toBeGreaterThanOrEqual(bottom.inspTop - 2);
      expect(bottom.tabsTop).toBeLessThanOrEqual(bottom.inspTop + 3);
      expect(bottom.tabsBottom).toBeGreaterThan(bottom.inspTop + 16);
      expect(bottom.tabsBottom).toBeLessThan(bottom.inspTop + 52);
      expect(bottom.headTop).toBeGreaterThanOrEqual(bottom.tabsBottom - 4);
      expect(bottom.headTop).toBeLessThanOrEqual(bottom.tabsBottom + 16);
      expect(bottom.detailTop).not.toBeNull();
      expect(bottom.detailTop!).toBeGreaterThanOrEqual(bottom.headBottom - 4);
      expect(bottom.detailTop!).toBeLessThan(bottom.inspTop + 130);
      expect(bottom.detailBottom!).toBeLessThan(bottom.inspBottom);
      // Switch to main: allowed from detached → deck card returns to «ветка: main», detached marker disappears.
      await page.click('.prs-variant-switch[data-switch-branch="main"]');
      await waitForPage(page, 'switched to main', async () => (await allTexts(page, '.prs-notice')).some((text) => text.includes('Открыта ветка main.')));
      await waitForPage(page, 'deck card back to branch', async () => (await count(page, '.prs-deck-detached')) === 0 && (await textOf(page, '.prs-deck-branch')).trim().includes('main'));
      expect((await textOf(page, '.prs-deck-branch')).trim()).toContain('ветка: main');
      expect(await count(page, '.prs-history-detached-note')).toBe(0);
      expect(ctx.pageErrors).toEqual([]);
      expect(unexpectedConsoleErrors(ctx)).toEqual([]);
    } finally {
      await closeStand(ctx);
    }
  });
});
