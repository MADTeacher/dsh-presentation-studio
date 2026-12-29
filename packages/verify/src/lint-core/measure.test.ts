import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { MEASURE_SCRIPT, createEngine, type ElementMetrics, type RenderEngine } from '@prs/core';

import { SLIDE_BODY, SLIDE_DOCUMENT } from './fixture';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe('measure: контрольный слайд', () => {
  let engine: RenderEngine;
  beforeAll(() => {
    engine = createEngine();
  });
  afterAll(async () => {
    await engine.close();
  });

  it('box блока 100×50 в (100, 200) — точные числа, координаты холста', async () => {
    const m = await engine.withPage(SLIDE_DOCUMENT, async (measure) => measure());
    const box = m.elements.find((e) => e.id === 'box-1') as ElementMetrics;
    expect(box.box).toEqual({ left: 100, top: 200, width: 100, height: 50 });
  });

  it('scroll/client: горизонтальное и вертикальное переполнение (L001/L002)', async () => {
    const m = await engine.withPage(SLIDE_DOCUMENT, async (measure) => measure());
    const by = (id: string) => m.elements.find((e) => e.id === id) as ElementMetrics;
    expect(by('ovf-x')).toMatchObject({ scrollWidth: 300, clientWidth: 100, scrollHeight: 20, clientHeight: 20 });
    expect(by('ovf-y')).toMatchObject({ scrollWidth: 100, clientWidth: 100, scrollHeight: 60, clientHeight: 20 });
    expect(by('box-1')).toMatchObject({ scrollWidth: 100, clientWidth: 100, scrollHeight: 50, clientHeight: 50 });
  });

  it('fontSize из computed style, px: 56 и 12; токен 32 из базового CSS', async () => {
    const m = await engine.withPage(SLIDE_DOCUMENT, async (measure) => measure());
    const by = (id: string) => m.elements.find((e) => e.id === id) as ElementMetrics;
    expect(by('title').fontSize).toBe(56);
    expect(by('small').fontSize).toBe(12);
    expect(by('text').fontSize).toBe(32);
    expect(by('text').color).toBe('rgb(31, 35, 40)');
    expect(by('text').backgroundColor).toBe('rgba(0, 0, 0, 0)');
  });

  it('textChars: пробелы схлопнуты, края обрезаны', async () => {
    const m = await engine.withPage(SLIDE_DOCUMENT, async (measure) => measure());
    const by = (id: string) => m.elements.find((e) => e.id === id) as ElementMetrics;
    expect(by('text').textChars).toBe('Привет мир'.length);
    expect(by('box-1').textChars).toBe(0);
  });

  it('locked, slot, kind, fragment, parentId — из data-атрибутов и DOM-иерархии', async () => {
    const m = await engine.withPage(SLIDE_DOCUMENT, async (measure) => measure());
    const by = (id: string) => m.elements.find((e) => e.id === id) as ElementMetrics;
    expect(by('locked-el').locked).toBe(true);
    expect(by('locked-child').locked).toBe(true);
    expect(by('locked-child').parentId).toBe('locked-el');
    expect(by('child').parentId).toBe('parent');
    expect(by('parent').parentId).toBeNull();
    expect(by('title')).toMatchObject({ slot: 'title', kind: 'heading', tagName: 'h1', fragment: null });
    expect(by('pic')).toMatchObject({ slot: 'image', kind: 'image' });
    expect(by('parent').slot).toBe('left');
    expect(m.elements).toHaveLength(11);
  });

  it('canvas 1920×1080, rootFound, fontsStatus === "loaded"', async () => {
    const m = await engine.withPage(SLIDE_DOCUMENT, async (measure) => measure());
    expect(m.canvas).toEqual({ width: 1920, height: 1080 });
    expect(m.rootFound).toBe(true);
    expect(m.fontsStatus).toBe('loaded');
  });

  it('шрифты реально загружены из file://: Inter и JetBrains Mono в document.fonts', async () => {
    const fonts = await engine.withPage(
      SLIDE_DOCUMENT.replace('</body>', '<code style="font-family:\'JetBrains Mono\'">x</code></body>'),
      async (_, page) =>
      page.evaluate(`Array.from(document.fonts).filter((f) => f.status === 'loaded').map((f) => f.family)`),
    );
    expect(fonts).toContain('Inter');
    expect(fonts).toContain('JetBrains Mono');
  });

  it('полный документ без .prs-slide: rootFound=false, координаты от viewport', async () => {
    const m = await engine.withPage(
      '<!doctype html><html><head><style>html,body{margin:0}</style></head><body><div data-id="a" style="position:absolute;left:7px;top:11px;width:3px;height:4px"></div></body></html>',
      async (measure) => measure(),
    );
    expect(m.rootFound).toBe(false);
    expect(m.canvas).toEqual({ width: 1920, height: 1080 });
    expect(m.elements[0]?.box).toEqual({ left: 7, top: 11, width: 3, height: 4 });
  });

  it('фрагмент (без <html>) оборачивается в .prs-slide 1920×1080 — те же координаты', async () => {
    const doc = await engine.withPage(SLIDE_DOCUMENT, async (measure) => measure());
    const frag = await engine.withPage(SLIDE_BODY, async (measure) => measure());
    expect(frag.rootFound).toBe(true);
    expect(frag.canvas).toEqual({ width: 1920, height: 1080 });
    expect(frag.elements.find((e) => e.id === 'box-1')?.box).toEqual(
      doc.elements.find((e) => e.id === 'box-1')?.box,
    );
  });

  it('фрагмент без .prs-slide: движок оборачивает, координаты от обёртки', async () => {
    const m = await engine.withPage(
      '<div data-id="a" style="position:absolute;left:7px;top:11px;width:3px;height:4px"></div>',
      async (measure) => measure(),
    );
    expect(m.rootFound).toBe(true);
    expect(m.canvas).toEqual({ width: 1920, height: 1080 });
    expect(m.elements[0]?.box).toEqual({ left: 7, top: 11, width: 3, height: 4 });
  });
});

describe('measure: скрипт самодостаточен (без Node API)', () => {
  it('data-id внутри <svg> (узлы Mermaid) не попадают в элементы', async () => {
    const engine = createEngine();
    const m = await engine.withPage(
      `<div data-id="diagram" data-kind="diagram" style="width:400px;height:300px"><svg><g class="node" data-id="A"></g></svg></div>`,
      async (measure) => measure(),
    );
    expect(m.elements.map((e) => e.id)).toEqual(['diagram']);
    expect(m.elements[0]?.kind).toBe('diagram');
    await engine.close();
  });

  it('MEASURE_SCRIPT — строка с IIFE, без require/process/import', () => {
    expect(typeof MEASURE_SCRIPT).toBe('string');
    expect(MEASURE_SCRIPT.startsWith('(function measureSlide(')).toBe(true);
    expect(MEASURE_SCRIPT.endsWith(')()')).toBe(true);
    expect(MEASURE_SCRIPT).not.toMatch(/\brequire\(|\bprocess\.|\bimport\b|\bmodule\b/);
  });
});
