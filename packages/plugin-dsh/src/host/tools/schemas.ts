/**
 * JSON Schemas and descriptions of the 18 Presentation Studio agent tools
 * (SPEC §12, T2.2). Schemas are hints for the model — the host still validates
 * every argument at runtime (`validate.ts`): enums of `layout`, `topic` and
 * `theme` are deliberately not enforced there so unknown values reach the core
 * (`E200`), `readGuide` (`E404`) and `DeckService.themeSet` (`E405`).
 *
 * `slide_patch.ops` is built from `SLIDE_PATCH_OPS_SCHEMA` of `@prs/core`: local
 * `$ref`s are inlined and `$schema`/`definitions` are dropped; the nine ops of
 * SPEC §12 are kept intact.
 *
 * @module host/tools/schemas
 */

import { LAYOUT_IDS, SLIDE_PATCH_OPS_SCHEMA } from '@prs/core';

import { GUIDE_TOPICS } from './guides.js';

/** The 18 tool names in the order of the SPEC §12 table (T2.2 §2). */
export const TOOL_NAMES = [
  'deck_list',
  'deck_create',
  'deck_manifest',
  'slide_read',
  'slide_create',
  'slide_patch',
  'slide_delete',
  'deck_reorder',
  'lint_run',
  'slide_render',
  'export_run',
  'guide_read',
  'ingest_prepare',
  'ingest_read',
  'outline_write',
  'theme_set',
  'highlight_set',
  'selection_get',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

/** A plain JSON object (tool parameters are arbitrary JSON Schema). */
export type JsonObject = Record<string, unknown>;

const DECK_ID_DESCRIPTION = 'Deck id from deck_list (directory name, e.g. "binary-search").';
const SLIDE_ID_DESCRIPTION = 'Slide id from deck_manifest or slide_read.';

/** `deckId`: slug hint only — runtime validation checks the type, the service maps bad ids to `E407`. */
function deckIdParam(): JsonObject {
  return {
    type: 'string',
    pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
    maxLength: 64,
    description: DECK_ID_DESCRIPTION,
  };
}

/** `slideId`: no extra pattern — an unknown id is `E402` from the service. */
function slideIdParam(): JsonObject {
  return { type: 'string', description: SLIDE_ID_DESCRIPTION };
}

/** Parameters of a tool without arguments (`deck_list`, `selection_get`). */
function emptyParams(): JsonObject {
  return { type: 'object', properties: {}, required: [], additionalProperties: false };
}

/* -------------------------------------------------------------------------- */
/* slide_patch.ops: inline the definitions of SLIDE_PATCH_OPS_SCHEMA          */
/* -------------------------------------------------------------------------- */

/**
 * Recursively replaces local `$ref: '#/definitions/<name>'` with the referenced
 * definition and drops `$schema`/`definitions` (draft-07 housekeeping that DSH
 * does not need). The core schema object itself is never mutated.
 */
function inlineSchemaRefs(node: unknown, definitions: Readonly<Record<string, unknown>>, seen: readonly string[] = []): unknown {
  if (Array.isArray(node)) return node.map((item) => inlineSchemaRefs(item, definitions, seen));
  if (node === null || typeof node !== 'object') return node;
  const source = node as Record<string, unknown>;
  const ref = source['$ref'];
  if (typeof ref === 'string') {
    const match = /^#\/definitions\/([^/]+)$/.exec(ref);
    if (match === null) throw new Error(`SLIDE_PATCH_OPS_SCHEMA: неподдерживаемая ссылка «${ref}»`);
    const name = match[1] ?? '';
    if (seen.includes(name)) throw new Error(`SLIDE_PATCH_OPS_SCHEMA: циклическая ссылка «${ref}»`);
    const definition = definitions[name];
    if (definition === undefined) throw new Error(`SLIDE_PATCH_OPS_SCHEMA: нет определения для «${ref}»`);
    return inlineSchemaRefs(definition, definitions, [...seen, name]);
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === '$schema' || key === 'definitions') continue;
    out[key] = inlineSchemaRefs(value, definitions, seen);
  }
  return out;
}

/**
 * The `ops` parameter schema of `slide_patch`: the core array schema (draft-07,
 * nine `oneOf` ops) with `$ref`s inlined, `minItems: 1` and the T2.2 description.
 */
export function buildSlidePatchOpsSchema(): JsonObject {
  const definitions = SLIDE_PATCH_OPS_SCHEMA.definitions as unknown as Readonly<Record<string, unknown>>;
  const inlined = inlineSchemaRefs(SLIDE_PATCH_OPS_SCHEMA, definitions) as JsonObject;
  return {
    ...inlined,
    minItems: 1,
    description:
      'Atomic list of source patches; all ops apply or none (validation rollback E019). Use data-id from slide_read, never positional HTML. replaceElement/removeElement/setSlot/setLocked/moveElement accept only ids that exist (scaffold lists: b1–b3, n1–n2, step-1–step-3, s1–s3); add an item with insertElement and afterId of an existing id.',
  };
}

/* -------------------------------------------------------------------------- */
/* Tool specifications                                                         */
/* -------------------------------------------------------------------------- */

export interface ToolSpec {
  readonly name: ToolName;
  readonly description: string;
  readonly parameters: JsonObject;
}

const OPS_SCHEMA: JsonObject = buildSlidePatchOpsSchema();

/**
 * Names, descriptions and JSON Schemas of all 18 tools, in the order of the
 * SPEC §12 table. `createPresentationTools` pairs each spec with its handler.
 */
export const TOOL_SPECS: readonly ToolSpec[] = [
  {
    name: 'deck_list',
    description:
      'List the presentation decks under decksRoot with their slide counts and lint summaries. Returns {decks, decksRoot}; read-only, does not build decks.',
    parameters: emptyParams(),
  },
  {
    name: 'deck_create',
    description:
      'Create a new deck with starter title and summary slides. Returns {deckId, root} and warnings when something was skipped; a non-Latin title needs an explicit slug.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 1, description: 'Deck title in one line; a non-Latin title needs an explicit slug.' },
        slug: {
          type: 'string',
          pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
          maxLength: 64,
          description: 'Deck id and directory name (lowercase kebab-case, at most 64 chars); derived from a Latin title when omitted.',
        },
        theme: { type: 'string', enum: ['default'], description: 'Theme bundle id; v1 ships only "default".' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'deck_manifest',
    description: 'Read the deck manifest with slide metadata and the lint summary. Returns {manifest}, refreshing deck.json when needed.',
    parameters: {
      type: 'object',
      properties: { deckId: deckIdParam() },
      required: ['deckId'],
      additionalProperties: false,
    },
  },
  {
    name: 'slide_read',
    description:
      "Read a slide's metadata and addressable elements, optionally including the full source for precise edits. Returns {slide}; element ids are the stable data-id values used by slide_patch.",
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        slideId: slideIdParam(),
        withSource: {
          type: 'boolean',
          default: false,
          description: 'Also return the full HTML source (front matter and body) for precise edits. Default false.',
        },
      },
      required: ['deckId', 'slideId'],
      additionalProperties: false,
    },
  },
  {
    name: 'slide_create',
    description:
      'Create a slide from a layout scaffold with placeholder text and stable data-id attributes. Returns {slideId, file, source}; the slide is inserted after the given slide or appended, and file numbering stays dense. Use the returned slideId for later calls; the scaffold ids are the only ids that exist in the new slide until it is read or patched.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        layout: {
          type: 'string',
          enum: [...LAYOUT_IDS],
          description: 'Layout id from guide_read("layouts"); the scaffold has placeholder text and data-id values in required slots.',
        },
        after: {
          type: 'string',
          description:
            'Existing slide id to insert after (from deck_manifest or an earlier slide_create result — never a layout name); omit to append the slide at the end.',
        },
        title: {
          type: 'string',
          description:
            'Optional title for front matter and the title slot, one line; the slide id is derived from a Latin title, otherwise from the layout id.',
        },
      },
      required: ['deckId', 'layout'],
      additionalProperties: false,
    },
  },
  {
    name: 'slide_patch',
    description:
      'Patch a slide source atomically and lint the result. Returns {source, lint}; all operations apply together or not at all, and elements are addressed by data-id from slide_read, never positional HTML. Edit only ids that exist in the slide; to add an item use insertElement with an existing afterId. setSlot only moves an element to another slot and never fills or edits content — setting an element\'s current slot is a no-op; use replaceElement with real HTML to change a title/subtitle/meta/body. Keep every required slot filled: the title layout needs title, subtitle and meta — replace their content with replaceElement, never remove or duplicate them. On E019 read error.details.errors (for example L006 empty required slot or L012 forbidden attribute such as colspan).',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        slideId: slideIdParam(),
        ops: OPS_SCHEMA,
      },
      required: ['deckId', 'slideId', 'ops'],
      additionalProperties: false,
    },
  },
  {
    name: 'slide_delete',
    description:
      'Delete a slide from a deck and renumber the remaining slide files densely. Returns {ok:true}; the other slides keep their ids and contents.',
    parameters: {
      type: 'object',
      properties: { deckId: deckIdParam(), slideId: slideIdParam() },
      required: ['deckId', 'slideId'],
      additionalProperties: false,
    },
  },
  {
    name: 'deck_reorder',
    description: 'Reorder the slides of a deck without changing their content. Returns {ok:true}; order must be a permutation of all slide ids.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        order: {
          type: 'array',
          items: { type: 'string' },
          description: "All slide ids of the deck exactly once, in the new order (from deck_manifest); a missing, duplicate, unknown or extra id is rejected.",
        },
      },
      required: ['deckId', 'order'],
      additionalProperties: false,
    },
  },
  {
    name: 'lint_run',
    description: 'Lint a whole deck or selected slides. Returns {issues, summary}; fix errors before export_run.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        slideIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          uniqueItems: true,
          description: 'Optional non-empty list of unique slide ids to lint; omit to lint the whole deck.',
        },
      },
      required: ['deckId'],
      additionalProperties: false,
    },
  },
  {
    name: 'slide_render',
    description: 'Render a slide to a PNG for visual inspection. Returns {pngPath}; the height keeps the 16:9 canvas.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        slideId: slideIdParam(),
        width: {
          type: 'integer',
          minimum: 1,
          maximum: 3840,
          default: 768,
          description: 'Output PNG width in pixels; height keeps 16:9. Default 768.',
        },
      },
      required: ['deckId', 'slideId'],
      additionalProperties: false,
    },
  },
  {
    name: 'export_run',
    description:
      'Export a deck as a self-contained reveal.js HTML file and/or a PDF. Returns {paths, pages}; lint errors block export unless allowErrors is true.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        targets: {
          type: 'array',
          minItems: 1,
          uniqueItems: true,
          items: { type: 'string', enum: ['html', 'pdf'] },
          description: 'What to export; html is a self-contained reveal.js deck, pdf has one page per slide.',
        },
        allowErrors: { type: 'boolean', description: 'Export even when lint errors remain. Default from plugin config (false).' },
      },
      required: ['deckId', 'targets'],
      additionalProperties: false,
    },
  },
  {
    name: 'guide_read',
    description:
      "Read a short guide by topic; call guide_read('process') first and guide_read('layouts') before choosing layouts. Returns {topic, text, chars, truncated}.",
    parameters: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          enum: [...GUIDE_TOPICS],
          description: 'Guide topic; unknown topics return E404.',
        },
      },
      required: ['topic'],
      additionalProperties: false,
    },
  },
  {
    name: 'ingest_prepare',
    description:
      'Extract text from md/docx/pdf/url/text, split it into sections and cache it under build/ingest. Returns {ingestId, sections:[{idx,title,chars}], path, cached}; pass deckId to attach it to a deck.',
    parameters: {
      type: 'object',
      properties: {
        source: {
          type: 'object',
          additionalProperties: false,
          required: ['kind'],
          description: 'Source material descriptor; the kind decides which of path, url or text applies.',
          properties: {
            kind: {
              type: 'string',
              enum: ['md', 'docx', 'pdf', 'url', 'text'],
              description: 'Source kind: md (also .txt), docx, pdf, url, or text; exactly one matching field is required.',
            },
            path: { type: 'string', description: 'File path for md/docx/pdf: absolute, or relative to the host process cwd.' },
            url: { type: 'string', description: 'http(s) URL for kind url.' },
            text: { type: 'string', description: 'Inline source text for kind text.' },
          },
        },
        deckId: { type: 'string', description: "Optional deck id to attach the ingest to (writes into that deck's build/ingest)." },
      },
      required: ['source'],
      additionalProperties: false,
    },
  },
  {
    name: 'ingest_read',
    description:
      'Read one cached ingest section (up to 8000 chars). Returns {ingestId, sectionIdx, title, text, chars, totalChars, truncated, sectionCount}.',
    parameters: {
      type: 'object',
      properties: {
        ingestId: { type: 'string', minLength: 1, description: 'Ingest id returned by ingest_prepare.' },
        sectionIdx: { type: 'integer', minimum: 0, description: 'Zero-based section index.' },
      },
      required: ['ingestId', 'sectionIdx'],
      additionalProperties: false,
    },
  },
  {
    name: 'outline_write',
    description: 'Write the deck plan markdown (one section per slide: layout id, title, key points) into build/ingest. Returns {path}.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        markdown: {
          type: 'string',
          minLength: 1,
          description: 'Markdown deck outline: one section per slide with layout id and key points.',
        },
      },
      required: ['deckId', 'markdown'],
      additionalProperties: false,
    },
  },
  {
    name: 'theme_set',
    description: 'Set the deck theme. Returns {ok:true}; v1 supports only the "default" theme.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        theme: { type: 'string', enum: ['default'], description: 'Theme bundle id; v1 supports only "default".' },
      },
      required: ['deckId', 'theme'],
      additionalProperties: false,
    },
  },
  {
    name: 'highlight_set',
    description: 'Highlight elements on a slide in the Presentations canvas. Returns {ok:true}; an empty elementIds array clears the highlight.',
    parameters: {
      type: 'object',
      properties: {
        deckId: deckIdParam(),
        slideId: slideIdParam(),
        elementIds: {
          type: 'array',
          items: { type: 'string' },
          uniqueItems: true,
          maxItems: 256,
          description: 'Stable data-id values from slide_read; an empty array clears the highlight.',
        },
      },
      required: ['deckId', 'slideId', 'elementIds'],
      additionalProperties: false,
    },
  },
  {
    name: 'selection_get',
    description:
      'Read the last element selection the user sent from the Presentations panel. Returns {selection}; before any selection was sent it returns E408.',
    parameters: emptyParams(),
  },
];

const SPEC_BY_NAME: ReadonlyMap<ToolName, ToolSpec> = new Map(TOOL_SPECS.map((spec) => [spec.name, spec]));

/** Returns the spec of a tool; throws only on an internal inconsistency (a missing spec). */
export function getToolSpec(name: ToolName): ToolSpec {
  const spec = SPEC_BY_NAME.get(name);
  if (spec === undefined) throw new Error(`presentation-studio: нет схемы инструмента «${name}»`);
  return spec;
}
