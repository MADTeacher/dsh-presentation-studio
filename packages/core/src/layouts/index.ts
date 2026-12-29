/**
 * Layout catalog v1 (SPEC §5): the 15 layouts live as YAML data next to this
 * file (`layouts/*.yaml`), one source for the compiler, lint constraints, UI
 * palette, scaffolds and guides.
 *
 * Each YAML file is `{ id, name, purpose, slots, constraints, template, example }`
 * and is validated on load: `id` equals the file name, slots are unique, kinds
 * are `ElementKind`s, constraints have known names/types, and both `template`
 * and `example` cover exactly the declared slots (every slot used, kinds
 * compatible, required slots non-empty, `data-id` on every top-level element and
 * on every `li` of a top-level list, unique valid ids). `free` has no slots.
 *
 * Constraints keys (read by lint rules, T1.5b):
 * - counters: `maxItems`, `maxWords`, `maxLines`, `maxRows`, `maxColumns`,
 *   `maxCellChars` — integers ≥ 1 (fractions and zero are rejected);
 * - `minImageAreaPct` — a positive number ≤ 100;
 * - booleans: `symmetricLists`, `fragmentPerStep`
 *
 * @module layouts
 */

import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PresentationError, locationAt } from '../errors.js';
import { DATA_ID_PATTERN, type ElementKind } from '../model.js';
import { parseSlide, type ParsedElement, type ParsedNode, type ParsedSlide } from '../parser.js';
import { parseYaml } from '../yaml.js';

/** Directory that holds the catalog YAML files (`packages/core/src/layouts`). */
export const LAYOUTS_DIR = dirname(fileURLToPath(import.meta.url));

/** The 15 layouts of SPEC §5 in table order. */
export const LAYOUT_IDS = [
  'title',
  'section',
  'bullets',
  'two-col',
  'code-walk',
  'code-full',
  'image-focus',
  'image-side',
  'table',
  'comparison',
  'steps',
  'diagram',
  'quote',
  'summary',
  'free',
] as const;

export type LayoutId = (typeof LAYOUT_IDS)[number];

/** All `ElementKind` values of SPEC §3 (kept in sync by a test). */
export const ELEMENT_KINDS: readonly ElementKind[] = [
  'heading',
  'text',
  'list',
  'list-item',
  'code',
  'image',
  'table',
  'math',
  'diagram',
  'quote',
  'group',
  'other',
];

const ELEMENT_KIND_SET: ReadonlySet<string> = new Set(ELEMENT_KINDS);

export interface LayoutSlot {
  readonly id: string;
  readonly required: boolean;
  readonly kinds: readonly ElementKind[];
  /** `false` (default): at most one element; `true`: several (bounded by `max` when present). */
  readonly multiple: boolean;
  readonly max?: number;
}

export type LayoutConstraintValue = string | number | boolean;

/**
 * Lint limits of a layout (SPEC §5). Known keys are typed for rule authors;
 * any other key is rejected by the catalog loader.
 */
export interface LayoutConstraints {
  readonly [key: string]: LayoutConstraintValue | undefined;
  readonly maxItems?: number | undefined;
  readonly maxWords?: number | undefined;
  readonly maxLines?: number | undefined;
  readonly maxRows?: number | undefined;
  readonly maxColumns?: number | undefined;
  readonly maxCellChars?: number | undefined;
  readonly minImageAreaPct?: number | undefined;
  readonly symmetricLists?: boolean | undefined;
  readonly fragmentPerStep?: boolean | undefined;
}

export interface LayoutDef {
  readonly id: string;
  readonly name: string;
  readonly purpose: string;
  readonly slots: readonly LayoutSlot[];
  readonly constraints: LayoutConstraints;
  readonly template: string;
  readonly example: string;
}

export interface LayoutCatalog {
  readonly layouts: readonly LayoutDef[];
  readonly ids: readonly string[];
  get(id: string): LayoutDef | undefined;
  has(id: string): boolean;
}

export interface LoadLayoutCatalogOptions {
  /** Directory to read instead of the packaged `layouts/` (tests); not cached. */
  readonly dir?: string | undefined;
}

const LAYOUT_KEYS: readonly string[] = ['id', 'name', 'purpose', 'slots', 'constraints', 'template', 'example'];
const SLOT_KEYS: readonly string[] = ['id', 'required', 'kinds', 'multiple', 'max'];
const LAYOUT_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SLOT_ID_RE = /^[a-z][a-z0-9-]*$/;
const NUMBER_CONSTRAINTS: ReadonlySet<string> = new Set([
  'maxItems',
  'maxWords',
  'maxLines',
  'maxRows',
  'maxColumns',
  'maxCellChars',
  'minImageAreaPct',
]);
/** Counters are integers ≥ 1; `minImageAreaPct` is a percentage in (0, 100]. */
const COUNTER_CONSTRAINTS: ReadonlySet<string> = new Set([
  'maxItems',
  'maxWords',
  'maxLines',
  'maxRows',
  'maxColumns',
  'maxCellChars',
]);
const BOOLEAN_CONSTRAINTS: ReadonlySet<string> = new Set(['symmetricLists', 'fragmentPerStep']);

/** Whether a slot accepts an element kind (used by the catalog loader and `validateSlide`). */
export function slotAcceptsKind(slot: LayoutSlot, kind: ElementKind): boolean {
  return slot.kinds.includes(kind);
}

/** Effective number of elements a slot may hold (`max` wins; otherwise 1 or unlimited). */
export function effectiveSlotLimit(slot: LayoutSlot): number {
  if (slot.max !== undefined) return slot.max;
  return slot.multiple ? Number.POSITIVE_INFINITY : 1;
}

/** Whether an element has visible content (non-whitespace text or an image) — for L006. */
export function elementHasContent(el: ParsedElement): boolean {
  if (el.tag === 'img' || el.tag === 'svg' || el.tag === 'math') return true;
  let found = false;
  const walk = (nodes: readonly ParsedNode[]): void => {
    for (const node of nodes) {
      if (found) return;
      if (node.type === 'text') {
        if (node.value.trim() !== '') found = true;
      } else if (node.type === 'element') {
        if (node.tag === 'img') found = true;
        else walk(node.children);
      }
    }
  };
  walk(el.children);
  return found;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBlock(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n*$/, '\n');
}

function topLevelElements(parsed: ParsedSlide): ParsedElement[] {
  const out: ParsedElement[] = [];
  for (const node of parsed.nodes) if (node.type === 'element') out.push(node);
  return out;
}

function parseSlots(
  value: unknown,
  layoutId: string,
  fail: (message: string, key?: string) => never,
): LayoutSlot[] {
  if (!Array.isArray(value)) fail(`раскладка «${layoutId}»: slots должен быть списком`);
  const slots: LayoutSlot[] = [];
  const seen = new Set<string>();
  value.forEach((raw, index) => {
    if (!isPlainObject(raw)) fail(`раскладка «${layoutId}»: slots[${index}] должен быть отображением`);
    for (const key of Object.keys(raw)) {
      if (!SLOT_KEYS.includes(key)) fail(`раскладка «${layoutId}»: slots[${index}]: неизвестный ключ «${key}»`);
    }
    const id = raw.id;
    if (typeof id !== 'string' || !SLOT_ID_RE.test(id)) {
      fail(`раскладка «${layoutId}»: slots[${index}].id должен быть строкой ^[a-z][a-z0-9-]*$ (получено ${JSON.stringify(id)})`);
    }
    if (seen.has(id)) fail(`раскладка «${layoutId}»: слот «${id}» объявлен дважды (слоты должны быть уникальны)`);
    seen.add(id);
    if (typeof raw.required !== 'boolean') {
      fail(`раскладка «${layoutId}»: слот «${id}»: required должен быть boolean`);
    }
    const kindsRaw = raw.kinds;
    if (!Array.isArray(kindsRaw) || kindsRaw.length === 0) {
      fail(`раскладка «${layoutId}»: слот «${id}»: kinds должен быть непустым списком ElementKind`);
    }
    const kinds: ElementKind[] = [];
    for (const kind of kindsRaw) {
      if (typeof kind !== 'string' || !ELEMENT_KIND_SET.has(kind)) {
        fail(`раскладка «${layoutId}»: слот «${id}»: неизвестный вид элемента ${JSON.stringify(kind)}; допустимы: ${ELEMENT_KINDS.join(', ')}`);
      }
      if (kinds.includes(kind as ElementKind)) {
        fail(`раскладка «${layoutId}»: слот «${id}»: вид «${kind}» указан дважды`);
      }
      kinds.push(kind as ElementKind);
    }
    let multiple = false;
    if (raw.multiple !== undefined) {
      if (typeof raw.multiple !== 'boolean') fail(`раскладка «${layoutId}»: слот «${id}»: multiple должен быть boolean`);
      multiple = raw.multiple;
    }
    let max: number | undefined;
    if (raw.max !== undefined) {
      if (typeof raw.max !== 'number' || !Number.isInteger(raw.max) || raw.max < 1) {
        fail(`раскладка «${layoutId}»: слот «${id}»: max должен быть целым числом ≥ 1`);
      }
      max = raw.max;
      if (max > 1 && !multiple) {
        fail(`раскладка «${layoutId}»: слот «${id}»: max: ${max} требует multiple: true`);
      }
    }
    const slot: { -readonly [K in keyof LayoutSlot]: LayoutSlot[K] } = {
      id,
      required: raw.required,
      kinds,
      multiple,
    };
    if (max !== undefined) slot.max = max;
    slots.push(slot);
  });
  return slots;
}

function parseConstraints(
  value: unknown,
  layoutId: string,
  fail: (message: string, key?: string) => never,
): LayoutConstraints {
  if (!isPlainObject(value)) fail(`раскладка «${layoutId}»: constraints должен быть отображением (пустой объект, если ограничений нет)`);
  const constraints: Record<string, LayoutConstraintValue> = {};
  for (const [key, raw] of Object.entries(value)) {
    if (COUNTER_CONSTRAINTS.has(key)) {
      if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
        fail(`раскладка «${layoutId}»: счётчик «${key}» должен быть целым числом ≥ 1 (дробные и нулевые значения не допускаются; получено ${JSON.stringify(raw)})`);
      }
      constraints[key] = raw;
    } else if (key === 'minImageAreaPct') {
      if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > 100) {
        fail(`раскладка «${layoutId}»: ограничение «${key}» должно быть числом > 0 и ≤ 100 (получено ${JSON.stringify(raw)})`);
      }
      constraints[key] = raw;
    } else if (BOOLEAN_CONSTRAINTS.has(key)) {
      if (typeof raw !== 'boolean') fail(`раскладка «${layoutId}»: ограничение «${key}» должно быть boolean (получено ${JSON.stringify(raw)})`);
      constraints[key] = raw;
    } else {
      fail(
        `раскладка «${layoutId}»: неизвестное ограничение «${key}»; допустимы: ${[...NUMBER_CONSTRAINTS, ...BOOLEAN_CONSTRAINTS].join(', ')}`,
      );
    }
  }
  return constraints;
}

/**
 * Structural check of `template`/`example` against the declared slots
 * (ADR-01 §4, SPEC §5). Both are validated the same way (T1.2b: `example`
 * must be a real, valid slide too). Throws E201 through `fail` on the first
 * violation.
 */
function checkTemplate(
  def: Omit<LayoutDef, 'template' | 'example'>,
  text: string,
  label: 'template' | 'example',
  fail: (message: string) => never,
): void {
  const source = `---\nid: ${label}-${def.id}\nlayout: ${def.id}\ntitle: ${label === 'template' ? 'Template' : 'Example'}\n---\n${text}`;
  let parsed: ParsedSlide;
  try {
    parsed = parseSlide(source, { file: `layouts/${def.id}.yaml` });
  } catch (error) {
    fail(`${label} не разбирается как слайд: ${error instanceof Error ? error.message : String(error)}`);
  }
  const top = topLevelElements(parsed);
  if (top.length === 0) fail(`${label}: нет ни одного верхнеуровневого элемента`);
  if (parsed.styles.length > 0 && def.id !== 'free') fail(`${label}: <style> допустим только в free-раскладке`);

  const seenIds = new Set<string>();
  for (const el of parsed.allElements) {
    if (el.id === undefined) continue;
    if (!DATA_ID_PATTERN.test(el.id)) fail(`${label}: data-id «${el.id}» не соответствует ^[a-z0-9][a-z0-9-]{0,63}$`);
    if (seenIds.has(el.id)) fail(`${label}: data-id «${el.id}» повторяется`);
    seenIds.add(el.id);
  }
  for (const el of top) {
    if (el.id === undefined) fail(`${label}: у верхнеуровневого <${el.tag}> нет data-id (ADR-01 §4, правило 1)`);
    if (el.tag === 'ul' || el.tag === 'ol') {
      for (const child of el.children) {
        if (child.type === 'element' && child.tag === 'li' && child.id === undefined) {
          fail(`${label}: у <li> верхнеуровневого списка нет data-id (ADR-01 §4, правило 2; список «${el.id ?? '?'}»)`);
        }
      }
    }
  }
  for (const el of parsed.allElements) {
    if (el.depth > 0 && el.slot !== undefined) {
      fail(`${label}: data-slot у вложенного <${el.tag}> допустим только на верхнеуровневых элементах`);
    }
  }

  const slotsById = new Map(def.slots.map((slot) => [slot.id, slot]));
  const assigned = new Map<string, ParsedElement[]>();
  for (const el of top) {
    if (def.slots.length === 0) {
      if (el.slot !== undefined) {
        fail(`${label}: раскладка «${def.id}» не имеет слотов, но у <${el.tag}> указан data-slot=«${el.slot}»`);
      }
      continue;
    }
    if (el.slot === undefined) fail(`${label}: верхнеуровневый <${el.tag} data-id=«${el.id ?? '?'}»> без data-slot`);
    const slot = slotsById.get(el.slot);
    if (!slot) fail(`${label}: слот «${el.slot}» не определён в slots раскладки «${def.id}»`);
    if (!slotAcceptsKind(slot, el.kind)) {
      fail(`${label}: <${el.tag}> (kind ${el.kind}) не подходит слоту «${slot.id}»; допустимы: ${slot.kinds.join(', ')}`);
    }
    const list = assigned.get(slot.id) ?? [];
    list.push(el);
    assigned.set(slot.id, list);
  }
  for (const slot of def.slots) {
    const list = assigned.get(slot.id) ?? [];
    if (list.length === 0) fail(`${label}: не использует слот «${slot.id}» (${label} должен покрывать все слоты раскладки)`);
    const limit = effectiveSlotLimit(slot);
    if (list.length > limit) {
      fail(`${label}: слот «${slot.id}» допускает не более ${limit} элем. (${slot.multiple ? `max: ${limit}` : 'multiple: false'}), а в ${label} ${list.length}`);
    }
    if (slot.required && !list.some(elementHasContent)) fail(`${label}: обязательный слот «${slot.id}» пуст`);
  }
}

function loadLayoutFile(dir: string, fileName: string): LayoutDef {
  const display = `layouts/${fileName}`;
  const filePath = join(dir, fileName);
  const base = basename(fileName, '.yaml');
  let text: string;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (error) {
    throw new PresentationError({
      code: 'E201',
      file: display,
      message: `не удалось прочитать YAML раскладки «${base}»: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let data: unknown;
  let keys: Map<string, { start: number; end: number }>;
  try {
    const parsedYaml = parseYaml(text, { file: display });
    data = parsedYaml.data;
    keys = new Map(parsedYaml.keys.map((key) => [key.key, key.range]));
  } catch (error) {
    const inner = error instanceof PresentationError ? error : undefined;
    throw new PresentationError({
      code: 'E201',
      file: display,
      line: inner?.line,
      column: inner?.column,
      message: `ошибка YAML в каталоге раскладок: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
      details: { layout: base },
    });
  }
  const fail: (message: string, key?: string) => never = (message, key) => {
    const range = key !== undefined ? keys.get(key) : undefined;
    const loc = locationAt(display, text, range?.start ?? 0);
    throw new PresentationError({ code: 'E201', file: display, line: loc.line, column: loc.column, message, details: { layout: base } });
  };
  if (!isPlainObject(data)) fail(`раскладка «${base}»: YAML должен быть отображением ключ: значение`);
  for (const key of Object.keys(data)) {
    if (!LAYOUT_KEYS.includes(key)) fail(`раскладка «${base}»: неизвестный ключ «${key}»; разрешены: ${LAYOUT_KEYS.join(', ')}`, key);
  }
  const rawId = data.id;
  if (typeof rawId !== 'string' || !LAYOUT_ID_RE.test(rawId)) {
    fail(`раскладка «${base}»: id должен быть строкой ^[a-z0-9]+(-[a-z0-9]+)*$ (получено ${JSON.stringify(rawId)})`, 'id');
  }
  if (rawId !== base) fail(`раскладка «${base}»: id «${rawId}» должен совпадать с именем файла «${base}.yaml»`, 'id');
  for (const field of ['name', 'purpose'] as const) {
    const value = data[field];
    if (typeof value !== 'string' || value.trim() === '') fail(`раскладка «${base}»: ${field} должен быть непустой строкой`, field);
  }
  if (data.slots === undefined) fail(`раскладка «${base}»: нет обязательного поля slots`, 'slots');
  const slots = parseSlots(data.slots, base, (message) => fail(message, 'slots'));
  if (base === 'free' && slots.length > 0) fail(`раскладка «free» должна быть без слотов (получено ${slots.length})`, 'slots');
  if (base !== 'free' && slots.length === 0) fail(`раскладка «${base}»: slots не может быть пустым (без слотов бывает только free)`, 'slots');
  if (data.constraints === undefined) fail(`раскладка «${base}»: нет обязательного поля constraints (для отсутствия лимитов — {})`, 'constraints');
  const constraints = parseConstraints(data.constraints, base, (message) => fail(message, 'constraints'));
  for (const field of ['template', 'example'] as const) {
    const value = data[field];
    if (typeof value !== 'string' || value.trim() === '') fail(`раскладка «${base}»: ${field} должен быть непустой строкой`, field);
  }
  const template = normalizeBlock(data.template as string);
  const example = normalizeBlock(data.example as string);
  const structure = { id: base, name: data.name as string, purpose: data.purpose as string, slots, constraints };
  checkTemplate(structure, template, 'template', (message) => fail(message, 'template'));
  // T1.2b: `example` is validated like `template` — every shipped example must be a valid slide.
  checkTemplate(structure, example, 'example', (message) => fail(message, 'example'));
  return { id: base, name: data.name as string, purpose: data.purpose as string, slots, constraints, template, example };
}

let cached: LayoutCatalog | undefined;

/**
 * Loads and validates the layout catalog synchronously from `layouts/*.yaml`
 * (cached for the packaged directory). Known ids come in SPEC §5 order; extra
 * YAML files (catalog extension) follow alphabetically.
 */
export function loadLayoutCatalog(options: LoadLayoutCatalogOptions = {}): LayoutCatalog {
  const customDir = options.dir;
  if (customDir === undefined && cached !== undefined) return cached;
  const dir = customDir ?? LAYOUTS_DIR;
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((name) => name.endsWith('.yaml'))
      .sort();
  } catch (error) {
    throw new PresentationError({
      code: 'E201',
      file: 'layouts',
      message: `не удалось прочитать каталог раскладок: ${error instanceof Error ? error.message : String(error)}`,
      cause: error,
    });
  }
  const defs = new Map<string, LayoutDef>();
  for (const name of names) {
    const def = loadLayoutFile(dir, name);
    defs.set(def.id, def);
  }
  const known: LayoutDef[] = [];
  for (const id of LAYOUT_IDS) {
    const def = defs.get(id);
    if (def) known.push(def);
  }
  const extras = [...defs.keys()]
    .filter((id) => !(LAYOUT_IDS as readonly string[]).includes(id))
    .sort()
    .map((id) => defs.get(id))
    .filter((def): def is LayoutDef => def !== undefined);
  const layouts = [...known, ...extras];
  const byId = new Map(layouts.map((def) => [def.id, def]));
  const catalog: LayoutCatalog = {
    layouts,
    ids: layouts.map((def) => def.id),
    get: (id) => byId.get(id),
    has: (id) => byId.has(id),
  };
  if (customDir === undefined) cached = catalog;
  return catalog;
}

/** Layout by id; `undefined` for an unknown id (see `scaffoldSlide` for the throwing form). */
export function getLayout(id: string): LayoutDef | undefined {
  return loadLayoutCatalog().get(id);
}

/** All layouts in catalog order (SPEC §5 order for the packaged catalog). */
export function listLayouts(): readonly LayoutDef[] {
  return loadLayoutCatalog().layouts;
}
