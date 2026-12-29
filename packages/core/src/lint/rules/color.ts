/**
 * Цвета для L009 (контраст текста): разбор computed-цветов (`rgb()/rgba()`,
 * `#rrggbb`, базовые имена), относительная яркость WCAG 2.x и коэффициент
 * контраста. Без DOM и Node API — чистые функции.
 *
 * @module lint/rules/color
 */

export interface Rgba {
  /** 0…255 */
  readonly r: number;
  /** 0…255 */
  readonly g: number;
  /** 0…255 */
  readonly b: number;
  /** 0…1 */
  readonly a: number;
}

const NAMED: Readonly<Record<string, readonly [number, number, number]>> = {
  transparent: [0, 0, 0],
  white: [255, 255, 255],
  black: [0, 0, 0],
  red: [255, 0, 0],
  green: [0, 128, 0],
  blue: [0, 0, 255],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function channel(raw: string): number | undefined {
  const text = raw.trim();
  if (text === '') return undefined;
  const value = text.endsWith('%') ? (Number.parseFloat(text) / 100) * 255 : Number.parseFloat(text);
  return Number.isFinite(value) ? clamp(value, 0, 255) : undefined;
}

function alpha(raw: string): number | undefined {
  const text = raw.trim();
  if (text === '') return undefined;
  const value = text.endsWith('%') ? Number.parseFloat(text) / 100 : Number.parseFloat(text);
  return Number.isFinite(value) ? clamp(value, 0, 1) : undefined;
}

/**
 * Разбирает CSS-цвет: `rgb(r, g, b)`, `rgba(r, g, b, a)`, современный синтаксис
 * `rgb(r g b / a)`, `#rgb/#rgba/#rrggbb/#rrggbbaa`, несколько базовых имён.
 * Неизвестный формат → `undefined` (L009 такой элемент пропускает, без ложных срабатываний).
 */
export function parseCssColor(value: string | undefined | null): Rgba | undefined {
  if (value === undefined || value === null) return undefined;
  const text = value.trim().toLowerCase();
  if (text === '') return undefined;

  const named = NAMED[text];
  if (named !== undefined) {
    return { r: named[0], g: named[1], b: named[2], a: text === 'transparent' ? 0 : 1 };
  }

  if (text.startsWith('#')) {
    const hex = text.slice(1);
    if (!/^[0-9a-f]+$/.test(hex)) return undefined;
    const expand = (part: string): number => Number.parseInt(part.length === 1 ? part + part : part, 16);
    if (hex.length === 3 || hex.length === 4) {
      return {
        r: expand(hex.slice(0, 1)),
        g: expand(hex.slice(1, 2)),
        b: expand(hex.slice(2, 3)),
        a: hex.length === 4 ? expand(hex.slice(3, 4)) / 255 : 1,
      };
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: expand(hex.slice(0, 2)),
        g: expand(hex.slice(2, 4)),
        b: expand(hex.slice(4, 6)),
        a: hex.length === 8 ? expand(hex.slice(6, 8)) / 255 : 1,
      };
    }
    return undefined;
  }

  const fn = /^rgba?\(([^()]*)\)$/.exec(text);
  if (fn === null) return undefined;
  const parts = (fn[1] ?? '').split(/[\s,/]+/).filter((part) => part !== '');
  if (parts.length < 3 || parts.length > 4) return undefined;
  const r = channel(parts[0] ?? '');
  const g = channel(parts[1] ?? '');
  const b = channel(parts[2] ?? '');
  if (r === undefined || g === undefined || b === undefined) return undefined;
  const a = parts.length === 4 ? alpha(parts[3] ?? '') : 1;
  if (a === undefined) return undefined;
  return { r, g, b, a };
}

/** Наложение полупрозрачного `top` на непрозрачный `bottom` (alpha-композитинг). */
export function compositeOver(top: Rgba, bottom: Rgba): Rgba {
  const a = clamp(top.a, 0, 1);
  return {
    r: top.r * a + bottom.r * (1 - a),
    g: top.g * a + bottom.g * (1 - a),
    b: top.b * a + bottom.b * (1 - a),
    a: 1,
  };
}

/** Относительная яркость WCAG 2.x (0 — чёрный, 1 — белый). */
export function relativeLuminance(color: Rgba): number {
  const lin = (value: number): number => {
    const c = clamp(value, 0, 255) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(color.r) + 0.7152 * lin(color.g) + 0.0722 * lin(color.b);
}

/** Коэффициент контраста WCAG (от 1 до 21). */
export function contrastRatio(a: Rgba, b: Rgba): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const light = Math.max(la, lb);
  const dark = Math.min(la, lb);
  return (light + 0.05) / (dark + 0.05);
}

/** `rgb(r, g, b)` для сообщений (целые каналы). */
export function formatRgb(color: Rgba): string {
  return `rgb(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)})`;
}
