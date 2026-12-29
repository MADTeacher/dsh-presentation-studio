/**
 * L008 — искажение пропорций картинки больше 2% (warn) и незагруженная картинка
 * (error, `metrics.reason: 'not-loaded'`), T1.5c.
 *
 * Источник — измерения (`m.elements`: `<img>` или обёртка `figure` с вложенным
 * `<img>` — `object-fit`, `complete`, `naturalWidth/Height`) и метаданные
 * компилятора `images[]` (натуральные размеры, объявленные `width`/`height`):
 * - при наличии измеренного элемента искажение считается по **измеренному боксу**
 *   против натуральных размеров, если computed `object-fit` = `fill` (или не
 *   задан): `|box.w / box.h / (natural.w / natural.h) − 1|`;
 * - `contain`/`cover`/`scale-down`/`none` не растягивают битмап — искажения нет
 *   (шаблонные `img[data-slot="image"]` и `figure > img` получают `contain` в
 *   `layouts.css`);
 * - без измеренного элемента (или без натуральных размеров) — fallback на
 *   объявленные атрибуты `width`/`height` (`images[].distortion`);
 * - `img.complete === false || naturalWidth === 0` в измерениях → error
 *   «изображение не загружено» (`reason: 'not-loaded'`). Компилятор для
 *   отсутствующего файла даёт `E601` раньше (transformSlide), поэтому это
 *   страховка для живого lint/канвы и повреждённых файлов.
 *
 * `free` не проверяется (SPEC §5: только L001–L003, L013).
 */

import { boxDistortion, objectFitPreservesAspect, type ImageInfo } from '../../content.js';
import type { ElementMetrics } from '../measure.js';
import type { Rule, RuleViolation } from '../types.js';
import { fmt, lintContext, makeViolation, round } from './context.js';

/** Порог искажения: 2% (0.02). */
export const IMAGE_DISTORTION_LIMIT = 0.02;
const EPS = 1e-9;

export const l008: Rule = {
  id: 'L008',
  severity: 'warn',
  run(m, ctx) {
    if (ctx.layout === 'free') return [];
    const images = lintContext(ctx).images ?? [];
    const out: RuleViolation[] = [];
    // Измеренные картинки: сам `<img>` или обёртка (`figure`) с вложенным `<img>`.
    const measuredImages = m.elements.filter((e) => e.tagName === 'img' || e.kind === 'image');
    const explicitIds = new Set(images.map((image) => image.id).filter((id) => id !== ''));
    const unclaimed = measuredImages.filter((element) => !explicitIds.has(element.id));
    let nextUnclaimed = 0;
    const handled = new Set<ElementMetrics>();

    const check = (image: ImageInfo | undefined, measured: ElementMetrics | undefined): void => {
      const id = image !== undefined && image.id !== '' ? image.id : (measured?.id ?? '');
      const shownId = id === '' ? '?' : id;
      const natural =
        measured !== undefined && measured.naturalWidth > 0 && measured.naturalHeight > 0
          ? { width: measured.naturalWidth, height: measured.naturalHeight }
          : image?.natural;
      const naturalW = natural?.width ?? 0;
      const naturalH = natural?.height ?? 0;

      // (1) Картинка не загрузилась: измерения — истина (для компилятора битый
      // файл — E601 ещё раньше, но живой lint и повреждённый файл ловятся здесь).
      if (measured !== undefined && (measured.complete === false || measured.naturalWidth === 0)) {
        out.push(
          makeViolation(
            id,
            `Изображение «${shownId}» не загружено: complete=${measured.complete}, naturalWidth=${measured.naturalWidth} (src «${image?.src ?? '?'}»)`,
            {
              reason: 'not-loaded',
              complete: measured.complete,
              naturalWidth: measured.naturalWidth,
              naturalHeight: measured.naturalHeight,
              src: image?.src ?? null,
              thresholdPct: 2,
            },
            'error',
          ),
        );
        return;
      }

      let distortion = image?.distortion;
      let source: 'box' | 'declared' = 'declared';
      let box: { width: number; height: number } | undefined;
      if (measured !== undefined) {
        // contain/cover/scale-down/none вписывают битмап в бокс без растяжения.
        if (objectFitPreservesAspect(measured.objectFit)) return;
        const byBox = boxDistortion(measured.box, natural);
        if (byBox !== undefined) {
          distortion = byBox;
          source = 'box';
          box = measured.box;
        }
      }
      if (distortion === undefined || !(distortion > IMAGE_DISTORTION_LIMIT + EPS)) return;
      const pct = distortion * 100;
      if (source === 'box' && box !== undefined && measured !== undefined) {
        out.push(
          makeViolation(
            id,
            `Изображение «${shownId}» искажено: измеренный бокс ${fmt(box.width)}×${fmt(box.height)} отличается от натуральных ${naturalW}×${naturalH} на ${fmt(pct)}% > 2% (object-fit: ${measured.objectFit})`,
            {
              distortion: round(distortion, 4),
              distortionPct: round(pct),
              thresholdPct: 2,
              source: 'box',
              measuredWidth: round(box.width),
              measuredHeight: round(box.height),
              naturalWidth: naturalW,
              naturalHeight: naturalH,
              objectFit: measured.objectFit,
              declaredWidth: image?.declared.width ?? 0,
              declaredHeight: image?.declared.height ?? 0,
            },
          ),
        );
        return;
      }
      if (image === undefined) return;
      const declaredW = image.declared.width ?? 0;
      const declaredH = image.declared.height ?? 0;
      out.push(
        makeViolation(
          id,
          `Изображение «${shownId}» искажено: объявленные пропорции ${declaredW}×${declaredH} отличаются от натуральных ${naturalW}×${naturalH} на ${fmt(pct)}% > 2%`,
          {
            distortion: round(distortion, 4),
            distortionPct: round(pct),
            thresholdPct: 2,
            source: 'declared',
            declaredWidth: declaredW,
            declaredHeight: declaredH,
            naturalWidth: naturalW,
            naturalHeight: naturalH,
          },
        ),
      );
    };

    for (const image of images) {
      const measured =
        image.id !== ''
          ? measuredImages.find((element) => element.id === image.id)
          : unclaimed[nextUnclaimed++];
      if (measured !== undefined) handled.add(measured);
      check(image, measured);
    }
    // Измеренные картинки без метаданных компилятора (канва/живой lint,
    // `lintHtml` без `images`): бокс/загрузка всё равно проверяются.
    for (const element of measuredImages) {
      if (handled.has(element)) continue;
      check(undefined, element);
    }
    return out;
  },
};
