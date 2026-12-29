import { describe, expect, it } from 'vitest';

import { applyPatches, normalizeLineEndings, parseSlide, type Op } from '@prs/core';

import { apply, fm, locOf, parse, throwsWithCode } from './helpers.js';

const BASE = `${fm()}<h2 data-id="h-1">Заголовок</h2>\n`;
const HEAD = `---\nid: t\nlayout: bullets\ntitle: Доклад\n`;

function setFm(key: string, value: string | number | boolean): string {
  return apply(BASE, [{ op: 'setFrontMatter', key, value }]).source;
}

describe('M3 — yamlScalar: резервные литералы и числа-строки всегда в кавычках, тип сохранён', () => {
  const reserved = ['true', 'false', 'null', 'True', 'FALSE', 'Null', 'yes', 'no', 'on', 'off', 'YES', 'Off', '~'];
  it.each(reserved)('title «%s» пишется в кавычках и читается строкой', (value) => {
    const source = setFm('title', value);
    expect(source).toContain(`title: ${JSON.stringify(value)}\n`);
    const parsed = parse(source);
    expect(typeof parsed.frontMatter.title).toBe('string');
    expect(parsed.frontMatter.title).toBe(value);
  });

  const numeric = ['123', '0', '-1', '+7', '1.5', '.5', '1e3', '0x1F', '2026-12-26', '1_000'];
  it.each(numeric)('число-строка «%s» пишется в кавычках и остаётся строкой', (value) => {
    const source = setFm('title', value);
    expect(source).toContain(`title: ${JSON.stringify(value)}\n`);
    const parsed = parse(source);
    expect(typeof parsed.frontMatter.title).toBe('string');
    expect(parsed.frontMatter.title).toBe(value);
  });

  it('обычные строки остаются plain (единый yamlScalar со scaffold)', () => {
    expect(setFm('title', 'Доклад')).toContain('title: Доклад\n');
    expect(setFm('title', 'Binary Search')).toContain('title: Binary Search\n');
    expect(setFm('title', 'Оценка O(n log n)')).toContain('title: Оценка O(n log n)\n');
  });

  it.each(['  lead', ' lead', 'lead ', '  a\nb', 'a\n\n', 'a: b "c"', 'C# и F#', '— тире в начале', ''])(
    'скаляр %j round-trip: frontMatter.title — та же строка и тот же тип',
    (value) => {
      const source = setFm('title', value);
      const parsed = parse(source);
      expect(typeof parsed.frontMatter.title).toBe('string');
      expect(parsed.frontMatter.title).toBe(value);
      const result = apply(BASE, [{ op: 'setFrontMatter', key: 'title', value }]);
      expect(applyPatches(result.source, result.inverse)).toBe(BASE);
    },
  );

  it('число/boolean как value приводятся к строке и пишутся в кавычках', () => {
    expect(setFm('title', 2026)).toContain('title: "2026"\n');
    expect(parse(setFm('title', 2026)).frontMatter.title).toBe('2026');
    expect(setFm('title', true)).toContain('title: "true"\n');
    expect(parse(setFm('title', true)).frontMatter.title).toBe('true');
  });

  it('неверный тип value (null, массив, объект) → E014, исходник не меняется', () => {
    for (const bad of [null, ['a'], { a: 1 }] as unknown[]) {
      throwsWithCode(BASE, [{ op: 'setFrontMatter', key: 'title', value: bad as never }], 'E014');
    }
    expect(parse(BASE).frontMatter.title).toBe('Доклад');
  });
});

describe('M4 — notes: block scalar с явным индикатором отступа и точным chomping', () => {
  const notesOf = (value: string): string => apply(BASE, [{ op: 'setFrontMatter', key: 'notes', value }]).source;
  const roundTrip = (value: string): void => {
    const source = notesOf(value);
    expect(parse(source).frontMatter.notes, JSON.stringify(source)).toBe(value);
    expect(parse(source).notes).toBe(value);
  };

  it('без хвостового \\n → `|2-` (strip), текст без изменений', () => {
    expect(notesOf('строка 1\nстрока 2')).toBe(
      `${HEAD}notes: |2-\n  строка 1\n  строка 2\n---\n<h2 data-id="h-1">Заголовок</h2>\n`,
    );
    roundTrip('строка 1\nстрока 2');
  });

  it('с одним хвостовым \\n → `|2` (clip: ровно один хвостовой \\n сохраняется)', () => {
    expect(notesOf('строка\n')).toBe(`${HEAD}notes: |2\n  строка\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
    roundTrip('строка\n');
  });

  it('два и более хвостовых \\n → `|2+` (keep), иначе round-trip невозможен', () => {
    expect(notesOf('a\n\n')).toBe(`${HEAD}notes: |2+\n  a\n\n\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
    roundTrip('a\n\n');
    roundTrip('a\nb\n\n');
  });

  it('`  a\\nb` (ведущие пробелы первой строки) → `|2-` с отступом 2, пробелы сохранены', () => {
    expect(notesOf('  a\nb')).toBe(`${HEAD}notes: |2-\n    a\n  b\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
    roundTrip('  a\nb');
  });

  it.each(['a', '  a', 'a\nb', '  a\nb', 'a\n\nb', 'a\n', 'a\n\n', 'a\nb\n\n', 'a  \n', '  a\n  b'])(
    'notes round-trip %j',
    (value) => {
      roundTrip(value);
      const result = apply(BASE, [{ op: 'setFrontMatter', key: 'notes', value }]);
      expect(applyPatches(result.source, result.inverse)).toBe(BASE);
    },
  );

  it('пустой notes: `|2-` без содержимого, читается как пустая строка', () => {
    expect(notesOf('')).toBe(`${HEAD}notes: |2-\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
    expect(parse(notesOf('')).frontMatter.notes).toBe('');
  });

  it('notes из одних переводов строк / пробелов — quoted scalar, round-trip точен', () => {
    for (const value of ['\n\n', '   ', ' \n ']) {
      const source = notesOf(value);
      expect(source).toContain(`notes: ${JSON.stringify(value)}\n`);
      expect(parse(source).frontMatter.notes).toBe(value);
    }
  });

  it('замена существующего многострочного notes удаляет старые строки блока', () => {
    const source = `${HEAD}notes: |\n  старое 1\n  старое 2\n---\n<h2 data-id="h-1">Заголовок</h2>\n`;
    const result = apply(source, [{ op: 'setFrontMatter', key: 'notes', value: 'новое' }]);
    expect(result.source).toBe(`${HEAD}notes: |2-\n  новое\n---\n<h2 data-id="h-1">Заголовок</h2>\n`);
    expect(parse(result.source).frontMatter.notes).toBe('новое');
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});

describe('M5 — пустой и пробельный front matter (`---\\n---`)', () => {
  const EMPTY = `---\n---\n<h2 data-id="h-1">x</h2>\n`;

  it('вставка ключа в `---\\n---` даёт валидный FM без E003', () => {
    const result = apply(EMPTY, [{ op: 'setFrontMatter', key: 'layout', value: 'free' }]);
    expect(result.source).toBe(`---\nlayout: free\n---\n<h2 data-id="h-1">x</h2>\n`);
    const parsed = parse(result.source);
    expect(parsed.frontMatter).toEqual({ layout: 'free' });
    expect(parsed.bodyOffset).toBe(`---\nlayout: free\n---\n`.length);
    expect(applyPatches(result.source, result.inverse)).toBe(EMPTY);
  });

  it('несколько ключей подряд в пустой FM (title, layout, notes)', () => {
    const ops: Op[] = [
      { op: 'setFrontMatter', key: 'title', value: 'T' },
      { op: 'setFrontMatter', key: 'layout', value: 'free' },
      { op: 'setFrontMatter', key: 'notes', value: 'a\nb' },
    ];
    const result = apply(EMPTY, ops);
    expect(result.source).toBe(`---\ntitle: T\nlayout: free\nnotes: |2-\n  a\n  b\n---\n<h2 data-id="h-1">x</h2>\n`);
    const parsed = parse(result.source);
    expect(parsed.frontMatter).toEqual({ title: 'T', layout: 'free', notes: 'a\nb' });
    expect(applyPatches(result.source, result.inverse)).toBe(EMPTY);
  });

  it('пробельный FM (`---\\n  \\n---`): ключ добавляется после пробельной строки, YAML читается', () => {
    const source = `---\n  \n---\n<h2 data-id="h-1">x</h2>\n`;
    const result = apply(source, [{ op: 'setFrontMatter', key: 'title', value: 'T' }]);
    expect(result.source).toBe(`---\n  \ntitle: T\n---\n<h2 data-id="h-1">x</h2>\n`);
    expect(parse(result.source).frontMatter).toEqual({ title: 'T' });
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });

  it('удаление отсутствующего ключа в пустом FM → E014; добавление notes — `|2-`', () => {
    throwsWithCode(EMPTY, [{ op: 'setFrontMatter', key: 'title' }], 'E014');
    const result = apply(EMPTY, [{ op: 'setFrontMatter', key: 'notes', value: 'a\nb' }]);
    expect(result.source).toBe(`---\nnotes: |2-\n  a\n  b\n---\n<h2 data-id="h-1">x</h2>\n`);
    expect(parse(result.source).frontMatter.notes).toBe('a\nb');
  });

  it('пустой FM без финального перевода строки (`---\\n---` + тело) не склеивает закрывающий `---`', () => {
    const source = `---\n---\n<h2 data-id="h-1">x</h2>`;
    const result = apply(source, [{ op: 'setFrontMatter', key: 'layout', value: 'free' }]);
    expect(result.source).toBe(`---\nlayout: free\n---\n<h2 data-id="h-1">x</h2>`);
    expect(parse(result.source).frontMatter).toEqual({ layout: 'free' });
    expect(applyPatches(result.source, result.inverse)).toBe(source);
  });
});

describe('M6 — CRLF: applyOps требует LF, E015 с подсказкой normalizeLineEndings', () => {
  const CRLF = `---\r\nid: t\r\nlayout: bullets\r\ntitle: T\r\n---\r\n<ul data-slot="bullets" data-id="list-1">\r\n  <li data-id="n1">Один</li>\r\n  <li data-id="n2">Два</li>\r\n</ul>\r\n`;

  it('CRLF-исходник → E015 с позицией первого \\r и подсказкой', () => {
    const ops: Op[] = [{ op: 'removeElement', elementId: 'n1' }];
    const error = throwsWithCode(CRLF, ops, 'E015');
    expect(error.message).toContain('normalizeLineEndings');
    expect(error.message).toContain('LF');
    expect({ line: error.line, column: error.column }).toEqual(locOf(CRLF, '\r'));
    expect(error.line).toBe(1);
    expect(error.column).toBe(4);
    expect(error.details?.hint).toBe('normalizeLineEndings');
  });

  it('CRLF отвергается и при пустом списке ops (проверка до операций)', () => {
    throwsWithCode(CRLF, [], 'E015');
  });

  it('normalizeLineEndings → parseSlide → applyOps → inverse возвращает нормализованный LF байт-в-байт', () => {
    const lf = normalizeLineEndings(CRLF);
    expect(lf).not.toContain('\r');
    expect(lf.startsWith('---\nid: t\n')).toBe(true);
    const result = apply(lf, [
      { op: 'moveElement', elementId: 'n2', beforeId: 'n1' },
      { op: 'setFrontMatter', key: 'title', value: 'Новый' },
    ]);
    expect(result.source).toBe(
      `---\nid: t\nlayout: bullets\ntitle: Новый\n---\n<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n2">Два</li>\n  <li data-id="n1">Один</li>\n</ul>\n`,
    );
    expect(applyPatches(result.source, result.inverse)).toBe(lf);
    expect(parseSlide(result.source, { file: 'slides/03-t.html' }).source).toBe(result.source);
  });

  it('CR во вставляемом тексте (replaceRange/replaceElement/insertElement) → E015', () => {
    const lf = `${fm()}<p data-id="p-1">x</p>\n`;
    const list = `${fm()}<ul data-slot="bullets" data-id="list-1">\n  <li data-id="n1">Один</li>\n</ul>\n`;
    throwsWithCode(lf, [{ op: 'replaceRange', start: 0, end: 0, text: 'a\r\n' }], 'E015');
    throwsWithCode(lf, [{ op: 'replaceElement', elementId: 'p-1', html: '<p data-id="p-1">a\rb</p>' }], 'E015');
    throwsWithCode(list, [{ op: 'insertElement', slot: 'bullets', html: '<li data-id="n2">a\rb</li>' }], 'E015');
  });

  it('операция, вставляющая CR, не оставляет частичный результат: ошибка бросается до возврата', () => {
    const lf = `${fm()}<p data-id="p-1">x</p>\n`;
    const error = throwsWithCode(lf, [{ op: 'replaceRange', start: 0, end: 0, text: 'a\r' }], 'E015');
    expect(error.message).toContain('replaceRange');
    expect(error.line).toBe(1);
  });
});
