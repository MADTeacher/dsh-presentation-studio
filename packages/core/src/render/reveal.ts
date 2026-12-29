/**
 * `render('reveal')` — one `<section>` of the show markup (SPEC §6, §9; SPIKE-04):
 * `<section class="prs-slide" data-id data-layout [data-transition]>` + the
 * transformed body + `<aside class="notes">` (markdown is left to `notes.js`).
 * Fragments are already `class="fragment" data-fragment-index="N"` in the body
 * (see `transformSlide`); slots stay plain `data-slot` elements — reveal only
 * scales the 1920×1080 canvas, it never wraps slots.
 *
 * `data-transition` is the effective transition (T1.9 п.4, SPEC §2.1):
 * `slide.transition ?? deck.transition`. When neither is set the attribute is
 * omitted and reveal.js uses the runtime config default (`slide`).
 *
 * @module render/reveal
 */

import type { LoadedSlide } from '../deck.js';
import { escapeAttr, escapeHtml } from '../content.js';
import { slideStyle, type RenderOptions } from './static.js';

export interface RevealOptions extends RenderOptions {
  /** Wrap the body into the `.prs-slide` canvas box (default `true`). */
  readonly canvas?: boolean;
  /**
   * Deck default transition (`deck.yaml: transition`). A slide's own `transition`
   * wins; without either value no `data-transition` attribute is emitted.
   */
  readonly deckTransition?: string | undefined;
}

/** `<aside class="notes">` with escaped notes; omitted when the slide has none. */
export function notesAside(notes: string): string {
  if (notes.trim() === '') return '';
  return `<aside class="notes">\n${escapeHtml(notes.trim())}\n</aside>`;
}

/**
 * Effective transition of a slide: its own `transition`, otherwise the deck
 * default (`deck.yaml`). `undefined` → the attribute is omitted (reveal.js uses
 * the runtime config default, `slide`).
 */
export function effectiveTransition(slide: LoadedSlide, deckTransition?: string): string | undefined {
  return slide.transition ?? deckTransition;
}

/** Attributes of the `<section>`: `data-id`, `data-layout`, optional `data-transition`. */
export function sectionAttrs(slide: LoadedSlide, canvas = true, deckTransition?: string): string {
  const parts = [`${canvas ? 'class="prs-slide" ' : ''}data-id="${escapeHtml(slide.id)}"`, `data-layout="${escapeHtml(slide.layout)}"`];
  const transition = effectiveTransition(slide, deckTransition);
  if (transition !== undefined) parts.push(`data-transition="${escapeAttr(transition)}"`);
  return parts.join(' ');
}

/** The `<section>` of one slide for the reveal export. */
export function renderRevealSection(slide: LoadedSlide, body: string, options: RevealOptions = {}): string {
  const style = slideStyle(slide, options.style);
  const lines = [`<section ${sectionAttrs(slide, options.canvas !== false, options.deckTransition)}>`, body.trim()];
  if (style.trim() !== '') lines.push(`<style>\n${style.trim()}\n</style>`);
  const notes = notesAside(slide.notes);
  if (notes) lines.push(notes);
  lines.push('</section>', '');
  return lines.join('\n');
}
