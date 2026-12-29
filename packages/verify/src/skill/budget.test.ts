/**
 * T3.1 — skill budget gates and consistency of the generated artifacts.
 *
 * Covers: PROMPT_TEXT <= 7984 chars and ceil(chars/4)+4 <= 2000 tokens with no
 * `{{`/`}}`; each of the 9 guides 150..7800 chars; GUIDE_TOPICS/TEXT in SPEC
 * order; `budget.json` equal to an INDEPENDENT recomputation (chars, bytes,
 * words, lines, tokens, sha256, key order); `node skill/scripts/budget.mjs`
 * exit codes; and failure of a temp copy with an oversized guide or prompt
 * (real files are never modified). `--root` evaluates the temp copy.
 */
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { GUIDE_TOPICS, GUIDES, PROMPT_TEXT } from '@madteacher/dsh-presentation-studio/tools';

import {
  ARTIFACTS,
  BUDGET_SCRIPT,
  GUIDE_CHARS_LIMIT,
  GUIDE_MIN_CHARS,
  GUIDE_TOPICS_SPEC,
  LAYOUT_IDS_SPEC,
  PROMPT_CHARS_LIMIT,
  PROMPT_TOKENS_LIMIT,
  REPO_ROOT,
  makeTempDir,
  readJsonFile,
  removeDir,
  runNode,
  sha256Hex,
  utf8Bytes,
  type BudgetReport,
  type GuidesJson,
  type MetricBlock,
} from './helpers';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });

interface BudgetModule {
  evaluateBudget(rootDir?: string): Promise<{ ok: boolean; errors: string[]; report?: BudgetReport }>;
  validateSkillMd(text: string, options?: { coreText?: string }): { ok: boolean; errors: string[] };
}

const tempDirs: string[] = [];
let budgetModule: BudgetModule;

function newTemp(prefix: string): string {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

/** Copies every artifact `budget.mjs` reads (plus sources it checks) into `dest`. */
function copyArtifactTree(dest: string): void {
  const copy = (rel: string): void => {
    const from = join(REPO_ROOT, ...rel.split('/'));
    const to = join(dest, ...rel.split('/'));
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  };
  copy(ARTIFACTS.coreMd);
  copy('skill/generated');
  copy(ARTIFACTS.examplesDir);
  copy('packages/plugin-dsh/generated');
  copy(ARTIFACTS.generatedTs);
}

/** Independent recomputation of the full report (does not import skill/scripts/report.mjs). */
function expectedReport(): BudgetReport {
  const prompt = PROMPT_TEXT;
  const guideEntries = GUIDE_TOPICS_SPEC.map((topic) => [topic, GUIDES[topic]!] as const);
  const skillMdText = readFileSync(join(REPO_ROOT, ...ARTIFACTS.skillMd.split('/')), 'utf8');
  const exampleTexts = LAYOUT_IDS_SPEC.map((id) =>
    readFileSync(join(REPO_ROOT, ...ARTIFACTS.examplesDir.split('/'), `${id}.html`), 'utf8'),
  );

  const promptBlock = {
    chars: prompt.length,
    bytes: utf8Bytes(prompt),
    words: prompt.trim() === '' ? 0 : prompt.trim().split(/\s+/).length,
    lines: prompt.replace(/\n$/, '').split('\n').length,
    tokens: Math.ceil(prompt.length / 4) + 4,
    sha256: sha256Hex(prompt),
  };
  const guideBlocks: Record<string, MetricBlock> = {};
  let chars = promptBlock.chars;
  let bytes = promptBlock.bytes;
  let tokens = promptBlock.tokens;
  for (const [topic, text] of guideEntries) {
    const block: MetricBlock = {
      chars: text.length,
      bytes: utf8Bytes(text),
      tokens: Math.ceil(text.length / 4),
      sha256: sha256Hex(text),
    };
    guideBlocks[topic] = block;
    chars += block.chars;
    bytes += block.bytes;
    tokens += block.tokens;
  }
  return {
    version: 1,
    limits: { promptTokens: 2000, promptChars: 7984, guideChars: 7800, charsPerToken: 4, blockOverhead: 4 },
    prompt: promptBlock,
    guides: guideBlocks,
    skillMd: {
      chars: skillMdText.length,
      bytes: utf8Bytes(skillMdText),
      tokens: Math.ceil(skillMdText.length / 4),
      sha256: sha256Hex(skillMdText),
    },
    examples: { count: exampleTexts.length, totalChars: exampleTexts.reduce((sum, text) => sum + text.length, 0) },
    total: { chars, bytes, tokens },
  };
}

beforeEach(async () => {
  if (budgetModule === undefined) {
    budgetModule = (await import(pathToFileURL(BUDGET_SCRIPT).href)) as unknown as BudgetModule;
  }
});

afterAll(() => {
  for (const dir of tempDirs.splice(0)) removeDir(dir);
});

describe('skill budget: prompt section', () => {
  it('is within 1..7984 chars and ceil(chars/4)+4 <= 2000 tokens, with no {{ or }}', () => {
    expect(PROMPT_TEXT.length).toBeGreaterThanOrEqual(1);
    expect(PROMPT_TEXT.length).toBeLessThanOrEqual(PROMPT_CHARS_LIMIT);
    const tokens = Math.ceil(PROMPT_TEXT.length / 4) + 4;
    expect(tokens).toBeLessThanOrEqual(PROMPT_TOKENS_LIMIT);
    expect(PROMPT_TEXT).not.toContain('{{');
    expect(PROMPT_TEXT).not.toContain('}}');
    // Target of the task: 1000-1600 tokens (not "the bigger the better").
    expect(tokens).toBeGreaterThanOrEqual(1000);
    expect(tokens).toBeLessThanOrEqual(1600);
  });

  it('PROMPT_TEXT is the trimmed core: SKILL.core.md == PROMPT_TEXT + "\\n"', () => {
    const core = readFileSync(join(REPO_ROOT, ...ARTIFACTS.coreMd.split('/')), 'utf8');
    expect(core.replace(/\r\n?/g, '\n').trim()).toBe(PROMPT_TEXT);
    expect(core.endsWith('\n')).toBe(true);
    expect(PROMPT_TEXT.trim()).toBe(PROMPT_TEXT);
  });
});

describe('skill budget: guides and topic order', () => {
  it('GUIDE_TOPICS is exactly the nine SPEC topics in order', () => {
    expect([...GUIDE_TOPICS]).toEqual([...GUIDE_TOPICS_SPEC]);
    expect(GUIDE_TOPICS).toHaveLength(9);
    expect(Object.keys(GUIDES)).toEqual([...GUIDE_TOPICS_SPEC]);
  });

  it('each guide is non-empty, trimmed, 150..7800 chars and fits the default guide_read limit (8000)', () => {
    for (const topic of GUIDE_TOPICS_SPEC) {
      const text = GUIDES[topic];
      expect(typeof text, topic).toBe('string');
      expect(text.length, topic).toBeGreaterThanOrEqual(GUIDE_MIN_CHARS);
      expect(text.length, topic).toBeLessThanOrEqual(GUIDE_CHARS_LIMIT);
      expect(text.length, topic).toBeLessThan(8000);
      expect(text.trim(), topic).toBe(text);
      expect(text.includes('\r'), topic).toBe(false);
      expect(text.startsWith('# '), topic).toBe(true);
    }
  });

  it('GUIDES and PROMPT_TEXT equal guides.json and prompt.md, and old temporary texts are gone', () => {
    const doc = readJsonFile<GuidesJson>(join(REPO_ROOT, ...ARTIFACTS.guidesJson.split('/')));
    const promptMd = readFileSync(join(REPO_ROOT, ...ARTIFACTS.promptMd.split('/')), 'utf8');
    expect(Object.keys(doc)).toEqual(['guides', 'prompt']);
    expect(Object.keys(doc.guides)).toEqual([...GUIDE_TOPICS_SPEC]);
    expect(doc.prompt).toBe(PROMPT_TEXT);
    expect(promptMd).toBe(`${PROMPT_TEXT}\n`);
    for (const topic of GUIDE_TOPICS_SPEC) {
      expect(doc.guides[topic], topic).toBe(GUIDES[topic]);
    }
    // The T2.2 temporary texts were one short paragraph each; the new guides are real.
    const oldIngest = "Ingest is delivered in stage 3: ingest_prepare, ingest_read and outline_write currently return E405. Until then, work from text the user pastes or from a short plan you agree in the conversation, then create slides with slide_create and slide_patch. Do not invent an ingestId or write build/ingest files by hand.";
    expect(GUIDES.ingest).not.toBe(oldIngest);
    for (const topic of GUIDE_TOPICS_SPEC) {
      expect(GUIDES[topic].length, topic).toBeGreaterThan(2000);
    }
    expect(PROMPT_TEXT).not.toContain("guide_read('process') for the workflow and guide_read('layouts') before choosing layouts. Make deck changes only through these tools");
  });
});

describe('skill budget: budget.json equals an independent recomputation', () => {
  it('matches chars/bytes/words/lines/tokens/sha256, key order and fixed limits', () => {
    const raw = readFileSync(join(REPO_ROOT, ...ARTIFACTS.budgetJson.split('/')), 'utf8');
    const report = JSON.parse(raw) as BudgetReport;
    const expected = expectedReport();
    expect(report).toEqual(expected);
    // Serialization is exact: fixed key order, 2-space indentation, one final newline.
    expect(raw).toBe(`${JSON.stringify(expected, null, 2)}\n`);
    expect(Object.keys(report)).toEqual(['version', 'limits', 'prompt', 'guides', 'skillMd', 'examples', 'total']);
    expect(Object.keys(report.limits)).toEqual(['promptTokens', 'promptChars', 'guideChars', 'charsPerToken', 'blockOverhead']);
    expect(Object.keys(report.prompt)).toEqual(['chars', 'bytes', 'words', 'lines', 'tokens', 'sha256']);
    expect(Object.keys(report.guides)).toEqual([...GUIDE_TOPICS_SPEC]);
    expect(Object.keys(report.skillMd)).toEqual(['chars', 'bytes', 'tokens', 'sha256']);
    expect(Object.keys(report.examples)).toEqual(['count', 'totalChars']);
    expect(Object.keys(report.total)).toEqual(['chars', 'bytes', 'tokens']);
    for (const topic of GUIDE_TOPICS_SPEC) {
      expect(Object.keys(report.guides[topic]!), topic).toEqual(['chars', 'bytes', 'tokens', 'sha256']);
    }
    expect(report.limits).toEqual({
      promptTokens: PROMPT_TOKENS_LIMIT,
      promptChars: PROMPT_CHARS_LIMIT,
      guideChars: GUIDE_CHARS_LIMIT,
      charsPerToken: 4,
      blockOverhead: 4,
    });
    expect(report.examples.count).toBe(15);
    // T3.6: the table example gained a one-line caption `<p data-slot="caption">…</p>` (+60 chars: 59 + newline).
    expect(report.examples.totalChars).toBe(5234);
    expect(report.total.chars).toBe(report.prompt.chars + Object.values(report.guides).reduce((sum, g) => sum + g.chars, 0));
    expect(report.total.tokens).toBe(report.prompt.tokens + Object.values(report.guides).reduce((sum, g) => sum + g.tokens, 0));
    expect(report.prompt.tokens).toBeLessThanOrEqual(2000);
  });
});

describe('skill budget: budget.mjs CLI and --root', () => {
  it('exits 0 and prints the report with --json; human mode reports limits', () => {
    const json = runNode(BUDGET_SCRIPT, ['--json']);
    expect(json.status, json.stderr).toBe(0);
    expect(json.stderr).toBe('');
    expect(JSON.parse(json.stdout)).toEqual(expectedReport());

    const human = runNode(BUDGET_SCRIPT, []);
    expect(human.status, human.stderr).toBe(0);
    expect(human.stdout).toContain('skill budget: OK');
    expect(human.stdout).toContain('prompt:');
    expect(human.stdout).toContain('limit 2000');
    for (const topic of GUIDE_TOPICS_SPEC) expect(human.stdout).toContain(`guide ${topic}:`);

    const help = runNode(BUDGET_SCRIPT, ['--help']);
    expect(help.status).toBe(0);
    const unknown = runNode(BUDGET_SCRIPT, ['--bogus']);
    expect(unknown.status).toBe(1);
  });

  it('evaluates a temp copy via --root and --eval functions', async () => {
    const tmp = newTemp('prs-skill-budget-ok-');
    copyArtifactTree(tmp);
    const result = await budgetModule.evaluateBudget(tmp);
    expect(result.ok, result.errors.join('; ')).toBe(true);
    expect(result.errors).toEqual([]);
    const cli = runNode(BUDGET_SCRIPT, ['--json', '--root', tmp]);
    expect(cli.status, cli.stderr).toBe(0);
    expect(JSON.parse(cli.stdout)).toEqual(expectedReport());
  });

  it('fails (exit 1, no JSON) on a temp copy with an oversized guide and on a temp copy with an oversized prompt', async () => {
    // 1) Guide overflow: process becomes 8000 chars (limit 7800).
    const guideTmp = newTemp('prs-skill-budget-guide-');
    copyArtifactTree(guideTmp);
    const guidesPath = join(guideTmp, ...ARTIFACTS.guidesJson.split('/'));
    const doc = readJsonFile<GuidesJson>(guidesPath);
    writeFileSync(
      guidesPath,
      `${JSON.stringify({ guides: { ...doc.guides, process: 'x'.repeat(8000) }, prompt: doc.prompt }, null, 2)}\n`,
      'utf8',
    );
    const guideEval = await budgetModule.evaluateBudget(guideTmp);
    expect(guideEval.ok).toBe(false);
    expect(guideEval.errors.some((error) => error.includes('guide "process"') && error.includes('8000') && error.includes('7800'))).toBe(true);
    const guideCli = runNode(BUDGET_SCRIPT, ['--json', '--root', guideTmp]);
    expect(guideCli.status).toBe(1);
    expect(guideCli.stdout).toBe('');
    expect(guideCli.stderr).toContain('guide "process"');
    expect(guideCli.stderr).toContain('FAILED');

    // 2) Prompt overflow: 8000 chars / 2004 tokens (limits 7984 / 2000) and {{ placeholder.
    const promptTmp = newTemp('prs-skill-budget-prompt-');
    copyArtifactTree(promptTmp);
    const bigPrompt = `${'word '.repeat(1599)}${'{{x}}'}`;
    expect(bigPrompt.length).toBeGreaterThan(7984);
    writeFileSync(join(promptTmp, ...ARTIFACTS.promptMd.split('/')), `${bigPrompt}\n`, 'utf8');
    const promptGuidesPath = join(promptTmp, ...ARTIFACTS.guidesJson.split('/'));
    const promptDoc = readJsonFile<GuidesJson>(promptGuidesPath);
    writeFileSync(
      promptGuidesPath,
      `${JSON.stringify({ guides: promptDoc.guides, prompt: bigPrompt }, null, 2)}\n`,
      'utf8',
    );
    const promptEval = await budgetModule.evaluateBudget(promptTmp);
    expect(promptEval.ok).toBe(false);
    expect(promptEval.errors.some((error) => error.includes('PROMPT_TEXT is') && error.includes('7984'))).toBe(true);
    expect(promptEval.errors.some((error) => error.includes('tokens') && error.includes('2000'))).toBe(true);
    expect(promptEval.errors.some((error) => error.includes('{{'))).toBe(true);
    const promptCli = runNode(BUDGET_SCRIPT, ['--json', '--root', promptTmp]);
    expect(promptCli.status).toBe(1);
    expect(promptCli.stdout).toBe('');
    expect(promptCli.stderr).toContain('PROMPT_TEXT is');
  });

  it('fails on a temp copy with a stale budget.json or a missing DSH guide copy', async () => {
    const tmp = newTemp('prs-skill-budget-stale-');
    copyArtifactTree(tmp);
    const budgetPath = join(tmp, ...ARTIFACTS.budgetJson.split('/'));
    writeFileSync(budgetPath, `${readFileSync(budgetPath, 'utf8').replace('"chars": ', '"chars": 1')}`, 'utf8');
    const stale = await budgetModule.evaluateBudget(tmp);
    expect(stale.ok).toBe(false);
    expect(stale.errors.some((error) => error.includes('budget.json'))).toBe(true);

    // Restore the budget and remove one DSH guide copy.
    copyArtifactTree(tmp);
    rmSync(join(tmp, ...ARTIFACTS.dshGuidesDir.split('/'), 'export.md'));
    const missing = await budgetModule.evaluateBudget(tmp);
    expect(missing.ok).toBe(false);
    expect(missing.errors.some((error) => error.includes('missing DSH guide copy') && error.includes('export.md'))).toBe(true);
  });
});

describe('skill budget: DSH SKILL.md validation', () => {
  const skillMd = readFileSync(join(REPO_ROOT, ...ARTIFACTS.skillMd.split('/')), 'utf8');
  const coreText = readFileSync(join(REPO_ROOT, ...ARTIFACTS.coreMd.split('/')), 'utf8').replace(/\r\n?/g, '\n').trim();

  it('accepts the real SKILL.md and rejects invalid name, description, whenToUse, encoding and body', () => {
    expect(budgetModule.validateSkillMd(skillMd, { coreText })).toMatchObject({ ok: true, errors: [] });

    const badName = skillMd.replace('name: presentation-studio', 'name: Presentation_Studio');
    expect(budgetModule.validateSkillMd(badName, { coreText }).errors.join(' ')).toContain('name');

    const longDescription = skillMd.replace(/^description: ".*"$/m, `description: "${'d'.repeat(501)}"`);
    expect(budgetModule.validateSkillMd(longDescription, { coreText }).errors.join(' ')).toContain('description');

    const noWhenToUse = skillMd.replace(/^whenToUse: .*$/m, '');
    expect(budgetModule.validateSkillMd(noWhenToUse, { coreText }).errors.join(' ')).toContain('whenToUse');

    expect(budgetModule.validateSkillMd(`\uFEFF${skillMd}`, { coreText }).errors.join(' ')).toContain('BOM');
    expect(budgetModule.validateSkillMd(skillMd.replace(/\n/g, '\r\n'), { coreText }).errors.join(' ')).toContain('LF');

    const legacy = skillMd.replace('whenToUse:', 'disableModelInvocation: true\nwhenToUse:');
    expect(budgetModule.validateSkillMd(legacy, { coreText }).errors.join(' ')).toContain('disableModelInvocation');

    const noFrontmatter = skillMd.slice(skillMd.indexOf('\n---\n') + 5).trim();
    expect(budgetModule.validateSkillMd(noFrontmatter, { coreText }).ok).toBe(false);

    const bodyWithoutCore = `${skillMd.slice(0, skillMd.indexOf('\n---\n') + 5)}\n\n## Guides\n\n- \`guides/process.md\`\n`;
    const coreError = budgetModule.validateSkillMd(bodyWithoutCore, { coreText }).errors.join(' ');
    expect(coreError).toContain('SKILL.core.md');
  });
});
