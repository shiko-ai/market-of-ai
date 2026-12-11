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
import type { useMarketAdopted } from "../useMarketAdopted.js";
import { errorText } from "../identity-model.js";
import { pt } from "../i18n.js";
import { MarketFieldLifecycle } from "./MarketFieldLifecycle.js";
import { MarketSkillLifecycle } from "./MarketSkillLifecycle.js";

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
  const [viewMode, setViewMode] = useState<ListDetailMode>("split");
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [showMerge, setShowMerge] = useState(false);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [removeBrowsers, setRemoveBrowsers] = useState(false);
  const [uninstallingKey, setUninstallingKey] = useState<string | null>(null);
  const [uninstallError, setUninstallError] = useState("");

  const activeCopy = useMemo(() => {
    if (selected) {
      const matched = copies.find((c) => c.type === selected.type && c.localId === selected.localId);
      if (matched) return matched;
    }
    return copies[0];
  }, [copies, selected]);

  useEffect(() => {
    setShowMerge(false);
    setConfirmKey(null);
    setRemoveBrowsers(false);
    setUninstallError("");
  }, [activeCopy?.type, activeCopy?.localId]);

  const closeLabel = en ? "Back to copy details" : "返回详情";
  const mergeAction = useMemo(
    () =>
      showMerge && activeCopy?.update && !activeCopy.needsRebind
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

  const count = error ? 0 : copies.filter((copy) => copy.update && !copy.needsRebind).length;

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

  const detail = !activeCopy ? (
    <EmptyState
      center
      title={en ? "Select an installed resource" : "选择左侧已安装条目查看详情"}
      text={en ? "Review version status, upgrades, evaluations, and local actions." : "可在此查看版本状态、升级差异、发起评测或管理本机副本。"}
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
        <div style={{ marginBottom: 10 }}>
          <Button size="small" variant="quiet" onClick={() => setMobileView("list")}>
            ← {en ? "List" : "返回列表"}
          </Button>
        </div>
      )}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <h2>{activeCopy.name ?? activeCopy.base.id}</h2>
        <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <StatusBadge tone="idle">{marketTypeName(activeCopy.type, en)}</StatusBadge>
          {activeCopy.update && !activeCopy.needsRebind ? (
            <StatusBadge tone="waiting">{pt("path.card.hasUpdate")}</StatusBadge>
          ) : (
            <StatusBadge tone="ok">{en ? "Up to date" : "已是最新"}</StatusBadge>
          )}
        </div>
      </div>

      <dl className="market-adopted-detail-meta">
        <dt>{en ? "Local copy" : "本机副本"}</dt>
        <dd><code>{activeCopy.localId}</code></dd>
        <dt>{en ? "Installed version" : "当前版本"}</dt>
        <dd>
          v{activeCopy.base.version}
          {activeCopy.update && <> → v{activeCopy.update.version}</>}
        </dd>
        <dt>{en ? "Market source" : "市场来源"}</dt>
        <dd><code>{activeCopy.base.id}</code></dd>
      </dl>

      {activeCopy.needsRebind && <p className="market-field-note">{pt("path.adopted.rebind")}</p>}
      {uninstallError && <p className="market-issue" role="alert">{uninstallError}</p>}

      <div className="market-actions">
        {activeCopy.update &&
          (activeCopy.needsRebind ? (
            <Button size="small" variant="primary" disabled={busy} onClick={() => onMarket(activeCopy.update)}>
              {pt("path.adopted.release")}
            </Button>
          ) : (
            <Button size="small" variant="primary" disabled={busy || !!error} onClick={() => setShowMerge(true)}>
              {pt("path.adopted.preview")}
            </Button>
          ))}
        {assessmentSubjectType(activeCopy.base.id) && (
          <Button
            size="small"
            variant={activeCopy.update ? "quiet" : "primary"}
            disabled={busy}
            onClick={() => openCopyEvaluation(activeCopy)}
          >
            {en ? "Evaluate" : "评测"}
          </Button>
        )}
        {activeCopy.type === "identity_template" && onViewLocalIdentity && (
          <Button size="small" variant="quiet" disabled={busy} onClick={() => onViewLocalIdentity(activeCopy.localId)}>
            {en ? "View local" : "去本地查看"}
          </Button>
        )}
        <Button size="small" variant="quiet" disabled={busy} onClick={() => onMarket(activeCopy.update ?? activeCopy.base)}>
          {en ? "Open in Market" : "在市场查看"}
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
            {en ? "Uninstall" : "卸载"}
          </Button>
        )}
      </div>

      {confirming && (
        <div className="market-uninstall-confirm" style={{ marginTop: 14 }}>
          <label className="market-check">
            <input
              type="checkbox"
              checked={removeBrowsers}
              disabled={busyHere}
              onChange={(e) => setRemoveBrowsers(e.target.checked)}
            />
            <span>{en ? "Also delete browser profile" : "同时删除浏览器资料（默认保留以便重装复用）"}</span>
          </label>
          <div style={{ display: "inline-flex", gap: 6 }}>
            <Button size="small" variant="danger" busy={busyHere} onClick={() => void handleUninstall(activeCopy)}>
              {en ? "Confirm" : "确认卸载"}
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
              {en ? "Cancel" : "取消"}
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
          listCount={copies.length}
          listActions={
            <>
              {count > 0 && <StatusBadge tone="waiting">{pt("path.adopted.count", { count })}</StatusBadge>}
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
              {!copies.length && !loading && (
                <EmptyState
                  center
                  title={pt("path.adopted.empty")}
                  actions={<Button onClick={() => onMarket()}>{pt("path.tab.market")}</Button>}
                />
              )}
              {copies.length > 0 && (
                <ul className="market-adopted-copies" aria-label={pt("path.tab.adopted")}>
                  {copies.map((copy) => {
                    const key = copyKey(copy);
                    const isSelected = activeKey === key;
                    return (
                      <li
                        key={key}
                        className={isSelected ? "is-selected" : undefined}
                        aria-current={isSelected ? "true" : undefined}
                        onClick={() => {
                          if (busy) return;
                          onPreview(copy);
                          setMobileView("detail");
                          if (viewMode === "list") setViewMode("split");
                        }}
                      >
                        <div>
                          <strong>{copy.name ?? copy.base.id}</strong>
                          <p>
                            {marketTypeName(copy.type, en)} · <code>{copy.localId}</code> · v{copy.base.version}
                            {copy.update && <> → v{copy.update.version}</>}
                          </p>
                          {copy.needsRebind && <small>{pt("path.adopted.rebind")}</small>}
                        </div>
                        {copy.update && !copy.needsRebind && (
                          <StatusBadge tone="waiting">{pt("path.card.hasUpdate")}</StatusBadge>
                        )}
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
