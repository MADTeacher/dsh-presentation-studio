import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  ELEMENT_KINDS,
  LAYOUT_IDS,
  PresentationError,
  getLayout,
  listLayouts,
  loadLayoutCatalog,
  parseSlide,
  validateSlide,
  type ElementKind,
  type ParsedElement,
  type ParsedNode,
} from '@prs/core';

import { parsedOf, slideFromSource, slideSource } from './helpers';

const tmpDirs: string[] = [];
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const MINI_YAML = [
  'id: mini',
  'name: Мини',
  'purpose: Проверка загрузчика каталога',
  'slots:',
  '  - id: title',
  '    required: true',
  '    kinds: [heading]',
  '  - id: body',
  '    required: false',
  '    kinds: [text, list]',
  '    multiple: true',
  '    max: 2',
  'constraints:',
  '  maxItems: 3',
  '  symmetricLists: true',
  'template: |',
  '  <h2 data-slot="title" data-id="title">Заголовок</h2>',
  '  <p data-slot="body" data-id="body-1">Текст</p>',
  'example: |',
  '  <h2 data-slot="title" data-id="title">Заголовок</h2>',
  '  <p data-slot="body" data-id="body-1">Текст</p>',
  '',
].join('\n');

function catalogDir(yaml: string = MINI_YAML, fileName = 'mini.yaml'): string {
  const dir = mkdtempSync(join(tmpdir(), 'prs-layouts-'));
  tmpDirs.push(dir);
  writeFileSync(join(dir, fileName), yaml, 'utf8');
  return dir;
}

function catalogError(yaml: string, fileName = 'mini.yaml'): PresentationError {
  const dir = catalogDir(yaml, fileName);
  try {
    loadLayoutCatalog({ dir });
  } catch (error) {
    expect(error).toBeInstanceOf(PresentationError);
    return error as PresentationError;
  }
  throw new Error('ожидалась ошибка каталога E201');
}

/** MINI_YAML with a replaced `example` body (indented under `example: |`). */
function yamlWithExample(example: string): string {
  const prefix = MINI_YAML.slice(0, MINI_YAML.indexOf('example: |'));
  const indented = example
    .trimEnd()
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
  return `${prefix}example: |\n${indented}\n`;
}

function topElementsOf(source: string): ParsedElement[] {
  const out: ParsedElement[] = [];
  for (const node of parsedOf(source).nodes) if (node.type === 'element') out.push(node);
  return out;
}

describe('каталог раскладок: загрузка', () => {
  it('15 раскладок SPEC §5 в табличном порядке; listLayouts/getLayout согласованы с кэшем', () => {
    const catalog = loadLayoutCatalog();
    expect(catalog.ids).toEqual([...LAYOUT_IDS]);
    expect(catalog.layouts).toHaveLength(15);
    expect(listLayouts()).toHaveLength(15);
    expect(listLayouts().map((layout) => layout.id)).toEqual([...LAYOUT_IDS]);
    expect(loadLayoutCatalog()).toBe(catalog);
    expect(getLayout('bullets')).toBe(catalog.get('bullets'));
    expect(catalog.has('free')).toBe(true);
    expect(catalog.has('nope')).toBe(false);
    expect(getLayout('nope')).toBeUndefined();
  });

  it('каждая раскладка: id/name/purpose/template/example заполнены, slots — массив', () => {
    for (const layout of listLayouts()) {
      expect(layout.id, layout.id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(layout.name.trim(), layout.id).not.toBe('');
      expect(layout.purpose.trim(), layout.id).not.toBe('');
      expect(layout.template.trim(), layout.id).not.toBe('');
      expect(layout.example.trim(), layout.id).not.toBe('');
      expect(Array.isArray(layout.slots), layout.id).toBe(true);
      expect(typeof layout.constraints, layout.id).toBe('object');
    }
  });

  it('слоты: id уникальны, kinds непусты и входят в ElementKind, required/multiple/max валидны', () => {
    expect([...ELEMENT_KINDS].sort()).toEqual(
      ['code', 'diagram', 'group', 'heading', 'image', 'list', 'list-item', 'math', 'other', 'quote', 'table', 'text'].sort(),
    );
    for (const layout of listLayouts()) {
      const ids = layout.slots.map((slot) => slot.id);
      expect(new Set(ids).size, `${layout.id}: уникальность слотов`).toBe(ids.length);
      for (const slot of layout.slots) {
        expect(slot.id, layout.id).toMatch(/^[a-z][a-z0-9-]*$/);
        expect(slot.kinds.length, `${layout.id}.${slot.id}`).toBeGreaterThan(0);
        for (const kind of slot.kinds) expect(ELEMENT_KINDS, `${layout.id}.${slot.id}`).toContain(kind);
        expect(new Set(slot.kinds).size, `${layout.id}.${slot.id}: виды без повторов`).toBe(slot.kinds.length);
        expect(typeof slot.required, `${layout.id}.${slot.id}.required`).toBe('boolean');
        expect(typeof slot.multiple, `${layout.id}.${slot.id}.multiple`).toBe('boolean');
        if (slot.max !== undefined) {
          expect(Number.isInteger(slot.max), `${layout.id}.${slot.id}.max`).toBe(true);
          expect(slot.max).toBeGreaterThanOrEqual(1);
          if (slot.max > 1) expect(slot.multiple, `${layout.id}.${slot.id}: max>1 требует multiple`).toBe(true);
        }
      }
    }
  });

  it('free — без слотов; steps и two-col.left/right — multiple: true без max; остальные слоты — по одному элементу', () => {
    expect(getLayout('free')!.slots).toEqual([]);
    const steps = getLayout('steps')!.slots.find((slot) => slot.id === 'steps');
    expect(steps).toBeDefined();
    expect(steps?.multiple).toBe(true);
    expect(steps?.required).toBe(true);
    const twoCol = getLayout('two-col')!;
    expect(twoCol.slots.find((slot) => slot.id === 'left')?.multiple).toBe(true);
    expect(twoCol.slots.find((slot) => slot.id === 'right')?.multiple).toBe(true);
    const multi = new Set(['steps.steps', 'two-col.left', 'two-col.right']);
    for (const layout of listLayouts()) {
      for (const slot of layout.slots) {
        expect(slot.multiple, `${layout.id}.${slot.id}`).toBe(multi.has(`${layout.id}.${slot.id}`));
        expect(slot.max, `${layout.id}.${slot.id}`).toBeUndefined();
      }
    }
  });

  it('обязательность слотов: optional — code-full.title, image-focus.caption, diagram.caption, quote.author, summary.next, table.caption (T3.6)', () => {
    const optional: string[] = [];
    for (const layout of listLayouts()) {
      for (const slot of layout.slots) if (!slot.required) optional.push(`${layout.id}.${slot.id}`);
    }
    expect(optional.sort()).toEqual(
      ['code-full.title', 'diagram.caption', 'image-focus.caption', 'quote.author', 'summary.next', 'table.caption'].sort(),
    );
  });

  it('T3.6: table.caption — необязательный слот ровно с одним text-элементом (порядок слотов: title, table, caption)', () => {
    const table = getLayout('table')!;
    expect(table.slots.map((slot) => slot.id)).toEqual(['title', 'table', 'caption']);
    expect(table.slots.find((slot) => slot.id === 'caption')).toEqual({
      id: 'caption',
      required: false,
      kinds: ['text'],
      multiple: false,
    });
    // Остальные ограничения таблицы не изменились: 6×5×40.
    expect(table.constraints).toEqual({ maxRows: 6, maxColumns: 5, maxCellChars: 40 });
  });
});

describe('каталог раскладок: ограничения для lint (SPEC §5)', () => {
  it('bullets: ≤ 6 пунктов, ≤ 12 слов на пункт', () => {
    expect(getLayout('bullets')!.constraints).toEqual({ maxItems: 6, maxWords: 12 });
  });

  it('T1.5c: code-walk 18 / code-full 20 — измеренная ёмкость слота code (code-full шрифт 24px; было 25/35)', () => {
    expect(getLayout('code-walk')!.constraints).toEqual({ maxLines: 18 });
    expect(getLayout('code-full')!.constraints).toEqual({ maxLines: 20 });
  });

  it('table: ≤ 6 строк × 5 колонок, ≤ 40 символов на ячейку', () => {
    expect(getLayout('table')!.constraints).toEqual({ maxRows: 6, maxColumns: 5, maxCellChars: 40 });
  });

  it('summary ≤ 5 пунктов', () => {
    expect(getLayout('summary')!.constraints).toEqual({ maxItems: 5 });
  });

  it('image-focus ≥ 60% площади; comparison — симметрия; steps — каждый шаг фрагмент', () => {
    expect(getLayout('image-focus')!.constraints).toEqual({ minImageAreaPct: 60 });
    expect(getLayout('comparison')!.constraints).toEqual({ symmetricLists: true });
    expect(getLayout('steps')!.constraints).toEqual({ fragmentPerStep: true });
  });

  it('раскладки без лимитов имеют пустые constraints', () => {
    for (const id of ['title', 'section', 'two-col', 'image-side', 'diagram', 'quote', 'free']) {
      expect(getLayout(id)!.constraints, id).toEqual({});
    }
  });
});

describe('каталог раскладок: шаблоны', () => {
  it.each(listLayouts())('$id: template покрывает все слоты, data-id на верхнем уровне и у li списков', (layout) => {
    const id = layout.id;
    const source = slideSource(id, layout.template, { id: 'template' });
    const parsed = parseSlide(source, { file: 'slides/01-template.html' });
    const top = topElementsOf(source);
    expect(top.length, id).toBeGreaterThan(0);
    const ids = parsed.allElements.map((el) => el.id).filter((value): value is string => value !== undefined);
    expect(new Set(ids).size, `${id}: data-id уникальны`).toBe(ids.length);
    for (const el of top) {
      expect(el.id, `${id}: <${el.tag}> без data-id`).toBeDefined();
      expect(el.id, `${id}: формат data-id`).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
    }
    for (const el of top) {
      if (el.tag !== 'ul' && el.tag !== 'ol') continue;
      for (const child of el.children) {
        if (child.type === 'element' && child.tag === 'li') expect(child.id, `${id}: li без data-id`).toBeDefined();
      }
    }
    if (id === 'free') {
      expect(layout.slots).toEqual([]);
      for (const el of top) expect(el.slot, `${id}: <${el.tag}> не должен иметь data-slot`).toBeUndefined();
      return;
    }
    const used = new Set<string>();
    for (const el of top) {
      expect(el.slot, `${id}: <${el.tag}> без data-slot`).toBeDefined();
      const slot = layout.slots.find((item) => item.id === el.slot);
      expect(slot, `${id}: слот «${el.slot}» не объявлен`).toBeDefined();
      expect(slot?.kinds, `${id}.${el.slot}: kind ${el.kind}`).toContain(el.kind as ElementKind);
      used.add(el.slot ?? '');
    }
    expect([...used].sort(), `${id}: template использует все слоты`).toEqual(layout.slots.map((slot) => slot.id).sort());
    for (const el of parsed.allElements) {
      if (el.depth > 0) expect(el.slot, `${id}: вложенный <${el.tag}> с data-slot`).toBeUndefined();
    }
  });

  it.each(listLayouts())('$id: template проходит validateSlide без ошибок и предупреждений', (layout) => {
    const id = layout.id;
    const slide = slideFromSource(slideSource(id, layout.template, { id: 'template', title: 'Template' }));
    expect(validateSlide(slide)).toEqual([]);
  });

  it.each(listLayouts())('$id: example проходит validateSlide без ошибок и предупреждений и не равен template', (layout) => {
    const id = layout.id;
    expect(layout.example, `${id}: example — не заглушка template`).not.toBe(layout.template);
    const slide = slideFromSource(slideSource(id, layout.example, { id: 'example', title: 'Пример' }));
    const issues = validateSlide(slide);
    expect(issues.map((issue) => `${issue.rule} ${issue.line}:${issue.column} ${issue.message}`)).toEqual([]);
  });

  it('example каждой раскладки — самостоятельный валидный слайд, отличный от template (n1)', () => {
    const layouts = listLayouts();
    expect(layouts.length).toBe(15);
    for (const layout of layouts) {
      expect(layout.example.trim(), layout.id).not.toBe('');
      expect(layout.example, `${layout.id}: example не должен совпадать с template`).not.toBe(layout.template);
    }
  });

  it('examples непустые, с данными: каждый содержит хотя бы один data-id и не является чистым шаблоном-заглушкой', () => {
    for (const layout of listLayouts()) {
      const top = topElementsOf(slideSource(layout.id, layout.example, { id: 'example' }));
      expect(top.length, layout.id).toBeGreaterThan(0);
      expect(top.every((el) => el.id !== undefined), layout.id).toBe(true);
      if (layout.id !== 'free') {
        expect(top.every((el) => el.slot !== undefined), layout.id).toBe(true);
        for (const slot of layout.slots) {
          if (slot.required) expect(top.some((el) => el.slot === slot.id), `${layout.id}: слот ${slot.id}`).toBe(true);
        }
      }
    }
  });
});

describe('каталог раскладок: валидация YAML при загрузке (E201)', () => {
  it('валидный минимальный каталог из произвольного каталога загружается (id = имя файла, слоты, constraints)', () => {
    const dir = catalogDir();
    const catalog = loadLayoutCatalog({ dir });
    expect(catalog.ids).toEqual(['mini']);
    const mini = catalog.get('mini');
    expect(mini).toMatchObject({ id: 'mini', name: 'Мини', purpose: 'Проверка загрузчика каталога' });
    expect(mini?.slots).toEqual([
      { id: 'title', required: true, kinds: ['heading'], multiple: false },
      { id: 'body', required: false, kinds: ['text', 'list'], multiple: true, max: 2 },
    ]);
    expect(mini?.constraints).toEqual({ maxItems: 3, symmetricLists: true });
    expect(loadLayoutCatalog({ dir })).not.toBe(catalog);
  });

  it('id ≠ имя файла → E201', () => {
    const err = catalogError(MINI_YAML.replace('id: mini', 'id: other'));
    expect(err.code).toBe('E201');
    expect(err.file).toBe('layouts/mini.yaml');
    expect(err.message).toContain('совпадать с именем файла');
    expect(err.line).toBe(1);
    expect(err.column).toBe(1);
  });

  it('дубликат слота → E201', () => {
    const err = catalogError(
      MINI_YAML.replace(
        '  - id: title\n    required: true\n    kinds: [heading]\n',
        '  - id: title\n    required: true\n    kinds: [heading]\n  - id: title\n    required: false\n    kinds: [text]\n',
      ),
    );
    expect(err.code).toBe('E201');
    expect(err.message).toContain('дважды');
  });

  it('неизвестный вид элемента / пустой kinds → E201', () => {
    const badKind = catalogError(MINI_YAML.replace('kinds: [heading]', 'kinds: [heading, bogus]'));
    expect(badKind.code).toBe('E201');
    expect(badKind.message).toContain('bogus');
    const emptyKinds = catalogError(MINI_YAML.replace('kinds: [heading]', 'kinds: []'));
    expect(emptyKinds.code).toBe('E201');
    expect(emptyKinds.message).toContain('kinds');
  });

  it('неизвестное ограничение / неверный тип ограничения → E201', () => {
    const unknown = catalogError(MINI_YAML.replace('  symmetricLists: true', '  symmetricLists: true\n  bogus: 1'));
    expect(unknown.code).toBe('E201');
    expect(unknown.message).toContain('неизвестное ограничение');
    const wrongType = catalogError(MINI_YAML.replace('  maxItems: 3', '  maxItems: три'));
    expect(wrongType.code).toBe('E201');
    expect(wrongType.message).toContain('maxItems');
  });

  it('parseConstraints отвергает дробные/нулевые счётчики и minImageAreaPct вне (0, 100] (n1)', () => {
    const bad: [string, string][] = [
      ['maxItems', '0'],
      ['maxItems', '1.5'],
      ['maxItems', '-1'],
      ['maxWords', '0'],
      ['maxWords', '2.5'],
      ['maxLines', '0'],
      ['maxLines', '10.2'],
      ['maxRows', '0'],
      ['maxColumns', '0'],
      ['maxCellChars', '0'],
      ['minImageAreaPct', '0'],
      ['minImageAreaPct', '100.1'],
      ['minImageAreaPct', '-1'],
    ];
    for (const [key, value] of bad) {
      const err = catalogError(MINI_YAML.replace('  maxItems: 3', `  ${key}: ${value}`));
      expect(err.code, `${key}: ${value}`).toBe('E201');
      expect(err.message, `${key}: ${value}`).toContain(key);
      expect(err.message, `${key}: ${value}`).toMatch(/счётчик|ограничение/);
    }
    // A counter of 1 and a fractional percentage are valid.
    const dir = catalogDir(MINI_YAML.replace('  maxItems: 3', '  maxItems: 1\n  minImageAreaPct: 60.5'));
    const catalog = loadLayoutCatalog({ dir });
    expect(catalog.get('mini')?.constraints).toEqual({ maxItems: 1, minImageAreaPct: 60.5, symmetricLists: true });
  });

  it('неизвестный ключ раскладки → E201 с позицией ключа', () => {
    const err = catalogError(MINI_YAML.replace('name: Мини', 'name: Мини\nextra: x'));
    expect(err.code).toBe('E201');
    expect(err.message).toContain('неизвестный ключ');
    expect(err.line).toBeGreaterThan(1);
    expect(err.column).toBe(1);
  });

  it('template использует необъявленный слот → E201', () => {
    const err = catalogError(MINI_YAML.replace('<p data-slot="body" data-id="body-1">Текст</p>', '<p data-slot="nope" data-id="body-1">Текст</p>'));
    expect(err.code).toBe('E201');
    expect(err.message).toContain('слот «nope» не определён');
  });

  it('template не использует объявленный слот → E201', () => {
    const err = catalogError(
      MINI_YAML.replace('  - id: body\n    required: false', '  - id: body\n    required: true').replace(
        '  <p data-slot="body" data-id="body-1">Текст</p>\n',
        '',
      ),
    );
    expect(err.code).toBe('E201');
    expect(err.message).toContain('не использует слот «body»');
  });

  it('template: несовместимый kind, отсутствие data-id, li без data-id, пустой обязательный слот → E201', () => {
    const kind = catalogError(MINI_YAML.replace('<p data-slot="body" data-id="body-1">Текст</p>', '<h3 data-slot="body" data-id="body-1">Текст</h3>'));
    expect(kind.code).toBe('E201');
    expect(kind.message).toContain('не подходит слоту «body»');

    const noId = catalogError(MINI_YAML.replace('<h2 data-slot="title" data-id="title">', '<h2 data-slot="title">'));
    expect(noId.code).toBe('E201');
    expect(noId.message).toContain('нет data-id');

    const liNoId = catalogError(
      MINI_YAML.replace('<p data-slot="body" data-id="body-1">Текст</p>', '<ul data-slot="body" data-id="body-1"><li>Без id</li></ul>'),
    );
    expect(liNoId.code).toBe('E201');
    expect(liNoId.message).toContain('li');

    const empty = catalogError(MINI_YAML.replace('<h2 data-slot="title" data-id="title">Заголовок</h2>', '<h2 data-slot="title" data-id="title"></h2>'));
    expect(empty.code).toBe('E201');
    expect(empty.message).toContain('обязательный слот «title» пуст');
  });

  it('template: max превышен, вложенный data-slot, дубликат data-id → E201', () => {
    const max = catalogError(
      MINI_YAML.replace(
        '  <p data-slot="body" data-id="body-1">Текст</p>\n',
        '  <p data-slot="body" data-id="body-1">Текст</p>\n  <p data-slot="body" data-id="body-2">Ещё</p>\n  <p data-slot="body" data-id="body-3">И ещё</p>\n',
      ),
    );
    expect(max.code).toBe('E201');
    expect(max.message).toContain('не более 2');

    const nested = catalogError(MINI_YAML.replace('<p data-slot="body" data-id="body-1">Текст</p>', '<div data-slot="body" data-id="body-1"><p data-slot="body">x</p></div>'));
    expect(nested.code).toBe('E201');
    expect(nested.message).toContain('вложенного');

    const duplicate = catalogError(MINI_YAML.replace('data-id="body-1">Текст</p>', 'data-id="title">Текст</p>'));
    expect(duplicate.code).toBe('E201');
    expect(duplicate.message).toContain('повторяется');
  });

  it('example валидируется как template (n1): нет data-id, не тот слот, дубликат, пустой слот, не все слоты, плохой id → E201', () => {
    const title = '<h2 data-slot="title" data-id="title">Заголовок</h2>';
    const body = '<p data-slot="body" data-id="body-1">Текст</p>';

    const noId = catalogError(yamlWithExample('<h2 data-slot="title">Заголовок</h2>\n' + body));
    expect(noId.code).toBe('E201');
    expect(noId.file).toBe('layouts/mini.yaml');
    expect(noId.message).toContain('example');
    expect(noId.message).toContain('нет data-id');

    const wrongSlot = catalogError(yamlWithExample('<h2 data-slot="nope" data-id="title">Заголовок</h2>\n' + body));
    expect(wrongSlot.code).toBe('E201');
    expect(wrongSlot.message).toContain('example');
    expect(wrongSlot.message).toContain('слот «nope» не определён');

    const duplicate = catalogError(
      yamlWithExample(title + '\n<p data-slot="body" data-id="title">Текст</p>'),
    );
    expect(duplicate.code).toBe('E201');
    expect(duplicate.message).toContain('example');
    expect(duplicate.message).toContain('повторяется');

    const empty = catalogError(yamlWithExample('<h2 data-slot="title" data-id="title"></h2>\n' + body));
    expect(empty.code).toBe('E201');
    expect(empty.message).toContain('example');
    expect(empty.message).toContain('обязательный слот «title» пуст');

    const missingSlot = catalogError(yamlWithExample(title));
    expect(missingSlot.code).toBe('E201');
    expect(missingSlot.message).toContain('example');
    expect(missingSlot.message).toContain('не использует слот «body»');

    const badId = catalogError(yamlWithExample('<h2 data-slot="title" data-id="Bad_ID">Заголовок</h2>\n' + body));
    expect(badId.code).toBe('E201');
    expect(badId.message).toContain('example');
    expect(badId.message).toContain('data-id «Bad_ID»');

    const nestedSlot = catalogError(
      yamlWithExample(title + '\n<div data-slot="body" data-id="body-1"><p data-slot="body">x</p></div>'),
    );
    expect(nestedSlot.code).toBe('E201');
    expect(nestedSlot.message).toContain('example');
    expect(nestedSlot.message).toContain('вложенного');

    const style = catalogError(yamlWithExample('<style>.x { color: red; }</style>\n' + title + '\n' + body));
    expect(style.code).toBe('E201');
    expect(style.message).toContain('example');
    expect(style.message).toContain('<style> допустим только в free-раскладке');
  });

  it('free со слотами / не-free без слотов / битый YAML → E201', () => {
    const freeWithSlots = catalogError(
      MINI_YAML.replace('id: mini', 'id: free').replace('name: Мини', 'name: Свободный'),
      'free.yaml',
    );
    expect(freeWithSlots.code).toBe('E201');
    expect(freeWithSlots.message).toContain('без слотов');

    const nonFreeEmpty = catalogError(
      MINI_YAML.replace('slots:\n  - id: title\n    required: true\n    kinds: [heading]\n  - id: body\n    required: false\n    kinds: [text, list]\n    multiple: true\n    max: 2\n', 'slots: []\n'),
    );
    expect(nonFreeEmpty.code).toBe('E201');
    expect(nonFreeEmpty.message).toContain('slots не может быть пустым');

    const brokenYaml = catalogError('id: mini\nname: [Мини\n');
    expect(brokenYaml.code).toBe('E201');
    expect(brokenYaml.message).toContain('ошибка YAML');
    expect(brokenYaml.line).toBeDefined();
  });
});

/** Ensures helpers are used (keeps the imports honest when tests are trimmed). */
function nodeTags(nodes: readonly ParsedNode[]): string[] {
  return nodes.flatMap((node) => (node.type === 'element' ? [node.tag] : []));
}

describe('вспомогательное', () => {
  it('topElementsOf видит только верхний уровень', () => {
    const top = topElementsOf(slideSource('free', '<div data-id="box-1"><p data-id="inner">x</p></div>\n<p data-id="p-1">y</p>'));
    expect(top.map((el) => el.tag)).toEqual(['div', 'p']);
    expect(nodeTags(top[0]?.children ?? [])).toEqual(['p']);
  });
});
