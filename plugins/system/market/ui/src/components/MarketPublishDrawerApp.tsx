import { useCallback, useEffect, useState } from "react";
import { normalizeScenarioRef, type ScenarioRef } from "@vortex-of-ai/ai-law-contracts";
import { PaperToastProvider, marketPin, useUiBridge, useUiEvent } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketCatalogView, PurposeTemplateType } from "@shiko-ai/system-shared/browser";
import { MarketPublicationPanel, type MarketPublicationMode } from "./MarketPublicationPanel.js";

const VALID_PUBLISH_MODES = new Set<string>([
  "skill", "skillById", "skillContribution", "mcp", "mcpRevision", "mcpContribution",
  "identity", "identityRevision", "identityContribution",
  "group_template", "group_templateRevision", "group_templateContribution",
  "secretary_template", "secretary_templateRevision", "secretary_templateContribution",
  "provider_preset", "provider_presetRevision", "provider_presetContribution",
  "telegram",
]);

const VALID_ALLOWED_TYPES = new Set<string>([
  "skill", "mcp", "identity", "group_template", "secretary_template", "provider_preset",
]);

type AllowedPublishType = "skill" | "mcp" | "identity" | "group_template" | "secretary_template" | "provider_preset";

const templateDirectory: Record<PurposeTemplateType, string> = {
  identity_template: "identity-templates",
  secretary_template: "secretary-templates",
  group_template: "group-templates",
};

interface PublishDrawerRequest {
  seq?: number;
  action?: string;
  mode?: string;
  itemId?: string;
  localId?: string;
  allowedTypes?: readonly string[];
  companionScenarioRef?: ScenarioRef;
  originBookmark?: string;
}

interface OverlayPublishStateResponse {
  available?: boolean;
  open?: boolean;
  request?: PublishDrawerRequest | null;
}

function resolveMode(request: PublishDrawerRequest | null): MarketPublicationMode {
  const raw = request?.mode ?? request?.action;
  return raw && VALID_PUBLISH_MODES.has(raw) ? (raw as MarketPublicationMode) : "identity";
}

function resolveAllowedTypes(request: PublishDrawerRequest | null): readonly AllowedPublishType[] | undefined {
  if (!Array.isArray(request?.allowedTypes)) return undefined;
  const filtered = request.allowedTypes.filter((item): item is AllowedPublishType => VALID_ALLOWED_TYPES.has(item));
  return filtered.length > 0 ? filtered : undefined;
}

export function MarketPublishDrawerApp() {
  const bridge = useUiBridge();
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState<PublishDrawerRequest | null>(null);
  const [catalog, setCatalog] = useState<MarketCatalogView | undefined>(undefined);

  useEffect(() => {
    document.documentElement.classList.add("is-publish-overlay");
    return () => {
      document.documentElement.classList.remove("is-publish-overlay");
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<OverlayPublishStateResponse>("shell.overlay.marketPublishState", {})
      .then((res) => {
        if (!alive) return;
        if (res?.request) setRequest(res.request);
        if (typeof res?.open === "boolean") setOpen(res.open);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  useEffect(() => {
    if (!bridge || !open) return;
    let alive = true;
    void bridge
      .invoke<MarketCatalogView>("market.list", { refresh: false })
      .then((res) => {
        if (alive && res) setCatalog(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge, open]);

  useUiEvent<PublishDrawerRequest>("shell.marketPublish.open", (payload) => {
    if (payload && typeof payload === "object") {
      setRequest(payload);
      setOpen(true);
    }
  });

  useUiEvent<{ marketPublishOpen?: boolean }>("shell.overlay.state", (payload) => {
    if (typeof payload?.marketPublishOpen === "boolean") {
      setOpen(payload.marketPublishOpen);
    }
  });

  const handleClose = useCallback(() => {
    setOpen(false);
    void bridge?.invoke("shell.overlay.setMarketPublish", { open: false }).catch(() => undefined);
  }, [bridge]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        handleClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, handleClose]);

  const publishedPin = useCallback(
    (type: PurposeTemplateType, slug: string) => {
      const item = catalog?.items.find((row) => row.id === `${templateDirectory[type]}/${slug.trim()}`);
      return item && marketPin(item);
    },
    [catalog],
  );

  if (!open) return null;

  const initialMode = resolveMode(request);
  const initialLocalId = request?.localId ?? request?.itemId;
  const allowedTypes = resolveAllowedTypes(request);
  const companionScenarioRef = normalizeScenarioRef(request?.companionScenarioRef);

  return (
    <PaperToastProvider>
      <div className="publish-drawer-root" role="dialog" aria-modal="true" aria-label="发布到市场">
        <button
          type="button"
          className="publish-drawer-scrim"
          aria-label="关闭发布抽屉"
          onClick={handleClose}
        />
        <aside className="publish-drawer-panel">
          <div className="publish-drawer-body">
            <MarketPublicationPanel
              key={`overlay-${request?.seq ?? 0}-${initialMode}-${initialLocalId ?? ""}`}
              initialMode={initialMode}
              initialLocalId={initialLocalId}
              allowedTypes={allowedTypes}
              companionScenarioRef={companionScenarioRef}
              returnLabel="关闭"
              publishedPin={publishedPin}
              onClose={handleClose}
            />
          </div>
        </aside>
      </div>
    </PaperToastProvider>
  );
}
