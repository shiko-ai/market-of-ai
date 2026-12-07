const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value, names) => record(value) && Object.keys(value).every(key => names.includes(key));
const propertyName = key => /^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(key);
const schemaTypes = new Set(["object", "array", "string", "integer", "number", "boolean", "null"]);

// A small portable subset. No flags, lookarounds, backreferences or nested quantifiers.
// At most one variable-width atom keeps matching linear in the size of the input.
export function validAssessmentPattern(pattern) {
  if (typeof pattern !== "string" || pattern.length < 3 || pattern.length > 192 ||
      !pattern.startsWith("^") || !pattern.endsWith("$")) return false;
  const source = pattern.slice(1, -1);
  const token = /(?:\[(?:[a-zA-Z0-9 _-])+\]|\\[d.\-+?*()[\]{}^$\\]|[\p{L}\p{N} _:/,=#-])(?:[?+*]|\{(?:[1-9]\d?|100)\})?/uy;
  let position = 0, variable = 0;
  while (position < source.length) {
    token.lastIndex = position;
    const match = token.exec(source);
    if (!match) return false;
    const atom = match[0];
    // Escaped punctuation is an atom; an additional quantifier can follow it.
    const last = atom.at(-1);
    if ("?+*".includes(last) && !(atom.length === 2 && atom.startsWith("\\"))) variable++;
    if (variable > 1) return false;
    position = token.lastIndex;
  }
  try { new RegExp(pattern, "u"); return true; } catch { return false; }
}

// A data-only JSON Schema subset shared by the bundled checks. No external references.
export function validAssessmentSchema(root) {
  let total = 0;
  function visit(node, depth) {
    if (++total > 128 || depth > 8 || !record(node) || !schemaTypes.has(node.type)) return false;
    if (node.type === "object") {
      if (!only(node, ["type", "properties", "required", "additionalProperties"])) return false;
      const props = node.properties === undefined ? {} : node.properties;
      if (!record(props) || Object.keys(props).length > 64 ||
          !Object.entries(props).every(([name, child]) => propertyName(name) && visit(child, depth + 1))) return false;
      const required = node.required === undefined ? [] : node.required;
      return Array.isArray(required) && new Set(required).size === required.length &&
        required.every(key => typeof key === "string" && Object.hasOwn(props, key)) &&
        (node.additionalProperties === undefined || typeof node.additionalProperties === "boolean");
    }
    if (node.type === "array") return only(node, ["type", "items"]) && visit(node.items, depth + 1);
    if (node.type === "string" && node.enum !== undefined) {
      return only(node, ["type", "enum"]) && Array.isArray(node.enum) && node.enum.length > 0 &&
        node.enum.length <= 64 && new Set(node.enum).size === node.enum.length &&
        node.enum.every(v => typeof v === "string" && v.length <= 256);
    }
    return only(node, ["type"]);
  }
  return visit(root, 1);
}

export function validAssessmentRule(rule) {
  if (!record(rule)) return false;
  const base = ["id", "kind", "file", "core_for"];
  switch (rule.kind) {
    case "nonempty_file": return only(rule, base);
    case "contains_literal":
    case "not_contains_literal":
      return only(rule, [...base, "literal"]) && typeof rule.literal === "string" && rule.literal.length > 0;
    case "regex_match":
      return only(rule, [...base, "pattern"]) && validAssessmentPattern(rule.pattern);
    case "json_schema":
      return only(rule, [...base, "schema"]) && validAssessmentSchema(rule.schema);
    default: return false;
  }
}

function matchesSchema(value, schema) {
  switch (schema.type) {
    case "object": {
      if (!record(value)) return false;
      const properties = schema.properties ?? {};
      if (!(schema.required ?? []).every(name => Object.hasOwn(value, name))) return false;
      return Object.entries(value).every(([name, child]) => Object.hasOwn(properties, name)
        ? matchesSchema(child, properties[name]) : schema.additionalProperties !== false);
    }
    case "array": return Array.isArray(value) && value.every(item => matchesSchema(item, schema.items));
    case "string": return typeof value === "string" && (!schema.enum || schema.enum.includes(value));
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return Number.isSafeInteger(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
  }
  return false;
}

// Reference implementation for cross-client fixtures. Only a check run on sealed server bytes
// can establish server verification. Missing evidence is distinct from a failed check.
export function evaluateAssessmentRule(rule, bytes) {
  if (!validAssessmentRule(rule)) throw Error("无效的声明式检查");
  if (bytes === undefined || bytes === null) return "missing";
  let content;
  try {
    content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { return "failed"; }
  if (!content.trim()) return "failed";
  let passed;
  switch (rule.kind) {
    case "nonempty_file": passed = true; break;
    case "contains_literal": passed = content.includes(rule.literal); break;
    case "not_contains_literal": passed = !content.includes(rule.literal); break;
    case "regex_match": passed = new RegExp(rule.pattern, "u").exec(content)?.[0] === content; break;
    case "json_schema":
      try { passed = matchesSchema(JSON.parse(content), rule.schema); }
      catch { passed = false; }
      break;
  }
  return passed ? "passed" : "failed";
}
