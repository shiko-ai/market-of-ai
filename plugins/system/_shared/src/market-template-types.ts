import type { MarketIssue, MarketPin, MarketReview } from './market-install-contract.js';
import type { IdentityBase, IdentityInstanceReceipt } from './market-identity-types.js';
import type { McpValue } from './market-mcp-types.js';
import type { MarketSupplyRefreshSummary, DependencyChoice, DependencyDelta } from './market-supply-types.js';

export const templateTypes = ['group_template', 'secretary_template', 'provider_preset'] as const;
export type TemplateType = typeof templateTypes[number];
export const templateLabels = { group_template: '项目组模板', secretary_template: '秘书模板', provider_preset: '供应商预设' } as const;
export const templatePaths = { group_template: 'group-templates', secretary_template: 'secretary-templates', provider_preset: 'provider-presets' } as const;

const common = ['name', 'description', 'categories', 'tags'];
export const templateFields = {
  group_template: [...common, 'leadMemberId', 'rules', 'members', 'sharedTools', 'leadDispatchOnly', 'allowNonLeadSecretaryContact', 'fallback', 'patrol', 'idleWatch', 'orgChart'],
  secretary_template: [...common, 'identity', 'fallbackIdentities', 'bio', 'soul', 'memory', 'avatar', 'dispatchOnly', 'patrolIntervalMinutes', 'recommendedGovernance'],
  provider_preset: [...common, 'supportedProtocols', 'defaultUpstreamUrl', 'protocolUpstreamUrls', 'defaultAuthMode', 'defaultModel', 'models', 'capabilities'],
};
export const templateEntries = { group_template: 'group', secretary_template: 'secretary', provider_preset: 'preset' } as const;
export const templateTargets = { group_template: 'group-template', secretary_template: 'secretary', provider_preset: 'gateway' } as const;
export const templateDraftFields = {
  group_template: ['categories', 'tags'],
  secretary_template: ['description', 'categories', 'memory'],
  provider_preset: templateFields.provider_preset,
};
export const providerCapabilities = ['listModels', 'queryQuota', 'classifyError'] as const;
export const providerProtocols = ['openai-chat', 'openai-responses', 'anthropic-messages'] as const;

export interface TemplateInstanceReceipt extends IdentityInstanceReceipt {
  resourceType: TemplateType;
  bindings?: Record<string, string>;
}
export type TemplateInstanceView = Omit<TemplateInstanceReceipt, 'bindings'>;
export const templateReceiptKey = (type: TemplateType, id: string) => `${type}/${id}`;

export interface TemplateCopy { resourceType: TemplateType; localId: string }
export interface TemplateMergeRequest extends TemplateCopy {
  target: MarketPin;
  forceRefresh?: boolean;
  choices?: Record<string, 'keep-local' | 'use-upstream'>;
  dependencyOptions?: Record<string, DependencyChoice>;
  confirmations?: string[];
}
export interface TemplateMergeApply extends TemplateMergeRequest {
  previewId: string;
}
export interface TemplateMergeResult {
  instance: TemplateInstanceView;
  warning?: { code: string };
}
export interface TemplateMergePreview {
  localId: string;
  base: IdentityBase;
  target: MarketPin;
  status: 'fast-forward' | 'three-way';
  previewId: string;
  fields: TemplateMergeField[];
  ready: boolean;
  dependencyDeltas: DependencyDelta[];
  reviews: MarketReview[];
  issues: MarketIssue[];
  supplyRefresh?: MarketSupplyRefreshSummary;
}
export interface TemplateMergeField {
  id: string;
  path: string[];
  base: McpValue;
  local: McpValue;
  upstream: McpValue;
  kind: 'local' | 'upstream' | 'conflict';
}
export interface TemplateFieldChange { path: [string]; before: McpValue; after: McpValue }
export interface TemplateContributionPreview {
  localId: string;
  previewId: string;
  changes: Array<TemplateFieldChange & { id: string; selectable: boolean }>;
}
export interface TemplateContribution {
  schema: 'shiko-template-contribution-v1';
  resource_type: TemplateType;
  market_id: string;
  local_id: string;
  base: IdentityBase;
  changes: TemplateFieldChange[];
}
