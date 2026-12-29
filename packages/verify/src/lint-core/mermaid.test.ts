import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { ENGINE_ERROR, createEngine, type RenderEngine } from '@prs/core';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const FLOWCHART = `flowchart LR
  A[Начало] --> B{Условие?}
  B -- да --> C[Действие]
  B -- нет --> A`;

describe('engine.mermaid: mermaid.min.js по file://, рендер в странице', () => {
  let engine: RenderEngine;
  beforeAll(() => {
    engine = createEngine();
  });
  afterAll(async () => {
    await engine.close();
  });

  it('flowchart → SVG с узлами и рёбрами', async () => {
    const [svg] = await engine.mermaid([FLOWCHART]);
    expect(svg).toMatch(/^<svg[^>]+xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect(svg).toContain('Начало');
    expect(svg).toContain('Условие?');
    expect(svg).toMatch(/class="mermaid mermaid-flowchart"/);
    expect(svg).toContain('class="marker"');
    expect(svg).toMatch(/<g class="node default" data-id="A"/);
    expect(svg).toContain('data-mermaid-version="13.0.0"');
    expect(svg).not.toMatch(/<script|onload=/i);
  });

  it('список схем → список SVG по порядку; deterministicIds даёт одинаковые id', async () => {
    const first = await engine.mermaid([FLOWCHART, 'sequenceDiagram\n  A->>B: привет']);
    const second = await engine.mermaid([FLOWCHART, 'sequenceDiagram\n  A->>B: привет']);
    expect(first).toHaveLength(2);
    expect(first[1]).toContain('привет');
    expect(first.map((s) => s.replace(/<svg[^>]*>/, ''))).toEqual(
      second.map((s) => s.replace(/<svg[^>]*>/, '')),
    );
  });

  it('config передаётся в initialize (themeVariables из токенов)', async () => {
    const [svg] = await engine.mermaid([FLOWCHART], {
      theme: 'base',
      themeVariables: { primaryColor: '#123456', fontFamily: 'Inter' },
    });
    expect(svg).toContain('#123456');
    expect(svg).toContain('Inter');
  });

  it('невалидная схема → PresentationError E104', async () => {
    await expect(engine.mermaid(['this is not a diagram @@@'])).rejects.toMatchObject({
      name: 'PresentationError',
      code: ENGINE_ERROR.mermaid,
    });
  });
});
