import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

import {
  LAYOUT_IDS,
  PresentationError,
  createDeck,
  elementText,
  parseSlide,
  readDeck,
  readDeckYaml,
  scaffoldSlide,
  slideFromParsed,
  validateSlide,
  writeDeckYaml,
  type ParsedElement,
} from '@prs/core';

const DECK_YAML_SNAPSHOT = fileURLToPath(new URL('../../snapshots/manifest/deck.yaml', import.meta.url));

const tmpRoots: string[] = [];
afterEach(() => {
  while (tmpRoots.length) rmSync(tmpRoots.pop()!, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'prs-create-'));
  tmpRoots.push(root);
  return root;
}

function topOf(source: string): ParsedElement[] {
  const out: ParsedElement[] = [];
  for (const node of parseSlide(source, { file: 'slides/01-new.html' }).nodes) if (node.type === 'element') out.push(node);
  return out;
}

async function deckError(root: string, options: Parameters<typeof createDeck>[1]): Promise<PresentationError> {
  try {
    await createDeck(root, options);
  } catch (error) {
    expect(error).toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('ожидалась ошибка createDeck');
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true }).trim();
}

// T1.6b п.8: createDeck runs real git; under the full parallel verify run a 5 s default
// is too tight. Every suite of this file gets an explicit 30 s test timeout.
describe('scaffoldSlide: все 15 раскладок', { timeout: 30_000 }, () => {
  it.each([...LAYOUT_IDS])('%s: source валиден, front matter id/layout/title, data-id на месте, LF + один \\n', (id) => {
    const source = scaffoldSlide(id);
    expect(source.endsWith('\n')).toBe(true);
    expect(source.endsWith('\n\n')).toBe(false);
    expect(source).not.toContain('\r');
    expect(source.charCodeAt(0)).not.toBe(0xfeff);
    const parsed = parseSlide(source, { file: 'slides/01-new.html' });
    expect(parsed.frontMatter.id).toBe(id);
    expect(parsed.frontMatter.layout).toBe(id);
    expect(typeof parsed.frontMatter.title).toBe('string');
    expect(String(parsed.frontMatter.title).length).toBeGreaterThan(0);
    const slide = slideFromParsed(parsed, { index: 0, file: 'slides/01-new.html' });
    expect(validateSlide(slide)).toEqual([]);
    const top = topOf(source);
    expect(top.length).toBeGreaterThan(0);
    for (const el of top) expect(el.id, `${id}: верхнеуровневый <${el.tag}> без data-id`).toBeDefined();
    for (const el of top) {
      if (el.tag !== 'ul' && el.tag !== 'ol') continue;
      for (const child of el.children) {
        if (child.type === 'element' && child.tag === 'li') expect(child.id, `${id}: li без data-id`).toBeDefined();
      }
    }
    for (const el of parsed.allElements) expect(el.tag, `${id}: <${el.tag}>`).not.toBe('script');
  });

  it('scaffoldSlide(id) идемпотентен и детерминирован: два вызова дают одинаковый источник', () => {
    for (const id of ['bullets', 'steps', 'free']) {
      expect(scaffoldSlide(id)).toBe(scaffoldSlide(id));
    }
  });

  it('шаблоны не содержат пустых обязательных слотов: placeholder-текст присутствует', () => {
    for (const id of LAYOUT_IDS) {
      const source = scaffoldSlide(id);
      const parsed = parseSlide(source, { file: 'slides/01-new.html' });
      if (id === 'free') {
        expect(parsed.styles).toEqual([]);
        continue;
      }
      for (const el of topOf(source)) expect(el.slot, id).toBeDefined();
    }
  });
});

describe('scaffoldSlide: title, id, экранирование', { timeout: 30_000 }, () => {
  it('title попадает во front matter и в heading слота title; placeholder остальных слотов сохраняется', () => {
    const source = scaffoldSlide('bullets', { title: 'Сложность алгоритма', id: 'complexity' });
    const parsed = parseSlide(source, { file: 'slides/01-complexity.html' });
    expect(parsed.frontMatter).toMatchObject({ id: 'complexity', layout: 'bullets', title: 'Сложность алгоритма' });
    const slide = slideFromParsed(parsed, { index: 0, file: 'slides/01-complexity.html' });
    expect(validateSlide(slide)).toEqual([]);
    const title = parsed.allElements.find((el) => el.slot === 'title');
    expect(elementText(title as ParsedElement)).toBe('Сложность алгоритма');
    expect(source).toContain('<h2 data-slot="title" data-id="title">Сложность алгоритма</h2>');
    expect(source).toContain('<li data-id="b1">Первый тезис</li>');
    expect(source).toMatch(/^---\nid: complexity\nlayout: bullets\ntitle: Сложность алгоритма\n---\n<h2/);
  });

  it('id выводится из латинского title; без id и с кириллическим title — fallback на id раскладки', () => {
    const latin = parseSlide(scaffoldSlide('bullets', { title: 'Binary Search' }), { file: 'slides/01-x.html' });
    expect(latin.frontMatter.id).toBe('binary-search');
    expect(latin.frontMatter.title).toBe('Binary Search');
    expect(elementText(latin.allElements.find((el) => el.slot === 'title') as ParsedElement)).toBe('Binary Search');

    const cyrillic = parseSlide(scaffoldSlide('bullets', { title: 'Бинарный поиск' }), { file: 'slides/01-x.html' });
    expect(cyrillic.frontMatter.id).toBe('bullets');
    expect(cyrillic.frontMatter.title).toBe('Бинарный поиск');
    expect(elementText(cyrillic.allElements.find((el) => el.slot === 'title') as ParsedElement)).toBe('Бинарный поиск');
  });

  it('title с HTML-спецсимволами экранируется в теле и корректно читается из YAML', () => {
    const title = 'A < B & C > D';
    const source = scaffoldSlide('bullets', { title, id: 'special' });
    expect(source).toContain('A &lt; B &amp; C &gt; D');
    const parsed = parseSlide(source, { file: 'slides/01-special.html' });
    expect(parsed.frontMatter.title).toBe(title);
    const slide = slideFromParsed(parsed, { index: 0, file: 'slides/01-special.html' });
    expect(validateSlide(slide)).toEqual([]);
    expect(elementText(parsed.allElements.find((el) => el.slot === 'title') as ParsedElement)).toBe(title);
  });

  it('title с двоеточием/кавычками/# остаётся строкой front matter; title «true»/«2026» не превращаются в bool/number', () => {
    for (const title of ['Поиск: "быстрый" путь', 'C# и F#', 'true', '2026', '— тире в начале']) {
      const source = scaffoldSlide('title', { title });
      const parsed = parseSlide(source, { file: 'slides/01-t.html' });
      expect(parsed.frontMatter.title, title).toBe(title);
      const slide = slideFromParsed(parsed, { index: 0, file: 'slides/01-t.html' });
      expect(validateSlide(slide), title).toEqual([]);
      expect(elementText(parsed.allElements.find((el) => el.slot === 'title') as ParsedElement)).toBe(title);
    }
  });

  it('M1: title Null/True/False/2026/1e3/0/16:9 → id остаётся строкой, slide.id непустой, readDeck проходит', () => {
    const cases: [title: string, id: string][] = [
      ['Null', 'null'],
      ['True', 'true'],
      ['False', 'false'],
      ['2026', '2026'],
      ['1e3', '1e3'],
      ['0', '0'],
      ['16:9', '16-9'],
    ];
    for (const [title, expectedId] of cases) {
      const source = scaffoldSlide('title', { title });
      const parsed = parseSlide(source, { file: 'slides/01-x.html' });
      expect(typeof parsed.frontMatter.id, title).toBe('string');
      expect(parsed.frontMatter.id, title).toBe(expectedId);
      expect(typeof parsed.frontMatter.title, title).toBe('string');
      expect(parsed.frontMatter.title, title).toBe(title);
      expect(typeof parsed.frontMatter.layout, title).toBe('string');
      expect(source, title).toContain(`id: "${expectedId}"\n`);
      expect(source, title).toContain(`title: ${JSON.stringify(title)}\n`);
      const slide = slideFromParsed(parsed, { index: 0, file: 'slides/01-x.html' });
      expect(slide.id, title).toBe(expectedId);
      expect(slide.id.length, title).toBeGreaterThan(0);
      expect(validateSlide(slide), title).toEqual([]);

      // readDeck passes on a real deck: the id is a string, unique and non-empty.
      const root = tempRoot();
      writeFileSync(join(root, 'deck.yaml'), 'id: t1\ntitle: T\n');
      mkdirSync(join(root, 'slides'));
      writeFileSync(join(root, 'slides', '01-x.html'), source);
      const deck = readDeck(root);
      expect(deck.slides, title).toHaveLength(1);
      expect(typeof deck.slides[0]?.id, title).toBe('string');
      expect(deck.slides[0]?.id, title).toBe(expectedId);
      expect(validateSlide(deck.slides[0]!), title).toEqual([]);
    }
  });

  it('M1: явный id «null»/«true»/«false»/«2026»/«1e3»/«0» экранируется и читается строкой', () => {
    for (const id of ['null', 'true', 'false', '2026', '1e3', '0']) {
      const source = scaffoldSlide('bullets', { title: 'Обычный заголовок', id });
      expect(source, id).toContain(`id: "${id}"\n`);
      const parsed = parseSlide(source, { file: 'slides/01-x.html' });
      expect(typeof parsed.frontMatter.id, id).toBe('string');
      expect(parsed.frontMatter.id, id).toBe(id);
      const slide = slideFromParsed(parsed, { index: 0, file: 'slides/01-x.html' });
      expect(slide.id, id).toBe(id);
      expect(validateSlide(slide), id).toEqual([]);
    }
  });

  it('quote: title только во front matter (слота title нет); free: заменяется heading с data-id="title"', () => {
    const quoteSource = scaffoldSlide('quote', { title: 'Главный вывод', id: 'takeaway' });
    const quote = parseSlide(quoteSource, { file: 'slides/01-takeaway.html' });
    expect(quote.frontMatter).toMatchObject({ id: 'takeaway', layout: 'quote', title: 'Главный вывод' });
    expect(quoteSource).toContain('Цитата, которая задаёт тон всему выступлению.');
    expect(validateSlide(slideFromParsed(quote, { index: 0, file: 'slides/01-takeaway.html' }))).toEqual([]);

    const freeSource = scaffoldSlide('free', { title: 'Схема', id: 'scheme' });
    const free = parseSlide(freeSource, { file: 'slides/01-scheme.html' });
    expect(free.frontMatter).toMatchObject({ id: 'scheme', layout: 'free', title: 'Схема' });
    expect(freeSource).toContain('<h2 data-id="title">Схема</h2>');
    expect(validateSlide(slideFromParsed(free, { index: 0, file: 'slides/01-scheme.html' }))).toEqual([]);
  });

  it('пустой/пробельный title трактуется как отсутствующий: front matter title = имя раскладки', () => {
    const source = scaffoldSlide('bullets', { title: '   ' });
    const parsed = parseSlide(source, { file: 'slides/01-x.html' });
    expect(parsed.frontMatter.title).toBe('Список');
    expect(parsed.frontMatter.id).toBe('bullets');
    expect(elementText(parsed.allElements.find((el) => el.slot === 'title') as ParsedElement)).toBe('Заголовок слайда');
  });

  it('неизвестная раскладка → E200 с перечнем доступных', () => {
    try {
      scaffoldSlide('nope');
      throw new Error('ожидалась ошибка');
    } catch (error) {
      expect(error).toBeInstanceOf(PresentationError);
      const err = error as PresentationError;
      expect(err.code).toBe('E200');
      expect(err.message).toContain('неизвестная раскладка «nope»');
      expect(err.details?.available).toEqual([...LAYOUT_IDS]);
      expect(err.details?.layout).toBe('nope');
    }
  });

  it('недопустимый/слишком длинный/пустой id → E202; корректный явный id используется', () => {
    for (const id of ['Bad_ID', 'Binary Search', '-bad', 'bad-', 'a--b', 'x'.repeat(65)]) {
      expect(() => scaffoldSlide('bullets', { id }), id).toThrow(PresentationError);
      try {
        scaffoldSlide('bullets', { id });
      } catch (error) {
        expect((error as PresentationError).code, id).toBe('E202');
        expect((error as PresentationError).message, id).toContain('binary-search');
      }
    }
    expect(() => scaffoldSlide('bullets', { id: '   ' })).toThrow(PresentationError);
    const ok = parseSlide(scaffoldSlide('bullets', { title: 'Другой заголовок', id: 'custom-id' }), { file: 'slides/01-custom-id.html' });
    expect(ok.frontMatter.id).toBe('custom-id');
    expect(ok.frontMatter.title).toBe('Другой заголовок');
  });

  it('title с переводом строки → E202 (front matter title — одна строка, ADR-01 §2)', () => {
    try {
      scaffoldSlide('bullets', { title: 'Первая\nвторая' });
      throw new Error('ожидалась ошибка');
    } catch (error) {
      expect(error).toBeInstanceOf(PresentationError);
      expect((error as PresentationError).code).toBe('E202');
      expect((error as PresentationError).message).toContain('одну строку');
    }
  });
});

describe('createDeck: структура деки (SPEC §2)', { timeout: 30_000 }, () => {
  it('создаёт <root>/<slug>/ с deck.yaml, .gitattributes, .gitignore, assets/, slides/, theme/ и двумя слайдами', async () => {
    const root = tempRoot();
    const result = await createDeck(root, { title: 'Binary Search' });
    expect(result).toMatchObject({
      deckId: 'binary-search',
      slug: 'binary-search',
      title: 'Binary Search',
      theme: 'default',
      root: join(root, 'binary-search'),
      warnings: [],
      git: { initialized: true, committed: true },
    });
    expect(result.root.startsWith(root)).toBe(true);
    expect(result.files).toEqual(['deck.yaml', '.gitattributes', '.gitignore', 'slides/01-title.html', 'slides/02-summary.html']);
    expect(result.directories).toEqual(['assets', 'slides', 'theme']);
    for (const file of result.files) expect(existsSync(join(result.root, file)), file).toBe(true);
    for (const dir of result.directories) expect(statSync(join(result.root, dir)).isDirectory(), dir).toBe(true);
    expect(readdirSync(join(result.root, 'theme'))).toEqual([]); // theme/ без файла
    expect(readdirSync(join(result.root, 'assets'))).toEqual([]);
    expect(readdirSync(join(result.root, 'slides')).sort()).toEqual(['01-title.html', '02-summary.html']);
    expect(readdirSync(result.root).sort()).toEqual(['.git', '.gitattributes', '.gitignore', 'assets', 'deck.yaml', 'slides', 'theme']);
  });

  it('deck.yaml: format: 1, id, title, theme: default, aspect: 16:9; читается readDeckYaml', async () => {
    const root = tempRoot();
    const { root: deckRoot } = await createDeck(root, { title: 'Binary Search', slug: 'algo-search' });
    expect(readDeckYaml(deckRoot)).toEqual({
      format: 1,
      id: 'algo-search',
      title: 'Binary Search',
      theme: 'default',
      aspect: '16:9',
    });
    const text = readFileSync(join(deckRoot, 'deck.yaml'), 'utf8');
    // T1.2b (n2): deck.yaml is human-readable — keys and safe strings unquoted, `16:9` quoted,
    // `format` stays a number. The snapshot pins the exact bytes.
    expect(text).toBe(readFileSync(DECK_YAML_SNAPSHOT, 'utf8'));
    for (const line of ['format: 1', 'id: algo-search', 'title: Binary Search', 'theme: default', 'aspect: "16:9"']) {
      expect(text.split('\n'), line).toContain(line);
    }
    expect(text).not.toContain('"format"');
    expect(text).not.toContain('"id"');
    expect(text).not.toContain('"title"');
    expect(text).not.toContain('"theme"');
    expect(text).not.toContain("aspect: 16:9");
    expect(text).not.toContain('\r');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('writeDeckYaml (n2): читаемые ключи/строки; 16:9, true и числа-строки — в кавычках; многострочный notes — блок |; round-trip', () => {
    const root = tempRoot();
    const text = writeDeckYaml(root, {
      format: 1,
      id: 'demo',
      title: 'true',
      theme: 'default',
      aspect: '16:9',
      transition: 'fade',
      notes: 'первая строка\nвторая строка\n',
    });
    expect(text).toBe(
      [
        'format: 1',
        'id: demo',
        'title: "true"',
        'theme: default',
        'aspect: "16:9"',
        'transition: fade',
        'notes: |',
        '  первая строка',
        '  вторая строка',
        '',
      ].join('\n'),
    );
    // Keys and safe strings are unquoted; YAML-1.1-ambiguous strings stay quoted.
    expect(text).not.toMatch(/^"/m);
    expect(text).toContain('format: 1\n');
    expect(text).toContain('aspect: "16:9"\n');
    expect(readFileSync(join(root, 'deck.yaml'), 'utf8')).toBe(text);
    expect(readDeckYaml(root)).toEqual({
      format: 1,
      id: 'demo',
      title: 'true',
      theme: 'default',
      aspect: '16:9',
      transition: 'fade',
      notes: 'первая строка\nвторая строка\n',
    });

    for (const [title, quoted] of [
      ['16:9', '"16:9"'],
      ['2026', '"2026"'],
      ['0', '"0"'],
      ['1e3', '"1e3"'],
      ['Null', '"Null"'],
      ['yes', '"yes"'],
    ] as const) {
      const written = writeDeckYaml(root, { format: 1, id: 'demo', title, theme: 'default' });
      expect(written, title).toContain(`title: ${quoted}\n`);
      expect(readDeckYaml(root).title, title).toBe(title);
    }
    // A safe title stays plain and is read back unchanged.
    const plain = writeDeckYaml(root, { format: 1, id: 'demo', title: 'Binary Search', theme: 'default', aspect: '16:9' });
    expect(plain).toContain('title: Binary Search\n');
    expect(readDeckYaml(root).title).toBe('Binary Search');
  });

  it('.gitattributes = «* text=auto eol=lf», .gitignore = «build/», «deck.json», «*.tmp» (Q1); все файлы — UTF-8 без BOM и LF', async () => {
    const root = tempRoot();
    const { root: deckRoot } = await createDeck(root, { title: 'Binary Search' });
    expect(readFileSync(join(deckRoot, '.gitattributes'), 'utf8')).toBe('* text=auto eol=lf\n');
    // T5.1 Q1: thumbnails/ and export/ are committed; build artefacts, deck.json and temp files are not.
    expect(readFileSync(join(deckRoot, '.gitignore'), 'utf8')).toBe('build/\ndeck.json\n*.tmp\n');
    for (const file of ['deck.yaml', '.gitattributes', '.gitignore', 'slides/01-title.html', 'slides/02-summary.html']) {
      const bytes = readFileSync(join(deckRoot, file));
      expect(bytes[0], `${file}: BOM`).not.toBe(0xef);
      const text = bytes.toString('utf8');
      expect(text, `${file}: CRLF`).not.toContain('\r');
      expect(text.endsWith('\n'), `${file}: завершающий \\n`).toBe(true);
      expect(text.endsWith('\n\n'), `${file}: ровно один \\n`).toBe(false);
    }
  });

  it('слайды: 01-title (layout title, title деки) и 02-summary (layout summary); readDeck + validateSlide → 0 issues', async () => {
    const root = tempRoot();
    const { root: deckRoot } = await createDeck(root, { title: 'Binary Search' });
    const deck = readDeck(deckRoot);
    expect(deck.id).toBe('binary-search');
    expect(deck.slug).toBe('binary-search');
    expect(deck.title).toBe('Binary Search');
    expect(deck.theme).toBe('default');
    expect(deck.slides.map((slide) => [slide.file, slide.layout, slide.title, slide.id])).toEqual([
      ['slides/01-title.html', 'title', 'Binary Search', 'title'],
      ['slides/02-summary.html', 'summary', 'Итоги', 'summary'],
    ]);
    for (const slide of deck.slides) expect(validateSlide(slide), slide.file).toEqual([]);
    expect(deck.warnings).toEqual([]);
    const titleHtml = readFileSync(join(deckRoot, 'slides', '01-title.html'), 'utf8');
    expect(titleHtml).toContain('<h1 data-slot="title" data-id="title">Binary Search</h1>');
  });
});

describe('createDeck: git', { timeout: 30_000 }, () => {
  it('git init + initial commit «deck: created»; один коммит, чистое дерево, автор Presentation Studio', async () => {
    const root = tempRoot();
    const { root: deckRoot } = await createDeck(root, { title: 'Binary Search' });
    expect(git(deckRoot, ['rev-parse', '--is-inside-work-tree'])).toBe('true');
    expect(git(deckRoot, ['log', '-1', '--pretty=%s'])).toBe('deck: created');
    expect(git(deckRoot, ['rev-list', '--count', 'HEAD'])).toBe('1');
    expect(git(deckRoot, ['log', '-1', '--pretty=%an'])).toBe('Presentation Studio');
    expect(git(deckRoot, ['status', '--porcelain'])).toBe('');
    expect(git(deckRoot, ['ls-files']).split(/\r?\n/).sort()).toEqual(
      ['.gitattributes', '.gitignore', 'deck.yaml', 'slides/01-title.html', 'slides/02-summary.html'].sort(),
    );
  });

  it('git отсутствует → предупреждение, не ошибка: файлы на месте, git.committed = false', async () => {
    const root = tempRoot();
    const result = await createDeck(root, { title: 'No Git Deck', gitExecutable: 'prs-missing-git-binary-xyz-123' });
    expect(result.slug).toBe('no-git-deck');
    expect(result.git).toEqual({ initialized: false, committed: false });
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('git не найден');
    for (const file of result.files) expect(existsSync(join(result.root, file)), file).toBe(true);
    expect(existsSync(join(result.root, '.git'))).toBe(false);
    const deck = readDeck(result.root);
    expect(deck.slides).toHaveLength(2);
    for (const slide of deck.slides) expect(validateSlide(slide)).toEqual([]);
  });
});

describe('createDeck: slug, title, theme', { timeout: 30_000 }, () => {
  it('title «Бинарный поиск» без slug → E203 с подсказкой my-deck (n3); каталог не создаётся', async () => {
    const root = tempRoot();
    const err = await deckError(root, { title: 'Бинарный поиск' });
    expect(err.code).toBe('E203');
    expect(err.message).toContain('Бинарный поиск');
    expect(err.message).toContain('транслитерация');
    expect(err.message).toContain('slug');
    // T1.2b (n3): the neutral example is `my-deck`, not `binary-search`.
    expect(err.message).toContain('slug: "my-deck"');
    expect(err.message).not.toContain('binary-search');
    expect(readdirSync(root)).toEqual([]);
  });

  it('E203: если в title есть латинские слова, подсказка slug строится из них; иначе my-deck (n3)', async () => {
    const root = tempRoot();
    const mixed = await deckError(root, { title: 'Бинарный поиск: Binary Search' });
    expect(mixed.code).toBe('E203');
    expect(mixed.message).toContain('slug: "binary-search"');
    expect(mixed.message).not.toContain('my-deck');
    expect(readdirSync(root)).toEqual([]);

    const mixedCase = await deckError(root, { title: 'Алгоритмы — Hash Table & Graphs' });
    expect(mixedCase.code).toBe('E203');
    expect(mixedCase.message).toContain('slug: "hash-table-graphs"');

    const symbols = await deckError(root, { title: '!!!' });
    expect(symbols.code).toBe('E203');
    expect(symbols.message).toContain('slug: "my-deck"');
    expect(readdirSync(root)).toEqual([]);
  });

  it('title «Бинарный поиск» + явный slug → дека создана, title сохранён (и в deck.yaml, и в слайде 01)', async () => {
    const root = tempRoot();
    const result = await createDeck(root, { title: 'Бинарный поиск', slug: 'binary-search' });
    expect(result).toMatchObject({ slug: 'binary-search', deckId: 'binary-search', root: join(root, 'binary-search') });
    expect(readDeckYaml(result.root).title).toBe('Бинарный поиск');
    const deck = readDeck(result.root);
    expect(deck.slides[0]?.title).toBe('Бинарный поиск');
    expect(readFileSync(join(result.root, 'slides', '01-title.html'), 'utf8')).toContain('<h1 data-slot="title" data-id="title">Бинарный поиск</h1>');
    for (const slide of deck.slides) expect(validateSlide(slide)).toEqual([]);
  });

  it('slug из латинского title: нижний регистр, пробелы/знаки → дефисы; title обрезается по краям', async () => {
    const root = tempRoot();
    const result = await createDeck(root, { title: '  Binary Search: Part 2!  ' });
    expect(result.slug).toBe('binary-search-part-2');
    expect(result.title).toBe('Binary Search: Part 2!');
    const deck = readDeck(result.root);
    expect(deck.title).toBe('Binary Search: Part 2!');
    expect(deck.slides[0]?.title).toBe('Binary Search: Part 2!');
  });

  it('недопустимый slug → E204; пустой slug → E204; title без латинских букв и без slug → E203', async () => {
    const root = tempRoot();
    for (const slug of ['Binary Search', 'bad_slug', '-bad', 'bad-', 'a--b', 'x'.repeat(65), '']) {
      const err = await deckError(root, { title: 'Binary Search', slug });
      expect(err.code, slug).toBe('E204');
      expect(err.message, slug).toContain('binary-search');
    }
    expect(readdirSync(root)).toEqual([]);
    const symbols = await deckError(root, { title: '!!!' });
    expect(symbols.code).toBe('E203');
    expect(readdirSync(root)).toEqual([]);
  });

  it('пустой/пробельный/многострочный title → E202; каталог не создаётся', async () => {
    const root = tempRoot();
    for (const title of ['', '   ', 'Первая\nвторая']) {
      const err = await deckError(root, { title });
      expect(err.code, JSON.stringify(title)).toBe('E202');
    }
    expect(readdirSync(root)).toEqual([]);
  });

  it('theme: default (по умолчанию и явно) — ок; другая тема → E202 с указанием единственного бандла', async () => {
    const root = tempRoot();
    const err = await deckError(root, { title: 'Dark Deck', theme: 'dark' });
    expect(err.code).toBe('E202');
    expect(err.message).toContain('тема «dark» недоступна');
    expect(err.message).toContain('default');
    expect(readdirSync(root)).toEqual([]);
    const result = await createDeck(root, { title: 'Default Theme', slug: 'default-theme', theme: 'default' });
    expect(result.theme).toBe('default');
    expect(readDeckYaml(result.root).theme).toBe('default');
  });

  it('существующий каталог деки → E205; существующие файлы не перезаписываются', async () => {
    const root = tempRoot();
    const first = await createDeck(root, { title: 'Twice Deck' });
    const before = readFileSync(join(first.root, 'deck.yaml'), 'utf8');
    const err = await deckError(root, { title: 'Twice Deck' });
    expect(err.code).toBe('E205');
    expect(err.message).toContain('уже существует');
    expect(readFileSync(join(first.root, 'deck.yaml'), 'utf8')).toBe(before);
  });
});
