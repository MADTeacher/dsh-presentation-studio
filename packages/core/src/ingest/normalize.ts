/**
 * Text normalization of ingest (T3.3 §5.1).
 *
 * Deterministic and idempotent: BOM is dropped, NULs removed, CRLF/CR become
 * LF, trailing spaces/tabs are trimmed on every line (inner indentation of
 * code and lists is kept), runs of 3+ newlines collapse to one blank line and
 * the whole text is trimmed at both ends.
 *
 * @module ingest/normalize
 */

export function normalizeExtractedText(text: string): string {
  return text
    .replace(/^\uFEFF+/, '')
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
