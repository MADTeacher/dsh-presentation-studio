/**
 * T1.8 — lint-фикстуры: `fixtures/lint/<RULE>/` для каждого из 18 правил L001–L018.
 *
 * Каждая дека-дефект содержит ровно один слайд, а `lintDeck` возвращает ровно одну
 * issue своего правила (rule, severity по SPEC §7, ожидаемый elementId, slideId) и
 * никаких других; `messages`/`metrics` — по контракту Issue. Ошибки компиляции
 * ожидаются только там, где правило — ошибка валидации/темы: L006 и L012 дают
 * E225 (слайд не рендерится), L015 — E219 (тема деки; слайд компилируется с
 * fallback-токенами). Остальные фикстуры валидны и компилируются.
 *
 * `fixtures/lint/clean` и чистые деки `basic`, `cyrillic`, `real/binary-search` —
 * 0 issues и 0 ошибок компиляции (критерий «0 ложных»). Проверка идёт через
 * `lintDeck` — тот же путь, что у `prs lint` (валидация + компилятор + все правила
 * L001–L018 + L015 на деку).
 *
 * T7.4: L018 `raw-tex-currency` — текстовый узел с `$` перед цифрой и следующим
 * `$` (`$1…$3n`) → один warn на элемент `raw`; `$$…$$`, `${2}^{32}$` и `\$5`
 * в той же фикстуре остаются чистыми (правило срабатывает ровно один раз).
 *
 * T8.3 (L018 v2): warn только при признаках сырого LaTeX — `$1…$3n$`/`$1 + 2$`
 * (незакрытая формула), `$1 + 2$ then $5 … $10` или TeX-маркеры между `$`.
 * Настоящие суммы чисты: в фикстуре `raw` по-прежнему единственный warn, а
 * новый пункт `prices` (`$5 … $10`, `$100` в одном узле) и `money` (`\$5`,
 * `\$10`) — без срабатываний; `display` (`$$2^{32}$$`, `${2}^{32}$`) — тоже.
 *
 * Замечания по фикстурам (SPEC §7, прецеденты T1.5c):
 * - L003 игнорирует `data-locked` (и вложенные) — поэтому его фикстура содержит
 *   два НЕ-locked абсолютно позиционированных элемента; пересечение locked-элементов
 *   демонстрирует чистая `basic/free` (0 issues).
 * - L007 — «слайд без заголовка»: любой измеренный h1–h4 с текстом считается
 *   заголовком, поэтому фикстура — `code-full` с необязательным `title`,
 *   пропущенным (как в тестах T1.5b); h3 на таком слайде был бы заголовком.
 * - L008 — `object-fit: fill` поверх `contain` раскладки: измеренный бокс 1728×722.39
 *   против натуральных 640×360 (заявленные width/height 640×480 дают тот же
 *   дефект в fallback), искажение 33.52% > 2%.
 */

import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { RULE_IDS, createEngine, lintDeck, type Issue, type RenderEngine } from '@prs/core';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 60_000 });

const REPO = resolve(import.meta.dirname, '../../..');
const LINT = join(REPO, 'fixtures/lint');
const DECKS = join(REPO, 'fixtures/decks');

/** Ожидаемая severity из SPEC §7 (у L005 в фикстуре — warn: 755 символов > 600, ≤ 900). */
const SEVERITY: Readonly<Record<string, 'error' | 'warn'>> = {
  L001: 'error',
  L002: 'error',
  L003: 'error',
  L004: 'warn',
  L005: 'warn',
  L006: 'error',
  L007: 'warn',
  L008: 'warn',
  L009: 'warn',
  L010: 'error',
  L011: 'warn',
  L012: 'error',
  L013: 'error',
  L014: 'warn',
  L015: 'error',
  L016: 'warn',
  L017: 'warn',
  L018: 'warn',
};

/** Ожидаемый elementId: `undefined` — issue уровня слайда/темы (без поля elementId). */
const ELEMENT_ID: Readonly<Record<string, string | undefined>> = {
  L001: 'wide',
  L002: 'left',
  L003: 'card-a',
  L004: 'tiny',
  L005: undefined,
  L006: 'bullets',
  L007: undefined,
  L008: 'image',
  L009: 'muted',
  L010: 'table',
  L011: 'code-main',
  L012: 'bad-script',
  L013: 'off-canvas',
  L014: 'b1',
  L015: undefined,
  L016: 'bullets',
  L017: 'long',
  L018: 'raw',
};

/** Ошибки компиляции, которые обязана дать фикстура (и только они). */
const COMPILE_ERRORS: Readonly<Record<string, readonly string[]>> = {
  L006: ['E225'],
  L012: ['E225'],
  L015: ['E219'],
};

/** Ожидаемый slideId issue: у L015 — файл темы, у остальных — id слайда `lNNN`. */
function slideIdOf(rule: string): string {
  return rule === 'L015' ? 'theme/tokens.css' : rule.toLowerCase();
}

let engine: RenderEngine;

beforeAll(() => {
  engine = createEngine();
});

afterAll(async () => {
  await engine.close();
});

const lintDirs = readdirSync(LINT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

describe('lint-fixtures: 18 правил, по одной фикстуре на правило', () => {
  it('набор папок: L001–L018 + clean, лишних нет; в каждой — deck.yaml и ровно один слайд', () => {
    expect(RULE_IDS).toHaveLength(18);
    expect(lintDirs).toEqual([...RULE_IDS, 'clean'].sort());
    for (const dir of lintDirs) {
      const files = readdirSync(join(LINT, dir, 'slides'));
      expect(files, `${dir}/slides`).toHaveLength(1);
      expect(files[0], `${dir}/slides`).toMatch(/^01-.+\.html$/);
      expect(readdirSync(join(LINT, dir)), dir).toContain('deck.yaml');
    }
  });

  for (const rule of RULE_IDS) {
    it(
      `${rule}: ровно одна issue ${rule}/${SEVERITY[rule]} на ожидаемом элементе; других правил нет`,
      async () => {
        const result = await lintDeck(join(LINT, rule), { engine });
        expect(result.issues).toHaveLength(1);
        const issue = result.issues[0] as Issue;
        const expectedElement = ELEMENT_ID[rule];
        expect({ rule: issue.rule, severity: issue.severity, slideId: issue.slideId }).toEqual({
          rule,
          severity: SEVERITY[rule],
          slideId: slideIdOf(rule),
        });
        if (expectedElement === undefined) {
          // Issue уровня слайда/темы: поля elementId нет вовсе (SPEC §7: elementId?).
          expect(issue.elementId).toBeUndefined();
          expect(Object.prototype.hasOwnProperty.call(issue, 'elementId')).toBe(false);
        } else {
          expect(issue.elementId).toBe(expectedElement);
        }
        expect(issue.message.length).toBeGreaterThan(0);
        expect(issue.metrics).toBeTypeOf('object');
        // Ровно одна issue => summary = 1 error или 1 warn, второй счётчик — 0.
        expect(result.summary).toEqual({
          errors: SEVERITY[rule] === 'error' ? 1 : 0,
          warnings: SEVERITY[rule] === 'warn' ? 1 : 0,
        });
        // Ошибки компиляции: только ожидаемые (L006/L012 — E225, L015 — E219), у прочих их нет.
        expect(result.errors.map((error) => error.code)).toEqual(COMPILE_ERRORS[rule] ?? []);
        // Слайд один: его issues совпадают с общими (для L015 тема идёт первой, слайд чист).
        expect(result.slides).toHaveLength(1);
        expect(result.slides[0]?.id).toBe(rule.toLowerCase());
        if (rule === 'L015') {
          expect(result.slides[0]?.issues).toEqual([]);
          expect(result.issues[0]?.slideId).toBe('theme/tokens.css');
          // L015 — прокси validateTokensCss: E219 несёт позицию и причину unknown-token.
          expect(result.errors[0]?.code).toBe('E219');
          expect(result.errors[0]?.message).toContain('--prs-color-brand');
        } else {
          expect(result.slides[0]?.issues).toEqual(result.issues);
        }
      },
      30_000,
    );
  }
});

describe('lint-fixtures: чистые деки — 0 issues, 0 ошибок', () => {
  const cleanDecks: ReadonlyArray<{ readonly id: string; readonly root: string }> = [
    { id: 'clean', root: join(LINT, 'clean') },
    { id: 'basic', root: join(DECKS, 'basic') },
    { id: 'cyrillic', root: join(DECKS, 'cyrillic') },
    { id: 'real/binary-search', root: join(DECKS, 'real', 'binary-search') },
  ];

  for (const deck of cleanDecks) {
    it(
      `${deck.id}: lintDeck → issues: [], errors: [], summary 0/0`,
      async () => {
        const result = await lintDeck(deck.root, { engine });
        expect(result.errors.map((error) => error.toString())).toEqual([]);
        expect(result.issues).toEqual([]);
        expect(result.summary).toEqual({ errors: 0, warnings: 0 });
        expect(result.slides.length).toBeGreaterThan(0);
        for (const slide of result.slides) expect(slide.issues, slide.id).toEqual([]);
      },
      deck.id === 'clean' ? 30_000 : 120_000,
    );
  }
});
