/**
 * Compact JSON Schema (draft-07) for the `ops` array of `slide_patch`
 * (SPEC §12) — consumed by the DSH tool of stage 2.
 *
 * @module patch/schema
 */

const FRONT_MATTER_KEYS = ['id', 'layout', 'title', 'transition', 'notes'] as const;

export const SLIDE_PATCH_OPS_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  title: 'slide_patch ops',
  type: 'array',
  items: { $ref: '#/definitions/op' },
  definitions: {
    elementId: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,63}$' },
    nonNegativeInt: { type: 'integer', minimum: 0 },
    op: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'key'],
          properties: {
            op: { const: 'setFrontMatter' },
            key: { enum: [...FRONT_MATTER_KEYS] },
            value: { type: ['string', 'number', 'boolean'], description: 'без value — удалить ключ' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'elementId', 'html'],
          properties: {
            op: { const: 'replaceElement' },
            elementId: { $ref: '#/definitions/elementId' },
            html: { type: 'string', minLength: 1 },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'start', 'end', 'text'],
          properties: {
            op: { const: 'replaceRange' },
            start: { type: 'integer', minimum: 0 },
            end: { type: 'integer', minimum: 0 },
            text: { type: 'string' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'elementId', 'slot'],
          properties: {
            op: { const: 'setSlot' },
            elementId: { $ref: '#/definitions/elementId' },
            slot: { type: 'string', minLength: 1 },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'slot', 'html'],
          properties: {
            op: { const: 'insertElement' },
            slot: { type: 'string', minLength: 1 },
            html: { type: 'string', minLength: 1 },
            afterId: { $ref: '#/definitions/elementId' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'elementId'],
          properties: {
            op: { const: 'removeElement' },
            elementId: { $ref: '#/definitions/elementId' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'elementId', 'locked'],
          properties: {
            op: { const: 'setLocked' },
            elementId: { $ref: '#/definitions/elementId' },
            locked: { type: 'boolean' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'elementId'],
          properties: {
            op: { const: 'moveElement' },
            elementId: { $ref: '#/definitions/elementId' },
            slot: { type: 'string', minLength: 1 },
            beforeId: { $ref: '#/definitions/elementId' },
            afterId: { $ref: '#/definitions/elementId' },
          },
          allOf: [{ not: { required: ['beforeId', 'afterId'] } }],
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['op', 'elementId', 'box'],
          properties: {
            op: { const: 'setBox' },
            elementId: { $ref: '#/definitions/elementId' },
            box: {
              type: 'object',
              additionalProperties: false,
              required: ['left', 'top', 'width', 'height'],
              properties: {
                left: { $ref: '#/definitions/nonNegativeInt' },
                top: { $ref: '#/definitions/nonNegativeInt' },
                width: { $ref: '#/definitions/nonNegativeInt' },
                height: { $ref: '#/definitions/nonNegativeInt' },
              },
            },
          },
        },
      ],
    },
  },
} as const;
