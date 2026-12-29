/*
 * CodeMirror 6 theme + syntax highlight for the Presentation Studio editor
 * (T4.1). Colors come ONLY from the DSH alias tokens; no
 * literal colors and no font families beyond a system monospace stack. The
 * light/dark theme of DSH is followed through the tokens at runtime.
 *
 * `EditorView.theme` and `HighlightStyle` only create style objects here; the
 * DOM work happens when the lazily loaded mount module creates the view.
 */
import { EditorView } from '@codemirror/view';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';

const BG_BASE = 'var(--dsw-alias-bg-base)';
const BG_LAYER_1 = 'var(--dsw-alias-bg-layer-1)';
const BG_LAYER_2 = 'var(--dsw-alias-bg-layer-2)';
const BG_OVERLAY = 'var(--dsw-alias-bg-overlay)';
const BORDER_1 = 'var(--dsw-alias-border-l1)';
const BORDER_2 = 'var(--dsw-alias-border-l2)';
const BRAND = 'var(--dsw-alias-brand-primary)';
const LABEL = 'var(--dsw-alias-label-primary)';
const LABEL_2 = 'var(--dsw-alias-label-secondary)';
const ERROR = 'var(--dsw-alias-state-error-primary)';
const WARN = 'var(--dsw-alias-state-warn-primary)';
/*
 * T5.5 M2 — TEXT colours on the live DSH light theme. `state-*-primary` cannot be
 * used as text directly: on white the live success token is 2.28:1, warn 2.15:1,
 * error 4.50:1 (borderline) and idle 1.48:1. Text accents are mixed
 * with `label-primary` exactly like DSH's own presence text
 * (`color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-label-primary))`):
 * the mixes below are 6.3–8.2:1 on white. `state-idle-primary` is never a text colour.
 * The raw tokens stay only in non-text properties (underline, gutter bar, border).
 */
const ERROR_TEXT = 'color-mix(in srgb, var(--dsw-alias-state-error-primary) 65%, var(--dsw-alias-label-primary))';
const WARN_TEXT = 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 50%, var(--dsw-alias-label-primary))';
const SUCCESS_TEXT = 'color-mix(in srgb, var(--dsw-alias-state-success-primary) 50%, var(--dsw-alias-label-primary))';

/** System monospace stack (not a color; `--prs-font-code` lives inside the canvas Shadow DOM only). */
const MONO = "ui-monospace, SFMono-Regular, Consolas, 'Courier New', monospace";

export const prsTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      backgroundColor: BG_BASE,
      color: LABEL,
      fontSize: '12px',
    },
    '&.cm-focused': {
      outline: 'none',
    },
    '.cm-scroller': {
      fontFamily: MONO,
      lineHeight: '1.55',
      overflow: 'auto',
    },
    '.cm-content': {
      caretColor: LABEL,
      padding: '8px 0',
    },
    '.cm-line': {
      padding: '0 10px 0 6px',
    },
    '.cm-gutters': {
      backgroundColor: BG_LAYER_1,
      color: LABEL_2,
      borderRight: '1px solid ' + BORDER_1,
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 8px 0 10px',
      minWidth: '34px',
    },
    '.cm-activeLine': {
      backgroundColor: BG_LAYER_2,
    },
    '.cm-activeLineGutter': {
      backgroundColor: BG_LAYER_2,
      color: LABEL,
    },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: BRAND,
    },
    '.cm-selectionBackground': {
      opacity: '0.35',
    },
    '.cm-cursor, .cm-dropCursor': {
      borderLeftColor: LABEL,
    },
    '.cm-panels': {
      backgroundColor: BG_LAYER_2,
      color: LABEL,
      borderColor: BORDER_1,
    },
    '.cm-panels.cm-panels-top': {
      borderBottom: '1px solid ' + BORDER_1,
    },
    '.cm-panels.cm-panels-bottom': {
      borderTop: '1px solid ' + BORDER_1,
    },
    '.cm-panel.cm-search': {
      padding: '6px 8px',
      backgroundColor: BG_LAYER_2,
      color: LABEL,
      fontFamily: 'inherit',
      fontSize: '12px',
    },
    '.cm-panel.cm-search label': {
      color: LABEL_2,
    },
    '.cm-textfield': {
      backgroundColor: BG_BASE,
      color: LABEL,
      border: '1px solid ' + BORDER_2,
      borderRadius: '4px',
      padding: '2px 6px',
    },
    '.cm-button': {
      backgroundColor: BG_LAYER_1,
      color: LABEL,
      backgroundImage: 'none',
      border: '1px solid ' + BORDER_2,
      borderRadius: '4px',
      padding: '2px 8px',
    },
    '.cm-button:hover': {
      backgroundColor: BG_OVERLAY,
    },
    '.cm-panel.cm-search [name=close]': {
      color: LABEL_2,
      fontSize: '16px',
      padding: '0 4px',
    },
    '.cm-searchMatch': {
      // T5.5 M2: was white on the warn token (2.15:1); a soft amber wash keeps label-primary readable.
      backgroundColor: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary) 38%, var(--dsw-alias-bg-base))',
      color: LABEL,
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      // T5.5 M2: was brand-on-brand (dark text on the same dark brand); white on brand = 18.9:1.
      backgroundColor: BRAND,
      color: BG_BASE,
    },
    '.cm-selectionMatch': {
      backgroundColor: BG_OVERLAY,
    },
    '.cm-matchingBracket, .cm-nonmatchingBracket': {
      backgroundColor: BG_OVERLAY,
      outline: '1px solid ' + BRAND,
    },
    '.cm-tooltip': {
      backgroundColor: BG_LAYER_2,
      color: LABEL,
      border: '1px solid ' + BORDER_2,
    },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': {
      backgroundColor: BG_LAYER_1,
      color: LABEL,
    },
    '.prs-cm-line-error': {
      backgroundColor: BG_LAYER_2,
      boxShadow: 'inset 4px 0 0 ' + ERROR,
      textDecoration: 'underline wavy ' + ERROR,
      textUnderlineOffset: '3px',
    },
    '.prs-cm-line-warn': {
      backgroundColor: BG_LAYER_2,
      boxShadow: 'inset 4px 0 0 ' + WARN,
      textDecoration: 'underline wavy ' + WARN,
      textUnderlineOffset: '3px',
    },
    /* T4.7a m4: a visible gutter marker on the line-number cell (the class comes
     * from the gutterLineClass facet in diagnostics.js) and an inline message. */
    '.cm-gutterElement.prs-cm-gutter-error': {
      color: ERROR_TEXT,
      fontWeight: '700',
      backgroundColor: BG_LAYER_2,
      boxShadow: 'inset 3px 0 0 ' + ERROR,
    },
    '.cm-gutterElement.prs-cm-gutter-warn': {
      color: WARN_TEXT,
      fontWeight: '700',
      backgroundColor: BG_LAYER_2,
      boxShadow: 'inset 3px 0 0 ' + WARN,
    },
    '.prs-cm-inline-diag': {
      display: 'inline-block',
      marginLeft: '10px',
      padding: '0 6px',
      border: '1px solid ' + BORDER_2,
      borderRadius: '4px',
      backgroundColor: BG_LAYER_2,
      color: LABEL_2,
      fontFamily: 'inherit',
      fontSize: '11px',
      lineHeight: '1.5',
      verticalAlign: 'baseline',
      whiteSpace: 'normal',
    },
    '.prs-cm-inline-diag-error': {
      color: ERROR_TEXT,
      borderColor: ERROR,
    },
    '.prs-cm-inline-diag-warn': {
      color: WARN_TEXT,
      borderColor: WARN,
    },
  },
  { dark: false },
);

/** Syntax highlight: HTML tags/attributes, embedded CSS/JS, strings, comments, numbers. */
export const prsHighlight = syntaxHighlighting(
  HighlightStyle.define([
    { tag: tags.tagName, color: BRAND },
    // T5.5 M2: attribute names were the idle token (1.48:1 — invisible); now label-secondary (5.8:1).
    { tag: [tags.attributeName, tags.propertyName], color: LABEL_2 },
    // Values/strings were SUCCESS (2.28:1) and numbers/bools WARN (2.15:1); mixes are 6.3–6.6:1.
    { tag: [tags.attributeValue, tags.string, tags.special(tags.string)], color: SUCCESS_TEXT },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: LABEL_2, fontStyle: 'italic' },
    { tag: [tags.number, tags.integer, tags.float, tags.bool, tags.null], color: WARN_TEXT },
    { tag: [tags.operator, tags.punctuation, tags.separator, tags.bracket], color: LABEL_2 },
    { tag: [tags.keyword, tags.controlKeyword, tags.definitionKeyword, tags.moduleKeyword], color: BRAND },
    { tag: [tags.link, tags.url], color: BRAND, textDecoration: 'underline' },
    { tag: tags.invalid, color: ERROR_TEXT },
    { tag: [tags.heading, tags.heading1, tags.heading2, tags.heading3, tags.heading4], color: BRAND, fontWeight: '700' },
    { tag: tags.emphasis, fontStyle: 'italic' },
    { tag: tags.strong, fontWeight: '700' },
    { tag: tags.meta, color: LABEL_2 },
    { tag: tags.atom, color: WARN_TEXT },
  ]),
);
