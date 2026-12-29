#!/usr/bin/env node
/**
 * T4.1 — иллюстративные скриншоты редактора кода для отчёта этапа 4.
 *
 * ВАЖНО: это НЕ живой DSH (DSH в T4.1 не перезапускался). Снимается реальный
 * `dist/editor.bundle.js` (CodeMirror 6 + тема/подсветка/диагностики T4.1) в
 * standalone-странице Playwright: «до» — исходник `fixtures/decks/basic/slides/
 * 03-bullets.html`, «после» — текст заголовка изменён, «ошибка» — в исходник
 * добавлен запрещённый тег и вызван `setDiagnostics` (так редактор показывает
 * ошибку валидации: красная линия + title). DSH-токены темы на стенде заданы
 * РЕАЛЬНЫМИ значениями светлой темы DSH (T5.5 M3: `./dsh-light-theme.mjs`,
 * снято с `app.asar` → `design-platform.css`, блок light `body{…}`); в приложении
 * они приходят из той же темы DSH. Старая «стендовая» палитра (синий/зелёный/
 * янтарный/фиолетовый и серые подложки) больше не используется — она маскировала
 * дефекты контраста и «белое на белом».
 *
 * Использование:
 *   node packages/verify/scripts/editor-shots.mjs
 *   node packages/verify/scripts/editor-shots.mjs --out docs/reports/img/stage-5/T5.5
 * Пишет docs/reports/img/stage-4/T4.1/{01-editor-before,02-editor-after,03-editor-error}.png
 * (1180×760). Код выхода 1 — ошибка браузера/записи; Chromium ставится
 * `npm run setup:browser`.
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { dshLightThemeCss } from './dsh-light-theme.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const args = process.argv.slice(2);
const outArg = args.indexOf('--out');
const OUT = outArg >= 0 && typeof args[outArg + 1] === 'string' ? resolve(ROOT, args[outArg + 1]) : join(ROOT, 'docs/reports/img/stage-4/T4.1');
const BUNDLE = join(ROOT, 'packages/plugin-dsh/dist/editor.bundle.js');
const SLIDE = join(ROOT, 'fixtures/decks/basic/slides/03-bullets.html');

if (!existsSync(BUNDLE)) {
  console.error('editor-shots: нет dist/editor.bundle.js — сначала node packages/plugin-dsh/scripts/build-client.mjs');
  process.exit(1);
}
mkdirSync(OUT, { recursive: true });
const bundle = readFileSync(BUNDLE, 'utf8');
const beforeSource = readFileSync(SLIDE, 'utf8');

/* T5.5 M3: живые токены светлой темы DSH (эталон — ./dsh-light-theme.mjs, сверяется тестом). */
const TOKENS = dshLightThemeCss();

const HARNESS_CSS = `
  :root { ${TOKENS} }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-family: 'Segoe UI', system-ui, sans-serif; }
  .shell { width: 1120px; margin: 24px auto; display: flex; flex-direction: column; gap: 10px; }
  .caption { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; padding: 0 2px; }
  .caption strong { font-size: 14px; font-weight: 600; }
  .caption span { font-size: 11px; color: var(--dsw-alias-label-secondary); }
  .card { border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; overflow: hidden; background: var(--dsw-alias-bg-base); box-shadow: 0 1px 2px rgba(16, 24, 40, 0.06); }
  #ed { height: 620px; width: 100%; }
`;

const browserModule = await import('playwright');
const browser = await browserModule.chromium.launch({ headless: true });
let exitCode = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1180, height: 740 }, deviceScaleFactor: 1 });
  await page.setContent(
    '<!doctype html><html lang="ru"><head><meta charset="utf-8"></head><body><div class="shell">' +
      '<div class="caption"><strong>Presentation Studio · редактор кода слайда (T4.1)</strong>' +
      '<span>standalone-стенд: dist/editor.bundle.js (CodeMirror 6); не живой DSH</span></div>' +
      '<div class="card"><div id="ed"></div></div></div></body></html>',
  );
  await page.addStyleTag({ content: HARNESS_CSS });
  await page.addScriptTag({ content: bundle });
  await page.evaluate(async (doc) => {
    const host = document.getElementById('ed');
    window.__ctrl = await window.__prsEditorRuntime.mountCodeEditor(host, {
      doc,
      label: 'Редактор исходника слайда',
      elements: [],
      editables: [],
      onChange: () => {},
      onCursorElement: () => {},
      onSave: () => {},
    });
  }, beforeSource);
  await page.waitForTimeout(250);

  async function selectText(needle) {
    await page.evaluate((text) => {
      const doc = window.__ctrl.getDoc();
      // Select the heading text inside <h2> (not the same words in the front matter `title:`).
      const start = doc.indexOf('>' + text + '</h2>') + 1;
      window.__ctrl.revealRange(start, start + text.length);
    }, needle);
    await page.waitForTimeout(150);
  }

  // 01 — «до»: исходник фикстурного слайда, выделен заголовок.
  await selectText('Why algorithms matter');
  await page.screenshot({ path: join(OUT, '01-editor-before.png') });

  // 02 — «после»: правка заголовка (минимальный diff в редакторе).
  const afterSource = beforeSource.replace('>Why algorithms matter</h2>', '>Why algorithms matter — edited live in T4.1</h2>');
  await page.evaluate((doc) => {
    window.__ctrl.setDoc(doc, { addToHistory: true });
  }, afterSource);
  await selectText('Why algorithms matter — edited live in T4.1');
  await page.screenshot({ path: join(OUT, '02-editor-after.png') });

  // 03 — ошибка: запрещённый тег + setDiagnostics (как при E019/E225), курсор на строке ошибки.
  const badSource = afterSource.replace('</ul>\n', '</ul>\n<foo>broken tag</foo>\n');
  const badLine = badSource.slice(0, badSource.indexOf('<foo>')).split('\n').length;
  await page.evaluate(
    ({ doc, line }) => {
      window.__ctrl.setDoc(doc, { addToHistory: false });
      window.__ctrl.setDiagnostics([{ line, severity: 'error', message: 'L012 / E210: тег <foo> не входит в подмножество HTML' }]);
      const ctrl = window.__ctrl;
      const at = ctrl.getDoc().indexOf('<foo>');
      ctrl.revealRange(at, at + '<foo>broken tag</foo>'.length);
    },
    { doc: badSource, line: badLine },
  );
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(OUT, '03-editor-error.png') });
  console.log('editor-shots: OK → ' + OUT);
} catch (error) {
  console.error('editor-shots: ' + (error && error.message ? error.message : String(error)));
  exitCode = 1;
} finally {
  await browser.close();
}
process.exitCode = exitCode;
