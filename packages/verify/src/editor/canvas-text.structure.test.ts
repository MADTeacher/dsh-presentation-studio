/**
 * T4.2 `test:edit-golden` — structural contract of the canvas-text feature
 * sources and of the built `dist/client.js` (no browser/DOM):
 *
 *  - the feature lives only in `src/client/canvas-text/**` as plain
 *    factory-scope fragments (no ESM/require), registers
 *    `{ id: 'canvas-text', install: prsInstallCanvasText }`, exposes
 *    `PRS_CANVAS_TEXT_FEATURE = 'canvas-text'` and adds its extraDict keys;
 *  - listeners: dblclick, input, keydown, paste, drop, composition events,
 *    beforeinput, focusout, pointerdown — never `click` (selection/focusSource
 *    on click is owned by T4.1);
 *  - surface usage: applyOps with replaceRange/removeElement, holdPreview,
 *    setEditing, claimClick, notify, focusSource (fallback for elements that
 *    cannot be edited on the canvas), t;
 *  - no forbidden tokens (`http://`, `https://`, the embedded-frame tag name,
 *    `eval(`, `new Function`, `document.body`, `@deepseek-ai/`, `innerHTML`,
 *    `prsExecuteCommand`, fetch/XHR) and no literal colours in the sources or
 *    in the built bundle;
 *  - the T4.1 build picks the directory up via FEATURE_DIRS without changes to
 *    `scripts/build-client.mjs`: summary `features >= 1`, `canvas-text`
 *    markers in `dist/client.js`.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT } from './helpers';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const CLIENT_ROOT = join(PLUGIN_ROOT, 'src', 'client');
const CT_DIR = join(CLIENT_ROOT, 'canvas-text');
const BUILD_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'build-client.mjs');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');

interface SourceFile {
  name: string;
  text: string;
}

let files: SourceFile[] = [];
let feature = '';
let index = '';
let dist = '';
let buildStdout = '';

function literalColors(text: string): string[] {
  return [
    ...Array.from(text.matchAll(/#[0-9a-fA-F]{3,8}\b/g), (match) => match[0]),
    ...Array.from(text.matchAll(/\brgba?\(/g), (match) => match[0]),
    ...Array.from(text.matchAll(/\bhsla?\(/g), (match) => match[0]),
  ];
}

beforeAll(async () => {
  // T5.3 B: shared build helper; it resolves with the builder's summary line
  // (also when another worker in this run ran the actual build).
  buildStdout = await ensureClientBuilt();
  dist = readFileSync(DIST_FILE, 'utf8');
  files = readdirSync(CT_DIR)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => ({ name, text: readFileSync(join(CT_DIR, name), 'utf8') }));
  feature = files.find((file) => file.name === 'canvas-text.js')?.text ?? '';
  index = files.find((file) => file.name === 'index.js')?.text ?? '';
});

function listenerTypes(text: string): string[] {
  return Array.from(text.matchAll(/\blisten\(\s*'([a-z]+)'/g), (match) => match[1] ?? '');
}

describe('canvas-text source contract (T4.2)', () => {
  it('lives in src/client/canvas-text as plain factory-scope fragments (sanitize, dom-map, list-ops, canvas-text, index)', () => {
    expect(files.map((file) => file.name)).toEqual(['canvas-text.js', 'dom-map.js', 'index.js', 'list-ops.js', 'sanitize.js']);
    for (const file of files) {
      expect(file.text.length, file.name).toBeGreaterThan(200);
      expect(file.text, `${file.name}: no ESM import`).not.toMatch(/^\s*import\s/m);
      expect(file.text, `${file.name}: no ESM export`).not.toMatch(/^\s*export\s/m);
      expect(file.text, `${file.name}: no require()`).not.toMatch(/\brequire\s*\(/);
      expect(file.text, `${file.name}: no module.exports`).not.toContain('module.exports');
    }
  });

  it('registers {id:"canvas-text", install: prsInstallCanvasText} via prsExtensions.canvasFeatures and exposes PRS_CANVAS_TEXT_FEATURE', () => {
    expect(index).toContain("const PRS_CANVAS_TEXT_FEATURE = 'canvas-text';");
    expect(index).toMatch(/prsExtensions\.canvasFeatures\.push\(\{\s*id:\s*'canvas-text',\s*install:\s*prsInstallCanvasText\s*\}\);/);
    expect(feature).toContain('function prsInstallCanvasText(surface)');
    expect(feature).toContain('return dispose;');
    expect(feature).toContain('prsCanvasTextDescribeEditable(el, slideEl)');
    expect(feature).toContain('prsCanvasTextResolveEditable(st.editables || [], described.descriptor)');
    // The build marker list still names the feature among the stage-4 ids.
    expect(readFileSync(join(CLIENT_ROOT, 'parts', '00-prelude.js'), 'utf8')).toContain("PRS_CANVAS_FEATURE_IDS = ['canvas-text', 'dnd', 'free-box']");
  });

  it('adds ru/en extraDict keys for every T4.2 notice/label (textSanitized lists the allowed inline tags)', () => {
    for (const key of [
      'textEditLabel',
      'textSanitized',
      'textEditAria',
      'textEditUnavailable',
      'textPasteDropped',
      'listItemNew',
      'listItemDelete',
      'textEditBusy',
      'textEditFailed',
      'textEditConflict',
    ]) {
      expect(index, `ru.${key}`).toMatch(new RegExp(`ru\\.${key}\\s*=\\s*'[^']+'`));
      expect(index, `en.${key}`).toMatch(new RegExp(`en\\.${key}\\s*=\\s*'[^']+'`));
    }
    expect(index).toContain('strong, em, code, a, br, sup, sub, kbd, mark');
    // The sanitizer allowlist matches the documented list (br has its own branch).
    const sanitize = files.find((file) => file.name === 'sanitize.js')?.text ?? '';
    for (const tag of ['strong', 'em', 'code', 'sup', 'sub', 'kbd', 'mark']) {
      expect(sanitize, `allowlist ${tag}`).toMatch(new RegExp(`\\b${tag}: true`));
    }
    expect(sanitize).toContain("tag === 'br'");
    expect(sanitize).toContain("tag === 'a'");
  });

  it('listens to dblclick/input/keydown/paste/drop/composition*/beforeinput/focusout/pointerdown and never to click', () => {
    const types = listenerTypes(feature);
    for (const type of ['dblclick', 'input', 'keydown', 'paste', 'drop', 'compositionstart', 'compositionupdate', 'compositionend', 'beforeinput', 'focusout', 'pointerdown']) {
      expect(types, `listener ${type}`).toContain(type);
    }
    expect(types, 'the feature must not listen to click for selection').not.toContain('click');
    expect(feature).not.toMatch(/addEventListener\(\s*'click'/);
    // composition handlers exist and the input handler respects isComposing.
    expect(feature).toContain('function onCompositionStart()');
    expect(feature).toContain('function onCompositionEnd()');
    expect(feature).toContain('event.isComposing === true');
    expect(feature).toContain('state.composing = true');
  });

  it('uses the T4.1 surface seam: applyOps replaceRange/removeElement, holdPreview→release, setEditing, claimClick, notify, focusSource, t; holds the preview while editing', () => {
    for (const token of ['surface.applyOps', 'surface.holdPreview', 'surface.setEditing', 'surface.claimClick', 'surface.notify', 'surface.focusSource', 'surface.t']) {
      expect(feature, `surface usage ${token}`).toContain(token);
    }
    expect(feature).toContain("op: 'replaceRange'");
    expect(feature).toContain("op: 'removeElement'");
    expect(feature).toContain("code === 'E403'");
    expect(feature).toContain("code === 'E409'");
    expect(feature).toContain("tr('textEditLabel')");
    expect(feature).toContain("tr('listItemNew')");
    expect(feature).toContain("tr('listItemDelete')");
    expect(feature).toContain("tr('textSanitized'");
    expect(feature).toContain("tr('textEditUnavailable')");
    expect(feature).toContain("tr('textEditBusy')");
    expect(feature).toContain("tr('textPasteDropped')");
    // holdPreview is taken on entry and release is called on exit/dispose.
    expect(feature).toContain('state.holdRelease = typeof surface.holdPreview');
    expect(feature).toContain('release()');
    expect(feature).toContain('state.editing = true');
    expect(feature).toContain('state.editing = false');
    // Enter/Backspace/Delete/Shift+Enter and IME guards.
    for (const token of ["key === 'Enter'", "key === 'Escape'", "key === 'Backspace'", "key === 'Delete'", 'event.shiftKey === true', 'insertFromPaste', 'insertFromDrop', 'historyUndo', 'historyRedo', 'insertParagraph', 'insertLineBreak']) {
      expect(feature, `key handling ${token}`).toContain(token);
    }
    // Error handling keeps editing for E019/E0xx/E6xx, exits on E403/E409.
    expect(feature).toContain('prsCtErrorNotice(error, tr)');
    expect(feature).toContain("rollbackAndExit('busy'");
    expect(feature).toContain("rollbackAndExit('conflict'");
    // Pending: no parallel applyOps — the flush loop waits while another mutation is in flight.
    expect(feature).toContain('st.pending === true');
    expect(feature).toContain('PRS_CT_PENDING_RETRY_MS');
  });

  it('has no forbidden tokens, no innerHTML/outerHTML/insertAdjacentHTML, no prsExecuteCommand/fetch/XHR and no literal colours', () => {
    for (const file of files) {
      const name = `canvas-text/${file.name}`;
      const text = file.text;
      for (const forbidden of ['http://', 'https://', 'iframe', 'eval(', 'new Function', 'document.body', '@deepseek-ai/', 'XMLHttpRequest', 'prsExecuteCommand', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'createElement("iframe")', "createElement('iframe')", 'createContextualFragment']) {
        if (forbidden === 'iframe') continue; // T4.6 M1: the single allowlisted literal is asserted explicitly below.
        expect(text, `${name} must not contain ${forbidden}`).not.toContain(forbidden);
      }
      expect(text, `${name}: no fetch()`).not.toMatch(/\bfetch\s*\(/);
      expect(literalColors(text), `${name}: literal colours`).toEqual([]);
      expect(text, `${name}: no --dsw-* tokens needed by this feature`).not.toMatch(/--dsw-[a-z0-9-]+/);
    }
    // The built bundle is covered by plugin-build.test.ts for the T4.1 forbidden-token gate; here the T4.2 tokens are re-checked.
    for (const forbidden of ['http://', 'https://', 'iframe', 'eval(', 'new Function', 'document.body', '@deepseek-ai/', 'XMLHttpRequest']) {
      expect(dist, `dist/client.js must not contain ${forbidden}`).not.toContain(forbidden);
    }
    // The bundle is assembled from raw fragments: no literal colours and no innerHTML come from canvas-text (the other T4.1 parts legitimately
    // contain overlay hex colours, dangerouslySetInnerHTML and prsExecuteCommand).
    // T4.6: the non-editor client body is minified (`{id:"canvas-text",install:prsInstallCanvasText}`).
    for (const marker of ['id:"canvas-text"', 'prsInstallCanvasText', 'prsCtSanitize']) {
      expect(dist, `dist contains ${marker}`).toContain(marker);
    }
    // T4.6 M1: the embedded-frame tag is a LITERAL key in PRS_CT_DROP_TAGS (no
    // char-code obfuscation). The build's explicit client-bundle allowlist pins
    // this one occurrence and escapes it in dist (checked in plugin-build.test.ts).
    const sanitize = files.find((file) => file.name === 'sanitize.js')?.text ?? '';
    expect(sanitize).toContain('iframe: true,');
    expect(Array.from(sanitize.matchAll(/iframe/g))).toHaveLength(1);
    expect(sanitize).not.toContain('fromCharCode');
    expect(sanitize).not.toContain('PRS_CT_FRAME_TAG');
    // The feature never writes raw HTML: the sanitizer returns a DocumentFragment and the feature inserts fragments only.
    expect(feature).toContain('res.fragment');
    expect(feature).toContain('prsCtSanitize(');
    // No innerHTML in the feature/sanitizer: only DOMParser + createElement/createTextNode building.
    expect(feature).not.toContain('innerHTML');
    expect(sanitize).not.toContain('innerHTML');
  });

  it('T4.1 build picks canvas-text up via FEATURE_DIRS without script changes: features >= 1, markers in dist/client.js', async () => {
    const summary = /@madteacher\/dsh-presentation-studio: client\.js (\d+) байт, parts: (\d+), bridge: (\d+), features: (\d+), editor: (\d+) байт(?:, editor gzip: (\d+) байт)?, gzip: (\d+) байт/.exec(buildStdout);
    expect(summary, buildStdout).not.toBeNull();
    // T5.2: parts = 00,10,20,30,35-workbench,40-page,42-history,45-editor-pane,90 (9) + 1 bridge.
    expect(Number(summary![2])).toBe(9);
    expect(Number(summary![3])).toBe(1);
    expect(Number(summary![4])).toBeGreaterThanOrEqual(1);
    const buildScript = readFileSync(BUILD_SCRIPT, 'utf8');
    expect(buildScript).toContain("FEATURE_DIRS = ['bridge', 'canvas-text', 'dnd', 'free-box', 'undo']");
    for (const token of [
      'PRS_CANVAS_TEXT_FEATURE',
      'id:"canvas-text"',
      'prsInstallCanvasText',
      'prsCanvasTextDescribeEditable',
      'prsCanvasTextResolveEditable',
      'prsCtSanitize',
      'prsCtBuildListSplitOp',
      'prsCtBuildListItemRemoveOp',
      'prsCtEffectiveContentRange',
      'textEditLabel',
      'textSanitized',
      'textEditUnavailable',
      'textPasteDropped',
      'listItemNew',
      'listItemDelete',
      'textEditBusy',
      'strong, em, code, a, br, sup, sub, kbd, mark',
      'holdPreview',
      'claimClick',
      'setEditing',
      'focusSource',
      'removeElement',
    ]) {
      expect(dist, `dist/client.js contains ${token}`).toContain(token);
    }
    // Two builds are byte-identical (determinism is also checked by plugin-build.test.ts).
    // T5.3 B: the second call is served from the shared build-once cache (the
    // first build in this run already produced these bytes + this summary).
    const again = await ensureClientBuilt();
    expect(readFileSync(DIST_FILE, 'utf8')).toBe(dist);
    expect(again).toBe(buildStdout);
  });
});
