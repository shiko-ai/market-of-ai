import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  EmptyState,
  UiBridgeProvider,
  createShellUiBridge,
  isEmbeddedHash,
} from "@vortex-of-ai/ai-weaver-ui/react";
import { MarketHubApp } from "./MarketHubApp.js";
import { MarketPublishDrawerApp } from "./components/MarketPublishDrawerApp.js";

const isPublishOverlay = () => window.location.hash.includes("overlay=publish");

function syncEmbeddedClass(): void {
  document.documentElement.classList.toggle("is-embedded", isEmbeddedHash(window.location.hash));
  document.documentElement.classList.toggle("is-publish-overlay", isPublishOverlay());
}

syncEmbeddedClass();
window.addEventListener("hashchange", syncEmbeddedClass);

const host = document.getElementById("app");
if (host) {
  createRoot(host).render(
    <StrictMode>
      <UiBridgeProvider
        bridge={createShellUiBridge()}
        fallback={
          <div className="standalone-fallback">
            <EmptyState
              title="市场"
              text="请在 Shiko 桌面端中打开此页面。"
            />
          </div>
        }
      >
        {isPublishOverlay() ? <MarketPublishDrawerApp /> : <MarketHubApp />}
      </UiBridgeProvider>
    </StrictMode>,
  );
}
