/**
 * Generates `packages/plugin-dsh/THIRD-PARTY-NOTICES.md` (T7.1, Q8).
 *
 * Deterministic, offline, no network: all facts come from the installed
 * dependency tree, `pnpm-lock.yaml` and the packages' own LICENSE files.
 *
 *   node packages/plugin-dsh/scripts/third-party-notices.mjs           # write the file
 *   node packages/plugin-dsh/scripts/third-party-notices.mjs --check   # verify it is current
 *
 * Content:
 *   1. the 12 direct runtime dependencies (version, license, role) — they are
 *      NOT embedded into the host bundle; they are installed from the registry
 *      next to the package and ship their own LICENSE files in `node_modules`;
 *   2. the transitive production closure of those 12 packages, computed from
 *      `pnpm-lock.yaml` (importer `packages/plugin-dsh`, `dependencies` only),
 *      with the license reported by `pnpm -r licenses list --json`; every
 *      closure package must be covered either by a license file in its
 *      installed package directory (LICENSE/LICENCE/COPYING/...) or, when the
 *      npm tarball ships none, by an explicit embedded text in
 *      `scripts/embedded-licenses.mjs` that is reproduced verbatim in
 *      section 2.1 (T7.2 F1: currently only `saxes@5.0.1`, ISC);
 *   3. the packages embedded into `dist/client.js` — the 9 direct CodeMirror /
 *      @lezer devDependencies plus every transitive package esbuild actually
 *      bundled into the editor IIFE (from the esbuild metafile), each with the
 *      full text of its own LICENSE (all MIT, copyright lines included);
 *   4. notes: `dist/host/index.js` contains only the project's own code;
 *      third-party runtime packages stay external npm dependencies; OFL-1.1
 *      font files are distributed with the deck export from their packages.
 */
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { parseAllDocuments } from 'yaml';
import { EMBEDDED_LICENSE_TEXTS } from './embedded-licenses.mjs';

const PACKAGE_NAME = '@madteacher/dsh-presentation-studio';
const scriptDir = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(scriptDir, '..');
const repoRoot = resolve(pluginRoot, '..', '..');
const outputPath = join(pluginRoot, 'THIRD-PARTY-NOTICES.md');
const write = !process.argv.includes('--check');

/** Role of each direct runtime dependency in the bundle/runtime (from the T7.1 dependency table). */
const RUNTIME_ROLES = {
  'reveal.js': 'Presentation runtime: 4 `dist/` files copied into every HTML/PDF export via `require.resolve`.',
  katex: 'Formulas (compile-time) + `dist/katex.min.css` and fonts for export/render.',
  shiki: 'Code highlighting (compile-time, dynamically imported).',
  parse5: 'HTML parser with source positions.',
  yaml: '`deck.yaml`, front matter, layout catalog.',
  mermaid: 'Diagrams: `dist/mermaid.min.js` executed in Chromium; version read from `package.json`.',
  'word-extractor': 'Ingest of `.docx` sources.',
  unpdf: 'Ingest of `.pdf` sources (bundles PDF.js, Apache-2.0; no dependencies of its own).',
  '@mozilla/readability': 'URL ingest: `Readability.js` is read from disk and executed in the page.',
  playwright: 'Headless Chromium: lint/measurements, PNG/PDF, Mermaid, Readability, URL ingest; the browser binary is installed separately by `scripts/setup-browser.mjs`.',
  '@fontsource-variable/inter': 'Inter variable woff2 (Latin/Cyrillic) for rendering/export.',
  '@fontsource/jetbrains-mono': 'JetBrains Mono woff2 for rendering/export.',
};

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizeText(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\s+$/, '');
}

function readJson(file) {
  return JSON.parse(stripBom(readFileSync(file, 'utf8')));
}

/** File names that count as a shipped license text (LICENSE, LICENCE, COPYING, COPYRIGHT with an optional suffix). */
const LICENSE_FILE_RE = /^(?:licen[cs]e|copying|copyright)(?:[._-].*)?$/i;

/** License files shipped at the top level of an installed package directory, sorted. */
function licenseFilesIn(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && LICENSE_FILE_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

/**
 * License map `name@version → { license, dirs }` from the same command the
 * license gate uses (`pnpm -r licenses list --json`). `dirs` are the installed
 * package directories pnpm reports in `paths`; they are used to look for a
 * license file shipped by the package.
 */
function readLicenses() {
  let raw;
  try {
    raw = execSync('pnpm -r licenses list --json', {
      cwd: repoRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (error) {
    throw new Error('pnpm -r licenses list --json failed: ' + (error && error.message ? error.message : String(error)));
  }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('pnpm -r licenses list --json printed no JSON');
  const groups = JSON.parse(raw.slice(start, end + 1));
  const map = new Map();
  for (const [groupLicense, entries] of Object.entries(groups)) {
    for (const entry of entries) {
      const license = typeof entry.license === 'string' && entry.license.trim() !== '' ? entry.license : groupLicense;
      for (const version of entry.versions ?? []) {
        const id = entry.name + '@' + version;
        const current = map.get(id) ?? { license, dirs: [] };
        if (current.license === 'UNKNOWN' && license !== 'UNKNOWN') current.license = license;
        for (const path of entry.paths ?? []) {
          if (!current.dirs.includes(path)) current.dirs.push(path);
        }
        map.set(id, current);
      }
    }
  }
  return map;
}

/**
 * Production dependency closure of `packages/plugin-dsh` from `pnpm-lock.yaml`:
 * starts at the 12 declared runtime `dependencies` and follows every snapshot's
 * `dependencies` (not dev/optional). `pnpm-lock.yaml` is written as two YAML
 * documents by pnpm 12; the merged view is used.
 */
function productionClosure(manifest) {
  const docs = parseAllDocuments(readFileSync(join(repoRoot, 'pnpm-lock.yaml'), 'utf8')).map((doc) => doc.toJS());
  const lock = Object.assign({}, ...docs);
  const snapshots = lock.snapshots ?? {};
  const importer = lock.importers?.['packages/plugin-dsh'];
  if (importer === undefined) throw new Error('pnpm-lock.yaml has no importer packages/plugin-dsh');
  const declared = importer.dependencies ?? {};
  const expected = Object.keys(manifest.dependencies ?? {});
  if (JSON.stringify(Object.keys(declared).sort()) !== JSON.stringify(expected.sort())) {
    throw new Error('pnpm-lock.yaml importer dependencies do not match package.json; run pnpm install first');
  }
  const resolveKey = (name, version) => {
    const plain = name + '@' + version;
    if (snapshots[plain] !== undefined) return plain;
    const candidates = Object.keys(snapshots)
      .filter((key) => key.startsWith(plain + '('))
      .sort();
    return candidates[0] ?? plain;
  };
  const closure = new Map();
  const queue = expected.map((name) => resolveKey(name, declared[name].version));
  while (queue.length > 0) {
    const key = queue.shift();
    if (closure.has(key)) continue;
    const snapshot = snapshots[key];
    if (snapshot === undefined) throw new Error('pnpm-lock.yaml has no snapshot for runtime package ' + key);
    closure.set(key, snapshot);
    for (const [name, version] of Object.entries(snapshot.dependencies ?? {})) queue.push(resolveKey(name, String(version)));
  }
  return [...closure.keys()]
    .map((key) => {
      const plain = key.replace(/\(.*$/, '');
      const at = plain.lastIndexOf('@');
      return { name: plain.slice(0, at), version: plain.slice(at + 1) };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
}

/**
 * How the full license text of every production-closure package is provided:
 *  - `{ kind: 'file', ... }` — the installed package ships a license file
 *    (LICENSE/LICENCE/COPYING/COPYRIGHT); that file is the canonical full text
 *    in `node_modules`;
 *  - `{ kind: 'embedded', ..., entry }` — the npm tarball ships no license
 *    file; the complete text must be in `EMBEDDED_LICENSE_TEXTS`
 *    (`scripts/embedded-licenses.mjs`) for this exact `name@version`.
 * Fails loudly when a closure package has neither, when the installed package
 * directory cannot be located, or when an embedded entry disagrees with the
 * license reported by pnpm.
 */
function resolveClosureLicenses(closure, licenses) {
  const coverage = [];
  for (const item of closure) {
    const id = item.name + '@' + item.version;
    const info = licenses.get(id);
    if (info === undefined) throw new Error('pnpm -r licenses list --json has no license entry for closure package ' + id);
    const dirs = info.dirs.filter((dir) => existsSync(dir));
    if (dirs.length === 0) throw new Error('cannot locate the installed package directory for closure package ' + id + '; run pnpm install first');
    const files = [];
    for (const dir of dirs) for (const file of licenseFilesIn(dir)) files.push(dir + '/' + file);
    if (files.length > 0) {
      coverage.push({ kind: 'file', ...item, id, license: info.license, files });
      continue;
    }
    const entry = EMBEDDED_LICENSE_TEXTS[id];
    if (entry === undefined) {
      throw new Error(
        'closure package ' + id + ' ships no license file in ' + dirs.join(', ') + ' and has no embedded license text; add its complete license text to scripts/embedded-licenses.mjs',
      );
    }
    if (entry.license !== info.license) {
      throw new Error('embedded license for ' + id + ' is ' + entry.license + ' but pnpm reports ' + info.license);
    }
    if (typeof entry.text !== 'string' || entry.text.trim() === '') throw new Error('embedded license for ' + id + ' has no text');
    coverage.push({ kind: 'embedded', ...item, id, license: info.license, entry });
  }
  return coverage;
}

/**
 * Packages esbuild actually embeds into the editor IIFE (the only part of the
 * client build that bundles npm code; React/ReactDOM stay loader externals and
 * are not bundled). Returns name, version, license and the full LICENSE text.
 */
async function bundledClientPackages() {
  const result = await build({
    absWorkingDir: pluginRoot,
    entryPoints: ['src/client/editor/index.js'],
    bundle: true,
    format: 'iife',
    globalName: '__prsEditorRuntime',
    minify: true,
    target: ['es2022'],
    platform: 'browser',
    legalComments: 'none',
    sourcemap: false,
    write: false,
    logLevel: 'silent',
    metafile: true,
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const dirs = new Set();
  for (const input of Object.keys(result.metafile.inputs)) {
    const match = /^(.*?node_modules\/(?:@[^/]+\/)?(?!\.)[^/]+)\//.exec(input);
    if (match !== null) dirs.add(match[1]);
  }
  const packages = [];
  for (const relativeDir of [...dirs].sort()) {
    const dir = join(pluginRoot, relativeDir);
    const pkg = readJson(join(dir, 'package.json'));
    const licenseFiles = readdirSync(dir)
      .filter((name) => /^licen[cs]e/i.test(name))
      .sort();
    if (licenseFiles.length === 0) throw new Error('no LICENSE file in bundled client package ' + pkg.name);
    const licenseText = normalizeText(readFileSync(join(dir, licenseFiles[0]), 'utf8'));
    packages.push({ name: String(pkg.name), version: String(pkg.version), license: String(pkg.license ?? 'UNKNOWN'), licenseText });
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en'));
}

function tableRow(cells) {
  return '| ' + cells.join(' | ') + ' |';
}

function render(manifest, closure, licenses, clientPackages, coverage) {
  const direct = Object.entries(manifest.dependencies ?? {})
    .map(([name, version]) => ({ name, version, license: licenses.get(name + '@' + version)?.license ?? 'UNKNOWN' }))
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  for (const entry of direct) {
    if (!(entry.name in RUNTIME_ROLES)) throw new Error('no role description for runtime dependency ' + entry.name);
    if (entry.license === 'UNKNOWN') {
      // Some packages do not report a license via `pnpm licenses`; read their installed package.json.
      const resolved = join(pluginRoot, 'node_modules', entry.name, 'package.json');
      if (existsSync(resolved)) entry.license = String(readJson(resolved).license ?? 'UNKNOWN');
    }
    if (entry.license === 'UNKNOWN') throw new Error('no license found for runtime dependency ' + entry.name);
  }
  const allLicenses = new Map();
  for (const item of closure) allLicenses.set(item.name + '@' + item.version, licenses.get(item.name + '@' + item.version)?.license ?? 'UNKNOWN');
  const embedded = coverage.filter((item) => item.kind === 'embedded');
  const shipped = coverage.length - embedded.length;
  const directIds = new Set(direct.map((entry) => entry.name + '@' + entry.version));
  const directMissing = coverage.filter((item) => directIds.has(item.id) && item.kind === 'embedded');
  const embeddedList = embedded.map((item) => '`' + item.id + '`');
  const embeddedSubject = embedded.length === 1 ? 'The published npm tarball of this closure package contains' : 'The published npm tarballs of these closure packages contain';
  const embeddedIts = embedded.length === 1 ? 'its complete license text is' : 'their complete license texts are';

  const lines = [];
  lines.push('# Third-party notices — ' + PACKAGE_NAME + ' ' + manifest.version);
  lines.push('');
  lines.push(
    'This package is licensed under the MIT License (see `LICENSE`). It installs and embeds third-party open-source software; the notices below are generated from the installed dependency tree, `pnpm-lock.yaml` and the packages\' own `LICENSE` files by `scripts/third-party-notices.mjs` (offline; do not edit by hand).',
  );
  lines.push('');
  lines.push('Summary:');
  lines.push('');
  lines.push('- **' + direct.length + ' direct runtime dependencies** (installed from the registry with the package; not embedded into the host bundle);');
  lines.push('- **' + closure.length + ' packages in the production dependency closure** (the ' + direct.length + ' direct ones and their transitive runtime dependencies);');
  if (embedded.length > 0) {
    lines.push(
      '- **' + embedded.length + ' closure package' + (embedded.length === 1 ? '' : 's') + ' ship' + (embedded.length === 1 ? 's' : '') + ' no license file** (' + embeddedList.join(', ') + '): ' + embeddedIts + ' reproduced verbatim in section 2.1.',
    );
  }
  lines.push('- **' + clientPackages.length + ' packages embedded into `dist/client.js`** (the code editor runtime; full license texts in section 3).');
  lines.push('');
  lines.push('## 1. Direct runtime dependencies');
  lines.push('');
  lines.push(
    'These ' + direct.length + ' packages are declared in `package.json.dependencies` with exact versions and are installed into `node_modules` by pnpm together with the package. They are **not** bundled into `dist/client.js` or `dist/host/index.js`; ' +
      (directMissing.length === 0
        ? 'all ' + direct.length + ' ship their own `LICENSE` file in their installed package directory (paths relative to the profile\'s `node_modules`, e.g. `node_modules/playwright/LICENSE`).'
        : (direct.length - directMissing.length) + ' of them ship their own `LICENSE` file in their installed package directory; ' + directMissing.map((item) => '`' + item.id + '` ships none — its complete license text is embedded in section 2.1').join('; ') + '.') +
      ' Section 2 lists every package of the closure and where its full license text is.',
  );
  lines.push('');
  lines.push(tableRow(['Package', 'Version', 'License', 'Role in the bundle/runtime']));
  lines.push(tableRow(['---', '---', '---', '---']));
  for (const entry of direct) lines.push(tableRow([entry.name, entry.version, entry.license, RUNTIME_ROLES[entry.name]]));
  lines.push('');
  lines.push('## 2. Transitive production dependency closure');
  lines.push('');
  lines.push(
    'Closure of the ' + direct.length + ' direct runtime dependencies following `dependencies` in `pnpm-lock.yaml` (importer `packages/plugin-dsh`; `devDependencies`, optional and peer edges are not followed). Total: **' + closure.length + ' packages** (' + direct.length + ' direct + ' + (closure.length - direct.length) + ' transitive). License identifiers are as reported by `pnpm -r licenses list --json`. **' + shipped + ' of the ' + closure.length + ' packages ship a license file** (`LICENSE`, `LICENCE`, `COPYING` or similar) in their installed package directory under `node_modules`' +
      (embedded.length === 0
        ? '; the full license text of every closure package is that shipped file.'
        : ' — for those packages the full license text is the license file they ship. The remaining ' + (embedded.length === 1 ? 'closure package' : embedded.length + ' closure packages') + ' (' + embeddedList.join(', ') + ') ' + (embedded.length === 1 ? 'ships' : 'ship') + ' no license file; ' + embeddedIts + ' reproduced verbatim in section 2.1 below.'),
  );
  lines.push('');
  lines.push(tableRow(['Package', 'Version', 'License']));
  lines.push(tableRow(['---', '---', '---']));
  for (const item of closure) lines.push(tableRow([item.name, item.version, allLicenses.get(item.name + '@' + item.version)]));
  lines.push('');
  if (embedded.length > 0) {
    lines.push('### 2.1. Closure packages that ship no license file');
    lines.push('');
    lines.push(
      embeddedSubject + ' no license file, so ' + embeddedIts + ' reproduced verbatim below. The same text' + (embedded.length === 1 ? ' is' : 's are') + ' kept in `scripts/embedded-licenses.mjs`: `third-party-notices.mjs` and `host-bundle.test.ts` fail if a closure package has neither an installed license file nor an entry there.',
    );
    embedded.forEach((item, index) => {
      const entry = item.entry;
      lines.push('');
      lines.push('#### 2.1.' + (index + 1) + '. ' + item.id + ' — ' + item.license);
      lines.push('');
      lines.push('- Package: `' + item.id + '` (transitive runtime dependency; its npm tarball ships no license file).');
      lines.push('- Author / copyright: ' + entry.copyright + '. Author in `package.json`: ' + entry.author + '.');
      lines.push('- License: ' + item.license + ' (`package.json` `license`; `pnpm -r licenses list --json`).');
      lines.push('- Source of the text: ' + entry.source + ' (upstream `LICENSE`, reproduced verbatim). ' + entry.note);
      lines.push('');
      lines.push('```text');
      lines.push(entry.text);
      lines.push('```');
    });
    lines.push('');
  }
  lines.push('## 3. Packages embedded into `dist/client.js`');
  lines.push('');
  lines.push(
    'The browser half `dist/client.js` is self-contained: the code editor runtime (a lazy IIFE built by `scripts/build-client.mjs` from `src/client/editor/index.js`) embeds the following ' + clientPackages.length + ' MIT-licensed packages. The rest of the client is the project\'s own code; `react` and `react-dom` come from the DSH client module table and are not bundled. Each package\'s full license text, including its copyright line(s), follows.',
  );
  lines.push('');
  clientPackages.forEach((pkg, index) => {
    lines.push('### 3.' + (index + 1) + '. ' + pkg.name + '@' + pkg.version + ' — ' + pkg.license);
    lines.push('');
    lines.push('```text');
    lines.push(pkg.licenseText);
    lines.push('```');
    lines.push('');
  });
  lines.push('## 4. Host bundle `dist/host/index.js`');
  lines.push('');
  lines.push(
    'The host bundle contains **only the project\'s own code** (`@madteacher/dsh-presentation-studio`, `@prs/core`, `@prs/runtime`). Third-party runtime packages are not embedded: they stay external npm dependencies imported at runtime and are installed from the registry with their own `LICENSE` files (sections 1–2' +
      (embedded.length === 0 ? '' : '; for closure packages that ship none — ' + embeddedList.join(', ') + ' — the complete text is reproduced in section 2.1') +
      '). `@prs/core` and `@prs/runtime` are internal workspace packages of the same project, not third-party components.',
  );
  lines.push('');
  lines.push('## 5. Fonts and runtime assets distributed with exports');
  lines.push('');
  lines.push(
    '- **Inter** (`@fontsource-variable/inter`, OFL-1.1) and **JetBrains Mono** (`@fontsource/jetbrains-mono`, OFL-1.1): woff2 files are copied into rendered pages and HTML/PDF exports; license texts ship in the npm packages (`node_modules/@fontsource-variable/inter/LICENSE`, `node_modules/@fontsource/jetbrains-mono/LICENSE`).',
  );
  lines.push(
    '- **KaTeX fonts** (`katex`, MIT): woff2 files from `katex/dist/fonts` are copied into exports; license in `node_modules/katex/LICENSE`.',
  );
  lines.push(
    '- **reveal.js** (`reveal.js`, MIT): four `dist/` files are copied into exports; license in `node_modules/reveal.js/LICENSE`.',
  );
  lines.push(
    '- **Mermaid** (`mermaid`, MIT): `dist/mermaid.min.js` is executed in Chromium at render time to produce SVG for diagram slides; license in `node_modules/mermaid/LICENSE`.',
  );
  lines.push('');
  lines.push('## 6. License of Presentation Studio itself');
  lines.push('');
  lines.push(
    'The plugin, `@prs/core`, `@prs/runtime` and the rest of the project\'s code are licensed under the MIT License; see `LICENSE` in this package. Third-party components remain under their own licenses listed above.',
  );
  lines.push('');
  return lines.join('\n');
}

try {
  const manifest = readJson(join(pluginRoot, 'package.json'));
  if (manifest.version !== '0.1.0') throw new Error('unexpected package version ' + String(manifest.version));
  const licenses = readLicenses();
  const closure = productionClosure(manifest);
  const coverage = resolveClosureLicenses(closure, licenses);
  const embeddedCount = coverage.filter((item) => item.kind === 'embedded').length;
  const clientPackages = await bundledClientPackages();
  const text = render(manifest, closure, licenses, clientPackages, coverage);
  const counts =
    'direct: ' + Object.keys(manifest.dependencies).length + ', closure: ' + closure.length + ', client: ' + clientPackages.length + ', embedded: ' + embeddedCount;
  if (write) {
    writeFileSync(outputPath, text, 'utf8');
    console.log('third-party-notices: wrote ' + outputPath + ' (' + Buffer.byteLength(text, 'utf8') + ' байт; ' + counts + ')');
  } else {
    const existing = existsSync(outputPath) ? readFileSync(outputPath, 'utf8') : '';
    if (existing !== text) {
      console.error('third-party-notices: THIRD-PARTY-NOTICES.md is stale; run node packages/plugin-dsh/scripts/third-party-notices.mjs');
      process.exitCode = 1;
    } else {
      console.log('third-party-notices: OK (in sync; ' + counts + ')');
    }
  }
} catch (error) {
  console.error('third-party-notices: ' + (error && error.message ? error.message : String(error)));
  process.exitCode = 1;
}
