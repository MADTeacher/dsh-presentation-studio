/*
 * Entry of the Presentation Studio code editor bundle (T4.1).
 *
 * `scripts/build-client.mjs` bundles this file with esbuild into ONE IIFE
 * (`globalName: '__prsEditorRuntime'`), embeds it into the client factory
 * scope and also writes it as `dist/editor.bundle.js` (debug/test artifact).
 *
 * CodeMirror is imported DYNAMICALLY inside `mountCodeEditor()`: without
 * `splitting` esbuild inlines the modules, but their top-level initialisation
 * (theme, base CSS, parsers, history, search) runs only on the first `mount()`
 * — i.e. when the «Код» tab is opened. The pure helpers below are evaluated at
 * bundle creation and are safe in a DOM-less VM.
 */
export { collectLineDiagnostics, computeDocChange, findElementAt } from './pure.js';

/**
 * Mounts the CodeMirror 6 editor into `hostEl`.
 *
 * @param {HTMLElement} hostEl Element owned by the caller; we append one root
 *   div to it and remove exactly that div in `destroy()`.
 * @param {{doc?:string, readOnly?:boolean, label?:string, elements?:Array, editables?:Array,
 *          onChange?:(doc:string)=>void, onCursorElement?:(id:string|null)=>void, onSave?:()=>unknown}} [options]
 * @returns {Promise<{getDoc:()=>string, setDoc:(source:string, opts?:{addToHistory?:boolean, resetHistory?:boolean})=>void,
 *   revealRange:(start:number, end:number)=>void, setReadOnly:(busy:boolean)=>void,
 *   setDiagnostics:(items:Array)=>void, setElements:(elements:Array, editables:Array)=>void,
 *   getSelection:()=>({from:number,to:number,anchor:number,head:number}), focus:()=>void, destroy:()=>void}>}
 */
export async function mountCodeEditor(hostEl, options) {
  const mount = await import('./mount.js');
  return mount.createEditorController(hostEl, options);
}
