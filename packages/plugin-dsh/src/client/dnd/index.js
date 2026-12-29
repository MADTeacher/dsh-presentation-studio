/*
 * T4.3 DnD feature registration (stage-4 canvas feature registry, T4.1 seam).
 *
 * `prsInstallDnd` is a function declaration in drag.js (same factory scope; the
 * build concatenates `dnd/*.js` after the parts), so pushing the entry here is
 * safe regardless of the alphabetical fragment order. The feature installs on
 * every real canvas mount and is disposed with the html/slide/busy lifecycle;
 * `free` slides are left entirely to T4.4 (geometry), T4.3 never intercepts
 * their pointer drags.
 */

const PRS_DND_FEATURE = 'dnd';

prsExtensions.canvasFeatures.push({ id: PRS_DND_FEATURE, install: prsInstallDnd });

(function prsDndRegisterDict() {
  const extra = prsExtensions.extraDict || (prsExtensions.extraDict = { ru: {}, en: {} });
  const ru = extra.ru || (extra.ru = {});
  const en = extra.en || (extra.en = {});
  ru.dndMoveLabel = 'Перемещение перетаскиванием';
  ru.dndListContainer = 'Контейнер списка не перетаскивается — перетащите пункт списка';
  ru.dndNestedDisabled = 'Вложенные элементы не перетаскиваются';
  ru.dndCompactHtml = 'Компактный HTML: переформатируйте слайд, чтобы перетаскивать элементы';
  ru.dndCrossListDisabled = 'Пункт списка можно переставлять только внутри своего списка';
  ru.dndSlotSingle = 'Слот принимает только один элемент';
  ru.dndSlotKind = 'Слот не принимает этот тип элемента';
  ru.dndRequiredLast = 'Нельзя опустошить обязательный слот';
  ru.dndDropForbidden = 'Сюда перетаскивать нельзя';
  ru.dndMoveFailed = 'Не удалось переместить элемент';
  en.dndMoveLabel = 'Move by drag and drop';
  en.dndListContainer = 'A list container cannot be dragged — drag a list item';
  en.dndNestedDisabled = 'Nested elements cannot be dragged';
  en.dndCompactHtml = 'Compact HTML: reformat the slide to drag elements';
  en.dndCrossListDisabled = 'A list item can only be reordered within its own list';
  en.dndSlotSingle = 'This slot accepts only one element';
  en.dndSlotKind = 'This slot does not accept this element type';
  en.dndRequiredLast = 'A required slot cannot be left empty';
  en.dndDropForbidden = 'Cannot drop here';
  en.dndMoveFailed = 'Could not move the element';
})();
