import { useCallback, useEffect, useMemo, useState } from "react";
import type { ScenarioRef } from "@vortex-of-ai/ai-law-contracts";
import { Button, PaperSegmented, StatusBadge, useUiBridge } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketPin } from "@shiko-ai/system-shared/browser";
import type {
  LocalEvaluationInspectView,
  LocalEvaluationSubject,
  LocalMarketOrigin,
  LocalSubjectType,
} from "../../../src/market-local-evaluation.js";
import {
  MarketLocalEvaluationPanel,
  type LocalEvaluateLaunchRequest,
} from "./MarketLocalEvaluationPanel.js";
import { MarketSecretaryEvaluationPanel, type EvaluationMode } from "./MarketSecretaryEvaluationPanel.js";
import type { EvaluationSubjectMeta } from "./scenario-recommendations.js";
import { usePlatformOrigin } from "../usePlatformOrigin.js";

export interface EvaluationDrawerRequest {
  seq?: number;
  action?: string;
  itemId?: string;
  intentId?: string;
  intentVersion?: string;
  intentCommit?: string;
  mode?: EvaluationMode;
  originBookmark?: string;
  returnPageId?: string;
  subjectName?: string;
  subjectType?: string;
}

interface Props {
  open: boolean;
  request: EvaluationDrawerRequest | null;
  onClose: () => void;
  onPublishLocal?: (
    type: "identity" | "group_template" | "secretary_template",
    localId: string,
    companionScenarioRef?: ScenarioRef,
  ) => void;
  onNavigateGroups?: (workspaceId: string) => void;
  onEditEngine?: (subject: LocalEvaluationSubject) => void;
}

const ORIGIN_RETURN_LABELS: Record<string, string> = {
  "written-secretary": "返回秘书",
  "written-groups": "返回项目组",
  "written-templates": "返回项目组模板",
  "written-chat": "返回对话",
  market: "返回市场",
  evaluation: "返回评测",
  "plugin-shiko-path-of-ai": "返回",
};

const TYPE_LABELS: Record<string, string> = {
  identity: "身份",
  identity_template: "身份模板",
  secretary: "秘书",
  secretary_template: "秘书模板",
  group_template: "项目组模板",
  group: "项目组",
  market: "市场模板",
};

function parseLocalSubjectType(value?: string): LocalSubjectType | undefined {
  if (value === "identity" || value === "secretary" || value === "group_template" || value === "group") {
    return value;
  }
  return undefined;
}

function marketTypeForLocal(type: LocalSubjectType): string {
  if (type === "identity") return "identity_template";
  if (type === "secretary") return "secretary_template";
  return "group_template";
}

function marketTypeFromItemId(id: string): string {
  if (id.startsWith("identity-templates/")) return "identity_template";
  if (id.startsWith("secretary-templates/")) return "secretary_template";
  if (id.startsWith("group-templates/")) return "group_template";
  return "market";
}

export function UnifiedEvaluationDrawer({
  open,
  request,
  onClose,
  onPublishLocal,
  onNavigateGroups,
  onEditEngine,
}: Props) {
  const bridge = useUiBridge();
  const platformOrigin = usePlatformOrigin(open);
  const [busy, setBusy] = useState(false);
  const [channel, setChannel] = useState<"market" | "local">("local");
  const [marketOrigin, setMarketOrigin] = useState<LocalMarketOrigin | undefined>(undefined);
  const [resolvedName, setResolvedName] = useState<string | undefined>(undefined);
  const [probingOrigin, setProbingOrigin] = useState(false);

  const isDirectMarket = request?.action === "market" && Boolean(request.itemId && request.intentVersion && request.intentCommit);
  const directPin = useMemo<MarketPin | undefined>(() => {
    if (!isDirectMarket || !request?.itemId || !request.intentVersion || !request.intentCommit) return undefined;
    return {
      id: request.itemId,
      version: request.intentVersion,
      commit: request.intentCommit,
    };
  }, [isDirectMarket, request?.itemId, request?.intentVersion, request?.intentCommit]);

  const localSubjectType = parseLocalSubjectType(request?.action);
  const localSubject = useMemo<LocalEvaluationSubject | undefined>(() => {
    if (isDirectMarket || !localSubjectType || !request?.itemId) return undefined;
    return { type: localSubjectType, localId: request.itemId };
  }, [isDirectMarket, localSubjectType, request?.itemId]);

  // Probe marketOrigin immediately when opening for a local subject so unmodified market copies
  // open straight into the Web-reportable official channel without forcing an extra click.
  useEffect(() => {
    if (!open || !request) return;
    setResolvedName(request.subjectName);
    if (isDirectMarket) {
      setMarketOrigin(undefined);
      setChannel("market");
      setProbingOrigin(false);
      return;
    }
    if (!bridge || !localSubject) {
      setMarketOrigin(undefined);
      setChannel("local");
      setProbingOrigin(false);
      return;
    }
    let alive = true;
    setProbingOrigin(true);
    setMarketOrigin(undefined);
    void bridge
      .invoke<LocalEvaluationInspectView>("evaluation.local.inspect", localSubject)
      .then(res => {
        if (!alive) return;
        setMarketOrigin(res.marketOrigin);
        if (res.blueprint?.name) setResolvedName(res.blueprint.name);
        else if (res.marketOrigin?.name) setResolvedName(res.marketOrigin.name);
        // If user came from chat distill with a specific local scenario slug, stay in local channel so that question is pre-selected.
        if (request.intentId) {
          setChannel("local");
        } else if (res.marketOrigin?.unmodified === true) {
          setChannel("market");
        } else {
          setChannel("local");
        }
      })
      .catch(() => {
        if (!alive) return;
        setMarketOrigin(undefined);
        setChannel("local");
      })
      .finally(() => {
        if (alive) setProbingOrigin(false);
      });
    return () => {
      alive = false;
    };
  }, [open, request?.seq, isDirectMarket, localSubject?.type, localSubject?.localId, request?.intentId, request?.subjectName, bridge]);

  // Esc closes drawer when no nested dialog is open.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      const openDialog = document.querySelector("dialog[open], [role='dialog'][aria-modal='true']");
      if (openDialog) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  const handleInspectReady = useCallback(
    (info: { subject: LocalEvaluationSubject; name?: string; marketOrigin?: LocalMarketOrigin }) => {
      if (info.name) setResolvedName(info.name);
      if (info.marketOrigin !== undefined) setMarketOrigin(info.marketOrigin);
    },
    [],
  );

  const localLaunchRequest = useMemo<LocalEvaluateLaunchRequest | null>(() => {
    if (!open || !request || isDirectMarket) return null;
    return {
      seq: request.seq ?? 1,
      subjectType: localSubjectType,
      localId: request.itemId,
      scenarioSlug: request.intentId,
    };
  }, [open, request, isDirectMarket, localSubjectType]);

  if (!open || !request) return null;

  const activeMarketPin = directPin ?? marketOrigin?.pin;
  const activeSubjectTypeLabel = isDirectMarket
    ? TYPE_LABELS[request.subjectType ?? (directPin ? marketTypeFromItemId(directPin.id) : "market")] ?? "市场模板"
    : localSubjectType
      ? TYPE_LABELS[localSubjectType]
      : "AI 配置";
  const displayTitle = resolvedName || marketOrigin?.name || request.itemId || "选择评测对象";
  const returnKey = request.returnPageId ?? request.originBookmark ?? "";
  const closeLabel = ORIGIN_RETURN_LABELS[returnKey] ?? "关闭";

  const marketSubjectMeta: EvaluationSubjectMeta | undefined = activeMarketPin
    ? {
        id: activeMarketPin.id,
        name: resolvedName ?? marketOrigin?.name ?? activeMarketPin.id,
        type: isDirectMarket
          ? request.subjectType ?? marketTypeFromItemId(activeMarketPin.id)
          : localSubjectType
            ? marketTypeForLocal(localSubjectType)
            : marketTypeFromItemId(activeMarketPin.id),
      }
    : undefined;

  const webEvalUrl = activeMarketPin
    ? `${platformOrigin}/eval?subject=${encodeURIComponent(activeMarketPin.id)}`
    : `${platformOrigin}/eval`;

  const showModeSwitch = !isDirectMarket && Boolean(marketOrigin?.pin);

  return (
    <div className="eval-drawer-root" role="region" aria-label="统一评测考场">
      <button
        type="button"
        className="eval-drawer-scrim"
        aria-label="关闭评测抽屉"
        onClick={() => {
          if (!busy) onClose();
        }}
      />
      <aside className="eval-drawer-panel sp-market-market">
        <header className="eval-drawer-header">
          <div className="eval-drawer-title-group">
            <h2 className="eval-drawer-title">评测 · {displayTitle}</h2>
            <StatusBadge tone="idle">{activeSubjectTypeLabel}</StatusBadge>
          </div>
          <div className="eval-drawer-header-actions">
            {bridge?.openExternal && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => void bridge.openExternal?.(webEvalUrl).catch(() => undefined)}
              >
                在 Web 看公开榜 ↗
              </Button>
            )}
            <Button size="small" variant="quiet" disabled={busy} onClick={onClose}>
              {closeLabel}
            </Button>
          </div>
        </header>

        <div className="eval-drawer-origin-bar">
          <div className="eval-drawer-origin-pill">
            {isDirectMarket && directPin ? (
              <>
                <span className="eval-drawer-dot is-market" aria-hidden="true" />
                <span>市场原版 v{directPin.version} · 考完可直接上报 Web 评测档案</span>
              </>
            ) : probingOrigin ? (
              <span>正在识别当前配置来源…</span>
            ) : marketOrigin?.unmodified === true ? (
              <>
                <span className="eval-drawer-dot is-market" aria-hidden="true" />
                <span>
                  市场原版（{marketOrigin.name ?? marketOrigin.pin.id} v{marketOrigin.pin.version}）· 选用公共题考完可直接上报 Web
                </span>
              </>
            ) : marketOrigin ? (
              <>
                <span className="eval-drawer-dot is-modified" aria-hidden="true" />
                <span>
                  本地定制版（基于 {marketOrigin.name ?? marketOrigin.pin.id} v{marketOrigin.pin.version}）· 考完保存在本机
                </span>
              </>
            ) : (
              <>
                <span className="eval-drawer-dot is-local" aria-hidden="true" />
                <span>本地自建 · 考完保存在本机，满意后可发布模板或投稿考题到社区</span>
              </>
            )}
          </div>

          {showModeSwitch && (
            <PaperSegmented
              size="small"
              ariaLabel="切换评测模式"
              value={channel}
              options={
                marketOrigin?.unmodified === true
                  ? [
                      { value: "market", label: "公共题（可上报 Web）" },
                      { value: "local", label: "本机私题 / 出题" },
                    ]
                  : [
                      { value: "local", label: "测当前本地版" },
                      { value: "market", label: "改测市场原版（可上报 Web）" },
                    ]
              }
              onChange={next => setChannel(next as "market" | "local")}
            />
          )}
        </div>

        <div className="eval-drawer-body">
          {probingOrigin ? (
            <p role="status" className="market-field-note">
              正在准备考场与适用考题…
            </p>
          ) : channel === "market" && activeMarketPin ? (
            <MarketSecretaryEvaluationPanel
              key={`${activeMarketPin.id}@${activeMarketPin.version}@${activeMarketPin.commit}@${request.mode ?? "run"}`}
              pin={activeMarketPin}
              mode={request.mode ?? "run"}
              subjectMeta={marketSubjectMeta}
              drawerMode
              onBusy={setBusy}
              onClose={onClose}
            />
          ) : (
            <MarketLocalEvaluationPanel
              active={open}
              drawerMode
              launchRequest={localLaunchRequest}
              onInspectReady={handleInspectReady}
              onEditEngine={onEditEngine}
              onPublishLocal={onPublishLocal}
              onNavigateGroups={onNavigateGroups}
            />
          )}
        </div>
      </aside>
    </div>
  );
}
