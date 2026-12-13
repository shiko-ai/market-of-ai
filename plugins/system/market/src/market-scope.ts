import { isMarketCaller, MARKET_PLUGIN_ID, type MarketPage, type RpcCallContext } from '@vortex-of-ai/ai-law-contracts';
import type { MarketPackageType } from '@shiko-ai/system-shared';

const tools = ['skill', 'mcp'] as const;
const peopleDependencies = [...tools, 'identity_template', 'provider_preset'] as const;
const presets = ['provider_preset'] as const;
export const marketPolicies: Record<MarketPage, { root: readonly MarketPackageType[]; effects: readonly MarketPackageType[] }> = {
  hand: { root: tools, effects: tools },
  secretary: { root: ['secretary_template', 'channel'], effects: [...peopleDependencies, 'secretary_template', 'channel'] },
  templates: { root: ['group_template'], effects: [...peopleDependencies, 'group_template'] },
  gate: { root: presets, effects: presets },
  harness: { root: ['harness_adapter'], effects: ['harness_adapter'] },
  identity: { root: ['identity_template'], effects: peopleDependencies },
};

export function marketCallerAccess(caller: RpcCallContext | undefined) {
  if (!caller) return false;
  if (caller.marketCaller) return isMarketCaller(caller);
  return caller.callerKind === 'host' || (caller.callerKind === 'ui' && caller.callerId === MARKET_PLUGIN_ID);
}

export function marketReadAccess(caller: RpcCallContext | undefined) {
  return marketCallerAccess(caller) || caller?.callerKind === 'plugin' && caller.callerPrivileges?.includes('groups') === true;
}
