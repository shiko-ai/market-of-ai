import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { communityReleaseSchema, communityRevocationsSchema, z, type CommunityMaterial } from '@vortex-of-ai/ai-tide-core';
import { sealedSkillEntry } from './market-skill-types.js';

const DEFAULT_MARKET_REPO = 'shiko-ai/market-of-ai';
export function currentMarketRepo() {
  return (process.env.SHIKO_MARKET_REPO || DEFAULT_MARKET_REPO).trim() || DEFAULT_MARKET_REPO;
}
export const marketRepo = currentMarketRepo();
const categoryType = {
  channels: 'channel', 'harness-adapters': 'harness_adapter', 'provider-presets': 'provider_preset',
  'group-templates': 'group_template', 'identity-templates': 'identity_template',
  'secretary-templates': 'secretary_template', skills: 'skill', mcps: 'mcp',
} as const;
const types = ['skill', 'mcp', 'identity_template', 'group_template', 'secretary_template', 'provider_preset', 'channel', 'harness_adapter'] as const;
const catalogTypes = { ...categoryType, scenarios: 'scenario', judges: 'judge' } as const;
const mainEntry = { skill: 'skill', mcp: 'mcp', identity_template: 'identity', group_template: 'group',
  secretary_template: 'secretary', provider_preset: 'preset', channel: 'plugin', harness_adapter: 'plugin', scenario: 'scenario', judge: 'judge' } as const;
const slug = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;
export const fullCommit = z.string().regex(/^[a-f0-9]{40}$/, 'commit 需要完整的 40 位 Git 提交');
function resourceId(categories: Readonly<Record<string, string>>) {
  return z.string().refine(value => {
    const [category, name, ...rest] = value.split('/');
    return Object.hasOwn(categories, category) && !!name && slug.test(name) && rest.length === 0;
  }, 'id 必须是合法的 Market 完整资源 ID');
}
// Assessment assets share the Git catalog. Installation pins and dependency locks only accept installable resources.
export const packageId = resourceId(categoryType);
export const judgeId = resourceId({ judges: 'judge' });
const catalogId = resourceId(catalogTypes);
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*))?$/;
export const version = z.string().refine(value => {
  const parts = semver.exec(value);
  return !!parts && !parts[4]?.split('.').some(p => /^0\d+$/.test(p));
}, 'version 必须是 Market 发行版本');
export const pinSchema = z.object({ id: packageId, version, commit: fullCommit });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
export const skillUpstreamSchema = z.object({ repository: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/[a-z0-9_.-]{1,100}$/i),
  path: z.string().refine(value => value === '' || value.split('/').every(part => !!part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f\x7f]/.test(part))),
  commit: fullCommit, subtree_sha256: digest });
export const skillForkSchema = z.object({ id: packageId, version, commit: fullCommit, owner_github: z.string().min(1) });
export const mcpUpstreamSchema = z.strictObject({
  origin: z.enum(['npm', 'pypi', 'github', 'mcp-registry', 'remote']), reference: z.string().min(1),
  author: z.string().optional(), package_author: z.string().optional(), package_scope: z.string().optional(),
  repository: z.string().optional(), package_identifier: z.string().optional(), package_version: z.string().optional(),
  package_type: z.enum(['npm', 'pypi', 'oci']).optional(),
  remote_url: z.string().optional(), remote_type: z.enum(['streamable-http', 'sse']).optional(),
});
const source = z.enum(['official', 'community']);
const locked = z.object({ id: packageId, version, commit_sha: fullCommit, content_sha256: digest });
const deps = z.record(z.string(), z.array(packageId));
const release = locked.extend({
  id: catalogId, path: catalogId, dependency_lock: z.array(locked), source: source.optional(), compat: z.record(z.string(), z.unknown()).optional(),
  upstream: z.union([skillUpstreamSchema, mcpUpstreamSchema]).optional(), forked_from: skillForkSchema.optional(),
  core_checks: z.record(z.string(), z.array(z.enum(['secretary', 'identity', 'team']))).optional(),
  community: communityReleaseSchema.optional(),
});
const meta = {
  id: packageId, version, type: z.enum(types), market_group: z.string().min(1),
  name: z.string().trim().min(1), summary: z.string(), owner_github: z.string().min(1),
  categories: z.array(z.string()).default([]), tags: z.array(z.string()).default([]),
  compat: z.record(z.string(), z.unknown()).default({}), dependencies: deps.default({}),
  entrypoints: z.record(z.string(), z.string().min(1)).default({}),
};
export const manifestSchema = z.looseObject(meta);
const item = z.looseObject({ ...release.shape, ...meta, id: catalogId, type: z.enum([...types, 'scenario', 'judge']), source, upstream: z.unknown().optional() });
const rollback = z.object({
  id: catalogId, from_version: version, to_version: version, reason: z.string().trim().min(1), revision: z.number().int().positive(),
});
const taxonomy = z.looseObject({ version: z.string().min(1), officialCategories: z.array(z.string()), allowedLicenses: z.array(z.string()) });
const index = z.object({
  schema_version: z.literal('1.1'),
  repo: z.string().refine(v => v === currentMarketRepo(), 'repo 必须是受信任的官方市场仓库'),
  catalog_revision: z.number().int().positive(),
  head_sha: fullCommit, taxonomy_sha: z.string().regex(/^[a-f0-9]{16}$/), item_count: z.number().int().nonnegative(),
  items: z.array(item), releases: z.array(release), rollbacks: z.array(rollback),
  revocations: communityRevocationsSchema.extend({ sha256: digest }).optional(),
});
export type MarketManifest = z.infer<typeof manifestSchema>;
export type CatalogRelease = z.infer<typeof release>;
type Dependency = z.infer<typeof locked>;
type Rollback = z.infer<typeof rollback>;
export type CatalogIndex = z.infer<typeof index> & { taxonomy: z.infer<typeof taxonomy> };
export interface MarketPackageFile { path: string; mode: string; bytes: Buffer }
export type VerifiedMarketPackage = CatalogRelease & { manifest: MarketManifest; files: MarketPackageFile[]; communityMaterial?: CommunityMaterial };
export interface MarketResolved { catalog_revision: number; packages: VerifiedMarketPackage[] }

export function requireCatalog(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}
export function hash(value: string | Buffer) { return createHash('sha256').update(value).digest('hex'); }
export function compareText(a: string, b: string) { return a < b ? -1 : a === b ? 0 : 1; }
export function lockedPin({ id, version, commit_sha, content_sha256 }: Dependency): Dependency {
  // The publisher hashes these four keys in precisely this order.
  return { id, version, commit_sha, content_sha256 };
}
export function releaseKey(row: { id: string; version: string }) { return row.id + '@' + row.version; }
export function packageDigest(files: MarketPackageFile[], lock: Dependency[]) {
  const entries = [...files].sort((a, b) => compareText(a.path, b.path)).map(f => [f.path, f.mode, hash(f.bytes)]);
  return hash(JSON.stringify(['agora-package-v1', hash(JSON.stringify(entries)), lock.map(lockedPin)]));
}
export function compareVersion(a: string, b: string): number {
  const ap = semver.exec(a)!, bp = semver.exec(b)!;
  const numeric = (x: string, y: string) => x.length - y.length || compareText(x, y);
  for (let i = 1; i <= 3; i++) { const delta = numeric(ap[i], bp[i]); if (delta) return delta; }
  if (!ap[4] || !bp[4]) return Number(!ap[4]) - Number(!bp[4]);
  const x = ap[4].split('.'), y = bp[4].split('.');
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
    if (xn && yn) return numeric(x[i], y[i]);
    return xn === yn ? compareText(x[i], y[i]) : xn ? -1 : 1;
  }
  return x.length - y.length;
}
export function withdrawn(row: { id: string; version: string }, events: Rollback[]) {
  return events.some(e => e.id === row.id && compareVersion(row.version, e.to_version) > 0 && compareVersion(row.version, e.from_version) <= 0);
}
export function checkManifest(m: Pick<z.infer<typeof item>, 'id' | 'type' | 'entrypoints' | 'dependencies'>) {
  const category = m.id.split('/')[0] as keyof typeof catalogTypes;
  requireCatalog(catalogTypes[category] === m.type, m.id + ' 的目录与资源类型不符');
  requireCatalog(m.entrypoints[mainEntry[m.type]], m.id + ' 缺少 entrypoints.' + mainEntry[m.type]);
  for (const [kind, ids] of Object.entries(m.dependencies)) {
    const category = kind.replaceAll('_', '-');
    requireCatalog(Object.hasOwn(categoryType, category) && ids.every(id => id.startsWith(category + '/')), m.id + ' 的依赖分类不符');
  }
}
export function checkClosure(row: Pick<CatalogRelease, 'id' | 'version' | 'dependency_lock'>, manifest: Pick<MarketManifest, 'dependencies'>, releases: Map<string, CatalogRelease>) {
  const lockedById = new Map(row.dependency_lock.map(pin => [pin.id, pin]));
  const reached = new Set<string>();
  for (const id of Object.values(manifest.dependencies).flat()) {
    const pin = lockedById.get(id);
    requireCatalog(pin, releaseKey(row) + ' 的 dependency_lock 缺少依赖 ' + id);
    reached.add(id);
    for (const dep of releases.get(releaseKey(pin))!.dependency_lock) {
      requireCatalog(isDeepStrictEqual(lockedById.get(dep.id), dep), releaseKey(row) + ' 的传递依赖锁不一致 ' + dep.id);
      reached.add(dep.id);
    }
  }
  requireCatalog(reached.size === lockedById.size, releaseKey(row) + ' 的 dependency_lock 含未声明的依赖');
}
export function readIndex(indexBytes: Buffer, taxonomyBytes: Buffer): CatalogIndex {
  const root = index.parse(JSON.parse(indexBytes.toString('utf8')));
  requireCatalog(hash(taxonomyBytes).slice(0, 16) === root.taxonomy_sha, 'Market taxonomy 摘要不匹配');
  const releases = new Map(root.releases.map(row => [releaseKey(row), row]));
  requireCatalog(releases.size === root.releases.length, 'Market 发行历史重复');
  requireCatalog(root.item_count === root.items.length && new Set(root.items.map(row => row.id)).size === root.item_count, 'Market 活动条目重复或数量不符');
  for (const row of releases.values()) {
    requireCatalog(row.path === row.id, releaseKey(row) + ' 的 path 与 id 不符');
    if (row.community) {
      const { native_plugin_id: native, owner_github_id: owner, owner_namespace_slug: namespace, target_id: target } = row.community;
      const [category, slug] = row.id.split('/');
      requireCatalog(root.revocations && row.source === 'community' && native === 'community.' + namespace + '.' + slug &&
        (category === 'channels' && !target || category === 'harness-adapters' && target?.startsWith('community-' + owner + '-')),
      releaseKey(row) + ' 的社区插件目录身份不符');
      const peers = root.releases.filter(peer => peer.community && peer !== row);
      requireCatalog(peers.every(peer => {
        const candidate = peer.community!;
        if (peer.id === row.id) return candidate.native_plugin_id === native && candidate.target_id === target && candidate.owner_github_id === owner;
        return candidate.native_plugin_id !== native && (!target || candidate.target_id !== target);
      }), '社区插件的市场 ID、原生 ID 或运行目标已被另一身份占用');
    }
    let previous = '';
    for (const pin of row.dependency_lock) {
      const dep = releases.get(releaseKey(pin));
      requireCatalog(pin.id > previous && pin.id !== row.id && dep && !dep.community && isDeepStrictEqual(lockedPin(dep), pin),
        releaseKey(row) + ' 的 dependency_lock 与封存发行不符 ' + pin.id);
      previous = pin.id;
    }
  }
  const events: Rollback[] = [];
  for (const e of [...root.rollbacks].sort((a, b) => a.revision - b.revision)) {
    const from = { id: e.id, version: e.from_version }, to = { id: e.id, version: e.to_version };
    requireCatalog(e.revision <= root.catalog_revision && releases.has(releaseKey(from)) && releases.has(releaseKey(to)) &&
      compareVersion(from.version, to.version) > 0 && !withdrawn(from, events) && !withdrawn(to, events) &&
      !events.some(prior => prior.id === e.id && prior.revision === e.revision), 'Market 回退声明无效 ' + e.id);
    events.push(e);
  }
  for (const active of root.items) {
    const saved = releases.get(releaseKey(active));
    const sealedProvenance = active.type === 'skill' && active.entrypoints.skill === sealedSkillEntry
      || active.type === 'mcp' && active.upstream && typeof active.upstream === 'object' && 'origin' in active.upstream;
    requireCatalog(saved && active.path === active.id && isDeepStrictEqual(lockedPin(saved), lockedPin(active)) &&
      isDeepStrictEqual(saved.dependency_lock, active.dependency_lock) && (!saved.source || saved.source === active.source) &&
      (!(sealedProvenance || saved.upstream) || isDeepStrictEqual(saved.upstream, active.upstream)) && isDeepStrictEqual(saved.forked_from, active.forked_from) &&
      isDeepStrictEqual(saved.community, active.community),
      releaseKey(active) + ' 的活动条目与封存发行不符');
    requireCatalog(!withdrawn(active, events) && events.every(e => e.id !== active.id || e.revision !== root.catalog_revision || e.to_version === active.version),
      releaseKey(active) + ' 是已撤回版本或回退目标不符');
    checkManifest(active);
    checkClosure(active, active, releases);
  }
  return { ...root, taxonomy: taxonomy.parse(JSON.parse(taxonomyBytes.toString('utf8'))) };
}
export function checkSuccessor(previous: CatalogIndex, next: CatalogIndex) {
  requireCatalog(next.catalog_revision >= previous.catalog_revision, 'Market 目录修订过期，请刷新源后重试');
  if (next.catalog_revision === previous.catalog_revision) {
    requireCatalog(isDeepStrictEqual(previous, next), '同一 Market 目录修订的内容发生变化');
    return;
  }
  if (previous.revocations) {
    const old = previous.revocations, fresh = next.revocations;
    requireCatalog(fresh && fresh.catalog_revision >= old.catalog_revision &&
      (fresh.catalog_revision > old.catalog_revision || isDeepStrictEqual(fresh, old)), 'Market 吊销修订过期或同修订的内容已改变');
    requireCatalog(old.revoked_publishers.every(row => fresh.revoked_publishers.some(value => isDeepStrictEqual(value, row))) &&
      old.revoked_releases.filter(row => row.severity === 'critical').every(row => fresh.revoked_releases.some(value => isDeepStrictEqual(value, row))),
    'Market 已核验的 critical 吊销不能被移除或改写');
  }
  const rows = new Map(next.releases.map(row => [releaseKey(row), row]));
  const priorActive = new Map(previous.items.map(row => [releaseKey(row), row]));
  for (const old of previous.releases) {
    const fresh = rows.get(releaseKey(old));
    // Older publishers omitted release.source. Newer ones can seal that missing field.
    const knownSource = old.source || priorActive.get(releaseKey(old))?.source;
    const comparable = fresh?.source && !old.source ? { ...old, source: fresh.source } : old;
    requireCatalog(fresh && (!knownSource || !fresh.source || knownSource === fresh.source) && isDeepStrictEqual(comparable, fresh),
      releaseKey(old) + ' 的封存发行被移除或改写');
  }
  for (const event of previous.rollbacks) requireCatalog(next.rollbacks.some(e => isDeepStrictEqual(e, event)), 'Market 已封存的回退声明被移除或改写');
  for (const event of next.rollbacks.filter(e => e.revision <= previous.catalog_revision)) {
    requireCatalog(previous.rollbacks.some(e => isDeepStrictEqual(e, event)), 'Market 在旧目录修订中添加回退声明');
  }
  const oldItems = new Map(previous.items.map(row => [row.id, row]));
  for (const active of next.items) {
    const old = oldItems.get(active.id);
    if (old && compareVersion(active.version, old.version) < 0) {
      requireCatalog(next.rollbacks.some(e => e.id === active.id && e.revision > previous.catalog_revision &&
        compareVersion(e.from_version, old.version) >= 0 && compareVersion(e.to_version, active.version) <= 0),
        active.id + ' 降版缺少更高目录修订的回退声明');
    }
  }
}
