#!/usr/bin/env node
/**
 * Корневой шим `prs` для `pnpm exec prs` из корня workspace.
 *
 * Почему он нужен: pnpm не линкует bin workspace-пакета в корневой
 * `node_modules/.bin`, пока сам корень не зависит от пакета; добавить
 * `@prs/cli` в devDependencies корня нельзя — это меняет `pnpm-lock.yaml` и
 * ломает проверку `direct-deps` в verify (соседи `@prs/*` допустимы только у
 * verify). Кроме того, сгенерированный pnpm Windows-шим для bin-цели `.ts`
 * запускает `.ts` напрямую, а Windows ассоциирует `.ts` не с Node, поэтому
 * такой шим молча завершается с кодом 0. Этот скрипт пишет собственные шимы,
 * которые явно вызывают `node packages/cli/src/bin.ts`.
 *
 * Запускается из `postinstall` корня после `pnpm install`; идемпотентен,
 * трогает только `node_modules/.bin/prs{,.cmd,.ps1}` (не коммитятся).
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const root = resolve(scriptDir, '..', '..', '..');
const binDir = join(root, 'node_modules', '.bin');
const target = join(root, 'packages', 'cli', 'src', 'bin.ts');

mkdirSync(binDir, { recursive: true });

// POSIX sh (Git Bash, Linux, macOS): путь к bin.ts относительно каталога шима.
const shShim = [
  '#!/bin/sh',
  '# Сгенерировано packages/cli/scripts/link-root-bin.mjs (postinstall).',
  'basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)',
  'exec node "$basedir/../../packages/cli/src/bin.ts" "$@"',
  '',
].join('\n');

// cmd.exe: %~dp0 — каталог шима (node_modules\.bin\ в корне).
const cmdShim = [
  '@ECHO OFF',
  'SETLOCAL',
  `node "%~dp0..\\..\\packages\\cli\\src\\bin.ts" %*`,
  'EXIT /B %ERRORLEVEL%',
  '',
].join('\r\n');

const psShim = [
  '#!/usr/bin/env pwsh',
  '$basedir = Split-Path $MyInvocation.MyCommand.Definition -Parent',
  '& node "$basedir/../../packages/cli/src/bin.ts" @args',
  'exit $LASTEXITCODE',
  '',
].join('\n');

writeFileSync(join(binDir, 'prs'), shShim, 'utf8');
writeFileSync(join(binDir, 'prs.cmd'), cmdShim, 'utf8');
writeFileSync(join(binDir, 'prs.ps1'), psShim, 'utf8');

if (process.platform !== 'win32') {
  for (const name of ['prs', 'prs.ps1']) {
    try {
      chmodSync(join(binDir, name), 0o755);
    } catch {
      // chmod не критичен: шим можно запустить и как `sh node_modules/.bin/prs`
    }
  }
}

process.stdout.write(`prs: шим для pnpm exec готов — node_modules/.bin/prs → ${target}\n`);
