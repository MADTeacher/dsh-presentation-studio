/**
 * Clicking nested non-editable elements without `data-id` (code, table, a
 * custom `div` inside a whole-slide `frame`) highlights the clicked block and
 * sends its synthetic `dom-<index>-…` id to the agent selection bridge.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { ensureClientBuilt } from './build-once.helper';
import { REPO_ROOT, makeTempRoot, tmpFiles, writeMiniDeck } from './helpers';
import { instrumentPageClient, openPageStand, waitFor, type PgPage } from './editor-page.helpers';

vi.setConfig({ testTimeout: 150_000, hookTimeout: 180_000 });

const PLUGIN_ROOT = join(REPO_ROOT, 'packages', 'plugin-dsh');
const DIST_FILE = join(PLUGIN_ROOT, 'dist', 'client.js');

interface PwBrowser {
  newPage(options?: { viewport?: { width: number; height: number } }): Promise<PgPage>;
  close(): Promise<void>;
}
interface PwApi {
  chromium: { launch(options: { headless: boolean }): Promise<PwBrowser> };
}
const playwright = (await import('playwright')) as unknown as PwApi;

let browser: PwBrowser | undefined;
let clientCode = '';
let root = '';
let service: DeckService;

const SLIDE = `---
id: frame-slide
layout: free
title: Frame slide
---
<div data-id="frame" class="frame">
  <div class="box">
    <pre class="code"><code class="language-ts">const x = 1;</code></pre>
    <table class="tbl"><tbody><tr><td>A</td><td>B</td></tr></tbody></table>
    <figure class="pic"><div class="cap">Caption</div></figure>
    <p class="text">Editable text</p>
  </div>
</div>
`;

beforeAll(async () => {
  await ensureClientBuilt();
  clientCode = instrumentPageClient(readFileSync(DIST_FILE, 'utf8'));
  browser = await playwright.chromium.launch({ headless: true });
  root = makeTempRoot('prs-non-editable-selection-');
  service = new DeckService({ decksRoot: root });
  writeMiniDeck(root, 'frame-deck', [{ file: '01-frame.html', source: SLIDE }]);
});

afterAll(async () => {
  if (browser !== undefined) await browser.close();
  if (service !== undefined) await service.close();
  if (root !== '') expect(tmpFiles(root)).toEqual([]);
});

describe('selection of nested non-editable elements inside a frame', () => {
  it('highlights the clicked code/table/div instead of the whole frame and sends its dom- id', async () => {
    const page = await browser!.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await openPageStand(page, service, { clientCode });
      await waitFor(page, 'deck list', () =>
        page.evaluate(() => {
          const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<unknown> } }).document;
          return doc.querySelectorAll('.prs-deck').length > 0;
        }),
      );
      await page.click('.prs-deck');
      await waitFor(page, 'frame slide rendered', () =>
        page.evaluate(() => {
          const w = globalThis as unknown as {
            document: { querySelector(s: string): { shadowRoot?: { querySelector(s: string): unknown } | null; textContent?: string | null } | null };
          };
          const host = w.document.querySelector('.prs-shadow-host');
          const heading = w.document.querySelector('.prs-slide-title');
          return (
            !!host &&
            !!host.shadowRoot &&
            !!host.shadowRoot.querySelector('[data-id="frame"]') &&
            !!heading &&
            String(heading.textContent || '').includes('Frame slide')
          );
        }),
      );
      await page.waitForTimeout(250);

      const center = async (selector: string) =>
        page.evaluate((sel) => {
          const w = globalThis as unknown as {
            document: {
              querySelector(s: string): { shadowRoot?: { querySelector(s: string): { getBoundingClientRect(): { left: number; top: number; width: number; height: number } } | null } | null } | null;
            };
          };
          const host = w.document.querySelector('.prs-shadow-host');
          const el = host && host.shadowRoot ? host.shadowRoot.querySelector(sel) : null;
          if (!el) return null;
          const r = el.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        }, selector);

      const state = async () =>
        page.evaluate(() => {
          const w = globalThis as unknown as {
            document: {
              querySelector(s: string): {
                shadowRoot?: { querySelectorAll(s: string): ArrayLike<{ getAttribute(name: string): string | null; tagName?: string }> } | null;
                textContent?: string | null;
              } | null;
            };
          };
          const host = w.document.querySelector('.prs-shadow-host');
          const rootEl = host && host.shadowRoot ? host.shadowRoot : null;
          const selected = rootEl
            ? Array.from(rootEl.querySelectorAll('.prs-selected')).map((node) => {
                const el = node as unknown as { getAttribute(name: string): string | null; tagName?: string };
                return { id: el.getAttribute('data-id'), tag: String(el.tagName || '').toLowerCase() };
              })
            : [];
          const bar = w.document.querySelector('.prs-toolbar-selection');
          return { selected, selectionText: bar ? String(bar.textContent || '') : '' };
        });

      const prePoint = await center('pre.code');
      expect(prePoint).not.toBeNull();
      await page.mouse.click(prePoint!.x, prePoint!.y);
      await page.waitForTimeout(200);
      let snapshot = await state();
      expect(snapshot.selected).toEqual([{ id: null, tag: 'pre' }]);
      expect(snapshot.selectionText).toContain('dom-0-0-0');

      const tablePoint = await center('table.tbl');
      expect(tablePoint).not.toBeNull();
      await page.mouse.click(tablePoint!.x, tablePoint!.y);
      await page.waitForTimeout(200);
      snapshot = await state();
      expect(snapshot.selected).toEqual([{ id: null, tag: 'table' }]);
      expect(snapshot.selectionText).toContain('dom-0-0-1');

      const capPoint = await center('div.cap');
      expect(capPoint).not.toBeNull();
      await page.mouse.click(capPoint!.x, capPoint!.y);
      await page.waitForTimeout(200);
      snapshot = await state();
      expect(snapshot.selected).toEqual([{ id: null, tag: 'div' }]);
      expect(snapshot.selectionText).toContain('dom-0-0-2-0');

      // Additive selection: Ctrl+click keeps the div and adds the code block.
      const prePoint2 = await center('pre.code');
      await page.keyboard.down('Control');
      await page.mouse.click(prePoint2!.x, prePoint2!.y);
      await page.keyboard.up('Control');
      await page.waitForTimeout(200);
      snapshot = await state();
      expect(snapshot.selected).toHaveLength(2);
      expect(snapshot.selectionText).toContain('dom-0-0-2-0');
      expect(snapshot.selectionText).toContain('dom-0-0-0');

      // The editor's «В контекст агента» sends both synthetic ids.
      await page.evaluate(() => {
        const w = globalThis as unknown as { __prsHostCall: (n: string, a: unknown) => Promise<unknown>; __lastSel?: unknown };
        const orig = w.__prsHostCall;
        w.__prsHostCall = async (name: string, args: unknown) => {
          if (name === 'prs_selection_set') {
            w.__lastSel = args;
            return { ok: true };
          }
          return orig(name, args);
        };
      });
      await page.click('.prs-toolbar-selection .prs-btn-primary');
      await page.waitForTimeout(200);
      const sent = await page.evaluate(() => (globalThis as unknown as { __lastSel?: unknown }).__lastSel);
      expect(sent).toMatchObject({
        deckId: 'frame-deck',
        slideId: 'frame-slide',
        elementIds: ['dom-0-0-2-0', 'dom-0-0-0'],
      });

      // Editable text keeps the existing legacy selection (nearest data-id = frame).
      const pPoint = await center('p.text');
      await page.mouse.click(pPoint!.x, pPoint!.y);
      await page.waitForTimeout(200);
      snapshot = await state();
      expect(snapshot.selectionText).toContain('frame');
      expect(snapshot.selectionText).not.toContain('dom-');
    } finally {
      await page.close();
    }
  });
});
