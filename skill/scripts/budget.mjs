#!/usr/bin/env node
/**
 * Budget and consistency gate of the Presentation Studio skill (T3.1).
 *
 * Reads the generated artifacts (no Chromium, no plugin runtime) and:
 * - gates the prompt section: 1..7984 chars and `ceil(chars/4)+4 <= 2000` tokens,
 *   no `{{`/`}}` (DSH interpolates `{{variable}}` in prompt sections);
 * - gates each of the 9 guides: 150..7800 chars, no CR, trimmed runtime text;
 * - requires `GUIDES` to contain exactly the 9 topics of SPEC section 14 in order;
 * - requires `skill.generated.ts` to start with the AUTO-GENERATED header and to
 *   export exactly the same GUIDE_TOPICS/GUIDES/PROMPT_TEXT as guides.json/prompt.md;
 * - requires `budget.json` to match the recomputed report byte for byte;
 * - validates the side-product `SKILL.md` frontmatter by DSH `0.3.0-rc.4` rules
 *   (name kebab-case, description non-empty and <= 500, whenToUse, no legacy
 *   invocation keys; body contains the whole core) and the 9 guide copies;
 * - requires 15 `skill/examples/<id>.html` files for the catalog layout ids.
 *
 * CLI: `node skill/scripts/budget.mjs [--json] [--root <dir>]`.
 * Exit code 0 = all gates pass, 1 = at least one gate failed.
 * `--root <dir>` evaluates an artifact tree at another root (used by tests with
 * a temporary copy to prove that an oversized guide makes the gate fail).
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { GENERATED_HEADER } from './build.mjs';
import { computeBudgetReport, serializeBudgetReport } from './report.mjs';
import {
  EXPECTED_LAYOUT_IDS,
  GUIDE_MIN_CHARS,
  GUIDE_TOPICS,
  LIMITS,
  SKILL_DESCRIPTION_MAX,
  SKILL_NAME,
} from './topics.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

/** Paths of the generated artifacts relative to a root (repo root or `--root`). */
export const ARTIFACT_PATHS = Object.freeze({
  promptMd: 'packages/plugin-dsh/generated/prompt.md',
  guidesJson: 'packages/plugin-dsh/generated/guides.json',
  generatedTs: 'packages/plugin-dsh/src/host/tools/skill.generated.ts',
  budgetJson: 'skill/generated/budget.json',
  coreMd: 'skill/SKILL.core.md',
  skillMd: `skill/generated/dsh/${SKILL_NAME}/SKILL.md`,
  dshGuidesDir: `skill/generated/dsh/${SKILL_NAME}/guides`,
  examplesDir: 'skill/examples',
});

function readText(rootDir, relPath) {
  const file = join(rootDir, ...relPath.split('/'));
  if (!existsSync(file)) return undefined;
  return readFileSync(file, 'utf8');
}

function loadYamlParser() {
  const requireFromCore = createRequire(join(REPO_ROOT, 'packages', 'core', 'package.json'));
  return requireFromCore('yaml').parse;
}

/**
 * Splits a DSH `SKILL.md` into frontmatter YAML and body, following the DSH
 * `dsh-skill-filesystem` parser: the first line must be `---`, a later line
 * must be `---`; the YAML is parsed as a mapping; the body is trimmed.
 */
export function splitSkillFrontmatter(text) {
  if (text.charCodeAt(0) === 0xfeff) return { error: 'SKILL.md must not start with a BOM' };
  if (text.includes('\r')) return { error: 'SKILL.md must use LF line endings (found CR)' };
  const firstEnd = text.indexOf('\n');
  if (firstEnd < 0 || text.slice(0, firstEnd) !== '---') {
    return { error: 'SKILL.md must start with a YAML frontmatter block ("---" on line 1)' };
  }
  let pos = firstEnd + 1;
  while (pos <= text.length) {
    const next = text.indexOf('\n', pos);
    const end = next < 0 ? text.length : next;
    if (text.slice(pos, end) === '---') {
      return { yaml: text.slice(firstEnd + 1, pos), body: text.slice(next < 0 ? text.length : next + 1) };
    }
    if (next < 0) break;
    pos = next + 1;
  }
  return { error: 'SKILL.md frontmatter is not closed with "---"' };
}

/**
 * Validates the side-product `SKILL.md` against the DSH `0.3.0-rc.4` skill rules
 * (format only — the DSH profile/catalog is not touched).
 *
 * @param {string} skillMdText full `SKILL.md` text
 * @param {{ coreText?: string }} [options] when `coreText` is given the body must contain it
 * @returns {{ ok: boolean, errors: string[], data?: Record<string, unknown>, body?: string }}
 */
export function validateSkillMd(skillMdText, options = {}) {
  const errors = [];
  const split = splitSkillFrontmatter(skillMdText);
  if (split.error !== undefined) return { ok: false, errors: [split.error] };

  let data;
  try {
    data = loadYamlParser()(split.yaml);
  } catch (error) {
    return {
      ok: false,
      errors: [`SKILL.md frontmatter is not valid YAML: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, errors: ['SKILL.md frontmatter must be a YAML mapping'] };
  }

  const name = data.name;
  if (typeof name !== 'string' || name.length === 0) {
    errors.push('SKILL.md frontmatter: "name" must be a non-empty string');
  } else if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) {
    errors.push(`SKILL.md frontmatter: "name" must be kebab-case ^[a-z0-9]+(?:-[a-z0-9]+)*$ (got ${JSON.stringify(name)})`);
  } else if (name !== SKILL_NAME) {
    errors.push(`SKILL.md frontmatter: "name" must be "${SKILL_NAME}" (got "${name}")`);
  }

  const description = data.description;
  if (typeof description !== 'string' || description.trim() === '') {
    errors.push('SKILL.md frontmatter: "description" must be a non-empty string');
  } else {
    if (description.length > SKILL_DESCRIPTION_MAX) {
      errors.push(
        `SKILL.md frontmatter: "description" is ${description.length} chars; the DSH catalog truncates it at ${SKILL_DESCRIPTION_MAX}`,
      );
    }
    if (/[\r\n]/.test(description)) errors.push('SKILL.md frontmatter: "description" must be a single line');
  }

  if (typeof data.whenToUse !== 'string' || data.whenToUse.trim() === '') {
    errors.push('SKILL.md frontmatter: "whenToUse" must be a non-empty string');
  }

  for (const legacy of ['disableModelInvocation', 'modelInvocable', 'userInvocable']) {
    if (Object.hasOwn(data, legacy)) {
      errors.push(`SKILL.md frontmatter: legacy key "${legacy}" is unsupported by DSH; use the kebab-case form`);
    }
  }
  for (const key of ['disable-model-invocation', 'user-invocable']) {
    if (Object.hasOwn(data, key) && typeof data[key] !== 'boolean') {
      errors.push(`SKILL.md frontmatter: "${key}" must be a boolean`);
    }
  }
  if (
    Object.hasOwn(data, 'metadata') &&
    (typeof data.metadata !== 'object' || data.metadata === null || Array.isArray(data.metadata))
  ) {
    errors.push('SKILL.md frontmatter: "metadata" must be a mapping');
  }

  const body = split.body.trim();
  if (body === '') errors.push('SKILL.md body is empty');
  if (typeof options.coreText === 'string' && options.coreText !== '' && !body.includes(options.coreText)) {
    errors.push('SKILL.md body must contain the whole SKILL.core.md text');
  }
  return { ok: errors.length === 0, errors, data, body };
}

/**
 * Evaluates every budget/consistency gate against an artifact tree.
 *
 * @param {string} [rootDir] artifact root (defaults to the repository root)
 * @returns {Promise<{ ok: boolean, errors: string[], report: object | undefined }>}
 */
export async function evaluateBudget(rootDir = REPO_ROOT) {
  const errors = [];
  const fail = (message) => {
    errors.push(message);
  };

  /* ---------------------------------------------------------------------- */
  /* prompt.md and guides.json                                               */
  /* ---------------------------------------------------------------------- */
  const promptMd = readText(rootDir, ARTIFACT_PATHS.promptMd);
  const guidesJsonRaw = readText(rootDir, ARTIFACT_PATHS.guidesJson);
  if (promptMd === undefined) fail(`missing artifact: ${ARTIFACT_PATHS.promptMd}`);
  if (guidesJsonRaw === undefined) fail(`missing artifact: ${ARTIFACT_PATHS.guidesJson}`);
  if (promptMd === undefined || guidesJsonRaw === undefined) {
    return { ok: false, errors, report: undefined };
  }
  if (promptMd.charCodeAt(0) === 0xfeff) fail('prompt.md must not start with a BOM');
  if (promptMd.includes('\r')) fail('prompt.md must use LF line endings');
  if (!promptMd.endsWith('\n')) fail('prompt.md must end with exactly one newline');
  const promptText = promptMd.endsWith('\n') ? promptMd.slice(0, -1) : promptMd;
  if (promptText.trim() !== promptText || promptText === '') {
    fail('PROMPT_TEXT must be non-empty and trimmed (no leading/trailing whitespace, exactly one final newline in prompt.md)');
  }

  let guidesDoc;
  try {
    guidesDoc = JSON.parse(guidesJsonRaw);
  } catch (error) {
    fail(`guides.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, errors, report: undefined };
  }
  if (typeof guidesDoc !== 'object' || guidesDoc === null || Array.isArray(guidesDoc)) {
    fail('guides.json must be an object { guides, prompt }');
    return { ok: false, errors, report: undefined };
  }
  if (JSON.stringify(Object.keys(guidesDoc)) !== JSON.stringify(['guides', 'prompt'])) {
    fail('guides.json must have exactly the keys "guides" and "prompt" in this order');
  }
  if (guidesDoc.prompt !== promptText) fail('guides.json prompt must equal the trimmed prompt.md text');
  const guides = guidesDoc.guides;
  if (typeof guides !== 'object' || guides === null || Array.isArray(guides)) {
    fail('guides.json "guides" must be an object keyed by topic');
    return { ok: false, errors, report: undefined };
  }
  const actualTopics = Object.keys(guides);
  if (JSON.stringify(actualTopics) !== JSON.stringify(GUIDE_TOPICS)) {
    fail(
      `GUIDES must contain exactly the 9 topics in SPEC order (${GUIDE_TOPICS.join(', ')}); got (${actualTopics.join(', ')})`,
    );
  }
  const guideTexts = GUIDE_TOPICS.map((topic) => guides[topic]);
  if (guideTexts.some((text) => typeof text !== 'string')) {
    fail('each guide text in guides.json must be a string');
    return { ok: false, errors, report: undefined };
  }

  /* ---------------------------------------------------------------------- */
  /* gates: prompt + guides                                                  */
  /* ---------------------------------------------------------------------- */
  if (promptText.length < 1 || promptText.length > LIMITS.promptChars) {
    fail(`PROMPT_TEXT is ${promptText.length} chars; allowed 1..${LIMITS.promptChars}`);
  }
  const promptTokens = Math.ceil(promptText.length / LIMITS.charsPerToken) + LIMITS.blockOverhead;
  if (promptTokens > LIMITS.promptTokens) {
    fail(`prompt section is ${promptTokens} tokens (ceil(${promptText.length}/4)+4); limit is ${LIMITS.promptTokens}`);
  }
  if (promptText.includes('{{') || promptText.includes('}}')) {
    fail('PROMPT_TEXT must not contain "{{" or "}}" (DSH interpolates {{variable}} in prompt sections)');
  }
  GUIDE_TOPICS.forEach((topic, index) => {
    const text = guideTexts[index];
    if (typeof text !== 'string') return;
    if (text.includes('\r')) fail(`guide "${topic}" must use LF line endings`);
    if (text !== text.trim()) fail(`guide "${topic}" must be trimmed (runtime text has no leading/trailing whitespace)`);
    if (text.length < GUIDE_MIN_CHARS) {
      fail(`guide "${topic}" is ${text.length} chars; minimum is ${GUIDE_MIN_CHARS}`);
    }
    if (text.length > LIMITS.guideChars) {
      fail(`guide "${topic}" is ${text.length} chars; limit is ${LIMITS.guideChars} (default guide_read maxChars is 8000)`);
    }
  });

  /* ---------------------------------------------------------------------- */
  /* skill.generated.ts                                                      */
  /* ---------------------------------------------------------------------- */
  const generatedTs = readText(rootDir, ARTIFACT_PATHS.generatedTs);
  if (generatedTs === undefined) {
    fail(`missing artifact: ${ARTIFACT_PATHS.generatedTs}`);
  } else {
    if (generatedTs.includes('\r')) fail('skill.generated.ts must use LF line endings');
    if (!generatedTs.startsWith(`${GENERATED_HEADER}\n`)) {
      fail(`skill.generated.ts must start with the header "${GENERATED_HEADER}"`);
    }
    if (/from\s+['"]node:fs['"]|require\(\s*['"]node:fs['"]\s*\)/.test(generatedTs)) {
      fail('skill.generated.ts must not read the filesystem');
    }
    if (/\bfrom\s+['"][^'"]+['"]/.test(generatedTs)) {
      fail('skill.generated.ts must be self-contained (no imports)');
    }
    let mod;
    try {
      // Node 26 strips the types; no query string (the `.ts` loader rejects one).
      mod = await import(pathToFileURL(join(rootDir, ...ARTIFACT_PATHS.generatedTs.split('/'))).href);
    } catch (error) {
      fail(`skill.generated.ts cannot be imported as a TS module: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (mod !== undefined) {
      if (JSON.stringify([...mod.GUIDE_TOPICS]) !== JSON.stringify(GUIDE_TOPICS)) {
        fail(`skill.generated.ts GUIDE_TOPICS drifted: got (${[...(mod.GUIDE_TOPICS ?? [])].join(', ')})`);
      }
      if (mod.PROMPT_TEXT !== promptText) fail('skill.generated.ts PROMPT_TEXT must equal prompt.md/prompt');
      for (const topic of GUIDE_TOPICS) {
        if (mod.GUIDES?.[topic] !== guides[topic]) {
          fail(`skill.generated.ts GUIDES["${topic}"] must equal guides.json`);
        }
      }
      if (JSON.stringify(Object.keys(mod.GUIDES ?? {})) !== JSON.stringify(GUIDE_TOPICS)) {
        fail('skill.generated.ts GUIDES must have exactly the 9 topics in SPEC order');
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* side-product DSH SKILL.md + guide copies                                */
  /* ---------------------------------------------------------------------- */
  const skillMdText = readText(rootDir, ARTIFACT_PATHS.skillMd);
  if (skillMdText === undefined) {
    fail(`missing artifact: ${ARTIFACT_PATHS.skillMd}`);
  } else {
    const coreText = readText(rootDir, ARTIFACT_PATHS.coreMd);
    const result = validateSkillMd(skillMdText, coreText === undefined ? {} : { coreText });
    for (const error of result.errors) fail(error);
  }
  for (const topic of GUIDE_TOPICS) {
    const copy = readText(rootDir, `${ARTIFACT_PATHS.dshGuidesDir}/${topic}.md`);
    const expected = `${guides[topic]}\n`;
    if (copy === undefined) fail(`missing DSH guide copy: ${ARTIFACT_PATHS.dshGuidesDir}/${topic}.md`);
    else if (copy !== expected) fail(`DSH guide copy skill/generated/dsh/${SKILL_NAME}/guides/${topic}.md must equal the guide text + one newline`);
  }

  /* ---------------------------------------------------------------------- */
  /* examples                                                                */
  /* ---------------------------------------------------------------------- */
  const examplesDir = join(rootDir, ...ARTIFACT_PATHS.examplesDir.split('/'));
  let exampleTexts = [];
  if (!existsSync(examplesDir)) {
    fail(`missing directory: ${ARTIFACT_PATHS.examplesDir}`);
  } else {
    const names = readdirSync(examplesDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.html'))
      .map((entry) => entry.name)
      .sort();
    const expectedNames = [...EXPECTED_LAYOUT_IDS].map((id) => `${id}.html`).sort();
    if (JSON.stringify(names) !== JSON.stringify(expectedNames)) {
      fail(
        `skill/examples must contain exactly ${EXPECTED_LAYOUT_IDS.length} <layout-id>.html files (one per layout); got (${names.join(', ')})`,
      );
    }
    exampleTexts = names.map((name) => readFileSync(join(examplesDir, name), 'utf8'));
    if (exampleTexts.length !== EXPECTED_LAYOUT_IDS.length) {
      fail(`examples.count must be ${EXPECTED_LAYOUT_IDS.length}; got ${exampleTexts.length}`);
    }
    for (const name of names) {
      const text = readFileSync(join(examplesDir, name), 'utf8');
      if (!text.endsWith('\n') || text.includes('\r')) {
        fail(`skill/examples/${name} must be LF text with exactly one final newline`);
      }
    }
  }

  /* ---------------------------------------------------------------------- */
  /* recompute the report and compare it with budget.json                    */
  /* ---------------------------------------------------------------------- */
  const recomputed = computeBudgetReport({
    promptText,
    guides: GUIDE_TOPICS.map((topic, index) => [topic, guideTexts[index]]),
    skillMdText: skillMdText ?? '',
    exampleTexts,
  });
  const budgetRaw = readText(rootDir, ARTIFACT_PATHS.budgetJson);
  if (budgetRaw === undefined) {
    fail(`missing artifact: ${ARTIFACT_PATHS.budgetJson}`);
  } else {
    const expectedRaw = serializeBudgetReport(recomputed);
    if (budgetRaw !== expectedRaw) {
      let reason = 'content differs';
      try {
        const parsed = JSON.parse(budgetRaw);
        if (JSON.stringify(parsed) !== JSON.stringify(recomputed)) reason = 'recomputed metrics differ';
        else reason = 'bytes/key order/serialization differ';
      } catch {
        reason = 'not valid JSON';
      }
      fail(`skill/generated/budget.json does not match the recomputed report (${reason}); run "node skill/scripts/build.mjs"`);
    }
  }

  return { ok: errors.length === 0, errors, report: recomputed };
}

function usage() {
  return [
    'Usage: node skill/scripts/budget.mjs [--json] [--root <dir>]',
    '',
    '  --json        print the budget report as JSON to stdout (only when all gates pass)',
    '  --root <dir>  evaluate an artifact tree at <dir> instead of the repository root',
    '  -h, --help    show this help',
    '',
    'Exit code 0 = all budget/consistency gates pass, 1 = a gate failed.',
  ].join('\n');
}

function parseArgs(argv) {
  let json = false;
  let rootDir = REPO_ROOT;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--root') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) throw new Error('--root requires a directory');
      rootDir = resolve(process.cwd(), value);
      i += 1;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value === '') throw new Error('--root requires a directory');
      rootDir = resolve(process.cwd(), value);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { json, rootDir, help };
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`skill budget: ${error instanceof Error ? error.message : String(error)}`);
    console.error(usage());
    return 1;
  }
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const result = await evaluateBudget(args.rootDir);
  if (!result.ok) {
    for (const error of result.errors) console.error(`  - ${error}`);
    console.error(`skill budget: FAILED — ${result.errors.length} problem(s)`);
    return 1;
  }
  if (args.json) {
    console.log(JSON.stringify(result.report, null, 2));
    return 0;
  }
  const report = result.report;
  console.log(`skill budget: OK`);
  console.log(
    `  prompt: ${report.prompt.chars} chars, ${report.prompt.bytes} bytes, ${report.prompt.words} words, ${report.prompt.lines} lines, ${report.prompt.tokens} tokens (limit ${LIMITS.promptTokens}; chars limit ${LIMITS.promptChars})`,
  );
  for (const topic of GUIDE_TOPICS) {
    const g = report.guides[topic];
    console.log(`  guide ${topic}: ${g.chars} chars / ${g.bytes} bytes / ${g.tokens} tokens (limit ${LIMITS.guideChars})`);
  }
  console.log(`  skill.md: ${report.skillMd.chars} chars, ${report.skillMd.tokens} tokens`);
  console.log(`  examples: ${report.examples.count} files, ${report.examples.totalChars} chars`);
  console.log(
    `  total: ${report.total.chars} chars, ${report.total.bytes} bytes, ${report.total.tokens} tokens`,
  );
  return 0;
}

function isDirectRun() {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  const self = fileURLToPath(import.meta.url);
  return process.platform === 'win32'
    ? resolve(entry).toLowerCase() === resolve(self).toLowerCase()
    : resolve(entry) === resolve(self);
}

if (isDirectRun()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(`skill budget: ${error instanceof Error && error.stack ? error.stack : String(error)}`);
      process.exitCode = 1;
    },
  );
}
