/**
 * T8.3 — L018 `raw-tex-currency` v2 (warn; T7.4 finding, stage-6).
 *
 * v1 warned on any `$`+digit with a later `$` in the same text node, so real
 * sums (`$5 … $10`) were flagged. v2 warns only when the currency-looking `$`
 * is followed by raw-TeX evidence:
 * - `$1 + 2$`, `$1…$3n$`, `$2^{32}$` — the formula does not close (an unclosed
 *   `$`+non-digit after the currency candidate; `$1…$3n$` closes on a second
 *   currency-looking `$3n$`);
 * - `$1 + 2$ then $5 … $10` — the formula is "closed" by a `$`+digit (KaTeX
 *   eats the currency of the next amount as the closing `$`);
 * - `$5 … x^2 … $10` — TeX markers (`\`, `^`, `_`, `{`) sit between the
 *   currency `$` and the next single `$`.
 * Real sums `$5 … $10`, `$5–$10`, `$5, $10, $20`, a single `$100`, escaped
 * `\$5 … \$10`, display `$$…$$` and braced `${2}^{32}$` stay clean — including
 * sums next to valid formulas (`$5 … $10, $O(\log n)$`, `$5 … $10 and $x^2$`).
 * The rule is a heuristic over parsed text (`ctx.slide`), no DOM/measurements,
 * and mirrors `renderMathText`: `$$…$$` display, `\$` literal, `<code>`/`<pre>`
 * text is not math.
 */
import { describe, expect, it } from 'vitest';

import { getRule, runRules } from '@prs/core';
import { EMPTY_MEASUREMENTS, ctxFor, makeSlide, slideSource } from './helpers';

const TITLE = '<h2 data-slot="title" data-id="title">Raw TeX</h2>';

function l018Issues(layout: string, body: string) {
  const rule = getRule('L018');
  expect(rule, 'L018 must be registered in allRules').toBeDefined();
  const slide = makeSlide(slideSource(layout, body));
  return runRules([rule!], EMPTY_MEASUREMENTS, ctxFor(layout, { slide }), 'test-slide');
}

function bullets(...items: string[]) {
  const lis = items.map((item, index) => `<li data-id="b${index + 1}">${item}</li>`).join('');
  return `${TITLE}<ul data-slot="bullets" data-id="bullets">${lis}</ul>`;
}

describe('L018 — raw-tex-currency (warn)', () => {
  it('rule descriptor: id L018, severity warn, sits in the registry after L017', () => {
    const rule = getRule('L018');
    expect(rule).toBeDefined();
    expect(rule?.id).toBe('L018');
    expect(rule?.severity).toBe('warn');
  });

  it('$1 + 2 + 4 \\cdots$ in one li → one warn on that element, with the message/hint and metrics', () => {
    const issues = l018Issues('bullets', bullets('Сумма $1 + 2 + 4 + \\cdots$ растёт'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      slideId: 'test-slide',
      elementId: 'b1',
      rule: 'L018',
      severity: 'warn',
    });
    const message = issues[0]?.message ?? '';
    // Diagnose the currency trap.
    expect(message).toContain('«b1»');
    expect(message).toContain('возможна валюта вместо формулы; используйте `$$…$$` или пробел');
    expect(message).toContain('перед цифрой 1');
    expect(message).toContain('$');
    // T8.3: both ways to fix a formula and the escaping for a real amount.
    expect(message).toContain('$$…$$');
    expect(message).toContain('${2}^{32}$');
    expect(message).toContain('$ 3n…$');
    expect(message).toContain('экранируйте `\\$`');
    expect(message).toContain('\\$5 … \\$10');
    // T8.3: the rule is explicitly a heuristic.
    expect(message).toContain('эвристическ');
    expect(message).toContain('slide_render');
    expect(issues[0]?.metrics).toMatchObject({
      digit: '1',
      layout: 'bullets',
      trigger: 'tex-marker',
    });
    expect(String(issues[0]?.metrics.snippet ?? '')).toContain('$1 + 2 + 4');
  });

  it('$3n + 10 \\to O(n)$ (stage-6 complexity-refresher) → warn with the digit after `$`', () => {
    const issues = l018Issues('bullets', bullets('Отбросьте константы: $3n + 10 \\to O(n)$'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ elementId: 'b1', rule: 'L018', severity: 'warn' });
    expect(issues[0]?.metrics).toMatchObject({ digit: '3', trigger: 'tex-marker' });
    expect(issues[0]?.message).toContain('«b1»');
    expect(issues[0]?.message).toContain('перед цифрой 3');
  });

  it('one warn per offending text node: $1…$ and $3n…$ in the same node → one issue; two nodes → two issues', () => {
    const both = l018Issues('bullets', bullets('Raw $1 + 2 + 4$ and $3n + 10 \\to O(n)$'));
    expect(both).toHaveLength(1);
    expect(both[0]).toMatchObject({ elementId: 'b1', rule: 'L018' });
    // v2: the closing `$` of `$1 + 2 + 4$` opens a formula that is closed by the
    // next currency-looking `$3` — KaTeX eats the currency of the next formula.
    expect(both[0]?.metrics).toMatchObject({ digit: '1', trigger: 'formula-closed-by-currency' });

    const two = l018Issues('bullets', bullets('First $1 + 2 = 3$', 'Second $2n + 1 \\to O(n)$'));
    expect(two).toHaveLength(2);
    expect(two.map((issue) => issue.elementId)).toEqual(['b1', 'b2']);
    expect(two.map((issue) => issue.metrics.digit)).toEqual(['1', '2']);
    expect(two.map((issue) => issue.metrics.trigger)).toEqual(['unclosed-dollar', 'tex-marker']);
  });

  it('v2 clean: $$…$$ display, braced ${2}^{32}$, escaped \\$5, valid inline $O(\\log n)$, space after `$`', () => {
    const cases = [
      'Display $$2^{32}$$ renders with a digit',
      'Braced ${2}^{32}$ renders inline',
      'Prices \\$5 and \\$10 stay literal',
      'Runs in $O(\\log n)$ time',
      'Inline $-1$ and $x + 1$ are fine',
      'Display $$0{,}75$$ renders too',
      'Raw $ 3n + 10 \\to O(n)$ with a space',
      'Only $1 without a closing dollar',
      'Escaped \\$5 … \\$10 and $O(\\log n)$ are fine',
      'Braced ${2}^{32}$ and prices $5 … $10 stay clean',
    ];
    for (const item of cases) {
      expect(l018Issues('bullets', bullets(item)), item).toEqual([]);
    }
    // All clean forms in one text node: the display formula is skipped as a whole.
    expect(l018Issues('bullets', bullets('$$2^{32}$$ and ${2}^{32}$ and $O(\\log n)$ and \\$5'))).toEqual([]);
  });

  it('v2 red→green: real sums in one text node are clean ($5 … $10, $5–$10, $5, $10, $20, a single $100)', () => {
    // v1 warned on every one of these because a second `$` appears later in the node.
    const prices = [
      'From $5 to $10 per item',
      'Real prices $5 … $10 stay plain text',
      'A single $100 amount stays literal',
      'Range $5–$10 or $20 per unit is plain money',
      'Prices $5, $10 and $20 add up',
      'Prices $5 and $10 and $20 stay literal',
    ];
    for (const item of prices) {
      expect(l018Issues('bullets', bullets(item)), item).toEqual([]);
    }
    // Real sums next to valid math and display formulas are still clean: a valid
    // `$…$` is not mistaken for the closing `$` of a raw formula.
    expect(l018Issues('bullets', bullets('Prices $5 … $10, see $O(\\log n)$'))).toEqual([]);
    expect(l018Issues('bullets', bullets('Prices $5 … $10, see $O(n)$ and $x^2$'))).toEqual([]);
    expect(l018Issues('bullets', bullets('Prices $5 … $10 with display $$2^{32}$$ stay clean'))).toEqual([]);
    expect(l018Issues('bullets', bullets('$$2^{32}$$ and prices $5 … $10 stay clean'))).toEqual([]);
    expect(l018Issues('bullets', bullets('$5 … $10, $O(\\log n)$ and $$2^{32}$$'))).toEqual([]);
  });

  it('v2: $1…$3n$ → still exactly one warn (closing `$` before a non-digit, the `$3n` currency trap)', () => {
    const issues = l018Issues('bullets', bullets('Формула $1…$3n$'));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ elementId: 'b1', rule: 'L018', severity: 'warn' });
    expect(issues[0]?.metrics).toMatchObject({ digit: '3', trigger: 'unclosed-dollar' });
  });

  it('v2 raw forms still warn: unclosed formulas, formula closed by a currency, TeX markers between `$`', () => {
    const raw = [
      ['$1 + 2$', '1', 'unclosed-dollar'],
      ['$2^{32}$ stays raw', '2', 'tex-marker'],
      ['Formula $1 + 2$ then $5 … $10', '1', 'formula-closed-by-currency'],
      ['Prices $5 … $10; $1 + 2$', '1', 'unclosed-dollar'],
      ['$5 … x^2 … $10', '5', 'tex-marker'],
      ['From $5 and \\alpha to $10', '5', 'tex-marker'],
      ['Price $5 + {x} + $10', '5', 'tex-marker'],
      ['$5 … $10 … x^2 … $20', '1', 'tex-marker'],
    ] as const;
    for (const [item, digit, trigger] of raw) {
      const issues = l018Issues('bullets', bullets(item));
      expect(issues, item).toHaveLength(1);
      expect(issues[0], item).toMatchObject({ elementId: 'b1', rule: 'L018', severity: 'warn' });
      expect(issues[0]?.metrics, item).toMatchObject({ digit, trigger });
    }
    // Markers inside a valid formula or display are not "between `$`".
    expect(l018Issues('bullets', bullets('Prices $5 … $10 and $x^2$'))).toEqual([]);
  });

  it('only text the compiler feeds to KaTeX: <code>/<pre> text is ignored, nested inline tags and table cells are checked', () => {
    // Inline <code> is not in the math inline set.
    expect(l018Issues('bullets', bullets('Inline <code>$1 + 2$</code> is code, not math'))).toEqual([]);
    // Nested inline tags (strong/em) inside a math tag: the text node belongs to the element that carries the id.
    const nested = l018Issues('bullets', `${TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1"><strong>Raw $1 + 2$</strong> stays</li></ul>`);
    expect(nested).toHaveLength(1);
    expect(nested[0]).toMatchObject({ elementId: 'b1', rule: 'L018' });
    // A <td> without its own id reports the enclosing table id.
    const table = l018Issues(
      'table',
      '<table data-slot="table" data-id="table"><thead><tr><th>Шаг</th><th>Сумма</th></tr></thead><tbody><tr><td>1</td><td>$1 + 2 = 3$</td></tr></tbody></table>',
    );
    expect(table).toHaveLength(1);
    expect(table[0]).toMatchObject({ elementId: 'table', rule: 'L018' });
  });

  it('free slides are checked too (text nodes there are rendered by the same KaTeX pass)', () => {
    const issues = l018Issues('free', '<p data-id="raw">Итого: $1 + 2 = 3$ единиц работы</p>');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ elementId: 'raw', rule: 'L018', severity: 'warn' });
    expect(l018Issues('free', '<p data-id="ok">Итого: ${1} + 2 = 3$ единиц работы</p>')).toEqual([]);
    // T8.3: real sums are clean in `free` too.
    expect(l018Issues('free', '<p data-id="prices">Цена $5 … $10 или $100 за комплект</p>')).toEqual([]);
  });
});
