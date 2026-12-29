/**
 * L004 (мелкий шрифт), L005 (плотность текста, два порога), L007 (нет заголовка),
 * L009 (контраст). Реальные inline-слайды через `renderStatic` + Chromium;
 * пограничные случаи — синтетические измерения (быстро и точно).
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createEngine, getRule, runRules } from '@prs/core';
import {
  CLEAN_TITLE,
  DEFAULT_TOKENS,
  ctxFor,
  lintRendered,
  makeMeasurements,
} from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

let engine: ReturnType<typeof createEngine>;
beforeAll(() => {
  engine = createEngine();
});
afterAll(async () => {
  await engine.close();
});

const rule = (id: string) => {
  const found = getRule(id);
  if (found === undefined) throw new Error(`Правило ${id} не найдено`);
  return found;
};

describe('L004 — шрифт меньше --prs-size-small × 0.75', () => {
  it('дефект: li 12px < 18px → warn с id и числами; остальные правила молчат', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets">
      <li data-id="b1" style="font-size:12px">Мелкий текст</li>
      <li data-id="b2">Обычный текст</li>
    </ul>`;
    const { issues } = await lintRendered(engine, 'bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'b1',
      rule: 'L004',
      severity: 'warn',
      metrics: { fontSize: 12, threshold: 18, sizeSmall: 24 },
    });
    expect(issues[0]?.message).toContain('«b1»');
    expect(issues[0]?.message).toContain('12');
    expect(issues[0]?.message).toContain('18');
    expect(issues[0]?.message).toContain('--prs-size-small');
    expect(issues[0]?.message).toMatch(/мелк/);
  });

  it('чисто: обычный li (32px) → L004 молчит', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Первый тезис</li><li data-id="b2">Второй тезис</li></ul>`;
    expect((await lintRendered(engine, 'bullets', body)).issues).toEqual([]);
  });

  it('граница: ровно 18px (= 24 × 0.75) ещё допустимо → L004 молчит', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1" style="font-size:18px">Ровно восемнадцать</li></ul>`;
    expect((await lintRendered(engine, 'bullets', body)).issues).toEqual([]);
  });

  it('порог читается из токена: size-small 40px → порог 30px; ключ с префиксом --prs- тоже работает', () => {
    const m = makeMeasurements([{ id: 'el', fontSize: 28, textChars: 5 }]);
    const custom = ctxFor('bullets', { tokens: { ...DEFAULT_TOKENS, 'size-small': '40px' } });
    const issues = runRules([rule('L004')], m, custom, 's');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.metrics).toMatchObject({ fontSize: 28, threshold: 30, sizeSmall: 40 });
    expect(issues[0]?.message).toContain('28px < 30px');
    // Без override (24px) порог 18px → 28px допустимо.
    expect(runRules([rule('L004')], m, ctxFor('bullets'), 's')).toEqual([]);
    // Ключ `--prs-size-small` (как в lint-core) поддерживается наравне с `size-small`.
    const prefixed = ctxFor('bullets', { tokens: { '--prs-size-small': '40px' } });
    expect(runRules([rule('L004')], m, prefixed, 's')).toHaveLength(1);
  });

  it('free: мелкий шрифт не проверяется (SPEC §5)', () => {
    const m = makeMeasurements([{ id: 'x', fontSize: 8 }]);
    expect(runRules([rule('L004')], m, ctxFor('free'), 's')).toEqual([]);
  });

  it('T1.5c nit: элемент без видимого текста (textChars=0) с мелким шрифтом — не дефект L004', async () => {
    const m = makeMeasurements([
      { id: 'text', fontSize: 12, textChars: 5 },
      { id: 'empty', fontSize: 12, textChars: 0 },
    ]);
    const issues = runRules([rule('L004')], m, ctxFor('bullets'), 's');
    expect(issues.map((issue) => issue.elementId)).toEqual(['text']);
    // Реальный Chromium: пустой li с font-size:12px не даёт L004 (и других правил).
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Обычный текст</li><li data-id="empty" style="font-size:12px"></li></ul>`;
    expect((await lintRendered(engine, 'bullets', body)).issues).toEqual([]);
  });
});

describe('L005 — плотность текста (>600 warn, >900 error)', () => {
  const para = 'слово '.repeat(60).trim(); // 359 видимых символов
  const longPara = 'слово '.repeat(84).trim(); // 503 символа

  it('warn: two-col, 745 символов → один L005 warn (не error)', async () => {
    const body = `${CLEAN_TITLE}
      <div data-slot="left" data-id="left"><h3>Слева</h3><p>${para}</p></div>
      <div data-slot="right" data-id="right"><h3>Справа</h3><p>${para}</p></div>`;
    const { issues } = await lintRendered(engine, 'two-col', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L005', severity: 'warn' });
    expect(issues[0]?.elementId).toBeUndefined();
    expect(issues[0]?.metrics).toMatchObject({ textChars: 745, threshold: 600, severity: 'warn' });
    expect(issues[0]?.message).toContain('745');
    expect(issues[0]?.message).toContain('600');
    expect(issues[0]?.message).toContain('«right»');
    expect(issues[0]?.message).toMatch(/warn/);
  });

  it('error: two-col, 1033 символа → один L005 error (порог 900)', async () => {
    const body = `${CLEAN_TITLE}
      <div data-slot="left" data-id="left"><h3>Слева</h3><p>${longPara}</p></div>
      <div data-slot="right" data-id="right"><h3>Справа</h3><p>${longPara}</p></div>`;
    const { issues } = await lintRendered(engine, 'two-col', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ rule: 'L005', severity: 'error' });
    expect(issues[0]?.metrics).toMatchObject({ textChars: 1033, threshold: 900, severity: 'error' });
    expect(issues[0]?.message).toContain('1033');
    expect(issues[0]?.message).toContain('900');
    expect(issues[0]?.message).toMatch(/error/);
    expect(issues[0]?.message).toContain('«right»');
  });

  it('чисто: короткий two-col → L005 молчит', async () => {
    const body = `${CLEAN_TITLE}<div data-slot="left" data-id="left"><h3>Слева</h3><p>Текст слева</p></div><div data-slot="right" data-id="right"><h3>Справа</h3><p>Текст справа</p></div>`;
    expect((await lintRendered(engine, 'two-col', body)).issues).toEqual([]);
  });

  it('free: плотность текста не проверяется (SPEC §5), даже >600 символов', async () => {
    const body = `<p data-id="long">${'слово '.repeat(120).trim()}</p>`; // 719 символов
    expect((await lintRendered(engine, 'free', body)).issues).toEqual([]);
  });
});

describe('L007 — слайд без заголовка', () => {
  it('дефект: code-full без title (title опционален) → один L007 warn', async () => {
    const body = '<pre data-slot="code" data-id="code-main"><code class="language-ts">const x = 1;\nexport default x;</code></pre>';
    const { issues } = await lintRendered(engine, 'code-full', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      rule: 'L007',
      severity: 'warn',
      metrics: { layout: 'code-full', headings: 0, elements: 1 },
    });
    expect(issues[0]?.elementId).toBeUndefined();
    expect(issues[0]?.message).toMatch(/без заголовка/);
    expect(issues[0]?.message).toContain('0');
    expect(issues[0]?.message).toContain('1');
    expect(issues[0]?.message).toContain('code-full');
    // Issue уровня слайда: elementId отсутствует (не undefined-поле), остальные поля SPEC §7 на месте.
    expect(Object.keys(issues[0] as object).sort()).toEqual(['message', 'metrics', 'rule', 'severity', 'slideId']);
  });

  it('чисто: bullets с h2 title → L007 молчит', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Тезис</li></ul>`;
    expect((await lintRendered(engine, 'bullets', body)).issues).toEqual([]);
  });

  it('исключения: quote без заголовка — чисто; title — чисто', async () => {
    const quote = '<blockquote data-slot="text" data-id="quote">Короткая цитата.</blockquote><p data-slot="author" data-id="author">— Автор</p>';
    expect((await lintRendered(engine, 'quote', quote)).issues).toEqual([]);
    const title = '<h1 data-slot="title" data-id="title">Заголовок презентации</h1><p data-slot="subtitle" data-id="subtitle">Подзаголовок</p><p data-slot="meta" data-id="meta">Автор · 2026</p>';
    expect((await lintRendered(engine, 'title', title)).issues).toEqual([]);
  });

  it('исключения (чистая функция): title, quote, image-focus, free — без заголовка молчат; bullets/section/code-full — warn', () => {
    const m = makeMeasurements([{ id: 'p1', kind: 'text', textChars: 5 }]);
    for (const layout of ['title', 'quote', 'image-focus', 'free']) {
      expect(runRules([rule('L007')], m, ctxFor(layout), 's'), layout).toEqual([]);
    }
    for (const layout of ['bullets', 'section', 'code-full', 'image-side', 'table']) {
      const issues = runRules([rule('L007')], m, ctxFor(layout), 's');
      expect(issues, layout).toHaveLength(1);
      expect(issues[0]?.message).toContain(layout);
    }
  });

  it('пустой заголовок не считается заголовком: h2 с textChars 0 → L007', () => {
    const m = makeMeasurements([{ id: 'title', kind: 'heading', textChars: 0 }]);
    expect(runRules([rule('L007')], m, ctxFor('bullets'), 's')).toHaveLength(1);
  });
});

describe('L009 — контраст текста < 4.5', () => {
  it('дефект: li color #999999 на белом (2.84) → один L009 warn с id и числами', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1" style="color:#999999">Серый текст</li><li data-id="b2">Обычный текст</li></ul>`;
    const { issues } = await lintRendered(engine, 'bullets', body);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      elementId: 'b1',
      rule: 'L009',
      severity: 'warn',
      metrics: { threshold: 4.5, color: 'rgb(153, 153, 153)', backgroundColor: 'rgb(255, 255, 255)' },
    });
    expect(issues[0]?.metrics.contrastRatio).toBeCloseTo(2.849, 2);
    expect(issues[0]?.message).toContain('«b1»');
    expect(issues[0]?.message).toContain('2.84 < 4.5');
    expect(issues[0]?.message).toContain('rgb(153, 153, 153)');
    expect(issues[0]?.message).toContain('rgb(255, 255, 255)');
    expect(issues[0]?.message).toMatch(/контраст/);
  });

  it('чисто: стандартные цвета темы (fg на bg) → L009 молчит', async () => {
    const body = `${CLEAN_TITLE}<ul data-slot="bullets" data-id="bullets"><li data-id="b1">Обычный текст</li></ul>`;
    expect((await lintRendered(engine, 'bullets', body)).issues).toEqual([]);
  });

  it('граница 4.5: #767676 на белом (4.54) — чисто; #777777 (4.47, усечение вниз) — L009', () => {
    const l009 = rule('L009');
    const at = (color: string) =>
      runRules(
        [l009],
        makeMeasurements([{ id: 'el', textChars: 5, color }]),
        ctxFor('bullets'),
        's',
      );
    expect(at('rgb(118, 118, 118)')).toEqual([]);
    const issues = at('rgb(119, 119, 119)');
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toContain('4.47 < 4.5');
  });

  it('эффективный фон: собственный фон элемента важнее фона слайда', () => {
    const issues = runRules(
      [rule('L009')],
      makeMeasurements([{ id: 'el', textChars: 5, color: 'rgb(40, 40, 40)', backgroundColor: 'rgb(20, 20, 20)' }]),
      ctxFor('bullets'),
      's',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.metrics).toMatchObject({
      color: 'rgb(40, 40, 40)',
      backgroundColor: 'rgb(20, 20, 20)',
    });
    expect(issues[0]?.message).toContain('rgb(20, 20, 20)');
  });

  it('эффективный фон: прозрачный фон элемента → цвет слайда из токена color-bg', () => {
    const issues = runRules(
      [rule('L009')],
      makeMeasurements([{ id: 'el', textChars: 5, color: 'rgb(31, 35, 40)', backgroundColor: 'rgba(0, 0, 0, 0)' }]),
      ctxFor('bullets', { tokens: { ...DEFAULT_TOKENS, 'color-bg': '#000000' } }),
      's',
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.metrics.backgroundColor).toBe('rgb(0, 0, 0)');
    expect(issues[0]?.message).toContain('rgb(0, 0, 0)');
    // На дефолтном белом тот же текст проходит.
    expect(
      runRules(
        [rule('L009')],
        makeMeasurements([{ id: 'el', textChars: 5, color: 'rgb(31, 35, 40)', backgroundColor: 'rgba(0, 0, 0, 0)' }]),
        ctxFor('bullets'),
        's',
      ),
    ).toEqual([]);
  });

  it('нет текста / неразбираемый цвет → L009 молчит; free не проверяется', () => {
    expect(
      runRules([rule('L009')], makeMeasurements([{ id: 'img', kind: 'image', textChars: 0, color: 'rgb(255,255,255)' }]), ctxFor('bullets'), 's'),
    ).toEqual([]);
    expect(
      runRules([rule('L009')], makeMeasurements([{ id: 'el', textChars: 5, color: 'color(display-p3 1 1 1)' }]), ctxFor('bullets'), 's'),
    ).toEqual([]);
    expect(
      runRules([rule('L009')], makeMeasurements([{ id: 'el', textChars: 5, color: 'rgb(153, 153, 153)' }]), ctxFor('free'), 's'),
    ).toEqual([]);
  });
});
