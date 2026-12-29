/**
 * T5.4 — VM-level checks for the UX fixes that live in pure helpers / CSS / DICT:
 *
 *  - MIN-7: the diff classifier treats only real unified-diff headers
 *    (`--- a/…`, `+++ b/…`, `--- /dev/null`, `+++ /dev/null`) as meta; a removed
 *    `--custom-prop: …` line (`---custom-prop: …`) is a normal `del` row;
 *  - MIN-2: prefix-less subject labels + raw subject preserved for title/detail;
 *  - M3/M4 helpers: service flag (actual paths only) and 50→100→200 next limit;
 *  - MIN-4: placeholder ≥10 px, meta ≥11 px, `+`/`−` rows readable (label-primary)
 *    on `bg-base`;
 *  - MIN-8: wording: «Открыта ветка {0}», «Git», «перезапустите DSH», «diff»
 *    lowercase everywhere, ru/en parity and no Cyrillic in en.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from './helpers';

interface T54Api {
  DICT: { ru: Record<string, string>; en: Record<string, string> };
  prsCreateTranslator: (locale: unknown) => (key: string, ...args: unknown[]) => string;
  prsHistoryDiffRows: (diff: unknown) => { kind: string; text: string }[];
  prsHistorySubjectBody: (subject: unknown) => string;
  prsHistoryCommitLabel: (subject: unknown, t?: unknown) => string;
  prsHistoryIsService: (commit: unknown) => boolean;
  prsHistoryNextLimit: (limit: unknown) => number;
  PRS_HISTORY_CSS: string;
  prsShortId: (value: unknown) => string;
}

function loadT54(): T54Api {
  const parts = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client', 'parts');
  const prelude = readFileSync(join(parts, '00-prelude.js'), 'utf8');
  const history = readFileSync(join(parts, '42-history.js'), 'utf8');
  const sandbox: Record<string, unknown> = { console: { log() {}, warn() {}, error() {} } };
  const exports =
    'globalThis.__t54 = { DICT: DICT, prsCreateTranslator: prsCreateTranslator, prsHistoryDiffRows: prsHistoryDiffRows, prsHistorySubjectBody: prsHistorySubjectBody, prsHistoryCommitLabel: prsHistoryCommitLabel, prsHistoryIsService: prsHistoryIsService, prsHistoryNextLimit: prsHistoryNextLimit, PRS_HISTORY_CSS: PRS_HISTORY_CSS, prsShortId: prsShortId };';
  runInNewContext(`${prelude}\n${history}\n${exports}\n`, sandbox, { filename: 't54-vm.js' });
  return sandbox['__t54'] as T54Api;
}

const api = loadT54();
const tRu = api.prsCreateTranslator({ getLocale: () => ({ active: 'ru' }), bind: () => null });
const tEn = api.prsCreateTranslator({ getLocale: () => ({ active: 'en' }), bind: () => null });

/** Body of the first CSS rule whose selector matches `selector` exactly (escaped). */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
  return match ? (match[1] ?? '') : '';
}

function fontSizePx(body: string): number {
  const match = /font-size:\s*(\d+(?:\.\d+)?)px/.exec(body);
  return match ? Number(match[1]) : 0;
}

describe('T5.4 MIN-7 — diff classifier: headers vs content lines', () => {
  it('only `--- a/`, `+++ b/`, `--- /dev/null`, `+++ /dev/null` are meta; `---custom-prop` / `+++custom-prop` are del/add', () => {
    const rows = api.prsHistoryDiffRows(
      [
        'diff --git a/theme/default.css b/theme/default.css',
        '--- a/theme/default.css',
        '+++ b/theme/default.css',
        '@@ -1,4 +1,4 @@',
        '---custom-prop: #ff0000;',
        '+++custom-prop: #00ff00;',
        '---',
        '+++',
        '-  old line',
        '+  new line',
        ' context',
      ].join('\n'),
    );
    expect(rows.map((row) => [row.kind, row.text])).toEqual([
      ['meta', 'diff --git a/theme/default.css b/theme/default.css'],
      ['meta', '--- a/theme/default.css'],
      ['meta', '+++ b/theme/default.css'],
      ['hunk', '@@ -1,4 +1,4 @@'],
      ['del', '---custom-prop: #ff0000;'],
      ['add', '+++custom-prop: #00ff00;'],
      ['del', '---'],
      ['add', '+++'],
      ['del', '-  old line'],
      ['add', '+  new line'],
      ['ctx', ' context'],
    ]);
  });

  it('added/deleted files: `--- /dev/null` / `+++ /dev/null` stay meta; other meta lines are unchanged', () => {
    const added = api.prsHistoryDiffRows(['new file mode 100644', '--- /dev/null', '+++ b/slides/04-extra.html', '@@ -0,0 +1 @@', '+<h2>Extra</h2>'].join('\n'));
    expect(added.map((row) => row.kind)).toEqual(['meta', 'meta', 'meta', 'hunk', 'add']);
    const deleted = api.prsHistoryDiffRows(['deleted file mode 100644', '--- a/slides/03-free.html', '+++ /dev/null', '@@ -1 +0,0 @@', '-<h2>Free</h2>'].join('\n'));
    expect(deleted.map((row) => row.kind)).toEqual(['meta', 'meta', 'meta', 'hunk', 'del']);
    // A line that merely starts with `+`/`-` (not a file header) is still add/del.
    expect(api.prsHistoryDiffRows(['+--- a/not-a-header', '-+++ b/not-a-header'].join('\n')).map((row) => row.kind)).toEqual(['add', 'del']);
  });
});

describe('T5.4 MIN-2 — subject labels', () => {
  it('strips the known source prefix for the list, keeps unknown/raw subjects, maps deck root to «Создание деки»', () => {
    expect(api.prsHistorySubjectBody('agent: add scaling comparison')).toBe('add scaling comparison');
    expect(api.prsHistorySubjectBody('manual: 01-bullets')).toBe('01-bullets');
    expect(api.prsHistorySubjectBody('export: html,pdf')).toBe('html,pdf');
    expect(api.prsHistorySubjectBody('external: 03-free')).toBe('03-free');
    expect(api.prsHistorySubjectBody('restore: 25dc54c manual: 01-bullets')).toBe('25dc54c manual: 01-bullets');
    expect(api.prsHistorySubjectBody('deck: created')).toBe('created');
    expect(api.prsHistorySubjectBody('other: something')).toBe('other: something');
    expect(api.prsHistorySubjectBody('manual:no-space')).toBe('no-space');
    expect(api.prsHistorySubjectBody('no prefix at all')).toBe('no prefix at all');
    expect(api.prsHistorySubjectBody(null)).toBe('');
    expect(api.prsHistoryCommitLabel('deck: created', tRu)).toBe('Создание деки');
    expect(api.prsHistoryCommitLabel('deck: init', tRu)).toBe('Инициализация деки');
    expect(api.prsHistoryCommitLabel('deck: created', tEn)).toBe('Deck created');
    expect(api.prsHistoryCommitLabel('agent: add scaling comparison', tRu)).toBe('add scaling comparison');
    expect(api.prsHistoryCommitLabel('manual: 01-bullets', tEn)).toBe('01-bullets');
    expect(api.prsHistoryCommitLabel('custom text', tRu)).toBe('custom text');
  });
});

describe('T5.4 M3/M4 — service helper and next page limit', () => {
  it('a service commit is recognised only from kind:thumbnails / service:true (never from the subject)', () => {
    expect(api.prsHistoryIsService({ kind: 'thumbnails', service: true })).toBe(true);
    expect(api.prsHistoryIsService({ kind: 'thumbnails' })).toBe(true);
    expect(api.prsHistoryIsService({ service: true })).toBe(true);
    expect(api.prsHistoryIsService({ kind: 'source', service: false })).toBe(false);
    expect(api.prsHistoryIsService({ subject: 'manual: thumbnails' })).toBe(false);
    expect(api.prsHistoryIsService({ subject: 'deck: created' })).toBe(false);
    expect(api.prsHistoryIsService(null)).toBe(false);
    expect(api.prsHistoryIsService('manual: thumbnails')).toBe(false);
  });

  it('prsHistoryNextLimit: 50 → 100 → 200, capped at 200', () => {
    expect(api.prsHistoryNextLimit(50)).toBe(100);
    expect(api.prsHistoryNextLimit(100)).toBe(200);
    expect(api.prsHistoryNextLimit(200)).toBe(200);
    expect(api.prsHistoryNextLimit(60)).toBe(100);
    expect(api.prsHistoryNextLimit(25)).toBe(100);
    expect(api.prsHistoryNextLimit(undefined)).toBe(100);
  });
});

describe('T5.4 MIN-4 — history CSS: placeholder/meta sizes and +/− contrast on bg-base', () => {
  const css = api.PRS_HISTORY_CSS;

  it('thumbnail placeholders are ≥10 px and meta text is ≥11 px', () => {
    for (const selector of ['.prs-commit-thumb-missing', '.prs-changed-thumb-missing', '.prs-compare-missing']) {
      const size = fontSizePx(ruleBody(css, selector));
      expect(size, `${selector} font-size (got ${size}px)`).toBeGreaterThanOrEqual(10);
    }
    for (const selector of [
      '.prs-variant-meta',
      '.prs-commit-meta',
      '.prs-detail-meta',
      '.prs-changed-thumb-caption',
      '.prs-compare-side-meta',
      '.prs-history-files',
      '.prs-history-hint',
      '.prs-history-pagination',
      '.prs-history-scope-hint',
    ]) {
      const size = fontSizePx(ruleBody(css, selector));
      expect(size, `${selector} font-size (got ${size}px)`).toBeGreaterThanOrEqual(11);
    }
    // Input placeholders (e.g. the variant name / compare slide hint) are ≥10 px.
    const placeholder = ruleBody(css, '.prs-input::placeholder');
    expect(placeholder, '.prs-input::placeholder rule exists').not.toBe('');
    expect(fontSizePx(placeholder)).toBeGreaterThanOrEqual(10);
  });

  it('`+`/`−` diff rows use label-primary text on bg-base (high contrast), with a coloured border only', () => {
    for (const selector of ['.prs-diff-add', '.prs-diff-del']) {
      const body = ruleBody(css, selector);
      expect(body, `${selector} background`).toContain('background: var(--dsw-alias-bg-base)');
      expect(body, `${selector} text colour`).toContain('color: var(--dsw-alias-label-primary)');
      expect(body, `${selector} still marks the sign`).toMatch(/border-left:\s*3px solid var\(--dsw-alias-state-(success|error)-primary\)/);
    }
    expect(ruleBody(css, '.prs-diff-body')).toContain('background: var(--dsw-alias-bg-base)');
  });
});

describe('T5.4 MIN-8 — wording consistency in DICT (ru/en)', () => {
  const ru = api.DICT.ru;
  const en = api.DICT.en;

  it('ru/en have the same key set and the English branch has no Cyrillic', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(ru).sort());
    for (const key of Object.keys(en)) expect(/[А-Яа-яЁё]/.test(String(en[key])), `en.${key}`).toBe(false);
  });

  it('«Открыта ветка {0}», «Git», «перезапустите DSH», one «diff» casing', () => {
    expect(ru['historyVariantSwitchedNotice']).toBe('Открыта ветка {0}.');
    expect(en['historyVariantSwitchedNotice']).toContain('branch {0}');
    expect(String(ru['historyGitUnavailable']).startsWith('Git ')).toBe(true);
    expect(ru['historyGitUnavailableHint']).toContain('Установите Git');
    expect(ru['historyGitUnavailableHint']).toContain('перезапустите DSH');
    expect(String(en['historyGitUnavailable']).startsWith('Git ')).toBe(true);
    expect(en['historyGitUnavailableHint']).toContain('Git');
    expect(en['historyGitUnavailableHint']).toContain('DSH');
    for (const key of ['historyDiffAria', 'historyDiffTruncated', 'historyNoDiff', 'historyCompareDiffAria']) {
      expect(ru[key], `ru.${key}`).toBeTruthy();
      expect(en[key], `en.${key}`).toBeTruthy();
      expect(String(ru[key]), `ru.${key} uses lowercase «diff»`).not.toContain('Diff');
      expect(String(en[key]), `en.${key} uses lowercase «diff»`).not.toContain('Diff');
    }
    expect(ru['historyDiffTruncated']).toBe('diff обрезан');
    expect(ru['historyNoDiff']).toBe('diff недоступен.');
    // T5.4 new keys: pagination, detached, service, scope.
    expect(ru['historyShowMore']).toBe('Показать ещё');
    expect(ru['historyDetached']).toBe('не на ветке');
    expect(ru['historyCommits']).toBe('Коммиты');
    expect(ru['historyServiceBadge']).toBe('Служебный');
    for (const key of ['historyCommits', 'historyShowMore', 'historyDetached', 'historyServiceBadge', 'historyServiceNote', 'historyZoomClose', 'historyRestoreScope', 'historySlidesTruncated', 'historyLimitReached']) {
      expect(ru[key], `ru.${key}`).toBeTruthy();
      expect(en[key], `en.${key}`).toBeTruthy();
      expect(/[А-Яа-яЁё]/.test(String(en[key])), `en.${key}`).toBe(false);
    }
  });

  it('confirmation/success mention subject, scope and the conditional pending commit (never promise a commit when clean)', () => {
    expect(ru['historyConfirmText']).toContain('«{1}»');
    expect(ru['historyConfirmText']).toContain('Текущее состояние останется в истории');
    expect(ru['historyConfirmText']).toContain('если есть');
    expect(ru['historyConfirmText']).not.toContain('будет сохранено отдельным коммитом');
    expect(ru['restoredNotice']).toContain('slides/, deck.yaml, theme/, assets/');
    expect(ru['restoredNotice']).toContain('export/ не затронут');
    expect(ru['restoredSavedNotice']).toContain('текущие правки сохранены коммитом');
    expect(ru['restoredNoopNotice']).toContain('export/ не затронут');
    expect(ru['historyRestoreScopeHint']).toContain('export/ не трогается');
    expect(tRu('historyConfirmText', 'abc1234', 'manual: 01-bullets')).toBe(
      'Вернуть слайды к abc1234 «manual: 01-bullets»? Текущее состояние останется в истории; несохранённые правки, если есть, будут зафиксированы отдельным коммитом.',
    );
    expect(tEn('historyConfirmText', 'abc1234', 'manual: 01-bullets')).not.toMatch(/[А-Яа-яЁё]/);
  });
});

describe('T5.5 — m8 prsShortId, m5/m6 DICT keys, overlay CSS (M1) and sticky tabs/header (m3)', () => {
  it('m8: prsShortId shows the tail after `session-` (not the constant prefix)', () => {
    expect(api.prsShortId('session-7c2e91ab3f')).toBe('…2e91ab3f');
    expect(api.prsShortId('session-7c2e91ab')).toBe('7c2e91ab');
    expect(api.prsShortId('session-abc')).toBe('abc');
    expect(api.prsShortId('abcdefghijklmnop')).toBe('…ijklmnop');
    expect(api.prsShortId('short')).toBe('short');
    expect(api.prsShortId(null)).toBe('');
    // The old prefix form (`session-…`) is gone.
    expect(api.prsShortId('session-7c2e91ab3f')).not.toContain('session-');
  });

  it('m5/m6: new DICT keys exist in ru and en (parity / no Cyrillic in en is covered by the parity test)', () => {
    expect(api.DICT.ru['historyEmptyHint']).toBe('История наполнится после правок и автосохранений.');
    expect(api.DICT.en['historyEmptyHint']).toBe('History will fill up after edits and autosaves.');
    expect(api.DICT.ru['hintEditingCanvas']).toBe('Esc — завершить правку (сохранить) · Ctrl+Z — отменить · Enter — новая строка');
    expect(api.DICT.en['hintEditingCanvas']).toBe('Esc — finish editing (save) · Ctrl+Z — undo · Enter — new line');
    expect(/[А-Яа-яЁё]/.test(api.DICT.en['hintEditingCanvas'] ?? '')).toBe(false);
    // m6 accuracy: Esc = finish + SAVE (never «выйти без сохранения» / «cancel»); Ctrl+Z is the undo.
    for (const locale of ['ru', 'en'] as const) {
      const hint = String(api.DICT[locale]['hintEditingCanvas'] ?? '');
      expect(hint, `${locale}: Esc is described as finishing + saving`).toMatch(/Esc — (завершить правку \(сохранить\)|finish editing \(save\))/);
      expect(hint, `${locale}: no «cancel/discard/without saving» wording`).not.toMatch(/без сохран|отмен[а-я]* правк|выйти|cancel|discard|exit/i);
      expect(hint).toContain('Ctrl+Z');
      expect(hint).not.toContain('Готово');
      expect(hint).not.toContain('Done');
    }
    // The Code-tab hint describes the same Esc semantics (finish canvas editing and save).
    expect(api.DICT.ru['editorHint']).toContain('Esc — завершить правку в канве (сохранить)');
    expect(api.DICT.en['editorHint']).toContain('Esc — finish canvas editing (save)');
  });

  it('M1 overlay CSS: card = min(92vw, 1200px), img width 100 % / height auto, scrim + shadow + border', () => {
    const css = api.PRS_HISTORY_CSS;
    expect(ruleBody(css, '.prs-history-overlay-card')).toContain('width: min(92vw, 1200px)');
    expect(ruleBody(css, '.prs-history-overlay-card')).not.toContain('1440px');
    expect(ruleBody(css, '.prs-history-overlay-card')).toContain('box-shadow:');
    expect(ruleBody(css, '.prs-history-overlay-card')).toContain('border: 1px solid');
    expect(ruleBody(css, '.prs-history-overlay-img')).toContain('width: 100%');
    expect(ruleBody(css, '.prs-history-overlay-img')).toContain('height: auto');
    expect(ruleBody(css, '.prs-history-overlay-img')).not.toContain('width: auto');
    expect(ruleBody(css, '.prs-history-overlay')).toContain('color-mix(in srgb, var(--dsw-alias-bg-overlay)');
  });

  it('m3/m1 CSS: history header + detail header are sticky with opaque backgrounds; detail header has a solid border', () => {
    const css = api.PRS_HISTORY_CSS;
    expect(ruleBody(css, '.prs-history-head')).toContain('position: sticky');
    expect(ruleBody(css, '.prs-history-head')).toContain('top: 30px');
    expect(ruleBody(css, '.prs-history-head')).toContain('background: var(--dsw-alias-bg-layer-1)');
    expect(ruleBody(css, '.prs-detail-head')).toContain('position: sticky');
    expect(ruleBody(css, '.prs-detail-head')).toContain('top: 62px');
    expect(ruleBody(css, '.prs-detail-head')).toContain('border-bottom: 1px solid');
    expect(ruleBody(css, '.prs-detail-head')).toContain('box-shadow:');
  });
});
