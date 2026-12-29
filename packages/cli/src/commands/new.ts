/**
 * `prs new <title> [--slug s] [--theme t] [--root dir]` — создать деку через
 * `createDeck` (T1.2): `<root>/<slug>/` с deck.yaml, двумя слайдами и git-коммитом.
 *
 * @module commands/new
 */

import { resolve } from 'node:path';

import { parseArgs, stringFlag, UsageError, type FlagSpec } from '../args.ts';
import { core } from '../core.ts';
import type { Io } from '../io.ts';

const FLAGS: readonly FlagSpec[] = [
  { name: 'slug', kind: 'value' },
  { name: 'theme', kind: 'value' },
  { name: 'root', kind: 'value' },
];

export async function runNew(argv: readonly string[], io: Io): Promise<number> {
  const parsed = parseArgs(argv, FLAGS);
  const title = parsed.positionals.join(' ').trim();
  if (title === '') {
    throw new UsageError('не указано название деки: prs new <название> [--slug s] [--theme t] [--root dir]');
  }
  const slug = stringFlag(parsed, 'slug');
  const theme = stringFlag(parsed, 'theme');
  const rootArg = stringFlag(parsed, 'root');
  const root = rootArg !== undefined ? resolve(process.cwd(), rootArg) : process.cwd();

  const result = await core.createDeck(root, {
    title,
    ...(slug !== undefined ? { slug } : {}),
    ...(theme !== undefined ? { theme } : {}),
  });

  io.out(`Создана дека ${result.slug} в ${result.root}\n`);
  for (const warning of result.warnings) io.err(`Предупреждение: ${warning}\n`);
  return 0;
}
