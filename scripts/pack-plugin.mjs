/**
 * `pnpm run pack:plugin` (T7.1): fresh build of both plugin halves → `pnpm pack`
 * into `build/pack/` → verification of the tarball.
 *
 *   1. runs `packages/plugin-dsh/scripts/build-client.mjs` and `build-host.mjs`
 *      (idempotent; identical bytes are not rewritten) so the tarball never
 *      ships stale artifacts;
 *   2. runs `pnpm pack --pack-destination <repo>/build/pack` in the plugin
 *      package, producing `build/pack/madteacher-dsh-presentation-studio-0.1.0.tgz`;
 *   3. reads the `.tgz` with a dependency-free tar reader (gunzip + ustar/PAX
 *      headers) and checks:
 *        - the tarball has exactly the files allowed by `package.json.files`
 *          (sources under `src`, `scripts`, `docs`, `locale/*.json`, the built
 *          `dist/client.js` + `dist/host/**`, package docs/manifest/entry);
 *        - no `dist/editor.bundle.js`, no build stamps/locks/`*.tmp`, no
 *          `node_modules`, no `generated/` (skills build output is not a runtime
 *          asset: the generated TS file is already inside `src/host/tools`);
 *        - the packaged `package.json` has version 0.1.0, exactly the 12
 *          runtime dependencies (all exact pins, no `@prs/*`/`workspace:`), and
 *          keeps `@prs/core`/`@prs/runtime` only in `devDependencies`;
 *   4. prints the path, byte size, file count and SHA-256 of the tarball.
 *
 * `build/pack` is gitignored; `pnpm run clean` deliberately keeps it (T7.2/T7.3
 * install from this exact file). The temp/consumer isolation test lives in
 * `packages/verify/src/plugin/host-bundle.test.ts`; this script is the
 * reproducible release command.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const pluginRoot = join(repoRoot, 'packages', 'plugin-dsh');
const packDir = join(repoRoot, 'build', 'pack');

function die(message) {
  console.error('pack:plugin: ' + message);
  process.exitCode = 1;
}

/** Node executable + script for the two builders (both are plain `.mjs`). */
function runNodeScript(scriptPath) {
  const result = spawnSync(process.execPath, [scriptPath], { cwd: repoRoot, stdio: 'inherit' });
  if (result.error) throw new Error('cannot run ' + relative(repoRoot, scriptPath) + ': ' + result.error.message);
  if (result.status !== 0) {
    throw new Error(relative(repoRoot, scriptPath) + ' exited with code ' + String(result.status));
  }
}

/**
 * Resolves a pnpm invocation without passing `args` to a shell (`spawnSync(...,
 * {shell:true, args})` triggers DEP0190 and breaks on paths with spaces):
 *  1. `npm_execpath` when the parent script was started by pnpm;
 *  2. a `pnpm.exe` / `node_modules/pnpm/pnpm.exe` found on PATH (Windows) or `pnpm` (POSIX);
 *  3. last resort on Windows: `cmd.exe /d /s /c` with explicitly quoted arguments
 *     passed verbatim (Node must not add a second layer of quoting).
 */
function pnpmInvocation(args) {
  const execPath = process.env.npm_execpath;
  if (typeof execPath === 'string' && /pnpm/i.test(basename(execPath)) && existsSync(execPath)) {
    if (/\.(?:c?js|mjs)$/i.test(execPath)) {
      return { command: process.execPath, args: [execPath, ...args] };
    }
    return { command: execPath, args };
  }
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter((dir) => dir !== '');
  for (const dir of pathDirs) {
    const candidates =
      process.platform === 'win32'
        ? [join(dir, 'pnpm.exe'), join(dir, 'node_modules', 'pnpm', 'pnpm.exe')]
        : [join(dir, 'pnpm')];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return { command: candidate, args };
    }
  }
  if (process.platform === 'win32') {
    const quote = (value) => (/[\s"&|<>^]/.test(value) ? '"' + value.replace(/"/g, '\\"') + '"' : value);
    const line = ['pnpm', ...args.map(quote)].join(' ');
    return { command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/s', '/c', '"' + line + '"'], verbatim: true };
  }
  return { command: 'pnpm', args };
}

/** Runs pnpm and captures stdout/stderr. */
function runPnpm(args, cwd) {
  const invocation = pnpmInvocation(args);
  return spawnSync(invocation.command, invocation.args, {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    ...(invocation.verbatim === true ? { windowsVerbatimArguments: true } : {}),
  });
}

/* -------------------------------------------------------------------------- */
/* Minimal tar reader (gunzip + ustar/PAX headers) — no external dependency    */
/* -------------------------------------------------------------------------- */

function cString(buffer) {
  const end = buffer.indexOf(0);
  return buffer.subarray(0, end === -1 ? buffer.length : end).toString('utf8');
}

function parsePaxRecords(text) {
  const records = {};
  let index = 0;
  while (index < text.length) {
    const space = text.indexOf(' ', index);
    if (space === -1) break;
    const length = Number.parseInt(text.slice(index, space), 10);
    if (!Number.isFinite(length) || length <= 0 || space + length > text.length + 2) break;
    const record = text.slice(space + 1, index + length - 1);
    const equals = record.indexOf('=');
    if (equals !== -1) records[record.slice(0, equals)] = record.slice(equals + 1);
    index += length;
  }
  return records;
}

/** Regular-file entries of a `.tgz`: `{ path: 'package/...', data: Buffer }`. */
function readTarball(tgzPath) {
  const tar = gunzipSync(readFileSync(tgzPath));
  const entries = [];
  let offset = 0;
  let pendingPath;
  let pendingLongName;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const rawName = cString(header.subarray(0, 100));
    const prefix = cString(header.subarray(345, 500));
    let name = prefix === '' ? rawName : prefix + '/' + rawName;
    const sizeText = cString(header.subarray(124, 136)).trim();
    const size = sizeText === '' ? 0 : Number.parseInt(sizeText, 8);
    if (!Number.isFinite(size) || size < 0) throw new Error('malformed tar header size for ' + name);
    const type = String.fromCharCode(header[156]);
    const dataStart = offset + 512;
    const data = tar.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === 'x') {
      const records = parsePaxRecords(data.toString('utf8'));
      if (typeof records.path === 'string') pendingPath = records.path;
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      pendingLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (pendingPath !== undefined) {
      name = pendingPath;
      pendingPath = undefined;
    }
    if (pendingLongName !== undefined) {
      name = pendingLongName;
      pendingLongName = undefined;
    }
    if (type === '0' || type === '\0') entries.push({ path: name.replace(/^\.\//, ''), data: Buffer.from(data) });
    // Directories (type '5') and other metadata entries are ignored.
  }
  return entries;
}

/* -------------------------------------------------------------------------- */
/* Expected tarball composition                                                */
/* -------------------------------------------------------------------------- */

function walkFiles(dir, base = dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, base));
    else out.push(relative(base, full).replace(/\\/g, '/'));
  }
  return out.sort();
}

/**
 * Every file the package manifest promises: the explicit root files, `src`
 * (dev/test subpath exports), `scripts`, `docs`, `locale/*.json`, `dist/host`
 * and `dist/client.js`. `generated/` (guides/prompt build copies) is NOT part
 * of `files`: the generated TS/prompt sources are already committed under
 * `src/` and `*.json` under `locale/` is not read from `generated/`.
 */
function expectedFiles() {
  const files = new Set([
    'package.json',
    'index.js',
    'index.d.ts',
    'cordis.patch.yml',
    'icon.svg',
    'README.md',
    'LICENSE',
    'THIRD-PARTY-NOTICES.md',
    'dist/client.js',
  ]);
  for (const dir of ['src', 'scripts', 'docs']) {
    const root = join(pluginRoot, dir);
    if (!existsSync(root)) throw new Error('missing package directory: ' + dir);
    for (const rel of walkFiles(root)) files.add(dir + '/' + rel);
  }
  const localeRoot = join(pluginRoot, 'locale');
  if (!existsSync(localeRoot)) throw new Error('missing package directory: locale');
  for (const name of readdirSync(localeRoot).filter((item) => item.endsWith('.json')).sort()) {
    files.add('locale/' + name);
  }
  const hostRoot = join(pluginRoot, 'dist', 'host');
  if (!existsSync(hostRoot)) throw new Error('missing dist/host: run build-host.mjs first');
  for (const rel of walkFiles(hostRoot)) files.add('dist/host/' + rel);
  return files;
}

function checkTarball(tgzPath) {
  const entries = readTarball(tgzPath);
  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const problems = [];

  if (!byPath.has('package/package.json')) problems.push('package/package.json is missing');
  else {
    const manifest = JSON.parse(byPath.get('package/package.json').data.toString('utf8'));
    if (manifest.name !== '@madteacher/dsh-presentation-studio') problems.push('packaged name is ' + JSON.stringify(manifest.name));
    if (manifest.version !== '0.1.0') problems.push('packaged version is ' + JSON.stringify(manifest.version));
    if (manifest.private !== true) problems.push('packaged manifest must stay private: true');
    if (manifest.license !== 'MIT') problems.push('packaged license is ' + JSON.stringify(manifest.license));
    const deps = manifest.dependencies ?? {};
    const depNames = Object.keys(deps).sort();
    if (depNames.length !== 12) problems.push('packaged dependencies: expected 12, got ' + depNames.length);
    for (const [name, version] of Object.entries(deps)) {
      if (name.startsWith('@prs/') || name.startsWith('@deepseek-ai/') || String(version).includes('workspace:')) {
        problems.push('packaged dependencies contain a workspace/DSH entry: ' + name + '@' + String(version));
      }
      if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
        problems.push('packaged dependency ' + name + ' is not pinned exactly: ' + JSON.stringify(version));
      }
    }
    // pnpm pack rewrites `workspace:*` to the actual workspace version in EVERY
    // dependency section, including devDependencies (verified with pnpm
    // 12.31.0: source manifest keeps workspace:*, the tarball manifest carries
    // 0.1.0). devDependencies of a dependency are never installed by `pnpm add
    // <tgz>`, so this is harmless; what matters is that `dependencies` has no
    // @prs/* entry and no workspace: specifier survives anywhere.
    const dev = manifest.devDependencies ?? {};
    for (const required of ['@prs/core', '@prs/runtime']) {
      if (dev[required] !== '0.1.0') problems.push('packaged devDependencies ' + required + ' must be the rewritten workspace version 0.1.0, got ' + JSON.stringify(dev[required]));
      if (required in deps) problems.push('packaged dependencies must not contain ' + required);
    }
    if (JSON.stringify(manifest).includes('workspace:')) problems.push('packaged manifest still contains a workspace: specifier');
    if (manifest.dsh?.manifestVersion !== 1) problems.push('packaged dsh.manifestVersion is not 1');
    for (const subpath of ['.', './client', './icon', './locale/*.json']) {
      if (!(subpath in (manifest.exports ?? {}))) problems.push('packaged exports missing ' + subpath);
    }
  }

  const expected = expectedFiles();
  const actual = new Set(entries.map((entry) => entry.path.replace(/^package\//, '')));
  for (const file of [...expected].sort()) {
    if (!actual.has(file)) problems.push('missing from tarball: ' + file);
  }
  for (const file of [...actual].sort()) {
    if (!expected.has(file)) problems.push('unexpected file in tarball: ' + file);
  }
  for (const path of entries.map((entry) => entry.path)) {
    if (/(^|\/)node_modules(\/|$)/.test(path)) problems.push('tarball contains node_modules: ' + path);
    if (path.endsWith('.tmp')) problems.push('tarball contains a temp file: ' + path);
  }
  for (const forbidden of ['package/dist/editor.bundle.js', 'package/dist/.build-client.stamp.json', 'package/dist/.build-client.lock', 'package/dist/.build-host.lock']) {
    if (byPath.has(forbidden)) problems.push('tarball contains a dev artifact: ' + forbidden);
  }
  if (entries.length === 0) problems.push('tarball has no regular files');

  if (problems.length > 0) {
    throw new Error('tarball verification failed:\n  - ' + problems.join('\n  - '));
  }
  return { entries, files: [...actual].sort() };
}

/* -------------------------------------------------------------------------- */
/* Main                                                                        */
/* -------------------------------------------------------------------------- */

async function main() {
  const manifest = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
  const tgzName = manifest.name.replace(/^@/, '').replace(/\//g, '-') + '-' + manifest.version + '.tgz';
  const tgzPath = join(packDir, tgzName);

  runNodeScript(join(pluginRoot, 'scripts', 'build-client.mjs'));
  runNodeScript(join(pluginRoot, 'scripts', 'build-host.mjs'));

  mkdirSync(packDir, { recursive: true });
  rmSync(tgzPath, { force: true });
  const packed = runPnpm(['pack', '--pack-destination', packDir], pluginRoot);
  if (packed.status !== 0) {
    throw new Error('pnpm pack failed (exit ' + String(packed.status) + '):\n' + (packed.stderr || packed.stdout || '').trim());
  }
  if (!existsSync(tgzPath)) {
    throw new Error('pnpm pack did not produce ' + tgzPath + '\n' + (packed.stdout || '') + (packed.stderr || ''));
  }

  const { entries } = checkTarball(tgzPath);
  const bytes = readFileSync(tgzPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const size = statSync(tgzPath).size;
  console.log(
    'pack:plugin: ' + relative(repoRoot, tgzPath).replace(/\\/g, '/') + ' ' + size + ' байт, files: ' + entries.length + ', sha256: ' + sha256,
  );
  console.log('pack:plugin: tarball verified (' + entries.length + ' files; no editor.bundle/stamps/tmp/node_modules)');
}

try {
  await main();
} catch (error) {
  die(error && error.message ? error.message : String(error));
}
