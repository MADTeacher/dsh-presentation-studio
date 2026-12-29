/**
 * Контекст правил lint T1.5b: `RuleContext` (T1.5a) + данные компилятора T1.3.
 *
 * Ядро lint (`lint/types.ts`, `lint/run.ts`) не знает об этих полях — оно
 * передаёт контекст в правило как есть. Правила читают расширенные поля через
 * `lintContext(ctx)`; все они необязательны, поэтому правило остаётся чистой
 * функцией и работает (в пределах доступных данных) и в канве, где компилятора нет.
 *
 * @module lint/rules/context
 */

import type { ImageInfo } from '../../content.js';
import type { Slide } from '../../model.js';
import type { ParsedSlide } from '../../parser.js';
import { validateSlide, validateTokensCss, type ValidationIssue } from '../../validate.js';
import type { ElementMetrics, Measurements } from '../measure.js';
import type { IssueMetrics, RuleContext, RuleViolation, Severity } from '../types.js';

/**
 * Расширенный контекст правил. `slide`, `html`, `codeLines`, `images`, `tokensCss`,
 * `validation`, `tokenIssues` заполняет адаптер T1.5b (`lintCompiledSlide` /
 * `createLintFn` / `lintDeck`); в тестах их можно задать вручную.
 */
export interface LintRuleContext extends RuleContext {
  /** Слайд-источник (после `reconcileIds`): прокси validate и структурные правила L016/L017. */
  readonly slide?: (Slide & { readonly parsed?: ParsedSlide | undefined }) | undefined;
  /** Статичный HTML после компиляции (T1.3) — запасной источник структуры, если нет `slide`. */
  readonly html?: string | undefined;
  /** Строки кода по `data-id` элемента (L011) — из `transformSlide` (T1.3). */
  readonly codeLines?: Readonly<Record<string, number>> | undefined;
  /** Метрики изображений компилятора (L008) — из `transformSlide` (T1.3). */
  readonly images?: readonly ImageInfo[] | undefined;
  /** Сырой текст `theme/tokens.css` (L015) — валидируется `validateTokensCss` (T1.2). */
  readonly tokensCss?: string | undefined;
  /** Имя файла для L015 (по умолчанию `theme/tokens.css`). */
  readonly tokensFile?: string | undefined;
  /** Готовый результат `validateSlide` (L006/L011/L012); иначе правила вызовут validate сами. */
  readonly validation?: readonly ValidationIssue[] | undefined;
  /** Готовый результат `validateTokensCss` (L015); иначе правило вызовет validate само. */
  readonly tokenIssues?: readonly ValidationIssue[] | undefined;
}

/** `RuleContext` → расширенный контекст (поля необязательны, приведение безопасно). */
export function lintContext(ctx: RuleContext): LintRuleContext {
  return ctx as LintRuleContext;
}

/** Значение токена темы: ключи `tokens` — без префикса (`size-small`), но принимаем и `--prs-*`. */
export function getToken(ctx: RuleContext, name: string, fallback: string): string {
  const bare = name.replace(/^--prs-/, '');
  const value = ctx.tokens[bare] ?? ctx.tokens[`--prs-${bare}`] ?? ctx.tokens[name];
  return value ?? fallback;
}

/** Элемент измерения — таблица (`kind: table` или тег `table`; `data-kind` может переопределить kind). */
export function isTableMetrics(element: ElementMetrics): boolean {
  return element.kind === 'table' || element.tagName === 'table';
}

/** Элемент измерения — блок кода (`kind: code` или тег `pre`; `pre.mermaid` после компиляции — `figure`). */
export function isCodeMetrics(element: ElementMetrics): boolean {
  return element.kind === 'code' || element.tagName === 'pre';
}

/** Допуск сравнения «таблица шире слота», px (subpixel-округление не дефект). */
export const TABLE_SLOT_EPS = 0.5;

/** Допуск «scrollWidth контейнера ≈ scrollWidth вложенной таблицы», px (целые scroll-метрики). */
export const TABLE_CONTAINER_EPS = 1;

/**
 * Слоты, ширина которых в `layouts.css` равна колонке `(W − gap) / 2`:
 * `two-col`/`comparison` — `left`/`right`; `image-side` — `text`; `code-walk` —
 * `code`/`notes`. Остальные слоты занимают всю ширину тела `W = canvas − 2S`
 * (`table` — 1728px, `bullets`/`points`/`diagram` и т.д.).
 */
const COLUMN_SLOTS_BY_LAYOUT: Readonly<Record<string, ReadonlySet<string>>> = {
  'two-col': new Set(['left', 'right']),
  comparison: new Set(['left', 'right']),
  'image-side': new Set(['text', 'image']),
  'code-walk': new Set(['code', 'notes']),
};

/**
 * Слоты, занимающие всю ширину холста (100% = `--prs-canvas-width`, 1920px в теме
 * `default`), а не ширину тела `W = canvas − 2S`: `title`-раскладка — `title`,
 * `subtitle`, `meta` (T1.10 m3, D6; `layouts.css`: `width: 100%`).
 */
const FULL_CANVAS_SLOTS_BY_LAYOUT: Readonly<Record<string, ReadonlySet<string>>> = {
  title: new Set(['title', 'subtitle', 'meta']),
};

function pxFromTokens(tokens: Readonly<Record<string, string>>, name: string, fallback: number): number {
  const bare = name.replace(/^--prs-/, '');
  const raw = tokens[bare] ?? tokens[`--prs-${bare}`] ?? tokens[name];
  if (raw === undefined) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Ширина слота раскладки (px), вычисленная по геометрии `layouts.css` и токенам
 * (T1.5c): `table`, `bullets`, `points`, `steps`, `image` и прочие полноширинные
 * слоты → `canvas − 2 × --prs-space-slide`; `two-col.left/right`,
 * `comparison.left/right`, `image-side.text`, `code-walk.code/notes` →
 * `(canvas − 2S − --prs-space-column) / 2` (в теме `default`: 1728 и 832).
 * T1.10 m3: `title`-раскладка (`title`, `subtitle`, `meta`) занимает всю ширину
 * холста → `canvas` (1920); `image-side.image` — колонка 832, как `image-side.text`.
 *
 * Таблица с auto-layout при неразрывном содержимом расширяет собственный бокс
 * за слот; слот в сообщении/метриках L010 — объемлющий (см. `enclosingSlot`).
 */
export function slotWidthPx(
  layout: string,
  slot: string | null | undefined,
  tokens: Readonly<Record<string, string>>,
): number {
  const canvas = pxFromTokens(tokens, 'canvas-width', 1920);
  const slidePadding = pxFromTokens(tokens, 'space-slide', 96);
  const bodyWidth = canvas - 2 * slidePadding;
  if (slot !== null && slot !== undefined && FULL_CANVAS_SLOTS_BY_LAYOUT[layout]?.has(slot) === true) {
    return canvas;
  }
  if (slot !== null && slot !== undefined && COLUMN_SLOTS_BY_LAYOUT[layout]?.has(slot) === true) {
    const gap = pxFromTokens(tokens, 'space-column', 64);
    return (bodyWidth - gap) / 2;
  }
  return bodyWidth;
}

/**
 * Объемлющий слот таблицы: собственный `data-slot` или `slot` ближайшего
 * измеренного предка (таблица без `data-id` внутри `div[data-slot="left"]`
 * получает слот `left`, а не `—`). Если слотов в цепочке нет — `null`
 * (L010 берёт полноширинный слот тела).
 */
export function enclosingSlot(m: Measurements, element: ElementMetrics): string | null {
  const byId = new Map(m.elements.map((item) => [item.id, item] as const));
  const seen = new Set<string>();
  let current: ElementMetrics | undefined = element;
  while (current !== undefined && !seen.has(current.id)) {
    if (current.slot !== null) return current.slot;
    seen.add(current.id);
    current = current.parentId !== null ? byId.get(current.parentId) : undefined;
  }
  return null;
}

/**
 * Ширина слота таблицы (px) по раскладке: `slotWidthPx` для объемлющего слота
 * (T1.5c; раньше — `clientWidth` ближайшего измеренного предка, что давало
 * `table` 1728 независимо от колонки).
 */
export function tableSlotWidth(m: Measurements, element: ElementMetrics, ctx: RuleContext): number {
  return slotWidthPx(ctx.layout, enclosingSlot(m, element), ctx.tokens);
}

/**
 * Таблица шире слота: её бокс вылез за ширину слота ИЛИ содержимое не влезает в
 * её клиентскую ширину (`scrollWidth > clientWidth`). Используется L010, а также
 * L013 (чтобы широкая таблица давала одно срабатывание L010, а не L010+L013).
 */
export function isTableWiderThanSlot(m: Measurements, element: ElementMetrics, ctx: RuleContext): boolean {
  if (!isTableMetrics(element)) return false;
  const slotWidth = tableSlotWidth(m, element, ctx);
  return element.box.width > slotWidth + TABLE_SLOT_EPS || element.scrollWidth > element.clientWidth + TABLE_SLOT_EPS;
}

/** `element` — предок `candidate` по цепочке `parentId` (не совпадая с ним). */
function isAncestorOf(
  candidate: ElementMetrics,
  element: ElementMetrics,
  byId: ReadonlyMap<string, ElementMetrics>,
): boolean {
  const seen = new Set<string>();
  let current = element.parentId;
  while (current !== null && !seen.has(current)) {
    if (current === candidate.id) return true;
    seen.add(current);
    current = byId.get(current)?.parentId ?? null;
  }
  return false;
}

/**
 * Дефект «таблица шире слота» (L010), который не должны дублировать L001/L003:
 * - сама таблица, если она шире своего слота (`isTableWiderThanSlot`);
 * - контейнер (не таблица), чьё горизонтальное переполнение вызвано вложенной
 *   широкой таблицей: `scrollWidth` контейнера ≈ `scrollWidth` этой таблицы
 *   (например, `left`/`text` с таблицей 1200px в колонке 832px).
 *
 * В `free` L010 не применяется, поэтому там исключение не действует (L001/L003
 * работают по буквальным прямоугольникам).
 */
export function isTableOverflowCarrier(m: Measurements, element: ElementMetrics, ctx: RuleContext): boolean {
  if (isTableMetrics(element)) return isTableWiderThanSlot(m, element, ctx);
  if (!(element.scrollWidth > element.clientWidth + TABLE_SLOT_EPS)) return false;
  const byId = new Map(m.elements.map((item) => [item.id, item] as const));
  return m.elements.some(
    (candidate) =>
      candidate !== element &&
      isTableMetrics(candidate) &&
      isAncestorOf(element, candidate, byId) &&
      isTableWiderThanSlot(m, candidate, ctx) &&
      Math.abs(element.scrollWidth - candidate.scrollWidth) <= TABLE_CONTAINER_EPS,
  );
}

/** Собрать `RuleViolation`: `elementId` попадает в объект только когда он есть (exactOptionalPropertyTypes). */
export function makeViolation(
  elementId: string | undefined,
  message: string,
  metrics: IssueMetrics,
  severity?: Severity,
): RuleViolation {
  const out: RuleViolation = { message, metrics };
  if (elementId !== undefined && elementId !== '') out.elementId = elementId;
  if (severity !== undefined) out.severity = severity;
  return out;
}

/** Округление числа для сообщений/metrics (без хвостов плавающей точки). */
export function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

/** Число для сообщения: `round`, без лишних нулей (`18`, `1934`, `12.35`). */
export function fmt(value: number, digits = 2): string {
  return String(round(value, digits));
}

/**
 * Issues `validateSlide` для текущего слайда: из `ctx.validation` (адаптер считает
 * один раз на слайд), иначе — вызов validateSlide по `ctx.slide` (или пусто).
 */
export function validationIssues(ctx: RuleContext): readonly ValidationIssue[] {
  const c = lintContext(ctx);
  if (c.validation !== undefined) return c.validation;
  if (c.slide !== undefined) return validateSlide(c.slide, c.slide.layout);
  return [];
}

/**
 * Issues `validateTokensCss` (L015): из `ctx.tokenIssues`, иначе — по `ctx.tokensCss`;
 * без сырого CSS правило L015 молчит (в `lintDeck` он читается из `theme/tokens.css`).
 */
export function tokenValidationIssues(ctx: RuleContext): readonly ValidationIssue[] {
  const c = lintContext(ctx);
  if (c.tokenIssues !== undefined) return c.tokenIssues;
  if (c.tokensCss === undefined) return [];
  const options: { slideId?: string; file?: string } = {};
  if (c.slide !== undefined) options.slideId = c.slide.id;
  if (c.tokensFile !== undefined) options.file = c.tokensFile;
  return validateTokensCss(c.tokensCss, options);
}
