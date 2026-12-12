import { isDeepStrictEqual } from 'node:util';
import { isIP } from 'node:net';
import type { Document } from '@vortex-of-ai/ai-scroll-spec';
import { fingerprint } from '@shiko-ai/system-shared';
import { fields, workspaceMarker } from '@shiko-ai/system-shared';
import type { McpFieldChange, McpValue } from '@shiko-ai/system-shared';

const bindings = new Set(['headers', 'env']);
const nativeIdentity = ['id', 'targetId'];
const publicFields = new Set(['type', 'command', 'args', 'cwd', 'url', 'headers', 'env', 'name', 'description', 'tags']);

export function normalizeMcpForMarket(base: Document, local: Document, slug: string, localId: string, workspace?: string): Document {
  const normalized = structuredClone(local);
  for (const key of nativeIdentity) {
    if (Object.hasOwn(base, key)) normalized[key] = base[key];
    else delete normalized[key];
  }
  if (workspace) {
    const restore = (expected: unknown, actual: unknown) => typeof expected === 'string' && expected.includes(workspaceMarker) &&
      actual === expected.replaceAll(workspaceMarker, workspace) ? expected : actual;
    if (Array.isArray(normalized.args) && Array.isArray(base.args)) {
      const args: unknown[] = base.args;
      normalized.args = normalized.args.map((arg, index) => restore(args[index], arg));
    }
    if (Object.hasOwn(normalized, 'cwd')) normalized.cwd = restore(base.cwd, normalized.cwd);
  }
  for (const field of bindings) {
    if (!Object.hasOwn(normalized, field)) continue;
    normalized[field] = Object.fromEntries(Object.entries(fields(normalized[field])).map(([key, value]) => {
      const ref = value && typeof value === 'object' && Object.keys(value).length === 1 && '$secret' in value ? value.$secret : undefined;
      return [key, ref === 'mcp/' + localId + '/' + key ? { $secret: 'mcp/' + slug + '/' + key } : value];
    }));
  }
  return normalized;
}

export function mcpFieldPaths(...docs: Document[]): string[][] {
  const keys = new Set(docs.flatMap(doc => Object.keys(doc)).filter(key => !nativeIdentity.includes(key)));
  return [...keys].sort().flatMap(key => {
    if (!bindings.has(key)) return [[key]];
    const names = new Set(docs.flatMap(doc => Object.keys(fields(doc[key]))));
    return [...names].sort().map(name => [key, name]);
  });
}

export function fieldValue(doc: Document, [key, child]: string[]): McpValue {
  const owner = child === undefined ? doc : fields(doc[key]), name = child ?? key;
  const value = Object.hasOwn(owner, name) ? owner[name] : undefined;
  return (value ?? null) as McpValue;
}

export function setMcpField(doc: Document, [key, child]: string[], value: McpValue) {
  if (child === undefined) {
    if (value === null) delete doc[key];
    else Object.defineProperty(doc, key, { value, enumerable: true, writable: true, configurable: true });
    return;
  }
  const pairs = new Map(Object.entries(fields(doc[key])));
  if (value === null) pairs.delete(child);
  else pairs.set(child, value);
  doc[key] = Object.fromEntries(pairs);
}

export function mcpDifferences(base: Document, local: Document): McpFieldChange[] {
  return mcpFieldPaths(base, local).flatMap(path => {
    const before = fieldValue(base, path), after = fieldValue(local, path);
    return isDeepStrictEqual(before, after) ? [] : [{ path, before, after }];
  });
}

export const mcpFieldId = (path: string[]) => fingerprint(path);
const sensitiveKey = /authorization|cookie|(?:^|[_-])(?:api[_-]?key|token|password|secret)$/i;
const sensitiveText = /(?:\b(?:sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:Bearer|Basic)\s+[a-z0-9][a-z0-9._/=+-]{7,}|\b(?:password|token|secret|api[_-]?key)=([^<\s]+)|\b[a-z]:[\\/]|(?:^|[=\s])\/(?!\/)[^/\s]+)/i;

function publicMcpUrl(value: string) {
  if (value.length > 4096 || /[\s\\#]/.test(value) || !value.startsWith('https://') || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password || url.port === '0') return false;
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  const family = isIP(host);
  const [first, second, third] = host.split('.').map(Number);
  const private4 = [0, 10, 127].includes(first) || first >= 224 || (first === 100 && second >= 64 && second <= 127) ||
    (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && (second === 168 || second === 0 && [0, 2].includes(third))) ||
    (first === 198 && ([18, 19].includes(second) || second === 51 && third === 100)) ||
    (first === 203 && second === 0 && third === 113);
  const allowed = family === 4 ? !private4 : family === 6 ? /^[23][0-9a-f]{3}:/.test(host) && !/^(?:2001:db8|2002):/.test(host)
    : host.includes('.') && host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) &&
      !/\.(?:localhost|local|localdomain|internal|lan|home(?:\.arpa)?|onion)$/.test(host);
  return allowed && ![...url.searchParams].some(([key, parameter]) =>
    /(?:^key$|token|secret|password|authorization|api[_-]?key|signature|credential)/i.test(key) || sensitiveText.test(parameter));
}

export function publicMcpValue(path: string[], value: McpValue, slug: string): boolean {
  if (value === null) return true;
  const [field, child] = path;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return bindings.has(field) && !!child && Object.keys(value).length === 1 && value.$secret === 'mcp/' + slug + '/' + child;
  }
  if (child && sensitiveKey.test(child)) return false;
  if (Array.isArray(value)) return value.every(entry => typeof entry === 'string' && publicMcpValue(path, entry, slug));
  if (typeof value === 'string') {
    if (sensitiveText.test(value)) return false;
    if (field === 'url') return publicMcpUrl(value);
  }
  return true;
}

export function exportableMcpChange(change: McpFieldChange, slug: string) {
  return publicFields.has(change.path[0]) && publicMcpValue(change.path, change.before, slug) && publicMcpValue(change.path, change.after, slug);
}
