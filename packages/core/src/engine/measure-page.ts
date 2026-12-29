/**
 * Подготовка HTML страницы для движка рендера: шрифты через `@font-face` → `file://` на
 * `node_modules` (ADR-06: Inter, JetBrains Mono, KaTeX), нормализация слайда (фрагмент или
 * полный документ) и сборка печатного документа для PDF.
 *
 * Шрифты работают только при `page.goto(file://…)` (SPIKE-03 §4.5), поэтому движок пишет
 * HTML во временный файл, а URL шрифтов — абсолютные `file://`.
 */

import { existsSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const nodeRequire = createRequire(import.meta.url);

/** Каталог пакета в `node_modules` (без чтения его `exports` вручную). */
export function resolvePackageDir(name: string): string {
  try {
    return dirname(nodeRequire.resolve(`${name}/package.json`));
  } catch {
    // Пакет без `./package.json` в exports — идём вверх от точки входа.
    let dir = dirname(nodeRequire.resolve(name));
    for (let i = 0; i < 4; i += 1) {
      if (existsSync(join(dir, 'package.json'))) return dir;
      dir = dirname(dir);
    }
    return dir;
  }
}

function fileUrl(path: string): string {
  return pathToFileURL(path).href;
}

export interface FontFace {
  family: string;
  file: string;
  weight: string;
  style: 'normal' | 'italic';
}

/** Шрифты темы `default` (ADR-06): latin + cyrillic (+latin-ext для Inter), woff2. */
export function collectFontFaces(): FontFace[] {
  const faces: FontFace[] = [];
  const inter = join(resolvePackageDir('@fontsource-variable/inter'), 'files');
  for (const subset of ['latin', 'latin-ext', 'cyrillic', 'cyrillic-ext']) {
    faces.push({
      family: 'Inter',
      file: join(inter, `inter-${subset}-wght-normal.woff2`),
      weight: '100 900',
      style: 'normal',
    });
  }
  const mono = join(resolvePackageDir('@fontsource/jetbrains-mono'), 'files');
  for (const weight of ['400', '700']) {
    for (const subset of ['latin', 'cyrillic']) {
      faces.push({
        family: 'JetBrains Mono',
        file: join(mono, `jetbrains-mono-${subset}-${weight}-normal.woff2`),
        weight,
        style: 'normal',
      });
    }
  }
  // KaTeX: семейства KaTeX_Main/Math/Size1–4/AMS/… — имя из имени файла.
  const katex = join(resolvePackageDir('katex'), 'dist', 'fonts');
  if (existsSync(katex)) {
    for (const name of readdirSync(katex)) {
      const match = /^KaTeX_([A-Za-z]+[0-9]*)-(Regular|Bold|Italic|BoldItalic)\.woff2$/.exec(name);
      if (!match) continue;
      faces.push({
        family: `KaTeX_${match[1] as string}`,
        file: join(katex, name),
        weight: (match[2] as string).startsWith('Bold') ? '700' : '400',
        style: (match[2] as string).endsWith('Italic') ? 'italic' : 'normal',
      });
    }
  }
  return faces.filter((face) => existsSync(face.file));
}

export function fontFaceCss(faces: readonly FontFace[]): string {
  return faces
    .map(
      (face) =>
        `@font-face{font-family:"${face.family}";font-style:${face.style};font-weight:${face.weight};font-display:block;src:url("${fileUrl(face.file)}") format("woff2")}`,
    )
    .join('\n');
}

/** CSS движка: сброс + `--prs-*` из ADR-06 (default), чтобы фрагмент слайда измерялся корректно. */
export const ENGINE_BASE_CSS = `
html,body{margin:0;padding:0;background:#fff}
.prs-slide{position:relative;overflow:hidden;width:1920px;height:1080px;box-sizing:border-box;
  font-family:"Inter","Segoe UI",system-ui,sans-serif;font-size:32px;line-height:1.4;color:#1f2328;background:#fff;
  --prs-font-text:"Inter","Segoe UI",system-ui,sans-serif;--prs-font-heading:var(--prs-font-text);
  --prs-font-code:"JetBrains Mono",Consolas,monospace;--prs-font-math:KaTeX_Main,"Times New Roman",serif;
  --prs-size-h1:72px;--prs-size-h2:56px;--prs-size-h3:40px;--prs-size-body:32px;--prs-size-small:24px;--prs-size-caption:28px;
  --prs-size-code:26px;--prs-size-table:28px;--prs-line-height:1.4;--prs-line-height-code:1.5;--prs-weight-heading:700;
  --prs-color-bg:#ffffff;--prs-color-fg:#1f2328;--prs-color-muted:#59636e;--prs-color-accent:#2563eb;
  --prs-color-border:#d1d9e0;--prs-color-code-bg:#f6f8fa;--prs-color-table-header-bg:#eef1f4;
  --prs-color-quote-border:var(--prs-color-accent);--prs-space-slide:96px;--prs-space-title:24px;
  --prs-space-element:24px;--prs-space-column:64px;--prs-code-radius:12px;--prs-code-padding:24px;
  --prs-table-border-width:1;--prs-table-cell-pad-x:20px;--prs-table-cell-pad-y:12px;
  --prs-math-scale-inline:1;--prs-math-color:var(--prs-color-fg);--prs-canvas-width:1920px;--prs-canvas-height:1080px}
[data-locked="true"]{position:absolute}`;

export interface NormalizedSlide {
  /** Содержимое `<head>` (только `<style>`/`<link>`), для полного документа. */
  head: string;
  /** Тело слайда — разметка без `<html>/<head>/<body>`. */
  body: string;
}

/** Полный документ → `{ head, body }`; фрагмент → `{ head: '', body }`. */
export function normalizeSlideHtml(html: string): NormalizedSlide {
  const bodyMatch = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  if (!bodyMatch) return { head: '', body: html };
  const headStart = /<head[^>]*>/i.exec(html);
  const headEnd = /<\/head>/i.exec(html);
  let head = '';
  if (headStart?.index !== undefined && headEnd?.index !== undefined && headEnd.index > headStart.index) {
    const headHtml = html.slice(headStart.index + headStart[0].length, headEnd.index);
    head = (headHtml.match(/<style\b[^>]*>[\s\S]*?<\/style>|<link\b[^>]*>/gi) ?? []).join('\n');
  }
  return { head, body: bodyMatch[1] ?? '' };
}

export interface PageHtmlOptions {
  /** Дополнительный `<style>`/`<script>` в head (например, mermaid.js). */
  head?: string;
  /** Не подставлять базовый CSS движка (слайд принёс свои стили). */
  skipBaseCss?: boolean;
}

/**
 * Собрать документ для `goto(file://)`: фрагмент оборачивается, полный документ сохраняется
 * (его `<head>` дописывается), шрифты добавляются всегда.
 */
export function buildPageHtml(
  html: string,
  fontsCss: string,
  options: PageHtmlOptions = {},
): string {
  const extra = [
    `<style id="prs-engine-fonts">${fontsCss}</style>`,
    options.skipBaseCss ? '' : `<style id="prs-engine-base">${ENGINE_BASE_CSS}</style>`,
    options.head ?? '',
  ]
    .filter(Boolean)
    .join('\n');
  const headTag = /<head[^>]*>/i.exec(html);
  const htmlTag = /<html[^>]*>/i.exec(html);
  if (headTag?.index !== undefined) {
    return `${html.slice(0, headTag.index + headTag[0].length)}\n${extra}${html.slice(headTag.index + headTag[0].length)}`;
  }
  if (htmlTag?.index !== undefined) {
    return `${html.slice(0, htmlTag.index + htmlTag[0].length)}<head><meta charset="utf-8">${extra}</head>${html.slice(htmlTag.index + htmlTag[0].length)}`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${extra}</head><body><div class="prs-slide">${html}</div></body></html>`;
}

export interface PdfOptions {
  /**
   * `always` (default) — каждый слайд в секции 1920×1080 с разрывом после;
   * `css` — слайды идут потоком, размер и разрывы задаёт CSS самого слайда.
   */
  pageBreak?: 'always' | 'css';
}

/** Печатный документ: `@page { size: 1920px 1080px; margin: 0 }`, один слайд = одна страница (SPEC §8). */
export function buildPdfHtml(
  slides: readonly string[],
  fontsCss: string,
  options: PdfOptions,
): string {
  const parts = slides.map((slide) => normalizeSlideHtml(slide));
  const heads = parts.map((p) => p.head).join('\n');
  const alwaysBreak = (options.pageBreak ?? 'always') === 'always';
  const bodies = parts
    .map((p) => `<section class="prs-pdf-page">${p.body}</section>`)
    .join('\n');
  return `<!doctype html><html><head><meta charset="utf-8"><style id="prs-engine-fonts">${fontsCss}</style><style id="prs-engine-base">${ENGINE_BASE_CSS}</style>
<style id="prs-engine-print">@page{size:1920px 1080px;margin:0}
html,body{margin:0;padding:0;background:#fff}
.prs-pdf-page{position:relative;box-sizing:border-box${alwaysBreak ? ';width:1920px;height:1080px;overflow:hidden;break-after:page;page-break-after:always' : ''}}
.prs-pdf-page:last-child{break-after:auto;page-break-after:auto}</style>
${heads}</head><body>\n${bodies}\n</body></html>`;
}
