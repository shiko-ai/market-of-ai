// Keep the finite regex and data-only schema subsets in sync with Market scripts/assessment-rules.mjs.
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const only = (node: Record<string, unknown>, keys: string[]) => Object.keys(node).every(key => keys.includes(key));

export function assessmentPattern(pattern: string) {
  if (pattern.length < 3 || pattern.length > 192 || !pattern.startsWith('^') || !pattern.endsWith('$')) return;
  const source = pattern.slice(1, -1);
  const token = /(?:\[(?:[a-zA-Z0-9 _-])+\]|\\[d.\-+?*()[\]{}^$\\]|[\p{L}\p{N} _:/,=#-])(?:[?+*]|\{(?:[1-9]\d?|100)\})?/uy;
  let variable = 0;
  while (token.lastIndex < source.length) {
    const match = token.exec(source);
    if (!match) return;
    const atom = match[0];
    if ('?+*'.includes(atom.at(-1)!) && !(atom.length === 2 && atom.startsWith('\\')) && ++variable > 1) return;
  }
  try { return new RegExp(pattern, 'u'); } catch { return; }
}

type Schema =
  | { type: 'object'; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean }
  | { type: 'array'; items: Schema }
  | { type: 'string'; enum?: string[] }
  | { type: 'integer' | 'number' | 'boolean' | 'null' };

export function validAssessmentSchema(root: unknown): root is Schema {
  let total = 0;
  function visit(node: unknown, depth: number): boolean {
    if (++total > 128 || depth > 8 || !record(node)) return false;
    if (node.type === 'object') {
      const props = node.properties === undefined ? {} : node.properties;
      const required = node.required === undefined ? [] : node.required;
      return only(node, ['type', 'properties', 'required', 'additionalProperties']) &&
        record(props) && Object.keys(props).length <= 64 && Object.entries(props).every(([name, child]) =>
          /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(name) && visit(child, depth + 1)) &&
        Array.isArray(required) && new Set(required).size === required.length &&
        required.every(key => typeof key === 'string' && Object.hasOwn(props, key)) &&
        (node.additionalProperties === undefined || typeof node.additionalProperties === 'boolean');
    }
    if (node.type === 'array') return only(node, ['type', 'items']) && visit(node.items, depth + 1);
    if (node.type === 'string' && node.enum !== undefined) {
      return only(node, ['type', 'enum']) && Array.isArray(node.enum) && node.enum.length > 0 &&
        node.enum.length <= 64 && new Set(node.enum).size === node.enum.length &&
        node.enum.every(value => typeof value === 'string' && value.length <= 256);
    }
    return ['string', 'integer', 'number', 'boolean', 'null'].includes(String(node.type)) && only(node, ['type']);
  }
  return visit(root, 1);
}

function matches(value: unknown, schema: Schema): boolean {
  switch (schema.type) {
    case 'object': {
      const children = schema.properties ?? {};
      return record(value) && (schema.required ?? []).every(key => Object.hasOwn(value, key)) &&
        Object.entries(value).every(([key, child]) => Object.hasOwn(children, key)
          ? matches(child, children[key]) : schema.additionalProperties !== false);
    }
    case 'array': return Array.isArray(value) && value.every(item => matches(item, schema.items));
    case 'string': return typeof value === 'string' && (!schema.enum || schema.enum.includes(value));
    case 'integer': return Number.isInteger(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    case 'null': return value === null;
  }
}

export function assessmentJsonMatches(text: string, schema: unknown) {
  if (!validAssessmentSchema(schema)) return false;
  try { return matches(JSON.parse(text), schema); } catch { return false; }
}
