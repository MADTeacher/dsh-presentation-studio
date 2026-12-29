/**
 * T3.1 — side-product DSH skill `skill/generated/dsh/presentation-studio/`:
 * frontmatter format per DSH `0.3.0-rc.4`, description limit, 9 guide copies
 * and body = core + short guide routing. Format only: no DSH profile/catalog
 * is touched or launched here (live catalog — T3.5/T7.1).
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { parseYaml } from '@prs/core';
import { GUIDES, PROMPT_TEXT } from '@madteacher/dsh-presentation-studio/tools';

import { ARTIFACTS, GUIDE_TOPICS_SPEC, REPO_ROOT, readJsonFile, type GuidesJson } from './helpers';

const SKILL_DIR = join(REPO_ROOT, ...ARTIFACTS.skillMd.split('/').slice(0, -1));
const SKILL_MD = join(REPO_ROOT, ...ARTIFACTS.skillMd.split('/'));

interface Frontmatter {
  readonly raw: string;
  readonly yaml: string;
  readonly body: string;
}

/** Minimal independent frontmatter split (first line `---`, later line `---`). */
function splitFrontmatter(text: string): Frontmatter {
  expect(text.startsWith('---\n')).toBe(true);
  const end = text.indexOf('\n---\n', 4);
  expect(end, 'closing frontmatter delimiter').toBeGreaterThan(0);
  return {
    raw: text.slice(0, end + 5),
    yaml: text.slice(4, end + 1),
    body: text.slice(end + 5),
  };
}

describe('DSH SKILL.md: frontmatter (format per DSH 0.3.0-rc.4)', () => {
  const text = readFileSync(SKILL_MD, 'utf8');
  const split = splitFrontmatter(text);
  const data = parseYaml(split.yaml, { file: 'skill/generated/dsh/presentation-studio/SKILL.md' }).data as Record<string, unknown>;

  it('is valid YAML with exactly name, description and whenToUse', () => {
    expect(typeof data).toBe('object');
    expect(Array.isArray(data)).toBe(false);
    expect(Object.keys(data)).toEqual(['name', 'description', 'whenToUse']);
  });

  it('has a kebab-case name "presentation-studio"', () => {
    expect(data['name']).toBe('presentation-studio');
    expect(data['name']).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    expect(text).toContain('\nname: presentation-studio\n');
  });

  it('has a one-line description <= 500 chars (kept <= 300) — quoting keeps the colon intact', () => {
    const description = data['description'];
    expect(typeof description).toBe('string');
    if (typeof description !== 'string') return;
    expect(description.trim().length).toBeGreaterThan(20);
    expect(description).not.toMatch(/[\r\n]/);
    expect(description.length).toBeLessThanOrEqual(500);
    expect(description.length).toBeLessThanOrEqual(300);
    // The raw YAML must quote the value (it contains ": "), otherwise YAML would misparse it.
    expect(split.yaml).toMatch(/^description: "/m);
    expect(description).toContain(': plan, ingest sources, create and patch slides, lint, export.');
    expect(description).toContain('Presentation Studio');
  });

  it('has a non-empty single-line whenToUse string', () => {
    const whenToUse = data['whenToUse'];
    expect(typeof whenToUse).toBe('string');
    if (typeof whenToUse !== 'string') return;
    expect(whenToUse.trim().length).toBeGreaterThan(20);
    expect(whenToUse).not.toMatch(/[\r\n]/);
    expect(whenToUse).toContain('Presentation Studio deck');
  });
});

describe('DSH SKILL.md: body and guide files', () => {
  const text = readFileSync(SKILL_MD, 'utf8');
  const body = splitFrontmatter(text).body.trim();
  const core = readFileSync(join(REPO_ROOT, ...ARTIFACTS.coreMd.split('/')), 'utf8').replace(/\r\n?/g, '\n').trim();

  it('body contains the whole core text and adds only the short ## Guides routing section', () => {
    expect(body.startsWith(core)).toBe(true);
    expect(body).toContain('\n\n## Guides\n\n');
    expect(body.length).toBeGreaterThan(core.length);
    expect(body.length - core.length).toBeLessThan(500);
    expect(PROMPT_TEXT).toBe(core);
    expect(core.charCodeAt(0)).not.toBe(0xfeff);
    expect(core.includes('\r')).toBe(false);
    expect(core).not.toContain('{{');
    expect(core).not.toContain('}}');
  });

  it('lists all nine guide files relative to the skill directory, in SPEC order', () => {
    const guidesSection = body.slice(body.indexOf('## Guides'));
    const listed = [...guidesSection.matchAll(/^- `guides\/([a-z-]+)\.md`$/gm)].map((match) => match[1]);
    expect(listed).toEqual([...GUIDE_TOPICS_SPEC]);
    expect(guidesSection).toContain("this skill's base directory");
  });

  it('ships exactly 9 guide copies equal to GUIDES[topic] + "\\n"', () => {
    const dir = join(SKILL_DIR, 'guides');
    const names = readdirSync(dir).filter((name) => name.endsWith('.md')).sort();
    expect(names).toEqual([...GUIDE_TOPICS_SPEC].map((topic) => `${topic}.md`).sort());
    for (const topic of GUIDE_TOPICS_SPEC) {
      const copy = readFileSync(join(dir, `${topic}.md`), 'utf8');
      expect(copy, topic).toBe(`${GUIDES[topic]}\n`);
      expect(copy.includes('\r'), topic).toBe(false);
      expect(copy.startsWith('\n'), topic).toBe(false);
    }
  });

  it('is UTF-8 without BOM or CR, ends with one newline, and matches guides.json/prompt.md', () => {
    expect(text.charCodeAt(0)).not.toBe(0xfeff);
    expect(text.includes('\r')).toBe(false);
    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    const guidesDoc = readJsonFile<GuidesJson>(join(REPO_ROOT, ...ARTIFACTS.guidesJson.split('/')));
    expect(guidesDoc.prompt).toBe(PROMPT_TEXT);
    expect(Object.keys(guidesDoc.guides)).toEqual([...GUIDE_TOPICS_SPEC]);
    for (const topic of GUIDE_TOPICS_SPEC) {
      expect(guidesDoc.guides[topic], topic).toBe(GUIDES[topic]);
    }
  });
});
