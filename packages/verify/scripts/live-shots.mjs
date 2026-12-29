#!/usr/bin/env node
/**
 * T5.5 M3 — живой smoke вкладки «История» на РЕАЛЬНОМ запущенном DSH (headless Chromium).
 *
 * Перенос и обобщение `spikes/live-gui*.mjs` (main-репозиторий): вход по token-URL,
 * «Презентации» → дека → вкладка «История» → снимки доступных состояний в `--out`.
 * Скрипт READ-ONLY по отношению к деке: не редактирует канву, не создаёт варианты,
 * не подтверждает возврат (confirm только открывается и отменяется), не пишет в
 * `~/Documents/decks` владельца. Живой DSH должен быть уже запущен; скрипт вне verify.
 *
 * Использование:
 *   node packages/verify/scripts/live-shots.mjs \
 *     [--url <http(s) token-url | путь к login-url.txt>]   (по умолчанию ~/.dsh/remote/interactive/login-url.txt)
 *     [--deck-root <путь к подготовленной копии деки>]
 *     [--out <dir>]                                        (по умолчанию docs/reports/img/stage-5/live-T5.5)
 *
 * Подготовка копии деки с 7 коммитами (`manual:`/`export:`/`external:`/`restore:`/
 * `manual: thumbnails` ×2 + `variant/alt`) — `live-shots.fixture.mjs`:
 *   node packages/verify/scripts/live-shots.fixture.mjs <decksRoot>   # → <decksRoot>/live-shots-hash-tables
 * либо `--prepare-fixture <decksRoot>` (тогда копия готовится перед запуском).
 *
 * ВАЖНО про `--deck-root`: в GUI Presentation Studio НЕТ выбора каталога дек — живой
 * DSH показывает только деки из своего `decksRoot`. Поэтому:
 *   - если подготовленная копия лежит внутри `decksRoot` живого DSH (DSH запущен с
 *     `decksRoot`, указывающим на её родителя) — скрипт откроет её по `.prs-deck-id`;
 *   - иначе скрипт честно откатывается на текущую деку (`hash-tables-lru`, иначе первую
 *     в списке), снимает только доступные ей состояния и пишет `fallback: true` +
 *     `fallbackReason` в `report.json`. На деке владельца с единственным `deck: created`
 *     доступны список/деталь корня; compare/zoom/restore confirm/service/detached/два
 *     notice требуют подготовленной истории и в fallback честно попадают в `skipped`.
 *
 * Что снимается (если состояние доступно на открытой деке):
 *   00-editor-deck-open     — редактор-страница (read-only, без правок);
 *   01-history-list         — вкладка «История»: список коммитов/варианты;
 *   02-history-empty        — подсказка «История наполнится…» у одинокого `deck: created` (m5);
 *   03-history-diff         — деталь коммита + diff выбранного слайда;
 *   04-restore-confirm      — подтверждение возврата (только открыть и отменить!);
 *   05-service-list         — развёрнутая группа «Показать служебные» (m2);
 *   06-service-detail       — служебный коммит: причина disabled текстом (m12);
 *   07-compare              — сравнение веток A/B (если есть ≥2 веток);
 *   08-compare-zoom         — overlay сравнения (hi-res изображение, если есть `thumbnails/large`);
 *   09-detached             — «не на ветке».
 * `busy` и «два notice» требуют реальной операции/внешнего изменения — в read-only
 * smoke они не форсируются и попадают в `skipped` с причиной.
 *
 * В `report.json` пишутся: выбор деки/fallback, счётчики, снятые/пропущенные состояния,
 * ЖИВАЯ палитра DSH (`getComputedStyle(document.body)` по токенам `dsh-light-theme.mjs`)
 * и сверка `matchesStand` (эталон стенда = живая тема), console/page errors.
 *
 * Требуется запущенный DSH и Chromium (`npm run setup:browser`). Код выхода 0 — снимки
 * и отчёт записаны (даже при fallback), 1 — ошибка входа/открытия/записи.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DSH_LIGHT_THEME } from './dsh-light-theme.mjs';
import { prepareLiveDeck } from './live-shots.fixture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const args = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && typeof args[i + 1] === 'string' && !args[i + 1].startsWith('--') ? args[i + 1] : fallback;
};

const OUT = resolve(ROOT, opt('--out', 'docs/reports/img/stage-5/live-T5.5'));
mkdirSync(OUT, { recursive: true });

let deckRoot = opt('--deck-root', null);
const prepareParent = opt('--prepare-fixture', null);
let fixture = null;
if (prepareParent !== null) {
  fixture = prepareLiveDeck({ decksRoot: resolve(prepareParent) });
  if (deckRoot === null) deckRoot = fixture.root;
  console.log(`live-shots: подготовлена fixture-дека ${fixture.root} (${fixture.commits.length} коммитов, ветки ${fixture.branches.join(', ')})`);
}
const wantedDeckId = deckRoot !== null ? basename(resolve(deckRoot)) : null;

let loginUrl = opt('--url', join(homedir(), '.dsh', 'remote', 'interactive', 'login-url.txt'));
if (!/^https?:\/\//i.test(loginUrl)) loginUrl = readFileSync(loginUrl, 'utf8').trim();
const displayUrl = loginUrl.replace(/([?&]token=)[^&]+/i, '$1***');

function normalizeHex(value) {
  let v = String(value || '').trim().toLowerCase();
  const short = /^#([0-9a-f]{3})$/.exec(v);
  if (short) v = '#' + short[1].split('').map((ch) => ch + ch).join('');
  return v;
}

const pw = await import('playwright');
const browser = await pw.chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'ru-RU' });
const page = await context.newPage();

const report = {
  task: 'T5.5 M3 live smoke (read-only)',
  startedAt: new Date().toISOString(),
  url: displayUrl,
  out: OUT,
  fixture: fixture !== null ? { root: fixture.root, commits: fixture.commits.map((c) => c.subject) } : null,
  deck: { requested: wantedDeckId, opened: null, fallback: false, fallbackReason: null, availableIds: [] },
  counts: { commits: 0, variants: 0, serviceCommits: 0 },
  livePalette: {},
  matchesStand: null,
  captured: [],
  skipped: [],
  logs: [],
  pageErrors: [],
  error: null,
};

const logs = report.logs;
const pageErrors = report.pageErrors;
page.on('console', (message) => {
  if (message.type() === 'error') logs.push('console.error: ' + message.text().slice(0, 220));
});
page.on('pageerror', (error) => pageErrors.push(String(error).slice(0, 300)));

const pause = (ms) => page.waitForTimeout(ms);
async function shot(name) {
  const file = join(OUT, `${name}.png`);
  await page.screenshot({ path: file });
  report.captured.push(`${name}.png`);
  console.log(`live-shots: ${name}.png`);
}
async function count(selector) {
  return page.evaluate((sel) => document.querySelectorAll(sel).length, selector);
}
async function texts(selector) {
  return page.evaluate((sel) => Array.from(document.querySelectorAll(sel)).map((el) => String(el.textContent || '').trim().replace(/\s+/g, ' ')), selector);
}
async function attr(selector, name) {
  return page.evaluate(
    ({ sel, attrName }) => {
      const el = document.querySelector(sel);
      return el ? el.getAttribute(attrName) : null;
    },
    { sel: selector, attrName: name },
  );
}
async function waitFor(label, predicate, timeoutMs = 30_000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await predicate();
      if (last === true) return;
    } catch (error) {
      last = String(error && error.stack ? error.stack : error).slice(0, 600);
    }
    await pause(120);
  }
  throw new Error(`waitFor timed out: ${label} (last=${JSON.stringify(last)})`);
}

try {
  await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 60_000 });
  await pause(6000);
  const entry = page.getByText('Презентации').first();
  await entry.waitFor({ timeout: 20_000 });
  await entry.click();
  await pause(4000);
  await page.locator('.prs-deck').first().waitFor({ timeout: 30_000 });

  const availableIds = await page.evaluate(() => Array.from(document.querySelectorAll('.prs-deck')).map((el) => String(el.querySelector('.prs-deck-id')?.textContent || '').trim()));
  report.deck.availableIds = availableIds;
  let openedId = null;
  if (wantedDeckId !== null && availableIds.includes(wantedDeckId)) openedId = wantedDeckId;
  else if (availableIds.includes('hash-tables-lru')) openedId = 'hash-tables-lru';
  else openedId = availableIds[0] ?? null;
  if (openedId === null) throw new Error('в живом DSH нет ни одной деки в списке: ' + JSON.stringify(availableIds));
  if (wantedDeckId !== null && openedId !== wantedDeckId) {
    report.deck.fallback = true;
    report.deck.fallbackReason = `дека «${wantedDeckId}» не входит в decksRoot живого DSH (в GUI нет выбора каталога дек); открыта текущая дека «${openedId}»`;
  }
  report.deck.opened = openedId;
  const wantedIndex = availableIds.indexOf(openedId);
  await page.locator('.prs-deck').nth(wantedIndex).click();
  await page.locator('.prs-shadow-host, .prs-canvas-error').first().waitFor({ timeout: 120_000 });
  await pause(2500);

  // Живая палитра DSH: computed-значения токенов на body (design-platform.css → body{…}).
  const liveRaw = await page.evaluate((names) => {
    const cs = getComputedStyle(document.body);
    const out = {};
    for (const name of names) out[name] = cs.getPropertyValue(name).trim();
    return out;
  }, Object.keys(DSH_LIGHT_THEME));
  for (const [name, raw] of Object.entries(liveRaw)) {
    report.livePalette[name] = raw;
    const expected = DSH_LIGHT_THEME[name];
    if (normalizeHex(raw) !== normalizeHex(expected)) report.matchesStand = false;
  }
  if (report.matchesStand === null) report.matchesStand = true;

  await shot('00-editor-deck-open');

  // ---- История: список.
  await page.locator('#prs-tab-history').click();
  await waitFor('history panel loaded', async () => (await count('.prs-commit')) > 0 || (await count('.prs-history-empty-hint')) > 0 || (await count('.prs-empty')) > 0, 25_000);
  await pause(1800);
  report.counts.commits = await count('.prs-commit');
  report.counts.variants = await count('.prs-variant');
  report.historyTexts = (await texts('.prs-history-subtitle, .prs-commit-subject, .prs-source-badge, .prs-history-pagination, .prs-history-empty-hint, .prs-history-branch-chip, .prs-variant-name')).slice(0, 40);
  await shot('01-history-list');

  if ((await count('.prs-history-empty-hint')) > 0) {
    await shot('02-history-empty');
  } else {
    report.skipped.push({ state: 'empty', reason: 'на деке больше одного коммита — пустое состояние не применимо' });
  }

  // ---- Деталь коммита + diff (только если есть не-HEAD коммит).
  if (report.counts.commits >= 2) {
    await page.locator('.prs-commit').nth(1).click();
    await waitFor('detail + diff', async () => (await count('.prs-history-detail')) === 1 && ((await count('.prs-diff-row')) > 0 || (await count('.prs-empty')) > 0), 25_000);
    await pause(1300);
    await shot('03-history-diff');

    // ---- Подтверждение возврата: ТОЛЬКО открыть и отменить (read-only smoke).
    if ((await count('.prs-history-return-btn')) === 1 && (await attr('.prs-history-return-btn', 'disabled')) === null) {
      await page.locator('.prs-history-return-btn').click();
      await waitFor('restore confirm open', async () => (await count('.prs-history-confirm')) === 1, 10_000);
      await pause(500);
      await page.evaluate(() => {
        const aside = document.querySelector('.prs-inspector');
        const confirm = document.querySelector('.prs-history-confirm');
        if (aside && confirm) aside.scrollTop += confirm.getBoundingClientRect().bottom - aside.getBoundingClientRect().bottom + 16;
      });
      await pause(450);
      await shot('04-restore-confirm');
      await page.locator('.prs-restore-cancel').click();
      await waitFor('restore confirm cancelled', async () => (await count('.prs-history-confirm')) === 0, 10_000);
      await pause(350);
    } else {
      report.skipped.push({ state: 'restore-confirm', reason: 'кнопка возврата disabled для выбранного коммита' });
    }
  } else {
    report.skipped.push({ state: 'diff', reason: 'на деке < 2 коммитов' });
    report.skipped.push({ state: 'restore-confirm', reason: 'на деке < 2 коммитов' });
  }

  // ---- Служебные коммиты.
  if ((await count('.prs-history-service-toggle')) > 0) {
    report.counts.serviceCommits = Number((await attr('.prs-history-service-toggle', 'data-service-count')) || '0');
    await page.locator('.prs-history-service-toggle').click();
    await waitFor('service rows', async () => (await count('.prs-commit-service')) >= 1, 10_000);
    await pause(900);
    await page.evaluate(() => {
      const aside = document.querySelector('.prs-inspector');
      const block = document.querySelector('.prs-history-service-block');
      if (aside && block) aside.scrollTop += block.getBoundingClientRect().top - aside.getBoundingClientRect().top - 90;
    });
    await pause(350);
    await shot('05-service-list');
    await page.locator('.prs-commit-service').first().click();
    await waitFor('service detail', async () => (await count('.prs-history-detail')) === 1 && (await count('.prs-service-note')) === 1, 15_000);
    await pause(900);
    await shot('06-service-detail');
    await page.locator('.prs-history-service-toggle').click();
    await pause(400);
  } else {
    report.skipped.push({ state: 'service', reason: 'на ветке нет служебных коммитов (только thumbnails/)' });
  }

  // ---- Сравнение + zoom (нужны ≥2 ветки; ничего не меняет).
  const variants = await count('.prs-variant');
  if (variants >= 2 && (await count('.prs-compare-open')) === 1 && (await attr('.prs-compare-open', 'disabled')) === null) {
    await page.locator('.prs-compare-open').click();
    await waitFor('compare result', async () => (await count('.prs-compare-img')) === 2, 25_000);
    await waitFor('compare images decoded', async () => {
      const ok = await page.evaluate(() => Array.from(document.querySelectorAll('.prs-compare-img')).every((img) => img.complete && img.naturalWidth > 0));
      return ok;
    }, 15_000);
    await pause(900);
    await page.evaluate(() => {
      const aside = document.querySelector('.prs-inspector');
      const form = document.querySelector('.prs-compare-form');
      if (aside && form) aside.scrollTop = form.getBoundingClientRect().top - aside.getBoundingClientRect().top + aside.scrollTop - 8;
    });
    await pause(350);
    await shot('07-compare');
    if ((await count('.prs-compare-zoom[data-zoom-side="b"]')) === 1) {
      await page.locator('.prs-compare-zoom[data-zoom-side="b"]').click();
      await waitFor('zoom overlay', async () => (await count('.prs-history-overlay')) === 1, 10_000);
      await waitFor('zoom image decoded', async () => page.evaluate(() => {
        const img = document.querySelector('.prs-history-overlay-img');
        return !!img && img.complete && img.naturalWidth > 0;
      }), 15_000);
      await pause(500);
      await shot('08-compare-zoom');
      await page.keyboard.press('Escape');
      await waitFor('zoom closed', async () => (await count('.prs-history-overlay')) === 0, 10_000);
      await pause(350);
    }
    if ((await count('.prs-compare-cancel')) === 1) {
      await page.locator('.prs-compare-cancel').click();
      await pause(400);
    }
  } else {
    report.skipped.push({ state: 'compare+zoom', reason: variants < 2 ? 'в деке < 2 веток (вариантов)' : 'кнопка «Сравнить» недоступна' });
  }

  // ---- Detached HEAD.
  if ((await count('.prs-history-branch-chip[data-detached="true"]')) > 0) {
    await page.evaluate(() => {
      const aside = document.querySelector('.prs-inspector');
      if (aside) aside.scrollTop = 0;
    });
    await pause(450);
    await shot('09-detached');
  } else {
    report.skipped.push({ state: 'detached', reason: 'ветка привязана (не detached HEAD)' });
  }

  report.skipped.push({ state: 'busy', reason: 'read-only smoke не запускает операции с версиями; баннер gitBusy требует реальной операции' });
  report.skipped.push({ state: 'two-notices', reason: 'read-only smoke не создаёт ошибок/внешних правок; два notice требуют error + externalChange' });
  report.finishedAt = new Date().toISOString();
  console.log('live-shots: OK → ' + OUT);
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error);
  report.finishedAt = new Date().toISOString();
  try {
    await page.screenshot({ path: join(OUT, '99-error.png') });
    report.captured.push('99-error.png');
  } catch {
    /* nothing to capture */
  }
  console.error('live-shots: ' + report.error);
} finally {
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(
    JSON.stringify(
      {
        out: OUT,
        deck: report.deck,
        counts: report.counts,
        matchesStand: report.matchesStand,
        captured: report.captured,
        skipped: report.skipped.map((s) => s.state),
        error: report.error,
      },
      null,
      2,
    ),
  );
  await browser.close();
}
process.exitCode = report.error !== null ? 1 : 0;
