import { isValidShikoId, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { compareVersion, pinSchema, releaseKey, withdrawn, type CatalogIndex } from '@shiko-ai/system-shared';
import type { MarketAdoptedCopy, MarketAdoptedType } from '@shiko-ai/system-shared';
import type { IdentityInstanceReceipt } from '@shiko-ai/system-shared';
import type { Installations } from '@shiko-ai/system-shared';
import { exportMarketResource, marketResourceKind } from './market-resource-adapters.js';
import { templatePaths, templateReceiptKey, templateTargets, templateTypes } from '@shiko-ai/system-shared';

const paths: Record<MarketAdoptedType, string> = {
  skill: 'skills', mcp: 'mcps', identity_template: 'identity-templates', ...templatePaths,
};

type Copy = MarketAdoptedCopy & { digest: string };

export function forgetAdoptedCopy(state: Installations, type: MarketAdoptedType, localId: string): boolean {
  const instances = type === 'skill' ? state.skillInstances : type === 'mcp' ? state.mcpInstances
    : type === 'identity_template' ? state.identityInstances : state.templateInstances;
  const template = type === 'group_template' || type === 'secretary_template' || type === 'provider_preset';
  const key = template ? templateReceiptKey(type, localId) : localId;
  const kind = template ? templateTargets[type] : marketResourceKind(type);
  let removed = Object.hasOwn(instances, key);
  if (removed) delete instances[key];
  for (const [marketId, record] of Object.entries(state.packages)) {
    const targets = record?.targets;
    if (!targets?.some(target => target.kind === kind && target.id === localId)) continue;
    const retained = targets.filter(target => target.kind !== kind || target.id !== localId);
    if (retained.length) record.targets = retained;
    else delete state.packages[marketId];
    removed = true;
  }
  return removed;
}

export function pruneMissingPresets(state: Installations, gateways: ReadonlyArray<{ id: string }>): boolean {
  let pruned = false;
  for (const row of Object.values(state.templateInstances)) {
    if (row?.resourceType === 'provider_preset' && isValidShikoId(row.localId) && !gateways.some(gateway => gateway.id === row.localId))
      pruned = forgetAdoptedCopy(state, 'provider_preset', row.localId) || pruned;
  }
  return pruned;
}

export async function localAdoptedCopies(state: Installations, host: PluginHostBridge,
  onMissing?: (type: MarketAdoptedType, localId: string) => void): Promise<Copy[]> {
  const jobs: Promise<Copy | undefined>[] = [];
  const gateways = Object.values(state.templateInstances).some(row => row?.resourceType === 'provider_preset')
    ? host.callCapability<{ gateways: Array<{ id: string }> }>('gateway', 'gateways.list', {}).then(result => result.gateways, () => undefined)
    : Promise.resolve(undefined);
  async function read(type: MarketAdoptedType, row: IdentityInstanceReceipt, key: string): Promise<Copy | undefined> {
    if (!row || !isValidShikoId(row.localId) || typeof row.marketId !== 'string' || !row.marketId.startsWith(paths[type] + '/')) return;
    const template = type === 'group_template' || type === 'secretary_template' || type === 'provider_preset';
    if (key !== (template ? templateReceiptKey(type, row.localId) : row.localId)) return;
    const base = pinSchema.safeParse({ id: row.marketId, ...row.base });
    if (!base.success || !/^[a-f0-9]{64}$/.test(row.base.content_sha256)) return;
    const exists = type === 'provider_preset' ? (await gateways)?.some(gateway => gateway.id === row.localId)
      : await exportMarketResource(host, type, row.localId).then(result => result?.exists, () => undefined);
    if (exists === false) onMissing?.(type, row.localId);
    if (exists) return { type, localId: row.localId, base: base.data, digest: row.base.content_sha256 };
  }
  for (const [key, row] of Object.entries(state.skillInstances)) jobs.push(read('skill', row, key));
  for (const [key, row] of Object.entries(state.mcpInstances)) jobs.push(read('mcp', row, key));
  for (const [key, row] of Object.entries(state.identityInstances)) jobs.push(read('identity_template', row, key));
  for (const [key, row] of Object.entries(state.templateInstances)) {
    if (!row || !templateTypes.includes(row.resourceType)) continue;
    jobs.push(read(row.resourceType, row, key));
  }
  return (await Promise.all(jobs)).filter(copy => copy !== undefined)
    .sort((a, b) => a.type.localeCompare(b.type) || a.localId.localeCompare(b.localId));
}

export function adoptedVersions(copies: Copy[], catalog?: Pick<CatalogIndex, 'items' | 'releases' | 'rollbacks'>): MarketAdoptedCopy[] {
  const active = new Map(catalog?.items.map(row => [row.id, row]));
  const releases = new Map(catalog?.releases.map(row => [releaseKey(row), row]));
  return copies.map(({ digest, ...copy }) => {
    const target = active.get(copy.base.id);
    if (target?.type !== copy.type) return copy;
    const named = { ...copy, name: target.name };
    const base = releases.get(releaseKey(copy.base));
    if (copy.type === 'provider_preset' || base?.commit_sha !== copy.base.commit || base.content_sha256 !== digest ||
      compareVersion(target.version, copy.base.version) <= 0 || withdrawn(target, catalog?.rollbacks ?? [])) return named;
    const update = { id: target.id, version: target.version, commit: target.commit_sha };
    return { ...named, update };
  });
}
