#!/usr/bin/env node
/**
 * T5.5 M3 — подготовка копии деки для живого smoke `live-shots.mjs`.
 *
 * Берёт `fixtures/decks/real/hash-tables-lru` (40 слайдов), копирует во временный
 * каталог `<decksRoot>/live-shots-hash-tables` и создаёт НАСТОЯЩИЙ git-репозиторий
 * деки с 7 коммитами на `main` (+ ветка `variant/alt`):
 *
 *   main:  deck: created → manual: 01-title → export: html,pdf → external: 02-bullets
 *          → restore: <root> deck: created → manual: thumbnails (service) → manual: 03-section
 *   variant/alt (от external): + manual: thumbnails (свой large-рендер)
 *
 * `thumbnails/NN.png` — синтетические обложки 320×180 (валидный PNG, генерируется
 * zlib'ом; у fixture-деки своих миниатюр нет), `thumbnails/large/01.png` — 1280×720
 * для compare/zoom. Это стенд для smoke живого DSH: контент слайдов настоящий,
 * обложки — цветные заглушки (в отчёте `live-shots.mjs` это отмечается).
 *
 * ВАЖНО: живой DSH показывает только деки из СВОЕГО `decksRoot` (в GUI нет выбора
 * каталога дек). Чтобы открыть подготовленную копию, DSH должен быть запущен с
 * `decksRoot`, указывающим на родителя копии; иначе `live-shots.mjs` честно
 * откатывается на текущую деку (`hash-tables-lru`) и снимает только доступные
 * состояния. Скрипт НЕ пишет в `~/Documents/decks` и не трогает деку владельца.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const LIVE_FIXTURE_DECK_ID = 'live-shots-hash-tables';
export const LIVE_FIXTURE_DIR = join(ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru');

/* ------------------------------------------------------------ tiny PNG ---- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Valid solid-colour 8-bit RGB PNG (no external deps). */
export function solidPng(width, height, rgb) {
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const at = row + 1 + x * 3;
      raw[at] = rgb[0];
      raw[at + 1] = rgb[1];
      raw[at + 2] = rgb[2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function palette(n) {
  const base = [
    [15, 17, 21],
    [65, 118, 230],
    [34, 197, 94],
    [245, 158, 11],
    [236, 19, 19],
    [97, 102, 107],
  ];
  return base[n % base.length];
}

/* ------------------------------------------------------------------ git ---- */

function git(root, args) {
  execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 'Presentation Studio', GIT_AUTHOR_EMAIL: 'prs@local', GIT_COMMITTER_NAME: 'Presentation Studio', GIT_COMMITTER_EMAIL: 'prs@local' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function commit(root, message, paths) {
  git(root, ['add', '-A', '--', ...paths]);
  git(root, ['commit', '-q', '-m', message]);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

/**
 * Prepares `<decksRoot>/live-shots-hash-tables` (removes an existing copy first).
 * @param {{decksRoot: string, deckId?: string, fixtureDir?: string}} options
 * @returns {{root: string, deckId: string, commits: Array<{sha: string, shortSha: string, subject: string}>, branches: string[]}}
 */
export function prepareLiveDeck(options) {
  const decksRoot = resolve(options.decksRoot);
  const deckId = options.deckId ?? LIVE_FIXTURE_DECK_ID;
  const fixtureDir = options.fixtureDir ?? LIVE_FIXTURE_DIR;
  if (!existsSync(fixtureDir)) throw new Error(`live fixture: нет ${fixtureDir}`);
  const root = join(decksRoot, deckId);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(decksRoot, { recursive: true });
  cpSync(fixtureDir, root, { recursive: true });
  writeFileSync(join(root, '.gitignore'), 'build/\ndeck.json\n*.tmp\n', 'utf8');
  writeFileSync(join(root, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(join(root, 'deck.yaml'), readFileSync(join(root, 'deck.yaml'), 'utf8').replace(/^id:.*$/m, `id: ${deckId}`), 'utf8');

  // Synthetic covers: thumbnails/NN.png (320×180) for every slide + a 1280×720 compare render for slide 01.
  mkdirSync(join(root, 'thumbnails'), { recursive: true });
  mkdirSync(join(root, 'thumbnails', 'large'), { recursive: true });
  const slideFiles = readdirSync(join(root, 'slides')).filter((name) => /^\d{2,3}-.+\.html$/.test(name)).sort();
  for (const file of slideFiles) {
    const nn = file.slice(0, 2);
    writeFileSync(join(root, 'thumbnails', `${nn}.png`), solidPng(320, 180, palette(Number(nn))));
  }
  writeFileSync(join(root, 'thumbnails', 'large', '01.png'), solidPng(1280, 720, [65, 118, 230]));

  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'Presentation Studio']);
  git(root, ['config', 'user.email', 'prs@local']);
  const rootSha = commit(root, 'deck: created', ['.gitignore', '.gitattributes', 'deck.yaml', 'slides', 'thumbnails']);

  // manual: 01-title — real text edit of slide 01 + its updated cover.
  const titlePath = join(root, 'slides', '01-title.html');
  const titleBefore = readFileSync(titlePath, 'utf8');
  const titleEdited = titleBefore.replace('>Хеш-таблицы: от коллизий до LRU-кэша</h1>', '>Хеш-таблицы: от коллизий до LRU-кэша — ручная правка</h1>');
  if (titleEdited === titleBefore) throw new Error('live fixture: title edit target not found in slides/01-title.html');
  writeFileSync(titlePath, titleEdited, 'utf8');
  writeFileSync(join(root, 'thumbnails', '01.png'), solidPng(320, 180, [65, 118, 230]));
  const manualSha = commit(root, 'manual: 01-title', ['slides/01-title.html', 'thumbnails/01.png']);

  // export: html,pdf — export/ only (real host filters export/ from the meaningful changes).
  mkdirSync(join(root, 'export', deckId), { recursive: true });
  writeFileSync(join(root, 'export', deckId, `${deckId}.html`), '<!doctype html><html><body><h1>hash-tables-lru export</h1></body></html>\n', 'utf8');
  writeFileSync(join(root, 'export', deckId, `${deckId}.pdf`), '%PDF-1.4\n% live-shots export stub\n', 'utf8');
  commit(root, 'export: html,pdf', ['export']);

  // external: 02-bullets — an exact-path commit without a thumbnail rebuild.
  const bulletsPath = join(root, 'slides', '02-bullets.html');
  const bulletsBefore = readFileSync(bulletsPath, 'utf8');
  writeFileSync(bulletsPath, `${bulletsBefore}\n<!-- external edit (live-shots fixture) -->\n`, 'utf8');
  commit(root, 'external: 02-bullets', ['slides/02-bullets.html']);

  // variant/alt from the external tip: its own hi-res compare render (different colour → different PNG blob).
  git(root, ['checkout', '-q', '-b', 'variant/alt']);
  writeFileSync(join(root, 'thumbnails', 'large', '01.png'), solidPng(1280, 720, [34, 197, 94]));
  const variantServiceSha = commit(root, 'manual: thumbnails', ['thumbnails/large/01.png']);
  git(root, ['checkout', '-q', 'main']);

  // restore: back to the root title content (+ cover) in a new commit on main.
  git(root, ['checkout', `${rootSha}`, '--', 'slides/01-title.html', 'thumbnails/01.png']);
  const restoreSha = commit(root, `restore: ${rootSha.slice(0, 7)} deck: created`, ['slides/01-title.html', 'thumbnails/01.png']);

  // service: thumbnails only → collapsed under «Показать служебные».
  writeFileSync(join(root, 'thumbnails', '02.png'), solidPng(320, 180, [245, 158, 11]));
  const serviceSha = commit(root, 'manual: thumbnails', ['thumbnails/02.png']);

  // manual: 03-section — another content commit on main.
  const sectionPath = join(root, 'slides', '03-section.html');
  const sectionBefore = readFileSync(sectionPath, 'utf8');
  const sectionEdited = sectionBefore.replace('</h2>', ' — правка</h2>');
  if (sectionEdited === sectionBefore) throw new Error('live fixture: section edit target not found in slides/03-section.html');
  writeFileSync(sectionPath, sectionEdited, 'utf8');
  writeFileSync(join(root, 'thumbnails', '03.png'), solidPng(320, 180, [34, 197, 94]));
  commit(root, 'manual: 03-section', ['slides/03-section.html', 'thumbnails/03.png']);

  const log = git(root, ['log', '--format=%H%x1f%h%x1f%s']).trim().split(/\r?\n/);
  const commits = log.map((line) => {
    const [sha = '', shortSha = '', subject = ''] = line.split('\x1f');
    return { sha, shortSha, subject };
  });
  void manualSha;
  void variantServiceSha;
  void restoreSha;
  void serviceSha;
  return { root, deckId, commits, branches: ['main', 'variant/alt'] };
}

// CLI: `node packages/verify/scripts/live-shots.fixture.mjs <decksRoot> [deckId]` → prints the prepared path.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const decksRoot = process.argv[2];
  if (!decksRoot) {
    console.error('usage: node packages/verify/scripts/live-shots.fixture.mjs <decksRoot> [deckId]');
    process.exit(2);
  }
  const result = prepareLiveDeck({ decksRoot, ...(process.argv[3] ? { deckId: process.argv[3] } : {}) });
  console.log(JSON.stringify({ root: result.root, deckId: result.deckId, commits: result.commits }, null, 2));
}
