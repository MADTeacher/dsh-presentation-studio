/**
 * Token/size report shared by `build.mjs` (writes `skill/generated/budget.json`)
 * and `budget.mjs` (recomputes it and gates the result).
 *
 * The estimate mirrors DSH `token-meter` (`@deepseek-ai/dsh-token-meter`):
 * `CHARS_PER_TOKEN = 4`, a text block costs `ceil(chars / 4) + 4`
 * (`BLOCK_OVERHEAD`). Guides are reported without the block overhead.
 */
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';

import { LIMITS } from './topics.mjs';

/** SHA-256 hex digest of the UTF-8 bytes of `text`. */
export function sha256Hex(text) {
  return createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

/** Number of UTF-8 bytes of `text`. */
export function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

/** Number of whitespace-separated words (tokens split on spaces and newlines). */
export function countWords(text) {
  const trimmed = text.trim();
  return trimmed === '' ? 0 : trimmed.split(/\s+/).length;
}

/** Number of lines, not counting a trailing empty line after the final `\n`. */
export function countLines(text) {
  if (text === '') return 0;
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  return body.split('\n').length;
}

/** DSH prompt-section estimate: `ceil(chars / 4) + 4`. */
export function promptTokens(chars) {
  return Math.ceil(chars / LIMITS.charsPerToken) + LIMITS.blockOverhead;
}

/** Informative guide estimate: `ceil(chars / 4)`. */
export function guideTokens(chars) {
  return Math.ceil(chars / LIMITS.charsPerToken);
}

/** Metrics of the prompt section text (`prompt` block of `budget.json`). */
export function promptMetrics(text) {
  return {
    chars: text.length,
    bytes: utf8Bytes(text),
    words: countWords(text),
    lines: countLines(text),
    tokens: promptTokens(text.length),
    sha256: sha256Hex(text),
  };
}

/** Metrics of one guide or of the side-product `SKILL.md` (no words/lines). */
export function documentMetrics(text) {
  return {
    chars: text.length,
    bytes: utf8Bytes(text),
    tokens: guideTokens(text.length),
    sha256: sha256Hex(text),
  };
}

/**
 * Builds the full budget report in the fixed key order of the T3.1 contract.
 *
 * @param {object} input
 * @param {string} input.promptText   trimmed core text (`PROMPT_TEXT`)
 * @param {ReadonlyArray<readonly [string, string]>} input.guides  `[topic, text]` in SPEC order
 * @param {string} input.skillMdText  full side-product `SKILL.md` (frontmatter included)
 * @param {ReadonlyArray<string>} input.exampleTexts  contents of `skill/examples/*.html`
 */
export function computeBudgetReport({ promptText, guides, skillMdText, exampleTexts }) {
  const prompt = promptMetrics(promptText);
  const guideReports = {};
  let chars = prompt.chars;
  let bytes = prompt.bytes;
  let tokens = prompt.tokens;
  for (const [topic, text] of guides) {
    const metrics = documentMetrics(text);
    guideReports[topic] = metrics;
    chars += metrics.chars;
    bytes += metrics.bytes;
    tokens += metrics.tokens;
  }
  return {
    version: 1,
    limits: {
      promptTokens: LIMITS.promptTokens,
      promptChars: LIMITS.promptChars,
      guideChars: LIMITS.guideChars,
      charsPerToken: LIMITS.charsPerToken,
      blockOverhead: LIMITS.blockOverhead,
    },
    prompt,
    guides: guideReports,
    skillMd: documentMetrics(skillMdText),
    examples: {
      count: exampleTexts.length,
      totalChars: exampleTexts.reduce((sum, text) => sum + text.length, 0),
    },
    total: { chars, bytes, tokens },
  };
}

/** Deterministic `budget.json` text: `JSON.stringify(report, null, 2) + "\n"`. */
export function serializeBudgetReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`;
}
