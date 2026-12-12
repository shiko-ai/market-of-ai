/**
 * Unified market catalog, merge-base tracking, 3-way merge preview, and public
 * asset packaging migrated out of the vortex-of-ai core runtime.
 */
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import {
  invalidArgument, isValidShikoId, MARKET_RESOURCE_KINDS, notFound, OFFICIAL_MARKET_CATEGORIES, unavailable,
  type MarketBaseRecord, type MarketCatalogItem, type MarketPublishPrepareResult, type MarketResourceKind,
  type MarketUpdateStatus,
} from '@vortex-of-ai/ai-law-contracts';
import {
  assertPublicMarketAsset, cleanMarketSkillMarkdown, MARKET_CATALOG_LAYOUT, marketAssetFingerprint,
  marketBaseFile, marketPathParts, marketSkillFiles, normalizeUserTags, readLocalMarketAsset, stripPrivateMarketFields,
  threeWayMerge, validateMarketMirrorUrl,
  type Document,
} from '@vortex-of-ai/ai-scroll-spec';
import {
  ensureDir, parseWithSchema, readJsonFile, shikoEnv, shikoIdSchema, writeJsonAtomic, z,
} from '@vortex-of-ai/ai-tide-core';
import {
  marketFingerprintSchema as fingerprint, marketPathSchema, strictMarketProvenanceSchema,
} from '@vortex-of-ai/ai-tide-core/market';
import { rpcMethod } from '@vortex-of-ai/ai-tide-core/plugin';
import {
  packageDocument, type CatalogIndex, type MarketPackageType, type VerifiedMarketPackage,
  validPublicAvatarUrl,
} from '@shiko-ai/system-shared';
import type { MarketCatalog } from './market-catalog.js';

const OFFICIAL_MARKET_REPO = (process.env.SHIKO_MARKET_REPO || 'shiko-ai/market-of-ai').trim() || 'shiko-ai/market-of-ai';
const OFFICIAL_MARKET_REF = (process.env.SHIKO_MARKET_REF || 'catalog-live').trim() || 'catalog-live';
const OFFICIAL_MARKET_URL = `https://raw.githubusercontent.com/${OFFICIAL_MARKET_REPO}/${OFFICIAL_MARKET_REF}/`;
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const kindSchema = z.enum(MARKET_RESOURCE_KINDS);
const categorySchema = z.enum(OFFICIAL_MARKET_CATEGORIES);
const nonEmpty = z.string().trim().min(1);
const versionSchema = nonEmpty;
const pathSchema = nonEmpty.pipe(marketPathSchema);
const payloadSchema = z.record(z.string(), z.unknown());

const catalogEntrySchema = z.object({
  id: shikoIdSchema, path: pathSchema, name: nonEmpty, description: z.string().optional(),
  version: versionSchema, fingerprint,
  categories: z.array(categorySchema), tags: z.array(z.string()).optional(), files: z.array(pathSchema).optional(),
});
const baseKeySchema = z.object({ kind: kindSchema, localId: shikoIdSchema });
const baseRecordSchema = z.object({
  specVersion: z.literal('1'),
  provenance: strictMarketProvenanceSchema,
  basePayload: payloadSchema,
});
const updateItemsSchema = z.object({
  items: z.array(z.object({
    localId: shikoIdSchema, resourceKind: kindSchema, upstreamId: shikoIdSchema, baseFingerprint: fingerprint,
    baseVersion: versionSchema.optional(), marketId: nonEmpty.optional(),
  })),
});
const mergeInputSchema = baseKeySchema.extend({
  localPayload: payloadSchema, upstreamPayload: payloadSchema,
  options: z.object({
    arrayKeys: z.record(z.string(), nonEmpty).optional(),
    textPaths: z.array(z.string()).optional(),
  }).optional(),
});
const publishInputSchema = z.object({
  kind: kindSchema, id: shikoIdSchema,
  version: versionSchema.refine((value) => SEMVER_RE.test(value), 'Expected a semantic version.'),
  categories: z.array(categorySchema).min(1), tags: z.array(z.string()).optional(),
  name: nonEmpty.optional(), description: z.string().optional(), payload: payloadSchema, outputDir: nonEmpty.optional(),
});

type CatalogRow = { item: MarketCatalogItem; files?: string[] };

const KIND_TO_ACCEPTED: Partial<Record<MarketResourceKind, { type: MarketPackageType; entry: string }>> = {
  skill: { type: 'skill', entry: 'skill' },
  mcp: { type: 'mcp', entry: 'mcp' },
  'identity-template': { type: 'identity_template', entry: 'identity' },
  'provider-preset': { type: 'provider_preset', entry: 'preset' },
  'group-template': { type: 'group_template', entry: 'group' },
  'secretary-template': { type: 'secretary_template', entry: 'secretary' },
};

const ACCEPTED_TO_KIND = new Map<MarketPackageType, MarketResourceKind>(
  Object.entries(KIND_TO_ACCEPTED).map(([kind, meta]) => [meta!.type, kind as MarketResourceKind]),
);

function extractAcceptedPayload(kind: MarketResourceKind, pkg: VerifiedMarketPackage): Document {
  if (kind === 'skill') {
    const entry = pkg.manifest.entrypoints.skill || 'SKILL.md';
    const prefix = entry.includes('/') ? entry.slice(0, entry.lastIndexOf('/') + 1) : '';
    const files: Record<string, string> = {};
    for (const file of pkg.files) {
      if (file.mode === '120000') continue;
      if (prefix) {
        if (!file.path.startsWith(prefix)) continue;
        files[file.path.slice(prefix.length)] = file.bytes.toString('utf8');
      } else if (file.path !== 'manifest.json' && file.path !== 'readme.md') {
        files[file.path] = file.bytes.toString('utf8');
      }
    }
    return { files };
  }
  const meta = KIND_TO_ACCEPTED[kind];
  if (!meta) throw notFound('Unsupported market resource kind: ' + kind);
  return packageDocument(pkg, pkg.manifest, meta.entry);
}

function acceptedCatalogItem(
  kind: MarketResourceKind,
  row: CatalogIndex['items'][number],
  payload: Document,
): MarketCatalogItem {
  const slug = row.id.slice(row.id.lastIndexOf('/') + 1);
  const categories = row.categories.filter((c): c is (typeof OFFICIAL_MARKET_CATEGORIES)[number] =>
    (OFFICIAL_MARKET_CATEGORIES as readonly string[]).includes(c));
  const tags = Array.isArray(row.tags) && row.tags.length > 0 ? [...row.tags] : undefined;
  return {
    id: slug,
    path: row.id,
    name: row.name,
    ...(row.summary ? { description: row.summary } : {}),
    version: row.version,
    fingerprint: marketAssetFingerprint(kind, payload),
    categories,
    ...(tags ? { tags } : {}),
    marketId: 'official',
    resourceKind: kind,
  };
}

class UnifiedMarketCatalog {
  private readonly root: URL | string;

  constructor(source: string, private readonly fetcher: typeof fetch) {
    if (!/^https?:\/\//i.test(source)) {
      this.root = resolve(source);
      return;
    }
    const url = new URL(validateMarketMirrorUrl(source)!);
    url.pathname = url.pathname.replace(/\/catalog\/index\.json$/, '').replace(/\/?$/, '/');
    this.root = url;
  }

  private async text(relPath: string): Promise<string> {
    const parts = marketPathParts(relPath);
    if (typeof this.root === 'string') return readFile(join(this.root, ...parts), 'utf8');
    const url = new URL(parts.map(encodeURIComponent).join('/'), this.root);
    const response = await this.fetcher(url, { signal: AbortSignal.timeout(15_000) });
    if (response.ok) return response.text();
    if (response.status === 404) throw notFound('Missing market file: ' + relPath);
    throw unavailable('Could not load market file: ' + relPath, { status: response.status });
  }

  async read(filter?: MarketResourceKind, warnings: string[] = []): Promise<CatalogRow[]> {
    const index = parseWithSchema(payloadSchema, JSON.parse(await this.text('catalog/index.json')), 'market catalog');
    if (index.specVersion !== '1') throw invalidArgument('Unsupported market catalog version.');
    const marketId = index.marketId === undefined ? 'official' : parseWithSchema(nonEmpty, index.marketId, 'market ID');
    return (filter ? [filter] : MARKET_RESOURCE_KINDS).flatMap((resourceKind) => {
      const { slot, dir } = MARKET_CATALOG_LAYOUT[resourceKind];
      const raw = index[slot] ?? [];
      if (!Array.isArray(raw)) {
        warnings.push('Skipped market ' + slot + ': expected an array.');
        return [];
      }
      const ids = new Set<string>();
      return raw.flatMap((value: unknown, position): CatalogRow[] => {
        const parsed = catalogEntrySchema.safeParse(value);
        if (!parsed.success || !parsed.data.path.startsWith(dir + '/') || ids.has(parsed.data.id)) {
          const id = (value as { id?: unknown } | null)?.id;
          warnings.push('Skipped invalid or duplicate market entry in ' + slot + ': ' + (isValidShikoId(id) ? id : '#' + position));
          return [];
        }
        const { files, ...entry } = parsed.data;
        ids.add(entry.id);
        return [{ item: { ...entry, marketId, resourceKind }, files }];
      });
    });
  }

  async get(resourceKind: MarketResourceKind, id: string) {
    const row = (await this.read(resourceKind)).find(({ item }) => item.id === id);
    if (!row) throw notFound('Market resource not found: ' + id);
    const { item } = row;
    const raw = typeof this.root === 'string'
      ? await readLocalMarketAsset(this.root, resourceKind, item.path, id)
      : resourceKind === 'skill'
        ? {
            files: Object.fromEntries(await Promise.all(
              (row.files ?? ['SKILL.md']).map(async (file) => [file, await this.text(item.path + '/' + file)] as const),
            )),
          }
        : parseWithSchema(payloadSchema, JSON.parse(await this.text(item.path)), 'market asset');
    assertPublicMarketAsset(resourceKind, raw);
    if (marketAssetFingerprint(resourceKind, raw) !== item.fingerprint) {
      throw unavailable('Market resource fingerprint does not match the catalog: ' + id);
    }
    return { item, payload: raw };
  }
}

function sharedPayload(kind: MarketResourceKind, raw: Document, stripped = new Set<string>()): Document {
  const { files, ...other } = raw;
  const clean = kind === 'skill' && files !== undefined ? other : { ...raw };
  const privateFields = ['categories', 'category', 'tags', 'updatedAt', 'createdAt', 'proxy'];
  if (kind === 'secretary-template') privateFields.push('memory', 'channels', 'session', 'sessions');
  for (const field of privateFields) {
    if (!Object.hasOwn(clean, field)) continue;
    delete clean[field];
    stripped.add(field);
  }
  const safe = stripPrivateMarketFields(clean, stripped);
  return kind === 'skill' && files !== undefined ? { ...safe, files } : safe;
}

async function writeMarketPackage(outputDir: string, relativePath: string, kind: MarketResourceKind, raw: Document, metadata: Document) {
  if (!isAbsolute(outputDir)) throw invalidArgument('Market output directory must be absolute.');
  const output = join(outputDir, ...marketPathParts(relativePath));
  if (kind !== 'skill') {
    await writeJsonAtomic(output, raw);
    return output;
  }
  const parent = await ensureDir(dirname(output));
  const stage = await mkdtemp(join(parent, '.market-skill-'));
  try {
    for (const [file, body] of Object.entries(marketSkillFiles(raw))) {
      const dest = join(stage, ...marketPathParts(file));
      await ensureDir(dirname(dest));
      await writeFile(dest, body, { mode: 0o600, flag: 'wx' });
    }
    await writeJsonAtomic(join(stage, '.shiko-skill.json'), metadata);
    await rename(stage, output);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
  return output;
}

export const MARKET_STORE_METHODS = [
  'market.catalog.list',
  'market.catalog.get',
  'market.updates.check',
  'market.base.get',
  'market.base.save',
  'market.base.remove',
  'market.merge.preview',
  'market.publish.prepare',
] as const;

export class UnifiedMarketStore {
  private readonly acceptedCache = new Map<string, { item: MarketCatalogItem; payload: Document }>();

  constructor(
    private readonly home: string,
    private readonly core: <T = unknown>(method: string, params: Record<string, unknown>) => Promise<T>,
    private readonly fetcher: typeof fetch = fetch,
    private readonly acceptedCatalog?: Pick<MarketCatalog, 'acceptedIndex' | 'acceptedPackage'>,
  ) {}

  private async resolveMirrorUrl(): Promise<string | undefined> {
    try {
      const cfg = await this.core<{ marketMirrorUrl?: string }>('network.config.get', {});
      return cfg?.marketMirrorUrl;
    } catch {
      return undefined;
    }
  }

  private async customSource(): Promise<string | undefined> {
    return shikoEnv.marketDir || (await this.resolveMirrorUrl()) || undefined;
  }

  private async catalog(source?: string) {
    return new UnifiedMarketCatalog(source ?? (await this.customSource()) ?? OFFICIAL_MARKET_URL, this.fetcher);
  }

  private async readAcceptedEntry(kind: MarketResourceKind, slug: string, refresh = false) {
    const meta = KIND_TO_ACCEPTED[kind];
    if (!meta || !this.acceptedCatalog) return null;
    const fullId = MARKET_CATALOG_LAYOUT[kind].dir + '/' + slug;
    const resolved = await this.acceptedCatalog.acceptedPackage(fullId, refresh);
    if (!resolved) return null;
    const cacheKey = `${kind}:${fullId}:${resolved.item.version}:${resolved.item.content_sha256}`;
    const cached = this.acceptedCache.get(cacheKey);
    if (cached) return cached;
    const payload = extractAcceptedPayload(kind, resolved.pkg);
    const entry = { item: acceptedCatalogItem(kind, resolved.item, payload), payload };
    this.acceptedCache.set(cacheKey, entry);
    return entry;
  }

  private async listAccepted(filter?: MarketResourceKind, warnings: string[] = []): Promise<MarketCatalogItem[]> {
    if (!this.acceptedCatalog) return [];
    const index = await this.acceptedCatalog.acceptedIndex(false);
    const items: MarketCatalogItem[] = [];
    for (const row of index.items) {
      const kind = ACCEPTED_TO_KIND.get(row.type as MarketPackageType);
      if (!kind || (filter && kind !== filter)) continue;
      const slug = row.id.slice(row.id.lastIndexOf('/') + 1);
      try {
        const entry = await this.readAcceptedEntry(kind, slug, false);
        if (entry) items.push(entry.item);
      } catch {
        warnings.push('Skipped unreadable accepted market entry: ' + row.id);
      }
    }
    return items;
  }

  private baseFile(input: z.output<typeof baseKeySchema>) {
    return marketBaseFile(this.home, input.kind, input.localId);
  }

  private async readBase(input: z.output<typeof baseKeySchema>) {
    const saved = await readJsonFile<unknown>(this.baseFile(input));
    return saved === undefined ? undefined : parseWithSchema(baseRecordSchema, saved, 'market base');
  }

  async removeBase(input: z.output<typeof baseKeySchema>) {
    await rm(this.baseFile(input), { force: true });
    return true;
  }

  private async prepare(input: z.output<typeof publishInputSchema>): Promise<MarketPublishPrepareResult> {
    const { kind, id, version, outputDir } = input;
    const stripped = new Set<string>();
    const clean = sharedPayload(kind, input.payload, stripped);
    const name = input.name ?? (typeof clean.name === 'string' && clean.name.trim() ? clean.name.trim() : id);
    const description = input.description ?? (typeof clean.description === 'string' ? clean.description : undefined);
    const categories = [...new Set(input.categories)];
    const tags = normalizeUserTags(input.tags);
    if ((kind === 'identity-template' || kind === 'secretary-template') && typeof clean.avatar === 'string') {
      if (!validPublicAvatarUrl(clean.avatar)) {
        delete clean.avatar;
        stripped.add('avatar');
      }
    }
    const metadata = { specVersion: '1', id, name, description, version, categories, ...(tags.length && { tags }) };
    let raw: Document = { ...clean, ...metadata };
    if (kind === 'skill') {
      const files = marketSkillFiles(clean);
      if (Object.hasOwn(files, 'MEMORY.md')) {
        delete files['MEMORY.md'];
        stripped.add('MEMORY.md');
      }
      files['SKILL.md'] = cleanMarketSkillMarkdown(files['SKILL.md'], stripped);
      raw = { files };
    }
    assertPublicMarketAsset(kind, raw);
    const fingerprintValue = marketAssetFingerprint(kind, raw);
    const relativePath = MARKET_CATALOG_LAYOUT[kind].dir + '/' + id + (kind === 'skill' ? '' : '.json');
    const outputPath = outputDir ? await writeMarketPackage(outputDir, relativePath, kind, raw, metadata) : undefined;
    const catalogEntry = {
      resourceKind: kind, id, path: relativePath, name, description, version, categories,
      fingerprint: fingerprintValue, ...(tags.length && { tags }),
    };
    return {
      ...(outputPath && { outputPath }),
      relativePath,
      fingerprint: fingerprintValue,
      strippedFields: [...stripped],
      catalogEntry,
      payload: raw,
    };
  }

  rpcMethods() {
    const readAccess = {
      kind: 'plugin' as const,
      allowPrivileges: ['market', 'evaluation', 'groups', 'gateway', 'tooling', 'identity-auth'] as const,
    };
    const writeAccess = {
      kind: 'plugin' as const,
      allowPrivileges: ['market', 'groups', 'gateway', 'tooling', 'identity-auth'] as const,
    };
    return {
      'market.catalog.list': rpcMethod({
        capability: 'market', access: readAccess,
        input: z.object({ resourceKind: kindSchema.optional() }),
        handler: async ({ resourceKind }) => {
          const warnings: string[] = [];
          const custom = await this.customSource();
          const items = !custom && this.acceptedCatalog
            ? await this.listAccepted(resourceKind, warnings)
            : (await (await this.catalog(custom)).read(resourceKind, warnings)).map(({ item }) => item);
          return { items, ...(warnings.length && { warnings }) };
        },
      }),
      'market.catalog.get': rpcMethod({
        capability: 'market', access: readAccess,
        input: z.object({ resourceKind: kindSchema, id: shikoIdSchema }),
        handler: async (p) => {
          const custom = await this.customSource();
          if (!custom && this.acceptedCatalog) {
            const entry = (await this.readAcceptedEntry(p.resourceKind, p.id, false))
              ?? (await this.readAcceptedEntry(p.resourceKind, p.id, true));
            if (!entry) throw notFound('Market resource not found: ' + p.id);
            return entry;
          }
          return (await this.catalog(custom)).get(p.resourceKind, p.id);
        },
      }),
      'market.updates.check': rpcMethod({
        capability: 'market', access: readAccess,
        input: updateItemsSchema,
        handler: async ({ items }) => {
          if (!items.length) return { items: [] };
          const custom = await this.customSource();
          if (!custom && this.acceptedCatalog) {
            await this.acceptedCatalog.acceptedIndex(true);
            const results: MarketUpdateStatus[] = [];
            for (const { marketId, ...input } of items) {
              const entry = await this.readAcceptedEntry(input.resourceKind, input.upstreamId, false);
              const upstream = entry?.item;
              if (!upstream || (marketId && marketId !== upstream.marketId)) {
                results.push({ ...input, hasUpdate: false, missingUpstream: true });
                continue;
              }
              results.push({
                ...input,
                hasUpdate: input.baseFingerprint !== upstream.fingerprint ||
                  (Boolean(input.baseVersion) && input.baseVersion !== upstream.version),
                upstreamVersion: upstream.version,
                upstreamFingerprint: upstream.fingerprint,
              });
            }
            return { items: results };
          }
          const rows = await (await this.catalog(custom)).read();
          const byKey = new Map(rows.map(({ item }) => [item.resourceKind + ':' + item.id, item]));
          return {
            items: items.map(({ marketId, ...input }): MarketUpdateStatus => {
              const upstream = byKey.get(input.resourceKind + ':' + input.upstreamId);
              if (!upstream || (marketId && marketId !== upstream.marketId)) {
                return { ...input, hasUpdate: false, missingUpstream: true };
              }
              return {
                ...input,
                hasUpdate: input.baseFingerprint !== upstream.fingerprint ||
                  (Boolean(input.baseVersion) && input.baseVersion !== upstream.version),
                upstreamVersion: upstream.version,
                upstreamFingerprint: upstream.fingerprint,
              };
            }),
          };
        },
      }),
      'market.base.get': rpcMethod({
        capability: 'market', access: readAccess,
        input: baseKeySchema,
        handler: async (p) => (await this.readBase(p)) ?? null,
      }),
      'market.base.save': rpcMethod({
        capability: 'market', access: writeAccess, serialize: true,
        input: baseKeySchema.extend({ record: baseRecordSchema }),
        handler: async (p) => {
          if (p.kind !== p.record.provenance.resourceKind) {
            throw invalidArgument('Market base kind must match its provenance.');
          }
          const record: MarketBaseRecord = { ...p.record, basePayload: sharedPayload(p.kind, p.record.basePayload) };
          await writeJsonAtomic(this.baseFile(p), record);
          return record;
        },
      }),
      'market.base.remove': rpcMethod({
        capability: 'market', access: writeAccess, serialize: true,
        input: baseKeySchema,
        handler: (p) => this.removeBase(p),
      }),
      'market.merge.preview': rpcMethod({
        capability: 'market', access: writeAccess,
        input: mergeInputSchema,
        handler: async (p) => {
          const base = await this.readBase(p);
          const baseline = p.kind === 'identity-template' && base ? sharedPayload(p.kind, base.basePayload) : base?.basePayload;
          return threeWayMerge(baseline, sharedPayload(p.kind, p.localPayload), sharedPayload(p.kind, p.upstreamPayload), p.options);
        },
      }),
      'market.publish.prepare': rpcMethod({
        capability: 'market', access: writeAccess,
        input: publishInputSchema,
        handler: (p) => this.prepare(p),
      }),
    };
  }
}
