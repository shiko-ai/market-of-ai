import { checkId, gatewayDestinationDigest, getGatewaySupportedProtocols, object, validateGateway, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketAuthMode, MarketPreviewPackage, MarketProtocol, MarketResourceRef } from '@shiko-ai/system-shared';
import type { MarketInstallPlan } from './market-install.js';
import { documentDifferences, error, gatewayAuthorized, text, type GatewayChoiceSource } from '@shiko-ai/system-shared';

export interface SubscriptionTarget { targetId: string; displayName: string; baseUrl: string; protocols: MarketProtocol[] }

function protocol(value: unknown): MarketProtocol {
  if (value !== 'openai-chat' && value !== 'openai-responses' && value !== 'anthropic-messages') {
    throw error('GATEWAY_PROTOCOL_MISMATCH', '网关预设声明了不支持的协议。');
  }
  return value;
}

function prepareGateway(plan: MarketInstallPlan, pkg: MarketPreviewPackage, id: string, document: Document, apiKey?: string, verifyRoutes = false) {
  const target: MarketResourceRef = { kind: 'gateway', id };
  plan.claim(pkg, target);
  const native = validateGateway(id, document);
  const next = native.document, diskDigest = gatewayDestinationDigest(native);
  const current = plan.gatewayRows.find(gateway => gateway.id === id);
  const revision = current ? current.diskDigest ?? id : null;
  const action = plan.change(pkg, target, revision, documentDifferences(current?.document, next), next, false);
  if (action === 'replace') {
    // Changes on an existing gateway can invalidate its credentials and active endpoints.
    plan.issue(pkg, 'GATEWAY_ID_OCCUPIED', '同名网关配置不同。请选择另一个本机 ID，或在网关管理中调整。', 'localId');
    return;
  }
  if (action === 'reuse') {
    if (apiKey) plan.issue(pkg, 'GATEWAY_KEY_USE_OWNER', '此网关已存在，请在万径通AI修改它的凭据。', 'apiKey');
    return;
  }
  plan.addResource(native);
  const row: GatewayChoiceSource = {
    id, name: native.name, protocol: native.protocol, authMode: (document.authMode as MarketAuthMode | undefined) ?? 'none',
    entryKind: document.entryKind === 'group' ? 'group' : 'provider', configConfirmed: true,
    apiKeyConfigured: Boolean(apiKey), subscriptionAuthorized: false, document: next, diskDigest,
    defaultModel: native.defaultModel,
    ...(native.entryKind !== 'group' && { models: native.models, endpoints: native.endpoints, upstreamUrl: native.upstreamUrl }),
    routes: document.routes as GatewayChoiceSource['routes'],
  };
  plan.gatewayRows.push(row);
  plan.mutations.push(async tx => {
    if (verifyRoutes) {
      const result = await plan.callGate<{ ok: boolean; groupResults?: Array<{ ok: boolean; gatewayId: string; errorCode?: string }> }>(
        'market.gateways.verifyRoutes', { id, document: next, requireChatCompletion: native.protocol === 'openai-chat' },
      );
      if (!result.ok || !result.groupResults?.length || result.groupResults.some(route => !route.ok)) {
        const failures = result.groupResults?.filter(route => !route.ok).map(route => `${route.gatewayId} (${route.errorCode ?? '验证失败'})`);
        throw error('ROUTE_PROBE_FAILED', `无法验证模型组 ${id} 的路线${failures?.length ? ' · ' + failures.join('、') : ''}。`);
      }
    }
    const applied = await plan.callGate<{ document: Document }>('market.gateways.create', { id, document: next, ...(apiKey ? { apiKey } : {}) });
    tx.defer(() => plan.callGate('market.gateways.rollback', { id, expectedDocument: applied.document }));
  });
}

function provider(plan: MarketInstallPlan, pkg: MarketPreviewPackage, document: Document, id: string) {
  const raw = document.supportedProtocols;
  if (!Array.isArray(raw) || !raw.length) throw error('INVALID_PACKAGE_ENTRY', '供应商预设缺少支持的协议。');
  const protocols = raw.map(protocol);
  const defaultAuth = document.defaultAuthMode;
  if (defaultAuth !== 'api-key' && defaultAuth !== 'subscription' && defaultAuth !== 'none') throw error('INVALID_PACKAGE_ENTRY', '供应商预设缺少有效认证方式。');
  const subscriptions = plan.subscriptionTargets.filter(target => target.protocols.some(value => protocols.includes(value)));
  const authModes: MarketAuthMode[] = ['api-key', 'none', ...(subscriptions.length ? ['subscription' as const] : [])];
  const selection = plan.options.providers?.[pkg.id];
  const authMode = selection?.authMode ?? defaultAuth;
  const subscription = subscriptions.find(row => row.targetId === selection?.subscriptionTarget);
  const nextProtocol = selection?.protocol ?? (authMode === 'subscription' && subscription
    ? subscription.protocols.find(value => protocols.includes(value)) ?? protocols[0] : protocols[0]);
  const upstream = text(selection?.upstreamUrl) ?? (authMode === 'subscription' ? subscription?.baseUrl : text(document.defaultUpstreamUrl));
  const defaultModel = text(selection?.defaultModel);
  plan.providerSelections[pkg.id] = { protocol: nextProtocol, upstreamUrl: upstream, authMode,
    subscriptionTarget: authMode === 'subscription' ? selection?.subscriptionTarget : undefined, defaultModel };
  pkg.provider = { supportedProtocols: protocols, defaultProtocol: protocols[0], defaultUpstreamUrl: text(document.defaultUpstreamUrl),
    defaultAuthMode: defaultAuth, authModes, subscriptionTargets: subscriptions.map(row => ({ id: row.targetId, name: row.displayName })) };
  if (!protocols.includes(nextProtocol)) {
    plan.issue(pkg, 'GATEWAY_PROTOCOL_MISMATCH', '请选择预设支持的网关协议。', 'protocol');
    return;
  }
  if (authMode === 'subscription' && (!subscription || !subscription.protocols.includes(nextProtocol))) {
    plan.issue(pkg, 'SUBSCRIPTION_TARGET_REQUIRED', '请选择支持当前协议的订阅目标。', 'subscriptionTarget');
    return;
  }
  if (!upstream) {
    plan.issue(pkg, 'UPSTREAM_URL_REQUIRED', '请填写网关上游地址。', 'upstreamUrl');
    return;
  }
  const name = text(document.name) ?? pkg.name;
  const next = {
    specVersion: '1', name, protocol: nextProtocol, upstreamUrl: upstream, authMode,
    ...(authMode === 'subscription' ? { subscriptionTarget: subscription!.targetId } : { adapter: checkId(document.id) }),
    ...(authMode === 'api-key' ? { authHeader: document.defaultAuthHeader, authPrefix: document.defaultAuthPrefix } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  };
  pkg.defaultGatewayId = id;
  prepareGateway(plan, pkg, id, JSON.parse(JSON.stringify(next)) as Document, authMode === 'api-key' ? text(selection?.apiKey) : undefined);
}

function modelGroups(plan: MarketInstallPlan, pkg: MarketPreviewPackage, document: Document, local: string) {
  if (!Array.isArray(document.tiers) || !document.tiers.length) throw error('INVALID_PACKAGE_ENTRY', '模型预设缺少档位。');
  const selected = plan.options.routes?.[pkg.id];
  const tiers = document.tiers.map(value => {
    const tier = object(value, 'model tier');
    if (!Array.isArray(tier.routes) || !tier.routes.length) throw error('INVALID_PACKAGE_ENTRY', '模型预设档位缺少路线。');
    const id = checkId(tier.id), name = text(tier.name) ?? id;
    const routes = tier.routes.map(value => {
      const row = object(value, 'preset route'), model = text(row.model);
      if (!model) throw error('INVALID_PACKAGE_ENTRY', '模型预设路线缺少模型标识。');
      return { provider: checkId(row.provider), model };
    });
    return { id, name, protocol: protocol(tier.protocol), routes };
  });
  pkg.tiers = tiers;
  const explicitLocal = plan.options.localIds?.[pkg.id];
  for (const [index, tier] of tiers.entries()) {
    const id = checkId(explicitLocal ? `${local}-${tier.id}` : plan.savedTarget(pkg.id, index) ?? tier.id);
    if (tier.name === document.default_tier || tier.id === document.default_tier) pkg.defaultGatewayId = id;
    const seen = new Set<string>();
    const routes = tier.routes.map(route => {
      const gatewayId = selected?.[tier.id]?.[route.provider];
      const gate = plan.gatewayRows.find(gateway => gateway.id === gatewayId);
      const field = `routes.${tier.id}.${route.provider}`;
      const bad = (code: string, message: string) => {
        plan.issue(pkg, code, `${tier.name} · ${route.provider} · ${message}`, field);
        return undefined;
      };
      if (!gate) return bad('ROUTE_TARGET_REQUIRED', '请选择一个本机供应商');
      if (gate.entryKind === 'group' || !getGatewaySupportedProtocols(gate).includes(tier.protocol))
        return bad('ROUTE_PROTOCOL_MISMATCH', `需要支持 ${tier.protocol} 的供应商`);
      if (seen.has(gate.id)) return bad('ROUTE_DUPLICATE_GATEWAY', '同一档位须绑定独立的供应商');
      if (!gatewayAuthorized(gate, plan.gatewayRows)) return bad('GATEWAY_AUTH_REQUIRED', '供应商需要完成认证或确认');
      seen.add(gate.id);
      plan.states.push([gate.id, gate.diskDigest, true]);
      return { gatewayId: gate.id, model: route.model };
    });
    if (routes.some(route => !route)) continue;
    prepareGateway(plan, pkg, id, { specVersion: '1', name: `${text(document.name) ?? pkg.name} · ${tier.name}`,
      entryKind: 'group', protocol: tier.protocol, strategy: 'priority', defaultModel: tier.routes[0].model, routes }, undefined, true);
  }
  if (!pkg.defaultGatewayId) plan.issue(pkg, 'INVALID_DEFAULT_TIER', '模型预设默认档位不存在。');
}

export function preparePreset(plan: MarketInstallPlan, pkg: MarketPreviewPackage, document: Document, id: string) {
  if (document.tiers !== undefined) modelGroups(plan, pkg, document, id);
  else provider(plan, pkg, document, id);
}
