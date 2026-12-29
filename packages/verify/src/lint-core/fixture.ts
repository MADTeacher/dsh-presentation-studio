/**
 * Контрольный слайд для lint-core: известные размеры (блок 100×50 в (100, 200)),
 * переполнения по X/Y, размеры шрифта, вложенность, locked, slot/kind.
 * Полный документ — как у `render('static')` (T1.3), фрагмент — как в канве.
 */

export const SLIDE_BODY = `
<div class="prs-slide" style="position:relative;width:1920px;height:1080px;overflow:hidden;background:#fff">
  <h1 data-id="title" data-slot="title" style="position:absolute;left:96px;top:60px;margin:0;font-size:56px;line-height:1.2">Заголовок слайда</h1>
  <div data-id="box-1" style="position:absolute;left:100px;top:200px;width:100px;height:50px;background:#ccc"></div>
  <div data-id="ovf-x" style="position:absolute;left:100px;top:300px;width:100px;height:20px;overflow:hidden">
    <div style="width:300px;height:10px;background:#eee"></div>
  </div>
  <div data-id="ovf-y" style="position:absolute;left:100px;top:340px;width:100px;height:20px;overflow:hidden">
    <div style="width:10px;height:60px;background:#eee"></div>
  </div>
  <p data-id="small" style="position:absolute;left:100px;top:400px;margin:0;font-size:12px">Мелкий текст</p>
  <p data-id="text" style="position:absolute;left:100px;top:440px;margin:0">Привет   мир
  </p>
  <div data-id="parent" data-slot="left" style="position:absolute;left:300px;top:200px;width:500px;height:500px">
    <div data-id="child" style="width:50px;height:20px"></div>
  </div>
  <div data-id="locked-el" data-locked="true" style="position:absolute;left:0;top:0;width:10px;height:10px">
    <div data-id="locked-child" style="width:5px;height:5px"></div>
  </div>
  <img data-id="pic" data-slot="image" style="position:absolute;left:1000px;top:100px;width:200px;height:100px" alt="">
</div>`;

export const SLIDE_DOCUMENT = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>slide</title>
<style>html,body{margin:0}</style></head>
<body>${SLIDE_BODY}</body></html>`;

/** Размеры PNG из IHDR (байты 16–23, big-endian). */
export function pngSize(buf: Buffer): { width: number; height: number } {
  const isPng =
    buf.length > 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;
  if (!isPng) throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
