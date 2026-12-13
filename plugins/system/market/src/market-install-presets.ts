import { checkId, object, validateGateway, type Document } from '@vortex-of-ai/ai-scroll-spec';
import type { MarketAuthMode, MarketPreviewPackage, MarketProtocol, MarketResourceRef } from '@shiko-ai/system-shared';
import type { MarketInstallPlan } from './market-install-plan.js';
import { error, fields, localSlug, text, type GatewayChoiceSource } from '@shiko-ai/system-shared';

export interface SubscriptionTarget { targetId: string; displayName: string; baseUrl: string; protocols: MarketProtocol[] }

function protocol(value: unknown): MarketProtocol {
  if (value !== 'openai-chat' && value !== 'openai-responses' && value !== 'anthropic-messages') {
    throw error('GATEWAY_PROTOCOL_MISMATCH', '网关预设声明了不支持的协议。');
  }
  return value;
}

type RouteChoice = { slotKey: string; gatewayId: string; model: string };
async function routeIssues(plan: MarketInstallPlan, protocol: MarketProtocol, routes: RouteChoice[]) {
  const { issues } = await plan.host.callCapability<{ issues: Array<{ slotKey: string; gatewayId: string; code: string }> }>(
    'gateway', 'market.gateways.validateRoutes', { protocol, routes });
  return issues;
}

async function prepareGateway(plan: MarketInstallPlan, pkg: MarketPreviewPackage, id: string, document: Document, apiKey?: string,
  tier?: { id: string; routes: RouteChoice[]; target: (base: string) => string }) {
  const target: MarketResourceRef = { kind: 'gateway', id };
  const current = plan.gatewayRows.find(gateway => gateway.id === id);
  const occupied = async (candidate: string) => plan.gatewayRows.some(row => row.id === (tier?.target(candidate) ?? candidate));
  if (current) {
    await plan.placeGateway(pkg, target, current, occupied, tier ? localSlug(pkg.id) : id, async () => undefined, {});
    return;
  }
  const native = validateGateway(id, document), next = native.document;
  if (tier && !tier.routes.some(route => plan.plannedGateways.has(route.gatewayId))) {
    for (const issue of await routeIssues(plan, native.protocol, tier.routes)) {
      plan.issue(pkg, issue.code, '路线 ' + issue.gatewayId + ' 不可用：' + issue.code, 'routes.' + tier.id + '.' + issue.slotKey);
    }
  }
  await plan.placeGateway(pkg, target, undefined, occupied, id, async () => {
    if (tier) {
      const [issue] = await routeIssues(plan, native.protocol, tier.routes);
      if (issue) throw error(issue.code, '路线 ' + issue.gatewayId + ' 不可用：' + issue.code);
    }
    return plan.host.callCapability('gateway', 'market.gateways.create', { id, document: next, ...(apiKey ? { apiKey } : {}) });
  }, next);
  const row: GatewayChoiceSource = { id, name: native.name, protocol: native.protocol,
    authMode: (document.authMode as MarketAuthMode | undefined) ?? 'none',
    entryKind: document.entryKind === 'group' ? 'group' : 'provider', configConfirmed: true,
    apiKeyConfigured: Boolean(apiKey), subscriptionAuthorized: false, document: next,
    routes: document.routes as GatewayChoiceSource['routes'], endpoints: native.entryKind === 'group' ? undefined : native.endpoints };
  plan.gatewayRows.push(row);
}

async function provider(plan: MarketInstallPlan, pkg: MarketPreviewPackage, document: Document, id: string) {
  const raw = document.supportedProtocols;
  if (!Array.isArray(raw) || !raw.length) throw error('INVALID_PACKAGE_ENTRY', '供应商预设缺少支持的协议。');
  const protocols = raw.map(protocol);
  const defaultAuth = document.defaultAuthMode;
  if (defaultAuth !== 'api-key' && defaultAuth !== 'subscription' && defaultAuth !== 'none') throw error('INVALID_PACKAGE_ENTRY', '供应商预设缺少有效认证方式。');
  const subscriptions = plan.subscriptionTargets.filter(target => target.protocols.some(value => protocols.includes(value)));
  const authModes: MarketAuthMode[] = ['api-key', 'none', ...(subscriptions.length ? ['subscription' as const] : [])];
  const selection = plan.options.providers?.[pkg.id];
  pkg.defaultGatewayId = id;
  const current = plan.gatewayRows.find(row => row.id === id);
  if (current) {
    await plan.placeGateway(pkg, { kind: 'gateway', id }, current, async candidate => plan.gatewayRows.some(row => row.id === candidate),
      id, async () => undefined, {});
    return;
  }
  const authMode = selection?.authMode ?? defaultAuth;
  const subscription = subscriptions.find(row => row.targetId === selection?.subscriptionTarget);
  const nextProtocol = selection?.protocol ?? (authMode === 'subscription' && subscription
    ? subscription.protocols.find(value => protocols.includes(value)) ?? protocols[0] : protocols[0]);
  const urls = fields(document.protocolUpstreamUrls);
  const upstream = text(selection?.upstreamUrl) ?? (authMode === 'subscription' ? subscription?.baseUrl
    : text(urls[nextProtocol]) ?? text(document.defaultUpstreamUrl));
  const defaultModel = text(selection?.defaultModel ?? document.defaultModel);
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
  const endpoints = authMode === 'subscription' ? undefined : Object.fromEntries(protocols.flatMap(protocol => {
    const url = text(urls[protocol]);
    return protocol !== nextProtocol && url ? [[protocol, { upstreamUrl: url }]] : [];
  }));
  const next = {
    specVersion: '1', name, protocol: nextProtocol, upstreamUrl: upstream, authMode,
    ...(authMode === 'subscription' ? { subscriptionTarget: subscription!.targetId } : { adapter: checkId(document.id) }),
    ...(authMode === 'api-key' ? { authHeader: document.defaultAuthHeader, authPrefix: document.defaultAuthPrefix } : {}),
    ...(defaultModel ? { defaultModel } : {}),
    ...(Array.isArray(document.models) && document.models.length ? { models: document.models } : {}),
    ...(endpoints && Object.keys(endpoints).length ? { endpoints } : {}),
  };
  await prepareGateway(plan, pkg, id, JSON.parse(JSON.stringify(next)) as Document, authMode === 'api-key' ? text(selection?.apiKey) : undefined);
}

async function modelGroups(plan: MarketInstallPlan, pkg: MarketPreviewPackage, document: Document, local: string) {
  if (!Array.isArray(document.tiers) || !document.tiers.length) throw error('INVALID_PACKAGE_ENTRY', '模型预设缺少档位。');
  const installed = plan.state.packages[pkg.id];
  const selected = plan.options.routes?.[pkg.id] ?? installed?.choices?.routes;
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
  for (const tier of tiers) {
    const target = (base: string) => checkId(base.slice(0, 63 - tier.id.length).replace(/-+$/, '') + '-' + tier.id);
    const id = explicitLocal ? target(local) : tier.id;
    if (tier.name === document.default_tier || tier.id === document.default_tier) pkg.defaultGatewayId = id;
    const current = plan.gatewayRows.find(row => row.id === id);
    if (current) {
      await prepareGateway(plan, pkg, id, {}, undefined, { id: tier.id, routes: [], target });
      continue;
    }
    const routes = tier.routes.map(route => {
      const gatewayId = selected?.[tier.id]?.[route.provider];
      const field = `routes.${tier.id}.${route.provider}`;
      if (!gatewayId) {
        plan.issue(pkg, 'ROUTE_TARGET_REQUIRED', `${tier.name} · ${route.provider} · 请选择本机供应商`, field);
        return undefined;
      }
      return { slotKey: route.provider, gatewayId, model: route.model };
    });
    const bindings = routes.filter(route => route !== undefined);
    if (bindings.length !== routes.length) continue;
    await prepareGateway(plan, pkg, id, { specVersion: '1', name: `${text(document.name) ?? pkg.name} · ${tier.name}`,
      entryKind: 'group', protocol: tier.protocol, strategy: 'priority', defaultModel: tier.routes[0].model,
      routes: bindings.map(({ gatewayId, model }) => ({ gatewayId, model })) }, undefined, { id: tier.id, routes: bindings, target });
  }
  if (!pkg.defaultGatewayId) plan.issue(pkg, 'INVALID_DEFAULT_TIER', '模型预设默认档位不存在。');
}

export function preparePreset(plan: MarketInstallPlan, pkg: MarketPreviewPackage, document: Document) {
  const prior = plan.state.packages[pkg.id];
  const explicit = plan.options.localIds?.[pkg.id];
  const live = prior?.targets.filter(target => target.kind === 'gateway' && plan.gatewayRows.some(row => row.id === target.id)) ?? [];
  if (prior?.version !== pkg.version && live.length && (!explicit || live.some(target => target.id === explicit))) {
    pkg.defaultGatewayId = live.find(target => target.id === prior?.choices?.defaultGatewayId)?.id ?? live[0].id;
    for (const ref of live) {
      plan.claim(pkg, ref);
      plan.change(pkg, ref, 'reuse');
      plan.step(pkg, ref, 'reuse', prior?.version);
    }
    return;
  }
  const id = checkId(explicit ?? prior?.targets[0]?.id ?? localSlug(pkg.id));
  return document.tiers !== undefined ? modelGroups(plan, pkg, document, id) : provider(plan, pkg, document, id);
}
