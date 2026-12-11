import type { MarketCardProfile } from './market-card-profile.js';
import type { SkillFork, SkillInstanceReceipt, SkillUpstream } from './market-skill-types.js';
import type { McpInstanceReceipt, McpUpstream } from './market-mcp-types.js';
import type { IdentityInstanceReceipt } from './market-identity-types.js';
import type { TemplateInstanceView } from './market-template-types.js';
import type { MarketSupplyPlan, MarketSupplyRefreshSummary, IdentitySupplyChoice } from './market-supply-types.js';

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
  upgradePolicy?: 'merge' | 'manual-scaffold';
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
}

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
  forceRefresh?: boolean;
  supplyChoices?: Record<string, IdentitySupplyChoice>;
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
  supplyPlan?: MarketSupplyPlan;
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
  detail?: { code: string; params?: MarketIssue['params'] };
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
}

export interface MarketGatewayChoice {
  id: string;
  name: string;
  protocol: MarketProtocol;
  authMode: MarketAuthMode;
  authorized: boolean;
  supportedProtocols: MarketProtocol[];
  entryKind: 'provider' | 'group';
}

export interface MarketIssue {
  code: string;
  message: string;
  params?: Record<string, string | string[]>;
  packageId?: string;
  field?: string;
  retryable: boolean;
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
  supplyRefresh?: MarketSupplyRefreshSummary;
}

export type MarketInstallResult =
  | { ok: true; target: MarketPreviewPackage; packages: MarketPreviewPackage[] }
  | { ok: false; error: MarketIssue };
