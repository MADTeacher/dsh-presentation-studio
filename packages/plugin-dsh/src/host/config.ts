/**
 * Plugin configuration (T2.1): a Standard Schema V1 object without any DSH import
 * (Cordis calls `Config['~standard'].validate(config)` in `resolveConfig`).
 *
 * - `decksRoot` — default `'~/Documents/decks'`, non-empty string; `~`/`~/…`/`~\…`
 *   expands to `os.homedir()`, relative paths resolve against the process cwd;
 * - `allowErrors` — default `false` (export despite compile/lint errors);
 * - `maxGuideChars` — default `8000`, integer `256..64000` (T2.2 guides);
 * - `maxSelectionElements` — default `64`, integer `1..500` (T2.4 selection).
 * - `versioning` — default `true` (T5.1): git autocommits, the slides watcher and
 *   the export commit are enabled; `false` leaves git completely off (the deck
 *   still works as before T5.1). Tests of older layers construct `DeckService`
 *   without `registerVersioning`, which is equivalent to `false`.
 *
 * `validate` is synchronous. The input is never mutated: the result is either
 * `{value: normalizedPrsConfig}` or `{issues: [{message, path?}]}`.
 *
 * @module host/config
 */

import { resolveDecksRoot } from './paths.js';

export interface PrsConfig {
  /** Decks root; default `'~/Documents/decks'`, non-empty string. */
  decksRoot: string;
  /** Export despite compile/lint errors; default `false`. */
  allowErrors: boolean;
  /** Guide read limit, integer `256..64000`; default `8000`. */
  maxGuideChars: number;
  /** Selection size limit, integer `1..500`; default `64`. */
  maxSelectionElements: number;
  /** Git autocommits/watcher/export commit enabled; default `true` (owner feature, T5.1 Q8). */
  versioning: boolean;
}

export const DEFAULT_CONFIG: PrsConfig = {
  decksRoot: '~/Documents/decks',
  allowErrors: false,
  maxGuideChars: 8000,
  maxSelectionElements: 64,
  versioning: true,
};

export const GUIDE_CHARS_MIN = 256;
export const GUIDE_CHARS_MAX = 64000;
export const SELECTION_ELEMENTS_MIN = 1;
export const SELECTION_ELEMENTS_MAX = 500;

const CONFIG_KEYS: ReadonlySet<string> = new Set(['decksRoot', 'allowErrors', 'maxGuideChars', 'maxSelectionElements', 'versioning']);

/** Standard Schema V1 issue (`path` is a list of property keys, as Cordis formats it). */
export interface ConfigIssue {
  readonly message: string;
  readonly path?: readonly PropertyKey[];
}

export type ConfigValidationResult = { readonly value: PrsConfig } | { readonly issues: readonly ConfigIssue[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/**
 * Validates and normalizes the raw plugin config. `undefined`/`null`/`{}` yield
 * the defaults unchanged (`decksRoot: '~/Documents/decks'`); an explicitly given
 * `decksRoot` is resolved via `resolveDecksRoot` (`~/x` → `homedir()/x`).
 */
function validateConfig(value: unknown): ConfigValidationResult {
  if (value === undefined || value === null) return { value: { ...DEFAULT_CONFIG } };
  if (!isPlainObject(value)) {
    return { issues: [{ message: 'config: ожидается объект с настройками плагина' }] };
  }

  const issues: ConfigIssue[] = [];
  for (const key of Object.keys(value)) {
    if (!CONFIG_KEYS.has(key)) issues.push({ message: `config: неизвестный ключ «${key}»`, path: [key] });
  }

  const out: PrsConfig = { ...DEFAULT_CONFIG };

  if (value['decksRoot'] !== undefined) {
    const raw = value['decksRoot'];
    if (typeof raw !== 'string' || raw.trim() === '') {
      issues.push({ message: 'decksRoot: ожидается непустая строка с путём к каталогу дек', path: ['decksRoot'] });
    } else {
      try {
        out.decksRoot = resolveDecksRoot(raw);
      } catch {
        issues.push({ message: 'decksRoot: недопустимый путь к каталогу дек', path: ['decksRoot'] });
      }
    }
  }

  if (value['allowErrors'] !== undefined) {
    const raw = value['allowErrors'];
    if (typeof raw !== 'boolean') {
      issues.push({ message: 'allowErrors: ожидается boolean', path: ['allowErrors'] });
    } else {
      out.allowErrors = raw;
    }
  }

  if (value['maxGuideChars'] !== undefined) {
    const raw = value['maxGuideChars'];
    if (!integerInRange(raw, GUIDE_CHARS_MIN, GUIDE_CHARS_MAX)) {
      issues.push({
        message: `maxGuideChars: ожидается целое число от ${GUIDE_CHARS_MIN} до ${GUIDE_CHARS_MAX}`,
        path: ['maxGuideChars'],
      });
    } else {
      out.maxGuideChars = raw;
    }
  }

  if (value['maxSelectionElements'] !== undefined) {
    const raw = value['maxSelectionElements'];
    if (!integerInRange(raw, SELECTION_ELEMENTS_MIN, SELECTION_ELEMENTS_MAX)) {
      issues.push({
        message: `maxSelectionElements: ожидается целое число от ${SELECTION_ELEMENTS_MIN} до ${SELECTION_ELEMENTS_MAX}`,
        path: ['maxSelectionElements'],
      });
    } else {
      out.maxSelectionElements = raw;
    }
  }

  if (value['versioning'] !== undefined) {
    const raw = value['versioning'];
    if (typeof raw !== 'boolean') {
      issues.push({ message: 'versioning: ожидается boolean', path: ['versioning'] });
    } else {
      out.versioning = raw;
    }
  }

  if (issues.length > 0) return { issues };
  return { value: out };
}

/**
 * Standard Schema V1 config of `@madteacher/dsh-presentation-studio` (no `@deepseek-ai/schemastery`
 * dependency). Cordis validates the row's `config` with `validate` before
 * activation and passes the returned `value` to `apply(ctx, config)`.
 */
export const Config: {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: 'presentation-studio';
    validate(value: unknown): ConfigValidationResult;
  };
} = {
  '~standard': {
    version: 1,
    vendor: 'presentation-studio',
    validate: validateConfig,
  },
};
