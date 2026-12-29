/**
 * Minimal JSON Schema (draft-07 subset) validator for the `SLIDE_PATCH_OPS_SCHEMA`
 * tests: type, required, additionalProperties:false, properties, enum, const,
 * pattern, minLength, minimum, oneOf, allOf, not, items, `$ref` (#/definitions/…).
 */

type Schema = Record<string, unknown>;
type JsonObject = Record<string, unknown>;

function resolve(root: Schema, schema: Schema): Schema {
  const ref = schema.$ref;
  if (typeof ref !== 'string') return schema;
  let node: unknown = root;
  for (const part of ref.replace(/^#\//, '').split('/')) {
    node = (node as JsonObject)[part];
  }
  return node as Schema;
}

function checkType(value: unknown, type: string | string[]): boolean {
  const types = Array.isArray(type) ? type : [type];
  return types.some((t) => {
    switch (t) {
      case 'object':
        return typeof value === 'object' && value !== null && !Array.isArray(value);
      case 'array':
        return Array.isArray(value);
      case 'string':
        return typeof value === 'string';
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value);
      case 'number':
        return typeof value === 'number';
      case 'boolean':
        return typeof value === 'boolean';
      case 'null':
        return value === null;
      default:
        return false;
    }
  });
}

export function validateSchema(root: Schema, schema: Schema, value: unknown): string[] {
  const errors: string[] = [];
  const s = resolve(root, schema);

  if (typeof s.type === 'string' && !checkType(value, s.type)) {
    errors.push(`тип: ожидался ${s.type}, получен ${typeof value}`);
    return errors;
  }
  // `type` may be an array (`['string', 'number', 'boolean']` for setFrontMatter.value).
  if (Array.isArray(s.type) && !checkType(value, s.type as string[])) {
    errors.push(`тип: ожидался ${(s.type as string[]).join(' | ')}, получен ${Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value}`);
    return errors;
  }
  if (s.const !== undefined && JSON.stringify(value) !== JSON.stringify(s.const)) {
    errors.push(`const: ожидалось ${JSON.stringify(s.const)}`);
  }
  if (Array.isArray(s.enum) && !s.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) {
    errors.push(`enum: недопустимое значение ${JSON.stringify(value)}`);
  }
  if (typeof s.pattern === 'string' && typeof value === 'string' && !new RegExp(s.pattern).test(value)) {
    errors.push(`pattern: ${JSON.stringify(value)} не совпадает с ${s.pattern}`);
  }
  if (typeof s.minLength === 'number' && typeof value === 'string' && value.length < s.minLength) {
    errors.push('minLength');
  }
  if (typeof s.minimum === 'number' && typeof value === 'number' && value < s.minimum) {
    errors.push(`minimum: ${value} < ${s.minimum}`);
  }
  if (Array.isArray(s.required)) {
    const obj = (value ?? {}) as JsonObject;
    for (const key of s.required as string[]) {
      if (!(key in obj)) errors.push(`required: нет «${key}»`);
    }
  }
  if (typeof s.properties === 'object' && s.properties !== null) {
    const properties = s.properties as JsonObject;
    const obj = (value ?? {}) as JsonObject;
    if (s.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in properties)) errors.push(`additionalProperties: лишнее «${key}»`);
      }
    }
    for (const [key, sub] of Object.entries(properties)) {
      if (key in obj) errors.push(...validateSchema(root, sub as Schema, obj[key]));
    }
  }
  if (Array.isArray(s.items) === false && s.items !== undefined && Array.isArray(value)) {
    value.forEach((item, i) => errors.push(...validateSchema(root, s.items as Schema, item).map((e) => `[${i}] ${e}`)));
  }
  if (Array.isArray(s.oneOf)) {
    const passed = (s.oneOf as Schema[]).filter((sub) => validateSchema(root, sub, value).length === 0);
    if (passed.length !== 1) errors.push(`oneOf: подошло ${passed.length} из ${s.oneOf.length}`);
  }
  if (Array.isArray(s.allOf)) {
    for (const sub of s.allOf as Schema[]) errors.push(...validateSchema(root, sub, value));
  }
  if (s.not !== undefined && validateSchema(root, s.not as Schema, value).length === 0) {
    errors.push('not: значение совпало с запрещённой схемой');
  }
  return errors;
}

export function validAgainstSchema(root: Schema, value: unknown): boolean {
  return validateSchema(root, root, value).length === 0;
}
