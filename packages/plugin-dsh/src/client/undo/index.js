/*
 * T4.3 undo/redo wiring (stage-4 seam, T4.1): `prsExtensions.history` is the
 * DOM-free store from 00-store.js, `prsExtensions.historyHook` is
 * `useCanvasHistory` from 10-hook.js. The workbench calls
 * `history.record(entry)` / `history.reset(reason)`; the page calls the hook
 * unconditionally and drives the Undo/Redo buttons from its result.
 *
 * This fragment is concatenated last in its directory (`00-store.js`,
 * `10-hook.js`, `index.js`), so both bindings exist when it executes.
 */

prsExtensions.history = prsUndoStore;
prsExtensions.historyHook = useCanvasHistory;

(function prsUndoRegisterDict() {
  const extra = prsExtensions.extraDict || (prsExtensions.extraDict = { ru: {}, en: {} });
  const ru = extra.ru || (extra.ru = {});
  const en = extra.en || (extra.en = {});
  ru.historyStale = 'История устарела после внешней правки — отмена и повтор недоступны';
  ru.historyConflict = 'Слайд изменён вне редактора — история отмены очищена';
  ru.historyActionFailed = 'Не удалось выполнить отмену или повтор';
  en.historyStale = 'History is stale after an external edit — undo and redo are unavailable';
  en.historyConflict = 'The slide was changed outside the editor — undo history was cleared';
  en.historyActionFailed = 'Could not undo or redo';
})();
