/**
 * Типы lint (SPEC §7): правило — чистая функция над `Measurements` + `RuleContext`;
 * один и тот же код исполняется в Playwright и в канве редактора.
 */

import type { ElementKind } from './measure';
import type { Measurements } from './measure';

export type Severity = 'error' | 'warn';

/** `metrics` — числа/строки/булевы значения, поясняющие срабатывание (для UI и тестов). */
export type MetricValue = string | number | boolean | null | undefined;
export type IssueMetrics = Record<string, MetricValue>;

/** Вывод lint: `{ slideId, elementId?, rule, severity, message, metrics }`. */
export interface Issue {
  slideId: string;
  elementId?: string;
  rule: string;
  severity: Severity;
  /** Сообщение на русском, содержит id элемента и числа. */
  message: string;
  metrics: IssueMetrics;
}

export interface IssueSummary {
  errors: number;
  warnings: number;
}

/** Ограничение раскладки (из каталога `layouts/*.yaml`, T1.2): числа/строки/флаги. */
export type ConstraintValue = string | number | boolean | null | undefined;
export type Constraints = Readonly<Record<string, ConstraintValue>>;

/** Контекст правила: раскладка, её ограничения и токены темы (`--prs-*` → значение). */
export interface RuleContext {
  layout: string;
  constraints: Constraints;
  tokens: Readonly<Record<string, string>>;
}

export interface Rule {
  /** `L001`…`L018`. */
  id: string;
  /**
   * Базовая severity правила. `'warn/error'` — у правила два порога (L005):
   * конкретную severity каждого срабатывания задаёт `RuleViolation.severity`
   * (без override такое правило трактуется как `warn`).
   */
  severity: RuleSeverity;
  /** Чистая функция: без DOM, без I/O — только измерения и контекст. */
  run(m: Measurements, ctx: RuleContext): RuleViolation[];
}

/** То, что возвращает правило; `slideId`, `rule`, `severity` проставляет `runRules`. */
export interface RuleViolation {
  elementId?: string;
  /**
   * Переопределение severity срабатывания (L005: > 600 — warn, > 900 — error).
   * Если не задано, берётся `Rule.severity` (`'warn/error'` → `warn`).
   */
  severity?: Severity;
  message: string;
  metrics?: IssueMetrics;
}

/** Помощник для правил: `L005` имеет warn/error пороги, L012/L015 — всегда error. */
export type RuleSeverity = Severity | 'warn/error';

export type { ElementKind };
