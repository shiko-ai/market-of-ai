import { useMemo, useState } from "react";
import {
  AnimatedCollapse,
  Button,
  DirectoryPickerField,
  StatusBadge,
  useUiLocale,
  type StatusTone,
} from "@vortex-of-ai/ai-weaver-ui/react";
import {
  resolveDependencyAction,
  shouldRenderInlineDeltaConfirm,
  type DependencyChoice,
  type DependencyDelta,
  type FieldMergeChoice,
  type FieldMergeRow,
  type IdentitySupplyChoice,
  type MarketReview,
  type SupplyCandidate,
} from "../market-supply-contract.js";
import { formatMarketReviewText } from "../identity-model.js";
import { pt, type PathMessageKey } from "../i18n.js";
import { MarketSupplyPanel } from "./MarketSupplyPanel.js";

const KNOWN_FIELD_KEYS = new Set<string>([
  "name",
  "description",
  "systemPrompt",
  "categories",
  "tags",
  "model",
  "reasoningEffort",
  "tools",
  "leadMemberId",
  "rules",
  "members",
  "patrol",
  "patrolIntervalMinutes",
  "idleWatch",
  "orgChart",
  "leadDispatchOnly",
  "allowNonLeadSecretaryContact",
  "fallback",
  "sharedTools",
  "id",
  "role",
  "identity",
  "harness",
  "instructions",
  "overrideName",
  "fallbackIdentities",
  "dispatchOnly",
  "bio",
  "soul",
  "memory",
  "avatar",
  "recommendedGovernance",
  "supportedProtocols",
  "defaultUpstreamUrl",
  "protocolUpstreamUrls",
  "defaultAuthMode",
  "models",
  "capabilities",
  "transport",
  "command",
  "args",
  "url",
  "cwd",
  "env",
  "headers",
]);

function fieldLeafLabel(segment: string): string {
  if (KNOWN_FIELD_KEYS.has(segment)) {
    return pt(`path.diff.field.${segment}` as PathMessageKey);
  }
  return segment;
}

export function formatFieldPathLabel(path: readonly string[]): string {
  if (path.length === 0) return "";
  if (path[0] === "members" && path.length === 2) {
    return `${fieldLeafLabel("members")} · ${path[1]}`;
  }
  if (path[0] === "members" && path.length >= 3) {
    return path.slice(2).map(fieldLeafLabel).join(" / ");
  }
  return path.map(fieldLeafLabel).join(" / ");
}

function readObjectName(value: unknown): string | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const raw = (value as Record<string, unknown>).name;
    if (typeof raw === "string" && raw.trim()) return raw.trim();
  }
  return undefined;
}

function isToolSelectionList(value: unknown): value is Array<{ kind: string; id: string }> {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        !Array.isArray(item) &&
        typeof (item as Record<string, unknown>).kind === "string" &&
        typeof (item as Record<string, unknown>).id === "string",
    )
  );
}

export interface MemberDiffGroup {
  memberId: string;
  displayName?: string;
  status: "added" | "removed" | "local-only" | "changed";
  rows: FieldMergeRow[];
  conflictCount: number;
}

export function partitionDiffFields(fields: readonly FieldMergeRow[]): {
  scalarFields: FieldMergeRow[];
  memberGroups: MemberDiffGroup[];
} {
  const scalarFields: FieldMergeRow[] = [];
  const memberMap = new Map<string, FieldMergeRow[]>();
  const memberOrder: string[] = [];

  for (const row of fields) {
    if (row.path[0] === "members" && row.path.length >= 2) {
      const memberId = row.path[1];
      let list = memberMap.get(memberId);
      if (!list) {
        list = [];
        memberMap.set(memberId, list);
        memberOrder.push(memberId);
      }
      list.push(row);
    } else {
      scalarFields.push(row);
    }
  }

  const memberGroups: MemberDiffGroup[] = memberOrder.map((memberId) => {
    const rows = memberMap.get(memberId) ?? [];
    const wholeRow = rows.find((r) => r.path.length === 2);
    const nameRow = rows.find((r) => r.path.length === 3 && r.path[2] === "name");
    const displayName =
      (typeof nameRow?.upstream === "string" && nameRow.upstream.trim()) ||
      (typeof nameRow?.local === "string" && nameRow.local.trim()) ||
      (wholeRow && (readObjectName(wholeRow.upstream) ?? readObjectName(wholeRow.local) ?? readObjectName(wholeRow.base))) ||
      undefined;

    let status: MemberDiffGroup["status"] = "changed";
    if (wholeRow) {
      if (wholeRow.base === null && wholeRow.local === null && wholeRow.upstream !== null) {
        status = "added";
      } else if (wholeRow.upstream === null && (wholeRow.base !== null || wholeRow.local !== null)) {
        status = "removed";
      } else if (wholeRow.base === null && wholeRow.upstream === null && wholeRow.local !== null) {
        status = "local-only";
      }
    }

    const conflictCount = rows.filter((r) => r.kind === "conflict" || r.kind === "unknown").length;
    return { memberId, displayName, status, rows, conflictCount };
  });

  return { scalarFields, memberGroups };
}

function diffKindTone(kind: FieldMergeRow["kind"]): StatusTone {
  switch (kind) {
    case "upstream":
      return "info";
    case "local":
      return "idle";
    case "conflict":
    case "unknown":
      return "waiting";
  }
}

function diffKindLabel(kind: FieldMergeRow["kind"]): string {
  return pt(`path.diff.kind.${kind}` as PathMessageKey);
}

function DiffValueCell({
  title,
  value,
  highlight,
}: {
  title: string;
  value: unknown;
  highlight?: "selected" | "muted";
}) {
  const isUnset = value === null || value === undefined;
  const isBool = typeof value === "boolean";
  const isString = typeof value === "string";
  const isStringList = Array.isArray(value) && value.every((item) => typeof item === "string");
  const isToolList = !isStringList && isToolSelectionList(value);

  return (
    <section className={`market-diff-col${highlight ? ` is-${highlight}` : ""}`}>
      <h5>{title}</h5>
      {isUnset ? (
        <p className="market-diff-unset">{pt("path.diff.unset")}</p>
      ) : isBool ? (
        <p className="market-diff-scalar">{value ? pt("path.diff.boolTrue") : pt("path.diff.boolFalse")}</p>
      ) : isString ? (
        <pre className="market-diff-pre market-diff-pre--text">{value || pt("path.diff.unset")}</pre>
      ) : isStringList ? (
        value.length === 0 ? (
          <p className="market-diff-unset">{pt("path.diff.unset")}</p>
        ) : (
          <div className="market-diff-chips">
            {(value as string[]).map((item, idx) => (
              <span key={`${item}-${idx}`} className="market-mini-chip">{item}</span>
            ))}
          </div>
        )
      ) : isToolList ? (
        <div className="market-diff-chips">
          {value.map((tool, idx) => (
            <span key={`${tool.kind}:${tool.id}:${idx}`} className="market-mini-chip">
              <span className={`path-badge path-badge--${tool.kind}`}>{tool.kind}</span>
              <span>{tool.id}</span>
            </span>
          ))}
        </div>
      ) : (
        <pre className="market-diff-pre">{JSON.stringify(value, null, 2)}</pre>
      )}
    </section>
  );
}

function DiffFieldCard({
  row,
  choice,
  busy,
  onChoice,
}: {
  row: FieldMergeRow;
  choice?: FieldMergeChoice;
  busy: boolean;
  onChoice: (id: string, value: FieldMergeChoice) => void;
}) {
  const label = formatFieldPathLabel(row.path);
  const pathText = row.path.join(".");
  const defaultChoice: FieldMergeChoice | "" =
    row.kind === "local" ? "keep-local" : row.kind === "upstream" ? "use-upstream" : "";
  const effectiveChoice = choice ?? defaultChoice;
  const needsDecision = (row.kind === "conflict" || row.kind === "unknown") && !effectiveChoice;

  return (
    <article
      className={`market-diff-row${needsDecision ? " is-unresolved" : ""}`}
      data-kind={row.kind}
    >
      <header className="market-diff-row-head">
        <div className="market-diff-row-title">
          <strong>{label}</strong>
          <code className="market-diff-path">{pathText}</code>
        </div>
        <div className="market-diff-row-controls">
          <StatusBadge tone={diffKindTone(row.kind)}>{diffKindLabel(row.kind)}</StatusBadge>
          <div
            className="market-choice-pills"
            role="group"
            aria-label={pt("path.diff.choiceAria", { field: label })}
          >
            <button
              type="button"
              className="market-choice-pill"
              disabled={busy}
              aria-pressed={effectiveChoice === "keep-local"}
              onClick={() => onChoice(row.id, "keep-local")}
            >
              {pt("path.diff.keepLocal")}
            </button>
            <button
              type="button"
              className="market-choice-pill"
              disabled={busy}
              aria-pressed={effectiveChoice === "use-upstream"}
              onClick={() => onChoice(row.id, "use-upstream")}
            >
              {pt("path.diff.useUpstream")}
            </button>
          </div>
        </div>
      </header>
      {needsDecision && (
        <p className="market-diff-choose-hint">{pt("path.diff.choosePrompt")}</p>
      )}
      <div className="market-diff-grid">
        <DiffValueCell title={pt("path.diff.colBase")} value={row.base} highlight="muted" />
        <DiffValueCell
          title={pt("path.diff.colLocal")}
          value={row.local}
          highlight={effectiveChoice === "keep-local" ? "selected" : undefined}
        />
        <DiffValueCell
          title={pt("path.diff.colUpstream")}
          value={row.upstream}
          highlight={effectiveChoice === "use-upstream" ? "selected" : undefined}
        />
      </div>
    </article>
  );
}

function formatDependencyRefLabel(ref: string): string {
  if (ref === "项目组共享工具" || ref === "sharedTools") {
    return pt("path.dep.refSharedTools");
  }
  return ref;
}

function FoldChevron({ open }: { open: boolean }) {
  return (
    <svg className="sp-fold-chevron" data-open={open ? "true" : "false"} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M6 3.5L10.5 8L6 12.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function DependencyCard({
  delta,
  choice,
  confirmations,
  matchedReview,
  en,
  busy,
  refreshing,
  onChange,
  onToggleConfirm,
  onForceRefresh,
  onOpenGateOfAi,
}: {
  delta: DependencyDelta;
  choice?: DependencyChoice;
  confirmations: readonly string[];
  matchedReview?: MarketReview;
  en: boolean;
  busy: boolean;
  refreshing: boolean;
  onChange: (marketId: string, next: DependencyChoice) => void;
  onToggleConfirm: (confirmationId: string) => void;
  onForceRefresh?: () => void;
  onOpenGateOfAi?: () => void;
}) {
  const kindLabel = pt(`path.dep.kind.${delta.kind}` as PathMessageKey);
  const actionLabel = pt(`path.dep.action.${delta.action}` as PathMessageKey);
  const actionTone: StatusTone =
    delta.action === "add"
      ? "info"
      : delta.action === "upgrade" || delta.action === "missing-local"
        ? "waiting"
        : "idle";

  const activeAction = resolveDependencyAction(delta, choice);
  const skippedOrKept = activeAction === "skip" || activeAction === "keep-existing";
  const showSupply = delta.kind === "identity" && Boolean(delta.supplyPlan) && !skippedOrKept;
  const showWorkspace = Boolean(delta.requiresWorkspace) && !skippedOrKept && delta.action !== "remove";
  const renderInlineConfirm = shouldRenderInlineDeltaConfirm(delta, choice);
  const showOverwriteConfirm = Boolean(renderInlineConfirm && delta.collision && activeAction === "install");
  const showCardConfirm = Boolean(renderInlineConfirm && !showOverwriteConfirm);
  const isConfirmed = Boolean(
    delta.confirmationId && (delta.confirmed || confirmations.includes(delta.confirmationId)),
  );
  const reviewCopy = matchedReview ? formatMarketReviewText(matchedReview, en) : undefined;

  const confirmCopy =
    activeAction === "keep-existing"
      ? pt("path.dep.confirmKeepExisting", {
          id: delta.targetLocalId ?? delta.collision?.existingLocalId ?? delta.name,
        })
      : activeAction === "save-as-new"
        ? pt("path.dep.confirmSaveAsNew", {
            id: choice?.localId ?? delta.collision?.suggestedLocalId ?? delta.targetLocalId ?? delta.name,
          })
        : pt("path.dep.confirmInstall", { name: delta.name });

  function updateSupplyChoice(patch: IdentitySupplyChoice) {
    onChange(delta.marketId, {
      action: activeAction ?? "install",
      ...(choice?.localId ? { localId: choice.localId } : {}),
      ...(choice?.workspace ? { workspace: choice.workspace } : {}),
      supplyChoice: { ...choice?.supplyChoice, ...patch },
    });
  }

  function handleSelectCandidate(candidate: SupplyCandidate) {
    updateSupplyChoice({
      candidateId: candidate.id,
      keepLocalModel: false,
      harnessId: candidate.harnessId,
      gatewayId: candidate.mode === "gateway" ? (candidate.gatewayId ?? null) : null,
      accountId: candidate.mode === "account" ? (candidate.accountId ?? null) : null,
    });
  }

  const versionText =
    delta.versionFrom && delta.versionTo
      ? `v${delta.versionFrom} → v${delta.versionTo}`
      : delta.versionFrom
        ? `v${delta.versionFrom}`
        : delta.versionTo
          ? `v${delta.versionTo}`
          : "";

  return (
    <article
      className={`market-dep-card${delta.collision ? " has-collision" : ""}`}
      data-kind={delta.kind}
      data-action={delta.action}
    >
      <header className="market-dep-head">
        <div className="market-dep-title">
          <span className={`path-badge path-badge--${delta.kind}`}>{kindLabel}</span>
          <strong>{delta.name}</strong>
          <code className="market-mini-code">{delta.marketId}</code>
        </div>
        <div className="market-dep-badges">
          <StatusBadge tone={actionTone}>{actionLabel}</StatusBadge>
          {versionText && <span className="market-mini-chip market-num">{versionText}</span>}
        </div>
      </header>

      {delta.referencedBy && delta.referencedBy.length > 0 && (
        <div className="market-dep-refs">
          <span className="market-dep-refs-label market-num">
            {pt("path.dep.referencedBy", { count: delta.referencedBy.length })}
          </span>
          <div className="market-dep-ref-chips">
            {delta.referencedBy.map((ref) => (
              <span key={ref} className="market-mini-chip">{formatDependencyRefLabel(ref)}</span>
            ))}
          </div>
        </div>
      )}

      {delta.action === "remove" && (
        <p className="market-field-note">{pt("path.dep.removeNote")}</p>
      )}

      {delta.action === "upgrade" && !delta.collision && (
        <div className="market-dep-choice-row" role="group" aria-label={delta.name}>
          <button
            type="button"
            className="market-choice-pill"
            disabled={busy}
            aria-pressed={activeAction === "skip" || activeAction === "keep-existing"}
            onClick={() => onChange(delta.marketId, { ...choice, action: "skip" })}
          >
            {pt("path.dep.upgradeKeepLocal")}
          </button>
          <button
            type="button"
            className="market-choice-pill"
            disabled={busy}
            aria-pressed={activeAction === "install"}
            onClick={() => onChange(delta.marketId, { ...choice, action: "install", localId: delta.targetLocalId })}
          >
            {pt("path.dep.upgradeApply")}
          </button>
        </div>
      )}

      {delta.action === "missing-local" && (
        <div className="market-dep-choice-row" role="group" aria-label={delta.name}>
          <button
            type="button"
            className="market-choice-pill"
            disabled={busy}
            aria-pressed={activeAction === "install"}
            onClick={() => onChange(delta.marketId, { ...choice, action: "install" })}
          >
            {pt("path.dep.missingKeepRef")}
          </button>
          <button
            type="button"
            className="market-choice-pill"
            disabled={busy}
            aria-pressed={activeAction === "skip"}
            onClick={() => onChange(delta.marketId, { ...choice, action: "skip" })}
          >
            {pt("path.dep.missingSkip")}
          </button>
        </div>
      )}

      {delta.collision && (
        <div className="market-collision-box" role="region" aria-label={delta.collision.existingLocalId}>
          <p className="market-collision-title">
            {delta.collision.canKeepExisting
              ? pt("path.dep.collisionTitle", { id: delta.collision.existingLocalId })
              : pt("path.dep.collisionPathConflictTitle", { id: delta.collision.existingLocalId })}
          </p>
          <div className="market-collision-actions" role="group" aria-label={delta.collision.existingLocalId}>
            {delta.collision.canKeepExisting && (
              <Button
                size="small"
                variant={activeAction === "keep-existing" ? "primary" : "default"}
                aria-pressed={activeAction === "keep-existing"}
                disabled={busy}
                onClick={() => onChange(delta.marketId, { action: "keep-existing", localId: delta.collision!.existingLocalId })}
              >
                {pt("path.dep.collisionKeep")}
              </Button>
            )}
            <Button
              size="small"
              variant={activeAction === "save-as-new" || !delta.collision.canKeepExisting ? "primary" : "default"}
              aria-pressed={activeAction === "save-as-new"}
              disabled={busy}
              onClick={() =>
                onChange(delta.marketId, {
                  ...choice,
                  action: "save-as-new",
                  localId: delta.collision!.suggestedLocalId,
                })
              }
            >
              {pt("path.dep.collisionSaveNew", { id: delta.collision.suggestedLocalId })}
            </Button>
            {delta.collision.canKeepExisting && (
              <Button
                size="small"
                variant={activeAction === "install" ? "danger" : "quiet"}
                aria-pressed={activeAction === "install"}
                disabled={busy}
                onClick={() =>
                  onChange(delta.marketId, {
                    ...choice,
                    action: "install",
                    localId: delta.collision!.existingLocalId,
                  })
                }
              >
                {pt("path.dep.collisionOverwrite")}
              </Button>
            )}
          </div>
          {showOverwriteConfirm && delta.confirmationId && (
            <label className="market-check market-collision-confirm">
              <input
                type="checkbox"
                checked={isConfirmed}
                disabled={busy}
                onChange={() => onToggleConfirm(delta.confirmationId!)}
              />
              <span className="market-dep-confirm-copy">
                <span>{pt("path.dep.collisionOverwriteConfirm", { id: delta.collision.existingLocalId })}</span>
                {reviewCopy?.value && <small>{reviewCopy.value}</small>}
              </span>
            </label>
          )}
        </div>
      )}

      {showWorkspace && (
        <div className="market-dep-workspace">
          <DirectoryPickerField
            title={pt("path.dep.workspaceTitle")}
            value={choice?.workspace ?? ""}
            disabled={busy}
            onChange={(workspace) =>
              onChange(delta.marketId, {
                ...choice,
                action: activeAction ?? "install",
                workspace,
              })
            }
          />
        </div>
      )}

      {delta.requiresAuthorization && !skippedOrKept && (
        <p className="market-field-note">{pt("path.dep.authNote")}</p>
      )}

      {showSupply && delta.supplyPlan && (
        <MarketSupplyPanel
          plan={delta.supplyPlan}
          choice={choice?.supplyChoice}
          confirmedIds={confirmations}
          busy={busy}
          refreshing={refreshing}
          hideRefreshBar
          compact
          onSelectCandidate={handleSelectCandidate}
          onToggleConfirm={onToggleConfirm}
          onKeepLocalModel={(keep) => updateSupplyChoice({ keepLocalModel: keep })}
          onForceRefresh={onForceRefresh}
          onOpenGateOfAi={onOpenGateOfAi}
        />
      )}

      {showCardConfirm && delta.confirmationId && (
        <label className={`market-check market-dep-confirm${isConfirmed ? " is-checked" : ""}`}>
          <input
            type="checkbox"
            checked={isConfirmed}
            disabled={busy}
            onChange={() => onToggleConfirm(delta.confirmationId!)}
          />
          <span className="market-dep-confirm-copy">
            <span>{confirmCopy}</span>
            {reviewCopy?.value && <small>{reviewCopy.value}</small>}
          </span>
        </label>
      )}
    </article>
  );
}

export interface MarketThreeWayDiffProps {
  fields: readonly FieldMergeRow[];
  choices: Readonly<Record<string, FieldMergeChoice>>;
  dependencyDeltas?: readonly DependencyDelta[];
  dependencyOptions?: Readonly<Record<string, DependencyChoice>>;
  reviews?: readonly MarketReview[];
  confirmations?: readonly string[];
  busy?: boolean;
  refreshing?: boolean;
  onChoiceChange: (id: string, choice: FieldMergeChoice) => void;
  onBulkChoiceChange?: (updates: Record<string, FieldMergeChoice>) => void;
  onDependencyChange?: (marketId: string, next: DependencyChoice) => void;
  onToggleConfirm?: (confirmationId: string) => void;
  onForceRefresh?: () => void;
  onOpenGateOfAi?: () => void;
}

export function MarketThreeWayDiff({
  fields,
  choices,
  dependencyDeltas = [],
  dependencyOptions = {},
  reviews = [],
  confirmations = [],
  busy = false,
  refreshing = false,
  onChoiceChange,
  onBulkChoiceChange,
  onDependencyChange,
  onToggleConfirm,
  onForceRefresh,
  onOpenGateOfAi,
}: MarketThreeWayDiffProps) {
  const en = useUiLocale().startsWith("en");
  const { scalarFields, memberGroups } = useMemo(() => partitionDiffFields(fields), [fields]);
  const [openMembers, setOpenMembers] = useState<Record<string, boolean>>({});

  const reviewByConfirmId = useMemo(() => {
    const map = new Map<string, MarketReview>();
    for (const review of reviews) {
      map.set(review.confirmationId, review);
    }
    return map;
  }, [reviews]);

  const stats = useMemo(() => {
    let upstream = 0;
    let local = 0;
    let conflicts = 0;
    let unresolved = 0;
    for (const row of fields) {
      if (row.kind === "upstream") upstream += 1;
      else if (row.kind === "local") local += 1;
      else {
        conflicts += 1;
        if (!choices[row.id]) unresolved += 1;
      }
    }
    return { total: fields.length, upstream, local, conflicts, unresolved };
  }, [fields, choices]);

  const collapseByDefault = memberGroups.length >= 4;
  function isMemberOpen(group: MemberDiffGroup): boolean {
    if (Object.hasOwn(openMembers, group.memberId)) {
      return Boolean(openMembers[group.memberId]);
    }
    if (group.conflictCount > 0) return true;
    return !collapseByDefault;
  }

  function applyBulkConflictChoice(value: FieldMergeChoice) {
    const patch: Record<string, FieldMergeChoice> = {};
    for (const row of fields) {
      if (row.kind === "conflict" || row.kind === "unknown") {
        patch[row.id] = value;
      }
    }
    if (onBulkChoiceChange) {
      onBulkChoiceChange(patch);
    } else {
      for (const [id, choice] of Object.entries(patch)) {
        onChoiceChange(id, choice);
      }
    }
  }

  function setAllMembersExpanded(expandAll: boolean) {
    const next: Record<string, boolean> = {};
    for (const group of memberGroups) {
      next[group.memberId] = expandAll || group.conflictCount > 0;
    }
    setOpenMembers(next);
  }

  const allMembersExpanded = memberGroups.length > 0 && memberGroups.every(isMemberOpen);

  return (
    <div className="market-diff-root">
      {fields.length === 0 ? (
        <p className="market-field-note">{pt("path.diff.noChanges")}</p>
      ) : (
        <section className="market-diff-section" aria-label={pt("path.diff.sectionTitle")}>
          <header className="market-diff-section-head">
            <div className="market-diff-section-summary">
              <h3>{pt("path.diff.sectionTitle")}</h3>
              <p className="market-field-note market-num">
                {pt("path.diff.summaryCounts", {
                  total: stats.total,
                  upstream: stats.upstream,
                  local: stats.local,
                  conflicts: stats.conflicts,
                })}
              </p>
            </div>
            <div className="market-diff-section-actions">
              {stats.unresolved > 0 && (
                <StatusBadge tone="waiting">
                  <span className="market-num">{pt("path.diff.unresolvedConflicts", { count: stats.unresolved })}</span>
                </StatusBadge>
              )}
              {stats.conflicts >= 2 && (
                <>
                  <Button size="small" variant="quiet" disabled={busy} onClick={() => applyBulkConflictChoice("use-upstream")}>
                    {pt("path.diff.allConflictsUpstream")}
                  </Button>
                  <Button size="small" variant="quiet" disabled={busy} onClick={() => applyBulkConflictChoice("keep-local")}>
                    {pt("path.diff.allConflictsLocal")}
                  </Button>
                </>
              )}
            </div>
          </header>

          {scalarFields.length > 0 && (
            <div className="market-diff-list">
              {scalarFields.map((row) => (
                <DiffFieldCard
                  key={row.id}
                  row={row}
                  choice={choices[row.id]}
                  busy={busy}
                  onChoice={onChoiceChange}
                />
              ))}
            </div>
          )}

          {memberGroups.length > 0 && (
            <div className="market-members-diff">
              <div className="market-members-diff-head">
                <h4 className="market-num">{pt("path.diff.membersTitle", { count: memberGroups.length })}</h4>
                {memberGroups.length > 1 && (
                  <Button
                    size="small"
                    variant="quiet"
                    disabled={busy}
                    onClick={() => setAllMembersExpanded(!allMembersExpanded)}
                  >
                    {allMembersExpanded ? pt("path.diff.collapseCleanMembers") : pt("path.diff.expandAllMembers")}
                  </Button>
                )}
              </div>

              <div className="market-members-list">
                {memberGroups.map((group) => {
                  const open = isMemberOpen(group);
                  const unresolvedHere = group.rows.filter(
                    (r) => (r.kind === "conflict" || r.kind === "unknown") && !choices[r.id],
                  ).length;
                  const statusTone: StatusTone =
                    group.status === "added"
                      ? "ok"
                      : group.status === "removed"
                        ? "error"
                        : group.status === "local-only"
                          ? "idle"
                          : "info";
                  const statusText =
                    group.status === "added"
                      ? pt("path.diff.memberAdded")
                      : group.status === "removed"
                        ? pt("path.diff.memberRemoved")
                        : group.status === "local-only"
                          ? pt("path.diff.memberLocalOnly")
                          : pt("path.diff.memberChanged", { count: group.rows.length });

                  return (
                    <section
                      key={group.memberId}
                      className={`market-member-group${unresolvedHere > 0 ? " has-conflict" : ""}`}
                    >
                      <button
                        type="button"
                        className="market-member-group-toggle"
                        aria-expanded={open}
                        onClick={() =>
                          setOpenMembers((prev) => ({
                            ...prev,
                            [group.memberId]: !open,
                          }))
                        }
                      >
                        <FoldChevron open={open} />
                        <span className="market-member-group-title">
                          <strong>{group.displayName || group.memberId}</strong>
                          {group.displayName && <code className="market-mini-code">{group.memberId}</code>}
                        </span>
                        <span className="market-member-group-badges">
                          <StatusBadge tone={statusTone}>
                            <span className="market-num">{statusText}</span>
                          </StatusBadge>
                          {group.conflictCount > 0 && (
                            <StatusBadge tone={unresolvedHere > 0 ? "waiting" : "ok"}>
                              <span className="market-num">
                                {pt("path.diff.memberConflicts", { count: group.conflictCount })}
                              </span>
                            </StatusBadge>
                          )}
                        </span>
                      </button>

                      <AnimatedCollapse open={open}>
                        <div className="market-member-group-body">
                          {group.rows.map((row) => (
                            <DiffFieldCard
                              key={row.id}
                              row={row}
                              choice={choices[row.id]}
                              busy={busy}
                              onChoice={onChoiceChange}
                            />
                          ))}
                        </div>
                      </AnimatedCollapse>
                    </section>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      )}

      {dependencyDeltas.length > 0 && (
        <section className="market-dep-section" aria-label={pt("path.dep.sectionTitle", { count: dependencyDeltas.length })}>
          <header className="market-dep-section-head">
            <h3 className="market-num">{pt("path.dep.sectionTitle", { count: dependencyDeltas.length })}</h3>
            <p className="market-field-note">{pt("path.dep.sectionHint")}</p>
          </header>
          <div className="market-dep-list">
            {dependencyDeltas.map((delta) => (
              <DependencyCard
                key={delta.marketId}
                delta={delta}
                choice={dependencyOptions[delta.marketId]}
                confirmations={confirmations}
                matchedReview={delta.confirmationId ? reviewByConfirmId.get(delta.confirmationId) : undefined}
                en={en}
                busy={busy}
                refreshing={refreshing}
                onChange={(marketId, next) => onDependencyChange?.(marketId, next)}
                onToggleConfirm={(id) => onToggleConfirm?.(id)}
                onForceRefresh={onForceRefresh}
                onOpenGateOfAi={onOpenGateOfAi}
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
