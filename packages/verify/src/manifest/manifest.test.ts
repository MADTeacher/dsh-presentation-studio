import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import {
  CORE_VERSION,
  MANIFEST_FILE,
  MANIFEST_GENERATOR,
  PACKAGE_NAME,
  buildDeck,
  buildManifest,
  compiledLintSummary,
  compileDeck,
  readDeck,
  serializeManifest,
  validateSlideAsFn,
  writeManifest,
  type DeckManifest,
  type Issue,
  type LintFn,
  type LoadedDeck,
  type ManifestSlide,
} from '@prs/core';

import { MINI_DECK_YAML, MINI_SLIDES, writeDeck } from './fixture';

const SNAPSHOT = resolve(import.meta.dirname, '../../snapshots/manifest/mini.json');
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function tempDeck(slides: Readonly<Record<string, string>> = MINI_SLIDES, yaml: string = MINI_DECK_YAML): string {
  const root = writeDeck(slides, yaml);
  roots.push(root);
  return root;
}

/** Mini deck from disk → compiled (no engine needed: only Shiki/KaTeX content) → manifest. */
async function mini(deckRoot?: string): Promise<{ root: string; deck: LoadedDeck; manifest: DeckManifest }> {
  const root = deckRoot ?? tempDeck();
  const deck = readDeck(root);
  const compiled = await compileDeck(deck, {});
  expect(compiled.errors).toEqual([]);
  return { root, deck, manifest: buildManifest(deck, compiled) };
}

/**
 * Snapshot helper (same convention as T1.3b `snapshotFile`): `UPDATE_SNAPSHOTS=1
 * pnpm exec vitest run packages/verify/src/manifest` rewrites `mini.json`; otherwise
 * the file must exist and is compared byte for byte and re-read from disk. A missing
 * snapshot is a test failure and is never created silently (T1.9 follow-up).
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

function snapshot(actual: string): string {
  snapshotFile(SNAPSHOT, actual);
  return readFileSync(SNAPSHOT, 'utf8');
}

const issue = (slideId: string, rule: string, severity: 'error' | 'warn', message = 'x'): Issue => ({
  slideId,
  rule,
  severity,
  message,
  metrics: {},
});

describe('buildManifest: снимок mini.json и форма §2.2', () => {
  it('точный JSON inline-деки из 3 слайдов совпадает со снимком mini.json; writeManifest пишет его же в deck.json', async () => {
    const { root, manifest } = await mini();
    const text = serializeManifest(manifest);
    const expected = snapshot(text);

    expect(expected.endsWith('}\n')).toBe(true);
    expect(expected).not.toContain('\r');
    expect(expected.charCodeAt(0)).not.toBe(0xfeff);
    expect(JSON.parse(expected)).toEqual(manifest);

    // `writeManifest` produces a byte-identical deck.json (the snapshot is the written document).
    const result = writeManifest(root, manifest);
    expect(result).toEqual({ file: MANIFEST_FILE, written: true });
    expect(readFileSync(join(root, 'deck.json'), 'utf8')).toBe(expected);
    expect(readFileSync(join(root, 'deck.json'), 'utf8')).toBe(JSON.stringify(manifest, null, 2) + '\n');
  });

  it('снимок без файла падает и не создаёт его молча; создание — только при UPDATE_SNAPSHOTS=1', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prs-manifest-snapshot-'));
    const missing = join(dir, 'missing.json');
    try {
      if (UPDATE) {
        snapshotFile(missing, '{"x":1}\n');
        expect(existsSync(missing)).toBe(true);
      } else {
        expect(() => snapshotFile(missing, '{"x":1}\n')).toThrow();
        expect(existsSync(missing)).toBe(false);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('порядок ключей фиксирован: manifest → slide → element; lint { errors, warnings }', async () => {
    const { manifest } = await mini();
    expect(Object.keys(manifest)).toEqual([
      'format',
      'generator',
      'id',
      'title',
      'theme',
      'slides',
      'lint',
      'slides_detail',
    ]);
    expect(Object.keys(manifest.lint)).toEqual(['errors', 'warnings']);

    // transition присутствует только у слайда b (у него `transition: fade`); у a и c ключа нет.
    expect(manifest.slides_detail.map((slide) => Object.keys(slide))).toEqual([
      ['id', 'index', 'file', 'layout', 'title', 'fragments', 'notes', 'elements', 'lint', 'thumb'],
      ['id', 'index', 'file', 'layout', 'title', 'fragments', 'notes', 'transition', 'elements', 'lint', 'thumb'],
      ['id', 'index', 'file', 'layout', 'title', 'fragments', 'notes', 'elements', 'lint', 'thumb'],
    ]);

    const elements = manifest.slides_detail.flatMap((slide) => slide.elements);
    const withSlot = elements.find((el) => el.id === 'title')!;
    const withoutSlot = elements.find((el) => el.id === 'p')!;
    expect(Object.keys(withSlot)).toEqual(['id', 'kind', 'slot', 'chars']);
    expect(Object.keys(withoutSlot)).toEqual(['id', 'kind', 'chars']);

    // The serialized document keeps the same order (JSON.parse preserves textual key order).
    const parsed = JSON.parse(serializeManifest(manifest)) as DeckManifest;
    expect(Object.keys(parsed)).toEqual(Object.keys(manifest));
    expect(Object.keys(parsed.lint)).toEqual(['errors', 'warnings']);
    expect(Object.keys(parsed.slides_detail[1]!)).toEqual(Object.keys(manifest.slides_detail[1]!));
  });

  it('FORMAT/GENERATOR/ID/TITLE/THEME/SLIDES: generator = "@prs/core <version из packages/core/package.json>"', async () => {
    const { manifest } = await mini();
    const pkg = JSON.parse(
      readFileSync(resolve(import.meta.dirname, '../../../core/package.json'), 'utf8'),
    ) as { name: string; version: string };

    expect(CORE_VERSION).toBe(pkg.version);
    expect(MANIFEST_GENERATOR).toBe(`${pkg.name} ${pkg.version}`);
    expect(manifest.generator).toBe(`${PACKAGE_NAME} ${pkg.version}`);
    expect(manifest.generator).toBe(`@prs/core ${pkg.version}`);
    expect(manifest.format).toBe(1);
    expect(manifest.id).toBe('mini');
    expect(manifest.title).toBe('Мини-дека');
    expect(manifest.theme).toBe('default');
    expect(manifest.slides).toBe(3);
    expect(manifest.slides_detail).toHaveLength(3);
    expect(manifest.slides_detail.map((slide) => [slide.id, slide.index, slide.file, slide.layout, slide.title])).toEqual([
      ['a', 0, 'slides/01-a.html', 'title', 'A'],
      ['b', 1, 'slides/02-b.html', 'free', 'B'],
      ['c', 2, 'slides/03-c.html', 'steps', 'C'],
    ]);
    expect(manifest.slides_detail.map((slide) => slide.thumb)).toEqual([
      'thumbnails/01.png',
      'thumbnails/02.png',
      'thumbnails/03.png',
    ]);
  });

  it('детерминизм: два независимых compileDeck/buildManifest → одинаковый JSON (побайтно) и равные объекты', async () => {
    const root = tempDeck();
    const deckA = readDeck(root);
    const deckB = readDeck(root);
    const a = buildManifest(deckA, await compileDeck(deckA, {}));
    const b = buildManifest(deckB, await compileDeck(deckB, {}));
    expect(serializeManifest(a)).toBe(serializeManifest(b));
    expect(a).toEqual(b);
    // Repeating the whole build from the same sources gives the same document byte for byte.
    expect(serializeManifest(buildManifest(deckA, await compileDeck(deckA, {})))).toBe(serializeManifest(a));
  });

  it('бюджет SPEC §2.2: JSON слайда без elements ≤ 160 символов (≈ 40 токенов) на каждом из 3 слайдов', async () => {
    const { manifest } = await mini();
    const lengths: number[] = [];
    for (const slide of manifest.slides_detail) {
      // `elements: undefined` is dropped by JSON.stringify — exactly "slide without elements".
      const compact = JSON.stringify({ ...slide, elements: undefined });
      lengths.push(compact.length);
      expect(compact).not.toContain('"elements"');
      expect(compact).not.toContain('\n');
      expect(compact.length).toBeLessThanOrEqual(160);
    }
    expect(lengths).toEqual([141, 159, 141]);
    // No element text or nested detail leaks into the manifest at all.
    const text = serializeManifest(manifest);
    expect(text).not.toContain('Привет');
    expect(text).not.toContain('const x = 1;');
    expect(text).not.toContain('inner');
  });
});

describe('buildManifest: ошибки компиляции/валидации (T1.10 M2)', () => {
  it('слайд с E225 (<marquee>) → lint слайда непустой, lint.errors ≥ 1, report.ok=false; чистая дека — 0/0 и ok', async () => {
    const slides = {
      '01-good.html': '---\nid: good\nlayout: free\ntitle: Good\n---\n<p data-id="p">ok</p>\n',
      '02-bad.html': '---\nid: bad\nlayout: free\ntitle: Bad\n---\n<marquee data-id="m">x</marquee>\n',
    };
    const root = tempDeck(slides, MINI_DECK_YAML);
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { validate: validateSlideAsFn() });
    expect(compiled.errors.map((error) => error.code)).toEqual(['E225']);
    expect(compiled.slides.map((slide) => slide.slide.id)).toEqual(['good']);

    const manifest = buildManifest(deck, compiled);
    expect(manifest.slides_detail.map((slide) => slide.id)).toEqual(['good', 'bad']);
    // the failed slide is not silently clean: its lint carries the validation issue
    expect(manifest.slides_detail[0]!.lint).toEqual([]);
    expect(manifest.slides_detail[1]!.lint).toEqual([{ rule: 'L012', severity: 'error' }]);
    expect(manifest.lint.errors).toBeGreaterThanOrEqual(1);
    expect(manifest.lint.errors).toBe(1);
    expect(manifest.lint).toEqual(compiledLintSummary(compiled));
    // pass-through summary semantics: an explicit summary is used as is (existing contract)
    expect(buildManifest(deck, compiled, { errors: 0, warnings: 0 }).lint).toEqual({ errors: 0, warnings: 0 });

    // buildDeck: report.ok === (manifest.lint.errors === 0); a failed slide is never ok.
    const built = await buildDeck(root, { manifest: true, validate: validateSlideAsFn(), write: false });
    expect(built.report.ok).toBe(false);
    expect(built.manifest!.lint.errors).toBe(1);
    expect(built.report.ok).toBe(built.manifest!.lint.errors === 0);
    expect(built.manifest!.slides_detail[1]!.lint).toEqual([{ rule: 'L012', severity: 'error' }]);

    // clean deck: 0/0 and ok
    const cleanRoot = tempDeck();
    const clean = await buildDeck(cleanRoot, { manifest: true, write: false });
    expect(clean.compiled.errors).toEqual([]);
    expect(clean.manifest!.lint).toEqual({ errors: 0, warnings: 0 });
    expect(clean.report.ok).toBe(true);
    expect(clean.report.ok).toBe(clean.manifest!.lint.errors === 0);
  });

  it('невалидный tokens.css (E219) → lint.errors ≥ 1 (deck-level), слайды собраны на fallback, report.ok=false', async () => {
    const badTokens = '.prs-slide {\n  --prs-color-accent: blue;\n}\n';
    const root = tempDeck();
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { deckTokens: badTokens });
    expect(compiled.errors.map((error) => error.code)).toEqual(['E219']);
    expect(compiled.slides).toHaveLength(3); // fallback: the slides are still compiled

    const manifest = buildManifest(deck, compiled);
    // E219 is a deck-level error: the slides stay lint-clean, the summary is not.
    expect(manifest.slides_detail.every((slide) => slide.lint.length === 0)).toBe(true);
    expect(manifest.lint.errors).toBeGreaterThanOrEqual(1);
    expect(manifest.lint.errors).toBe(1);
    expect(manifest.lint).toEqual(compiledLintSummary(compiled));

    const built = await buildDeck(root, { manifest: true, write: false, deckTokens: badTokens });
    expect(built.compiled.errors.map((error) => error.code)).toEqual(['E219']);
    expect(built.report.ok).toBe(false);
    expect(built.manifest!.lint.errors).toBeGreaterThanOrEqual(1);
    expect(built.report.ok).toBe(built.manifest!.lint.errors === 0);
  });
});

describe('buildManifest: elements, notes, fragments, transition', () => {
  it('elements: верхнеуровневые (один уровень), без вложенных data-id и без текстов; steps — верхнеуровневые шаги (B2)', async () => {
    const { manifest } = await mini();
    const [a, b, c] = manifest.slides_detail as [ManifestSlide, ManifestSlide, ManifestSlide];

    expect(a.elements).toEqual([
      { id: 'title', kind: 'heading', slot: 'title', chars: 1 },
      { id: 'sub', kind: 'text', slot: 'subtitle', chars: 3 },
    ]);
    // `free`: no slots; `inner` (nested data-id) is addressable in the model but NOT expanded here.
    expect(b.elements).toEqual([
      { id: 'p', kind: 'text', chars: 6 },
      { id: 'group', kind: 'group', chars: 6 },
      { id: 'code', kind: 'code', chars: 12 },
    ]);
    expect(b.elements.some((el) => el.id === 'inner')).toBe(false);
    expect(c.elements).toEqual([
      { id: 'title', kind: 'heading', slot: 'title', chars: 1 },
      // T1.3b B2: each step is a top-level `[data-slot="steps"]` element (catalog shape);
      // children of a step (the `<p>`) are not addressable elements.
      { id: 'step-1', kind: 'group', slot: 'steps', chars: 3 },
      { id: 'step-2', kind: 'group', slot: 'steps', chars: 3 },
      { id: 'step-3', kind: 'group', slot: 'steps', chars: 5 },
    ]);

    const allowed = new Set(['id', 'kind', 'slot', 'chars']);
    for (const slide of manifest.slides_detail) {
      for (const el of slide.elements) {
        expect(Object.keys(el).every((key) => allowed.has(key))).toBe(true);
      }
    }
    // No nested elements leak: the steps' `<p>` children are not in `elements`.
    expect(c.elements.filter((el) => el.kind === 'list-item')).toEqual([]);
    expect(c.elements.some((el) => el.id === 's1' || el.id === 's2' || el.id === 's3')).toBe(false);
  });

  it('chars кода = длина исходника кода (после декодирования сущностей), а не длина HTML', async () => {
    const source = `---
id: code
layout: free
title: Code
---
<pre data-id="code"><code class="language-ts">if (a &lt; b &amp;&amp; c &gt; d) return 1;</code></pre>
`;
    const root = tempDeck({ '01-code.html': source }, 'id: c\ntitle: C\ntheme: default\n');
    const deck = readDeck(root);
    const manifest = buildManifest(deck, await compileDeck(deck, {}));
    const el = manifest.slides_detail[0]!.elements[0]!;
    expect(el).toEqual({ id: 'code', kind: 'code', chars: 'if (a < b && c > d) return 1;'.length });
    expect(el.chars).toBe(29);
    expect(JSON.stringify(manifest)).not.toContain('if (a');
  });

  it('notes = hasNotes; fragments — из CompiledSlide (steps: 3, хотя data-fragment в front matter нет)', async () => {
    const { manifest } = await mini();
    expect(manifest.slides_detail.map((slide) => slide.notes)).toEqual([false, true, false]);
    expect(manifest.slides_detail.map((slide) => slide.fragments)).toEqual([0, 0, 3]);
  });

  it('transition — эффективный: свой у слайда, иначе из deck.yaml; без обоих ключ опускается', async () => {
    const slides = {
      '01-x.html': '---\nid: x\nlayout: free\ntitle: X\n---\n<p data-id="p">x</p>\n',
      '02-y.html': '---\nid: y\nlayout: free\ntitle: Y\ntransition: none\n---\n<p data-id="p">y</p>\n',
    };
    const withDefault = tempDeck(slides, 'id: tr\ntitle: T\ntheme: default\ntransition: fade\n');
    const deck = readDeck(withDefault);
    const manifest = buildManifest(deck, await compileDeck(deck, {}));
    expect(manifest.slides_detail[0]!.transition).toBe('fade');
    expect(manifest.slides_detail[1]!.transition).toBe('none');

    const withoutDefault = tempDeck(slides, 'id: tr\ntitle: T\ntheme: default\n');
    const plain = readDeck(withoutDefault);
    const plainManifest = buildManifest(plain, await compileDeck(plain, {}));
    expect('transition' in plainManifest.slides_detail[0]!).toBe(false);
    expect(plainManifest.slides_detail[1]!.transition).toBe('none');
  });
});

describe('buildManifest: lint', () => {
  /** Stub lint (rules are T1.5b): two identical L005 warns + L003 error on `a`, L005 error on `b`. */
  const stubLint: LintFn = ({ slide }) => {
    if (slide.id === 'a') {
      return [
        issue('a', 'L005', 'warn', 'first'),
        issue('a', 'L005', 'warn', 'second'),
        issue('a', 'L003', 'error'),
      ];
    }
    if (slide.id === 'b') return [issue('b', 'L005', 'error')];
    return [];
  };

  it('lint слайда — различные { rule, severity } (без message/metrics, дубли схлопываются, порядок rule → severity), сводка — сумма issues', async () => {
    const root = tempDeck();
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { lint: stubLint });
    const manifest = buildManifest(deck, compiled);

    // Summary counts issues (2 warnings + 1 error on a, 1 error on b), not distinct pairs.
    expect(manifest.lint).toEqual({ errors: 2, warnings: 2 });
    expect(Object.keys(manifest.lint)).toEqual(['errors', 'warnings']);
    expect(manifest.slides_detail.map((slide) => slide.lint)).toEqual([
      [{ rule: 'L003', severity: 'error' }, { rule: 'L005', severity: 'warn' }],
      [{ rule: 'L005', severity: 'error' }],
      [],
    ]);
    for (const slide of manifest.slides_detail) {
      for (const ref of slide.lint) expect(Object.keys(ref)).toEqual(['rule', 'severity']);
    }
    // messages and metrics never reach deck.json
    const text = serializeManifest(manifest);
    expect(text).not.toContain('first');
    expect(text).not.toContain('metrics');
  });

  it('переданная сводка lint: { errors, warnings } используется как есть (per-slide lint остаётся из compiled)', async () => {
    const root = tempDeck();
    const deck = readDeck(root);
    const compiled = await compileDeck(deck, { lint: stubLint });
    const manifest = buildManifest(deck, compiled, { errors: 7, warnings: 9 });
    expect(manifest.lint).toEqual({ errors: 7, warnings: 9 });
    expect(Object.keys(manifest.lint)).toEqual(['errors', 'warnings']);
    expect(manifest.slides_detail.map((slide) => slide.lint)).toEqual([
      [{ rule: 'L003', severity: 'error' }, { rule: 'L005', severity: 'warn' }],
      [{ rule: 'L005', severity: 'error' }],
      [],
    ]);
    // explicit zeros are respected too (not treated as "absent")
    expect(buildManifest(deck, compiled, { errors: 0, warnings: 0 }).lint).toEqual({ errors: 0, warnings: 0 });
  });

  it('без lint-инъекции и без переданной сводки → lint: { errors: 0, warnings: 0 } и пустые списки', async () => {
    const { manifest } = await mini();
    expect(manifest.lint).toEqual({ errors: 0, warnings: 0 });
    expect(manifest.slides_detail.every((slide) => slide.lint.length === 0)).toBe(true);
  });
});

describe('writeManifest', () => {
  it('JSON.stringify(…, null, 2) + "\\n", LF, без BOM; повторная запись не меняет mtime; изменившийся манифест перезаписывается', async () => {
    const { root, manifest } = await mini();
    const file = join(root, 'deck.json');

    expect(writeManifest(root, manifest)).toEqual({ file: MANIFEST_FILE, written: true });
    const first = readFileSync(file, 'utf8');
    expect(first).toBe(`${JSON.stringify(manifest, null, 2)}\n`);
    expect(first.charCodeAt(0)).not.toBe(0xfeff);
    expect(first).not.toContain('\r');

    const past = new Date('2020-01-01T00:00:00.000Z');
    utimesSync(file, past, past);
    // Same manifest → byte comparison, no write, mtime untouched.
    expect(writeManifest(root, manifest)).toEqual({ file: MANIFEST_FILE, written: false });
    expect(Math.abs(statSync(file).mtimeMs - past.getTime())).toBeLessThan(1);

    // Changed summary → rewritten (mtime moves, content is the new document).
    const changed: DeckManifest = { ...manifest, lint: { errors: 1, warnings: 0 } };
    expect(writeManifest(root, changed)).toEqual({ file: MANIFEST_FILE, written: true });
    expect(statSync(file).mtimeMs).toBeGreaterThan(past.getTime());
    expect(readFileSync(file, 'utf8')).toBe(`${JSON.stringify(changed, null, 2)}\n`);
  });

  it('создаёт каталог деки, если его ещё нет, и кладёт deck.json внутрь', async () => {
    const { manifest } = await mini();
    const parent = tempDeck();
    const root = join(parent, 'nested', 'deck');
    expect(writeManifest(root, manifest)).toEqual({ file: MANIFEST_FILE, written: true });
    expect(existsSync(join(root, 'deck.json'))).toBe(true);
    expect(readFileSync(join(root, 'deck.json'), 'utf8')).toBe(serializeManifest(manifest));
  });
});

describe('buildDeck: интеграция манифеста', () => {
  it('manifest: true без engine пишет deck.json и возвращает manifest; thumbnails не создаются, флаги независимы', async () => {
    const root = tempDeck();
    // defaults: neither manifest nor thumbnails are written (opt-in T1.4 flags)
    const plain = await buildDeck(root, {});
    expect(plain.compiled.errors).toEqual([]);
    expect(plain.manifest).toBeUndefined();
    expect(plain.thumbnails).toEqual([]);
    expect(existsSync(join(root, 'deck.json'))).toBe(false);
    expect(existsSync(join(root, 'thumbnails'))).toBe(false);
    expect(plain.written).not.toContain('deck.json');

    const result = await buildDeck(root, { manifest: true });
    expect(result.compiled.errors).toEqual([]);
    expect(result.manifest).toBeDefined();
    expect(result.thumbnails).toEqual([]);
    expect(result.written).toContain('deck.json');
    expect(result.written).not.toContain('thumbnails/01.png');
    expect(existsSync(join(root, 'thumbnails'))).toBe(false);
    const onDisk = readFileSync(join(root, 'deck.json'), 'utf8');
    expect(onDisk).toBe(serializeManifest(result.manifest!));
    expect(JSON.parse(onDisk)).toEqual(result.manifest);
    expect(result.manifest!.slides_detail).toHaveLength(3);

    // rebuild: deck.json is unchanged → not rewritten, not in `written`
    const past = new Date('2020-01-01T00:00:00.000Z');
    utimesSync(join(root, 'deck.json'), past, past);
    const again = await buildDeck(root, { manifest: true });
    expect(again.written).not.toContain('deck.json');
    expect(Math.abs(statSync(join(root, 'deck.json')).mtimeMs - past.getTime())).toBeLessThan(1);
  });

  it('write: false: manifest возвращается, но ни deck.json, ни build/ не пишутся', async () => {
    const root = tempDeck();
    const result = await buildDeck(root, { manifest: true, write: false });
    expect(result.manifest).toBeDefined();
    expect(result.manifest!.slides).toBe(3);
    expect(result.written).toEqual([]);
    expect(result.thumbnails).toEqual([]);
    expect(existsSync(join(root, 'deck.json'))).toBe(false);
    expect(existsSync(join(root, 'build'))).toBe(false);
    expect(existsSync(join(root, 'thumbnails'))).toBe(false);
  });

  it('T1.6b п.7 + T1.10 M2: слайд с ошибкой компиляции остаётся в slides_detail: мета из исходника, elements [], lint = E600, fragments и thumb без рендера; id: "" не появляется', async () => {
    const slides = {
      '01-good.html': '---\nid: good\nlayout: free\ntitle: Good\n---\n<p data-id="p">ok</p>\n',
      '02-bad.html': [
        '---',
        'id: bad',
        'layout: diagram',
        'title: Bad',
        '---',
        '<h2 data-slot="title" data-id="title">Bad</h2>',
        '<pre class="mermaid" data-slot="diagram" data-id="flow">not a diagram</pre>',
        '<ul data-slot="notes" data-id="list">',
        '  <li data-id="n1" data-fragment="2">n</li>',
        '</ul>',
        '',
      ].join('\n'),
    };
    const root = tempDeck(slides, MINI_DECK_YAML);
    const deck = readDeck(root);
    // No engine: the Mermaid slide cannot be compiled (E600), the rest still is.
    const compiled = await compileDeck(deck, {});
    expect(compiled.errors.map((error) => error.code)).toEqual(['E600']);
    expect(compiled.slides.map((slide) => slide.slide.id)).toEqual(['good']);

    const manifest = buildManifest(deck, compiled);
    expect(manifest.slides).toBe(2);
    expect(manifest.slides_detail.map((slide) => slide.id)).toEqual(['good', 'bad']);
    const bad = manifest.slides_detail[1]!;
    expect(bad).toMatchObject({
      id: 'bad',
      index: 1,
      file: 'slides/02-bad.html',
      layout: 'diagram',
      title: 'Bad',
      fragments: 2, // fallback to the explicit data-fragment when CompiledSlide is absent
      notes: false,
      thumb: 'thumbnails/02.png',
    });
    // T1.6b п.7: the slide was not compiled/reconciled, so it has no addressable ids:
    // elements is [] (not a list of `{ id: '' }`); the compiled slide keeps its elements.
    expect(bad.elements).toEqual([]);
    expect(manifest.slides_detail[0]!.elements.map((el) => el.id)).toEqual(['p']);
    const text = serializeManifest(manifest);
    expect(text).not.toContain('"id": ""');
    for (const slide of manifest.slides_detail) {
      for (const el of slide.elements) expect(el.id, `${slide.id}: пустой id элемента`).not.toBe('');
    }
    // T1.10 M2: a slide that failed to compile is not silently clean: its lint carries
    // the compile error code, and the deck summary counts it (`report.ok=false`).
    expect(bad.lint).toEqual([{ rule: 'E600', severity: 'error' }]);
    expect(manifest.lint).toEqual({ errors: 1, warnings: 0 });
  });
});
