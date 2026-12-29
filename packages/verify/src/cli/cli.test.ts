/**
 * T1.7 — CLI `prs new / build / lint / export / render`.
 *
 * Каждый тест запускает настоящий `node packages/cli/src/bin.ts …` отдельным
 * процессом (`execFile(process.execPath, [bin, …])`, без shell) — ровно так,
 * как CLI запускает пользователь и verify (слой `export`). Проверяются коды
 * выхода, русский вывод, файлы на диске, PNG (IHDR) и страницы PDF.
 *
 * Ветка синхронизирована с `main` (`dfba76f`: T1.5b + T1.6a2 + T1.2b), поэтому
 * тесты безусловно проверяют реальные `lintDeck`/правила L001–L017, `exportDeck`
 * и валидацию (`E225`); skipped-тестов нет.
 */

import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { countPdfPages } from '@prs/core';

import {
  cleanupTempRoots,
  pngSize,
  runCli,
  tempRoot,
  writeBadTokensDeck,
  writeDefectDeck,
  writeMixedDeck,
  writeOverflowDeck,
} from './helpers';

/** Щедрый таймаут: холодный Chromium + type stripping ядра в отдельном процессе. */
const TIMEOUT = 180_000;

interface IssueJson {
  readonly slideId: string;
  readonly elementId?: string;
  readonly rule: string;
  readonly severity: string;
  readonly message: string;
  readonly metrics?: Record<string, unknown>;
}

/** Общая чистая дека из `prs new` (2 слайда: title + summary) для read-only lint/render/export-тестов. */
let cleanBase = '';
let cleanDeck = '';

beforeAll(async () => {
  cleanBase = tempRoot('prs-cli-clean-');
  const result = await runCli(['new', 'CLI Clean Deck', '--root', cleanBase]);
  if (result.code !== 0) throw new Error(`prs new не сработал (${result.code}):\n${result.stdout}\n${result.stderr}`);
  cleanDeck = join(cleanBase, 'cli-clean-deck');
}, 60_000);

afterAll(() => {
  cleanupTempRoots();
});

describe('prs --help и коды выхода', () => {
  it('prs --help → код 0, перечисляет команды, коды выхода и подсказку', async () => {
    const result = await runCli(['--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('prs — CLI Presentation Studio');
    expect(result.stdout).toContain('Использование:');
    for (const command of ['new', 'build', 'lint', 'export', 'render']) expect(result.stdout).toContain(`  ${command} `);
    expect(result.stdout).toContain('Коды выхода:');
    expect(result.stdout).toContain('Подробнее: prs <команда> --help');
    expect(result.stderr).toBe('');
  }, TIMEOUT);

  it.each(['new', 'build', 'lint', 'export', 'render'])('prs %s --help → код 0 и справка команды', async (command) => {
    const result = await runCli([command, '--help']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`prs ${command} —`);
    expect(result.stdout).toContain('Использование:');
    expect(result.stdout).toContain(`prs ${command}`);
    expect(result.stderr).toBe('');
  }, TIMEOUT);

  it('prs help build → код 0 и справка build', async () => {
    const result = await runCli(['help', 'build']);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('prs build —');
  }, TIMEOUT);

  it('prs --version → код 0 и версия пакета', async () => {
    const result = await runCli(['--version']);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^prs \d+\.\d+\.\d+\n$/);
  }, TIMEOUT);

  it('неизвестная команда → код 2, сообщение в stderr, stdout пуст', async () => {
    const result = await runCli(['frobnicate']);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('неизвестная команда');
    expect(result.stderr).toContain('frobnicate');
    expect(result.stderr).toContain('prs --help');
  }, TIMEOUT);

  it('неизвестный параметр → код 2 и подсказка по команде', async () => {
    const result = await runCli(['build', '--bogus']);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('неизвестный параметр «--bogus»');
    expect(result.stderr).toContain('prs build --help');
  }, TIMEOUT);

  it('отсутствие обязательных аргументов → код 2 (а не 1)', async () => {
    for (const args of [['new'], ['build'], ['export'], ['render', 'root']]) {
      const result = await runCli(args);
      expect(result.code, args.join(' ')).toBe(2);
      expect(result.stderr, args.join(' ')).toContain('prs:');
    }
  }, TIMEOUT);
});

describe('prs new', () => {
  it('создаёт деку: deck.yaml, два слайда, каталоги и git-репозиторий', async () => {
    const base = tempRoot('prs-cli-new-');
    const result = await runCli(['new', 'CLI Smoke Deck', '--root', base]);
    expect(result.code, result.stderr).toBe(0);
    const deck = join(base, 'cli-smoke-deck');
    expect(result.stdout).toBe(`Создана дека cli-smoke-deck в ${deck}\n`);

    for (const rel of ['deck.yaml', '.gitattributes', '.gitignore', 'slides/01-title.html', 'slides/02-summary.html']) {
      expect(existsSync(join(deck, rel)), rel).toBe(true);
    }
    for (const dir of ['assets', 'theme', 'slides', '.git']) expect(existsSync(join(deck, dir)), dir).toBe(true);
    const yaml = readFileSync(join(deck, 'deck.yaml'), 'utf8');
    expect(yaml).toContain('cli-smoke-deck');
    expect(yaml).toContain('CLI Smoke Deck');
    expect(readFileSync(join(deck, 'slides', '01-title.html'), 'utf8')).toContain('CLI Smoke Deck');
    expect(readFileSync(join(deck, 'slides', '02-summary.html'), 'utf8')).toContain('data-id="title"');
  }, TIMEOUT);

  it('кириллическое название с --slug создаёт деку в <root>/<slug>', async () => {
    const base = tempRoot('prs-cli-new-ru-');
    const result = await runCli(['new', 'Привет, мир', '--slug', 'privet-mir', '--root', base]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Создана дека privet-mir в ');
    expect(existsSync(join(base, 'privet-mir', 'deck.yaml'))).toBe(true);
    expect(readFileSync(join(base, 'privet-mir', 'slides', '01-title.html'), 'utf8')).toContain('Привет, мир');
  }, TIMEOUT);

  it('кириллица без --slug → код 1, E203 и понятная подсказка; каталог не создан', async () => {
    const base = tempRoot('prs-cli-new-bad-');
    const result = await runCli(['new', 'Привет мир', '--root', base]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('E203');
    expect(result.stderr).toContain('slug');
    expect(readdirSync(base)).toEqual([]);
  }, TIMEOUT);

  it('существующий slug → код 1 и E205, существующая дека не тронута', async () => {
    const base = tempRoot('prs-cli-new-dup-');
    const first = await runCli(['new', 'CLI Duplicate Deck', '--root', base]);
    expect(first.code, first.stderr).toBe(0);
    const yamlBefore = readFileSync(join(base, 'cli-duplicate-deck', 'deck.yaml'), 'utf8');
    const second = await runCli(['new', 'CLI Duplicate Deck', '--root', base]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain('E205');
    expect(readFileSync(join(base, 'cli-duplicate-deck', 'deck.yaml'), 'utf8')).toBe(yamlBefore);
  }, TIMEOUT);
});

describe('prs build', () => {
  it('по умолчанию пишет build/, deck.json и thumbnails/ 320×180; код 0', async () => {
    const base = tempRoot('prs-cli-build-');
    const created = await runCli(['new', 'CLI Build Deck', '--root', base]);
    expect(created.code, created.stderr).toBe(0);
    const deck = join(base, 'cli-build-deck');

    const result = await runCli(['build', deck]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Слайдов: 2');
    expect(result.stdout).toContain('Ошибок компиляции: 0');
    expect(result.stdout).toContain('Время:');

    for (const rel of [
      'build/report.json',
      'build/slides/title.static.html',
      'build/slides/title.reveal.html',
      'build/slides/summary.static.html',
      'build/slides/summary.reveal.html',
      'deck.json',
      'thumbnails/01.png',
      'thumbnails/02.png',
    ]) {
      expect(existsSync(join(deck, rel)), rel).toBe(true);
    }
    const report = JSON.parse(readFileSync(join(deck, 'build', 'report.json'), 'utf8')) as {
      ok: boolean;
      slides: unknown[];
      errors: unknown[];
    };
    expect(report.ok).toBe(true);
    expect(report.slides).toHaveLength(2);
    expect(report.errors).toEqual([]);
    const manifest = JSON.parse(readFileSync(join(deck, 'deck.json'), 'utf8')) as {
      id: string;
      slides: number;
      slides_detail: unknown[];
    };
    expect(manifest.id).toBe('cli-build-deck');
    expect(manifest.slides).toBe(2);
    expect(manifest.slides_detail).toHaveLength(2);
    expect(pngSize(readFileSync(join(deck, 'thumbnails', '01.png')))).toEqual({ width: 320, height: 180 });
  }, TIMEOUT);

  it('--no-thumbnails --no-manifest: build/ есть, thumbnails/ и deck.json не создаются', async () => {
    const base = tempRoot('prs-cli-build-min-');
    const created = await runCli(['new', 'CLI Minimal Build', '--root', base]);
    expect(created.code, created.stderr).toBe(0);
    const deck = join(base, 'cli-minimal-build');

    const result = await runCli(['build', deck, '--no-thumbnails', '--no-manifest']);
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(join(deck, 'build', 'report.json'))).toBe(true);
    expect(existsSync(join(deck, 'build', 'slides', 'title.static.html'))).toBe(true);
    expect(existsSync(join(deck, 'thumbnails'))).toBe(false);
    expect(existsSync(join(deck, 'deck.json'))).toBe(false);
    expect(result.stdout).toContain('Ошибок компиляции: 0');
  }, TIMEOUT);

  it('дефектный слайд → код 1, E225 с file:line:col в stderr, слайд не собран, report.ok=false', async () => {
    const base = tempRoot('prs-cli-build-defect-');
    const deck = writeDefectDeck(join(base, 'defect'));
    const result = await runCli(['build', deck]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('slides/01-defect.html:7:1');
    expect(result.stderr).toContain('E225');
    expect(result.stdout).toContain('Ошибок компиляции: 1');
    expect(existsSync(join(deck, 'build', 'slides', 'defect.static.html'))).toBe(false);
    const report = JSON.parse(readFileSync(join(deck, 'build', 'report.json'), 'utf8')) as { ok: boolean; errors: unknown[] };
    expect(report.ok).toBe(false);
    expect(report.errors).toHaveLength(1);
  }, TIMEOUT);

  it('недопустимый theme/tokens.css → код 1, одна ошибка компиляции E219 (L015 не дублируется)', async () => {
    const base = tempRoot('prs-cli-build-tokens-');
    const deck = writeBadTokensDeck(join(base, 'bad-tokens'));
    const result = await runCli(['build', deck]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('theme/tokens.css:2:3');
    expect(result.stderr).toContain('E219');
    expect(result.stdout).toContain('Ошибок компиляции: 1');
  }, TIMEOUT);
});

describe('prs lint', () => {
  it('чистая дека → код 0, таблица и «Ошибок: 0, предупреждений: N»', async () => {
    const result = await runCli(['lint', cleanDeck]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/SLIDE\s+ELEM\s+RULE\s+SEV\s+СООБЩЕНИЕ/);
    expect(result.stdout).toContain('Слайдов: 2');
    expect(result.stdout).toMatch(/Ошибок: 0, предупреждений: \d+/);
  }, TIMEOUT);

  it('чистая дека с --json → код 0, stdout — JSON-массив', async () => {
    const result = await runCli(['lint', cleanDeck, '--json']);
    expect(result.code, result.stderr).toBe(0);
    const issues = JSON.parse(result.stdout) as IssueJson[];
    expect(Array.isArray(issues)).toBe(true);
    expect(issues.filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(result.stderr).toMatch(/Ошибок: 0, предупреждений: \d+/);
  }, TIMEOUT);

  it('дефект L012 → код 1, строка таблицы содержит правило L012 и элемент bad', async () => {
    const base = tempRoot('prs-cli-lint-defect-');
    const deck = writeDefectDeck(join(base, 'defect'));
    const result = await runCli(['lint', deck]);
    expect(result.code).toBe(1);
    expect(result.stdout).toMatch(/defect\s+bad\s+L012\s+error/);
    expect(result.stdout).toContain('Ошибок: 1, предупреждений: 0');
    expect(result.stderr).toContain('E225');
    expect(result.stderr).toContain('slides/01-defect.html:7:1');
  }, TIMEOUT);

  it('дефект с --json → код 1, Issue с rule=L012, elementId=bad, severity=error', async () => {
    const base = tempRoot('prs-cli-lint-defect-json-');
    const deck = writeDefectDeck(join(base, 'defect'));
    const result = await runCli(['lint', deck, '--json']);
    expect(result.code).toBe(1);
    const issues = JSON.parse(result.stdout) as IssueJson[];
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slideId: 'defect', rule: 'L012', severity: 'error', elementId: 'bad' }),
      ]),
    );
    expect(issues.find((issue) => issue.rule === 'L012')?.metrics).toMatchObject({ code: 'E210' });
    expect(result.stderr).toContain('Ошибок: 1');
  }, TIMEOUT);

  it('--slide фильтрует issues и код выхода: чистый слайд → 0, дефектный → 1', async () => {
    const base = tempRoot('prs-cli-lint-slide-');
    const deck = writeMixedDeck(join(base, 'mixed'));

    const clean = await runCli(['lint', deck, '--slide', 'clean', '--json']);
    expect(clean.code, clean.stderr).toBe(0);
    const cleanIssues = JSON.parse(clean.stdout) as IssueJson[];
    expect(cleanIssues.every((issue) => issue.slideId === 'clean')).toBe(true);
    expect(cleanIssues.filter((issue) => issue.severity === 'error')).toEqual([]);
    expect(clean.stderr).toMatch(/Ошибок: 0, предупреждений: \d+/);

    const defect = await runCli(['lint', deck, '--slide', 'defect', '--json']);
    expect(defect.code).toBe(1);
    const defectIssues = JSON.parse(defect.stdout) as IssueJson[];
    expect(defectIssues.length).toBeGreaterThan(0);
    expect(defectIssues.every((issue) => issue.slideId === 'defect')).toBe(true);
    expect(defectIssues.some((issue) => issue.rule === 'L012' && issue.elementId === 'bad')).toBe(true);
  }, TIMEOUT);

  it('--slide с неизвестным id → код 1, E010 и список доступных id', async () => {
    const result = await runCli(['lint', cleanDeck, '--slide', 'nope']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('E010');
    expect(result.stderr).toContain('nope');
    expect(result.stderr).toContain('title');
    expect(result.stderr).toContain('summary');
  }, TIMEOUT);

  it('недопустимый theme/tokens.css → код 1, L015 и theme/tokens.css (и в --json)', async () => {
    const base = tempRoot('prs-cli-lint-tokens-');
    const deck = writeBadTokensDeck(join(base, 'bad-tokens'));

    const table = await runCli(['lint', deck]);
    expect(table.code).toBe(1);
    expect(table.stdout).toMatch(/L015\s+error/);
    expect(table.stdout).toContain('theme/tokens.css');
    expect(table.stdout).toContain('Ошибок: 1, предупреждений: 0');

    const json = await runCli(['lint', deck, '--json']);
    expect(json.code).toBe(1);
    const issues = JSON.parse(json.stdout) as IssueJson[];
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L015', slideId: 'theme/tokens.css', severity: 'error' });
  }, TIMEOUT);

  it('DOM-дефект переполнения → код 1, L001 и элемент wide', async () => {
    const base = tempRoot('prs-cli-lint-dom-');
    const deck = writeOverflowDeck(join(base, 'overflow'));

    const table = await runCli(['lint', deck]);
    expect(table.code).toBe(1);
    expect(table.stdout).toMatch(/overflow\s+wide\s+L001\s+error/);
    expect(table.stdout).toContain('Ошибок: 1, предупреждений: 0');

    const json = await runCli(['lint', deck, '--json']);
    expect(json.code).toBe(1);
    const issues = JSON.parse(json.stdout) as IssueJson[];
    expect(issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ rule: 'L001', elementId: 'wide', slideId: 'overflow' })]),
    );
  }, TIMEOUT);
});

describe('prs render', () => {
  it('по умолчанию → build/render/title-768.png, PNG 768×432', async () => {
    const result = await runCli(['render', cleanDeck, 'title']);
    expect(result.code, result.stderr).toBe(0);
    const file = join(cleanDeck, 'build', 'render', 'title-768.png');
    expect(existsSync(file)).toBe(true);
    expect(pngSize(readFileSync(file))).toEqual({ width: 768, height: 432 });
    expect(result.stdout).toContain('title-768.png');
    expect(result.stdout).toMatch(/\(768×432, \d+ байт\)/);
  }, TIMEOUT);

  it('--width 320 --out → PNG 320×180 в указанном файле (родительские каталоги создаются)', async () => {
    const base = tempRoot('prs-cli-render-out-');
    const out = join(base, 'nested', 'summary-320.png');
    const result = await runCli(['render', cleanDeck, 'summary', '--width', '320', '--out', out]);
    expect(result.code, result.stderr).toBe(0);
    expect(existsSync(out)).toBe(true);
    expect(pngSize(readFileSync(out))).toEqual({ width: 320, height: 180 });
    expect(result.stdout).toContain(out);
    expect(result.stdout).toContain('(320×180,');
  }, TIMEOUT);

  it('неизвестный слайд → код 1, E010 и доступные id; PNG не создан', async () => {
    const result = await runCli(['render', cleanDeck, 'nope']);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('E010');
    expect(result.stderr).toContain('nope');
    expect(result.stderr).toContain('title');
    expect(existsSync(join(cleanDeck, 'build', 'render', 'nope-768.png'))).toBe(false);
  }, TIMEOUT);

  it('--width вне 1…3840 или не число → код 2', async () => {
    for (const width of ['0', '3841', 'abc', '-1']) {
      const result = await runCli(['render', cleanDeck, 'title', '--width', width]);
      expect(result.code, width).toBe(2);
      expect(result.stderr, width).toContain('--width');
    }
  }, TIMEOUT);
});

describe('prs export', () => {
  it('по умолчанию: <slug>.html и <slug>.pdf, страниц = числу слайдов (2)', async () => {
    const result = await runCli(['export', cleanDeck]);
    expect(result.code, result.stderr).toBe(0);
    const dir = join(cleanDeck, 'export', 'cli-clean-deck');
    const html = join(dir, 'cli-clean-deck.html');
    const pdf = join(dir, 'cli-clean-deck.pdf');
    expect(existsSync(html)).toBe(true);
    expect(existsSync(pdf)).toBe(true);
    expect(existsSync(join(dir, 'deck.json'))).toBe(true);
    // T1.8: export передаёт manifest и рендерит/копирует миниатюры деки.
    expect(existsSync(join(dir, 'thumbnails', '01.png'))).toBe(true);
    expect(existsSync(join(dir, 'thumbnails', '02.png'))).toBe(true);
    expect(existsSync(join(dir, 'assets', 'reveal', 'reveal.js'))).toBe(true);
    expect(existsSync(join(dir, 'assets', 'theme.css'))).toBe(true);
    expect(countPdfPages(readFileSync(pdf))).toBe(2);
    expect(result.stdout).toContain('HTML:');
    expect(result.stdout).toContain('PDF:');
    expect(result.stdout).toContain('cli-clean-deck.html');
    expect(result.stdout).toContain('cli-clean-deck.pdf');
    expect(result.stdout).toContain('страниц: 2');
  }, TIMEOUT);

  it('T1.8: export передаёт manifest и миниатюры — deck.json + thumbnails/NN.png 320×180 в экспорте; build/ не создан', async () => {
    const base = tempRoot('prs-cli-export-manifest-');
    const created = await runCli(['new', 'Export Manifest Deck', '--root', base]);
    expect(created.code, created.stderr).toBe(0);
    const deck = join(base, 'export-manifest-deck');
    // Свежая дека: ни build, ни thumbnails/, ни deck.json до экспорта нет.
    expect(existsSync(join(deck, 'build'))).toBe(false);
    expect(existsSync(join(deck, 'thumbnails'))).toBe(false);

    const result = await runCli(['export', deck, '--html']);
    expect(result.code, result.stderr).toBe(0);
    const dir = join(deck, 'export', 'export-manifest-deck');
    expect(result.stdout).toContain('HTML:');
    expect(result.stdout).not.toContain('PDF:');
    expect(existsSync(join(dir, 'export-manifest-deck.html'))).toBe(true);
    // Экспорт не создаёт build/ (сборка слайдов не пишется) — только миниатюры деки.
    expect(existsSync(join(deck, 'build'))).toBe(false);

    const manifestFile = join(dir, 'deck.json');
    expect(existsSync(manifestFile)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8')) as {
      id: string;
      slides: number;
      lint: { errors: number; warnings: number };
      slides_detail: Array<{ id: string; thumb: string }>;
    };
    expect(manifest.id).toBe('export-manifest-deck');
    expect(manifest.slides).toBe(2);
    expect(manifest.lint).toEqual({ errors: 0, warnings: 0 });
    expect(manifest.slides_detail).toHaveLength(2);
    for (const [index, relative] of ['thumbnails/01.png', 'thumbnails/02.png'].entries()) {
      expect(manifest.slides_detail[index]?.thumb).toBe(relative);
      const exported = join(dir, relative);
      const inDeck = join(deck, relative);
      expect(existsSync(exported), relative).toBe(true);
      expect(pngSize(readFileSync(exported))).toEqual({ width: 320, height: 180 });
      // Копия в экспорте байт-в-байт равна миниатюре деки (её отрендерил renderThumbnails).
      expect(readFileSync(exported).equals(readFileSync(inDeck)), relative).toBe(true);
    }
  }, TIMEOUT);

  it('--html: только HTML, без PDF', async () => {
    // T1.10 B1: cleanup is target-scoped — an html-only export keeps an existing
    // `<slug>.pdf` of a previous full export. Start from a clean export folder so the
    // test still checks what `--html` itself writes.
    rmSync(join(cleanDeck, 'export'), { recursive: true, force: true });
    const result = await runCli(['export', cleanDeck, '--html']);
    expect(result.code, result.stderr).toBe(0);
    const dir = join(cleanDeck, 'export', 'cli-clean-deck');
    expect(existsSync(join(dir, 'cli-clean-deck.html'))).toBe(true);
    expect(existsSync(join(dir, 'cli-clean-deck.pdf'))).toBe(false);
    expect(existsSync(join(dir, 'deck.json'))).toBe(true);
    expect(result.stdout).toContain('HTML:');
    expect(result.stdout).not.toContain('PDF:');
  }, TIMEOUT);

  it('--pdf: только PDF, страниц = 2, без HTML', async () => {
    // T1.10 B1: a pdf-only export keeps `<slug>.html`/`assets/` of a previous export;
    // start from a clean export folder to check what `--pdf` itself writes.
    rmSync(join(cleanDeck, 'export'), { recursive: true, force: true });
    const result = await runCli(['export', cleanDeck, '--pdf']);
    expect(result.code, result.stderr).toBe(0);
    const dir = join(cleanDeck, 'export', 'cli-clean-deck');
    expect(existsSync(join(dir, 'cli-clean-deck.pdf'))).toBe(true);
    expect(existsSync(join(dir, 'cli-clean-deck.html'))).toBe(false);
    expect(countPdfPages(readFileSync(join(dir, 'cli-clean-deck.pdf')))).toBe(2);
    expect(result.stdout).toContain('страниц: 2');
    expect(result.stdout).not.toContain('HTML:');
  }, TIMEOUT);

  it('ошибки компиляции без --allow-errors → код 1, E300, «Экспорт остановлен»; каталог не создан', async () => {
    const base = tempRoot('prs-cli-export-defect-');
    const deck = writeDefectDeck(join(base, 'defect'));
    const result = await runCli(['export', deck]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('E300');
    expect(result.stderr).toContain('Экспорт остановлен');
    expect(result.stderr).toContain('скомпилированных слайдов');
    expect(existsSync(join(deck, 'export'))).toBe(false);
  }, TIMEOUT);

  it(
    'lint error (L001): без --allow-errors → отказ E300; с --allow-errors → HTML и PDF',
    async () => {
      const base = tempRoot('prs-cli-export-lint-');
      const deck = writeOverflowDeck(join(base, 'overflow'));

      const refused = await runCli(['export', deck]);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain('E300');
      expect(refused.stderr).toContain('Экспорт остановлен');
      expect(refused.stderr).toContain('L001');
      expect(existsSync(join(deck, 'export'))).toBe(false);

      const allowed = await runCli(['export', deck, '--allow-errors']);
      expect(allowed.code, allowed.stderr).toBe(0);
      const dir = join(deck, 'export', 'overflow');
      expect(existsSync(join(dir, 'overflow.html'))).toBe(true);
      expect(existsSync(join(dir, 'overflow.pdf'))).toBe(true);
      expect(countPdfPages(readFileSync(join(dir, 'overflow.pdf')))).toBe(1);
      expect(allowed.stdout).toContain('страниц: 1');
    },
    TIMEOUT,
  );

  it('L015 (theme/tokens.css) без --allow-errors → код 1, L015/E219 и «Экспорт остановлен»', async () => {
    const base = tempRoot('prs-cli-export-tokens-');
    const deck = writeBadTokensDeck(join(base, 'bad-tokens'));
    const result = await runCli(['export', deck]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Экспорт остановлен');
    expect(result.stderr).toContain('L015');
    expect(result.stderr).toContain('E219');
    expect(result.stderr).toContain('theme/tokens.css');
    expect(existsSync(join(deck, 'export'))).toBe(false);
  }, TIMEOUT);
});
