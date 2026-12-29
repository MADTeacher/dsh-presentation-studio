import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  buildRuntimeAssets,
  collectRuntimeAssets,
  REVEAL_ASSET_SHA256,
  REVEAL_ASSETS_DIR,
  RUNTIME_CSS_TARGET,
  RUNTIME_JS_TARGET,
  RUNTIME_VERSION,
  revealConfig,
  runtimeCss,
  runtimeJs,
  serializeRevealConfig,
} from '@prs/runtime';

/** Strip CSS block comments before looking for forbidden literals. */
function withoutComments(css: string): string {
  return css.replaceAll(/\/\*[\s\S]*?\*\//g, '');
}

function ruleSelectors(css: string): string[] {
  return [...withoutComments(css).matchAll(/([^{}]+)\{/g)].map((match) =>
    match[1]!.trim(),
  );
}

describe('runtime: reveal.js assets (SPEC §9)', () => {
  const assets = collectRuntimeAssets();

  it('is exactly four files in a stable order, all under assets/reveal/', () => {
    expect(assets.map((asset) => asset.target)).toEqual([
      'assets/reveal/reveal.js',
      'assets/reveal/reveal.css',
      'assets/reveal/reset.css',
      'assets/reveal/plugin/notes.js',
    ]);
    expect(assets.every((asset) => asset.target.startsWith(`${REVEAL_ASSETS_DIR}/`))).toBe(true);
  });

  it('every source exists in node_modules/reveal.js/dist', () => {
    expect(assets).toHaveLength(4);
    for (const asset of assets) {
      expect(asset.source.replaceAll('\\', '/')).toContain('/reveal.js/dist/');
      expect(existsSync(asset.source)).toBe(true);
    }
  });

  it('RUNTIME_VERSION is the pinned reveal.js version', () => {
    expect(RUNTIME_VERSION).toMatch(/^6\.\d+\.\d+$/);
    const pkg = JSON.parse(
      readFileSync(join(assets[0]!.source, '..', '..', 'package.json'), 'utf8'),
    ) as { version: string };
    expect(RUNTIME_VERSION).toBe(pkg.version);
  });

  it('T1.6b п.5: REVEAL_ASSET_SHA256 покрывает ровно 4 vendor-файла и совпадает с байтами reveal.js/dist', () => {
    expect(Object.keys(REVEAL_ASSET_SHA256).sort()).toEqual(assets.map((asset) => asset.target).sort());
    for (const asset of assets) {
      const pinned = REVEAL_ASSET_SHA256[asset.target];
      expect(pinned, asset.target).toMatch(/^[0-9a-f]{64}$/);
      expect(createHash('sha256').update(readFileSync(asset.source)).digest('hex'), asset.target).toBe(pinned);
    }
  });
});

describe('runtime: Reveal.initialize config', () => {
  it('defaults follow SPEC §9', () => {
    expect(revealConfig()).toEqual({
      width: 1920,
      height: 1080,
      margin: 0.04,
      minScale: 0.2,
      maxScale: 2,
      center: false,
      hash: false,
      history: false,
      embedded: false,
      keyboard: true,
      controls: true,
      progress: true,
      slideNumber: 'c/t',
      transition: 'slide',
      display: 'block',
      plugins: ['RevealNotes'],
    });
  });

  it('overrides are merged and do not mutate the defaults', () => {
    const config = revealConfig({ transition: 'fade', plugins: ['RevealNotes', 'RevealZoom'] });
    expect(config.transition).toBe('fade');
    expect(config.plugins).toEqual(['RevealNotes', 'RevealZoom']);
    expect(revealConfig().transition).toBe('slide');
    expect(serializeRevealConfig(config)).toContain('"plugins":[RevealNotes,RevealZoom]');
    expect(() => serializeRevealConfig({ ...config, plugins: ['Reveal; alert(1)'] })).toThrow(
      /Invalid reveal plugin/,
    );
  });

  it('runtime.js is deterministic and inits with the notes plugin and center:false', () => {
    const js = runtimeJs();
    expect(js).toContain('Reveal.initialize(');
    expect(js).toContain('"center":false');
    expect(js).toContain('"plugins":[RevealNotes]');
    expect(js).toContain('"width":1920');
    expect(js).toContain('"height":1080');
    expect(js).toContain('"slideNumber":"c/t"');
    expect(js).not.toContain('__PRS_REVEAL_CONFIG__');
    expect(runtimeJs()).toBe(js);
    expect(runtimeJs(revealConfig({ hash: true }))).toContain('"hash":true');
  });
});

describe('runtime: CSS bridge (SPIKE-04 §5)', () => {
  const css = runtimeCss();

  it('has no literal colours — only --prs-* tokens', () => {
    const body = withoutComments(css);
    expect(body).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(body).not.toMatch(/\b(rgba?|hsla?|oklch|lab|lch)\(/i);
    expect(body).not.toMatch(/\b(white|black|red|blue|gray|grey)\b/i);
    expect(body).toMatch(/var\(--prs-color-fg\)/);
    expect(body).toMatch(/var\(--prs-font-text\)/);
  });

  it('sections fill the canvas and never get left/top from the bridge', () => {
    const sectionRules = [...withoutComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter((match) => match[1]!.includes('section'))
      .map((match) => match[2]!);
    expect(sectionRules.join('\n')).toMatch(/height:\s*100%/);
    expect(sectionRules.join('\n')).not.toMatch(/\b(left|top|right|bottom)\s*:/);
  });

  it('resets heading text-transform/letter-spacing, silences transition "none"', () => {
    const headings = ruleSelectors(css).filter((selector) => /\.reveal h[1-6]/.test(selector));
    expect(headings.length).toBeGreaterThan(0);
    expect(css).toMatch(/\.reveal h1[\s\S]*?text-transform:\s*none/);
    expect(css).toMatch(/letter-spacing:\s*normal/);
    expect(css).toMatch(/\[data-transition=['"]none['"]\][^{]*\{\s*transition:\s*none/);
    expect(css).toMatch(/\.controls/);
    expect(css).toMatch(/\.slide-number/);
    expect(css).not.toMatch(/\.prs-slide\s*\{/);
    expect(Buffer.byteLength(css, 'utf8')).toBeLessThan(3000);
  });
});

describe('runtime: buildRuntimeAssets', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'prs-runtime-'));
  afterAll(() => rmSync(outDir, { recursive: true, force: true }));

  it('copies the four reveal files byte-for-byte and writes runtime.js', () => {
    const result = buildRuntimeAssets({ outDir });
    expect(result.files).toHaveLength(5);
    expect(result.outDir).toBe(outDir);
    for (const asset of result.reveal) {
      const written = join(outDir, asset.target);
      expect(result.files).toContain(written);
      expect(readFileSync(written).equals(readFileSync(asset.source))).toBe(true);
    }
    const js = readFileSync(join(outDir, RUNTIME_JS_TARGET), 'utf8');
    expect(js).toBe(runtimeJs());
    expect(js).toContain('"plugins":[RevealNotes]');
    expect(result.bytes).toBe(
      result.files.reduce((sum, file) => sum + statSync(file).size, 0),
    );
    expect(result.bytes).toBeLessThan(300_000);
    expect(existsSync(join(outDir, RUNTIME_CSS_TARGET))).toBe(false);
  });

  it('is idempotent and honours config overrides', () => {
    buildRuntimeAssets({ outDir });
    buildRuntimeAssets({ outDir, config: revealConfig({ transition: 'none' }) });
    expect(readFileSync(join(outDir, RUNTIME_JS_TARGET), 'utf8')).toContain(
      '"transition":"none"',
    );
  });
});
