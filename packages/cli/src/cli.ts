/**
 * Точка входа CLI: разбор глобальных аргументов, справка, диспетчер команд и
 * единая обработка ошибок/кодов выхода.
 *
 * Коды выхода: 0 — успех; 1 — `PresentationError` и ошибки деки/операции;
 * 2 — неверные аргументы или неизвестная команда; 3 — неожиданная ошибка (стек).
 *
 * @module cli
 */

import { readFileSync } from 'node:fs';

import { hasHelpFlag, UsageError } from './args.ts';
import { runBuild } from './commands/build.ts';
import { runExport } from './commands/export.ts';
import { runLint } from './commands/lint.ts';
import { runNew } from './commands/new.ts';
import { runRender } from './commands/render.ts';
import { isPresentationError } from './core.ts';
import { COMMAND_HELP, GLOBAL_HELP, type CommandName } from './help.ts';
import { processIo, type Io } from './io.ts';
import { formatError } from './output.ts';

interface CommandEntry {
  readonly run: (argv: readonly string[], io: Io) => Promise<number>;
}

const COMMAND_NAMES: readonly CommandName[] = ['new', 'build', 'lint', 'export', 'render'];

const COMMANDS: Readonly<Record<CommandName, CommandEntry>> = {
  new: { run: runNew },
  build: { run: runBuild },
  lint: { run: runLint },
  export: { run: runExport },
  render: { run: runRender },
};

function isCommandName(value: string): value is CommandName {
  return (COMMAND_NAMES as readonly string[]).includes(value);
}

function version(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const value = (parsed as { version?: unknown }).version;
      if (typeof value === 'string' && value !== '') return value;
    }
  } catch {
    // версия — не критичный путь: package.json может отсутствовать в упаковке
  }
  return '0.0.0';
}

function stackOf(error: unknown): string {
  if (error instanceof Error && typeof error.stack === 'string' && error.stack !== '') return error.stack;
  return error instanceof Error ? error.message : String(error);
}

const GLOBAL_USAGE_HINT = 'Подсказка: prs --help\n';

/**
 * Выполняет CLI с переданными аргументами (без `node` и имени скрипта) и
 * возвращает код выхода. Никогда не бросает: `PresentationError` → 1,
 * `UsageError` → 2, неожиданное → стек в stderr и 3.
 */
export async function main(argv: readonly string[], io: Io = processIo): Promise<number> {
  const args = [...argv];
  const first = args[0];

  if (first === undefined || first === '--help' || first === '-h') {
    io.out(GLOBAL_HELP);
    return 0;
  }
  if (first === '--version' || first === '-v') {
    io.out(`prs ${version()}\n`);
    return 0;
  }
  if (first === 'help') {
    const target = args[1];
    if (target === undefined || target === '--help' || target === '-h') {
      io.out(GLOBAL_HELP);
      return 0;
    }
    if (isCommandName(target)) {
      io.out(COMMAND_HELP[target]);
      return 0;
    }
    io.err(`prs: неизвестная команда «${target}»\n${GLOBAL_USAGE_HINT}`);
    return 2;
  }
  if (first.startsWith('-')) {
    io.err(`prs: неизвестный параметр «${first}»\n${GLOBAL_USAGE_HINT}`);
    return 2;
  }
  if (!isCommandName(first)) {
    io.err(`prs: неизвестная команда «${first}»\n${GLOBAL_USAGE_HINT}`);
    return 2;
  }

  const command = first;
  const rest = args.slice(1);
  if (hasHelpFlag(rest)) {
    io.out(COMMAND_HELP[command]);
    return 0;
  }

  try {
    return await COMMANDS[command].run(rest, io);
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`prs: ${error.message}\nПодсказка: prs ${command} --help\n`);
      return 2;
    }
    if (isPresentationError(error)) {
      io.err(`${formatError(error)}\n`);
      return 1;
    }
    io.err(`prs: внутренняя ошибка (неожиданное исключение)\n${stackOf(error)}\n`);
    return 3;
  }
}
