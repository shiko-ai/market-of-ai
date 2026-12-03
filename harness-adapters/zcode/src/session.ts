import { randomUUID } from "node:crypto";
import {
  HARNESS_STEER_REASONS, conflict, invalidArgument, unavailable,
  type HarnessHistoryOptions, type HarnessMessage,
  type HarnessMessagePart, type HarnessSendOptions, type HarnessSession,
  type HarnessSessionMetrics, type HarnessSessionStatus, type HarnessSteerOptions, type HarnessSteerResult,
  type HarnessTurnEvent, type HarnessTurnResult,
} from "@vortex-of-ai/ai-law-contracts";
import { buildSessionMetrics, mergeSessionMetrics, pageHistory } from "@vortex-of-ai/ai-tide-core/adapter";
import type { ZcodeProtocolClient } from "./protocol.js";
import { asRecord, asString, ZCODE_TARGET_ID } from "./shared.js";

const METRICS_THROTTLE_MS = 500;
const nonNeg = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;

function stripSpeed(metrics: HarnessSessionMetrics | undefined): HarnessSessionMetrics | undefined {
  if (!metrics || (metrics.tokensPerSec === undefined && metrics.speedBasis === undefined)) return metrics;
  const { tokensPerSec: _t, speedBasis: _b, ...rest } = metrics;
  return rest.model !== undefined || rest.contextUsedTokens !== undefined || rest.contextWindowTokens !== undefined ? rest : undefined;
}

function rollbackSpeed(current: HarnessSessionMetrics | undefined, snapshot: HarnessSessionMetrics | undefined) {
  if (!current) return snapshot;
  const base = stripSpeed(current);
  const sameModel = !current.model || !snapshot?.model || current.model === snapshot.model;
  return sameModel && snapshot?.tokensPerSec !== undefined
    ? { ...base, tokensPerSec: snapshot.tokensPerSec, ...(snapshot.speedBasis !== undefined && { speedBasis: snapshot.speedBasis }) }
    : base;
}

function extractZcodeUsage(raw: Record<string, unknown> | null, nativeWindow?: number, durationMs?: number) {
  if (!raw) return undefined;
  const payload = asRecord(raw.payload);
  const msg = asRecord(raw.message);
  const usage = asRecord(raw.usage ?? raw.contextUsage ?? payload?.usage ?? payload?.contextUsage ?? msg?.usage ?? msg?.contextUsage);
  if (!usage) return undefined;
  const model = asString(raw.model) ?? asString(payload?.model) ?? asString(msg?.model) ?? asString(usage.model) ?? undefined;
  const contextUsedTokens = nonNeg(usage.used ?? usage.contextUsedTokens ?? usage.context_used_tokens);
  const win = nonNeg(usage.size ?? usage.contextWindow ?? usage.context_window ?? usage.contextWindowTokens ?? usage.context_window_tokens);
  const contextWindowTokens = win && win > 0 ? win : nativeWindow;
  const inputTokens = nonNeg(usage.inputTokens ?? usage.input_tokens);
  const cacheReadTokens = nonNeg(usage.cacheReadTokens ?? usage.cache_read_tokens ?? usage.cachedReadTokens ?? usage.cache_read_input_tokens);
  const cacheWriteTokens = nonNeg(usage.cacheWriteTokens ?? usage.cache_write_tokens ?? usage.cachedWriteTokens ?? usage.cache_creation_input_tokens);
  const outputTokens = nonNeg(usage.outputTokens ?? usage.output_tokens);
  const reasoningTokens = nonNeg(usage.reasoningTokens ?? usage.reasoning_tokens ?? usage.thoughtTokens ?? usage.thought_tokens);
  const patch = buildSessionMetrics({
    model,
    contextUsedTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    cacheAccounting: "separate",
    contextWindowTokens,
    outputTokens,
    reasoningTokens,
    reasoningAccounting: "included",
    durationMs,
    speedBasis: durationMs !== undefined ? "stream" : undefined,
  });
  return patch ? { patch, nativeWindow: win && win > 0 ? win : undefined } : undefined;
}

function dateTime(value: unknown): string | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  const d = new Date(value);
  return Number.isFinite(d.valueOf()) ? d.toISOString() : undefined;
}

export function mapZcodeMessages(rawMessages: unknown[]): HarnessMessage[] {
  const out: HarnessMessage[] = [];
  for (const item of rawMessages) {
    const rec = asRecord(item);
    const info = asRecord(rec?.info) ?? rec;
    const id = asString(info?.id);
    const roleRaw = asString(info?.role);
    if (!id || (roleRaw !== "user" && roleRaw !== "assistant" && roleRaw !== "system")) continue;
    const partsRaw = Array.isArray(rec?.parts) ? rec.parts : Array.isArray(info?.parts) ? info.parts : [];
    const parts: HarnessMessagePart[] = [];
    for (const p of partsRaw) {
      const part = asRecord(p);
      if (!part) continue;
      if ((part.type === "text" || part.type === "reasoning") && typeof part.text === "string") {
        parts.push({ type: part.type, text: part.text });
      } else if (part.type === "tool" || part.type === "tool-call") {
        const state = asRecord(part.state);
        parts.push({
          type: "tool",
          name: asString(part.tool) ?? asString(part.name) ?? "tool",
          callId: asString(part.callID) ?? asString(part.id) ?? undefined,
          status: (asString(state?.status) as "pending" | "running" | "completed" | "error") ?? "completed",
          input: typeof state?.input === "string" ? state.input : state?.input !== undefined ? JSON.stringify(state.input) : undefined,
          output: typeof state?.output === "string" ? state.output : state?.output !== undefined ? JSON.stringify(state.output) : undefined,
        });
      }
    }
    if (parts.length > 0) {
      out.push({
        id,
        role: roleRaw,
        createdAt: dateTime(asRecord(info?.time)?.created ?? info?.createdAt),
        parts,
      });
    }
  }
  return out;
}

export class ZcodeSession implements HarnessSession {
  readonly id = randomUUID();
  readonly targetId = ZCODE_TARGET_ID;
  private readonly listeners = new Set<(event: HarnessTurnEvent) => void>();
  private activeTurn?: {
    messageId: string;
    text: string[];
    resolve: (result: HarnessTurnResult) => void;
    reject: (error: Error) => void;
    firstDeltaAt?: number;
    lastDeltaAt?: number;
    sawTool?: boolean;
    turnHasSpeed?: boolean;
    rpcPending?: boolean;
    completionSeen?: boolean;
    prevMetrics?: HarnessSessionMetrics;
  };
  private closing?: Promise<void>;
  private nativeContextWindow?: number;
  private lastMetrics?: HarnessSessionMetrics;
  private lastMetricsEmitAt = 0;
  private metricsDirty = false;
  private metricsTimer?: NodeJS.Timeout;
  private metricsPendingMessageId?: string;

  constructor(
    private readonly client: ZcodeProtocolClient,
    readonly nativeSessionId: string,
  ) {
    client.onNotification((method, params) => {
      if (method !== "session/event") return;
      if (asString(params.sessionId) !== this.nativeSessionId) return;
      this.handleSessionEvent(params);
    });
    client.onClose((error) => {
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = undefined;
        this.lastMetrics = rollbackSpeed(this.lastMetrics, turn.prevMetrics);
        this.flushMetrics();
        turn.reject(error ?? unavailable("ZCode app-server disconnected."));
      } else {
        this.flushMetrics();
      }
      this.emit({ type: "session-closed", reason: this.closing ? undefined : error?.message ?? "ZCode disconnected." });
      this.listeners.clear();
    });
  }

  private clearMetricsThrottle(): void {
    this.metricsDirty = false;
    this.metricsPendingMessageId = undefined;
    if (this.metricsTimer) {
      clearTimeout(this.metricsTimer);
      this.metricsTimer = undefined;
    }
  }

  private flushMetrics(): void {
    if (!this.metricsDirty || !this.lastMetrics) {
      this.clearMetricsThrottle();
      return;
    }
    const messageId = this.activeTurn?.messageId ?? this.metricsPendingMessageId;
    this.clearMetricsThrottle();
    this.lastMetricsEmitAt = Date.now();
    this.emit({ type: "metrics", messageId, metrics: this.lastMetrics });
  }

  private absorbUsage(raw: Record<string, unknown> | null, turn?: NonNullable<ZcodeSession["activeTurn"]>, emitThrottled = true): void {
    const payload = asRecord(raw?.payload);
    const msg = asRecord(raw?.message);
    const usage = asRecord(raw?.usage ?? raw?.contextUsage ?? payload?.usage ?? payload?.contextUsage ?? msg?.usage ?? msg?.contextUsage);
    const rawModel = asString(raw?.model) ?? asString(payload?.model) ?? asString(msg?.model) ?? asString(usage?.model);
    if (rawModel && this.lastMetrics?.model && rawModel !== this.lastMetrics.model) this.nativeContextWindow = undefined;
    const durationMs = turn && !turn.sawTool && turn.firstDeltaAt !== undefined && turn.lastDeltaAt !== undefined && turn.lastDeltaAt > turn.firstDeltaAt
      ? turn.lastDeltaAt - turn.firstDeltaAt
      : undefined;
    const extracted = extractZcodeUsage(raw, this.nativeContextWindow, durationMs);
    if (!extracted) return;
    if (extracted.nativeWindow !== undefined) this.nativeContextWindow = extracted.nativeWindow;
    if (extracted.patch.tokensPerSec !== undefined && turn) turn.turnHasSpeed = true;
    const windowSource = extracted.nativeWindow !== undefined || this.nativeContextWindow !== undefined ? "native" : "static";
    this.lastMetrics = mergeSessionMetrics(this.lastMetrics, extracted.patch, windowSource);
    if (!emitThrottled || !this.lastMetrics) return;
    this.metricsDirty = true;
    this.metricsPendingMessageId = turn?.messageId;
    const elapsed = Date.now() - this.lastMetricsEmitAt;
    if (elapsed >= METRICS_THROTTLE_MS) {
      this.flushMetrics();
    } else if (!this.metricsTimer) {
      this.metricsTimer = setTimeout(() => {
        this.metricsTimer = undefined;
        this.flushMetrics();
      }, METRICS_THROTTLE_MS - elapsed);
      this.metricsTimer.unref();
    }
  }

  private handleSessionEvent(params: Record<string, unknown>) {
    const turn = this.activeTurn;
    const event = asRecord(params.event) ?? params;
    const kind = asString(event.type) ?? asString(event.kind);
    const delta = asString(event.delta) ?? asString(asRecord(event.payload)?.delta);

    this.absorbUsage(event, turn, true);
    if (!turn) return;

    if (kind && /tool/i.test(kind)) turn.sawTool = true;
    if (kind && /reasoning|thought/i.test(kind) && delta) {
      const now = Date.now();
      if (turn.firstDeltaAt === undefined) turn.firstDeltaAt = now;
      turn.lastDeltaAt = now;
      this.emit({ type: "reasoning-delta", messageId: turn.messageId, delta });
      return;
    }
    if (kind && /text|content|delta/i.test(kind) && delta) {
      const now = Date.now();
      if (turn.firstDeltaAt === undefined) turn.firstDeltaAt = now;
      turn.lastDeltaAt = now;
      turn.text.push(delta);
      this.emit({ type: "text-delta", messageId: turn.messageId, delta });
      return;
    }
    if (kind === "session.idle" || kind === "turn.completed" || kind === "turn.finished" || kind === "prompt.completed") {
      if (turn.rpcPending) turn.completionSeen = true;
      else this.finishTurn(turn);
    } else if (kind === "turn.failed" || kind === "prompt.failed" || kind === "session.error") {
      const errMsg = asString(event.error) ?? asString(asRecord(event.error)?.message) ?? "ZCode turn failed.";
      this.finishTurn(turn, errMsg);
    }
  }

  private finishTurn(turn: NonNullable<ZcodeSession["activeTurn"]>, error?: string) {
    if (this.activeTurn !== turn) return;
    this.activeTurn = undefined;
    if (error) {
      this.lastMetrics = rollbackSpeed(this.lastMetrics, turn.prevMetrics);
      this.flushMetrics();
    } else {
      if (!turn.turnHasSpeed) this.lastMetrics = stripSpeed(this.lastMetrics);
      this.clearMetricsThrottle();
    }
    const result: HarnessTurnResult = {
      messageId: turn.messageId,
      nativeSessionId: this.nativeSessionId,
      accepted: true,
      complete: !error,
      text: turn.text.join("") || undefined,
      ...(error ? { error } : this.lastMetrics ? { metrics: this.lastMetrics } : {}),
    };
    this.emit(error ? { type: "turn-failed", messageId: turn.messageId, error } : { type: "turn-completed", result });
    turn.resolve(result);
  }

  async status(): Promise<HarnessSessionStatus> {
    const state = this.closing || this.client.isClosed ? "exited" : this.activeTurn ? "running" : "idle";
    return { state, nativeSessionId: this.nativeSessionId, ...(this.lastMetrics ? { metrics: this.lastMetrics } : {}) };
  }

  async send(text: string, options: HarnessSendOptions = {}): Promise<HarnessTurnResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    if (this.activeTurn) throw conflict("ZCode session already has an active turn.");
    if (this.closing || this.client.isClosed) throw unavailable("ZCode session is closed.");

    const messageId = options.messageId ?? randomUUID();
    const onAbort = () => { void this.interrupt().catch(() => {}); };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let resolveTurn!: (result: HarnessTurnResult) => void;
    let rejectTurn!: (error: Error) => void;
    const turnPromise = new Promise<HarnessTurnResult>((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });
    const turn: NonNullable<ZcodeSession["activeTurn"]> = {
      messageId, text: [], resolve: resolveTurn, reject: rejectTurn, rpcPending: true, prevMetrics: this.lastMetrics,
    };
    this.activeTurn = turn;

    try {
      this.emit({ type: "turn-started", messageId });
      const sendRes = asRecord(await this.client.call("session/send", {
        sessionId: this.nativeSessionId,
        content: text.trim(),
      }, 900_000));
      turn.rpcPending = false;

      // If session/send completed synchronously (after streaming all deltas) or turn.completed arrived while in flight, merge and finalize now.
      if (this.activeTurn === turn) {
        this.absorbUsage(sendRes, turn, false);
        const directText = asString(sendRes?.text) ?? asString(asRecord(sendRes?.message)?.text);
        if (directText && turn.text.length === 0) {
          turn.text.push(directText);
          this.emit({ type: "text-delta", messageId, delta: directText });
        }
        if (sendRes !== null || turn.completionSeen) {
          this.finishTurn(turn);
        }
      }
      return await turnPromise;
    } catch (error) {
      if (this.activeTurn === turn) this.activeTurn = undefined;
      this.lastMetrics = rollbackSpeed(this.lastMetrics, turn.prevMetrics);
      this.flushMetrics();
      this.emit({ type: "turn-failed", messageId, error: error instanceof Error ? error.message : String(error) });
      throw error;
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  async steer(text: string, options: HarnessSteerOptions = {}): Promise<HarnessSteerResult> {
    options.signal?.throwIfAborted();
    if (!text.trim()) throw invalidArgument("Message text must not be empty.");
    return {
      accepted: false,
      outcome: "not-sent",
      reason: this.activeTurn ? HARNESS_STEER_REASONS.STATE_UNKNOWN : HARNESS_STEER_REASONS.TURN_ENDED,
    };
  }

  async interrupt() {
    if (!this.activeTurn || this.closing || this.client.isClosed) return;
    await this.client.call("session/stop", { sessionId: this.nativeSessionId }, 5_000).catch(() => undefined);
    if (this.activeTurn) this.finishTurn(this.activeTurn, "Turn interrupted.");
  }

  async history(options: HarnessHistoryOptions = {}) {
    const res = asRecord(await this.client.call("session/messages", {
      sessionId: this.nativeSessionId,
      ...(options.limit ? { limit: options.limit } : {}),
    }, 10_000));
    const messages = mapZcodeMessages(Array.isArray(res?.messages) ? res.messages : []);
    return pageHistory(messages, options);
  }

  onEvent(listener: (event: HarnessTurnEvent) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  close() {
    return this.closing ??= (async () => {
      try {
        if (!this.client.isClosed) {
          await this.client.call("session/close", { sessionId: this.nativeSessionId }, 3_000);
        }
      } catch {}
      finally { await this.client.stop(); }
    })();
  }

  private emit(event: HarnessTurnEvent) {
    for (const l of this.listeners) {
      try { l(event); } catch {}
    }
  }
}
