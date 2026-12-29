import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPORT_ROOT_CSS,
  PresentationError,
  PRINT_CSS,
  buildManifest,
  buildThemeCss,
  checkExport,
  collectFontFaces,
  countPdfPages,
  exportDeck,
  exportKatexCss,
  findCssUrls,
  findExternalUrls,
  findHtmlRefs,
  formatViolations,
  normalizeTokensCss,
  preparePdfHtml,
  type Issue,
  type LintInput,
  type RenderEngine,
} from '@prs/core';
import { buildRuntimeAssets, runtimeCss } from '@prs/runtime';
import {
  DECK_TITLE,
  DECK_TOKENS,
  DECK_SLUG,
  DOT_SVG,
  PIC_SVG,
  assertNoCompileErrors,
  compileInline,
  readText,
  validateInline,
  writeInlineDeck,
  type InlineDeckOptions,
} from './fixture';

// T1.6b п.8: exportDeck compiles the whole inline deck and assembles the export folder;
// an explicit timeout keeps the suite stable under the full parallel verify run.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const temps: string[] = [];
function deckFixture(options: InlineDeckOptions = {}) {
  const temp = writeInlineDeck(options);
  temps.push(temp.base);
  return temp;
}
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function sha(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

const FONT_NAMES = [
  'KaTeX_AMS-Regular.woff2',
  'KaTeX_Caligraphic-Bold.woff2',
  'KaTeX_Caligraphic-Regular.woff2',
  'KaTeX_Fraktur-Bold.woff2',
  'KaTeX_Fraktur-Regular.woff2',
  'KaTeX_Main-Bold.woff2',
  'KaTeX_Main-BoldItalic.woff2',
  'KaTeX_Main-Italic.woff2',
  'KaTeX_Main-Regular.woff2',
  'KaTeX_Math-BoldItalic.woff2',
  'KaTeX_Math-Italic.woff2',
  'KaTeX_SansSerif-Bold.woff2',
  'KaTeX_SansSerif-Italic.woff2',
  'KaTeX_SansSerif-Regular.woff2',
  'KaTeX_Script-Regular.woff2',
  'KaTeX_Size1-Regular.woff2',
  'KaTeX_Size2-Regular.woff2',
  'KaTeX_Size3-Regular.woff2',
  'KaTeX_Size4-Regular.woff2',
  'KaTeX_Typewriter-Regular.woff2',
  'inter-cyrillic-ext-wght-normal.woff2',
  'inter-cyrillic-wght-normal.woff2',
  'inter-latin-ext-wght-normal.woff2',
  'inter-latin-wght-normal.woff2',
  'jetbrains-mono-cyrillic-400-normal.woff2',
  'jetbrains-mono-cyrillic-700-normal.woff2',
  'jetbrains-mono-latin-400-normal.woff2',
  'jetbrains-mono-latin-700-normal.woff2',
].sort();

describe('exportDeck: HTML folder and document', () => {
  it('собирает export/<slug>/: HTML, 4 reveal, theme, runtime, 28 шрифтов, 2 картинки, deck.json', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const manifest = { id: DECK_SLUG, title: DECK_TITLE, slides: 3, generator: '@prs/core 0.0.0' };
    const result = await exportDeck(deck, compiled, { targets: ['html'], manifest });

    expect(result.dir).toBe(join(temp.root, 'export', DECK_SLUG));
    expect(result.htmlPath).toBe(join(result.dir, `${DECK_SLUG}.html`));
    expect(result.pdfPath).toBeUndefined();
    expect(result.pages).toBeUndefined();
    expect(result.compileErrors).toBe(0);
    expect(result.lint).toEqual({ errors: 0, warnings: 0 });
    expect(result.checks?.ok).toBe(true);
    expect(result.checks?.violations).toEqual([]);

    const targets = result.assets.map((asset) => asset.target);
    expect(targets).toEqual([...targets].sort());
    expect(targets.filter((target) => target.startsWith('assets/reveal/'))).toEqual([
      'assets/reveal/plugin/notes.js',
      'assets/reveal/reset.css',
      'assets/reveal/reveal.css',
      'assets/reveal/reveal.js',
    ]);
    expect(targets.filter((target) => target.startsWith('assets/fonts/'))).toHaveLength(28);
    expect(targets.filter((target) => target.startsWith('assets/img/'))).toEqual([
      'assets/img/nested/dot.svg',
      'assets/img/pic.svg',
    ]);
    expect(targets).not.toContain('assets/img/unused.svg');
    expect(targets).toContain('assets/theme.css');
    expect(targets).toContain('assets/runtime.js');
    expect(targets).toContain('deck.json');
    expect(targets).not.toContain(`${DECK_SLUG}.pdf`);
    expect(JSON.parse(readText(join(result.dir, 'deck.json')))).toEqual(manifest);

    // The document: doctype, charset, title, three relative stylesheets in order.
    const html = readText(result.htmlPath!);
    expect(html.startsWith('<!doctype html>\n<html lang="ru">\n<head>')).toBe(true);
    expect(html).toContain('<meta charset="utf-8">');
    expect(html).toContain(`<title>${DECK_TITLE}</title>`);
    const linkIndexes = [
      html.indexOf('<link rel="stylesheet" href="assets/reveal/reset.css">'),
      html.indexOf('<link rel="stylesheet" href="assets/reveal/reveal.css">'),
      html.indexOf('<link rel="stylesheet" href="assets/theme.css">'),
    ];
    expect(linkIndexes.every((index) => index > 0)).toBe(true);
    expect(linkIndexes).toEqual([...linkIndexes].sort((a, b) => a - b));

    // Reveal container with the ADR-06 class, N sections from renderRevealSection.
    expect(html).toContain('<div class="reveal prs-slide">\n<div class="slides">');
    expect(html.match(/<section\b/g) ?? []).toHaveLength(3);
    expect(html).toContain('<section class="prs-slide" data-id="intro" data-layout="title" data-transition="none">');
    expect(html).toContain('<section class="prs-slide" data-id="steps" data-layout="steps" data-transition="fade">');
    expect(html).toContain('<section class="prs-slide" data-id="media" data-layout="free" data-transition="zoom">');
    expect(html).toContain('<section class="prs-slide" data-id="intro" data-layout="title" data-transition="none">');

    // T1.9 п.2: steps from the catalog are top-level `div`-steps (ADR-06/SPEC §5):
    // three steps → fragments with indices 0, 1, 2 on the steps themselves.
    expect(html).toContain('<div class="fragment" data-fragment-index="0" data-slot="steps" data-id="step-1" data-fragment="1">');
    expect(html).toContain('<div class="fragment" data-fragment-index="1" data-slot="steps" data-id="step-2" data-fragment="2">');
    expect(html).toContain('<div class="fragment" data-fragment-index="2" data-slot="steps" data-id="step-3" data-fragment="3">');
    expect(html.match(/data-fragment-index="/g) ?? []).toHaveLength(3);
    expect(html).not.toContain('class="fragment" data-fragment-index="3"');
    expect(html).not.toContain('<li data-id="step-1">');
    expect(html).toContain('<aside class="notes">\nЗаметка **второго** слайда\n</aside>');
    expect(html).toContain('Заметка третьего слайда');

    // KaTeX markup from compile time; images rewritten to assets/img/.
    expect(html).toContain('<span class="katex">');
    expect(html).toContain('src="assets/img/pic.svg"');
    expect(html).toContain('src="assets/img/nested/dot.svg"');
    expect(html).not.toContain('../assets/');
    expect(html).not.toContain('src="assets/pic.svg"');

    // Scripts after the slides in the fixed order: reveal.js → notes.js → runtime.js.
    const scriptIndexes = [
      html.indexOf('<script src="assets/reveal/reveal.js"></script>'),
      html.indexOf('<script src="assets/reveal/plugin/notes.js"></script>'),
      html.indexOf('<script src="assets/runtime.js"></script>'),
    ];
    expect(scriptIndexes.every((index) => index > html.indexOf('</div>\n</div>'))).toBe(true);
    expect(scriptIndexes).toEqual([...scriptIndexes].sort((a, b) => a - b));
    expect(html.indexOf('</body>\n</html>\n')).toBe(html.lastIndexOf('</body>'));

    // All src/href are relative and exist; no http(s) outside comments.
    const refs = findHtmlRefs(html).map((ref) => ref.value);
    expect(refs).toEqual([
      'assets/reveal/reset.css',
      'assets/reveal/reveal.css',
      'assets/theme.css',
      'assets/img/pic.svg',
      'assets/img/nested/dot.svg',
      'assets/reveal/reveal.js',
      'assets/reveal/plugin/notes.js',
      'assets/runtime.js',
    ]);
    expect(refs.every((ref) => !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !ref.startsWith('/') && !ref.startsWith('//'))).toBe(true);
    expect(findExternalUrls(html, 'html')).toEqual([]);

    // Post-build checks see the generated files and skip the byte-for-byte vendor copies.
    const check = checkExport(result.dir);
    expect(check.ok).toBe(true);
    expect(check.checked).toEqual(['assets/runtime.js', 'assets/theme.css', `${DECK_SLUG}.html`]);
    expect(check.skipped).toEqual([
      'assets/reveal/plugin/notes.js',
      'assets/reveal/reset.css',
      'assets/reveal/reveal.css',
      'assets/reveal/reveal.js',
    ]);
  });
});

describe('exportDeck: assets/theme.css', () => {
  it('порядок слоёв: шрифты → KaTeX → default → base → layouts → tokens.css деки → root → runtime bridge последним', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    const theme = readText(join(result.dir, 'assets/theme.css'));

    const layerMarkers = [
      '/* Layer 1: fonts',
      '/* Layer 2: KaTeX CSS',
      '/* Layer 3: default.tokens.css',
      '/* Layer 4: base.css',
      '/* Layer 5: layouts.css',
      '/* Layer 6: theme/tokens.css of the deck',
      '/* Layer 7: export root reset',
      '/* Layer 8 (last): runtime.css bridge',
    ];
    const positions = layerMarkers.map((marker) => theme.indexOf(marker));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));

    const layer = (index: number): string => theme.slice(positions[index], positions[index + 1] ?? theme.length);
    // Layer 1: generated faces; layer 2: KaTeX CSS; layer 3: default tokens; layer 4: base; layer 5: layouts.
    expect(layer(0)).toContain('font-family:"Inter"');
    expect(layer(0)).toContain('src:url("fonts/inter-latin-wght-normal.woff2") format("woff2")');
    expect(layer(1)).toContain('.katex');
    expect(layer(1)).not.toContain('format("woff")');
    expect(layer(2)).toContain('--prs-color-accent: #2563eb;');
    expect(layer(2)).toContain('--prs-font-text: "Inter", "Segoe UI", system-ui, sans-serif;');
    expect(layer(3)).toContain('padding: var(--prs-space-slide);');
    expect(layer(3)).toContain('position: relative;');
    expect(layer(4)).toContain('.prs-slide[data-layout="title"] > [data-slot="title"]');
    // Layer 6: the deck's tokens come after layouts and override the default accent.
    expect(layer(5)).toContain('--prs-color-accent: #7c3aed;');
    expect(layer(5)).toContain('--prs-size-h2: 54px;');
    expect(DECK_TOKENS).toContain('--prs-color-accent: #7c3aed;');
    expect(layer(6)).toContain(EXPORT_ROOT_CSS.trim());

    // Last layer: exactly the runtime CSS bridge (byte-for-byte suffix).
    expect(theme.trimEnd().endsWith(runtimeCss().trimEnd())).toBe(true);
    expect(theme.lastIndexOf('.reveal .slides > section')).toBeGreaterThan(positions[7]!);
    expect(theme.indexOf('.reveal .controls')).toBeGreaterThan(positions[7]!);
    // The bridge is last: the deck override and the root reset come before it.
    expect(theme.indexOf('--prs-color-accent: #7c3aed;')).toBeLessThan(positions[7]!);
    expect(findExternalUrls(theme, 'css')).toEqual([]);
  });

  it('нормализует :root из tokens.css в .prs-slide и в theme.css, и в PDF-стиле', () => {
    expect(normalizeTokensCss(':root {\n  --prs-color-accent: #ff0000;\n}\n')).toBe(
      '.prs-slide {\n  --prs-color-accent: #ff0000;\n}\n',
    );
    expect(normalizeTokensCss(':root { --prs-color-accent: #ff0000; }')).not.toContain(':root');
    expect(normalizeTokensCss('.prs-slide { --prs-color-accent: #111111; }')).toBe(
      '.prs-slide { --prs-color-accent: #111111; }',
    );
    // T1.9 (c): the single normalizer (`normalizeTokensCss`, theme.ts) handles `:root`
    // right after a comment with no whitespace; export/html.ts no longer has its own.
    expect(normalizeTokensCss('/* c */:root { --prs-color-accent: #ff0000; }')).toBe(
      '/* c */.prs-slide { --prs-color-accent: #ff0000; }',
    );
    expect(normalizeTokensCss('/* :root { --x: 1; } */ :root { --prs-color-accent: #ff0000; }')).toBe(
      '/* :root { --x: 1; } */ .prs-slide { --prs-color-accent: #ff0000; }',
    );

    // T1.9 (d): only the export theme widens the token selector to
    // `:root, .reveal, .prs-slide`; the deck layer comes after the defaults and wins.
    const composed = buildThemeCss({
      fontsCss: '/* test fonts */',
      runtimeCss: '/* test bridge */',
      deckTokensCss: ':root { --prs-color-accent: #ff0000; }',
    });
    expect(composed).toContain(':root, .reveal, .prs-slide { --prs-color-accent: #ff0000; }');
    expect(composed.indexOf(':root, .reveal, .prs-slide { --prs-color-accent: #ff0000; }')).toBeGreaterThan(composed.indexOf('/* Layer 5'));
    // Default tokens are on :root/.reveal/.prs-slide too (Layer 3), so `html`/`body` see --prs-color-bg.
    const layer3 = composed.slice(composed.indexOf('/* Layer 3: default.tokens.css'), composed.indexOf('/* Layer 4'));
    expect(layer3).toContain(':root, .reveal, .prs-slide {');
    expect(layer3).toContain('--prs-color-bg: #ffffff;');
    expect(layer3).not.toContain('\n.prs-slide {');
    // Page background against reveal.css `.reveal-viewport { background-color: #fff }` (0,1,0):
    // specificity (0,1,1), in the export layer of theme.css (not runtime.css).
    expect(EXPORT_ROOT_CSS).toContain('html,\nbody.reveal-viewport {\n  background: var(--prs-color-bg);\n}');
    expect(composed).toContain('html,\nbody.reveal-viewport {\n  background: var(--prs-color-bg);\n}');
    expect(composed.indexOf('html,\nbody.reveal-viewport {')).toBeGreaterThan(composed.indexOf('/* Layer 6'));
    expect(composed.trimEnd().endsWith('/* test bridge */')).toBe(true);

    const pdf = preparePdfHtml(
      '<!doctype html><html><head><style id="prs-slide-style">.x{left:1px}</style></head><body><div class="prs-slide"></div></body></html>',
      { deckTokensCss: ':root { --prs-color-accent: #ff0000; }' },
    );
    expect(pdf).toContain('<style id="prs-export-deck-tokens">\n.prs-slide { --prs-color-accent: #ff0000; }');
    expect(pdf.indexOf('prs-export-deck-tokens')).toBeLessThan(pdf.indexOf('prs-slide-style'));
    expect(pdf.indexOf('prs-slide-style')).toBeLessThan(pdf.indexOf('prs-export-print'));
  });

  it('печатный стиль PDF: фрагменты видимы (opacity: 1, transform: none), заметки скрыты; static-рендер не грузит reveal.css', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const steps = compiled.slides[1]!.staticHtml!;
    // Static render: fragments are plain elements and reveal.css (which hides them until .visible) is not linked.
    expect(steps).toContain('class="fragment" data-fragment-index="0"');
    expect(steps).not.toContain('reveal.css');
    expect(steps).not.toContain('class="visible"');

    const prepared = preparePdfHtml(steps, { deckTokensCss: DECK_TOKENS });
    expect(PRINT_CSS).toContain('.fragment { opacity: 1 !important; transform: none !important; visibility: visible !important; }');
    expect(PRINT_CSS).toContain('.notes { display: none !important; }');
    expect(prepared).toContain(`<style id="prs-export-print">\n${PRINT_CSS}\n</style>`);
    expect(prepared).toContain('class="fragment" data-fragment-index="0"');
    expect(prepared.indexOf('prs-export-print')).toBeGreaterThan(prepared.indexOf('prs-export-deck-tokens'));
    expect(prepared.lastIndexOf('</head>')).toBeGreaterThan(prepared.indexOf('prs-export-print'));
    // The deck tokens are applied in the PDF document too (normalized, after the static layers).
    expect(prepared).toContain('--prs-color-accent: #7c3aed;');

    // The real PDF is built from the same static HTML by exportDeck (e2e: 3 pages = 3 slides).
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(result.pdfPath).toBeUndefined();
    expect(result.checks?.ok).toBe(true);
  });

  it('T1.11 M1: :root/.prs-slide с комментарием/whitespace до `{` нормализуются и расширяются до :root, .reveal, .prs-slide (секция и html/body)', async () => {
    const cards: [string, string][] = [
      [':root /* c */ { --prs-color-accent: #ff0000; }', ':root, .reveal, .prs-slide /* c */ { --prs-color-accent: #ff0000; }'],
      [':root/* c */{ --prs-color-accent: #ff0000; }', ':root, .reveal, .prs-slide/* c */{ --prs-color-accent: #ff0000; }'],
      [':root\n/* c */\n{ --prs-color-accent: #ff0000; }', ':root, .reveal, .prs-slide\n/* c */\n{ --prs-color-accent: #ff0000; }'],
    ];
    for (const [card, expected] of cards) {
      const theme = buildThemeCss({ fontsCss: '/* test fonts */', runtimeCss: '/* test bridge */', deckTokensCss: card });
      expect(theme, card).toContain(expected);
      expect(theme, card).not.toContain('\n.prs-slide /* c */');
    }
    // `.prs-slide /* c */ {` is widened too (both the deck layer and the default bundle path).
    const slideCard = '.prs-slide /* c */ { --prs-color-accent: #00ff00; --prs-color-bg: #101010; }';
    const composed = buildThemeCss({ fontsCss: '/* test fonts */', runtimeCss: '/* test bridge */', deckTokensCss: slideCard });
    expect(composed).toContain(':root, .reveal, .prs-slide /* c */ { --prs-color-accent: #00ff00; --prs-color-bg: #101010; }');
    expect(composed).not.toContain('\n.prs-slide /* c */');
    // The widened rule is the last token layer: after layouts, before the export root and runtime bridge.
    expect(composed.indexOf(':root, .reveal, .prs-slide /* c */ {')).toBeGreaterThan(composed.indexOf('/* Layer 5'));
    expect(composed.indexOf(':root, .reveal, .prs-slide /* c */ {')).toBeLessThan(composed.indexOf('/* Layer 7'));

    // Export of a deck whose theme/tokens.css uses the commented selector: the theme.css rule
    // is widened and checkExport stays green (`:root` is a valid selector in theme.css).
    const temp = deckFixture({
      slug: 'tokens-comments',
      slides: [
        '---\nid: intro\nlayout: title\ntitle: Комментарии в tokens.css\n---\n<h1 data-slot="title" data-id="title">Комментарии в tokens.css</h1>\n<p data-slot="subtitle" data-id="subtitle">Подзаголовок</p>\n<p data-slot="meta" data-id="meta">2026</p>\n',
      ],
      assets: {},
      tokensCss: ':root /* c */ {\n  --prs-color-accent: #0b7285;\n  --prs-size-h2: 60px;\n}\n',
    });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(result.checks?.ok).toBe(true);
    const theme = readText(join(result.dir, 'assets/theme.css'));
    expect(theme).toContain(':root, .reveal, .prs-slide /* c */ {\n  --prs-color-accent: #0b7285;');
    expect(theme).toContain('--prs-size-h2: 60px;');
    expect(theme).not.toMatch(/^\.prs-slide \/\* c \*\/ \{/m);
    expect(readText(result.htmlPath!)).toContain('data-id="intro" data-layout="title"');
  });
});

describe('exportDeck: fonts', () => {
  it('28 woff2: Inter variable (4), JetBrains Mono 400/700 (4), KaTeX (20); все объявлены и существуют', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    const fonts = result.assets.filter((asset) => asset.kind === 'font');
    expect(fonts.map((asset) => asset.target.replace('assets/fonts/', ''))).toEqual(FONT_NAMES);
    expect(fonts.every((asset) => asset.target.endsWith('.woff2'))).toBe(true);
    expect(fonts.every((asset) => asset.bytes > 0)).toBe(true);
    expect(fonts.every((asset) => existsSync(join(result.dir, asset.target)))).toBe(true);
    // No woff/ttf from katex/dist/fonts is copied.
    expect(fonts.filter((asset) => asset.target.startsWith('assets/fonts/KaTeX_'))).toHaveLength(20);

    const theme = readText(join(result.dir, 'assets/theme.css'));
    // 28 generated @font-face rules + 20 from katex.min.css (the layer comments also mention the word).
    expect(theme.match(/@font-face\{/g) ?? []).toHaveLength(48);
    for (const name of ['inter-latin-wght-normal.woff2', 'jetbrains-mono-latin-700-normal.woff2', 'KaTeX_Main-Regular.woff2']) {
      expect(theme).toContain(name);
    }
    // Every url(...) of theme.css points at a copied file (and at nothing else): 28 generated
    // @font-face rules + the 20 KaTeX rules (which reference the same 20 files).
    const urls = findCssUrls(theme).map((url) => url.value);
    expect(urls).toHaveLength(48);
    expect([...new Set(urls)].sort()).toEqual(FONT_NAMES.map((name) => `fonts/${name}`));
    for (const url of urls) {
      expect(existsSync(join(result.dir, 'assets', url))).toBe(true);
    }

    const katexCss = exportKatexCss('fonts');
    expect(katexCss.match(/@font-face/g) ?? []).toHaveLength(20);
    expect(katexCss).not.toContain('format("woff")');
    expect(katexCss).not.toContain('format("truetype")');
    expect(katexCss).not.toMatch(/\.(woff|ttf)\)/);
    expect(katexCss).toContain('url(fonts/KaTeX_Main-Regular.woff2) format("woff2")');
    expect(findCssUrls(katexCss).every((url) => url.value.startsWith('fonts/') && url.value.endsWith('.woff2'))).toBe(true);
  });
});

describe('exportDeck: deck.json and outDir', () => {
  it('deck.json пишется только при переданном manifest; строка пишется как есть', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    const without = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(existsSync(join(without.dir, 'deck.json'))).toBe(false);
    expect(without.assets.some((asset) => asset.target === 'deck.json')).toBe(false);

    const raw = '{"custom":true}\n';
    const asString = await exportDeck(deck, compiled, { targets: ['html'], manifest: raw });
    expect(readText(join(asString.dir, 'deck.json'))).toBe(raw);
    expect(asString.assets.find((asset) => asset.target === 'deck.json')).toMatchObject({ kind: 'manifest', bytes: raw.length });

    const asObject = await exportDeck(deck, compiled, { targets: ['html'], manifest: { a: 1, nested: { b: [1, 2] } } });
    expect(readText(join(asObject.dir, 'deck.json'))).toBe('{\n  "a": 1,\n  "nested": {\n    "b": [\n      1,\n      2\n    ]\n  }\n}\n');
  });

  it('outDir: свой каталог вне деки; корень деки, его предок и любой путь внутри деки, кроме export/<slug>, запрещены (E302), дека не стирается', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    for (const outDir of [temp.root, temp.base]) {
      await expect(exportDeck(deck, compiled, { targets: ['html'], outDir })).rejects.toMatchObject({ code: 'E302' });
      expect(existsSync(join(temp.root, 'slide-probe'))).toBe(false);
      expect(existsSync(join(temp.root, 'deck.yaml'))).toBe(true);
      expect(existsSync(join(temp.root, 'slides', '01-intro.html'))).toBe(true);
    }
    expect(existsSync(join(temp.root, 'export'))).toBe(false);

    // T1.9 P0 (а): inside the deck only the default `export/<slug>` is allowed. Every
    // other in-deck path — `slides/`, `assets/`, `build/`, the export parent, a
    // renamed export dir or a nested path — is refused with E302 before anything is
    // touched; the slide sources stay byte-identical.
    const slidesBefore = readFileSync(join(temp.root, 'slides', '01-intro.html'), 'utf8');
    const deckYamlBefore = readFileSync(join(temp.root, 'deck.yaml'), 'utf8');
    for (const outDir of [
      join(temp.root, 'slides'),
      join(temp.root, 'assets'),
      join(temp.root, 'build'),
      join(temp.root, 'export'),
      join(temp.root, 'export', 'other-slug'),
      join(temp.root, 'export', DECK_SLUG, 'nested'),
      join(temp.root, 'slides', 'nested'),
    ]) {
      await expect(exportDeck(deck, compiled, { targets: ['html'], outDir }), outDir).rejects.toMatchObject({ code: 'E302' });
    }
    expect(readFileSync(join(temp.root, 'slides', '01-intro.html'), 'utf8')).toBe(slidesBefore);
    expect(readFileSync(join(temp.root, 'deck.yaml'), 'utf8')).toBe(deckYamlBefore);
    expect(existsSync(join(temp.root, 'slides', '02-steps.html'))).toBe(true);
    expect(existsSync(join(temp.root, 'slides', '03-media.html'))).toBe(true);
    expect(existsSync(join(temp.root, 'export'))).toBe(false);
    expect(existsSync(join(temp.root, 'build'))).toBe(false);
    expect(existsSync(join(temp.root, 'assets', 'theme.css'))).toBe(false);

    const custom = join(temp.base, 'custom out');
    const result = await exportDeck(deck, compiled, { targets: ['html'], outDir: custom });
    expect(result.dir).toBe(custom);
    expect(result.htmlPath).toBe(join(custom, `${DECK_SLUG}.html`));
    expect(readText(result.htmlPath!)).toContain('<div class="reveal prs-slide">');
    expect(existsSync(join(temp.root, 'export'))).toBe(false);
    expect(existsSync(join(temp.root, 'slides', '01-intro.html'))).toBe(true);
    expect(readFileSync(join(temp.root, 'slides', '01-intro.html'), 'utf8')).toBe(slidesBefore);

    // The default export/<slug> is still allowed; an empty pre-created custom dir is fine too.
    const defaultResult = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(defaultResult.dir).toBe(join(temp.root, 'export', DECK_SLUG));
    expect(existsSync(join(defaultResult.dir, `${DECK_SLUG}.html`))).toBe(true);
    expect(existsSync(join(defaultResult.dir, 'assets', 'theme.css'))).toBe(true);
    const empty = join(temp.base, 'empty-out');
    mkdirSync(empty);
    const emptyResult = await exportDeck(deck, compiled, { targets: ['html'], outDir: empty });
    expect(emptyResult.dir).toBe(empty);
    expect(existsSync(join(empty, `${DECK_SLUG}.html`))).toBe(true);
  });

  it('P0 + T1.10 B1: чужой непустой каталог (keep.txt) → E302 и файлы целы; assets-only/keep-only — не предыдущий экспорт → E302; html-only — маркер B1', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    // (б) An arbitrary existing directory with foreign files is refused and untouched.
    const foreign = join(temp.base, 'precious');
    mkdirSync(join(foreign, 'inner'), { recursive: true });
    writeFileSync(join(foreign, 'keep.txt'), 'do not delete me\n', 'utf8');
    writeFileSync(join(foreign, 'inner', 'notes.md'), 'notes\n', 'utf8');
    await expect(exportDeck(deck, compiled, { targets: ['html'], outDir: foreign })).rejects.toMatchObject({ code: 'E302' });
    expect(readFileSync(join(foreign, 'keep.txt'), 'utf8')).toBe('do not delete me\n');
    expect(readFileSync(join(foreign, 'inner', 'notes.md'), 'utf8')).toBe('notes\n');
    expect(existsSync(join(foreign, `${DECK_SLUG}.html`))).toBe(false);
    expect(existsSync(join(foreign, 'assets'))).toBe(false);

    // T1.10 B1 marker: ANY of <slug>.html, <slug>.pdf, deck.json is a previous export.
    // A directory with only <slug>.html is accepted and replaced; assets/ alone is not
    // an export (no marker file) and stays untouched.
    const htmlOnly = join(temp.base, 'html-only');
    mkdirSync(htmlOnly, { recursive: true });
    writeFileSync(join(htmlOnly, `${DECK_SLUG}.html`), 'old html', 'utf8');
    const htmlOnlyResult = await exportDeck(deck, compiled, { targets: ['html'], outDir: htmlOnly });
    expect(htmlOnlyResult.checks?.ok).toBe(true);
    expect(readText(join(htmlOnly, `${DECK_SLUG}.html`))).not.toBe('old html');
    expect(existsSync(join(htmlOnly, 'assets', 'theme.css'))).toBe(true);
    const assetsOnly = join(temp.base, 'assets-only');
    mkdirSync(join(assetsOnly, 'assets'), { recursive: true });
    writeFileSync(join(assetsOnly, 'assets', 'keep.txt'), 'keep', 'utf8');
    await expect(exportDeck(deck, compiled, { targets: ['html'], outDir: assetsOnly })).rejects.toMatchObject({ code: 'E302' });
    expect(readFileSync(join(assetsOnly, 'assets', 'keep.txt'), 'utf8')).toBe('keep');

    // The default export/<slug> is not wiped blindly either: with only keep.txt it is
    // "non-empty and not an export" → E302, keep.txt stays.
    const defaultDir = join(temp.root, 'export', DECK_SLUG);
    mkdirSync(defaultDir, { recursive: true });
    writeFileSync(join(defaultDir, 'keep.txt'), 'keep me\n', 'utf8');
    await expect(exportDeck(deck, compiled, { targets: ['html'] })).rejects.toMatchObject({ code: 'E302' });
    expect(readFileSync(join(defaultDir, 'keep.txt'), 'utf8')).toBe('keep me\n');
    expect(existsSync(join(defaultDir, `${DECK_SLUG}.html`))).toBe(false);
    expect(existsSync(join(defaultDir, 'assets'))).toBe(false);

    // A non-empty path that is a file, not a directory → E302.
    const notDir = join(temp.base, 'not-a-dir');
    writeFileSync(notDir, 'x', 'utf8');
    await expect(exportDeck(deck, compiled, { targets: ['html'], outDir: notDir })).rejects.toMatchObject({ code: 'E302' });
    expect(readFileSync(notDir, 'utf8')).toBe('x');
  });
});

describe('exportDeck: runtime and fonts options', () => {
  it('options.runtime используется явно (инъекция @prs/runtime) и валидируется', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    let buildCalls = 0;
    let cssCalls = 0;
    const result = await exportDeck(deck, compiled, {
      targets: ['html'],
      runtime: {
        buildRuntimeAssets: (options) => {
          buildCalls += 1;
          return buildRuntimeAssets(options);
        },
        runtimeCss: () => {
          cssCalls += 1;
          return runtimeCss();
        },
      },
    });
    expect(buildCalls).toBe(1);
    expect(cssCalls).toBe(1);
    expect(result.checks?.ok).toBe(true);
    expect(readText(join(result.dir, 'assets/theme.css')).trimEnd().endsWith(runtimeCss().trimEnd())).toBe(true);
    await expect(
      exportDeck(deck, compiled, {
        targets: ['html'],
        runtime: { buildRuntimeAssets: buildRuntimeAssets, runtimeCss: 42 as unknown as () => string },
      }),
    ).rejects.toMatchObject({ code: 'E302' });
  });

  it('T1.6b п.4: fonts.extraCss добавляется в слой шрифтов; кастомные faces без KaTeX → полный набор KaTeX всё равно собирается, KaTeX CSS подключён, битых url() нет', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const interFaces = collectFontFaces().filter((face) => face.family === 'Inter');
    expect(interFaces).toHaveLength(4);
    const extraCss = '@font-face{font-family:"Inter Alt";src:url("fonts/inter-latin-wght-normal.woff2") format("woff2")}';
    const result = await exportDeck(deck, compiled, {
      targets: ['html'],
      fonts: { faces: interFaces, extraCss },
    });
    // Custom faces replace the text/code set, but never the 20 KaTeX faces: the KaTeX
    // stylesheet is always part of the export theme (T1.6b п.4: «полный KaTeX независимо»).
    const expectedFonts = FONT_NAMES.filter((name) => name.startsWith('KaTeX_') || name.startsWith('inter-'));
    expect(expectedFonts).toHaveLength(24);
    expect(result.assets.filter((asset) => asset.kind === 'font').map((asset) => asset.target.replace('assets/fonts/', ''))).toEqual(
      expectedFonts,
    );
    expect(result.assets.some((asset) => asset.target.includes('jetbrains-mono'))).toBe(false);
    const theme = readText(join(result.dir, 'assets/theme.css'));
    expect(theme).toContain('font-family:"Inter Alt"');
    expect(theme).toContain('/* Layer 2: KaTeX CSS');
    expect(theme).toContain('.katex-html');
    expect(theme).toContain('url(fonts/KaTeX_Main-Regular.woff2)');
    expect(theme).toContain('--prs-font-math: KaTeX_Main');
    expect(result.checks?.ok).toBe(true);
    // 24 generated @font-face rules + extraCss + 20 KaTeX rules; every url() exists.
    const urls = findCssUrls(theme).map((url) => url.value);
    expect(theme.match(/@font-face\{/g) ?? []).toHaveLength(45);
    expect(urls).toHaveLength(45);
    expect(urls.filter((url) => url.includes('KaTeX_'))).toHaveLength(40);
    expect([...new Set(urls)].sort()).toEqual(expectedFonts.map((name) => `fonts/${name}`).sort());
    for (const url of new Set(urls)) expect(existsSync(join(result.dir, 'assets', url)), url).toBe(true);
    // Errors from the URL scan are absent; the deck-token layer and the bridge are still there.
    expect(findExternalUrls(theme, 'css')).toEqual([]);
    expect(theme).toContain('--prs-color-accent: #7c3aed;');
    expect(theme.trimEnd().endsWith(runtimeCss().trimEnd())).toBe(true);
  });

  it('T1.6b п.4: пустой fonts.faces → KaTeX всё равно полный (20 woff2 + KaTeX CSS), без битых url() и без Inter', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'], fonts: { faces: [] } });
    const katexFonts = FONT_NAMES.filter((name) => name.startsWith('KaTeX_'));
    expect(katexFonts).toHaveLength(20);
    expect(result.assets.filter((asset) => asset.kind === 'font').map((asset) => asset.target.replace('assets/fonts/', ''))).toEqual(katexFonts);
    const theme = readText(join(result.dir, 'assets/theme.css'));
    expect(theme).toContain('/* Layer 2: KaTeX CSS');
    expect(theme).not.toContain('font-family:"Inter"');
    expect(theme).not.toContain('jetbrains-mono');
    // 20 KaTeX @font-face from planFonts + 20 from KaTeX CSS; all 20 files exist.
    expect(theme.match(/@font-face\{/g) ?? []).toHaveLength(40);
    const urls = new Set(findCssUrls(theme).map((url) => url.value));
    expect([...urls].sort()).toEqual(katexFonts.map((name) => `fonts/${name}`).sort());
    for (const url of urls) expect(existsSync(join(result.dir, 'assets', url)), url).toBe(true);
    expect(result.checks?.ok).toBe(true);
    expect(result.checks?.violations).toEqual([]);
  });
});

describe('exportDeck: errors and allowErrors', () => {
  it('allowErrors: false → E300 со списком lint-ошибок и без каталога экспорта; true → экспорт с ошибками', async () => {
    const temp = deckFixture();
    const lint = ({ slide }: LintInput): Issue[] => {
      if (slide.id !== 'steps') return [];
      return [
        { slideId: 'steps', rule: 'L001', severity: 'error', message: 'Тестовое переполнение по горизонтали', metrics: { overflowX: 42 } },
        { slideId: 'steps', rule: 'L004', severity: 'warn', message: 'Мелкий шрифт', metrics: {} },
      ];
    };
    const { deck, compiled } = await compileInline(temp.root, { lint });
    assertNoCompileErrors(compiled);
    expect(compiled.slides[1]?.lint).toHaveLength(2);

    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E300');
    expect(blocked.message).toContain('allowErrors');
    expect(blocked.message).toContain('L001');
    expect(blocked.message).toContain('steps');
    expect(blocked.message).toContain('Тестовое переполнение');
    expect(blocked.details?.lintErrors).toHaveLength(1);
    expect(blocked.details?.compileErrors).toEqual([]);
    expect(existsSync(join(temp.root, 'export'))).toBe(false);

    const allowed = await exportDeck(deck, compiled, { targets: ['html'], allowErrors: true });
    expect(allowed.lint).toEqual({ errors: 1, warnings: 1 });
    expect(allowed.compileErrors).toBe(0);
    expect(allowed.htmlPath).toBeDefined();
    expect(allowed.checks?.ok).toBe(true);
    expect(readText(allowed.htmlPath!)).toContain('data-id="steps"');
  });

  it('ошибки компиляции: allowErrors: false → E300 со списком; true → экспортируются только собранные слайды', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root, {
      validate: (slide) => {
        if (slide.id === 'steps') {
          throw new PresentationError({ code: 'E210', message: 'Тестовый запрещённый тег', file: slide.file, line: 2, column: 1 });
        }
        validateInline(slide);
      },
    });
    expect(compiled.errors).toHaveLength(1);
    expect(compiled.slides.map((slide) => slide.slide.id)).toEqual(['intro', 'media']);

    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    expect((error as PresentationError).code).toBe('E300');
    expect((error as PresentationError).message).toContain('E210');
    expect((error as PresentationError).message).toContain('Тестовый запрещённый тег');
    expect((error as PresentationError).details?.compileErrors).toHaveLength(1);
    expect(existsSync(join(temp.root, 'export'))).toBe(false);

    const allowed = await exportDeck(deck, compiled, { targets: ['html'], allowErrors: true });
    expect(allowed.compileErrors).toBe(1);
    expect(readText(allowed.htmlPath!).match(/<section\b/g) ?? []).toHaveLength(2);
    expect(allowed.checks?.ok).toBe(true);
  });

  it('targets: html-only не требует engine; pdf без engine, пустые/неизвестные цели → E302', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    const htmlOnly = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(htmlOnly.htmlPath).toBeDefined();
    expect(htmlOnly.pdfPath).toBeUndefined();

    await expect(exportDeck(deck, compiled, { targets: ['pdf'] })).rejects.toMatchObject({ code: 'E302' });
    await expect(exportDeck(deck, compiled, { targets: [] })).rejects.toMatchObject({ code: 'E302' });
    await expect(exportDeck(deck, compiled, { targets: ['docx' as 'html'] })).rejects.toMatchObject({ code: 'E302' });
    await expect(exportDeck(deck, compiled, { targets: ['html', 'html'] as const })).resolves.toMatchObject({ htmlPath: expect.any(String) });
    await expect(exportDeck(deck, compiled, { targets: ['html'], outDir: '' })).rejects.toMatchObject({ code: 'E302' });
  });

  it('T1.7/T1.9: ноль скомпилированных слайдов → E300; message содержит compileErrors (код и текст), details.compileErrors', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root, {
      validate: () => {
        throw new PresentationError({ code: 'E210', message: 'Тестовый запрещённый тег', file: 'slides/01-intro.html', line: 2, column: 1 });
      },
    });
    expect(compiled.slides).toEqual([]);
    expect(compiled.errors.map((error) => error.code)).toEqual(['E210', 'E210', 'E210']);

    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E300');
    expect(blocked.message).toContain('нет скомпилированных слайдов');
    expect(blocked.message).toContain('ошибок компиляции: 3');
    expect(blocked.message).toContain('E210');
    expect(blocked.message).toContain('Тестовый запрещённый тег');
    expect(blocked.details?.compileErrors).toHaveLength(3);
    expect(existsSync(join(temp.root, 'export'))).toBe(false);
  });

  it('E303: фейковый engine вернул PDF из 1 страницы на 3 слайда → E303 с { pages: 1, slides: 3 }; PDF не записан', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const onePagePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF\n', 'latin1');
    expect(countPdfPages(onePagePdf)).toBe(1);
    let pdfCalls = 0;
    let htmlsSeen = 0;
    const fakeEngine = {
      pdf: async (htmls: readonly string[]) => {
        pdfCalls += 1;
        htmlsSeen = htmls.length;
        return onePagePdf;
      },
    } as unknown as RenderEngine;

    const error = await exportDeck(deck, compiled, { targets: ['pdf'], engine: fakeEngine }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const failed = error as PresentationError;
    expect(failed.code).toBe('E303');
    expect(failed.details).toMatchObject({ pages: 1, slides: 3 });
    expect(failed.message).toContain('PDF получился из 1 страниц, а слайдов 3');
    expect(pdfCalls).toBe(1);
    expect(htmlsSeen).toBe(3);
    expect(existsSync(join(temp.root, 'export', DECK_SLUG, `${DECK_SLUG}.pdf`))).toBe(false);
  });

  it('E304: outDir в недоступном месте (родитель — файл) → E304; файл-родитель не тронут', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const blocker = join(temp.base, 'blocker');
    writeFileSync(blocker, 'not a directory', 'utf8');
    const error = await exportDeck(deck, compiled, { targets: ['html'], outDir: join(blocker, 'out') }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    expect((error as PresentationError).code).toBe('E304');
    expect((error as PresentationError).message).toContain('Ошибка экспорта');
    expect(readFileSync(blocker, 'utf8')).toBe('not a directory');
  });
});

describe('exportDeck: determinism and re-export', () => {
  it('повторный экспорт байт-в-байт тот же (html/theme/runtime/reveal/fonts) и удаляет устаревшие файлы своего target (PDF другого target сохраняется, T1.10 B1)', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    const first = await exportDeck(deck, compiled, { targets: ['html'] });
    const snapshot = (result: typeof first): Record<string, string> =>
      Object.fromEntries(result.assets.map((asset) => [asset.target, sha(readFileSync(join(result.dir, asset.target)))]));
    const firstHashes = snapshot(first);
    expect(Object.keys(firstHashes)).toEqual(first.assets.map((asset) => asset.target));

    // T1.9 P0 (в) + T1.10 B1: obsolete entries of the requested target are removed
    // (old image/asset of `html`); the PDF belongs to target `pdf`, is not requested
    // here and therefore stays (target-scoped cleanup).
    writeFileSync(join(first.dir, `${DECK_SLUG}.pdf`), '%PDF-old', 'utf8');
    writeFileSync(join(first.dir, 'assets', 'stale.css'), '.old{}', 'utf8');
    mkdirSync(join(first.dir, 'assets', 'img', 'old'), { recursive: true });
    writeFileSync(join(first.dir, 'assets', 'img', 'old', 'gone.svg'), '<svg/>', 'utf8');

    const second = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(readFileSync(join(second.dir, `${DECK_SLUG}.pdf`), 'utf8')).toBe('%PDF-old');
    expect(existsSync(join(second.dir, 'assets', 'stale.css'))).toBe(false);
    expect(existsSync(join(second.dir, 'assets', 'img', 'old'))).toBe(false);
    // `result.assets` lists every file of the export folder (foreign/other-target too).
    expect(second.assets.map((asset) => asset.target)).toEqual([...first.assets.map((asset) => asset.target), `${DECK_SLUG}.pdf`].sort());
    const secondHashes = snapshot(second);
    for (const [target, hash] of Object.entries(firstHashes)) expect(secondHashes[target], target).toBe(hash);
  });

  it('P0 + T1.10 B1: повторный экспорт заменяет старые файлы своего target, сохраняет чужой keep.txt и PDF другого target (в export/<slug> и в custom outDir)', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    // Default export/<slug>: a previous export (marker: <slug>.html + assets/).
    const first = await exportDeck(deck, compiled, { targets: ['html'] });
    writeFileSync(join(first.dir, 'keep.txt'), 'mine\n', 'utf8');
    writeFileSync(join(first.dir, `${DECK_SLUG}.pdf`), '%PDF-old', 'utf8');
    writeFileSync(join(first.dir, 'assets', 'img', 'old.svg'), '<svg/>', 'utf8');
    const firstHtml = readText(first.htmlPath!);

    const second = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(second.dir).toBe(first.dir);
    expect(second.checks?.ok).toBe(true);
    expect(readFileSync(join(second.dir, 'keep.txt'), 'utf8')).toBe('mine\n');
    // T1.10 B1: `<slug>.pdf` is owned by target `pdf`; an html-only re-export keeps it.
    expect(existsSync(join(second.dir, `${DECK_SLUG}.pdf`))).toBe(true);
    expect(existsSync(join(second.dir, 'assets', 'img', 'old.svg'))).toBe(false);
    expect(readText(second.htmlPath!)).toBe(firstHtml);
    // The foreign file is listed as an 'other' asset and does not hide the export files.
    expect(second.assets.find((asset) => asset.target === 'keep.txt')).toMatchObject({ kind: 'other', bytes: 5 });
    expect(second.assets.some((asset) => asset.target === `${DECK_SLUG}.html`)).toBe(true);

    // The same rule holds for a custom outDir: a previous export is reusable, a
    // foreign file survives, the stale export entry is replaced.
    const custom = join(temp.base, 'custom out');
    const customFirst = await exportDeck(deck, compiled, { targets: ['html'], outDir: custom });
    writeFileSync(join(customFirst.dir, 'keep.txt'), 'custom\n', 'utf8');
    writeFileSync(join(customFirst.dir, 'assets', 'img', 'old.svg'), '<svg/>', 'utf8');
    const customSecond = await exportDeck(deck, compiled, { targets: ['html'], outDir: custom });
    expect(customSecond.dir).toBe(custom);
    expect(readFileSync(join(custom, 'keep.txt'), 'utf8')).toBe('custom\n');
    expect(existsSync(join(custom, 'assets', 'img', 'old.svg'))).toBe(false);
    expect(customSecond.checks?.ok).toBe(true);
  });
});

describe('exportDeck: checkExport — внешние ссылки и ресурсы (T1.9 п.3)', () => {
  /**
   * A slide with an external navigation link, a plain-text URL and a Shiki-highlighted
   * code line containing a URL. None of them is a resource: the export must pass.
   */
  const LINKS_SOURCE = `---
id: links
layout: free
title: Ссылки и код
---
<p data-id="text" style="position: absolute; left: 96px; top: 96px; margin: 0; font-size: 40px">Документация: https://example.com/docs</p>
<p data-id="link" style="position: absolute; left: 96px; top: 180px; margin: 0; font-size: 40px"><a href="https://example.com/doc" data-id="a">Внешняя ссылка</a></p>
<pre data-id="code" style="position: absolute; left: 96px; top: 280px; margin: 0; width: 1500px"><code class="language-ts">const u = "https://api.example.com";</code></pre>
`;

  it('внешние <a href>, текст и код с https:// — не нарушение: экспорт проходит checkExport, 0 внешних запросов-ресурсов', async () => {
    const temp = deckFixture({ slug: 'links', slides: [LINKS_SOURCE] });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(result.checks?.ok).toBe(true);
    expect(result.checks?.violations).toEqual([]);

    const html = readText(result.htmlPath!);
    // The three URLs are really in the exported document: anchor href, plain text, highlighted code.
    expect(findExternalUrls(html, 'html').map((url) => url.value)).toEqual([
      'https://example.com/docs',
      'https://example.com/doc',
      'https://api.example.com',
    ]);
    expect(html).toContain('href="https://example.com/doc"');
    expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(html).toContain('Документация: https://example.com/docs');
    // Shiki highlights the string literal inside a <span>; the URL is code text, not a resource.
    expect(html).toContain('"https://api.example.com"');
    expect(html).toMatch(/<span[^>]*>[^<]*https:\/\/api\.example\.com/);
    expect(findHtmlRefs(html).filter((ref) => ref.tag === 'a')).toEqual([
      expect.objectContaining({ tag: 'a', attr: 'href', value: 'https://example.com/doc' }),
    ]);
  });

  it('внешний ресурс в собранном экспорте → E301 с позицией file:line:column в details.violations', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const runtimeUrl = 'https://cdn.example/lib.js';
    const error = await exportDeck(deck, compiled, {
      targets: ['html'],
      runtime: {
        buildRuntimeAssets: ({ outDir }) => {
          for (const f of ['reveal.js', 'reveal.css', 'reset.css', 'plugin/notes.js']) {
            const target = join(outDir, 'assets', 'reveal', f);
            mkdirSync(join(target, '..'), { recursive: true });
            writeFileSync(target, '/* fake reveal */\n', 'utf8');
          }
          writeFileSync(join(outDir, 'assets', 'runtime.js'), `const cdn = "${runtimeUrl}";\n`, 'utf8');
          return { files: [] };
        },
        runtimeCss: () => '/* fake bridge */',
      },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E301');
    // assets/runtime.js, line 1, URL starts at column 14.
    expect(blocked.details?.violations).toEqual([
      {
        kind: 'external-url',
        file: 'assets/runtime.js',
        line: 1,
        column: 14,
        value: runtimeUrl,
        message: expect.stringContaining(runtimeUrl),
      },
    ]);
    expect(formatViolations((blocked.details?.violations ?? []) as Parameters<typeof formatViolations>[0])).toEqual([
      `assets/runtime.js:1:14 [external-url] Внешний URL «${runtimeUrl}» в позиции ресурса — экспорт должен работать офлайн (только относительные пути)`,
    ]);
    expect(blocked.message).toContain('assets/runtime.js:1:14');
    // The folder stays on disk for inspection (E301 is thrown after assembly).
    expect(existsSync(join(temp.root, 'export', DECK_SLUG, 'assets', 'runtime.js'))).toBe(true);
  });

  it('E301: внешний <img src="https://…"> в собранном HTML → exportDeck бросает E301 с позицией; ссылка и текст — нет', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    // compileDeck rejects an external img src with E601 (only ../assets/… is a deck
    // image), so the post-build guard of exportDeck is exercised with compiled reveal
    // HTML that carries such a resource — the compiled slides are the input of exportDeck.
    const remote = 'https://cdn.example/remote.png';
    const tampered = {
      ...compiled,
      slides: compiled.slides.map((slide) =>
        slide.slide.id === 'media'
          ? {
              ...slide,
              revealHtml: slide.revealHtml!.replace('</section>', `<img src="${remote}" alt="remote" data-id="remote"></section>`),
            }
          : slide,
      ),
    };

    const error = await exportDeck(deck, tampered, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E301');
    const violations = (blocked.details?.violations ?? []) as Array<{
      kind: string;
      file: string;
      line: number;
      column: number;
      value: string;
    }>;
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: 'external-url', file: `${DECK_SLUG}.html`, value: remote });
    expect(violations[0]!.line).toBeGreaterThan(0);
    expect(violations[0]!.column).toBeGreaterThan(0);
    expect(blocked.message).toContain(`${DECK_SLUG}.html:${violations[0]!.line}:${violations[0]!.column}`);
    expect(blocked.message).toContain(remote);
    // The assembled HTML stays on disk; the external image is really in it; no PDF target.
    const html = readFileSync(join(temp.root, 'export', DECK_SLUG, `${DECK_SLUG}.html`), 'utf8');
    expect(html).toContain(`src="${remote}"`);
    expect(existsSync(join(temp.root, 'export', DECK_SLUG, `${DECK_SLUG}.pdf`))).toBe(false);
  });

  it('E301: относительная <a href="docs/x.html"> на некопируемый файл — нарушение missing-ref (exempt только внешние <a href>)', async () => {
    const source = `---
id: links
layout: free
title: Локальная ссылка
---
<p data-id="p" style="position: absolute; left: 96px; top: 96px; margin: 0; font-size: 40px"><a href="docs/x.html" data-id="a">Локальная документация</a></p>
`;
    const temp = deckFixture({ slug: 'local-link', slides: [source] });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E301');
    expect(blocked.details?.violations).toEqual([
      expect.objectContaining({
        kind: 'missing-ref',
        file: 'local-link.html',
        value: 'docs/x.html',
        line: expect.any(Number),
        column: expect.any(Number),
      }),
    ]);
    expect(blocked.message).toContain('docs/x.html');
    expect(blocked.message).toContain('не найден');
    // The folder stays for inspection; the source deck is untouched.
    expect(existsSync(join(temp.root, 'export', 'local-link', 'local-link.html'))).toBe(true);
    expect(readFileSync(join(temp.root, 'slides', '01-links.html'), 'utf8')).toContain('href="docs/x.html"');
  });

  it('E301: настоящая дека с внешним url() в inline style → exportDeck бросает E301 с позицией (ресурс в HTML)', async () => {
    // T1.10 M3: validate now reports the same external inline url() as E214, so the
    // slide no longer compiles with validation; compile without it to exercise the
    // export-level guard on the real compiled HTML: the external URL reaches the
    // export and checkExport reports it → E301 (lint and export agree on the position).
    const source = `---
id: bg
layout: free
title: Внешний фон
---
<div data-id="bg" style="position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background: url(https://cdn.example/bg.png)"></div>
`;
    const temp = deckFixture({ slug: 'remote-bg', slides: [source] });
    const { deck, compiled } = await compileInline(temp.root, { validate: () => undefined });
    assertNoCompileErrors(compiled);

    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E301');
    const violations = (blocked.details?.violations ?? []) as Array<{
      kind: string;
      file: string;
      line: number;
      column: number;
      value: string;
    }>;
    expect(violations).toEqual([
      expect.objectContaining({
        kind: 'external-url',
        file: 'remote-bg.html',
        value: 'https://cdn.example/bg.png',
        line: expect.any(Number),
        column: expect.any(Number),
      }),
    ]);
    expect(violations[0]!.line).toBeGreaterThan(0);
    expect(violations[0]!.column).toBeGreaterThan(0);
    expect(blocked.message).toContain(`remote-bg.html:${violations[0]!.line}:${violations[0]!.column}`);
    const html = readFileSync(join(temp.root, 'export', 'remote-bg', 'remote-bg.html'), 'utf8');
    expect(html).toContain('url(https://cdn.example/bg.png)');
    expect(existsSync(join(temp.root, 'export', 'remote-bg', 'remote-bg.pdf'))).toBe(false);
  });
});

describe('exportDeck: free CSS url() в <style> и style= (T1.6b п.1)', () => {
  const BG_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#0ea5e9"/></svg>\n';
  const DOT_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><circle cx="4" cy="4" r="4" fill="#f97316"/></svg>\n';
  const bgSource = (styleUrl: string, inlineUrl: string): string => `---
id: bg
layout: free
title: CSS-фон
---
<style>
.slide-bg { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background: url(${styleUrl}) center / cover no-repeat; }
</style>
<div data-id="bg" class="slide-bg"></div>
<div data-id="inline" style="position: absolute; left: 960px; top: 96px; width: 120px; height: 120px; background: url('${inlineUrl}') no-repeat center / contain"></div>
`;

  it('позитив: url(../assets/bg.svg) из <style> и inline style → assets/img/bg.svg + assets/img/nested/dot.svg скопированы, HTML переписан, checkExport ok', async () => {
    const temp = deckFixture({
      slug: 'css-bg',
      slides: [bgSource('../assets/bg.svg', '../assets/nested/dot.svg')],
      assets: { 'bg.svg': BG_SVG, 'nested/dot.svg': DOT_SVG },
    });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(result.checks?.ok).toBe(true);
    expect(result.checks?.violations).toEqual([]);
    expect(result.assets.filter((asset) => asset.kind === 'image').map((asset) => asset.target)).toEqual([
      'assets/img/bg.svg',
      'assets/img/nested/dot.svg',
    ]);
    for (const rel of ['assets/img/bg.svg', 'assets/img/nested/dot.svg']) expect(existsSync(join(result.dir, rel)), rel).toBe(true);
    expect(readFileSync(join(result.dir, 'assets/img/bg.svg'), 'utf8')).toBe(BG_SVG);
    expect(readFileSync(join(result.dir, 'assets/img/nested/dot.svg'), 'utf8')).toBe(DOT_SVG);

    const html = readText(result.htmlPath!);
    expect(html).toContain('url(assets/img/bg.svg)');
    // The authored single quotes around the inline-style URL survive the rewrite.
    expect(html).toContain("url('assets/img/nested/dot.svg')");
    expect(html).not.toContain('../assets/');
    expect(html).toContain('.slide-bg {');
    expect(result.checks?.checked).toEqual(['assets/runtime.js', 'assets/theme.css', 'css-bg.html']);
  });

  it('негатив: отсутствующий url(../assets/missing.svg) → E301 (missing-ref) с позицией; файл не скопирован, HTML остаётся для разбора', async () => {
    const temp = deckFixture({
      slug: 'css-missing',
      slides: [bgSource('../assets/missing.svg', '../assets/nested/missing2.svg')],
      assets: {},
    });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);

    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E301');
    const violations = (blocked.details?.violations ?? []) as Array<{
      kind: string;
      file: string;
      value: string;
      line: number;
      column: number;
    }>;
    expect(violations.map((v) => [v.kind, v.file, v.value])).toEqual([
      // The inline style is part of the compiled body and precedes the slide `<style>`.
      ['missing-ref', 'css-missing.html', 'assets/img/nested/missing2.svg'],
      ['missing-ref', 'css-missing.html', 'assets/img/missing.svg'],
    ]);
    expect(violations.every((v) => v.line > 0 && v.column > 0)).toBe(true);
    expect(blocked.message).toContain('assets/img/missing.svg');
    expect(blocked.message).toContain('не найден');

    // E301 is thrown after assembly: the folder stays for inspection, rewritten URLs
    // point into assets/img/, and nothing was copied for the missing files.
    const html = readText(join(temp.root, 'export', 'css-missing', 'css-missing.html'));
    expect(html).toContain('url(assets/img/missing.svg)');
    expect(html).toContain("url('assets/img/nested/missing2.svg')");
    expect(existsSync(join(temp.root, 'export', 'css-missing', 'assets', 'img', 'missing.svg'))).toBe(false);
    expect(existsSync(join(temp.root, 'export', 'css-missing', 'assets', 'img', 'nested', 'missing2.svg'))).toBe(false);
  });

  it('T1.11 M2: URL(../assets/bg.svg)/u\\72l(../assets/nested/dot.svg)/Url("…") в <style> и inline style копируются, переписываются в assets/img/ и проходят checkExport', async () => {
    const source = `---
id: bg
layout: free
title: CSS-фон регистр и escape
---
<style>
.slide-bg { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background: URL(../assets/bg.svg) center / cover no-repeat; }
.dot { position: absolute; left: 100px; top: 100px; width: 32px; height: 32px; background: u\\72l('../assets/nested/dot.svg') no-repeat center / contain; }
</style>
<div data-id="bg" class="slide-bg"></div>
<div data-id="inline" style="position: absolute; left: 960px; top: 96px; width: 120px; height: 120px; background: Url('../assets/bg.svg') no-repeat center / contain"></div>
`;
    const temp = deckFixture({ slug: 'css-case', slides: [source], assets: { 'bg.svg': BG_SVG, 'nested/dot.svg': DOT_SVG } });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(result.checks?.ok).toBe(true);
    expect(result.checks?.violations).toEqual([]);
    expect(result.assets.filter((asset) => asset.kind === 'image').map((asset) => asset.target)).toEqual([
      'assets/img/bg.svg',
      'assets/img/nested/dot.svg',
    ]);
    const html = readText(result.htmlPath!);
    expect(html).toContain('background: URL(assets/img/bg.svg) center / cover no-repeat;');
    expect(html).toContain("background: u\\72l('assets/img/nested/dot.svg') no-repeat center / contain;");
    // The inline-style URL is inside single quotes: only the value span is replaced, the quotes survive.
    expect(html).toContain("background: Url('assets/img/bg.svg') no-repeat center / contain");
    expect(html).not.toContain('../assets/');
    expect(result.checks?.checked).toEqual(['assets/runtime.js', 'assets/theme.css', 'css-case.html']);
  });

  it('T1.11 M2: внешний URL(https://…) в <style> доходит до checkExport → E301 external-url с позицией (E214 даёт валидация)', async () => {
    const source = `---
id: bg
layout: free
title: Внешний URL в style
---
<style>
.remote { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background: URL(https://cdn.example/x.png) center / cover no-repeat; }
</style>
<div data-id="bg" class="remote"></div>
`;
    const temp = deckFixture({ slug: 'remote-url', slides: [source], assets: {} });
    // Compiled without the validation hook so the external <style> URL reaches the export
    // (validateSlide itself reports E214 for it; covered in core-validate/validate.test.ts).
    const { deck, compiled } = await compileInline(temp.root, { validate: undefined });
    assertNoCompileErrors(compiled);
    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E301');
    const violations = (blocked.details?.violations ?? []) as Array<{
      kind: string;
      file: string;
      value: string;
      line: number;
      column: number;
    }>;
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ kind: 'external-url', file: 'remote-url.html', value: 'https://cdn.example/x.png' });
    const htmlText = readText(join(temp.root, 'export', 'remote-url', 'remote-url.html'));
    const lineText = htmlText.split('\n')[violations[0]!.line - 1]!;
    expect(lineText.slice(violations[0]!.column - 1)).toMatch(/^https:\/\/cdn\.example\/x\.png/);
    expect(blocked.message).toContain('https://cdn.example/x.png');
    expect(htmlText).toContain('URL(https://cdn.example/x.png)');
  });
});

describe('exportDeck: T1.11 M7 — percent-encoding сегментов img src (как cssUrlTarget)', () => {
  it('<img src="../assets/a%23b.svg"> → src="assets/img/a%23b.svg", файл на диске a#b.svg, checkExport декодирует и находит', async () => {
    const temp = deckFixture({
      slug: 'hash-asset',
      slides: [
        '---\nid: hash\nlayout: free\ntitle: Решётка в имени\n---\n<img data-id="pic" src="../assets/a%23b.svg" alt="решётка" style="position: absolute; left: 96px; top: 96px; width: 32px; height: 32px">\n',
      ],
      assets: { 'a#b.svg': PIC_SVG },
    });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(result.checks?.ok).toBe(true);
    expect(result.checks?.violations).toEqual([]);
    expect(result.assets.filter((asset) => asset.kind === 'image').map((asset) => asset.target)).toEqual(['assets/img/a#b.svg']);
    expect(existsSync(join(result.dir, 'assets/img/a#b.svg'))).toBe(true);
    expect(existsSync(join(result.dir, 'assets/img/a%23b.svg'))).toBe(false);
    const html = readText(result.htmlPath!);
    expect(html).toContain('src="assets/img/a%23b.svg"');
    expect(html).not.toContain('src="assets/img/a#b.svg"');
    expect(html).not.toContain('../assets/');
    // The raw reference is decoded by checkExport to the on-disk file name.
    expect(result.checks?.checked).toEqual(['assets/runtime.js', 'assets/theme.css', 'hash-asset.html']);
  });
});

describe('exportDeck: thumbnails in export with manifest (T1.6b п.2)', () => {
  const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00]);

  /** Deck thumbnails + a foreign file that must never be copied to the export. */
  function withThumbs(root: string, names: readonly string[] = ['01', '02', '03']): void {
    mkdirSync(join(root, 'thumbnails'), { recursive: true });
    for (const name of names) writeFileSync(join(root, 'thumbnails', `${name}.png`), Buffer.concat([PNG_HEAD, Buffer.from(name)]));
    writeFileSync(join(root, 'thumbnails', 'keep.txt'), 'foreign\n', 'utf8');
  }

  it('позитив: manifest → thumbnails/NN.png копируются в экспорт, каждый deck.json.thumb указывает на существующий файл с теми же байтами', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    withThumbs(temp.root);
    const manifest = buildManifest(deck, compiled);
    expect(manifest.slides_detail.map((slide) => slide.thumb)).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);

    const result = await exportDeck(deck, compiled, { targets: ['html'], manifest });
    expect(result.checks?.ok).toBe(true);
    const onDisk = JSON.parse(readText(join(result.dir, 'deck.json'))) as typeof manifest;
    expect(onDisk).toEqual(manifest);
    for (const slide of onDisk.slides_detail) {
      expect(existsSync(join(result.dir, slide.thumb)), slide.thumb).toBe(true);
      expect(readFileSync(join(result.dir, slide.thumb)).equals(readFileSync(join(temp.root, slide.thumb)))).toBe(true);
    }
    expect(result.assets.filter((asset) => asset.kind === 'thumbnail').map((asset) => asset.target)).toEqual([
      'thumbnails/01.png',
      'thumbnails/02.png',
      'thumbnails/03.png',
    ]);
    // Only NN.png thumbnails are copied; a foreign file in the deck's thumbnails/ is not.
    expect(existsSync(join(result.dir, 'thumbnails', 'keep.txt'))).toBe(false);
  });

  it('негатив: без manifest thumbnails/ в экспорт не копируются; повторный экспорт без manifest удаляет прежние копии', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    withThumbs(temp.root);
    const withManifest = await exportDeck(deck, compiled, { targets: ['html'], manifest: buildManifest(deck, compiled) });
    expect(existsSync(join(withManifest.dir, 'thumbnails', '01.png'))).toBe(true);

    // thumbnails/ is an export-owned entry: a re-export without manifest drops the copies.
    const without = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(without.dir).toBe(withManifest.dir);
    expect(existsSync(join(without.dir, 'thumbnails'))).toBe(false);
    expect(without.assets.some((asset) => asset.kind === 'thumbnail')).toBe(false);

    // A fresh export without manifest copies nothing even though the deck has thumbnails.
    const freshTemp = deckFixture();
    const freshCompiled = await compileInline(freshTemp.root);
    assertNoCompileErrors(freshCompiled.compiled);
    withThumbs(freshTemp.root);
    const fresh = await exportDeck(freshCompiled.deck, freshCompiled.compiled, { targets: ['html'] });
    expect(existsSync(join(fresh.dir, 'thumbnails'))).toBe(false);
  });
});

describe('exportDeck: ASCII slug и fallback на deck.id (T1.6b п.3)', () => {
  it('позитив: не-ASCII/невалидная папка деки + ASCII id в deck.yaml → slug = deck.id, экспорт в export/<id>/<id>.html, checkExport ok', async () => {
    for (const [folder, id] of [
      ['моя-дека', 'my-deck'],
      ['My_Deck', 'my-deck-2'],
    ] as const) {
      const temp = deckFixture({ slug: folder, id });
      const { deck, compiled } = await compileInline(temp.root);
      assertNoCompileErrors(compiled);
      // readDeck keeps the real folder name in `deck.slug`; the slug rule lives in exportDeck.
      expect(deck.slug, folder).toBe(folder);
      expect(deck.id, folder).toBe(id);

      const result = await exportDeck(deck, compiled, { targets: ['html'] });
      expect(result.slug, folder).toBe(id);
      expect(result.dir, folder).toBe(join(temp.root, 'export', id));
      expect(result.htmlPath, folder).toBe(join(result.dir, `${id}.html`));
      expect(existsSync(result.htmlPath!), folder).toBe(true);
      expect(result.checks?.ok, folder).toBe(true);
      expect(readText(result.htmlPath!)).toContain('<div class="reveal prs-slide">');
      expect(existsSync(join(temp.root, 'export', folder)), folder).toBe(false);
    }
  });

  it('негатив: папка и id не ASCII-slug → E302 с подсказкой задать ASCII id в deck.yaml; каталог экспорта не создан', async () => {
    for (const folder of ['моя-дека', 'Bad_Folder', 'with.dot']) {
      const temp = deckFixture({ slug: folder });
      const { deck, compiled } = await compileInline(temp.root);
      assertNoCompileErrors(compiled);

      const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
      expect(error, folder).toBeInstanceOf(PresentationError);
      const blocked = error as PresentationError;
      expect(blocked.code, folder).toBe('E302');
      expect(blocked.message, folder).toContain('ASCII');
      expect(blocked.message, folder).toContain('deck.yaml');
      // The hint names a concrete ASCII id example and the required slug shape.
      expect(blocked.message, folder).toContain('id: my-deck');
      expect(blocked.message, folder).toContain('^[a-z0-9]+(-[a-z0-9]+)*$');
      expect(blocked.details, folder).toMatchObject({ slug: folder, id: folder, pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' });
      expect(existsSync(join(temp.root, 'export')), folder).toBe(false);
      // The deck sources are intact.
      expect(existsSync(join(temp.root, 'slides', '01-intro.html')), folder).toBe(true);
      expect(existsSync(join(temp.root, 'deck.yaml')), folder).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// T1.10: B1 (targets/marker/staging), B2 (tokens from compiled), D9 (thumb), M3
// ---------------------------------------------------------------------------

/** Minimal PDF-like bytes: `countPdfPages` counts `/Type /Page` dictionaries. */
function pdfWithPages(pages: number): Buffer {
  return Buffer.from(
    `%PDF-1.4\n${Array.from({ length: pages }, (_, i) => `${i + 1} 0 obj\n<< /Type /Page >>\nendobj\n`).join('')}%%EOF\n`,
    'latin1',
  );
}

/** Fast fake PDF engine: returns a PDF with as many `/Type /Page` entries as slides. */
function fakePdfEngine(seen?: string[]): RenderEngine {
  return {
    pdf: async (htmls: readonly string[]) => {
      seen?.push(...htmls);
      return pdfWithPages(htmls.length);
    },
  } as unknown as RenderEngine;
}

describe('exportDeck: T1.10 B1 — очистка по targets, маркер, staging', () => {
  it('B1: full → pdf × 2 → html: pdf-цель не удаляет html/assets, повторный pdf не E302, чужие файлы целы', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const engine = fakePdfEngine();

    const full = await exportDeck(deck, compiled, { targets: ['html', 'pdf'], engine });
    expect(full.pages).toBe(3);
    expect(existsSync(join(full.dir, `${DECK_SLUG}.html`))).toBe(true);
    expect(existsSync(join(full.dir, `${DECK_SLUG}.pdf`))).toBe(true);
    const htmlBefore = readText(join(full.dir, `${DECK_SLUG}.html`));
    writeFileSync(join(full.dir, 'keep.txt'), 'mine\n', 'utf8');

    // `targets: ['pdf']` cleans only `<slug>.pdf`; html/assets from the full export survive.
    const pdf1 = await exportDeck(deck, compiled, { targets: ['pdf'], engine });
    expect(pdf1.htmlPath).toBeUndefined();
    expect(pdf1.pages).toBe(3);
    expect(readText(join(pdf1.dir, `${DECK_SLUG}.html`))).toBe(htmlBefore);
    expect(existsSync(join(pdf1.dir, 'assets', 'theme.css'))).toBe(true);
    expect(readFileSync(join(pdf1.dir, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(readFileSync(join(pdf1.dir, `${DECK_SLUG}.pdf`)).subarray(0, 5).toString('latin1')).toBe('%PDF-');

    // A second `['pdf']` export is accepted: the marker sees `<slug>.pdf` (no E302).
    const pdf2 = await exportDeck(deck, compiled, { targets: ['pdf'], engine });
    expect(pdf2.pages).toBe(3);
    expect(readText(join(pdf2.dir, `${DECK_SLUG}.html`))).toBe(htmlBefore);
    expect(readFileSync(join(pdf2.dir, 'keep.txt'), 'utf8')).toBe('mine\n');

    // html again: the PDF of the other target stays, html/assets are replaced, keep survives.
    const htmlAgain = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(htmlAgain.checks?.ok).toBe(true);
    expect(existsSync(join(htmlAgain.dir, `${DECK_SLUG}.pdf`))).toBe(true);
    expect(readFileSync(join(htmlAgain.dir, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(htmlAgain.assets.some((asset) => asset.target === `${DECK_SLUG}.pdf`)).toBe(true);
    expect(htmlAgain.assets.find((asset) => asset.target === 'keep.txt')).toMatchObject({ kind: 'other', bytes: 5 });
    expect(existsSync(join(htmlAgain.dir, '.prs-export-staging'))).toBe(false);
  });

  it('B1: маркер предыдущего экспорта — любой из <slug>.html, <slug>.pdf, deck.json; assets-only/keep-only — E302', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const engine = fakePdfEngine();

    // `<slug>.pdf` alone is a previous export: pdf-only retry works.
    const pdfOnly = join(temp.base, 'pdf-only');
    mkdirSync(pdfOnly, { recursive: true });
    writeFileSync(join(pdfOnly, `${DECK_SLUG}.pdf`), '%PDF-old', 'utf8');
    const pdfResult = await exportDeck(deck, compiled, { targets: ['pdf'], engine, outDir: pdfOnly });
    expect(pdfResult.pages).toBe(3);
    expect(existsSync(join(pdfOnly, 'assets'))).toBe(false);
    expect(readFileSync(join(pdfOnly, `${DECK_SLUG}.pdf`)).subarray(0, 5).toString('latin1')).toBe('%PDF-');

    // `deck.json` alone is a previous export too; an html export replaces html/assets but
    // leaves `deck.json` (it belongs to the manifest target, not requested here).
    const manifestOnly = join(temp.base, 'manifest-only');
    mkdirSync(manifestOnly, { recursive: true });
    writeFileSync(join(manifestOnly, 'deck.json'), '{"old":true}\n', 'utf8');
    const htmlResult = await exportDeck(deck, compiled, { targets: ['html'], outDir: manifestOnly });
    expect(htmlResult.checks?.ok).toBe(true);
    expect(readText(join(manifestOnly, 'deck.json'))).toBe('{"old":true}\n');
    expect(existsSync(join(manifestOnly, 'assets', 'theme.css'))).toBe(true);

    // assets-only (no marker file) and a single foreign file are still refused untouched.
    const assetsOnly = join(temp.base, 'only-assets');
    mkdirSync(join(assetsOnly, 'assets'), { recursive: true });
    writeFileSync(join(assetsOnly, 'assets', 'keep.txt'), 'keep', 'utf8');
    await expect(exportDeck(deck, compiled, { targets: ['html'], outDir: assetsOnly })).rejects.toMatchObject({ code: 'E302' });
    expect(readFileSync(join(assetsOnly, 'assets', 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(join(assetsOnly, `${DECK_SLUG}.html`))).toBe(false);

    const foreignOnly = join(temp.base, 'only-keep');
    mkdirSync(foreignOnly, { recursive: true });
    writeFileSync(join(foreignOnly, 'keep.txt'), 'foreign', 'utf8');
    await expect(exportDeck(deck, compiled, { targets: ['html'], outDir: foreignOnly })).rejects.toMatchObject({ code: 'E302' });
    expect(readFileSync(join(foreignOnly, 'keep.txt'), 'utf8')).toBe('foreign');
  });

  it('B1: неудачный ре-экспорт (E304 на шрифте) оставляет прошлый экспорт целым; повторный успешный — ok; свежий неудачный не оставляет каталога', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const first = await exportDeck(deck, compiled, { targets: ['html'] });
    const hashes = Object.fromEntries(first.assets.map((asset) => [asset.target, sha(readFileSync(join(first.dir, asset.target)))]));
    writeFileSync(join(first.dir, 'keep.txt'), 'mine\n', 'utf8');
    const htmlBefore = readText(join(first.dir, `${DECK_SLUG}.html`));

    const missingFace = {
      family: 'Broken',
      file: join(temp.base, 'no-such-font.woff2'),
      weight: '400',
      style: 'normal' as const,
    };
    const failure = await exportDeck(deck, compiled, { targets: ['html'], fonts: { faces: [missingFace] } }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(PresentationError);
    expect((failure as PresentationError).code).toBe('E304');
    expect((failure as PresentationError).message).toContain('Шрифт');

    // The previous export is byte-intact: html, theme, assets, fonts, foreign keep.txt;
    // no staging directory and no half-written font/theme from the failed attempt.
    expect(readText(join(first.dir, `${DECK_SLUG}.html`))).toBe(htmlBefore);
    expect(readFileSync(join(first.dir, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(existsSync(join(first.dir, '.prs-export-staging'))).toBe(false);
    expect(existsSync(join(first.dir, 'assets', 'fonts', 'no-such-font.woff2'))).toBe(false);
    for (const asset of first.assets) {
      expect(sha(readFileSync(join(first.dir, asset.target))), asset.target).toBe(hashes[asset.target]);
    }

    // Retry with valid fonts succeeds and still preserves keep.txt.
    const retry = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(retry.checks?.ok).toBe(true);
    expect(readFileSync(join(retry.dir, 'keep.txt'), 'utf8')).toBe('mine\n');
    expect(readText(join(retry.dir, `${DECK_SLUG}.html`))).toBe(htmlBefore);
    for (const asset of first.assets) {
      expect(sha(readFileSync(join(retry.dir, asset.target))), asset.target).toBe(hashes[asset.target]);
    }

    // A fresh failed export leaves no export folder behind (staging is discarded).
    const fresh = deckFixture({ slug: 'fresh-fail' });
    const freshCompiled = await compileInline(fresh.root);
    assertNoCompileErrors(freshCompiled.compiled);
    const freshError = await exportDeck(freshCompiled.deck, freshCompiled.compiled, {
      targets: ['html'],
      fonts: { faces: [{ ...missingFace, file: join(fresh.base, 'absent.woff2') }] },
    }).catch((e: unknown) => e);
    expect((freshError as PresentationError).code).toBe('E304');
    expect(existsSync(join(fresh.root, 'export', 'fresh-fail'))).toBe(false);
  });
});

describe('exportDeck: T1.10 B2 — токены из compiled (fallback при E219)', () => {
  it('E219 + allowErrors: невалидный override не попадает ни в theme.css, ни в PDF; слайды собраны на fallback', async () => {
    const badTokens = '.prs-slide {\n  --prs-color-accent: blue;\n}\n';
    const temp = deckFixture({ slug: 'bad-tokens', tokensCss: badTokens });
    const { deck, compiled } = await compileInline(temp.root);
    expect(compiled.errors.map((error) => error.code)).toEqual(['E219']);
    expect(compiled.deckTokensCss).toBeUndefined();
    expect(compiled.slides).toHaveLength(3);

    const seen: string[] = [];
    const result = await exportDeck(deck, compiled, { targets: ['html', 'pdf'], engine: fakePdfEngine(seen), allowErrors: true });
    const theme = readText(join(result.dir, 'assets/theme.css'));
    expect(theme).not.toContain('--prs-color-accent: blue');
    // No layer 6 at all: the invalid deck override is never injected.
    expect(theme).not.toContain('/* Layer 6: theme/tokens.css of the deck');
    // Bundle defaults (fallback) are still the theme.
    expect(theme).toContain('--prs-color-accent: #2563eb;');
    // PDF: no `prs-export-deck-tokens` style and no invalid value in any slide document.
    expect(seen).toHaveLength(3);
    for (const html of seen) {
      expect(html).not.toContain('prs-export-deck-tokens');
      expect(html).not.toContain('--prs-color-accent: blue');
    }
  });

  it('валидный override — как раньше (слой 6 и PDF-стиль); токены берутся из compiled, а не с диска', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    expect(compiled.deckTokensCss).toBe(DECK_TOKENS);
    // Change theme/tokens.css on disk AFTER compile: the export must not re-read it.
    writeFileSync(join(temp.root, 'theme', 'tokens.css'), '.prs-slide {\n  --prs-color-accent: #ff0000;\n}\n', 'utf8');

    const seen: string[] = [];
    const result = await exportDeck(deck, compiled, { targets: ['html', 'pdf'], engine: fakePdfEngine(seen) });
    const theme = readText(join(result.dir, 'assets/theme.css'));
    expect(theme).toContain('/* Layer 6: theme/tokens.css of the deck');
    expect(theme).toContain('--prs-color-accent: #7c3aed;');
    expect(theme).not.toContain('--prs-color-accent: #ff0000;');
    expect(seen).toHaveLength(3);
    for (const html of seen) {
      expect(html).toContain('prs-export-deck-tokens');
      expect(html).toContain('--prs-color-accent: #7c3aed;');
      expect(html).not.toContain('#ff0000');
    }
  });
});

describe('exportDeck: T1.10 D9 — thumb без файла удаляется из экспортного deck.json', () => {
  it('D9: миниатюр нет → все thumb удалены, warnings на каждую, thumbnails/ не создан', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const manifest = buildManifest(deck, compiled);
    expect(manifest.slides_detail.map((slide) => slide.thumb)).toEqual(['thumbnails/01.png', 'thumbnails/02.png', 'thumbnails/03.png']);
    const manifestBefore = JSON.stringify(manifest);

    const result = await exportDeck(deck, compiled, { targets: ['html'], manifest });
    expect(result.checks?.ok).toBe(true);
    // The passed manifest object is not mutated: pruning happens on a private copy.
    expect(JSON.stringify(manifest)).toBe(manifestBefore);
    expect(manifest.slides_detail.every((slide) => typeof slide.thumb === 'string')).toBe(true);
    const onDisk = JSON.parse(readText(join(result.dir, 'deck.json'))) as { slides_detail: Array<Record<string, unknown>> };
    expect(onDisk.slides_detail).toHaveLength(3);
    expect(onDisk.slides_detail.every((slide) => !('thumb' in slide))).toBe(true);
    expect(result.warnings).toHaveLength(3);
    expect(result.warnings[0]).toContain('thumbnails/01.png');
    expect(result.warnings[0]).toContain('thumb');
    expect(result.warnings.join('\n')).toContain('thumbnails/03.png');
    expect(existsSync(join(result.dir, 'thumbnails'))).toBe(false);
  });

  it('D9: частично — существующие миниатюры сохраняют thumb, отсутствующие теряют ключ; warning только про отсутствующие', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    mkdirSync(join(temp.root, 'thumbnails'), { recursive: true });
    writeFileSync(join(temp.root, 'thumbnails', '01.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
    const manifest = buildManifest(deck, compiled);

    const result = await exportDeck(deck, compiled, { targets: ['html'], manifest });
    const onDisk = JSON.parse(readText(join(result.dir, 'deck.json'))) as { slides_detail: Array<{ id: string; thumb?: string }> };
    expect(onDisk.slides_detail[0]!.thumb).toBe('thumbnails/01.png');
    expect('thumb' in onDisk.slides_detail[1]!).toBe(false);
    expect('thumb' in onDisk.slides_detail[2]!).toBe(false);
    expect(result.warnings).toHaveLength(2);
    expect(result.warnings.join('\n')).toContain('thumbnails/02.png');
    expect(result.warnings.join('\n')).not.toContain('thumbnails/01.png');
    expect(existsSync(join(result.dir, 'thumbnails', '01.png'))).toBe(true);
    expect(existsSync(join(result.dir, 'thumbnails', '02.png'))).toBe(false);
  });

  it('D9: все миниатюры на месте → deck.json равен manifest, warnings пуст', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    mkdirSync(join(temp.root, 'thumbnails'), { recursive: true });
    for (const name of ['01', '02', '03']) {
      writeFileSync(join(temp.root, 'thumbnails', `${name}.png`), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, Number(name)]));
    }
    const manifest = buildManifest(deck, compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'], manifest });
    expect(JSON.parse(readText(join(result.dir, 'deck.json')))).toEqual(manifest);
    expect(result.warnings).toEqual([]);
    expect(existsSync(join(result.dir, 'thumbnails', '03.png'))).toBe(true);
  });
});

describe('exportDeck: T1.10 M3 — строковые аргументы CSS image-функций', () => {
  const IMG_SOURCE = `---
id: bg
layout: free
title: CSS image-set
---
<style>
.slide-bg { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background-image: image-set("../assets/bg.svg" 1x); }
</style>
<div data-id="bg" class="slide-bg"></div>
<div data-id="dot" style="position: absolute; left: 100px; top: 100px; width: 32px; height: 32px; background-image: -webkit-image-set('../assets/nested/dot.svg' 1x)"></div>
`;

  it('позитив: image-set("-webkit-image-set") c ../assets/…: ассеты скопированы, HTML переписан на assets/img/…, checkExport ok', async () => {
    const temp = deckFixture({ slug: 'css-fn', slides: [IMG_SOURCE], assets: { 'bg.svg': PIC_SVG, 'nested/dot.svg': DOT_SVG } });
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const result = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(result.checks?.ok).toBe(true);
    expect(result.checks?.violations).toEqual([]);
    expect(existsSync(join(result.dir, 'assets/img/bg.svg'))).toBe(true);
    expect(existsSync(join(result.dir, 'assets/img/nested/dot.svg'))).toBe(true);
    const html = readText(result.htmlPath!);
    expect(html).toContain('image-set("assets/img/bg.svg" 1x)');
    expect(html).toContain("-webkit-image-set('assets/img/nested/dot.svg' 1x)");
    expect(html).not.toContain('../assets/');
  });

  it('негатив: внешний URL в image-set внутри <style> → E301 external-url с позицией (validate отклоняет его E214)', async () => {
    const source = `---
id: bg
layout: free
title: Внешний image-set
---
<style>
.slide-bg { position: absolute; left: 0; top: 0; width: 1920px; height: 1080px; background-image: image-set("https://cdn.example/a.png" 1x); }
</style>
<div data-id="bg" class="slide-bg"></div>
`;
    const temp = deckFixture({ slug: 'remote-image-set', slides: [source] });
    // `validate` reports the same resource as E214; compile without it to exercise checkExport.
    const { deck, compiled } = await compileInline(temp.root, { validate: () => undefined });
    assertNoCompileErrors(compiled);
    const error = await exportDeck(deck, compiled, { targets: ['html'] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    const blocked = error as PresentationError;
    expect(blocked.code).toBe('E301');
    expect(blocked.details?.violations).toEqual([
      expect.objectContaining({ kind: 'external-url', file: 'remote-image-set.html', value: 'https://cdn.example/a.png' }),
    ]);
    const violation = (blocked.details?.violations as Array<{ line: number; column: number }>)[0]!;
    expect(violation.line).toBeGreaterThan(0);
    expect(violation.column).toBeGreaterThan(0);
    expect(blocked.message).toContain('https://cdn.example/a.png');
  });
});

describe('exportDeck: m8 — symlink/junction в outDir и очистке', () => {
  it('junction outDir → <deck>/slides, корень деки или несуществующий путь под ссылкой → E302; исходники целы', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const slidesBefore = readText(join(temp.root, 'slides', '01-intro.html'));
    const slidesLink = join(temp.base, 'link-to-slides');
    symlinkSync(join(temp.root, 'slides'), slidesLink, 'junction');
    const rootLink = join(temp.base, 'link-to-root');
    symlinkSync(temp.root, rootLink, 'junction');
    const baseLink = join(temp.base, 'link-to-base');
    symlinkSync(temp.base, baseLink, 'junction');

    for (const outDir of [slidesLink, join(slidesLink, 'nested', 'out'), rootLink, join(rootLink, 'slides'), baseLink]) {
      await expect(exportDeck(deck, compiled, { targets: ['html'], outDir }), outDir).rejects.toMatchObject({ code: 'E302' });
    }
    // The junction targets stay untouched: no export files leaked into slides/ or the deck.
    expect(readText(join(temp.root, 'slides', '01-intro.html'))).toBe(slidesBefore);
    expect(existsSync(join(temp.root, 'slides', 'assets'))).toBe(false);
    expect(existsSync(join(slidesLink, `${DECK_SLUG}.html`))).toBe(false);
    expect(existsSync(join(temp.root, 'export'))).toBe(false);
  });

  it('запись очистки — junction на внешний каталог: цель цела, ссылка снята, экспорт пересобран заново', async () => {
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const first = await exportDeck(deck, compiled, { targets: ['html'] });
    // Replace the export-owned assets/ with a junction to an external directory.
    rmSync(join(first.dir, 'assets'), { recursive: true, force: true });
    const external = join(temp.base, 'external-assets');
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, 'keep.txt'), 'external\n', 'utf8');
    symlinkSync(external, join(first.dir, 'assets'), 'junction');
    expect(lstatSync(join(first.dir, 'assets')).isSymbolicLink()).toBe(true);

    const second = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(second.checks?.ok).toBe(true);
    // The junction was unlinked itself, never followed: external keep.txt is intact and
    // nothing was written through the link; a real assets/ directory is in place again.
    expect(readFileSync(join(external, 'keep.txt'), 'utf8')).toBe('external\n');
    expect(existsSync(join(external, 'theme.css'))).toBe(false);
    expect(existsSync(join(external, 'img'))).toBe(false);
    expect(lstatSync(join(second.dir, 'assets')).isSymbolicLink()).toBe(false);
    expect(existsSync(join(second.dir, 'assets', 'theme.css'))).toBe(true);
    expect(existsSync(join(second.dir, 'assets', 'keep.txt'))).toBe(false);
  });

  it('Windows: default outDir в другом регистре (EXPORT/<slug>) допустим и ведёт в export/<slug>', async () => {
    if (process.platform !== 'win32') return;
    const temp = deckFixture();
    const { deck, compiled } = await compileInline(temp.root);
    assertNoCompileErrors(compiled);
    const alt = join(temp.root, 'EXPORT', DECK_SLUG);
    const result = await exportDeck(deck, compiled, { targets: ['html'], outDir: alt });
    expect(result.dir).toBe(alt);
    expect(existsSync(join(temp.root, 'export', DECK_SLUG, `${DECK_SLUG}.html`))).toBe(true);
    // A subsequent default export reuses the same directory (canonical, case-insensitive).
    const again = await exportDeck(deck, compiled, { targets: ['html'] });
    expect(again.checks?.ok).toBe(true);
    expect(readText(join(again.dir, `${DECK_SLUG}.html`))).toBe(readText(join(result.dir, `${DECK_SLUG}.html`)));
  });
});
