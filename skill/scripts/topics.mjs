/**
 * Shared constants of the skill build and budget scripts (SPEC §14, T3.1).
 *
 * `GUIDE_TOPICS` is the exact order of the nine guides served by `guide_read`;
 * `EXPECTED_LAYOUT_IDS` mirrors the layout catalog (SPEC §5) for the budget
 * gate. Both are verified against the real artifacts by `packages/verify/src/skill`.
 */

/** The nine guide topics in the order of SPEC §14. */
export const GUIDE_TOPICS = [
  'process',
  'layouts',
  'conventions',
  'style',
  'code-math-diagrams',
  'ingest',
  'export',
  'troubleshooting',
  'free-and-locked',
];

/** The topics that have a handwritten Markdown source under `skill/guides/`; `layouts` is generated. */
export const HANDWRITTEN_TOPICS = GUIDE_TOPICS.filter((topic) => topic !== 'layouts');

/** The generated topic (built from the `@prs/core` layout catalog). */
export const LAYOUTS_TOPIC = 'layouts';

/** Layout ids in catalog (SPEC §5) order — mirrored from `@prs/core` `LAYOUT_IDS`. */
export const EXPECTED_LAYOUT_IDS = [
  'title',
  'section',
  'bullets',
  'two-col',
  'code-walk',
  'code-full',
  'image-focus',
  'image-side',
  'table',
  'comparison',
  'steps',
  'diagram',
  'quote',
  'summary',
  'free',
];

/** Name of the side-product DSH skill (`skill/generated/dsh/<name>/SKILL.md`). */
export const SKILL_NAME = 'presentation-studio';

/** Hard budget limits (task T3.1 §«Контракт» 5). */
export const LIMITS = Object.freeze({
  promptTokens: 2000,
  promptChars: 7984,
  guideChars: 7800,
  charsPerToken: 4,
  blockOverhead: 4,
});

/** Minimum length of a guide text (task T3.1 §«Контракт» 5). */
export const GUIDE_MIN_CHARS = 150;

/** Minimum and maximum `description` length for the DSH skill catalog (DSH truncates at 500). */
export const SKILL_DESCRIPTION_MAX = 500;
