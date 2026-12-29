/*
 * Canvas text feature registration (T4.2): a plain-JS factory-scope fragment
 * picked up by the T4.1 build via FEATURE_DIRS ('canvas-text'). Concatenated
 * after the parts and bridge, so `prsExtensions`, `prsInstallCanvasText` (a
 * hoisted function from canvas-text.js) and the extraDict seam are available.
 *
 * Kept literal on purpose (structural tests look for the `id: 'canvas-text'`
 * registration and the constant below):
 *   prsExtensions.canvasFeatures.push({ id: 'canvas-text', install: prsInstallCanvasText });
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- structural marker for tests and the feature registry
const PRS_CANVAS_TEXT_FEATURE = 'canvas-text';

(function prsCtRegisterCanvasText() {
  if (typeof prsExtensions === 'undefined' || !prsExtensions || !Array.isArray(prsExtensions.canvasFeatures)) return;
  var extra = prsExtensions.extraDict && typeof prsExtensions.extraDict === 'object' ? prsExtensions.extraDict : null;
  if (extra) {
    var ru = extra.ru && typeof extra.ru === 'object' ? extra.ru : {};
    var en = extra.en && typeof extra.en === 'object' ? extra.en : {};
    ru.textEditLabel = 'Правка текста в канве';
    en.textEditLabel = 'Canvas text edit';
    ru.textSanitized = 'Часть форматирования удалена: разрешены strong, em, code, a, br, sup, sub, kbd, mark (удалено: {0})';
    en.textSanitized = 'Some formatting was removed: allowed tags are strong, em, code, a, br, sup, sub, kbd, mark (removed: {0})';
    ru.textEditAria = 'Текст слайда: редактирование в канве';
    en.textEditAria = 'Slide text: editing on the canvas';
    ru.textEditLive = 'Режим правки текста в канве включён';
    en.textEditLive = 'Canvas text editing mode is on';
    ru.textEditLiveEnd = 'Правка текста в канве завершена';
    en.textEditLiveEnd = 'Canvas text editing has ended';
    ru.textEditUnavailable = 'Этот элемент нельзя редактировать в канве';
    en.textEditUnavailable = 'This element cannot be edited on the canvas';
    ru.textPasteDropped = 'Вставка файлов не поддерживается';
    en.textPasteDropped = 'Dropping files is not supported';
    ru.listItemNew = 'Новый пункт списка';
    en.listItemNew = 'New list item';
    ru.listItemDelete = 'Удаление пункта списка';
    en.listItemDelete = 'Delete list item';
    ru.textEditBusy = 'Агент работает — правка текста отменена';
    en.textEditBusy = 'The agent is busy — text editing was cancelled';
    ru.textEditFailed = 'Не удалось применить правку текста';
    en.textEditFailed = 'Could not apply the text edit';
    ru.textEditConflict = 'Исходник слайда изменился — правка текста не записана';
    en.textEditConflict = 'The slide source changed — the text edit was not saved';
    extra.ru = ru;
    extra.en = en;
  }
  prsExtensions.canvasFeatures.push({ id: 'canvas-text', install: prsInstallCanvasText });
})();
