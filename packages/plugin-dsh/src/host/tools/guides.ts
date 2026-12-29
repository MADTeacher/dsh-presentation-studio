/**
 * Guides and prompt text of Presentation Studio (SPEC §14, T3.1).
 *
 * The texts are generated from `skill/` by `node skill/scripts/build.mjs` into
 * `./skill.generated.js`: the prompt section is the trimmed
 * `skill/SKILL.core.md`; the nine guides come from `skill/guides/*` (the
 * `layouts` guide and `skill/examples/*` are generated from the `@prs/core`
 * layout catalog). Nothing here reads the filesystem, so `guide_read` and the
 * prompt section stay deterministic and bundle-safe.
 *
 * Guide texts are English (Q-11); tool error messages stay Russian (like core).
 *
 * @module host/tools/guides
 */

import { HostError, PRS_ERROR_CODES } from '../errors.js';
import { GUIDE_TOPICS, GUIDES, PROMPT_TEXT } from './skill.generated.js';
import type { GuideTopic } from './skill.generated.js';

/** The nine guide topics in the order of SPEC §14. */
export { GUIDE_TOPICS, GUIDES, PROMPT_TEXT };

export type { GuideTopic } from './skill.generated.js';

/** Result of `guide_read` / `readGuide`: the returned text, its length and whether it was cut. */
export interface GuideResult {
  readonly topic: GuideTopic;
  readonly text: string;
  readonly chars: number;
  readonly truncated: boolean;
}

/** Narrowing helper for the nine known guide topics. */
export function isGuideTopic(value: string): value is GuideTopic {
  return (GUIDE_TOPICS as readonly string[]).includes(value);
}

/**
 * Reads a guide by topic. An unknown topic throws `HostError('E404')` (the tool
 * converts it to an envelope). When the text is longer than `maxChars`, it is
 * cut to `maxChars` characters including the trailing `…` and `truncated` is
 * `true`; `chars` is always the length of the returned text.
 */
export function readGuide(topic: string, maxChars: number): GuideResult {
  if (!isGuideTopic(topic)) {
    throw new HostError(PRS_ERROR_CODES.GUIDE_NOT_FOUND, `гайд «${topic}» не найден; доступные темы: ${GUIDE_TOPICS.join(', ')}`, {
      topic,
      available: [...GUIDE_TOPICS],
    });
  }
  const full = GUIDES[topic];
  if (full.length > maxChars) {
    const text = `${full.slice(0, Math.max(0, maxChars - 1))}…`;
    return { topic, text, chars: text.length, truncated: true };
  }
  return { topic, text: full, chars: full.length, truncated: false };
}
