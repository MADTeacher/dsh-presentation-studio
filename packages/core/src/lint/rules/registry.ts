/**
 * Реестр правил lint v1 (SPEC §7 + L016/L017 из маппинга `constraints` T1.2 +
 * L018 `raw-tex-currency` T7.4 по находкам этапа 6; v2 — T8.3, без ложных срабатываний на суммы).
 * Порядок — по id: L001…L018. `severity` — из SPEC §7 посимвольно; у L005
 * (`'warn/error'`) конкретная severity срабатывания задаётся правилом
 * (`RuleViolation.severity`: > 600 — warn, > 900 — error).
 *
 * @module lint/rules/registry
 */

import type { Rule } from '../types.js';
import { l001 } from './l001-horizontal-overflow.js';
import { l002 } from './l002-vertical-overflow.js';
import { l003 } from './l003-overlap.js';
import { l004 } from './l004-small-font.js';
import { l005 } from './l005-text-density.js';
import { l006 } from './l006-empty-slot.js';
import { l007 } from './l007-missing-heading.js';
import { l008 } from './l008-image-distortion.js';
import { l009 } from './l009-contrast.js';
import { l010 } from './l010-table-width.js';
import { l011 } from './l011-code-lines.js';
import { l012 } from './l012-forbidden-markup.js';
import { l013 } from './l013-outside-canvas.js';
import { l014 } from './l014-fragment-outside-steps.js';
import { l015 } from './l015-tokens-css.js';
import { l016 } from './l016-layout-limits.js';
import { l017 } from './l017-item-words.js';
import { l018 } from './l018-raw-tex-currency.js';

/** Все правила lint v1 в порядке id: L001–L018 (18 правил; L016/L017 — дополнение оркестратора, L018 — T7.4). */
export const allRules: Rule[] = [l001, l002, l003, l004, l005, l006, l007, l008, l009, l010, l011, l012, l013, l014, l015, l016, l017, l018];

/** Id правил в порядке реестра. */
export const RULE_IDS: readonly string[] = allRules.map((rule) => rule.id);

const byId: ReadonlyMap<string, Rule> = new Map(allRules.map((rule) => [rule.id, rule] as const));

/** Правило по id (`'L001'`…`'L018'`); `undefined` для неизвестного id. */
export function getRule(id: string): Rule | undefined {
  return byId.get(id);
}

/** Правила по списку id (неизвестные пропускаются); порядок — как в списке. */
export function getRules(ids: readonly string[]): Rule[] {
  const out: Rule[] = [];
  for (const id of ids) {
    const rule = byId.get(id);
    if (rule !== undefined) out.push(rule);
  }
  return out;
}
