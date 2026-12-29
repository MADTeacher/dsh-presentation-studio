/**
 * T4.2 — иллюстративные скриншоты «текст прямо в канве» для отчёта этапа 4.
 *
 * ВАЖНО: это НЕ живой DSH. Стенд Playwright поднимает РЕАЛЬНЫЙ собранный
 * `dist/client.js`, достаёт из него зарегистрированную фичу `canvas-text`
 * (через перехват `prsExtensions.canvasFeatures.push` при вызове фабрики
 * модуля) и вставляет её в Shadow-DOM стенд, похожий на T4.1: реальный
 * `prs_slide_preview` даёт html/стили/исходник, реальный `prs_slide_patch`
 * (host: validate + compile + атомарная запись) выполняет каждую правку.
 * `holdPreview` стенда откладывает html хоста, пока идёт редактирование, и
 * применяет его на `release()` — как workbench T4.1. В шапке каждого снимка
 * это указано: «Playwright-стенд · реальный dist/client.js + реальный host ·
 * не живой DSH».
 *
 * Сценарий: временная копия `fixtures/decks/real/hash-tables-lru`:
 *   01-before.png   — слайд `bullets` до правки + строки файла;
 *   02-editing.png  — двойной клик по `li[data-id=b1]`: contenteditable,
 *                     зелёная рамка `prs-editing`, `holdPreview`; набран
 *                     текст, файл ещё не изменён (дебаунс/до blur);
 *   03-after.png    — blur → один `replaceRange` → `prs_slide_patch`: слайд
 *                     перерисован хостом, в файле изменён только этот li;
 *   04-after-split.png — Enter в середине li → новый `<li data-id="li-1">`
 *                     (один replaceRange) + набранный текст (второй
 *                     replaceRange по свежему contentRange);
 *   05-table-cell.png — слайд `table`: правка td (rowIndex=5, cellIndex=1,
 *                     tableId=table) — меняется только текст ячейки;
 *   06-formula.png  — слайд `bullets` после правки li с формулой `$O(1)$`:
 *                     в файле формула осталась `$…$`, превью снова KaTeX.
 *
 * Запуск (вручную, не входит в npm run verify):
 *   pnpm exec vitest run --config packages/verify/vitest.shots.config.ts
 * Пишет docs/reports/img/stage-4/T4.2/*.png. Chromium ставится `npm run setup:browser`.
 */
import { cpSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, it } from 'vitest';
import { chromium } from 'playwright';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { REPO_ROOT, makeTempRoot, readText, runUi } from '../src/editor/helpers';
import { canvasTextStandRuntime } from '../src/editor/canvas-text.helpers';

const OUT = join(REPO_ROOT, 'docs', 'reports', 'img', 'stage-4', 'T4.2');
const DIST = join(REPO_ROOT, 'packages', 'plugin-dsh', 'dist', 'client.js');
const FIXTURE_REAL = join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru');

/* Minimal structural views (verify has no DOM lib; scripts are not typechecked by tsc). */
interface ShotEl {
  textContent: string | null;
  getAttribute(name: string): string | null;
  querySelectorAll(selector: string): ArrayLike<ShotEl>;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
  focus(): void;
  ownerDocument: ShotDoc;
}
interface ShotRange {
  setStart(node: unknown, offset: number): void;
  collapse(toStart?: boolean): void;
}
interface ShotSelection {
  removeAllRanges(): void;
  addRange(range: unknown): void;
}
interface ShotDoc {
  getElementById(id: string): ShotEl | null;
  createTreeWalker(root: unknown, whatToShow: number): { nextNode(): { nodeValue: string | null } | null };
  createRange(): ShotRange;
  activeElement: ShotEl | null;
}
interface ShotShadowRoot {
  activeElement: ShotEl | null;
  querySelectorAll(selector: string): ArrayLike<ShotEl>;
  getSelection?(): ShotSelection;
}
interface ShotEditable {
  id?: string;
  tag: string;
  sourceRange: { start: number; end: number };
  contentRange: { start: number; end: number };
  rowIndex?: number;
  cellIndex?: number;
  tableId?: string;
  domPath?: Array<{ tag: string; index: number }>;
}
interface ShotSnapshot {
  state: { source: string; editing: boolean; pending: boolean; holdCount: number; editables: ShotEditable[] };
  calls: { applyOps: Array<{ ops: Array<Record<string, unknown>> }> };
}
interface ShotStand {
  open(config: { deckId: string; slideId: string }): Promise<unknown>;
  snapshot(): ShotSnapshot;
  nodes(): { shadowRoot: ShotShadowRoot };
  active(): { id: string | null; tag: string } | null;
}
interface ShotWin {
  __prsStand: ShotStand;
  __prsModuleCapture?: { factory(require: (name: string) => unknown): unknown };
  __prsInstallCanvasTextCaptured?: (surface: unknown) => () => void;
  __prsTranslations?: Record<string, string>;
  document: ShotDoc;
  getSelection(): ShotSelection;
  Event: new (type: string, init?: Record<string, unknown>) => unknown;
}
interface ShotPage {
  setContent(html: string): Promise<void>;
  addScriptTag(options: { content: string }): Promise<unknown>;
  evaluate<R>(fn: () => R | Promise<R>): Promise<R>;
  evaluate<R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  exposeFunction(name: string, fn: (...args: unknown[]) => unknown): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  mouse: { click(x: number, y: number): Promise<void>; dblclick(x: number, y: number): Promise<void> };
  keyboard: { press(key: string): Promise<void>; type(text: string): Promise<void> };
  screenshot(options: { path: string; fullPage?: boolean }): Promise<unknown>;
  on(event: 'pageerror', listener: (error: unknown) => void): void;
  close(): Promise<void>;
}

let root = '';
let deckId = '';
let service: DeckService;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
let page: ShotPage | undefined;
const errors: string[] = [];

const PAGE_HTML = [
  '<!doctype html><html lang="ru"><head><meta charset="utf-8"><style>',
  '* { box-sizing: border-box; }',
  'html, body { margin: 0; background: #eef1f5; color: #182230; font-family: "Segoe UI", system-ui, sans-serif; }',
  '.shell { width: 1232px; margin: 18px auto 16px; display: flex; flex-direction: column; gap: 10px; }',
  '.caption { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; }',
  '.caption strong { font-size: 15px; font-weight: 650; }',
  '.caption .right { font-size: 11.5px; color: #5b6675; }',
  '.slide-frame { width: 1152px; height: 648px; border: 1px solid #cdd4de; border-radius: 10px; overflow: hidden; background: #fff; box-shadow: 0 2px 8px rgba(16, 24, 40, 0.08); }',
  '#canvas-host { width: 1920px; height: 1080px; transform: scale(0.6); transform-origin: top left; }',
  '.source { border: 1px solid #cdd4de; border-radius: 10px; background: #fff; overflow: hidden; }',
  '.source-head { display: flex; justify-content: space-between; align-items: center; padding: 6px 12px; background: #f4f6f9; border-bottom: 1px solid #e1e6ed; font-size: 12px; color: #475467; }',
  '.source-head code { font: 12.5px ui-monospace, Consolas, monospace; color: #182230; }',
  'pre#source { margin: 0; padding: 9px 14px 10px; font: 12.5px/1.55 ui-monospace, Consolas, monospace; white-space: pre-wrap; word-break: break-word; color: #1d2939; min-height: 54px; max-height: 190px; overflow: hidden; }',
  '.notes { font-size: 11.5px; line-height: 1.5; color: #5b6675; padding: 0 2px; }',
  '.notes code { font: 11.5px ui-monospace, Consolas, monospace; color: #182230; }',
  '</style></head><body><div class="shell">',
  '<div class="caption"><strong>Presentation Studio · T4.2 — текст прямо в канве · <span id="scene">01 · до правки</span></strong>',
  '<span class="right">Playwright-стенд · реальный dist/client.js (фича canvas-text) + реальный host · не живой DSH</span></div>',
  '<div class="slide-frame"><div id="canvas-host"></div></div>',
  '<div class="source"><div class="source-head"><span id="source-title">файл слайда</span><code id="source-file">slides/02-bullets.html</code></div><pre id="source"></pre></div>',
  '<div class="notes" id="notes"></div>',
  '</div></body></html>',
].join('\n');

const TRANSLATIONS: Record<string, string> = {
  textEditLabel: 'Правка текста в канве',
  textSanitized: 'Часть форматирования удалена: разрешены strong, em, code, a, br, sup, sub, kbd, mark (удалено: {0})',
  textEditAria: 'Текст слайда: редактирование в канве',
  textEditUnavailable: 'Этот элемент нельзя редактировать в канве',
  textPasteDropped: 'Вставка файлов не поддерживается',
  listItemNew: 'Новый пункт списка',
  listItemDelete: 'Удаление пункта списка',
  textEditBusy: 'Агент работает — правка текста отменена',
  textEditFailed: 'Не удалось применить правку текста',
  textEditConflict: 'Исходник слайда изменился — правка текста не записана',
};

beforeAll(async () => {
  root = makeTempRoot('prs-canvas-text-shots-');
  deckId = 'shots-deck';
  cpSync(FIXTURE_REAL, join(root, deckId), { recursive: true });
  service = new DeckService({ decksRoot: root });
  mkdirSync(OUT, { recursive: true });
  browser = await chromium.launch({ headless: true });
  try {
    page = (await browser.newPage({ viewport: { width: 1280, height: 960 } })) as unknown as ShotPage;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Chromium для canvas-text-shots не запустился. Установите браузер: npm run setup:browser. Причина: ${reason}`);
  }
  const shotPage = page;
  shotPage.on('pageerror', (error) => errors.push(error instanceof Error ? error.message : String(error)));
  await shotPage.exposeFunction('__prsHostCall', async (name: unknown, args: unknown) => runUi(service, String(name), args));
  await shotPage.setContent(PAGE_HTML);
  await shotPage.evaluate((translations) => {
    const w = globalThis as unknown as ShotWin & { __ModuleLoader__?: { load(cap: unknown): void } };
    w.__ModuleLoader__ = {
      load(cap: unknown): void {
        w.__prsModuleCapture = cap as { factory(require: (name: string) => unknown): unknown };
      },
    };
    w.__prsTranslations = translations;
  }, TRANSLATIONS);
  // 1) Real built client: its factory registers { id: 'canvas-text', install } into prsExtensions.canvasFeatures.
  await shotPage.addScriptTag({ content: readFileSync(DIST, 'utf8') });
  const captured = await shotPage.evaluate(() => {
    const w = globalThis as unknown as ShotWin;
    const cap = w.__prsModuleCapture;
    if (!cap || typeof cap.factory !== 'function') throw new Error('dist/client.js did not call __ModuleLoader__.load');
    const hook = (): never => {
      throw new Error('React hooks must not run while loading the client module');
    };
    const fakeReact = { createElement: () => null, Fragment: Symbol('Fragment'), useState: hook, useRef: hook, useEffect: hook, useMemo: hook, useCallback: hook };
    const fakeReactDom = { createPortal: () => null };
    const found: Array<{ id: string; install: (surface: unknown) => () => void }> = [];
    const originalPush = Array.prototype.push;
    Array.prototype.push = function patchedPush(this: unknown[], ...items: unknown[]): number {
      for (const item of items) {
        if (item && typeof item === 'object' && (item as { id?: unknown }).id === 'canvas-text' && typeof (item as { install?: unknown }).install === 'function') {
          originalPush.call(found, item as { id: string; install: (surface: unknown) => () => void });
        }
      }
      return originalPush.apply(this, items);
    } as typeof Array.prototype.push;
    try {
      cap.factory((name: string) => {
        if (name === 'react') return fakeReact;
        if (name === 'react-dom') return fakeReactDom;
        throw new Error(`unexpected require(${name})`);
      });
    } finally {
      Array.prototype.push = originalPush;
    }
    if (found.length !== 1) throw new Error(`canvas-text feature registrations: ${found.length}`);
    w.__prsInstallCanvasTextCaptured = found[0]!.install;
    return { id: found[0]!.id };
  });
  if (captured.id !== 'canvas-text') throw new Error('real dist feature was not captured');
  // 2) The stand runtime only (feature itself comes from the captured dist registration, not from source fragments).
  await shotPage.addScriptTag({ content: canvasTextStandRuntime() });
});

afterAll(async () => {
  if (page !== undefined) await page.close();
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
});

/* -------------------------------------------------------------------------- */
/* Helpers                                                                     */
/* -------------------------------------------------------------------------- */

async function snapshot(): Promise<ShotSnapshot> {
  if (page === undefined) throw new Error('no page');
  return page.evaluate(() => (globalThis as unknown as ShotWin).__prsStand.snapshot());
}

async function waitFor(label: string, predicate: () => Promise<boolean>, timeoutMs = 45_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (await predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}

async function waitIdle(): Promise<void> {
  try {
    await waitFor('idle', async () => {
      const s = await snapshot();
      return s.state.editing === false && s.state.pending === false && s.state.holdCount === 0;
    });
  } catch {
    const s = await snapshot();
    const active = page === undefined ? null : await page.evaluate(() => {
      const w = globalThis as unknown as ShotWin & { __prsStand: { active(): unknown } };
      return w.__prsStand.active();
    });
    throw new Error(
      `timeout idle: editing=${String(s.state.editing)} pending=${String(s.state.pending)} hold=${String(s.state.holdCount)} ops=${s.calls.applyOps.length} active=${JSON.stringify(active)} errors=${errors.join(' | ')}`,
    );
  }
}

async function rectOfText(tag: string, text: string): Promise<{ x: number; y: number; width: number; height: number }> {
  if (page === undefined) throw new Error('no page');
  return page.evaluate((arg) => {
    const w = globalThis as unknown as ShotWin;
    const list = Array.from(w.__prsStand.nodes().shadowRoot.querySelectorAll(arg.tag));
    const el = list.find((item) => (item.textContent || '').includes(arg.text));
    if (!el) throw new Error(`not found: ${arg.tag} / ${arg.text}`);
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height };
  }, { tag, text });
}

async function dblclickText(tag: string, text: string): Promise<void> {
  if (page === undefined) throw new Error('no page');
  const rect = await rectOfText(tag, text);
  await page.mouse.dblclick(rect.x, rect.y);
  await waitFor('editing=true', async () => (await snapshot()).state.editing === true);
}

async function clickOutside(): Promise<void> {
  if (page === undefined) throw new Error('no page');
  await page.mouse.click(6, 6);
}

async function setCaretInsideActive(offset: number): Promise<void> {
  if (page === undefined) throw new Error('no page');
  await page.evaluate((arg) => {
    const w = globalThis as unknown as ShotWin;
    const rootEl = w.__prsStand.nodes().shadowRoot;
    const el = rootEl.activeElement;
    if (!el) throw new Error('no active element');
    el.focus();
    const doc = el.ownerDocument;
    const walker = doc.createTreeWalker(el, 4);
    let node = walker.nextNode();
    let remaining = arg;
    while (node) {
      const value = node.nodeValue || '';
      if (remaining <= value.length) break;
      remaining -= value.length;
      node = walker.nextNode();
    }
    if (!node) throw new Error('caret offset out of range');
    const range = doc.createRange();
    range.setStart(node, remaining);
    range.collapse(true);
    const sel = typeof rootEl.getSelection === 'function' ? rootEl.getSelection() : w.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }, offset);
}

async function setScene(scene: string, title: string, code: string, file: string, notesHtml: string): Promise<void> {
  if (page === undefined) throw new Error('no page');
  await page.evaluate((arg) => {
    const w = globalThis as unknown as ShotWin;
    const sceneEl = w.document.getElementById('scene');
    const titleEl = w.document.getElementById('source-title');
    const codeEl = w.document.getElementById('source');
    const fileEl = w.document.getElementById('source-file');
    const notesEl = w.document.getElementById('notes');
    if (sceneEl) sceneEl.textContent = arg.scene;
    if (titleEl) titleEl.textContent = arg.title;
    if (codeEl) codeEl.textContent = arg.code;
    if (fileEl) fileEl.textContent = arg.file;
    if (notesEl) notesEl.innerHTML = arg.notesHtml;
  }, { scene, title, code, file, notesHtml });
}

async function shot(name: string): Promise<void> {
  if (page === undefined) throw new Error('no page');
  await page.waitForTimeout(120);
  await page.screenshot({ path: join(OUT, name), fullPage: true });
}

function linesOf(source: string): string[] {
  return source.replace(/\n$/, '').split('\n');
}

function ulExcerpt(source: string): string {
  const lines = linesOf(source);
  const start = lines.findIndex((line) => line.includes('<ul '));
  const end = lines.findIndex((line) => line.includes('</ul>'));
  if (start < 0 || end < start) return source;
  return lines.slice(start, end + 1).join('\n');
}

function aroundExcerpt(source: string, needle: string, before = 1, after = 1): string {
  const lines = linesOf(source);
  const at = lines.findIndex((line) => line.includes(needle));
  if (at < 0) return ulExcerpt(source);
  return lines.slice(Math.max(0, at - before), Math.min(lines.length, at + after + 1)).join('\n');
}

/* -------------------------------------------------------------------------- */
/* The scenario                                                                */
/* -------------------------------------------------------------------------- */

it('captures before/editing/after/split/table/formula screenshots from the real dist feature and the real host', async () => {
  if (page === undefined) throw new Error('no page');
  const bulletsFile = join(root, deckId, 'slides', '02-bullets.html');
  const tableFile = join(root, deckId, 'slides', '10-table.html');

  // ---------- bullets: before ----------
  await page.evaluate(async (arg) => {
    await (globalThis as unknown as ShotWin).__prsStand.open(arg);
  }, { deckId, slideId: 'bullets' });
  let source = readText(bulletsFile);
  await setScene(
    '01 · до правки',
    'файл слайда · до правки',
    ulExcerpt(source),
    'slides/02-bullets.html',
    'Слайд <code>bullets</code> реальной деки <code>hash-tables-lru</code> (временная копия). HTML/стили — из <code>prs_slide_preview</code>, в Shadow DOM. Ниже — строки файла до правки.',
  );
  await shot('01-before.png');

  // ---------- bullets: editing (typed, not yet committed) ----------
  await dblclickText('li', 'Хеш-функции');
  await page.keyboard.type(' — проверено в канве');
  await setScene(
    '02 · редактирование (contenteditable)',
    'файл слайда · ввод ещё не записан',
    ulExcerpt(readText(bulletsFile)),
    'slides/02-bullets.html',
    'Двойной клик по <code>li[data-id=b1]</code>: <code>contenteditable=true</code>, <code>spellcheck=false</code>, <code>aria-label</code> (ru), класс <code>prs-editing</code> (зелёная рамка из overlay-CSS T4.1), <code>setEditing(true)</code> + <code>holdPreview()</code>. Содержимое построено из исходника, а не из скомпилированного DOM; ввод идёт в DOM, ответ хоста не перезаписывает канву, пока идёт ввод (дебаунс 400 мс / до blur).',
  );
  await shot('02-editing.png');

  // ---------- bullets: after commit ----------
  await clickOutside();
  await waitIdle();
  source = readText(bulletsFile);
  await setScene(
    '03 · после правки текста',
    'файл слайда · после blur → replaceRange → prs_slide_patch',
    ulExcerpt(source),
    'slides/02-bullets.html',
    'Клик вне → blur → flush: один <code>replaceRange</code> по <code>contentRange</code> → <code>prs_slide_patch</code> (валидация + компиляция + атомарная запись). <code>release()</code> применил html хоста — KaTeX/Shiki/стили снова отрисованы. Изменился только текст внутри этого <code>li</code>; тег, <code>data-id</code>, отступ и соседи — байт-в-байт.',
  );
  await shot('03-after.png');

  // ---------- bullets: Enter split in the middle + typed text in the new li ----------
  await dblclickText('li', 'Хеш-функции');
  const b1Inner = 'Хеш-функции: как ключ превращается в индекс массива — проверено в канве';
  await setCaretInsideActive(b1Inner.indexOf('как'));
  await page.keyboard.press('Enter');
  await page.keyboard.type('Новый пункт: ');
  await clickOutside();
  await waitIdle();
  source = readText(bulletsFile);
  await setScene(
    '04 · Enter в середине li → новый li-1',
    'файл слайда · split (replaceRange по sourceRange) + текст в новом li',
    ulExcerpt(source),
    'slides/02-bullets.html',
    'Enter в середине <code>li</code> → один <code>replaceRange</code> по <code>sourceRange</code>: открывающий тег и <code>data-id=b1</code> сохранены, после него с тем же отступом добавлен <code>&lt;li data-id="li-1"&gt;</code> (первый свободный <code>li-N</code> по всему исходнику). Набранный в новом <code>li</code> текст ушёл отдельным <code>replaceRange</code> уже по свежему <code>contentRange</code> (после ответа на split). Каждый коммит — одна запись истории. Повторный Enter на пустом новом li удаляет его через <code>removeElement</code> (fallback для компактного HTML — <code>replaceRange</code>).',
  );
  await shot('04-after-split.png');

  // ---------- table: real td cell by tableId/rowIndex/cellIndex ----------
  await page.evaluate(async (arg) => {
    await (globalThis as unknown as ShotWin).__prsStand.open(arg);
  }, { deckId, slideId: 'table' });
  await dblclickText('td', '37 233');
  await page.keyboard.type('!');
  await clickOutside();
  await waitIdle();
  const tableSource = readText(tableFile);
  await setScene(
    '05 · правка ячейки таблицы (td без data-id)',
    'файл слайда · ячейка rowIndex=5, cellIndex=1, tableId=table',
    aroundExcerpt(tableSource, '37 233', 1, 1),
    'slides/10-table.html',
    'Слайд <code>table</code>: двойной клик по <code>td</code> без <code>data-id</code>. Запись найдена по <code>tableId=table</code>, <code>rowIndex=5</code> (строки <code>thead</code> и <code>tbody</code> считаются подряд) и <code>cellIndex=1</code> — это та же ячейка, что и в <code>editables</code> хоста. <code>replaceRange</code> заменяет только внутренний текст ячейки; <code>&lt;td&gt;</code>, строка и соседние ячейки не меняются. Ячейка <code>th</code> с формулой <code>$m$</code> устроена так же (см. тесты).',
  );
  await shot('05-table-cell.png');

  // ---------- formula: li b3 of slide `bullets-2` has $O(1)$ and $O(|k|)$ ----------
  await page.evaluate(async (arg) => {
    await (globalThis as unknown as ShotWin).__prsStand.open(arg);
  }, { deckId, slideId: 'bullets-2' });
  const formulaFile = join(root, deckId, 'slides', '06-bullets-2.html');
  await dblclickText('li', 'Скорость');
  await page.keyboard.type(' — формула сохранена');
  await clickOutside();
  await waitIdle();
  const formulaSource = readText(formulaFile);
  const formulaLine = linesOf(formulaSource).find((line) => line.includes('data-id="b3"')) ?? '';
  await setScene(
    '06 · формула $O(1)$: KaTeX после release',
    'файл слайда · li b3 после правки текста',
    formulaLine,
    'slides/06-bullets-2.html',
    'Слайд <code>bullets-2</code>: правка текста в <code>li</code>, где есть формулы. В contenteditable они видны как исходные <code>$O(1)$</code> / <code>$O(|k|)$</code> (не KaTeX-DOM), в файле остаются <code>$O(1)$</code> и <code>$O(|k|)$</code>, а после <code>release()</code> хост-html снова рисует их через KaTeX. Остальные li и контейнер списка не изменились.',
  );
  await shot('06-formula.png');

  if (errors.length > 0) throw new Error(`page errors: ${errors.join(' | ')}`);
  // All screenshots exist and are non-trivial PNGs.
  for (const name of ['01-before.png', '02-editing.png', '03-after.png', '04-after-split.png', '05-table-cell.png', '06-formula.png']) {
    const bytes = readFileSync(join(OUT, name));
    if (bytes.length < 10_000) throw new Error(`screenshot ${name} is suspiciously small: ${bytes.length}`);
  }
});
