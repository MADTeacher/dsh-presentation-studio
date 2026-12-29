import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  buildMermaidConfig,
  BUILD_DIR,
  ERROR_CODES,
  PresentationError,
  buildDeck,
  compileDeck,
  createEngine,
  getLayout,
  mermaidCacheKey,
  mermaidPackageVersion,
  parseSlide,
  readDeck,
  slideFromParsed,
  toPosix,
  validateSlide,
  writeSlide,
  type ErrorCode,
  type Issue,
  type LoadedSlide,
  type RenderEngine,
} from '@prs/core';

import {
  BULLETS_SOURCE,
  CODE_SOURCE,
  FLOWCHART,
  MATH_SOURCE,
  MERMAID_SOURCE,
  STEPS_EXAMPLE,
  STEPS_SOURCE,
  deck,
  png2x1,
  slide,
} from './fixture';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

let engine: RenderEngine;
beforeAll(() => {
  engine = createEngine();
});
afterAll(async () => {
  await engine.close();
});

/** Temporary deck on disk: `deck.yaml`, slides, optional `theme/tokens.css`. */
function makeDeck(slides: Record<string, string>, tokens?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'prs-deck-'));
  writeFileSync(join(root, 'deck.yaml'), 'id: test-deck\ntitle: Тест\n');
  mkdirSync(join(root, 'slides'));
  for (const [name, source] of Object.entries(slides)) writeFileSync(join(root, 'slides', name), source);
  if (tokens) {
    mkdirSync(join(root, 'theme'));
    writeFileSync(join(root, 'theme', 'tokens.css'), tokens);
  }
  return root;
}

describe('compileDeck: Mermaid через движок', () => {
  it('flowchart → SVG инлайн в <figure class="prs-diagram">, id детерминированы (два вызова идентичны)', async () => {
    const d = deck(process.cwd(), [slide(MERMAID_SOURCE)]);
    const first = await compileDeck(d, { engine, measure: false });
    const second = await compileDeck(d, { engine, measure: false });
    expect(first.errors).toEqual([]);
    const html = first.slides[0]!.staticHtml!;
    expect(html).toContain('<figure data-id="flow" data-slot="diagram" class="prs-diagram">');
    expect(html).toContain('id="prs-svg-flow"');
    expect(html).toContain('Начало');
    expect(html).toContain('data-mermaid-version="13.0.0"');
    expect(html).not.toContain('<pre class="mermaid"');
    expect(html).not.toContain('prs-mermaid-0');
    expect(html).not.toMatch(/id="d-[A-Za-z0-9]+"|datablock|flowchart-[A-Z]/);
    expect(html).not.toContain('mermaid.min.js');
    expect(first.slides[0]!.revealHtml).toContain('prs-svg-flow');
    expect(first.slides[0]!.staticHtml).toBe(second.slides[0]!.staticHtml);
    expect(first.mermaid).toMatchObject({ rendered: 1, cached: 0, version: '13.0.0' });
  });

  it('кэш build/mermaid/<sha256>.svg: второй прогон из кэша, SVG идентичен', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prs-cache-'));
    const d = deck(root, [slide(MERMAID_SOURCE)]);
    const cacheDir = join(root, 'build', 'mermaid');
    const first = await compileDeck(d, { engine, measure: false, mermaidCacheDir: cacheDir });
    const files = readdirSync(cacheDir);
    expect(files).toHaveLength(1);
    const config = buildMermaidConfig(first.tokens);
    expect(files[0]).toMatch(/^[0-9a-f]{64}\.svg$/);
    const diagram = 'flowchart LR\n  A[Начало] --> B{Условие?}\n  B -- да --> C[Действие]';
    expect(files[0]).toBe(`${mermaidCacheKey(diagram, config)}.svg`);
    expect(mermaidCacheKey(diagram, config)).toBe(mermaidCacheKey(diagram, config));
    expect(mermaidCacheKey(diagram, config)).not.toBe(mermaidCacheKey(`${diagram}\n`, config));
    expect(mermaidCacheKey(diagram, { ...config, theme: 'neutral' })).not.toBe(files[0]!.replace('.svg', ''));
    const cachedSvg = readFileSync(join(cacheDir, files[0]!), 'utf8');
    expect(cachedSvg).toContain('id="prs-mermaid-diagram"');
    const second = await compileDeck(d, { engine, measure: false, mermaidCacheDir: cacheDir });
    expect(second.mermaid).toMatchObject({ rendered: 0, cached: 1 });
    expect(second.slides[0]!.staticHtml).toBe(first.slides[0]!.staticHtml);
    // Cache hit works even without the engine.
    const third = await compileDeck(d, { measure: false, mermaidCacheDir: cacheDir });
    expect(third.errors).toEqual([]);
    expect(third.slides[0]!.staticHtml).toBe(first.slides[0]!.staticHtml);
    rmSync(root, { recursive: true, force: true });
  });

  it('невалидная схема → E600 с file:line:column, остальные слайды компилируются', async () => {
    const bad = MERMAID_SOURCE.replace(/flowchart LR[\s\S]*?<\/pre>/, 'this is not a diagram @@@</pre>');
    const d = deck(process.cwd(), [slide(MERMAID_SOURCE), slide(bad, 1, 'slides/02-bad.html'), slide(BULLETS_SOURCE, 2, 'slides/03-ok.html')]);
    const result = await compileDeck(d, { engine, measure: false });
    expect(result.errors).toHaveLength(1);
    const error = result.errors[0]!;
    expect(error.code).toBe('E600');
    expect(error.file).toBe('slides/02-bad.html');
    expect(error.line).toBe(7);
    expect(error.column).toBe(1);
    expect(error.message).toContain('Mermaid');
    expect(ERROR_CODES[error.code]).toBe('CONTENT_MERMAID');
    expect(result.slides.map((s) => s.slide.id)).toEqual(['diagram', 'bullets']);
  });

  it('тема деки меняет themeVariables Mermaid (цвет попадает в SVG)', async () => {
    const d = deck(process.cwd(), [slide(MERMAID_SOURCE)]);
    const result = await compileDeck(d, { engine, measure: false, deckTokens: '.prs-slide { --prs-color-accent: #123456; }' });
    expect(result.tokens['color-accent']).toBe('#123456');
    // The accent must be in the rendered SVG itself, not only in the deck-tokens CSS block.
    const html = result.slides[0]!.staticHtml!;
    const figure = /<figure[^>]*class="prs-diagram"[\s\S]*?<\/figure>/.exec(html)?.[0] ?? '';
    expect(figure).toContain('<svg');
    expect(figure.toLowerCase()).toContain('#123456');
    expect(figure).not.toContain('--prs-color-accent');
  });

  it('cache key Mermaid: версия, тема, seed и themeVariables входят в sha256 (изменение любого меняет ключ)', () => {
    const config = buildMermaidConfig({});
    const key = mermaidCacheKey(FLOWCHART, config);
    // The exact hash input documents the contract: version + theme + seed + themeVariables + source.
    const expected = sha(
      `mermaid@${mermaidPackageVersion()}\n${config.theme}\n${config.deterministicIDSeed}\n${JSON.stringify(config.themeVariables)}\n${FLOWCHART}`,
    );
    expect(key).toBe(expected);
    expect(config.deterministicIDSeed).toBe('prs');
    expect(mermaidCacheKey(FLOWCHART, config)).toBe(key);
    expect(mermaidCacheKey(FLOWCHART, { ...config, deterministicIDSeed: 'other-seed' })).not.toBe(key);
    expect(mermaidCacheKey(FLOWCHART, { ...config, theme: 'neutral' })).not.toBe(key);
    expect(
      mermaidCacheKey(FLOWCHART, {
        ...config,
        themeVariables: { ...config.themeVariables, primaryColor: '#000000' },
      }),
    ).not.toBe(key);
    // Different source changes the key too.
    expect(mermaidCacheKey(`${FLOWCHART}\n`, config)).not.toBe(key);
  });
});

describe('compileDeck: детерминизм, reconcile, инъекции', () => {
  it('два прогона → одинаковые static/reveal (sha256), измерения опциональны', async () => {
    const d = deck(process.cwd(), [slide(CODE_SOURCE), slide(BULLETS_SOURCE, 1, 'slides/02-b.html'), slide(STEPS_SOURCE, 2, 'slides/03-c.html')]);
    const a = await compileDeck(d, { engine, measure: false });
    const b = await compileDeck(d, { engine, measure: false });
    expect(a.errors).toEqual([]);
    expect(a.slides.map((s) => sha(s.staticHtml!))).toEqual(b.slides.map((s) => sha(s.staticHtml!)));
    expect(a.slides.map((s) => sha(s.revealHtml!))).toEqual(b.slides.map((s) => sha(s.revealHtml!)));
    expect(a.slides.map((s) => s.staticHtml)).not.toEqual(a.slides.map((s) => s.revealHtml));
    expect(a.slides[0]!.measurements).toBeUndefined();
    // STEPS_SOURCE is the catalog template: 3 top-level steps → 3 fragments, indices 0…2.
    expect(a.slides[2]!.fragments).toBe(3);
    expect(a.slides[2]!.revealHtml).toContain('data-fragment-index="2"');
    expect(a.slides[2]!.revealHtml).not.toContain('data-fragment-index="5"');
  });

  it('шрифты загружены перед измерением: fontsStatus === "loaded", canvas 1920×1080, элементы с data-id измерены', async () => {
    const d = deck(process.cwd(), [slide(CODE_SOURCE)]);
    const result = await compileDeck(d, { engine, measure: true });
    const m = result.slides[0]!.measurements!;
    expect(m.fontsStatus).toBe('loaded');
    expect(m.rootFound).toBe(true);
    expect(m.canvas).toEqual({ width: 1920, height: 1080 });
    const ids = m.elements.map((e) => e.id);
    expect(ids).toEqual(expect.arrayContaining(['title', 'code-main', 'notes-list', 'n1']));
    const title = m.elements.find((e) => e.id === 'title')!;
    expect(title.fontSize).toBe(56);
    expect(title.box.top).toBe(96);
    const code = m.elements.find((e) => e.id === 'code-main')!;
    expect(code.slot).toBe('code');
    expect(code.box.width).toBeCloseTo(832, 0);
    expect(code.fontSize).toBe(26);
  });

  it('reconcileIds внутри compileDeck: missing data-id назначаются, source возвращается, changed=true', async () => {
    const src = BULLETS_SOURCE.replace(' data-id="title"', '').replace(' data-id="p2"', '');
    const d = deck(process.cwd(), [slide(src)]);
    const result = await compileDeck(d, { measure: false });
    const s = result.slides[0]!;
    expect(s.changed).toBe(true);
    expect(s.assigned.map((a) => a.elementId)).toEqual(['h-1', 'li-1']);
    expect(s.source).toContain('<h2 data-id="h-1" data-slot="title">');
    expect(s.source).toContain('<li data-id="li-1">Каждый шаг');
    expect(s.slide.elements.map((e) => e.id)).toEqual(expect.arrayContaining(['h-1', 'points', 'li-1']));
    expect(s.staticHtml).toContain('<h2 data-id="h-1" data-slot="title">');
    await expect(compileDeck(d, { measure: false }).then((r) => r.slides[0]!.changed)).resolves.toBe(true);
  });

  it('validate и lint инъецируются: ошибка validate → в errors, слайд не рендерится; lint получает staticHtml/measurements/codeLines', async () => {
    const d = deck(process.cwd(), [slide(CODE_SOURCE), slide(BULLETS_SOURCE, 1, 'slides/02-b.html')]);
    const seen: string[] = [];
    const result = await compileDeck(d, {
      engine,
      validate: (s) => {
        seen.push(`validate:${s.id}`);
        if (s.id === 'bullets') throw new PresentationError({ code: 'E604', file: s.file, line: 1, column: 1, message: 'nope' });
      },
      lint: (input) => {
        seen.push(`lint:${input.slide.id}:${input.measurements !== undefined}:${input.codeLines['code-main']}`);
        return [{ slideId: input.slide.id, rule: 'L999', severity: 'warn', message: 'x', metrics: {} }];
      },
    });
    // validate runs for the whole deck first (nothing is rendered/patched for an invalid deck),
    // then content → static → measure → lint per slide
    expect(seen).toEqual(['validate:code', 'validate:bullets', 'lint:code:true:5']);
    expect(result.errors).toHaveLength(1);
    expect(result.slides).toHaveLength(1);
    expect(result.slides[0]!.lint).toEqual([expect.objectContaining({ rule: 'L999' })]);
    expect(result.slides[0]!.codeLines).toEqual({ 'code-main': 5 });
  });

  it('без engine: без Mermaid всё компилируется, measure нет, Mermaid → E600', async () => {
    const ok = await compileDeck(deck(process.cwd(), [slide(CODE_SOURCE)]), {});
    expect(ok.errors).toEqual([]);
    expect(ok.slides[0]!.measurements).toBeUndefined();
    const bad = await compileDeck(deck(process.cwd(), [slide(MERMAID_SOURCE)]), {});
    expect(bad.errors[0]!.code).toBe('E600');
  });
});

describe('buildDeck: файлы build/ и запись слайдов', () => {
  let root: string;
  beforeAll(() => {
    root = makeDeck({ '01-bullets.html': BULLETS_SOURCE, '02-code.html': CODE_SOURCE, '03-diagram.html': MERMAID_SOURCE }, '.prs-slide {\n  --prs-color-accent: #ff8800;\n}\n');
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('пишет build/slides/*.static.html и *.reveal.html, build/mermaid/*.svg, build/report.json; deck tokens применены', async () => {
    const measured: string[] = [];
    const result = await buildDeck(root, {
      engine,
      onSlideMeasured: (id) => {
        measured.push(id);
      },
    });
    expect(result.compiled.errors).toEqual([]);
    expect(result.written).toEqual(expect.arrayContaining([
      'build/slides/bullets.static.html',
      'build/slides/bullets.reveal.html',
      'build/slides/code.static.html',
      'build/slides/diagram.reveal.html',
      'build/report.json',
    ]));
    expect(readdirSync(join(root, 'build', 'slides')).sort()).toEqual([
      'bullets.reveal.html',
      'bullets.static.html',
      'code.reveal.html',
      'code.static.html',
      'diagram.reveal.html',
      'diagram.static.html',
    ]);
    expect(readdirSync(join(root, 'build', 'mermaid'))).toHaveLength(1);
    const report = JSON.parse(readFileSync(join(root, BUILD_DIR, 'report.json'), 'utf8')) as { ok: boolean; slides: { id: string; static: string; lint: { errors: number; warnings: number } }[]; errors: unknown[] };
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.slides.map((s) => s.id)).toEqual(['bullets', 'code', 'diagram']);
    expect(report.slides[0]!.static).toBe('build/slides/bullets.static.html');
    expect(measured).toEqual(['bullets', 'code', 'diagram']);
    const html = readFileSync(join(root, 'build', 'slides', 'bullets.static.html'), 'utf8');
    expect(html).toContain('--prs-color-accent: #ff8800');
    expect(html.indexOf('prs-deck-tokens')).toBeGreaterThan(html.indexOf('prs-layouts'));
    // deck tokens land after the default bundle, which still comes first
    expect(html.indexOf('id="prs-tokens"')).toBeLessThan(html.indexOf('id="prs-deck-tokens"'));
    expect(result.written).not.toContain('slides/01-bullets.html');
  });

  it('слайд перезаписывается только когда reconcileIds изменил файл (changed)', async () => {
    const src = join(root, 'slides', '04-new.html');
    // Remove a required top-level data-id (a step container): reconcileIds assigns `box-1`.
    writeFileSync(src, STEPS_SOURCE.replace(' data-id="step-2"', ''));
    const before = readFileSync(src, 'utf8');
    const first = await buildDeck(root, { engine, measure: false });
    const after = readFileSync(src, 'utf8');
    expect(after).not.toBe(before);
    expect(after).toContain('<div data-id="box-1" data-slot="steps" data-fragment="2">');
    expect(first.written).toContain('slides/04-new.html');
    expect(first.compiled.slides.find((s) => s.slide.id === 'steps')!.changed).toBe(true);
    const mtime = (await import('node:fs')).statSync(src).mtimeMs;
    const second = await buildDeck(root, { engine, measure: false });
    expect(second.written).not.toContain('slides/04-new.html');
    expect(second.compiled.slides.every((s) => !s.changed)).toBe(true);
    expect((await import('node:fs')).statSync(src).mtimeMs).toBe(mtime);
    const again = await readDeck(root);
    expect(again.slides.map((s) => s.id)).toEqual(['bullets', 'code', 'diagram', 'steps']);
  });

  it('две сборки подряд → идентичные build/slides/*.html по sha256', async () => {
    const first = await buildDeck(root, { engine, measure: false });
    const onDisk = (): Record<string, string> =>
      Object.fromEntries(
        readdirSync(join(root, 'build', 'slides'))
          .sort()
          .map((name) => [name, sha(readFileSync(join(root, 'build', 'slides', name), 'utf8'))]),
      );
    const onDiskA = onDisk();
    expect(Object.keys(onDiskA)).toHaveLength(8);
    const compiledA = first.compiled.slides.map((s) => sha(s.staticHtml!) + sha(s.revealHtml!));
    const second = await buildDeck(root, { engine, measure: false });
    // On-disk bytes of both builds are hashed and compared (not only in-memory HTML).
    expect(onDisk()).toEqual(onDiskA);
    expect(second.compiled.slides.map((s) => sha(s.staticHtml!) + sha(s.revealHtml!))).toEqual(compiledA);
    expect(second.compiled.mermaid).toMatchObject({ rendered: 0 });
    // The built static HTML is the relative-URL delivery variant (not the engine's file:// HTML).
    const bulletsBuilt = onDiskA['bullets.static.html'];
    expect(bulletsBuilt).toBeDefined();
    expect(bulletsBuilt).not.toBe(sha(first.compiled.slides[0]!.staticHtml!));
    expect(readFileSync(join(root, 'build', 'slides', 'bullets.static.html'), 'utf8')).not.toContain('file://');
  });

  it('write:false ничего не пишет; writeSlide пишет LF без BOM', async () => {
    const file = join(root, 'slides', '05-x.html');
    writeSlide(file, BULLETS_SOURCE.replace(/\n/g, '\r\n'));
    const raw = readFileSync(file, 'utf8');
    expect(raw).not.toContain('\r');
    expect(raw.charCodeAt(0)).not.toBe(0xfeff);
    const dir = makeDeck({ '01-a.html': BULLETS_SOURCE });
    await buildDeck(dir, { measure: false, write: false });
    expect(existsSync(join(dir, 'build'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('parseSlide/slideFromParsed round-trip после reconcile даёт те же id, что в модели', () => {
    const parsed = parseSlide(STEPS_SOURCE, { file: 'slides/01-test.html' });
    const s = slideFromParsed(parsed, { index: 0, file: 'slides/01-test.html' });
    expect(s.elements.map((e) => e.id)).toEqual(['title', 'step-1', 'step-2', 'step-3']);
  });
});

// ---------------------------------------------------------------------------
// T1.3b — B1/B2/B3/M1/M2 and P1 build/report items
// ---------------------------------------------------------------------------

const IMAGE_SOURCE = `---
id: image
layout: free
title: Картинка
---
<img data-id="pic" src="../assets/pic.png" width="20" height="20" alt="Квадрат">
`;

interface ProbeImage {
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
}

/**
 * T1.5b's `validateSlideAsFn` is not merged into this branch yet; synthesize the
 * same adapter in the test (issues → `PresentationError` with code `E221`) without
 * adding it to core. When T1.5b lands, the real adapter replaces this helper.
 */
function validateAsFn(): (loaded: LoadedSlide) => void {
  return (loaded: LoadedSlide): void => {
    const issues = validateSlide(loaded, loaded.layout);
    const errors = issues.filter((issue) => issue.severity === 'error');
    const first = errors[0];
    if (first === undefined) return;
    throw new PresentationError({
      code: 'E221' as ErrorCode,
      message: `Слайд «${loaded.id}» не прошёл валидацию: ${first.message}`,
      file: first.file,
      line: first.line,
      column: first.column,
      details: { issues: errors, slideId: loaded.id },
    });
  };
}

describe('T1.3b: B1 — один проход правок на реальных вставках движка', () => {
  it('Shiki, KaTeX и Mermaid перед <p data-fragment>: class/index вставлены после длинных замен, HTML не битый', async () => {
    const source = [
      '---',
      'id: b1',
      'layout: free',
      'title: B1',
      '---',
      '<pre data-id="code"><code class="language-ts">const a = 1;',
      'const b = 2;</code></pre>',
      '<p data-id="math">Формула $x^2$ тут.</p>',
      '<pre class="mermaid" data-id="flow">flowchart LR',
      '  A --&gt; B</pre>',
      '<p data-id="later" data-fragment="1">После длинных вставок</p>',
      '',
    ].join('\n');
    const result = await compileDeck(deck(process.cwd(), [slide(source)]), { engine, measure: false });
    expect(result.errors).toEqual([]);
    const html = result.slides[0]!.staticHtml!;
    expect(html).toContain('<pre data-id="code" class="shiki github-light"');
    expect(html).toContain('class="katex"');
    expect(html).toMatch(/<figure data-id="flow" class="prs-diagram">[\s\S]*?<svg/);
    // The insertion for the last <p> is relative to the ORIGINAL offsets, after all
    // three long replacements; it must land on the <p> start tag, not inside HTML.
    expect(html).toContain('</figure>\n<p class="fragment" data-fragment-index="1" data-id="later" data-fragment="1">После длинных вставок</p>');
    expect(html.match(/class="fragment"/g)).toHaveLength(1);
    expect(html.match(/data-fragment-index=/g)).toHaveLength(1);
    expect(html.indexOf('<p class="fragment" data-fragment-index="1" data-id="later"')).toBeGreaterThan(html.indexOf('</figure>'));
    expect(html.indexOf('</figure>')).toBeGreaterThan(html.indexOf('class="katex"'));
    expect(html.endsWith('</p>\n</div>\n</body>\n</html>\n')).toBe(true);
    // Reveal section gets the same correctly placed fragment.
    expect(result.slides[0]!.revealHtml).toContain(
      '<p class="fragment" data-fragment-index="1" data-id="later" data-fragment="1">После длинных вставок</p>',
    );
    expect(result.slides[0]!.fragments).toBe(2);
  });
});

describe('T1.3b: B2 — steps из каталога: фрагменты, reveal-индексы, строки', () => {
  it('template (3 шага): validateSlide=0, fragments=3, индексы 0…2, дети без fragment, шаги не пересекаются', async () => {
    const def = getLayout('steps')!;
    expect(def.template).toContain('data-slot="steps"');
    const s = slide(STEPS_SOURCE);
    expect(s.id).toBe('steps');
    expect(validateSlide(s)).toEqual([]);
    const result = await compileDeck(deck(process.cwd(), [s]), { engine });
    expect(result.errors).toEqual([]);
    const compiled = result.slides[0]!;
    expect(compiled.fragments).toBe(3);
    const reveal = compiled.revealHtml!;
    expect(reveal.match(/class="fragment"/g)).toHaveLength(3);
    for (let index = 0; index < 3; index += 1) {
      expect(reveal.match(new RegExp(`data-fragment-index="${index}"`, 'g'))).toHaveLength(1);
    }
    expect(reveal).not.toContain('data-fragment-index="3"');
    // children (h3/p) of the steps are not fragments — only the three step containers are.
    expect(reveal).not.toMatch(/<(?:h3|p)[^>]*class="fragment"/);
    expect(compiled.staticHtml!.match(/class="fragment"/g)).toHaveLength(3);
    const steps = compiled.measurements!.elements.filter((el) => el.slot === 'steps');
    expect(steps.map((el) => el.id)).toEqual(['step-1', 'step-2', 'step-3']);
    for (let i = 1; i < steps.length; i += 1) {
      const previous = steps[i - 1]!;
      const current = steps[i]!;
      // Every step is in its own grid row: strictly below the previous one, no overlap.
      expect(current.box.top, current.id).toBeGreaterThan(previous.box.top);
      expect(current.box.top, current.id).toBeGreaterThanOrEqual(previous.box.top + previous.box.height - 0.01);
    }
    // first step starts at the body top: S + T + space-title = 96 + 78.4 + 24
    expect(steps[0]!.box.top).toBeCloseTo(198.4, 1);
    expect(steps[0]!.box.left).toBeCloseTo(96, 1);
    expect(steps[0]!.box.width).toBeCloseTo(1728, 1);
    for (const step of steps) {
      expect(step.box.left + step.box.width).toBeLessThanOrEqual(1920.01);
      expect(step.box.top + step.box.height).toBeLessThanOrEqual(1080.01);
    }
  });

  it('example (4 шага): validateSlide=0, fragments=4, индексы 0…3, шаги не пересекаются', async () => {
    const s = slide(STEPS_EXAMPLE);
    expect(validateSlide(s)).toEqual([]);
    const result = await compileDeck(deck(process.cwd(), [s]), { engine });
    expect(result.errors).toEqual([]);
    const compiled = result.slides[0]!;
    expect(compiled.fragments).toBe(4);
    const reveal = compiled.revealHtml!;
    expect(reveal.match(/class="fragment"/g)).toHaveLength(4);
    for (let index = 0; index < 4; index += 1) {
      expect(reveal.match(new RegExp(`data-fragment-index="${index}"`, 'g'))).toHaveLength(1);
    }
    expect(reveal).not.toMatch(/<(?:h3|p)[^>]*class="fragment"/);
    const steps = compiled.measurements!.elements.filter((el) => el.slot === 'steps');
    expect(steps.map((el) => el.id)).toEqual(['step-1', 'step-2', 'step-3', 'step-4']);
    for (let i = 1; i < steps.length; i += 1) {
      expect(steps[i]!.box.top, steps[i]!.id).toBeGreaterThan(steps[i - 1]!.box.top);
      expect(steps[i]!.box.top, steps[i]!.id).toBeGreaterThanOrEqual(steps[i - 1]!.box.top + steps[i - 1]!.box.height - 0.01);
    }
  });
});

describe('T1.3b: B3 — картинки в движке и build/', () => {
  it('реальный PNG: в движке naturalWidth>0 и complete; natural/distortion (L008) по натуральным размерам; staticHtml — file://', async () => {
    const d = makeDeck({ '01-image.html': IMAGE_SOURCE });
    mkdirSync(join(d, 'assets'));
    writeFileSync(join(d, 'assets', 'pic.png'), png2x1());
    const seen: { natural: unknown; distortion: unknown }[][] = [];
    const result = await compileDeck(readDeck(d), {
      engine,
      lint: (input) => {
        seen.push(input.images.map((image) => ({ natural: image.natural, distortion: image.distortion })));
        return [];
      },
    });
    expect(result.errors).toEqual([]);
    const compiled = result.slides[0]!;
    const image = compiled.images[0]!;
    expect(image.src).toBe('../assets/pic.png');
    expect(image.file).toBe(join(d, 'assets', 'pic.png'));
    expect(image.natural).toEqual({ width: 2, height: 1 });
    // declared 20×20 for a 2×1 image → distortion |20/20 / (2/1) − 1| = 0.5
    expect(image.distortion).toBeCloseTo(0.5, 5);
    expect(seen[0]![0]!.distortion).toBeCloseTo(0.5, 5);
    expect(seen[0]![0]!.natural).toEqual({ width: 2, height: 1 });
    const html = compiled.staticHtml!;
    const src = /<img\b[^>]*\ssrc="([^"]+)"/.exec(html)?.[1] ?? '';
    expect(src).toBe(pathToFileURL(join(d, 'assets', 'pic.png')).href);
    expect(src.startsWith('file://')).toBe(true);
    expect(compiled.measurements!.elements.find((el) => el.id === 'pic')).toBeDefined();
    const probe = await engine.withPage(html, async (_measure, page) =>
      page.evaluate(() => {
        const w = globalThis as unknown as {
          document: { querySelector(selector: string): ProbeImage | null };
        };
        const img = w.document.querySelector('img');
        return {
          complete: img?.complete ?? false,
          naturalWidth: img?.naturalWidth ?? 0,
          naturalHeight: img?.naturalHeight ?? 0,
        };
      }),
    );
    expect(probe.complete).toBe(true);
    expect(probe.naturalWidth).toBeGreaterThan(0);
    expect(probe).toEqual({ complete: true, naturalWidth: 2, naturalHeight: 1 });
    rmSync(d, { recursive: true, force: true });
  });

  it('build/slides/*.static.html (math+code+image): src="../assets/…" относительный, файлы и шрифты существуют, нет file:// и абсолютных путей', async () => {
    const d = makeDeck({ '01-image.html': IMAGE_SOURCE, '02-math.html': MATH_SOURCE, '03-code.html': CODE_SOURCE });
    mkdirSync(join(d, 'assets'));
    writeFileSync(join(d, 'assets', 'pic.png'), png2x1());
    const result = await buildDeck(d, { engine, measure: false });
    expect(result.compiled.errors).toEqual([]);
    const builtImage = readFileSync(join(d, 'build', 'slides', 'image.static.html'), 'utf8');
    const tag = /<img\b[^>]*>/.exec(builtImage)?.[0] ?? '';
    expect(tag).toContain('src="../assets/pic.png"');
    expect(tag).not.toMatch(/file:\/\/|[A-Za-z]:[\\/]/);
    // `src` is relative to build/slides/, so it must resolve to the copied file in build/assets/.
    expect(existsSync(resolve(join(d, 'build', 'slides'), '../assets/pic.png'))).toBe(true);
    expect(existsSync(join(d, 'build', 'assets', 'pic.png'))).toBe(true);
    expect(readFileSync(join(d, 'build', 'assets', 'pic.png')).equals(png2x1())).toBe(true);
    expect(result.written).toContain('build/assets/pic.png');
    // Fonts: copied from node_modules into build/assets/fonts; HTML references them relatively.
    expect(existsSync(join(d, 'build', 'assets', 'fonts', 'inter-latin-wght-normal.woff2'))).toBe(true);
    expect(readdirSync(join(d, 'build', 'assets', 'fonts'))).toHaveLength(28);
    expect(result.written).toContain('build/assets/fonts/inter-latin-wght-normal.woff2');
    expect(existsSync(join(d, 'build', 'assets', 'fonts', 'KaTeX_Main-Regular.woff2'))).toBe(true);
    // No file://, no absolute paths anywhere in the built statics (math has KaTeX CSS).
    for (const name of readdirSync(join(d, 'build', 'slides')).filter((file) => file.endsWith('.static.html'))) {
      const html = readFileSync(join(d, 'build', 'slides', name), 'utf8');
      expect(html, name).not.toMatch(/file:\/\//i);
      expect(html, name).not.toMatch(/[A-Za-z]:[\\/]/);
      expect(html, name).not.toContain('/node_modules/');
      // Every src/href/url() reference is relative and points to an existing file.
      const refs = [...html.matchAll(/\b(?:src|href)="([^"]+)"|url\(\s*["']?([^"')]+?)["']?\s*\)/g)]
        .map((match) => match[1] ?? match[2] ?? '')
        .filter((ref) => ref !== '' && !ref.startsWith('data:'));
      expect(refs.length, name).toBeGreaterThan(0);
      for (const ref of refs) {
        expect(ref, `${name}: ${ref}`).not.toMatch(/^[A-Za-z][A-Za-z0-9+.-]*:/);
        expect(ref, `${name}: ${ref}`).not.toMatch(/^[\\/]|[A-Za-z]:[\\/]/);
        expect(existsSync(resolve(join(d, 'build', 'slides'), ref)), `${name}: ${ref}`).toBe(true);
      }
    }
    // Math static keeps KaTeX CSS with woff2 only (relative), no file:// font URLs.
    const math = readFileSync(join(d, 'build', 'slides', 'math.static.html'), 'utf8');
    expect(math).toContain('url(../assets/fonts/KaTeX_Main-Regular.woff2)');
    expect(math).not.toMatch(/\.(?:woff|ttf)\)/);
    rmSync(d, { recursive: true, force: true });
  });
});

describe('T1.3b: M1/M2 — :root, L015, code-theme, консолидация', () => {
  it('M1: :root { --prs-color-accent: #ff0000 } → в движке --prs-color-accent/цвет ссылки #ff0000 и Mermaid themeVariables/SVG', async () => {
    const linkSource =
      '---\nid: link\nlayout: free\ntitle: Ссылка\n---\n<p data-id="p"><a href="https://example.com" data-id="link">ссылка</a></p>\n';
    const d = deck(process.cwd(), [slide(MERMAID_SOURCE), slide(linkSource, 1, 'slides/02-link.html')]);
    const deckTokens = ':root {\n  --prs-color-accent: #ff0000;\n}\n';
    const result = await compileDeck(d, { engine, measure: false, deckTokens });
    expect(result.errors).toEqual([]);
    expect(result.tokens['color-accent']).toBe('#ff0000');
    const figure = /<figure[^>]*class="prs-diagram"[\s\S]*?<\/figure>/.exec(result.slides[0]!.staticHtml!)?.[0] ?? '';
    expect(figure.toLowerCase()).toContain('#ff0000');
    expect(result.slides[1]!.staticHtml).toContain('<style id="prs-deck-tokens">\n.prs-slide {\n  --prs-color-accent: #ff0000;\n}\n</style>');
    const probe = await engine.withPage(result.slides[1]!.staticHtml!, async (_measure, page) =>
      page.evaluate(() => {
        const w = globalThis as unknown as {
          document: { querySelector(selector: string): unknown | null };
          getComputedStyle(el: unknown): { color: string; getPropertyValue(name: string): string };
        };
        const slide = w.document.querySelector('.prs-slide');
        const link = w.document.querySelector('a');
        return {
          accent: w.getComputedStyle(slide).getPropertyValue('--prs-color-accent').trim(),
          linkColor: w.getComputedStyle(link).color,
        };
      }),
    );
    expect(probe.accent).toBe('#ff0000');
    expect(probe.linkColor).toBe('rgb(255, 0, 0)');
  });

  it('M2: tokens.css с --prs-code-theme: github-dark (без ;) из theme/tokens.css → <pre class="shiki github-dark"> в build', async () => {
    const root = makeDeck({ '01-code.html': CODE_SOURCE }, '.prs-slide {\n  --prs-code-theme: github-dark\n}\n');
    const result = await buildDeck(root, { measure: false });
    expect(result.compiled.errors).toEqual([]);
    expect(result.compiled.tokens['code-theme']).toBe('github-dark');
    const html = readFileSync(join(root, 'build', 'slides', 'code.static.html'), 'utf8');
    expect(html).toMatch(/<pre data-id="code-main" data-slot="code" class="shiki github-dark" style="[^"]*">/);
    expect(html).not.toContain('class="shiki github-light"');
    // The engine variant uses the same theme (Shiki highlighter keyed by theme name).
    const compiled = result.compiled.slides[0]!;
    expect(compiled.staticHtml).toMatch(/<pre data-id="code-main" data-slot="code" class="shiki github-dark" style="[^"]*">/);
    rmSync(root, { recursive: true, force: true });
  });

  it('M2/L015: невалидный tokens.css → E219 (L015) при compileDeck; слайды компилируются на fallback-токенах бандла; buildDeck → report.ok=false', async () => {
    const d = deck(process.cwd(), [slide(BULLETS_SOURCE)]);
    const result = await compileDeck(d, {
      deckTokens: '.prs-slide { --prs-color-accent: #ff0000; --prs-color-accentt: #fff; }',
      measure: false,
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({
      code: 'E219',
      file: 'theme/tokens.css',
      line: 1,
      details: { issues: expect.any(Array) },
    });
    expect(result.errors[0]!.message).toContain('tokens.css');
    expect(result.errors[0]!.message).toContain('--prs-color-accentt');
    // T1.9 п.1: слайды не пропадают — fallback на токены бандла по умолчанию; невалидный
    // override (включая его валидную часть --prs-color-accent: #ff0000) не применяется.
    expect(result.slides).toHaveLength(1);
    expect(result.slides[0]!.slide.id).toBe('bullets');
    expect(result.slides[0]!.staticHtml).toBeDefined();
    expect(result.slides[0]!.revealHtml).toBeDefined();
    expect(result.tokens['color-accent']).toBe('#2563eb');
    expect(result.slides[0]!.staticHtml).not.toContain('--prs-color-accentt');
    expect(result.slides[0]!.staticHtml).not.toContain('--prs-color-accent: #ff0000');
    expect(result.slides[0]!.staticHtml).toContain('--prs-color-accent: #2563eb;');
    expect(result.mermaid).toMatchObject({ rendered: 0, cached: 0, failed: 0 });

    const root = makeDeck({ '01-bullets.html': BULLETS_SOURCE }, ':root {\n  --prs-unknown-token: #fff;\n}\n');
    const built = await buildDeck(root, { measure: false });
    expect(built.compiled.errors[0]).toMatchObject({ code: 'E219', file: 'theme/tokens.css', line: 2 });
    expect(built.compiled.slides).toHaveLength(1);
    expect(built.compiled.slides[0]!.staticHtml).toBeDefined();
    // report.ok=false (E219 в errors), но слайды и build/slides записаны — все проблемы видны сразу.
    expect(built.report.ok).toBe(false);
    expect(built.report.errors.map((error) => error.code)).toEqual(['E219']);
    expect(built.report.slides).toHaveLength(1);
    expect(built.report.slides[0]).toMatchObject({ id: 'bullets', layout: 'bullets' });
    expect(built.report.slides[0]!.lint).toEqual({ errors: 0, warnings: 0 });
    expect(built.report.slides[0]!.static).toBe('build/slides/bullets.static.html');
    expect(existsSync(join(root, 'build', 'slides', 'bullets.static.html'))).toBe(true);
    expect(existsSync(join(root, 'build', 'slides', 'bullets.reveal.html'))).toBe(true);
    expect(existsSync(join(root, 'build', 'report.json'))).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  it('интеграция: настоящие validateSlide + validateTokensCss через синтезированный адаптер (E221) и L015 (E219)', async () => {
    const adapter = validateAsFn();
    const ok = await compileDeck(deck(process.cwd(), [slide(STEPS_SOURCE)]), {
      validate: adapter,
      deckTokens: '.prs-slide { --prs-code-theme: github-dark; }',
    });
    expect(ok.errors).toEqual([]);
    expect(ok.slides[0]!.fragments).toBe(3);

    const badSlide = [
      '---',
      'id: bad',
      'layout: steps',
      'title: Плохой',
      '---',
      '<h2 data-slot="title" data-id="title">Плохой</h2>',
      '<div data-slot="steps" data-id="step-1" data-fragment="1"><p>шаг</p></div>',
      '<p data-slot="unknown" data-id="x">лишний</p>',
      '',
    ].join('\n');
    const bad = await compileDeck(deck(process.cwd(), [slide(badSlide)]), { validate: adapter });
    expect(bad.slides).toEqual([]);
    expect(bad.errors).toHaveLength(1);
    expect(bad.errors[0]).toMatchObject({ code: 'E221', file: 'slides/01-test.html' });
    const issues = (bad.errors[0]!.details?.['issues'] ?? []) as { rule: string; code: string }[];
    expect(issues.map((issue) => issue.rule)).toContain('L012');
    expect(issues.some((issue) => issue.code === 'E212')).toBe(true);

    const invalidTokens = await compileDeck(deck(process.cwd(), [slide(STEPS_SOURCE)]), {
      validate: adapter,
      deckTokens: ':root { --prs-unknown: #fff; }',
    });
    // T1.9 п.1: E219 не отменяет компиляцию — слайд собран на fallback-токенах; ошибка одна.
    expect(invalidTokens.errors.map((error) => error.code)).toEqual(['E219']);
    expect(invalidTokens.errors[0]).toMatchObject({ code: 'E219', file: 'theme/tokens.css', line: 1 });
    expect(invalidTokens.slides).toHaveLength(1);
    expect(invalidTokens.slides[0]!.fragments).toBe(3);
    expect(invalidTokens.slides[0]!.staticHtml).toBeDefined();
    expect(invalidTokens.slides[0]!.revealHtml).toContain('data-id="steps"');
  });

  it('m8: --prs-math-scale-inline и --prs-font-math применяются в движке к .katex (inline и display)', async () => {
    const d = deck(process.cwd(), [slide(MATH_SOURCE)]);
    const stylesOf = (html: string): Promise<{ fontSize: string; fontFamily: string }[]> =>
      engine.withPage(html, async (_measure, page) =>
        page.evaluate(() => {
          const w = globalThis as unknown as {
            document: { querySelectorAll(selector: string): { length: number; [index: number]: unknown } };
            getComputedStyle(el: unknown): { fontSize: string; fontFamily: string };
          };
          const nodes = w.document.querySelectorAll('.katex');
          const out: { fontSize: string; fontFamily: string }[] = [];
          for (let i = 0; i < nodes.length; i += 1) {
            const cs = w.getComputedStyle(nodes[i]);
            out.push({ fontSize: cs.fontSize, fontFamily: cs.fontFamily });
          }
          return out;
        }),
      );
    const defaults = await compileDeck(d, { engine, measure: false });
    expect(defaults.errors).toEqual([]);
    const defaultStyles = await stylesOf(defaults.slides[0]!.staticHtml!);
    // inline O(n log n), inline x^2, display ∫, nested inline a+b → at least 4 .katex nodes
    expect(defaultStyles.length).toBeGreaterThanOrEqual(4);
    for (const style of defaultStyles) {
      expect(style.fontSize).toBe('32px');
      expect(style.fontFamily.toLowerCase()).toContain('katex_main');
    }
    const scaled = await compileDeck(d, {
      engine,
      measure: false,
      deckTokens: '.prs-slide {\n  --prs-math-scale-inline: 1.5;\n  --prs-font-math: "Georgia", serif;\n}\n',
    });
    expect(scaled.errors).toEqual([]);
    expect(scaled.tokens['math-scale-inline']).toBe('1.5');
    expect(scaled.tokens['font-math']).toBe('"Georgia", serif');
    const scaledStyles = await stylesOf(scaled.slides[0]!.staticHtml!);
    expect(scaledStyles.length).toBe(defaultStyles.length);
    for (const style of scaledStyles) {
      // body 32px × 1.5 = 48px, also for `.katex-display > .katex` (beats katex.min.css 1.21em)
      expect(style.fontSize).toBe('48px');
      expect(style.fontFamily).toContain('Georgia');
    }
  });
});

describe('T1.3b: m1/m2/m3/m4/m11/m12 — build, отчёт, Mermaid, батч картинок', () => {
  it('m1: write:false с Mermaid не создаёт build/ и Mermaid-кэш; staticHtml в памяти есть', async () => {
    const root = makeDeck({ '01-diagram.html': MERMAID_SOURCE });
    try {
      const result = await buildDeck(root, { engine, write: false });
      expect(result.compiled.errors).toEqual([]);
      expect(result.compiled.slides[0]!.staticHtml).toContain('prs-svg-flow');
      expect(result.written).toEqual([]);
      expect(existsSync(join(root, 'build'))).toBe(false);
      expect(result.report.mermaid).toMatchObject({ rendered: 1, cached: 0, failed: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('m2: buildDir относительный/абсолютный; written, report.static/reveal — относительно root', async () => {
    const root = makeDeck({ '01-bullets.html': BULLETS_SOURCE });
    const ext = mkdtempSync(join(tmpdir(), 'prs-ext-'));
    try {
      const relativeResult = await buildDeck(root, { measure: false, buildDir: 'out/build' });
      expect(relativeResult.written).toEqual(
        expect.arrayContaining([
          'out/build/slides/bullets.static.html',
          'out/build/slides/bullets.reveal.html',
          'out/build/report.json',
        ]),
      );
      expect(existsSync(join(root, 'out', 'build', 'slides', 'bullets.static.html'))).toBe(true);
      expect(relativeResult.report.slides[0]!.static).toBe('out/build/slides/bullets.static.html');
      expect(relativeResult.report.slides[0]!.reveal).toBe('out/build/slides/bullets.reveal.html');
      expect(existsSync(join(root, 'build'))).toBe(false);
      // assets/fonts live inside the custom buildDir and the relative URLs still resolve
      expect(existsSync(join(root, 'out', 'build', 'assets', 'fonts', 'inter-latin-wght-normal.woff2'))).toBe(true);
      const built = readFileSync(join(root, 'out', 'build', 'slides', 'bullets.static.html'), 'utf8');
      expect(built).toContain('url("../assets/fonts/inter-latin-wght-normal.woff2")');

      const absoluteResult = await buildDeck(root, { measure: false, buildDir: ext });
      const expectedStatic = toPosix(relative(root, join(ext, 'slides', 'bullets.static.html')));
      expect(expectedStatic.startsWith('..')).toBe(true);
      expect(absoluteResult.report.slides[0]!.static).toBe(expectedStatic);
      expect(absoluteResult.report.slides[0]!.reveal).toBe(toPosix(relative(root, join(ext, 'slides', 'bullets.reveal.html'))));
      expect(absoluteResult.written).toContain(expectedStatic);
      expect(absoluteResult.written).toContain(toPosix(relative(root, join(ext, 'report.json'))));
      expect(existsSync(join(ext, 'slides', 'bullets.static.html'))).toBe(true);
      expect(existsSync(join(ext, 'report.json'))).toBe(true);
      expect(existsSync(join(ext, 'assets', 'fonts', 'inter-latin-wght-normal.woff2'))).toBe(true);
      const report = JSON.parse(readFileSync(join(ext, 'report.json'), 'utf8')) as { slides: { static: string }[] };
      expect(report.slides[0]!.static).toBe(expectedStatic);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(ext, { recursive: true, force: true });
    }
  });

  it('m3: report.ok=false при lint error и true при только warning; счётчики lint в слайде', async () => {
    const root = makeDeck({ '01-bullets.html': BULLETS_SOURCE });
    const lintWith = (severity: 'error' | 'warn'): ((input: { slide: { id: string } }) => Issue[]) => (input) => [
      { slideId: input.slide.id, rule: 'L999', severity, message: 'x', metrics: {} },
    ];
    try {
      const withError = await buildDeck(root, { measure: false, lint: lintWith('error') });
      expect(withError.compiled.errors).toEqual([]);
      expect(withError.report.ok).toBe(false);
      expect(withError.report.slides[0]!.lint).toEqual({ errors: 1, warnings: 0 });
      const withWarning = await buildDeck(root, { measure: false, lint: lintWith('warn') });
      expect(withWarning.compiled.errors).toEqual([]);
      expect(withWarning.report.ok).toBe(true);
      expect(withWarning.report.slides[0]!.lint).toEqual({ errors: 0, warnings: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('m4: mermaid.rendered — только успешные; failed считает неразобранные схемы; хороший слайд компилируется', async () => {
    const badSource = MERMAID_SOURCE.replace('id: diagram', 'id: bad-diagram')
      .replace('id="flow"', 'id="bad-flow"')
      .replace(/flowchart LR[\s\S]*?<\/pre>/, 'not a diagram @@@</pre>');
    const d = deck(process.cwd(), [slide(MERMAID_SOURCE), slide(badSource, 1, 'slides/02-bad.html')]);
    const result = await compileDeck(d, { engine, measure: false });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.code).toBe('E600');
    expect(result.errors[0]!.file).toBe('slides/02-bad.html');
    expect(result.mermaid).toMatchObject({ rendered: 1, cached: 0, failed: 1 });
    expect(result.slides.map((s) => s.slide.id)).toEqual(['diagram']);
  });

  it('m11: ошибка Mermaid уровня деки (сбой кэша) без file первого слайда; первый слайд компилируется', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prs-m11-'));
    try {
      writeFileSync(join(root, 'deck.yaml'), 'id: test-deck\ntitle: Тест\n');
      mkdirSync(join(root, 'slides'));
      writeFileSync(join(root, 'slides', '01-bullets.html'), BULLETS_SOURCE);
      writeFileSync(join(root, 'slides', '02-diagram.html'), MERMAID_SOURCE);
      writeFileSync(join(root, 'blocked'), 'not a directory');
      const result = await compileDeck(readDeck(root), {
        engine,
        measure: false,
        mermaidCacheDir: join(root, 'blocked', 'mermaid'),
      });
      expect(result.errors).toHaveLength(1);
      const error = result.errors[0]!;
      // Deck-level failure: no `file` (and certainly not the first slide's file).
      expect(error.file).toBeUndefined();
      expect(error.line).toBeUndefined();
      expect(error.message).toContain('Компиляция деки');
      expect(error.message).not.toContain('slides/01-bullets.html');
      expect(result.slides.map((s) => s.slide.id)).toEqual(['bullets']);
      expect(result.mermaid).toMatchObject({ rendered: 0, cached: 0, failed: 1 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('m12: measureImages — один engine-страницы на все картинки деки; natural обоих слайдов заполнены', async () => {
    const root = mkdtempSync(join(tmpdir(), 'prs-batch-'));
    try {
      writeFileSync(join(root, 'deck.yaml'), 'id: test-deck\ntitle: Тест\n');
      mkdirSync(join(root, 'slides'));
      mkdirSync(join(root, 'assets'));
      writeFileSync(join(root, 'assets', 'one.png'), png2x1());
      writeFileSync(join(root, 'assets', 'two.png'), png2x1());
      const imageSlide = (id: string, src: string): string =>
        `---\nid: ${id}\nlayout: free\ntitle: ${id}\n---\n<img data-id="pic" src="${src}" alt="">\n`;
      writeFileSync(join(root, 'slides', '01-one.html'), imageSlide('one', '../assets/one.png'));
      writeFileSync(join(root, 'slides', '02-two.html'), imageSlide('two', '../assets/two.png'));
      let imagePages = 0;
      const counting: RenderEngine = {
        ...engine,
        async withPage(html, fn) {
          if (html.includes('<img')) imagePages += 1;
          return engine.withPage(html, fn);
        },
      };
      const result = await compileDeck(readDeck(root), { engine: counting, measure: false });
      expect(result.errors).toEqual([]);
      // Before T1.3b measureImages ran once per slide (2 pages); now one page for the deck.
      expect(imagePages).toBe(1);
      expect(result.slides.map((s) => s.images[0]?.natural)).toEqual([
        { width: 2, height: 1 },
        { width: 2, height: 1 },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
