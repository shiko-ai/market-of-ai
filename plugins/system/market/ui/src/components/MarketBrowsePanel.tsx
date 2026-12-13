import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ScenarioRef } from "@vortex-of-ai/ai-law-contracts";
import { MarketCatalogList, Button, marketPin, nextSelectionAfterCatalogRefresh, usePaperToast, useUiBridge, useUiEvent, useUiLocale } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketAdoptedCopy, MarketCatalogItem, MarketCatalogView, MarketPin } from "@shiko-ai/system-shared/browser";
import type { PurposeTemplateType } from "@shiko-ai/system-shared/browser";
import { errorText } from "../identity-model.js";
import { MarketInstallPanel } from "./MarketInstallPanel.js";
import { MarketPublicationPanel, type MarketPublicationMode } from "./MarketPublicationPanel.js";
import { pt } from "../i18n.js";

export type MarketSelection =
  | { sequence: number; pin: MarketPin; source?: "focus" | "user" | "refresh"; returnPageId?: string }
  | { sequence: number; error: string; source?: "focus" | "user" | "refresh"; returnPageId?: string };

const FOCUS_REFRESH_TTL_MS = 30_000;

const templateDirectory = { identity_template: "identity-templates", secretary_template: "secretary-templates", group_template: "group-templates" } as const;
const harnessLabels: Record<string, string> = {
  "codex-cli": "Codex CLI", "claude-code-cli": "Claude Code CLI", "antigravity-desktop": "Antigravity 桌面端", "opencode-cli": "OpenCode CLI",
};

function cardComposition(item: MarketCatalogItem, en: boolean) {
  const profile = item.card_profile;
  const harness = profile?.kind === "identity_template" ? profile.harness
    : item.type === "identity_template" && typeof item.compat?.target_id === "string" ? item.compat.target_id : undefined;
  let facts: Array<string | undefined> = [];
  if (profile?.kind === "identity_template") {
    facts = [harnessLabels[profile.harness] ?? profile.harness, profile.model, profile.reasoning_effort,
      en ? profile.tool_count + " tools" : profile.tool_count + " 个工具"];
  } else if (profile?.kind === "secretary_template") {
    facts = [profile.identity_name ?? profile.identity_id, profile.has_soul ? en ? "Working boundaries" : "行事边界" : undefined,
      profile.has_memory_template ? en ? "Initial memory" : "初始记忆" : undefined];
  } else if (profile?.kind === "group_template") {
    facts = [en ? profile.member_count + " members" : profile.member_count + " 人编制",
      profile.lead_name && (en ? "Lead " : "负责人 ") + profile.lead_name];
  } else if (harness) facts = [harnessLabels[harness] ?? harness];
  const line = facts.filter(Boolean).join(" · ");
  return line ? <p className="market-card-composition" title={line}>{line}</p> : null;
}

export interface PublishLaunchRequest {
  seq: number;
  mode: MarketPublicationMode;
  localId?: string;
  allowedTypes?: readonly ("skill" | "mcp" | "identity" | "group_template" | "secretary_template" | "provider_preset")[];
  companionScenarioRef?: ScenarioRef;
  returnLabel?: string;
  onReturn?: () => void;
  onOfflineExport?: () => void;
}

interface Props {
  active: boolean;
  selection: MarketSelection | null;
  onSelect: (pin: MarketPin, options?: { source?: "user" | "refresh" }) => void;
  onClear: (options?: { source?: "user" | "refresh" }) => void;
  onBusy: (busy: boolean) => void;
  onInstalled: () => void;
  updates: MarketAdoptedCopy[];
  onAdopted: () => void;
  reloadAdopted: (refresh: boolean) => Promise<void>;
  onViewLocalIdentity?: (localId: string) => void;
  onReturnToPage?: (pageId: string) => void;
  publishRequest?: PublishLaunchRequest | null;
  onClearPublishRequest?: () => void;
}

function catalogSignature(catalog?: MarketCatalogView): string {
  if (!catalog) return "";
  const rows = [...catalog.items]
    .map(item => `${item.id}@${item.version}@${item.commit_sha}`)
    .sort();
  return `${catalog.catalog_revision}|${rows.join(",")}`;
}

export function MarketBrowsePanel({ active, selection, onSelect, onClear, onBusy, onInstalled, updates, onAdopted, reloadAdopted, onViewLocalIdentity, onReturnToPage, publishRequest, onClearPublishRequest }: Props) {
  const bridge = useUiBridge();
  const en = useUiLocale().startsWith("en");
  const toast = usePaperToast();
  const [visible, setVisible] = useState(true);
  useUiEvent<{ visible?: boolean }>("shell.visibility", payload => {
    if (typeof payload?.visible === "boolean") setVisible(payload.visible);
  });
  const effectiveActive = active && visible;
  const [catalog, setCatalog] = useState<MarketCatalogView>();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [publication, setPublication] = useState<MarketPublicationMode>();
  const [publicationLocalId, setPublicationLocalId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const request = useRef(0);
  const catalogRef = useRef<MarketCatalogView | undefined>(undefined);
  const loadingRef = useRef(false);
  const busyRef = useRef(false);
  const dirtyRef = useRef(false);
  const followLatestRef = useRef(false);
  const lastRefreshAtRef = useRef(0);
  const activePublication = publishRequest?.mode ?? publication;
  const publicationOpenRef = useRef(Boolean(activePublication));
  publicationOpenRef.current = Boolean(activePublication);
  const pin = selection && "pin" in selection ? selection.pin : null;
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const handleBusy = useCallback((value: boolean) => {
    busyRef.current = value;
    setBusy(value);
    onBusy(value);
  }, [onBusy]);
  const handleDirtyChange = useCallback((nextDirty: boolean) => {
    dirtyRef.current = nextDirty;
    setDirty(nextDirty);
  }, []);
  const syncSelectionWithCatalog = useCallback((next: MarketCatalogView, previousCatalog: MarketCatalogView | undefined) => {
    const currentPin = pinRef.current;
    if (!currentPin) return;
    if (publicationOpenRef.current || dirtyRef.current) {
      const stillPresent = next.items.some(item => item.id === currentPin.id && item.version === currentPin.version && item.commit_sha === currentPin.commit)
        || next.releases.some(release => release.id === currentPin.id && release.version === currentPin.version && release.commit_sha === currentPin.commit);
      if (!stillPresent) onClear({ source: "refresh" });
      return;
    }
    const updatedPin = nextSelectionAfterCatalogRefresh(currentPin, previousCatalog, next, followLatestRef.current);
    if (!updatedPin) {
      onClear({ source: "refresh" });
    } else if (
      updatedPin.id !== currentPin.id ||
      updatedPin.version !== currentPin.version ||
      updatedPin.commit !== currentPin.commit
    ) {
      onSelect(updatedPin, { source: "refresh" });
    }
  }, [onClear, onSelect]);
  const reload = useCallback(async (refresh: boolean, manual = false) => {
    if (!bridge) return;
    const seq = ++request.current;
    loadingRef.current = true;
    setLoading(true);
    setLoadError("");
    const beforeSig = catalogSignature(catalogRef.current);
    try {
      const next = await bridge.invoke<MarketCatalogView>("market.list", { refresh });
      if (seq === request.current) {
        if (refresh) lastRefreshAtRef.current = Date.now();
        const previousCatalog = catalogRef.current;
        catalogRef.current = next;
        setCatalog(next);
        syncSelectionWithCatalog(next, previousCatalog);
        void reloadAdopted(false);
        if (manual) {
          const afterSig = catalogSignature(next);
          const count = next.items.length;
          if (beforeSig && beforeSig === afterSig) {
            toast.push({
              tone: "info",
              title: en ? "Catalog is up to date" : "目录已是最新",
              text: en ? `${count} resources available, no changes.` : `当前共 ${count} 项资源，暂无变更。`,
            });
          } else {
            toast.push({
              tone: "ok",
              title: en ? "Catalog refreshed" : "目录已更新",
              text: en ? `Synced latest catalog (${count} resources).` : `已同步最新目录（共 ${count} 项）。`,
            });
          }
        }
      }
    } catch (failure) {
      if (seq === request.current) {
        const message = errorText(failure);
        setLoadError(message);
        if (refresh && !catalogRef.current) {
          try {
            const cached = await bridge.invoke<MarketCatalogView>("market.list", { refresh: false });
            if (seq === request.current && cached) {
              catalogRef.current = cached;
              setCatalog(cached);
              void reloadAdopted(false);
            }
          } catch {
            // Keep primary refresh error visible when no local cache exists.
          }
        }
        if (manual) {
          toast.push({
            tone: "warn",
            title: en ? "Refresh failed" : "目录刷新失败",
            text: catalogRef.current
              ? (en ? `${message} Showing cached catalog.` : `${message} 当前仍显示本地缓存。`)
              : message,
          });
        }
      }
    } finally {
      if (seq === request.current) {
        loadingRef.current = false;
        setLoading(false);
      }
    }
  }, [bridge, en, reloadAdopted, syncSelectionWithCatalog, toast]);
  useEffect(() => {
    if (!effectiveActive) return;
    const timer = window.setTimeout(() => void reload(true), 0);
    return () => { window.clearTimeout(timer); loadingRef.current = false; request.current++; };
  }, [effectiveActive, reload]);
  useEffect(() => {
    if (!effectiveActive || !bridge || typeof window === "undefined") return;
    const onFocus = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (loadingRef.current || busyRef.current || publicationOpenRef.current) return;
      if (Date.now() - lastRefreshAtRef.current < FOCUS_REFRESH_TTL_MS) return;
      void reload(true);
    };
    window.addEventListener("focus", onFocus);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onFocus);
    };
  }, [bridge, effectiveActive, reload]);
  useEffect(() => {
    if (selection?.source === "focus") {
      followLatestRef.current = false;
    }
    if (selection && selection.source !== "refresh") {
      setPublication(undefined);
      setPublicationLocalId(undefined);
    }
  }, [selection]);
  useEffect(() => {
    if (busy || dirty || busyRef.current || dirtyRef.current || activePublication || !catalog) return;
    syncSelectionWithCatalog(catalog, catalog);
  }, [activePublication, busy, catalog, dirty, syncSelectionWithCatalog]);
  const publishedPin = (type: PurposeTemplateType, slug: string) => {
    const item = catalog?.items.find(row => row.id === templateDirectory[type] + "/" + slug.trim());
    return item && marketPin(item);
  };
  const handleOpenRow = useCallback((item: MarketCatalogItem) => {
    followLatestRef.current = true;
    onSelect(marketPin(item), { source: "user" });
  }, [onSelect]);
  const handleSelectVersion = useCallback((nextPin: MarketPin) => {
    followLatestRef.current = Boolean(
      catalogRef.current?.items.some(
        item => item.id === nextPin.id && item.version === nextPin.version && item.commit_sha === nextPin.commit,
      ),
    );
    onSelect(nextPin, { source: "user" });
  }, [onSelect]);
  const handleClearSelection = useCallback(() => {
    followLatestRef.current = false;
    onClear();
  }, [onClear]);
  if (activePublication) {
    return (
      <MarketPublicationPanel
        key={publishRequest ? `req-${publishRequest.seq}` : `manual-${activePublication}-${publicationLocalId ?? ""}`}
        initialMode={activePublication}
        initialLocalId={publishRequest?.localId ?? publicationLocalId}
        allowedTypes={publishRequest?.allowedTypes}
        returnLabel={publishRequest?.returnLabel}
        companionScenarioRef={publishRequest?.companionScenarioRef}
        onOfflineExport={publishRequest?.onOfflineExport}
        publishedPin={publishedPin}
        onClose={() => {
          const onReturn = publishRequest?.onReturn;
          setPublication(undefined);
          setPublicationLocalId(undefined);
          onClearPublishRequest?.();
          onReturn?.();
        }}
      />
    );
  }
  return <MarketCatalogList title={pt("path.market.title")} catalog={catalog} quickField="type" loading={loading} busy={busy} error={loadError}
    selectionKey={selection?.sequence} selectedId={pin?.id} onRefresh={() => void reload(true, true)}
    showCompactSummary cardComposition={(item, en) => cardComposition(item, en)}
    actions={<>
      {updates.length > 0 && (
        <Button size="small" onClick={onAdopted}>{pt("path.adopted.count", { count: updates.length })}</Button>
      )}
      <Button size="small" onClick={() => setPublication("identity")}>{en ? "Publish / Update" : "发布 / 更新"}</Button>
    </>}
    onOpen={handleOpenRow}
    onClearSelection={handleClearSelection}
    detail={selection && "error" in selection ? <section className="market-inspector">
      <h2>{en ? "Cannot open preview" : "无法打开安装预览"}</h2><p role="alert" className="market-issue">{selection.error}</p><Button onClick={() => {
        const ret = selection.returnPageId;
        handleClearSelection();
        if (ret) onReturnToPage?.(ret);
      }}>{selection.returnPageId ? (en ? "Back to previous page" : "返回原页面") : (en ? "Back to market" : "返回市场")}</Button>
    </section> : selection && pin ? (() => {
      const item = catalog?.items.find(row => row.id === pin.id);
      const subjectMeta = item ? { id: item.id, name: item.name, type: item.type, categories: item.categories, tags: item.tags } : { id: pin.id };
      const returnPageId = selection.returnPageId;
      const returnToOrigin = returnPageId && onReturnToPage ? () => {
        handleClearSelection();
        onReturnToPage(returnPageId);
      } : undefined;
      return <MarketInstallPanel key={selection.sequence} pin={pin} subjectMeta={subjectMeta} active={effectiveActive && !loading} onSelect={handleSelectVersion}
        versions={catalog?.releases.filter(r => r.id === pin.id) || []}
        autoOpenUpgradeOnFocus={selection.source === "focus"}
        returnLabel={returnToOrigin ? (en ? "Back to previous page" : "返回原页面") : undefined}
        onReturn={returnToOrigin}
        onCancel={returnToOrigin ?? handleClearSelection} onBusy={handleBusy} onDirtyChange={handleDirtyChange} onInstalled={() => { onInstalled(); void reload(false); }}
        onViewLocalIdentity={onViewLocalIdentity}
        onOpenPublishForCopy={(mode, localId) => { setPublicationLocalId(localId); setPublication(mode); }}
        onSkillContribution={() => setPublication("skillContribution")}
        onAuthorRevision={resource => setPublication(`${resource}Revision`)}/>;
    })() : undefined}/>;
}
