/*
 * Diagnostics decorations without the CodeMirror lint package (ADR-03 п.10, T4.1;
 * T4.7a m4 visual upgrade): a `StateField` fed by `setDiagnosticsEffect`.
 *
 * Every diagnostic with a 1-based `line` or a `{start,end}` range (range → line
 * of `start`) becomes, in ONE state field value:
 *   - a `Decoration.line` with `.prs-cm-line-error` / `.prs-cm-line-warn` and a
 *     `title` attribute carrying the message (existing behaviour);
 *   - a gutter marker class (`.prs-cm-gutter-error` / `.prs-cm-gutter-warn`) on
 *     the line-number cell via the `gutterLineClass` facet — the line number
 *     turns red/amber + gets a left bar (styled in `theme.js`);
 *   - an inline message widget at the end of the line
 *     (`.prs-cm-inline-diag prs-cm-inline-diag-error|warn`) so the validation
 *     error is readable right in the code, not only in the list below.
 *
 * Theme classes live in `theme.js` (DSH alias tokens only); the lint package is
 * deliberately not used (T4.1 ADR-03 decision).
 */
import { RangeSet, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, WidgetType, gutterLineClass } from '@codemirror/view';

import { collectLineDiagnostics } from './pure.js';

export const setDiagnosticsEffect = StateEffect.define();

const ERROR_CLASS = 'prs-cm-line-error';
const WARN_CLASS = 'prs-cm-line-warn';
const GUTTER_ERROR_CLASS = 'prs-cm-gutter-error';
const GUTTER_WARN_CLASS = 'prs-cm-gutter-warn';

/** Line-number gutter marker: only `elementClass` (no `toDOM`), per the gutterLineClass contract. */
class PrsGutterMarker extends GutterMarker {
  constructor(className) {
    super();
    this.elementClass = className;
  }

  eq(other) {
    return other instanceof PrsGutterMarker && other.elementClass === this.elementClass;
  }
}

const ERROR_GUTTER = new PrsGutterMarker(GUTTER_ERROR_CLASS);
const WARN_GUTTER = new PrsGutterMarker(GUTTER_WARN_CLASS);

/** Inline diagnostic message shown at the end of the offending line (non-editable widget). */
class PrsInlineDiagnostic extends WidgetType {
  constructor(message, severity) {
    super();
    this.message = message;
    this.severity = severity;
  }

  eq(other) {
    return other instanceof PrsInlineDiagnostic && other.message === this.message && other.severity === this.severity;
  }

  toDOM() {
    const el = document.createElement('span');
    el.className = 'prs-cm-inline-diag prs-cm-inline-diag-' + this.severity;
    el.textContent = this.message;
    el.setAttribute('title', this.message);
    el.setAttribute('aria-hidden', 'true');
    return el;
  }

  ignoreEvent() {
    return true;
  }
}

function emptyDiagnostics() {
  return { decorations: Decoration.none, gutter: RangeSet.empty };
}

/**
 * Builds the line decorations, gutter markers and inline message widgets for
 * the diagnostics of `state.doc`. Kept exported for tests/structure checks.
 */
export function buildDiagnosticDecorations(state, items) {
  const entries = collectLineDiagnostics(state.doc, items);
  const decorations = [];
  const gutterMarks = [];
  for (const entry of entries) {
    const isError = entry.severity === 'error';
    const spec = { class: isError ? ERROR_CLASS : WARN_CLASS };
    if (entry.message) spec.attributes = { title: entry.message };
    decorations.push(Decoration.line(spec).range(entry.from));
    gutterMarks.push((isError ? ERROR_GUTTER : WARN_GUTTER).range(entry.from));
    if (entry.message) {
      const line = state.doc.lineAt(entry.from);
      decorations.push(
        Decoration.widget({
          widget: new PrsInlineDiagnostic(entry.message, isError ? 'error' : 'warn'),
          side: 1,
        }).range(line.to),
      );
    }
  }
  return {
    decorations: Decoration.set(decorations, true),
    gutter: RangeSet.of(gutterMarks, true),
  };
}

/** `StateField<{decorations, gutter}>` that maps through changes and recomputes on `setDiagnosticsEffect`. */
export const prsDiagnosticsField = StateField.define({
  create() {
    return emptyDiagnostics();
  },
  update(value, transaction) {
    let next = {
      decorations: value.decorations.map(transaction.changes),
      gutter: value.gutter.map(transaction.changes),
    };
    for (const effect of transaction.effects) {
      if (effect.is(setDiagnosticsEffect)) next = buildDiagnosticDecorations(transaction.state, effect.value);
    }
    return next;
  },
  provide(field) {
    return [
      EditorView.decorations.from(field, (value) => value.decorations),
      gutterLineClass.from(field, (value) => value.gutter),
    ];
  },
});
