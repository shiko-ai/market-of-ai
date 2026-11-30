import { codexTool } from "./history.js";
import { resolve } from "node:path";
import { type HarnessTurnEvent, type HarnessTurnResult } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "./app-server.js";

export interface PendingTurn {
  messageId: string;
  turnId: string | null;
  turnIdReady: Promise<string | null>;
  resolveTurnId: (turnId: string | null) => void;
  text: string;
  error?: string;
  resolve: (result: HarnessTurnResult) => void;
  reject: (error: Error) => void;
  interruptRequested?: boolean;
  interruptSent?: boolean;
  signalCleanup?: () => void;
}

export function handleTurnNotification(
  method: string, params: Record<string, unknown>, nativeSessionId: string, pending: PendingTurn | null,
  emit: (event: HarnessTurnEvent) => void, finish: (status: string, detail?: string) => void,
  interrupt: () => Promise<void>,
): void {
  const threadId = asString(params.threadId) ?? asString(asRecord(params.thread)?.id);
  if (threadId && threadId !== nativeSessionId) return;

  const eventTurnId = asString(params.turnId) ?? asString(asRecord(params.turn)?.id);
  if (method === "turn/started" && pending) {
    if (eventTurnId && (!pending.turnId || pending.turnId === eventTurnId)) {
      pending.turnId = eventTurnId;
      pending.resolveTurnId(eventTurnId);
      if (pending.interruptRequested) void interrupt().catch(() => undefined);
    }
    return;
  }

  if (pending?.turnId && eventTurnId && eventTurnId !== pending.turnId) {
    return;
  }

  if (method === "error" && pending && params.willRetry !== true) {
    pending.error = asString(asRecord(params.error)?.message) ?? pending.error;
    return;
  }

  if (method === "item/agentMessage/delta" || method === "agentMessage/delta") {
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (delta && pending) {
      pending.text += delta;
      emit({ type: "text-delta", messageId: pending.messageId, delta });
    }
    return;
  }

  if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (delta && pending) {
      emit({ type: "reasoning-delta", messageId: pending.messageId, delta });
    }
    return;
  }

  if (method === "item/started" || method === "item/completed") {
    const item = asRecord(params.item);
    const tool = item && codexTool(item);
    if (tool && pending) {
      const { name, callId, status, input, output } = tool;
      const toolStatus = method === "item/completed" && status === "running" ? "completed"
        : method === "item/started" && item?.type === "webSearch" ? "running" : status ?? "running";
      emit({ type: "tool-update", messageId: pending.messageId, name, callId, input, output,
        status: toolStatus });
    }
    if (method === "item/completed" && item?.type === "agentMessage" && typeof item.text === "string" && pending) {
      if (!pending.text) pending.text = item.text;
    }
    return;
  }

  if (method === "turn/completed") {
    const turn = asRecord(params.turn);
    const status = asString(turn?.status) ?? "completed";
    const errObj = asRecord(turn?.error);
    const errText = asString(errObj?.message);
    finish(status, errText ?? undefined);
    return;
  }

  if (method === "turn/failed") {
    const turn = asRecord(params.turn);
    const errObj = asRecord(turn?.error) ?? asRecord(params.error);
    finish("failed", asString(errObj?.message) ?? undefined);
  }
}
