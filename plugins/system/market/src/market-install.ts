import { forbidden, isVortexError, type HarnessAccountsListResult, type IdentitiesListResult, type MarketCaller, type PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { matchCommunityRevocation, writeJsonAtomic } from '@vortex-of-ai/ai-tide-core';
import {
  error, fingerprint, MarketInstallError, receiptPath, receiptState, resourceSnapshot, type CatalogRelease, type GatewayChoiceSource,
  type Installations, type MarketAdoptedType, type MarketAdoptedView, type MarketCatalogView, type MarketInstallRequest, type MarketInstallResult,
  type MarketIssue, type MarketPackageType, type MarketPin, type MarketPreview, type MarketPreviewRequest, type VerifiedMarketPackage,
} from '@shiko-ai/system-shared';
import { adoptedVersions, forgetAdoptedCopy, localAdoptedCopies, pruneMissingPresets } from './market-adopted.js';
import type { MarketCatalog } from './market-catalog.js';
import { MarketInstallPlan, type MarketHarnesses } from './market-install-plan.js';
import { marketHost } from './market-install-plugins.js';
import type { SubscriptionTarget } from './market-install-presets.js';
import { executeMarketSteps } from './market-install-steps.js';
import { dependenciesOf } from './market-resource-adapters.js';
import { marketPolicies } from './market-scope.js';

const CORE = 'vortex.core';
type CatalogReader = Pick<MarketCatalog, 'list' | 'resolve' | 'approvedBase'>;

function safeIssue(cause: unknown, packageId: string, secrets: string[]): MarketIssue {
  const code = isVortexError(cause) && typeof cause.details?.code === 'string' ? cause.details.code
    : cause instanceof MarketInstallError || isVortexError(cause) ? cause.code : 'INSTALL_FAILED';
  let message = cause instanceof Error ? cause.message : '市场操作失败，请重试。';
  for (const secret of secrets) message = message.replaceAll(secret, '[密钥]');
  return { code, message, packageId, retryable: !['INVALID_ARGUMENT', 'LOCAL_RESOURCE_UNSAFE'].includes(code) };
}

const tier: Record<MarketPackageType, number> = {
  channel: 0, harness_adapter: 0, skill: 1, mcp: 2, provider_preset: 3, identity_template: 4, group_template: 5, secretary_template: 5,
};

function topologicalPackages(packages: VerifiedMarketPackage[]) {
  const remaining = [...packages].sort((a, b) => tier[a.manifest.type] - tier[b.manifest.type]);
  const ordered: VerifiedMarketPackage[] = [], resolved = new Set<string>();
  while (remaining.length) {
    const ready = remaining.findIndex(pkg => dependenciesOf(pkg).every(dep => resolved.has(dep.id)));
    if (ready === -1) throw error('INVALID_PACKAGE_REF', '锁定依赖不能按拓扑排序。');
    const [pkg] = remaining.splice(ready, 1);
    ordered.push(pkg);
    resolved.add(pkg.id);
  }
  return ordered;
}

export class MarketInstaller {
  private readonly receipts: string;

  constructor(private readonly home: string, private readonly catalog: CatalogReader,
    private readonly host: PluginHostBridge, private readonly send: typeof fetch = fetch) {
    this.receipts = receiptPath(home);
  }

  private async state() {
    return receiptState(await resourceSnapshot(this.home, this.receipts));
  }

  private async persistReceipt(state: Installations) {
    try {
      await writeJsonAtomic(this.receipts, state);
    } catch {
      throw error('RECEIPT_COMMIT_FAILED', '市场安装记录保存失败，请重新预览后重试。');
    }
  }

  async adopted(refresh = false, scope?: MarketCaller): Promise<MarketAdoptedView> {
    const state = await this.state();
    let pruned = false;
    const all = await localAdoptedCopies(state, this.host, (type, id) => {
      pruned = forgetAdoptedCopy(state, type, id) || pruned;
    });
    if (pruned) await this.persistReceipt(state);
    const copies = scope ? all.filter(copy => marketPolicies[scope.page].root.includes(copy.type)) : all;
    if (!copies.length) return { copies: [] };
    const catalog = await this.catalog.list(refresh).catch(() => undefined);
    return { copies: adoptedVersions(copies, catalog), ...(!catalog ? { catalogUnavailable: true } : {}) };
  }

  async forget(type: MarketAdoptedType, localId: string) {
    const state = await this.state();
    const removed = forgetAdoptedCopy(state, type, localId);
    if (removed) await this.persistReceipt(state);
    return { removed };
  }

  async list(refresh?: boolean, scope?: MarketCaller, types?: MarketPackageType[]): Promise<MarketCatalogView> {
    const all = await this.catalog.list(refresh);
    const adoptedStatus = new Map<string, { copies: number; updates: number }>();
    try {
      const state = await this.state();
      const copies = adoptedVersions(await localAdoptedCopies(state, this.host), all);
      for (const copy of copies) {
        const entry = adoptedStatus.get(copy.base.id) ?? { copies: 0, updates: 0 };
        entry.copies += 1;
        if (copy.update) entry.updates += 1;
        adoptedStatus.set(copy.base.id, entry);
      }
    } catch {
      // Keep remote catalog browsing available even if a sibling plugin cannot be queried.
    }
    const notice = <T extends Pick<CatalogRelease, 'id' | 'version' | 'community'>>(row: T) => {
      const match = row.community && all.revocations && matchCommunityRevocation(all.revocations.revoked_releases,
        all.revocations.revoked_publishers, row.id, row.version, 'any', row.community);
      return { ...row, revocation: match ? { severity: match.severity, reason: match.reason,
        ...('fixed_version' in match && match.fixed_version ? { fixedVersion: match.fixed_version } : {}) } : undefined };
    };
    const annotateItem = <T extends Pick<CatalogRelease, 'id' | 'version' | 'community'>>(row: T) => {
      const base = notice(row);
      const local = adoptedStatus.get(row.id);
      if (!local) return base;
      return {
        ...base,
        local_status: (local.updates > 0 ? 'updatable' : 'installed') as 'installed' | 'updatable',
        local_copies: local.copies,
      };
    };
    const hasCommunityExecutables = all.items.some(row => row.source === 'community' && (row.type === 'channel' || row.type === 'harness_adapter'));
    const show = !hasCommunityExecutables || await marketHost<boolean>(this.host, 'preferences.community');
    if (show && !scope && !types) return { ...all, items: all.items.map(annotateItem), releases: all.releases.map(notice) };
    const root = scope ? marketPolicies[scope.page].root : undefined;
    const items = all.items.filter(item => (!root || root.includes(item.type)) && (!types || types.includes(item.type)) &&
      (show || item.source !== 'community' || item.type !== 'channel' && item.type !== 'harness_adapter'));
    const ids = new Set(items.map(item => item.id));
    const visible = items.map(annotateItem);
    return { ...all, items: visible, releases: all.releases.filter(row => ids.has(row.id)).map(notice),
      rollbacks: all.rollbacks.filter(row => typeof row === 'object' && row !== null && 'id' in row && typeof row.id === 'string' && ids.has(row.id)) };
  }

  private async plan(request: MarketPreviewRequest, scope: MarketCaller | undefined, secrets: string[]) {
    const pin: MarketPin = { id: request.id, version: request.version, commit: request.commit };
    const { catalog_revision, packages } = await this.catalog.resolve(pin);
    const root = packages.at(-1);
    if (!root || root.id !== pin.id || root.version !== pin.version || root.commit_sha !== pin.commit)
      throw error('PIN_MISMATCH', '市场解析结果与指定封存版本不同。');
    if (scope) {
      const policy = marketPolicies[scope.page];
      if (!policy.root.includes(root.manifest.type) || packages.some(pkg => !policy.effects.includes(pkg.manifest.type)))
        throw forbidden('当前市场书签无权采用该资源或其锁定依赖。');
    }

    const types = packages.map(pkg => pkg.manifest.type);
    const usesHarness = types.includes('identity_template') || types.includes('group_template');
    const usesPreset = types.includes('provider_preset');
    const template = root.manifest.type === 'group_template' || root.manifest.type === 'secretary_template';
    const callCore = <T>(method: string, params = {}) => this.host.callCapability<T>('shiko.core', method, params, { pluginId: CORE });
    const [state, harnesses, gateways, adapters, identities, accounts, allowCommunity] = await Promise.all([
      this.state(),
      usesHarness ? callCore<MarketHarnesses>('harnesses.list') : { harnesses: [] },
      usesHarness || usesPreset ? this.host.callCapability<{ gateways: GatewayChoiceSource[] }>('gateway', 'gateways.list', {})
        .catch(() => undefined) : undefined,
      usesPreset ? this.host.callCapability<{ subscriptionTargets: SubscriptionTarget[] }>('gateway', 'gateways.adapters', {})
        .catch(() => ({ subscriptionTargets: [] })) : { subscriptionTargets: [] },
      template ? callCore<IdentitiesListResult>('identities.list', { includeDefault: false }).catch(() => ({ identities: [] })) : { identities: [] },
      types.includes('identity_template') ? callCore<HarnessAccountsListResult>('harnessAccounts.list').catch(() => ({ accounts: [] })) : { accounts: [] },
      packages.some(pkg => pkg.community) && marketHost<boolean>(this.host, 'preferences.community'),
    ]);
    const commit = async (update: (next: Installations) => void) => {
      const next = structuredClone(state);
      update(next);
      await this.persistReceipt(next);
      Object.assign(state, next);
    };
    const prunedPresets = Boolean(gateways && pruneMissingPresets(state, gateways.gateways));
    const plan = new MarketInstallPlan(this.home, this.host, request.options ?? {}, harnesses, gateways?.gateways ?? [],
      adapters.subscriptionTargets ?? [], state, this.catalog, commit, allowCommunity, root.id, identities.identities ?? [],
      (accounts.accounts ?? []).map(({ id, label, targetId, lastAuthState }) => ({ id, label, targetId, status: lastAuthState })));
    await plan.addAll(topologicalPackages(packages), root);
    const target = plan.packages.find(pkg => pkg.id === root.id)!;
    const issues = plan.issues.map(issue => {
      let message = issue.message;
      for (const secret of secrets) message = message.replaceAll(secret, '[密钥]');
      return { ...issue, message };
    });
    const ready = !issues.length && plan.reviews.every(row => row.confirmed) && plan.changes.every(row => row.confirmed);
    const preview: MarketPreview = {
      pin, catalog_revision, target, packages: plan.packages, harnesses: plan.harnesses, reviews: plan.reviews, changes: plan.changes,
      issues, ready, previewId: '', effectiveOptions: plan.displayOptions(), gateways: plan.gateways(), upgrades: plan.upgrades,
      dependencies: plan.dependencyChanges, initialSelections: plan.initialSelections,
    };
    const { catalog_revision: _revision, ...review } = preview;
    const choices = Object.fromEntries(Object.entries(request.options?.choices ?? {}).filter(([, fields]) => Object.keys(fields).length));
    preview.previewId = fingerprint([review, scope, plan.revisions, choices]);
    return { preview, plan, prunedReceipts: prunedPresets || plan.prunedReceipts };
  }

  private secrets(request: MarketPreviewRequest) {
    return Object.values(request.options?.providers ?? {}).flatMap(row => row.apiKey?.trim() ? [row.apiKey.trim()] : []);
  }

  async preview(request: MarketPreviewRequest, scope?: MarketCaller) {
    const secrets = this.secrets(request);
    return (await this.plan(request, scope, secrets)).preview;
  }

  async install(request: MarketInstallRequest, scope?: MarketCaller): Promise<MarketInstallResult> {
    const secrets = this.secrets(request);
    try {
      const { preview, plan, prunedReceipts } = await this.plan(request, scope, secrets);
      const missing = preview.issues.find(issue => issue.code === 'EXPLICIT_SELECTION_REQUIRED');
      if (missing) return { ok: false, error: missing };
      if (!preview.ready) return { ok: false, error: preview.issues[0] ?? {
        code: 'CONFIRMATION_REQUIRED', message: '请完成预览中的待确认项。', retryable: true,
      } };
      if (preview.previewId !== request.previewId) throw error('PREVIEW_CHANGED', '本机资源或安装选择已变化，请重新预览。');
      if (prunedReceipts) await this.persistReceipt(plan.state);
      const result = await executeMarketSteps(plan.steps);
      if (!result.ok) {
        const issue = safeIssue(result.cause, result.failed.packageId, secrets);
        return { ok: false, error: issue, succeeded: result.succeeded, skipped: result.skipped,
          failed: { ...result.failed, status: 'failed', code: issue.code, reason: issue.message } };
      }
      if (result.succeeded.some(step => step.packageId === request.id)) void this.reportInstall(request.id);
      return { ok: true, target: preview.target, packages: preview.packages, succeeded: result.succeeded, skipped: result.skipped };
    } catch (cause) {
      return { ok: false, error: safeIssue(cause, request.id, secrets) };
    }
  }

  private async reportInstall(id: string): Promise<void> {
    const [category, slug, ...rest] = id.split('/');
    if (!category || !slug || rest.length) return;
    try {
      const status = await this.host.callCapability<{ origin?: unknown }>('shiko.core', 'platform.account.status', {}, { pluginId: CORE });
      const rawOrigin = typeof status?.origin === 'string' ? status.origin.trim() : '';
      if (!rawOrigin) return;
      const base = new URL(rawOrigin);
      if (base.protocol !== 'https:' && base.protocol !== 'http:') return;
      const endpoint = new URL(
        `/api/market/items/${encodeURIComponent(category)}/${encodeURIComponent(slug)}/install-ping`,
        base.origin,
      );
      await this.send(endpoint, { method: 'POST', signal: AbortSignal.timeout(5_000) });
    } catch {
      // Best-effort telemetry: never fail or retry a completed local install.
    }
  }
}
