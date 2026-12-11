import type { MarketOptions } from "@vortex-of-ai/ai-weaver-ui/react";
import type {
  DependencyChoice,
  DependencyCollisionInfo,
  DependencyDelta,
  IdentityMergePreview,
  IdentitySupplyChoice,
  MarketAdoptedCopy,
  MarketGatewayChoice,
  MarketInstallOptions,
  MarketIssue,
  MarketPreview,
  MarketPreviewPackage,
  MarketProtocol,
  MarketReview,
  MarketSupplyPlan,
  MarketSupplyRefreshSummary,
  McpMergePreview,
  ModelGroupGuardCode,
  ModelSupportVerdict,
  SupplyCandidate,
  SupplyCatalogKind,
  SupplyFreshness,
  SupplyGuardDetail,
  SupplySourceRefreshState,
  SupplyTargetMode,
  TemplateMergePreview,
} from "@shiko-ai/system-shared/browser";

export type {
  DependencyChoice,
  DependencyCollisionInfo,
  DependencyDelta,
  IdentitySupplyChoice,
  MarketAdoptedCopy,
  MarketGatewayChoice,
  MarketInstallOptions,
  MarketIssue,
  MarketPreview,
  MarketPreviewPackage,
  MarketProtocol,
  MarketReview,
  MarketSupplyPlan,
  MarketSupplyRefreshSummary,
  ModelGroupGuardCode,
  ModelSupportVerdict,
  SupplyCandidate,
  SupplyCatalogKind,
  SupplyFreshness,
  SupplyGuardDetail,
  SupplySourceRefreshState,
  SupplyTargetMode,
};

export type MarketUpgradePolicy = "merge" | "manual-scaffold";

export type MarketInstallOptionsWithSupply = MarketOptions &
  Pick<MarketInstallOptions, "forceRefresh" | "supplyChoices">;

export type FieldMergeChoice = "keep-local" | "use-upstream";

export interface FieldMergeRow {
  id: string;
  path: readonly string[];
  base: unknown;
  local: unknown;
  upstream: unknown;
  kind: "local" | "upstream" | "conflict" | "unknown";
}

export type IdentityMergePreviewView = Omit<IdentityMergePreview, "fields"> & {
  fields: readonly FieldMergeRow[];
};

export type TemplateMergePreviewView = Omit<TemplateMergePreview, "fields"> & {
  fields: readonly FieldMergeRow[];
};

export type McpMergePreviewView = Omit<McpMergePreview, "fields"> & {
  fields: readonly FieldMergeRow[];
  ready?: boolean;
  dependencyDeltas?: readonly DependencyDelta[];
  reviews?: readonly MarketReview[];
  issues?: readonly MarketIssue[];
};

export type UnifiedFieldMergePreview =
  | IdentityMergePreviewView
  | TemplateMergePreviewView
  | McpMergePreviewView;

export function isManualScaffoldCopy(
  copy: Pick<MarketAdoptedCopy, "type" | "upgradePolicy">,
): boolean {
  return copy.upgradePolicy === "manual-scaffold" || copy.type === "provider_preset";
}

export function resolveActiveSupplyCandidate(
  plan: MarketSupplyPlan | undefined,
  choice: IdentitySupplyChoice | undefined,
): SupplyCandidate | undefined {
  if (!plan) return undefined;
  const activeId = choice?.candidateId ?? plan.selectedCandidateId;
  return (
    (activeId ? plan.candidates.find((c) => c.id === activeId) : undefined) ??
    plan.candidates.find((c) => c.verdict !== "unsupported") ??
    plan.candidates[0]
  );
}

/**
 * Single source of truth for whether MarketSupplyPanel renders a visible inline
 * confirmation checkbox for a plan's selected candidate.
 */
export function renderedInlineSupplyConfirmId(
  plan: MarketSupplyPlan | undefined,
  choice: IdentitySupplyChoice | undefined,
): string | undefined {
  if (!plan) return undefined;
  if (Boolean(choice?.keepLocalModel ?? plan.keepLocalModelSelected)) return undefined;
  if (plan.status !== "confirm-degraded") return undefined;
  const active = resolveActiveSupplyCandidate(plan, choice);
  if (!active || active.verdict === "unsupported") return undefined;
  return active.confirmationId;
}

export function resolveDependencyAction(
  delta: DependencyDelta,
  choice: DependencyChoice | undefined,
): DependencyChoice["action"] | undefined {
  if (choice?.action) return choice.action;
  if (delta.action === "upgrade") return "skip";
  if (delta.action === "missing-local") return "install";
  if (!delta.collision) return "install";
  return undefined;
}

/**
 * Single source of truth for whether DependencyCard renders a visible inline
 * confirmation checkbox for `delta.confirmationId`.
 *
 * Invariant: `MarketFieldLifecycle` only excludes `delta.confirmationId` from
 * `standaloneReviews` when this returns `true`, making a "ready=false with 0
 * checkboxes" deadlock impossible across keep-existing, save-as-new, overwrite,
 * and tool scope expansion paths.
 */
export function shouldRenderInlineDeltaConfirm(
  delta: DependencyDelta,
  choice: DependencyChoice | undefined,
): boolean {
  if (!delta.confirmationId || delta.action === "remove") return false;
  const activeAction = resolveDependencyAction(delta, choice);
  if (!activeAction || activeAction === "skip") return false;
  if (
    delta.kind === "identity" &&
    delta.supplyPlan?.candidates.some((c) => c.confirmationId === delta.confirmationId)
  ) {
    return false;
  }
  if (delta.collision) {
    return activeAction === "install" || activeAction === "keep-existing" || activeAction === "save-as-new";
  }
  return true;
}

export function isSupplyPlanSatisfied(
  plan: MarketSupplyPlan | undefined,
  choice: IdentitySupplyChoice | undefined,
  confirmedIds: readonly string[],
): boolean {
  if (!plan) return true;
  if (plan.keepLocalModelSelected || choice?.keepLocalModel) return true;
  if (plan.status === "green-reuse") return true;
  if (plan.status === "no-supply") {
    if (!choice?.candidateId) return false;
    const chosen = plan.candidates.find((c) => c.id === choice.candidateId);
    if (!chosen || chosen.verdict === "unsupported") return false;
    if (!chosen.confirmationId) return true;
    return chosen.confirmed || confirmedIds.includes(chosen.confirmationId);
  }
  const active = resolveActiveSupplyCandidate(plan, choice);
  if (!active || active.verdict === "unsupported") return false;
  if (!active.confirmationId) return true;
  return active.confirmed || confirmedIds.includes(active.confirmationId);
}

export function isDependencyDeltaSatisfied(
  delta: DependencyDelta,
  choice: DependencyChoice | undefined,
  confirmedIds: readonly string[],
): boolean {
  if (delta.action === "remove") return true;
  const activeAction = resolveDependencyAction(delta, choice);
  if (delta.action === "missing-local" && activeAction === "skip") {
    return true;
  }
  if (delta.action === "upgrade" && activeAction === "skip") {
    return true;
  }
  if (activeAction === "skip") {
    return true;
  }
  if (delta.collision && !activeAction) {
    return delta.confirmed;
  }
  if (shouldRenderInlineDeltaConfirm(delta, choice) && delta.confirmationId) {
    if (!delta.confirmed && !confirmedIds.includes(delta.confirmationId)) {
      return false;
    }
  }
  if (activeAction === "keep-existing") {
    return true;
  }
  if (delta.requiresWorkspace && !choice?.workspace?.trim()) {
    return false;
  }
  if (delta.kind === "identity" && delta.supplyPlan) {
    if (!isSupplyPlanSatisfied(delta.supplyPlan, choice?.supplyChoice, confirmedIds)) {
      return false;
    }
  }
  return true;
}

/**
 * Pure helper unifying single-row and bulk choice updates with `supplyChoice.keepLocalModel`.
 * M-13 invariant: `keepLocalModel` ONLY binds to the `model` field; `reasoningEffort`
 * is merged strictly independently.
 */
export function syncSupplyChoiceWithFieldUpdates(
  isIdentity: boolean,
  fields: readonly FieldMergeRow[] | undefined,
  updates: Readonly<Record<string, FieldMergeChoice>>,
  prevSupplyChoice: IdentitySupplyChoice | undefined,
): IdentitySupplyChoice | undefined {
  if (!isIdentity || !fields) return prevSupplyChoice;
  const modelRow = fields.find((row) => row.path.length === 1 && row.path[0] === "model");
  if (!modelRow || !Object.hasOwn(updates, modelRow.id)) return prevSupplyChoice;
  const nextModelChoice = updates[modelRow.id];
  if (nextModelChoice === "keep-local") {
    return prevSupplyChoice ? { ...prevSupplyChoice, keepLocalModel: true } : { keepLocalModel: true };
  }
  if (!prevSupplyChoice) return undefined;
  return { ...prevSupplyChoice, keepLocalModel: false };
}

export function areMergeFieldsResolved(
  fields: readonly FieldMergeRow[],
  choices: Readonly<Record<string, FieldMergeChoice>>,
  keepLocalModelActive: boolean,
): boolean {
  return fields.every(
    (field) =>
      field.kind === "upstream" ||
      field.kind === "local" ||
      Boolean(choices[field.id]) ||
      (keepLocalModelActive && field.path.length === 1 && field.path[0] === "model"),
  );
}
