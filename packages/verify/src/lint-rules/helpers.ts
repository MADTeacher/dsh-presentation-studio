/**
 * Общие помощники тестов `lint-rules` (T1.5b): inline-слайды, контекст из
 * каталога T1.2, рендер `renderStatic` и запуск правил через реальный Chromium.
 */

import {
  allRules,
  getLayout,
  lintSlide,
  loadDefaultTokensCss,
  parseSlide,
  renderStatic,
  resolveTokens,
  slideFromParsed,
  type Issue,
  type ElementMetrics,
  type LintRuleContext,
  type LoadedSlide,
  type Measurements,
  type Rule,
  type RuleContext,
} from '@prs/core';

/** Токены темы `default` (ключи без `--prs-` — как их отдаёт `resolveTokens`). */
export const DEFAULT_TOKENS: Readonly<Record<string, string>> = resolveTokens(loadDefaultTokensCss());

/** Контекст правила для раскладки: `constraints` — из каталога T1.2 (`getLayout`), токены — `default`. */
export function ctxFor(layout: string, extra: Partial<LintRuleContext> = {}): RuleContext {
  const def = getLayout(layout);
  return {
    layout,
    constraints: def?.constraints ?? {},
    tokens: DEFAULT_TOKENS,
    ...extra,
  } as RuleContext;
}

/** Слайд из inline-исходника (front matter + тело), как его отдаёт `readDeck`/`reconcileIds`. */
export function makeSlide(source: string, id?: string, file = 'slides/01-test.html'): LoadedSlide {
  const parsed = parseSlide(source, { file });
  const slide = slideFromParsed(parsed, { index: 0, file });
  if (id === undefined) return slide;
  return { ...slide, id };
}

/** Исходник слайда: front matter `id/layout/title` + тело. */
export function slideSource(layout: string, body: string, id = 'test-slide'): string {
  return `---\nid: ${id}\nlayout: ${layout}\ntitle: Тестовый слайд\n---\n${body.trim()}\n`;
}

export interface RenderedSlide {
  readonly slide: LoadedSlide;
  readonly html: string;
  readonly ctx: RuleContext;
}

/** Слайд + статичный HTML `render('static')` (слои темы T1.3) + контекст правила. */
export function renderedSlide(layout: string, body: string, options: { id?: string; extra?: Partial<LintRuleContext> } = {}): RenderedSlide {
  const source = slideSource(layout, body, options.id ?? 'test-slide');
  const slide = makeSlide(source);
  const bodyHtml = slide.source.slice(slide.parsed.bodyOffset);
  const html = renderStatic(slide, bodyHtml, {});
  const ctx = ctxFor(slide.layout, { slide, html, ...(options.extra ?? {}) });
  return { slide, html, ctx };
}

/** Минимальный HTML с `.prs-slide` (1920×1080, белый фон, Inter/системный шрифт) + тело. */
export function minimalHtml(body: string): string {
  return [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><style>',
    'html,body{margin:0;padding:0}',
    '.prs-slide{position:relative;width:1920px;height:1080px;overflow:hidden;box-sizing:border-box;margin:0;padding:0;background:#ffffff;color:#1f2328;font-family:Arial,Helvetica,sans-serif;font-size:32px;line-height:1.4}',
    '</style></head><body>',
    '<div class="prs-slide">',
    body,
    '</div></body></html>',
  ].join('\n');
}

/** Измерить HTML движком и прогнать правила (по умолчанию — `allRules`). */
export async function lintHtml(
  engine: Parameters<typeof lintSlide>[0],
  html: string,
  ctx: RuleContext,
  rules: readonly Rule[] = allRules,
  slideId = 'test-slide',
): Promise<Issue[]> {
  return lintSlide(engine, html, ctx, rules, slideId);
}

/** Отрендерить inline-слайд через `renderStatic` и прогнать правила. */
export async function lintRendered(
  engine: Parameters<typeof lintSlide>[0],
  layout: string,
  body: string,
  options: { id?: string; rules?: readonly Rule[]; extra?: Partial<LintRuleContext> } = {},
): Promise<{ slide: LoadedSlide; html: string; ctx: RuleContext; issues: Issue[] }> {
  const { slide, html, ctx } = renderedSlide(layout, body, {
    ...(options.id !== undefined ? { id: options.id } : {}),
    ...(options.extra !== undefined ? { extra: options.extra } : {}),
  });
  const issues = await lintHtml(engine, html, ctx, options.rules ?? allRules, slide.id);
  return { slide, html, ctx, issues };
}

/** Пустые измерения для правил, которым DOM не нужен. */
export const EMPTY_MEASUREMENTS: Measurements = {
  canvas: { width: 1920, height: 1080 },
  fontsStatus: 'loaded',
  rootFound: true,
  elements: [],
};

/** Синтетические измерения для чистых тестов правил (без браузера). */
export function makeMeasurements(elements: readonly Partial<ElementMetrics>[] = []): Measurements {
  return {
    canvas: { width: 1920, height: 1080 },
    fontsStatus: 'loaded',
    rootFound: true,
    elements: elements.map((partial, index) => ({
      id: `el-${index + 1}`,
      tagName: 'div',
      box: { left: 0, top: 0, width: 100, height: 20 },
      scrollWidth: 100,
      clientWidth: 100,
      scrollHeight: 20,
      clientHeight: 20,
      fontSize: 32,
      textChars: 0,
      locked: false,
      slot: null,
      kind: 'other' as const,
      fragment: null,
      parentId: null,
      color: 'rgb(31, 35, 40)',
      backgroundColor: 'rgba(0, 0, 0, 0)',
      objectFit: 'fill',
      complete: true,
      naturalWidth: 0,
      naturalHeight: 0,
      ...partial,
    })),
  };
}

/** Ожидаемая таблица `id → severity` из SPEC §7 (L001–L015) + L016/L017 (дополнение оркестратора) + L018 (T7.4). */
export const SPEC_SEVERITIES: Readonly<Record<string, string>> = {
  L001: 'error',
  L002: 'error',
  L003: 'error',
  L004: 'warn',
  L005: 'warn/error',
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

/** Заголовок слайда для «чистых» фикстур. */
export const CLEAN_TITLE = '<h2 data-slot="title" data-id="title">Чистый заголовок</h2>';

/** Короткий чистый код с языком (L011: 2 строки, язык есть). */
export const CLEAN_CODE = '<pre data-slot="code" data-id="code-main"><code class="language-ts">const x = 1;\nexport default x;</code></pre>';
