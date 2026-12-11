import { useId, useState } from "react";
import { AnimatedCollapse, Button, StatusBadge, useUiLocale, type StatusTone } from "@vortex-of-ai/ai-weaver-ui/react";
import {
  renderedInlineSupplyConfirmId,
  resolveActiveSupplyCandidate,
  type IdentitySupplyChoice,
  type MarketSupplyPlan,
  type MarketSupplyRefreshSummary,
  type ModelGroupGuardCode,
  type ModelSupportVerdict,
  type SupplyCandidate,
  type SupplyFreshness,
  type SupplyGuardDetail,
  type SupplySourceRefreshState,
} from "../market-supply-contract.js";
import { formatSupplyGuardDetail } from "../identity-model.js";
import { pt, type PathMessageKey } from "../i18n.js";

const CJK_RE = /[\u4e00-\u9fff]/;

function freshnessTone(freshness: SupplyFreshness): StatusTone {
  switch (freshness) {
    case "live":
      return "ok";
    case "cached-fallback":
      return "waiting";
    case "passthrough":
      return "info";
    case "unsupported":
      return "error";
  }
}

function freshnessLabel(freshness: SupplyFreshness): string {
  const key = `path.supply.freshness.${freshness}` as PathMessageKey;
  return pt(key);
}

function verdictTone(verdict: ModelSupportVerdict): StatusTone {
  switch (verdict) {
    case "supported-live":
      return "ok";
    case "supported-cached":
      return "waiting";
    case "passthrough-unverified":
      return "info";
    case "unsupported":
      return "error";
  }
}

function verdictLabel(verdict: ModelSupportVerdict): string {
  const key = `path.supply.verdict.${verdict}` as PathMessageKey;
  return pt(key);
}

function reasonLabel(reason?: SupplySourceRefreshState["reason"]): string | undefined {
  if (!reason) return undefined;
  const key = `path.supply.reason.${reason}` as PathMessageKey;
  return pt(key);
}

function guardMessage(code: ModelGroupGuardCode): string {
  const key = `path.supply.guard.${code}` as PathMessageKey;
  return pt(key);
}

function guardDetailTitle(detail: SupplyGuardDetail | string | undefined): string {
  if (!detail || typeof detail === "string") return pt("path.supply.guardTitle");
  switch (detail.code) {
    case "MODEL_GROUP_MODEL_ALIAS":
      return pt("path.supply.noticeTitleAlias");
    case "MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS":
      return pt("path.supply.noticeTitleAmbiguous");
    case "SUPPLY_LOGIN_UNVERIFIED":
      return pt("path.supply.noticeTitleLogin");
    default:
      return pt("path.supply.guardTitle");
  }
}

function isActionableDetailCode(detail: SupplyGuardDetail | string | undefined): boolean {
  if (!detail || typeof detail === "string") return false;
  return (
    detail.code === "MODEL_GROUP_MODEL_ALIAS" ||
    detail.code === "MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS" ||
    detail.code === "SUPPLY_LOGIN_UNVERIFIED" ||
    detail.code === "MODEL_GROUP_NO_READY_ROUTE"
  );
}

function candidateModeLabel(candidate: SupplyCandidate): string {
  if (candidate.mode === "gateway" && candidate.gatewayEntryKind === "group") {
    return pt("path.supply.mode.group");
  }
  const key = `path.supply.mode.${candidate.mode}` as PathMessageKey;
  return pt(key);
}

export function candidateDisplayName(candidate: SupplyCandidate): string {
  if (candidate.mode === "gateway") {
    return candidate.gatewayName || candidate.gatewayId || candidate.harnessName;
  }
  if (candidate.mode === "account") {
    return candidate.accountLabel || candidate.accountId || candidate.harnessName;
  }
  return candidate.harnessName || candidate.harnessId;
}

function formatShortTime(raw?: string): string {
  if (!raw) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

const CANONICAL_BACKEND_SUMMARIES = new Set([
  "Keep the local model and its supply.",
  "The selected supply is compatible.",
  "Confirm the selected model supply to continue.",
  "Configure a compatible engine or gateway and refresh.",
]);

function localizedSummary(plan: MarketSupplyPlan, en: boolean): string {
  const raw = plan.summaryMessage?.trim();
  const isCanonical = Boolean(raw && CANONICAL_BACKEND_SUMMARIES.has(raw));
  if (raw && !isCanonical && (en ? !CJK_RE.test(raw) : CJK_RE.test(raw))) {
    return raw;
  }
  if (plan.keepLocalModelSelected) return pt("path.supply.keepLocalSummary");
  if (plan.status === "green-reuse") return pt("path.supply.greenDefaultSummary");
  if (plan.status === "confirm-degraded") return pt("path.supply.degradedDefaultSummary");
  return pt("path.supply.noneDefaultSummary");
}

function confirmHintForCandidate(candidate: SupplyCandidate): string | undefined {
  const detail = candidate.guardDetail;
  if (detail && typeof detail === "object") {
    if (detail.code === "SUPPLY_LOGIN_UNVERIFIED") {
      return pt("path.supply.confirmLoginHint");
    }
    if (detail.code === "MODEL_GROUP_MODEL_ALIAS") {
      const upstream = detail.params?.upstreamModel || detail.params?.routes?.[0]?.model || detail.params?.model || "?";
      return pt("path.supply.confirmAliasHint", { upstream });
    }
    if (detail.code === "MODEL_GROUP_ROUTE_MODEL_AMBIGUOUS") {
      return pt("path.supply.confirmAmbiguousHint");
    }
  }
  if (candidate.verdict === "passthrough-unverified" || candidate.verdict === "supported-cached") {
    return pt("path.supply.confirmPassthroughHint");
  }
  return undefined;
}

function FoldChevron({ open }: { open: boolean }) {
  return (
    <svg className="sp-fold-chevron" data-open={open ? "true" : "false"} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 3.5L10.5 8L6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export interface MarketSupplyRefreshBarProps {
  summary?: MarketSupplyRefreshSummary;
  refreshing?: boolean;
  busy?: boolean;
  compact?: boolean;
  onForceRefresh?: () => void;
}

export function MarketSupplyRefreshBar({
  summary,
  refreshing = false,
  busy = false,
  compact = false,
  onForceRefresh,
}: MarketSupplyRefreshBarProps) {
  useUiLocale();
  const [expanded, setExpanded] = useState(false);
  const sources = summary?.sources ?? [];

  return (
    <div className={`market-supply-refresh${compact ? " is-compact" : ""}`} data-refreshing={refreshing ? "true" : "false"}>
      <div className="market-supply-refresh-head">
        <div className="market-supply-refresh-title">
          <strong>{pt("path.supply.refresh.title")}</strong>
          {summary && !refreshing && (
            <div className="market-supply-refresh-pills">
              <StatusBadge tone={summary.liveCount > 0 ? "ok" : "idle"}>
                <span className="market-num">{pt("path.supply.refresh.liveCount", { count: summary.liveCount })}</span>
              </StatusBadge>
              {summary.cachedCount > 0 && (
                <StatusBadge tone="waiting">
                  <span className="market-num">{pt("path.supply.refresh.cachedCount", { count: summary.cachedCount })}</span>
                </StatusBadge>
              )}
              {summary.passthroughCount > 0 && (
                <StatusBadge tone="info">
                  <span className="market-num">{pt("path.supply.refresh.passthroughCount", { count: summary.passthroughCount })}</span>
                </StatusBadge>
              )}
              {summary.failedCount > 0 && (
                <StatusBadge tone="error">
                  <span className="market-num">{pt("path.supply.refresh.failedCount", { count: summary.failedCount })}</span>
                </StatusBadge>
              )}
            </div>
          )}
          {refreshing && (
            <span className="market-supply-refresh-loading" role="status">
              <StatusBadge tone="working">{pt("path.supply.refresh.loading")}</StatusBadge>
            </span>
          )}
        </div>
        <div className="market-supply-refresh-actions">
          {sources.length > 0 && (
            <button
              type="button"
              className="market-disclosure-btn"
              aria-expanded={expanded}
              onClick={() => setExpanded((prev) => !prev)}
            >
              <FoldChevron open={expanded} />
              <span className="market-num">
                {expanded
                  ? pt("path.supply.refresh.detailsHide", { count: sources.length })
                  : pt("path.supply.refresh.detailsShow", { count: sources.length })}
              </span>
            </button>
          )}
          {onForceRefresh && (
            <Button size="small" variant="quiet" busy={refreshing} disabled={busy || refreshing} onClick={onForceRefresh}>
              {pt("path.supply.refresh.btn")}
            </Button>
          )}
        </div>
      </div>

      {sources.length > 0 && (
        <AnimatedCollapse open={expanded}>
          <ul className="market-supply-sources" aria-label={pt("path.supply.refresh.title")}>
            {sources.map((src) => {
              const reasonText = reasonLabel(src.reason);
              const cachedTime = formatShortTime(src.cachedAt);
              return (
                <li key={src.sourceKey} className="market-supply-source-row">
                  <div className="market-supply-source-main">
                    <span className="market-supply-source-name">{src.name}</span>
                    <span className="market-mini-chip">
                      {src.kind === "gateway" ? pt("path.supply.refresh.kindGateway") : pt("path.supply.refresh.kindHarness")}
                    </span>
                    {src.protocol && <code className="market-mini-code">{src.protocol}</code>}
                  </div>
                  <div className="market-supply-source-meta">
                    <StatusBadge tone={freshnessTone(src.freshness)}>{freshnessLabel(src.freshness)}</StatusBadge>
                    {typeof src.modelCount === "number" && (
                      <span className="market-supply-source-stat market-num">
                        {pt("path.supply.refresh.modelsCount", { count: src.modelCount })}
                      </span>
                    )}
                    {typeof src.latencyMs === "number" && (
                      <span className="market-supply-source-stat market-num">
                        {pt("path.supply.refresh.latencyMs", { ms: Math.round(src.latencyMs) })}
                      </span>
                    )}
                    {cachedTime && src.freshness === "cached-fallback" && (
                      <span className="market-supply-source-stat market-num">
                        {pt("path.supply.refresh.cachedAt", { time: cachedTime })}
                      </span>
                    )}
                  </div>
                  {reasonText && <p className="market-supply-source-reason">{reasonText}</p>}
                </li>
              );
            })}
          </ul>
        </AnimatedCollapse>
      )}
      {!refreshing && summary && sources.length === 0 && (
        <p className="market-supply-empty-sources">{pt("path.supply.refresh.emptySources")}</p>
      )}
    </div>
  );
}

function CandidateCard({
  candidate,
  radioName,
  selected,
  disabled,
  en,
  onSelect,
}: {
  candidate: SupplyCandidate;
  radioName: string;
  selected: boolean;
  disabled: boolean;
  en: boolean;
  onSelect?: (candidate: SupplyCandidate) => void;
}) {
  const unsupported = candidate.verdict === "unsupported";
  const interactive = !unsupported && !disabled && Boolean(onSelect);
  const title = candidateDisplayName(candidate);
  const authLabel = candidate.authMode ? pt(`path.supply.auth.${candidate.authMode}` as PathMessageKey) : undefined;
  const freshReason = reasonLabel(candidate.freshnessReason);
  const detailText = formatSupplyGuardDetail(candidate.guardDetail, en);
  const guardText = candidate.guardCode ? guardMessage(candidate.guardCode) : undefined;
  const showDetailAsGuard = !guardText && Boolean(detailText) && (unsupported || isActionableDetailCode(candidate.guardDetail));

  return (
    <label
      className={`market-supply-candidate${selected ? " is-selected" : ""}${unsupported ? " is-unsupported" : ""}${candidate.isCurrentBinding && !unsupported ? " is-current-anchor" : ""}`}
      data-verdict={candidate.verdict}
      aria-disabled={unsupported || disabled || undefined}
    >
      <span className="market-supply-radio-wrap">
        <input
          type="radio"
          name={radioName}
          value={candidate.id}
          checked={selected && !unsupported}
          disabled={!interactive}
          onChange={() => {
            if (interactive) onSelect?.(candidate);
          }}
        />
      </span>
      <span className="market-supply-candidate-body">
        <span className="market-supply-candidate-top">
          <span className="market-supply-candidate-title">
            <strong>{title}</strong>
            {candidate.isCurrentBinding && (
              <span className="market-anchor-pill">{pt("path.supply.currentBinding")}</span>
            )}
            <span className="market-mini-chip">{candidateModeLabel(candidate)}</span>
          </span>
          <StatusBadge tone={verdictTone(candidate.verdict)}>{verdictLabel(candidate.verdict)}</StatusBadge>
        </span>
        <span className="market-supply-candidate-meta">
          <span>{candidate.harnessName || candidate.harnessId}</span>
          {candidate.protocol && <code className="market-mini-code">{candidate.protocol}</code>}
          {authLabel && <span>{authLabel}</span>}
          <span className="market-mini-chip">
            {candidate.matchesRecommendedEngine ? pt("path.supply.recommendedMatch") : pt("path.supply.crossEngine")}
          </span>
          {candidate.matchedModelId && (
            <span className="market-supply-matched-model">
              {pt("path.supply.matchedModel", { model: candidate.matchedModelId })}
            </span>
          )}
        </span>
        {freshReason && candidate.freshness !== "live" && (
          <span className="market-supply-candidate-note">{freshReason}</span>
        )}
        {guardText && (
          <span className="market-supply-candidate-guard" data-tone={unsupported ? "error" : "warn"}>
            {guardText}
            {detailText && detailText !== guardText ? ` ${detailText}` : ""}
          </span>
        )}
        {showDetailAsGuard && detailText && (
          <span className="market-supply-candidate-guard" data-tone={unsupported ? "error" : "warn"}>
            {detailText}
          </span>
        )}
        {!guardText && !showDetailAsGuard && detailText && (
          <span className="market-supply-candidate-note">{detailText}</span>
        )}
      </span>
    </label>
  );
}

export interface MarketSupplyPanelProps {
  plan: MarketSupplyPlan;
  choice?: IdentitySupplyChoice;
  confirmedIds?: readonly string[];
  busy?: boolean;
  refreshing?: boolean;
  hideRefreshBar?: boolean;
  compact?: boolean;
  onSelectCandidate?: (candidate: SupplyCandidate) => void;
  onToggleConfirm?: (confirmationId: string) => void;
  onKeepLocalModel?: (keep: boolean) => void;
  onForceRefresh?: () => void;
  onOpenGateOfAi?: () => void;
  onClearModelOverride?: () => void;
}

export function MarketSupplyPanel({
  plan,
  choice,
  confirmedIds = [],
  busy = false,
  refreshing = false,
  hideRefreshBar = false,
  compact = false,
  onSelectCandidate,
  onToggleConfirm,
  onKeepLocalModel,
  onForceRefresh,
  onOpenGateOfAi,
  onClearModelOverride,
}: MarketSupplyPanelProps) {
  const en = useUiLocale().startsWith("en");
  const radioName = useId();
  const [switchOpen, setSwitchOpen] = useState(false);

  const keepLocalActive = Boolean(choice?.keepLocalModel ?? plan.keepLocalModelSelected);
  const activeCandidate = resolveActiveSupplyCandidate(plan, choice);

  const diagnosticCurrent = plan.candidates.find((c) => c.isCurrentBinding && (c.guardCode || c.guardDetail));
  const effectiveGuardCode = activeCandidate?.guardCode ?? plan.guardCode ?? diagnosticCurrent?.guardCode;
  const effectiveGuardDetail = activeCandidate?.guardDetail ?? diagnosticCurrent?.guardDetail;
  const effectiveGuardDetailText = formatSupplyGuardDetail(effectiveGuardDetail, en);
  const showGuardBox = Boolean(effectiveGuardCode || (effectiveGuardDetailText && isActionableDetailCode(effectiveGuardDetail)));

  const statusTone: StatusTone = keepLocalActive
    ? "ok"
    : plan.status === "green-reuse"
      ? "ok"
      : plan.status === "confirm-degraded"
        ? "waiting"
        : "error";

  const statusBadgeText = keepLocalActive
    ? pt("path.supply.status.green")
    : plan.status === "green-reuse"
      ? pt("path.supply.status.green")
      : plan.status === "confirm-degraded"
        ? pt("path.supply.status.degraded")
        : pt("path.supply.status.none");

  const summaryText = localizedSummary(plan, en);
  const needsConfirmId = renderedInlineSupplyConfirmId(plan, choice);
  const isConfirmed = Boolean(needsConfirmId && (activeCandidate?.confirmed || confirmedIds.includes(needsConfirmId)));
  const confirmHint = activeCandidate ? confirmHintForCandidate(activeCandidate) : undefined;
  const selectableCount = plan.candidates.filter((c) => c.verdict !== "unsupported").length;

  return (
    <section
      className={`market-supply-panel${compact ? " is-compact" : ""}`}
      data-status={keepLocalActive ? "green-reuse" : plan.status}
      aria-label={pt("path.supply.sectionTitle")}
    >
      {!hideRefreshBar && (
        <MarketSupplyRefreshBar
          summary={plan.refreshSummary}
          refreshing={refreshing}
          busy={busy}
          compact={compact}
          onForceRefresh={onForceRefresh}
        />
      )}

      <div className="market-supply-card" data-status={keepLocalActive ? "green-reuse" : plan.status}>
        <div className="market-supply-card-head">
          <div className="market-supply-card-title">
            <h4>{pt("path.supply.sectionTitle")}</h4>
            <StatusBadge tone={statusTone}>{statusBadgeText}</StatusBadge>
          </div>
          {(plan.targetModel || plan.targetReasoningEffort || plan.requiredProtocol || plan.recommendedTargetId) && (
            <div className="market-supply-target-meta">
              {plan.targetModel && (
                <span className="market-target-pill">
                  <span>{pt("path.supply.targetModel")}</span>
                  <code>{plan.targetModel}</code>
                </span>
              )}
              {plan.targetReasoningEffort && (
                <span className="market-target-pill">
                  <span>{pt("path.supply.targetEffort")}</span>
                  <code>{plan.targetReasoningEffort}</code>
                </span>
              )}
              {plan.requiredProtocol && (
                <span className="market-target-pill">
                  <span>{pt("path.supply.requiredProtocol")}</span>
                  <code>{plan.requiredProtocol}</code>
                </span>
              )}
              {plan.recommendedTargetId && (
                <span className="market-target-pill">
                  <span>{pt("path.supply.recommendedEngine")}</span>
                  <code>{plan.recommendedTargetId}</code>
                </span>
              )}
            </div>
          )}
        </div>

        {keepLocalActive ? (
          <div className="market-supply-keep-banner" role="status">
            <p>{pt("path.supply.keepLocalActive")}</p>
            {onKeepLocalModel && (
              <Button size="small" variant="quiet" disabled={busy} onClick={() => onKeepLocalModel(false)}>
                {pt("path.supply.keepLocalCancel")}
              </Button>
            )}
          </div>
        ) : (
          <>
            <p className="market-supply-summary">{summaryText}</p>

            {showGuardBox && (
              <div
                className="market-supply-guard-box"
                data-tone={plan.status === "no-supply" || activeCandidate?.verdict === "unsupported" ? "error" : "warn"}
                role="alert"
              >
                <strong>{effectiveGuardCode ? pt("path.supply.guardTitle") : guardDetailTitle(effectiveGuardDetail)}</strong>
                {effectiveGuardCode && <p>{guardMessage(effectiveGuardCode)}</p>}
                {effectiveGuardDetailText && (!effectiveGuardCode || effectiveGuardDetailText !== guardMessage(effectiveGuardCode)) && (
                  <p className={effectiveGuardCode ? "market-supply-guard-detail" : undefined}>{effectiveGuardDetailText}</p>
                )}
              </div>
            )}

            {plan.status === "green-reuse" && (
              <div className="market-supply-green-body">
                {activeCandidate && (
                  <div className="market-supply-green-active">
                    <div className="market-supply-candidate-top">
                      <span className="market-supply-candidate-title">
                        <strong>{candidateDisplayName(activeCandidate)}</strong>
                        {activeCandidate.isCurrentBinding && (
                          <span className="market-anchor-pill">{pt("path.supply.currentBinding")}</span>
                        )}
                        <span className="market-mini-chip">{candidateModeLabel(activeCandidate)}</span>
                      </span>
                      <StatusBadge tone={verdictTone(activeCandidate.verdict)}>
                        {verdictLabel(activeCandidate.verdict)}
                      </StatusBadge>
                    </div>
                    <div className="market-supply-candidate-meta">
                      <span>{activeCandidate.harnessName || activeCandidate.harnessId}</span>
                      {activeCandidate.protocol && <code className="market-mini-code">{activeCandidate.protocol}</code>}
                      {activeCandidate.matchedModelId && (
                        <span className="market-supply-matched-model">
                          {pt("path.supply.matchedModel", { model: activeCandidate.matchedModelId })}
                        </span>
                      )}
                    </div>
                  </div>
                )}

                {selectableCount > 1 && onSelectCandidate && (
                  <div className="market-supply-switch-wrap">
                    <button
                      type="button"
                      className="market-disclosure-btn"
                      aria-expanded={switchOpen}
                      disabled={busy}
                      onClick={() => setSwitchOpen((prev) => !prev)}
                    >
                      <FoldChevron open={switchOpen} />
                      <span className="market-num">
                        {switchOpen
                          ? pt("path.supply.switchHide")
                          : pt("path.supply.switchShow", { count: selectableCount })}
                      </span>
                    </button>
                    <AnimatedCollapse open={switchOpen}>
                      <div className="market-supply-candidates" role="radiogroup" aria-label={pt("path.supply.candidatesAria")}>
                        {plan.candidates.map((candidate) => (
                          <CandidateCard
                            key={candidate.id}
                            candidate={candidate}
                            radioName={radioName}
                            selected={candidate.id === activeCandidate?.id}
                            disabled={busy}
                            en={en}
                            onSelect={onSelectCandidate}
                          />
                        ))}
                      </div>
                    </AnimatedCollapse>
                  </div>
                )}
              </div>
            )}

            {plan.status === "confirm-degraded" && (
              <div className="market-supply-degraded-body">
                {plan.candidates.length > 0 && (
                  <div className="market-supply-candidates" role="radiogroup" aria-label={pt("path.supply.candidatesAria")}>
                    {plan.candidates.map((candidate) => (
                      <CandidateCard
                        key={candidate.id}
                        candidate={candidate}
                        radioName={radioName}
                        selected={candidate.id === activeCandidate?.id}
                        disabled={busy}
                        en={en}
                        onSelect={onSelectCandidate}
                      />
                    ))}
                  </div>
                )}

                {needsConfirmId && activeCandidate && onToggleConfirm && (
                  <label className={`market-supply-confirm-box${isConfirmed ? " is-checked" : ""}`}>
                    <input
                      type="checkbox"
                      checked={isConfirmed}
                      disabled={busy}
                      onChange={() => onToggleConfirm(needsConfirmId)}
                    />
                    <span className="market-supply-confirm-copy">
                      <span>{pt("path.supply.confirmLabel", { supply: candidateDisplayName(activeCandidate) })}</span>
                      {confirmHint && <small>{confirmHint}</small>}
                    </span>
                  </label>
                )}

                {(plan.keepLocalModelAllowed || onOpenGateOfAi) && (
                  <div className="market-supply-actions">
                    {plan.keepLocalModelAllowed && onKeepLocalModel && (
                      <Button size="small" variant="quiet" disabled={busy} onClick={() => onKeepLocalModel(true)}>
                        {pt("path.supply.keepLocalBtn")}
                      </Button>
                    )}
                    {onOpenGateOfAi && (effectiveGuardCode || plan.requiredProtocol) && (
                      <Button size="small" variant="quiet" disabled={busy} onClick={onOpenGateOfAi}>
                        {effectiveGuardCode ? pt("path.supply.openGateRoutesBtn") : pt("path.supply.openGateBtn")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}

            {plan.status === "no-supply" && (
              <div className="market-supply-none-body">
                {plan.candidates.length > 0 && (
                  <div
                    className="market-supply-candidates"
                    role={selectableCount > 0 ? "radiogroup" : undefined}
                    aria-label={pt("path.supply.candidatesAria")}
                  >
                    {plan.candidates.map((candidate) => (
                      <CandidateCard
                        key={candidate.id}
                        candidate={candidate}
                        radioName={radioName}
                        selected={candidate.verdict !== "unsupported" && candidate.id === (choice?.candidateId ?? plan.selectedCandidateId)}
                        disabled={busy}
                        en={en}
                        onSelect={onSelectCandidate}
                      />
                    ))}
                  </div>
                )}
                <div className="market-supply-actions">
                  {plan.keepLocalModelAllowed && onKeepLocalModel && (
                    <Button size="small" variant="primary" disabled={busy} onClick={() => onKeepLocalModel(true)}>
                      {pt("path.supply.keepLocalBtn")}
                    </Button>
                  )}
                  {onOpenGateOfAi && (
                    <Button
                      size="small"
                      variant={plan.keepLocalModelAllowed ? "default" : "primary"}
                      disabled={busy}
                      onClick={onOpenGateOfAi}
                    >
                      {pt("path.supply.openGateBtn")}
                    </Button>
                  )}
                  {onForceRefresh && (
                    <Button size="small" variant="quiet" busy={refreshing} disabled={busy || refreshing} onClick={onForceRefresh}>
                      {pt("path.supply.refresh.btn")}
                    </Button>
                  )}
                  {!plan.keepLocalModelAllowed && onClearModelOverride && (
                    <Button size="small" variant="quiet" disabled={busy} onClick={onClearModelOverride}>
                      {pt("path.supply.clearModelBtn")}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
