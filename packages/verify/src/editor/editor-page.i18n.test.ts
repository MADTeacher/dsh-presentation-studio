/**
 * T4.7a m3 — i18n gates for the page scope files:
 *  - DICT.ru/DICT.en have identical key sets; every value is non-empty; the
 *    English branch contains no Cyrillic;
 *  - no hardcoded Cyrillic string literals in the scope code outside DICT.ru
 *    (00-prelude, 20-transport, 35-workbench, 40-page, 45-editor-pane,
 *    editor/theme.js, editor/diagnostics.js) — local error paths go through
 *    DICT via `t` / `prsText` / `wbText` / `tr`;
 *  - every literal translation key used by those files exists in DICT (ru+en);
 *  - `prsText`/`prsExecuteCommand` return English with an English translator and
 *    keep the Russian DICT.ru fallback when no translator is available.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from './helpers';

const CLIENT = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client');
const PRELUDE = readFileSync(join(CLIENT, 'parts', '00-prelude.js'), 'utf8');
const TRANSPORT = readFileSync(join(CLIENT, 'parts', '20-transport.js'), 'utf8');
const WORKBENCH = readFileSync(join(CLIENT, 'parts', '35-workbench.js'), 'utf8');
const PAGE = readFileSync(join(CLIENT, 'parts', '40-page.js'), 'utf8');
const HISTORY = readFileSync(join(CLIENT, 'parts', '42-history.js'), 'utf8');
const PANE = readFileSync(join(CLIENT, 'parts', '45-editor-pane.js'), 'utf8');
const THEME = readFileSync(join(CLIENT, 'editor', 'theme.js'), 'utf8');
const DIAGNOSTICS = readFileSync(join(CLIENT, 'editor', 'diagnostics.js'), 'utf8');

const CYRILLIC = /[А-Яа-яЁё]/;

interface Dict {
  ru: Record<string, string>;
  en: Record<string, string>;
}

interface PreludeApi {
  DICT: Dict;
  prsText: (t: unknown, key: string, fallback?: string) => string;
  prsCreateTranslator: (locale: unknown) => (key: string, ...args: unknown[]) => string;
  prsExtensions: { extraDict: { ru: Record<string, string>; en: Record<string, string> } };
}

type ExecuteFn = (ctx: unknown, sessionId: unknown, command: string, args?: unknown, t?: unknown) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }>;

function loadPrelude(withTransport = false): { api: PreludeApi; prsExecuteCommand: ExecuteFn | undefined } {
  const sandbox: Record<string, unknown> = { console: { log() {}, warn() {}, error() {} } };
  const source =
    PRELUDE +
    (withTransport ? '\n' + TRANSPORT : '') +
    '\nglobalThis.__prsTest = { DICT: DICT, prsText: prsText, prsCreateTranslator: prsCreateTranslator, prsExtensions: prsExtensions' +
    (withTransport ? ', prsExecuteCommand: prsExecuteCommand' : '') +
    ' };\n';
  runInNewContext(source, sandbox, { filename: 'editor-page-i18n-vm.js' });
  const api = sandbox['__prsTest'] as PreludeApi;
  const execute = (sandbox['__prsTest'] as { prsExecuteCommand?: ExecuteFn }).prsExecuteCommand;
  return {
    api,
    prsExecuteCommand: execute,
  };
}

/* -------------------------------------------------------------------------- */
/* A tiny JS scanner: collect string/template literal values, skipping comments */
/* -------------------------------------------------------------------------- */

interface Literal {
  value: string;
  index: number;
}

function stringLiterals(source: string): Literal[] {
  const out: Literal[] = [];
  let i = 0;
  const len = source.length;
  while (i < len) {
    const c = source[i];
    const n = source[i + 1];
    // Comments (outside strings).
    if (c === '/' && n === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"') {
      const quote = c;
      let j = i + 1;
      let value = '';
      while (j < len && source[j] !== quote) {
        if (source[j] === '\\') {
          value += source[j + 1] ?? '';
          j += 2;
        } else {
          value += source[j];
          j += 1;
        }
      }
      out.push({ value, index: i });
      i = j + 1;
      continue;
    }
    if (c === '`') {
      // Template literal: collect the raw text; nested ${…} expressions are
      // scanned for nested strings and appended (comments inside are rare here).
      let j = i + 1;
      let value = '';
      let depth = 0;
      while (j < len) {
        const ch = source[j];
        if (ch === '\\') {
          value += source[j + 1] ?? '';
          j += 2;
          continue;
        }
        if (ch === '`' && depth === 0) break;
        if (ch === '$' && source[j + 1] === '{') {
          depth += 1;
          value += '${';
          j += 2;
          continue;
        }
        if (ch === '}' && depth > 0) {
          depth -= 1;
          value += '}';
          j += 1;
          continue;
        }
        value += ch;
        j += 1;
      }
      out.push({ value, index: i });
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return out;
}

describe('T4.7a m3 — DICT ru/en parity and no Cyrillic in the English branch', () => {
  const { api } = loadPrelude();
  const ru = api.DICT.ru;
  const en = api.DICT.en;

  it('ru and en define exactly the same keys (and all values are non-empty strings)', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
    for (const key of Object.keys(ru)) {
      expect(typeof ru[key], `ru.${key}`).toBe('string');
      expect(String(ru[key]).trim().length, `ru.${key} is non-empty`).toBeGreaterThan(0);
      expect(typeof en[key], `en.${key}`).toBe('string');
      expect(String(en[key]).trim().length, `en.${key} is non-empty`).toBeGreaterThan(0);
    }
  });

  it('the English branch has no Cyrillic; the Russian branch is actually Russian for the user-facing strings', () => {
    for (const key of Object.keys(en)) {
      expect(CYRILLIC.test(String(en[key])), `en.${key} must not contain Cyrillic: ${String(en[key])}`).toBe(false);
    }
    // Sanity: ru is not just a copy of en.
    for (const key of ['title', 'tabSlides', 'editorSaved', 'showInCode', 'prevSlide', 'nextSlide', 'canvasEditing', 'unsavedConfirm', 'overwriteExternalConfirm', 'hintSteps']) {
      expect(CYRILLIC.test(String(ru[key])), `ru.${key} is localized`).toBe(true);
    }
  });

  it('T4.7a keys exist in both branches (statuses, nav, hints, confirms, i18n error fallbacks)', () => {
    const required = [
      'showInCode', 'showInCodeTitle', 'prevSlide', 'nextSlide', 'slideNavAria',
      'canvasEditing', 'saveStatusAria', 'hintSteps', 'hintUndoShortcut', 'undoScope', 'undoAria', 'redoAria',
      'unsavedConfirm', 'unsavedKept', 'reloadFromDiskConfirm', 'editorReloadFailed', 'overwriteExternalConfirm',
      'keepMineFailed', 'editorReloadTitle', 'editorKeepMineTitle', 'unsavedSessionPending', 'switchWithoutSaving',
      'stayInSession', 'editorMountFailed', 'commandNoResult', 'commandNoSession', 'commandUnavailable',
      'commandNotExecuted', 'staleSource', 'requestStale', 'wbNoSlide', 'wbNoSlideShort', 'editorSaveFailed',
      'hintCanvasText', 'hintDnd', 'hintFreeMove', 'editorHint', 'dndStepsDisabled',
    ];
    for (const key of required) {
      expect(ru, `ru.${key}`).toHaveProperty(key);
      expect(en, `en.${key}`).toHaveProperty(key);
    }
    // The Code-panel hint mentions the canvas-editing keyboard shortcuts (M9).
    for (const shortcut of ['Enter', 'Shift+Enter', 'Esc', 'Ctrl+Z', 'Ctrl+S']) {
      expect(ru['editorHint']).toContain(shortcut);
      expect(en['editorHint']).toContain(shortcut);
    }
    expect(ru['hintCanvasText']).toBe('Двойной клик — править текст');
    expect(ru['hintFreeMove']).toBe('Перетаскивайте элемент, ручки — размер');
    expect(ru['hintSteps']).toBe('Шаги не переставляются');
  });
});

describe('T4.7a m3 — scope files contain no hardcoded Cyrillic outside DICT.ru', () => {
  it('20-transport / 35-workbench / 40-page / 42-history / 45-editor-pane / theme / diagnostics: every string literal is Latin-only', () => {
    for (const [name, source] of [
      ['20-transport.js', TRANSPORT],
      ['35-workbench.js', WORKBENCH],
      ['40-page.js', PAGE],
      ['42-history.js', HISTORY],
      ['45-editor-pane.js', PANE],
      ['editor/theme.js', THEME],
      ['editor/diagnostics.js', DIAGNOSTICS],
    ] as const) {
      const bad = stringLiterals(source).filter((literal) => CYRILLIC.test(literal.value));
      expect(bad.map((item) => item.value), `${name}: hardcoded Cyrillic string literals`).toEqual([]);
    }
  });

  it('00-prelude.js: Cyrillic string literals exist only inside DICT.ru (the en branch and all code are Latin-only)', () => {
    const ruStart = PRELUDE.indexOf('  ru: {');
    const enStart = PRELUDE.indexOf('  en: {');
    expect(ruStart).toBeGreaterThan(0);
    expect(enStart).toBeGreaterThan(ruStart);
    const literals = stringLiterals(PRELUDE);
    for (const literal of literals) {
      if (literal.index > ruStart && literal.index < enStart) continue;
      expect(CYRILLIC.test(literal.value), `00-prelude.js literal outside DICT.ru contains Cyrillic: ${literal.value}`).toBe(false);
    }
    // DICT.en region really is the English branch (no Cyrillic at all).
    const enLiterals = literals.filter((literal) => literal.index >= enStart);
    expect(enLiterals.length).toBeGreaterThan(50);
    expect(enLiterals.filter((literal) => CYRILLIC.test(literal.value))).toEqual([]);
  });

  it('every literal translation key used by the scope files is defined in DICT (both languages)', () => {
    const { api } = loadPrelude();
    const keys = new Set(Object.keys(api.DICT.ru));
    const used: Array<{ file: string; key: string }> = [];
    for (const [file, source] of [
      ['40-page.js', PAGE],
      ['42-history.js', HISTORY],
      ['35-workbench.js', WORKBENCH],
      ['45-editor-pane.js', PANE],
    ] as const) {
      for (const match of source.matchAll(/\bt\('([A-Za-z0-9_]+)'/g)) used.push({ file, key: match[1] ?? '' });
    }
    for (const match of WORKBENCH.matchAll(/\bwbText\('([A-Za-z0-9_]+)'/g)) used.push({ file: '35-workbench.js:wbText', key: match[1] ?? '' });
    for (const match of TRANSPORT.matchAll(/\btr\('([A-Za-z0-9_]+)'/g)) used.push({ file: '20-transport.js:tr', key: match[1] ?? '' });
    expect(used.length).toBeGreaterThan(30);
    const missing = used.filter((entry) => !keys.has(entry.key));
    expect(missing, 'literal t()/wbText()/tr() keys missing from DICT').toEqual([]);
    // The workbench/transport error paths really go through the helpers (m3).
    for (const key of ['wbNoSlide', 'staleSource', 'requestStale', 'commandNoResult', 'editorSaveFailed']) {
      expect(WORKBENCH).toContain(`wbText('${key}'`);
    }
    for (const key of ['commandNoResult', 'commandNoSession', 'commandUnavailable', 'commandNotExecuted']) {
      expect(TRANSPORT).toContain(`tr('${key}')`);
    }
    // No Russian literal fallback left in those paths.
    expect(WORKBENCH).not.toContain('нет активной сессии');
    expect(WORKBENCH).not.toContain('запрос устарел');
    expect(WORKBENCH).not.toContain('не удалось сохранить правки');
    expect(TRANSPORT).not.toContain('команда не вернула');
  });
});

describe('T5.2 — history/variants i18n keys and English rendering', () => {
  const { api } = loadPrelude();
  const ru = api.DICT.ru;
  const en = api.DICT.en;

  it('all history/variant keys exist in both branches (ru localized, en without Cyrillic)', () => {
    const required = [
      'tabHistory', 'historyTitle', 'historyRefresh', 'historyRefreshTitle', 'historyBranchChip', 'historyLoading',
      'historyEmpty', 'historyListAria', 'historyCommitAria', 'historyHead',
      'historySourceAgent', 'historySourceManual', 'historySourceExport', 'historySourceExternal', 'historySourceRestore',
      'historySourceDeck', 'historySourceOther', 'historyNoThumb', 'historySelectCommit', 'historyDetailAria',
      'historyChangedSlides', 'historyNoChangedSlides', 'historyChangedFiles', 'historyOtherFiles', 'historyMoreFiles',
      'historyBefore', 'historyAfter', 'historyStatusA', 'historyStatusM', 'historyStatusD', 'historyStatusAdded',
      'historyStatusModified', 'historyStatusDeleted', 'historyDiffAria', 'historyDiffTruncated', 'historyNoDiff',
      'historyReturn', 'historyCurrentVersion', 'historyReturnTitle', 'historyConfirmAria', 'historyConfirmText',
      'historyConfirmReturn', 'historyConfirmCancel', 'historyReturnPending', 'restoredNotice', 'restoredNoopNotice',
      'historyRestoreFailed', 'historyVariants', 'historyVariantsAria', 'historyBase', 'historyVariant', 'historyCurrent',
      'historySwitch', 'historySwitching', 'historySwitchTitle', 'historyCreateVariant', 'historyVariantName',
      'historyVariantNamePlaceholder', 'historyVariantNameHint', 'historyVariantBranch', 'historyVariantCreate',
      'historyVariantCreating', 'historyCancel', 'historyVariantInvalid', 'historyVariantExists', 'historyVariantCreateFailed',
      'historyVariantCreatedNotice', 'historyVariantCreatedNoSwitchNotice', 'historyVariantSwitchedNotice',
      'historyVariantSwitchFailed', 'historyCompare', 'historyCompareAction', 'historyCompareAria', 'historyCompareA',
      'historyCompareB', 'historyCompareSlide', 'historyCompareMissing', 'historyCompareFailed', 'historyCompareTitle',
      'historyComparing', 'historyCompareNeedInput', 'historyCompareSideAlt', 'historyCancelTitle', 'historyGitUnavailable',
      'historyGitUnavailableHint', 'historyGitError', 'historyGitRetry', 'historyLoadError', 'historyDateLocale',
      'gitBusyBanner', 'gitBusyRestore', 'gitBusySwitch', 'gitBusyCreate', 'gitBusyTitle', 'gitBusyActions',
      'gitBusyEditorReadOnly', 'externalNotice', 'externalNoticeNoGit', 'historyUnknownFiles',
    ];
    for (const key of required) {
      expect(ru, `ru.${key}`).toHaveProperty(key);
      expect(en, `en.${key}`).toHaveProperty(key);
      expect(CYRILLIC.test(String(en[key])), `en.${key} must not contain Cyrillic`).toBe(false);
    }
    for (const key of ['tabHistory', 'historyTitle', 'historyReturn', 'historyConfirmText', 'historyVariants', 'historyCreateVariant', 'historyGitUnavailable', 'gitBusyBanner', 'externalNotice']) {
      expect(CYRILLIC.test(String(ru[key])), `ru.${key} is Russian`).toBe(true);
    }
    expect(ru['tabHistory']).toBe('История');
    expect(en['tabHistory']).toBe('History');
    expect(ru['historyReturn']).toBe('Вернуть к этому коммиту');
    expect(en['historyReturn']).toBe('Restore to this commit');
    // The helper return values (source label keys / status keys / busy label keys) are DICT keys too.
    for (const key of ['historySourceAgent', 'historySourceManual', 'historySourceExport', 'historySourceExternal', 'historySourceRestore', 'historySourceDeck', 'historySourceOther', 'historyStatusA', 'historyStatusM', 'historyStatusD', 'gitBusyRestore', 'gitBusySwitch', 'gitBusyCreate']) {
      expect(ru).toHaveProperty(key);
      expect(en).toHaveProperty(key);
    }
  });
});

describe('T4.7a m3 — error paths are localized through t/prsText (ru fallback preserved without a translator)', () => {
  it('prsText: en translator → English; ru translator → Russian; no translator / key-echoing translator → DICT.ru', () => {
    const { api } = loadPrelude();
    const tEn = api.prsCreateTranslator({ getLocale: () => ({ active: 'en' }), bind: () => null });
    const tRu = api.prsCreateTranslator({ getLocale: () => ({ active: 'ru' }), bind: () => null });
    const echo = (key: string) => key;
    expect(api.prsText(tEn, 'commandNoResult')).toBe(api.DICT.en['commandNoResult']);
    expect(CYRILLIC.test(api.prsText(tEn, 'staleSource'))).toBe(false);
    expect(api.prsText(tRu, 'commandNoResult')).toBe(api.DICT.ru['commandNoResult']);
    expect(api.prsText(undefined, 'staleSource')).toBe(api.DICT.ru['staleSource']);
    expect(api.prsText(echo, 'wbNoSlide')).toBe(api.DICT.ru['wbNoSlide']);
    expect(api.prsText(() => { throw new Error('boom'); }, 'requestStale')).toBe(api.DICT.ru['requestStale']);
    expect(api.prsText(tEn, 'editorSaveFailed')).toBe(api.DICT.en['editorSaveFailed']);
  });

  it('prsExecuteCommand with an English translator returns English E410 messages; without t the legacy Russian DICT.ru text stays (transport.test contract)', async () => {
    const { api, prsExecuteCommand } = loadPrelude(true);
    expect(typeof prsExecuteCommand).toBe('function');
    const tEn = api.prsCreateTranslator({ getLocale: () => ({ active: 'en' }), bind: () => null });
    const run = prsExecuteCommand as (ctx: unknown, sessionId: unknown, command: string, args?: unknown, t?: unknown) => Promise<{ ok: boolean; error?: { code?: string; message?: string } }>;
    const noSession = await run({}, '', 'prs_decks_list', {}, tEn);
    expect(noSession).toEqual({ ok: false, error: { code: 'E410', message: api.DICT.en['commandNoSession'] } });
    const noRemote = await run({}, 's1', 'prs_decks_list', {}, tEn);
    expect(noRemote).toEqual({ ok: false, error: { code: 'E410', message: api.DICT.en['commandUnavailable'] } });
    const noResult = await run({ remote: { commands: { execute: async () => ({ ok: true }) } } }, 's1', 'prs_decks_list', {}, tEn);
    expect(noResult).toEqual({ ok: false, error: { code: 'E410', message: api.DICT.en['commandNoResult'] } });
    for (const env of [noSession, noRemote, noResult]) expect(CYRILLIC.test(String(env.error?.message))).toBe(false);

    // No translator → the old Russian fallbacks (transport.test.ts pins these exact strings).
    const legacy = await run({}, '', 'prs_decks_list', {});
    expect(legacy.error?.message).toBe('нет активной сессии');
    const legacyNoResult = await run({ remote: { commands: { execute: async () => ({ ok: true }) } } }, 's1', 'x', {});
    expect(legacyNoResult.error?.message).toBe('команда не вернула результат');
    // A key-echoing translator (test/SSR) still gets the DICT.ru fallback, not the raw key.
    const echoed = await run({}, '', 'x', {}, (key: string) => key);
    expect(echoed.error?.message).toBe('нет активной сессии');
  });
});
