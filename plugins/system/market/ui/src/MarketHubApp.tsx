import { useCallback, useEffect, useMemo, useState } from "react";
import { normalizeScenarioRef, type ShellFocusPayload } from "@vortex-of-ai/ai-law-contracts";
import { Button, PaperSegmented, PaperToastProvider, useUiBridge, useUiEvent, useUiLocale } from "@vortex-of-ai/ai-weaver-ui/react";
import type { MarketAdoptedCopy } from "@shiko-ai/system-shared/browser";
import { isManualScaffoldCopy } from "./market-supply-contract.js";
import { pt } from "./i18n.js";
import { clearConsumedHashFocus, marketHashFocus } from "./market-intent.js";
import { MarketAdopted } from "./components/MarketAdopted.js";
import { MarketBrowsePanel, type PublishLaunchRequest } from "./components/MarketBrowsePanel.js";
import type { MarketPublicationMode } from "./components/MarketPublicationPanel.js";
import { useMarketAdopted } from "./useMarketAdopted.js";
import { useMarketNavigation } from "./useMarketNavigation.js";

type MarketSubView = "browse" | "adopted";

const DEFAULT_PLATFORM_ORIGIN = "https://hikoohq.com";

function normalizePlatformOrigin(raw?: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) return DEFAULT_PLATFORM_ORIGIN;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") return parsed.origin;
  } catch {
    // Fall back to default origin.
  }
  return DEFAULT_PLATFORM_ORIGIN;
}

const VALID_PUBLISH_MODES = new Set<string>([
  "skill", "skillById", "skillContribution", "mcp", "mcpRevision", "mcpContribution",
  "identity", "identityRevision", "identityContribution",
  "group_template", "group_templateRevision", "group_templateContribution",
  "secretary_template", "secretary_templateRevision", "secretary_templateContribution",
  "provider_preset", "provider_presetRevision", "provider_presetContribution",
  "telegram",
]);

function resolvePublishMode(action?: string): MarketPublicationMode {
  return action && VALID_PUBLISH_MODES.has(action) ? (action as MarketPublicationMode) : "identity";
}

function initialPublishRequest(
  navigateBack: (pageId: string) => void,
): PublishLaunchRequest | null {
  const focus = marketHashFocus(window.location.hash);
  if (!focus) return null;
  if (focus.tab === "publish" || focus.action === "publish") {
    const returnPageId = focus.returnPageId;
    const companionScenarioRef = normalizeScenarioRef(focus.companionScenarioRef);
    return {
      seq: Date.now(),
      mode: focus.tab === "publish" ? resolvePublishMode(focus.action) : "identity",
      ...(focus.itemId ? { localId: focus.itemId } : {}),
      ...(companionScenarioRef ? { companionScenarioRef } : {}),
      ...(returnPageId ? { onReturn: () => navigateBack(returnPageId) } : {}),
    };
  }
  return null;
}

function initialMarketView(): MarketSubView {
  const focus = marketHashFocus(window.location.hash);
  return focus?.tab === "adopted" ? "adopted" : "browse";
}

export function MarketHubApp() {
  const bridge = useUiBridge();
  useUiLocale();
  const navigateBack = useCallback((pageId: string) => {
    if (!bridge) return;
    const payload = pageId === "market" || pageId === "evaluation"
      ? { pageId: "market", tab: "evaluate" }
      : { pageId };
    void bridge.invoke("shell.navigate", payload).catch(() => {});
  }, [bridge]);
  const [marketView, setMarketView] = useState<MarketSubView>(() => initialMarketView());
  const [adoptedSelection, setAdoptedSelection] = useState<MarketAdoptedCopy | undefined>();
  const [adoptedBusy, setAdoptedBusy] = useState(false);
  const [platformOrigin, setPlatformOrigin] = useState(DEFAULT_PLATFORM_ORIGIN);
  const [publishRequest, setPublishRequest] = useState<PublishLaunchRequest | null>(() => initialPublishRequest(navigateBack));

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<{ origin?: string }>("market.publish.account", {})
      .then((res) => {
        if (alive) setPlatformOrigin(normalizePlatformOrigin(res?.origin));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  const openMarket = useCallback(() => {
    setMarketView("browse");
  }, []);
  const openAdopted = useCallback(() => {
    setMarketView("adopted");
  }, []);

  const adopted = useMarketAdopted();
  const { reload: reloadAdopted } = adopted;
  const updates = useMemo(
    () => adopted.copies.filter((copy) => copy.update && !isManualScaffoldCopy(copy)),
    [adopted.copies],
  );
  const marketNavigation = useMarketNavigation(openMarket);

  const handleFocus = useCallback((payload: ShellFocusPayload) => {
    if (payload.tab === "adopted") {
      setMarketView("adopted");
      setAdoptedSelection(undefined);
      void reloadAdopted(true);
      return;
    }
    if (payload.tab === "publish" || payload.tab === "market" || payload.intentId || payload.action === "publish") {
      setMarketView("browse");
      if (payload.tab === "publish" || (payload.action === "publish" && payload.itemId)) {
        const returnPageId = payload.returnPageId;
        const companionScenarioRef = normalizeScenarioRef(payload.companionScenarioRef);
        setPublishRequest({
          seq: Date.now(),
          mode: payload.tab === "publish" ? resolvePublishMode(payload.action) : "identity",
          ...(payload.itemId ? { localId: payload.itemId } : {}),
          ...(companionScenarioRef ? { companionScenarioRef } : {}),
          ...(returnPageId ? { onReturn: () => navigateBack(returnPageId) } : {}),
        });
      }
    }
  }, [navigateBack, reloadAdopted]);

  useUiEvent("shell.focus", (raw) => {
    if (raw && typeof raw === "object") {
      handleFocus(raw as ShellFocusPayload);
    }
  });

  useEffect(() => {
    if (marketHashFocus(window.location.hash)?.intentId) {
      const cleaned = clearConsumedHashFocus(window.location.hash);
      if (cleaned !== window.location.hash) {
        window.history.replaceState(null, "", cleaned || window.location.pathname + window.location.search);
      }
    }
  }, []);

  const viewLocalIdentity = useCallback((localId: string) => {
    if (!bridge) return;
    void bridge.invoke("shell.navigate", {
      pageId: "plugin-shiko-path-of-ai",
      tab: "identities",
      itemId: localId,
    }).catch(() => {});
  }, [bridge]);

  return (
    <PaperToastProvider>
      <main className="path-root path-market-root" id="market-page" data-dialog-inert-root="">
        <div className="path-market-source">
          <div className="path-market-subnav">
            <PaperSegmented
              size="small"
              ariaLabel={pt("path.market.viewSwitchAria")}
              value={marketView}
              options={[
                { value: "browse", label: pt("path.market.tabBrowse") },
                {
                  value: "adopted",
                  label: pt("path.market.tabAdopted"),
                  count: adopted.copies.length > 0 ? adopted.copies.length : undefined,
                },
              ]}
              onChange={(next) => {
                if (adoptedBusy) return;
                const view = next as MarketSubView;
                setMarketView(view);
                if (view === "adopted") {
                  setAdoptedSelection(undefined);
                  void reloadAdopted(true);
                }
              }}
            />
            {bridge?.openExternal && (
              <Button
                size="small"
                variant="quiet"
                onClick={() => void bridge.openExternal?.(`${platformOrigin}/market`).catch(() => undefined)}
              >
                {pt("path.market.openWeb")}
              </Button>
            )}
          </div>
          <div className="path-market-view">
            {marketView === "adopted" ? (
              <MarketAdopted
                adopted={adopted}
                selected={adoptedSelection}
                busy={adoptedBusy}
                onPreview={(copy) => setAdoptedSelection(copy)}
                onClose={() => setAdoptedSelection(undefined)}
                onBusy={(busy) => { setAdoptedBusy(busy); marketNavigation.onBusy(busy); }}
                onApplied={() => {
                  setAdoptedSelection(undefined);
                  void reloadAdopted(false);
                }}
                onMarket={(pin) => {
                  if (pin) marketNavigation.onSelect(pin);
                  else marketNavigation.onClear();
                  openMarket();
                }}
                onViewLocalIdentity={viewLocalIdentity}
              />
            ) : (
              <MarketBrowsePanel
                active={marketView === "browse"}
                {...marketNavigation}
                publishRequest={publishRequest}
                onClearPublishRequest={() => setPublishRequest(null)}
                updates={updates}
                reloadAdopted={reloadAdopted}
                onAdopted={openAdopted}
                onViewLocalIdentity={viewLocalIdentity}
                onInstalled={() => void reloadAdopted(false)}
              />
            )}
          </div>
        </div>
      </main>
    </PaperToastProvider>
  );
}
