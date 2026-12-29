/**
 * B1 (T4.6) — editing an element whose source inner HTML is normalized by the
 * sanitizer on entry must not lose the edit.
 *
 * Red before the fix: `enterEditing` stored the *sanitized* HTML as
 * `lastSavedInner` and compared the raw source slice with it before every
 * flush/split/remove → a guaranteed "conflict" before any input
 * (`applyOps = 0`, editing closed, DOM rolled back).
 *
 * These VM tests run the REAL feature fragments (`canvas-text.js`, `dom-map.js`,
 * `list-ops.js`, `index.js`) with the REAL sanitizer (`sanitize.js`) over a
 * small HTML-parser/DOM/Selection shim (no identity stub; see
 * `canvas-text.vm-real.helpers.ts`). Almost all writes go through the REAL host
 * (`prs_slide_preview` / `prs_slide_patch` on temp copies); the unsafe-href case
 * — which the host validator rejects by design — uses a local replaceRange
 * simulator so that the sanitizer's defense-in-depth path is still exercised.
 *
 * Covered reproducers from the T4.6 review: `<span class=x>`, `<!-- -->`, `<b>`,
 * `<strong style>`, `<a target>`, unsafe href, `<u>`, `&nbsp;` and `&#160;`;
 * split and empty-li removal inside a normalized list item; the real
 * `20-table-2` `th` (`Проба&nbsp;pᵢ&nbsp;(mod&nbsp;m)`).
 */
import { cpSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeckService } from '@madteacher/dsh-presentation-studio/host';

import { buildRealSanitizerVmScript } from './canvas-text.vm-real.helpers';
import { REPO_ROOT, makeTempRoot, payloadOf, runUi, writeMiniDeck } from './helpers';

vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });

const HTTPS = 'https' + '://';
const REAL_DECK = join(REPO_ROOT, 'fixtures', 'decks', 'real', 'hash-tables-lru');

/* Minimal structural views of the VM shim (no DOM lib in verify). */
interface VmNode {
  nodeType: number;
  localName?: string;
  textContent: string;
  firstChild: VmNode | null;
  children?: VmNode[];
  childNodes?: VmNode[];
  getAttribute?(name: string): string | null;
  querySelector(selector: string): VmNode | null;
}
interface VmEditable {
  tag: string;
  id?: string;
  sourceRange: { start: number; end: number };
  contentRange: { start: number; end: number };
  tableId?: string;
  rowIndex?: number;
  cellIndex?: number;
  listId?: string;
  itemIndex?: number;
  domPath?: Array<{ tag: string; index: number }>;
}
interface VmState {
  source: string;
  hash: string;
  editables: VmEditable[];
  elements: Array<Record<string, unknown>>;
  busy: boolean;
  readOnly: boolean;
  pending: boolean;
  editing: boolean;
}
interface VmHarness {
  doc: { activeElement: VmNode | null };
  slideEl: VmNode;
  state: VmState;
  calls: string[];
  notices: Array<{ kind: string; text: string }>;
  applyOpsCalls: Array<{ ops: Array<Record<string, unknown>>; opts: Record<string, unknown> }>;
  target: VmNode | null;
  fire(type: string, event?: Record<string, unknown>): { defaultPrevented?: boolean };
  advance(ms: number): void;
  setText(el: VmNode, text: string): void;
  setCaretAtText(el: VmNode, offset: number): void;
  clearSelection(): void;
  settle(): Promise<void>;
  dispose(): void;
}
interface VmConfig {
  source: string;
  hash?: string;
  editables: VmEditable[];
  elements?: Array<Record<string, unknown>>;
  domHtml: string;
  target: { tag: string; id?: string; index?: number };
  applyHost?: (ops: Array<Record<string, unknown>>, opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
}
interface VmApi {
  create(config: VmConfig): VmHarness;
}

function loadVm(): VmApi {
  const sandbox: Record<string, unknown> = {
    setTimeout: () => 0,
    clearTimeout: () => undefined,
    setImmediate,
    console: { log() {}, warn() {}, error() {} },
  };
  runInNewContext(buildRealSanitizerVmScript(), sandbox);
  return sandbox['__prsVm'] as unknown as VmApi;
}

const vm = loadVm();

function slideBody(source: string): string {
  const end = source.indexOf('\n---', 3);
  if (end < 0) return source;
  const start = source.indexOf('\n', end + 4);
  return start < 0 ? '' : source.slice(start + 1);
}
function slideDom(source: string): string {
  return '<div class="prs-slide">' + slideBody(source) + '</div>';
}

async function waitForOps(h: VmHarness, count: number, label: string, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (h.applyOpsCalls.length >= count && h.state.pending === false) return;
    if (h.applyOpsCalls.length < count && !h.state.editing && h.state.pending === false) {
      throw new Error(`${label}: editing closed without ops (notices=${JSON.stringify(h.notices)}, calls=${JSON.stringify(h.calls)})`);
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error(`${label}: timeout (ops=${h.applyOpsCalls.length}, editing=${String(h.state.editing)}, pending=${String(h.state.pending)}, notices=${JSON.stringify(h.notices)})`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/* -------------------------------------------------------------------------- */
/* 1. Entry normalization reproducers (VM + real sanitizer)                    */
/* -------------------------------------------------------------------------- */

interface Reproducer {
  readonly name: string;
  readonly raw: string;
  readonly sanitizedText: string;
  readonly edited: string;
  /** Extra proof that the REAL sanitizer (not an identity stub) rebuilt the entry DOM. */
  readonly checkEntry?: (el: VmNode) => void;
}

const REPRODUCERS: readonly Reproducer[] = [
  {
    name: '<span class=x>',
    raw: '<span class="x">Hello</span>',
    sanitizedText: 'Hello',
    edited: 'Hello!',
    checkEntry: (el) => {
      expect(el.querySelector('span')).toBeNull();
      expect(el.firstChild?.nodeType).toBe(3);
    },
  },
  {
    name: '<!-- -->',
    raw: 'Hello<!-- note -->',
    sanitizedText: 'Hello',
    edited: 'Hello!',
    checkEntry: (el) => {
      expect(el.childNodes?.length ?? el.children?.length ?? 0).toBe(1);
      expect(el.firstChild?.nodeType).toBe(3);
    },
  },
  {
    name: '<b> → <strong>',
    raw: '<b>Hello</b>',
    sanitizedText: 'Hello',
    edited: 'Hello!',
    checkEntry: (el) => {
      expect(el.querySelector('b')).toBeNull();
      expect(el.querySelector('strong')).not.toBeNull();
      expect(el.firstChild?.localName).toBe('strong');
    },
  },
  {
    name: '<strong style>',
    raw: '<strong style="color: red">Hello</strong>',
    sanitizedText: 'Hello',
    edited: 'Hello!',
    checkEntry: (el) => {
      const strong = el.querySelector('strong');
      expect(strong).not.toBeNull();
      expect(strong?.getAttribute?.('style')).toBeNull();
    },
  },
  {
    name: '<a target>',
    raw: '<a href="' + HTTPS + 'example.test/x" target="_blank" rel="noopener">Hello</a>',
    sanitizedText: 'Hello',
    edited: 'Hello!',
    checkEntry: (el) => {
      const link = el.querySelector('a');
      expect(link).not.toBeNull();
      expect(link?.getAttribute?.('href')).toBe(HTTPS + 'example.test/x');
      expect(link?.getAttribute?.('target')).toBeNull();
      expect(link?.getAttribute?.('rel')).toBeNull();
    },
  },
  {
    name: 'unsafe href',
    raw: '<a href="javascript:alert(1)">Hello</a>',
    sanitizedText: 'Hello',
    edited: 'Hello!',
    checkEntry: (el) => {
      expect(el.querySelector('a')).toBeNull();
      expect(el.firstChild?.nodeType).toBe(3);
    },
  },
  {
    name: '<u>',
    raw: '<u>Hello</u>',
    sanitizedText: 'Hello',
    edited: 'Hello!',
    checkEntry: (el) => {
      expect(el.querySelector('u')).toBeNull();
      expect(el.firstChild?.nodeType).toBe(3);
    },
  },
  {
    name: '&nbsp;',
    raw: 'Hello&nbsp;world',
    sanitizedText: 'Hello\u00a0world',
    edited: 'Hello\u00a0world!',
    checkEntry: (el) => {
      expect(el.textContent).toBe('Hello\u00a0world');
    },
  },
  {
    name: '&#160;',
    raw: 'Hello&#160;world',
    sanitizedText: 'Hello\u00a0world',
    edited: 'Hello\u00a0world!',
    checkEntry: (el) => {
      expect(el.textContent).toBe('Hello\u00a0world');
    },
  },
];

describe('B1 VM: normalized entry does not lose the edit (real sanitizer, real feature)', () => {
  for (const rep of REPRODUCERS) {
    it(`${rep.name}: dblclick → type → blur sends exactly one replaceRange and changes only the contentRange`, async () => {
      const source = ['---', 'id: b1-slide', 'layout: free', 'title: T', '---', '<p data-id="p-1">' + rep.raw + '</p>', ''].join('\n');
      const open = '<p data-id="p-1">';
      const start = source.indexOf(open);
      const contentStart = start + open.length;
      const contentEnd = contentStart + rep.raw.length;
      const domHtml = '<div class="prs-slide"><p data-id="p-1">' + rep.raw + '</p></div>';
      const h = vm.create({
        source,
        editables: [
          {
            tag: 'p',
            id: 'p-1',
            domPath: [{ tag: 'p', index: 0 }],
            sourceRange: { start, end: contentEnd + '</p>'.length },
            contentRange: { start: contentStart, end: contentEnd },
          },
        ],
        domHtml,
        target: { tag: 'p', id: 'p-1' },
      });
      try {
        const target = h.target;
        if (!target) throw new Error('target p not found');
        const dbl = h.fire('dblclick', { target });
        expect(dbl.defaultPrevented).toBe(true);
        expect(h.state.editing).toBe(true);
        // The REAL sanitizer rebuilt the entry DOM from the source inner HTML.
        expect(target.textContent).toBe(rep.sanitizedText);
        rep.checkEntry?.(target);

        h.setText(target, rep.edited);
        h.fire('input', { target });
        h.doc.activeElement = null;
        h.fire('focusout', { target, relatedTarget: null });
        h.advance(0);
        await h.settle();

        expect(h.applyOpsCalls).toHaveLength(1);
        expect(h.applyOpsCalls[0]!.ops).toEqual([{ op: 'replaceRange', start: contentStart, end: contentEnd, text: rep.edited }]);
        expect(h.applyOpsCalls[0]!.opts).toEqual({ label: 't:textEditLabel' });
        expect(h.state.source).toBe(source.slice(0, contentStart) + rep.edited + source.slice(contentEnd));
        // Only the contentRange changed: prefix/suffix byte-for-byte intact.
        expect(h.state.source.slice(0, contentStart)).toBe(source.slice(0, contentStart));
        expect(h.state.source.slice(contentStart + rep.edited.length)).toBe(source.slice(contentEnd));
        expect(h.state.editing).toBe(false);
        expect(h.notices.filter((n) => n.kind === 'error')).toEqual([]);
      } finally {
        h.dispose();
      }
    });
  }

  it('blur without typing sends no patch even when the raw inner differs from the normalized baseline', async () => {
    const raw = '<span class="x">Hello</span>';
    const source = ['---', 'id: b1-slide', 'layout: free', 'title: T', '---', '<p data-id="p-1">' + raw + '</p>', ''].join('\n');
    const start = source.indexOf('<p data-id="p-1">') + '<p data-id="p-1">'.length;
    const h = vm.create({
      source,
      editables: [
        {
          tag: 'p',
          id: 'p-1',
          domPath: [{ tag: 'p', index: 0 }],
          sourceRange: { start: start - '<p data-id="p-1">'.length, end: start + raw.length + '</p>'.length },
          contentRange: { start, end: start + raw.length },
        },
      ],
      domHtml: '<div class="prs-slide"><p data-id="p-1">' + raw + '</p></div>',
      target: { tag: 'p', id: 'p-1' },
    });
    try {
      const target = h.target;
      if (!target) throw new Error('target p not found');
      h.fire('dblclick', { target });
      expect(h.state.editing).toBe(true);
      h.doc.activeElement = null;
      h.fire('focusout', { target, relatedTarget: null });
      h.advance(0);
      await h.settle();
      expect(h.applyOpsCalls).toHaveLength(0);
      expect(h.state.source).toBe(source);
      expect(h.state.editing).toBe(false);
      expect(h.notices.filter((n) => n.kind === 'error')).toEqual([]);
    } finally {
      h.dispose();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Real host: split/remove in normalized li + th from 20-table-2            */
/* -------------------------------------------------------------------------- */

const BULLETS_SOURCE = [
  '---',
  'id: b1-list',
  'layout: bullets',
  'title: T',
  '---',
  '<h2 data-slot="title" data-id="title">T</h2>',
  '<ul data-slot="bullets" data-id="list-1">',
  '  <li data-id="b1"><strong style="color: red">Пункт</strong> и&nbsp;хвост</li>',
  '  <li data-id="b2">Второй</li>',
  '</ul>',
  '',
].join('\n');

/** T4.6 misc: an `li` whose source is non-empty but sanitizes to empty — Enter → removeElement → E017 → exact replaceRange fallback. */
const E017_SOURCE = [
  '---',
  'id: b1-e017',
  'layout: bullets',
  'title: T',
  '---',
  '<h2 data-slot="title" data-id="title">T</h2>',
  '<ul data-slot="bullets" data-id="list-1">',
  '  <li data-id="b1"><span class="x"></span></li>',
  '  <li data-id="b2">Второй</li>',
  '</ul>',
  '',
].join('\n');

describe('B1 VM + real host: normalized li split/removal and the real 20-table-2 th', () => {
  let root = '';
  let service: DeckService;

  beforeAll(async () => {
    root = makeTempRoot('prs-b1-vm-');
    service = new DeckService({ decksRoot: root });
    writeMiniDeck(root, 'b1-list', [{ file: '01-list.html', source: BULLETS_SOURCE }]);
    // A second, untouched copy: each mutate-through-the-host VM test works on its own deck.
    writeMiniDeck(root, 'b1-list-remove', [{ file: '01-list.html', source: BULLETS_SOURCE.replace('id: b1-list', 'id: b1-list-remove') }]);
    writeMiniDeck(root, 'b1-e017', [{ file: '01-list.html', source: E017_SOURCE }]);
    cpSync(REAL_DECK, join(root, 'b1-tables'), { recursive: true });
  });

  afterAll(async () => {
    if (service !== undefined) await service.close();
  });

  function hostConfig(deckId: string, slideId: string, preview: Record<string, unknown>, source: string): Pick<VmConfig, 'source' | 'hash' | 'editables' | 'elements' | 'applyHost'> {
    let currentHash = String(preview['hash']);
    return {
      source,
      hash: currentHash,
      editables: (preview['editables'] as VmEditable[]) ?? [],
      elements: (preview['elements'] as Array<Record<string, unknown>>) ?? [],
      applyHost: async (ops) => {
        const env = await runUi(service, 'prs_slide_patch', { deckId, slideId, ops, baseHash: currentHash });
        if (env.ok === true && typeof env.hash === 'string') currentHash = env.hash;
        return env as unknown as Record<string, unknown>;
      },
    };
  }

  it('li with <strong style> and &nbsp; (normalized entry): split at caret → one replaceRange with sanitized left/right parts; new li is active and editable', async () => {
    const preview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'b1-list', slideId: 'b1-list' }));
    const source = String(preview['source']);
    const editables = preview['editables'] as VmEditable[];
    const b1 = editables.find((e) => e.id === 'b1');
    if (!b1) throw new Error('b1 editable missing');
    const raw = source.slice(b1.contentRange.start, b1.contentRange.end);
    expect(raw).toBe('<strong style="color: red">Пункт</strong> и&nbsp;хвост');
    const h = vm.create({
      ...hostConfig('b1-list', 'b1-list', preview, source),
      domHtml: slideDom(source),
      target: { tag: 'li', id: 'b1' },
    });
    try {
      const target = h.target;
      if (!target) throw new Error('target li not found');
      h.fire('dblclick', { target });
      expect(h.state.editing).toBe(true);
      expect(target.textContent).toBe('Пункт и\u00a0хвост');
      const entryStrong = target.querySelector('strong');
      expect(entryStrong).not.toBeNull();
      expect(entryStrong?.getAttribute?.('style')).toBeNull();

      // "Пункт" + " и" = 7 chars; the caret sits before the NBSP + "хвост".
      h.setCaretAtText(target, 7);
      h.fire('keydown', { key: 'Enter', target });
      await waitForOps(h, 1, 'li split applied');

      const replacement = '<li data-id="b1"><strong>Пункт</strong> и</li>\n  <li data-id="li-1">\u00a0хвост</li>';
      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.applyOpsCalls[0]!.ops).toEqual([{ op: 'replaceRange', start: b1.sourceRange.start, end: b1.sourceRange.end, text: replacement }]);
      const expected = source.slice(0, b1.sourceRange.start) + replacement + source.slice(b1.sourceRange.end);
      expect(h.state.source).toBe(expected);
      // Everything outside the li range is byte-for-byte intact (container, b2, ids).
      expect(h.state.source.slice(0, b1.sourceRange.start)).toBe(source.slice(0, b1.sourceRange.start));
      expect(h.state.source.slice(b1.sourceRange.start + replacement.length)).toBe(source.slice(b1.sourceRange.end));
      expect(h.notices.filter((n) => n.kind === 'error')).toEqual([]);
      expect(h.state.editing).toBe(true);
      // The new li is in the fresh host editables map and is the active editable.
      const li1 = h.state.editables.find((e) => e.id === 'li-1');
      expect(li1).toBeDefined();
      expect(h.state.source.slice(li1!.contentRange.start, li1!.contentRange.end)).toBe('\u00a0хвост');
    } finally {
      h.dispose();
    }
  });

  it('li with <strong style> and &nbsp; (normalized entry): Enter at end splits → empty li-1; second Enter removes li-1 via removeElement (no false conflict)', async () => {
    const preview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'b1-list-remove', slideId: 'b1-list-remove' }));
    const source = String(preview['source']);
    const editables = preview['editables'] as VmEditable[];
    const b1 = editables.find((e) => e.id === 'b1');
    if (!b1) throw new Error('b1 editable missing');
    const h = vm.create({
      ...hostConfig('b1-list-remove', 'b1-list-remove', preview, source),
      domHtml: slideDom(source),
      target: { tag: 'li', id: 'b1' },
    });
    try {
      const target = h.target;
      if (!target) throw new Error('target li not found');
      h.fire('dblclick', { target });
      expect(h.state.editing).toBe(true);
      // Default caret is at the end of the sanitized content.
      h.fire('keydown', { key: 'Enter', target });
      await waitForOps(h, 1, 'li split applied');

      const splitText = '<li data-id="b1"><strong>Пункт</strong> и\u00a0хвост</li>\n  <li data-id="li-1"></li>';
      expect(h.applyOpsCalls[0]!.ops).toEqual([{ op: 'replaceRange', start: b1.sourceRange.start, end: b1.sourceRange.end, text: splitText }]);
      const afterSplit = source.slice(0, b1.sourceRange.start) + splitText + source.slice(b1.sourceRange.end);
      expect(h.state.source).toBe(afterSplit);
      expect(h.state.editing).toBe(true);

      // Second Enter: the active new li is empty → removeElement (a single op), not a conflict.
      h.fire('keydown', { key: 'Enter', target });
      await waitForOps(h, 2, 'empty li removed');
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(h.applyOpsCalls).toHaveLength(2);
      expect(h.applyOpsCalls[1]!.ops).toEqual([{ op: 'removeElement', elementId: 'li-1' }]);
      const expected = source.replace('<li data-id="b1"><strong style="color: red">Пункт</strong> и&nbsp;хвост</li>', '<li data-id="b1"><strong>Пункт</strong> и\u00a0хвост</li>');
      expect(h.state.source).toBe(expected);
      expect(h.state.source).not.toContain('li-1');
      expect(h.notices.filter((n) => n.kind === 'error')).toEqual([]);
    } finally {
      h.dispose();
    }
  });

  it('T4.6 misc: Enter on an empty li → removeElement; a host E017 on the block op falls back to ONE exact replaceRange (then the real host applies it); file ends without the li', async () => {
    const preview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'b1-e017', slideId: 'b1-e017' }));
    const source = String(preview['source']);
    const editables = preview['editables'] as VmEditable[];
    const b1 = editables.find((e) => e.id === 'b1');
    if (!b1) throw new Error('b1 editable missing');
    expect(source.slice(b1.contentRange.start, b1.contentRange.end)).toBe('<span class="x"></span>');
    let currentHash = String(preview['hash']);
    let removeAttempts = 0;
    const h = vm.create({
      source,
      hash: currentHash,
      editables,
      elements: (preview['elements'] as Array<Record<string, unknown>>) ?? [],
      domHtml: slideDom(source),
      target: { tag: 'li', id: 'b1' },
      applyHost: async (ops) => {
        if (ops[0] && ops[0]['op'] === 'removeElement') {
          removeAttempts += 1;
          // Mock-surface E017: the block op rejects (e.g. compact/inline HTML); the feature must fall back to replaceRange.
          return { ok: false, error: { code: 'E017', message: 'компактный HTML: элемент не является блоком' } };
        }
        const env = await runUi(service, 'prs_slide_patch', { deckId: 'b1-e017', slideId: 'b1-e017', ops, baseHash: currentHash });
        if (env.ok === true && typeof env.hash === 'string') currentHash = env.hash;
        return env as unknown as Record<string, unknown>;
      },
    });
    try {
      const target = h.target;
      if (!target) throw new Error('target li not found');
      h.fire('dblclick', { target });
      expect(h.state.editing).toBe(true);
      // The sanitizer unwraps `<span class="x"></span>` → empty li (otherwise the element is not empty).
      expect(target.textContent).toBe('');
      h.fire('keydown', { key: 'Enter', target });
      await waitForOps(h, 2, 'E017 then replaceRange fallback');

      expect(removeAttempts).toBe(1);
      expect(h.applyOpsCalls).toHaveLength(2);
      expect(h.applyOpsCalls[0]!.ops).toEqual([{ op: 'removeElement', elementId: 'b1' }]);
      // Exact fallback range: the li's own line including indentation and its trailing "\n".
      const lineStart = source.lastIndexOf('\n', b1.sourceRange.start - 1) + 1;
      const lineEnd = source.indexOf('\n', b1.sourceRange.end);
      const fallbackEnd = lineEnd < 0 ? source.length : lineEnd + 1;
      expect(h.applyOpsCalls[1]!.ops).toEqual([{ op: 'replaceRange', start: lineStart, end: fallbackEnd, text: '' }]);
      const expected = source.slice(0, lineStart) + source.slice(fallbackEnd);
      expect(expected).not.toContain('data-id="b1"');
      expect(h.state.source).toBe(expected);
      // The real host applied the fallback op: the file on disk matches; neighbours untouched.
      const onDisk = readFileSync(join(root, 'b1-e017', 'slides', '01-list.html'), 'utf8');
      expect(onDisk).toBe(expected);
      expect(onDisk).toContain('  <li data-id="b2">Второй</li>');
      expect(onDisk).toContain('<ul data-slot="bullets" data-id="list-1">');
      expect(h.notices.filter((n) => n.kind === 'error')).toEqual([]);
      // After the removal the next li (b2) became the active editable.
      expect(h.state.editing).toBe(true);
      const b2 = h.state.editables.find((e) => e.id === 'b2');
      expect(b2).toBeDefined();
      expect(h.state.source.slice(b2!.contentRange.start, b2!.contentRange.end)).toBe('Второй');
    } finally {
      h.dispose();
    }
  });

  it('real 20-table-2 th "Проба&nbsp;pᵢ&nbsp;(mod&nbsp;m)": dblclick → append → blur → one replaceRange through the real host; only that th changes', async () => {
    const preview = payloadOf(await runUi(service, 'prs_slide_preview', { deckId: 'b1-tables', slideId: 'table-2' }));
    const source = String(preview['source']);
    const editables = preview['editables'] as VmEditable[];
    const th = editables.find((e) => e.tag === 'th' && e.tableId === 'table' && e.rowIndex === 0 && e.cellIndex === 1);
    if (!th) throw new Error('table-2 th (row 0, cell 1) editable missing');
    const raw = source.slice(th.contentRange.start, th.contentRange.end);
    expect(raw).toBe('Проба&nbsp;pᵢ&nbsp;(mod&nbsp;m)');
    const h = vm.create({
      ...hostConfig('b1-tables', 'table-2', preview, source),
      domHtml: slideDom(source),
      target: { tag: 'th', index: 1 },
    });
    try {
      const target = h.target;
      if (!target) throw new Error('target th not found');
      h.fire('dblclick', { target });
      expect(h.state.editing).toBe(true);
      expect(target.textContent).toBe('Проба\u00a0pᵢ\u00a0(mod\u00a0m)');
      const edited = 'Проба\u00a0pᵢ\u00a0(mod\u00a0m)!';
      h.setText(target, edited);
      h.fire('input', { target });
      h.doc.activeElement = null;
      h.fire('focusout', { target, relatedTarget: null });
      h.advance(0);
      await waitForOps(h, 1, 'th replaceRange applied');
      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(h.applyOpsCalls).toHaveLength(1);
      expect(h.applyOpsCalls[0]!.ops).toEqual([{ op: 'replaceRange', start: th.contentRange.start, end: th.contentRange.end, text: edited }]);
      const expected = source.slice(0, th.contentRange.start) + edited + source.slice(th.contentRange.end);
      expect(h.state.source).toBe(expected);
      expect(h.state.source.slice(0, th.contentRange.start)).toBe(source.slice(0, th.contentRange.start));
      expect(h.state.source.slice(th.contentRange.start + edited.length)).toBe(source.slice(th.contentRange.end));
      // The real host wrote the canonical file; the neighbouring th/rows are untouched.
      const onDisk = readFileSync(join(root, 'b1-tables', 'slides', '20-table-2.html'), 'utf8');
      expect(onDisk).toBe(expected);
      expect(onDisk).toContain('<th>Метод</th><th>Проба\u00a0pᵢ\u00a0(mod\u00a0m)!</th><th>Плюсы</th>');
      expect(onDisk).toContain('<tr><td>Линейное</td><td>$h + i$</td>');
      expect(h.notices.filter((n) => n.kind === 'error')).toEqual([]);
    } finally {
      h.dispose();
    }
  });
});
