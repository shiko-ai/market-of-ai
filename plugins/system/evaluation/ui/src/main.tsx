import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import {
  EmptyState,
  UiBridgeProvider,
  createShellUiBridge,
  isEmbeddedHash,
} from "@vortex-of-ai/ai-weaver-ui/react";
import { EvaluationDrawerApp } from "./components/EvaluationDrawerApp.js";
import { EvaluationHubApp } from "./components/EvaluationHubApp.js";

const isEvaluationOverlay = () => window.location.hash.includes("overlay=evaluation");

function syncEmbeddedClass(): void {
  document.documentElement.classList.toggle("is-embedded", isEmbeddedHash(window.location.hash));
  document.documentElement.classList.toggle("is-eval-overlay", isEvaluationOverlay());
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
              title="评测"
              text="请在 Shiko 桌面端中打开此页面。"
            />
          </div>
        }
      >
        {isEvaluationOverlay() ? <EvaluationDrawerApp /> : <EvaluationHubApp />}
      </UiBridgeProvider>
    </StrictMode>,
  );
}
