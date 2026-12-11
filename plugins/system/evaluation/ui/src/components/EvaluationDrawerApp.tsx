import { useCallback, useEffect, useState } from "react";
import type { ScenarioRef } from "@vortex-of-ai/ai-law-contracts";
import { useUiBridge, useUiEvent } from "@vortex-of-ai/ai-weaver-ui/react";
import type { LocalEvaluationSubject } from "../../../src/market-local-evaluation.js";
import {
  UnifiedEvaluationDrawer,
  type EvaluationDrawerRequest,
} from "./UnifiedEvaluationDrawer.js";

interface OverlayEvalStateResponse {
  available?: boolean;
  open?: boolean;
  request?: EvaluationDrawerRequest | null;
}

export function EvaluationDrawerApp() {
  const bridge = useUiBridge();
  const [open, setOpen] = useState(false);
  const [request, setRequest] = useState<EvaluationDrawerRequest | null>(null);

  useEffect(() => {
    document.documentElement.classList.add("is-eval-overlay");
    return () => {
      document.documentElement.classList.remove("is-eval-overlay");
    };
  }, []);

  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge
      .invoke<OverlayEvalStateResponse>("shell.overlay.evaluationState", {})
      .then(res => {
        if (!alive) return;
        if (res?.request) setRequest(res.request);
        if (typeof res?.open === "boolean") setOpen(res.open);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [bridge]);

  useUiEvent<EvaluationDrawerRequest>("shell.evaluation.open", payload => {
    if (payload && typeof payload === "object") {
      setRequest(payload);
      setOpen(true);
    }
  });

  useUiEvent<{ evaluationOpen?: boolean }>("shell.overlay.state", payload => {
    if (typeof payload?.evaluationOpen === "boolean") {
      setOpen(payload.evaluationOpen);
    }
  });

  const handleClose = useCallback(() => {
    setOpen(false);
    void bridge?.invoke("shell.overlay.setEvaluation", { open: false }).catch(() => undefined);
  }, [bridge]);

  const handlePublishLocal = useCallback(
    (
      mode: "identity" | "group_template" | "secretary_template",
      localId: string,
      companionScenarioRef?: ScenarioRef,
    ) => {
      if (!bridge) return;
      const returnPageId = request?.returnPageId ?? request?.originBookmark;
      const req = {
        tab: "publish" as const,
        action: mode,
        itemId: localId,
        allowedTypes: [mode],
        ...(companionScenarioRef ? { companionScenarioRef } : {}),
        ...(returnPageId && returnPageId !== "catalog" ? { originBookmark: returnPageId } : {}),
      };
      void bridge
        .invoke<{ marketPublishOpen?: boolean }>("shell.overlay.setMarketPublish", { open: true, request: req })
        .then(res => {
          if (res?.marketPublishOpen) return;
          return bridge.invoke("shell.navigate", {
            pageId: "market",
            tab: "publish",
            action: mode,
            itemId: localId,
            ...(companionScenarioRef ? { companionScenarioRef } : {}),
            ...(returnPageId && returnPageId !== "catalog" ? { returnPageId } : {}),
          });
        })
        .catch(() => undefined);
    },
    [bridge, request?.originBookmark, request?.returnPageId],
  );

  const handleNavigateGroups = useCallback(
    (workspaceId: string) => {
      if (!bridge) return;
      void bridge
        .invoke("shell.navigate", {
          pageId: "written-groups",
          workspaceId,
        })
        .catch(() => undefined);
    },
    [bridge],
  );

  const handleEditEngine = useCallback(
    (subject: LocalEvaluationSubject) => {
      if (!bridge) {
        handleClose();
        return;
      }
      const origin = request?.originBookmark ?? request?.returnPageId;
      // If user is already on the page where this subject's engine is configured, simply closing returns them right to the editor.
      if (
        (subject.type === "identity" && origin === "plugin-shiko-path-of-ai") ||
        (subject.type === "secretary" && origin === "written-secretary") ||
        (subject.type === "group_template" && origin === "written-templates") ||
        (subject.type === "group" && origin === "written-groups")
      ) {
        handleClose();
        return;
      }
      if (subject.type === "identity") {
        void bridge
          .invoke("shell.navigate", { pageId: "plugin-shiko-path-of-ai", tab: "identities", itemId: subject.localId })
          .catch(() => handleClose());
      } else if (subject.type === "secretary") {
        void bridge
          .invoke("shell.navigate", { pageId: "written-secretary", secretaryId: subject.localId })
          .catch(() => handleClose());
      } else if (subject.type === "group_template") {
        void bridge
          .invoke("shell.navigate", { pageId: "written-templates", itemId: subject.localId })
          .catch(() => handleClose());
      } else {
        void bridge
          .invoke("shell.navigate", { pageId: "written-groups", workspaceId: subject.localId })
          .catch(() => handleClose());
      }
    },
    [bridge, handleClose, request?.originBookmark, request?.returnPageId],
  );

  return (
    <UnifiedEvaluationDrawer
      open={open}
      request={request}
      onClose={handleClose}
      onPublishLocal={handlePublishLocal}
      onNavigateGroups={handleNavigateGroups}
      onEditEngine={handleEditEngine}
    />
  );
}
