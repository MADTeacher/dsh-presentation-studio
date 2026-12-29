/**
 * Paths of the host plugin (T2.1): the decks root, deck ids as direct children of
 * `decksRoot`, safe file resolution under a base directory, URL-segment decoding
 * and the git branch of a deck.
 *
 * File guards never rely on `startsWith` alone: resolution is checked with the
 * separator, the canonical (`realpath`) path must stay inside the canonical base,
 * and comparisons are case-insensitive on Windows.
 *
 * @module host/paths
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';

import { HostError, PRS_ERROR_CODES } from './errors.js';

/** Deck id / directory name: lower-case kebab slug, at most 64 characters. */
const DECK_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_DECK_ID_LENGTH = 64;

/** `true` when `value` is a valid `deckId` (directory name of a deck). */
export function isDeckSlug(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_DECK_ID_LENGTH && DECK_SLUG_RE.test(value);
}

/**
 * Resolves the `decksRoot` config value: `~` / `~/…` / `~\…` → `os.homedir()`,
 * relative paths → absolute against the process cwd. The default is
 * `~/Documents/decks`; the config may override it.
 *
 * @throws HostError `E400` for a non-string or empty value.
 */
export function resolveDecksRoot(input: string): string {
  if (typeof input !== 'string' || input.trim() === '') {
    throw new HostError(PRS_ERROR_CODES.INVALID_ARGUMENT, 'decksRoot должен быть непустой строкой');
  }
  const value = input.trim();
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return resolve(homedir(), value.slice(2));
  return resolve(value);
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

/** `true` when `candidate` equals `base` or lies inside it (separator-aware, case-insensitive on Windows). */
export function isPathInside(base: string, candidate: string): boolean {
  const b = pathKey(resolve(base));
  const c = pathKey(resolve(candidate));
  if (c === b) return true;
  const prefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return c.startsWith(prefix);
}

/** `true` when `child` is a direct child of `parent` (canonical paths, case-insensitive on Windows). */
export function isDirectChild(parent: string, child: string): boolean {
  return pathKey(dirname(resolve(child))) === pathKey(resolve(parent));
}

/** Decodes one URL path segment exactly once; `null` for malformed encoding or a NUL byte. */
export function decodeUrlSegment(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  return decoded;
}

/**
 * Resolves a user-controlled relative file reference against `baseDir` and returns
 * the absolute file path, or `null` when the reference is not an existing regular
 * file strictly inside `baseDir`.
 *
 * The reference is URL-decoded once (a path segment is decoded exactly once). The
 * following are rejected: NUL bytes, absolute paths (`/…`, `\\…`, `C:…`), drive /
 * alternate-data-stream colons, empty and `.`/`..` segments (so `..%2f..` and
 * `a/../../b` are refused after decoding), directories, and any existing file whose
 * canonical `realpath` leaves the canonical base (symlinks/junctions).
 */
export function resolveSafeFile(baseDir: string, rel: string): string | null {
  if (typeof rel !== 'string' || typeof baseDir !== 'string' || baseDir === '') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rel);
  } catch {
    return null;
  }
  if (decoded === '' || decoded.includes('\0')) return null;
  if (decoded.startsWith('/') || decoded.startsWith('\\')) return null;
  if (isAbsolute(decoded)) return null;
  if (/^[A-Za-z]:/.test(decoded) || decoded.includes(':')) return null;
  const segments = decoded.split(/[\\/]+/);
  if (segments.length === 0) return null;
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
  }
  const base = resolve(baseDir);
  const candidate = resolve(base, ...segments);
  if (!isPathInside(base, candidate)) return null;

  let stats;
  try {
    stats = statSync(candidate);
  } catch {
    return null;
  }
  if (!stats.isFile()) return null;

  try {
    const realBase = realpathSync.native(base);
    const realCandidate = realpathSync.native(candidate);
    if (!isPathInside(realBase, realCandidate)) return null;
  } catch {
    return null;
  }
  return candidate;
}

/**
 * Canonical base directory of a deck (`<deckRoot>/<subdir>`) when — and only
 * when — it is a real directory strictly inside the canonical deck root.
 *
 * `resolveSafeFile` compares the file against its own (canonical) base, so a
 * symlink/junction used as the BASE (`assets → C:\outside`, `export → …`,
 * `thumbnails → …`) would make every file inside the link look "inside".
 * Routes must therefore canonicalize and check the base against the canonical
 * deck root FIRST (`realpath(base) ⊂ realpath(deckRoot)`, directory, not the
 * root itself); a junction base then yields `null` → 404. Returns the canonical
 * base path (to be passed to `resolveSafeFile`) or `null`.
 */
export function resolveSafeBaseDir(deckRoot: string, subdir: string): string | null {
  if (typeof deckRoot !== 'string' || deckRoot === '' || typeof subdir !== 'string' || subdir === '') return null;
  try {
    const realRoot = realpathSync.native(resolve(deckRoot));
    if (!statSync(realRoot).isDirectory()) return null;
    const realBase = realpathSync.native(join(realRoot, subdir));
    // Strict subset: the base must not collapse onto the deck root itself.
    if (pathKey(realBase) === pathKey(realRoot)) return null;
    if (!isPathInside(realRoot, realBase)) return null;
    if (!statSync(realBase).isDirectory()) return null;
    return realBase;
  } catch {
    return null;
  }
}

/**
 * Current git branch of a deck: `.git/HEAD` with `ref: refs/heads/<name>` → name;
 * a detached HEAD, a worktree/submodule `.git` file or no git at all → `null`.
 */
export function readGitBranch(root: string): string | null {
  let head: string;
  try {
    head = readFileSync(join(root, '.git', 'HEAD'), 'utf8').trim();
  } catch {
    return null;
  }
  const match = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  if (!match) return null;
  const name = (match[1] ?? '').trim();
  return name === '' ? null : name;
}

/** `existsSync` + regular-file check for a joined path; never throws. */
export function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}
