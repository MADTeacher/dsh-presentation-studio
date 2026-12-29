/**
 * L018 — `raw-tex-currency`, warn (T7.4; v2 — T8.3; находки этапа 6, `docs/reports/stage-6.md` §3).
 *
 * Правило про сырой LaTeX, который не отрендерился из-за currency-правила KaTeX:
 * в текстовом узле, который компилятор отдаёт в `renderMathText`, есть `$`
 * непосредственно перед цифрой. Такой `$` компилятор считает знаком валюты
 * (`$1`, `$3n`) и не открывает формулу.
 *
 * v2 (T8.3): одного «позже в узле есть ещё `$`» мало — настоящие суммы
 * `$5 … $10`, `$100`, `\$5` тоже содержат несколько `$`, но формул там нет.
 * Поэтому warn только при признаках именно сырого LaTeX после `$`+цифра:
 * (a) одиночный `$` перед не-цифрой (открывает формулу) остаётся незакрытым
 *     (`$1 + 2$`, `$1…$3n$`, `$2^{32}$`) или закрывается `$`+цифрой
 *     (`$1 + 2$ then $5 … $10` — KaTeX «съедает» валюту следующей суммы как
 *     закрывающий `$`); сюда же — незакрытая `$$` после валюты (сырой литерал);
 * (b) между `$`+цифра и следующим одиночным `$` (или display) в обычном тексте
 *     есть TeX-маркер `\`, `^`, `_`, `{` (`$5 … x^2 … $10`).
 * Одиночный `$`+цифра без такого продолжения — валюта: `$5 … $10`, `$5–$10`,
 * `$100`, `$5, $10, $20`. `\$` — литерал (не разделитель и не TeX-маркер);
 * сбалансированная display-формула `$$…$$` пропускается целиком, её содержимое
 * не считается ни `$`, ни TeX-маркером. Поэтому настоящие суммы рядом с
 * валидными формулами (`$5 … $10, $O(\log n)$`, `$5 … $10 and $x^2$`) чистые.
 * Правило эвристическое: смысл текста оно не понимает, поэтому возможны
 * ложные срабатывания (например, `$5 … $10; $x^2$20` или сумма и «простой»
 * `$x$` с последующей цифрой) — сообщение говорит об этом и предлагает оба
 * варианта исправления: формула → `$$…$$` / `${2}^{32}$` / пробел после `$`;
 * настоящая сумма → экранирование `\$`.
 *
 * Сканер повторяет разбор `renderMathText` (content.ts): `$$…$$` — display;
 * `$…$` — inline-формула, если только `$` не перед цифрой; незакрытый `$` —
 * литерал. Срабатывание — на текстовый узел (один warn на узел, даже если в нём
 * несколько «сырых» формул); `at`/`digit` указывают на ближайший `$`+цифра,
 * после которого встретился признак. Проверяются только текстовые узлы, которые
 * реально идут в KaTeX: элементы `MATH_TAGS` и вложенные в них
 * `MATH_INLINE_TAGS` (как в `transformSlide`); `<code>`/`<pre>` и прочие теги не
 * проверяются. `free` не исключение: его текст компилируется тем же проходом.
 *
 * Чистые пути: `$$2^{32}$$`, `${2}^{32}$`, `$ 3n + 10 \to O(n)$` (пробел после
 * `$` — рекомендуемый обход), `\$5`, `$O(\log n)$`, `$-1$`, `$5 … $10`,
 * `$5–$10`, `$100`, `$10` без второго `$`.
 */

import { MATH_INLINE_TAGS, MATH_TAGS } from '../../content.js';
import type { ParsedElement } from '../../parser.js';
import type { Rule, RuleViolation } from '../types.js';
import { makeViolation } from './context.js';
import { elementChildren, parsedSlideOf } from './structure.js';

/** TeX-маркеры, по которым видно, что между `$` написан LaTeX, а не сумма. */
const TEX_MARKER = /[\\^_{]/;

/** ASCII-цифра `0`–`9` — ровно то, на что смотрит currency-правило `renderMathText`. */
function isDigit(ch: string | undefined): boolean {
  return ch !== undefined && ch >= '0' && ch <= '9';
}

/** Индекс закрывающего `$`/`$$` (как `findClosing` в `renderMathText`), или `-1`. */
function findClosing(text: string, from: number, display: boolean): number {
  let i = from;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (display) return text[i + 1] === '$' ? i : -1;
      const next = text[i + 1];
      if (next === '$') {
        i += 2;
        continue;
      }
      return i;
    }
    i += 1;
  }
  return -1;
}

/** Причина срабатывания L018 v2 (идёт в `metrics.trigger`). */
export type RawTexCurrencyTrigger =
  | 'tex-marker'
  | 'unclosed-dollar'
  | 'formula-closed-by-currency'
  | 'unclosed-display';

/** Первое «сырое» срабатывание: `at` — индекс `$`+цифра, `trigger` — признак. */
export interface RawTexCurrencySignal {
  readonly at: number;
  readonly trigger: RawTexCurrencyTrigger;
}

/**
 * Найти первое срабатывание L018 v2 в тексте или `null`.
 *
 * Идём слева направо, как `renderMathText`. Для каждого `$`+цифра (`lastCurrency`)
 * копим обычный текст до следующего `$`-токена (`between`), чтобы поймать
 * TeX-маркеры между парой. Одиночный `$` перед не-цифрой — открывающая скобка:
 * - не закрылась (`findClosing` → `-1`) → `unclosed-dollar`, warn на `lastCurrency`;
 * - закрылась `$`+цифрой → `formula-closed-by-currency`, warn на `lastCurrency`
 *   (закрывающий `$` на самом деле — валюта следующей суммы);
 * - `$$…$$` без закрывающей пары после валюты → `unclosed-display`.
 * Сбалансированная display-формула пропускается целиком; `\$` — литерал.
 */
export function detectRawTexCurrency(text: string): RawTexCurrencySignal | null {
  if (typeof text !== 'string' || !text.includes('$')) return null;
  let i = 0;
  let lastCurrency = -1;
  let afterCurrency = false;
  let between = '';
  let signal: RawTexCurrencySignal | null = null;

  const fire = (trigger: RawTexCurrencyTrigger): void => {
    if (signal === null && lastCurrency !== -1) signal = { at: lastCurrency, trigger };
  };

  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (text[i + 1] === '$') {
        // `\$` — литеральный доллар (как в renderMathText): не разделитель и не TeX-маркер.
        if (afterCurrency) between += '$';
        i += 2;
        continue;
      }
      if (afterCurrency) between += ch;
      i += 1;
      continue;
    }
    if (ch !== '$') {
      if (afterCurrency) between += ch;
      i += 1;
      continue;
    }
    if (text[i + 1] === '$') {
      // `$$…$$` — display-формула. Её содержимое не считается ни `$`, ни TeX-маркером.
      if (afterCurrency && TEX_MARKER.test(between)) fire('tex-marker');
      const close = findClosing(text, i + 2, true);
      if (close === -1) {
        fire('unclosed-display');
        i += 2;
      } else {
        i = close + 2;
      }
      afterCurrency = false;
      between = '';
      if (signal !== null) return signal;
      continue;
    }
    // Одиночный `$`: сначала TeX-маркеры между предыдущей валютой и этим `$`.
    if (afterCurrency && TEX_MARKER.test(between)) fire('tex-marker');
    if (signal !== null) return signal;
    if (isDigit(text[i + 1])) {
      // Currency-правило: `$`+цифра не открывает формулу; это кандидат в валюту.
      lastCurrency = i;
      afterCurrency = true;
      between = '';
      i += 1;
      continue;
    }
    // `$`+не-цифра — открывающая скобка inline-формулы (или литерал, если не закрыта).
    afterCurrency = false;
    between = '';
    const close = findClosing(text, i + 1, false);
    if (close === -1 || close === i + 1) {
      fire('unclosed-dollar');
      i += 1;
      if (signal !== null) return signal;
      continue;
    }
    if (isDigit(text[close + 1])) fire('formula-closed-by-currency');
    i = close + 1;
    if (signal !== null) return signal;
  }
  return signal;
}

/**
 * Индекс `$`+цифра, из-за которого в тексте возможен сырой LaTeX (L018 v2), или `-1`.
 * `$$…$$` пропускается целиком; `\$` — литерал; `$`+цифра без «сырого» продолжения
 * (настоящие суммы `$5 … $10`, `$100`) — не срабатывание.
 */
export function rawTexCurrencyIndex(text: string): number {
  return detectRawTexCurrency(text)?.at ?? -1;
}

/** Короткий фрагмент текста вокруг `$` для сообщения/metrics (пробелы схлопнуты). */
function snippetAt(text: string, index: number): string {
  const start = Math.max(0, index - 8);
  const end = Math.min(text.length, index + 28);
  const flat = text.slice(start, end).replace(/\s+/g, ' ').trim();
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return `${prefix}${flat}${suffix}`;
}

/** Текстовые узлы, которые `transformSlide` отдаёт в KaTeX (элемент + вложенные inline-теги). */
function scanMathText(
  el: ParsedElement,
  anchorId: string | undefined,
  layout: string,
  out: RuleViolation[],
): void {
  for (const child of el.children) {
    if (child.type === 'text') {
      const text = child.value;
      const signal = detectRawTexCurrency(text);
      if (signal === null) continue;
      const { at, trigger } = signal;
      const digit = text[at + 1] ?? '';
      const snippet = snippetAt(text, at);
      out.push(
        makeViolation(
          anchorId,
          `Текст «${anchorId ?? '?'}»: возможна валюта вместо формулы; используйте \`$$…$$\` или пробел — «$» перед цифрой ${digit} не открывает формулу (фрагмент «${snippet}»). ` +
            `Если это формула: \`$$…$$\`, \`\${2}^{32}$\` (фигурная скобка после \`$\`) или пробел после \`$\` (\`$ 3n…$\`); ` +
            `если настоящая сумма — экранируйте \`\\$\` (\`\\$5 … \\$10\`). Правило эвристическое: проверьте \`slide_render\`.`,
          {
            digit,
            at,
            trigger,
            snippet,
            layout,
            ...(el.slot !== undefined ? { slot: el.slot } : {}),
            tag: el.tag,
          },
        ),
      );
    } else if (child.type === 'element' && MATH_INLINE_TAGS.has(child.tag)) {
      scanMathText(child, anchorId, layout, out);
    }
  }
}

/** Обход дерева слайда: `anchorId` — ближайший `data-id` (свой или предка). */
function walkElements(el: ParsedElement, inheritedId: string | undefined, layout: string, out: RuleViolation[]): void {
  const anchorId = el.id ?? inheritedId;
  if (MATH_TAGS.has(el.tag)) scanMathText(el, anchorId, layout, out);
  for (const child of elementChildren(el)) walkElements(child, anchorId, layout, out);
}

export const l018: Rule = {
  id: 'L018',
  severity: 'warn',
  run(_m, ctx) {
    const parsed = parsedSlideOf(ctx);
    if (parsed === undefined) return [];
    const out: RuleViolation[] = [];
    // Walk from the top-level body nodes, not from `parsed.elements`: the latter
    // holds addressable elements only (an `li` is listed both as a child of `ul`
    // and on its own), which would scan nested text twice.
    for (const node of parsed.nodes) {
      if (node.type === 'element') walkElements(node, undefined, ctx.layout, out);
    }
    return out;
  },
};
