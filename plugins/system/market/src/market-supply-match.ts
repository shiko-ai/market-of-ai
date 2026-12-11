import { collectProviderModels, getGatewaySupportedProtocols, resolveProviderModelEndpoint } from '@vortex-of-ai/ai-scroll-spec';
import type { GatewayModelMapping } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketAuthMode, MarketProtocol } from '@shiko-ai/system-shared';
import { gatewayAuthorized, gatewayAuthMode, groupRoutes } from '@shiko-ai/system-shared';
import type { GatewayChoiceSource } from '@shiko-ai/system-shared';
import { gatewaySourceKey, harnessSourceKey } from './market-supply-refresh.js';
import type { SupplyCatalog, SupplyInventory } from './market-supply-refresh.js';
import type { MarketSupplyPlan, IdentitySupplyChoice, ModelSupportVerdict, SupplyCandidate, SupplyGuardDetail } from '@shiko-ai/system-shared';

type Binding = Pick<IdentitySupplyChoice, 'harnessId' | 'gatewayId' | 'accountId'>;
export interface SupplyEvaluationInput {
  mode: 'install' | 'upgrade';
  subjectId: string;
  targetCommit: string;
  targetModel?: string;
  targetReasoningEffort?: string;
  recommendedTargetId?: string;
  recommendedGatewayId?: string;
  recommendedAuthMode?: MarketAuthMode;
  requiredProtocol?: MarketProtocol;
  currentBinding?: Binding;
  userChoice?: IdentitySupplyChoice;
  unchangedModelAndRequirements?: boolean;
  requiresSkills?: boolean;
  requiresMcp?: boolean;
  confirmations?: readonly string[];
}

type Support = Pick<SupplyCandidate, 'verdict' | 'freshness' | 'freshnessReason' | 'matchedModelId' | 'guardCode' | 'guardDetail' | 'cachedAt'> & { score: number };
const rank: Record<ModelSupportVerdict, number> = { 'supported-live': 3, 'supported-cached': 2, 'passthrough-unverified': 1, unsupported: 0 };
const unsupported = (guardDetail?: SupplyGuardDetail): Support =>
  ({ verdict: 'unsupported', freshness: 'unsupported', score: 0, guardDetail });
const unverified = (guardDetail?: SupplyGuardDetail): Support =>
  ({ verdict: 'passthrough-unverified', freshness: 'passthrough', score: 0, guardDetail });

function groupDetail(support: Support, code: NonNullable<Support['guardCode']>, params?: SupplyGuardDetail['params']): Support {
  return { ...support, guardCode: code, guardDetail: { code, params } };
}

export function normalizeModelKey(raw: string) {
  const full = raw.trim().toLowerCase();
  return { full, bare: full.slice(full.lastIndexOf('/') + 1) };
}

function matchScore(a: string, b: string | undefined) {
  if (!b) return 0;
  const target = normalizeModelKey(a), candidate = normalizeModelKey(b);
  return target.full === candidate.full ? 2 : target.bare === candidate.bare ? 1 : 0;
}

function eligibleModel<T extends GatewayModelMapping>(models: readonly T[], target: string) {
  return models.map(model => ({ model, score: Math.max(matchScore(target, model.id), matchScore(target, model.requestModel)) }))
    .sort((a, b) => b.score - a.score || Number(b.model.id === target) - Number(a.model.id === target))
    .find(row => row.score > 0);
}

function assessCatalog(catalog: SupplyCatalog | undefined, model?: string, effort?: string, exact = false): Support {
  if (!catalog) return unverified();
  const { freshness, reason: freshnessReason, cachedAt } = catalog.state;
  const hit = model && (exact
    ? catalog.models.map(model => ({ model, score: 2 })).find(row => row.model.id === model ||
      freshness !== 'live' && row.model.requestModel === model)
    : eligibleModel(catalog.models, model)) || undefined;
  const efforts = hit?.model.reasoningEfforts ?? catalog.reasoningEfforts;
  if (effort && efforts?.length && !efforts.includes(effort)) {
    return unsupported({ code: 'SUPPLY_REASONING_UNSUPPORTED', params: { reasoningEffort: effort } });
  }
  const verdict = !model ? freshness === 'live' && catalog.models.length ? 'supported-live' : 'passthrough-unverified'
    : hit ? freshness === 'live' ? 'supported-live' : 'supported-cached'
      : catalog.catalogKind === 'authoritative' ? 'unsupported' : 'passthrough-unverified';
  return { verdict, freshness, freshnessReason, cachedAt, matchedModelId: hit?.model.id, score: hit?.score ?? 0 };
}

function assessGatewayModel(catalog: SupplyCatalog | undefined, model: string | undefined, mapping?: GatewayModelMapping,
  effort?: string, target = model): Support {
  const upstreamModel = mapping?.requestModel ?? model;
  const support = assessCatalog(catalog, upstreamModel, effort, !!mapping);
  if (!mapping || !target || matchScore(target, upstreamModel)) {
    return { ...support, matchedModelId: mapping?.id ?? support.matchedModelId };
  }
  return { ...support, verdict: support.verdict === 'unsupported' ? 'unsupported' : 'passthrough-unverified',
    matchedModelId: mapping.id, guardDetail: { code: 'MODEL_GROUP_MODEL_ALIAS', params: { model: target, upstreamModel } } };
}

function readyProvider(gateway: GatewayChoiceSource, inventory: SupplyInventory, virtual: boolean, id: string) {
  return inventory.gateways.find(provider => provider.id === id && provider.entryKind !== 'group' && gatewayAuthorized(provider)
    && (virtual || getGatewaySupportedProtocols(provider).includes(gateway.protocol)));
}

export function evaluateModelGroupSupport(gateway: GatewayChoiceSource, target: string | undefined, inventory: SupplyInventory): Support {
  const virtual = Boolean(gateway.virtualModels?.length);
  const exposed = gateway.virtualModels?.filter(model => model.exposed !== false) ?? [];
  const vm = virtual && (target ? eligibleModel(exposed, target)?.model
    : exposed.find(model => model.id === gateway.defaultModel) ?? exposed[0]);
  if (virtual && !vm) return groupDetail(unsupported(), 'MODEL_GROUP_VIRTUAL_MISMATCH', { model: target });
  const model = vm ? vm.id : target ?? gateway.defaultModel;
  const routes = (vm ? vm.routes : gateway.routes ?? []).flatMap(route => {
    const provider = route.enabled !== false && readyProvider(gateway, inventory, virtual, route.gatewayId);
    if (!provider) return [];
    const { endpoint } = resolveProviderModelEndpoint({ ...provider, upstreamUrl: provider.upstreamUrl ?? '' }, route.model, gateway.protocol);
    // Virtual routes with no explicit pin use the provider's default or first mapping, even when the request names another model.
    const implicit = vm ? endpoint.defaultModel ?? endpoint.models?.[0]?.id : undefined;
    const fixed = route.model ?? (implicit && (endpoint.models?.find(entry => entry.id === implicit)?.requestModel ?? implicit));
    return [{ route, endpoint, fixed, catalog: inventory.catalogs.get(gatewaySourceKey(provider.id, endpoint.protocol)) }];
  });
  if (!routes.length) return unsupported({ code: 'MODEL_GROUP_NO_READY_ROUTE', params: { model } });
  const different = routes.flatMap(({ route, fixed }) => model && fixed && !matchScore(model, fixed) ? [{ gatewayId: route.gatewayId, model: fixed }] : []);
  if (different.length === routes.length) return virtual
    ? groupDetail({ ...unverified(), matchedModelId: model }, 'MODEL_GROUP_ROUTE_PINNED_DIFF', { model, routes: different })
    : groupDetail(unsupported(), 'MODEL_GROUP_ROUTE_PINNED_MISMATCH', { model, routes: different });

  const matches = routes.flatMap(({ route, endpoint, fixed, catalog }) => {
    if (model && fixed && !matchScore(model, fixed)) return [];
    if (fixed) return [{ route, support: { ...assessCatalog(catalog, fixed, undefined, true), matchedModelId: model } }];
    // Gate filters ordinary routes with a declared list by logical ID, then maps that ID on the selected endpoint.
    const entries = endpoint.models ?? [];
    const declared = endpoint.defaultModel && !entries.some(entry => entry.id === endpoint.defaultModel)
      ? [...entries, { id: endpoint.defaultModel }] : entries;
    const logical = model ?? endpoint.defaultModel ?? entries[0]?.id;
    const mapping = !virtual && logical && declared.length ? eligibleModel(declared, logical)?.model : undefined;
    const support = !virtual && model && entries.length && !mapping ? unsupported()
      : assessGatewayModel(catalog, mapping?.id ?? logical, mapping, undefined, model);
    return [{ route, support: virtual ? { ...support, matchedModelId: model } : support }];
  });
  const best = matches.sort((a, b) => rank[b.support.verdict] - rank[a.support.verdict] || b.support.score - a.support.score)[0].support;
  if (best.verdict === 'unsupported') {
    return matches.find(row => row.support.guardDetail?.code === 'MODEL_GROUP_MODEL_ALIAS')?.support
      ?? groupDetail(unsupported(), 'MODEL_GROUP_NO_MODEL_ROUTE', { model });
  }
  const logical = best.matchedModelId ?? model;
  const aliases = routes.flatMap(({ route, endpoint, fixed }) => {
    const upstream = !fixed && logical && endpoint.models?.find(entry => entry.id === logical)?.requestModel;
    return upstream && model && !matchScore(model, upstream) ? [{ gatewayId: route.gatewayId, model: upstream }] : [];
  });
  if (aliases.length) return { ...best, verdict: 'passthrough-unverified',
    guardDetail: { code: 'MODEL_GROUP_MODEL_ALIAS', params: { model: logical, upstreamModel: aliases[0].model, routes: [...aliases, ...different] } } };
  if (different.length) return groupDetail({ ...best, verdict: 'passthrough-unverified' },
    virtual ? 'MODEL_GROUP_ROUTE_PINNED_DIFF' : 'MODEL_GROUP_MIXED_PINNED_ROUTES', { model, routes: different });
  const alternatives = !virtual && model ? matches.flatMap(({ route, support }) =>
    support.verdict !== 'unsupported' && support.matchedModelId ? [{ gatewayId: route.gatewayId, model: support.matchedModelId }] : []) : [];
  if (new Set(alternatives.map(route => route.model)).size > 1) return { ...best, verdict: 'passthrough-unverified',
    guardDetail: { code: 'MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS', params: { model, upstreamModel: logical, routes: alternatives } } };
  return best;
}

function sameBinding(binding: Binding | undefined, candidate: Pick<SupplyCandidate, keyof Binding>) {
  return binding?.harnessId === candidate.harnessId && (binding?.gatewayId ?? undefined) === candidate.gatewayId
    && (binding?.accountId ?? undefined) === candidate.accountId;
}

export function supplySelection(plan: MarketSupplyPlan) {
  return plan.candidates.find(candidate => candidate.id === plan.selectedCandidateId);
}

export function supplyModel(plan: MarketSupplyPlan) {
  const selected = supplySelection(plan);
  return selected?.gatewayId && plan.targetModel ? selected.matchedModelId ?? plan.targetModel : plan.targetModel;
}

function bindingState(candidate: SupplyCandidate, inventory: SupplyInventory) {
  const harness = inventory.harnesses.harnesses.find(row => row.id === candidate.harnessId);
  const caps = inventory.harnesses.adapters?.find(row => row.targetId === candidate.targetId)?.capabilities;
  const gateway = inventory.gateways.find(row => row.id === candidate.gatewayId);
  const state = (row: GatewayChoiceSource | undefined) => row && [
    row.id, row.diskDigest, row.defaultModel, row.models, getGatewaySupportedProtocols(row).map(protocol =>
      [protocol, row.endpoints?.[protocol]?.defaultModel, row.endpoints?.[protocol]?.models]),
    gatewayAuthorized(row, inventory.gateways),
  ];
  const routeTargets = gateway?.entryKind === 'group'
    ? [...new Set(groupRoutes(gateway).filter(route => route.enabled !== false).map(route => route.gatewayId))]
      .sort().map(id => state(inventory.gateways.find(row => row.id === id))) : undefined;
  return [harness?.targetId, harness?.digest, harness?.granted, caps,
    inventory.accounts.find(row => row.id === candidate.accountId)?.targetId, state(gateway),
    gateway?.routes, gateway?.virtualModels, routeTargets];
}

export function supplyDecision(plan: MarketSupplyPlan, inventory: SupplyInventory) {
  const candidate = supplySelection(plan);
  return [plan.status, plan.targetModel, plan.targetReasoningEffort, plan.keepLocalModelSelected,
    candidate && [candidate.id, candidate.verdict, candidate.confirmed, candidate.guardCode, candidate.guardDetail, candidate.matchedModelId,
      candidate.confirmationId, bindingState(candidate, inventory)]];
}

export function evaluateIdentitySupply(input: SupplyEvaluationInput, inventory: SupplyInventory, signToken: (value: unknown) => string): MarketSupplyPlan {
  const { subjectId, targetModel, targetReasoningEffort, recommendedTargetId, recommendedGatewayId, requiredProtocol, currentBinding, userChoice } = input;
  const keepLocalModelAllowed = input.mode === 'upgrade';
  const keepLocalModelSelected = keepLocalModelAllowed && userChoice?.keepLocalModel === true;
  const candidates: Array<{ candidate: SupplyCandidate; score: number; green: boolean }> = [];
  for (const harness of inventory.harnesses.harnesses) {
    const caps = inventory.harnesses.adapters?.find(adapter => adapter.targetId === harness.targetId)?.capabilities;
    const matchesRecommendedEngine = !recommendedTargetId || recommendedTargetId === harness.targetId;
    const harnessReady = harness.available === true && harness.granted !== false;
    const harnessSupports = harnessReady && (!targetModel || caps?.modelOverride !== false)
      && (!input.requiresSkills || caps?.skills !== false) && (!input.requiresMcp || caps?.mcp !== false)
      && (!targetReasoningEffort || !caps?.reasoningEfforts?.length || caps.reasoningEfforts.includes(targetReasoningEffort));
    const add = (supply: Pick<SupplyCandidate, 'id' | 'mode'> & Partial<SupplyCandidate>, support: Support) => {
      const isCurrentBinding = sameBinding(currentBinding, { ...supply, harnessId: harness.id });
      const { score, ...evidence } = harnessSupports ? support : unsupported({ code: 'SUPPLY_ENGINE_UNAVAILABLE' });
      if (evidence.verdict === 'unsupported' && !isCurrentBinding && supply.gatewayId !== recommendedGatewayId) return;
      const candidate: SupplyCandidate = { ...supply, ...evidence, harnessId: harness.id, harnessName: harness.name, targetId: harness.targetId,
        isCurrentBinding, matchesRecommendedEngine, confirmed: false };
      const sameAuthMode = !input.recommendedAuthMode || input.recommendedAuthMode === supply.authMode;
      const unchanged = input.unchangedModelAndRequirements && isCurrentBinding;
      const green = evidence.verdict !== 'unsupported' && (unchanged || matchesRecommendedEngine && sameAuthMode
        && evidence.verdict === 'supported-live' && (input.mode === 'install' || isCurrentBinding));
      if (!green && candidate.verdict !== 'unsupported') {
        candidate.confirmationId = signToken(['supply', subjectId, input.targetCommit, candidate.id, targetModel, targetReasoningEffort,
          requiredProtocol, bindingState(candidate, inventory), candidate.verdict, candidate.matchedModelId, candidate.guardDetail]);
      }
      candidate.confirmed = green || (candidate.confirmationId !== undefined && input.confirmations?.includes(candidate.confirmationId) === true);
      candidates.push({ candidate, score, green: Boolean(green) });
    };
    const localSupport = (accountId?: string) => {
      if (requiredProtocol) return unsupported({ code: 'SUPPLY_GATEWAY_REQUIRED', params: { protocol: requiredProtocol } });
      const support = assessCatalog(inventory.catalogs.get(harnessSourceKey(harness.id, accountId)), targetModel, targetReasoningEffort);
      return support.verdict === 'passthrough-unverified'
        ? { ...support, guardDetail: { code: 'SUPPLY_LOGIN_UNVERIFIED' } as const } : support;
    };
    add({ id: `native:${harness.id}`, mode: 'native' }, localSupport());
    const accounts = inventory.accounts.filter(account => account.targetId === harness.targetId);
    for (const account of accounts) {
      if (caps?.identityLogin !== true) continue;
      add({ id: `account:${harness.id}:${account.id}`, mode: 'account', accountId: account.id, accountLabel: account.accountLabel ?? account.label },
        localSupport(account.id));
    }
    for (const gateway of inventory.gateways) {
      const protocols = getGatewaySupportedProtocols(gateway);
      const compatible = protocols.filter(protocol => caps?.supportedModelProtocols?.includes(protocol)
        && (!requiredProtocol || requiredProtocol === protocol));
      const provider = { ...gateway, upstreamUrl: gateway.upstreamUrl ?? '' };
      const mapped = gateway.entryKind !== 'group' && targetModel
        ? eligibleModel(collectProviderModels(provider), targetModel)?.model : undefined;
      const protocol = (mapped ? compatible.find(p => mapped.protocols.includes(p)) : undefined) ?? compatible[0] ?? gateway.protocol;
      const usable = compatible.length > 0;
      const endpoint = gateway.entryKind !== 'group' ? resolveProviderModelEndpoint(provider, mapped?.id ?? targetModel, protocol).endpoint : undefined;
      const logical = mapped?.id ?? targetModel ?? endpoint?.defaultModel ?? endpoint?.models?.[0]?.id;
      const mapping = endpoint?.models?.find(row => row.id === logical) ?? (mapped?.id && endpoint?.defaultModel === mapped.id ? { id: mapped.id } : undefined);
      const support = !usable ? unsupported({ code: 'SUPPLY_PROTOCOL_MISMATCH', params: { protocol: requiredProtocol ?? protocol } })
        : gateway.entryKind === 'group' ? evaluateModelGroupSupport(gateway, targetModel, inventory)
        : !gatewayAuthorized(gateway) ? unsupported({ code: 'SUPPLY_GATEWAY_NOT_READY' })
        : assessGatewayModel(inventory.catalogs.get(gatewaySourceKey(gateway.id, endpoint?.protocol ?? protocol)),
          logical, mapping, targetReasoningEffort, targetModel);
      add({ id: `gateway:${harness.id}:${gateway.id}:${protocol}`, mode: 'gateway', gatewayId: gateway.id, gatewayName: gateway.name,
        gatewayEntryKind: gateway.entryKind ?? 'provider', authMode: gatewayAuthMode(gateway), protocol }, support);
    }
  }

  candidates.sort((a, b) => {
    const x = a.candidate, y = b.candidate;
    const current = (c: SupplyCandidate) => Number(c.isCurrentBinding && c.verdict !== 'unsupported');
    const recommended = (c: SupplyCandidate) => Number(!!recommendedGatewayId && c.gatewayId === recommendedGatewayId);
    return current(y) - current(x) || rank[y.verdict] - rank[x.verdict] || recommended(y) - recommended(x) || b.score - a.score
      || Number(y.matchesRecommendedEngine) - Number(x.matchesRecommendedEngine) || x.id.localeCompare(y.id);
  });
  const requested = (candidate: SupplyCandidate) => (!userChoice?.candidateId || userChoice.candidateId === candidate.id)
    && (userChoice?.harnessId === undefined || userChoice.harnessId === candidate.harnessId)
    && (userChoice?.gatewayId === undefined || (userChoice.gatewayId ?? undefined) === candidate.gatewayId)
    && (userChoice?.accountId === undefined || (userChoice.accountId ?? undefined) === candidate.accountId);
  const unchanged = input.unchangedModelAndRequirements && !userChoice?.candidateId
    && userChoice?.harnessId === undefined && userChoice?.gatewayId === undefined && userChoice?.accountId === undefined;
  const current = candidates.find(row => row.candidate.isCurrentBinding)?.candidate;
  const selected = keepLocalModelSelected || unchanged ? candidates.find(row => row.candidate.isCurrentBinding)
    : candidates.find(row => row.candidate.verdict !== 'unsupported' && requested(row.candidate));
  const status = keepLocalModelSelected || unchanged || selected?.green ? 'green-reuse' : selected ? 'confirm-degraded' : 'no-supply';
  const guard = selected?.candidate.guardCode ?? current?.guardCode;
  return {
    subjectId, targetModel, targetReasoningEffort, recommendedTargetId, requiredProtocol, status, guardCode: guard,
    selectedCandidateId: selected?.candidate.id, keepLocalModelAllowed, keepLocalModelSelected,
    summaryMessage: keepLocalModelSelected ? 'Keep the local model and its supply.'
      : status === 'green-reuse' ? 'The selected supply is compatible.'
      : status === 'confirm-degraded' ? 'Confirm the selected model supply to continue.'
      : 'Configure a compatible engine or gateway and refresh.',
    candidates: candidates.map(row => row.candidate), refreshSummary: inventory.summary,
  };
}

export function supplyReady(plan: MarketSupplyPlan) {
  return plan.status === 'green-reuse' || plan.status === 'confirm-degraded' && supplySelection(plan)?.confirmed === true;
}
