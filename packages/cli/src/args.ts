/**
 * Минимальный парсер аргументов `prs` (без зависимостей).
 *
 * Поддерживаются длинные флаги `--name`, `--name value`, `--name=value`, `--`
 * (конец флагов) и позиционные аргументы. Короткие флаги, кроме `-h`, не
 * поддерживаются. Ошибки аргументов — `UsageError` (код выхода 2).
 *
 * @module args
 */

export class UsageError extends Error {
  override readonly name = 'UsageError';

  constructor(message: string) {
    super(message);
  }
}

export type FlagKind = 'boolean' | 'value';

export interface FlagSpec {
  readonly name: string;
  readonly kind: FlagKind;
}

export interface ParsedArgs {
  readonly flags: Readonly<Record<string, boolean | string>>;
  readonly positionals: readonly string[];
}

/**
 * Разбирает `argv` команды по описанию флагов. Неизвестный флаг, пропущенное
 * или пустое значение, повтор флага — `UsageError`. `--help`/`-h` сюда не
 * доходят: их перехватывает `cli.ts` до разбора.
 */
export function parseArgs(argv: readonly string[], spec: readonly FlagSpec[]): ParsedArgs {
  const byName = new Map<string, FlagSpec>();
  for (const flag of spec) byName.set(flag.name, flag);
  const flags: Record<string, boolean | string> = {};
  const positionals: string[] = [];
  let onlyPositionals = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (onlyPositionals) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      onlyPositionals = true;
      continue;
    }
    if (arg === '-h' || arg === '--help') continue;

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);
      const flag = byName.get(name);
      if (flag === undefined) throw new UsageError(`неизвестный параметр «--${name}»`);
      if (flag.kind === 'boolean') {
        if (inline !== undefined) throw new UsageError(`параметр «--${name}» не принимает значения`);
        if (flags[name] === true) throw new UsageError(`параметр «--${name}» указан дважды`);
        flags[name] = true;
        continue;
      }
      let value: string;
      if (inline !== undefined) {
        value = inline;
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) throw new UsageError(`параметр «--${name}» требует значение`);
        value = next;
        i += 1;
      }
      if (value === '') throw new UsageError(`параметр «--${name}» требует непустое значение`);
      if (flags[name] !== undefined) throw new UsageError(`параметр «--${name}» указан дважды`);
      flags[name] = value;
      continue;
    }

    if (arg.startsWith('-') && arg.length > 1) throw new UsageError(`неизвестный параметр «${arg}»`);
    positionals.push(arg);
  }

  return { flags, positionals };
}

/** Строковое значение флага (для `kind: 'value'`) либо `undefined`. */
export function stringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === 'string' ? value : undefined;
}

/** Булев флаг (для `kind: 'boolean'`): `true` только при явном указании. */
export function boolFlag(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags[name] === true;
}

/** Есть ли `-h`/`--help` до `--` (после `--` это уже позиционный аргумент). */
export function hasHelpFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === '--') return false;
    if (arg === '-h' || arg === '--help') return true;
  }
  return false;
}
