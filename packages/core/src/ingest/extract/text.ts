/**
 * `text` extractor: inline `source.text` as Markdown (ATX headings are
 * recognised). Limits and empty-text checks live in `prepare.ts` (bytes /
 * code units → E501, empty/whitespace → E500); the optional top-level title is
 * the first heading, if any.
 *
 * @module ingest/extract/text
 */

import { findFirstHeading } from '../split.js';
import type { ExtractedText } from './common.js';

export function extractInlineText(text: string): ExtractedText {
  const heading = findFirstHeading(text);
  return heading === undefined ? { text, markdown: true } : { text, markdown: true, title: heading };
}
