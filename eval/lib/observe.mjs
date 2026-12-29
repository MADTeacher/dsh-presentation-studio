/**
 * Observation layer: runs the real CLI (`prs lint --json`, `prs build`,
 * `prs export`, optional `prs render`) in a run-dir and collects everything the
 * pure criteria need. Never throws on deck errors — a failed command becomes
 * data in the observation and (for failing commands) a truncated diagnostic.
 *
 * Only Node built-ins are used. The CLI is started as
 * `process.execPath <repoRoot>/packages/cli/src/bin.ts ...args` with
 * `cwd = repoRoot`, no shell, 240 s timeout and a 32 MiB output buffer.
 */

import { execFile } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { InternalError, REPO_ROOT, extractLockedHtml } from './tasks.mjs';

export const COMMAND_TIMEOUT_MS = 240_000;
export const MAX_BUFFER_BYTES = 32 * 1024 * 1024;
export const SCREENSHOT_WIDTH = 1280;

const PDF_PAGE_RE = /\/Type\s*\/Page(?![A-Za-z])/g;

/** POSIX-style relative path for reports. */
export function toPosix(path) {
  return String(path).split(sep).join('/');
}

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDir(path) {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function readTextOrNull(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Runs the Presentation Studio CLI as a child process (never through a shell).
 *
 * @param {string[]} args arguments after `packages/cli/src/bin.ts`
 * @param {{repoRoot?: string, timeoutMs?: number}} [options]
 * @returns {Promise<{exit: number|null, stdout: string, stderr: string, timedOut: boolean}>}
 */
export function runPrs(args, options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const timeoutMs = options.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const bin = join(repoRoot, 'packages', 'cli', 'src', 'bin.ts');
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [bin, ...args],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        env: { ...process.env, NO_COLOR: '1' },
      },
      (error, stdout, stderr) => {
        const out = String(stdout ?? '');
        const err = String(stderr ?? '');
        if (error === null) {
          resolvePromise({ exit: 0, stdout: out, stderr: err, timedOut: false });
          return;
        }
        const killed = error.killed === true;
        const code = typeof error.code === 'number' ? error.code : null;
        const message = error instanceof Error ? error.message : String(error);
        resolvePromise({
          exit: killed ? null : code,
          stdout: out,
          stderr: err !== '' ? err : message,
          timedOut: killed,
        });
      },
    );
  });
}

/** Strips volatile CLI timing lines and caps a log excerpt for the report. */
export function sanitizeLog(text, maxLength = 1500) {
  if (typeof text !== 'string') return '';
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*Время:/.test(line))
    .join('\n')
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, maxLength)}\n… (обрезано)`;
}

/**
 * Number of PDF pages by counting `/Type /Page` objects in the raw bytes
 * (independent of what `prs export` prints).
 *
 * @param {Buffer|Uint8Array} bytes
 */
export function countPdfPages(bytes) {
  const latin = Buffer.from(bytes).toString('latin1');
  return (latin.match(PDF_PAGE_RE) ?? []).length;
}

/**
 * Extracts the locked baseline element (byte-for-byte) from the ORIGINAL seed
 * deck in the repository (never from the run-dir copy). Throws `InternalError`
 * (exit 3) when the seed or its locked element is missing — that is a harness
 * integrity problem, not a task failure.
 *
 * @param {Record<string, any>} task
 * @param {{repoRoot?: string}} [options]
 */
export function loadBaseline(task, options = {}) {
  if (!isObject(task) || !isObject(task.update)) return null;
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const seedRaw = task.seed;
  if (typeof seedRaw !== 'string' || seedRaw.trim() === '') {
    throw new InternalError(`update-задача ${String(task.id)} без seed`);
  }
  const seedDir = isAbsolute(seedRaw) ? seedRaw : resolve(repoRoot, seedRaw);
  if (!isDir(seedDir)) throw new InternalError(`seed-дека не найдена: ${seedDir} (задача ${String(task.id)})`);
  const slidesDir = join(seedDir, 'slides');
  if (!isDir(slidesDir)) throw new InternalError(`seed-дека без каталога slides/: ${seedDir} (задача ${String(task.id)})`);
  let names;
  try {
    names = readdirSync(slidesDir)
      .filter((name) => name.endsWith('.html'))
      .sort();
  } catch (error) {
    throw new InternalError(`не удалось прочитать seed-деку ${seedDir}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const found = [];
  for (const name of names) {
    const text = readTextOrNull(join(slidesDir, name));
    if (text === null) continue;
    const html = extractLockedHtml(text, task.update.lockedElementId);
    if (html !== null) found.push({ file: `slides/${name}`, html });
  }
  if (found.length === 0) {
    throw new InternalError(
      `baseline закреплённого элемента «${String(task.update.lockedElementId)}» не найден в seed-деке ${seedDir} (задача ${String(task.id)})`,
    );
  }
  return {
    lockedElementId: task.update.lockedElementId,
    lockedHtml: found[0].html,
    seedDir,
    sourceFile: found[0].file,
  };
}

/** Finds the single export directory under `<deck>/export` (never hard-codes the slug). */
export function findExportDir(deckPath, manifest) {
  const root = join(deckPath, 'export');
  if (!isDir(root)) return null;
  let names;
  try {
    names = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return null;
  }
  if (names.length === 0) return null;
  const preferred = [];
  if (isObject(manifest) && typeof manifest.id === 'string' && manifest.id !== '') preferred.push(manifest.id);
  preferred.push(basename(deckPath));
  for (const name of preferred) {
    if (names.includes(name)) return join(root, name);
  }
  for (const name of names) {
    const dir = join(root, name);
    try {
      if (readdirSync(dir).some((file) => /\.(html|pdf)$/i.test(file))) return dir;
    } catch {
      // ignore unreadable directories
    }
  }
  return join(root, names[0]);
}

/**
 * Recursively discovers `build/ingest/**\/sections.json` and `outline.md`
 * (T3.3 storage contract: `<ingestId>/…` mirrors and the fallback
 * `build/ingest/outline.md` are both recognised).
 *
 * @param {string} deckPath
 */
export function observeIngest(deckPath) {
  const root = join(deckPath, 'build', 'ingest');
  const result = { buildIngestDirExists: isDir(root), sectionsFiles: [], outlineFiles: [] };
  if (!result.buildIngestDirExists) return result;
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && (entry.name === 'sections.json' || entry.name === 'outline.md')) found.push(full);
    }
  };
  walk(root);
  const entries = found
    .map((abs) => ({ abs, rel: toPosix(relative(deckPath, abs)) }))
    .sort((a, b) => a.rel.localeCompare(b.rel));
  for (const entry of entries) {
    const text = readTextOrNull(entry.abs);
    if (entry.rel.endsWith('sections.json')) {
      if (text === null) {
        result.sectionsFiles.push({ path: entry.rel, data: null, error: 'не удалось прочитать файл' });
        continue;
      }
      try {
        result.sectionsFiles.push({ path: entry.rel, data: JSON.parse(text), error: null });
      } catch (error) {
        result.sectionsFiles.push({ path: entry.rel, data: null, error: error instanceof Error ? error.message : String(error) });
      }
    } else {
      result.outlineFiles.push({ path: entry.rel, text: text ?? '' });
    }
  }
  return result;
}

/**
 * Observes one task in a run-dir: runs lint → build → export → (optional)
 * render and collects the raw facts. Returns `{observation, diagnostics}`;
 * `diagnostics` contains truncated stdout/stderr of failed commands only.
 *
 * @param {Record<string, any>} task
 * @param {{runDir: string, runEntry?: {deck?: string}|null, repoRoot?: string, screenshots?: boolean}} options
 */
export async function observeTask(task, options) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const runDirAbs = resolve(options.runDir);
  const wantScreenshots = options.screenshots === true;
  const diagnostics = [];
  const runEntry = isObject(options.runEntry) ? options.runEntry : null;
  const deckRaw = runEntry !== null && typeof runEntry.deck === 'string' && runEntry.deck.trim() !== '' ? runEntry.deck.trim() : null;
  const targets = Array.isArray(task.export) && task.export.length > 0 ? [...task.export] : ['html', 'pdf'];

  /** @type {Record<string, any>} */
  const observation = {
    taskId: task.id,
    runEntry: deckRaw !== null,
    runDeck: deckRaw,
    deckDirExists: false,
    deckYamlExists: false,
    slidesDirExists: false,
    lint: { exit: null, parseOk: false, issues: [], stdout: '', stderr: '' },
    build: { exit: null, stdout: '', stderr: '' },
    manifest: null,
    sources: [],
    staticHtml: {},
    export: {
      exit: null,
      targets,
      html: { exists: false, bytes: 0, path: null },
      pdf: { exists: false, bytes: 0, pages: null, path: null },
    },
    ingest: { buildIngestDirExists: false, sectionsFiles: [], outlineFiles: [] },
    screenshots: wantScreenshots ? { dir: `screenshots/${task.id}`, shots: [] } : null,
  };

  if (deckRaw === null) return { observation, diagnostics };
  const deckPath = resolve(runDirAbs, deckRaw);
  observation.deckDirExists = isDir(deckPath);
  observation.deckYamlExists = isFile(join(deckPath, 'deck.yaml'));
  observation.slidesDirExists = isDir(join(deckPath, 'slides'));
  if (!observation.deckDirExists) return { observation, diagnostics };

  const logFailure = (command, result, extra = {}) => {
    diagnostics.push({
      command,
      exit: result.exit,
      timedOut: result.timedOut === true,
      stdout: sanitizeLog(result.stdout),
      stderr: sanitizeLog(result.stderr),
      ...extra,
    });
  };

  // 1. lint --json (pure JSON on stdout; summary/errors on stderr).
  const lintResult = await runPrs(['lint', deckPath, '--json'], { repoRoot });
  let parseOk = false;
  let issues = [];
  try {
    const parsed = JSON.parse(lintResult.stdout);
    if (Array.isArray(parsed)) {
      parseOk = true;
      issues = parsed;
    }
  } catch {
    parseOk = false;
  }
  observation.lint = { exit: lintResult.exit, parseOk, issues, stdout: lintResult.stdout, stderr: lintResult.stderr };
  if (lintResult.exit !== 0 || !parseOk) {
    logFailure('lint', lintResult, parseOk ? {} : { note: 'stdout не разобран как JSON-массив' });
  }

  // 2. build; reads deck.json and build/slides/<slideId>.static.html.
  const buildResult = await runPrs(['build', deckPath], { repoRoot });
  observation.build = { exit: buildResult.exit, stdout: buildResult.stdout, stderr: buildResult.stderr };
  let manifest = null;
  try {
    const parsed = JSON.parse(readFileSync(join(deckPath, 'deck.json'), 'utf8'));
    if (isObject(parsed) && Array.isArray(parsed.slides_detail) && typeof parsed.slides === 'number') manifest = parsed;
  } catch {
    manifest = null;
  }
  observation.manifest = manifest;
  if (manifest !== null) {
    const staticHtml = {};
    for (const slide of manifest.slides_detail) {
      if (!isObject(slide) || typeof slide.id !== 'string') continue;
      const text = readTextOrNull(join(deckPath, 'build', 'slides', `${slide.id}.static.html`));
      if (text !== null) staticHtml[slide.id] = text;
    }
    observation.staticHtml = staticHtml;
  }
  if (buildResult.exit !== 0 || manifest === null) {
    logFailure('build', buildResult, manifest === null ? { note: 'deck.json не найден или невалиден' } : {});
  }

  // 3. export (only the targets required by the task).
  const exportArgs = ['export', deckPath, ...targets.map((target) => `--${target}`)];
  const exportResult = await runPrs(exportArgs, { repoRoot });
  const exportInfo = {
    exit: exportResult.exit,
    targets,
    html: { exists: false, bytes: 0, path: null },
    pdf: { exists: false, bytes: 0, pages: null, path: null },
  };
  const exportDir = findExportDir(deckPath, manifest);
  if (exportDir !== null) {
    let files = [];
    try {
      files = readdirSync(exportDir, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
    } catch {
      files = [];
    }
    const htmlName = files.find((name) => name.toLowerCase().endsWith('.html'));
    if (htmlName !== undefined) {
      const abs = join(exportDir, htmlName);
      const exists = isFile(abs);
      exportInfo.html = { exists, bytes: exists ? statSync(abs).size : 0, path: toPosix(relative(deckPath, abs)) };
    }
    const pdfName = files.find((name) => name.toLowerCase().endsWith('.pdf'));
    if (pdfName !== undefined) {
      const abs = join(exportDir, pdfName);
      const exists = isFile(abs);
      const bytes = exists ? statSync(abs).size : 0;
      let pages = null;
      if (exists && bytes > 0) {
        try {
          pages = countPdfPages(readFileSync(abs));
        } catch {
          pages = null;
        }
      }
      exportInfo.pdf = { exists, bytes, pages, path: toPosix(relative(deckPath, abs)) };
    }
  }
  observation.export = exportInfo;
  if (exportResult.exit !== 0) logFailure('export', exportResult);

  // Slide sources (for the update locked-baseline byte check).
  const slidesDir = join(deckPath, 'slides');
  if (isDir(slidesDir)) {
    try {
      const names = readdirSync(slidesDir)
        .filter((name) => name.endsWith('.html'))
        .sort();
      observation.sources = names.map((name) => ({ file: `slides/${name}`, text: readFileSync(join(slidesDir, name), 'utf8') }));
    } catch {
      observation.sources = [];
    }
  }

  // Ingest artefacts (T3.3): build/ingest/**/sections.json + outline.md.
  observation.ingest = observeIngest(deckPath);

  // 4. Optional screenshots: one `prs render` per slide, 1280×720.
  if (wantScreenshots) {
    const dirRel = `screenshots/${task.id}`;
    const outDirAbs = join(runDirAbs, 'screenshots', task.id);
    const shots = [];
    if (manifest !== null) {
      for (let index = 0; index < manifest.slides_detail.length; index += 1) {
        const slide = manifest.slides_detail[index];
        if (!isObject(slide) || typeof slide.id !== 'string') continue;
        const fileName = `${String(index + 1).padStart(2, '0')}-${slide.id}.png`;
        const outAbs = join(outDirAbs, fileName);
        const renderResult = await runPrs(['render', deckPath, slide.id, '--width', String(SCREENSHOT_WIDTH), '--out', outAbs], { repoRoot });
        const exists = isFile(outAbs);
        const bytes = exists ? statSync(outAbs).size : 0;
        shots.push({ slideId: slide.id, path: `${dirRel}/${fileName}`, exists, bytes });
        if (renderResult.exit !== 0 || !exists || bytes <= 0) {
          logFailure('render', renderResult, { slideId: slide.id });
        }
      }
    }
    observation.screenshots = { dir: dirRel, shots };
  }

  return { observation, diagnostics };
}
