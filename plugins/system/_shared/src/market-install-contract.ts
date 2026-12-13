import type { MarketCardProfile } from './market-card-profile.js';
import type { SkillFork, SkillInstanceReceipt, SkillUpstream } from './market-skill-types.js';
import type { McpInstanceReceipt, McpUpstream } from './market-mcp-types.js';
import type { IdentityInstanceReceipt } from './market-identity-types.js';
import type { TemplateInstanceView } from './market-template-types.js';

export type MarketPackageType = 'skill' | 'mcp' | 'identity_template' | 'group_template' | 'secretary_template'
  | 'provider_preset' | 'harness_adapter' | 'channel';

export interface MarketPin { id: string; version: string; commit: string }
export const assessmentSubjectTypes = ['secretary', 'identity', 'team'] as const;
export type AssessmentSubjectType = (typeof assessmentSubjectTypes)[number];
export const assessmentManifestType = { secretary: 'secretary_template', identity: 'identity_template', team: 'group_template' } as const;
export function assessmentSubjectType(id: string): AssessmentSubjectType | undefined {
  const prefix = /^(secretary|identity|group)-templates\/[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.exec(id)?.[1];
  if (prefix === 'group') return 'team';
  if (prefix === 'secretary' || prefix === 'identity') return prefix;
}

export interface MarketRevocationNotice {
  severity: 'advisory' | 'yank' | 'critical';
  reason: string;
  fixedVersion?: string;
}

export interface MarketRelease {
  id: string;
  version: string;
  commit_sha: string;
  content_sha256: string;
  source?: 'official' | 'community';
  upstream?: SkillUpstream | McpUpstream;
  forked_from?: SkillFork;
  revocation?: MarketRevocationNotice;
  dependency_lock: Array<Pick<MarketRelease, 'id' | 'version' | 'commit_sha' | 'content_sha256'>>;
}

export interface MarketCatalogItem extends Omit<MarketRelease, 'upstream'> {
  type: MarketPackageType;
  market_group: string;
  name: string;
  summary: string;
  source: 'official' | 'community';
  owner_github?: string;
  upstream?: unknown;
  categories?: string[];
  tags?: string[];
  compat?: Record<string, unknown>;
  card_profile?: MarketCardProfile;
  local_status?: 'installed' | 'updatable';
  local_copies?: number;
}

export type MarketAdoptedType = Exclude<MarketPackageType, 'channel' | 'harness_adapter'>;

export interface MarketAdoptedCopy {
  type: MarketAdoptedType;
  localId: string;
  base: MarketPin;
  name?: string;
  update?: MarketPin;
  needsRebind?: true;
}

export interface MarketAdoptedView {
  copies: MarketAdoptedCopy[];
  catalogUnavailable?: true;
}

export interface MarketCatalogView {
  items: MarketCatalogItem[];
  releases: MarketRelease[];
  rollbacks: unknown[];
  taxonomy: Record<string, unknown>;
  catalog_revision: number;
}

export interface MarketIdentityOptions {
  model?: string;
  reasoningEffort?: string;
  login?: 'harness' | 'identity';
  gatewayId?: string | null;
  applyRecommendedPermission?: boolean;
  supply?: MarketIdentitySupplyChoice | null;
  modelChoice?: MarketIdentityModelChoice | null;
  reasoningEffortChoice?: string | null;
}

export type MarketIdentitySupplyChoice = { mode: 'gateway'; gatewayId: string } | { mode: 'native' } | { mode: 'account'; accountId: string };
export type MarketIdentityModelChoice = { mode: 'explicit'; model: string } | { mode: 'engine-default' };
export type MarketTemplateIdentityBindingChoice = { mode: 'install-new' } | { mode: 'use-existing'; localId: string };

export interface MarketSecretaryGovernance {
  approvalMode?: 'manual' | 'auto-routine' | 'auto-all';
  permissions?: {
    workspaceAndRepos?: boolean;
    groupOperations?: boolean;
    channelsAndPlugins?: boolean;
  };
}

export interface MarketSecretaryInstallOptions {
  applyRecommendedGovernance?: boolean;
}

export type MarketProtocol = 'openai-responses' | 'anthropic-messages' | 'openai-chat';
export type MarketAuthMode = 'api-key' | 'subscription' | 'none';

export interface MarketProviderOptions {
  protocol?: MarketProtocol;
  upstreamUrl?: string;
  authMode?: MarketAuthMode;
  subscriptionTarget?: string;
  defaultModel?: string;
  apiKey?: string;
}

export interface MarketInstallOptions {
  harnesses?: Record<string, string>;
  localIds?: Record<string, string>;
  identities?: Record<string, MarketIdentityOptions>;
  secretaries?: Record<string, MarketSecretaryInstallOptions>;
  workspace?: string;
  providers?: Record<string, MarketProviderOptions>;
  routes?: Record<string, Record<string, Record<string, string>>>;
  confirmations?: string[];
  keepExisting?: string[];
  choices?: Record<string, Record<string, MergeChoice>>;
  rejectDependencies?: string[];
  identityBindings?: Record<string, MarketTemplateIdentityBindingChoice | null>;
}

export interface MarketEffectiveOptions {
  workspace?: string;
  providers?: Record<string, Omit<MarketProviderOptions, 'apiKey'>>;
  routes?: MarketInstallOptions['routes'];
}

export interface MarketPreviewRequest extends MarketPin { options?: MarketInstallOptions }
export interface MarketInstallRequest extends MarketPreviewRequest { previewId: string }

export interface MarketResourceRef {
  kind: 'skill' | 'mcp' | 'identity' | 'group-template' | 'secretary' | 'gateway' | 'plugin';
  id: string;
}

export interface MarketPluginRelease {
  pluginId: string;
  version: string;
  target: string;
  archiveSha256: string;
  publisherFingerprint?: string;
  activeVersion?: string;
  activeTarget?: string;
  activeSha256?: string;
  action?: 'install' | 'upgrade' | 'reinstall' | 'downgrade-blocked';
  signatureValid: boolean;
  targetCompatible: boolean;
}

export interface MarketCommunityPluginRelease {
  ownerGithub: string;
  ownerGithubId: string;
  sourceRepo: string;
  sourceCommit: string;
  buildMode: 'github_attestation' | 'ci_rebuilt';
  catalogPublisherSpkiSha256: string;
  localPinnedSpkiSha256: string | null;
  localTrustStatus: 'untrusted' | 'trusted' | 'key-rotated';
  publisherKeyStatus: 'active' | 'rotated' | 'revoked';
  isolationSupport: 'enforced' | 'unsupported';
  revocationStatus: 'clear' | 'advisory' | 'yank' | 'critical';
  revocationReason?: string;
  fixedVersion?: string;
  adoptable: boolean;
  egressHosts: string[];
  declaredCapabilities: string[];
  declaredRuntimeTarget?: string;
  archiveSignatureValid: boolean;
  trustIntent: boolean;
}

export interface MarketBrowserProfileNotice {
  localId: string;
  status: 'reused-same-origin' | 'auto-isolated' | 'collision-confirm-required' | 'reused-confirmed';
  suggestedLocalId?: string;
  collidedLocalId?: string;
  priorMarketId?: string;
}

export interface MarketGroupTemplateSource {
  description?: string;
  leadMemberId?: string;
  rules?: string;
  sharedTools?: Array<{ kind: string; id: string }>;
  patrol?: { enabled?: boolean; memberId?: string; intervalMinutes?: number };
  idleWatch?: { mode?: string; lanes?: Array<{ id: string; name?: string; memberIds: string[] }> };
  orgChart?: unknown;
  members: Array<{
    id: string;
    name: string;
    role?: string;
    identity?: string;
    harness?: string;
    instructions?: string;
    tools?: Array<{ kind: string; id: string }>;
  }>;
}

export interface MarketIdentityTemplateSource {
  description?: string;
  avatar?: string;
  systemPrompt?: string;
  tools?: Array<{ kind: string; id: string }>;
}

export interface MarketSkillSource {
  description?: string;
  body?: string;
  files?: string[];
}

export interface MarketMcpSource {
  description?: string;
  transport?: string;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
}

export interface MarketProviderSource {
  description?: string;
  supportedProtocols?: string[];
  defaultUpstreamUrl?: string;
  defaultAuthMode?: string;
  defaultModel?: string;
  capabilities?: { listModels?: boolean; queryQuota?: boolean; classifyError?: boolean };
}

export interface MarketPreviewPackage extends MarketPin {
  publishedPurpose?: string;
  secretarySource?: {
    name?: string; resolvedName?: string; description?: string; avatar?: string; soul?: string; memory?: string;
    dispatchOnly?: boolean; patrolIntervalMinutes?: number;
    recommendedGovernance?: MarketSecretaryGovernance;
    applyRecommendedGovernance?: boolean;
  };
  groupSource?: MarketGroupTemplateSource;
  identitySource?: MarketIdentityTemplateSource;
  skillSource?: MarketSkillSource;
  mcpSource?: MarketMcpSource;
  providerSource?: MarketProviderSource;
  content_sha256: string;
  dependency_lock: MarketRelease['dependency_lock'];
  type: MarketPackageType;
  name: string;
  targets: MarketResourceRef[];
  skillInstances?: SkillInstanceReceipt[];
  skillUpgrade?: string;
  mcpInstances?: McpInstanceReceipt[];
  mcpUpgrade?: string;
  identityInstances?: IdentityInstanceReceipt[];
  identityUpgrade?: string;
  browserProfile?: MarketBrowserProfileNotice;
  templateInstances?: TemplateInstanceView[];
  templateUpgrade?: string;
  communityPluginRelease?: MarketCommunityPluginRelease;
  pluginRelease?: MarketPluginRelease;
  requiresAuthorization?: boolean;
  identity?: {
    model?: string;
    reasoningEffort?: string;
    login: 'harness' | 'identity';
    gatewayId?: string;
    protocol?: MarketProtocol;
    loginModes: Array<'harness' | 'identity'>;
    canOverrideModel: boolean;
    reasoningEfforts?: string[];
    recommendedPermissionMode?: 'read-only' | 'edits' | 'full-access';
    applyRecommendedPermission?: boolean;
  };
  requiresWorkspace?: boolean;
  defaultGatewayId?: string;
  provider?: {
    supportedProtocols: MarketProtocol[];
    defaultProtocol: MarketProtocol;
    defaultUpstreamUrl?: string;
    defaultAuthMode: MarketAuthMode;
    authModes: MarketAuthMode[];
    subscriptionTargets: Array<{ id: string; name: string }>;
  };
  tiers?: Array<{ id: string; name: string; protocol: MarketProtocol; routes: Array<{ provider: string; model: string }> }>;
}

export interface MarketHarness {
  id: string;
  targetId: string;
  name: string;
}

export interface MarketHarnessRequirement {
  key: string;
  packageId: string;
  targetId: string;
  harnessId?: string;
  matches: MarketHarness[];
  alternatives: MarketHarness[];
}

export interface MarketReview {
  confirmationId: string;
  packageId: string;
  kind: 'engine' | 'model' | 'reasoning' | 'auth' | 'protocol' | 'tools';
  label: string;
  value: string;
  confirmed: boolean;
}

export interface MarketChange {
  packageId: string;
  target: MarketResourceRef;
  action: 'create' | 'reuse' | 'replace';
  fields: Array<{ path: string; before?: unknown; after?: unknown }>;
  confirmationId?: string;
  confirmed: boolean;
  canKeepExisting?: boolean;
  suggestedLocalId?: string;
  collision?: true;
}

export interface MarketGatewayChoice {
  id: string;
  name: string;
  protocol: MarketProtocol;
  authMode: MarketAuthMode;
  authorized: boolean;
}

export interface MarketIssue {
  code: string;
  message: string;
  packageId?: string;
  field?: string;
  suggestedLocalId?: string;
  localIdOptions?: string[];
  retryable: boolean;
}

export type MergeChoice = 'keep-local' | 'use-upstream';
export type MergeFieldKind = 'upstream' | 'local' | 'conflict' | 'historical-drift';
export type MergeStatus = 'install' | 'up-to-date' | 'fast-forward' | 'three-way' | 'conflicts';

export interface MergeFieldItem {
  id: string;
  path: string;
  kind: MergeFieldKind;
  base: unknown;
  local: unknown;
  upstream: unknown;
  defaultChoice: MergeChoice | null;
}

export interface IdentityReferencesView {
  available: boolean;
  items: Array<{
    kind: 'group-member' | 'group-fallback' | 'secretary' | 'secretary-fallback' | 'other';
    label: string;
    seatName?: string;
  }>;
}

export type ModelCompatStatus = 'supported' | 'unsupported' | 'unknown';

export interface CanRunModelResult {
  status: ModelCompatStatus;
  reasonCode: string;
  gatewayName?: string;
  entryKind?: 'provider' | 'group';
}

export interface MarketCompatFieldCheck {
  status: ModelCompatStatus;
  reasonCode: string;
  message?: string;
  currentValue?: string;
  targetValue?: string;
  retainedOldValue?: boolean;
}

export interface MarketUpgradeCompatibility {
  model?: MarketCompatFieldCheck & { gatewayId?: string; gatewayName?: string; entryKind?: 'provider' | 'group' };
  reasoningEffort?: MarketCompatFieldCheck & { supportedValues?: string[] };
  localBindings?: { harness?: string; targetId?: string; gateway?: string; gatewayName?: string; accountId?: string };
}

export interface MarketUpgradeItem {
  packageId: string;
  type: MarketPackageType;
  name: string;
  localId: string;
  baseVersion?: string;
  targetVersion: string;
  status: MergeStatus | 'skipped';
  skippedByRejectedDependencies?: string[];
  fields: MergeFieldItem[];
  compatibility?: MarketUpgradeCompatibility;
  references?: IdentityReferencesView;
  usedBySeats?: string[];
}

export interface MarketDependencyChange {
  packageId: string;
  kind: 'added' | 'upgraded' | 'removed-reference';
  resourceType: MarketPackageType;
  name: string;
  localId?: string;
  fromVersion?: string;
  toVersion?: string;
  parentPackageIds: string[];
  rejectable: boolean;
  rejected?: boolean;
  requiresLocalConfirm?: boolean;
  note?: string;
}

export interface MarketExecutionStepResult {
  packageId: string;
  type: MarketPackageType;
  name: string;
  localId: string;
  action: 'install' | 'upgrade' | 'skip' | 'reuse';
  fromVersion?: string;
  toVersion?: string;
  status: 'succeeded' | 'failed' | 'skipped';
  reason?: string;
  code?: string;
}

export interface ExplicitSelectionSlot<T> {
  slotKey: string;
  required: true;
  selected: T | null;
  recommended: { value: T | null; label: string };
}

export interface MarketInitialSelections {
  identityBindings: Array<{
    depMarketId: string;
    name: string;
    usedBySeats?: string[];
    slot: ExplicitSelectionSlot<MarketTemplateIdentityBindingChoice>;
    localIdentityOptions: Array<{ localId: string; name: string; harness?: string; model?: string; fromSameMarket?: boolean }>;
  }>;
  identities: Array<{
    packageId: string;
    name: string;
    localId: string;
    harnessKey: string;
    usedBySeats?: string[];
    harness: ExplicitSelectionSlot<string> & { matches: MarketHarness[]; alternatives: MarketHarness[] };
    supply: ExplicitSelectionSlot<MarketIdentitySupplyChoice> & {
      allowNative: boolean;
      gateways: MarketGatewayChoice[];
      accounts: Array<{ id: string; label: string; targetId?: string; status?: string }>;
    };
    model: ExplicitSelectionSlot<MarketIdentityModelChoice> & {
      canOverrideModel: boolean;
      allowEngineDefault: boolean;
      suggestedModels?: string[];
    };
    reasoningEffort?: ExplicitSelectionSlot<string> & { supportedValues: string[] };
  }>;
  directSeats: Array<{
    key: string;
    packageId: string;
    memberId: string;
    memberName: string;
    targetId: string;
    slot: ExplicitSelectionSlot<string>;
    matches: MarketHarness[];
    alternatives: MarketHarness[];
  }>;
}

export interface MarketPreview {
  pin: MarketPin;
  catalog_revision: number;
  previewId: string;
  ready: boolean;
  packages: MarketPreviewPackage[];
  target: MarketPreviewPackage;
  harnesses: MarketHarnessRequirement[];
  reviews: MarketReview[];
  changes: MarketChange[];
  gateways: MarketGatewayChoice[];
  issues: MarketIssue[];
  effectiveOptions?: MarketEffectiveOptions;
  upgrades?: MarketUpgradeItem[];
  dependencies?: MarketDependencyChange[];
  initialSelections?: MarketInitialSelections;
}

export type MarketInstallResult = {
  succeeded?: MarketExecutionStepResult[];
  skipped?: MarketExecutionStepResult[];
} & (
  | { ok: true; target: MarketPreviewPackage; packages: MarketPreviewPackage[] }
  | { ok: false; error: MarketIssue; failed?: MarketExecutionStepResult }
);
