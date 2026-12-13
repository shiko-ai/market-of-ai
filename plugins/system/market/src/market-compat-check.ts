import type { HarnessCapabilities, PluginHostBridge } from '@vortex-of-ai/ai-law-contracts';
import type {
  CanRunModelResult, IdentityReferencesView, MarketCompatFieldCheck, MarketProtocol, MarketUpgradeCompatibility,
} from '@shiko-ai/system-shared';
import type { IdentityBindings } from './market-resource-adapters.js';

export type AdapterCapabilities = HarnessCapabilities & { models?: readonly (string | { id: string })[] };
export const modelFields = ['model', 'reasoningEffort'] as const;
export type ModelField = typeof modelFields[number];

export async function checkModel(host: PluginHostBridge, currentValue: string | undefined, targetValue: string | undefined,
  caps: AdapterCapabilities | undefined, bindings: IdentityBindings, protocols?: readonly MarketProtocol[]): Promise<MarketUpgradeCompatibility['model']> {
  if (!targetValue) return { status: 'supported', reasonCode: 'MODEL_CLEARED', currentValue, targetValue };
  const gatewayId = bindings.gateway;
  let result: CanRunModelResult;
  if (gatewayId) {
    const unavailable = { status: 'unknown', reasonCode: 'GATEWAY_CHECK_UNAVAILABLE' } as const;
    if (!protocols) result = unavailable;
    else if (!protocols.length) result = { status: 'unsupported', reasonCode: 'GATEWAY_PROTOCOL_MISMATCH' };
    else {
      const responses = await Promise.all(protocols.map(async protocol => {
        const response = await host.callCapability<CanRunModelResult>('gateway', 'gateways.canRunModel',
          { gatewayId, modelId: targetValue, protocol }).catch(() => undefined);
        return response && ['supported', 'unsupported', 'unknown'].includes(response.status) ? response : unavailable;
      }));
      result = responses.find(row => row.status === 'supported') ?? responses.find(row => row.status === 'unknown') ?? responses[0];
    }
  } else if (caps?.modelOverride === false) {
    result = { status: 'unsupported', reasonCode: 'HARNESS_MODEL_OVERRIDE_UNSUPPORTED' };
  } else if (caps?.models?.length) {
    const found = caps.models.some(model => (typeof model === 'string' ? model : model.id) === targetValue);
    result = { status: found ? 'supported' : 'unsupported', reasonCode: found ? 'HARNESS_MODEL_MATCH' : 'HARNESS_MODEL_MISS' };
  } else {
    result = { status: 'unknown', reasonCode: 'HARNESS_MODELS_UNDECLARED' };
  }
  return { ...result, gatewayId, currentValue, targetValue,
    message: result.status === 'unsupported' ? (gatewayId
      ? `网关「${result.gatewayName ?? gatewayId}」不支持模型「${targetValue}」。`
      : `当前引擎不支持模型「${targetValue}」。`)
      : result.status === 'unknown' ? `无法确认当前绑定是否支持模型「${targetValue}」。` : undefined };
}

export function checkReasoningEffort(currentValue: string | undefined, targetValue: string | undefined,
  caps?: AdapterCapabilities): MarketCompatFieldCheck & { supportedValues?: string[] } {
  if (!targetValue) return { status: 'supported', reasonCode: 'REASONING_EFFORT_CLEARED', currentValue, targetValue };
  const supportedValues = caps?.reasoningEfforts;
  if (!supportedValues?.length) return { status: 'unknown', reasonCode: 'HARNESS_REASONING_EFFORTS_UNDECLARED', currentValue, targetValue,
    message: '当前引擎未声明可选推理强度。' };
  const supported = supportedValues.includes(targetValue);
  return { status: supported ? 'supported' : 'unsupported', reasonCode: supported ? 'HARNESS_REASONING_EFFORT_MATCH' : 'HARNESS_REASONING_EFFORT_MISS',
    currentValue, targetValue, supportedValues: [...supportedValues],
    message: supported ? undefined : `当前引擎不支持推理强度「${targetValue}」。` };
}

export async function identityReferences(host: PluginHostBridge, localId: string): Promise<IdentityReferencesView> {
  try {
    const response = await host.callCapability<unknown>('shiko.core', 'identities.references', { identity: localId }, { pluginId: 'vortex.core' });
    const source = response as { items?: unknown; references?: unknown; available?: unknown } | null;
    const rows = Array.isArray(source) ? source : source?.items ?? source?.references;
    if (source?.available === false || !Array.isArray(rows)) return { available: false, items: [] };
    const items: IdentityReferencesView['items'] = rows.flatMap(value => {
      if (!value || typeof value !== 'object' || typeof value.label !== 'string' || !value.label.trim()) return [];
      const kinds = ['group-member', 'group-fallback', 'secretary', 'secretary-fallback'] as const;
      const kind: IdentityReferencesView['items'][number]['kind'] = kinds.find(kind => kind === value.kind) ?? 'other';
      return [{ kind, label: value.label, ...(typeof value.seatName === 'string' ? { seatName: value.seatName } : {}) }];
    });
    return { available: true, items };
  } catch {
    return { available: false, items: [] };
  }
}
