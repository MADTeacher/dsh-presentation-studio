/**
 * PDF export (SPEC §8; T1.5a engine; SPIKE-03): one page per slide, built from the
 * compiled **static** render (`compiled.slides[].staticHtml`) through
 * `engine.pdf(htmls)`. The engine sets `@page { size: 1920px 1080px; margin: 0 }`,
 * `preferCSSPageSize`, `printBackground` and a page break after every slide.
 *
 * Fragments are visible in print: `staticHtml` does not load reveal.css, and the
 * print style below pins `.fragment` to `opacity: 1; transform: none; visibility:
 * visible` explicitly (the task contract, T1.6 a2). Notes are not part of the static
 * render; `.notes` is hidden defensively.
 *
 * `theme/tokens.css` of the deck is re-applied as a normalized `.prs-slide` override
 * before the slide's own `<style>`, so the PDF reflects the deck tokens even when
 * `compileDeck` was called without `deckTokens` (and `:root` overrides win the cascade,
 * ADR-06 §3).
 *
 * @module export/pdf
 */

import { countPdfPages, type RenderEngine } from '../engine/index.js';
import { PresentationError } from '../errors.js';
import { normalizeTokensCss } from '../theme.js';

/** Print-only rules of the export PDF (fragments visible, notes hidden). */
export const PRINT_CSS = `.fragment { opacity: 1 !important; transform: none !important; visibility: visible !important; }
.notes { display: none !important; }`;

export interface PreparePdfHtmlOptions {
  /** Raw `theme/tokens.css` of the deck — normalized and appended after the static layers. */
  readonly deckTokensCss?: string | undefined;
}

function insertBefore(haystack: string, needle: string, block: string): string | undefined {
  const index = haystack.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) return undefined;
  return `${haystack.slice(0, index)}${block}\n${haystack.slice(index)}`;
}

function insertBeforeHeadEnd(html: string, block: string): string {
  return insertBefore(html, '</head>', block) ?? `${block}\n${html}`;
}

/**
 * Adds the export print style and the deck-token override to a static slide document.
 * The token override goes before `<style id="prs-slide-style">` (free slide CSS keeps
 * the last word on its own rules, ADR-06 §4); the print style goes last in `<head>`.
 */
export function preparePdfHtml(staticHtml: string, options: PreparePdfHtmlOptions = {}): string {
  let html = staticHtml;
  const deckTokens = options.deckTokensCss?.trim() ?? '';
  if (deckTokens !== '') {
    const style = `<style id="prs-export-deck-tokens">\n${normalizeTokensCss(deckTokens)}\n</style>`;
    const beforeSlideStyle = insertBefore(html, '<style id="prs-slide-style">', style);
    html = beforeSlideStyle ?? insertBeforeHeadEnd(html, style);
  }
  const print = `<style id="prs-export-print">\n${PRINT_CSS}\n</style>`;
  return insertBeforeHeadEnd(html, print);
}

export interface ExportPdfInput {
  readonly engine: RenderEngine;
  /** `staticHtml` of every exported slide, in deck order. */
  readonly slides: readonly string[];
  /** Raw `theme/tokens.css` of the deck (optional). */
  readonly deckTokensCss?: string | undefined;
}

export interface ExportPdfResult {
  readonly pdf: Buffer;
  /** Pages counted in the PDF bytes (`/Type /Page`); must equal the number of slides. */
  readonly pages: number;
  /** Number of slides that were laid out (one page each is expected). */
  readonly slides: number;
}

/**
 * Renders the slides to one PDF via `engine.pdf()` and counts its pages. Throws
 * `E303` when the page count differs from the number of slides (SPIKE-03 §8.6).
 */
export async function exportPdf(input: ExportPdfInput): Promise<ExportPdfResult> {
  if (input.slides.length === 0) {
    throw new PresentationError({ code: 'E302', message: 'PDF: нет слайдов для экспорта' });
  }
  const htmls = input.slides.map((html) => preparePdfHtml(html, { deckTokensCss: input.deckTokensCss }));
  const pdf = await input.engine.pdf(htmls);
  const pages = countPdfPages(pdf);
  if (pages !== input.slides.length) {
    throw new PresentationError({
      code: 'E303',
      message: `PDF получился из ${pages} страниц, а слайдов ${input.slides.length} — экспорт остановлен`,
      details: { pages, slides: input.slides.length },
    });
  }
  return { pdf, pages, slides: input.slides.length };
}
