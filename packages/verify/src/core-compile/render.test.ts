import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  STATIC_STYLE_IDS,
  compileDeck,
  effectiveTransition,
  katexCss,
  loadBaseCss,
  loadDefaultTokensCss,
  loadLayoutsCss,
  notesAside,
  parseSlide,
  renderRevealSection,
  renderStatic,
  sectionAttrs,
  transformSlide,
} from '@prs/core';

import { BULLETS_SOURCE, CODE_SOURCE, FREE_SOURCE, MATH_SOURCE, deck, slide } from './fixture';

// T1.8: the inline `render.test.ts` snapshots live in `golden/inline/`; the top-level
// `snapshots/golden/<layout>.{static,reveal}.html` belong to the fixture decks (golden.test.ts).
const GOLDEN = resolve(import.meta.dirname, '../../snapshots/golden/inline');
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1';

/**
 * Snapshot helper. `UPDATE_SNAPSHOTS=1 pnpm exec vitest run <file>` rewrites the
 * golden files; otherwise the test compares byte for byte (and re-reads the file
 * to make sure what is on disk equals what was rendered). A missing golden file
 * is a test failure — it is never created silently, only with `UPDATE_SNAPSHOTS=1`.
 */
function snapshotFile(file: string, actual: string): void {
  if (UPDATE) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, actual, 'utf8');
  }
  const expected = readFileSync(file, 'utf8');
  expect(actual).toBe(expected);
  expect(readFileSync(file, 'utf8')).toBe(expected);
  expect(actual).not.toContain('\r');
}

function snapshot(name: string, actual: string): void {
  snapshotFile(resolve(GOLDEN, name), actual);
}

async function bodyOf(source: string, layout: string): Promise<string> {
  const parsed = parseSlide(source, { file: 'slides/01-test.html' });
  return (await transformSlide({ parsed, layout, tokens: {}, svg: new Map(), imageSizes: new Map(), deckRoot: process.cwd() })).body;
}

const DECK_TOKENS = '.prs-slide {\n  --prs-color-accent: #0a7d32;\n}\n';

describe('render/static: слои стилей по ADR-06', () => {
  it('порядок: fonts → default tokens → base → layouts → katex → tokens.css деки последним → <style> слайда', async () => {
    const html = renderStatic(slide(FREE_SOURCE), await bodyOf(MATH_SOURCE, 'free'), {
      deckTokens: DECK_TOKENS,
      fontsBaseUrl: 'file:///fonts',
      style: '[data-id="box"] { outline: none; }',
    });
    const order = [
      STATIC_STYLE_IDS.fonts,
      STATIC_STYLE_IDS.tokens,
      STATIC_STYLE_IDS.base,
      STATIC_STYLE_IDS.layouts,
      STATIC_STYLE_IDS.katex,
      STATIC_STYLE_IDS.deckTokens,
      STATIC_STYLE_IDS.style,
    ].map((id) => html.indexOf(`<style id="${id}">`));
    for (const i of order) expect(i).toBeGreaterThanOrEqual(0);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const head = html.slice(0, html.indexOf('</head>'));
    expect(head).not.toContain('<body');
    expect(head).toContain(loadDefaultTokensCss().trim());
    expect(head).toContain(loadBaseCss().trim());
    expect(head).toContain(loadLayoutsCss().trim());
    expect(head).toContain('--prs-color-accent: #0a7d32');
    expect(head).toContain('KaTeX_Main');
    expect(head).toContain('url("file:///fonts/inter-latin-wght-normal.woff2")');
  });

  it('автономный документ: doctype, meta, title, .prs-slide с data-slide-id/data-layout, KaTeX CSS только при формулах', async () => {
    const plain = renderStatic(slide(BULLETS_SOURCE), await bodyOf(BULLETS_SOURCE, 'bullets'));
    expect(plain.startsWith('<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>Почему двоичный поиск</title>\n')).toBe(true);
    expect(plain).toContain('<div class="prs-slide" data-slide-id="bullets" data-layout="bullets" data-index="0">');
    expect(plain).not.toContain('<style id="prs-katex">');
    expect(plain).not.toContain('<style id="prs-deck-tokens">');
    expect(plain).not.toContain('<style id="prs-slide-style">');
    expect(plain).not.toContain('file://');
    expect(plain.endsWith('</div>\n</body>\n</html>\n')).toBe(true);
    const math = renderStatic(slide(MATH_SOURCE), await bodyOf(MATH_SOURCE, 'free'));
    expect(math).toContain('<style id="prs-katex">');
    expect(math).toContain('url(file://');
    expect(math).toContain('class="katex-display"');
  });

  it('free-слайд — со своим <style>; без опции — из <style> исходника', async () => {
    const html = renderStatic(slide(FREE_SOURCE), '<p data-id="p1">x</p>');
    expect(html).toContain('<style id="prs-slide-style">\n[data-id="box"]');
    expect(html).toContain('data-layout="free"');
    expect(html).not.toContain('<style>\n  [data-id="box"]');
  });

  it('katexCss переписывает url(fonts/…), fontsBaseUrl без слеша в конце', () => {
    const css = katexCss('https://x/fonts/');
    expect(css).toContain('url(https://x/fonts/KaTeX_Main-Regular.woff2)');
    expect(css).toContain('url(https://x/fonts/KaTeX_Main-Regular.woff2) format("woff2")');
    expect(css).not.toContain('url(fonts/');
    expect(css).not.toContain('url(fonts');
    // M4: only woff2 sources are kept (woff/ttf fallbacks would point to files
    // that the engine's build fonts dir and a built slide do not have).
    expect(css).not.toContain('.woff)');
    expect(css).not.toContain('.ttf)');
    expect(css.match(/url\(https:\/\/x\/fonts\/[^)]+\.woff2\)/g)).toHaveLength(20);
  });

  it('assetsBaseUrl переписывает img src: file:// для движка, ../assets для build; без опции — канонический ../assets', () => {
    const body = '<p data-id="p"><img data-id="i" src="../assets/a%20b.png?v=1#frag" alt=""></p>';
    const engineHtml = renderStatic(slide(FREE_SOURCE), body, { assetsBaseUrl: 'file:///deck/assets' });
    expect(engineHtml).toContain('src="file:///deck/assets/a%20b.png"');
    expect(engineHtml).not.toContain('?v=1');
    const buildHtml = renderStatic(slide(FREE_SOURCE), body, { assetsBaseUrl: '../assets' });
    expect(buildHtml).toContain('src="../assets/a%20b.png"');
    expect(buildHtml).not.toContain('file://');
    const canonical = renderStatic(slide(FREE_SOURCE), body);
    expect(canonical).toContain('src="../assets/a%20b.png?v=1#frag"');
    // Foreign images (never produced by the compiler) are left untouched.
    const foreign = renderStatic(slide(FREE_SOURCE), '<img src="https://x.y/a.png" alt="">', { assetsBaseUrl: '../assets' });
    expect(foreign).toContain('src="https://x.y/a.png"');
  });

  it('T1.11 M2/M3: assetsBaseUrl переписывает CSS url() в <style> и inline style (URL(, u\\72l() — file:// для движка, ../assets для build; не-asset URL не тронуты', async () => {
    const style = [
      '.bg { background: URL(../assets/bg.svg) center / cover; }',
      '.dot { background-image: u\\72l("../assets/nested/dot.svg"); }',
      '.frag { fill: url(#grad); }',
      '.data { background: url(data:image/png;base64,AAA); }',
      '.remote { background: url(https://cdn.example/x.png); }',
    ].join('\n');
    const body =
      '<div data-id="bg" style="position: absolute; left: 0; top: 0; width: 10px; height: 10px; background: URL(\'../assets/bg.svg\')"></div>';
    const engineHtml = renderStatic(slide(FREE_SOURCE), body, { assetsBaseUrl: 'file:///deck/assets', style });
    expect(engineHtml).toContain('background: URL(file:///deck/assets/bg.svg) center / cover;');
    expect(engineHtml).toContain('background-image: u\\72l("file:///deck/assets/nested/dot.svg");');
    expect(engineHtml).toContain("style=\"position: absolute; left: 0; top: 0; width: 10px; height: 10px; background: URL('file:///deck/assets/bg.svg')\"");
    // Non-asset CSS URLs are left as authored.
    expect(engineHtml).toContain('fill: url(#grad);');
    expect(engineHtml).toContain('url(data:image/png;base64,AAA)');
    expect(engineHtml).toContain('url(https://cdn.example/x.png)');

    const buildHtml = renderStatic(slide(FREE_SOURCE), body, { assetsBaseUrl: '../assets', style });
    expect(buildHtml).toContain('background: URL(../assets/bg.svg) center / cover;');
    expect(buildHtml).toContain('background-image: u\\72l("../assets/nested/dot.svg");');
    expect(buildHtml).toContain("background: URL('../assets/bg.svg')");
    expect(buildHtml).not.toContain('file://');

    // Without assetsBaseUrl the canonical deck-relative form stays byte-for-byte.
    const canonical = renderStatic(slide(FREE_SOURCE), body, { style });
    expect(canonical).toContain('background: URL(../assets/bg.svg) center / cover;');
    expect(canonical).toContain('background-image: u\\72l("../assets/nested/dot.svg");');
    expect(canonical).toContain("background: URL('../assets/bg.svg')");
  });

  it('M1: :root из tokens.css деки нормализуется в .prs-slide в слое prs-deck-tokens', () => {
    const html = renderStatic(slide(BULLETS_SOURCE), '<p data-id="p">x</p>', {
      deckTokens: ':root {\n  --prs-color-accent: #ff0000;\n}\n',
    });
    expect(html).toContain('<style id="prs-deck-tokens">\n.prs-slide {\n  --prs-color-accent: #ff0000;\n}\n</style>');
    expect(html.slice(html.indexOf('<style id="prs-deck-tokens">'))).not.toContain(':root');
    // `.prs-slide` passes through untouched; both blocks keep their cascade order.
    const passthrough = renderStatic(slide(BULLETS_SOURCE), '<p data-id="p">x</p>', {
      deckTokens: '.prs-slide { --prs-color-accent: #00ff00; }\n',
    });
    expect(passthrough).toContain('id="prs-deck-tokens">\n.prs-slide { --prs-color-accent: #00ff00; }');
  });
});

describe('render/reveal: секция показа', () => {
  it('<section class="prs-slide" data-id data-layout data-transition> + body + <aside class="notes">', async () => {
    const s = slide(BULLETS_SOURCE, 4);
    const html = renderRevealSection(s, await bodyOf(BULLETS_SOURCE, 'bullets'));
    expect(html.startsWith('<section class="prs-slide" data-id="bullets" data-layout="bullets" data-transition="fade">\n')).toBe(true);
    expect(html).toContain('<ul data-slot="bullets" data-id="points">');
    expect(html).not.toContain('<div data-slot');
    expect(html).toContain('<aside class="notes">\nСпросить: что будет при пустом массиве?\n</aside>\n</section>\n');
    expect(html).not.toContain('class="fragment"');
  });

  it('без transition/notes — атрибутов и aside нет; free — <style> внутри секции; canvas:false убирает класс', async () => {
    const s = slide(MATH_SOURCE);
    expect(sectionAttrs(s)).toBe('class="prs-slide" data-id="math" data-layout="free"');
    expect(sectionAttrs(s, false)).toBe('data-id="math" data-layout="free"');
    const html = renderRevealSection(slide(FREE_SOURCE), '<div data-id="box">Блок</div>');
    expect(html).toContain('<style>\n[data-id="box"] {');
    expect(html).not.toContain('<aside');
    expect(notesAside('   ')).toBe('');
    expect(notesAside('<b> &')).toBe('<aside class="notes">\n&lt;b&gt; &amp;\n</aside>');
  });

  it('T1.9 п.4: transition из deck.yaml (deck.transition) применяется, если у слайда нет своего; свой важнее; без обоих атрибута нет', async () => {
    const noOwn = slide(MATH_SOURCE); // у слайда transition нет
    const own = slide(BULLETS_SOURCE); // transition: fade
    const code = slide(CODE_SOURCE); // transition нет

    // Нет ни своего, ни deck default → data-transition не ставится (reveal.js берёт
    // transition из runtime-конфига, по умолчанию `slide`).
    expect(sectionAttrs(noOwn)).toBe('class="prs-slide" data-id="math" data-layout="free"');
    expect(sectionAttrs(code)).not.toContain('data-transition');
    expect(renderRevealSection(noOwn, '<p data-id="p">x</p>')).not.toContain('data-transition');

    // deck default применяется к слайду без своего transition.
    expect(sectionAttrs(noOwn, true, 'fade')).toBe('class="prs-slide" data-id="math" data-layout="free" data-transition="fade"');
    expect(renderRevealSection(noOwn, '<p data-id="p">x</p>', { deckTransition: 'zoom' })).toMatch(
      /^<section class="prs-slide" data-id="math" data-layout="free" data-transition="zoom">/,
    );
    // Свой transition слайда важнее deck default (в т.ч. явный `none`).
    expect(sectionAttrs(own, true, 'zoom')).toBe('class="prs-slide" data-id="bullets" data-layout="bullets" data-transition="fade"');
    const ownNone = slide(MATH_SOURCE.replace('title: Формулы', 'title: Формулы\ntransition: none'));
    expect(ownNone.transition).toBe('none');
    expect(sectionAttrs(ownNone, true, 'zoom')).toBe('class="prs-slide" data-id="math" data-layout="free" data-transition="none"');
    expect(effectiveTransition(ownNone, 'zoom')).toBe('none');
    expect(effectiveTransition(noOwn)).toBeUndefined();
    expect(effectiveTransition(noOwn, 'fade')).toBe('fade');
    expect(effectiveTransition(own, 'zoom')).toBe('fade');
    expect(effectiveTransition(noOwn, 'none')).toBe('none');

    // compileDeck: transition из LoadedDeck (deck.yaml) доходит до revealHtml; свой у
    // слайда важнее; без deck default атрибута нет.
    const withDefault = await compileDeck(
      { ...deck(process.cwd(), [slide(MATH_SOURCE), slide(BULLETS_SOURCE, 1, 'slides/02-bullets.html')]), transition: 'zoom' },
      { measure: false },
    );
    expect(withDefault.errors).toEqual([]);
    expect(withDefault.slides[0]!.revealHtml).toMatch(
      /^<section class="prs-slide" data-id="math" data-layout="free" data-transition="zoom">/,
    );
    expect(withDefault.slides[1]!.revealHtml).toMatch(
      /^<section class="prs-slide" data-id="bullets" data-layout="bullets" data-transition="fade">/,
    );
    const withoutDefault = await compileDeck(deck(process.cwd(), [slide(MATH_SOURCE)]), { measure: false });
    expect(withoutDefault.errors).toEqual([]);
    expect(withoutDefault.slides[0]!.revealHtml).not.toContain('data-transition');
  });
});

describe('снимки golden (детерминированные)', () => {
  it('bullets.static.html', async () => {
    snapshot('bullets.static.html', renderStatic(slide(BULLETS_SOURCE), await bodyOf(BULLETS_SOURCE, 'bullets')));
  });

  it('bullets.reveal.html', async () => {
    snapshot('bullets.reveal.html', renderRevealSection(slide(BULLETS_SOURCE), await bodyOf(BULLETS_SOURCE, 'bullets')));
  });

  it('два рендера подряд байт-в-байт', async () => {
    const body = await bodyOf(BULLETS_SOURCE, 'bullets');
    expect(renderStatic(slide(BULLETS_SOURCE), body)).toBe(renderStatic(slide(BULLETS_SOURCE), await bodyOf(BULLETS_SOURCE, 'bullets')));
  });

  it('снимок без golden-файла падает и не создаёт его молча; создание — только при UPDATE_SNAPSHOTS=1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prs-snapshot-'));
    const missing = join(dir, 'missing.static.html');
    try {
      if (UPDATE) {
        snapshotFile(missing, 'x');
        expect(existsSync(missing)).toBe(true);
      } else {
        expect(() => snapshotFile(missing, 'x')).toThrow();
        expect(existsSync(missing)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fixture: LoadedSlide', () => {
  it('slideFromParsed сохраняет notes/transition/fragments', () => {
    const s = slide(BULLETS_SOURCE);
    expect(s.hasNotes).toBe(true);
    expect(s.transition).toBe('fade');
    expect(s.fragments).toBe(0);
  });
});
