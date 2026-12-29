import { describe, expect, it } from 'vitest';

import {
  PresentationError,
  parseSlide,
  parseYaml,
  splitFrontMatter,
} from '@prs/core';

const FILE = 'slides/01-x.html';

function errorOf(fn: () => unknown): PresentationError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('expected a PresentationError');
}

describe('splitFrontMatter', () => {
  it('returns null when the file does not start with `---`', () => {
    expect(splitFrontMatter('<p>x</p>\n', { file: FILE })).toBeNull();
    expect(splitFrontMatter(' ---\nid: a\n---\n', { file: FILE })).toBeNull();
    expect(splitFrontMatter('---x\n', { file: FILE })).toBeNull();
  });

  it('splits a block and reports offsets in whole-file coordinates', () => {
    const source = '---\nid: a\nlayout: free\n---\n<p>x</p>\n';
    const split = splitFrontMatter(source, { file: FILE })!;
    expect(split.frontMatter).toBe('id: a\nlayout: free');
    expect(split.frontMatterOffset).toBe(4);
    expect(split.bodyOffset).toBe(source.indexOf('<p>'));
    expect(split.range).toEqual({ start: 0, end: split.bodyOffset });
    expect(source.slice(split.closeRange.start, split.closeRange.end)).toBe('---\n');
  });

  it('handles an empty block, trailing spaces and CRLF', () => {
    expect(splitFrontMatter('---\n---\n<p/>', { file: FILE })).toMatchObject({ frontMatter: '', bodyOffset: 8 });
    expect(splitFrontMatter('---  \nid: a\n--- \t\n', { file: FILE })).toMatchObject({ frontMatter: 'id: a', bodyOffset: 18 });
    expect(splitFrontMatter('---\r\nid: a\r\n---\r\n<p/>', { file: FILE })).toMatchObject({ frontMatter: 'id: a', bodyOffset: 17 });
  });

  it('closing `---` on the last line without a newline', () => {
    const split = splitFrontMatter('---\nid: a\n---', { file: FILE })!;
    expect(split.frontMatter).toBe('id: a');
    expect(split.bodyOffset).toBe(13);
  });

  it('E003 for an unclosed block, position 1:1', () => {
    const err = errorOf(() => splitFrontMatter('---\nid: a\n<p>x</p>\n', { file: FILE }));
    expect(err.code).toBe('E003');
    expect(err.file).toBe(FILE);
    expect(err.line).toBe(1);
    expect(err.column).toBe(1);
    expect(err.message).toMatch(/незакрытый/);
  });

  it('does not leak regex state between calls', () => {
    expect(splitFrontMatter('---\na: 1\n---\n', { file: FILE })).not.toBeNull();
    const second = splitFrontMatter('---\nb: 2\n---\n', { file: FILE })!;
    expect(second.frontMatter).toBe('b: 2');
  });
});

describe('front matter of a slide', () => {
  const allKeys = [
    '---',
    'id: binary-search          # комментарий',
    'layout: code-walk',
    'title: Бинарный поиск       # для манифеста',
    'transition: fade',
    'notes: |',
    '  Спросить: что будет при пустом массиве?',
    '---',
    '<p data-id="p-1">x</p>',
    '',
  ].join('\n');

  it('parses every key (plain scalars with trailing comments, block scalar `|`)', () => {
    const slide = parseSlide(allKeys, { file: FILE });
    expect(slide.frontMatter).toEqual({
      id: 'binary-search',
      layout: 'code-walk',
      title: 'Бинарный поиск',
      transition: 'fade',
      notes: 'Спросить: что будет при пустом массиве?\n',
    });
    expect(slide.notes).toBe('Спросить: что будет при пустом массиве?\n');
    expect(slide.bodyOffset).toBe(allKeys.indexOf('<p'));
    expect(slide.elements).toHaveLength(1);
  });

  it('numbers and booleans stay typed; non-JSON scalars are strings (JSON schema)', () => {
    const r = parseYaml('a: 1\nb: 1.5\nc: true\nd: null\ne: 0x1F\nf: .inf\ng: 2020-01-01\nh: yes\n', { file: FILE });
    expect(r.data).toEqual({ a: 1, b: 1.5, c: true, d: null, e: '0x1F', f: '.inf', g: '2020-01-01', h: 'yes' });
    expect(r.keys.map((k) => k.key)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  });

  it('yaml@2.9.1 built-in `schema: "json"` is broken for plain scalars — our JSON_SCHEMA works', () => {
    // Pins the workaround: `parse(text, { schema: 'json' })` throws "Unresolved plain scalar" in yaml 2.9.1.
    const r = parseYaml('id: x\n', { file: FILE });
    expect(r.data).toEqual({ id: 'x' });
  });

  it('E004 for an unknown key with the key position (line:column of the key)', () => {
    const err = errorOf(() => parseSlide('---\nid: a\nlayout: free\nfoo: 1\n---\n<p>x</p>\n', { file: FILE }));
    expect(err.code).toBe('E004');
    expect(err.file).toBe(FILE);
    expect(err.line).toBe(4);
    expect(err.column).toBe(1);
    expect(err.details).toEqual({ key: 'foo' });
    expect(err.message).toContain('foo');
  });

  it('E004 position is the column of the key inside an indented mapping', () => {
    const err = errorOf(() => parseSlide('---\n  id: a\n  layout: free\n  foo: 1\n---\n', { file: FILE }));
    expect(err.code).toBe('E004');
    expect(err.line).toBe(4);
    expect(err.column).toBe(3);
  });

  it('E001 for a YAML syntax error with a position inside the block (front matter line 1 is `---`)', () => {
    const err = errorOf(() => parseSlide('---\nid: a\nlayout: free\ntitle: "x\n---\n<p>x</p>\n', { file: FILE }));
    expect(err.code).toBe('E001');
    expect(err.line).toBe(4);
    expect(err.column).toBe(10);
    expect(err.message).toMatch(/quote/);
  });

  it('E001 for duplicate keys', () => {
    const err = errorOf(() => parseSlide('---\nid: 1\nid: 2\n---\n', { file: FILE }));
    expect(err.code).toBe('E001');
    expect(err.line).toBe(3);
  });

  it('E002 for tags outside the JSON schema and for merge keys', () => {
    const tag = errorOf(() => parseSlide('---\nid: !!js/function x\n---\n', { file: FILE }));
    expect(tag.code).toBe('E002');
    expect(tag.line).toBe(2);
    expect(tag.column).toBe(5);
    const merge = errorOf(() => parseSlide('---\nbase: &b { x: 1 }\n<<: *b\n---\n', { file: FILE }));
    expect(merge.code).toBe('E002');
    expect(merge.line).toBe(3);
    expect(merge.column).toBe(1);
  });

  it('E002 for a nested merge key (`<<`): merging is disabled at every depth', () => {
    const nested = errorOf(() => parseYaml('a:\n  <<: { x: 1 }\n', { file: FILE }));
    expect(nested.code).toBe('E002');
    expect(nested.line).toBe(2);
    expect(nested.column).toBe(3);
    expect(nested.message).toMatch(/merge/);

    const inSlide = errorOf(() => parseSlide('---\nid: a\nnotes:\n  <<: { x: 1 }\n---\n', { file: FILE }));
    expect(inSlide.code).toBe('E002');
    expect(inSlide.line).toBe(4);
    expect(inSlide.column).toBe(3);

    const inSequence = errorOf(() => parseYaml('a:\n  - <<: { x: 1 }\n', { file: FILE }));
    expect(inSequence.code).toBe('E002');
    expect(inSequence.line).toBe(2);
    expect(inSequence.column).toBe(5);
  });

  it('E002 for a merge key inside a complex key (`? { <<: … }`): key nodes are walked too', () => {
    const complex = errorOf(() => parseYaml('? { <<: { x: 1 } }\n: v\n', { file: FILE }));
    expect(complex.code).toBe('E002');
    expect(complex.file).toBe(FILE);
    expect(complex.line).toBe(1);
    expect(complex.column).toBe(5);
    expect(complex.message).toMatch(/merge/);

    const nested = errorOf(() => parseYaml('a:\n  ? { <<: { x: 1 } }\n  : v\n', { file: FILE }));
    expect(nested.code).toBe('E002');
    expect(nested.line).toBe(2);
    expect(nested.column).toBe(7);

    const inSlide = errorOf(() => parseSlide('---\nid: a\n? { <<: { x: 1 } }\n: v\n---\n<p>x</p>\n', { file: FILE }));
    expect(inSlide.code).toBe('E002');
    expect(inSlide.line).toBe(3);
    expect(inSlide.column).toBe(5);
  });

  it('E005 when the block is not a mapping', () => {
    const err = errorOf(() => parseSlide('---\n- 1\n- 2\n---\n', { file: FILE }));
    expect(err.code).toBe('E005');
    expect(err.line).toBe(2);
    expect(err.column).toBe(1);
  });

  it('empty front matter and no front matter both give `{}`', () => {
    expect(parseSlide('---\n---\n<p/>', { file: FILE }).frontMatter).toEqual({});
    expect(parseSlide('<p/>', { file: FILE }).frontMatter).toEqual({});
    expect(parseSlide('<p/>', { file: FILE }).bodyOffset).toBe(0);
  });

  it('errors are JSON-serialisable with code/file/line/column', () => {
    const err = errorOf(() => parseSlide('---\nfoo: 1\n---\n', { file: FILE }));
    expect(err.toJSON()).toEqual({ code: 'E004', message: expect.any(String), file: FILE, line: 2, column: 1, details: { key: 'foo' } });
    expect(err.toString()).toContain(`${FILE}:2:1`);
    expect(PresentationError.name).toBe('PresentationError');
  });

  it('object init keeps cause/details and computes location/codeName/toString; missing details stay undefined', () => {
    const cause = new Error('причина');
    const err = new PresentationError({ code: 'E101', message: 'упало', file: 'x.html', line: 2, column: 3, details: { rule: 'L001' }, cause });
    expect(err.cause).toBe(cause);
    expect(err.details).toEqual({ rule: 'L001' });
    expect(err.location).toBe('x.html:2:3');
    expect(err.codeName).toBe('E101 ENGINE_RENDER');
    expect(err.toString()).toBe('E101 ENGINE_RENDER at x.html:2:3: упало');
    const noLocation = new PresentationError({ code: 'E100', message: 'нет' });
    expect(noLocation.location).toBe('<unknown>');
    expect(noLocation.details).toBeUndefined();
    expect(noLocation.toJSON()).toEqual({ code: 'E100', message: 'нет', file: null, line: null, column: null, details: {} });
  });

  it('toJSON reports missing location fields as null, not invented "", 0, 0', () => {
    const bare = new PresentationError({ code: 'E011', message: 'сбой', details: { reason: 'ENOENT' } });
    expect(bare.toJSON()).toEqual({ code: 'E011', message: 'сбой', file: null, line: null, column: null, details: { reason: 'ENOENT' } });
    const fileOnly = new PresentationError({ code: 'E010', message: 'нет', file: 'deck.yaml' });
    expect(fileOnly.toJSON()).toEqual({ code: 'E010', message: 'нет', file: 'deck.yaml', line: null, column: null, details: {} });
    expect(JSON.parse(JSON.stringify(bare))).toEqual(bare.toJSON());
  });

});
