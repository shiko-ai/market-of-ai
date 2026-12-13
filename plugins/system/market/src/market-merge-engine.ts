import { isDeepStrictEqual as equal } from 'node:util';
import type { Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MergeChoice, MergeFieldItem, MergeStatus } from '@shiko-ai/system-shared';

const defaultKeys = { members: 'id', tools: 'kind+id', sharedTools: 'kind+id', lanes: 'id' };
type Values = [base: unknown, local: unknown, remote: unknown];
type Materialize = (choices: Readonly<Record<string, MergeChoice>>) => unknown;

interface ThreeWayMergeInput {
  base: Document | null;
  local: Document | null;
  remote: Document;
  excludedFields: readonly string[];
  arrayKeyRules?: Readonly<Record<string, string>>;
  driftWatchFields?: readonly string[];
}

const record = (value: unknown): value is Document => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value: Document, key: string) => Object.hasOwn(value, key) ? value[key] : undefined;
const escapeKey = (key: string) => key.replace(/[.\[\]\\]/g, '\\$&');

export function omitMarketFields(document: Document | null, excludedFields: readonly string[]): Document {
  const clean = structuredClone(document ?? {});
  function remove(value: unknown, [key, ...tail]: string[]) {
    if (!key || !record(value)) return;
    if (!tail.length) delete value[key];
    else if (key.endsWith('[]')) {
      const rows = own(value, key.slice(0, -2));
      if (Array.isArray(rows)) for (const row of rows) remove(row, tail);
    } else remove(own(value, key), tail);
  }
  for (const path of excludedFields) remove(clean, path.split('.'));
  return clean;
}

function index(value: unknown, fields: string[]): Map<string, Document> | undefined {
  if (value === undefined) return new Map();
  if (!Array.isArray(value)) return;
  const rows = new Map<string, Document>();
  for (const row of value) {
    if (!record(row)) return;
    const values = fields.map(key => own(row, key));
    if (values.some(value => typeof value !== 'string' || !value)) return;
    const key = values.join(':');
    if (rows.has(key)) return;
    rows.set(key, row);
  }
  return rows;
}

export function threeWayMerge(input: ThreeWayMergeInput): {
  status: MergeStatus;
  fields: MergeFieldItem[];
  apply(choices: Readonly<Record<string, MergeChoice>>): Document;
} {
  const rules: Readonly<Record<string, string>> = { ...defaultKeys, ...input.arrayKeyRules };
  const fields: MergeFieldItem[] = [];

  function object(values: [Document, Document, Document], path: string): Materialize {
    const keys = new Set(values.flatMap(value => Object.keys(value)));
    const entries = [...keys].map(key => [key, merge(values.map(value => own(value, key)) as Values,
      path ? `${path}.${escapeKey(key)}` : escapeKey(key), key)] as const);
    return choices => Object.fromEntries(entries.flatMap(([key, read]) => {
      const value = read(choices);
      return value === undefined ? [] : [[key, value]];
    }));
  }

  function merge(values: Values, path: string, key: string): Materialize {
    const [base, local, upstream] = values;
    if (equal(local, upstream)) return () => local;
    const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
    const hasEntries = Array.isArray(local) && local.length > 0 || Array.isArray(upstream) && upstream.length > 0;
    if (rule && hasEntries) {
      const [old, ours, theirs] = values.map(value => index(value, rule.split('+')));
      if (old && ours && theirs) {
        // Follow upstream membership order unless it kept the same order as the base.
        const order = equal([...old.keys()], [...theirs.keys()]) ? [ours, theirs] : [theirs, ours];
        const keys = new Set(order.flatMap(rows => [...rows.keys()]));
        const items = [...keys].map(id => merge([old.get(id), ours.get(id), theirs.get(id)], `${path}[${escapeKey(id)}]`, ''));
        return choices => {
          const result = items.map(read => read(choices)).filter(value => value !== undefined);
          return result.length || (local !== undefined && upstream !== undefined) ? result : undefined;
        };
      }
    }
    if (key !== 'orgChart' && (base === undefined || record(base)) && record(local) && record(upstream)) {
      return object([base ?? {}, local, upstream], path);
    }

    const kind = equal(base, local) ? 'upstream' : !equal(base, upstream) ? 'conflict'
      : base !== undefined && input.driftWatchFields?.includes(path) ? 'historical-drift' : 'local';
    const defaultChoice = kind === 'conflict' ? null : kind === 'upstream' ? 'use-upstream' : 'keep-local';
    fields.push({ id: path, path, kind, base, local, upstream, defaultChoice });
    return choices => {
      const choice = (Object.hasOwn(choices, path) ? choices[path] : undefined) ?? defaultChoice;
      if (!choice) throw new Error(`Missing merge choice for ${path}`);
      return choice === 'use-upstream' ? upstream : local;
    };
  }

  const read = object([
    omitMarketFields(input.base, input.excludedFields), omitMarketFields(input.local, input.excludedFields),
    omitMarketFields(input.remote, input.excludedFields),
  ], '');
  const status = input.base === null && input.local === null ? 'install' : fields.some(field => field.kind === 'conflict') ? 'conflicts'
    : fields.some(field => field.kind !== 'upstream') ? 'three-way' : fields.length ? 'fast-forward' : 'up-to-date';
  return { status, fields, apply: choices => structuredClone(read(choices)) as Document };
}
