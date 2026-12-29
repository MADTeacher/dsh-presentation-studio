/**
 * Измерения слайда по DOM-геометрии статичного рендера (SPEC §7).
 *
 * `measureSlide` исполняется В СТРАНИЦЕ (Playwright — агент/CLI/verify; канва редактора — этап 2),
 * поэтому функция полностью самодостаточна: никаких импортов, замыканий и Node API.
 * Единственный способ передачи — строка `MEASURE_SCRIPT` (`toString()`), тот же для Chromium
 * и для канвы. Типы ниже — только для TS, при компиляции стираются.
 *
 * Минимальные объявления DOM — локальные для модуля: `tsconfig.base` не подключает lib `dom`.
 */

/** Прямоугольник в координатах холста (CSS px). */
export interface Box {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type ElementKind =
  | 'heading'
  | 'text'
  | 'list'
  | 'code'
  | 'image'
  | 'table'
  | 'math'
  | 'diagram'
  | 'quote'
  | 'group'
  | 'other';

/** Измерения одного элемента `[data-id]`. */
export interface ElementMetrics {
  id: string;
  tagName: string;
  /** Прямоугольник `getBoundingClientRect` относительно корня (`.prs-slide`) — координаты холста. */
  box: Box;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  /** `font-size` из computed style, px (число). */
  fontSize: number;
  /** Длина видимого текста (`textContent`, пробелы схлопнуты, без краевых). */
  textChars: number;
  /** `data-locked="true"` на элементе или на предке. */
  locked: boolean;
  /** `data-slot`. */
  slot: string | null;
  /** `data-kind`, иначе по тегу. */
  kind: ElementKind;
  /** `data-fragment`. */
  fragment: number | null;
  /** `data-id` ближайшего предка с `data-id` (для L003: вложенность — по DOM-иерархии). */
  parentId: string | null;
  /** Computed `color` — для L009. */
  color: string;
  /** Computed `background-color` — для L009. */
  backgroundColor: string;
  /**
   * Computed `object-fit` (T1.5c, L008). Для обёртки (`figure`) — у вложенного
   * `<img>`; у элемента без картинки — `fill`.
   */
  objectFit: string;
  /**
   * Загружена ли картинка (`img.complete`, L008 «не загружено»). Для обёртки —
   * у вложенного `<img>`; у элемента без картинки — `true`.
   */
  complete: boolean;
  /** Натуральная ширина `<img>` (или вложенного в `figure`); `0`, если картинки нет/не загружена. */
  naturalWidth: number;
  /** Натуральная высота `<img>` (или вложенного в `figure`); `0`, если картинки нет/не загружена. */
  naturalHeight: number;
}

export interface Measurements {
  canvas: { width: number; height: number };
  /** `document.fonts.status` (`'loaded'` после `fonts.ready`). */
  fontsStatus: string;
  /** Найден ли корень `.prs-slide` (иначе координаты — от viewport). */
  rootFound: boolean;
  elements: ElementMetrics[];
}

/** API, которое движок передаёт в `withPage`: выполнить измерения в текущей странице. */
export type MeasureApi = () => Promise<Measurements>;

// --- Минимальные DOM-объявления (локально, lib dom не подключён) ---
interface PageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}
interface PageNode {
  tagName: string;
  textContent: string | null;
  parentElement: PageNode | null;
  scrollWidth: number;
  clientWidth: number;
  scrollHeight: number;
  clientHeight: number;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  closest(selector: string): PageNode | null;
  querySelector?(selector: string): PageNode | null;
  complete?: boolean;
  naturalWidth?: number;
  naturalHeight?: number;
  getBoundingClientRect(): PageRect;
}
interface PageRoot extends PageNode {
  querySelectorAll(selector: string): PageNode[];
}
interface ComputedStyle {
  fontSize: string;
  color: string;
  backgroundColor: string;
  objectFit: string;
}
declare const document: {
  fonts: { status: string; ready: Promise<unknown> };
  documentElement: PageNode;
  body: PageNode;
  querySelector(selector: string): PageNode | null;
};
declare function getComputedStyle(node: PageNode): ComputedStyle;
declare function requestAnimationFrame(callback: () => void): number;

/**
 * Измерить текущую страницу. Должна оставаться самодостаточной (см. шапку файла):
 * всё нужное объявлено внутри тела, типы — только аннотации.
 */
export function measureSlide(): Promise<Measurements> {
  // Видимый текст: `textContent` со схлопнутыми пробелами.
  const visibleText = (raw: string): string => raw.replace(/\s+/g, ' ').trim();
  const kindByTag: Record<string, ElementKind> = {
    h1: 'heading',
    h2: 'heading',
    h3: 'heading',
    h4: 'heading',
    p: 'text',
    span: 'text',
    ul: 'list',
    ol: 'list',
    li: 'list',
    pre: 'code',
    code: 'code',
    kbd: 'code',
    table: 'table',
    img: 'image',
    blockquote: 'quote',
    figure: 'group',
    svg: 'diagram',
  };
  const kinds: ElementKind[] = [
    'heading',
    'text',
    'list',
    'code',
    'image',
    'table',
    'math',
    'diagram',
    'quote',
    'group',
    'other',
  ];
  const rootFound = document.querySelector('.prs-slide') !== null;
  const root: PageRoot = rootFound
    ? (document.querySelector('.prs-slide') as PageRoot)
    : (document.body as unknown as PageRoot);
  const px = (value: string): number => parseFloat(value) || 0;
  const int = (value: string | null): number | null => {
    if (value === null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };

  // Шрифты → два кадра (layout/paint устаканились) → измерения.
  const ready: Promise<void> = document.fonts.ready.then(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );

  return ready.then(() => {
    const rootBox = root.getBoundingClientRect();
    const tagOf = (node: PageNode): string => node.tagName.toLowerCase();
    const imageNodeOf = (el: PageNode): PageNode | null => {
      if (tagOf(el) === 'img') return el;
      if (typeof el.querySelector === 'function') return el.querySelector('img');
      return null;
    };
    const parentDataIdOf = (el: PageNode): string | null => {
      let parent = el.parentElement;
      while (parent && parent !== root && !parent.hasAttribute('data-id')) {
        parent = parent.parentElement;
      }
      return parent && parent !== root && parent.hasAttribute('data-id')
        ? (parent.getAttribute('data-id') as string)
        : null;
    };
    const metricsOf = (el: PageNode, id: string, forcedKind?: ElementKind): ElementMetrics => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const tag = tagOf(el);
      const image = imageNodeOf(el);
      const imageStyle = image !== null && image !== el ? getComputedStyle(image) : cs;
      const declaredKind = el.getAttribute('data-kind') as ElementKind | null;
      // `<figure>` с картинкой — kind `image` (как classifyKind парсера: img/figcaption
      // inline); `<figure class="prs-diagram">` без img остаётся group.
      const defaultKind = tag === 'figure' && image !== null ? 'image' : (kindByTag[tag] ?? 'other');
      return {
        id,
        tagName: tag,
        box: {
          left: r.left - rootBox.left,
          top: r.top - rootBox.top,
          width: r.width,
          height: r.height,
        },
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        fontSize: px(cs.fontSize),
        textChars: visibleText(el.textContent ?? '').length,
        locked:
          el.getAttribute('data-locked') === 'true' ||
          el.closest('[data-locked="true"]') !== null,
        slot: el.getAttribute('data-slot'),
        kind:
          forcedKind ??
          (declaredKind && kinds.includes(declaredKind) ? declaredKind : defaultKind),
        fragment: int(el.getAttribute('data-fragment')),
        parentId: parentDataIdOf(el),
        color: cs.color,
        backgroundColor: cs.backgroundColor,
        objectFit: imageStyle.objectFit || 'fill',
        complete: image !== null ? image.complete !== false : true,
        naturalWidth: image !== null && typeof image.naturalWidth === 'number' ? image.naturalWidth : 0,
        naturalHeight: image !== null && typeof image.naturalHeight === 'number' ? image.naturalHeight : 0,
      };
    };
    // SVG-схемы (Mermaid помечает узлы `data-id`) — не элементы слайда: пропускаем всё внутри <svg>.
    const dataIdElements: PageNode[] = Array.from(root.querySelectorAll('[data-id]'))
      .filter((el: PageNode) => el.closest('svg') === null)
      .map((el: PageNode) => el);
    const usedIds = new Set<string>();
    for (const el of dataIdElements) usedIds.add(el.getAttribute('data-id') as string);
    const elements: ElementMetrics[] = dataIdElements.map((el) =>
      metricsOf(el, el.getAttribute('data-id') as string),
    );
    // T1.5c: таблицы без `data-id` тоже измеряются (`kind: table`), чтобы L010
    // ловил вложенную таблицу в колонке. id — ближайший data-id предок + «-table»
    // (или «table» на верхнем уровне); при коллизии — суффиксы -2, -3, …
    const tables: PageNode[] = Array.from(root.querySelectorAll('table')).filter(
      (el: PageNode) => el.closest('svg') === null && !el.hasAttribute('data-id'),
    );
    for (const table of tables) {
      const ancestor = parentDataIdOf(table);
      const base = ancestor === null ? 'table' : `${ancestor}-table`;
      let id = base;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${base}-${suffix}`;
        suffix += 1;
      }
      usedIds.add(id);
      elements.push(metricsOf(table, id, 'table'));
    }
    return {
      canvas: {
        width: rootFound ? rootBox.width || root.scrollWidth : document.documentElement.clientWidth,
        height: rootFound ? rootBox.height || root.scrollHeight : document.documentElement.clientHeight,
      },
      fontsStatus: document.fonts.status,
      rootFound,
      elements,
    };
  });
}

/**
 * Скрипт измерений для `page.evaluate` / канвы: `(<measureSlide>)()`.
 * Передаётся строкой, поэтому `measureSlide` нельзя менять на замыкание.
 */
export const MEASURE_SCRIPT = `(${measureSlide.toString()})()`;
