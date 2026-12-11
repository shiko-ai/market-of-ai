import { isVortexError } from '@vortex-of-ai/ai-law-contracts';
import type { GatewayRemoteModel, HarnessAccountsListResult, HarnessCapabilities, HarnessesListModelsResult, PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import { collectProviderModels, getGatewaySupportedProtocols } from '@vortex-of-ai/ai-scroll-spec';
import type { GatewayModelMapping } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketHarness, MarketProtocol } from '@shiko-ai/system-shared';
import { fingerprint } from '@shiko-ai/system-shared';
import { gatewayAuthorized, gatewayAuthMode } from '@shiko-ai/system-shared';
import type { GatewayChoiceSource } from '@shiko-ai/system-shared';
import type { MarketSupplyRefreshSummary, SupplyCatalogKind, SupplySourceRefreshState } from '@shiko-ai/system-shared';

const PER_SOURCE_TIMEOUT_MS = 4_000, OVERALL_BUDGET_MS = 6_000, MEMO_TTL_MS = 20_000, CONCURRENCY = 6;
const CORE = { pluginId: 'vortex.core' };

export type SupplyHarness = MarketHarness & { available?: boolean; granted?: boolean; digest?: string };
export type NativeHarnesses = { harnesses: SupplyHarness[]; adapters?: Array<{ targetId: string; capabilities?: HarnessCapabilities }> };
export type SupplyCatalog = {
  state: SupplySourceRefreshState;
  catalogKind: SupplyCatalogKind;
  models: Array<GatewayModelMapping & { reasoningEfforts?: readonly string[] }>;
  reasoningEfforts?: readonly string[];
};
export interface SupplyInventory {
  harnesses: NativeHarnesses;
  gateways: GatewayChoiceSource[];
  accounts: HarnessAccountsListResult['accounts'];
  catalogs: Map<string, SupplyCatalog>;
  summary: MarketSupplyRefreshSummary;
}
export const emptySupplyInventory = (): SupplyInventory => ({
  harnesses: { harnesses: [] }, accounts: [], gateways: [], catalogs: new Map(),
  summary: { refreshedAt: new Date().toISOString(), totalProbed: 0, liveCount: 0, cachedCount: 0, passthroughCount: 0, failedCount: 0, sources: [] },
});
type RefreshOptions = {
  forceRefresh?: boolean;
  requiredProtocols?: readonly MarketProtocol[];
  gatewayOnly?: boolean;
};
type Probe = {
  source: Pick<SupplySourceRefreshState, 'sourceKey' | 'kind' | 'id' | 'name' | 'protocol'>;
  digest?: string;
  fallback: (reason: SupplySourceRefreshState['reason']) => SupplyCatalog;
  run: (deadline: number) => Promise<SupplyCatalog>;
};
type GatewayResult = Pick<SupplySourceRefreshState, 'latencyMs'> & {
  ok: boolean; models: GatewayRemoteModel[]; fromCache?: boolean; truncated?: boolean;
  httpStatus?: number; errorCode?: string;
};
type GatewayCache = GatewayChoiceSource & { cachedModels?: { models: GatewayRemoteModel[]; fetchedAt?: string } };

export const gatewaySourceKey = (id: string, protocol: MarketProtocol) => `gateway:${id}:${protocol}`;
export const harnessSourceKey = (id: string, accountId?: string) => accountId ? `harness:${id}:${accountId}` : `harness:${id}`;

const fallbackCatalog = (source: Probe['source'], reason: SupplySourceRefreshState['reason'], models: SupplyCatalog['models'] = [], cachedAt?: string): SupplyCatalog => ({
  models,
  catalogKind: models.length ? 'cached' : 'passthrough',
  state: { ...source, reason, freshness: reason === 'unsupported' ? 'unsupported' : 'cached-fallback',
    modelCount: models.length, cachedAt },
});

function combineModels(remote: readonly GatewayRemoteModel[], local: readonly GatewayModelMapping[]) {
  // Preserve requestModel aliases while combining the listings.
  return [...new Map([...remote, ...local].map(model => [model.id, model])).values()];
}

function failure(code?: string, status?: number): SupplySourceRefreshState['reason'] {
  if (code && ['NOT_FOUND', 'NOT_SUPPORTED', 'FORBIDDEN', 'ADAPTER_NOT_FOUND', 'ADAPTER_CAPABILITY_UNSUPPORTED', 'SUBSCRIPTION_MODELS_UNSUPPORTED'].includes(code)) {
    return 'unsupported';
  }
  if (code && /TIMEOUT|DEADLINE/.test(code)) return 'timeout';
  return status === 401 || status === 403 || code && /AUTH|KEY_MISSING|UNAUTHENTICATED/.test(code) ? 'auth-error' : 'network-error';
}

function bounded<T>(run: () => Promise<T>, ms: number): Promise<T | undefined> {
  if (ms <= 0) return Promise.resolve(undefined);
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), ms); }),
    Promise.resolve().then(run),
  ]).finally(() => clearTimeout(timer));
}

const remaining = (deadline: number, max: number) => Math.min(max, deadline - Date.now());

export class MarketSupplyRefresher {
  private readonly memo = new Map<string, { digest?: string; expires: number; result: Promise<SupplyCatalog> }>();
  private readonly running = new Set<Promise<SupplyCatalog>>();

  constructor(private readonly host: PluginHostBridge) {}

  private gatewayProbe(gateway: GatewayChoiceSource, protocol: MarketProtocol): Probe {
    const { id, name } = gateway;
    const source = { sourceKey: gatewaySourceKey(id, protocol), kind: 'gateway' as const, id, name, protocol };
    const configured = collectProviderModels({ ...gateway, upstreamUrl: gateway.upstreamUrl ?? '' }, { protocol });
    const fallback = (reason: SupplySourceRefreshState['reason']) => fallbackCatalog(source, reason, configured);
    return {
      source, fallback, digest: fingerprint([gateway.diskDigest, configured, gateway.authMode, gateway.subscriptionTarget]),
      run: async deadline => {
        if (gatewayAuthMode(gateway) === 'subscription') return fallback('unsupported');
        const timeoutMs = remaining(deadline, PER_SOURCE_TIMEOUT_MS);
        if (timeoutMs < 500) return fallback('timeout');
        const started = Date.now();
        let reason: SupplySourceRefreshState['reason'];
        try {
          const result = await bounded(() => this.host.callCapability<GatewayResult>('gateway', 'market.gateways.listModels',
            { id, protocol, timeoutMs }), timeoutMs);
          if (result?.ok && !result.fromCache) {
            const models = result.models;
            return {
              models, catalogKind: result.truncated ? 'cached' : models.length ? 'authoritative' : 'passthrough',
              state: { ...source, freshness: 'live', reason: result.truncated ? 'truncated' : undefined,
                modelCount: models.length, latencyMs: result.latencyMs ?? Date.now() - started },
            };
          }
          reason = result ? failure(result.errorCode, result.httpStatus) : 'timeout';
        } catch (e) {
          reason = failure(isVortexError(e) ? String(e.details?.code ?? e.code) : undefined);
        }
        // gateways.get returns the primary protocol cache. A secondary endpoint may expose a different catalog.
        if (protocol !== gateway.protocol) return fallback(reason);
        const value = await bounded(() => this.host.callCapability<GatewayCache>('gateway', 'gateways.get', { id }),
          remaining(deadline, 1_500)).catch(() => undefined);
        const cached = value?.diskDigest === gateway.diskDigest ? value?.cachedModels : undefined;
        return fallbackCatalog(source, reason, combineModels(cached?.models ?? [], configured), cached?.fetchedAt);
      },
    };
  }

  private harnessProbe(harness: SupplyHarness, account?: HarnessAccountsListResult['accounts'][number]): Probe {
    const { id, name } = harness, accountId = account?.id;
    const source = { sourceKey: harnessSourceKey(id, accountId), kind: 'harness' as const, id, name: account?.label ?? name };
    const fallback = (reason: SupplySourceRefreshState['reason']) => fallbackCatalog(source, reason);
    return {
      source, fallback, digest: fingerprint([harness.digest, account?.lastAuthState, account?.updatedAt]),
      run: async deadline => {
        try {
          const result = await bounded(() => this.host.callCapability<HarnessesListModelsResult>('shiko.core', 'harnesses.listModels',
            { harnessId: id, ...(accountId && { accountId }) }, CORE), remaining(deadline, PER_SOURCE_TIMEOUT_MS));
          if (!result) return fallback('timeout');
          if ('degraded' in result || !result.models?.length) return fallback('unsupported');
          const cached = result.source === 'static' || result.source === 'config';
          return { models: result.models, reasoningEfforts: result.reasoningEfforts, catalogKind: cached ? 'cached' : 'authoritative',
            state: { ...source, freshness: cached ? 'cached-fallback' : 'live', modelCount: result.models.length } };
        } catch (e) { return fallback(failure(isVortexError(e) ? e.code : undefined)); }
      },
    };
  }

  private async schedule(probe: Probe, deadline: number) {
    while (this.running.size >= CONCURRENCY) {
      const released = await bounded(() => Promise.race(this.running), deadline - Date.now());
      if (!released) return probe.fallback('timeout');
    }
    if (Date.now() >= deadline) return probe.fallback('timeout');
    const job = probe.run(deadline);
    this.running.add(job);
    try { return await job; }
    finally { this.running.delete(job); }
  }

  private resolve(probe: Probe, deadline: number, forceRefresh?: boolean) {
    const { sourceKey } = probe.source, now = Date.now(), cached = this.memo.get(sourceKey);
    if (!forceRefresh && cached && cached.expires > now && cached.digest === probe.digest) return cached.result;
    const entry = { digest: probe.digest, expires: deadline, result: this.schedule(probe, deadline).then(result => {
      entry.expires = Date.now() + MEMO_TTL_MS;
      return result;
    }) };
    this.memo.set(sourceKey, entry);
    return entry.result;
  }

  async refreshInventory({ forceRefresh, requiredProtocols, gatewayOnly }: RefreshOptions = {}): Promise<SupplyInventory> {
    const deadline = Date.now() + OVERALL_BUDGET_MS;
    const list = async <T>(run: () => Promise<T>) => bounded(run, remaining(deadline, PER_SOURCE_TIMEOUT_MS)).catch(() => undefined);
    const [native, gatewayResult, accountResult] = await Promise.all([
      gatewayOnly ? undefined : list(() => this.host.callCapability<NativeHarnesses>('shiko.core', 'harnesses.list', {}, CORE)),
      list(() => this.host.callCapability<{ gateways: GatewayChoiceSource[] }>('gateway', 'gateways.list', {})),
      gatewayOnly ? undefined : list(() => this.host.callCapability<HarnessAccountsListResult>('shiko.core', 'harnessAccounts.list', {}, CORE)),
    ]);
    const harnesses = { harnesses: native?.harnesses ?? [], adapters: native?.adapters };
    const gateways = gatewayResult?.gateways ?? [];
    const accounts = (accountResult?.accounts ?? []).filter(account => account.lastAuthState === 'logged-in');
    const probes: Probe[] = [];
    if (!gatewayOnly) {
      for (const gateway of gateways) {
        if (gateway.entryKind === 'group' || !gatewayAuthorized(gateway)) continue;
        const supported = getGatewaySupportedProtocols(gateway);
        const protocols = requiredProtocols?.length
          ? [...supported.filter(p => requiredProtocols.includes(p)), ...supported.filter(p => !requiredProtocols.includes(p))]
          : supported;
        for (const protocol of protocols.slice(0, 2)) probes.push(this.gatewayProbe(gateway, protocol));
      }
      for (const harness of harnesses.harnesses) {
        const caps = harnesses.adapters?.find(adapter => adapter.targetId === harness.targetId)?.capabilities;
        if (harness.available !== true || harness.granted === false || caps?.modelOverride === false) continue;
        probes.push(this.harnessProbe(harness));
        if (caps?.identityLogin === true) for (const account of accounts) {
          if (account.targetId === harness.targetId) probes.push(this.harnessProbe(harness, account));
        }
      }
    }
    for (const [key, cached] of this.memo) if (cached.expires <= Date.now()) this.memo.delete(key);
    const results: SupplyCatalog[] = [];
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, probes.length) }, async () => {
      for (let index = cursor++; index < probes.length && Date.now() < deadline; index = cursor++) {
        const probe = probes[index];
        results[index] = await bounded(() => this.resolve(probe, deadline, forceRefresh), deadline - Date.now()) ?? probe.fallback('timeout');
      }
    }));
    const resolved = probes.map((probe, index) => results[index] ?? probe.fallback('timeout'));
    const sources = resolved.map(result => result.state);
    const summary: MarketSupplyRefreshSummary = {
      refreshedAt: new Date().toISOString(), totalProbed: sources.length,
      liveCount: sources.filter(row => row.freshness === 'live').length,
      cachedCount: resolved.filter(row => row.state.freshness !== 'live' && row.catalogKind === 'cached').length,
      passthroughCount: resolved.filter(row => row.catalogKind === 'passthrough').length,
      failedCount: sources.filter(row => row.reason && row.reason !== 'truncated' && row.reason !== 'unsupported').length,
      sources,
    };
    return { harnesses, gateways, accounts, catalogs: new Map(resolved.map(result => [result.state.sourceKey, result])), summary };
  }
}
