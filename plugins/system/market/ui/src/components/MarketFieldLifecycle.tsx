import { useEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  DirectoryPickerField,
  StatusBadge,
  usePaperToast,
  useUiBridge,
  useUiLocale,
} from "@vortex-of-ai/ai-weaver-ui/react";
import type {
  IdentityContribution,
  IdentityContributionPreview,
  IdentityMergePreview,
  MarketIssue,
  MarketPin,
  MarketReview,
  McpContribution,
  McpContributionPreview,
  McpMergePreview,
  McpValue,
  TemplateContribution,
  TemplateContributionPreview,
  TemplateMergePreview,
  TemplateType,
} from "@shiko-ai/system-shared/browser";
import {
  areMergeFieldsResolved,
  isDependencyDeltaSatisfied,
  isSupplyPlanSatisfied,
  renderedInlineSupplyConfirmId,
  resolveDependencyAction,
  shouldRenderInlineDeltaConfirm,
  syncSupplyChoiceWithFieldUpdates,
  type DependencyChoice,
  type DependencyDelta,
  type FieldMergeChoice,
  type IdentityMergePreviewView,
  type IdentitySupplyChoice,
  type MarketSupplyPlan,
  type MarketSupplyRefreshSummary,
  type SupplyCandidate,
  type TemplateMergePreviewView,
  type UnifiedFieldMergePreview,
} from "../market-supply-contract.js";
import { assertAdoptedBase } from "../market-model.js";
import { pt, type PathMessageKey } from "../i18n.js";
import {
  errorText,
  formatMarketIssueText,
  formatMarketReviewText,
  formatUpgradeWarningText,
} from "../identity-model.js";
import { MarketContributionOutput } from "./MarketContributionOutput.js";
import { MarketSupplyPanel, MarketSupplyRefreshBar } from "./MarketSupplyPanel.js";
import { MarketThreeWayDiff, formatFieldPathLabel } from "./MarketThreeWayDiff.js";

export type FieldAction = (
  | { mode: "merge"; localId: string; target: MarketPin; expectedBase?: MarketPin; workspace?: string }
  | { mode: "contribution"; localId: string }
) & { resource: "identity" | "mcp" | TemplateType };

type FieldPreview =
  | UnifiedFieldMergePreview
  | McpMergePreview
  | IdentityMergePreview
  | TemplateMergePreview
  | McpContributionPreview
  | IdentityContributionPreview
  | TemplateContributionPreview;

function ContributionValue({ title, value }: { title: string; value: McpValue }) {
  const isUnset = value === null || value === undefined;
  return (
    <section className="market-diff-col">
      <h5>{title}</h5>
      {isUnset ? (
        <p className="market-diff-unset">{pt("path.diff.unset")}</p>
      ) : typeof value === "string" ? (
        <pre className="market-diff-pre market-diff-pre--text">{value || pt("path.diff.unset")}</pre>
      ) : (
        <pre className="market-diff-pre">{JSON.stringify(value, null, 2)}</pre>
      )}
    </section>
  );
}

function reviewKindLabel(kind: MarketReview["kind"]): string {
  return pt(`path.lifecycle.reviewKind.${kind}` as PathMessageKey);
}

export interface MarketFieldLifecycleProps {
  action: FieldAction;
  onClose?: () => void;
  onApplied?: () => void;
  onBusy: (busy: boolean) => void;
  onAuthorRevision?: (resource: FieldAction["resource"]) => void;
  closeLabel?: string;
  inline?: boolean;
  stageMode?: "revision" | "contribution";
}

export function MarketFieldLifecycle(props: MarketFieldLifecycleProps) {
  const actionKey = [
    props.action.mode,
    props.action.resource,
    props.action.localId,
    props.action.mode === "merge" ? props.action.target.commit : "",
    props.action.mode === "merge" ? props.action.target.version : "",
  ].join("|");
  return <MarketFieldLifecycleInner key={actionKey} {...props} />;
}

function MarketFieldLifecycleInner({
  action,
  onClose,
  onApplied,
  onBusy,
  onAuthorRevision,
  closeLabel,
  inline = false,
  stageMode = "revision",
}: MarketFieldLifecycleProps) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const toast = usePaperToast();
  const mcp = action.resource === "mcp";
  const isIdentity = action.resource === "identity";
  const resourceType = !mcp && !isIdentity ? action.resource : undefined;
  const capability = resourceType ? "market.templates" : mcp ? "market.mcps" : "market.identities";

  const [workspace, setWorkspace] = useState(action.mode === "merge" ? action.workspace : undefined);
  const [reply, setReply] = useState<FieldPreview>();
  const [choices, setChoices] = useState<Record<string, FieldMergeChoice>>({});
  const [supplyChoice, setSupplyChoice] = useState<IdentitySupplyChoice | undefined>(undefined);
  const [dependencyOptions, setDependencyOptions] = useState<Record<string, DependencyChoice>>({});
  const [confirmations, setConfirmations] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");

  const forceRefreshRef = useRef(false);
  const previewSeqRef = useRef(0);

  const serializedInputs = useMemo(
    () =>
      action.mode === "merge"
        ? JSON.stringify({
            choices,
            supplyChoice: isIdentity ? supplyChoice : undefined,
            dependencyOptions: mcp ? undefined : dependencyOptions,
            confirmations: mcp ? undefined : confirmations,
            workspace: mcp ? workspace : undefined,
          })
        : "",
    [action.mode, choices, confirmations, dependencyOptions, isIdentity, mcp, supplyChoice, workspace],
  );

  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const seq = ++previewSeqRef.current;
    const forceRefresh = forceRefreshRef.current;
    forceRefreshRef.current = false;

    const isInitialLoad = !reply;
    setLoadingPreview(true);
    setError("");
    if (action.mode === "contribution") {
      setOutput("");
    }

    const baseCopy = { localId: action.localId, ...(resourceType ? { resourceType } : {}) };
    let args: Record<string, unknown> = baseCopy;
    if (action.mode === "merge") {
      const hasChoices = Object.keys(choices).length > 0;
      const hasDeps = Object.keys(dependencyOptions).length > 0;
      const hasConfirmations = confirmations.length > 0;
      args = {
        ...baseCopy,
        target: action.target,
        ...(mcp && workspace !== undefined ? { workspace } : {}),
        ...(!mcp && forceRefresh ? { forceRefresh: true } : {}),
        ...(!mcp && hasChoices ? { choices } : {}),
        ...(isIdentity && supplyChoice ? { supplyChoice } : {}),
        ...(!mcp && hasDeps ? { dependencyOptions } : {}),
        ...(!mcp && hasConfirmations ? { confirmations } : {}),
      };
    }

    const method = capability + (action.mode === "merge" ? ".mergePreview" : ".contributionPreview");
    const delayMs = isInitialLoad || forceRefresh ? 0 : 160;
    const timer = window.setTimeout(() => {
      void bridge
        .invoke<FieldPreview>(method, args)
        .then((value) => {
          if (!live || seq !== previewSeqRef.current) return;
          if (action.mode === "merge" && "fields" in value) {
            assertAdoptedBase(action.expectedBase, value.base);
          }
          setReply(value);
          setLoadingPreview(false);
        })
        .catch((failure) => {
          if (!live || seq !== previewSeqRef.current) return;
          setError(errorText(failure));
          setLoadingPreview(false);
        });
    }, delayMs);

    return () => {
      live = false;
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- serializedInputs captures structured option updates deterministically
  }, [attempt, bridge, capability, isIdentity, mcp, resourceType, serializedInputs]);

  const merge = reply && "fields" in reply ? (reply as UnifiedFieldMergePreview) : undefined;
  const contribution = reply && "changes" in reply ? reply : undefined;

  const resourceName = pt(`path.lifecycle.res.${action.resource}` as PathMessageKey);
  const title =
    action.mode === "merge"
      ? pt("path.lifecycle.mergeTitle", { resource: resourceName })
      : pt("path.lifecycle.contribTitle", { resource: resourceName });
  const resolvedCloseLabel = closeLabel ?? pt("path.lifecycle.backPreview");

  const workspacePlan = merge && "requiresWorkspace" in merge ? merge : undefined;
  const needsWorkspace = Boolean(workspacePlan?.requiresWorkspace && !workspacePlan.workspace);

  const supplyPlan: MarketSupplyPlan | undefined =
    merge && "supplyPlan" in merge ? (merge as IdentityMergePreviewView).supplyPlan : undefined;
  const supplyRefresh: MarketSupplyRefreshSummary | undefined =
    merge && "supplyRefresh" in merge
      ? (merge as TemplateMergePreviewView).supplyRefresh
      : undefined;
  const dependencyDeltas: readonly DependencyDelta[] = merge?.dependencyDeltas ?? [];
  const reviews: readonly MarketReview[] = merge?.reviews ?? [];
  const issues: readonly MarketIssue[] = merge?.issues ?? [];

  const keepLocalModelActive = Boolean(supplyChoice?.keepLocalModel ?? supplyPlan?.keepLocalModelSelected);
  const allFieldsResolved = merge
    ? areMergeFieldsResolved(merge.fields, choices, keepLocalModelActive)
    : false;
  const allReviewsConfirmed = reviews.every((r) => r.confirmed || confirmations.includes(r.confirmationId));
  const supplySatisfied = isSupplyPlanSatisfied(supplyPlan, supplyChoice, confirmations);
  const depsSatisfied = dependencyDeltas.every((delta) =>
    isDependencyDeltaSatisfied(delta, dependencyOptions[delta.marketId], confirmations),
  );
  const backendReady = merge?.ready !== false;

  // Invariant (WP3 M-11): only suppress reviews from `standaloneReviews` when an
  // inline checkbox for that exact `confirmationId` is genuinely rendered right now.
  const inlineConfirmationIds = useMemo(() => {
    const ids = new Set<string>();
    const topSupplyConfirmId = renderedInlineSupplyConfirmId(supplyPlan, supplyChoice);
    if (topSupplyConfirmId) ids.add(topSupplyConfirmId);
    for (const d of dependencyDeltas) {
      const depChoice = dependencyOptions[d.marketId];
      if (shouldRenderInlineDeltaConfirm(d, depChoice) && d.confirmationId) {
        ids.add(d.confirmationId);
      }
      const depAction = resolveDependencyAction(d, depChoice);
      if (d.kind === "identity" && d.supplyPlan && depAction !== "skip" && depAction !== "keep-existing") {
        const depSupplyConfirmId = renderedInlineSupplyConfirmId(d.supplyPlan, depChoice?.supplyChoice);
        if (depSupplyConfirmId) ids.add(depSupplyConfirmId);
      }
    }
    return ids;
  }, [dependencyDeltas, dependencyOptions, supplyChoice, supplyPlan]);

  const standaloneReviews = useMemo(
    () => reviews.filter((r) => !inlineConfirmationIds.has(r.confirmationId)),
    [inlineConfirmationIds, reviews],
  );

  const ready =
    Boolean(reply) &&
    !loadingPreview &&
    !busy &&
    !error &&
    (merge
      ? !needsWorkspace &&
        allFieldsResolved &&
        issues.length === 0 &&
        allReviewsConfirmed &&
        supplySatisfied &&
        depsSatisfied &&
        backendReady
      : selected.length > 0);

  function openGateOfAi() {
    void bridge?.invoke("shell.navigate", { pageId: "plugin-shiko-gate-of-ai" }).catch(() => undefined);
  }

  function triggerForceRefresh() {
    forceRefreshRef.current = true;
    setAttempt((n) => n + 1);
  }

  function toggleConfirmation(id: string) {
    setConfirmations((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  function applyFieldUpdates(updates: Record<string, FieldMergeChoice>) {
    setChoices((prev) => ({ ...prev, ...updates }));
    setSupplyChoice((prev) => syncSupplyChoiceWithFieldUpdates(isIdentity, merge?.fields, updates, prev));
  }

  function handleFieldChoice(id: string, value: FieldMergeChoice) {
    applyFieldUpdates({ [id]: value });
  }

  function handleBulkChoices(updates: Record<string, FieldMergeChoice>) {
    applyFieldUpdates(updates);
  }

  function handleSelectSupplyCandidate(candidate: SupplyCandidate) {
    setSupplyChoice({
      candidateId: candidate.id,
      keepLocalModel: false,
      harnessId: candidate.harnessId,
      gatewayId: candidate.mode === "gateway" ? (candidate.gatewayId ?? null) : null,
      accountId: candidate.mode === "account" ? (candidate.accountId ?? null) : null,
    });
    if (isIdentity && merge) {
      const modelRow = merge.fields.find((row) => row.path.length === 1 && row.path[0] === "model");
      if (modelRow && choices[modelRow.id] === "keep-local" && (modelRow.kind === "upstream" || modelRow.kind === "conflict")) {
        setChoices((prev) => ({ ...prev, [modelRow.id]: "use-upstream" }));
      }
    }
  }

  function handleKeepLocalModel(keep: boolean) {
    setSupplyChoice((prev) => ({ ...prev, keepLocalModel: keep }));
    if (merge) {
      const modelRow = merge.fields.find((row) => row.path.length === 1 && row.path[0] === "model");
      if (modelRow) {
        if (keep) {
          setChoices((prev) => ({ ...prev, [modelRow.id]: "keep-local" }));
        } else if (choices[modelRow.id] === "keep-local" && (modelRow.kind === "upstream" || modelRow.kind === "conflict")) {
          setChoices((prev) => ({ ...prev, [modelRow.id]: "use-upstream" }));
        }
      }
    }
  }

  function handleDependencyChange(marketId: string, next: DependencyChoice) {
    setDependencyOptions((prev) => ({ ...prev, [marketId]: next }));
  }

  async function apply(asAuthorRevision = false) {
    if (!ready || !reply || !bridge) return;
    setBusy(true);
    onBusy(true);
    setError("");
    setOutput("");
    try {
      const params = { localId: action.localId, previewId: reply.previewId, ...(resourceType ? { resourceType } : {}) };
      if (action.mode === "merge") {
        const result = await bridge.invoke<{ instance?: unknown; warning?: { code: string } | string } | undefined>(
          capability + ".mergeApply",
          {
            ...params,
            target: action.target,
            ...(mcp ? { workspace } : {}),
            choices,
            ...(isIdentity && supplyChoice ? { supplyChoice } : {}),
            ...(!mcp && Object.keys(dependencyOptions).length ? { dependencyOptions } : {}),
            ...(!mcp && confirmations.length ? { confirmations } : {}),
          },
        );
        const warningText = formatUpgradeWarningText(result?.warning);
        if (warningText) {
          toast.push({
            tone: "warn",
            title: pt("path.toast.upgradeWarningTitle"),
            text: warningText,
          });
        }
        onApplied?.();
      } else if (asAuthorRevision) {
        const suffix = stageMode === "contribution" ? "Contribution" : "Revision";
        await bridge.invoke(`market.publish.${action.resource}${suffix}.stage`, {
          localId: action.localId,
          previewId: reply.previewId,
          selected,
        });
        onAuthorRevision?.(action.resource);
      } else {
        const result = await bridge.invoke<McpContribution | IdentityContribution | TemplateContribution>(
          capability + ".contributionExport",
          { ...params, selected },
        );
        setOutput(JSON.stringify(result, null, 2) + "\n");
      }
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  const isProviderPresetError = Boolean(
    action.mode === "merge" && action.resource === "provider_preset" && error,
  );

  return (
    <section className={inline ? "market-pub-subcard market-lifecycle" : "market-inspector market-lifecycle"} aria-label={title}>
      {!inline && (
        <header className="market-lifecycle-head">
          <div className="market-lifecycle-title-row">
            <h2>{title}</h2>
            {merge && (
              <StatusBadge tone={merge.status === "no-base" ? "waiting" : "info"}>
                <span className="market-num">
                  {merge.status === "no-base"
                    ? `→ v${merge.target.version}`
                    : `v${merge.base?.version ?? "?"} → v${merge.target.version}`}
                </span>
              </StatusBadge>
            )}
          </div>
          <p className="market-pin">
            <code>{action.localId}</code>
          </p>
        </header>
      )}

      {error && (
        <div className="market-issue" role="alert">
          <p>{error}</p>
          {isProviderPresetError && bridge && (
            <div className="market-actions">
              <Button size="small" variant="primary" onClick={openGateOfAi}>
                {pt("path.adopted.openGateOfAi")}
              </Button>
            </div>
          )}
        </div>
      )}

      {!reply && !error && <p role="status">{pt("path.lifecycle.loading")}</p>}

      {merge && (
        <>
          <div className="market-lifecycle-status-row">
            <p className={merge.status === "no-base" ? "market-issue" : "market-field-note"}>
              {merge.status === "no-base"
                ? pt("path.lifecycle.statusNoBase")
                : merge.status === "fast-forward"
                  ? pt("path.lifecycle.statusFastForward", {
                      from: merge.base?.version ?? "?",
                      to: merge.target.version,
                    })
                  : pt("path.lifecycle.statusThreeWay", {
                      from: merge.base?.version ?? "?",
                      to: merge.target.version,
                    })}
            </p>
            {loadingPreview && (
              <span className="market-lifecycle-syncing" role="status">
                {pt("path.lifecycle.refreshing")}
              </span>
            )}
          </div>

          {issues.length > 0 && (
            <section className="market-issue market-lifecycle-issues" aria-label={pt("path.lifecycle.issuesTitle")}>
              <h3>{pt("path.lifecycle.issuesTitle")}</h3>
              <ul>
                {issues.map((issue, idx) => (
                  <li key={`${issue.code}-${issue.packageId ?? ""}-${idx}`}>
                    {formatMarketIssueText(issue, en)}
                    {issue.packageId && <small>{issue.packageId}</small>}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {mcp && (needsWorkspace || workspace !== undefined || workspacePlan?.workspace) && (
            <DirectoryPickerField
              title={pt("path.lifecycle.workspaceTitle")}
              value={workspace ?? workspacePlan?.workspace ?? ""}
              disabled={busy}
              onChange={(value) => setWorkspace(value)}
            />
          )}

          {supplyRefresh && !supplyPlan && (
            <MarketSupplyRefreshBar
              summary={supplyRefresh}
              refreshing={loadingPreview}
              busy={busy}
              onForceRefresh={triggerForceRefresh}
            />
          )}

          <MarketThreeWayDiff
            fields={merge.fields}
            choices={choices}
            dependencyDeltas={dependencyDeltas}
            dependencyOptions={dependencyOptions}
            reviews={reviews}
            confirmations={confirmations}
            busy={busy}
            refreshing={loadingPreview}
            onChoiceChange={handleFieldChoice}
            onBulkChoiceChange={handleBulkChoices}
            onDependencyChange={handleDependencyChange}
            onToggleConfirm={toggleConfirmation}
            onForceRefresh={triggerForceRefresh}
            onOpenGateOfAi={bridge ? openGateOfAi : undefined}
          />

          {supplyPlan && (
            <MarketSupplyPanel
              plan={supplyPlan}
              choice={supplyChoice}
              confirmedIds={confirmations}
              busy={busy}
              refreshing={loadingPreview}
              onSelectCandidate={handleSelectSupplyCandidate}
              onToggleConfirm={toggleConfirmation}
              onKeepLocalModel={handleKeepLocalModel}
              onForceRefresh={triggerForceRefresh}
              onOpenGateOfAi={bridge ? openGateOfAi : undefined}
            />
          )}

          {standaloneReviews.length > 0 && (
            <section className="market-reviews-section" aria-label={pt("path.lifecycle.reviewsTitle")}>
              <h3>{pt("path.lifecycle.reviewsTitle")}</h3>
              <div className="market-reviews-list">
                {standaloneReviews.map((review) => {
                  const checkedLocal = confirmations.includes(review.confirmationId);
                  const reused = !loadingPreview && review.confirmed && !checkedLocal;
                  const formatted = formatMarketReviewText(review, en);
                  return (
                    <label
                      key={review.confirmationId}
                      className={`market-check market-review-item${checkedLocal || reused ? " is-checked" : ""}`}
                    >
                      <input
                        type="checkbox"
                        checked={checkedLocal || reused}
                        disabled={busy || reused}
                        onChange={() => toggleConfirmation(review.confirmationId)}
                      />
                      <span className="market-review-copy">
                        <span className="market-review-head">
                          <span className="market-mini-chip">{reviewKindLabel(review.kind)}</span>
                          <strong>{formatted.label}</strong>
                        </span>
                        {formatted.value && <span className="market-review-value">{formatted.value}</span>}
                        <small>
                          {review.packageId}
                          {reused ? ` · ${pt("path.lifecycle.reviewReused")}` : ""}
                        </small>
                      </span>
                    </label>
                  );
                })}
              </div>
            </section>
          )}
        </>
      )}

      {contribution?.changes.length === 0 && (
        <p className="market-field-note">{pt("path.lifecycle.contribEmpty")}</p>
      )}
      {contribution?.changes.map((row) => (
        <article className="market-diff-row" key={row.id}>
          <header className="market-diff-row-head">
            <div className="market-diff-row-title">
              <strong>{formatFieldPathLabel(row.path)}</strong>
              <code className="market-diff-path">{row.path.join(".")}</code>
            </div>
          </header>
          <div className="market-diff-grid market-diff-grid--two">
            <ContributionValue title={pt("path.lifecycle.contribBefore")} value={row.before} />
            <ContributionValue title={pt("path.lifecycle.contribAfter")} value={row.after} />
          </div>
          {row.selectable ? (
            <label className="market-check">
              <input
                type="checkbox"
                disabled={busy}
                checked={selected.includes(row.id)}
                onChange={(event) => {
                  setOutput("");
                  setSelected(
                    event.target.checked
                      ? [...selected, row.id]
                      : selected.filter((id) => id !== row.id),
                  );
                }}
              />
              <span>{pt("path.lifecycle.contribInclude")}</span>
            </label>
          ) : (
            <p className="market-field-note">{pt("path.lifecycle.contribUnselectable")}</p>
          )}
        </article>
      ))}

      {output && <MarketContributionOutput localId={action.localId} output={output} />}

      <div className="market-actions market-lifecycle-footer">
        {action.mode === "contribution" && onAuthorRevision && (
          <Button variant="primary" busy={busy} disabled={!ready} onClick={() => void apply(true)}>
            {inline
              ? stageMode === "contribution"
                ? pt("path.lifecycle.stageContribution")
                : pt("path.lifecycle.stageRevision")
              : pt("path.lifecycle.authorRevision")}
          </Button>
        )}
        <Button
          variant={action.mode === "contribution" && onAuthorRevision ? "quiet" : "primary"}
          busy={busy}
          disabled={!ready}
          onClick={() => void apply()}
        >
          {action.mode === "merge" ? pt("path.lifecycle.applyUpgrade") : pt("path.lifecycle.exportContrib")}
        </Button>
        {error && (
          <Button disabled={busy} onClick={() => setAttempt((value) => value + 1)}>
            {pt("path.lifecycle.retryPreview")}
          </Button>
        )}
        {onClose && (
          <Button variant="quiet" disabled={busy} onClick={onClose}>
            {resolvedCloseLabel}
          </Button>
        )}
      </div>
    </section>
  );
}
