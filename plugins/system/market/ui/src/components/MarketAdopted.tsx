import { useEffect, useMemo, useState } from "react";
import {
  Button,
  EmptyState,
  ListDetailLayout,
  StatusBadge,
  marketTypeName,
  useUiBridge,
  useUiLocale,
  useViewportTier,
  type ListDetailMode,
} from "@vortex-of-ai/ai-weaver-ui/react";
import { assessmentSubjectType, type MarketAdoptedCopy, type MarketPin } from "@shiko-ai/system-shared/browser";
import { isManualScaffoldCopy } from "../market-supply-contract.js";
import type { useMarketAdopted } from "../useMarketAdopted.js";
import { errorText } from "../identity-model.js";
import { pt, type PathMessageKey } from "../i18n.js";
import { MarketFieldLifecycle } from "./MarketFieldLifecycle.js";
import { MarketSkillLifecycle } from "./MarketSkillLifecycle.js";

export type AdoptedCategory =
  | "all"
  | "identity_template"
  | "group_template"
  | "secretary_template"
  | "tools"
  | "provider_preset";

const ADOPTED_CATEGORIES: readonly { id: AdoptedCategory; labelKey: PathMessageKey }[] = [
  { id: "all", labelKey: "path.adopted.catAll" },
  { id: "identity_template", labelKey: "path.adopted.catIdentity" },
  { id: "group_template", labelKey: "path.adopted.catGroup" },
  { id: "secretary_template", labelKey: "path.adopted.catSecretary" },
  { id: "tools", labelKey: "path.adopted.catTools" },
  { id: "provider_preset", labelKey: "path.adopted.catProvider" },
];

export function matchesAdoptedCategory(copy: Pick<MarketAdoptedCopy, "type">, category: AdoptedCategory): boolean {
  if (category === "all") return true;
  if (category === "tools") return copy.type === "skill" || copy.type === "mcp";
  return copy.type === category;
}

export function filterAdoptedCopies(
  copies: readonly MarketAdoptedCopy[],
  category: AdoptedCategory,
): MarketAdoptedCopy[] {
  return copies.filter((copy) => matchesAdoptedCategory(copy, category));
}

export function adoptedCategoryCounts(
  copies: readonly MarketAdoptedCopy[],
): Record<AdoptedCategory, { total: number; updates: number }> {
  const counts: Record<AdoptedCategory, { total: number; updates: number }> = {
    all: { total: 0, updates: 0 },
    identity_template: { total: 0, updates: 0 },
    group_template: { total: 0, updates: 0 },
    secretary_template: { total: 0, updates: 0 },
    tools: { total: 0, updates: 0 },
    provider_preset: { total: 0, updates: 0 },
  };
  for (const copy of copies) {
    const hasUpgradable = Boolean(copy.update) && !isManualScaffoldCopy(copy);
    counts.all.total += 1;
    if (hasUpgradable) counts.all.updates += 1;
    const bucket: AdoptedCategory =
      copy.type === "skill" || copy.type === "mcp" ? "tools" : copy.type;
    counts[bucket].total += 1;
    if (hasUpgradable) counts[bucket].updates += 1;
  }
  return counts;
}

interface Props {
  adopted: ReturnType<typeof useMarketAdopted>;
  selected?: MarketAdoptedCopy;
  busy: boolean;
  onPreview: (copy: MarketAdoptedCopy) => void;
  onClose: () => void;
  onApplied: () => void;
  onBusy: (busy: boolean) => void;
  onMarket: (pin?: MarketPin) => void;
  onViewLocalIdentity?: (localId: string) => void;
}

function copyKey(copy: MarketAdoptedCopy): string {
  return `${copy.type}/${copy.localId}`;
}

export function MarketAdopted({
  adopted,
  selected,
  busy,
  onPreview,
  onClose,
  onApplied,
  onBusy,
  onMarket,
  onViewLocalIdentity,
}: Props) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const tier = useViewportTier();
  const { copies, loading, error, catalogUnavailable, reload } = adopted;
  const [category, setCategory] = useState<AdoptedCategory>("all");
  const [viewMode, setViewMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [showMerge, setShowMerge] = useState(false);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [uninstallingKey, setUninstallingKey] = useState<string | null>(null);
  const [uninstallError, setUninstallError] = useState("");

  const counts = useMemo(() => adoptedCategoryCounts(copies), [copies]);
  const visibleCopies = useMemo(() => filterAdoptedCopies(copies, category), [copies, category]);
  const upgradableCount = error ? 0 : counts.all.updates;

  const activeCopy = useMemo(() => {
    if (selected) {
      const matched = visibleCopies.find((c) => c.type === selected.type && c.localId === selected.localId);
      if (matched) return matched;
    }
    return visibleCopies[0];
  }, [visibleCopies, selected]);

  useEffect(() => {
    setShowMerge(false);
    setConfirmKey(null);
    setRemoveBrowsers(false);
    setUninstallError("");
  }, [activeCopy?.type, activeCopy?.localId]);

  const closeLabel = pt("path.adopted.back");
  const activeManualScaffold = Boolean(activeCopy && isManualScaffoldCopy(activeCopy));
  const mergeAction = useMemo(
    () =>
      showMerge && activeCopy?.update && !isManualScaffoldCopy(activeCopy)
        ? {
            mode: "merge" as const,
            localId: activeCopy.localId,
            target: activeCopy.update,
            expectedBase: activeCopy.base,
          }
        : undefined,
    [showMerge, activeCopy],
  );
  const fieldAction = useMemo(
    () =>
      mergeAction && activeCopy && activeCopy.type !== "skill"
        ? {
            ...mergeAction,
            resource: activeCopy.type === "identity_template" ? ("identity" as const) : activeCopy.type,
          }
        : undefined,
    [mergeAction, activeCopy],
  );
  const previewKey =
    activeCopy && mergeAction
      ? [activeCopy.type, mergeAction.localId, mergeAction.target.commit, mergeAction.expectedBase.commit].join("/")
      : undefined;

  function openLocalResource(copy: MarketAdoptedCopy) {
    if (copy.type === "identity_template") {
      onViewLocalIdentity?.(copy.localId);
      return;
    }
    if (!bridge) return;
    if (copy.type === "group_template") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-templates",
          section: "templates",
          tab: "mine",
          itemId: copy.localId,
        })
        .catch(() => undefined);
      return;
    }
    if (copy.type === "secretary_template") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-secretary",
          section: "secretary",
          tab: "mine",
          secretaryId: copy.localId,
        })
        .catch(() => undefined);
      return;
    }
    if (copy.type === "skill" || copy.type === "mcp") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-shiko-hand-of-ai",
          tab: copy.type,
          itemId: copy.localId,
        })
        .catch(() => undefined);
      return;
    }
    if (copy.type === "provider_preset") {
      void bridge
        .invoke("shell.navigate", {
          pageId: "plugin-shiko-gate-of-ai",
          itemId: copy.localId,
        })
        .catch(() => undefined);
    }
  }

  const openCopyEvaluation = (copy: MarketAdoptedCopy) => {
    if (!bridge) return;
    void bridge
      .invoke<{ evaluationOpen?: boolean }>("shell.overlay.setEvaluation", {
        open: true,
        request: {
          action: "market",
          itemId: copy.base.id,
          intentVersion: copy.base.version,
          intentCommit: copy.base.commit,
          mode: "run",
          subjectName: copy.name ?? copy.base.id,
          subjectType: copy.type,
          originBookmark: "market",
        },
      })
      .then((res) => {
        if (!res?.evaluationOpen) void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined);
      })
      .catch(() => void bridge.invoke("shell.navigate", { pageId: "evaluation" }).catch(() => undefined));
  };

  async function handleUninstall(copy: MarketAdoptedCopy) {
    if (!bridge || copy.type !== "identity_template" || uninstallingKey) return;
    const key = copyKey(copy);
    setUninstallingKey(key);
    setUninstallError("");
    onBusy(true);
    try {
      await bridge.invoke("core.identities.remove", { identity: copy.localId, removeBrowsers });
      setConfirmKey(null);
      setRemoveBrowsers(false);
      if (selected?.localId === copy.localId && selected.type === copy.type) onClose();
      onApplied();
    } catch (failure) {
      setUninstallError(errorText(failure));
    } finally {
      setUninstallingKey(null);
      onBusy(false);
    }
  }

  const activeKey = activeCopy ? copyKey(activeCopy) : null;
  const confirming = Boolean(activeKey && confirmKey === activeKey);
  const busyHere = Boolean(activeKey && uninstallingKey === activeKey);
  const canViewLocalActive = Boolean(
    activeCopy &&
      (activeCopy.type === "identity_template"
        ? Boolean(onViewLocalIdentity)
        : Boolean(bridge && !activeManualScaffold)),
  );

  const detail = !activeCopy ? (
    <EmptyState
      center
      title={pt("path.adopted.selectEmptyTitle")}
      text={pt("path.adopted.selectEmptyText")}
    />
  ) : mergeAction ? (
    fieldAction ? (
      <MarketFieldLifecycle
        key={previewKey}
        action={fieldAction}
        onClose={() => setShowMerge(false)}
        onApplied={() => {
          setShowMerge(false);
          onApplied();
        }}
        onBusy={onBusy}
        closeLabel={closeLabel}
      />
    ) : (
      <MarketSkillLifecycle
        key={previewKey}
        action={mergeAction}
        onClose={() => setShowMerge(false)}
        onApplied={() => {
          setShowMerge(false);
          onApplied();
        }}
        onBusy={onBusy}
        closeLabel={closeLabel}
      />
    )
  ) : (
    <section className="market-inspector" aria-label={activeCopy.name ?? activeCopy.base.id}>
      {tier === "mobile" && (
        <div className="market-adopted-mobile-back">
          <Button size="small" variant="quiet" onClick={() => setMobileView("list")}>
            ← {pt("path.adopted.backList")}
          </Button>
        </div>
      )}
      <div className="market-adopted-detail-head">
        <h2>{activeCopy.name ?? activeCopy.base.id}</h2>
        <div className="market-adopted-detail-badges">
          <StatusBadge tone="idle">{marketTypeName(activeCopy.type, en)}</StatusBadge>
          {activeManualScaffold ? (
            <StatusBadge tone="idle">{pt("path.adopted.manualScaffoldBadge")}</StatusBadge>
          ) : activeCopy.update ? (
            <StatusBadge tone="waiting">{pt("path.card.hasUpdate")}</StatusBadge>
          ) : (
            <StatusBadge tone="ok">{pt("path.adopted.upToDate")}</StatusBadge>
          )}
        </div>
      </div>

      <dl className="market-adopted-detail-meta">
        <dt>{pt("path.adopted.detailLocalCopy")}</dt>
        <dd><code>{activeCopy.localId}</code></dd>
        <dt>{pt("path.adopted.detailVersion")}</dt>
        <dd className="market-num">
          v{activeCopy.base.version}
          {!activeManualScaffold && activeCopy.update && <> → v{activeCopy.update.version}</>}
        </dd>
        <dt>{pt("path.adopted.detailSource")}</dt>
        <dd><code>{activeCopy.base.id}</code></dd>
      </dl>

      {activeManualScaffold && <p className="market-field-note">{pt("path.adopted.manualScaffoldNote")}</p>}
      {uninstallError && <p className="market-issue" role="alert">{uninstallError}</p>}

      <div className="market-actions market-adopted-actions">
        {activeManualScaffold ? (
          <>
            {bridge && (
              <Button size="small" variant="primary" disabled={busy} onClick={() => openLocalResource(activeCopy)}>
                {pt("path.adopted.openGateOfAi")}
              </Button>
            )}
            <Button
              size="small"
              variant="quiet"
              disabled={busy}
              onClick={() => onMarket(activeCopy.update ?? activeCopy.base)}
            >
              {pt("path.adopted.installNewCopy")}
            </Button>
          </>
        ) : (
          <>
            {activeCopy.update && (
              <Button size="small" variant="primary" disabled={busy || !!error} onClick={() => setShowMerge(true)}>
                {pt("path.adopted.preview")}
              </Button>
            )}
            {assessmentSubjectType(activeCopy.base.id) && (
              <Button
                size="small"
                variant={activeCopy.update ? "quiet" : "primary"}
                disabled={busy}
                onClick={() => openCopyEvaluation(activeCopy)}
              >
                {pt("path.adopted.runEval")}
              </Button>
            )}
            {canViewLocalActive && (
              <Button size="small" variant="quiet" disabled={busy} onClick={() => openLocalResource(activeCopy)}>
                {pt("path.adopted.viewLocal")}
              </Button>
            )}
            <Button size="small" variant="quiet" disabled={busy} onClick={() => onMarket(activeCopy.update ?? activeCopy.base)}>
              {pt("path.adopted.openInMarket")}
            </Button>
            {activeCopy.type === "identity_template" && bridge && !confirming && (
              <Button
                size="small"
                variant="quiet"
                disabled={busy}
                onClick={() => {
                  setUninstallError("");
                  setRemoveBrowsers(false);
                  setConfirmKey(activeKey);
                }}
              >
                {pt("path.adopted.uninstall")}
              </Button>
            )}
          </>
        )}
      </div>

      {confirming && (
        <div className="market-uninstall-confirm" role="alert">
          <label className="market-check">
            <input
              type="checkbox"
              checked={removeBrowsers}
              disabled={busyHere}
              onChange={(e) => setRemoveBrowsers(e.target.checked)}
            />
            <span>{pt("path.adopted.removeBrowsers")}</span>
          </label>
          <div className="market-adopted-confirm-actions">
            <Button size="small" variant="danger" busy={busyHere} onClick={() => void handleUninstall(activeCopy)}>
              {pt("path.adopted.confirmUninstall")}
            </Button>
            <Button
              size="small"
              variant="quiet"
              disabled={busyHere}
              onClick={() => {
                setRemoveBrowsers(false);
                setConfirmKey(null);
              }}
            >
              {pt("path.adopted.cancel")}
            </Button>
          </div>
        </div>
      )}
    </section>
  );

  return (
    <div className="paper-scroll-body sp-market-market">
      <div className="sp-instrument">
        <ListDetailLayout
          workbench
          splitShare={tier === "tablet" ? 40 : 34}
          mode={copies.length > 0 ? viewMode : "list"}
          onModeChange={setViewMode}
          mobileView={mobileView}
          listTitle={pt("path.tab.adopted")}
          listCount={visibleCopies.length}
          listActions={
            <>
              {upgradableCount > 0 && (
                <StatusBadge tone="waiting">
                  <span className="market-num">{pt("path.adopted.count", { count: upgradableCount })}</span>
                </StatusBadge>
              )}
              <Button size="small" busy={loading} disabled={busy} onClick={() => void reload(true)}>
                {pt("path.adopted.refresh")}
              </Button>
            </>
          }
          list={
            <>
              {(error || catalogUnavailable) && (
                <p className="market-issue" role="alert">
                  {error || pt("path.adopted.unavailable")}
                </p>
              )}
              {copies.length > 0 && (
                <div className="market-adopted-filters" role="group" aria-label={pt("path.adopted.filterAria")}>
                  {ADOPTED_CATEGORIES.map((item) => {
                    const stats = counts[item.id];
                    const active = category === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="market-adopted-pill"
                        aria-pressed={active}
                        disabled={busy}
                        onClick={() => setCategory(item.id)}
                      >
                        <span>{pt(item.labelKey)}</span>
                        <span className="market-adopted-pill-count market-num">{stats.total}</span>
                        {stats.updates > 0 && !error && (
                          <span className="market-adopted-pill-dot market-num" aria-hidden="true">
                            +{stats.updates}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
              {!copies.length && !loading && (
                <EmptyState
                  center
                  title={pt("path.adopted.empty")}
                  actions={<Button onClick={() => onMarket()}>{pt("path.tab.market")}</Button>}
                />
              )}
              {copies.length > 0 && visibleCopies.length === 0 && (
                <EmptyState
                  inline
                  title={pt("path.adopted.catEmpty")}
                  actions={
                    <Button size="small" variant="quiet" onClick={() => setCategory("all")}>
                      {pt("path.adopted.showAll")}
                    </Button>
                  }
                />
              )}
              {visibleCopies.length > 0 && (
                <ul className="market-adopted-copies" aria-label={pt("path.tab.adopted")}>
                  {visibleCopies.map((copy) => {
                    const key = copyKey(copy);
                    const isSelected = activeKey === key;
                    const manualScaffold = isManualScaffoldCopy(copy);
                    return (
                      <li
                        key={key}
                        className={`market-adopted-item${isSelected ? " is-selected" : ""}${manualScaffold ? " is-scaffold" : ""}`}
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => {
                          if (busy) return;
                          onPreview(copy);
                          setMobileView("detail");
                          if (viewMode === "list") setViewMode("split");
                        }}
                      >
                        <div className="market-adopted-meta">
                          <div className="market-adopted-title-row">
                            <strong>{copy.name ?? copy.base.id}</strong>
                            <span className="market-mini-chip">{marketTypeName(copy.type, en)}</span>
                          </div>
                          <p
                            className="market-adopted-sub market-num"
                            title={[copy.base.commit, copy.update?.commit].filter(Boolean).join(" → ")}
                          >
                            <code>{copy.localId}</code> · v{copy.base.version}
                            {!manualScaffold && copy.update && <> → v{copy.update.version}</>}
                          </p>
                          {manualScaffold && (
                            <small className="market-adopted-scaffold-note">{pt("path.adopted.manualScaffoldNote")}</small>
                          )}
                        </div>
                        {manualScaffold ? (
                          <StatusBadge tone="idle">{pt("path.adopted.manualScaffoldBadge")}</StatusBadge>
                        ) : copy.update ? (
                          <StatusBadge tone="waiting">{pt("path.card.hasUpdate")}</StatusBadge>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </>
          }
          detail={detail}
        />
      </div>
    </div>
  );
}
