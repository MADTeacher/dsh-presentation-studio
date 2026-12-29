/**
 * Plain-ESM entry of the Presentation Studio host plugin — two modes in one file.
 *
 * The mode is chosen at execution time from what is next to this file:
 *
 *   dev mode (workspace checkout / `link:` install):
 *     `src/index.ts`, `../core/src/index.ts` and `../runtime/src/index.ts` all
 *     exist. DSH 0.4.0-rc.1 runs on Electron 44 / Node 24.22.3, where
 *     `process.features.typescript` is `strip`: the host code can stay in
 *     erasable TypeScript and be loaded without a bundler. Node strips types
 *     but does not rewrite the `.js` specifiers of the workspace sources nor
 *     resolve `@prs/core`, so this path registers the same synchronous resolve
 *     hooks as `packages/cli/src/loader.ts` before importing the plugin root
 *     (`./src/index.ts`). It is the reload-friendly development path: `?v=`
 *     cache-busting (T3.6) and the CJS `playwright` warm-up (T3.6b) apply here.
 *
 *   packaged mode (tarball / installed profile package):
 *     the workspace sources are not present next to the installed package.
 *     No resolve hooks are registered, no `?v=` is computed and no CJS warm-up
 *     runs; the entry simply imports the self-contained esbuild bundle
 *     `./dist/host/index.js` (T7.1), which contains the plugin, `@prs/core` and
 *     `@prs/runtime` and loads the npm runtime dependencies of the package.
 *     If the bundle is missing, the import fails with a clear message.
 *
 * ---------------------------------------------------------------------------
 * Dev mode details (T2 / T3.6 / T3.6b), unchanged:
 *
 * T3.6 — reload without a DSH restart. DSH recomposes a linked profile plugin by
 * stopping the old fiber and letting the Loader import the entry again. Node's
 * process-wide ESM cache is keyed by URL, so an unchanged `./src/index.ts` would
 * keep returning the FIRST module graph (and `@prs/core` / `@prs/runtime` with
 * it) even though the entry file was evaluated again. This entry therefore
 * derives a version `v` from the current contents of the plugin/core/runtime
 * sources at execution time (and for the entry import itself, from disk at
 * resolve time) and appends `?v=<v>` to every module URL under those three
 * workspace roots via the resolve hooks. A changed file thus yields a new URL
 * for the whole graph, so the new code is evaluated coherently; an unchanged
 * tree keeps the same `v` and stays cached. Files below `node_modules` and any
 * module outside the trusted roots (DSH, other plugins) are never rewritten.
 *
 * In packaged mode the bundle is a build artifact: editing sources requires
 * `pnpm run build:plugin` → repack → reinstall (remove + install; the same
 * tarball spec under HMR is `already-installed`) → recomposition. `?v=` is not
 * needed there: the installed package files live inside the profile directory
 * (`profileRoots`) and DSH HMR evicts loaded modules itself.
 *
 * T3.6b — why the dev entry also warms the CJS `playwright` entry before the
 * graph import. DSH's HMR removes a linked plugin's whole profile-scope
 * dependency closure (`@prs/core`, `@prs/runtime`, `playwright`,
 * `playwright-core`, …) from Node's ESM cache and `require.cache` when a bundle
 * is disabled or removed, but it cannot clear Node's private CJS
 * `relativeResolveCache`. On Electron 44 / Node 24.22.3 the fast path of
 * `Module._load` trusts that stale mapping and treats the pre-parsed
 * `playwright-core/lib/coreBundle` (inserted into `require.cache` un-loaded by
 * the ESM CJS translator) as a circular require: `playwright-core/index.js`
 * then reads `.inprocess` from an empty exports proxy and throws `Cannot read
 * properties of undefined (reading 'playwright')`. Re-evaluating the graph
 * after such an eviction therefore has to load `playwright` through plain CJS
 * first; the ESM `import 'playwright'` in `@prs/core` then reuses that
 * already-loaded CJS module. See README «Перезагрузка» and docs/tasks/T3.6b.md.
 */
import { createRequire, registerHooks } from 'node:module';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

/** Workspace sources the dev-mode host imports by package name. */
const srcEntry = join(here, 'src', 'index.ts');
const coreEntry = resolve(here, '../core/src/index.ts');
const runtimeEntry = resolve(here, '../runtime/src/index.ts');

/**
 * T7.1: dev mode requires ALL THREE workspace source trees next to the entry
 * (the plugin itself, `@prs/core`, `@prs/runtime`). A tarball still ships a
 * `src/` folder for the dev/test subpath exports, so `src/index.ts` alone is
 * not enough to select the hook path: the linked core/runtime sources are.
 */
const isDevMode = existsSync(srcEntry) && existsSync(coreEntry) && existsSync(runtimeEntry);

/**
 * Dev mode (link/checkout): registers workspace resolve hooks and `?v=`
 * cache-busting, warms CJS `playwright`, then imports the TypeScript graph.
 * Everything below up to the `return` is the pre-T7.1 entry behaviour.
 */
async function loadDev() {
  /** Workspace sources the host imports by package name (no npm dependencies except @prs/core). */
  const aliases = {
    '@prs/core': coreEntry,
    '@prs/runtime': runtimeEntry,
  };

  for (const [name, file] of Object.entries(aliases)) {
    if (!existsSync(file)) {
      throw new Error(`T2: ${name} не найден рядом с плагином (${file}); T7.1 должен собрать/упаковать`);
    }
  }

  /*
   * T2.6 M3: the resolve hooks are process-global in Node, so they must only
   * touch the plugin's own workspace. `registerHooks` resolves `@prs/*` aliases
   * ONLY for importers inside the plugin package (`here`), and rewrites relative
   * `./x.js` → `./x.ts` ONLY when the importing module (`parentURL`) lives under
   * one of these trusted roots:
   *   - the plugin package itself (`here`);
   *   - its two linked workspace dependencies, `@prs/core` and `@prs/runtime`,
   *     whose TypeScript sources are loaded at runtime as part of the plugin and
   *     themselves use `.js` specifiers for `.ts` files (and extensionless
   *     `./assets`). `@prs/core` resolves its own `@prs/runtime` import through
   *     the workspace link in `node_modules`; the alias is NOT applied to
   *     core/runtime parents.
   * Any other module — another plugin, a user script, anything under a temp dir
   * outside these roots — resolves its imports exactly as plain Node does: a
   * `./helper.js` import keeps loading `helper.js`, never `helper.ts`, and
   * `@prs/core` is not aliased for it.
   *
   * T3.6: the same three workspace roots bound the `?v=` cache-busting. Only
   * resolved `file:` URLs under the plugin root or `<core>/src` / `<runtime>/src`
   * get the query; anything containing a `node_modules` segment is left alone.
   */
  function realRoot(dir) {
    try {
      return realpathSync.native(dir);
    } catch {
      return resolve(dir);
    }
  }

  const pluginRoot = realRoot(here);
  const coreSrcRoot = realRoot(dirname(aliases['@prs/core']));
  const runtimeSrcRoot = realRoot(dirname(aliases['@prs/runtime']));
  const trustedRoots = [pluginRoot, realRoot(dirname(coreSrcRoot)), realRoot(dirname(runtimeSrcRoot))];
  const entryFile = realRoot(join(here, 'index.js'));

  /**
   * Shared state of the process-wide hooks. `index.js` is evaluated again on every
   * DSH recomposition; registering `registerHooks` a second time would stack
   * duplicates and leak the previous graph's closure, so the hooks are registered
   * once per process and read the CURRENT roots/version from this shared object.
   */
  const STATE_KEY = Symbol.for('@madteacher/dsh-presentation-studio/reload');
  const state = (globalThis[STATE_KEY] ??= { registered: false, version: '' });
  state.aliases = aliases;
  state.pluginRoot = pluginRoot;
  state.coreSrcRoot = coreSrcRoot;
  state.runtimeSrcRoot = runtimeSrcRoot;
  state.trustedRoots = trustedRoots;
  state.bustRoots = [pluginRoot, coreSrcRoot, runtimeSrcRoot];
  state.entryFile = entryFile;

  /** `true` when `filePath` is a file strictly inside `root` (case-insensitive on Windows). */
  function underRoot(root, filePath) {
    const normalise = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
    const rel = relative(normalise(root), normalise(filePath));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  }

  /** Path of a `file:` URL, or `undefined` for anything else. */
  function filePathOf(url) {
    if (typeof url !== 'string' || !url.startsWith('file:')) return undefined;
    try {
      return fileURLToPath(url);
    } catch {
      return undefined;
    }
  }

  /** `true` when `parentURL` is a `file:` module inside `root` (case-insensitive on Windows). */
  function isUnderRoot(root, parentURL) {
    const parentPath = filePathOf(parentURL);
    return parentPath !== undefined && underRoot(root, parentPath);
  }

  /** `true` when `parentURL` lives under any trusted workspace root. */
  function isTrustedParent(parentURL) {
    return state.trustedRoots.some((root) => isUnderRoot(root, parentURL));
  }

  /** `true` when `parentURL` lives under the plugin package root itself. */
  function isPluginParent(parentURL) {
    return isUnderRoot(state.pluginRoot, parentURL);
  }

  /** Every source file under `dir` (sorted, without `node_modules`). */
  function listFiles(dir, out) {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) listFiles(full, out);
      else if (entry.isFile()) out.push(full);
    }
  }

  /**
   * Version of the source graph at this moment: a short SHA-256 over the names
   * and bytes of `index.js`, `plugin-dsh/src/**`, `core/src/**` and
   * `runtime/src/**`. Content (not only mtime) is hashed, so a change within one
   * filesystem timestamp tick still yields a new version, while an unchanged
   * tree keeps the same version and stays in Node's module cache.
   */
  function computeVersion() {
    const files = [state.entryFile];
    listFiles(join(state.pluginRoot, 'src'), files);
    listFiles(state.coreSrcRoot, files);
    listFiles(state.runtimeSrcRoot, files);
    const parent = dirname(state.pluginRoot);
    const hash = createHash('sha256');
    for (const file of files) {
      let content;
      try {
        content = readFileSync(file);
      } catch {
        continue;
      }
      hash.update(relative(parent, file).replace(/\\/g, '/'));
      hash.update('\0');
      hash.update(content);
      hash.update('\0');
    }
    return hash.digest('hex').slice(0, 16);
  }

  /** Whether a resolved file belongs to the plugin/core/runtime graph (never `node_modules`). */
  function isBustTarget(file) {
    if (/(^|[\\/])node_modules([\\/]|$)/.test(file)) return false;
    return state.bustRoots.some((root) => underRoot(root, file));
  }

  /**
   * Adds `?v=<version>` to a resolved `file:` URL under the workspace roots.
   * Resolving the plugin entry (`index.js`) first recomputes the version from
   * disk, so the Loader's next import after a recomposition gets a NEW module URL
   * as soon as any source file changed. Other modules inherit the version of the
   * graph being evaluated; an explicit `?v=` already present on the specifier is
   * preserved.
   */
  function cacheBustUrl(resolvedUrl) {
    const file = filePathOf(resolvedUrl);
    if (file === undefined) return resolvedUrl;
    const target = realRoot(file);
    if (!isBustTarget(target)) return resolvedUrl;
    const url = new URL(resolvedUrl);
    if (target === state.entryFile) {
      const fresh = computeVersion();
      state.version = fresh;
      url.searchParams.set('v', fresh);
      return url.href;
    }
    if (!url.searchParams.has('v')) url.searchParams.set('v', state.version);
    return url.href;
  }

  /** `nextResolve` result with the cache-busted URL (keeping any format/attributes it returned). */
  function withVersion(result) {
    if (result === null || typeof result !== 'object' || typeof result.url !== 'string') return result;
    const url = cacheBustUrl(result.url);
    if (url === result.url) return result;
    return { ...result, url, shortCircuit: true };
  }

  /** Registers the workspace resolve hooks once per host process. */
  function ensureHooks() {
    if (state.registered) return;
    state.registered = true;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const parent = context.parentURL ?? '';
        // Aliases only for the plugin's own modules (core/runtime and foreign modules are untouched).
        const alias = state.aliases[specifier];
        if (alias !== undefined && isPluginParent(parent)) return withVersion({ url: pathToFileURL(alias).href });

        // Relative `.js`/extensionless → `.ts` rewrite only for the plugin and the
        // workspace sources it links (never for unrelated `file:` modules).
        if (
          (specifier.startsWith('./') || specifier.startsWith('../')) &&
          isTrustedParent(parent) &&
          !parent.includes('/node_modules/') &&
          !specifier.includes('?') &&
          !specifier.includes('#') &&
          !specifier.endsWith('.ts')
        ) {
          const base = specifier.endsWith('.js') ? specifier.slice(0, -3) : specifier;
          for (const candidate of [`${base}.ts`, `${base}/index.ts`]) {
            try {
              return withVersion(nextResolve(candidate, context));
            } catch {
              // try the next candidate; fall through to the regular resolution below
            }
          }
        }
        return withVersion(nextResolve(specifier, context));
      },
    });
  }

  // Hooks must be registered before the dynamic import of the TypeScript sources.
  // The version is computed at execution time, so every recomposition that
  // re-evaluates this entry picks up the current files.
  state.version = computeVersion();
  ensureHooks();

  /*
   * T3.6b: repair the Node 24.22.3 CJS/ESM cache state left by DSH HMR eviction.
   * `createRequire` is anchored in `@prs/core`'s engine module so `playwright`
   * resolves from the same dependency the graph imports. On a normal boot the
   * CJS module is simply loaded before its ESM facade and reused; on a
   * recomposition after DSH evicted the dependency closure it loads through
   * `Module._load` without the ESM pre-parse that triggers the circular-require
   * false positive. A failed warm-up is ignored: the graph import below reports
   * the real error (and minimal fixtures without playwright simply skip it).
   */
  /* T3.6b-warmup:start */
  try {
    createRequire(join(state.coreSrcRoot, 'engine', 'index.ts'))('playwright');
  } catch {
    // playwright is resolved lazily by the graph import; nothing to warm up here
  }
  /* T3.6b-warmup:end */

  return await import('./src/index.ts?v=' + state.version);
}

/**
 * Packaged mode (tarball / installed profile package): no workspace sources, no
 * resolve hooks, no `?v=` — just the prebuilt host bundle.
 */
async function loadPackaged() {
  const bundle = join(here, 'dist', 'host', 'index.js');
  if (!existsSync(bundle)) {
    throw new Error(
      `@madteacher/dsh-presentation-studio: dist/host/index.js не собран: выполните \`pnpm run build:plugin\` или установите пакет из tarball (${bundle})`,
    );
  }
  /*
   * T3.6b: after DSH HMR evicts the dependency closure, re-importing the
   * packaged bundle evaluates an ESM facade for `playwright` while its CJS
   * graph is half-cached, which fails with `Cannot read properties of
   * undefined (reading 'playwright')`. Load the CJS entry through
   * `Module._load` first, exactly like the dev branch above.
   */
  /* T3.6b-packaged-warmup:start */
  try {
    createRequire(import.meta.url)('playwright');
  } catch {
    // playwright is resolved lazily by the bundle import; nothing to warm up here
  }
  /* T3.6b-packaged-warmup:end */
  return await import('./dist/host/index.js');
}

const mod = isDevMode ? await loadDev() : await loadPackaged();

// `PACKAGE_NAME` keeps the workspace smoke test passing and gives packaged
// consumers a stable name: the entry exports it with a fallback even when the
// root plugin module (T2.4) exports only `inject`/`Config`/`apply`.
export const PACKAGE_NAME = mod.PACKAGE_NAME ?? '@madteacher/dsh-presentation-studio';
export const inject = mod.inject;
export const Config = mod.Config;
export const apply = mod.apply;
