/**
 * T4.7a — helpers for the FULL-PAGE browser stand (`editor-page.browser.test.ts`
 * and the screenshot generator): real `dist/client.js` (unmodified), real
 * `PresentationsPage`, real host UI commands, Chromium (Playwright).
 *
 * The stand supplies only what DSH normally provides:
 *  - `window.__ModuleLoader__.load` (captured in `fixtures/page/browser-stand.js`);
 *  - React/ReactDOM from the vendored UMD fixture (test-only, MIT — see
 *    `fixtures/page/react-umd/README.md`; DSH itself provides them at runtime
 *    through its module table, the plugin bundle never embeds React);
 *  - `ctx.remote.commands.execute` → `window.__prsHostCall` → real host
 *    `runUiCommand` through Playwright `exposeFunction` (temp deck copy);
 *  - the `presentation-studio/state` poll from an in-page mutable state object.
 *
 * The deck is a temp copy of three real `fixtures/decks/basic` slides
 * (`why-algorithms` bullets, `merge-sort-steps` steps, `analysis-toolkit` free)
 * with their assets. The bullets slide gets one long HTML comment appended so
 * the ~340 px Code panel visibly wraps a long source line (the comment does not
 * render on the slide).
 */
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { dshLightThemeCss } from '../../scripts/dsh-light-theme.mjs';
import { FIXTURE_BASIC, REPO_ROOT, runUi, writeMiniDeck } from './helpers';

export const PAGE_STAND_DIR = join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'fixtures', 'page');
export const PAGE_DECK_ID = 'page-deck';
export const PAGE_SESSION = 's1';
export const PAGE_SLIDE_BULLETS = 'why-algorithms';
export const PAGE_SLIDE_STEPS = 'merge-sort-steps';
export const PAGE_SLIDE_FREE = 'analysis-toolkit';

/** Long source line for the Code panel (rendered as a comment, invisible on the slide). */
export const PAGE_LONG_LINE =
  '<!-- T4.7a: длинная строка исходника — проверяем перенос и горизонтальную прокрутку в Code-панели шириной 340 px; комментарий не отображается на слайде. -->';

/**
 * T5.5 M3: токены стенда = РЕАЛЬНАЯ светлая тема DSH (эталон `scripts/dsh-light-theme.mjs`,
 * снят с `app.asar` → `design-platform.css`, блок light `body{…}`). Раньше здесь была
 * «стендовая» палитра (синий brand, тёмно-зелёный success, янтарный warn, фиолетовый idle
 * и серые подложки), из-за которой дефекты контраста на живых токенах DSH были
 * замаскированы. Эту же строку используют `history-shots.*`, `live-shots` и все
 * браузерные стенды на `PAGE_STAND_HTML`.
 */
export const PAGE_TOKENS = dshLightThemeCss();

/**
 * Full-viewport stand page. `.prs-root` fills its DSH panel as an in-flow flex
 * child, so `#app` is fixed to the viewport; screenshots at 1280×800 /
 * 1440×900 are the page at those viewport sizes.
 */
export const PAGE_STAND_HTML = `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<style>
  :root { ${PAGE_TOKENS} }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: 'Segoe UI', system-ui, -apple-system, sans-serif; }
  #app { position: fixed; inset: 0; overflow: hidden; }
</style>
</head>
<body><div id="app"></div></body>
</html>`;

export interface PageStandAssets {
  react: string;
  reactDom: string;
  stand: string;
}

/** React/ReactDOM UMD globals + the full-page stand runtime (all test fixtures). */
export function readPageStandAssets(): PageStandAssets {
  return {
    react: readFileSync(join(PAGE_STAND_DIR, 'react-umd', 'react.production.min.js'), 'utf8'),
    reactDom: readFileSync(join(PAGE_STAND_DIR, 'react-umd', 'react-dom.production.min.js'), 'utf8'),
    stand: readFileSync(join(PAGE_STAND_DIR, 'browser-stand.js'), 'utf8'),
  };
}

/**
 * Test-only exposure inside the factory footer (same pattern as the other
 * dist-browser stands): `window.__prsPageExposed = { prsExtensions,
 * PRS_PAGE_CANVAS }` lets assertions observe the feature registry and the
 * page ↔ canvas bridge. No production code is replaced or patched.
 */
export function instrumentPageClient(code: string): string {
  const needle = '      return prsPlugin;';
  const hits = code.split(needle).length - 1;
  if (hits !== 1) throw new Error(`editor-page browser: cannot instrument client (return prsPlugin occurrences: ${hits})`);
  return code.replace(needle, '      window.__prsPageExposed = { prsExtensions: prsExtensions, PRS_PAGE_CANVAS: PRS_PAGE_CANVAS };\n' + needle);
}

/** Writes the three-slide temp deck used by the full-page stand; returns the deck dir. */
export function writePageDeck(root: string): string {
  const bullets = readFileSync(join(FIXTURE_BASIC, 'slides', '03-bullets.html'), 'utf8') + '\n' + PAGE_LONG_LINE + '\n';
  const steps = readFileSync(join(FIXTURE_BASIC, 'slides', '11-steps.html'), 'utf8');
  const free = readFileSync(join(FIXTURE_BASIC, 'slides', '15-free.html'), 'utf8');
  const deckRoot = writeMiniDeck(root, PAGE_DECK_ID, [
    { file: '01-bullets.html', source: bullets },
    { file: '02-steps.html', source: steps },
    { file: '03-free.html', source: free },
  ]);
  cpSync(join(FIXTURE_BASIC, 'assets'), join(deckRoot, 'assets'), { recursive: true, force: true });
  return deckRoot;
}

export function pageSlideFile(root: string, file: string): string {
  return join(root, PAGE_DECK_ID, 'slides', file);
}

/* -------------------------------------------------------------------------- */
/* Structural Playwright types (verify has no DOM lib)                        */
/* -------------------------------------------------------------------------- */

export interface PgMouse {
  click(x: number, y: number, options?: { clickCount?: number }): Promise<void>;
  dblclick(x: number, y: number): Promise<void>;
  move(x: number, y: number, options?: { steps?: number }): Promise<void>;
  down(): Promise<void>;
  up(): Promise<void>;
}
export interface PgKeyboard {
  press(key: string): Promise<void>;
  type(text: string): Promise<void>;
  insertText(text: string): Promise<void>;
  down(key: string): Promise<void>;
  up(key: string): Promise<void>;
}
export interface PgDialog {
  message(): string;
  type(): string;
  accept(): Promise<void>;
  dismiss(): Promise<void>;
}
export interface PgPage {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  exposeFunction(name: string, fn: (...args: unknown[]) => unknown): Promise<void>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  mouse: PgMouse;
  keyboard: PgKeyboard;
  waitForTimeout(ms: number): Promise<void>;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  on(event: 'console', listener: (message: { type(): string; text(): string }) => void): void;
  on(event: 'dialog', listener: (dialog: PgDialog) => void): void;
  click(selector: string, options?: { timeout?: number }): Promise<void>;
  focus(selector: string): Promise<void>;
  close(): Promise<void>;
  setViewportSize?(size: { width: number; height: number }): Promise<void>;
  screenshot?(options: { path?: string; fullPage?: boolean }): Promise<unknown>;
}

export async function waitFor(page: PgPage, label: string, predicate: () => Promise<boolean>, timeoutMs = 20_000): Promise<void> {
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
  throw new Error(`waitFor timed out: ${label} (last=${JSON.stringify(last)})`);
}

export interface OpenPageStandOptions {
  sessionId?: string;
  busy?: boolean;
  /** Unmodified real `dist/client.js` text. */
  clientCode: string;
  /** Optional viewport (screenshots) — the test pages use the Playwright default. */
  viewport?: { width: number; height: number };
}

/**
 * Loads the full-page stand into `page`: vendored React/ReactDOM, the stand
 * runtime, the real (unmodified) client bundle, then boots the real page with
 * the real host bridge. Commands go to `runUi(service, …)`.
 */
export async function openPageStand(page: PgPage, service: DeckService, options: OpenPageStandOptions): Promise<void> {
  const assets = readPageStandAssets();
  await page.exposeFunction('__prsHostCall', async (name: unknown, args: unknown) => runUi(service, String(name), args));
  if (options.viewport) await page.setViewportSize?.(options.viewport);
  await page.setContent(PAGE_STAND_HTML);
  await page.addScriptTag({ content: assets.react });
  await page.addScriptTag({ content: assets.reactDom });
  await page.addScriptTag({ content: assets.stand });
  await page.addScriptTag({ content: options.clientCode });
  await page.evaluate(
    (cfg) => {
      const w = globalThis as unknown as { __prsPageStand: { boot(config: Record<string, unknown>): Promise<unknown> } };
      return w.__prsPageStand.boot(cfg);
    },
    { sessionId: options.sessionId || PAGE_SESSION, busy: options.busy === true, mountId: 'app' },
  );
}

/**
 * Opens the stand, waits for the deck list and opens the `page-deck` deck (the
 * page's own deck button → `prs_deck_open` → first slide preview).
 */
export async function openPageDeck(page: PgPage, service: DeckService, options: OpenPageStandOptions): Promise<void> {
  await openPageStand(page, service, options);
  await waitFor(page, 'deck list', () =>
    page.evaluate(() => {
      const doc = (globalThis as unknown as { document: { querySelectorAll(selector: string): ArrayLike<unknown> } }).document;
      return doc.querySelectorAll('.prs-deck').length > 0;
    }),
  );
  await page.click('.prs-deck');
  await waitFor(page, 'first slide rendered', () =>
    page.evaluate(() => {
      const w = globalThis as unknown as {
        document: { querySelector(selector: string): { shadowRoot?: { querySelector(selector: string): unknown } | null; textContent?: string | null } | null };
      };
      const host = w.document.querySelector('.prs-shadow-host');
      if (!host || !host.shadowRoot) return false;
      const title = host.shadowRoot.querySelector('[data-id="title"]');
      const heading = w.document.querySelector('.prs-slide-title');
      return !!title && !!heading && String(heading.textContent || '').includes('Why algorithms matter');
    }),
  );
  await page.waitForTimeout(150);
}
