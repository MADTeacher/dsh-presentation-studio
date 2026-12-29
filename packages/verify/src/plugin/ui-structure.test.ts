/**
 * T2.5 static/structural contract of the Presentation Studio client (T2.3/T2.4).
 *
 * Reads `packages/plugin-dsh/src/client/**` and the freshly built
 * `dist/client.js`; no Chromium, no DOM, no rendering — structure, seam,
 * shadow-DOM, a11y, locale texts, design tokens and forbidden tokens only.
 *
 * T4.1 additions: inspector tabs «Слайды»/«Код», the workbench and editor-pane
 * parts, the canvas feature registry/history seam (`prsExtensions`), the
 * `surface` contract, stage-4 overlay classes, the embedded `__prsEditorRuntime`
 * and the T4.1 dictionary keys. `prs_slide_render` is no longer called by the
 * page (the host command itself stays — checked in host-service).
 *
 * Covers T2.3 criteria: 2 (commands), 3 (session/state/host-state polling),
 * 4 (Shadow DOM), 5 (locales/a11y/buttons), 6 (tokens and literal colours),
 * 7 (forbidden tokens); T2.4 criteria: 4 (bridge seam, `prs_selection_set` only
 * in the bridge), 5 (built bundle with the bridge); T2.5 §3.1–§3.9.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureClientBuilt } from '../editor/build-once.helper';
import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const CLIENT_ROOT = join(PLUGIN_ROOT, 'src', 'client');
const PARTS = join(CLIENT_ROOT, 'parts');
const BRIDGE_FILE = join(CLIENT_ROOT, 'bridge', 'selection.js');
const EDITOR_DIR = join(CLIENT_ROOT, 'editor');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');
const EDITOR_DIST_FILE = join(PLUGIN_ROOT, 'dist', 'editor.bundle.js');

const part = (name: string): string => readFileSync(join(PARTS, name), 'utf8');

let prelude = '';
let icon = '';
let transport = '';
let shadow = '';
let page = '';
let plugin = '';
let bridge = '';
let workbench = '';
let pane = '';
let history = '';
let editorFiles: [string, string][] = [];
let editorIndex = '';
let editorBundle = '';
let dist = '';

/** Every file under `src/client/**` (sources + README). */
function listClientFiles(dir = CLIENT_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listClientFiles(full));
    else out.push(full);
  }
  return out;
}

/** Deck/lint/export commands called by the page itself. */
const PAGE_COMMANDS = [
  'prs_decks_list',
  'prs_deck_open',
  'prs_deck_build',
  'prs_lint_run',
  'prs_export_run',
] as const;

/** T4.1 live-editing commands: called ONLY by the workbench, never by the page/pane/features. */
const EDITOR_COMMANDS = ['prs_slide_source_get', 'prs_slide_preview', 'prs_slide_patch', 'prs_slide_source_put'] as const;

/** T2.3 §3 / T2.5 §3.6: DSH design tokens the client may use. */
const ALLOWED_DSW_TOKENS: ReadonlySet<string> = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-bg-overlay',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-idle-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-warn-primary',
  '--dsw-specific-sidebar-fill',
]);

/**
 * T2.3 §3: literal colours allowed ONLY inside the Shadow DOM overlay CSS.
 * T4.7b M6 added the contrast colours of the overlay (white text/halo on blue
 * + dark amber on light) — still inside PRS_OVERLAY_CSS only; the set is pinned
 * exactly (no other hex anywhere in 30-shadow-canvas.js).
 *
 * T7.4 m9: the state FRAMES are no longer literal hex — they come from DSH
 * tokens (selection = `--dsw-alias-brand-primary`; focus/editing = success mixed
 * with brand; highlight = warn mixed with brand); `#16a34a` is gone. Remaining
 * literals are overlay drawing colours only: accent blue (drop lines, drag
 * ghost, handle ring, bar background), orange (handle dot, guides), white
 * (halo, bar text, hint plate) and dark amber (hint text, L013 badge).
 */
const OVERLAY_COLORS: ReadonlySet<string> = new Set(['#2563eb', '#e67e22', '#ffffff', '#b45309']);

function dswTokens(text: string): string[] {
  return Array.from(text.matchAll(/--dsw-[a-z0-9-]+/g), (match) => match[0]);
}

function literalColors(text: string): string[] {
  return [
    ...Array.from(text.matchAll(/#[0-9a-fA-F]{3,8}\b/g), (match) => match[0]),
    ...Array.from(text.matchAll(/\brgba?\(/g), (match) => match[0]),
    ...Array.from(text.matchAll(/\bhsla?\(/g), (match) => match[0]),
  ];
}

beforeAll(async () => {
  // Fresh build: the structural checks must see the current sources + bridge.
  // T5.3 B: one build per run via the shared helper (in-process cache + O_EXCL
  // lock file); the build script itself is idempotent (no write when unchanged).
  await ensureClientBuilt();
  prelude = part('00-prelude.js');
  icon = part('10-icon.js');
  transport = part('20-transport.js');
  shadow = part('30-shadow-canvas.js');
  workbench = part('35-workbench.js');
  page = part('40-page.js');
  history = part('42-history.js');
  pane = part('45-editor-pane.js');
  plugin = part('90-plugin.js');
  bridge = readFileSync(BRIDGE_FILE, 'utf8');
  editorFiles = listClientFiles(EDITOR_DIR)
    .filter((file) => file.endsWith('.js'))
    .sort()
    .map((file) => [relative(CLIENT_ROOT, file), readFileSync(file, 'utf8')]);
  editorIndex = readFileSync(join(EDITOR_DIR, 'index.js'), 'utf8');
  editorBundle = readFileSync(EDITOR_DIST_FILE, 'utf8');
  dist = readFileSync(DIST_FILE, 'utf8');
});

/* -------------------------------------------------------------------------- */
/* 1. Commands                                                                 */
/* -------------------------------------------------------------------------- */

describe('UI commands and transport surface (T2.3 §2, T2.4 §4)', () => {
  it('the page uses deck/lint/export commands; the workbench owns all four live-editing commands; prs_slide_render is gone from the client; prs_selection_set belongs to the bridge only', () => {
    for (const name of PAGE_COMMANDS) expect(page, `40-page.js uses ${name}`).toContain(name);
    for (const name of EDITOR_COMMANDS) {
      expect(workbench, `35-workbench.js uses ${name}`).toContain(name);
      expect(page, `40-page.js must not call ${name} directly`).not.toContain(name);
      expect(pane, `45-editor-pane.js must not call ${name} directly`).not.toContain(name);
    }
    // T4.1: the page loads slides via prs_slide_preview (workbench); prs_slide_render is never called by the client.
    expect(page).not.toContain('prs_slide_render');
    expect(workbench).not.toContain('prs_slide_render');
    expect(pane).not.toContain('prs_slide_render');
    expect(dist).not.toContain('prs_slide_render');
    // …but the host command itself stays registered.
    const hostCommands = readFileSync(join(PLUGIN_ROOT, 'src', 'host', 'commands.ts'), 'utf8');
    expect(hostCommands, 'host still registers prs_slide_render').toContain("'prs_slide_render'");
    expect(page).not.toContain('prs_selection_set');
    expect(workbench).not.toContain('prs_selection_set');
    expect(pane).not.toContain('prs_selection_set');
    expect(bridge).toContain('prs_selection_set');
    expect(bridge).toContain('prsExecuteCommand');
    expect(workbench).toContain('prsExecuteCommand');
    expect(transport).toMatch(/async function prsExecuteCommand\s*\(/);
    for (const name of [...PAGE_COMMANDS, ...EDITOR_COMMANDS, 'prs_selection_set']) expect(dist, `dist contains ${name}`).toContain(name);
    // The editor pane never talks to the host: source/patches go through the workbench only.
    expect(pane).not.toContain('prsExecuteCommand');
    expect(pane).not.toContain('remote.commands');
    expect(pane).not.toContain('prs_slide_source_');
    expect(pane).not.toContain('prs_slide_patch');
    // No client part or feature calls the new commands directly.
    expect(bridge).not.toContain('prs_slide_source_');
    expect(shadow).not.toContain('prs_slide_source_');
    expect(shadow).not.toContain('prs_slide_patch');
    expect(shadow).not.toContain('prs_slide_preview');
    // T5.2: the seven history/variant commands are called ONLY by 42-history.js (via runCommand);
    // the page owns the tab/bridge and never calls them itself.
    const HISTORY_COMMANDS = [
      'prs_history_list',
      'prs_history_show',
      'prs_history_restore',
      'prs_variant_list',
      'prs_variant_create',
      'prs_variant_switch',
      'prs_variant_compare',
    ] as const;
    for (const name of HISTORY_COMMANDS) {
      expect(history, `42-history.js uses ${name}`).toContain(name);
      expect(dist, `dist contains ${name}`).toContain(name);
      expect(page, `40-page.js must not call ${name} directly`).not.toContain(name);
    }
    expect(history).not.toContain('ctx.remote');
    expect(history).not.toContain('remote.commands');
    expect(history).not.toContain('fetch(');
    expect(history).not.toContain('prs_selection_set');
    const hostHistory = readFileSync(join(PLUGIN_ROOT, 'src', 'host', 'history.ts'), 'utf8');
    for (const name of ['prs_history_list', 'prs_history_show', 'prs_history_restore', 'prs_variant_list', 'prs_variant_create', 'prs_variant_switch', 'prs_variant_compare']) {
      expect(hostCommands + hostHistory, `host registers ${name}`).toContain(`'${name}'`);
    }
  });

  it('40-page.js / 35-workbench.js / 45-editor-pane.js never call ctx.remote.commands.execute directly — only the transport helper does', () => {
    expect(page).not.toContain('ctx.remote.commands.execute');
    expect(page).not.toContain('remote.commands');
    expect(workbench).not.toContain('ctx.remote.commands.execute');
    expect(workbench).not.toContain('remote.commands');
    expect(pane).not.toContain('ctx.remote.commands.execute');
    expect(pane).not.toContain('remote.commands');
    expect(transport).toContain('ctx.remote.commands.execute');
    expect(bridge).not.toContain('remote.commands');
    // T4.6: the client body is minified, so the local variable is renamed; the
    // host-command access chain (`.remote.commands … .execute(`) is still there.
    expect(dist).toMatch(/\.remote\.commands[\s\S]{0,200}?\.execute\(/);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Session / state / bridge seam                                            */
/* -------------------------------------------------------------------------- */

describe('session, host state and bridge seam (T2.3 §3, T2.4 §4)', () => {
  it('the page reads sessions/status and host state, and passes hostState into the bridge', () => {
    for (const token of ['useSessions', 'retainedBy', 'mainView', 'useSessionStatus', 'running', 'useHostState', 'busy']) {
      expect(page, `40-page.js contains ${token}`).toContain(token);
    }
    for (const token of ['presentation-studio/state', 'credentials', '1500', 'no-store']) {
      expect(transport, `20-transport.js contains ${token}`).toContain(token);
    }
    // The page passes the polled host state to the bridge; the bridge reads highlights.
    expect(page).toMatch(/hostState\s*:\s*hostState/);
    expect(page).toMatch(/useHostState\s*\(\s*true\s*,\s*deck\s*\?\s*deck\.id\s*:\s*null\s*,\s*slide\s*\?\s*slide\.id\s*:\s*null\s*\)/);
    // The same state request carries the open slide ids; the host answers with its digest (no command per poll).
    for (const token of ['x-prs-deck', 'x-prs-slide', 'slideDigest']) {
      expect(transport, `20-transport.js contains ${token}`).toContain(token);
    }
    expect(bridge).toMatch(/hostState\s*\?\.\s*highlights/);
    expect(transport).toMatch(/setInterval\([^)]*1500\s*\)/);
  });

  it('the T2.4 bridge is installed at the seam and uses the default no-op bridge otherwise', () => {
    expect(page).toMatch(/prsExtensions\.bridge\s*\|\|\s*useDefaultSelectionBridge/);
    expect(page).toContain('useDefaultSelectionBridge');
    expect(prelude).toMatch(/function useDefaultSelectionBridge\s*\(/);
    expect(prelude).toContain('prsExtensions');
    // Last significant statement of the bridge fragment installs the hook.
    expect(bridge).toMatch(/prsExtensions\.bridge\s*=\s*useSelectionBridge\s*;/);
    const lastLine = bridge
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== '')
      .at(-1);
    expect(lastLine).toBe('prsExtensions.bridge = useSelectionBridge;');
  });

  it('T4.1 seam: prsExtensions carries canvasFeatures/history/historyHook/extraDict; default history is a no-op; the page calls the hook and draws Undo/Redo', () => {
    // 00-prelude.js: one mutable registry object shared by all parts/features.
    expect(prelude).toMatch(/const prsExtensions\s*=\s*\{/);
    for (const field of ['canvasFeatures: []', 'history: null', 'historyHook: null', 'extraDict: { ru: {}, en: {} }']) {
      expect(prelude, `prsExtensions has ${field}`).toContain(field);
    }
    expect(prelude).toContain("const PRS_CANVAS_FEATURE_IDS = ['canvas-text', 'dnd', 'free-box'];");
    expect(prelude).toMatch(/function useDefaultCanvasHistory\s*\(/);
    expect(prelude).toContain('canUndo: false');
    expect(prelude).toContain('canRedo: false');
    expect(prelude).toContain('pending: false');
    // The translator resolves DICT → extraDict (feature keys) → locale → ru.
    expect(prelude).toContain('prsExtensions.extraDict');
    // The page calls the history hook unconditionally once per render with the workbench contract.
    expect(page).toContain('(prsExtensions.historyHook || useDefaultCanvasHistory)(');
    expect(page).toContain('workbench: wb.workbench');
    expect(page).toContain('canUndo');
    expect(page).toContain('canRedo');
    expect(page).toContain('historyPending');
    expect(page).toContain("t('undo')");
    expect(page).toContain("t('redo')");
    expect(page).toContain("t('undoTitle')");
    expect(page).toContain("t('redoTitle')");
    expect(page).toContain("runHistory('undo')");
    expect(page).toContain("runHistory('redo')");
    // Undo/Redo are always drawn, disabled without a hook (canUndo/canRedo default false).
    expect(page).toMatch(/disabled:\s*historyBusy\s*\|\|\s*!historyCanUndo/);
    expect(page).toMatch(/disabled:\s*historyBusy\s*\|\|\s*!historyCanRedo/);
    // The workbench exposes the contract for the history hook / canvas surface.
    for (const token of ['getState: getState', 'applyOps: applyOps', 'saveSource: saveSource', 'subscribe: subscribe', 'holdPreview: holdPreview']) {
      expect(workbench, `workbench API ${token}`).toContain(token);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Bridge seam restrictions (selection.js)                                  */
/* -------------------------------------------------------------------------- */

describe('selection bridge fragment restrictions (T2.4 §4)', () => {
  it('is a plain fragment: no ESM, no require, no DOM, no agent wake, no deck/lint/export commands', () => {
    expect(bridge).not.toMatch(/^\s*(?:import|export)\b/m);
    expect(bridge).not.toContain('require(');
    for (const forbidden of ['document.', 'innerHTML', 'querySelector', 'followup', 'steer', 'prs_deck_', 'prs_export_', 'prs_lint_']) {
      expect(bridge, `selection.js must not contain ${forbidden}`).not.toContain(forbidden);
    }
    // The bridge calls only prs_selection_set; the structured selection/highlight
    // tools belong to the agent (T2.2), not to the client hook.
    expect(bridge).toContain('prs_selection_set');
    expect(bridge).not.toContain('highlight_set');
    expect(bridge).not.toContain('selection_get');
    expect(bridge).not.toContain('prsExecuteCommand(ctx, sessionId, \'prs_deck_');
  });

  it('implements selection state, sending guard, highlight read and notice fallbacks', () => {
    for (const token of [
      'useState',
      'useEffect',
      'useCallback',
      'setSending',
      'finally',
      'onPick',
      'setSelected',
      'highlighted',
      'hostState?.highlights',
      'busy',
      'selected.length === 0',
      'setNotice',
      "t('selectionSent'",
      "t('selectionFailed'",
    ]) {
      expect(bridge, `selection.js contains ${token}`).toContain(token);
    }
    expect(bridge).toMatch(/try\s*\{[\s\S]*\}\s*finally\s*\{/);
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Shadow DOM                                                               */
/* -------------------------------------------------------------------------- */

describe('Shadow DOM canvas (T2.3 §4, T4.1 canvas seam)', () => {
  it('30-shadow-canvas.js isolates slide CSS with attachShadow/createPortal and handles picking', () => {
    for (const token of [
      'attachShadow',
      'createPortal',
      'ResizeObserver',
      'dangerouslySetInnerHTML',
      'composedPath',
      'prs-selected',
      'prs-highlighted',
      'prs-focused',
      'pointerEvents',
      'readOnly',
      // T4.1 registry + surface contract.
      'prs-canvas-stage-root',
      'prs-canvas-overlay',
      'prsExtensions.canvasFeatures',
      'overlayEl',
      'slideEl',
      'shadowRoot',
      'getScale',
      'getState',
      'applyOps',
      'saveSource',
      'focusSource',
      'notify',
      'setEditing',
      'isEditing',
      'claimClick',
      'holdPreview',
      'select',
      'onFocusSource',
    ]) {
      expect(shadow, `30-shadow-canvas.js contains ${token}`).toContain(token);
    }
    expect(dist).toContain('attachShadow');
    expect(editorBundle.length).toBeGreaterThan(0);
  });

  it('T4.1 stage-4 overlay classes are declared in PRS_OVERLAY_CSS (base classes for T4.2–T4.4) and the overlay is pointer-events:none', () => {
    const start = shadow.indexOf('const PRS_OVERLAY_CSS');
    expect(start).toBeGreaterThan(-1);
    const end = shadow.indexOf('];', start);
    const overlay = shadow.slice(start, end + 2);
    for (const cls of [
      'prs-canvas-overlay',
      'prs-editing',
      'prs-drop-before',
      'prs-drop-after',
      'prs-drag-ghost',
      'prs-free-handle',
      'prs-free-handle-nw',
      'prs-free-handle-ne',
      'prs-free-handle-sw',
      'prs-free-handle-se',
      'prs-free-guide-v',
      'prs-free-guide-h',
      'prs-free-bar',
      'prs-free-hint',
    ]) {
      expect(overlay, `PRS_OVERLAY_CSS declares .${cls}`).toContain('.' + cls);
    }
    expect(overlay).toMatch(/\.prs-canvas-overlay\s*\{[^}]*pointer-events:\s*none/);
    // feature install/dispose rules: overlay cleared, disposers called, a throwing install is contained.
    expect(shadow).toContain('overlayEl.firstChild');
    expect(shadow).toContain('disposers');
    expect(shadow).toContain('feature.install(surface)');
    expect(shadow).toMatch(/catch\s*\(error\)/);
  });

  it('T4.1 click rules: busy/editing/claimed clicks never select; id + non-additive opens the source via onFocusSource', () => {
    expect(shadow).toContain('editingRef.current');
    expect(shadow).toContain('claimClickRef.current');
    expect(shadow).toMatch(/if \(claimClickRef\.current\) \{[\s\S]*?claimClickRef\.current = false;/);
    expect(shadow).toMatch(/if \(editingRef\.current\) \{/);
    expect(shadow).toMatch(/if \(id && !additive && typeof p\.onFocusSource === 'function'\)/);
    expect(shadow).toMatch(/onPick\(id, additive\)/);
    expect(shadow).toMatch(/p\.onPick\(null, false\)/);
  });

  it('40-page.js passes readOnly/selected/highlighted/focusedId/onPick + T4.1 workbench props into ShadowCanvas', () => {
    const start = page.indexOf('h(ShadowCanvas');
    expect(start, '40-page.js renders ShadowCanvas').toBeGreaterThan(-1);
    const call = page.slice(start, start + 1600);
    for (const prop of ['readOnly', 'selected', 'highlighted', 'focusedId', 'onPick', 'workbench', 'onFocusSource', 'layoutInfo', 'notify']) {
      expect(call, `ShadowCanvas prop ${prop}`).toMatch(new RegExp(`\\b${prop}\\s*:`));
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Locales, texts and accessibility                                         */
/* -------------------------------------------------------------------------- */

describe('locale dictionaries, Russian texts and accessibility (T2.3 §5)', () => {
  it('00-prelude.js carries ru/en DICT with the required Russian strings and bridge keys', () => {
    const start = prelude.indexOf('const DICT = {');
    expect(start).toBeGreaterThan(-1);
    const end = prelude.indexOf('\n};', start);
    expect(end).toBeGreaterThan(start);
    const dict = prelude.slice(start, end + 3);
    expect(dict).toContain('ru:');
    expect(dict).toContain('en:');
    expect(dict).toContain('selectionSent');
    expect(dict).toContain('selectionFailed');
    for (const text of [
      'Презентации',
      'В контекст агента',
      'Агент увидит выборку в следующем сообщении.',
      'Агент работает — канва только для чтения.',
      'Экспорт HTML+PDF',
      'Открыть в браузере',
      'Пересобрать',
      'Проверить lint',
    ]) {
      expect(dict, `DICT contains «${text}»`).toContain(text);
    }
    // T4.1: editor / tabs / undo-redo / save / conflict / hint keys exist in BOTH dictionaries.
    for (const key of [
      'tabSlides',
      'tabCode',
      'editorAria',
      'editorLoading',
      'editorReadOnly',
      'editorSaved',
      'editorSaving',
      'editorUnsaved',
      'editorError',
      'editorConflict',
      'editorReload',
      'editorKeepMine',
      'editorHint',
      'undo',
      'redo',
      'undoTitle',
      'redoTitle',
      'sourceChangedReloaded',
      'sourceChangedConflict',
    ]) {
      expect(dict.match(new RegExp(`^\\s*${key}:`, 'gm'))?.length, `DICT.ru + DICT.en define ${key}`).toBe(2);
    }
    // Wave-2 hints (free/DnD/text) are available through DICT/extraDict.
    for (const key of ['hintCanvasText', 'hintDnd', 'hintFreeMove']) {
      expect(dict.match(new RegExp(`^\\s*${key}:`, 'gm'))?.length, `DICT.ru + DICT.en define ${key}`).toBe(2);
    }
  });

  it('uses aria-live, aria-current and roles; every button has an explicit type="button"', () => {
    const a11yText = `${page}\n${shadow}\n${pane}`;
    for (const attr of ["aria-live", "aria-current", "role"]) expect(a11yText, `a11y attribute ${attr}`).toContain(attr);
    expect(page).toContain("'aria-live'");
    expect(page).toContain("'aria-current'");
    expect(shadow).toContain("role");
    // T4.1 tabs: role=tablist/tab/tabpanel + aria-selected (active tab state in the page).
    for (const token of ["role: 'tablist'", "role: 'tab'", "'aria-selected'", "'aria-controls'", "'prs-tab'", 'prs-tab-active']) {
      expect(page, `page tabs contain ${token}`).toContain(token);
    }
    expect(page).toContain("role: 'tabpanel'");
    // T5.2: third tab «История» (id/panel/ref, aria-selected roving, mounted-only aria-controls).
    for (const token of ["id: 'prs-tab-history'", "t('tabHistory')", "'prs-panel-history'", "tab === 'history'", 'historyTabRef', 'prsHistoryBusyLabelKey']) {
      expect(page, `page history tab contains ${token}`).toContain(token);
    }
    for (const token of ['prsHistorySourceOf', 'prsHistoryDiffRows', 'prsHistoryValidateVariantName', 'prsHistoryShortDate', 'prsHistoryFilesSummary', 'prsHistoryPickDefaultSlide']) {
      expect(history, `42-history.js helper ${token}`).toContain(token);
    }
    expect(page).toContain("className: 'prs-inspector' + (tab === 'code' ? ' prs-inspector-code' : '')");

    for (const [name, text] of [
      ['40-page.js', page],
      ['45-editor-pane.js', pane],
      ['42-history.js', history],
    ] as const) {
      const buttons = Array.from(text.matchAll(/h\(\s*'button'\s*,/g)).length;
      const typed = Array.from(text.matchAll(/type:\s*'button'/g)).length;
      expect(buttons, `${name} has buttons`).toBeGreaterThan(0);
      expect(typed, `${name}: every h('button') passes type: 'button'`).toBe(buttons);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Tokens and literal colours                                               */
/* -------------------------------------------------------------------------- */

describe('design tokens and literal colours (T2.3 §3, T2.5 §3.6)', () => {
  const tokenFiles: readonly [string, string][] = [
    ['00-prelude.js', 'prelude'],
    ['10-icon.js', 'icon'],
    ['20-transport.js', 'transport'],
    ['40-page.js', 'page'],
    ['src/client/bridge/selection.js', 'bridge'],
    ['35-workbench.js', 'workbench'],
    ['45-editor-pane.js', 'pane'],
    ['42-history.js', 'history'],
    ...editorFiles.map(([name]): [string, string] => [name, 'editor:' + name]),
  ];

  it('uses only the allowed --dsw-* tokens (no label-on-color) and no literal colours outside the overlay', () => {
    const texts: Record<string, string> = { prelude, icon, transport, page, bridge, workbench, pane, history };
    for (const entry of editorFiles) texts['editor:' + entry[0]] = entry[1];
    let tokenCount = 0;
    for (const [name, key] of tokenFiles) {
      const text = texts[key] ?? '';
      const tokens = dswTokens(text);
      tokenCount += tokens.length;
      for (const token of tokens) {
        expect(ALLOWED_DSW_TOKENS.has(token), `${name}: ${token} is not in the T2.3 token allowlist`).toBe(true);
      }
      expect(text, `${name} must not use label-on-color`).not.toContain('--dsw-alias-label-on-color');
      expect(literalColors(text), `${name}: literal colours outside the overlay`).toEqual([]);
    }
    expect(tokenCount, 'the listed files actually use DSH tokens').toBeGreaterThan(0);
    // T4.1: the CodeMirror theme/highlight use DSH tokens (never literal colours).
    const theme = readFileSync(join(EDITOR_DIR, 'theme.js'), 'utf8');
    expect(dswTokens(theme).length, 'theme.js uses DSH tokens').toBeGreaterThan(5);
    for (const file of ['mount.js', 'theme.js', 'diagnostics.js', 'pure.js', 'index.js']) {
      expect(existsSync(join(EDITOR_DIR, file)), `editor/${file} exists`).toBe(true);
    }
    expect(editorIndex).not.toMatch(/^\s*import\s/m);
    expect(editorIndex).toContain("await import('./mount.js')");
    expect(readFileSync(join(EDITOR_DIR, 'mount.js'), 'utf8')).toContain("from '@codemirror/lang-html'");
    expect(readFileSync(join(EDITOR_DIR, 'mount.js'), 'utf8')).toContain("from '@codemirror/lang-css'");
    expect(readFileSync(join(EDITOR_DIR, 'mount.js'), 'utf8')).toContain("from '@codemirror/lang-javascript'");
    expect(readFileSync(join(EDITOR_DIR, 'mount.js'), 'utf8')).not.toContain("from '@codemirror/lint'");
  });

  it('30-shadow-canvas.js uses hex colours only inside PRS_OVERLAY_CSS and only the pinned overlay palette; state frames are DSH tokens (T7.4 m9)', () => {
    expect(shadow).not.toContain('--dsw-alias-label-on-color');
    for (const token of dswTokens(shadow)) expect(ALLOWED_DSW_TOKENS.has(token), `30-shadow-canvas.js: ${token}`).toBe(true);

    const start = shadow.indexOf('const PRS_OVERLAY_CSS');
    expect(start).toBeGreaterThan(-1);
    const end = shadow.indexOf('];', start);
    expect(end).toBeGreaterThan(start);
    const overlay = shadow.slice(start, end + 2);

    // T7.4 m9 — frames from tokens, not hex: selection = brand; focus/editing =
    // success mixed with brand (≥ 3:1 on white); highlight = warn mixed with brand.
    expect(shadow, 'the old hardcoded editing green is gone').not.toContain('#16a34a');
    const frameOutline = (selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const body = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(overlay)?.[1] ?? '';
      return /(?:^|[;\s])outline:\s*([^;]+)/.exec(body)?.[1]?.trim() ?? '';
    };
    const selectedOutline = frameOutline('[data-id].prs-selected');
    expect(selectedOutline, 'selection frame uses the brand token').toContain('var(--dsw-alias-brand-primary)');
    expect(selectedOutline, 'selection frame has no literal colour').not.toMatch(/#[0-9a-f]{3,8}\b/i);
    for (const selector of ['[data-id].prs-focused', '[data-id].prs-highlighted', '.prs-slide.prs-editing [data-id].prs-editing']) {
      const outline = frameOutline(selector);
      expect(outline, `${selector}: token color-mix outline`).toContain('color-mix(in srgb, var(--dsw-alias-state-');
      expect(outline, `${selector}: mixes with the brand token`).toContain('var(--dsw-alias-brand-primary)');
      expect(outline, `${selector}: frame has no literal colour`).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
    expect(frameOutline('[data-id].prs-focused'), 'focus frame uses success').toContain('var(--dsw-alias-state-success-primary)');
    expect(frameOutline('.prs-slide.prs-editing [data-id].prs-editing'), 'editing frame uses success').toContain('var(--dsw-alias-state-success-primary)');
    expect(frameOutline('[data-id].prs-highlighted'), 'highlight frame uses warn').toContain('var(--dsw-alias-state-warn-primary)');

    const allHex = Array.from(shadow.matchAll(/#[0-9a-fA-F]{3,8}\b/g), (match) => match[0]);
    const overlayHex = new Set(Array.from(overlay.matchAll(/#[0-9a-fA-F]{3,8}\b/g), (match) => match[0]));
    expect(allHex.length).toBeGreaterThan(0);
    expect([...overlayHex].sort()).toEqual([...OVERLAY_COLORS].sort());
    // Every hex occurrence must sit inside the overlay CSS block.
    for (const match of shadow.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      const index = match.index ?? -1;
      expect(index >= start && index < end, `hex ${match[0]} outside PRS_OVERLAY_CSS`).toBe(true);
    }
    expect(Array.from(shadow.matchAll(/\brgba?\(/g))).toEqual([]);
    expect(Array.from(shadow.matchAll(/\bhsla?\(/g))).toEqual([]);
  });
});

/* -------------------------------------------------------------------------- */
/* Page layout containment (DSH 0.4 shell)                                     */
/* -------------------------------------------------------------------------- */

describe('page layout stays inside the main-panel slot', () => {
  it('.prs-root is an in-flow flex child, not an absolute overlay over the AppFrame', () => {
    const rule = /\.prs-root\s*\{([^}]*)\}/.exec(page)?.[1] ?? '';
    expect(rule, '.prs-root CSS rule is present in 40-page.js').not.toBe('');
    expect(rule).toMatch(/position:\s*relative/);
    expect(rule).not.toMatch(/position:\s*(?:absolute|fixed)/);
    expect(rule).not.toMatch(/(?:^|[;\s])inset\s*:/);
    expect(rule).toMatch(/flex:\s*1(?:\s+1)?(?:\s+(?:auto|0))?/);
    expect(rule).toMatch(/height:\s*100%/);
    expect(dist, 'built bundle carries the in-flow root rule').not.toContain('.prs-root{position:absolute');
  });
});

/* -------------------------------------------------------------------------- */
/* 7. Forbidden tokens across the client                                       */
/* -------------------------------------------------------------------------- */

describe('forbidden tokens in src/client/** and dist (T2.3 §6, T2.5 §3.7)', () => {
  it('no DSH UI primitives, no document.body/iframe/eval/Function, no remote URLs', () => {
    const files = listClientFiles();
    // T4.1: 8 parts + editor/** (5 modules) + bridge/selection.js + README.md — at least 8, growing with wave 2.
    expect(files.length).toBeGreaterThanOrEqual(8);
    expect(files.some((file) => file.endsWith('selection.js'))).toBe(true);
    expect(files.some((file) => file.includes(join('editor', 'index.js')))).toBe(true);
    expect(existsSync(BRIDGE_FILE)).toBe(true);
    const entries: [string, string][] = files.map((file) => [relative(CLIENT_ROOT, file), readFileSync(file, 'utf8')]);
    entries.push(['dist/client.js', dist]);
    entries.push(['dist/editor.bundle.js', editorBundle]);

    for (const [name, text] of entries) {
      for (const forbidden of [
        '@deepseek-ai/dsh-client-ui-primitives',
        "require('@deepseek-ai/",
        'document.body',
        'iframe',
        'eval(',
        'new Function',
        'http://',
        'https://',
      ]) {
        if (forbidden === 'iframe') {
          // T4.6 M1: the ONLY literal `iframe` allowed in client sources is the
          // dangerous-subtree key in canvas-text/sanitize.js (PRS_CT_DROP_TAGS),
          // pinned by the build's explicit CLIENT_TOKEN_ALLOWLIST and escaped in
          // dist/editor.bundle.js. Everything else must have zero occurrences.
          const allowed = name.replace(/\\/g, '/') === 'canvas-text/sanitize.js' ? 1 : 0;
          expect(text.split('iframe').length - 1, `${name}: iframe literal count (M1 allowlist)`).toBe(allowed);
          continue;
        }
        expect(text, `${name} must not contain ${forbidden}`).not.toContain(forbidden);
      }
    }
  });

  it('fetch() is used only for the state/UI-command URLs and window.open severs opener or uses noopener/noreferrer', () => {
    const files = listClientFiles().filter((file) => file.endsWith('.js'));
    const entries: [string, string][] = files.map((file) => [relative(CLIENT_ROOT, file), readFileSync(file, 'utf8')]);
    entries.push(['dist/client.js', dist]);

    let fetchCalls = 0;
    let windowOpens = 0;
    for (const [name, text] of entries) {
      for (const match of text.matchAll(/\bfetch\(/g)) {
        fetchCalls += 1;
        const after = text.slice((match.index ?? 0) + match[0].length);
        expect(after, `${name}: fetch() may only target STATE_URL or UI_COMMAND_URL`).toMatch(/^\s*(STATE_URL|UI_COMMAND_URL)\b/);
      }
      // T4.6: minified dist is one line, so match every `window.open(...)` CALL
      // (not line-by-line) and inspect its argument text. Comment prose that
      // merely mentions `window.open()` is skipped.
      for (const match of text.matchAll(/window\.open\(([^)\n]*)\)/g)) {
        const at = match.index ?? 0;
        const lineStart = text.lastIndexOf('\n', at) + 1;
        const lineEndAt = text.indexOf('\n', at);
        const lineText = text.slice(lineStart, lineEndAt < 0 ? text.length : lineEndAt).trim();
        if (lineText.startsWith('*') || lineText.startsWith('//') || lineText.startsWith('/*')) continue;
        const args = match[1] ?? '';
        windowOpens += 1;
        // T2.6: `openInBrowser` pre-opens ONE blank tab synchronously (popup
        // blockers only allow window.open in the click task; a handle requires
        // no `noopener` feature) and immediately severs `tab.opener = null`.
        // Every other window.open — including the blocked-tab fallback — must
        // still pass both noopener and noreferrer.
        if (/^['"]about:blank['"]/.test(args.trim())) continue;
        expect(args, `${name}: window.open must pass noopener,noreferrer`).toContain('noopener');
        expect(args, `${name}: window.open must pass noopener,noreferrer`).toContain('noreferrer');
      }
    }
    expect(fetchCalls).toBeGreaterThan(0);
    expect(windowOpens).toBeGreaterThan(0);
    // Exactly one blank pre-open in the page source; mirrored once into dist
    // (double quotes after minification — the quote style is not the contract).
    expect(Array.from(page.matchAll(/'about:blank'/g))).toHaveLength(1);
    expect(Array.from(dist.matchAll(/['"]about:blank['"]/g))).toHaveLength(1);
    expect(page).toContain('tab.opener = null');
  });
});

/* -------------------------------------------------------------------------- */
/* 7b. T2.6 minor guards                                                       */
/* -------------------------------------------------------------------------- */

describe('T2.6 minor UI guards (open tab, busy dim, severity badge, poll, hint)', () => {
  it('openInBrowser opens a blank tab synchronously in the click, severs opener, then navigates it after export', () => {
    const start = page.indexOf('async function openInBrowser() {');
    expect(start).toBeGreaterThan(-1);
    const end = page.indexOf('\n    async function runLint()', start);
    expect(end).toBeGreaterThan(start);
    const fn = page.slice(start, end);
    const preOpen = fn.indexOf("window.open('about:blank', '_blank')");
    const command = fn.indexOf("prsExecuteCommand(ctx, sid, 'prs_export_run'");
    expect(preOpen).toBeGreaterThan(-1);
    expect(command).toBeGreaterThan(preOpen);
    expect(fn).toContain('tab.opener = null');
    // The handle is navigated to the absolute export URL after the command resolves…
    expect(fn).toContain('const target = prsAbsoluteUrl(env.htmlUrl);');
    expect(fn).toContain('tab.location.replace(target)');
    // …and closed when the export fails or the URL is missing.
    expect(fn.match(/tab\.close\(\)/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    // Fallback when the browser blocked the blank tab: a plain noopener/noreferrer tab.
    expect(fn).toMatch(/window\.open\(target, '_blank', 'noopener,noreferrer'\)/);
  });

  it('the busy canvas dims exactly once (0.72, not 0.72 × 0.72)', () => {
    // One constant declaration + one use (the scaled stage). The shadow host
    // inside the stage must not multiply the opacity again.
    expect(Array.from(shadow.matchAll(/PRS_READONLY_OPACITY/g))).toHaveLength(2);
    expect(Array.from(shadow.matchAll(/\bopacity\s*:/g))).toHaveLength(1);
    expect(Array.from(shadow.matchAll(/opacity:\s*readOnly\s*\?\s*PRS_READONLY_OPACITY\s*:\s*1/g))).toHaveLength(1);
    const hostStart = shadow.indexOf('const hostStyle = {');
    const hostEnd = shadow.indexOf('};', hostStart);
    expect(hostStart).toBeGreaterThan(-1);
    expect(hostEnd).toBeGreaterThan(hostStart);
    expect(shadow.slice(hostStart, hostEnd)).not.toContain('opacity');
    expect(shadow.slice(hostStart, hostEnd)).toContain('pointerEvents');
  });

  it('lint severity badges are localized from DICT (ru/en) and the E300 hint does not mention allowErrors', () => {
    expect(page).toContain("t(sev === 'error' ? 'sevError' : 'sevWarn')");
    expect(page).not.toContain("key: 'sev' }, sev)");
    for (const key of ['sevError', 'sevWarn']) {
      expect(prelude.match(new RegExp(`^\\s*${key}:`, 'gm'))?.length, `DICT.ru + DICT.en define ${key}`).toBe(2);
    }
    expect(prelude).not.toMatch(/allowErrors\)\./);
    expect(prelude).not.toContain('разрешите экспорт с ошибками');
    expect(prelude).not.toContain('allow exporting with errors');
    expect(prelude).toContain("exportE300Hint: 'Исправьте ошибки lint и повторите экспорт.'");
    expect(prelude).toContain("exportE300Hint: 'Fix the lint errors and export again.'");
    // Both export error paths use the localized hint key.
    expect(page.match(/t\('exportE300Hint'\)/g)?.length ?? 0).toBe(2);
  });

  it('useHostState has an in-flight guard and an AbortController aborted on cleanup', () => {
    const start = transport.indexOf('function useHostState(enabled, deckId, slideId) {');
    const end = transport.indexOf('\n/*\n * Small one-entry parse cache', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fn = transport.slice(start, end);
    for (const token of ['inFlight', 'new AbortController()', 'signal', 'abort()', 'clearInterval(timer)']) {
      expect(fn, `useHostState contains ${token}`).toContain(token);
    }
    // Guard is checked before starting a request; the flag is reset in finally.
    expect(fn.indexOf('if (!alive || inFlight) return;')).toBeGreaterThan(-1);
    expect(fn.indexOf('if (!alive || inFlight) return;')).toBeLessThan(fn.indexOf('inFlight = true;'));
    expect(fn).toMatch(/finally\s*\{\s*inFlight = false;/);
    // fetch still reads only STATE_URL.
    expect(transport).toContain('await fetch(STATE_URL, options)');
    expect(transport).toContain('await fetch(UI_COMMAND_URL,');
  });

  it('T4.1: code tab is lazy (mount only on first «Код»), hidden pane is not recreated, busy → readOnly, conflict banner, diagnostics/limit, poll/debounce', () => {
    // Lazy mount: the page starts on «Слайды», the pane mounts only after «Код» was opened and stays mounted while hidden.
    expect(page).toContain("const [tab, setTab] = React.useState('slides')");
    expect(page).toContain('const [codeMounted, setCodeMounted] = React.useState(false)');
    expect(page).toContain('setCodeMounted(true)');
    expect(page).toContain("hidden: tab !== 'code'");
    expect(page).toContain('const ready = wb.slideId === activeId;');
    expect(page).not.toContain('__prsEditorRuntime');
    expect(pane).toContain('__prsEditorRuntime');
    expect(pane).toContain('runtime.mountCodeEditor(host');
    expect(editorIndex).toContain("await import('./mount.js')");

    // busy → readOnly (Compartment in the editor; `data-readonly` marker on the pane).
    expect(pane).toContain('controller.setReadOnly(readOnly)');
    expect(pane).toContain("'data-readonly': readOnly ? 'true' : undefined");
    expect(pane).toContain("'data-editor-status': status");
    expect(pane).toContain("t('editorReadOnly')");
    expect(pane).toContain("t('editorSaved')");
    expect(pane).toContain("t('editorSaving')");
    expect(pane).toContain("t('editorUnsaved')");
    expect(pane).toContain("t('editorError')");
    expect(pane).toContain("t('editorLoading')");
    expect(pane).toContain("t('editorMountError'");

    // Conflict banner with both actions (no silent overwrite), notice texts.
    expect(page).toContain("t('sourceChangedConflict')");
    expect(page).toContain("t('editorReload')");
    expect(page).toContain("t('editorKeepMine')");
    expect(page).toContain('wb.reloadFromDisk()');
    expect(page).toContain('wb.keepMine()');
    expect(page).toContain("prs-conflict-banner");

    // Diagnostics: max 5 error rows + «ещё N»; click → reveal line; lint issues by element range.
    expect(pane).toContain('PRS_EDITOR_ERROR_LIMIT = 5');
    expect(pane).toContain("t('editorMore', moreRows)");
    expect(pane).toContain('revealErrorRow(row)');
    expect(pane).toContain('prsEditorDiagnostics');
    expect(pane).toContain("severity: issue.severity === 'error' ? 'error' : 'warn'");
    expect(pane).toContain('onCursorElement');
    expect(pane).toContain('onChange:');
    expect(pane).toContain('onCursorElement:');

    // Workbench: 300 ms debounce, ~2 s poll, revision-triggered poll, hash comparison, E409 conflict, history resets.
    expect(workbench).toContain('PRS_EDITOR_DEBOUNCE_MS = 300');
    expect(workbench).toContain('PRS_EXTERNAL_POLL_MS = 2000');
    expect(workbench).toContain('setInterval');
    expect(workbench).toContain('hostState.revision');
    expect(workbench).toContain('E409');
    expect(workbench).toContain('prsExtensions.history');
    expect(workbench).toContain("'source-edited'");
    expect(workbench).toContain("'external'");
    expect(workbench).toContain("'conflict'");
    expect(workbench).toContain('digest.hash === cur.hash');
    // The external poll is gated by the digest from the state poll: an equal digest
    // returns before any command (no session-transcript entries, no revision feedback
    // loop); only a differing digest is verified with one fresh source read.
    const pollStart = workbench.indexOf('async function pollExternal() {');
    const pollEnd = workbench.indexOf('async function reloadFromDisk() {', pollStart);
    expect(pollStart).toBeGreaterThan(-1);
    expect(pollEnd).toBeGreaterThan(pollStart);
    const pollFn = workbench.slice(pollStart, pollEnd);
    expect(pollFn).toContain('hostStateRef.current');
    expect(pollFn).toContain('slideDigest');
    const gateAt = pollFn.indexOf('digest.hash === cur.hash');
    const verifyAt = pollFn.indexOf("'prs_slide_source_get'");
    expect(gateAt, 'digest gate').toBeGreaterThan(-1);
    expect(verifyAt, 'fresh verification read').toBeGreaterThan(gateAt);
    expect(workbench).toContain('sourceAfter:');
    expect(workbench).toContain('hashAfter:');
    expect(workbench).toContain('sourceBefore:');
    expect(workbench).toContain('inverse:');
    expect(workbench).toContain('holdPreview');
    expect(workbench).toContain('applyHistory');

    // Editor mount: Lazy CM6 modules, keymap/search/readOnly/compartment/diagnostics/diff annotations.
    const mount = readFileSync(join(EDITOR_DIR, 'mount.js'), 'utf8');
    for (const token of [
      "key: 'Mod-s'",
      'preventDefault: true',
      'addToHistory.of(true)',
      "isolateHistory.of('full')",
      'addToHistory.of(false)',
      'EditorState.readOnly.of',
      'EditorView.editable.of',
      'readOnlyCompartment.reconfigure',
      'EditorView.scrollIntoView',
      "y: 'center'",
      'setDiagnosticsEffect',
      'Transaction.addToHistory',
      'onCursorElement',
      'findElementAt',
      'computeDocChange',
      'setElements',
      'getSelection',
    ]) {
      expect(mount, `editor/mount.js contains ${token}`).toContain(token);
    }
    const diagnostics = readFileSync(join(EDITOR_DIR, 'diagnostics.js'), 'utf8');
    expect(diagnostics).toContain('Decoration.line');
    expect(diagnostics).toContain('prs-cm-line-error');
    expect(diagnostics).toContain('prs-cm-line-warn');
    expect(diagnostics).toContain('StateField.define');
    const theme = readFileSync(join(EDITOR_DIR, 'theme.js'), 'utf8');
    for (const token of ['EditorView.theme', 'HighlightStyle.define', 'syntaxHighlighting', 'tags.tagName', 'tags.attributeName', 'tags.string', 'tags.comment', 'tags.number', 'prs-cm-line-error']) {
      expect(theme, `editor/theme.js contains ${token}`).toContain(token);
    }
    expect(mount).not.toContain("from '@codemirror/lint'");
    expect(diagnostics).not.toContain("from '@codemirror/lint'");
  });
});

/* -------------------------------------------------------------------------- */
/* 8. Built bundle with the bridge                                             */
/* -------------------------------------------------------------------------- */

describe('built bundle with T2.4 bridge (T2.3 §6, T2.4 §5, T2.5 §3.9)', () => {
  it('dist contains the bridge markers; no non-bridge part contains prs_selection_set', () => {
    for (const token of ['useSelectionBridge', 'prs_selection_set', 'highlighted', 'setNotice', 'selectionSent', 'selectionFailed']) {
      expect(dist, `dist contains ${token}`).toContain(token);
    }
    expect(dist).toMatch(/prsExtensions\.bridge\s*=\s*useSelectionBridge/);
    for (const [name, text] of [
      ['00-prelude.js', prelude],
      ['20-transport.js', transport],
      ['30-shadow-canvas.js', shadow],
      ['40-page.js', page],
      ['90-plugin.js', plugin],
    ] as const) {
      expect(text, `${name} must not contain prs_selection_set`).not.toContain('prs_selection_set');
    }
    expect(bridge).toContain('prs_selection_set');
    expect(dist).not.toContain('@deepseek-ai/dsh-client-ui-primitives');
    expect(dist).not.toContain("require('@deepseek-ai/");
  });

  it('T4.1: dist embeds the lazy editor runtime + canvas/tabs/workbench markers; editor.bundle.js is the standalone runtime', () => {
    for (const token of [
      '__prsEditorRuntime',
      'prsExtensions.canvasFeatures',
      'prsExtensions.historyHook',
      'prsExtensions.extraDict',
      'PRS_CANVAS_FEATURE_IDS',
      'useSlideWorkbench',
      'useDefaultCanvasHistory',
      'CodeEditorPane',
      'prs-slide-editor',
      'prs-editor-pane',
      'prs-cm-root',
      'prs-tab',
      'prs-tabs',
      'prs-conflict-banner',
      'data-editor-status',
      'data-readonly',
      'prs-canvas-overlay',
      'prs-free-handle',
    ]) {
      expect(dist, `dist contains ${token}`).toContain(token);
    }
    const runtimeAt = dist.indexOf('var __prsEditorRuntime');
    const preludeAt = dist.indexOf('prsExtensions={');
    expect(runtimeAt).toBeGreaterThan(-1);
    expect(preludeAt).toBeGreaterThan(-1);
    // T4.6: esbuild merges the top-level const declarations in the minified prelude
    // (`const PANEL_ID=…,prsExtensions={…}`); the registry still lives after the editor runtime.
    expect(runtimeAt).toBeLessThan(preludeAt);
    expect(editorBundle).toContain('var __prsEditorRuntime');
    expect(editorBundle).toContain('mountCodeEditor');
    expect(editorBundle).toContain('findElementAt');
    expect(editorBundle).not.toContain('@deepseek-ai/');
    // 8 parts + bridge + editor runtime; no wave-2 feature dirs exist yet, so features stays 0 in T4.1.
    expect(workbench.length).toBeGreaterThan(1000);
    expect(pane.length).toBeGreaterThan(1000);
  });
});
