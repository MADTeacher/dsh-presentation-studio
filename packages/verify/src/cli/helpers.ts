/**
 * Хелперы CLI-тестов T1.7: запуск `prs` как отдельного процесса
 * (`execFile(process.execPath, [bin, ...])`, без shell), временные деки и
 * разбор PNG.
 *
 * Тесты намеренно не импортируют `@prs/cli` и не используют `pnpm exec`:
 * проверяется именно то, что запускается пользователем, — `node src/bin.ts`.
 */

import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Абсолютный путь к исполняемому входу CLI (`packages/cli/src/bin.ts`). */
export const CLI_BIN = fileURLToPath(new URL('../../../cli/src/bin.ts', import.meta.url));

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CliOptions {
  /** Рабочий каталог процесса (по умолчанию — каталог verify-тестов). */
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

/**
 * Запускает `node <bin> ...args` без shell. Возвращает код, stdout и stderr;
 * ненулевой код — не исключение (его проверяют тесты). Убитый по таймауту
 * процесс — исключение, чтобы тест не принял таймаут за валидный код.
 */
export function runCli(args: readonly string[], options: CliOptions = {}): Promise<CliResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      process.execPath,
      [CLI_BIN, ...args],
      {
        cwd: options.cwd ?? process.cwd(),
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeoutMs ?? 180_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: '1' },
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          if ((error as { killed?: boolean }).killed === true) {
            rejectPromise(new Error(`prs ${args.join(' ')}: процесс убит по таймауту\n${String(stderr)}`));
            return;
          }
          const code = typeof error.code === 'number' ? error.code : -1;
          resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        resolvePromise({ code: 0, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

const tempRoots: string[] = [];

/** Создаёт временный каталог, который удалит `cleanupTempRoots()`. */
export function tempRoot(prefix = 'prs-cli-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

/** Удаляет все временные каталоги, созданные `tempRoot()`. */
export function cleanupTempRoots(): void {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop() as string, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** Тело слайда во front matter: `id`, `layout`, `title` + тело. */
export function slideSource(id: string, layout: string, body: string, title = 'Слайд'): string {
  return `---\nid: ${id}\nlayout: ${layout}\ntitle: ${title}\n---\n${body}\n`;
}

export interface DeckSlideSpec {
  readonly file: string;
  readonly source: string;
}

export interface DeckSpec {
  readonly id: string;
  readonly title?: string | undefined;
  readonly slides: readonly DeckSlideSpec[];
  readonly tokensCss?: string | undefined;
}

/** Пишет минимальную деку (deck.yaml + slides/ + при необходимости theme/tokens.css). */
export function writeDeck(root: string, spec: DeckSpec): string {
  mkdirSync(join(root, 'slides'), { recursive: true });
  writeFileSync(
    join(root, 'deck.yaml'),
    `format: 1\nid: ${spec.id}\ntitle: ${spec.title ?? spec.id}\ntheme: default\naspect: 16:9\n`,
    'utf8',
  );
  for (const item of spec.slides) writeFileSync(join(root, 'slides', item.file), item.source, 'utf8');
  if (spec.tokensCss !== undefined) {
    mkdirSync(join(root, 'theme'), { recursive: true });
    writeFileSync(join(root, 'theme', 'tokens.css'), spec.tokensCss, 'utf8');
  }
  return root;
}

/** Дефектная дека для lint/export: запрещённый тег `<marquee data-id="bad">` → L012/E210. */
export function writeDefectDeck(root: string): string {
  return writeDeck(root, {
    id: 'defect',
    title: 'Дефект',
    slides: [
      {
        file: '01-defect.html',
        source: slideSource(
          'defect',
          'free',
          '<h1 data-id="title">Заголовок</h1>\n<marquee data-id="bad">дефект</marquee>',
          'Дефект',
        ),
      },
    ],
  });
}

/** Дека с валидным слайдом и дефектным: для `--slide`. */
export function writeMixedDeck(root: string): string {
  return writeDeck(root, {
    id: 'mixed',
    title: 'Смешанная дека',
    slides: [
      {
        file: '01-defect.html',
        source: slideSource(
          'defect',
          'free',
          '<h1 data-id="title">Заголовок</h1>\n<marquee data-id="bad">дефект</marquee>',
          'Дефект',
        ),
      },
      {
        file: '02-clean.html',
        source: slideSource(
          'clean',
          'title',
          [
            '<h1 data-slot="title" data-id="title">Чистый слайд</h1>',
            '<p data-slot="subtitle" data-id="subtitle">Подзаголовок</p>',
            '<p data-slot="meta" data-id="meta">Автор · 2026</p>',
          ].join('\n'),
          'Чистый слайд',
        ),
      },
    ],
  });
}

/**
 * Дека с DOM-дефектом L001 (горизонтальное переполнение): текст в `nowrap`
 * шире своего блока. Валидна, поэтому компилируется; ловится только lint-правилом
 * (T1.5b) и проверяет `export --allow-errors`.
 */
export function writeOverflowDeck(root: string): string {
  return writeDeck(root, {
    id: 'overflow',
    title: 'Переполнение',
    slides: [
      {
        file: '01-overflow.html',
        source: slideSource(
          'overflow',
          'free',
          [
            '<h1 data-id="title" style="position:absolute;left:96px;top:60px;margin:0">Переполнение</h1>',
            '<p data-id="wide" style="position:absolute;left:100px;top:300px;width:100px;height:80px;overflow:hidden;white-space:nowrap;margin:0">Очень длинный текст, который заведомо не помещается в сто пикселей ширины</p>',
          ].join('\n'),
          'Переполнение',
        ),
      },
    ],
  });
}

/** Дека с недопустимым `theme/tokens.css` (новое имя токена) → L015. */
export function writeBadTokensDeck(root: string): string {
  return writeDeck(root, {
    id: 'bad-tokens',
    title: 'Плохие токены',
    slides: [
      {
        file: '01-clean.html',
        source: slideSource(
          'clean',
          'title',
          [
            '<h1 data-slot="title" data-id="title">Чистый слайд</h1>',
            '<p data-slot="subtitle" data-id="subtitle">Подзаголовок</p>',
            '<p data-slot="meta" data-id="meta">Автор · 2026</p>',
          ].join('\n'),
          'Чистый слайд',
        ),
      },
    ],
    tokensCss: '.prs-slide {\n  --prs-color-brand: #fff;\n}\n',
  });
}

/** Размеры PNG из IHDR (big-endian, байты 16–23); проверяет сигнатуру. */
export function pngSize(buffer: Buffer): { width: number; height: number } {
  const isPng =
    buffer.length > 24 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47;
  if (!isPng) throw new Error('not a PNG');
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}
