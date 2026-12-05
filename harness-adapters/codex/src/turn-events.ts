import { codexTool } from "./history.js";
import { type HarnessSessionMetrics, type HarnessTurnEvent, type HarnessTurnResult } from "@vortex-of-ai/ai-law-contracts";
import { asRecord, asString } from "./app-server.js";

export interface PendingTurn {
  messageId: string;
  turnId: string | null;
  settling?: boolean;
  rolloutStart?: number;
  observation?: { turnId: string; model: string | undefined };
  turnIdReady: Promise<string | null>;
  resolveTurnId: (turnId: string | null) => void;
  text: string;
  error?: string;
  resolve: (result: HarnessTurnResult) => void;
  reject: (error: Error) => void;
  interruptRequested?: boolean;
  interruptSent?: boolean;
  signalCleanup?: () => void;
  stepStartedAt: number;
  stepFirstDeltaAt?: number;
  stepLastDeltaAt?: number;
  turnHasSpeed?: boolean;
  prevMetrics?: HarnessSessionMetrics;
}

export function handleTurnNotification(
  method: string, params: Record<string, unknown>, nativeSessionId: string, pending: PendingTurn | null,
  emit: (event: HarnessTurnEvent) => void, finish: (status: string, detail?: string) => void,
  interrupt: () => Promise<void>, onTokenUsage?: (params: Record<string, unknown>) => void,
  onModelRerouted?: (model: string) => void,
  onRateLimits?: (params: Record<string, unknown>) => void,
): void {
  if (method === "account/rateLimits/updated" || method === "account/rate_limits/updated") {
    onRateLimits?.(params);
    return;
  }
  const threadId = asString(params.threadId) ?? asString(asRecord(params.thread)?.id);
  if (threadId && threadId !== nativeSessionId) return;

  const eventTurnId = asString(params.turnId) ?? asString(asRecord(params.turn)?.id);
  if (method === "turn/started" && pending) {
    pending.stepStartedAt = Date.now();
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

  if (method === "model/rerouted" || method === "model/updated") {
    const model = asString(params.toModel) ?? asString(params.to_model) ?? asString(params.model) ?? asString(params.newModel);
    if (method === "model/rerouted" && pending && threadId === nativeSessionId && eventTurnId) {
      pending.observation = { turnId: eventTurnId, model: asString(params.toModel) ?? asString(params.to_model) ?? undefined };
    }
    if (model) onModelRerouted?.(model);
    return;
  }

  if (method === "thread/tokenUsage/updated") {
    const usage = asRecord(params.tokenUsage ?? params.token_usage);
    const model = asString(params.model) ?? asString(usage?.model);
    if (pending && threadId === nativeSessionId && eventTurnId && model && asRecord(usage?.last ?? usage?.last_token_usage)) {
      pending.observation = { turnId: eventTurnId, model };
    }
    onTokenUsage?.(params);
    return;
  }

  if (method === "error" && pending && params.willRetry !== true) {
    pending.error = asString(asRecord(params.error)?.message) ?? pending.error;
    return;
  }

  if (method === "item/agentMessage/delta" || method === "agentMessage/delta") {
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (delta && pending) {
      const now = Date.now();
      if (pending.stepFirstDeltaAt === undefined) pending.stepFirstDeltaAt = now;
      pending.stepLastDeltaAt = now;
      pending.text += delta;
      emit({ type: "text-delta", messageId: pending.messageId, delta });
    }
    return;
  }

  if (method === "item/reasoning/textDelta" || method === "item/reasoning/summaryTextDelta") {
    const delta = typeof params.delta === "string" ? params.delta : "";
    if (delta && pending) {
      const now = Date.now();
      if (pending.stepFirstDeltaAt === undefined) pending.stepFirstDeltaAt = now;
      pending.stepLastDeltaAt = now;
      emit({ type: "reasoning-delta", messageId: pending.messageId, delta });
    }
    return;
  }

  if (method === "item/started" || method === "item/completed") {
    const item = asRecord(params.item);
    const tool = item && codexTool(item);
    if (tool && pending) {
      if (method === "item/completed") pending.stepStartedAt = Date.now();
      const { name, callId, status, input, output } = tool;
      const toolStatus = method === "item/completed" && status === "running" ? "completed"
        : method === "item/started" && item?.type === "webSearch" ? "running" : status ?? "running";
      emit({ type: "tool-update", messageId: pending.messageId, name, callId, input, output,
        status: toolStatus });
    }
    if (method === "item/completed" && item?.type === "agentMessage" && typeof item.text === "string" && pending) {
      if (!pending.text) pending.text = item.text;
    }
    if (method === "item/completed" && item?.type === "exitedReviewMode" && typeof item.review === "string" && pending) {
      if (!pending.text) pending.text = item.review;
    }
    return;
  }

  if (method === "turn/completed") {
    const turn = asRecord(params.turn);
    if (pending && !pending.turnId && threadId === nativeSessionId && eventTurnId) {
      pending.turnId = eventTurnId;
      pending.resolveTurnId(eventTurnId);
    }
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
