import type { MarketAuthMode, MarketProtocol } from './market-install-contract.js';

export type SupplyFreshness = 'live' | 'cached-fallback' | 'passthrough' | 'unsupported';
export type SupplyCatalogKind = 'authoritative' | 'cached' | 'passthrough';
export type ModelSupportVerdict =
  | 'supported-live'
  | 'supported-cached'
  | 'passthrough-unverified'
  | 'unsupported';

export type ModelGroupGuardCode =
  | 'MODEL_GROUP_VIRTUAL_MISMATCH'       // G1: 虚拟模型组未暴露目标模型（防 404）
  | 'MODEL_GROUP_ROUTE_PINNED_DIFF'      // G2: 虚拟模型命中但路线写死其他模型（防假升级）
  | 'MODEL_GROUP_ROUTE_PINNED_MISMATCH'  // G4: 普通模型组全路线写死旧模型（防假升级）
  | 'MODEL_GROUP_MIXED_PINNED_ROUTES'    // G5: 普通模型组混含写死旧模与动态路线（防部分假升级）
  | 'MODEL_GROUP_NO_MODEL_ROUTE';        // G6: 普通模型组动态路线均不支持目标模型（防 404）

export interface SupplyGuardDetail {
  code: ModelGroupGuardCode | 'MODEL_GROUP_MODEL_ALIAS' | 'MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS' | 'MODEL_GROUP_NO_READY_ROUTE'
    | 'SUPPLY_LOGIN_UNVERIFIED' | 'SUPPLY_REASONING_UNSUPPORTED' | 'SUPPLY_ENGINE_UNAVAILABLE'
    | 'SUPPLY_GATEWAY_REQUIRED' | 'SUPPLY_PROTOCOL_MISMATCH' | 'SUPPLY_GATEWAY_NOT_READY';
  params?: {
    model?: string;
    upstreamModel?: string;
    routes?: Array<{ gatewayId: string; model: string }>;
    protocol?: MarketProtocol;
    reasoningEffort?: string;
  };
}

export type SupplyTargetMode = 'native' | 'account' | 'gateway';

export interface SupplySourceRefreshState {
  sourceKey: string;              // 如 "gateway:openai-api:openai-responses" 或 "harness:codex-cli"
  kind: 'gateway' | 'harness';
  id: string;
  name: string;
  protocol?: MarketProtocol;
  freshness: SupplyFreshness;
  reason?: 'timeout' | 'unsupported' | 'network-error' | 'auth-error' | 'truncated';
  modelCount?: number;
  latencyMs?: number;
  cachedAt?: string;
}

export interface MarketSupplyRefreshSummary {
  refreshedAt: string;
  totalProbed: number;
  liveCount: number;
  cachedCount: number;
  passthroughCount: number;
  failedCount: number;
  sources: SupplySourceRefreshState[];
}

export interface SupplyCandidate {
  id: string;                     // 稳定候选键，如 "native:codex-cli" / "account:codex-cli:acc-1" / "gateway:codex-cli:gw-1:openai-responses"
  mode: SupplyTargetMode;
  harnessId: string;
  harnessName: string;
  targetId: string;
  accountId?: string;
  accountLabel?: string;
  gatewayId?: string;
  gatewayName?: string;
  gatewayEntryKind?: 'provider' | 'group';
  authMode?: MarketAuthMode;
  protocol?: MarketProtocol;
  verdict: ModelSupportVerdict;
  freshness: SupplyFreshness;
  freshnessReason?: SupplySourceRefreshState['reason'];
  cachedAt?: string;
  isCurrentBinding: boolean;
  matchesRecommendedEngine: boolean;
  matchedModelId?: string;
  guardCode?: ModelGroupGuardCode;
  guardDetail?: SupplyGuardDetail;
  confirmationId?: string;        // 降级/未实时刷新/透传/跨引擎时必填确认令牌（不含时间戳）
  confirmed: boolean;
}

export interface MarketSupplyPlan {
  subjectId: string;              // 市场包 ID 或本机身份 ID
  targetModel?: string;
  targetReasoningEffort?: string;
  recommendedTargetId?: string;
  requiredProtocol?: MarketProtocol;
  status: 'green-reuse' | 'confirm-degraded' | 'no-supply';
  selectedCandidateId?: string;
  keepLocalModelAllowed: boolean; // 更新态为 true，拉新态为 false
  keepLocalModelSelected?: boolean;
  summaryMessage: string;
  guardCode?: ModelGroupGuardCode;
  candidates: SupplyCandidate[];  // 已排序：当前已绑兼容项置顶 -> live -> cached -> passthrough
  refreshSummary: MarketSupplyRefreshSummary;
}

export interface IdentitySupplyChoice {
  candidateId?: string;
  keepLocalModel?: boolean;       // 更新态选择「仅升非模型字段保留老模型与原供给」
  harnessId?: string;
  gatewayId?: string | null;
  accountId?: string | null;
}

export interface DependencyCollisionInfo {
  existingLocalId: string;
  suggestedLocalId: string;       // 自动分配的 -2 干净 ID（身份同时避开 browsers/<id>）
  canKeepExisting: boolean;
}

export interface DependencyDelta {
  marketId: string;
  kind: 'identity' | 'skill' | 'mcp' | 'combination';
  action: 'add' | 'upgrade' | 'remove' | 'missing-local';
  name: string;
  referencedBy?: string[];        // 聚合引用此依赖的席位名称/ID（防 9/16 席弹窗爆炸）
  targetLocalId?: string;
  versionFrom?: string;
  versionTo?: string;
  collision?: DependencyCollisionInfo;
  requiresWorkspace?: boolean;
  requiresAuthorization?: boolean;
  supplyPlan?: MarketSupplyPlan;   // 仅 kind === 'identity' 且需安装/重核时填充
  confirmationId?: string;
  confirmed: boolean;
}

export interface DependencyChoice {
  action: 'install' | 'keep-existing' | 'save-as-new' | 'skip';
  localId?: string;
  workspace?: string;
  supplyChoice?: IdentitySupplyChoice;
}
