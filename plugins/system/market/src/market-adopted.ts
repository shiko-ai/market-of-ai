import { join } from 'node:path';
import { isValidShikoId, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { directories } from '@vortex-of-ai/ai-scroll-spec';
import { compareVersion, pinSchema, releaseKey, withdrawn, type CatalogIndex } from '@shiko-ai/system-shared';
import type { MarketAdoptedCopy, MarketAdoptedType } from '@shiko-ai/system-shared';
import { isLocalResourceFile } from '@shiko-ai/system-shared';
import type { IdentityInstanceReceipt } from '@shiko-ai/system-shared';
import type { Installations } from '@shiko-ai/system-shared';
import { nativeTemplateSnapshot } from './market-template-lifecycle.js';
import { templatePaths, templateReceiptKey, templateTypes } from '@shiko-ai/system-shared';

const paths: Record<MarketAdoptedType, string> = {
  skill: 'skills', mcp: 'mcps', identity_template: 'identity-templates', ...templatePaths,
};

type Copy = MarketAdoptedCopy & { digest: string };

export async function localAdoptedCopies(home: string, state: Installations, host: PluginHostBridge): Promise<Copy[]> {
  const copies: Copy[] = [];
  async function add(type: MarketAdoptedType, row: IdentityInstanceReceipt, key: string, path?: string) {
    if (!row || !isValidShikoId(row.localId) || typeof row.marketId !== 'string' || !row.marketId.startsWith(paths[type] + '/')) return;
    const template = type === 'group_template' || type === 'secretary_template' || type === 'provider_preset';
    if (key !== (template ? templateReceiptKey(type, row.localId) : row.localId)) return;
    const base = pinSchema.safeParse({ id: row.marketId, ...row.base });
    if (!base.success || !/^[a-f0-9]{64}$/.test(row.base.content_sha256)) return;
    const exists = path
      ? await isLocalResourceFile(home, join(home, path)).catch(() => false)
      : await nativeTemplateSnapshot(home, host, { resourceType: 'secretary_template', localId: row.localId }).catch(() => null);
    if (exists) copies.push({ type, localId: row.localId, base: base.data, digest: row.base.content_sha256,
      upgradePolicy: type === 'provider_preset' ? 'manual-scaffold' : 'merge' });
  }
  for (const [key, row] of Object.entries(state.skillInstances)) await add('skill', row, key, join(directories.skill, key, 'SKILL.md'));
  for (const [key, row] of Object.entries(state.mcpInstances)) await add('mcp', row, key, join(directories.mcp, key + '.json'));
  for (const [key, row] of Object.entries(state.identityInstances)) await add('identity_template', row, key, join(directories.identity, key + '.json'));
  for (const [key, row] of Object.entries(state.templateInstances)) {
    if (!row || !templateTypes.includes(row.resourceType)) continue;
    const type = row.resourceType;
    const path = type === 'group_template' ? join('templates/groups', row.localId + '.json')
      : type === 'provider_preset' ? join(directories.gateway, row.localId + '.json') : undefined;
    await add(type, row, key, path);
  }
  // Older multi-tier presets recorded their native gateway targets only in packages.
  for (const [marketId, row] of Object.entries(state.packages)) {
    if (!marketId.startsWith(templatePaths.provider_preset + '/')) continue;
    for (const target of row.targets ?? []) {
      if (target.kind !== 'gateway' || !isValidShikoId(target.id)) continue;
      const key = templateReceiptKey('provider_preset', target.id);
      if (state.templateInstances[key]) continue;
      await add('provider_preset', { marketId, localId: target.id, base: row }, key, join(directories.gateway, target.id + '.json'));
    }
  }
  return copies.sort((a, b) => a.type.localeCompare(b.type) || a.localId.localeCompare(b.localId));
}

export function adoptedVersions(copies: Copy[], catalog?: Pick<CatalogIndex, 'items' | 'releases' | 'rollbacks'>): MarketAdoptedCopy[] {
  const active = new Map(catalog?.items.map(row => [row.id, row]));
  const releases = new Map(catalog?.releases.map(row => [releaseKey(row), row]));
  return copies.map(({ digest, ...copy }) => {
    const target = active.get(copy.base.id);
    if (target?.type !== copy.type) return copy;
    const named = { ...copy, name: target.name };
    const base = releases.get(releaseKey(copy.base));
    if (base?.commit_sha !== copy.base.commit || base.content_sha256 !== digest ||
      compareVersion(target.version, copy.base.version) <= 0 || withdrawn(target, catalog?.rollbacks ?? [])) return named;
    const update = { id: target.id, version: target.version, commit: target.commit_sha };
    return { ...named, update };
  });
}
