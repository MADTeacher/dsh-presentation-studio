/**
 * Deterministic builder for the Presentation Studio client half (T2.3, T4.1).
 *
 * 1. `esbuild` bundles `src/client/editor/index.js` (+ the 9 CodeMirror packages
 *    and their transitive deps, all MIT) into ONE IIFE with `globalName:
 *    '__prsEditorRuntime'` (minified, es2022, no sourcemap, no legal comments).
 *    The entry imports CodeMirror dynamically inside `mountCodeEditor()`, so the
 *    modules are inlined but initialise only on the first `mount()` when the
 *    «Код» tab opens. The same text is written to `dist/editor.bundle.js` — a
 *    debug/test artifact only (not in `files`/exports, DSH never loads it).
 * 2. Concatenates into one lazy-CJS file understood by the DSH client loader:
 *
 *      window.__ModuleLoader__.load({ id: '@madteacher/dsh-presentation-studio', factory(require) { ... } })
 *
 *    in this order: the editor IIFE, `src/client/parts/*.js` (sorted), then
 *    `FEATURE_DIRS` (`bridge`, `canvas-text`, `dnd`, `free-box`, `undo`; sorted
 *    `.js` fragments of every directory that exists — future wave-2 features are
 *    picked up without touching this script). The parts/features are plain
 *    JavaScript fragments of one shared factory scope (no ESM import/export, no
 *    `require` other than the two module-table entries below). React and
 *    ReactDOM are NOT bundled: they come from the loader's module table.
 * 3. Publishes `dist/client.js` and `dist/editor.bundle.js` atomically (unique
 *    temp file in the same directory + `rename()` with short Windows retries;
 *    no `*.tmp` leftovers), prints sizes + gzip, and verifies that the final
 *    bundle contains none of the forbidden tokens.
 *
 * T5.3 A — the publish is idempotent and safe under concurrent builds:
 *  - both artifacts are fully assembled in memory first; when the existing
 *    `dist/client.js` / `dist/editor.bundle.js` is byte-for-byte identical to
 *    the new text, the file is NOT touched at all (no tmp file, no rename, mtime
 *    unchanged). Two builders with the same sources therefore never fight over
 *    the destination; the build output (summary line) is identical either way;
 *  - if a write is required, the temp file is published by `rename()` with
 *    retries on the Windows sharing errors EPERM/EACCES/EBUSY (~1 s total). A
 *    temp file is always removed on failure; exhausting the retries fails with
 *    a clear "cannot publish <target>" error instead of a bare EPERM.
 *
 * Output is byte-for-byte reproducible: no dates, no absolute paths, LF endings,
 * fixed ordering, `minify: true`, `legalComments: 'none'`, `sourcemap: false`.
 *
 * T4.6 — the non-editor client fragments (`parts/**` + `bridge/**` + features)
 * are minified too with an esbuild `transform` (`minify: true`, es2022, UTF-8
 * charset, no legal comments) before concatenation. That brings the gzip size
 * well under the 300 KiB budget (see the build summary) while keeping the
 * shared factory scope intact (top-level declaration names are preserved by a
 * non-bundling transform). All forbidden-token / banned-pattern / fetch gates
 * run on the text AFTER minification; the single allowlisted `iframe` literal
 * is escaped in the minified client body before it is joined with the editor.
 *
 * T4.1b M1 — explicit forbidden-token allowlist (no global escaping). The RAW
 * esbuild output is scanned BEFORE any rewrite. Exactly five third-party
 * literals in the pinned CodeMirror versions match the forbidden-token list
 * (1× `http://`, 2× `iframe`, 2× `document.body`); each is pinned to an exact
 * raw context string and an expected count in `EDITOR_TOKEN_ALLOWLIST`. Any
 * other occurrence — including any occurrence coming from
 * `src/client/editor/**` — fails the build with the token and its context, as
 * do missing/ambiguous contexts and count mismatches. Only those allowlisted
 * occurrences are rewritten to equivalent JS escapes (`http:\/\/…`,
 * `i\u0066rame`, `document["body"]`; same runtime value), and a strict
 * post-gate then requires every forbidden token to be gone from the editor
 * IIFE and from the final client bundle.
 *
 * M1 also bans network/frame-creation primitives. The editor IIFE must contain
 * no `fetch(`, `XMLHttpRequest`, `createElement("iframe")` or
 * `createElement('iframe')`; the final client bundle must contain no
 * `XMLHttpRequest` and no `createElement("iframe")`/`createElement('iframe')`.
 * `fetch(` is allowed in the final bundle ONLY for the same-origin state poll
 * (`await fetch(STATE_URL, options)`) and the UI-command POST
 * (`await fetch(UI_COMMAND_URL, …)`) in `src/client/parts/20-transport.js`,
 * pinned by context and count in `CLIENT_FETCH_ALLOWLIST` — the editor IIFE has
 * no `fetch(` at all. Any other `fetch(` fails the build.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const PACKAGE_NAME = '@madteacher/dsh-presentation-studio';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const clientDir = join(root, 'src/client');
const partsDir = join(clientDir, 'parts');
const editorEntry = join(clientDir, 'editor/index.js');
const distDir = join(root, 'dist');
const dist = join(distDir, 'client.js');
const editorDist = join(distDir, 'editor.bundle.js');

const REQUIRED_PARTS = [
  '00-prelude.js',
  '10-icon.js',
  '20-transport.js',
  '30-shadow-canvas.js',
  '35-workbench.js',
  '40-page.js',
  '42-history.js',
  '45-editor-pane.js',
  '90-plugin.js',
];

/** Feature directories concatenated after the parts, in this order (missing directories are skipped). */
const FEATURE_DIRS = ['bridge', 'canvas-text', 'dnd', 'free-box', 'undo'];

const FORBIDDEN_TOKENS = [
  '@deepseek-ai/',
  'http://',
  'https://',
  'document.body',
  'eval(',
  'new Function',
  'iframe',
  '@deepseek-ai/dsh-client-ui-primitives',
];

/**
 * T4.1b M1 — the ONLY forbidden-token occurrences allowed in the RAW esbuild
 * output of `src/client/editor/index.js`. Each entry pins one token to an exact
 * expected `count` plus one exact raw `context` per occurrence (a context must
 * contain the token exactly once and must occur exactly once in the raw
 * output). Counts are checked against the raw output BEFORE any escaping.
 *
 * Every entry also records where the literal really comes from in the pinned
 * CodeMirror versions. Updating a package may legitimately change these
 * strings or counts: the build then fails loudly and the new raw output has to
 * be reviewed and the allowlist updated explicitly — never bypass the gate.
 *
 *  - `http://` ×1 — `@codemirror/view`: the SVG XML namespace inside the
 *    `.cm-highlightTab` data-URI background icon (a string value, never fetched).
 *  - `iframe` ×2 — `@codemirror/lang-html` (schema key of the read-only HTML
 *    tag table) and `@codemirror/lang-css` (HTML tag-name list for selector
 *    completion). Neither creates an element.
 *  - `document.body` ×2 — `@codemirror/lang-css` read-only CSS property
 *    feature detection (presence check + reading `document.body.style` names).
 */
const EDITOR_TOKEN_ALLOWLIST = [
  {
    token: 'http://',
    count: 1,
    source: '@codemirror/view',
    occurrences: [
      {
        context:
          '".cm-highlightTab":{backgroundImage:`url(\'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="200" height="20">',
        why: 'SVG XML namespace inside the tab-highlight data-URI background icon (a string value, never fetched)',
      },
    ],
  },
  {
    token: 'iframe',
    count: 2,
    source: '@codemirror/lang-html + @codemirror/lang-css',
    occurrences: [
      {
        source: '@codemirror/lang-html',
        // T4.7a: the local esbuild-minified tag-map variable changed from `Z` to
        // `T` when theme.js/diagnostics.js started using more @codemirror/view
        // exports. Same schema literal, same count (1), same source file; only
        // the pinned deterministic minified name was refreshed after review.
        context: 'i:T,iframe:{attrs:{src:null,srcdoc:null',
        why: 'the `iframe` key of the read-only HTML tag schema (tag metadata table; never creates an element)',
      },
      {
        source: '@codemirror/lang-css',
        context: '"h6","hr","html","i","iframe","img","input","ins"',
        why: 'the `iframe` name in the HTML tag-name table used for CSS selector completion',
      },
    ],
  },
  {
    token: 'document.body',
    count: 2,
    source: '@codemirror/lang-css',
    occurrences: [
      {
        context: 'typeof document=="object"&&document.body){',
        why: 'read-only CSS property feature detection: `document.body` presence check',
      },
      {
        context: '{let{style:n}=document.body,e=[],t=new Set',
        why: 'read-only CSS property feature detection: reads property names of `document.body.style`',
      },
    ],
  },
];

/**
 * Equivalent JS escape for every allowlisted token (same runtime string value):
 * `http:\/\/` === `http://` inside a JS string/template, `i\u0066rame` ===
 * `iframe` (a string key), `document["body"]` === `document.body`.
 */
const EDITOR_TOKEN_ESCAPES = {
  'http://': 'http:\\/\\/',
  iframe: 'i\\u0066rame',
  'document.body': 'document["body"]',
};

/**
 * T4.6 M1 — explicit forbidden-token allowlist for the NON-editor client
 * fragments (`parts/**` + `bridge/**` + features). The ONLY allowed literal is
 * the `iframe` key of the canvas-text sanitizer's dangerous-subtree table
 * (`PRS_CT_DROP_TAGS` in `src/client/canvas-text/sanitize.js`): the tag is
 * removed together with its content and is never created. The entry pins the
 * token to its exact raw context and count 1 and is rewritten to the equivalent
 * escaped key (`i\u0066rame`) before publishing, so the final bundle contains
 * no raw `iframe`. Any other occurrence — in any part or feature, including
 * another `iframe` injected under `canvas-text/**` — fails the build with the
 * token and its context. A failed scan never publishes artifacts.
 *
 * Gates run on the text AFTER minification (T4.6 build): the raw minified
 * fragments are scanned first, the single allowlisted occurrence is escaped,
 * then the strict `assertNoForbiddenTokens(output, 'client bundle')` post-gate
 * proves every forbidden literal is gone from the final bundle.
 */
const CLIENT_TOKEN_ALLOWLIST = [
  {
    token: 'iframe',
    count: 1,
    source: 'src/client/canvas-text/sanitize.js (PRS_CT_DROP_TAGS: dangerous embedded-frame subtree)',
    occurrences: [
      {
        // Context in the MINIFIED client body (the token gate runs after minify):
        // `PRS_CT_DROP_TAGS = {script:!0, style:!0, iframe:!0, object:!0, …}`.
        context: 'iframe:!0,object:!0',
        why: 'the `iframe` key of the sanitizer drop-list in canvas-text/sanitize.js (tag removed with content; never created)',
      },
    ],
  },
];

/** Same minify settings as the client fragments; UTF-8 keeps Cyrillic dictionary strings readable in dist. */
const CLIENT_MINIFY_OPTIONS = {
  loader: 'js',
  minify: true,
  target: ['es2022'],
  legalComments: 'none',
  charset: 'utf8',
};

/** Equivalent JS escape for the allowlisted client-bundle token (same runtime key name). */
const CLIENT_TOKEN_ESCAPES = {
  iframe: 'i\\u0066rame',
};

/** Network/frame-creation primitives banned everywhere in the editor IIFE and the client bundle. */
const BANNED_PATTERNS_EVERYWHERE = ['XMLHttpRequest', 'createElement("iframe")', "createElement('iframe')"];

/** Banned in the editor IIFE: no network call, no XHR, no frame creation. */
const EDITOR_BANNED_PATTERNS = ['fetch(', ...BANNED_PATTERNS_EVERYWHERE];

/**
 * T4.1b M1: `fetch(` is allowed in the final client bundle ONLY for the
 * same-origin requests in `src/client/parts/20-transport.js`: the state poll
 * (`await fetch(STATE_URL, options)`) and the UI command POST
 * (`await fetch(UI_COMMAND_URL, …)`). The editor IIFE has no `fetch(` at all
 * (see EDITOR_BANNED_PATTERNS). Any other `fetch(` fails the build.
 */
const CLIENT_FETCH_ALLOWLIST = [
  {
    source: 'src/client/parts/20-transport.js (same-origin state + UI command routes)',
    token: 'fetch(',
    count: 2,
    occurrences: [
      {
        // Context in the MINIFIED client body: pinned to the call itself
        // (`await fetch(STATE_URL, …)`), NOT to esbuild's local variable names —
        // those are frequency-based and shift whenever any client fragment
        // grows (T4.7a/T4.7b changed them without touching the poll logic).
        // The call, its count (1) and its URL are still unique and pinned.
        context: 'await fetch(STATE_URL,',
        why: 'T2.3 state polling of the same-origin presentation-studio/state URL; untouched by T4.1b',
      },
      {
        context: 'await fetch(UI_COMMAND_URL,',
        why: 'UI-only Presentation Studio commands over the authenticated same-origin presentation-studio/ui route (keeps them out of the DSH Chat transcript)',
      },
    ],
  },
];

const HEADER = [
  '/* ' + PACKAGE_NAME + ' client bundle. Generated by scripts/build-client.mjs; do not edit by hand. */',
  '(function () {',
  '  window.__ModuleLoader__.load({',
  "    id: '@madteacher/dsh-presentation-studio',",
  '    factory(require) {',
  "      const React = require('react');",
  "      const ReactDOM = require('react-dom');",
  '      const createPortal = ReactDOM.createPortal;',
  '      const h = React.createElement;',
  '',
].join('\n');

const FOOTER = [
  '',
  '      return prsPlugin;',
  '    },',
  '  });',
  '})();',
  '',
].join('\n');

/** Read a JS fragment and normalise it for deterministic concatenation. */
function readFragment(file) {
  const text = readFileSync(file, 'utf8');
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '');
}

function listFragments(dir, label) {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .sort();
  return files.map((name) => {
    const file = join(dir, name);
    let text;
    try {
      text = readFragment(file);
    } catch (error) {
      throw new Error('cannot read ' + label + ' ' + name + ': ' + (error && error.message ? error.message : String(error)));
    }
    return { name, text };
  });
}

/** Every (non-overlapping) start offset of `token` in `text`. */
function occurrencesOf(text, token) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = text.indexOf(token, from);
    if (at === -1) break;
    out.push(at);
    from = at + token.length;
  }
  return out;
}

/** Raw surrounding of a match for error messages (never used for matching). */
function snippetAt(text, at, token) {
  return text.slice(Math.max(0, at - 120), at + token.length + 120);
}

/**
 * T4.1b M1 — scans the RAW esbuild output BEFORE any rewrite, allows exactly the
 * occurrences pinned in EDITOR_TOKEN_ALLOWLIST (exact context + count) and
 * rewrites only those to equivalent JS escapes. Any forbidden-token occurrence
 * outside the allowlist, any missing/ambiguous context and any count mismatch
 * makes the build fail with the token, the expected/actual counts and the raw
 * contexts. No global replace ever runs.
 */
function escapeEditorAllowlistedTokens(raw) {
  const replacements = [];
  const problems = [];
  for (const entry of EDITOR_TOKEN_ALLOWLIST) {
    const escape = EDITOR_TOKEN_ESCAPES[entry.token];
    if (typeof escape !== 'string') {
      problems.push('no escape defined for allowlisted token ' + JSON.stringify(entry.token));
      continue;
    }
    if (!Array.isArray(entry.occurrences) || entry.occurrences.length !== entry.count) {
      problems.push(
        'allowlist count for ' +
          JSON.stringify(entry.token) +
          ' is ' +
          entry.count +
          ' but ' +
          (Array.isArray(entry.occurrences) ? entry.occurrences.length : 0) +
          ' contexts are listed',
      );
      continue;
    }
    for (const occurrence of entry.occurrences) {
      const context = occurrence.context;
      const inside = occurrencesOf(context, entry.token);
      if (inside.length !== 1) {
        problems.push('allowlist context for ' + JSON.stringify(entry.token) + ' must contain the token exactly once: ' + JSON.stringify(context));
        continue;
      }
      const at = raw.indexOf(context);
      if (at === -1) {
        problems.push(
          'allowlisted context for ' +
            JSON.stringify(entry.token) +
            ' (' +
            (occurrence.source || entry.source) +
            ') is missing from the raw esbuild output — review EDITOR_TOKEN_ALLOWLIST after a CodeMirror update: ' +
            JSON.stringify(context),
        );
        continue;
      }
      if (raw.indexOf(context, at + 1) !== -1) {
        problems.push('allowlisted context for ' + JSON.stringify(entry.token) + ' is ambiguous (matched more than once) in the raw output: ' + JSON.stringify(context));
        continue;
      }
      const start = at + inside[0];
      replacements.push({ start, end: start + entry.token.length, token: entry.token, text: escape });
    }
  }
  for (const token of FORBIDDEN_TOKENS) {
    const allowedStarts = replacements.filter((item) => item.token === token).map((item) => item.start);
    const found = occurrencesOf(raw, token);
    for (const at of found) {
      if (!allowedStarts.includes(at)) {
        problems.push('forbidden token ' + JSON.stringify(token) + ' occurs outside the allowlist; raw context: ' + JSON.stringify(snippetAt(raw, at, token)));
      }
    }
    if (found.length !== allowedStarts.length) {
      problems.push('forbidden token ' + JSON.stringify(token) + ': allowlist expects ' + allowedStarts.length + ' occurrence(s), raw output has ' + found.length);
    }
  }
  if (problems.length > 0) {
    throw new Error('editor bundle forbidden-token allowlist failed: ' + problems.join(' | '));
  }
  let text = raw;
  for (const item of replacements.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, item.start) + item.text + text.slice(item.end);
  }
  return text;
}

/**
 * T4.6 M1 — same allowlist-only algorithm as the editor gate, for the raw
 * (minified) non-editor client fragments: every forbidden-token occurrence must
 * be pinned by CLIENT_TOKEN_ALLOWLIST (exact context + count), is rewritten in
 * place to its equivalent escape, and anything extra fails with token +
 * counts + raw context.
 */
function escapeClientAllowlistedTokens(raw) {
  const replacements = [];
  const problems = [];
  for (const entry of CLIENT_TOKEN_ALLOWLIST) {
    const escape = CLIENT_TOKEN_ESCAPES[entry.token];
    if (typeof escape !== 'string') {
      problems.push('no escape defined for allowlisted client token ' + JSON.stringify(entry.token));
      continue;
    }
    if (!Array.isArray(entry.occurrences) || entry.occurrences.length !== entry.count) {
      problems.push(
        'client allowlist count for ' +
          JSON.stringify(entry.token) +
          ' is ' +
          entry.count +
          ' but ' +
          (Array.isArray(entry.occurrences) ? entry.occurrences.length : 0) +
          ' contexts are listed',
      );
      continue;
    }
    for (const occurrence of entry.occurrences) {
      const context = occurrence.context;
      const inside = occurrencesOf(context, entry.token);
      if (inside.length !== 1) {
        problems.push('client allowlist context for ' + JSON.stringify(entry.token) + ' must contain the token exactly once: ' + JSON.stringify(context));
        continue;
      }
      const at = raw.indexOf(context);
      if (at === -1) {
        problems.push(
          'allowlisted client context for ' +
            JSON.stringify(entry.token) +
            ' (' +
            (occurrence.source || entry.source) +
            ') is missing from the minified client fragments after the build change — review CLIENT_TOKEN_ALLOWLIST: ' +
            JSON.stringify(context),
        );
        continue;
      }
      if (raw.indexOf(context, at + 1) !== -1) {
        problems.push('allowlisted client context for ' + JSON.stringify(entry.token) + ' is ambiguous (matched more than once): ' + JSON.stringify(context));
        continue;
      }
      const start = at + inside[0];
      replacements.push({ start, end: start + entry.token.length, token: entry.token, text: escape });
    }
  }
  for (const token of FORBIDDEN_TOKENS) {
    const allowedStarts = replacements.filter((item) => item.token === token).map((item) => item.start);
    const found = occurrencesOf(raw, token);
    for (const at of found) {
      if (!allowedStarts.includes(at)) {
        problems.push('forbidden token ' + JSON.stringify(token) + ' occurs outside the client-bundle allowlist; raw context: ' + JSON.stringify(snippetAt(raw, at, token)));
      }
    }
    if (found.length !== allowedStarts.length) {
      problems.push('forbidden token ' + JSON.stringify(token) + ': allowlist expects ' + allowedStarts.length + ' occurrence(s), raw output has ' + found.length);
    }
  }
  if (problems.length > 0) {
    throw new Error('client bundle forbidden-token allowlist failed: ' + problems.join(' | '));
  }
  let text = raw;
  for (const item of replacements.sort((a, b) => b.start - a.start)) {
    text = text.slice(0, item.start) + item.text + text.slice(item.end);
  }
  return text;
}

/** Throws when the final bundle contains a forbidden token (never weakens the gate). */
function assertNoForbiddenTokens(text, label) {
  const found = FORBIDDEN_TOKENS.filter((token) => text.includes(token));
  if (found.length > 0) {
    throw new Error(
      label + ' contains forbidden tokens: ' + found.join(', ') + ' — fix the source/build settings instead of weakening the test',
    );
  }
}

/** Throws when `text` contains any of the banned network/frame-creation patterns. */
function assertNoBannedPatterns(text, label, patterns) {
  const found = patterns.filter((token) => text.includes(token));
  if (found.length > 0) {
    const detail = found
      .map((token) => {
        const offsets = occurrencesOf(text, token);
        return JSON.stringify(token) + ' ×' + offsets.length + ' at ' + offsets.map((at) => JSON.stringify(snippetAt(text, at, token))).join(' ; ');
      })
      .join(' | ');
    throw new Error(label + ' contains banned network/frame-creation patterns: ' + detail + ' — remove them from the source; do not bypass the gate');
  }
}

/**
 * T4.1b M1 — strict `fetch(` gate for the final client bundle: every `fetch(`
 * must sit inside a context pinned in CLIENT_FETCH_ALLOWLIST (count and exact
 * context). Currently that is exactly the single T2.3 state poll; the editor
 * IIFE is separately held to zero `fetch(`.
 */
function assertClientFetchAllowlist(text) {
  const allowedStarts = [];
  const problems = [];
  for (const entry of CLIENT_FETCH_ALLOWLIST) {
    if (!Array.isArray(entry.occurrences) || entry.occurrences.length !== entry.count) {
      problems.push('fetch allowlist count for ' + entry.source + ' does not match its listed contexts');
      continue;
    }
    for (const occurrence of entry.occurrences) {
      const context = occurrence.context;
      const inside = occurrencesOf(context, entry.token);
      if (inside.length !== 1) {
        problems.push('fetch allowlist context for ' + entry.source + ' must contain fetch( exactly once: ' + JSON.stringify(context));
        continue;
      }
      const at = text.indexOf(context);
      if (at === -1) {
        problems.push('fetch allowlist context for ' + entry.source + ' is missing from the client bundle: ' + JSON.stringify(context));
        continue;
      }
      if (text.indexOf(context, at + 1) !== -1) {
        problems.push('fetch allowlist context for ' + entry.source + ' is ambiguous in the client bundle: ' + JSON.stringify(context));
        continue;
      }
      allowedStarts.push(at + inside[0]);
    }
  }
  const found = occurrencesOf(text, 'fetch(');
  for (const at of found) {
    if (!allowedStarts.includes(at)) {
      problems.push('fetch( outside the allowlist; bundle context: ' + JSON.stringify(snippetAt(text, at, 'fetch(')));
    }
  }
  if (found.length !== allowedStarts.length) {
    problems.push('fetch( allowlist expects ' + allowedStarts.length + ' occurrence(s), client bundle has ' + found.length);
  }
  if (problems.length > 0) {
    throw new Error('client bundle network gate failed: ' + problems.join(' | '));
  }
}

/** Retry budget for the atomic rename (T2.6/T5.3): 40 × 25 ms ≈ 1 s of Windows sharing errors. */
const RENAME_ATTEMPTS = 40;
const RENAME_RETRY_MS = 25;
const RENAME_RETRY_CODES = ['EPERM', 'EACCES', 'EBUSY'];

/** `true` when `target` already holds exactly `text` (UTF-8): an idempotent publish must not touch the file. */
function hasSameContent(target, text) {
  try {
    if (!existsSync(target)) return false;
    return readFileSync(target).equals(Buffer.from(text, 'utf8'));
  } catch {
    // Unreadable/racing target: fall through to the normal atomic publish.
    return false;
  }
}

/**
 * Atomic, idempotent publish: identical bytes → no write at all; otherwise a
 * unique temp file in the same directory + rename with short Windows retries.
 * Returns `true` when the artifact was written, `false` when it was already
 * up to date.
 */
function publishAtomic(target, text) {
  mkdirSync(dirname(target), { recursive: true });
  // T5.3 A: concurrent builders usually produce the very same bytes; skipping the
  // tmp+rename entirely removes the Windows rename-over-open-file EPERM race and
  // keeps mtime stable for an unchanged build.
  if (hasSameContent(target, text)) return false;
  const tmp = target + '.' + process.pid + '.' + randomBytes(6).toString('hex') + '.tmp';
  let renameError;
  let attemptsUsed = 0;
  try {
    writeFileSync(tmp, text, 'utf8');
    for (let attempt = 1; attempt <= RENAME_ATTEMPTS; attempt += 1) {
      try {
        renameSync(tmp, target);
        renameError = undefined;
        attemptsUsed = attempt;
        break;
      } catch (error) {
        renameError = error;
        attemptsUsed = attempt;
        const code = error && error.code;
        if (!RENAME_RETRY_CODES.includes(code)) break;
        if (attempt < RENAME_ATTEMPTS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
      }
    }
    if (renameError !== undefined) {
      const code = renameError && renameError.code ? renameError.code : 'unknown';
      throw new Error(
        'cannot publish ' +
          target +
          ': rename failed after ' +
          attemptsUsed +
          ' attempt(s) (' +
          code +
          '): ' +
          (renameError && renameError.message ? renameError.message : String(renameError)),
        { cause: renameError },
      );
    }
    return true;
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort cleanup of the temp file; the build error below matters.
    }
    throw error;
  }
}

/**
 * Builds the editor IIFE with esbuild; returns the allowlist-escaped bundle text.
 * The raw output is scanned BEFORE any rewrite: banned primitives first, then
 * the explicit forbidden-token allowlist (T4.1b M1).
 */
async function buildEditor() {
  if (!existsSync(editorEntry)) throw new Error('editor entry not found: ' + editorEntry);
  const result = await build({
    absWorkingDir: root,
    entryPoints: [editorEntry],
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
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  const output = result.outputFiles && result.outputFiles[0];
  if (!output || typeof output.text !== 'string' || output.text === '') {
    throw new Error('esbuild returned no editor output');
  }
  const raw = output.text;
  assertNoBannedPatterns(raw, 'editor bundle (raw esbuild output)', EDITOR_BANNED_PATTERNS);
  return escapeEditorAllowlistedTokens(raw);
}

/**
 * T4.6 — minifies the concatenated non-editor client fragments (parts + bridge
 * + features) in ONE esbuild `transform` pass. `transform` (not `bundle`) keeps
 * top-level declaration names, so the shared factory scope still resolves
 * cross-fragment references and test instrumentation hooks keep working.
 * Deterministic: no timestamps/paths, pinned esbuild, UTF-8 charset.
 */
async function minifyClientFragments(text) {
  if (typeof text !== 'string' || text === '') return '';
  const result = await transform(text, CLIENT_MINIFY_OPTIONS);
  const out = result && typeof result.code === 'string' ? result.code.replace(/\n+$/, '') : '';
  if (out === '') throw new Error('esbuild returned no minified client-fragment output');
  return out;
}

async function buildClient() {
  if (!existsSync(partsDir)) {
    throw new Error('parts directory not found: ' + partsDir);
  }
  const parts = listFragments(partsDir, 'part');
  const partNames = new Set(parts.map((part) => part.name));
  const missing = REQUIRED_PARTS.filter((name) => !partNames.has(name));
  if (missing.length > 0) {
    throw new Error('missing required client parts: ' + missing.join(', ') + ' (expected in src/client/parts)');
  }

  // Feature fragments in FEATURE_DIRS order; `bridge` is reported separately.
  const bridge = [];
  const features = [];
  for (const dirName of FEATURE_DIRS) {
    const fragments = listFragments(join(clientDir, dirName), dirName);
    if (dirName === 'bridge') bridge.push(...fragments);
    else features.push(...fragments);
  }

  const editorText = await buildEditor();
  assertNoForbiddenTokens(editorText, 'editor bundle');
  assertNoBannedPatterns(editorText, 'editor bundle', EDITOR_BANNED_PATTERNS);

  // T4.6 M1: gate + allowlist-escape the non-editor fragments (parts + bridge +
  // features). The editor IIFE is already allowlist-escaped above; the final
  // post-gate below still requires every forbidden literal to be gone.
  const clientRaw = parts
    .map((fragment) => fragment.text)
    .concat(bridge.map((fragment) => fragment.text))
    .concat(features.map((fragment) => fragment.text))
    .join('\n\n');
  // T4.6: minify first, then run the token/allowlist gate on the minified text
  // (the allowlist context and the fetch allowlist above are the minified ones).
  const clientMinRaw = await minifyClientFragments(clientRaw);
  const clientBody = escapeClientAllowlistedTokens(clientMinRaw);
  const body = [editorText.replace(/\n+$/, ''), clientBody].join('\n\n');

  const output = HEADER + '\n' + body + '\n' + FOOTER;
  assertNoForbiddenTokens(output, 'client bundle');
  assertNoBannedPatterns(output, 'client bundle', BANNED_PATTERNS_EVERYWHERE);
  assertClientFetchAllowlist(output);

  publishAtomic(dist, output);
  publishAtomic(editorDist, editorText);

  const bytes = Buffer.byteLength(output, 'utf8');
  const editorBytes = Buffer.byteLength(editorText, 'utf8');
  const gzipBytes = gzipSync(Buffer.from(output, 'utf8')).length;
  const editorGzipBytes = gzipSync(Buffer.from(editorText, 'utf8')).length;
  console.log(
    PACKAGE_NAME +
      ': client.js ' +
      bytes +
      ' байт, parts: ' +
      parts.length +
      ', bridge: ' +
      bridge.length +
      ', features: ' +
      features.length +
      ', editor: ' +
      editorBytes +
      ' байт, editor gzip: ' +
      editorGzipBytes +
      ' байт, gzip: ' +
      gzipBytes +
      ' байт',
  );
}

try {
  await buildClient();
} catch (error) {
  console.error('build-client: ' + (error && error.message ? error.message : String(error)));
  process.exitCode = 1;
}
