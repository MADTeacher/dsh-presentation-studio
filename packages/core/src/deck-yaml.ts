/**
 * `deck.yaml` (SPEC §2, ADR-01 §6): `format`, `id`, `title`, `theme`, optional
 * `aspect`, `transition`, `sources`, `notes`. Unknown keys are errors with the
 * key position; `format` above the supported one is an error.
 *
 * @module deck-yaml
 */

import { existsSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { stringify } from 'yaml';

import { PresentationError, locationAt, wrapIoError } from './errors.js';
import type { DeckYaml, SourceRange } from './model.js';
import { normalizeLineEndings, readText, toPosix } from './slides.js';
import { parseYaml } from './yaml.js';

export const DECK_FILE = 'deck.yaml';
/** Deck format understood by this version of the reader (ADR-01 §6). */
export const SUPPORTED_FORMAT = 1;

export const DECK_YAML_KEYS: readonly string[] = ['format', 'id', 'title', 'theme', 'aspect', 'transition', 'sources', 'notes'];

export const DECK_TRANSITIONS: readonly string[] = ['none', 'fade', 'slide', 'convex', 'concave', 'zoom'];

export interface ReadDeckYamlOptions {
  /**
   * Explicit file of the deck YAML: a name relative to `root` (`custom.yaml`) or an absolute
   * path. Errors always report it relative to `root` with POSIX separators (`custom.yaml`),
   * including when the file is missing (`E010` names the requested file, not `deck.yaml`).
   * Default: `deck.yaml`.
   */
  readonly file?: string | undefined;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

type Positions = Map<string, SourceRange>;

function keyLocation(file: string, text: string, positions: Positions, key: string): { file: string; line?: number; column?: number } {
  const range = positions.get(key);
  if (!range) return { file };
  const loc = locationAt(file, text, range.start);
  return { file, line: loc.line, column: loc.column };
}

/**
 * The `file` of every error is relative to the deck root with POSIX separators (README, «Пути
 * в ошибках»): `deck.yaml` by default, the requested name/relative path for `{ file }`.
 * A path that `relative` cannot express (another Windows drive) is shown as given.
 */
function deckFileLabel(root: string, path: string, given: string | undefined): string {
  if (given === undefined) return DECK_FILE;
  const rel = relative(resolve(root), resolve(path));
  return rel === '' || isAbsolute(rel) ? toPosix(given) : toPosix(rel);
}

/** Reads and validates `deck.yaml` of the deck at `root`. */
export function readDeckYaml(root: string, options: ReadDeckYamlOptions = {}): DeckYaml {
  // `path` is what we read from disk; `file` is what errors report — relative to the deck root.
  const path = options.file === undefined ? join(root, DECK_FILE) : resolve(root, options.file);
  const file = deckFileLabel(root, path, options.file);
  if (!existsSync(path)) {
    throw new PresentationError({ code: 'E010',
      file,
      message: `не найден ${file}: каталог не является декой`,
    });
  }
  const { text } = readText(path, { root });
  const result = parseYaml(text, { file });
  const data = result.data;
  if (data === undefined || data === null) {
    throw new PresentationError({ code: 'E008', file, line: 1, column: 1, message: `${DECK_FILE} пуст: ожидается ключ: значение` });
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw new PresentationError({ code: 'E008',
      file,
      line: 1,
      column: 1,
      message: `${DECK_FILE} должен быть отображением (получен ${Array.isArray(data) ? 'список' : typeof data})`,
    });
  }
  const map = data as Record<string, unknown>;
  const positions: Positions = new Map(result.keys.map((k) => [k.key, k.range]));

  for (const key of Object.keys(map)) {
    if (!DECK_YAML_KEYS.includes(key)) {
      throw new PresentationError({ code: 'E007',
        ...keyLocation(file, text, positions, key),
        message: `неизвестный ключ ${DECK_FILE} «${key}»; разрешены: ${DECK_YAML_KEYS.join(', ')}`,
        details: { key },
      });
    }
  }

  let format = SUPPORTED_FORMAT;
  if (map.format !== undefined) {
    const raw = map.format;
    if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
      throw new PresentationError({ code: 'E008',
        ...keyLocation(file, text, positions, 'format'),
        message: `«format» должен быть целым числом ≥ 1 (получено ${JSON.stringify(raw)})`,
      });
    }
    format = raw;
  }
  if (format > SUPPORTED_FORMAT) {
    throw new PresentationError({ code: 'E006',
      ...keyLocation(file, text, positions, 'format'),
      message: `дека создана более новой версией Presentation Studio (format: ${format}, поддерживается ≤ ${SUPPORTED_FORMAT}), обновите плагин`,
      details: { format, supported: SUPPORTED_FORMAT },
    });
  }

  const requiredString = (key: 'id' | 'title' | 'theme'): string => {
    const value = map[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
    if (key === 'theme' && value === undefined) return 'default';
    throw new PresentationError({ code: 'E008',
      ...keyLocation(file, text, positions, key),
      message: `обязательное поле «${key}» ${DECK_FILE} должно быть непустой строкой (получено ${value === undefined ? 'отсутствует' : JSON.stringify(value)})`,
    });
  };

  const optionalString = (key: 'aspect' | 'transition' | 'notes'): string | undefined => {
    const value = map[key];
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string') return value;
    throw new PresentationError({ code: 'E008',
      ...keyLocation(file, text, positions, key),
      message: `поле «${key}» ${DECK_FILE} должно быть строкой (получено ${typeof value})`,
    });
  };

  const out: Mutable<DeckYaml> = { format, id: requiredString('id'), title: requiredString('title'), theme: requiredString('theme') };
  const aspect = optionalString('aspect');
  const transition = optionalString('transition');
  const notes = optionalString('notes');
  if (transition !== undefined && !DECK_TRANSITIONS.includes(transition)) {
    throw new PresentationError({ code: 'E008',
      ...keyLocation(file, text, positions, 'transition'),
      message: `«transition» должен быть одним из: ${DECK_TRANSITIONS.join(' | ')} (получено «${transition}»)`,
    });
  }
  if (aspect !== undefined) out.aspect = aspect;
  if (transition !== undefined) out.transition = transition;
  if (notes !== undefined) out.notes = notes;
  if (map.sources !== undefined) out.sources = map.sources;
  return out;
}

/**
 * Writes `deck.yaml` from data: YAML via `yaml.stringify` (human-readable YAML
 * 1.1 schema, `schema: 'yaml-1.1'`, T1.2b), LF, no BOM, one trailing newline.
 * Keys and safe strings stay unquoted (`format: 1`, `title: Binary Search`);
 * ambiguous strings are quoted (`aspect: "16:9"`, `title: "true"`, numeric
 * strings); multiline `notes` become a block scalar (`notes: |`). Returns the text.
 */
export function writeDeckYaml(root: string, data: DeckYaml): string {
  const file = join(root, DECK_FILE);
  let body: string;
  try {
    body = stringify(data, { schema: 'yaml-1.1', lineWidth: 0 });
  } catch (error) {
    throw new PresentationError({ code: 'E008', file: DECK_FILE, message: `не удалось сериализовать ${DECK_FILE}: ${String(error)}` });
  }
  const text = normalizeLineEndings(body);
  try {
    writeFileSync(file, text, { encoding: 'utf8' });
  } catch (error) {
    wrapIoError(file, error, root);
  }
  return text;
}
