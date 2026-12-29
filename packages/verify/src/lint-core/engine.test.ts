import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import {
  ENGINE_ERROR,
  ERROR_CODES,
  PresentationError,
  type ChromiumLike,
  countPdfPages,
  createEngine,
  type ErrorCode,
  type RenderEngine,
} from '@prs/core';

import { SLIDE_BODY, SLIDE_DOCUMENT, pngSize } from './fixture';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const colored = (color: string, text: string): string =>
  `<!doctype html><html><head><style>html,body{margin:0}</style></head><body><div class="prs-slide" style="width:1920px;height:1080px;background:${color}"><div style="position:absolute;left:10px;top:10px;width:200px;height:100px;background:#000;color:#fff;font:32px sans-serif">${text}</div></div></body></html>`;

describe('engine: singleton и close', () => {
  let engine: RenderEngine;
  beforeAll(() => {
    engine = createEngine();
  });
  afterAll(async () => {
    await engine.close();
  });

  it('два вызова → один launch (singleton, lazy)', async () => {
    expect(engine.launches).toBe(0);
    await engine.withPage(SLIDE_DOCUMENT, async (measure) => (await measure()).canvas.width);
    await engine.screenshot(SLIDE_BODY, { width: 320 });
    expect(engine.launches).toBe(1);
  });

  it('после close() новый createEngine снова работает', async () => {
    const first = createEngine();
    await first.screenshot(SLIDE_BODY, { width: 320 });
    expect(first.launches).toBe(1);
    await first.close();
    const second = createEngine();
    const size = pngSize(await second.screenshot(SLIDE_BODY, { width: 320 }));
    expect(second.launches).toBe(1);
    expect(size).toEqual({ width: 320, height: 180 });
    await second.close();
  });
});

describe('engine: screenshot', () => {
  let engine: RenderEngine;
  beforeAll(() => {
    engine = createEngine();
  });
  afterAll(async () => {
    await engine.close();
  });

  it('по умолчанию → PNG 1920×1080', async () => {
    const png = await engine.screenshot(SLIDE_DOCUMENT);
    expect(pngSize(png)).toEqual({ width: 1920, height: 1080 });
  });

  it('width 768 → PNG 768×432 (deviceScaleFactor 0.4)', async () => {
    const png = await engine.screenshot(SLIDE_BODY, { width: 768 });
    expect(pngSize(png)).toEqual({ width: 768, height: 432 });
  });

  it('clip в координатах холста → PNG размера clip', async () => {
    const png = await engine.screenshot(SLIDE_BODY, { clip: { x: 100, y: 200, width: 100, height: 50 } });
    expect(pngSize(png)).toEqual({ width: 100, height: 50 });
  });

  it('clip × width масштабирует кадр: 100×50 при width 960 → 50×25', async () => {
    const png = await engine.screenshot(SLIDE_BODY, {
      width: 960,
      clip: { x: 100, y: 200, width: 100, height: 50 },
    });
    expect(pngSize(png)).toEqual({ width: 50, height: 25 });
  });

  it('детерминирован: одинаковый слайд → одинаковые байты', async () => {
    const a = await engine.screenshot(colored('#ff0000', 'A'), { width: 480 });
    const b = await engine.screenshot(colored('#ff0000', 'A'), { width: 480 });
    const c = await engine.screenshot(colored('#0000ff', 'A'), { width: 480 });
    expect(a.equals(b)).toBe(true);
    expect(a.equals(c)).toBe(false);
  });

  it('недопустимая ширина → PresentationError E103', async () => {
    await expect(engine.screenshot(SLIDE_BODY, { width: 0 })).rejects.toMatchObject({
      name: 'PresentationError',
      code: ENGINE_ERROR.argument,
    });
  });
});

describe('engine: pdf', () => {
  let engine: RenderEngine;
  beforeAll(() => {
    engine = createEngine();
  });
  afterAll(async () => {
    await engine.close();
  });

  const slides = (n: number): string[] =>
    Array.from({ length: n }, (_, i) =>
      colored(['#ff0000', '#00ff00', '#0000ff'][i % 3] ?? '#000000', `Слайд ${i + 1}`),
    );

  it('3 слайда → PDF с 3 страницами, заголовок %PDF', async () => {
    const pdf = await engine.pdf(slides(3));
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
    expect(countPdfPages(pdf)).toBe(3);
  });

  it('подсчёт страниц по байтам надёжен: 1 и 10 слайдов → 1 и 10', async () => {
    expect(countPdfPages(await engine.pdf(slides(1)))).toBe(1);
    expect(countPdfPages(await engine.pdf(slides(10)))).toBe(10);
  });

  it('25 слайдов с литералами `/Type /Page` и `/Type /Pages` в тексте → ровно 25 страниц', async () => {
    // T1.5a report claimed this case; the test now pins it: the page dictionaries of the
    // PDF tree (25 = 8 + 8 + 8 + 1 nodes) are counted, the slide text is not.
    const tricky = Array.from({ length: 25 }, (_, i) =>
      colored(['#ff0000', '#00ff00', '#0000ff'][i % 3] ?? '#000000', `Слайд ${i + 1}: /Type /Page и /Type /Pages`),
    );
    const pdf = await engine.pdf(tricky);
    expect(countPdfPages(pdf)).toBe(25);
  });

  it('pageBreak: "css" — размер и разрывы задаёт слайд', async () => {
    // Низкие слайды без break-after слипаются → 1 страница; с break-after:page → 3.
    const flat = slides(3).map((s) =>
      s.replace('height:1080px', 'height:300px').replace('width:1920px', 'width:600px'),
    );
    const flowing = flat.map((s) =>
      s.replace('<body>', '<body><style>.prs-slide{break-after:page;page-break-after:always}</style>'),
    );
    expect(countPdfPages(await engine.pdf(flat, { pageBreak: 'css' }))).toBe(1);
    expect(countPdfPages(await engine.pdf(flowing, { pageBreak: 'css' }))).toBe(3);
  });

  it('пустой список → PresentationError E103', async () => {
    await expect(engine.pdf([])).rejects.toMatchObject({
      code: ENGINE_ERROR.argument,
    });
  });
});

describe('countPdfPages: сконструированные байты', () => {
  const bytesOf = (text: string): Uint8Array => Buffer.from(text, 'latin1');
  const RAW_PAGE_RE = /\/Type\s*\/Page(?![A-Za-z])/g;
  /** Minimal PDF-like bytes: one page dictionary + one stream object with `payload` and a `/Length` field. */
  function pdfWithStream(payload: string, length: string): { readonly pdf: Uint8Array; readonly rawPages: number } {
    const pdf = bytesOf([
      '%PDF-1.4\n',
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n',
      `4 0 obj\n<< /Length ${length} >>\nstream\n`,
      payload,
      '\nendstream\nendobj\n%%EOF\n',
    ].join(''));
    return { pdf, rawPages: (Buffer.from(pdf).toString('latin1').match(RAW_PAGE_RE) ?? []).length };
  }

  it('одна страница + литерал `( /Type /Page )` в потоке → 1 (поток пропущен по /Length)', () => {
    const payload = 'BT ( /Type /Page ) Tj ET';
    const { pdf, rawPages } = pdfWithStream(payload, String(payload.length));
    expect(rawPages).toBe(2); // the page dictionary + the literal inside the stream
    expect(countPdfPages(pdf)).toBe(1);
  });

  it('пропуск по /Length устойчив к `endstream` и `/Type /Page` внутри данных потока', () => {
    const payload = 'BT ( endstream /Type /Page ) Tj ET';
    const { pdf, rawPages } = pdfWithStream(payload, String(payload.length));
    expect(rawPages).toBe(2);
    expect(countPdfPages(pdf)).toBe(1);
  });

  it('косвенная ссылка `/Length N 0 R` → fallback к старому подсчёту: литерал в потоке считается', () => {
    const payload = 'BT ( /Type /Page ) Tj ET';
    const { pdf, rawPages } = pdfWithStream(payload, '8 0 R');
    expect(rawPages).toBe(2);
    expect(countPdfPages(pdf)).toBe(2);
  });

  it('T1.11 m4: /Length только верхнего уровня словаря — вложенный /DecodeParms << /Length 5 >> не сбивает, строка с `>>`/`stream` не ломает владельца', () => {
    const payload = '(/Type /Page)xxxx';
    expect(payload).toHaveLength(17);
    const payloadBytes = (dict: string): Uint8Array =>
      bytesOf([
        '%PDF-1.4\n',
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n',
        `4 0 obj\n<< ${dict} >>\nstream\n`,
        payload,
        '\nendstream\nendobj\n%%EOF\n',
      ].join(''));
    // Nested /Length before the real one; a literal string holds `>> stream` and `(…)`.
    expect(countPdfPages(payloadBytes('/Type /XObject /DecodeParms << /Length 5 >> /Length 17 /Title (a >> stream b)'))).toBe(1);
    // Top-level /Length before the nested dictionary.
    expect(countPdfPages(payloadBytes('/Length 17 /DecodeParms << /Length 5 >> /Title (x)'))).toBe(1);
    // Nested /Length is not a direct top-level length → fallback plain byte scan (literal counts).
    expect(countPdfPages(payloadBytes('/Type /XObject /DecodeParms << /Length 5 >> /Title (x)'))).toBe(2);
    // `/Length` inside a literal string is not a dictionary entry either → fallback.
    expect(countPdfPages(payloadBytes('/Title (/Length 17) /Type /XObject'))).toBe(2);
  });
});

describe('engine: ошибки — PresentationError с причиной', () => {
  it('Chromium не запускается → E100, cause сохранён', async () => {
    const cause = new Error("Executable doesn't exist at C:\\ms-playwright\\chromium");
    const fake = {
      launch: async () => {
        throw cause;
      },
    } as unknown as ChromiumLike;
    const engine = createEngine({ chromium: fake });
    const error = await engine.screenshot(SLIDE_BODY).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    expect(error).toMatchObject({ code: ENGINE_ERROR.launch });
    expect((error as PresentationError).cause).toBe(cause);
    expect((error as PresentationError).message).toMatch(/playwright install chromium/);
    // T7.1 (Q7): the hint also names the installed bundle's profile script; the
    // original `pnpm exec playwright install chromium` substring stays intact.
    expect((error as PresentationError).message).toContain('scripts/setup-browser.mjs');
    expect((error as PresentationError).message).toContain('node_modules/@madteacher/dsh-presentation-studio');
    await engine.close();
  });

  it('ошибка страницы (newContext упал) → E101 с cause', async () => {
    const cause = new Error('Target closed');
    const fake = {
      launch: async () => ({
        newContext: async () => {
          throw cause;
        },
        close: async () => undefined,
      }),
    } as unknown as ChromiumLike;
    const engine = createEngine({ chromium: fake });
    const error = await engine.withPage(SLIDE_BODY, async () => 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PresentationError);
    expect(error).toMatchObject({ code: ENGINE_ERROR.render });
    expect((error as PresentationError).cause).toBe(cause);
    await engine.close();
  });

  it('таймаут: страница с setTimeout + короткий timeoutMs → E102 раньше таймера страницы (elapsed ≥ timeoutMs, верхняя граница с запасом)', async () => {
    // The page has its own long timer; the engine deadline (600 ms) fires first. `withDeadline`
    // does not cancel the Playwright operation — `withPage` closes the context in `finally`.
    // T1.1d risk note: 300 ms was too close to the Chromium launch time (the same timeout guards
    // launch; a slow machine would fail with the `launch` timeout instead of `withPage`).
    //
    // T5.3 C: `elapsed` is wall-clock and includes the Chromium launch + page open under a
    // loaded machine, so the old bounds were load tests, not deadline tests. Reproduced on a
    // single pinned core under load: the `launch` deadline (same `timeoutMs`, registered inside
    // `getBrowser()` BEFORE the outer `withPage` deadline) fired first → E102
    // «Таймаут движка рендера (600 мс): launch» at 1315 ms; the old test failed on BOTH
    // `elapsed < 1000` and `toContain('withPage')`, although the engine did exactly what the
    // contract says. The behaviour under test: the engine deadline yields E102 (the message
    // names the timed-out step: launch / goto / document.fonts.ready / withPage), not earlier
    // than `timeoutMs` and long before the page's own timer. The page timer is 30 s (far above
    // the 5 s wall-clock allowance), so actually waiting for the page would still fail; the
    // lower bound `elapsed >= timeoutMs` pins the real timeout value. No retry, no skip.
    const timeoutMs = 600;
    const pageTimerMs = 30_000;
    const elapsedUpperBoundMs = 5_000;
    const engine = createEngine({ timeoutMs });
    const started = performance.now();
    const error = await engine
      .withPage(SLIDE_BODY, async (_measure, page) => {
        await page.evaluate((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)), pageTimerMs);
      })
      .catch((e: unknown) => e);
    const elapsed = performance.now() - started;
    expect(error).toBeInstanceOf(PresentationError);
    expect(error).toMatchObject({ name: 'PresentationError', code: ENGINE_ERROR.timeout });
    expect((error as PresentationError).message).toContain('Таймаут движка рендера');
    expect((error as PresentationError).message).toMatch(/Таймаут движка рендера \(\d+ мс\): (?:launch|goto|document\.fonts\.ready|withPage)/);
    expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
    expect(elapsed).toBeLessThan(elapsedUpperBoundMs);
    await engine.close();
  });

  it('ошибка в fn страницы пробрасывается как есть (не оборачивается дважды)', async () => {
    // A real code from ERROR_CODES (E102 = ENGINE_TIMEOUT), not the wrapper's E101: a double
    // wrap would both change the identity and turn the code into E101.
    const realCode: ErrorCode = 'E102';
    expect(ERROR_CODES[realCode]).toBe('ENGINE_TIMEOUT');
    const boom = new PresentationError({ code: realCode, message: 'из fn' });
    const engine = createEngine();
    const error = await engine
      .withPage(SLIDE_BODY, async () => {
        throw boom;
      })
      .catch((e: unknown) => e);
    expect(error).toBe(boom);
    expect(error).toMatchObject({ name: 'PresentationError', code: realCode, message: 'из fn' });
    expect((error as PresentationError).cause).toBeUndefined();
    await engine.close();
  });
});
