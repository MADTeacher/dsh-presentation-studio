import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ERROR_CODES,
  PresentationError,
  readDeck,
  toDeck,
  validateSlide,
  type ValidationIssue,
} from '@prs/core';

import { expectAt, locOf, slideFromSource, slideSource } from './helpers';

const tmpRoots: string[] = [];
afterEach(() => {
  while (tmpRoots.length) rmSync(tmpRoots.pop()!, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'prs-fm-'));
  tmpRoots.push(root);
  return root;
}

/** Slide from a front matter body (without the `---` fences) and body; front matter starts on line 2. */
function fmSource(frontMatter: string, body = '<p data-id="p-1">x</p>\n'): string {
  return `---\n${frontMatter}\n---\n${body}`;
}

function validateSource(source: string): ValidationIssue[] {
  return validateSlide(slideFromSource(source));
}

/** 1-based position of a raw index in `source` (for needles that repeat or are empty). */
function locAt(source: string, index: number): { line: number; column: number } {
  const before = source.slice(0, index).split('\n');
  return { line: before.length, column: (before[before.length - 1]?.length ?? 0) + 1 };
}

function writeDeck(slides: Record<string, string>): string {
  const root = tempRoot();
  writeFileSync(join(root, 'deck.yaml'), 'id: test-deck\ntitle: Тест\n');
  mkdirSync(join(root, 'slides'));
  for (const [name, source] of Object.entries(slides)) writeFileSync(join(root, 'slides', name), source);
  return root;
}

function catchError(fn: () => unknown): PresentationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('ожидалась PresentationError');
}

describe('front matter (M2): id / layout / title обязательны и строки', () => {
  it('валидный front matter с transition и notes строкой → 0 issues', () => {
    const source = fmSource('id: ok-slide\nlayout: free\ntitle: Заголовок\ntransition: fade\nnotes: |\n  Заметка');
    expect(validateSource(source)).toEqual([]);
  });

  it('отсутствие title → L012/E221 на 1:1, остальные поля не считаются отсутствующими', () => {
    const source = fmSource('id: no-title\nlayout: free');
    const issues = validateSource(source);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221', line: 1, column: 1, file: 'slides/01-test.html' });
    expect(issue.message).toContain('«title»');
    expect(issue.message).toContain('отсутствует');
    expect(issue.metrics).toMatchObject({ code: 'E221', field: 'title' });
  });

  it('отсутствие id → E222, отсутствие layout → E221; обе позиции 1:1 и без каскадного E200', () => {
    const source = fmSource('title: Без обязательных');
    const issues = validateSource(source);
    expect(issues.map((issue) => issue.code).sort()).toEqual(['E221', 'E222']);
    for (const issue of issues) {
      expect(issue).toMatchObject({ rule: 'L012', severity: 'error', line: 1, column: 1 });
    }
    expect(issues.find((issue) => issue.code === 'E221')?.metrics).toMatchObject({ field: 'layout' });
    expect(issues.find((issue) => issue.code === 'E222')?.metrics).toMatchObject({ field: 'id' });
    expect(issues.some((issue) => issue.code === 'E200')).toBe(false);
  });

  it('front matter отсутствует целиком → E221/E222 на 1:1 (id, layout, title)', () => {
    const source = '<p data-id="p-1">x</p>\n';
    const issues = validateSource(source);
    expect(issues).toHaveLength(3);
    expect(issues.map((issue) => issue.code).sort()).toEqual(['E221', 'E221', 'E222']);
    expect(issues.map((issue) => issue.metrics.field).sort()).toEqual(['id', 'layout', 'title']);
    for (const issue of issues) expect({ line: issue.line, column: issue.column }).toEqual({ line: 1, column: 1 });
  });

  it.each(['Bad_ID', 'Binary Search', '-bad', 'bad-', 'a--b', 'Bad', 'é', 'a'.repeat(65)])(
    'недопустимый id %j → E222 с позицией значения',
    (id) => {
      const source = fmSource(`id: ${JSON.stringify(id)}\nlayout: free\ntitle: Тест`);
      const issues = validateSource(source);
      expect(issues).toHaveLength(1);
      const issue = issues[0]!;
      expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E222' });
      expect(issue.message).toContain('недопустимый id слайда');
      expect(issue.message).toContain('binary-search');
      expect(issue.metrics).toMatchObject({ field: 'id', id });
      expectAt(issue, source, JSON.stringify(id));
    },
  );

  it('id: "" → E222 на значении; id ровно 64 символа — валиден', () => {
    const empty = fmSource('id: ""\nlayout: free\ntitle: Тест');
    const emptyIssues = validateSource(empty);
    expect(emptyIssues).toHaveLength(1);
    expect(emptyIssues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E222' });
    expectAt(emptyIssues[0], empty, '""');

    const ok64 = 'a'.repeat(64);
    const ok = fmSource(`id: ${ok64}\nlayout: free\ntitle: Тест`);
    expect(validateSource(ok)).toEqual([]);
  });

  it.each([
    ['123', '123'],
    ['true', 'true'],
    ['null', 'null'],
    ['[a]', '[a]'],
  ])('id не строка (%s) → E222 с позицией значения', (raw, needle) => {
    const source = fmSource(`id: ${raw}\nlayout: free\ntitle: Тест`);
    const issues = validateSource(source);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E222' });
    expect(issue.message).toContain('«id»');
    expect(issue.message).toContain('строкой');
    expectAt(issue, source, needle);
  });

  it('layout: [free] → E221 с позицией значения и без каскадного E200', () => {
    const source = fmSource('id: t1\nlayout: [free]\ntitle: Тест');
    const issues = validateSource(source);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
    expect(issue.message).toContain('«layout»');
    expect(issue.message).toContain('строкой');
    expect(issue.metrics).toMatchObject({ field: 'layout' });
    expectAt(issue, source, '[free]');
  });

  it('неизвестная строка layout → E200 на 1:1, а ошибки других полей front matter тоже возвращаются', () => {
    const source = fmSource('id: Bad_ID\nlayout: nope\ntitle: Тест');
    const issues = validateSource(source);
    expect(issues.map((issue) => issue.code)).toEqual(['E200', 'E222']);
    expect(issues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E200', line: 1, column: 1 });
    expect(issues[0]?.message).toContain('неизвестная раскладка «nope»');
    expectAt(issues[1], source, 'Bad_ID');
  });

  it('title: [a] → E221 с позицией значения', () => {
    const source = fmSource('id: t1\nlayout: free\ntitle: [a]');
    const issues = validateSource(source);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
    expect(issue.message).toContain('«title»');
    expect(issue.message).toContain('строкой');
    expect(issue.metrics).toMatchObject({ field: 'title' });
    expectAt(issue, source, '[a]');
  });

  it.each(['2026', 'true', 'null'])('title: %s (не строка) → E221 с позицией значения; число/булево не приводятся', (raw) => {
    const source = fmSource(`id: t1\nlayout: free\ntitle: ${raw}`);
    const issues = validateSource(source);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
    expect(issue.message).toContain('«title»');
    expect(issue.message).toContain('строкой');
    expectAt(issue, source, raw);
  });

  it('title в несколько строк (блок | и двойные кавычки с \\n) → E221 «одной строкой» на значении', () => {
    const block = fmSource('id: t1\nlayout: free\ntitle: |\n  Первая строка\n  Вторая строка');
    const blockIssues = validateSource(block);
    expect(blockIssues).toHaveLength(1);
    expect(blockIssues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
    expect(blockIssues[0]?.message).toContain('одной строкой');
    expect(blockIssues[0]?.message).toContain('ADR-01 §2');
    expectAt(blockIssues[0], block, '|');

    const quoted = fmSource('id: t2\nlayout: free\ntitle: "Первая\\nВторая"');
    const quotedIssues = validateSource(quoted);
    expect(quotedIssues).toHaveLength(1);
    expect(quotedIssues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
    expect(quotedIssues[0]?.message).toContain('одной строкой');
    expectAt(quotedIssues[0], quoted, '"Первая');
  });

  it('пустой/пробельный title → E221 с позицией значения', () => {
    for (const raw of ['""', '"   "']) {
      const source = fmSource(`id: t1\nlayout: free\ntitle: ${raw}`);
      const issues = validateSource(source);
      expect(issues, raw).toHaveLength(1);
      expect(issues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
      expect(issues[0]?.message, raw).toContain('не может быть пустым');
      expectAt(issues[0], source, raw);
    }
  });

  it('transition: bogus → E221 с позицией значения; все шесть допустимых значений — 0 issues', () => {
    const bad = fmSource('id: t1\nlayout: free\ntitle: Тест\ntransition: bogus');
    const issues = validateSource(bad);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
    expect(issue.message).toContain('transition');
    expect(issue.message).toContain('bogus');
    expect(issue.message).toContain('none | fade | slide | convex | concave | zoom');
    expect(issue.metrics).toMatchObject({ field: 'transition' });
    expectAt(issue, bad, 'bogus');

    for (const transition of ['none', 'fade', 'slide', 'convex', 'concave', 'zoom']) {
      expect(validateSource(fmSource(`id: t1\nlayout: free\ntitle: Тест\ntransition: ${transition}`)), transition).toEqual([]);
    }
  });

  it('transition не строка / null → E221 с позицией значения', () => {
    for (const [raw, needle] of [
      ['1', '1'],
      ['null', 'null'],
      ['[fade]', '[fade]'],
    ] as const) {
      const source = fmSource(`id: tr\nlayout: free\ntitle: Тест\ntransition: ${raw}`);
      const issues = validateSource(source);
      expect(issues, raw).toHaveLength(1);
      expect(issues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
      expect(issues[0]?.message, raw).toContain('transition');
      expectAt(issues[0], source, needle);
    }
  });

  it('notes не строка → E221 с позицией значения', () => {
    for (const [raw, needle] of [
      ['123', '123'],
      ['[a]', '[a]'],
      ['true', 'true'],
    ] as const) {
      const source = fmSource(`id: t1\nlayout: free\ntitle: Тест\nnotes: ${raw}`);
      const issues = validateSource(source);
      expect(issues, raw).toHaveLength(1);
      const issue = issues[0]!;
      expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E221' });
      expect(issue.message).toContain('«notes»');
      expect(issue.message).toContain('строкой');
      expect(issue.metrics).toMatchObject({ field: 'notes' });
      expectAt(issue, source, needle);
    }
  });

  it('front matter с несколькими ошибками: все с точными позициями и отсортированы', () => {
    const source = fmSource('id: Bad_ID\nlayout: free\ntitle: [a]\ntransition: bogus\nnotes: 5');
    const issues = validateSource(source);
    expect(issues.map((issue) => issue.metrics.field).sort()).toEqual(['id', 'notes', 'title', 'transition']);
    expect(new Set(issues.map((issue) => issue.code))).toEqual(new Set(['E221', 'E222']));
    for (const issue of issues) {
      expect(issue.rule).toBe('L012');
      expect(issue.severity).toBe('error');
      expect(issue.file).toBe('slides/01-test.html');
    }
    expectAt(issues.find((issue) => issue.metrics.field === 'id'), source, 'Bad_ID');
    expectAt(issues.find((issue) => issue.metrics.field === 'title'), source, '[a]');
    expectAt(issues.find((issue) => issue.metrics.field === 'transition'), source, 'bogus');
    expectAt(issues.find((issue) => issue.metrics.field === 'notes'), source, '5');
    for (let k = 1; k < issues.length; k += 1) {
      const prev = issues[k - 1]!;
      const next = issues[k]!;
      expect(prev.line < next.line || (prev.line === next.line && prev.column <= next.column)).toBe(true);
    }
  });
});

describe('data-id (M2): формат и уникальность присутствующих id', () => {
  it('отсутствие data-id — не ошибка (зона reconcileIds): free и bullets без id → 0 issues', () => {
    const free = fmSource('id: no-ids\nlayout: free\ntitle: Тест', '<p>Текст</p>\n<ul><li>Пункт</li></ul>\n');
    expect(validateSource(free)).toEqual([]);

    const bullets = slideSource(
      'bullets',
      '<h2 data-slot="title">Заголовок</h2>\n<ul data-slot="bullets"><li>Пункт</li></ul>\n',
      { id: 'no-ids' },
    );
    expect(validateSlide(slideFromSource(bullets))).toEqual([]);
  });

  it('валидные data-id: 64 символа, цифровой старт, дефисы, вложенные — 0 issues; id слайда и data-id — разные пространства имён', () => {
    const long = 'a'.repeat(64);
    const body = [
      `<p data-id="${long}">x</p>`,
      '<p data-id="1abc">y</p>',
      '<p data-id="a-b-c">z</p>',
      '<div data-id="box"><p data-id="inner">вложенный</p></div>',
      '',
    ].join('\n');
    expect(validateSource(fmSource('id: p-1\nlayout: free\ntitle: Тест', body))).toEqual([]);
  });

  it('невалидный data-id → E223 на значении data-id', () => {
    for (const id of ['Bad_ID', 'bad_id', '-bad', 'Bad', 'a'.repeat(65), 'has space', 'é']) {
      const source = fmSource('id: bad-data\nlayout: free\ntitle: Тест', `<p data-id="${id}">x</p>\n`);
      const issues = validateSource(source);
      expect(issues, id).toHaveLength(1);
      const issue = issues[0]!;
      expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E223' });
      expect(issue.message).toContain('недопустимый data-id');
      expect(issue.message).toContain('code-main');
      expect(issue.metrics).toMatchObject({ tag: 'p', attribute: 'data-id', id });
      const expected = locAt(source, source.indexOf(`data-id="${id}"`) + 'data-id="'.length);
      expect({ line: issue.line, column: issue.column }, id).toEqual(expected);
    }
  });

  it('data-id="" → E223 на значении (позиция closing quote)', () => {
    const source = fmSource('id: empty-data-id\nlayout: free\ntitle: Тест', '<p data-id="">x</p>\n');
    const issues = validateSource(source);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L012', severity: 'error', code: 'E223' });
    expect(issues[0]?.message).toContain('недопустимый data-id «»');
    const expected = locAt(source, source.indexOf('data-id=""') + 'data-id="'.length);
    expect({ line: issues[0]?.line, column: issues[0]?.column }).toEqual(expected);
  });

  it('дубликат data-id в слайде → E224 на втором значении; первый элемент не ошибка', () => {
    const body = '<p data-id="dup">a</p>\n<p data-id="dup">b</p>\n';
    const source = fmSource('id: dup-ids\nlayout: free\ntitle: Тест', body);
    const issues = validateSource(source);
    expect(issues).toHaveLength(1);
    const issue = issues[0]!;
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', code: 'E224', elementId: 'dup' });
    expect(issue.message).toContain('data-id «dup» повторяется');
    expect(issue.message).toContain('<p>');
    expect(issue.metrics).toMatchObject({ tag: 'p', attribute: 'data-id', id: 'dup' });
    const first = source.indexOf('data-id="dup"');
    const second = source.indexOf('data-id="dup"', first + 1);
    const expected = locAt(source, second + 'data-id="'.length);
    expect({ line: issue.line, column: issue.column }).toEqual(expected);
  });

  it('дубликат data-id между верхним уровнем и вложенным элементом → E224 на каждом повторном значении', () => {
    const body = '<div data-id="box"><p data-id="box">inner</p></div>\n<p data-id="box">third</p>\n';
    const source = fmSource('id: dup-nested\nlayout: free\ntitle: Тест', body);
    const issues = validateSource(source);
    expect(issues).toHaveLength(2);
    expect(issues.every((issue) => issue.code === 'E224' && issue.rule === 'L012')).toBe(true);
    expect(issues.map((issue) => issue.elementId)).toEqual(['box', 'box']);
    const first = source.indexOf('data-id="box"');
    const second = source.indexOf('data-id="box"', first + 1);
    const third = source.indexOf('data-id="box"', second + 1);
    expect({ line: issues[0]?.line, column: issues[0]?.column }).toEqual(locAt(source, second + 'data-id="'.length));
    expect({ line: issues[1]?.line, column: issues[1]?.column }).toEqual(locAt(source, third + 'data-id="'.length));
    expect(issues[0]?.message).toContain('<p>');
    expect(issues[1]?.message).toContain('<p>');
  });

  it('невалидный и повторяющийся data-id → E223 на каждом и E224 на повторе (обе с точными позициями)', () => {
    const body = '<p data-id="Bad_ID">a</p>\n<p data-id="Bad_ID">b</p>\n';
    const source = fmSource('id: bad-dup\nlayout: free\ntitle: Тест', body);
    const issues = validateSource(source);
    expect(issues.map((issue) => issue.code)).toEqual(['E223', 'E223', 'E224']);
    expect(issues.every((issue) => issue.rule === 'L012' && issue.severity === 'error')).toBe(true);
    const first = source.indexOf('data-id="Bad_ID"');
    const second = source.indexOf('data-id="Bad_ID"', first + 1);
    const valueStart = (index: number) => index + 'data-id="'.length;
    expect({ line: issues[0]?.line, column: issues[0]?.column }).toEqual(locAt(source, valueStart(first)));
    expect({ line: issues[1]?.line, column: issues[1]?.column }).toEqual(locAt(source, valueStart(second)));
    expect({ line: issues[2]?.line, column: issues[2]?.column }).toEqual(locAt(source, valueStart(second)));
  });

  it('data-id проверяется у вложенных элементов и не заменяет отсутствие id ошибкой', () => {
    const body = '<div data-id="outer"><p data-id="inner">x</p><p>без id</p></div>\n';
    const source = fmSource('id: nested-ok\nlayout: free\ntitle: Тест', body);
    expect(validateSource(source)).toEqual([]);
    expect(locOf(source, 'data-id="inner"').line).toBe(6);
  });
});

describe('E022 SLIDE_ID_DUPLICATE: уникальность front-matter id в деке', () => {
  const slide = (id: string, title: string): string =>
    `---\nid: ${id}\nlayout: free\ntitle: ${title}\n---\n<p data-id="p-1">x</p>\n`;

  it('readDeck: два слайда с одинаковым id → E022 на втором слайде, позиция значения id, details { id, files }', () => {
    const root = writeDeck({ '01-a.html': slide('same', 'Первый'), '02-b.html': slide('same', 'Второй') });
    const err = catchError(() => readDeck(root));
    expect(err.code).toBe('E022');
    expect(ERROR_CODES.E022).toBe('SLIDE_ID_DUPLICATE');
    expect(err.codeName).toBe('E022 SLIDE_ID_DUPLICATE');
    expect(err.file).toBe('slides/02-b.html');
    expect(err.line).toBe(2);
    expect(err.column).toBe(5);
    expect(err.message).toContain('«same»');
    expect(err.message).toContain('повторяется');
    expect(err.details).toEqual({ id: 'same', files: ['slides/01-a.html', 'slides/02-b.html'] });
  });

  it('readDeck: уникальные id — ок; одинаковые data-id на разных слайдах допустимы (уникальность data-id — в пределах слайда)', () => {
    const root = writeDeck({ '01-a.html': slide('one', 'Первый'), '02-b.html': slide('two', 'Второй') });
    const deck = readDeck(root);
    expect(deck.slides.map((entry) => entry.id)).toEqual(['one', 'two']);
    expect(deck.slides.every((entry) => entry.elements[0]?.id === 'p-1')).toBe(true);
    expect(toDeck(deck).slides.map((entry) => entry.id)).toEqual(['one', 'two']);
  });

  it('readDeck: слайды без id не считаются дубликатами друг друга (это ошибка валидации E222, не E022)', () => {
    const noId = '---\nlayout: free\ntitle: Без id\n---\n<p data-id="p-1">x</p>\n';
    const root = writeDeck({ '01-a.html': noId, '02-b.html': noId });
    const deck = readDeck(root);
    expect(deck.slides.map((entry) => entry.id)).toEqual(['', '']);
    expect(toDeck(deck).slides).toHaveLength(2);
    for (const entry of deck.slides) {
      const issue = validateSlide(entry).find((item) => item.metrics.field === 'id');
      expect(issue?.code).toBe('E222');
    }
  });

  it('readDeck: невалидный, но уникальный id не даёт E022 — его ловит validateSlide (E222)', () => {
    const root = writeDeck({ '01-a.html': slide('Bad_ID', 'Первый') });
    const deck = readDeck(root);
    expect(deck.slides[0]?.id).toBe('Bad_ID');
    const issue = validateSlide(deck.slides[0]!).find((item) => item.code === 'E222');
    expect(issue).toMatchObject({ rule: 'L012', severity: 'error', line: 2, column: 5 });
  });

  it('toDeck тоже проверяет уникальность id: дубликат в LoadedDeck → E022 с файлом второго слайда', () => {
    const root = writeDeck({ '01-a.html': slide('same', 'Первый') });
    const deck = readDeck(root);
    const first = deck.slides[0]!;
    const duplicate = { ...first, file: 'slides/02-b.html' };
    const err = catchError(() => toDeck({ ...deck, slides: [first, duplicate] }));
    expect(err.code).toBe('E022');
    expect(err.file).toBe('slides/02-b.html');
    expect(err.line).toBe(2);
    expect(err.column).toBe(5);
    expect(err.details).toMatchObject({ id: 'same', files: ['slides/01-a.html', 'slides/02-b.html'] });
  });
});
