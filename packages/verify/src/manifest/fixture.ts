/**
 * Inline mini deck for the manifest/thumbnail tests (T1.4): exactly 3 slides.
 *
 * Values (ids, titles, file slugs) are deliberately short: SPEC §2.2 caps the
 * manifest at 40 tokens per slide without `elements`, and the verify test pins
 * `JSON.stringify(slideWithoutElements).length ≤ 160` on this deck. A realistic
 * title/file would not fit, which is the point of the budget test.
 *
 * The slides cover: title layout with slots (a), free layout without slots,
 * `transition`, `notes`, a code element and a nested data-id that must NOT leak
 * into the manifest (b), `steps` auto-fragments (c).
 */

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const MINI_DECK_YAML = 'id: mini\ntitle: Мини-дека\ntheme: default\n';

export const MINI_SLIDE_A = `---
id: a
layout: title
title: A
---
<h1 data-slot="title" data-id="title">A</h1>
<p data-slot="subtitle" data-id="sub">Sub</p>
`;

export const MINI_SLIDE_B = `---
id: b
layout: free
title: B
transition: fade
notes: |
  Note
---
<p data-id="p">Привет</p>
<div data-id="group" data-locked="true" style="left: 40px; top: 40px; width: 240px; height: 120px">Box <div data-id="inner">in</div></div>
<pre data-id="code"><code class="language-ts">const x = 1;</code></pre>
`;

export const MINI_SLIDE_C = `---
id: c
layout: steps
title: C
---
<h2 data-slot="title" data-id="title">C</h2>
<div data-slot="steps" data-id="step-1" data-fragment="1"><p>One</p></div>
<div data-slot="steps" data-id="step-2" data-fragment="2"><p>Two</p></div>
<div data-slot="steps" data-id="step-3" data-fragment="3"><p>Three</p></div>
`;

export const MINI_SLIDES: Readonly<Record<string, string>> = {
  '01-a.html': MINI_SLIDE_A,
  '02-b.html': MINI_SLIDE_B,
  '03-c.html': MINI_SLIDE_C,
};

/** Writes a temporary deck (`deck.yaml` + `slides/*.html`) and returns its root. */
export function writeDeck(
  slides: Readonly<Record<string, string>> = MINI_SLIDES,
  yaml: string = MINI_DECK_YAML,
): string {
  const root = mkdtempSync(join(tmpdir(), 'prs-manifest-'));
  writeFileSync(join(root, 'deck.yaml'), yaml, 'utf8');
  mkdirSync(join(root, 'slides'));
  for (const [name, source] of Object.entries(slides)) writeFileSync(join(root, 'slides', name), source, 'utf8');
  return root;
}

/** Size from the PNG IHDR chunk (bytes 16–23, big-endian); throws if the signature is not PNG. */
export function pngSize(buf: Buffer): { width: number; height: number } {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (buf.length < 24 || signature.some((byte, i) => buf[i] !== byte)) throw new Error('not a PNG');
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}
