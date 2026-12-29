/**
 * T5.5 M2/M3 — статические проверки токенов клиента и эталона палитры стендов.
 *
 * M2 (контраст на живых токенах DSH): ни одно ТЕКСТОВОЕ свойство `color:` в исходниках
 * клиента не ссылается напрямую на `--dsw-alias-state-*-primary` / `-label`:
 *   - для текста статусов/бейджей/подсветки используются `label-primary` / `label-secondary`
 *     либо `color-mix(in srgb, var(--dsw-alias-state-X-primary) 50%, var(--dsw-alias-label-primary))`
 *     (как DSH делает для presence);
 *   - `state-idle-primary` (#d4d4d4, 1.48:1 на белом) — только нетекстовый акцент;
 *   - прямые ссылки на state-токены разрешены только в нетекстовых свойствах
 *     (`border*`, `background*`, `outline*`, `box-shadow`, `text-decoration*`, `fill`, `stroke`);
 *   - `editor/theme.js` (CodeMirror) проверяется с разрешением const-алиасов (`ERROR`, `WARN`, …).
 *
 * M3 (стенд = живая палитра DSH): `scripts/dsh-light-theme.mjs` — эталон светлой темы
 * установленного DSH (`app.asar`, `src/styles/design-platform.css`, блок light `body{…}`);
 * `editor-shots.mjs`, `editor-page.helpers.ts` (а через него `history-shots.*` и все
 * браузерные стенды) обязаны брать токены из него, а не из старой «стендовой» палитры
 * (#2563eb/#15803d/#b45309/#7c3aed/#f6f7f9/…), которая маскировала дефекты контраста.
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { REPO_ROOT } from '../history/helpers';
import { DSH_LIGHT_THEME, DSH_LIGHT_THEME_SOURCE, dshLightThemeCss } from '../../scripts/dsh-light-theme.mjs';

const CLIENT_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh', 'src', 'client');
const SCRIPTS = join(REPO_ROOT, 'packages', 'verify', 'scripts');

/** T5.5 M3: эталон светлой темы DSH light (app.asar, 2026-12-27) — независимая копия в тесте. */
const LIVE_LIGHT_THEME: Readonly<Record<string, string>> = {
  '--dsw-alias-bg-base': '#ffffff',
  '--dsw-alias-bg-layer-1': '#ffffff',
  '--dsw-alias-bg-layer-2': '#ffffff',
  '--dsw-alias-bg-overlay': '#e9ecf2',
  '--dsw-alias-border-l1': '#0000000a',
  '--dsw-alias-border-l2': '#0000001a',
  '--dsw-alias-brand-primary': '#0f1115',
  '--dsw-alias-label-primary': '#0f1115',
  '--dsw-alias-label-secondary': '#61666b',
  '--dsw-alias-state-error-primary': '#ec1313',
  '--dsw-alias-state-warn-primary': '#f59e0b',
  '--dsw-alias-state-success-primary': '#22c55e',
  '--dsw-alias-state-idle-primary': '#d4d4d4',
};

/** Старая стендовая палитра T4.x/T5.4, которая НЕ должна больше встречаться в стендах. */
const OLD_STAND_PALETTE = ['#2563eb', '#15803d', '#b45309', '#7c3aed', '#1c2430', '#657080', '#f6f7f9', '#eef0f3', '#e5e8ec', '#e2e5e9', '#c9ced6'];

function clientSourceFiles(dir = CLIENT_ROOT): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...clientSourceFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const TEXT_COLOR_RE = /(?:^|[;{\n])\s*color\s*:\s*([^;}\n]+)/g;

interface ColorDecl {
  file: string;
  value: string;
}

/** All `color:` declarations of a raw CSS/JS text (non-text properties do not match: `border-color:` etc.). */
function textColorDecls(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(TEXT_COLOR_RE)) out.push(String(match[1] ?? '').trim());
  return out;
}

/** `true` when the value references a state `-primary`/`-label` token OUTSIDE a `color-mix(...)` recipe. */
function hasDirectStateTextToken(value: string): boolean {
  // Strip balanced color-mix(...) calls (they are the allowed, DSH-style recipe for text colours).
  let stripped = value;
  for (;;) {
    const start = stripped.indexOf('color-mix(');
    if (start === -1) break;
    let depth = 0;
    let end = -1;
    for (let i = start; i < stripped.length; i += 1) {
      if (stripped[i] === '(') depth += 1;
      else if (stripped[i] === ')') {
        depth -= 1;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) break;
    stripped = stripped.slice(0, start) + stripped.slice(end + 1);
  }
  return /--dsw-alias-state-[a-z]+-(?:primary|label)\b/.test(stripped);
}

/** Resolves `const NAME = 'var(--dsw-alias-…)'` aliases of `editor/theme.js`. */
function resolveThemeConsts(text: string): [string, string][] {
  const map: Record<string, string> = {};
  for (const match of text.matchAll(/const\s+([A-Z][A-Z0-9_]*)\s*=\s*'([^']+)'\s*;/g)) {
    const name = match[1];
    const value = match[2];
    if (name !== undefined && value !== undefined) map[name] = value;
  }
  return Object.entries(map);
}

/* -------------------------------------------------------------------------- */
/* M2 — text colour rule                                                       */
/* -------------------------------------------------------------------------- */

describe('T5.5 M2 — static client token rule: no direct state-*-primary/-label as a text colour', () => {
  const files = clientSourceFiles().sort();

  it('scans the real client sources (parts + editor + features)', () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
    expect(files.some((file) => file.endsWith('42-history.js'))).toBe(true);
    expect(files.some((file) => file.endsWith('40-page.js'))).toBe(true);
    expect(files.some((file) => file.endsWith('theme.js'))).toBe(true);
  });

  it('every CSS `color:` value in client parts/theme avoids direct state tokens (border/background/outline are allowed)', () => {
    const violations: ColorDecl[] = [];
    let scanned = 0;
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      const rel = file.slice(CLIENT_ROOT.length + 1);
      if (rel === join('editor', 'theme.js')) {
        // CodeMirror style objects: `color: ERROR` → resolve the const alias first.
        const consts = resolveThemeConsts(text);
        for (const match of text.matchAll(/(?:^|[,{\s])color\s*:\s*([A-Za-z_$][\w$]*)\s*(?:,|\n)/g)) {
          const raw = String(match[1] ?? '');
          const resolved = consts.find(([name]) => name === raw);
          scanned += 1;
          const value = resolved ? resolved[1] : raw;
          if (hasDirectStateTextToken(value)) violations.push({ file: rel, value: `${raw} → ${value}` });
        }
        continue;
      }
      for (const value of textColorDecls(text)) {
        scanned += 1;
        if (hasDirectStateTextToken(value)) violations.push({ file: rel, value });
      }
    }
    expect(scanned, 'color: declarations were actually found').toBeGreaterThan(60);
    expect(
      violations,
      'text `color:` must use label-primary/label-secondary or color-mix(in srgb, var(--dsw-alias-state-X-primary) N%, var(--dsw-alias-label-primary)); direct state tokens are only for borders/backgrounds/outlines',
    ).toEqual([]);
  });

  it('the classic contrast failures are gone: editing pill, «основная» badge, source badges, M-chips, detached chip, CodeMirror tokens', () => {
    const history = readFileSync(join(CLIENT_ROOT, 'parts', '42-history.js'), 'utf8');
    const page = readFileSync(join(CLIENT_ROOT, 'parts', '40-page.js'), 'utf8');
    const theme = readFileSync(join(CLIENT_ROOT, 'editor', 'theme.js'), 'utf8');

    const rule = (css: string, selector: string): string => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
      return match ? String(match[1] ?? '') : '';
    };
    const expectMixedText = (css: string, selector: string): void => {
      const body = rule(css, selector);
      expect(body, `${selector} rule exists`).not.toBe('');
      const color = /(?:^|[;\s])color:\s*([^;]+)/.exec(body)?.[1] ?? '';
      expect(color, `${selector} text colour is a color-mix recipe`).toContain('color-mix(in srgb,');
      expect(color, `${selector} text colour mixes a state accent with label-primary`).toMatch(/--dsw-alias-state-(success|warn|error)-primary/);
      expect(color, `${selector} text colour is anchored to label-primary`).toContain('var(--dsw-alias-label-primary)');
    };

    // Pill «Правка в канве…» (40-page.js: .prs-save-status-editing).
    expectMixedText(page, '.prs-save-status-editing');
    expectMixedText(page, '.prs-save-status-saving');
    expectMixedText(page, '.prs-save-status-unsaved');
    // History badges/chips/statuses.
    expectMixedText(history, '.prs-badge-base');
    expectMixedText(history, '.prs-badge-variant');
    expectMixedText(history, '.prs-source-manual');
    expectMixedText(history, '.prs-source-export');
    expectMixedText(history, '.prs-changed-status-A');
    expectMixedText(history, '.prs-changed-status-M');
    expectMixedText(history, '.prs-changed-status-D');
    expectMixedText(history, '.prs-history-detached-chip');
    // Idle: never a text colour (external/restore badges use label-primary/label-secondary).
    expect(rule(history, '.prs-source-external')).not.toMatch(/(?:^|[;\s])color:\s*var\(--dsw-alias-state-idle-primary/);
    expect(rule(history, '.prs-source-restore')).not.toMatch(/(?:^|[;\s])color:\s*var\(--dsw-alias-state-idle-primary/);
    // Service rows: no faded opacity, readable secondary text + framed badge.
    expect(rule(history, '.prs-history-service-commits')).not.toContain('opacity');
    expect(rule(history, '.prs-commit-service')).toContain('color: var(--dsw-alias-label-secondary)');

    // CodeMirror: the syntax colours that were 1.48:1 (idle), 2.28:1 (success) and 2.15:1 (warn) are mixes now.
    const highlight = theme.slice(theme.indexOf('HighlightStyle.define'));
    expect(highlight).not.toContain('color: IDLE');
    expect(highlight).toContain('tags.attributeName');
    for (const name of ['SUCCESS_TEXT', 'WARN_TEXT', 'ERROR_TEXT']) {
      const def = new RegExp(`const ${name} = '([^']+)'`).exec(theme)?.[1] ?? '';
      expect(def, `${name} text colour`).toContain('color-mix(in srgb,');
      expect(def).toContain('var(--dsw-alias-label-primary)');
    }
    // Search match: was white on #f59e0b (2.15:1) / dark-on-dark for the selected match.
    const searchRule = /'\.cm-searchMatch':\s*\{([^}]*)\}/.exec(theme)?.[1] ?? '';
    expect(searchRule, '.cm-searchMatch rule exists').not.toBe('');
    expect(searchRule).not.toContain('color: BG_BASE');
    expect(searchRule).toContain('color: LABEL');
    expect(searchRule).toMatch(/backgroundColor:\s*'color-mix\(in srgb, var\(--dsw-alias-state-warn-primary\)/);
    const selectedRule = /'\.cm-searchMatch\.cm-searchMatch-selected':\s*\{([^}]*)\}/.exec(theme)?.[1] ?? '';
    expect(selectedRule, 'selected search match is readable (white on brand)').toContain('color: BG_BASE');
  });
});

/* -------------------------------------------------------------------------- */
/* M3 — stand palette = live DSH light theme                                   */
/* -------------------------------------------------------------------------- */

/**
 * Reads one `body{…}` block of the installed DSH `app.asar` in chunks (no 240 MB string in memory).
 * The light theme is split into two adjacent blocks: statics (`body{--dsw-static-amber-100:…}`) and
 * aliases (`body{--dsw-alias-bg-base:var(--dsw-static-neutral-bluish-00)…}`), each closed by
 * `}body[data-ds-dark-theme]{`; both are read and concatenated.
 */
function readAsarBlock(asarPath: string, startMarker: string): string | null {
  const START = startMarker;
  const END = '}body[data-ds-dark-theme]{';
  const CHUNK = 4 * 1024 * 1024;
  const fd = openSync(asarPath, 'r');
  try {
    const size = statSync(asarPath).size;
    let offset = 0;
    let acc = '';
    let started = false;
    while (offset < size) {
      const buffer = Buffer.alloc(Math.min(CHUNK, size - offset));
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      if (read <= 0) break;
      offset += read;
      acc += buffer.subarray(0, read).toString('utf8');
      if (!started) {
        const start = acc.indexOf(START);
        if (start === -1) {
          acc = acc.slice(-(START.length + 16));
          continue;
        }
        acc = acc.slice(start + 'body{'.length);
        started = true;
      }
      const end = acc.indexOf(END);
      if (end !== -1) return acc.slice(0, end);
      if (acc.length > 2 * 1024 * 1024) return null;
    }
    return null;
  } finally {
    closeSync(fd);
  }
}

function readAsarLightThemeBlock(asarPath: string): string | null {
  const statics = readAsarBlock(asarPath, 'body{--dsw-static-amber-100:');
  const aliases = readAsarBlock(asarPath, 'body{--dsw-alias-bg-base:var(--dsw-static-neutral-bluish-00)');
  if (statics === null || aliases === null) return null;
  return statics + ';' + aliases;
}

function resolveThemeTokens(block: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const match of block.matchAll(/--(dsw-[a-z0-9-]+)\s*:\s*([^;{}]+);/g)) {
    const name = match[1];
    const value = match[2]?.trim();
    if (name !== undefined && value !== undefined && !(name in map)) map[name] = value;
  }
  const resolve = (name: string, depth = 0): string | undefined => {
    if (depth > 12) return undefined;
    const raw = map[name];
    if (raw === undefined) return undefined;
    const ref = /^var\((--[a-z0-9-]+)\)$/.exec(raw.trim());
    return ref && ref[1] !== undefined ? resolve(ref[1].slice(2), depth + 1) : raw.trim();
  };
  const out: Record<string, string> = {};
  for (const name of Object.keys(map)) {
    if (!name.startsWith('dsw-alias-')) continue;
    const value = resolve(name);
    if (value === undefined) continue;
    let normalized = value.toLowerCase();
    const short = /^#([0-9a-f]{3})$/.exec(normalized);
    if (short?.[1] !== undefined) normalized = '#' + short[1].split('').map((ch) => ch + ch).join('');
    out[`--${name}`] = normalized;
  }
  return out;
}

describe('T5.5 M3 — stand palette equals the live DSH light theme (app.asar)', () => {
  it('DSH_LIGHT_THEME is exactly the live light theme reference (module → test literal)', () => {
    expect(DSH_LIGHT_THEME_SOURCE.file).toBe('src/styles/design-platform.css');
    expect(Object.keys(DSH_LIGHT_THEME).sort()).toEqual(Object.keys(LIVE_LIGHT_THEME).sort());
    for (const [name, value] of Object.entries(LIVE_LIGHT_THEME)) {
      expect(DSH_LIGHT_THEME[name]?.toLowerCase(), name).toBe(value);
    }
    const css = dshLightThemeCss();
    for (const [name, value] of Object.entries(LIVE_LIGHT_THEME)) expect(css).toContain(`${name}: ${value};`);
  });

  it('matches the installed app.asar light block when the DSH install is present (skipped otherwise)', () => {
    const candidates = [
      process.env['DSH_ASAR_PATH'],
      join(process.env['LOCALAPPDATA'] ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'app.asar'),
    ].filter((path): path is string => typeof path === 'string' && path !== '');
    const asar = candidates.find((path) => existsSync(path));
    if (asar === undefined) return;
    const block = readAsarLightThemeBlock(asar);
    expect(block, 'light theme block found in app.asar').not.toBeNull();
    const live = resolveThemeTokens(block ?? '');
    for (const [name, value] of Object.entries(LIVE_LIGHT_THEME)) {
      expect(live[name], `${name} in app.asar light theme`).toBe(value);
      expect(DSH_LIGHT_THEME[name]?.toLowerCase(), `${name} stand token`).toBe(live[name]);
    }
  });

  it('editor-shots.mjs, editor-page.helpers.ts and history-shots.* use the shared live theme, not the old stand palette', () => {
    const editorShots = readFileSync(join(SCRIPTS, 'editor-shots.mjs'), 'utf8');
    const pageHelpers = readFileSync(join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'editor-page.helpers.ts'), 'utf8');
    const historyRunner = readFileSync(join(SCRIPTS, 'history-shots.runner.test.mjs'), 'utf8');
    const historyShots = readFileSync(join(SCRIPTS, 'history-shots.mjs'), 'utf8');
    const canvasUx = readFileSync(join(REPO_ROOT, 'packages', 'verify', 'src', 'editor', 'canvas-ux-browser.test.ts'), 'utf8');

    expect(editorShots, 'editor-shots imports the shared live theme').toContain("from './dsh-light-theme.mjs'");
    expect(editorShots).toContain('dshLightThemeCss');
    expect(pageHelpers, 'PAGE_STAND_HTML/PAGE_TOKENS use the shared live theme').toContain("from '../../scripts/dsh-light-theme.mjs'");
    expect(pageHelpers).toContain('dshLightThemeCss');
    expect(historyRunner, 'history-shots runner opens the shared full-page stand (PAGE_STAND_HTML via openHistoryStand)').toContain('openHistoryStand');
    expect(historyRunner).toContain('startHistoryStandServer');
    expect(historyShots.length).toBeGreaterThan(100);
    // T7.4 m9: the Shadow DOM canvas stand draws its frames from the token variables, so it carries the live theme too.
    expect(canvasUx, 'canvas-ux-browser uses the shared live theme tokens').toContain("from '../../scripts/dsh-light-theme.mjs'");
    expect(canvasUx).toContain('dshLightThemeCss');

    for (const [name, text] of [
      ['editor-shots.mjs', editorShots],
      ['editor-page.helpers.ts', pageHelpers],
      ['history-shots.runner.test.mjs', historyRunner],
    ] as const) {
      for (const old of OLD_STAND_PALETTE) expect(text.toLowerCase(), `${name} must not hardcode the old stand colour ${old}`).not.toContain(old);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* T7.4 m9 — overlay state frames: DSH tokens with ≥ 3:1 contrast on white     */
/* -------------------------------------------------------------------------- */

describe('T7.4 m9 — Shadow DOM overlay frames are token-based and keep ≥ 3:1 contrast on white', () => {
  const shadow = readFileSync(join(CLIENT_ROOT, 'parts', '30-shadow-canvas.js'), 'utf8');
  const start = shadow.indexOf('const PRS_OVERLAY_CSS');
  const end = shadow.indexOf('].join', start);
  const css = shadow.slice(start, end);
  const ruleBody = (selector: string): string => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? '';
  };
  const outlineOf = (selector: string): string => /(?:^|[;\s])outline:\s*([^;]+)/.exec(ruleBody(selector))?.[1]?.trim() ?? '';
  const hexToRgb = (hex: string): [number, number, number] =>
    [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];
  const luminance = (rgb: readonly number[]): number => {
    const ch = rgb.map((v) => v / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
  };
  const contrast = (a: readonly number[], b: readonly number[]): number => {
    const la = luminance(a);
    const lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const tokenHex = (name: string): string => {
    const value = LIVE_LIGHT_THEME[name];
    if (value === undefined || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error(`token ${name} is not a 6-digit hex in the live theme`);
    return value;
  };
  /**
   * Resolves the exact frame recipe on the live light tokens:
   * `color-mix(in srgb, var(--dsw-alias-state-X-primary) N%, var(--dsw-alias-brand-primary))`.
   */
  const mixOnLiveTokens = (outline: string): { recipe: RegExpExecArray; rgb: [number, number, number] } => {
    const recipe = /^color-mix\(in srgb, var\((--dsw-alias-state-[a-z]+-primary)\) (\d+)%, var\((--dsw-alias-brand-primary)\)\)$/.exec(outline);
    if (recipe === null) throw new Error(`unexpected frame colour recipe: ${outline}`);
    const accent = hexToRgb(tokenHex(recipe[1]!));
    const brand = hexToRgb(tokenHex(recipe[3]!));
    const share = Number(recipe[2]) / 100;
    const rgb = accent.map((v, i) => Math.round(v * share + brand[i]! * (1 - share))) as [number, number, number];
    return { recipe, rgb };
  };
  /** The slide canvas is the light default theme (`--prs-color-bg` = #ffffff = live `--dsw-alias-bg-base`). */
  const white = hexToRgb(tokenHex('--dsw-alias-bg-base'));

  it('selection = brand token; focus/editing = success mix; highlight = warn mix — no hex on any state frame', () => {
    expect(outlineOf('[data-id].prs-selected')).toBe('calc(4px * var(--prs-inv-scale, 1)) solid var(--dsw-alias-brand-primary)');
    for (const [selector, accent] of [
      ['[data-id].prs-focused', 'success'],
      ['[data-id].prs-highlighted', 'warn'],
      ['.prs-slide.prs-editing [data-id].prs-editing', 'success'],
    ] as const) {
      expect(outlineOf(selector), selector).toContain(`var(--dsw-alias-state-${accent}-primary)`);
      expect(outlineOf(selector), selector).toContain('color-mix(in srgb,');
      expect(outlineOf(selector), selector).toContain('var(--dsw-alias-brand-primary)');
      expect(outlineOf(selector), selector).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    }
    expect(shadow, 'the old hardcoded hex frames are gone').not.toContain('#16a34a');
  });

  it('contrast on white: selection 18.9:1, focus/editing mix 4.14:1, highlight mix 3.92:1 — all ≥ 3:1 on the real DSH light tokens', () => {
    // Selection: the pure brand token (#0f1115).
    expect(outlineOf('[data-id].prs-selected')).toContain('var(--dsw-alias-brand-primary)');
    const brand = hexToRgb(tokenHex('--dsw-alias-brand-primary'));
    expect(contrast(brand, white)).toBeGreaterThanOrEqual(3);
    expect(contrast(brand, white)).toBeCloseTo(18.9, 1);

    // Focus + editing: the same success-token colour mix (solid 4px vs dashed 3px);
    // the raw #22c55e alone would fail 3:1.
    const focused = outlineOf('[data-id].prs-focused');
    const editing = outlineOf('.prs-slide.prs-editing [data-id].prs-editing');
    const colorRecipe = (outline: string): string => /(color-mix\(.*\))$/.exec(outline)?.[1] ?? outline;
    expect(colorRecipe(editing)).toBe(colorRecipe(focused));
    expect(editing).toContain('dashed');
    expect(focused).toContain('solid');
    const success = mixOnLiveTokens(colorRecipe(focused));
    expect(success.recipe[2]).toBe('70');
    expect(success.rgb).toEqual([28, 143, 72]);
    expect(contrast(success.rgb, white)).toBeGreaterThanOrEqual(3);
    expect(contrast(success.rgb, white)).toBeCloseTo(4.14, 1);
    expect(contrast(hexToRgb(tokenHex('--dsw-alias-state-success-primary')), white)).toBeLessThan(3);

    // Highlight: the warn-token mix; raw #f59e0b alone would fail 3:1.
    const warn = mixOnLiveTokens(colorRecipe(outlineOf('[data-id].prs-highlighted')));
    expect(warn.rgb).toEqual([176, 116, 14]);
    expect(contrast(warn.rgb, white)).toBeGreaterThanOrEqual(3);
    expect(contrast(warn.rgb, white)).toBeCloseTo(3.92, 1);
    expect(contrast(hexToRgb(tokenHex('--dsw-alias-state-warn-primary')), white)).toBeLessThan(3);
  });
});
